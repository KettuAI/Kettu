// Lossless YAML AST engine for Kettu workflows (`format: 2` and backward-compatible `format: 1`).
// Every visual edit patches only the targeted YAML AST node via `yaml`'s `parseDocument`,
// preserving comments, key order, `locales`, `when`, `limits`, `options` (`tools`, `role`,
// `review_of`, `host`, `project`, `model_hint`), `input`, parallel routing, and multi-branches.

import {
  Document,
  Pair,
  Scalar,
  YAMLMap,
  YAMLSeq,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseDocument,
  visit,
} from 'yaml'
import {
  DEFAULT_SEND_BACK_LIMIT,
  MAX_OUTCOMES,
  MAX_SEND_BACK_LIMIT,
  MAX_STEP_ALLOWED_PATHS,
  MAX_STEP_INPUT_CHOICES,
  MAX_TASK_STEPS,
  MAX_TOOLS,
  MAX_WORKFLOW_DURATION_MINUTES,
  MAX_WORKFLOW_PARALLEL,
  MAX_WORKFLOW_ROUNDS,
  MAX_WORKFLOW_STEPS,
  STEP_ALLOWED_PATH_CHARS,
  hasUnsupportedPathPattern,
  STEP_HINT_CHARS,
  STEP_HOST_CHARS,
  STEP_INPUT_CHOICE_CHARS,
  STEP_INPUT_PLACEHOLDER_CHARS,
  STEP_MODES,
  STEP_OUTPUTS,
  STEP_PREFIX_CHARS,
  STEP_PROJECT_CHARS,
  STEP_PROMPT_CHARS,
  WORKFLOW_DESCRIPTION_CHARS,
  WORKFLOW_FILE_BYTES,
  WORKFLOW_FORMAT_V1,
  WORKFLOW_FORMAT_V2,
  WORKFLOW_NAME_CHARS,
  WORKFLOW_SHORT_NAME_CHARS,
  isBackArrow,
  isLocalHostAlias,
  isStepPermissionCap,
  stepIndex,
  stepModeOf,
  stepOutputOf,
  type HandIn,
  type StepBy,
  type StepInputConfig,
  type StepMode,
  type StepOutput,
  type StepPermissionCap,
  type StepTools,
  type TaskEnd,
  type Workflow,
  type WorkflowFormat,
  type WorkflowLocale,
  type WorkflowOutcome,
  type WorkflowProblem,
  type WorkflowStep,
} from './workflow'

const STEP_ID_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/
const STEP_ID_MAX = 40
const OUTCOME_MAX = 60
const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

export type StepIdValidationError = 'empty' | 'length' | 'format' | 'duplicate' | null

/** 实时校验候选步骤 ID 是否合法且不与其他步骤重名，避免逐字符改写时破坏全表引用。 */
export function validateStepIdCandidate(
  steps: readonly { id: string }[],
  currentStepId: string,
  rawCandidate: string,
): StepIdValidationError {
  const candidate = rawCandidate.trim()
  if (!candidate) return 'empty'
  if (candidate.length > STEP_ID_MAX) return 'length'
  if (!STEP_ID_RE.test(candidate)) return 'format'
  if (candidate !== currentStepId && steps.some((s) => s.id === candidate)) return 'duplicate'
  return null
}

const STRINGIFY_OPTS = {
  indent: 2,
  lineWidth: 100,
} as const

export interface WorkflowAstOutcome {
  name: string
  to: string[]
  end: TaskEnd | null
  limit: number | null
}

export interface WorkflowAstStep {
  id: string
  name: string
  /** Optional custom node title prefix (v2 `prefix`); empty string means auto-numbered. */
  prefix: string
  /** Canonical v2 step mode (`auto` | `input` | `collab` | `review`). */
  mode: StepMode
  /** Canonical v2 output kind (`note` | `document`). */
  output: StepOutput
  /** Optional input widget settings for `mode: 'input'` steps. */
  input: StepInputConfig | null
  prompt: string
  by: StepBy
  handIn: HandIn
  youReview: boolean
  /** Optional: whether this step supports multi-turn user collaboration (default false). */
  interactive?: boolean
  hint: string
  reviewOf: string[]
  tools: StepTools
  role: string
  host: string
  project: string
  permission?: StepPermissionCap
  allowedPaths?: string[]
  outcomes: WorkflowAstOutcome[]
}

export interface WorkflowAstMetaPatch {
  name?: string
  shortName?: string
  description?: string
  when?: string
  sendBackLimit?: number
  parallel?: number | null
  maxRounds?: number | null
  maxDurationMinutes?: number | null
}

export interface WorkflowAstView {
  format: number | null
  name: string
  shortName: string
  description: string
  when: string
  sendBackLimit: number
  parallel: number | null
  maxRounds: number | null
  maxDurationMinutes: number | null
  localesCount: number
  hasComments: boolean
  steps: WorkflowAstStep[]
  /** Safe best-effort Workflow snapshot for DAG layout even while a draft has dangling refs. */
  workflow: Workflow | null
  /** Real-time structural and graph validation problems mirroring host `format.ts`. */
  problems: WorkflowProblem[]
}

export interface WorkflowAstInspection {
  view: WorkflowAstView | null
  syntaxError: string | null
}

export function defaultWorkflowYaml(): string {
  return `format: 2
name: Feature Delivery Flow
short_name: Feature
description: Plan the interface, implement and verify, then review before shipping.
steps:
  - id: plan
    name: Design & Contract
    mode: review
    output: document
    prompt: |
      Analyze the codebase and write a concise implementation plan document.
    next: implement
    options:
      model_hint: Architecture and scope decisions; prefer a strong reasoning model.
  - id: implement
    name: Implement & Test
    mode: auto
    prompt: |
      Implement the approved plan cleanly and run unit/type checks.
    next: review
    options:
      model_hint: Standard implementation and verification; a balanced model works well.
  - id: review
    name: Cross Code Review
    mode: auto
    prompt: |
      Review the diff for regressions, edge cases and tests; send back if issues remain.
    branches:
      - label: Done
        end: done
      - label: Needs changes
        to: implement
    options:
      review_of: [implement]
      model_hint: Cross-check with a different model or agent than the implementer.
`
}

const PARSE_OPTS = {
  schema: 'core',
  uniqueKeys: true,
  stringKeys: true,
  prettyErrors: false,
  logLevel: 'silent',
} as const

function parseDoc(raw: string): { doc: Document.Parsed | null; error: string | null } {
  if (new TextEncoder().encode(raw).byteLength > WORKFLOW_FILE_BYTES) {
    return { doc: null, error: `File exceeds ${WORKFLOW_FILE_BYTES / 1024} KB limit` }
  }
  const doc = parseDocument(raw, { ...PARSE_OPTS, customTags: [] })
  const issue = doc.errors[0] ?? doc.warnings[0]
  if (issue) {
    return { doc: null, error: issue.message.split('\n')[0] ?? 'Invalid YAML syntax' }
  }
  let hasAlias = false
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node)) {
        hasAlias = true
        return visit.BREAK
      }
      return undefined
    },
  })
  if (hasAlias) {
    return { doc: null, error: 'YAML aliases are not allowed in workflow files' }
  }
  if (!isMap(doc.contents)) {
    return { doc: null, error: 'YAML root must be a mapping' }
  }
  return { doc, error: null }
}

/**
 * Normalizes a workflow YAML string through the lossless AST serializer (preserving comments,
 * key order, and locales) so reverting a visual/inspector edit back to the loaded values clears
 * dirty state even when the loaded file used alternate YAML formatting or CRLF line endings.
 */
export function canonicalizeWorkflowYaml(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n')
  const { doc } = parseDoc(normalized)
  if (!doc) return normalized
  return doc.toString(STRINGIFY_OPTS).replace(/\r\n?/g, '\n')
}

function pairOf(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find((item) => isScalar(item.key) && String(item.key.value) === key)
}

function setScalar(map: YAMLMap, key: string, value: string | number | boolean): void {
  const existing = pairOf(map, key)
  if (existing && isScalar(existing.value)) {
    existing.value.value = value
    if (
      typeof value === 'string' &&
      value.includes('\n') &&
      existing.value.type !== Scalar.BLOCK_LITERAL &&
      existing.value.type !== Scalar.BLOCK_FOLDED
    ) {
      existing.value.type = Scalar.BLOCK_LITERAL
    } else if (
      typeof value === 'string' &&
      !value.includes('\n') &&
      (existing.value.type === Scalar.BLOCK_LITERAL || existing.value.type === Scalar.BLOCK_FOLDED)
    ) {
      existing.value.type = Scalar.PLAIN
    }
    return
  }
  const scalar = new Scalar(value)
  if (typeof value === 'string' && value.includes('\n')) {
    scalar.type = Scalar.BLOCK_LITERAL
  }
  if (existing) {
    existing.value = scalar
  } else {
    map.items.push(new Pair(new Scalar(key), scalar))
  }
}

function deleteKey(map: YAMLMap, key: string): void {
  const idx = map.items.findIndex((item) => isScalar(item.key) && String(item.key.value) === key)
  if (idx !== -1) map.items.splice(idx, 1)
}

function setStringList(
  map: YAMLMap,
  key: string,
  values: string[],
  options: { singleAsScalar?: boolean; flow?: boolean } = {},
): void {
  const cleaned = [...new Set(values.map((v) => v.trim()).filter(Boolean))]
  if (cleaned.length === 0) {
    deleteKey(map, key)
    return
  }
  if (options.singleAsScalar && cleaned.length === 1) {
    setScalar(map, key, cleaned[0]!)
    return
  }
  const existing = pairOf(map, key)
  const flow = existing && isSeq(existing.value) ? existing.value.flow : (options.flow ?? false)
  const seq = new YAMLSeq()
  seq.flow = flow
  for (const v of cleaned) seq.items.push(new Scalar(v))
  if (existing && isSeq(existing.value)) {
    seq.comment = existing.value.comment
    seq.commentBefore = existing.value.commentBefore
    existing.value = seq
  } else if (existing) {
    existing.value = seq
  } else {
    map.items.push(new Pair(new Scalar(key), seq))
  }
}

function getStepsSeq(root: YAMLMap): YAMLSeq | null {
  const pair = pairOf(root, 'steps')
  return pair && isSeq(pair.value) ? pair.value : null
}

function stepMapById(
  root: YAMLMap,
  stepId: string,
): { seq: YAMLSeq; index: number; map: YAMLMap } | null {
  const seq = getStepsSeq(root)
  if (!seq) return null
  for (let i = 0; i < seq.items.length; i++) {
    const item = seq.items[i]
    if (!isMap(item)) continue
    const idPair = pairOf(item, 'id')
    if (idPair && isScalar(idPair.value) && String(idPair.value.value) === stepId) {
      return { seq, index: i, map: item }
    }
  }
  return null
}

function replaceStepIdInScalarOrSeq(
  pair: Pair | undefined,
  oldId: string,
  newId: string,
  skipScalar = false,
): void {
  if (!pair) return
  if (!skipScalar && isScalar(pair.value) && String(pair.value.value) === oldId) {
    pair.value.value = newId
  } else if (isSeq(pair.value)) {
    for (const item of pair.value.items) {
      if (isScalar(item) && String(item.value) === oldId) {
        item.value = newId
      }
    }
  }
}

function isV2Root(root: YAMLMap): boolean {
  const fmt = pairOf(root, 'format')
  return Boolean(fmt && isScalar(fmt.value) && fmt.value.value === WORKFLOW_FORMAT_V2)
}

function getOrCreateChildMap(parent: YAMLMap, key: string): YAMLMap {
  const existing = pairOf(parent, key)
  if (existing && isMap(existing.value)) return existing.value
  const map = new YAMLMap()
  if (existing) existing.value = map
  else parent.items.push(new Pair(new Scalar(key), map))
  return map
}

function pruneEmptyChildMap(parent: YAMLMap, key: string): void {
  const existing = pairOf(parent, key)
  if (existing && isMap(existing.value) && existing.value.items.length === 0) {
    deleteKey(parent, key)
  }
}

function renameStepReferences(root: YAMLMap, oldId: string, newId: string): void {
  const isTerminalId = oldId === 'done' || oldId === 'dropped'
  const seq = getStepsSeq(root)
  if (seq) {
    for (const item of seq.items) {
      if (!isMap(item)) continue
      replaceStepIdInScalarOrSeq(pairOf(item, 'review_of'), oldId, newId)
      const optionsPair = pairOf(item, 'options')
      if (optionsPair && isMap(optionsPair.value)) {
        replaceStepIdInScalarOrSeq(pairOf(optionsPair.value, 'review_of'), oldId, newId)
      }
      // Scalar `next: done` / `next: dropped` are terminal sentinels; sequence `next` still targets step IDs.
      replaceStepIdInScalarOrSeq(pairOf(item, 'next'), oldId, newId, isTerminalId)
      for (const routingKey of ['outcomes', 'branches'] as const) {
        const listPair = pairOf(item, routingKey)
        if (listPair && isSeq(listPair.value)) {
          for (const out of listPair.value.items) {
            if (!isMap(out)) continue
            replaceStepIdInScalarOrSeq(pairOf(out, 'to'), oldId, newId)
          }
        }
      }
    }
  }
  const localesPair = pairOf(root, 'locales')
  if (localesPair && isMap(localesPair.value)) {
    for (const langPair of localesPair.value.items) {
      if (!isMap(langPair.value)) continue
      for (const section of ['steps', 'prefixes', 'outcomes', 'branches'] as const) {
        const secPair = pairOf(langPair.value, section)
        if (!secPair || !isMap(secPair.value)) continue
        const target = pairOf(secPair.value, oldId)
        if (target && isScalar(target.key)) {
          target.key.value = newId
        }
      }
    }
  }
}

