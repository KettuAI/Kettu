// Reading a workflow file: YAML parsed as plain data, then checked into a Workflow. A workflow may come from
// anyone, so every reference and bound is checked here, and each problem names where it is.

import { createHash } from 'node:crypto'
import { isAlias, parseDocument, visit } from 'yaml'
import {
  TOOL_NAME,
  DEFAULT_SEND_BACK_LIMIT,
  MAX_OUTCOMES,
  MAX_SEND_BACK_LIMIT,
  MAX_STEP_ALLOWED_PATHS,
  MAX_STEP_INPUT_CHOICES,
  MAX_WORKFLOW_DURATION_MINUTES,
  MAX_WORKFLOW_PARALLEL,
  MAX_WORKFLOW_ROUNDS,
  MAX_WORKFLOW_STEPS,
  MAX_TOOLS,
  STEP_ALLOWED_PATH_CHARS,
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
  isLocalHostAlias,
  isStepPermissionCap,
  marketToolRef,
  hasUnsupportedPathPattern,
  normalizeStepAllowedPath,
  stepIndex,
  type HandIn,
  type StepBy,
  type StepInputConfig,
  type StepMode,
  type StepOutput,
  type StepPermissionCap,
  type StepPick,
  type TaskEnd,
  type Workflow,
  type WorkflowFormat,
  type WorkflowLocale,
  type WorkflowOutcome,
  type WorkflowProblem,
  type WorkflowStep,
} from '@shared/workflow'
import { languageTag } from '@shared/listing-locale'
import { LISTING_METADATA_LIMITS } from '@shared/listing-manifest'
import { translate, translateEnglish, type HostKey, type HostMessage } from '../i18n'
import type { LogFn } from '../storage'

// The words to translate for a problem, kept apart so its `message` stays English and plain data.
const words = new WeakMap<WorkflowProblem, HostMessage>()

export function fileProblem(
  at: string,
  key: HostKey,
  params?: HostMessage['params'],
): WorkflowProblem {
  const text: HostMessage = params ? { key, params } : { key }
  const problem = { at, message: translateEnglish(text) }
  words.set(problem, text)
  return problem
}

/** A problem's message in the user's language. */
export function problemText(problem: WorkflowProblem): string {
  const text = words.get(problem)
  return text ? translate(text) : problem.message
}

const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/
const ID_CHARS = 40
const OUTCOME_CHARS = 60
const LOCALE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/
const MAX_LOCALES = 20
const CATEGORY = /^[a-z0-9][a-z0-9-]{0,31}$/
const HAND_INS: readonly HandIn[] = ['document', 'outcome', 'note']
const BYS: readonly StepBy[] = ['agent', 'you']
const ENDS: readonly TaskEnd[] = ['done', 'dropped']

type Data = Record<string, unknown>

/** Gathers problems while the reader goes on, so one file lists all of them at once. */
class Problems {
  readonly list: WorkflowProblem[] = []
  add(at: string, key: HostKey, params?: HostMessage['params']): void {
    if (this.list.length < 50) this.list.push(fileProblem(at, key, params))
  }
}

function join(path: string, key: string | number): string {
  if (typeof key === 'number') return `${path}[${key}]`
  return path === '' ? key : `${path}.${key}`
}

function isData(value: unknown): value is Data {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function own(data: Data, key: string): unknown {
  return Object.hasOwn(data, key) ? data[key] : undefined
}

// Unknown keys are refused, so a misspelt field is never silently dropped.
function knownKeys(data: Data, path: string, allowed: readonly string[], p: Problems): void {
  for (const key of Object.keys(data)) {
    if (!allowed.includes(key)) p.add(join(path, key), 'workflowFile.unknownField')
  }
}

function text(
  data: Data,
  key: string,
  path: string,
  max: number,
  p: Problems,
  optional = false,
): string | null {
  const value = own(data, key)
  if (value === undefined || value === null) {
    if (!optional) p.add(join(path, key), 'workflowFile.required')
    return null
  }
  if (typeof value !== 'string') {
    p.add(join(path, key), 'workflowFile.mustBeText')
    return null
  }
  const trimmed = value.trim()
  if (trimmed === '') {
    if (!optional) p.add(join(path, key), 'workflowFile.notEmpty')
    return null
  }
  if (trimmed.length > max) {
    p.add(join(path, key), 'workflowFile.tooLong', { max })
    return null
  }
  return trimmed
}

function whenText(data: Data, path: string, p: Problems): string | null {
  const when = text(data, 'when', path, WORKFLOW_DESCRIPTION_CHARS, p, true)
  if (when !== null && /[\r\n\u2028\u2029]/u.test(when)) {
    p.add(join(path, 'when'), 'workflowFile.oneLine')
    return null
  }
  return when
}

/** A single string or a list of them, as `to` and `review_of` take either. */
function names(value: unknown, path: string, p: Problems): string[] {
  if (value === undefined || value === null) return []
  const list = typeof value === 'string' ? [value] : value
  if (!Array.isArray(list)) {
    p.add(path, 'workflowFile.stepIdOrList')
    return []
  }
  const out: string[] = []
  list.forEach((item, index) => {
    if (typeof item !== 'string' || !ID.test(item)) {
      p.add(join(path, index), 'workflowFile.stepId')
      return
    }
    if (out.includes(item)) p.add(join(path, index), 'workflowFile.namesTwice', { id: item })
    else out.push(item)
  })
  return out
}

function limit(
  value: unknown,
  path: string,
  p: Problems,
  max = MAX_SEND_BACK_LIMIT,
): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    p.add(path, 'workflowFile.wholeNumber', { max })
    return null
  }
  return value
}

