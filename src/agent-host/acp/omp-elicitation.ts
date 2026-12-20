// OMP (`omp acp`) ACP form elicitations: bridges OMP's native Plan mode approval (`propose`),
// `ask` tool (`askDialog`), and extension UI dialogs (`select` / `confirm` / `input`) onto Kettu's
// standard PlanCard and QuestionCard without requiring custom OMP CLI flags.

import type * as acp from '@agentclientprotocol/sdk/unstable'
import type {
  PendingElicitation,
  PendingQuestion,
  PermissionOption,
  QuestionAnswer,
  ToolEntry,
} from '@shared/thread'
import { UnsupportedQuestionError, type PermissionAnswer, type SessionTarget } from '../connection'
import { formFields } from '../elicitation'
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

// Generic OMP form elicitations: legacy `askDialog` (`q0` + `q0__other`), `formDialog` HTML
// forms (arbitrary named choice / multi-choice / text / boolean / numeric properties), and
// single-value `select` / `confirm` / `input` / `editor` extension UI prompts.

type OmpAskField =
  | {
      readonly kind: 'choice'
      readonly key: string
      readonly values: readonly string[]
      readonly other: string | null
    }
  | {
      readonly kind: 'choices'
      readonly key: string
      readonly values: readonly string[]
      readonly other: string | null
    }
  | {
      readonly kind: 'boolean'
      readonly key: string
    }
  | {
      readonly kind: 'text'
      readonly key: string
    }

export interface OmpAskForm {
  readonly questions: PendingQuestion[]
  readonly fields: OmpAskField[]
}

const OTHER_SUFFIX = '__other'

function nonEmptyTrim(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : null
}

function parseChoiceOptions(
  list: unknown,
  names?: unknown,
): { value: string; label: string; description?: string }[] | null {
  if (!Array.isArray(list) || list.length === 0) return null
  const labels = Array.isArray(names) && names.length === list.length ? names : null
  const out: { value: string; label: string; description?: string }[] = []
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (typeof item === 'string') {
      const customLabel = nonEmptyTrim(labels?.[i])
      const label = customLabel ?? (item !== '' ? item : null)
      if (!label) return null
      out.push({ value: item, label })
      continue
    }
    const o = asRecord(item)
    if (typeof o?.const !== 'string') return null
    const label = nonEmptyTrim(o.title) ?? (o.const !== '' ? o.const : null)
    if (!label) return null
    const description = nonEmptyTrim(o.description)
    out.push({
      value: o.const,
      label,
      ...(description ? { description } : {}),
    })
  }
  return new Set(out.map((entry) => entry.value)).size === out.length ? out : null
}

function parseFieldChoices(
  field: Record<string, unknown>,
): { multiple: boolean; choices: { value: string; label: string; description?: string }[] } | null {
  if (field.type === 'string') {
    if (field.oneOf !== undefined) {
      const choices = parseChoiceOptions(field.oneOf)
      return choices ? { multiple: false, choices } : null
    }
    if (field.enum !== undefined) {
      const choices = parseChoiceOptions(field.enum, field.enumNames)
      return choices ? { multiple: false, choices } : null
    }
    return null
  }
  if (field.type === 'array') {
    const items = asRecord(field.items)
    if (!items) return null
    if (items.anyOf !== undefined) {
      const choices = parseChoiceOptions(items.anyOf)
      return choices ? { multiple: true, choices } : null
    }
    if (items.enum !== undefined) {
      if (items.type !== undefined && items.type !== 'string') return null
      const choices = parseChoiceOptions(items.enum, items.enumNames)
      return choices ? { multiple: true, choices } : null
    }
  }
  return null
}

function hasRichStringConstraints(field: Record<string, unknown>): boolean {
  return (
    field.format !== undefined || field.minLength !== undefined || field.maxLength !== undefined
  )
}

function hasRichArrayConstraints(field: Record<string, unknown>): boolean {
  return field.minItems !== undefined || field.maxItems !== undefined
}

function isPlainOptionalString(
  key: string,
  field: Record<string, unknown>,
  required: ReadonlySet<string>,
): boolean {
  return (
    field.type === 'string' &&
    field.oneOf === undefined &&
    field.enum === undefined &&
    !hasRichStringConstraints(field) &&
    !required.has(key)
  )
}

function matchesOtherKey(baseKey: string, candidateKey: string): boolean {
  const prefix = `${baseKey}${OTHER_SUFFIX}`
  if (!candidateKey.startsWith(prefix)) return false
  return /^_*$/.test(candidateKey.slice(prefix.length))
}

function isBoilerplateFormMessage(message: string, firstQuestion: string): boolean {
  if (message === '' || message === firstQuestion) return true
  if (/^fill in the form$/i.test(message)) return true
  if (/^answer \d+ questions?$/i.test(message)) return true
  return false
}

