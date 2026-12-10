// Lossless YAML AST engine for Kettu `format: 1` workflows.
// Every visual edit patches only the targeted YAML AST node via `yaml`'s `parseDocument`,
// preserving comments, key order, `locales`, `when`, `tools`, `role`, parallel `to: [...]` arrays,
// multi-outcomes, per-outcome `limit`, and cross-host `host`/`project` declarations.

import {
  Document,
  Pair,
  Scalar,
  YAMLMap,
  YAMLSeq,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  visit,
} from 'yaml'
import {
  DEFAULT_SEND_BACK_LIMIT,
  MAX_OUTCOMES,
  MAX_SEND_BACK_LIMIT,
  MAX_TOOLS,
  MAX_WORKFLOW_DURATION_MINUTES,
  MAX_WORKFLOW_ROUNDS,
  MAX_WORKFLOW_STEPS,
  STEP_HINT_CHARS,
  STEP_HOST_CHARS,
  STEP_PROJECT_CHARS,
  STEP_PROMPT_CHARS,
  WORKFLOW_DESCRIPTION_CHARS,
  WORKFLOW_FILE_BYTES,
  WORKFLOW_FORMAT,
  WORKFLOW_NAME_CHARS,
  isBackArrow,
  isLocalHostAlias,
  stepIndex,
  type HandIn,
  type StepBy,
  type StepTools,
  type TaskEnd,
  type Workflow,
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
  prompt: string
  by: StepBy
  handIn: HandIn
  youReview: boolean
  /** 可选：该步骤是否支持与用户进行多轮自由对话（默认 false）。 */
  interactive?: boolean
  hint: string
  reviewOf: string[]
  tools: StepTools
  role: string
  host: string
  project: string
  outcomes: WorkflowAstOutcome[]
}

export interface WorkflowAstMetaPatch {
  name?: string
  description?: string
  when?: string
  sendBackLimit?: number
  maxRounds?: number | null
  maxDurationMinutes?: number | null
}

export interface WorkflowAstView {
  format: number | null
  name: string
  description: string
  when: string
  sendBackLimit: number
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
  return `format: 1
name: Feature Delivery Flow
description: Plan the interface, implement and verify, then review before shipping.
steps:
  - id: plan
    name: Design & Contract
    hand_in: document
    you_review: true
    hint: Architecture and scope decisions; prefer a strong reasoning model.
    prompt: |
      Analyze the codebase and write a concise implementation plan document.
    outcomes:
      - name: Done
        to: implement
  - id: implement
    name: Implement & Test
    hint: Standard implementation and verification; a balanced model works well.
    prompt: |
      Implement the approved plan cleanly and run unit/type checks.
    outcomes:
      - name: Done
        to: review
  - id: review
    name: Cross Code Review
    hand_in: outcome
    review_of: [implement]
    hint: Cross-check with a different model or agent than the implementer.
    prompt: |
      Review the diff for regressions, edge cases and tests; send back if issues remain.
    outcomes:
      - name: Done
        end: done
      - name: Needs changes
        to: implement
`
}