function buildOutcomeMap(
  outcome: WorkflowAstOutcome,
  existing?: YAMLMap,
  labelKey: 'name' | 'label' = 'name',
): YAMLMap {
  const map = existing ?? new YAMLMap()
  if (labelKey === 'label') deleteKey(map, 'name')
  else deleteKey(map, 'label')
  setScalar(map, labelKey, outcome.name)
  if (outcome.end) {
    deleteKey(map, 'to')
    deleteKey(map, 'limit')
    setScalar(map, 'end', outcome.end)
  } else {
    deleteKey(map, 'end')
    const targets = outcome.to.map((t) => t.trim()).filter(Boolean)
    if (targets.length === 1) {
      setScalar(map, 'to', targets[0]!)
    } else if (targets.length > 1) {
      setStringList(map, 'to', targets, { flow: true })
    } else {
      deleteKey(map, 'to')
    }
    if (outcome.limit !== null && Number.isInteger(outcome.limit) && outcome.limit >= 1) {
      setScalar(map, 'limit', outcome.limit)
    } else {
      deleteKey(map, 'limit')
    }
  }
  return map
}

function writeV2Routing(map: YAMLMap, outcomes: readonly WorkflowAstOutcome[]): void {
  deleteKey(map, 'outcomes')
  const single = outcomes.length === 1 ? outcomes[0]! : null
  const canUseNext =
    single !== null &&
    single.limit === null &&
    (single.end !== null || single.to.length > 0) &&
    (!single.name.trim() || single.name.trim().toLowerCase() === 'done')
  if (canUseNext && single) {
    deleteKey(map, 'branches')
    if (single.end) {
      setScalar(map, 'next', single.end)
    } else {
      const target = single.to.length === 1 ? single.to[0]!.trim() : ''
      if (single.to.length === 1 && target && target !== 'done' && target !== 'dropped') {
        setScalar(map, 'next', target)
      } else {
        setStringList(map, 'next', single.to, { flow: true })
      }
    }
    return
  }
  deleteKey(map, 'next')
  const existingPair = pairOf(map, 'branches')
  const oldItems =
    existingPair && isSeq(existingPair.value)
      ? existingPair.value.items.filter((item): item is YAMLMap => isMap(item))
      : []
  const nextSeq = new YAMLSeq()
  if (existingPair && isSeq(existingPair.value)) {
    nextSeq.comment = existingPair.value.comment
    nextSeq.commentBefore = existingPair.value.commentBefore
  }
  outcomes.forEach((outcome, i) => {
    nextSeq.items.push(buildOutcomeMap(outcome, oldItems[i], 'label'))
  })
  if (existingPair) {
    existingPair.value = nextSeq
  } else {
    map.items.push(new Pair(new Scalar('branches'), nextSeq))
  }
}

function writeV2Input(map: YAMLMap, input: StepInputConfig | null): void {
  if (!input) {
    deleteKey(map, 'input')
    return
  }
  const inputMap = getOrCreateChildMap(map, 'input')
  if (input.placeholder?.trim()) setScalar(inputMap, 'placeholder', input.placeholder.trim())
  else deleteKey(inputMap, 'placeholder')
  if (input.allowAttachments !== undefined) {
    setScalar(inputMap, 'allow_attachments', input.allowAttachments)
  } else {
    deleteKey(inputMap, 'allow_attachments')
  }
  if (input.required !== undefined) setScalar(inputMap, 'required', input.required)
  else deleteKey(inputMap, 'required')
  if (input.choices && input.choices.length > 0) {
    setStringList(inputMap, 'choices', input.choices)
  } else {
    deleteKey(inputMap, 'choices')
  }
  pruneEmptyChildMap(map, 'input')
}

function buildStepMapV2(step: WorkflowAstStep): YAMLMap {
  const map = new YAMLMap()
  setScalar(map, 'id', step.id)
  setScalar(map, 'name', step.name)
  if (step.prefix.trim()) setScalar(map, 'prefix', step.prefix.trim())
  if (step.mode !== 'auto') setScalar(map, 'mode', step.mode)
  if (step.mode !== 'input' && step.output === 'document') setScalar(map, 'output', 'document')
  setScalar(map, 'prompt', step.prompt)
  if (step.mode === 'input' && step.input) {
    writeV2Input(map, step.input)
  }
  writeV2Routing(map, step.outcomes)
  if (step.mode !== 'input') {
    const optMap = new YAMLMap()
    if (step.reviewOf.length > 0) setStringList(optMap, 'review_of', step.reviewOf, { flow: true })
    if (step.hint.trim()) setScalar(optMap, 'model_hint', step.hint.trim())
    if (step.role.trim()) setScalar(optMap, 'role', step.role.trim())
    if (step.permission) setScalar(optMap, 'permission', step.permission)
    if (step.allowedPaths && step.allowedPaths.length > 0) {
      setStringList(optMap, 'allowed_paths', step.allowedPaths)
    }
    if (step.tools.mcp.length > 0 || step.tools.skills.length > 0) {
      const toolsMap = new YAMLMap()
      if (step.tools.mcp.length > 0) setStringList(toolsMap, 'mcp', step.tools.mcp)
      if (step.tools.skills.length > 0) setStringList(toolsMap, 'skills', step.tools.skills)
      optMap.items.push(new Pair(new Scalar('tools'), toolsMap))
    }
    if (step.host.trim() && !isLocalHostAlias(step.host)) {
      setScalar(optMap, 'host', step.host.trim())
      if (step.project.trim()) setScalar(optMap, 'project', step.project.trim())
    }
    if (optMap.items.length > 0) {
      map.items.push(new Pair(new Scalar('options'), optMap))
    }
  }
  return map
}

function buildStepMap(step: WorkflowAstStep, v2 = false): YAMLMap {
  if (v2) return buildStepMapV2(step)
  const map = new YAMLMap()
  setScalar(map, 'id', step.id)
  setScalar(map, 'name', step.name)
  if (step.by === 'you') {
    setScalar(map, 'by', 'you')
  } else {
    if (step.handIn !== 'note') setScalar(map, 'hand_in', step.handIn)
    if (step.youReview) setScalar(map, 'you_review', true)
    if (step.interactive) setScalar(map, 'interactive', true)
    if (step.reviewOf.length > 0) setStringList(map, 'review_of', step.reviewOf, { flow: true })
    if (step.hint.trim()) setScalar(map, 'hint', step.hint.trim())
    if (step.role.trim()) setScalar(map, 'role', step.role.trim())
    if (step.tools.mcp.length > 0 || step.tools.skills.length > 0) {
      const toolsMap = new YAMLMap()
      if (step.tools.mcp.length > 0) setStringList(toolsMap, 'mcp', step.tools.mcp)
      if (step.tools.skills.length > 0) setStringList(toolsMap, 'skills', step.tools.skills)
      map.items.push(new Pair(new Scalar('tools'), toolsMap))
    }
    if (step.host.trim() && !isLocalHostAlias(step.host)) {
      setScalar(map, 'host', step.host.trim())
      if (step.project.trim()) setScalar(map, 'project', step.project.trim())
    }
  }
  setScalar(map, 'prompt', step.prompt)
  const outcomesSeq = new YAMLSeq()
  for (const outcome of step.outcomes) {
    outcomesSeq.items.push(buildOutcomeMap(outcome))
  }
  map.items.push(new Pair(new Scalar('outcomes'), outcomesSeq))
  return map
}

function readStringArray(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : []
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  }
  return []
}

function readPlainTools(value: unknown): StepTools {
  const out: StepTools = { mcp: [], skills: [] }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  const rec = value as Record<string, unknown>
  if (Array.isArray(rec.mcp)) {
    out.mcp = [
      ...new Set(rec.mcp.filter((v): v is string => typeof v === 'string' && v.trim() !== '')),
    ]
  }
  if (Array.isArray(rec.skills)) {
    out.skills = [
      ...new Set(rec.skills.filter((v): v is string => typeof v === 'string' && v.trim() !== '')),
    ]
  }
  return out
}

function readPlainLocales(value: unknown): Record<string, WorkflowLocale> {
  const out: Record<string, WorkflowLocale> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [code, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const loc: WorkflowLocale = {}
    if (typeof rec.name === 'string') loc.name = rec.name
    if (typeof rec.short_name === 'string') loc.shortName = rec.short_name
    if (typeof rec.description === 'string') loc.description = rec.description
    if (typeof rec.when === 'string') loc.when = rec.when
    if (rec.steps && typeof rec.steps === 'object' && !Array.isArray(rec.steps)) {
      const steps: Record<string, string> = {}
      for (const [k, v] of Object.entries(rec.steps as Record<string, unknown>)) {
        if (typeof v === 'string') steps[k] = v
      }
      loc.steps = steps
    }
    if (rec.prefixes && typeof rec.prefixes === 'object' && !Array.isArray(rec.prefixes)) {
      const prefixes: Record<string, string> = {}
      for (const [k, v] of Object.entries(rec.prefixes as Record<string, unknown>)) {
        if (typeof v === 'string') prefixes[k] = v
      }
      loc.prefixes = prefixes
    }
    const mergedOutcomes: Record<string, Record<string, string>> = {}
    for (const sourceKey of ['outcomes', 'branches'] as const) {
      const rawMap = rec[sourceKey]
      if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) continue
      for (const [stepId, map] of Object.entries(rawMap as Record<string, unknown>)) {
        if (!map || typeof map !== 'object' || Array.isArray(map)) continue
        const named: Record<string, string> = { ...(mergedOutcomes[stepId] ?? {}) }
        for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
          if (typeof v === 'string') named[k] = v
        }
        mergedOutcomes[stepId] = named
      }
    }
    if (Object.keys(mergedOutcomes).length > 0) loc.outcomes = mergedOutcomes
    out[code] = loc
  }
  return out
}

function readPlainInput(value: unknown): StepInputConfig | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const rec = value as Record<string, unknown>
  const out: StepInputConfig = {}
  if (typeof rec.placeholder === 'string' && rec.placeholder.trim()) {
    out.placeholder = rec.placeholder.trim()
  }
  if (typeof rec.allow_attachments === 'boolean') out.allowAttachments = rec.allow_attachments
  if (typeof rec.required === 'boolean') out.required = rec.required
  if (Array.isArray(rec.choices)) {
    const choices = rec.choices
      .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      .map((v) => v.trim())
    if (choices.length > 0) out.choices = [...new Set(choices)]
  }
  return Object.keys(out).length > 0 ? out : null
}

function reachableFrom(workflow: Workflow, startId: string): Set<string> {
  const byId = new Map(workflow.steps.map((s) => [s.id, s]))
  const seen = new Set<string>([startId])
  const queue = [startId]
  while (queue.length > 0) {
    const step = byId.get(queue.shift()!)
    for (const outcome of step?.outcomes ?? []) {
      for (const target of outcome.to) {
        if (!seen.has(target) && byId.has(target)) {
          seen.add(target)
          queue.push(target)
        }
      }
    }
  }
  return seen
}

/** The steps that cannot be reached or cannot end. */
function pathProblems(workflow: Workflow): WorkflowProblem[] {
  const problems: WorkflowProblem[] = []
  const fromStart = reachableFrom(workflow, workflow.steps[0]!.id)
  workflow.steps.forEach((step, idx) => {
    if (!fromStart.has(step.id)) {
      problems.push({ at: `steps[${idx}]`, message: `step "${step.id}" is unreachable` })
    }
  })
  const endSteps = new Set(
    workflow.steps.filter((s) => s.outcomes.some((o) => o.end !== null)).map((s) => s.id),
  )
  if (endSteps.size === 0) {
    problems.push({ at: 'steps', message: 'workflow has no end (done or dropped)' })
    return problems
  }
  workflow.steps.forEach((step, idx) => {
    if (![...reachableFrom(workflow, step.id)].some((id) => endSteps.has(id))) {
      problems.push({ at: `steps[${idx}]`, message: `step "${step.id}" has no path to an end` })
    }
  })
  return problems
}

const MAX_SHOWN_PROBLEMS = 50