/** Parses legacy OMP `askDialog` form schemas (`qN` + `qN__other`). */
function parseLegacyOmpAskForm(
  properties: Record<string, unknown>,
  fallbackMessage?: string,
): OmpAskForm | null {
  const asked = new Map<number, { key: string; field: Record<string, unknown> }>()
  const others = new Map<number, { key: string; field: Record<string, unknown> }>()
  for (const [key, value] of Object.entries(properties)) {
    const field = asRecord(value)
    const match = /^q(\d+)(__other)?$/.exec(key)
    if (!field || !match) return null
    const index = Number(match[1])
    if (match[2]) {
      if (field.type !== 'string' || hasRichStringConstraints(field)) return null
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
      if (
        (field.type === 'string' && hasRichStringConstraints(field)) ||
        (field.type === 'array' && hasRichArrayConstraints(field))
      ) {
        return null
      }
      const parsed = parseFieldChoices(field)
      if (!parsed) return null
      const title = nonEmptyTrim(field.title)
      if (!title) return null
      questions.push({
        header: typeof field.description === 'string' ? field.description.trim() : '',
        question: title,
        multiSelect: parsed.multiple,
        options: parsed.choices.map((choice) => ({
          label: choice.label,
          ...(choice.description ? { description: choice.description } : {}),
        })),
        allowsText: other !== undefined,
        secret: false,
      })
      fields.push({
        kind: parsed.multiple ? 'choices' : 'choice',
        key,
        values: parsed.choices.map((choice) => choice.value),
        other: other?.key ?? null,
      })
    } else if (other) {
      const title =
        nonEmptyTrim(other.field.title) ?? nonEmptyTrim(fallbackMessage) ?? t('question.other')
      questions.push({
        header: '',
        question: title,
        multiSelect: false,
        options: [],
        allowsText: true,
        secret: false,
      })
      fields.push({
        kind: 'text',
        key: other.key,
      })
    }
  }
  return { questions, fields }
}

/**
 * Parses OMP's `askDialog` (`qN` + `qN__other`) and question-compatible `formDialog` HTML form
 * schemas (named choice / multi-choice with optional `<key>__other` siblings, plain text, and
 * boolean/`<booldeck>` questions) into Kettu's QuestionCard model. Returns null when a field needs
 * form-specific controls or validation (such as numbers, formats, or length/item bounds) so
 * callers can render the general form card instead.
 */