function readOutcome(value: unknown, path: string, p: Problems): WorkflowOutcome | null {
  if (!isData(value)) {
    p.add(path, 'workflowFile.outcomeMapping')
    return null
  }
  knownKeys(value, path, ['name', 'to', 'end', 'limit'], p)
  const name = text(value, 'name', path, OUTCOME_CHARS, p)
  const to = names(own(value, 'to'), join(path, 'to'), p)
  const endValue = own(value, 'end')
  let end: TaskEnd | null = null
  if (endValue !== undefined && endValue !== null) {
    if (ENDS.includes(endValue as TaskEnd)) end = endValue as TaskEnd
    else p.add(join(path, 'end'), 'workflowFile.doneOrDropped')
  }
  if (to.length === 0 && end === null && (endValue === undefined || endValue === null)) {
    p.add(path, 'workflowFile.needsToOrEnd')
  }
  if (to.length > 0 && end !== null) p.add(path, 'workflowFile.bothToEnd')
  const ownLimit = limit(own(value, 'limit'), join(path, 'limit'), p)
  if (name === null) return null
  return { name, to, end, limit: ownLimit }
}

function readTools(value: unknown, path: string, p: Problems): WorkflowStep['tools'] {
  const tools: WorkflowStep['tools'] = { mcp: [], skills: [] }
  if (value === undefined || value === null) return tools
  if (!isData(value)) {
    p.add(path, 'workflowFile.toolsMapping')
    return tools
  }
  knownKeys(value, path, ['mcp', 'skills'], p)
  for (const kind of ['mcp', 'skills'] as const) {
    const raw = own(value, kind)
    if (raw === undefined || raw === null) continue
    const at = join(path, kind)
    if (!Array.isArray(raw)) {
      p.add(at, 'workflowFile.nameList')
      continue
    }
    if (raw.length > MAX_TOOLS) p.add(at, 'workflowFile.tooManyNames', { max: MAX_TOOLS })
    raw.slice(0, MAX_TOOLS).forEach((item, index) => {
      if (typeof item !== 'string' || !TOOL_NAME.test(item)) {
        p.add(join(at, index), 'workflowFile.name')
        return
      }
      if (!tools[kind].includes(item)) tools[kind].push(item)
    })
  }
  return tools
}

/** A step's role: the reference of a role, a name or a plugin's name and the role's, or null. */
function readRole(value: unknown, path: string, p: Problems): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !TOOL_NAME.test(value)) {
    p.add(path, 'workflowFile.name')
    return null
  }
  return value
}

/** Optional step-level permission cap (`read-only` | `ask` | `accept-edits` | `auto`); never `full-access`. */
function readStepPermission(value: unknown, path: string, p: Problems): StepPermissionCap | null {
  if (value === undefined || value === null) return null
  if (!isStepPermissionCap(value)) {
    p.add(path, 'workflowFile.permissionKind')
    return null
  }
  return value
}

/** Optional relative file/folder allowlist (`options.allowed_paths`), rejecting traversal or absolute roots. */
function readAllowedPaths(value: unknown, path: string, p: Problems): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    p.add(path, 'workflowFile.allowedPathsList')
    return []
  }
  if (value.length > MAX_STEP_ALLOWED_PATHS) {
    p.add(path, 'workflowFile.tooManyAllowedPaths', { max: MAX_STEP_ALLOWED_PATHS })
  }
  const out: string[] = []
  value.slice(0, MAX_STEP_ALLOWED_PATHS).forEach((item, index) => {
    const at = join(path, index)
    const clean = normalizeStepAllowedPath(item)
    if (clean === null) {
      p.add(at, 'workflowFile.allowedPathText', { max: STEP_ALLOWED_PATH_CHARS })
      return
    }
    if (hasUnsupportedPathPattern(clean)) {
      p.add(at, 'workflowFile.allowedPathPattern')
      return
    }
    if (!out.includes(clean)) out.push(clean)
  })
  return out
}

function singleLineText(
  data: Data,
  key: string,
  path: string,
  max: number,
  p: Problems,
  optional = false,
): string | null {
  const val = text(data, key, path, max, p, optional)
  if (val !== null && /[\r\n\u2028\u2029]/u.test(val)) {
    p.add(join(path, key), 'workflowFile.oneLine')
    return null
  }
  return val
}

function readBranch(value: unknown, path: string, p: Problems): WorkflowOutcome | null {
  if (!isData(value)) {
    p.add(path, 'workflowFile.branchMapping')
    return null
  }
  knownKeys(value, path, ['label', 'to', 'end', 'limit'], p)
  const label = text(value, 'label', path, OUTCOME_CHARS, p)
  const to = names(own(value, 'to'), join(path, 'to'), p)
  const endValue = own(value, 'end')
  let end: TaskEnd | null = null
  if (endValue !== undefined && endValue !== null) {
    if (ENDS.includes(endValue as TaskEnd)) end = endValue as TaskEnd
    else p.add(join(path, 'end'), 'workflowFile.doneOrDropped')
  }
  if (to.length === 0 && end === null && (endValue === undefined || endValue === null)) {
    p.add(path, 'workflowFile.needsToOrEnd')
  }
  if (to.length > 0 && end !== null) p.add(path, 'workflowFile.bothToEnd')
  const ownLimit = limit(own(value, 'limit'), join(path, 'limit'), p)
  if (label === null) return null
  return { name: label, to, end, limit: ownLimit }
}