function validateView(
  raw: Record<string, unknown>,
  view: Omit<WorkflowAstView, 'workflow' | 'problems'>,
  maxProblems: number,
): { workflow: Workflow | null; problems: WorkflowProblem[] } {
  const problems: WorkflowProblem[] = []
  const add = (at: string, message: string) => {
    if (problems.length < maxProblems) problems.push({ at, message })
  }

  const isV2 = view.format === WORKFLOW_FORMAT_V2
  if (view.format !== WORKFLOW_FORMAT_V1 && view.format !== WORKFLOW_FORMAT_V2) {
    add('format', 'must be 1 or 2')
  }
  if (!view.name.trim()) {
    add('name', 'is required')
  } else if (view.name.trim().length > WORKFLOW_NAME_CHARS) {
    add('name', `exceeds ${WORKFLOW_NAME_CHARS} characters`)
  }
  if (view.shortName.trim().length > WORKFLOW_SHORT_NAME_CHARS) {
    add('short_name', `exceeds ${WORKFLOW_SHORT_NAME_CHARS} characters`)
  } else if (view.shortName && /[\r\n\u2028\u2029]/u.test(view.shortName)) {
    add('short_name', 'must be a single line')
  }
  if (view.description.trim().length > WORKFLOW_DESCRIPTION_CHARS) {
    add('description', `exceeds ${WORKFLOW_DESCRIPTION_CHARS} characters`)
  }
  if (view.when && /[\r\n\u2028\u2029]/u.test(view.when)) {
    add('when', 'must be a single line')
  }
  if (
    !Number.isInteger(view.sendBackLimit) ||
    view.sendBackLimit < 1 ||
    view.sendBackLimit > MAX_SEND_BACK_LIMIT
  ) {
    add(
      isV2 ? 'limits.send_back' : 'send_back_limit',
      `must be between 1 and ${MAX_SEND_BACK_LIMIT}`,
    )
  }
  const rawLimits =
    isV2 && raw.limits && typeof raw.limits === 'object' && !Array.isArray(raw.limits)
      ? (raw.limits as Record<string, unknown>)
      : null
  const rawParallel =
    isV2 && rawLimits && Object.hasOwn(rawLimits, 'parallel') ? rawLimits.parallel : undefined
  if (rawParallel !== undefined && rawParallel !== null) {
    if (
      typeof rawParallel !== 'number' ||
      !Number.isInteger(rawParallel) ||
      rawParallel < 1 ||
      rawParallel > MAX_WORKFLOW_PARALLEL
    ) {
      add('limits.parallel', `must be between 1 and ${MAX_WORKFLOW_PARALLEL}`)
    }
  }
  const rawMaxRounds = isV2
    ? rawLimits && Object.hasOwn(rawLimits, 'max_rounds')
      ? rawLimits.max_rounds
      : undefined
    : Object.hasOwn(raw, 'max_rounds')
      ? raw.max_rounds
      : undefined
  if (rawMaxRounds !== undefined && rawMaxRounds !== null) {
    if (
      typeof rawMaxRounds !== 'number' ||
      !Number.isInteger(rawMaxRounds) ||
      rawMaxRounds < 1 ||
      rawMaxRounds > MAX_WORKFLOW_ROUNDS
    ) {
      add(isV2 ? 'limits.max_rounds' : 'max_rounds', `must be between 1 and ${MAX_WORKFLOW_ROUNDS}`)
    }
  }
  const rawMaxDuration = isV2
    ? rawLimits && Object.hasOwn(rawLimits, 'max_minutes')
      ? rawLimits.max_minutes
      : undefined
    : Object.hasOwn(raw, 'max_duration_minutes')
      ? raw.max_duration_minutes
      : undefined
  if (rawMaxDuration !== undefined && rawMaxDuration !== null) {
    if (
      typeof rawMaxDuration !== 'number' ||
      !Number.isInteger(rawMaxDuration) ||
      rawMaxDuration < 1 ||
      rawMaxDuration > MAX_WORKFLOW_DURATION_MINUTES
    ) {
      add(
        isV2 ? 'limits.max_minutes' : 'max_duration_minutes',
        `must be between 1 and ${MAX_WORKFLOW_DURATION_MINUTES}`,
      )
    }
  }

  if (view.steps.length === 0) {
    add('steps', 'must have at least one step')
    return { workflow: null, problems }
  }
  if (view.steps.length > MAX_WORKFLOW_STEPS) {
    add('steps', `cannot have more than ${MAX_WORKFLOW_STEPS} steps`)
  }

  const rawSteps = Array.isArray(raw.steps) ? raw.steps : []
  const ids = new Set<string>()
  const validStepIds = new Set<string>()
  view.steps.forEach((step, idx) => {
    const at = `steps[${idx}]`
    const rawStep = rawSteps[idx]
    const rawStepObj =
      rawStep && typeof rawStep === 'object' && !Array.isArray(rawStep)
        ? (rawStep as Record<string, unknown>)
        : null
    if (!isV2 && rawStepObj && Object.hasOwn(rawStepObj, 'interactive')) {
      const rawInteractive = rawStepObj.interactive
      if (rawInteractive !== undefined && typeof rawInteractive !== 'boolean') {
        add(`${at}.interactive`, 'must be true or false')
      }
    }
    if (isV2 && rawStepObj) {
      const rawOpts =
        rawStepObj.options &&
        typeof rawStepObj.options === 'object' &&
        !Array.isArray(rawStepObj.options)
          ? (rawStepObj.options as Record<string, unknown>)
          : null
      if (rawOpts?.permission !== undefined) {
        if (typeof rawOpts.permission !== 'string' || !isStepPermissionCap(rawOpts.permission)) {
          add(`${at}.options.permission`, 'must be read-only, ask, accept-edits, or auto')
        }
      }
      if (rawOpts?.allowed_paths !== undefined) {
        if (!Array.isArray(rawOpts.allowed_paths)) {
          add(`${at}.options.allowed_paths`, 'must be a list of relative paths')
        } else if (rawOpts.allowed_paths.length > MAX_STEP_ALLOWED_PATHS) {
          add(
            `${at}.options.allowed_paths`,
            `cannot list more than ${MAX_STEP_ALLOWED_PATHS} paths`,
          )
        } else {
          rawOpts.allowed_paths.forEach((entry, pi) => {
            if (
              typeof entry !== 'string' ||
              !entry.trim() ||
              entry.length > STEP_ALLOWED_PATH_CHARS
            ) {
              add(`${at}.options.allowed_paths[${pi}]`, 'invalid relative path')
            } else if (hasUnsupportedPathPattern(entry.trim())) {
              add(
                `${at}.options.allowed_paths[${pi}]`,
                'only the wildcards *, ** and ? are supported',
              )
            }
          })
        }
      }
      if (
        rawStepObj.mode !== undefined &&
        (typeof rawStepObj.mode !== 'string' ||
          !(STEP_MODES as readonly string[]).includes(rawStepObj.mode))
      ) {
        add(`${at}.mode`, 'must be auto, input, collab or review')
      }
      if (
        rawStepObj.output !== undefined &&
        (typeof rawStepObj.output !== 'string' ||
          !(STEP_OUTPUTS as readonly string[]).includes(rawStepObj.output))
      ) {
        add(`${at}.output`, 'must be note or document')
      }
      if (rawStepObj.next !== undefined && rawStepObj.branches !== undefined) {
        add(at, 'cannot set both next and branches')
      }
      if (rawStepObj.input !== undefined && rawStepObj.input !== null && step.mode !== 'input') {
        add(`${at}.input`, 'input is only allowed when mode is input')
      }
    }
    if (!step.id || step.id.length > STEP_ID_MAX || !STEP_ID_RE.test(step.id)) {
      add(`${at}.id`, 'must be lowercase letters, numbers, and hyphens')
    } else if (ids.has(step.id)) {
      add(`${at}.id`, `duplicate step id "${step.id}"`)
    } else {
      ids.add(step.id)
      validStepIds.add(step.id)
    }
    if (!step.name.trim()) add(`${at}.name`, 'is required')
    if (step.prefix.trim().length > STEP_PREFIX_CHARS) {
      add(`${at}.prefix`, `exceeds ${STEP_PREFIX_CHARS} characters`)
    } else if (step.prefix && /[\r\n\u2028\u2029]/u.test(step.prefix)) {
      add(`${at}.prefix`, 'must be a single line')
    }
    if (!step.prompt.trim()) add(`${at}.prompt`, 'is required')
    else if (step.prompt.trim().length > STEP_PROMPT_CHARS) {
      add(`${at}.prompt`, `exceeds ${STEP_PROMPT_CHARS} characters`)
    }
    if (step.input) {
      if (step.input.placeholder && step.input.placeholder.length > STEP_INPUT_PLACEHOLDER_CHARS) {
        add(`${at}.input.placeholder`, `exceeds ${STEP_INPUT_PLACEHOLDER_CHARS} characters`)
      }
      if (step.input.choices && step.input.choices.length > MAX_STEP_INPUT_CHOICES) {
        add(`${at}.input.choices`, `cannot list more than ${MAX_STEP_INPUT_CHOICES} choices`)
      }
      step.input.choices?.forEach((c, ci) => {
        if (!c.trim() || c.length > STEP_INPUT_CHOICE_CHARS) {
          add(`${at}.input.choices[${ci}]`, `must be 1-${STEP_INPUT_CHOICE_CHARS} characters`)
        }
      })
    }
    if (step.hint.trim().length > STEP_HINT_CHARS) {
      add(isV2 ? `${at}.options.model_hint` : `${at}.hint`, `exceeds ${STEP_HINT_CHARS} characters`)
    }
    if (step.role && !TOOL_NAME_RE.test(step.role)) {
      add(isV2 ? `${at}.options.role` : `${at}.role`, 'invalid role name')
    }
    if (step.host && step.host.length > STEP_HOST_CHARS) {
      add(isV2 ? `${at}.options.host` : `${at}.host`, `exceeds ${STEP_HOST_CHARS} characters`)
    }
    if (step.project && step.project.length > STEP_PROJECT_CHARS) {
      add(
        isV2 ? `${at}.options.project` : `${at}.project`,
        `exceeds ${STEP_PROJECT_CHARS} characters`,
      )
    }
    if (step.tools.mcp.length > MAX_TOOLS) {
      add(
        isV2 ? `${at}.options.tools.mcp` : `${at}.tools.mcp`,
        `cannot list more than ${MAX_TOOLS} MCP servers`,
      )
    }
    if (step.tools.skills.length > MAX_TOOLS) {
      add(
        isV2 ? `${at}.options.tools.skills` : `${at}.tools.skills`,
        `cannot list more than ${MAX_TOOLS} skills`,
      )
    }

    if (step.by === 'you') {
      if (!isV2 && step.handIn !== 'outcome') {
        add(`${at}.hand_in`, 'manual step must use hand_in: outcome')
      }
      if (isV2 && step.output === 'document') {
        add(`${at}.output`, 'input step cannot use output: document')
      }
      if (step.youReview) add(`${at}.you_review`, 'manual step cannot also set you_review')
      if (step.interactive) add(`${at}.interactive`, 'manual step cannot set interactive')
      if (step.hint.trim())
        add(isV2 ? `${at}.options.model_hint` : `${at}.hint`, 'manual step cannot set hint')
      if (step.reviewOf.length > 0) {
        add(
          isV2 ? `${at}.options.review_of` : `${at}.review_of`,
          'manual step cannot set review_of',
        )
      }
      if (step.tools.mcp.length + step.tools.skills.length > 0) {
        add(isV2 ? `${at}.options.tools` : `${at}.tools`, 'manual step cannot declare tools')
      }
      if (step.role.trim())
        add(isV2 ? `${at}.options.role` : `${at}.role`, 'manual step cannot set role')
      if (step.host.trim() || step.project.trim()) {
        add(isV2 ? `${at}.options.host` : `${at}.host`, 'manual step cannot set remote host')
      }
      if (step.permission) {
        add(`${at}.options.permission`, 'manual step cannot set permission')
      }
      if (step.allowedPaths && step.allowedPaths.length > 0) {
        add(`${at}.options.allowed_paths`, 'manual step cannot set allowed_paths')
      }
    } else if (step.project.trim() && (!step.host.trim() || isLocalHostAlias(step.host))) {
      add(isV2 ? `${at}.options.project` : `${at}.project`, 'project requires a remote host')
    }

    const outField = isV2 ? 'branches' : 'outcomes'
    if (step.outcomes.length === 0) {
      add(`${at}.${outField}`, isV2 ? 'needs next or branches' : 'must have at least one outcome')
    } else {
      if (step.outcomes.length > MAX_OUTCOMES) {
        add(`${at}.${outField}`, `cannot have more than ${MAX_OUTCOMES} ${outField}`)
      }
      if (!isV2 && step.handIn === 'outcome' && step.outcomes.length < 2) {
        add(`${at}.outcomes`, 'hand_in: outcome requires at least 2 outcomes')
      }
      const seenOutcomes = new Set<string>()
      step.outcomes.forEach((outcome, oi) => {
        const oat = `${at}.${outField}[${oi}]`
        if (!outcome.name.trim()) add(`${oat}.${isV2 ? 'label' : 'name'}`, 'is required')
        else if (outcome.name.trim().length > OUTCOME_MAX) {
          add(`${oat}.${isV2 ? 'label' : 'name'}`, `exceeds ${OUTCOME_MAX} characters`)
        } else {
          const lower = outcome.name.trim().toLowerCase()
          if (seenOutcomes.has(lower))
            add(oat, `duplicate ${isV2 ? 'branch' : 'outcome'} "${outcome.name}"`)
          seenOutcomes.add(lower)
        }
        if (outcome.to.length === 0 && outcome.end === null) {
          add(oat, 'must set either "to" or "end"')
        }
        if (outcome.to.length > 0 && outcome.end !== null) {
          add(oat, 'cannot set both "to" and "end"')
        }
        if (
          outcome.limit !== null &&
          (!Number.isInteger(outcome.limit) ||
            outcome.limit < 1 ||
            outcome.limit > MAX_SEND_BACK_LIMIT)
        ) {
          add(`${oat}.limit`, `must be between 1 and ${MAX_SEND_BACK_LIMIT}`)
        }
      })
    }
  })

  // Build safe Workflow for layout & graph checks (deduplicating ids and filtering dangling `to` refs for layout safety).
  const uniqueSteps: WorkflowStep[] = []
  const seenIdsForGraph = new Set<string>()
  for (const step of view.steps) {
    const id = step.id || `step-${uniqueSteps.length + 1}`
    if (seenIdsForGraph.has(id)) continue
    seenIdsForGraph.add(id)
    uniqueSteps.push({
      id,
      name: step.name || id,
      ...(step.prefix.trim() ? { prefix: step.prefix.trim() } : {}),
      mode: step.mode,
      output: step.output,
      prompt: step.prompt,
      ...(step.mode === 'input' && step.input ? { input: structuredClone(step.input) } : {}),
      by: step.by,
      handIn: step.handIn,
      youReview: step.youReview,
      interactive: step.interactive === true,
      hint: step.hint.trim() || null,
      reviewOf: step.reviewOf.filter((r) => validStepIds.has(r)),
      tools: { mcp: [...step.tools.mcp], skills: [...step.tools.skills] },
      ...(step.role.trim() ? { role: step.role.trim() } : {}),
      ...(step.host.trim() && !isLocalHostAlias(step.host) ? { host: step.host.trim() } : {}),
      ...(step.project.trim() && step.host.trim() && !isLocalHostAlias(step.host)
        ? { project: step.project.trim() }
        : {}),
      outcomes: step.outcomes.map<WorkflowOutcome>((o) => ({
        name: o.name || 'Done',
        to: o.end ? [] : o.to.filter((t) => validStepIds.has(t)),
        end: o.end,
        limit: o.limit,
      })),
    })
  }

  const wfFormat: WorkflowFormat =
    view.format === WORKFLOW_FORMAT_V2 ? WORKFLOW_FORMAT_V2 : WORKFLOW_FORMAT_V1
  const workflow: Workflow | null =
    uniqueSteps.length > 0
      ? {
          format: wfFormat,
          name: view.name || 'Untitled Workflow',
          ...(view.shortName.trim() ? { shortName: view.shortName.trim() } : {}),
          description: view.description,
          ...(view.when ? { when: view.when } : {}),
          locales: readPlainLocales(raw.locales),
          sendBackLimit: view.sendBackLimit,
          ...(view.parallel !== null ? { parallel: view.parallel } : {}),
          ...(view.maxRounds !== null ? { maxRounds: view.maxRounds } : {}),
          ...(view.maxDurationMinutes !== null
            ? { maxDurationMinutes: view.maxDurationMinutes }
            : {}),
          steps: uniqueSteps,
        }
      : null

  // Graph-level checks (target existence, back-arrow rules, review_of rules, reachability, end path).
  if (workflow) {
    view.steps.forEach((step, idx) => {
      const at = `steps[${idx}]`
      step.outcomes.forEach((outcome, oi) => {
        const oat = `${at}.outcomes[${oi}]`
        for (const target of outcome.to) {
          if (!validStepIds.has(target)) add(`${oat}.to`, `unknown step "${target}"`)
        }
        const back = outcome.to.some(
          (target) => validStepIds.has(target) && stepIndex(workflow, target) <= idx,
        )
        if (outcome.limit !== null && !back) {
          add(`${oat}.limit`, 'limit is only allowed on send-back arrows')
        }
        if (back && outcome.to.length > 1) {
          add(`${oat}.to`, 'send-back arrow can only target one step')
        }
      })
      for (const target of step.reviewOf) {
        if (!validStepIds.has(target)) add(`${at}.review_of`, `unknown step "${target}"`)
        else if (target === step.id) add(`${at}.review_of`, 'step cannot review itself')
        else if (view.steps.find((s) => s.id === target)?.by === 'you') {
          add(`${at}.review_of`, `cannot review manual step "${target}"`)
        }
      }
    })

    if (problems.length === 0) {
      for (const problem of pathProblems(workflow)) add(problem.at, problem.message)
    }
  }

  return { workflow, problems }
}