export function parseOmpAskForm(schema: unknown, fallbackMessage?: string): OmpAskForm | null {
  const root = asRecord(schema)
  const properties = asRecord(root?.properties)
  if (!root || !properties || (root.type !== undefined && root.type !== 'object')) return null
  const entries = Object.entries(properties)
  if (entries.length === 0) return null

  const legacy = parseLegacyOmpAskForm(properties, fallbackMessage)
  if (legacy) return legacy

  const required = new Set(
    Array.isArray(root.required)
      ? root.required.filter((key): key is string => typeof key === 'string')
      : [],
  )
  const records: [string, Record<string, unknown>][] = []
  const choiceMap = new Map<
    string,
    { multiple: boolean; choices: { value: string; label: string; description?: string }[] }
  >()
  for (const [key, value] of entries) {
    const field = asRecord(value)
    if (!field || key === '') return null
    if (field.type === 'string') {
      if (hasRichStringConstraints(field)) return null
      if (field.oneOf !== undefined || field.enum !== undefined) {
        const parsed = parseFieldChoices(field)
        if (!parsed) return null
        choiceMap.set(key, parsed)
      }
    } else if (field.type === 'array') {
      if (hasRichArrayConstraints(field)) return null
      const parsed = parseFieldChoices(field)
      if (!parsed) return null
      choiceMap.set(key, parsed)
    } else if (field.type !== 'boolean') {
      return null
    }
    records.push([key, field])
  }

  // Pair `<key>__other` (and collision-suffixed `<key>__other_*`) sibling fields with their choice
  // question, matching adjacent siblings first as emitted by OMP's `formElicitationSchema`.
  const pairedOther = new Map<string, string>()
  const consumedOther = new Set<string>()
  for (let i = 0; i < records.length; i++) {
    const [key] = records[i]!
    if (!choiceMap.has(key) || i + 1 >= records.length) continue
    const [nextKey, nextField] = records[i + 1]!
    if (
      !consumedOther.has(nextKey) &&
      matchesOtherKey(key, nextKey) &&
      isPlainOptionalString(nextKey, nextField, required)
    ) {
      pairedOther.set(key, nextKey)
      consumedOther.add(nextKey)
    }
  }
  for (const [key] of records) {
    if (!choiceMap.has(key) || pairedOther.has(key)) continue
    const exactOther = `${key}${OTHER_SUFFIX}`
    const otherField = asRecord(properties[exactOther])
    if (
      otherField &&
      !consumedOther.has(exactOther) &&
      isPlainOptionalString(exactOther, otherField, required)
    ) {
      pairedOther.set(key, exactOther)
      consumedOther.add(exactOther)
    }
  }

  const questions: PendingQuestion[] = []
  const fields: OmpAskField[] = []
  for (const [key, field] of records) {
    if (consumedOther.has(key)) continue
    const title = nonEmptyTrim(field.title) ?? key
    const description = nonEmptyTrim(field.description)
    const parsedChoice = choiceMap.get(key)
    if (parsedChoice) {
      const otherKey = pairedOther.get(key) ?? null
      const shortHeader = description && !description.includes('\n') && description.length <= 40
      const questionText =
        description && !shortHeader && description !== title ? `${title} — ${description}` : title
      questions.push({
        header: shortHeader ? description : '',
        question: questionText,
        multiSelect: parsedChoice.multiple,
        options: parsedChoice.choices.map((choice) => ({
          label: choice.label,
          ...(choice.description ? { description: choice.description } : {}),
        })),
        allowsText: otherKey !== null,
        secret: false,
      })
      fields.push({
        kind: parsedChoice.multiple ? 'choices' : 'choice',
        key,
        values: parsedChoice.choices.map((choice) => choice.value),
        other: otherKey,
      })
    } else if (field.type === 'boolean') {
      const questionText =
        description && description !== title ? `${title} — ${description}` : title
      questions.push({
        header: '',
        question: questionText,
        multiSelect: false,
        options: [{ label: t('elicitation.yes') }, { label: t('elicitation.no') }],
        allowsText: false,
        secret: false,
      })
      fields.push({ kind: 'boolean', key })
    } else {
      const questionText =
        description && description !== title ? `${title} (${description})` : title
      questions.push({
        header: '',
        question: questionText,
        multiSelect: false,
        options: [],
        allowsText: true,
        secret: false,
      })
      fields.push({ kind: 'text', key })
    }
  }
  if (questions.length === 0) return null

  const contextMessage = nonEmptyTrim(fallbackMessage)
  if (contextMessage && !isBoilerplateFormMessage(contextMessage, questions[0]!.question)) {
    const first = questions[0]!
    const normalizedContext = contextMessage.replace(/\s*\n+\s*/g, ' ')
    const merged = normalizedContext.includes(first.question)
      ? normalizedContext
      : first.question.includes(normalizedContext)
        ? first.question
        : `${first.question} — ${normalizedContext}`
    questions[0] = { ...first, question: merged }
  }

  return { questions, fields }
}

/** Extracts diagnostic metadata for an unrecognized OMP form elicitation. */
export function describeOmpForm(params: unknown): { keys: string[] } {
  const root = asRecord(params)
  const schema = asRecord(root?.requestedSchema)
  const properties = asRecord(schema?.properties)
  return { keys: properties ? Object.keys(properties) : [] }
}