function readStepInput(value: unknown, path: string, p: Problems): StepInputConfig | null {
  if (value === undefined || value === null) return null
  if (!isData(value)) {
    p.add(path, 'workflowFile.inputMapping')
    return null
  }
  knownKeys(value, path, ['placeholder', 'allow_attachments', 'required', 'choices'], p)
  const config: StepInputConfig = {}
  const placeholder = singleLineText(
    value,
    'placeholder',
    path,
    STEP_INPUT_PLACEHOLDER_CHARS,
    p,
    true,
  )
  if (placeholder !== null) config.placeholder = placeholder
  const allowAtt = own(value, 'allow_attachments')
  if (allowAtt !== undefined) {
    if (typeof allowAtt !== 'boolean')
      p.add(join(path, 'allow_attachments'), 'workflowFile.trueOrFalse')
    else config.allowAttachments = allowAtt
  }
  const req = own(value, 'required')
  if (req !== undefined) {
    if (typeof req !== 'boolean') p.add(join(path, 'required'), 'workflowFile.trueOrFalse')
    else config.required = req
  }
  const rawChoices = own(value, 'choices')
  if (rawChoices !== undefined && rawChoices !== null) {
    const at = join(path, 'choices')
    if (!Array.isArray(rawChoices)) {
      p.add(at, 'workflowFile.choicesList')
    } else {
      if (rawChoices.length > MAX_STEP_INPUT_CHOICES) {
        p.add(at, 'workflowFile.tooManyChoices', { max: MAX_STEP_INPUT_CHOICES })
      }
      const choices: string[] = []
      rawChoices.slice(0, MAX_STEP_INPUT_CHOICES).forEach((item, index) => {
        if (typeof item !== 'string') {
          p.add(join(at, index), 'workflowFile.choiceText', { max: STEP_INPUT_CHOICE_CHARS })
          return
        }
        const trimmed = item.trim()
        if (
          !trimmed ||
          trimmed.length > STEP_INPUT_CHOICE_CHARS ||
          /[\r\n\u2028\u2029]/u.test(trimmed)
        ) {
          p.add(join(at, index), 'workflowFile.choiceText', { max: STEP_INPUT_CHOICE_CHARS })
          return
        }
        if (!choices.some((c) => c.toLowerCase() === trimmed.toLowerCase())) choices.push(trimmed)
      })
      if (choices.length > 0) config.choices = choices
    }
  }
  return Object.keys(config).length > 0 ? config : null
}

function readNextRouting(value: unknown, path: string, p: Problems): WorkflowOutcome | null {
  if (value === 'done' || value === 'dropped') {
    return { name: 'Done', to: [], end: value, limit: null }
  }
  if (typeof value === 'string') {
    if (!ID.test(value)) {
      p.add(path, 'workflowFile.nextTarget')
      return null
    }
    return { name: 'Done', to: [value], end: null, limit: null }
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      p.add(path, 'workflowFile.nextTarget')
      return null
    }
    const targets = names(value, path, p)
    return targets.length > 0 ? { name: 'Done', to: targets, end: null, limit: null } : null
  }
  p.add(path, 'workflowFile.nextTarget')
  return null
}