/** Parses raw YAML into a structured AST view + safe DAG workflow + real-time graph validation. */
export function inspectWorkflowYaml(
  raw: string,
  maxProblems = MAX_SHOWN_PROBLEMS,
): WorkflowAstInspection {
  const { doc, error } = parseDoc(raw)
  if (!doc || error) {
    return { view: null, syntaxError: error ?? 'Invalid YAML' }
  }

  let hasComments = Boolean(doc.comment || doc.commentBefore)
  if (!hasComments) {
    visit(doc, {
      Node(_key, node) {
        if (node.comment || node.commentBefore) {
          hasComments = true
          return visit.BREAK
        }
        return undefined
      },
    })
  }

  const plain = doc.toJS({ maxAliasCount: 0 }) as Record<string, unknown> | null
  if (!plain || typeof plain !== 'object' || Array.isArray(plain)) {
    return { view: null, syntaxError: 'YAML root must be a mapping' }
  }

  const isV2 = plain.format === WORKFLOW_FORMAT_V2
  const rawLimits =
    isV2 && plain.limits && typeof plain.limits === 'object' && !Array.isArray(plain.limits)
      ? (plain.limits as Record<string, unknown>)
      : null
  const rawSteps = Array.isArray(plain.steps) ? plain.steps : []
  const rawSendBack = isV2 ? rawLimits?.send_back : plain.send_back_limit
  const sendBackLimit =
    typeof rawSendBack === 'number' && Number.isInteger(rawSendBack)
      ? rawSendBack
      : DEFAULT_SEND_BACK_LIMIT
  const rawParallelVal = isV2 ? rawLimits?.parallel : undefined
  const parallel =
    typeof rawParallelVal === 'number' &&
    Number.isInteger(rawParallelVal) &&
    rawParallelVal >= 1 &&
    rawParallelVal <= MAX_WORKFLOW_PARALLEL
      ? rawParallelVal
      : null
  const rawMaxRoundsVal = isV2 ? rawLimits?.max_rounds : plain.max_rounds
  const maxRounds =
    typeof rawMaxRoundsVal === 'number' &&
    Number.isInteger(rawMaxRoundsVal) &&
    rawMaxRoundsVal >= 1 &&
    rawMaxRoundsVal <= MAX_WORKFLOW_ROUNDS
      ? rawMaxRoundsVal
      : null
  const rawMaxDurVal = isV2 ? rawLimits?.max_minutes : plain.max_duration_minutes
  const maxDurationMinutes =
    typeof rawMaxDurVal === 'number' &&
    Number.isInteger(rawMaxDurVal) &&
    rawMaxDurVal >= 1 &&
    rawMaxDurVal <= MAX_WORKFLOW_DURATION_MINUTES
      ? rawMaxDurVal
      : null

  const steps: WorkflowAstStep[] = rawSteps.map((item, idx) => {
    const obj = (item && typeof item === 'object' && !Array.isArray(item) ? item : {}) as Record<
      string,
      unknown
    >
    const id = typeof obj.id === 'string' ? obj.id : `step-${idx + 1}`
    if (isV2) {
      const mode: StepMode =
        typeof obj.mode === 'string' && (STEP_MODES as readonly string[]).includes(obj.mode)
          ? (obj.mode as StepMode)
          : 'auto'
      const output: StepOutput =
        typeof obj.output === 'string' && (STEP_OUTPUTS as readonly string[]).includes(obj.output)
          ? (obj.output as StepOutput)
          : 'note'
      const opts =
        obj.options && typeof obj.options === 'object' && !Array.isArray(obj.options)
          ? (obj.options as Record<string, unknown>)
          : {}
      const outcomes: WorkflowAstOutcome[] = []
      if (obj.next !== undefined && obj.next !== null) {
        if (obj.next === 'done' || obj.next === 'dropped') {
          outcomes.push({ name: 'Done', to: [], end: obj.next, limit: null })
        } else {
          outcomes.push({ name: 'Done', to: readStringArray(obj.next), end: null, limit: null })
        }
      } else if (Array.isArray(obj.branches)) {
        for (const entry of obj.branches) {
          const o = (
            entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {}
          ) as Record<string, unknown>
          const end: TaskEnd | null = o.end === 'done' || o.end === 'dropped' ? o.end : null
          const limit = typeof o.limit === 'number' && Number.isInteger(o.limit) ? o.limit : null
          outcomes.push({
            name: typeof o.label === 'string' ? o.label : typeof o.name === 'string' ? o.name : '',
            to: readStringArray(o.to),
            end,
            limit,
          })
        }
      }
      const by: StepBy = mode === 'input' ? 'you' : 'agent'
      const handIn: HandIn =
        output === 'document' ? 'document' : outcomes.length >= 2 ? 'outcome' : 'note'
      return {
        id,
        name: typeof obj.name === 'string' ? obj.name : '',
        prefix: typeof obj.prefix === 'string' ? obj.prefix : '',
        mode,
        output,
        input: mode === 'input' ? readPlainInput(obj.input) : null,
        prompt: typeof obj.prompt === 'string' ? obj.prompt : '',
        by,
        handIn,
        youReview: mode === 'review',
        interactive: mode === 'collab',
        hint: typeof opts.model_hint === 'string' ? opts.model_hint : '',
        reviewOf: readStringArray(opts.review_of),
        tools: readPlainTools(opts.tools),
        role: typeof opts.role === 'string' ? opts.role : '',
        host: typeof opts.host === 'string' && !isLocalHostAlias(opts.host) ? opts.host : '',
        project: typeof opts.project === 'string' ? opts.project : '',
        ...(typeof opts.permission === 'string' && isStepPermissionCap(opts.permission)
          ? { permission: opts.permission }
          : {}),
        ...(Array.isArray(opts.allowed_paths) && opts.allowed_paths.length > 0
          ? { allowedPaths: readStringArray(opts.allowed_paths) }
          : {}),
        outcomes,
      }
    }

    const by: StepBy = obj.by === 'you' ? 'you' : 'agent'
    const rawHandIn = obj.hand_in
    const handIn: HandIn =
      rawHandIn === 'document' || rawHandIn === 'outcome' || rawHandIn === 'note'
        ? rawHandIn
        : by === 'you'
          ? 'outcome'
          : 'note'
    const youReview = obj.you_review === true
    const interactive = obj.interactive === true
    const mode: StepMode =
      by === 'you' ? 'input' : youReview ? 'review' : interactive ? 'collab' : 'auto'
    const output: StepOutput = handIn === 'document' ? 'document' : 'note'
    const rawOutcomes = Array.isArray(obj.outcomes) ? obj.outcomes : []
    const outcomes: WorkflowAstOutcome[] = rawOutcomes.map((entry) => {
      const o = (
        entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {}
      ) as Record<string, unknown>
      const end: TaskEnd | null = o.end === 'done' || o.end === 'dropped' ? o.end : null
      const limit = typeof o.limit === 'number' && Number.isInteger(o.limit) ? o.limit : null
      return {
        name: typeof o.name === 'string' ? o.name : '',
        to: readStringArray(o.to),
        end,
        limit,
      }
    })
    return {
      id,
      name: typeof obj.name === 'string' ? obj.name : '',
      prefix: '',
      mode,
      output,
      input: null,
      prompt: typeof obj.prompt === 'string' ? obj.prompt : '',
      by,
      handIn,
      youReview,
      interactive,
      hint: typeof obj.hint === 'string' ? obj.hint : '',
      reviewOf: readStringArray(obj.review_of),
      tools: readPlainTools(obj.tools),
      role: typeof obj.role === 'string' ? obj.role : '',
      host: typeof obj.host === 'string' && !isLocalHostAlias(obj.host) ? obj.host : '',
      project: typeof obj.project === 'string' ? obj.project : '',
      outcomes,
    }
  })

  const localesObj =
    plain.locales && typeof plain.locales === 'object' && !Array.isArray(plain.locales)
      ? (plain.locales as Record<string, unknown>)
      : null

  const baseView = {
    format: typeof plain.format === 'number' ? plain.format : null,
    name: typeof plain.name === 'string' ? plain.name : '',
    shortName: typeof plain.short_name === 'string' ? plain.short_name : '',
    description: typeof plain.description === 'string' ? plain.description : '',
    when: typeof plain.when === 'string' ? plain.when : '',
    sendBackLimit,
    parallel,
    maxRounds,
    maxDurationMinutes,
    localesCount: localesObj ? Object.keys(localesObj).length : 0,
    hasComments,
    steps,
  }
  const { workflow, problems } = validateView(plain, baseView, maxProblems)
  return {
    view: {
      ...baseView,
      workflow,
      problems,
    },
    syntaxError: null,
  }
}

