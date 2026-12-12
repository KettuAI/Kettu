// OMP (`omp acp`) ACP form elicitations: bridges OMP's native Plan mode approval (`propose`),
// `ask` tool (`askDialog`), and extension UI dialogs (`select` / `confirm` / `input`) onto Kettu's
// standard PlanCard and QuestionCard without requiring custom OMP CLI flags.

import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { PendingQuestion, PermissionOption, QuestionAnswer, ToolEntry } from '@shared/thread'
import type { PermissionAnswer, SessionTarget } from '../connection'
import { t } from '../i18n'
import { toolEntryId as resolveToolEntryId } from '../session-updates'
import { OMP_AUTO_MODE, OMP_DEFAULT_MODE, OMP_MODE_KEYS, type OmpBuildMode } from './omp-access'

/** Form + URL elicitation capabilities advertised to `omp acp` at `initialize` time. */
export const OMP_ELICITATION = { form: {}, url: {} }

/** Wire option labels OMP's `#requestAcpPlanApprovalChoice` checks verbatim. */
export const OMP_PLAN_APPROVE_OPTION = 'Approve and execute'
export const OMP_PLAN_REFINE_OPTION = 'Refine plan'

const EXIT_PLAN_BUILD_MODES: Readonly<Record<string, OmpBuildMode>> = {
  'exit-plan-default': OMP_DEFAULT_MODE,
  'exit-plan-auto': OMP_AUTO_MODE,
}
const KEEP_PLANNING_OPTION_ID = 'keep_planning'

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  if (!value.every((item): item is string => typeof item === 'string' && item !== '')) return null
  return value
}

/**
 * Extracts full plan markdown from an OMP `write` tool call targeting `local://*.md` while Plan
 * mode is active so Kettu's PlanCard displays the entire plan instead of OMP's 12-line preview.
 */
export function extractOmpPlanWrite(update: acp.ToolCallUpdate): string | null {
  const raw = asRecord(update.rawInput)
  const rawPath =
    (typeof raw?.path === 'string' ? raw.path : null) ??
    (typeof raw?.file === 'string' ? raw.file : null) ??
    (typeof raw?.file_path === 'string' ? raw.file_path : null)
  const locationPath =
    update.locations?.length === 1 && typeof update.locations[0]?.path === 'string'
      ? update.locations[0].path
      : null
  const targetPath =
    rawPath ?? locationPath ?? (typeof update.title === 'string' ? update.title : '')
  if (
    !/(?:^|[\s/])local:\/\/[^\s]*\.md\b/i.test(targetPath) &&
    !/\/artifacts\/[^/]+\.md$/i.test(targetPath)
  ) {
    return null
  }
  if (typeof raw?.content === 'string' && raw.content.trim() !== '') {
    return raw.content
  }
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (item.type === 'diff' && typeof item.newText === 'string' && item.newText.trim() !== '') {
        return item.newText
      }
    }
  }
  return null
}

export interface OmpPlanApprovalPrompt {
  readonly title: string
  readonly previewMarkdown: string
}

/**
 * Detects OMP's native ACP plan approval form (`#requestAcpPlanApprovalChoice`), returning the
 * parsed plan title and inline preview markdown, or null for any other elicitation.
 */
export function parseOmpPlanApproval(params: unknown): OmpPlanApprovalPrompt | null {
  const root = asRecord(params)
  if (!root || root.mode !== 'form' || typeof root.message !== 'string') return null
  const schema = asRecord(root.requestedSchema)
  const properties = asRecord(schema?.properties)
  if (!properties || Object.keys(properties).length !== 1) return null
  const valueField = asRecord(properties.value)
  if (!valueField || valueField.type !== 'string') return null
  const choices = stringList(valueField.enum)
  if (
    !choices ||
    !choices.includes(OMP_PLAN_APPROVE_OPTION) ||
    !choices.includes(OMP_PLAN_REFINE_OPTION)
  ) {
    return null
  }
  const match = /^Approve plan "([^"]+)" and start implementation\?(?:\n\n([\s\S]*))?$/.exec(
    root.message.trim(),
  )
  if (!match) return null
  return {
    title: match[1]!.trim() || t('omp.plan.title'),
    previewMarkdown: (match[2] ?? '').trim(),
  }
}