function readStepV2(value: unknown, index: number, p: Problems): WorkflowStep | null {
  const path = join('steps', index)
  if (!isData(value)) {
    p.add(path, 'workflowFile.mapping')
    return null
  }
  knownKeys(
    value,
    path,
    ['id', 'name', 'prefix', 'mode', 'output', 'prompt', 'input', 'next', 'branches', 'options'],
    p,
  )
  const idValue = own(value, 'id')
  let id: string | null = null
  if (typeof idValue !== 'string' || idValue.length > ID_CHARS || !ID.test(idValue)) {
    p.add(join(path, 'id'), 'workflowFile.idFormat', { max: ID_CHARS })
  } else id = idValue
  const name = text(value, 'name', path, WORKFLOW_NAME_CHARS, p)
  const prefix = singleLineText(value, 'prefix', path, STEP_PREFIX_CHARS, p, true)
  const prompt = text(value, 'prompt', path, STEP_PROMPT_CHARS, p)

  const modeValue = own(value, 'mode') ?? 'auto'
  let mode: StepMode = 'auto'
  if ((STEP_MODES as readonly string[]).includes(modeValue as string)) {
    mode = modeValue as StepMode
  } else {
    p.add(join(path, 'mode'), 'workflowFile.modeKind')
  }

  const outputValue = own(value, 'output') ?? 'note'
  let output: StepOutput = 'note'
  if ((STEP_OUTPUTS as readonly string[]).includes(outputValue as string)) {
    output = outputValue as StepOutput
  } else {
    p.add(join(path, 'output'), 'workflowFile.outputKind')
  }

  const rawInput = own(value, 'input')
  let input: StepInputConfig | null = null
  if (rawInput !== undefined && rawInput !== null) {
    if (mode !== 'input') {
      p.add(join(path, 'input'), 'workflowFile.inputOnlyMode')
    } else {
      input = readStepInput(rawInput, join(path, 'input'), p)
    }
  }

  const rawNext = own(value, 'next')
  const rawBranches = own(value, 'branches')
  const hasNext = rawNext !== undefined && rawNext !== null
  const hasBranches = rawBranches !== undefined && rawBranches !== null
  const outcomes: WorkflowOutcome[] = []
  if (!hasNext && !hasBranches) {
    p.add(path, 'workflowFile.needsNextOrBranches')
  } else if (hasNext && hasBranches) {
    p.add(path, 'workflowFile.bothNextBranches')
  } else if (hasNext) {
    const single = readNextRouting(rawNext, join(path, 'next'), p)
    if (single) outcomes.push(single)
  } else {
    if (!Array.isArray(rawBranches) || rawBranches.length === 0) {
      p.add(join(path, 'branches'), 'workflowFile.oneBranch')
    } else {
      if (rawBranches.length > MAX_OUTCOMES) {
        p.add(join(path, 'branches'), 'workflowFile.tooManyBranches', { max: MAX_OUTCOMES })
      }
      rawBranches.slice(0, MAX_OUTCOMES).forEach((item, i) => {
        const branch = readBranch(item, join(join(path, 'branches'), i), p)
        if (!branch) return
        if (outcomes.some((other) => other.name.toLowerCase() === branch.name.toLowerCase())) {
          p.add(join(join(path, 'branches'), i), 'workflowFile.branchTwice', { name: branch.name })
          return
        }
        outcomes.push(branch)
      })
    }
  }

  let hint: string | null = null
  let reviewOf: string[] = []
  let tools: WorkflowStep['tools'] = { mcp: [], skills: [] }
  let role: string | null = null
  let host: string | null = null
  let project: string | null = null
  let permission: StepPermissionCap | null = null
  let allowedPaths: string[] = []

  const rawOptions = own(value, 'options')
  if (rawOptions !== undefined && rawOptions !== null) {
    const optPath = join(path, 'options')
    if (!isData(rawOptions)) {
      p.add(optPath, 'workflowFile.optionsMapping')
    } else if (mode === 'input' && Object.keys(rawOptions).length > 0) {
      p.add(optPath, 'workflowFile.inputNoOptions')
    } else {
      knownKeys(
        rawOptions,
        optPath,
        [
          'review_of',
          'tools',
          'host',
          'project',
          'role',
          'model_hint',
          'permission',
          'allowed_paths',
        ],
        p,
      )
      reviewOf = names(own(rawOptions, 'review_of'), join(optPath, 'review_of'), p)
      tools = readTools(own(rawOptions, 'tools'), join(optPath, 'tools'), p)
      role = readRole(own(rawOptions, 'role'), join(optPath, 'role'), p)
      hint = text(rawOptions, 'model_hint', optPath, STEP_HINT_CHARS, p, true)
      host = singleLineText(rawOptions, 'host', optPath, STEP_HOST_CHARS, p, true)
      project = singleLineText(rawOptions, 'project', optPath, STEP_PROJECT_CHARS, p, true)
      permission = readStepPermission(own(rawOptions, 'permission'), join(optPath, 'permission'), p)
      allowedPaths = readAllowedPaths(
        own(rawOptions, 'allowed_paths'),
        join(optPath, 'allowed_paths'),
        p,
      )
      if (project !== null && (host === null || isLocalHostAlias(host))) {
        p.add(join(optPath, 'project'), 'workflowFile.projectNeedsHost')
      }
    }
  }

  if (mode === 'input' && output === 'document') {
    p.add(join(path, 'output'), 'workflowFile.inputNoDocument')
  }

  if (id === null || name === null || prompt === null) return null
  const by: StepBy = mode === 'input' ? 'you' : 'agent'
  const youReview = mode === 'review'
  const interactive = mode === 'collab'
  const handIn: HandIn =
    output === 'document' ? 'document' : outcomes.length >= 2 ? 'outcome' : 'note'

  return {
    id,
    name,
    ...(prefix === null ? {} : { prefix }),
    mode,
    output,
    prompt,
    ...(input === null ? {} : { input }),
    by,
    handIn,
    outcomes,
    youReview,
    interactive,
    hint,
    reviewOf,
    tools,
    ...(role === null ? {} : { role }),
    ...(host === null ? {} : { host }),
    ...(project === null ? {} : { project }),
    ...(permission === null ? {} : { permission }),
    ...(allowedPaths.length === 0 ? {} : { allowedPaths }),
  }
}

