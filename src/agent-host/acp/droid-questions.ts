// Factory Droid's `AskUser` tool as Kettu's question card. Told the client takes forms, Droid asks
// a batch of `question_<N>` fields: a choice among its `oneOf` values, a list of its `items.anyOf`
// values, or a text answer. A choice question's own words go to `question_<N>_other`. Droid cancels
// the whole turn if any required field is missing or declined, so skipped required questions are
// filled with `(skipped)` when the schema accepts free text, letting Droid continue the turn.

import type { CreateElicitationResponse, ToolCallUpdate } from '@agentclientprotocol/sdk/unstable'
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
import { toolEntryId as resolveToolEntryId, type MapperOutput } from '../session-updates'
import { mapPermissionToolCall } from './mapper'

/** What Droid is told it may ask: forms, beside the pages of a sign-in. */
export const DROID_ELICITATION = { form: {}, url: {} }

/** Placeholder sent for a required question the user skipped while answering a batch. */
const SKIPPED_ANSWER = '(skipped)'

type DroidAskField =
  | {
      kind: 'choice'
      key: string
      required: boolean
      /** The value of each option, in the order of the card's tiles. */
      values: string[]
      other: string | null
    }
  | {
      kind: 'choices'
      key: string
      required: boolean
      values: string[]
      other: string | null
    }
  | {
      kind: 'text'
      key: string
      required: boolean
    }

/** The questions of one form, as the card shows them and as the form takes their answers. */
export interface DroidAskForm {
  questions: PendingQuestion[]
  fields: DroidAskField[]
}

