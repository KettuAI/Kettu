// Unsent per-request drafts for interactive session cards (questions, option asks, plan notes,
// MCP elicitation forms, and decision notes). Secret question answers are stripped before storage
// so they stay strictly in memory until submitted or cleared.

import type { FormField, FormValues } from './thread'

export interface QuestionAnswerDraft {
  choices: number[]
  text: string
}

export interface QuestionCardDraft {
  kind: 'question'
  step: number
  review: boolean
  drafts: QuestionAnswerDraft[]
}

export interface OptionCardDraft {
  kind: 'option'
  winner: string | null
}

export interface PlanCardDraft {
  kind: 'plan'
  chosen: string
  note: string
}

export interface FormCardDraft {
  kind: 'form'
  values: Partial<FormValues>
}

export interface DecisionCardDraft {
  kind: 'decision'
  note: string
}

export type SessionCardDraft =
  QuestionCardDraft | OptionCardDraft | PlanCardDraft | FormCardDraft | DecisionCardDraft

export type SessionCardDraftMap = Record<string, SessionCardDraft>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function isFormValue(value: unknown): value is FormValues[string] {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return true
  }
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function parseQuestionAnswerDraft(value: unknown): QuestionAnswerDraft | null {
  if (!isRecord(value) || typeof value.text !== 'string' || !Array.isArray(value.choices)) {
    return null
  }
  const choices: number[] = []
  for (const item of value.choices) {
    if (typeof item === 'number' && Number.isInteger(item) && item >= 0) {
      choices.push(item)
    }
  }
  return { choices, text: value.text }
}

function parseCardDraft(value: unknown): SessionCardDraft | null {
  if (!isRecord(value) || typeof value.kind !== 'string') return null
  switch (value.kind) {
    case 'question': {
      if (
        typeof value.step !== 'number' ||
        !Number.isInteger(value.step) ||
        value.step < 0 ||
        typeof value.review !== 'boolean' ||
        !Array.isArray(value.drafts) ||
        value.drafts.length === 0
      ) {
        return null
      }
      const drafts: QuestionAnswerDraft[] = []
      for (const item of value.drafts) {
        const parsed = parseQuestionAnswerDraft(item)
        if (!parsed) return null
        drafts.push(parsed)
      }
      return { kind: 'question', step: value.step, review: value.review, drafts }
    }
    case 'option': {
      if (value.winner !== null && typeof value.winner !== 'string') return null
      return { kind: 'option', winner: value.winner }
    }
    case 'plan': {
      if (typeof value.chosen !== 'string' || typeof value.note !== 'string') return null
      return { kind: 'plan', chosen: value.chosen, note: value.note }
    }
    case 'form': {
      if (!isRecord(value.values)) return null
      const values: Partial<FormValues> = {}
      let hasValid = false
      for (const [key, entry] of Object.entries(value.values)) {
        if (!isFormValue(entry)) return null
        values[key] = Array.isArray(entry) ? [...entry] : entry
        hasValid = true
      }
      return hasValid ? { kind: 'form', values } : { kind: 'form', values: {} }
    }
    case 'decision': {
      if (typeof value.note !== 'string') return null
      return { kind: 'decision', note: value.note }
    }
    default:
      return null
  }
}

/** Validates persisted session card drafts from storage, dropping malformed entries. */
export function parseSessionCardDrafts(raw: unknown): SessionCardDraftMap {
  if (!isRecord(raw)) return {}
  const result: SessionCardDraftMap = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!key) continue
    const parsed = parseCardDraft(value)
    if (parsed && !isSessionCardDraftEmpty(parsed)) {
      result[key] = parsed
    }
  }
  return result
}

/** Whether a card draft holds no user input worth keeping. */
export function isSessionCardDraftEmpty(draft: SessionCardDraft): boolean {
  switch (draft.kind) {
    case 'question':
      return (
        draft.step === 0 &&
        !draft.review &&
        draft.drafts.every((item) => item.choices.length === 0 && item.text === '')
      )
    case 'option':
      return draft.winner === null || draft.winner === ''
    case 'plan':
      return draft.chosen === '' && draft.note === ''
    case 'form':
      return Object.keys(draft.values).length === 0
    case 'decision':
      return draft.note === ''
  }
}

/**
 * Returns a storage-safe copy of `draft` with secret question texts cleared so secrets never reach
 * disk while non-secret answers and choices still persist.
 */