function readStepV1(value: unknown, index: number, p: Problems): WorkflowStep | null {
  const path = join('steps', index)
  if (!isData(value)) {
    p.add(path, 'workflowFile.mapping')
    return null
  }
  knownKeys(
    value,
    path,
    [
      'id',
      'name',
      'prompt',
      'by',
      'hand_in',
      'outcomes',
      'you_review',
      'interactive',
      'hint',
      'review_of',
      'tools',
      'role',
      'host',
      'project',
    ],
    p,
  )
  const idValue = own(value, 'id')
  let id: string | null = null
  if (typeof idValue !== 'string' || idValue.length > ID_CHARS || !ID.test(idValue)) {
    p.add(join(path, 'id'), 'workflowFile.idFormat', { max: ID_CHARS })
  } else id = idValue
  const name = text(value, 'name', path, WORKFLOW_NAME_CHARS, p)
  const prompt = text(value, 'prompt', path, STEP_PROMPT_CHARS, p)
  const byValue = own(value, 'by') ?? 'agent'
  let by: StepBy = 'agent'
  if (BYS.includes(byValue as StepBy)) by = byValue as StepBy
  else p.add(join(path, 'by'), 'workflowFile.agentOrYou')
  const handValue = own(value, 'hand_in') ?? (by === 'you' ? 'outcome' : 'note')
  let handIn: HandIn = 'note'
  if (HAND_INS.includes(handValue as HandIn)) handIn = handValue as HandIn
  else p.add(join(path, 'hand_in'), 'workflowFile.handInKind')
  const reviewValue = own(value, 'you_review')
  if (reviewValue !== undefined && typeof reviewValue !== 'boolean') {
    p.add(join(path, 'you_review'), 'workflowFile.trueOrFalse')
  }
  const youReview = reviewValue === true
  // 可选布尔字段 interactive（默认 false）：控制该步骤是否允许与用户进行多轮自由对话。
  const interactiveValue = own(value, 'interactive')
  if (interactiveValue !== undefined && typeof interactiveValue !== 'boolean') {
    p.add(join(path, 'interactive'), 'workflowFile.trueOrFalse')
  }
  const interactive = interactiveValue === true
  const hint = text(value, 'hint', path, STEP_HINT_CHARS, p, true)
  const reviewOf = names(own(value, 'review_of'), join(path, 'review_of'), p)
  const tools = readTools(own(value, 'tools'), join(path, 'tools'), p)
  const role = readRole(own(value, 'role'), join(path, 'role'), p)
  const rawHost = text(value, 'host', path, STEP_HOST_CHARS, p, true)
  const host =
    rawHost !== null && /[\r\n\u2028\u2029]/u.test(rawHost)
      ? (p.add(join(path, 'host'), 'workflowFile.oneLine'), null)
      : rawHost
  const rawProject = text(value, 'project', path, STEP_PROJECT_CHARS, p, true)
  const project =
    rawProject !== null && /[\r\n\u2028\u2029]/u.test(rawProject)
      ? (p.add(join(path, 'project'), 'workflowFile.oneLine'), null)
      : rawProject

  const outcomesValue = own(value, 'outcomes')
  const outcomes: WorkflowOutcome[] = []
  if (!Array.isArray(outcomesValue) || outcomesValue.length === 0) {
    p.add(join(path, 'outcomes'), 'workflowFile.oneOutcome')
  } else {
    if (outcomesValue.length > MAX_OUTCOMES) {
      p.add(join(path, 'outcomes'), 'workflowFile.tooManyOutcomes', { max: MAX_OUTCOMES })
    }
    outcomesValue.slice(0, MAX_OUTCOMES).forEach((item, i) => {
      const outcome = readOutcome(item, join(join(path, 'outcomes'), i), p)
      if (!outcome) return
      if (outcomes.some((other) => other.name.toLowerCase() === outcome.name.toLowerCase())) {
        p.add(join(join(path, 'outcomes'), i), 'workflowFile.outcomeTwice', { name: outcome.name })
        return
      }
      outcomes.push(outcome)
    })
  }

  if (by === 'you') {
    if (handIn !== 'outcome') p.add(join(path, 'hand_in'), 'workflowFile.personHandsOutcome')
    if (youReview) p.add(join(path, 'you_review'), 'workflowFile.personNotReviewed')
    if (interactive) p.add(join(path, 'interactive'), 'workflowFile.personNotInteractive')
    if (hint !== null) p.add(join(path, 'hint'), 'workflowFile.personNoAgent')
    if (reviewOf.length > 0) p.add(join(path, 'review_of'), 'workflowFile.personNoReview')
    if (tools.mcp.length + tools.skills.length > 0) {
      p.add(join(path, 'tools'), 'workflowFile.personNoTools')
    }
    if (role !== null) p.add(join(path, 'role'), 'workflowFile.personNoRole')
    if (host !== null) p.add(join(path, 'host'), 'workflowFile.personNoHost')
    if (project !== null) p.add(join(path, 'project'), 'workflowFile.personNoHost')
  } else if (project !== null && (host === null || isLocalHostAlias(host))) {
    // project 仅用于为跨机步骤指定目标主机上的项目目录或项目名。
    p.add(join(path, 'project'), 'workflowFile.projectNeedsHost')
  }
  if (handIn === 'outcome' && outcomes.length < 2) {
    p.add(join(path, 'outcomes'), 'workflowFile.twoOutcomes')
  }
  if (id === null || name === null || prompt === null) return null
  const mode: StepMode =
    by === 'you' ? 'input' : youReview ? 'review' : interactive ? 'collab' : 'auto'
  const output: StepOutput = handIn === 'document' ? 'document' : 'note'
  return {
    id,
    name,
    mode,
    output,
    prompt,
    by,
    handIn,
    outcomes,
    youReview,
    interactive,
    hint,
    reviewOf,
    tools,
    ...(role === null ? {} : { role }),
    ...(host === null ? {} : { host }),
    ...(project === null ? {} : { project }),
  }
}

/** A locale's outcome names: step ids to each outcome's name in the file and its translation. */
function readOutcomeNames(
  value: unknown,
  path: string,
  p: Problems,
): Record<string, Record<string, string>> | null {
  if (value === undefined || value === null) return null
  if (!isData(value)) {
    p.add(path, 'workflowFile.outcomesMapping')
    return null
  }
  const byStep: Record<string, Record<string, string>> = {}
  for (const [stepId, raw] of Object.entries(value)) {
    const at = join(path, stepId)
    if (!isData(raw)) {
      p.add(at, 'workflowFile.outcomeNames')
      continue
    }
    const named: Record<string, string> = {}
    for (const key of Object.keys(raw)) {
      const name = text(raw, key, at, OUTCOME_CHARS, p)
      if (name !== null) named[key] = name
    }
    byStep[stepId] = named
  }
  return byStep
}