/** Builds PlanCard build-mode options matching Claude Code, agy, and Pi. */
export function buildOmpPlanOptions(preferred: OmpBuildMode): PermissionOption[] {
  return [
    ...Object.entries(EXIT_PLAN_BUILD_MODES).map(([id, mode]): PermissionOption => {
      const key = OMP_MODE_KEYS[mode]
      return {
        id,
        name: t(`omp.mode.${key}.name`),
        description: t(`omp.mode.${key}.description`),
        kind: mode === OMP_DEFAULT_MODE ? 'allow_once' : 'allow_always',
        ...(mode === preferred ? { preferred: true } : {}),
      }
    }),
    {
      id: KEEP_PLANNING_OPTION_ID,
      name: t('permission.exitPlan.keepPlanning'),
      kind: 'reject_once',
      note: true,
    },
  ]
}

export function ompPlanBuildMode(optionId: string): OmpBuildMode | null {
  return EXIT_PLAN_BUILD_MODES[optionId] ?? null
}

export interface OmpPlanApprovalOutcome {
  readonly response: acp.CreateElicitationResponse
  readonly approvedMode: OmpBuildMode | null
  readonly note?: string
}

/**
 * Presents OMP's native plan proposal in Kettu's standard PlanCard, returning the ACP elicitation
 * response together with the chosen build mode (on approval) or revision note (on Keep planning).
 */
export async function promptOmpPlanApproval(
  prompt: OmpPlanApprovalPrompt,
  options: {
    toolCallId: string
    planMarkdown: string | null
    preferredMode: OmpBuildMode
    target: SessionTarget
    signal: AbortSignal
  },
): Promise<OmpPlanApprovalOutcome> {
  const markdown = options.planMarkdown?.trim() || prompt.previewMarkdown || `# ${prompt.title}`
  const toolEntryId = resolveToolEntryId(options.target.context(), options.toolCallId)
  const entry: ToolEntry = {
    kind: 'tool',
    id: toolEntryId,
    title: t('omp.plan.title'),
    toolKind: 'switch_mode',
    status: 'pending',
    content: [{ type: 'markdown', markdown }],
    locations: [],
    permission: null,
    permissionResult: null,
  }
  let answer: PermissionAnswer
  try {
    answer = await options.target.requestPermission(
      {
        toolCallId: options.toolCallId,
        toolEntryId,
        output: { patches: [{ op: 'entry.add', entry }], effects: [] },
        options: buildOmpPlanOptions(options.preferredMode),
        plan: markdown,
      },
      options.signal,
    )
  } catch {
    return { response: { action: 'cancel' }, approvedMode: null }
  }
  const updateStatus = (status: ToolEntry['status']): void => {
    options.target.apply({
      patches: [{ op: 'entry.update', id: toolEntryId, changes: { status } }],
      effects: [],
    })
  }
  if (answer === 'cancelled' || !('optionId' in answer)) {
    updateStatus('cancelled')
    return { response: { action: 'cancel' }, approvedMode: null }
  }
  const buildMode = ompPlanBuildMode(answer.optionId)
  if (buildMode !== null) {
    updateStatus('completed')
    return {
      response: { action: 'accept', content: { value: OMP_PLAN_APPROVE_OPTION } },
      approvedMode: buildMode,
    }
  }
  updateStatus('completed')
  const note = answer.note?.trim() || undefined
  return {
    response: { action: 'accept', content: { value: OMP_PLAN_REFINE_OPTION } },
    approvedMode: null,
    ...(note ? { note } : {}),
  }
}

// Generic OMP form elicitations: `askDialog` (`q0` + `q0__other`) and single-value
// `select` / `confirm` / `input` extension UI prompts.

interface OmpAskField {
  readonly key: string | null
  readonly multiple: boolean
  readonly values: readonly string[]
  readonly other: string | null
}

export interface OmpAskForm {
  readonly questions: PendingQuestion[]
  readonly fields: OmpAskField[]
}

function parseConstOptions(
  list: unknown,
): { value: string; label: string; description?: string }[] | null {
  if (!Array.isArray(list) || list.length === 0) return null
  const out: { value: string; label: string; description?: string }[] = []
  for (const item of list) {
    const o = asRecord(item)
    if (typeof o?.const !== 'string' || typeof o.title !== 'string' || o.title === '') return null
    out.push({
      value: o.const,
      label: o.title,
      ...(typeof o.description === 'string' && o.description.trim() !== ''
        ? { description: o.description.trim() }
        : {}),
    })
  }
  return new Set(out.map((entry) => entry.value)).size === out.length ? out : null
}