export function ompAskContent(
  ask: OmpAskForm,
  answers: readonly QuestionAnswer[],
): Record<string, string | boolean | string[]> {
  const content: Record<string, string | boolean | string[]> = {}
  for (const answer of answers) {
    const field = ask.fields[answer.question]
    if (!field) continue
    switch (field.kind) {
      case 'choice': {
        const picked = [...answer.choices]
          .sort((a, b) => a - b)
          .flatMap((index) => field.values[index] ?? [])
        if (picked[0] !== undefined) content[field.key] = picked[0]
        const text = answer.text?.trim()
        if (text && field.other) content[field.other] = text
        break
      }
      case 'choices': {
        const picked = [...answer.choices]
          .sort((a, b) => a - b)
          .flatMap((index) => field.values[index] ?? [])
        if (picked.length > 0) content[field.key] = picked
        const text = answer.text?.trim()
        if (text && field.other) content[field.other] = text
        break
      }
      case 'boolean': {
        const firstChoice = [...answer.choices].sort((a, b) => a - b)[0]
        if (firstChoice === 0) content[field.key] = true
        else if (firstChoice === 1) content[field.key] = false
        break
      }
      case 'text': {
        const text = answer.text?.trim()
        if (text) content[field.key] = text
        break
      }
    }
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
 * Renders OMP's `askDialog`, `formDialog` HTML forms, or single-value `select` / `confirm` /
 * `input` / `editor` form elicitations in Kettu's QuestionCard, confirmation card, or general
 * ElicitationCard. Returns null only when the schema cannot be represented by any card.
 */
export async function askOmpInCard(
  params: unknown,
  options: {
    toolCallId: string
    target: SessionTarget
    signal: AbortSignal
    agentName?: string
  },
): Promise<acp.CreateElicitationResponse | null> {
  const root = asRecord(params)
  if (!root || root.mode !== 'form') return null
  const message = typeof root.message === 'string' ? root.message.trim() : ''
  const schema = asRecord(root.requestedSchema)
  if (!schema) return null
  const properties = asRecord(schema.properties)

  const toolEntryId = resolveToolEntryId(options.target.context(), options.toolCallId)
  const finishEntry = (status: ToolEntry['status']): void => {
    options.target.apply({
      patches: [{ op: 'entry.update', id: toolEntryId, changes: { status } }],
      effects: [],
    })
  }

  // 1. Single-value OMP extension UI elicitations (`select`, `confirm`, `input`, `editor`) with
  // a bare `value` field and no rich form constraints.
  if (properties && Object.keys(properties).length === 1 && Object.hasOwn(properties, 'value')) {
    const field = asRecord(properties.value)
    if (field) {
      const fieldTitle = nonEmptyTrim(field.title)
      const questionText =
        (message && !isBoilerplateFormMessage(message, fieldTitle ?? '') ? message : null) ??
        fieldTitle ??
        nonEmptyTrim(field.description) ??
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

      if (field.type === 'string' && !hasRichStringConstraints(field)) {
        const parsedChoices =
          field.oneOf !== undefined || field.enum !== undefined ? parseFieldChoices(field) : null
        if ((field.oneOf === undefined && field.enum === undefined) || parsedChoices !== null) {
          const choices = parsedChoices?.choices ?? null
          const pendingQuestion: PendingQuestion = choices
            ? {
                header: '',
                question: questionText,
                multiSelect: false,
                options: choices.map((choice) => ({
                  label: choice.label,
                  ...(choice.description ? { description: choice.description } : {}),
                })),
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
                  ? choices.map((choice, index) => ({
                      id: `choice:${index}`,
                      name: choice.label,
                      kind: 'allow_once' as const,
                      ...(choice.description ? { description: choice.description } : {}),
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
          if ('unsupported' in answer) {
            finishEntry('cancelled')
            throw new UnsupportedQuestionError(answer.unsupported)
          }
          let selected: string | undefined
          if ('answers' in answer) {
            const first = answer.answers[0]
            if (choices && first && first.choices.length > 0) {
              selected = choices[first.choices[0]!]?.value
            } else if (!choices && first?.text?.trim()) {
              selected = first.text.trim()
            }
          } else if (choices) {
            const idx = /^choice:(\d+)$/.exec(answer.optionId)
            if (idx) selected = choices[Number(idx[1])]?.value
          }
          if (selected !== undefined) {
            finishEntry('completed')
            return { action: 'accept', content: { value: selected } }
          }
          finishEntry('cancelled')
          return { action: 'decline' }
        }
      }
    }
  }

  // 2. OMP `askDialog` (`qN` / `qN__other`) and question-compatible `formDialog` HTML forms.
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
    if ('unsupported' in answer) {
      finishEntry('cancelled')
      throw new UnsupportedQuestionError(answer.unsupported)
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

  // 3. Rich / general ACP form schemas (numbers, formats, length/item constraints, or empty forms)
  // rendered in Kettu's standard ElicitationCard.
  const fields = formFields(schema)
  if (!fields) return null
  const server = nonEmptyTrim(options.agentName) ?? 'OMP'
  const elicitation: PendingElicitation = {
    kind: 'form',
    server,
    message,
    fields,
  }
  const entry: ToolEntry = {
    kind: 'tool',
    id: toolEntryId,
    title: message.split('\n')[0] || t('elicitation.formTitle', { server }),
    toolKind: 'other',
    status: 'pending',
    content: message ? [{ type: 'markdown', markdown: message }] : [],
    locations: [],
    permission: null,
    permissionResult: null,
    elicitation: { server, kind: 'form' },
  }
  let answer: PermissionAnswer
  try {
    answer = await options.target.requestPermission(
      {
        toolCallId: options.toolCallId,
        toolEntryId,
        output: { patches: [{ op: 'entry.add', entry }], effects: [] },
        options: [
          { id: 'accept', name: t('elicitation.submit'), kind: 'allow_once' },
          { id: 'decline', name: t('elicitation.decline'), kind: 'reject_once' },
        ],
        elicitation,
      },
      options.signal,
    )
  } catch {
    finishEntry('cancelled')
    return { action: 'cancel' }
  }
  if (answer === 'cancelled' || 'answers' in answer || 'unsupported' in answer) {
    finishEntry('cancelled')
    return { action: 'cancel' }
  }
  if ('values' in answer) {
    finishEntry('completed')
    return { action: 'accept', content: answer.values }
  }
  if (answer.optionId === 'decline') {
    finishEntry('completed')
    return { action: 'decline' }
  }
  finishEntry('cancelled')
  return { action: 'cancel' }
}