/** The Marketplace category a workflow is listed under, such as `dev`; shown only. */
function readCategory(value: unknown, p: Problems): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !CATEGORY.test(value.trim())) {
    p.add('category', 'workflowFile.category')
    return null
  }
  return value.trim()
}

/** The words a workflow is found by in the Marketplace; shown only. */
function readTags(value: unknown, p: Problems): string[] {
  if (value === undefined || value === null) return []
  const max = LISTING_METADATA_LIMITS.tags
  const chars = LISTING_METADATA_LIMITS.tagChars
  if (
    !Array.isArray(value) ||
    value.length > max ||
    value.some((tag) => typeof tag !== 'string' || tag.trim() === '' || tag.trim().length > chars)
  ) {
    p.add('tags', 'workflowFile.tags', { max, chars })
    return []
  }
  return [...new Set((value as string[]).map((tag) => tag.trim()))]
}

function readLocales(value: unknown, p: Problems): Record<string, WorkflowLocale> {
  const locales: Record<string, WorkflowLocale> = {}
  if (value === undefined || value === null) return locales
  if (!isData(value)) {
    p.add('locales', 'workflowFile.localesMapping')
    return locales
  }
  const entries = Object.entries(value)
  if (entries.length > MAX_LOCALES)
    p.add('locales', 'workflowFile.tooManyLocales', { max: MAX_LOCALES })
  for (const [code, raw] of entries.slice(0, MAX_LOCALES)) {
    const path = join('locales', code)
    if (!LOCALE.test(code) && languageTag(code) === null) {
      p.add(path, 'workflowFile.languageCode')
      continue
    }
    if (!isData(raw)) {
      p.add(path, 'workflowFile.localeMapping')
      continue
    }
    knownKeys(
      raw,
      path,
      ['name', 'short_name', 'description', 'when', 'steps', 'prefixes', 'outcomes', 'branches'],
      p,
    )
    const locale: WorkflowLocale = {}
    const name = text(raw, 'name', path, WORKFLOW_NAME_CHARS, p, true)
    if (name !== null) locale.name = name
    const shortName = singleLineText(raw, 'short_name', path, WORKFLOW_SHORT_NAME_CHARS, p, true)
    if (shortName !== null) locale.shortName = shortName
    const description = text(raw, 'description', path, WORKFLOW_DESCRIPTION_CHARS, p, true)
    if (description !== null) locale.description = description
    const when = whenText(raw, path, p)
    if (when !== null) locale.when = when
    const steps = own(raw, 'steps')
    if (steps !== undefined && steps !== null) {
      if (!isData(steps)) p.add(join(path, 'steps'), 'workflowFile.stepNames')
      else {
        const named: Record<string, string> = {}
        for (const key of Object.keys(steps)) {
          const stepName = text(steps, key, join(path, 'steps'), WORKFLOW_NAME_CHARS, p)
          if (stepName !== null) named[key] = stepName
        }
        locale.steps = named
      }
    }
    const prefixes = own(raw, 'prefixes')
    if (prefixes !== undefined && prefixes !== null) {
      if (!isData(prefixes)) p.add(join(path, 'prefixes'), 'workflowFile.prefixNames')
      else {
        const named: Record<string, string> = {}
        for (const key of Object.keys(prefixes)) {
          const prefixText = singleLineText(
            prefixes,
            key,
            join(path, 'prefixes'),
            STEP_PREFIX_CHARS,
            p,
          )
          if (prefixText !== null) named[key] = prefixText
        }
        locale.prefixes = named
      }
    }
    const outcomes = readOutcomeNames(own(raw, 'outcomes'), join(path, 'outcomes'), p)
    const branches = readOutcomeNames(own(raw, 'branches'), join(path, 'branches'), p)
    if (outcomes !== null || branches !== null) {
      const merged: Record<string, Record<string, string>> = {}
      for (const source of [outcomes, branches]) {
        if (!source) continue
        for (const [stepId, map] of Object.entries(source)) {
          merged[stepId] = { ...(merged[stepId] ?? {}), ...map }
        }
      }
      locale.outcomes = merged
    }
    locales[code] = locale
  }
  return locales
}

/** Every step id `from` can reach through any arrow, itself included. */
function reachable(workflow: Workflow, from: string): Set<string> {
  const byId = new Map(workflow.steps.map((step) => [step.id, step]))
  const seen = new Set<string>([from])
  const queue = [from]
  while (queue.length > 0) {
    const step = byId.get(queue.shift()!)
    for (const outcome of step?.outcomes ?? []) {
      for (const to of outcome.to) {
        if (!seen.has(to) && byId.has(to)) {
          seen.add(to)
          queue.push(to)
        }
      }
    }
  }
  return seen
}