/** Parses OMP's `askDialog` form schema (`qN` + `qN__other`), or null for other form shapes. */
export function parseOmpAskForm(schema: unknown, fallbackMessage?: string): OmpAskForm | null {
  const root = asRecord(schema)
  const properties = asRecord(root?.properties)
  if (!properties || root?.type !== 'object') return null
  const asked = new Map<number, { key: string; field: Record<string, unknown> }>()
  const others = new Map<number, { key: string; field: Record<string, unknown> }>()
  for (const [key, value] of Object.entries(properties)) {
    const field = asRecord(value)
    const match = /^q(\d+)(__other)?$/.exec(key)
    if (!field || !match) return null
    const index = Number(match[1])
    if (match[2]) {
      if (field.type !== 'string') return null
      others.set(index, { key, field })
    } else {
      asked.set(index, { key, field })
    }
  }
  const indices = [...new Set([...asked.keys(), ...others.keys()])].sort((a, b) => a - b)
  if (indices.length === 0) return null
  const questions: PendingQuestion[] = []
  const fields: OmpAskField[] = []
  for (const index of indices) {
    const primary = asked.get(index)
    const other = others.get(index)
    if (primary) {
      const { key, field } = primary
      const multiple = field.type === 'array'
      const choices = multiple
        ? parseConstOptions(asRecord(field.items)?.anyOf)
        : parseConstOptions(field.oneOf)
      if (!choices || (!multiple && field.type !== 'string')) return null
      const title = typeof field.title === 'string' && field.title !== '' ? field.title : null
      if (!title) return null
      questions.push({
        header: typeof field.description === 'string' ? field.description.trim() : '',
        question: title,
        multiSelect: multiple,
        options: choices.map((choice) => ({
          label: choice.label,
          ...(choice.description ? { description: choice.description } : {}),
        })),
        allowsText: other !== undefined,
        secret: false,
      })
      fields.push({
        key,
        multiple,
        values: choices.map((choice) => choice.value),
        other: other?.key ?? null,
      })
    } else if (other) {
      const title =
        (typeof other.field.title === 'string' && other.field.title.trim() !== ''
          ? other.field.title.trim()
          : null) ??
        fallbackMessage?.trim() ??
        t('question.other')
      questions.push({
        header: '',
        question: title,
        multiSelect: false,
        options: [],
        allowsText: true,
        secret: false,
      })
      fields.push({
        key: null,
        multiple: false,
        values: [],
        other: other.key,
      })
    }
  }
  return { questions, fields }
}

export function ompAskContent(
  ask: OmpAskForm,
  answers: readonly QuestionAnswer[],
): Record<string, string | string[]> {
  const content: Record<string, string | string[]> = {}
  for (const answer of answers) {
    const field = ask.fields[answer.question]
    if (!field) continue
    if (field.key !== null) {
      const picked = [...answer.choices]
        .sort((a, b) => a - b)
        .flatMap((index) => field.values[index] ?? [])
      if (field.multiple && picked.length > 0) content[field.key] = picked
      else if (!field.multiple && picked[0] !== undefined) content[field.key] = picked[0]
    }
    const text = answer.text?.trim()
    if (text && field.other) content[field.other] = text
  }
  return content
}

function askFallbackOptions(questions: readonly PendingQuestion[]): PermissionOption[] {
  const first = questions[0]!
  return [
    ...first.options.map((option, index) => ({
      id: `answer:${index}`,
      name: option.label,
      kind: 'allow_once' as const,
      ...(option.description ? { description: option.description } : {}),
    })),
    { id: 'other', name: t('question.other'), kind: 'reject_once' as const },
  ]
}

/**
 * Renders OMP's `askDialog` or single-value `select` / `confirm` / `input` form elicitation in
 * Kettu's QuestionCard or confirmation card. Returns null when the schema is unsupported.
 */