/** Losslessly patches top-level workflow metadata without touching steps, locales or comments. */
export function patchWorkflowMeta(raw: string, patch: WorkflowAstMetaPatch): string {
  const { doc } = parseDoc(raw)
  if (!doc || !isMap(doc.contents)) return raw
  const root = doc.contents
  const v2 = isV2Root(root)

  if (patch.name !== undefined) {
    setScalar(root, 'name', patch.name)
  }
  if (patch.shortName !== undefined && v2) {
    if (patch.shortName.trim() === '') deleteKey(root, 'short_name')
    else setScalar(root, 'short_name', patch.shortName.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim())
  }
  if (patch.description !== undefined) {
    if (patch.description.trim() === '') deleteKey(root, 'description')
    else setScalar(root, 'description', patch.description)
  }
  if (patch.when !== undefined) {
    if (patch.when.trim() === '') deleteKey(root, 'when')
    else setScalar(root, 'when', patch.when.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim())
  }
  if (v2) {
    if (
      patch.sendBackLimit !== undefined ||
      patch.parallel !== undefined ||
      patch.maxRounds !== undefined ||
      patch.maxDurationMinutes !== undefined
    ) {
      const limitsMap = getOrCreateChildMap(root, 'limits')
      if (patch.sendBackLimit !== undefined) {
        const clamped = Math.max(1, Math.min(MAX_SEND_BACK_LIMIT, Math.trunc(patch.sendBackLimit)))
        if (clamped === DEFAULT_SEND_BACK_LIMIT) deleteKey(limitsMap, 'send_back')
        else setScalar(limitsMap, 'send_back', clamped)
      }
      if (patch.parallel !== undefined) {
        if (patch.parallel === null || !Number.isFinite(patch.parallel) || patch.parallel < 1) {
          deleteKey(limitsMap, 'parallel')
        } else {
          const clamped = Math.max(1, Math.min(MAX_WORKFLOW_PARALLEL, Math.trunc(patch.parallel)))
          // Write `limits.parallel` only when it differs from the default (3) so most workflows
          // stay readable on older versions of Kettu.
          if (clamped === MAX_TASK_STEPS) deleteKey(limitsMap, 'parallel')
          else setScalar(limitsMap, 'parallel', clamped)
        }
      }
      if (patch.maxRounds !== undefined) {
        if (patch.maxRounds === null || !Number.isFinite(patch.maxRounds) || patch.maxRounds < 1) {
          deleteKey(limitsMap, 'max_rounds')
        } else {
          setScalar(
            limitsMap,
            'max_rounds',
            Math.max(1, Math.min(MAX_WORKFLOW_ROUNDS, Math.trunc(patch.maxRounds))),
          )
        }
      }
      if (patch.maxDurationMinutes !== undefined) {
        if (
          patch.maxDurationMinutes === null ||
          !Number.isFinite(patch.maxDurationMinutes) ||
          patch.maxDurationMinutes < 1
        ) {
          deleteKey(limitsMap, 'max_minutes')
        } else {
          setScalar(
            limitsMap,
            'max_minutes',
            Math.max(
              1,
              Math.min(MAX_WORKFLOW_DURATION_MINUTES, Math.trunc(patch.maxDurationMinutes)),
            ),
          )
        }
      }
      pruneEmptyChildMap(root, 'limits')
    }
    return doc.toString(STRINGIFY_OPTS)
  }

  if (patch.sendBackLimit !== undefined) {
    const clamped = Math.max(1, Math.min(MAX_SEND_BACK_LIMIT, Math.trunc(patch.sendBackLimit)))
    if (clamped === DEFAULT_SEND_BACK_LIMIT && !pairOf(root, 'send_back_limit')) {
      // Leave omitted if already omitted.
    } else if (clamped === DEFAULT_SEND_BACK_LIMIT) {
      deleteKey(root, 'send_back_limit')
    } else {
      setScalar(root, 'send_back_limit', clamped)
    }
  }
  if (patch.maxRounds !== undefined) {
    if (patch.maxRounds === null || !Number.isFinite(patch.maxRounds) || patch.maxRounds < 1) {
      deleteKey(root, 'max_rounds')
    } else {
      const clamped = Math.max(1, Math.min(MAX_WORKFLOW_ROUNDS, Math.trunc(patch.maxRounds)))
      setScalar(root, 'max_rounds', clamped)
    }
  }
  if (patch.maxDurationMinutes !== undefined) {
    if (
      patch.maxDurationMinutes === null ||
      !Number.isFinite(patch.maxDurationMinutes) ||
      patch.maxDurationMinutes < 1
    ) {
      deleteKey(root, 'max_duration_minutes')
    } else {
      const clamped = Math.max(
        1,
        Math.min(MAX_WORKFLOW_DURATION_MINUTES, Math.trunc(patch.maxDurationMinutes)),
      )
      setScalar(root, 'max_duration_minutes', clamped)
    }
  }
  return doc.toString(STRINGIFY_OPTS)
}

/**
 * Reads a step's routing outcomes from either v2 (`next` / `branches`) or v1 (`outcomes`).
 */
function readStepOutcomesFromMap(stepMap: YAMLMap, v2: boolean): WorkflowAstOutcome[] {
  if (v2) {
    const nextPair = pairOf(stepMap, 'next')
    if (nextPair) {
      if (isScalar(nextPair.value)) {
        const val = String(nextPair.value.value)
        if (val === 'done' || val === 'dropped') {
          return [{ name: 'Done', to: [], end: val, limit: null }]
        }
        return val.trim() ? [{ name: 'Done', to: [val.trim()], end: null, limit: null }] : []
      }
      if (isSeq(nextPair.value)) {
        const to = nextPair.value.items
          .filter((i): i is Scalar => isScalar(i) && typeof i.value === 'string')
          .map((i) => String(i.value).trim())
          .filter(Boolean)
        return to.length > 0 ? [{ name: 'Done', to, end: null, limit: null }] : []
      }
    }
    const brPair = pairOf(stepMap, 'branches')
    if (brPair && isSeq(brPair.value)) {
      return brPair.value.items
        .filter((item): item is YAMLMap => isMap(item))
        .map((m) => {
          const labelPair = pairOf(m, 'label') ?? pairOf(m, 'name')
          const limitPair = pairOf(m, 'limit')
          const { to, end } = readOutcomeTargets(m)
          const limit =
            limitPair && isScalar(limitPair.value) && typeof limitPair.value.value === 'number'
              ? limitPair.value.value
              : null
          return {
            name: labelPair && isScalar(labelPair.value) ? String(labelPair.value.value) : '',
            to,
            end,
            limit,
          }
        })
    }
    return []
  }
  return outcomeMapsOf(stepMap).map((m) => {
    const namePair = pairOf(m, 'name')
    const limitPair = pairOf(m, 'limit')
    const { to, end } = readOutcomeTargets(m)
    const limit =
      limitPair && isScalar(limitPair.value) && typeof limitPair.value.value === 'number'
        ? limitPair.value.value
        : null
    return {
      name: namePair && isScalar(namePair.value) ? String(namePair.value.value) : '',
      to,
      end,
      limit,
    }
  })
}

function writeStepOutcomesToMap(
  stepMap: YAMLMap,
  outcomes: readonly WorkflowAstOutcome[],
  v2: boolean,
): void {
  if (v2) {
    writeV2Routing(stepMap, outcomes)
    return
  }
  const existingPair = pairOf(stepMap, 'outcomes')
  const oldItems =
    existingPair && isSeq(existingPair.value)
      ? existingPair.value.items.filter((item): item is YAMLMap => isMap(item))
      : []
  const nextSeq = new YAMLSeq()
  if (existingPair && isSeq(existingPair.value)) {
    nextSeq.comment = existingPair.value.comment
    nextSeq.commentBefore = existingPair.value.commentBefore
  }
  outcomes.forEach((outcome, i) => {
    nextSeq.items.push(buildOutcomeMap(outcome, oldItems[i], 'name'))
  })
  if (existingPair) {
    existingPair.value = nextSeq
  } else {
    stepMap.items.push(new Pair(new Scalar('outcomes'), nextSeq))
  }
}

/**
 * Losslessly patches one step in the YAML AST, preserving untouched keys, comments, locales,
 * parallel targets, `options`/`tools`/`role`/`host`/`project`, `mode`/`output`/`prefix`/`input`.
 * Renaming `id` cascades through all routing, `review_of`, and `locales` references.
 */
export function patchWorkflowStep(
  raw: string,
  stepId: string,
  patch: Partial<WorkflowAstStep>,
): string {
  const { doc } = parseDoc(raw)
  if (!doc || !isMap(doc.contents)) return raw
  const root = doc.contents
  const found = stepMapById(root, stepId)
  if (!found) return raw
  const { map } = found
  const v2 = isV2Root(root)

  if (patch.id !== undefined && patch.id !== stepId) {
    setScalar(map, 'id', patch.id)
    if (patch.id.trim()) {
      renameStepReferences(root, stepId, patch.id)
    }
  }
  if (patch.name !== undefined) setScalar(map, 'name', patch.name)
  if (patch.prompt !== undefined) setScalar(map, 'prompt', patch.prompt)

  if (v2) {
    if (patch.prefix !== undefined) {
      const clean = patch.prefix.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim()
      if (!clean) deleteKey(map, 'prefix')
      else setScalar(map, 'prefix', clean)
    }
    const existingModeVal = pairOf(map, 'mode')?.value
    const existingMode: StepMode =
      isScalar(existingModeVal) &&
      (STEP_MODES as readonly string[]).includes(String(existingModeVal.value))
        ? (String(existingModeVal.value) as StepMode)
        : 'auto'
    const nextMode: StepMode =
      patch.mode ??
      (patch.by === 'you'
        ? 'input'
        : patch.youReview === true
          ? 'review'
          : patch.interactive === true
            ? 'collab'
            : patch.by === 'agent' && existingMode === 'input'
              ? 'auto'
              : patch.youReview === false && existingMode === 'review'
                ? 'auto'
                : patch.interactive === false && existingMode === 'collab'
                  ? 'auto'
                  : existingMode)

    if (
      patch.mode !== undefined ||
      patch.by !== undefined ||
      patch.youReview !== undefined ||
      patch.interactive !== undefined
    ) {
      if (nextMode === 'auto') deleteKey(map, 'mode')
      else setScalar(map, 'mode', nextMode)
      if (nextMode === 'input') {
        deleteKey(map, 'output')
        deleteKey(map, 'options')
      } else {
        deleteKey(map, 'input')
      }
    }

    if (nextMode !== 'input') {
      const nextOutput: StepOutput | undefined =
        patch.output ??
        (patch.handIn === 'document' ? 'document' : patch.handIn ? 'note' : undefined)
      if (nextOutput !== undefined) {
        if (nextOutput === 'note') deleteKey(map, 'output')
        else setScalar(map, 'output', 'document')
      }
    }

    if (nextMode === 'input' && patch.input !== undefined) {
      writeV2Input(map, patch.input)
    }

    if (
      nextMode !== 'input' &&
      (patch.hint !== undefined ||
        patch.reviewOf !== undefined ||
        patch.role !== undefined ||
        patch.tools !== undefined ||
        patch.host !== undefined ||
        patch.project !== undefined)
    ) {
      const optMap = getOrCreateChildMap(map, 'options')
      if (patch.hint !== undefined) {
        if (patch.hint.trim() === '') deleteKey(optMap, 'model_hint')
        else setScalar(optMap, 'model_hint', patch.hint)
      }
      if (patch.reviewOf !== undefined) {
        setStringList(optMap, 'review_of', patch.reviewOf, { flow: true })
      }
      if (patch.role !== undefined) {
        if (patch.role.trim() === '') deleteKey(optMap, 'role')
        else setScalar(optMap, 'role', patch.role.trim())
      }
      if (patch.tools !== undefined) {
        const mcp = [...new Set(patch.tools.mcp.map((s) => s.trim()).filter(Boolean))]
        const skills = [...new Set(patch.tools.skills.map((s) => s.trim()).filter(Boolean))]
        if (mcp.length === 0 && skills.length === 0) {
          deleteKey(optMap, 'tools')
        } else {
          const toolsMap = getOrCreateChildMap(optMap, 'tools')
          setStringList(toolsMap, 'mcp', mcp)
          setStringList(toolsMap, 'skills', skills)
        }
      }
      if (patch.host !== undefined) {
        if (!patch.host.trim() || isLocalHostAlias(patch.host)) {
          deleteKey(optMap, 'host')
          deleteKey(optMap, 'project')
        } else {
          setScalar(optMap, 'host', patch.host.trim())
        }
      }
      if (patch.project !== undefined) {
        const hostPair = pairOf(optMap, 'host')
        const hasRemoteHost =
          hostPair &&
          isScalar(hostPair.value) &&
          !isLocalHostAlias(String(hostPair.value.value ?? ''))
        if (!hasRemoteHost || patch.project.trim() === '') {
          deleteKey(optMap, 'project')
        } else {
          setScalar(optMap, 'project', patch.project.trim())
        }
      }
      pruneEmptyChildMap(map, 'options')
    }

    if (patch.outcomes !== undefined) {
      writeV2Routing(map, patch.outcomes)
    }

    return doc.toString(STRINGIFY_OPTS)
  }

  const existingByVal = pairOf(map, 'by')?.value
  const currentBy: StepBy =
    patch.by ??
    (patch.mode === 'input'
      ? 'you'
      : patch.mode !== undefined
        ? 'agent'
        : isScalar(existingByVal) && existingByVal.value === 'you'
          ? 'you'
          : 'agent')

  const patchBy: StepBy | undefined =
    patch.by ?? (patch.mode === 'input' ? 'you' : patch.mode !== undefined ? 'agent' : undefined)
  if (patchBy !== undefined) {
    if (patchBy === 'you') {
      setScalar(map, 'by', 'you')
      // Clean agent-only fields so the file stays valid when switched to manual decision.
      deleteKey(map, 'hand_in')
      deleteKey(map, 'you_review')
      deleteKey(map, 'interactive')
      deleteKey(map, 'hint')
      deleteKey(map, 'review_of')
      deleteKey(map, 'tools')
      deleteKey(map, 'role')
      deleteKey(map, 'host')
      deleteKey(map, 'project')
    } else {
      deleteKey(map, 'by')
    }
  }

  const patchHandIn: HandIn | undefined =
    patch.handIn ??
    (patch.output === 'document' ? 'document' : patch.output === 'note' ? 'note' : undefined)
  if (patchHandIn !== undefined) {
    const defaultHand: HandIn = currentBy === 'you' ? 'outcome' : 'note'
    if (patchHandIn === defaultHand) deleteKey(map, 'hand_in')
    else setScalar(map, 'hand_in', patchHandIn)
  }

  // Ensure steps requiring >=2 outcomes (`by: you` or `hand_in: outcome`) automatically get a
  // valid second branch when toggled without an explicit `outcomes` patch.
  const existingHandVal = pairOf(map, 'hand_in')?.value
  const effectiveHandIn: HandIn =
    currentBy === 'you'
      ? 'outcome'
      : (patchHandIn ??
        (isScalar(existingHandVal) ? (String(existingHandVal.value) as HandIn) : 'note'))
  if (
    patch.outcomes === undefined &&
    (patchBy === 'you' || patchHandIn === 'outcome') &&
    effectiveHandIn === 'outcome'
  ) {
    const outPair = pairOf(map, 'outcomes')
    if (outPair && isSeq(outPair.value) && outPair.value.items.length < 2) {
      const ids = existingStepIds(root)
      const prevId = found.index > 0 ? ids[found.index - 1] : undefined
      outPair.value.items.push(
        buildOutcomeMap(
          prevId
            ? { name: 'Needs changes', to: [prevId], end: null, limit: null }
            : { name: 'Drop', to: [], end: 'dropped', limit: null },
        ),
      )
    }
  }

  const patchYouReview =
    patch.youReview ?? (patch.mode !== undefined ? patch.mode === 'review' : undefined)
  if (patchYouReview !== undefined && currentBy !== 'you') {
    if (patchYouReview) setScalar(map, 'you_review', true)
    else deleteKey(map, 'you_review')
  }

  const patchInteractive =
    patch.interactive ?? (patch.mode !== undefined ? patch.mode === 'collab' : undefined)
  if (patchInteractive !== undefined && currentBy !== 'you') {
    if (patchInteractive) setScalar(map, 'interactive', true)
    else deleteKey(map, 'interactive')
  }

  if (patch.hint !== undefined && currentBy !== 'you') {
    if (patch.hint.trim() === '') deleteKey(map, 'hint')
    else setScalar(map, 'hint', patch.hint)
  }

  if (patch.reviewOf !== undefined && currentBy !== 'you') {
    setStringList(map, 'review_of', patch.reviewOf, { flow: true })
  }

  if (patch.role !== undefined && currentBy !== 'you') {
    if (patch.role.trim() === '') deleteKey(map, 'role')
    else setScalar(map, 'role', patch.role.trim())
  }

  if (patch.tools !== undefined && currentBy !== 'you') {
    const mcp = [...new Set(patch.tools.mcp.map((s) => s.trim()).filter(Boolean))]
    const skills = [...new Set(patch.tools.skills.map((s) => s.trim()).filter(Boolean))]
    if (mcp.length === 0 && skills.length === 0) {
      deleteKey(map, 'tools')
    } else {
      const existingTools = pairOf(map, 'tools')
      const toolsMap =
        existingTools && isMap(existingTools.value) ? existingTools.value : new YAMLMap()
      setStringList(toolsMap, 'mcp', mcp)
      setStringList(toolsMap, 'skills', skills)
      if (!existingTools) {
        map.items.push(new Pair(new Scalar('tools'), toolsMap))
      } else if (!isMap(existingTools.value)) {
        existingTools.value = toolsMap
      }
    }
  }

  if (patch.host !== undefined && currentBy !== 'you') {
    if (!patch.host.trim() || isLocalHostAlias(patch.host)) {
      deleteKey(map, 'host')
      deleteKey(map, 'project')
    } else {
      setScalar(map, 'host', patch.host.trim())
    }
  }

  if (patch.project !== undefined && currentBy !== 'you') {
    const hostPair = pairOf(map, 'host')
    const hasRemoteHost =
      hostPair && isScalar(hostPair.value) && !isLocalHostAlias(String(hostPair.value.value ?? ''))
    if (!hasRemoteHost || patch.project.trim() === '') {
      deleteKey(map, 'project')
    } else {
      setScalar(map, 'project', patch.project.trim())
    }
  }

  if (patch.outcomes !== undefined) {
    writeStepOutcomesToMap(map, patch.outcomes, false)
  }

  return doc.toString(STRINGIFY_OPTS)
}