function checkGraph(workflow: Workflow, p: Problems): void {
  const ids = new Set<string>()
  workflow.steps.forEach((step, index) => {
    if (ids.has(step.id))
      p.add(join(join('steps', index), 'id'), 'workflowFile.stepTwice', { id: step.id })
    ids.add(step.id)
  })
  workflow.steps.forEach((step, index) => {
    const path = join('steps', index)
    step.outcomes.forEach((outcome, i) => {
      const at = join(join(path, 'outcomes'), i)
      for (const to of outcome.to) {
        if (!ids.has(to)) p.add(join(at, 'to'), 'workflowFile.noStep', { id: to })
      }
      const back = outcome.to.some((to) => ids.has(to) && stepIndex(workflow, to) <= index)
      if (outcome.limit !== null && !back) {
        p.add(join(at, 'limit'), 'workflowFile.limitBack')
      }
      if (back && outcome.to.length > 1) {
        p.add(join(at, 'to'), 'workflowFile.backOne')
      }
    })
    for (const target of step.reviewOf) {
      if (!ids.has(target)) p.add(join(path, 'review_of'), 'workflowFile.noStep', { id: target })
      else if (target === step.id) p.add(join(path, 'review_of'), 'workflowFile.reviewSelf')
      else if (workflow.steps.find((s) => s.id === target)?.by === 'you') {
        p.add(join(path, 'review_of'), 'workflowFile.reviewPerson', { id: target })
      }
    }
  })
  if (p.list.length > 0) return
  const start = workflow.steps[0]!.id
  const fromStart = reachable(workflow, start)
  workflow.steps.forEach((step, index) => {
    if (!fromStart.has(step.id)) {
      p.add(join('steps', index), 'workflowFile.unreachable', { id: step.id })
    }
  })
  // A step from which no arrow ever leads to an end would hold its task forever.
  const ends = new Set(
    workflow.steps.filter((step) => step.outcomes.some((o) => o.end !== null)).map((s) => s.id),
  )
  if (ends.size === 0) {
    p.add('steps', 'workflowFile.noEnd')
    return
  }
  workflow.steps.forEach((step, index) => {
    if (![...reachable(workflow, step.id)].some((id) => ends.has(id))) {
      p.add(join('steps', index), 'workflowFile.noPathToEnd', { id: step.id })
    }
  })
}

const KNOWN_LIMIT_KEYS: readonly string[] = ['send_back', 'max_rounds', 'max_minutes', 'parallel']

function readWorkflow(value: unknown, p: Problems, log?: LogFn): Workflow | null {
  if (!isData(value)) {
    p.add('', 'workflowFile.fileMapping')
    return null
  }
  const rawFormat = own(value, 'format')
  const isV2 = rawFormat === WORKFLOW_FORMAT_V2
  const format: WorkflowFormat = isV2 ? WORKFLOW_FORMAT_V2 : WORKFLOW_FORMAT_V1
  if (rawFormat !== WORKFLOW_FORMAT_V1 && rawFormat !== WORKFLOW_FORMAT_V2) {
    p.add('format', 'workflowFile.formatValue')
  }

  let sendBackLimit = DEFAULT_SEND_BACK_LIMIT
  let parallel: number | null = null
  let maxRounds: number | null = null
  let maxDurationMinutes: number | null = null
  let shortName: string | null = null

  if (isV2) {
    knownKeys(
      value,
      '',
      [
        'format',
        'name',
        'short_name',
        'description',
        'when',
        'category',
        'tags',
        'limits',
        'steps',
        'locales',
      ],
      p,
    )
    shortName = singleLineText(value, 'short_name', '', WORKFLOW_SHORT_NAME_CHARS, p, true)
    const rawLimits = own(value, 'limits')
    if (rawLimits !== undefined && rawLimits !== null) {
      if (!isData(rawLimits)) {
        p.add('limits', 'workflowFile.limitsMapping')
      } else {
        // Ignore unknown keys inside `limits` with a single log line so future limits stay
        // forward-compatible; everything outside `limits` stays strict.
        const unknownLimits = Object.keys(rawLimits).filter((k) => !KNOWN_LIMIT_KEYS.includes(k))
        if (unknownLimits.length > 0) {
          log?.('warn', `Workflow limits ignored unknown key(s): ${unknownLimits.join(', ')}`)
        }
        sendBackLimit =
          limit(own(rawLimits, 'send_back'), 'limits.send_back', p) ?? DEFAULT_SEND_BACK_LIMIT
        parallel = limit(own(rawLimits, 'parallel'), 'limits.parallel', p, MAX_WORKFLOW_PARALLEL)
        maxRounds = limit(own(rawLimits, 'max_rounds'), 'limits.max_rounds', p, MAX_WORKFLOW_ROUNDS)
        maxDurationMinutes = limit(
          own(rawLimits, 'max_minutes'),
          'limits.max_minutes',
          p,
          MAX_WORKFLOW_DURATION_MINUTES,
        )
      }
    }
  } else {
    knownKeys(
      value,
      '',
      [
        'format',
        'name',
        'description',
        'when',
        'category',
        'tags',
        'locales',
        'send_back_limit',
        'max_rounds',
        'max_duration_minutes',
        'steps',
      ],
      p,
    )
    sendBackLimit =
      limit(own(value, 'send_back_limit'), 'send_back_limit', p) ?? DEFAULT_SEND_BACK_LIMIT
    maxRounds = limit(own(value, 'max_rounds'), 'max_rounds', p, MAX_WORKFLOW_ROUNDS)
    maxDurationMinutes = limit(
      own(value, 'max_duration_minutes'),
      'max_duration_minutes',
      p,
      MAX_WORKFLOW_DURATION_MINUTES,
    )
  }

  const name = text(value, 'name', '', WORKFLOW_NAME_CHARS, p)
  const description = text(value, 'description', '', WORKFLOW_DESCRIPTION_CHARS, p, true) ?? ''
  const when = whenText(value, '', p)
  const category = readCategory(own(value, 'category'), p)
  const tags = readTags(own(value, 'tags'), p)
  const locales = readLocales(own(value, 'locales'), p)
  const stepsValue = own(value, 'steps')
  if (!Array.isArray(stepsValue) || stepsValue.length === 0) {
    p.add('steps', 'workflowFile.oneStep')
    return null
  }
  if (stepsValue.length > MAX_WORKFLOW_STEPS)
    p.add('steps', 'workflowFile.tooManySteps', { max: MAX_WORKFLOW_STEPS })
  const steps = stepsValue
    .slice(0, MAX_WORKFLOW_STEPS)
    .map((step, i) => (isV2 ? readStepV2(step, i, p) : readStepV1(step, i, p)))
  if (name === null || steps.some((step) => step === null)) return null
  const workflow: Workflow = {
    format,
    name,
    ...(shortName === null ? {} : { shortName }),
    description,
    ...(when === null ? {} : { when }),
    ...(category === null ? {} : { category }),
    ...(tags.length === 0 ? {} : { tags }),
    locales,
    sendBackLimit,
    ...(parallel === null ? {} : { parallel }),
    ...(maxRounds === null ? {} : { maxRounds }),
    ...(maxDurationMinutes === null ? {} : { maxDurationMinutes }),
    steps: steps as WorkflowStep[],
  }
  for (const [code, locale] of Object.entries(locales)) {
    for (const stepId of Object.keys(locale.steps ?? {})) {
      if (!workflow.steps.some((step) => step.id === stepId)) {
        p.add(join(join(join('locales', code), 'steps'), stepId), 'workflowFile.noStep', {
          id: stepId,
        })
      }
    }
    for (const stepId of Object.keys(locale.prefixes ?? {})) {
      if (!workflow.steps.some((step) => step.id === stepId)) {
        p.add(join(join(join('locales', code), 'prefixes'), stepId), 'workflowFile.noStep', {
          id: stepId,
        })
      }
    }
    for (const [stepId, named] of Object.entries(locale.outcomes ?? {})) {
      const at = join(join(join('locales', code), 'outcomes'), stepId)
      const step = workflow.steps.find((s) => s.id === stepId)
      if (!step) {
        p.add(at, 'workflowFile.noStep', { id: stepId })
        continue
      }
      for (const outcomeLabel of Object.keys(named)) {
        if (!step.outcomes.some((outcome) => outcome.name === outcomeLabel)) {
          p.add(join(at, outcomeLabel), 'workflowFile.noOutcome', {
            id: stepId,
            name: outcomeLabel,
          })
        }
      }
    }
  }
  checkGraph(workflow, p)
  return workflow
}