export async function askOmpInCard(
  params: unknown,
  options: {
    toolCallId: string
    target: SessionTarget
    signal: AbortSignal
  },
): Promise<acp.CreateElicitationResponse | null> {
  const root = asRecord(params)
  if (!root || root.mode !== 'form') return null
  const message = typeof root.message === 'string' ? root.message.trim() : ''
  const schema = asRecord(root.requestedSchema)
  const properties = asRecord(schema?.properties)
  if (!properties) return null

  const toolEntryId = resolveToolEntryId(options.target.context(), options.toolCallId)
  const finishEntry = (status: ToolEntry['status']): void => {
    options.target.apply({
      patches: [{ op: 'entry.update', id: toolEntryId, changes: { status } }],
      effects: [],
    })
  }

  // 1. OMP `ask` tool multi-question schema (`qN` / `qN__other`).
  const ask = parseOmpAskForm(schema, message)
  if (ask) {
    const first = ask.questions[0]!.question
    const entry: ToolEntry = {
      kind: 'tool',
      id: toolEntryId,
      title: first.split('\n')[0] || first,
      toolKind: 'other',
      status: 'pending',
      content: [],
      locations: [],
      permission: null,
      permissionResult: null,
      question: first,
    }
    let answer: PermissionAnswer
    try {
      answer = await options.target.requestPermission(
        {
          toolCallId: options.toolCallId,
          toolEntryId,
          output: { patches: [{ op: 'entry.add', entry }], effects: [] },
          options: askFallbackOptions(ask.questions),
          questions: ask.questions,
        },
        options.signal,
      )
    } catch {
      finishEntry('cancelled')
      return { action: 'cancel' }
    }
    if (answer === 'cancelled' || 'values' in answer) {
      finishEntry('cancelled')
      return { action: 'cancel' }
    }
    let answers: readonly QuestionAnswer[] = []
    if ('answers' in answer) {
      answers = answer.answers
    } else {
      const idx = /^answer:(\d+)$/.exec(answer.optionId)
      if (idx) answers = [{ question: 0, choices: [Number(idx[1])] }]
    }
    const content = ompAskContent(ask, answers)
    if (Object.keys(content).length > 0) {
      finishEntry('completed')
      return { action: 'accept', content }
    }
    finishEntry('cancelled')
    return { action: 'decline' }
  }

  // 2. Single-value OMP extension UI elicitations (`select`, `confirm`, `input`).
  if (Object.keys(properties).length !== 1 || !Object.hasOwn(properties, 'value')) {
    return null
  }
  const field = asRecord(properties.value)
  if (!field) return null
  const questionText =
    message ||
    (typeof field.description === 'string' ? field.description.trim() : '') ||
    t('question.other')

  if (field.type === 'boolean') {
    const entry: ToolEntry = {
      kind: 'tool',
      id: toolEntryId,
      title: questionText.split('\n')[0] || questionText,
      toolKind: 'other',
      status: 'pending',
      content: [],
      locations: [],
      permission: null,
      permissionResult: null,
      question: questionText,
    }
    let answer: PermissionAnswer
    try {
      answer = await options.target.requestPermission(
        {
          toolCallId: options.toolCallId,
          toolEntryId,
          output: { patches: [{ op: 'entry.add', entry }], effects: [] },
          options: [
            { id: 'yes', name: t('permission.allowOnce'), kind: 'allow_once' },
            { id: 'no', name: t('permission.reject'), kind: 'reject_once' },
          ],
        },
        options.signal,
      )
    } catch {
      finishEntry('cancelled')
      return { action: 'cancel' }
    }
    if (answer === 'cancelled' || !('optionId' in answer)) {
      finishEntry('cancelled')
      return { action: 'cancel' }
    }
    finishEntry('completed')
    return { action: 'accept', content: { value: answer.optionId === 'yes' } }
  }

  if (field.type === 'string') {
    const choices = stringList(field.enum)
    const pendingQuestion: PendingQuestion = choices
      ? {
          header: '',
          question: questionText,
          multiSelect: false,
          options: choices.map((label) => ({ label })),
          allowsText: false,
          secret: false,
        }
      : {
          header: '',
          question: questionText,
          multiSelect: false,
          options: [],
          allowsText: true,
          secret: false,
        }
    const entry: ToolEntry = {
      kind: 'tool',
      id: toolEntryId,
      title: questionText.split('\n')[0] || questionText,
      toolKind: 'other',
      status: 'pending',
      content: [],
      locations: [],
      permission: null,
      permissionResult: null,
      question: questionText,
    }
    let answer: PermissionAnswer
    try {
      answer = await options.target.requestPermission(
        {
          toolCallId: options.toolCallId,
          toolEntryId,
          output: { patches: [{ op: 'entry.add', entry }], effects: [] },
          options: choices
            ? choices.map((label, index) => ({
                id: `choice:${index}`,
                name: label,
                kind: 'allow_once' as const,
              }))
            : [{ id: 'other', name: t('question.other'), kind: 'reject_once' as const }],
          questions: [pendingQuestion],
        },
        options.signal,
      )
    } catch {
      finishEntry('cancelled')
      return { action: 'cancel' }
    }
    if (answer === 'cancelled' || 'values' in answer) {
      finishEntry('cancelled')
      return { action: 'cancel' }
    }
    let selected: string | undefined
    if ('answers' in answer) {
      const first = answer.answers[0]
      if (choices && first && first.choices.length > 0) {
        selected = choices[first.choices[0]!]
      } else if (!choices && first?.text?.trim()) {
        selected = first.text.trim()
      }
    } else if (choices) {
      const idx = /^choice:(\d+)$/.exec(answer.optionId)
      if (idx) selected = choices[Number(idx[1])]
    }
    if (selected !== undefined) {
      finishEntry('completed')
      return { action: 'accept', content: { value: selected } }
    }
    finishEntry('cancelled')
    return { action: 'decline' }
  }

  return null
}