function parseDoc(raw: string): { doc: Document.Parsed | null; error: string | null } {
  if (new TextEncoder().encode(raw).byteLength > WORKFLOW_FILE_BYTES) {
    return { doc: null, error: `File exceeds ${WORKFLOW_FILE_BYTES / 1024} KB limit` }
  }
  const doc = parseDocument(raw, {
    schema: 'core',
    customTags: [],
    uniqueKeys: true,
    stringKeys: true,
    prettyErrors: false,
    logLevel: 'silent',
  })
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

function replaceStepIdInScalarOrSeq(pair: Pair | undefined, oldId: string, newId: string): void {
  if (!pair) return
  if (isScalar(pair.value) && String(pair.value.value) === oldId) {
    pair.value.value = newId
  } else if (isSeq(pair.value)) {
    for (const item of pair.value.items) {
      if (isScalar(item) && String(item.value) === oldId) {
        item.value = newId
      }
    }
  }
}

function renameStepReferences(root: YAMLMap, oldId: string, newId: string): void {
  const seq = getStepsSeq(root)
  if (seq) {
    for (const item of seq.items) {
      if (!isMap(item)) continue
      replaceStepIdInScalarOrSeq(pairOf(item, 'review_of'), oldId, newId)
      const outcomesPair = pairOf(item, 'outcomes')
      if (outcomesPair && isSeq(outcomesPair.value)) {
        for (const out of outcomesPair.value.items) {
          if (!isMap(out)) continue
          replaceStepIdInScalarOrSeq(pairOf(out, 'to'), oldId, newId)
        }
      }
    }
  }
  const localesPair = pairOf(root, 'locales')
  if (localesPair && isMap(localesPair.value)) {
    for (const langPair of localesPair.value.items) {
      if (!isMap(langPair.value)) continue
      for (const section of ['steps', 'outcomes'] as const) {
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

function buildOutcomeMap(outcome: WorkflowAstOutcome, existing?: YAMLMap): YAMLMap {
  const map = existing ?? new YAMLMap()
  setScalar(map, 'name', outcome.name)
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

function buildStepMap(step: WorkflowAstStep): YAMLMap {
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
    if (typeof rec.description === 'string') loc.description = rec.description
    if (typeof rec.when === 'string') loc.when = rec.when
    if (rec.steps && typeof rec.steps === 'object' && !Array.isArray(rec.steps)) {
      const steps: Record<string, string> = {}
      for (const [k, v] of Object.entries(rec.steps as Record<string, unknown>)) {
        if (typeof v === 'string') steps[k] = v
      }
      loc.steps = steps
    }
    if (rec.outcomes && typeof rec.outcomes === 'object' && !Array.isArray(rec.outcomes)) {
      const outcomes: Record<string, Record<string, string>> = {}
      for (const [stepId, map] of Object.entries(rec.outcomes as Record<string, unknown>)) {
        if (!map || typeof map !== 'object' || Array.isArray(map)) continue
        const named: Record<string, string> = {}
        for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
          if (typeof v === 'string') named[k] = v
        }
        outcomes[stepId] = named
      }
      loc.outcomes = outcomes
    }
    out[code] = loc
  }
  return out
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

function validateView(
  raw: Record<string, unknown>,
  view: Omit<WorkflowAstView, 'workflow' | 'problems'>,
): { workflow: Workflow | null; problems: WorkflowProblem[] } {
  const problems: WorkflowProblem[] = []
  const add = (at: string, message: string) => {
    if (problems.length < 50) problems.push({ at, message })
  }

  if (view.format !== WORKFLOW_FORMAT) {
    add('format', `must be ${WORKFLOW_FORMAT}`)
  }
  if (!view.name.trim()) {
    add('name', 'is required')
  } else if (view.name.trim().length > WORKFLOW_NAME_CHARS) {
    add('name', `exceeds ${WORKFLOW_NAME_CHARS} characters`)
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
    add('send_back_limit', `must be between 1 and ${MAX_SEND_BACK_LIMIT}`)
  }
  const rawMaxRounds = Object.hasOwn(raw, 'max_rounds') ? raw.max_rounds : undefined
  if (rawMaxRounds !== undefined && rawMaxRounds !== null) {
    if (
      typeof rawMaxRounds !== 'number' ||
      !Number.isInteger(rawMaxRounds) ||
      rawMaxRounds < 1 ||
      rawMaxRounds > MAX_WORKFLOW_ROUNDS
    ) {
      add('max_rounds', `must be between 1 and ${MAX_WORKFLOW_ROUNDS}`)
    }
  }
  const rawMaxDuration = Object.hasOwn(raw, 'max_duration_minutes')
    ? raw.max_duration_minutes
    : undefined
  if (rawMaxDuration !== undefined && rawMaxDuration !== null) {
    if (
      typeof rawMaxDuration !== 'number' ||
      !Number.isInteger(rawMaxDuration) ||
      rawMaxDuration < 1 ||
      rawMaxDuration > MAX_WORKFLOW_DURATION_MINUTES
    ) {
      add('max_duration_minutes', `must be between 1 and ${MAX_WORKFLOW_DURATION_MINUTES}`)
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
    if (
      rawStep &&
      typeof rawStep === 'object' &&
      !Array.isArray(rawStep) &&
      Object.hasOwn(rawStep, 'interactive')
    ) {
      const rawInteractive = (rawStep as Record<string, unknown>).interactive
      if (rawInteractive !== undefined && typeof rawInteractive !== 'boolean') {
        add(`${at}.interactive`, 'must be true or false')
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
    if (!step.prompt.trim()) add(`${at}.prompt`, 'is required')
    else if (step.prompt.trim().length > STEP_PROMPT_CHARS) {
      add(`${at}.prompt`, `exceeds ${STEP_PROMPT_CHARS} characters`)
    }
    if (step.hint.trim().length > STEP_HINT_CHARS) {
      add(`${at}.hint`, `exceeds ${STEP_HINT_CHARS} characters`)
    }
    if (step.role && !TOOL_NAME_RE.test(step.role)) {
      add(`${at}.role`, 'invalid role name')
    }
    if (step.host && step.host.length > STEP_HOST_CHARS) {
      add(`${at}.host`, `exceeds ${STEP_HOST_CHARS} characters`)
    }
    if (step.project && step.project.length > STEP_PROJECT_CHARS) {
      add(`${at}.project`, `exceeds ${STEP_PROJECT_CHARS} characters`)
    }
    if (step.tools.mcp.length > MAX_TOOLS) {
      add(`${at}.tools.mcp`, `cannot list more than ${MAX_TOOLS} MCP servers`)
    }
    if (step.tools.skills.length > MAX_TOOLS) {
      add(`${at}.tools.skills`, `cannot list more than ${MAX_TOOLS} skills`)
    }

    if (step.by === 'you') {
      if (step.handIn !== 'outcome') add(`${at}.hand_in`, 'manual step must use hand_in: outcome')
      if (step.youReview) add(`${at}.you_review`, 'manual step cannot also set you_review')
      if (step.interactive) add(`${at}.interactive`, 'manual step cannot set interactive')
      if (step.hint.trim()) add(`${at}.hint`, 'manual step cannot set hint')
      if (step.reviewOf.length > 0) add(`${at}.review_of`, 'manual step cannot set review_of')
      if (step.tools.mcp.length + step.tools.skills.length > 0) {
        add(`${at}.tools`, 'manual step cannot declare tools')
      }
      if (step.role.trim()) add(`${at}.role`, 'manual step cannot set role')
      if (step.host.trim() || step.project.trim()) {
        add(`${at}.host`, 'manual step cannot set remote host')
      }
    } else if (step.project.trim() && (!step.host.trim() || isLocalHostAlias(step.host))) {
      add(`${at}.project`, 'project requires a remote host')
    }

    if (step.outcomes.length === 0) {
      add(`${at}.outcomes`, 'must have at least one outcome')
    } else {
      if (step.outcomes.length > MAX_OUTCOMES) {
        add(`${at}.outcomes`, `cannot have more than ${MAX_OUTCOMES} outcomes`)
      }
      if (step.handIn === 'outcome' && step.outcomes.length < 2) {
        add(`${at}.outcomes`, 'hand_in: outcome requires at least 2 outcomes')
      }
      const seenOutcomes = new Set<string>()
      step.outcomes.forEach((outcome, oi) => {
        const oat = `${at}.outcomes[${oi}]`
        if (!outcome.name.trim()) add(`${oat}.name`, 'is required')
        else if (outcome.name.trim().length > OUTCOME_MAX) {
          add(`${oat}.name`, `exceeds ${OUTCOME_MAX} characters`)
        } else {
          const lower = outcome.name.trim().toLowerCase()
          if (seenOutcomes.has(lower)) add(oat, `duplicate outcome "${outcome.name}"`)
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
      prompt: step.prompt,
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

  const workflow: Workflow | null =
    uniqueSteps.length > 0
      ? {
          format: WORKFLOW_FORMAT,
          name: view.name || 'Untitled Workflow',
          description: view.description,
          ...(view.when ? { when: view.when } : {}),
          locales: readPlainLocales(raw.locales),
          sendBackLimit: view.sendBackLimit,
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
      const fromStart = reachableFrom(workflow, workflow.steps[0]!.id)
      workflow.steps.forEach((step, idx) => {
        if (!fromStart.has(step.id)) add(`steps[${idx}]`, `step "${step.id}" is unreachable`)
      })
      const endSteps = new Set(
        workflow.steps.filter((s) => s.outcomes.some((o) => o.end !== null)).map((s) => s.id),
      )
      if (endSteps.size === 0) {
        add('steps', 'workflow has no end (done or dropped)')
      } else {
        workflow.steps.forEach((step, idx) => {
          const canEnd = [...reachableFrom(workflow, step.id)].some((id) => endSteps.has(id))
          if (!canEnd) add(`steps[${idx}]`, `step "${step.id}" has no path to an end`)
        })
      }
    }
  }

  return { workflow, problems }
}

/** Parses raw YAML into a structured AST view + safe DAG workflow + real-time graph validation. */
export function inspectWorkflowYaml(raw: string): WorkflowAstInspection {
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

  const rawSteps = Array.isArray(plain.steps) ? plain.steps : []
  const sendBackLimit =
    typeof plain.send_back_limit === 'number' && Number.isInteger(plain.send_back_limit)
      ? plain.send_back_limit
      : DEFAULT_SEND_BACK_LIMIT
  const maxRounds =
    typeof plain.max_rounds === 'number' &&
    Number.isInteger(plain.max_rounds) &&
    plain.max_rounds >= 1 &&
    plain.max_rounds <= MAX_WORKFLOW_ROUNDS
      ? plain.max_rounds
      : null
  const maxDurationMinutes =
    typeof plain.max_duration_minutes === 'number' &&
    Number.isInteger(plain.max_duration_minutes) &&
    plain.max_duration_minutes >= 1 &&
    plain.max_duration_minutes <= MAX_WORKFLOW_DURATION_MINUTES
      ? plain.max_duration_minutes
      : null

  const steps: WorkflowAstStep[] = rawSteps.map((item, idx) => {
    const obj = (item && typeof item === 'object' && !Array.isArray(item) ? item : {}) as Record<
      string,
      unknown
    >
    const id = typeof obj.id === 'string' ? obj.id : `step-${idx + 1}`
    const by: StepBy = obj.by === 'you' ? 'you' : 'agent'
    const rawHandIn = obj.hand_in
    const handIn: HandIn =
      rawHandIn === 'document' || rawHandIn === 'outcome' || rawHandIn === 'note'
        ? rawHandIn
        : by === 'you'
          ? 'outcome'
          : 'note'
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
      prompt: typeof obj.prompt === 'string' ? obj.prompt : '',
      by,
      handIn,
      youReview: obj.you_review === true,
      interactive: obj.interactive === true,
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
    description: typeof plain.description === 'string' ? plain.description : '',
    when: typeof plain.when === 'string' ? plain.when : '',
    sendBackLimit,
    maxRounds,
    maxDurationMinutes,
    localesCount: localesObj ? Object.keys(localesObj).length : 0,
    hasComments,
    steps,
  }
  const { workflow, problems } = validateView(plain, baseView)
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

  if (patch.name !== undefined) {
    setScalar(root, 'name', patch.name)
  }
  if (patch.description !== undefined) {
    if (patch.description.trim() === '') deleteKey(root, 'description')
    else setScalar(root, 'description', patch.description)
  }
  if (patch.when !== undefined) {
    if (patch.when.trim() === '') deleteKey(root, 'when')
    else setScalar(root, 'when', patch.when.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim())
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
 * Losslessly patches one step in the YAML AST, preserving untouched keys, comments, locales,
 * parallel `to: [...]` arrays, `tools`, `role`, and `host`/`project`.
 * Renaming `id` cascades through all `to`, `review_of`, and `locales` references.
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

  if (patch.id !== undefined && patch.id !== stepId) {
    setScalar(map, 'id', patch.id)
    if (patch.id.trim()) {
      renameStepReferences(root, stepId, patch.id)
    }
  }
  if (patch.name !== undefined) setScalar(map, 'name', patch.name)
  if (patch.prompt !== undefined) setScalar(map, 'prompt', patch.prompt)

  const existingByVal = pairOf(map, 'by')?.value
  const currentBy: StepBy =
    patch.by ?? (isScalar(existingByVal) && existingByVal.value === 'you' ? 'you' : 'agent')

  if (patch.by !== undefined) {
    if (patch.by === 'you') {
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

  if (patch.handIn !== undefined) {
    const defaultHand: HandIn = currentBy === 'you' ? 'outcome' : 'note'
    if (patch.handIn === defaultHand) deleteKey(map, 'hand_in')
    else setScalar(map, 'hand_in', patch.handIn)
  }

  // Ensure steps requiring >=2 outcomes (`by: you` or `hand_in: outcome`) automatically get a
  // valid second branch when toggled without an explicit `outcomes` patch.
  const existingHandVal = pairOf(map, 'hand_in')?.value
  const effectiveHandIn: HandIn =
    currentBy === 'you'
      ? 'outcome'
      : (patch.handIn ??
        (isScalar(existingHandVal) ? (String(existingHandVal.value) as HandIn) : 'note'))
  if (
    patch.outcomes === undefined &&
    (patch.by === 'you' || patch.handIn === 'outcome') &&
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

  if (patch.youReview !== undefined && currentBy !== 'you') {
    if (patch.youReview) setScalar(map, 'you_review', true)
    else deleteKey(map, 'you_review')
  }

  if (patch.interactive !== undefined && currentBy !== 'you') {
    if (patch.interactive) setScalar(map, 'interactive', true)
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
    const existingPair = pairOf(map, 'outcomes')
    const oldItems =
      existingPair && isSeq(existingPair.value)
        ? existingPair.value.items.filter((item): item is YAMLMap => isMap(item))
        : []
    const nextSeq = new YAMLSeq()
    if (existingPair && isSeq(existingPair.value)) {
      nextSeq.comment = existingPair.value.comment
      nextSeq.commentBefore = existingPair.value.commentBefore
    }
    patch.outcomes.forEach((outcome, i) => {
      const reuse = oldItems[i]
      nextSeq.items.push(buildOutcomeMap(outcome, reuse))
    })
    if (existingPair) {
      existingPair.value = nextSeq
    } else {
      map.items.push(new Pair(new Scalar('outcomes'), nextSeq))
    }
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

  const ids = existingStepIds(root)
  const by: StepBy = options.by ?? 'agent'
  const newId = uniqueStepId(new Set(ids), by === 'you' ? 'decision' : 'step')
  const anchorIndex = options.afterStepId ? ids.indexOf(options.afterStepId) : ids.length - 1
  const insertAt = anchorIndex >= 0 ? anchorIndex + 1 : seq.items.length
  const anchorMap =
    anchorIndex >= 0 && isMap(seq.items[anchorIndex]) ? (seq.items[anchorIndex] as YAMLMap) : null
  const anchorId = anchorIndex >= 0 ? ids[anchorIndex]! : null

  let inheritedTo: string[] = []
  let inheritedEnd: TaskEnd | null = 'done'

  if (anchorMap) {
    const outcomesPair = pairOf(anchorMap, 'outcomes')
    if (outcomesPair && isSeq(outcomesPair.value)) {
      // Find first forward outcome (single target or end: done) to insert cleanly inline.
      const candidate = outcomesPair.value.items.find((item): item is YAMLMap => {
        if (!isMap(item)) return false
        const { to, end } = readOutcomeTargets(item)
        if (end === 'done') return true
        if (to.length === 1) {
          const targetIdx = ids.indexOf(to[0]!)
          return targetIdx > anchorIndex
        }
        return false
      })
      if (candidate) {
        const prev = readOutcomeTargets(candidate)
        inheritedTo = prev.to
        inheritedEnd = prev.end
        deleteKey(candidate, 'end')
        deleteKey(candidate, 'limit')
        setScalar(candidate, 'to', newId)
      }
    }
  }

  const outcomes: WorkflowAstOutcome[] = [
    {
      name: by === 'you' ? 'Approve' : 'Done',
      to: inheritedTo,
      end: inheritedTo.length > 0 ? null : (inheritedEnd ?? 'done'),
      limit: null,
    },
  ]
  if (by === 'you') {
    outcomes.push(
      anchorId
        ? { name: 'Revise', to: [anchorId], end: null, limit: null }
        : { name: 'Drop', to: [], end: 'dropped', limit: null },
    )
  }

  const newStep: WorkflowAstStep = {
    id: newId,
    name: options.name ?? (by === 'you' ? 'Manual decision' : `Step ${ids.length + 1}`),
    prompt:
      options.prompt ??
      (by === 'you'
        ? 'Review upstream outputs and decide whether to proceed or send back.'
        : 'Complete this stage and report the verified result.'),
    by,
    handIn: by === 'you' ? 'outcome' : 'note',
    youReview: false,
    interactive: false,
    hint: by === 'you' ? '' : (options.hint ?? ''),
    reviewOf: [],
    tools: { mcp: [], skills: [] },
    role: '',
    host: '',
    project: '',
    outcomes,
  }

  seq.items.splice(insertAt, 0, buildStepMap(newStep))
  return { yaml: doc.toString(STRINGIFY_OPTS), stepId: newId }
}

/**
 * Adds a true parallel branch (`to: [a, b]`) starting from `fromStepId` and automatically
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

  const ids = existingStepIds(root)
  const fromIdx = ids.indexOf(fromStepId)
  if (fromIdx < 0) return { yaml: raw, stepId: '' }
  const fromMap = seq.items[fromIdx]
  if (!isMap(fromMap)) return { yaml: raw, stepId: '' }

  const outcomesPair = pairOf(fromMap, 'outcomes')
  if (!outcomesPair || !isSeq(outcomesPair.value)) return { yaml: raw, stepId: '' }

  const primary = outcomesPair.value.items.find((item): item is YAMLMap => {
    if (!isMap(item)) return false
    const { to, end } = readOutcomeTargets(item)
    if (end === 'done') return true
    return to.length > 0 && to.every((t) => ids.indexOf(t) > fromIdx)
  })
  if (!primary) return { yaml: raw, stepId: '' }

  const idSet = new Set(ids)
  const { to, end } = readOutcomeTargets(primary)

  if (to.length >= 1) {
    // Expand existing forward target(s) into a parallel fan-out array `to: [existing..., newBranch]`.
    const siblingId = to[0]!
    const siblingIdx = ids.indexOf(siblingId)
    const siblingMap =
      siblingIdx >= 0 && isMap(seq.items[siblingIdx]) ? (seq.items[siblingIdx] as YAMLMap) : null
    let joinTo: string[] = []
    let joinEnd: TaskEnd | null = 'done'
    if (siblingMap) {
      const sibOutcomes = pairOf(siblingMap, 'outcomes')
      if (sibOutcomes && isSeq(sibOutcomes.value)) {
        const sibForward = sibOutcomes.value.items.find((item): item is YAMLMap => {
          if (!isMap(item)) return false
          const t = readOutcomeTargets(item)
          return (
            t.end === 'done' || (t.to.length > 0 && t.to.every((x) => ids.indexOf(x) > siblingIdx))
          )
        })
        if (sibForward) {
          const t = readOutcomeTargets(sibForward)
          joinTo = t.to
          joinEnd = t.end
        }
      }
    }

    const newId = uniqueStepId(idSet, 'branch')
    const lastSiblingIdx = Math.max(...to.map((t) => ids.indexOf(t)))
    const insertAt = Math.max(fromIdx + 1, lastSiblingIdx + 1)

    setStringList(primary, 'to', [...to, newId], { flow: true })
    deleteKey(primary, 'end')
    deleteKey(primary, 'limit')

    const branchStep: WorkflowAstStep = {
      id: newId,
      name: `Parallel branch ${to.length + 1}`,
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

    seq.items.splice(insertAt, 0, buildStepMap(branchStep))
    return { yaml: doc.toString(STRINGIFY_OPTS), stepId: newId }
  }

  // `fromStepId` currently ends the workflow (`end: done`) -> create two parallel branches ending at `done`.
  const idA = uniqueStepId(idSet, 'branch')
  idSet.add(idA)
  const idB = uniqueStepId(idSet, 'branch')

  deleteKey(primary, 'end')
  deleteKey(primary, 'limit')
  setStringList(primary, 'to', [idA, idB], { flow: true })

  const makeBranch = (id: string, label: string): YAMLMap =>
    buildStepMap({
      id,
      name: label,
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
    })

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

  const ids = existingStepIds(root)
  const idx = ids.indexOf(stepId)
  if (idx < 0) return raw
  const removedMap = isMap(seq.items[idx]) ? (seq.items[idx] as YAMLMap) : null

  // Determine the removed step's primary forward continuation to bridge incoming edges.
  let bridgeTo: string[] = []
  let bridgeEnd: TaskEnd | null = 'done'
  if (removedMap) {
    const outPair = pairOf(removedMap, 'outcomes')
    if (outPair && isSeq(outPair.value)) {
      const forward = outPair.value.items.find((item): item is YAMLMap => {
        if (!isMap(item)) return false
        const t = readOutcomeTargets(item)
        return t.end !== null || t.to.some((x) => ids.indexOf(x) > idx)
      })
      if (forward) {
        const t = readOutcomeTargets(forward)
        bridgeTo = t.to.filter((x) => x !== stepId)
        bridgeEnd = t.end
      }
    }
  }

  seq.items.splice(idx, 1)

  for (const item of seq.items) {
    if (!isMap(item)) continue
    // Clean review_of
    const reviewPair = pairOf(item, 'review_of')
    if (reviewPair) {
      const list = isScalar(reviewPair.value)
        ? [String(reviewPair.value.value)]
        : isSeq(reviewPair.value)
          ? reviewPair.value.items
              .filter((i): i is Scalar => isScalar(i))
              .map((i) => String(i.value))
          : []
      if (list.includes(stepId)) {
        setStringList(
          item,
          'review_of',
          list.filter((id) => id !== stepId),
          { flow: true },
        )
      }
    }

    // Rewire outcomes referencing removed stepId
    const outcomesPair = pairOf(item, 'outcomes')
    if (outcomesPair && isSeq(outcomesPair.value)) {
      const nextOutcomes: YAMLMap[] = []
      const allMaps = outcomesPair.value.items.filter((o): o is YAMLMap => isMap(o))
      for (const outMap of allMaps) {
        const { to } = readOutcomeTargets(outMap)
        if (!to.includes(stepId)) {
          nextOutcomes.push(outMap)
          continue
        }
        const remaining = to.filter((t) => t !== stepId)
        const itemId = pairOf(item, 'id')
        const fromId = itemId && isScalar(itemId.value) ? String(itemId.value.value) : ''
        const fromIdx = ids.indexOf(fromId)
        const wasBack = fromIdx >= idx

        if (remaining.length > 0) {
          setStringList(outMap, 'to', remaining, { singleAsScalar: true, flow: true })
          nextOutcomes.push(outMap)
        } else if (wasBack && allMaps.length > 1) {
          // Drop redundant send-back arrow pointing solely at the deleted step.
          continue
        } else if (bridgeTo.length > 0) {
          setStringList(outMap, 'to', bridgeTo, { singleAsScalar: true, flow: true })
          deleteKey(outMap, 'end')
          deleteKey(outMap, 'limit')
          nextOutcomes.push(outMap)
        } else {
          deleteKey(outMap, 'to')
          deleteKey(outMap, 'limit')
          setScalar(outMap, 'end', bridgeEnd ?? 'done')
          nextOutcomes.push(outMap)
        }
      }
      outcomesPair.value.items = nextOutcomes
    }
  }

  // Clean orphaned locale entries for the removed step so strict locale checks remain green.
  const localesPair = pairOf(root, 'locales')
  if (localesPair && isMap(localesPair.value)) {
    for (const langPair of localesPair.value.items) {
      if (!isMap(langPair.value)) continue
      for (const section of ['steps', 'outcomes'] as const) {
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

/** 读取某个步骤节点的有效交付模式，用于判断是否至少需要 2 条出口。 */
function requiresMultiOutcomes(stepMap: YAMLMap): boolean {
  const byVal = pairOf(stepMap, 'by')?.value
  if (isScalar(byVal) && byVal.value === 'you') return true
  const handVal = pairOf(stepMap, 'hand_in')?.value
  return isScalar(handVal) && handVal.value === 'outcome'
}

/** 从步骤的 review_of 中移除指定的步骤 ID，避免互换位置后审查后续步骤报错。 */
function removeReviewOfTarget(stepMap: YAMLMap, targetId: string): void {
  const reviewPair = pairOf(stepMap, 'review_of')
  if (!reviewPair) return
  const list = isScalar(reviewPair.value)
    ? [String(reviewPair.value.value)]
    : isSeq(reviewPair.value)
      ? reviewPair.value.items.filter((i): i is Scalar => isScalar(i)).map((i) => String(i.value))
      : []
  if (list.includes(targetId)) {
    setStringList(
      stepMap,
      'review_of',
      list.filter((id) => id !== targetId),
      { flow: true },
    )
  }
}

/**
 * 交换相邻步骤的位置，同时保留所有注释、locales 及字段：
 * - 若两步为并行兄弟（前一步未直接单链指向后一步），仅交换声明顺序，不扰动并行拓扑；
 * - 若前一步直接单链指向后一步（线性相邻 `A -> B`），自动重接上游与 `A / B` 之间的主前向连线，
 *   并清理互换后失效的 `review_of` 与重复回指，避免上移/下移节点导致箭头倒置报错。
 */
export function moveWorkflowStep(raw: string, stepId: string, dir: -1 | 1): string {
  const { doc } = parseDoc(raw)
  if (!doc || !isMap(doc.contents)) return raw
  const root = doc.contents
  const found = stepMapById(root, stepId)
  if (!found) return raw
  const nextIndex = found.index + dir
  if (nextIndex < 0 || nextIndex >= found.seq.items.length) return raw

  const lo = Math.min(found.index, nextIndex)
  const hi = lo + 1
  const ids = existingStepIds(root)
  const idA = ids[lo]
  const idB = ids[hi]
  const mapA = isMap(found.seq.items[lo]) ? (found.seq.items[lo] as YAMLMap) : null
  const mapB = isMap(found.seq.items[hi]) ? (found.seq.items[hi] as YAMLMap) : null

  if (idA && idB && mapA && mapB) {
    const outcomesA = outcomeMapsOf(mapA)
    const outcomesB = outcomeMapsOf(mapB)

    // 仅当 A 存在直接单链前向边 `to: B` 时视为串行相邻互换，需要智能重接线。
    const directOutA = outcomesA.find((m) => {
      const t = readOutcomeTargets(m)
      return t.end === null && t.to.length === 1 && t.to[0] === idB
    })

    if (directOutA) {
      // 找 B 的主前向出口（优先指向后置步骤或 end: done）
      const primaryOutB =
        outcomesB.find((m) => {
          const t = readOutcomeTargets(m)
          if (t.end === 'done') return true
          return t.to.length > 0 && t.to.every((x) => ids.indexOf(x) > hi)
        }) ??
        outcomesB.find((m) => {
          const t = readOutcomeTargets(m)
          return t.end !== null
        })

      const origB = primaryOutB
        ? readOutcomeTargets(primaryOutB)
        : { to: [], end: 'done' as TaskEnd }
      const inheritedTo = origB.to.filter((t) => t !== idA && t !== idB)
      const inheritedEnd: TaskEnd | null = inheritedTo.length > 0 ? null : (origB.end ?? 'done')

      // 1) 上游节点（位置 < lo）原本指向 A 的前向边改指 B
      for (let i = 0; i < lo; i++) {
        const item = found.seq.items[i]
        if (!isMap(item)) continue
        for (const outMap of outcomeMapsOf(item)) {
          const { to, end } = readOutcomeTargets(outMap)
          if (end !== null || !to.includes(idA)) continue
          const replaced = [...new Set(to.map((t) => (t === idA ? idB : t)))]
          setStringList(outMap, 'to', replaced, { singleAsScalar: true, flow: true })
        }
      }

      // 2) B 的主前向出口改指 A
      if (primaryOutB) {
        deleteKey(primaryOutB, 'end')
        deleteKey(primaryOutB, 'limit')
        setStringList(primaryOutB, 'to', [idA], { singleAsScalar: true, flow: true })
      }

      // 3) A 的主前向出口继承 B 原先的下游目标
      if (inheritedTo.length > 0) {
        deleteKey(directOutA, 'end')
        deleteKey(directOutA, 'limit')
        setStringList(directOutA, 'to', inheritedTo, { singleAsScalar: true, flow: true })
      } else {
        deleteKey(directOutA, 'to')
        deleteKey(directOutA, 'limit')
        setScalar(directOutA, 'end', inheritedEnd ?? 'done')
      }

      // 4) 若 B 原本有退回出口指向 A（现 A 在 B 之后，且主出口已指向 A），将其重定向上游或置为放弃，避免重复出口
      const outPairB = pairOf(mapB, 'outcomes')
      if (outPairB && isSeq(outPairB.value)) {
        const prevUpstreamId = lo > 0 ? ids[lo - 1] : undefined
        const needMulti = requiresMultiOutcomes(mapB)
        const nextItems: unknown[] = []
        for (const rawItem of outPairB.value.items) {
          if (!isMap(rawItem) || rawItem === primaryOutB) {
            nextItems.push(rawItem)
            continue
          }
          const t = readOutcomeTargets(rawItem)
          if (t.end === null && t.to.length === 1 && t.to[0] === idA) {
            if (prevUpstreamId) {
              setStringList(rawItem, 'to', [prevUpstreamId], { singleAsScalar: true, flow: true })
              nextItems.push(rawItem)
            } else if (needMulti) {
              deleteKey(rawItem, 'to')
              deleteKey(rawItem, 'limit')
              setScalar(rawItem, 'end', 'dropped')
              nextItems.push(rawItem)
            }
            // 普通单出口步骤不再保留重复回指分支
            continue
          }
          nextItems.push(rawItem)
        }
        outPairB.value.items = nextItems
      }

      // 5) 若 B 原本交叉审查 A，交换后 A 位于 B 之后，自动清理失效引用
      removeReviewOfTarget(mapB, idA)
    }
  }

  const [moved] = found.seq.items.splice(found.index, 1)
  found.seq.items.splice(nextIndex, 0, moved!)
  return doc.toString(STRINGIFY_OPTS)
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
 * 无损建立或追加两个画布节点之间的 DAG 连线：
 * - 连接到终点 `end:done` / `end:dropped`：若已有同终点出口则保持不变，否则新增或切换终点出口；
 * - 连接到后置步骤（前向）：复用源步骤的主前向出口，将目标追加进 `to`（支持自动形成并行分叉 `to: [a, b]`）；
 * - 连接到自身或前置步骤（退回）：新增一条退回分支（保留原主前向路径不被覆盖）。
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

  const ids = existingStepIds(root)
  const sourceIdx = found.index
  let outcomesPair = pairOf(found.map, 'outcomes')
  if (!outcomesPair || !isSeq(outcomesPair.value)) {
    const seq = new YAMLSeq()
    found.map.set('outcomes', seq)
    outcomesPair = pairOf(found.map, 'outcomes')!
  }
  const outcomesSeq = outcomesPair.value as YAMLSeq
  const outcomeMaps = outcomesSeq.items.filter((item): item is YAMLMap => isMap(item))
  const existingNames = outcomeMaps.map((m) => {
    const p = pairOf(m, 'name')
    return p && isScalar(p.value) ? String(p.value.value) : ''
  })

  // 1) 连到终点节点（end:done / end:dropped）
  if (targetNodeId === 'end:done' || targetNodeId === 'end:dropped') {
    const endKind: TaskEnd = targetNodeId === 'end:done' ? 'done' : 'dropped'
    const already = outcomeMaps.some((m) => readOutcomeTargets(m).end === endKind)
    if (already) return { yaml: raw, changed: false, kind: 'noop' }
    if (outcomeMaps.length === 0) {
      const m = new YAMLMap()
      m.set('name', endKind === 'done' ? 'Done' : 'Dropped')
      m.set('end', endKind)
      outcomesSeq.items.push(m)
    } else {
      const m = new YAMLMap()
      m.set('name', uniqueOutcomeName(existingNames, endKind === 'done' ? 'Done' : 'Dropped'))
      m.set('end', endKind)
      outcomesSeq.items.push(m)
    }
    return { yaml: doc.toString(STRINGIFY_OPTS), changed: true, kind: 'end' }
  }

  const targetIdx = ids.indexOf(targetNodeId)
  if (targetIdx < 0) return { yaml: raw, changed: false, kind: 'noop' }

  const isBack = targetIdx <= sourceIdx

  // 2) 退回连线（指向自身或前置步骤）：保留原主路径，追加一条退回出口
  if (isBack) {
    const already = outcomeMaps.some((m) => readOutcomeTargets(m).to.includes(targetNodeId))
    if (already) return { yaml: raw, changed: false, kind: 'noop' }
    const m = new YAMLMap()
    m.set('name', uniqueOutcomeName(existingNames, 'Needs revision'))
    m.set('to', targetNodeId)
    outcomesSeq.items.push(m)
    return { yaml: doc.toString(STRINGIFY_OPTS), changed: true, kind: 'back' }
  }

  // 3) 前向连线：若任意前向出口已包含该目标则无需改动
  const alreadyForward = outcomeMaps.some((m) => readOutcomeTargets(m).to.includes(targetNodeId))
  if (alreadyForward) return { yaml: raw, changed: false, kind: 'noop' }

  // 寻找第一个前向出口（优先非退回出口）
  const primary =
    outcomeMaps.find((m) => {
      const { to, end } = readOutcomeTargets(m)
      return end !== null || to.every((t) => ids.indexOf(t) > sourceIdx)
    }) ?? outcomeMaps[0]

  if (!primary) {
    const m = new YAMLMap()
    m.set('name', 'Done')
    m.set('to', targetNodeId)
    outcomesSeq.items.push(m)
    return { yaml: doc.toString(STRINGIFY_OPTS), changed: true, kind: 'forward' }
  }

  const current = readOutcomeTargets(primary)
  const forwardTargets = current.to.filter((t) => ids.indexOf(t) > sourceIdx)
  if (current.end !== null || forwardTargets.length === 0) {
    // 原本指向 end 或空：转为指向该后置步骤
    deleteKey(primary, 'end')
    deleteKey(primary, 'limit')
    setStringList(primary, 'to', [targetNodeId], { singleAsScalar: true, flow: true })
    return { yaml: doc.toString(STRINGIFY_OPTS), changed: true, kind: 'forward' }
  }

  // 原本已有前向目标：追加形成并行分叉 `to: [a, b]`
  const nextTo = [...forwardTargets, targetNodeId]
  deleteKey(primary, 'end')
  deleteKey(primary, 'limit')
  setStringList(primary, 'to', nextTo, { singleAsScalar: true, flow: true })
  return { yaml: doc.toString(STRINGIFY_OPTS), changed: true, kind: 'parallel' }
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