function uniqueStepId(existing: ReadonlySet<string>, prefix: string): string {
  for (let n = 1; n <= 999; n++) {
    const candidate = `${prefix}-${n}`
    if (!existing.has(candidate)) return candidate
  }
  return `${prefix}-${Date.now().toString(36)}`
}

function existingStepIds(root: YAMLMap): string[] {
  const seq = getStepsSeq(root)
  if (!seq) return []
  const ids: string[] = []
  for (const item of seq.items) {
    if (!isMap(item)) continue
    const idPair = pairOf(item, 'id')
    if (idPair && isScalar(idPair.value) && typeof idPair.value.value === 'string') {
      ids.push(idPair.value.value)
    }
  }
  return ids
}

function readOutcomeTargets(outcomeMap: YAMLMap): { to: string[]; end: TaskEnd | null } {
  const endPair = pairOf(outcomeMap, 'end')
  if (endPair && isScalar(endPair.value)) {
    const val = String(endPair.value.value)
    if (val === 'done' || val === 'dropped') return { to: [], end: val }
  }
  const toPair = pairOf(outcomeMap, 'to')
  if (!toPair) return { to: [], end: null }
  if (isScalar(toPair.value) && typeof toPair.value.value === 'string') {
    return { to: [toPair.value.value], end: null }
  }
  if (isSeq(toPair.value)) {
    const list = toPair.value.items
      .filter((i): i is Scalar => isScalar(i) && typeof i.value === 'string')
      .map((i) => String(i.value))
    return { to: list, end: null }
  }
  return { to: [], end: null }
}

/**
 * Adds a sequential step after `afterStepId` (or at the end of the workflow), cleanly rewiring
 * the primary forward edge without disturbing existing parallel fan-outs, comments, or locales.
 */
export function addWorkflowStep(
  raw: string,
  options: {
    afterStepId?: string | null
    by?: StepBy
    mode?: StepMode
    name?: string
    prompt?: string
    hint?: string
  } = {},
): { yaml: string; stepId: string } {
  const { doc } = parseDoc(raw)
  if (!doc || !isMap(doc.contents)) return { yaml: raw, stepId: '' }
  const root = doc.contents
  const seq = getStepsSeq(root)
  if (!seq) return { yaml: raw, stepId: '' }
  const v2 = isV2Root(root)

  const ids = existingStepIds(root)
  const mode: StepMode = options.mode ?? (options.by === 'you' ? 'input' : 'auto')
  const by: StepBy = mode === 'input' ? 'you' : 'agent'
  const newId = uniqueStepId(new Set(ids), mode === 'input' ? 'input' : 'step')
  const anchorIndex = options.afterStepId ? ids.indexOf(options.afterStepId) : ids.length - 1
  const insertAt = anchorIndex >= 0 ? anchorIndex + 1 : seq.items.length
  const anchorMap =
    anchorIndex >= 0 && isMap(seq.items[anchorIndex]) ? (seq.items[anchorIndex] as YAMLMap) : null
  const anchorId = anchorIndex >= 0 ? ids[anchorIndex]! : null

  let inheritedTo: string[] = []
  let inheritedEnd: TaskEnd | null = 'done'

  if (anchorMap) {
    const anchorOutcomes = readStepOutcomesFromMap(anchorMap, v2)
    const candidateIdx = anchorOutcomes.findIndex((o) => {
      if (o.end === 'done') return true
      if (o.to.length === 1) return ids.indexOf(o.to[0]!) > anchorIndex
      return false
    })
    if (candidateIdx >= 0) {
      const prev = anchorOutcomes[candidateIdx]!
      inheritedTo = [...prev.to]
      inheritedEnd = prev.end
      anchorOutcomes[candidateIdx] = {
        ...prev,
        to: [newId],
        end: null,
        limit: null,
      }
      writeStepOutcomesToMap(anchorMap, anchorOutcomes, v2)
    }
  }

  const outcomes: WorkflowAstOutcome[] = [
    {
      name: !v2 && by === 'you' ? 'Approve' : 'Done',
      to: inheritedTo,
      end: inheritedTo.length > 0 ? null : (inheritedEnd ?? 'done'),
      limit: null,
    },
  ]
  if (!v2 && by === 'you') {
    outcomes.push(
      anchorId
        ? { name: 'Revise', to: [anchorId], end: null, limit: null }
        : { name: 'Drop', to: [], end: 'dropped', limit: null },
    )
  }

  const newStep: WorkflowAstStep = {
    id: newId,
    name:
      options.name ??
      (mode === 'input'
        ? 'User input'
        : mode === 'collab'
          ? 'Collaborate'
          : mode === 'review'
            ? 'Review'
            : `Step ${ids.length + 1}`),
    prefix: '',
    mode,
    output: mode === 'review' ? 'document' : 'note',
    input: mode === 'input' ? { allowAttachments: true, required: true } : null,
    prompt:
      options.prompt ??
      (mode === 'input'
        ? 'Provide details, files, or choices to continue.'
        : 'Complete this stage and report the verified result.'),
    by,
    handIn: !v2 && by === 'you' ? 'outcome' : mode === 'review' ? 'document' : 'note',
    youReview: mode === 'review',
    interactive: mode === 'collab',
    hint: by === 'you' ? '' : (options.hint ?? ''),
    reviewOf: [],
    tools: { mcp: [], skills: [] },
    role: '',
    host: '',
    project: '',
    outcomes,
  }

  seq.items.splice(insertAt, 0, buildStepMap(newStep, v2))
  return { yaml: doc.toString(STRINGIFY_OPTS), stepId: newId }
}

/**
 * Adds a true parallel branch (`to: [a, b]` / `next: [a, b]`) starting from `fromStepId` and automatically
 * converges the new branch onto the same downstream step (or `end: done`).
 */
export function addParallelSplit(
  raw: string,
  fromStepId: string,
): { yaml: string; stepId: string } {
  const { doc } = parseDoc(raw)
  if (!doc || !isMap(doc.contents)) return { yaml: raw, stepId: '' }
  const root = doc.contents
  const seq = getStepsSeq(root)
  if (!seq) return { yaml: raw, stepId: '' }
  const v2 = isV2Root(root)

  const ids = existingStepIds(root)
  const fromIdx = ids.indexOf(fromStepId)
  if (fromIdx < 0) return { yaml: raw, stepId: '' }
  const fromMap = seq.items[fromIdx]
  if (!isMap(fromMap)) return { yaml: raw, stepId: '' }

  const fromOutcomes = readStepOutcomesFromMap(fromMap, v2)
  const primaryIdx = fromOutcomes.findIndex((o) => {
    if (o.end === 'done') return true
    return o.to.length > 0 && o.to.every((t) => ids.indexOf(t) > fromIdx)
  })
  if (primaryIdx < 0) return { yaml: raw, stepId: '' }
  const primary = fromOutcomes[primaryIdx]!

  const idSet = new Set(ids)
  const { to, end } = primary

  if (to.length >= 1) {
    const siblingId = to[0]!
    const siblingIdx = ids.indexOf(siblingId)
    const siblingMap =
      siblingIdx >= 0 && isMap(seq.items[siblingIdx]) ? (seq.items[siblingIdx] as YAMLMap) : null
    let joinTo: string[] = []
    let joinEnd: TaskEnd | null = 'done'
    if (siblingMap) {
      const sibOutcomes = readStepOutcomesFromMap(siblingMap, v2)
      const sibForward = sibOutcomes.find(
        (t) =>
          t.end === 'done' || (t.to.length > 0 && t.to.every((x) => ids.indexOf(x) > siblingIdx)),
      )
      if (sibForward) {
        joinTo = [...sibForward.to]
        joinEnd = sibForward.end
      }
    }

    const newId = uniqueStepId(idSet, 'branch')
    const lastSiblingIdx = Math.max(...to.map((t) => ids.indexOf(t)))
    const insertAt = Math.max(fromIdx + 1, lastSiblingIdx + 1)

    fromOutcomes[primaryIdx] = { ...primary, to: [...to, newId], end: null, limit: null }
    writeStepOutcomesToMap(fromMap, fromOutcomes, v2)

    const branchStep: WorkflowAstStep = {
      id: newId,
      name: `Parallel branch ${to.length + 1}`,
      prefix: '',
      mode: 'auto',
      output: 'note',
      input: null,
      prompt: 'Execute this parallel branch independently and commit before reporting.',
      by: 'agent',
      handIn: 'note',
      youReview: false,
      interactive: false,
      hint: '',
      reviewOf: [],
      tools: { mcp: [], skills: [] },
      role: '',
      host: '',
      project: '',
      outcomes: [
        {
          name: 'Done',
          to: joinTo,
          end: joinTo.length > 0 ? null : (joinEnd ?? 'done'),
          limit: null,
        },
      ],
    }

    seq.items.splice(insertAt, 0, buildStepMap(branchStep, v2))
    return { yaml: doc.toString(STRINGIFY_OPTS), stepId: newId }
  }

  const idA = uniqueStepId(idSet, 'branch')
  idSet.add(idA)
  const idB = uniqueStepId(idSet, 'branch')

  fromOutcomes[primaryIdx] = { ...primary, to: [idA, idB], end: null, limit: null }
  writeStepOutcomesToMap(fromMap, fromOutcomes, v2)

  const makeBranch = (id: string, label: string): YAMLMap =>
    buildStepMap(
      {
        id,
        name: label,
        prefix: '',
        mode: 'auto',
        output: 'note',
        input: null,
        prompt: 'Execute this parallel branch independently and commit before reporting.',
        by: 'agent',
        handIn: 'note',
        youReview: false,
        interactive: false,
        hint: '',
        reviewOf: [],
        tools: { mcp: [], skills: [] },
        role: '',
        host: '',
        project: '',
        outcomes: [{ name: 'Done', to: [], end: end ?? 'done', limit: null }],
      },
      v2,
    )

  seq.items.splice(fromIdx + 1, 0, makeBranch(idA, 'Parallel A'), makeBranch(idB, 'Parallel B'))
  return { yaml: doc.toString(STRINGIFY_OPTS), stepId: idA }
}