export type WorkflowRead =
  { workflow: Workflow; problems: [] } | { workflow: null; problems: WorkflowProblem[] }

/** Parses and checks a workflow file; a file with any problem gives no workflow. */
export function parseWorkflow(source: string, log?: LogFn): WorkflowRead {
  if (Buffer.byteLength(source, 'utf8') > WORKFLOW_FILE_BYTES) {
    return {
      workflow: null,
      problems: [fileProblem('', 'workflowFile.fileTooLarge', { kb: WORKFLOW_FILE_BYTES / 1024 })],
    }
  }
  const doc = parseDocument(source, {
    schema: 'core',
    customTags: [],
    uniqueKeys: true,
    stringKeys: true,
    prettyErrors: false,
    logLevel: 'silent',
  })
  const issue = doc.errors[0] ?? doc.warnings[0]
  if (issue) {
    return {
      workflow: null,
      problems: [fileProblem('', 'workflowFile.notYaml', { reason: issue.message.split('\n')[0] })],
    }
  }
  let alias = false
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node)) {
        alias = true
        return visit.BREAK
      }
      return undefined
    },
  })
  if (alias) return { workflow: null, problems: [fileProblem('', 'workflowFile.noAliases')] }
  const p = new Problems()
  const workflow = readWorkflow(doc.toJS({ maxAliasCount: 0 }), p, log)
  if (workflow === null || p.list.length > 0) {
    return {
      workflow: null,
      problems: p.list.length > 0 ? p.list : [fileProblem('', 'workflowFile.notAWorkflow')],
    }
  }
  return { workflow, problems: [] }
}

/**
 * The tools the workflow names that are neither kept on this host, by name or id, nor a
 * Marketplace entry that Start installs, as problems.
 */
export function toolProblems(
  workflow: Workflow,
  known: { mcp: ReadonlySet<string>; skills: ReadonlySet<string> },
  pins?: Record<string, StepPick>,
): WorkflowProblem[] {
  const problems: WorkflowProblem[] = []
  workflow.steps.forEach((step, index) => {
    const targetHost = pins?.[step.id]?.host ?? step.host
    if (targetHost && !isLocalHostAlias(targetHost)) return
    for (const kind of ['mcp', 'skills'] as const) {
      step.tools[kind].forEach((name, i) => {
        if (!known[kind].has(name) && !marketToolRef(kind === 'mcp' ? 'mcp' : 'skill', name)) {
          problems.push(
            fileProblem(
              join(join(join('steps', index), 'tools'), kind) + `[${i}]`,
              kind === 'mcp' ? 'workflowFile.noMcp' : 'workflowFile.noSkill',
              { name },
            ),
          )
        }
      })
    }
  })
  return problems
}

/** SHA-256 of the file as read, in hex: what an approval names. */
export function workflowHash(source: string): string {
  return createHash('sha256').update(source, 'utf8').digest('hex')
}