export function sanitizeSessionCardDraftForStorage(
  draft: SessionCardDraft,
  secretIndices?: ReadonlySet<number>,
): SessionCardDraft {
  if (draft.kind !== 'question' || !secretIndices || secretIndices.size === 0) {
    return draft
  }
  let changed = false
  const drafts = draft.drafts.map((item, index) => {
    if (!secretIndices.has(index) || item.text === '') return item
    changed = true
    return { choices: [...item.choices], text: '' }
  })
  return changed ? { ...draft, drafts } : draft
}

/**
 * Restores a question card's state from a persisted draft plus any in-memory secret texts.
 * Falls back to a clean empty state when the question count no longer matches.
 */
export function restoreQuestionCardDraft(
  draft: SessionCardDraft | null,
  count: number,
  secretTexts?: Readonly<Record<number, string>>,
): { step: number; review: boolean; drafts: QuestionAnswerDraft[] } {
  const empty = () => ({
    step: 0,
    review: false,
    drafts: Array.from({ length: count }, () => ({ choices: [], text: '' })),
  })
  if (count <= 0) return empty()
  if (draft && draft.kind === 'question') {
    if (draft.drafts.length !== count) return empty()
    return {
      step: Math.min(Math.max(draft.step, 0), count - 1),
      review: count > 1 && draft.review,
      drafts: draft.drafts.map((item, index) => {
        const secret = secretTexts?.[index]
        return {
          choices: [...item.choices],
          text: secret !== undefined && secret !== '' ? secret : item.text,
        }
      }),
    }
  }
  if (!secretTexts || Object.keys(secretTexts).length === 0) return empty()
  const base = empty()
  for (const [rawIndex, value] of Object.entries(secretTexts)) {
    const index = Number(rawIndex)
    if (Number.isInteger(index) && index >= 0 && index < count && value !== '') {
      base.drafts[index] = { choices: [], text: value }
    }
  }
  return base
}

/**
 * Restores a plan card's chosen option and note, falling back to `defaultOptionId` if the saved
 * choice is no longer offered while keeping any typed note.
 */
export function restorePlanCardDraft(
  draft: SessionCardDraft | null,
  validOptionIds: readonly string[],
  defaultOptionId: string,
): { chosen: string; note: string } {
  if (!draft || draft.kind !== 'plan') {
    return { chosen: defaultOptionId, note: '' }
  }
  const chosen = validOptionIds.includes(draft.chosen) ? draft.chosen : defaultOptionId
  return { chosen, note: draft.note }
}

/**
 * Merges a persisted elicitation form draft onto the current fields' defaults, ignoring unknown
 * keys and mismatched value types so stale data never corrupts a form.
 */
export function restoreFormCardDraft(
  draft: SessionCardDraft | null,
  fields: readonly FormField[],
  defaults: Partial<FormValues>,
): Partial<FormValues> {
  if (!draft || draft.kind !== 'form') return { ...defaults }
  const merged: Partial<FormValues> = { ...defaults }
  for (const field of fields) {
    if (!(field.key in draft.values)) continue
    const value = draft.values[field.key]
    if (value === undefined) continue
    switch (field.type) {
      case 'boolean':
        if (typeof value === 'boolean') merged[field.key] = value
        break
      case 'text':
        if (typeof value === 'string') merged[field.key] = value
        break
      case 'number':
        if (typeof value === 'string' || typeof value === 'number') merged[field.key] = value
        break
      case 'choice':
        if (typeof value === 'string' && field.choices.some((c) => c.value === value)) {
          merged[field.key] = value
        }
        break
      case 'choices':
        if (Array.isArray(value)) {
          const allowed = new Set(field.choices.map((c) => c.value))
          merged[field.key] = value.filter((item) => allowed.has(item))
        }
        break
    }
  }
  return merged
}

/** Drops card drafts whose keys are no longer active, preserving the map reference when unchanged. */
export function pruneSessionCardDrafts(
  cards: Readonly<SessionCardDraftMap>,
  activeKeys: ReadonlySet<string>,
): SessionCardDraftMap {
  let changed = false
  const next: SessionCardDraftMap = {}
  for (const [key, value] of Object.entries(cards)) {
    if (activeKeys.has(key)) {
      next[key] = value
    } else {
      changed = true
    }
  }
  return changed ? next : (cards as SessionCardDraftMap)
}

/** Draft key for an active decision card's optional note, isolated by entry and version. */
export function decisionCardDraftKey(entryId: string, version: number): string {
  return `decision:${entryId}:v${version}`
}