/**
 * Removes a step from the YAML AST and cleanly rewires incoming edges, `review_of`, and `locales`.
 */
export function removeWorkflowStep(raw: string, stepId: string): string {
  const { doc } = parseDoc(raw)
  if (!doc || !isMap(doc.contents)) return raw
  const root = doc.contents
  const seq = getStepsSeq(root)
  if (!seq || seq.items.length <= 1) return raw
  const v2 = isV2Root(root)

  const ids = existingStepIds(root)
  const idx = ids.indexOf(stepId)
  if (idx < 0) return raw
  const removedMap = isMap(seq.items[idx]) ? (seq.items[idx] as YAMLMap) : null

  let bridgeTo: string[] = []
  let bridgeEnd: TaskEnd | null = 'done'
  if (removedMap) {
    const removedOutcomes = readStepOutcomesFromMap(removedMap, v2)
    const forward = removedOutcomes.find(
      (t) => t.end !== null || t.to.some((x) => ids.indexOf(x) > idx),
    )
    if (forward) {
      bridgeTo = forward.to.filter((x) => x !== stepId)
      bridgeEnd = forward.end
    }
  }

  seq.items.splice(idx, 1)

  for (const item of seq.items) {
    if (!isMap(item)) continue
    removeReviewOfTarget(item, stepId)

    const outcomes = readStepOutcomesFromMap(item, v2)
    if (outcomes.some((o) => o.to.includes(stepId))) {
      const itemId = pairOf(item, 'id')
      const fromId = itemId && isScalar(itemId.value) ? String(itemId.value.value) : ''
      const fromIdx = ids.indexOf(fromId)
      const wasBack = fromIdx >= idx
      const nextOutcomes: WorkflowAstOutcome[] = []
      for (const out of outcomes) {
        if (!out.to.includes(stepId)) {
          nextOutcomes.push(out)
          continue
        }
        const remaining = out.to.filter((t) => t !== stepId)
        if (remaining.length > 0) {
          nextOutcomes.push({ ...out, to: remaining })
        } else if (wasBack && outcomes.length > 1) {
          continue
        } else if (bridgeTo.length > 0) {
          nextOutcomes.push({ ...out, to: [...bridgeTo], end: null, limit: null })
        } else {
          nextOutcomes.push({ ...out, to: [], end: bridgeEnd ?? 'done', limit: null })
        }
      }
      writeStepOutcomesToMap(item, nextOutcomes, v2)
    }
  }

  const localesPair = pairOf(root, 'locales')
  if (localesPair && isMap(localesPair.value)) {
    for (const langPair of localesPair.value.items) {
      if (!isMap(langPair.value)) continue
      for (const section of ['steps', 'prefixes', 'outcomes', 'branches'] as const) {
        const secPair = pairOf(langPair.value, section)
        if (secPair && isMap(secPair.value)) {
          deleteKey(secPair.value, stepId)
        }
      }
    }
  }

  return doc.toString(STRINGIFY_OPTS)
}

/** 读取某个步骤节点的 outcomes YAMLMap 列表。 */
function outcomeMapsOf(stepMap: YAMLMap): YAMLMap[] {
  const outPair = pairOf(stepMap, 'outcomes')
  if (!outPair || !isSeq(outPair.value)) return []
  return outPair.value.items.filter((item): item is YAMLMap => isMap(item))
}

/** 读取某个步骤节点的有效交付模式，用于判断是否至少需要 2 条出口（仅 format: 1 强约束）。 */
function requiresMultiOutcomes(stepMap: YAMLMap, v2: boolean): boolean {
  if (v2) return false
  const byVal = pairOf(stepMap, 'by')?.value
  if (isScalar(byVal) && byVal.value === 'you') return true
  const handVal = pairOf(stepMap, 'hand_in')?.value
  return isScalar(handVal) && handVal.value === 'outcome'
}

/** 从步骤的 review_of（v1 顶层或 v2 options.review_of）中移除指定的步骤 ID。 */
function removeReviewOfTarget(stepMap: YAMLMap, targetId: string): void {
  const cleanOn = (targetMap: YAMLMap): void => {
    const reviewPair = pairOf(targetMap, 'review_of')
    if (!reviewPair) return
    const list = isScalar(reviewPair.value)
      ? [String(reviewPair.value.value)]
      : isSeq(reviewPair.value)
        ? reviewPair.value.items.filter((i): i is Scalar => isScalar(i)).map((i) => String(i.value))
        : []
    if (list.includes(targetId)) {
      setStringList(
        targetMap,
        'review_of',
        list.filter((id) => id !== targetId),
        { flow: true },
      )
    }
  }
  cleanOn(stepMap)
  const optionsPair = pairOf(stepMap, 'options')
  if (optionsPair && isMap(optionsPair.value)) {
    cleanOn(optionsPair.value)
    pruneEmptyChildMap(stepMap, 'options')
  }
}

/**
 * Swaps a step with its neighbor, keeping comments, locales and fields. The result may break an
 * arrow, so everything outside goes through `planWorkflowStepMove`.
 */
function swapWorkflowStep(raw: string, stepId: string, dir: -1 | 1): string {
  const { doc } = parseDoc(raw)
  if (!doc || !isMap(doc.contents)) return raw
  const root = doc.contents
  const found = stepMapById(root, stepId)
  if (!found) return raw
  const nextIndex = found.index + dir
  if (nextIndex < 0 || nextIndex >= found.seq.items.length) return raw
  const v2 = isV2Root(root)

  const lo = Math.min(found.index, nextIndex)
  const hi = lo + 1
  const ids = existingStepIds(root)
  const idA = ids[lo]
  const idB = ids[hi]
  const mapA = isMap(found.seq.items[lo]) ? (found.seq.items[lo] as YAMLMap) : null
  const mapB = isMap(found.seq.items[hi]) ? (found.seq.items[hi] as YAMLMap) : null

  if (idA && idB && mapA && mapB) {
    const outcomesA = readStepOutcomesFromMap(mapA, v2)
    const outcomesB = readStepOutcomesFromMap(mapB, v2)

    const directOutAIdx = outcomesA.findIndex(
      (t) => t.end === null && t.to.length === 1 && t.to[0] === idB,
    )

    if (directOutAIdx >= 0) {
      const primaryOutBIdx = (() => {
        const fwd = outcomesB.findIndex(
          (t) => t.end === 'done' || (t.to.length > 0 && t.to.every((x) => ids.indexOf(x) > hi)),
        )
        if (fwd >= 0) return fwd
        return outcomesB.findIndex((t) => t.end !== null)
      })()

      const origB =
        primaryOutBIdx >= 0
          ? outcomesB[primaryOutBIdx]!
          : { name: 'Done', to: [] as string[], end: 'done' as TaskEnd, limit: null }
      const inheritedTo = origB.to.filter((t) => t !== idA && t !== idB)
      const inheritedEnd: TaskEnd | null = inheritedTo.length > 0 ? null : (origB.end ?? 'done')

      // 1) 上游节点（位置 < lo）原本指向 A 的前向边改指 B
      for (let i = 0; i < lo; i++) {
        const item = found.seq.items[i]
        if (!isMap(item)) continue
        const upOutcomes = readStepOutcomesFromMap(item, v2)
        let dirty = false
        const updated = upOutcomes.map((out) => {
          if (out.end !== null || !out.to.includes(idA)) return out
          dirty = true
          return { ...out, to: [...new Set(out.to.map((t) => (t === idA ? idB : t)))] }
        })
        if (dirty) writeStepOutcomesToMap(item, updated, v2)
      }

      // 2) B 的主前向出口改指 A，并清理原本退回 A 的冗余出口
      const prevUpstreamId = lo > 0 ? ids[lo - 1] : undefined
      const needMulti = requiresMultiOutcomes(mapB, v2)
      const nextOutcomesB: WorkflowAstOutcome[] = []
      outcomesB.forEach((out, i) => {
        if (i === primaryOutBIdx) {
          nextOutcomesB.push({ ...out, to: [idA], end: null, limit: null })
          return
        }
        if (out.end === null && out.to.length === 1 && out.to[0] === idA) {
          if (prevUpstreamId) {
            nextOutcomesB.push({ ...out, to: [prevUpstreamId] })
          } else if (needMulti) {
            nextOutcomesB.push({ ...out, to: [], end: 'dropped', limit: null })
          }
          return
        }
        nextOutcomesB.push(out)
      })
      writeStepOutcomesToMap(mapB, nextOutcomesB, v2)

      // 3) A 的主前向出口继承 B 原先的下游目标
      outcomesA[directOutAIdx] =
        inheritedTo.length > 0
          ? { ...outcomesA[directOutAIdx]!, to: inheritedTo, end: null, limit: null }
          : { ...outcomesA[directOutAIdx]!, to: [], end: inheritedEnd ?? 'done', limit: null }
      writeStepOutcomesToMap(mapA, outcomesA, v2)

      // 4) 若 B 原本交叉审查 A，交换后 A 位于 B 之后，自动清理失效引用
      removeReviewOfTarget(mapB, idA)
    }
  }

  const [moved] = found.seq.items.splice(found.index, 1)
  found.seq.items.splice(nextIndex, 0, moved!)
  return doc.toString(STRINGIFY_OPTS)
}

/**
 * Why a step cannot move: `parallel` when the named step would end up after one of the parallel
 * steps it starts, `links` when the move breaks the routing in another way.
 */
export type StepMoveBlock = { reason: 'parallel'; stepName: string } | { reason: 'links' }

export interface StepMovePlan {
  /** The moved workflow, or the text as given when the step stays where it is. */
  yaml: string
  block: StepMoveBlock | null
}

/** Every problem of a draft, with those `validateView` only looks for once all others are gone. */
function allProblems({ view }: WorkflowAstInspection): WorkflowProblem[] {
  if (!view) return []
  const paths = view.workflow ? pathProblems(view.workflow) : []
  const listed = new Set(view.problems.map((p) => `${p.at}\n${p.message}`))
  return [...view.problems, ...paths.filter((p) => !listed.has(`${p.at}\n${p.message}`))]
}

/**
 * Works out a step's move and allows it only when it adds no problem. Problems the draft already
 * has do not count, so an unfinished workflow can still be reordered.
 */
export function planWorkflowStepMove(raw: string, stepId: string, dir: -1 | 1): StepMovePlan {
  const yaml = swapWorkflowStep(raw, stepId, dir)
  if (yaml === raw) return { yaml, block: null }
  const before = inspectWorkflowYaml(raw, Infinity)
  const after = inspectWorkflowYaml(yaml, Infinity)
  if (!before.view || !after.view) return { yaml: raw, block: { reason: 'links' } }

  // `stepMapById` moves the first step with the id, and so does this.
  const from = before.view.steps.findIndex((s) => s.id === stepId)
  // A problem keeps its identity through the swap: its step goes by its old position, and the
  // indexes inside the step are dropped, since rerouting can remove a branch before it.
  const keyOf = ({ at, message }: WorkflowProblem, moved: boolean): string => {
    const match = /^steps\[(\d+)\](.*)$/.exec(at)
    if (!match) return `${at}\n${message}`
    const index = Number(match[1])
    const old = !moved ? index : index === from ? from + dir : index === from + dir ? from : index
    return `${old}${match[2]!.replace(/\[\d+\]/g, '[]')}\n${message}`
  }
  const known = new Map<string, number>()
  for (const problem of allProblems(before)) {
    const key = keyOf(problem, false)
    known.set(key, (known.get(key) ?? 0) + 1)
  }
  const added = allProblems(after).filter((problem) => {
    // Order alone decides which of two equal ids is reported, and a move changes no id.
    if (/^steps\[\d+\]\.id$/.test(problem.at)) return false
    const key = keyOf(problem, true)
    const left = known.get(key) ?? 0
    known.set(key, left - 1)
    return left <= 0
  })
  if (added.length === 0) return { yaml, block: null }

  const { steps } = after.view
  for (const { at } of added) {
    const index = Number(/^steps\[(\d+)\]/.exec(at)?.[1] ?? -1)
    const step = steps[index]
    const splitsBack = step?.outcomes.some(
      (o) => o.to.length > 1 && o.to.some((id) => steps.findIndex((s) => s.id === id) <= index),
    )
    if (step && splitsBack) {
      return { yaml: raw, block: { reason: 'parallel', stepName: step.name.trim() || step.id } }
    }
  }
  return { yaml: raw, block: { reason: 'links' } }
}