interface ChoiceOption {
  value: string
  label: string
  description?: string
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** The `{ const, title, description }` options of a choice, or null when they are not all that shape. */
function choiceOptions(list: unknown): ChoiceOption[] | null {
  if (!Array.isArray(list) || list.length === 0) return null
  const found: ChoiceOption[] = []
  for (const item of list) {
    const option = record(item)
    if (typeof option?.const !== 'string' || typeof option.title !== 'string') return null
    if (option.title.trim() === '') return null
    const description = typeof option.description === 'string' ? option.description.trim() : ''
    found.push({
      value: option.const,
      label: option.title,
      ...(description !== '' ? { description } : {}),
    })
  }
  return new Set(found.map((option) => option.value)).size === found.length ? found : null
}

/** A field's topic and question: its title, and its description when it has one. */
function fieldText(field: Record<string, unknown>): { header: string; question: string } | null {
  const title = typeof field.title === 'string' ? field.title : ''
  const description = typeof field.description === 'string' ? field.description : ''
  if (description.trim() !== '') {
    return { header: title.trim() === '' ? '' : title, question: description }
  }
  if (title.trim() !== '') return { header: '', question: title }
  return null
}

/** Whether a field has string constraints that only the general elicitation card validates. */
function hasUnsupportedStringConstraints(
  field: Record<string, unknown>,
  allowMinOne = false,
): boolean {
  if (field.format !== undefined || field.maxLength !== undefined) return true
  if (field.minLength === undefined) return false
  return !(allowMinOne && field.minLength === 1)
}

/** Whether a list field has item bounds that only the general elicitation card validates. */
function hasUnsupportedArrayConstraints(field: Record<string, unknown>): boolean {
  if (field.maxItems !== undefined) return true
  return field.minItems !== undefined && field.minItems !== 1
}

/** Whether a field is an open-ended text answer rather than a choice or a list. */
function isTextAnswer(field: Record<string, unknown>): boolean {
  return field.type === 'string' && field.oneOf === undefined && field.enum === undefined
}

/**
 * The questions a Droid `AskUser` form asks, in numeric order. Supports choice (`question_<N>` with
 * `oneOf`), multiple choice (`question_<N>` with `items.anyOf`) and open-ended (`question_<N>` as a
 * plain string) questions, with an optional `question_<N>_other` field for a choice's own words.
 * Null for any schema that is not Droid's ask.
 */
export function parseDroidAskForm(schema: unknown): DroidAskForm | null {
  const root = record(schema)
  const properties = record(root?.properties)
  if (!properties || root?.type !== 'object') return null
  const required = new Set(
    Array.isArray(root.required)
      ? root.required.filter((key): key is string => typeof key === 'string')
      : [],
  )
  const primaries = new Map<number, { key: string; field: Record<string, unknown> }>()
  const others = new Map<number, { key: string; field: Record<string, unknown> }>()
  for (const [key, value] of Object.entries(properties)) {
    const field = record(value)
    const match = /^question_(\d+)(_other)?$/.exec(key)
    if (!field || !match) return null
    const number = Number(match[1])
    if (match[2]) {
      if (
        !isTextAnswer(field) ||
        required.has(key) ||
        hasUnsupportedStringConstraints(field) ||
        others.has(number)
      ) {
        return null
      }
      others.set(number, { key, field })
    } else {
      if (primaries.has(number)) return null
      primaries.set(number, { key, field })
    }
  }
  if (primaries.size === 0) return null
  for (const number of others.keys()) {
    if (!primaries.has(number)) return null
  }
  const ask: DroidAskForm = { questions: [], fields: [] }
  for (const number of [...primaries.keys()].sort((a, b) => a - b)) {
    const { key, field } = primaries.get(number)!
    const other = others.get(number)
    const text = fieldText(field)
    if (!text) return null
    const isRequired = required.has(key)
    if (field.type === 'string') {
      if (field.oneOf !== undefined) {
        if (hasUnsupportedStringConstraints(field)) return null
        const choices = choiceOptions(field.oneOf)
        if (!choices) return null
        const hasOtherOption = choices.some((choice) => choice.value === 'other')
        if (other !== undefined && !hasOtherOption) return null
        const paired = other !== undefined && hasOtherOption
        const offered = choices.filter((choice) => !(paired && choice.value === 'other'))
        if (offered.length === 0) return null
        ask.questions.push({
          header: text.header,
          question: text.question,
          multiSelect: false,
          options: offered.map((choice) => ({
            label: choice.label,
            ...(choice.description ? { description: choice.description } : {}),
          })),
          allowsText: paired,
          secret: false,
        })
        ask.fields.push({
          kind: 'choice',
          key,
          required: isRequired,
          values: offered.map((choice) => choice.value),
          other: paired ? other.key : null,
        })
      } else if (field.enum !== undefined) {
        return null
      } else {
        if (other !== undefined || hasUnsupportedStringConstraints(field, true)) return null
        ask.questions.push({
          header: text.header,
          question: text.question,
          multiSelect: false,
          options: [],
          allowsText: true,
          secret: false,
        })
        ask.fields.push({ kind: 'text', key, required: isRequired })
      }
    } else if (field.type === 'array') {
      if (hasUnsupportedArrayConstraints(field)) return null
      const items = record(field.items)
      const choices = choiceOptions(items?.anyOf)
      if (!choices) return null
      const hasOtherOption = choices.some((choice) => choice.value === 'other')
      if (other !== undefined && !hasOtherOption) return null
      const paired = other !== undefined && hasOtherOption
      const offered = choices.filter((choice) => !(paired && choice.value === 'other'))
      if (offered.length === 0) return null
      ask.questions.push({
        header: text.header,
        question: text.question,
        multiSelect: true,
        options: offered.map((choice) => ({
          label: choice.label,
          ...(choice.description ? { description: choice.description } : {}),
        })),
        allowsText: paired,
        secret: false,
      })
      ask.fields.push({
        kind: 'choices',
        key,
        required: isRequired,
        values: offered.map((choice) => choice.value),
        other: paired ? other.key : null,
      })
    } else {
      return null
    }
  }
  return ask
}

/** Extracts diagnostic metadata for an unrecognized Droid form elicitation. */
export function describeDroidForm(params: unknown): { toolCallId: string | null; keys: string[] } {
  const root = record(params)
  const toolCallId =
    typeof root?.toolCallId === 'string' && root.toolCallId !== '' ? root.toolCallId : null
  const schema = record(root?.requestedSchema)
  const properties = record(schema?.properties)
  return { toolCallId, keys: properties ? Object.keys(properties) : [] }
}

/**
 * The form's content for the user's answers, as Droid reads it: a choice's value, a list's values
 * in option order, and its own words in the `_other` field. Any skipped required question that
 * accepts text or `other` is filled with `(skipped)` so Droid continues the turn instead of
 * cancelling it. Null when nothing could be sent or a skipped required choice has no `_other` field.
 */
export function droidAskContent(
  ask: DroidAskForm,
  answers: readonly QuestionAnswer[],
): Record<string, string | string[]> | null {
  const content: Record<string, string | string[]> = {}
  for (const answer of answers) {
    const field = ask.fields[answer.question]
    if (!field) continue
    switch (field.kind) {
      case 'choice': {
        const picked = [...answer.choices]
          .sort((a, b) => a - b)
          .flatMap((index) => field.values[index] ?? [])
        const text = answer.text?.trim()
        if (text && field.other) {
          content[field.key] = 'other'
          content[field.other] = text
        } else if (picked[0] !== undefined) {
          content[field.key] = picked[0]
        }
        break
      }
      case 'choices': {
        const picked = [...answer.choices]
          .sort((a, b) => a - b)
          .flatMap((index) => field.values[index] ?? [])
          .filter((value, index, all) => all.indexOf(value) === index)
        const text = answer.text?.trim()
        if (text && field.other) picked.push('other')
        if (picked.length > 0) content[field.key] = picked
        if (text && field.other) content[field.other] = text
        break
      }
      case 'text': {
        const text = answer.text?.trim()
        if (text) content[field.key] = text
        break
      }
    }
  }
  for (const field of ask.fields) {
    if (!field.required) continue
    if (field.kind === 'text') {
      if (content[field.key] === undefined) content[field.key] = SKIPPED_ANSWER
      continue
    }
    if (field.kind === 'choice') {
      const value = content[field.key]
      if (value === undefined) {
        if (field.other === null) return null
        content[field.key] = 'other'
        content[field.other] = SKIPPED_ANSWER
        continue
      }
      if (value === 'other' && field.other !== null && content[field.other] === undefined) {
        return null
      }
      continue
    }
    const values = content[field.key]
    if (!Array.isArray(values) || values.length === 0) {
      if (field.other === null) return null
      content[field.key] = ['other']
      content[field.other] = SKIPPED_ANSWER
      continue
    }
    if (values.includes('other') && field.other !== null && content[field.other] === undefined) {
      return null
    }
  }
  return Object.keys(content).length > 0 ? content : null
}

/** The first question's choices and Something else, for a client that shows no questions. */
function droidOptions(questions: readonly PendingQuestion[]): PermissionOption[] {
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

function nonEmptyTrim(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : null
}

export interface DroidAskOptions {
  /** The ID a synthetic tool entry gets when the form names no call of its own. */
  fallbackToolCallId: string
  target: SessionTarget
  signal: AbortSignal
  agentName?: string
  log?: (message: string) => void
}

/**
 * Shows a Droid `AskUser` form in Kettu's question card, or a generic form Droid forwards in the
 * standard elicitation card. Null only for a form neither card can represent.
 */
export async function askDroidInCard(
  params: unknown,
  options: DroidAskOptions,
): Promise<CreateElicitationResponse | null> {
  const root = record(params)
  if (!root || root.mode !== 'form') return null
  const toolCallId =
    typeof root.toolCallId === 'string' && root.toolCallId !== '' ? root.toolCallId : null
  const ask = parseDroidAskForm(root.requestedSchema)
  if (ask) {
    const first = ask.questions[0]!.question
    let toolEntryId: string
    let output: MapperOutput
    if (toolCallId !== null) {
      const call: ToolCallUpdate = { toolCallId, title: first, kind: 'other' }
      const mapped = mapPermissionToolCall(call, options.target.context(), first)
      toolEntryId = mapped.entryId
      output = mapped.output
    } else {
      toolEntryId = resolveToolEntryId(options.target.context(), options.fallbackToolCallId)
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
      output = { patches: [{ op: 'entry.add' as const, entry }], effects: [] }
    }
    const finish = (status: ToolEntry['status']): void => {
      // Droid completes its own call; a synthetic entry is Kettu's to finish.
      if (toolCallId !== null) return
      options.target.apply({
        patches: [{ op: 'entry.update', id: toolEntryId, changes: { status } }],
        effects: [],
      })
    }
    let answer: PermissionAnswer
    try {
      answer = await options.target.requestPermission(
        {
          toolCallId: toolCallId ?? options.fallbackToolCallId,
          toolEntryId,
          output,
          options: droidOptions(ask.questions),
          questions: ask.questions,
        },
        options.signal,
      )
    } catch {
      finish('cancelled')
      return { action: 'cancel' }
    }
    if (answer === 'cancelled' || 'values' in answer) {
      finish('cancelled')
      return { action: 'cancel' }
    }
    if ('unsupported' in answer) {
      finish('cancelled')
      throw new UnsupportedQuestionError(answer.unsupported)
    }
    let answers: readonly QuestionAnswer[]
    if ('answers' in answer) {
      answers = answer.answers
    } else {
      const index = /^answer:(\d+)$/.exec(answer.optionId)
      if (!index) {
        finish('cancelled')
        return { action: 'decline' }
      }
      answers = [{ question: 0, choices: [Number(index[1])] }]
    }
    const content = droidAskContent(ask, answers)
    if (content) {
      finish('completed')
      return { action: 'accept', content }
    }
    finish('cancelled')
    options.log?.(
      `droid AskUser (${toolCallId ?? options.fallbackToolCallId}) submitted without answers; declining form`,
    )
    return { action: 'decline' }
  }

  const fields = formFields(root.requestedSchema)
  if (!fields) return null
  const message = typeof root.message === 'string' ? root.message.trim() : ''
  const server = nonEmptyTrim(options.agentName) ?? 'Factory Droid'
  const elicitation: PendingElicitation = { kind: 'form', server, message, fields }
  const id = options.fallbackToolCallId
  const toolEntryId = resolveToolEntryId(options.target.context(), id)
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
  const finish = (status: ToolEntry['status']): void => {
    options.target.apply({
      patches: [{ op: 'entry.update', id: toolEntryId, changes: { status } }],
      effects: [],
    })
  }
  let answer: PermissionAnswer
  try {
    answer = await options.target.requestPermission(
      {
        toolCallId: id,
        toolEntryId,
        output: { patches: [{ op: 'entry.add' as const, entry }], effects: [] },
        options: [
          { id: 'accept', name: t('elicitation.submit'), kind: 'allow_once' },
          { id: 'decline', name: t('elicitation.decline'), kind: 'reject_once' },
        ],
        elicitation,
      },
      options.signal,
    )
  } catch {
    finish('cancelled')
    return { action: 'cancel' }
  }
  if (answer === 'cancelled' || 'answers' in answer || 'unsupported' in answer) {
    finish('cancelled')
    return { action: 'cancel' }
  }
  if ('values' in answer) {
    finish('completed')
    return { action: 'accept', content: answer.values }
  }
  if (answer.optionId === 'decline') {
    finish('completed')
    return { action: 'decline' }
  }
  finish('cancelled')
  return { action: 'cancel' }
}

/**
 * Handles a Factory Droid `elicitation/create` request across ACP v1 and ACP v2 connections,
 * logging and declining unrecognized form schemas while converting unsupported question errors.
 */
export async function handleDroidElicitation(options: {
  params: unknown
  signal: AbortSignal
  sessionId: string
  target: SessionTarget
  openAsks: {
    run<T>(
      params: unknown,
      signal: AbortSignal,
      ask: (signal: AbortSignal) => Promise<T>,
    ): Promise<T>
  }
  fallbackToolCallId: string
  agentName?: string
  hooks: {
    ignored(sessionId: string | null, what: string): void
    log(level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>): void
  }
  onUnsupported(message: string): Error
}): Promise<CreateElicitationResponse | null> {
  let answer: CreateElicitationResponse | null
  try {
    answer = await options.openAsks.run(options.params, options.signal, (signal) =>
      askDroidInCard(options.params, {
        fallbackToolCallId: options.fallbackToolCallId,
        target: options.target,
        signal,
        agentName: options.agentName,
        log: (message) => options.hooks.log('info', message, { sessionId: options.sessionId }),
      }),
    )
  } catch (error) {
    if (error instanceof UnsupportedQuestionError) {
      throw options.onUnsupported(error.message)
    }
    throw error
  }
  if (answer) return answer
  if (record(options.params)?.mode === 'form') {
    const info = describeDroidForm(options.params)
    const detail = `unrecognized droid form elicitation (toolCallId=${info.toolCallId ?? 'none'}, keys=${info.keys.join(',') || 'none'})`
    options.hooks.ignored(options.sessionId, detail)
    options.hooks.log('warn', detail, {
      sessionId: options.sessionId,
      toolCallId: info.toolCallId,
      keys: info.keys,
    })
    return { action: 'decline' }
  }
  return null
}
