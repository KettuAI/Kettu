// agy's `ask_question` as Kettu's question card. Told the client takes forms, agy 1.5.15+ asks it
// as a form elicitation tied to the call: a field `qN` for a choice among its `oneOf` values or,
// for a multiple choice, a list of its `items.anyOf` values, paired with `qN_other` for the user's
// own words — or `qN_other` alone when a question has no preset options (agy 1.5.28+). It answers
// the call once the form is accepted and goes on in the same turn; a form declined marks the
// questions skipped.

import type {
  CreateElicitationResponse,
  SessionUpdate,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk/unstable'
import type { PendingQuestion, PermissionOption, QuestionAnswer } from '@shared/thread'
import type { SessionTarget } from '../connection'
import { t } from '../i18n'
import { compareVersions } from '../versions'
import { mapPermissionToolCall } from './mapper'

export const AGY_QUESTIONS_VERSION = '1.5.15'

/** The first agy whose `/grill-me` asks a round of related questions together. */
export const AGY_ROUNDS_VERSION = '1.6.2'

/** What agy is told it may ask: forms, beside the pages of a sign-in. */
export const AGY_ELICITATION = { form: {}, url: {} }

/** Whether agy asks its questions as forms: a version it was measured on. */
export function asksQuestions(version: string | null): boolean {
  return version !== null && compareVersions(version, AGY_QUESTIONS_VERSION) >= 0
}

/** Where one question's answer goes in the form: its choice field (null when open-ended), offered values, and text field. */
interface AskField {
  key: string | null
  multiple: boolean
  /** The value of each option, in the order of the card's tiles. */
  values: string[]
  other: string | null
}

/** The questions of one form, as the card shows them and as the form takes their answers. */
export interface AgyAsk {
  questions: PendingQuestion[]
  fields: AskField[]
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** The `{ const, title }` (or plain string `enum`) options of a choice, or null when invalid. */
function options(list: unknown): { value: string; label: string; description?: string }[] | null {
  if (!Array.isArray(list) || list.length === 0) return null
  const found: { value: string; label: string; description?: string }[] = []
  for (const item of list) {
    if (typeof item === 'string') {
      if (item === '') return null
      found.push({ value: item, label: item })
      continue
    }
    const option = record(item)
    if (typeof option?.const !== 'string' || typeof option.title !== 'string') return null
    if (option.title === '') return null
    const description =
      typeof option.description === 'string' && option.description.trim() !== ''
        ? option.description.trim()
        : undefined
    found.push({
      value: option.const,
      label: option.title,
      ...(description ? { description } : {}),
    })
  }
  return new Set(found.map((option) => option.value)).size === found.length ? found : null
}

/**
 * The questions a form schema asks, in agy's order. Supports both choice questions (`qN`, with
 * optional `qN_other`) and open-ended questions (`qN_other` alone with a non-empty `title`). Null
 * for any schema that is not agy's ask: an unknown field, invalid shape, or a required field.
 */
export function agyAsk(schema: unknown): AgyAsk | null {
  const root = record(schema)
  const properties = record(root?.properties)
  if (!properties || root?.type !== 'object') return null
  if (Array.isArray(root.required) && root.required.length > 0) return null
  const asked = new Map<number, { key: string; field: Record<string, unknown> }>()
  const texts = new Map<number, { key: string; field: Record<string, unknown> }>()
  for (const [key, value] of Object.entries(properties)) {
    const field = record(value)
    const match = /^q(\d+)(_other)?$/.exec(key)
    if (!field || !match) return null
    const number = Number(match[1])
    if (match[2]) {
      if (field.type !== 'string' || texts.has(number)) return null
      texts.set(number, { key, field })
    } else {
      if (asked.has(number)) return null
      asked.set(number, { key, field })
    }
  }
  const numbers = [...new Set([...asked.keys(), ...texts.keys()])].sort((a, b) => a - b)
  if (numbers.length === 0) return null
  const ask: AgyAsk = { questions: [], fields: [] }
  for (const number of numbers) {
    const primary = asked.get(number)
    const other = texts.get(number)
    if (primary) {
      const { key, field } = primary
      const multiple = field.type === 'array'
      const items = record(field.items)
      const choices = multiple
        ? options(items?.anyOf ?? items?.oneOf ?? items?.enum)
        : options(field.oneOf ?? field.enum)
      if (!choices || (!multiple && field.type !== 'string')) return null
      if (typeof field.title !== 'string' || field.title.trim() === '') return null
      ask.questions.push({
        header: '',
        question: field.title,
        multiSelect: multiple,
        options: choices.map((choice) => ({
          label: choice.label,
          ...(choice.description ? { description: choice.description } : {}),
        })),
        allowsText: other !== undefined,
        secret: false,
      })
      ask.fields.push({
        key,
        multiple,
        values: choices.map((choice) => choice.value),
        other: other?.key ?? null,
      })
    } else if (other) {
      if (typeof other.field.title !== 'string' || other.field.title.trim() === '') return null
      ask.questions.push({
        header: '',
        question: other.field.title,
        multiSelect: false,
        options: [],
        allowsText: true,
        secret: false,
      })
      ask.fields.push({
        key: null,
        multiple: false,
        values: [],
        other: other.key,
      })
    }
  }
  return ask
}

/** Extracts diagnostic metadata for an unrecognized agy form elicitation. */
export function describeAgyForm(params: unknown): { toolCallId: string | null; keys: string[] } {
  const root = record(params)
  const toolCallId =
    typeof root?.toolCallId === 'string' && root.toolCallId !== '' ? root.toolCallId : null
  const schema = record(root?.requestedSchema)
  const properties = record(schema?.properties)
  return { toolCallId, keys: properties ? Object.keys(properties) : [] }
}

/** The form's content for the user's answers; a question left unanswered has no field. */
export function askContent(
  ask: AgyAsk,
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

/**
 * The first question's choices and Something else, which a client that shows no questions answers
 * with: a choice answers the first question alone, Something else declines the form.
 */
function askOptions(ask: AgyAsk): PermissionOption[] {
  return [
    ...ask.questions[0]!.options.map((option, index) => ({
      id: `answer:${index}`,
      name: option.label,
      kind: 'allow_once' as const,
    })),
    { id: 'other', name: t('question.other'), kind: 'reject_once' as const },
  ]
}

/**
 * Shows an ask's form as a question card and answers it: the answered questions accepted, an empty
 * submission declined (marked skipped by agy), and a withdrawn or cancelled request cancelled.
 * Null for a form that is not agy's ask, which is not shown.
 */
export async function askInCard(
  params: unknown,
  target: SessionTarget,
  signal: AbortSignal,
  version: string | null,
  log?: (message: string) => void,
): Promise<CreateElicitationResponse | null> {
  const { mode, toolCallId, requestedSchema } = record(params) ?? {}
  if (mode !== 'form' || typeof toolCallId !== 'string' || toolCallId === '') return null
  const ask = agyAsk(requestedSchema)
  if (!ask) return null
  const first = ask.questions[0]!.question
  const call: ToolCallUpdate = { toolCallId, title: first, kind: 'other' }
  const { entryId, output } = mapPermissionToolCall(call, target.context(), first)
  let answer
  try {
    answer = await target.requestPermission(
      {
        toolCallId,
        toolEntryId: entryId,
        output,
        options: askOptions(ask),
        questions: ask.questions,
        ...(version !== null && compareVersions(version, AGY_ROUNDS_VERSION) >= 0
          ? { questionsTogether: true as const }
          : {}),
      },
      signal,
    )
  } catch {
    // Withdrawn: agy no longer waits for the answer.
    return { action: 'cancel' }
  }
  if (answer === 'cancelled' || 'values' in answer) return { action: 'cancel' }
  if ('unsupported' in answer) {
    // Decline rather than returning an RPC error: agy treats an elicitation RPC error as
    // FallbackQuestionFormToChat, printing `[1]..[N]` text, ending the turn early, and leaving
    // `ask_question` pending so the next prompt is swallowed as `A1: ...`. Declining completes the
    // tool call immediately in the same turn with all questions skipped.
    log?.(`agy ask_question (${toolCallId}) unavailable: ${answer.unsupported}`)
    return { action: 'decline' }
  }
  let answers: readonly QuestionAnswer[] = []
  if ('answers' in answer) {
    answers = answer.answers
  } else {
    const index = /^answer:(\d+)$/.exec(answer.optionId)
    if (index) answers = [{ question: 0, choices: [Number(index[1])] }]
  }
  const content = askContent(ask, answers)
  if (Object.keys(content).length > 0) return { action: 'accept', content }
  log?.(`agy ask_question (${toolCallId}) submitted without answers; declining form`)
  return { action: 'decline' }
}

/**
 * The asks whose card waits for the user, by session and call. agy can stop waiting for an answer
 * without cancelling its request, as it did for a sub-agent's question not answered in time: it
 * only fails the call. Its card is then withdrawn, so a late answer is not shown as given.
 */
export class OpenAsks {
  private readonly open = new Map<string, AbortController>()

  /** Runs `ask` with a signal that also aborts once agy ends the call the form belongs to. */
  async run<T>(
    params: unknown,
    signal: AbortSignal,
    ask: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const { sessionId, toolCallId } = record(params) ?? {}
    if (typeof sessionId !== 'string' || typeof toolCallId !== 'string') return ask(signal)
    const key = `${sessionId}\n${toolCallId}`
    const controller = new AbortController()
    const stop = (): void => controller.abort(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    this.open.set(key, controller)
    try {
      return await ask(controller.signal)
    } finally {
      signal.removeEventListener('abort', stop)
      if (this.open.get(key) === controller) this.open.delete(key)
    }
  }

  /** Withdraws the card of an ask whose call agy finished or failed while the card waited. */
  ended(sessionId: string, update: SessionUpdate): void {
    if (update.sessionUpdate !== 'tool_call_update') return
    if (update.status !== 'completed' && update.status !== 'failed') return
    this.open
      .get(`${sessionId}\n${update.toolCallId}`)
      ?.abort(new Error('agy ended the call its question belongs to'))
  }
}