/** Moves a step one place up or down, or returns the text as given when that is not allowed. */
export function moveWorkflowStep(raw: string, stepId: string, dir: -1 | 1): string {
  return planWorkflowStepMove(raw, stepId, dir).yaml
}

function startOf(node: unknown): number | null {
  return isNode(node) ? (node.range?.[0] ?? null) : null
}

/** The pair a problem's field names, wherever the file's format keeps it. */
function problemPair(map: YAMLMap, key: string): Pair | undefined {
  const own = pairOf(map, key)
  if (own) return own
  if (key === 'outcomes') return pairOf(map, 'branches') ?? pairOf(map, 'next')
  if (key === 'label') return pairOf(map, 'name')
  // Checks of the flow name `review_of` and `tools` without the `options` of format 2.
  const options = pairOf(map, 'options')?.value
  return isMap(options) ? pairOf(options, key) : undefined
}

/**
 * Where in the text a problem is, as an offset: the field its path names, or the step it belongs
 * to when the field is not there. Null when nothing in the text matches or it does not parse.
 */
export function locateWorkflowProblem(raw: string, at: string): number | null {
  if (raw.length > WORKFLOW_FILE_BYTES) return null
  const doc = parseDocument(raw, { ...PARSE_OPTS, customTags: [] })
  const issue = doc.errors[0] ?? doc.warnings[0]
  if (issue) return at === '' || at === 'yaml' ? issue.pos[0] : null

  const path = [...at.matchAll(/\[(\d+)\]|([^.[\]]+)/g)].map((m) =>
    m[1] !== undefined ? Number(m[1]) : m[2]!,
  )
  const inStep = path[0] === 'steps' && typeof path[1] === 'number'
  let node: unknown = doc.contents
  let found: number | null = null
  for (const [depth, part] of path.entries()) {
    let next: number | null = null
    if (typeof part === 'number') {
      const item: unknown = isSeq(node) ? node.items[part] : undefined
      next = startOf(item)
      node = item
    } else if (isMap(node)) {
      const pair = problemPair(node, part)
      next = startOf(pair?.key)
      node = pair?.value
      // `next` holds the targets themselves, so a path into `outcomes` ends here.
      if (part === 'outcomes' && isScalar(pair?.key) && pair.key.value === 'next') return next
    }
    if (next === null) {
      if (!inStep || depth < 2) return found
      const step: unknown = getStepsSeq(doc.contents as YAMLMap)?.items[path[1] as number]
      return startOf(step)
    }
    found = next
  }
  return found
}

/** 生成与现有出口不重名的分支名称。 */
function uniqueOutcomeName(existing: readonly string[], base: string): string {
  const taken = new Set(existing.map((n) => n.trim().toLowerCase()))
  if (!taken.has(base.toLowerCase())) return base
  let n = 2
  while (taken.has(`${base} ${n}`.toLowerCase())) n++
  return `${base} ${n}`
}

/**
 * 无损建立或追加两个画布节点之间的 DAG 连线（同时支持 format: 1 与 format: 2）：
 * - 连接到终点 `end:done` / `end:dropped`；
 * - 连接到后置步骤（前向或形成并行分叉）；
 * - 连接到自身或前置步骤（退回分支）。
 */
export function connectWorkflowSteps(
  raw: string,
  sourceStepId: string,
  targetNodeId: string,
): { yaml: string; changed: boolean; kind: 'forward' | 'parallel' | 'back' | 'end' | 'noop' } {
  const { doc } = parseDoc(raw)
  if (!doc || !isMap(doc.contents)) return { yaml: raw, changed: false, kind: 'noop' }
  const root = doc.contents
  const found = stepMapById(root, sourceStepId)
  if (!found) return { yaml: raw, changed: false, kind: 'noop' }
  const v2 = isV2Root(root)

  const ids = existingStepIds(root)
  const sourceIdx = found.index
  const outcomes = readStepOutcomesFromMap(found.map, v2)
  const existingNames = outcomes.map((o) => o.name)

  // 1) 连到终点节点（end:done / end:dropped）
  if (targetNodeId === 'end:done' || targetNodeId === 'end:dropped') {
    const endKind: TaskEnd = targetNodeId === 'end:done' ? 'done' : 'dropped'
    if (outcomes.some((o) => o.end === endKind)) {
      return { yaml: raw, changed: false, kind: 'noop' }
    }
    const label =
      outcomes.length === 0
        ? endKind === 'done'
          ? 'Done'
          : 'Dropped'
        : uniqueOutcomeName(existingNames, endKind === 'done' ? 'Done' : 'Dropped')
    outcomes.push({ name: label, to: [], end: endKind, limit: null })
    writeStepOutcomesToMap(found.map, outcomes, v2)
    return { yaml: doc.toString(STRINGIFY_OPTS), changed: true, kind: 'end' }
  }

  const targetIdx = ids.indexOf(targetNodeId)
  if (targetIdx < 0) return { yaml: raw, changed: false, kind: 'noop' }

  const isBack = targetIdx <= sourceIdx

  // 2) 退回连线（指向自身或前置步骤）：保留原主路径，追加一条退回出口
  if (isBack) {
    if (outcomes.some((o) => o.to.includes(targetNodeId))) {
      return { yaml: raw, changed: false, kind: 'noop' }
    }
    outcomes.push({
      name: uniqueOutcomeName(existingNames, 'Needs revision'),
      to: [targetNodeId],
      end: null,
      limit: null,
    })
    writeStepOutcomesToMap(found.map, outcomes, v2)
    return { yaml: doc.toString(STRINGIFY_OPTS), changed: true, kind: 'back' }
  }

  // 3) 前向连线：若任意前向出口已包含该目标则无需改动
  if (outcomes.some((o) => o.to.includes(targetNodeId))) {
    return { yaml: raw, changed: false, kind: 'noop' }
  }

  const primaryIdx = (() => {
    const idx = outcomes.findIndex(
      (o) => o.end !== null || o.to.every((t) => ids.indexOf(t) > sourceIdx),
    )
    return idx >= 0 ? idx : outcomes.length > 0 ? 0 : -1
  })()

  if (primaryIdx < 0) {
    outcomes.push({ name: 'Done', to: [targetNodeId], end: null, limit: null })
    writeStepOutcomesToMap(found.map, outcomes, v2)
    return { yaml: doc.toString(STRINGIFY_OPTS), changed: true, kind: 'forward' }
  }

  const current = outcomes[primaryIdx]!
  const forwardTargets = current.to.filter((t) => ids.indexOf(t) > sourceIdx)
  if (current.end !== null || forwardTargets.length === 0) {
    outcomes[primaryIdx] = { ...current, to: [targetNodeId], end: null, limit: null }
    writeStepOutcomesToMap(found.map, outcomes, v2)
    return { yaml: doc.toString(STRINGIFY_OPTS), changed: true, kind: 'forward' }
  }

  outcomes[primaryIdx] = {
    ...current,
    to: [...forwardTargets, targetNodeId],
    end: null,
    limit: null,
  }
  writeStepOutcomesToMap(found.map, outcomes, v2)
  return { yaml: doc.toString(STRINGIFY_OPTS), changed: true, kind: 'parallel' }
}

/** Upgrades a valid `format: 1` workflow YAML to clean `format: 2` YAML while preserving locales. */
export function upgradeWorkflowYamlToV2(raw: string): string {
  const inspection = inspectWorkflowYaml(raw)
  const view = inspection.view
  if (!view || view.format === WORKFLOW_FORMAT_V2) return raw
  const { doc } = parseDoc(raw)
  if (!doc || !isMap(doc.contents)) return raw
  const root = doc.contents
  const nextRoot = new YAMLMap()
  setScalar(nextRoot, 'format', WORKFLOW_FORMAT_V2)
  setScalar(nextRoot, 'name', view.name)
  if (view.shortName.trim()) setScalar(nextRoot, 'short_name', view.shortName.trim())
  if (view.description.trim()) setScalar(nextRoot, 'description', view.description)
  if (view.when.trim()) setScalar(nextRoot, 'when', view.when)
  for (const key of ['category', 'tags']) {
    const kept = pairOf(root, key)
    if (kept) nextRoot.items.push(kept)
  }
  const limitsMap = new YAMLMap()
  if (view.sendBackLimit !== DEFAULT_SEND_BACK_LIMIT) {
    setScalar(limitsMap, 'send_back', view.sendBackLimit)
  }
  if (view.parallel !== null && view.parallel !== MAX_TASK_STEPS) {
    setScalar(limitsMap, 'parallel', view.parallel)
  }
  if (view.maxRounds !== null) setScalar(limitsMap, 'max_rounds', view.maxRounds)
  if (view.maxDurationMinutes !== null) setScalar(limitsMap, 'max_minutes', view.maxDurationMinutes)
  if (limitsMap.items.length > 0) {
    nextRoot.items.push(new Pair(new Scalar('limits'), limitsMap))
  }
  const stepsSeq = new YAMLSeq()
  for (const step of view.steps) {
    stepsSeq.items.push(buildStepMapV2(step))
  }
  nextRoot.items.push(new Pair(new Scalar('steps'), stepsSeq))
  const localesPair = pairOf(root, 'locales')
  if (localesPair) nextRoot.items.push(localesPair)
  const outDoc = new Document(nextRoot)
  outDoc.commentBefore = doc.commentBefore
  outDoc.comment = doc.comment
  return outDoc.toString(STRINGIFY_OPTS)
}

/** Serializes an in-memory `Workflow` into clean `format: 2` YAML (e.g. for "Save as my workflow"). */
export function serializeWorkflowToYamlV2(workflow: Workflow): string {
  const nextRoot = new YAMLMap()
  setScalar(nextRoot, 'format', WORKFLOW_FORMAT_V2)
  setScalar(nextRoot, 'name', workflow.name)
  if (workflow.shortName?.trim()) setScalar(nextRoot, 'short_name', workflow.shortName.trim())
  if (workflow.description.trim()) setScalar(nextRoot, 'description', workflow.description)
  if (workflow.when?.trim()) setScalar(nextRoot, 'when', workflow.when)
  if (workflow.category) setScalar(nextRoot, 'category', workflow.category)
  if (workflow.tags && workflow.tags.length > 0) {
    const tags = new YAMLSeq()
    for (const tag of workflow.tags) tags.items.push(new Scalar(tag))
    nextRoot.items.push(new Pair(new Scalar('tags'), tags))
  }
  const limitsMap = new YAMLMap()
  if (workflow.sendBackLimit !== DEFAULT_SEND_BACK_LIMIT) {
    setScalar(limitsMap, 'send_back', workflow.sendBackLimit)
  }
  if (workflow.parallel !== undefined && workflow.parallel !== MAX_TASK_STEPS) {
    setScalar(limitsMap, 'parallel', workflow.parallel)
  }
  if (workflow.maxRounds !== undefined && workflow.maxRounds !== null) {
    setScalar(limitsMap, 'max_rounds', workflow.maxRounds)
  }
  if (workflow.maxDurationMinutes !== undefined && workflow.maxDurationMinutes !== null) {
    setScalar(limitsMap, 'max_minutes', workflow.maxDurationMinutes)
  }
  if (limitsMap.items.length > 0) {
    nextRoot.items.push(new Pair(new Scalar('limits'), limitsMap))
  }
  const stepsSeq = new YAMLSeq()
  for (const step of workflow.steps) {
    stepsSeq.items.push(
      buildStepMapV2({
        id: step.id,
        name: step.name,
        prefix: step.prefix ?? '',
        mode: stepModeOf(step),
        output: stepOutputOf(step),
        input: step.input ?? null,
        prompt: step.prompt,
        by: step.by,
        handIn: step.handIn,
        youReview: step.youReview,
        interactive: step.interactive,
        hint: step.hint ?? '',
        reviewOf: [...step.reviewOf],
        tools: { mcp: [...step.tools.mcp], skills: [...step.tools.skills] },
        role: step.role ?? '',
        host: step.host ?? '',
        project: step.project ?? '',
        ...(step.permission ? { permission: step.permission } : {}),
        ...(step.allowedPaths && step.allowedPaths.length > 0
          ? { allowedPaths: [...step.allowedPaths] }
          : {}),
        outcomes: step.outcomes.map((o) => ({
          name: o.name,
          to: [...o.to],
          end: o.end,
          limit: o.limit,
        })),
      }),
    )
  }
  nextRoot.items.push(new Pair(new Scalar('steps'), stepsSeq))
  return new Document(nextRoot).toString(STRINGIFY_OPTS)
}

/** Helper to check if an outcome in a draft points back (to self or an earlier step). */
export function isDraftBackOutcome(
  workflow: Workflow | null,
  fromStepId: string,
  outcome: WorkflowAstOutcome,
): boolean {
  if (!workflow || outcome.end !== null || outcome.to.length === 0) return false
  return isBackArrow(workflow, fromStepId, {
    name: outcome.name,
    to: outcome.to,
    end: outcome.end,
    limit: outcome.limit,
  })
}
