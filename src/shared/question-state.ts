// Pure state transitions for an agent's question card: drafts per question, skip behavior,
// single- vs multi-select own-answer rules, and what is submitted on the wire.

import type { PendingQuestion, QuestionAnswer } from './thread'

export interface QuestionDraft {
  choices: number[]
  text: string
}

export interface QuestionState {
  step: number
  review: boolean
  drafts: QuestionDraft[]
}

export function startQuestions(count: number): QuestionState {
  return {
    step: 0,
    review: false,
    drafts: Array.from({ length: count }, () => ({ choices: [], text: '' })),
  }
}

export function isAnswered(draft: QuestionDraft): boolean {
  return draft.choices.length > 0 || draft.text.trim() !== ''
}

export function answeredCount(state: QuestionState): number {
  return state.drafts.filter(isAnswered).length
}

/** Sets the draft of the question at `index`. */
export function withDraftAt(
  state: QuestionState,
  index: number,
  draft: QuestionDraft,
): QuestionState {
  if (index < 0 || index >= state.drafts.length) return state
  return { ...state, drafts: state.drafts.map((d, i) => (i === index ? draft : d)) }
}

/** Sets the draft of the question shown. */
export function withDraft(state: QuestionState, draft: QuestionDraft): QuestionState {
  return withDraftAt(state, state.step, draft)
}

/**
 * Selects or toggles a choice on `stepIndex` (defaults to the shown question).
 * Single-select toggles the picked choice off if pressed again and clears any typed own answer.
 * Multi-select toggles the choice while keeping any typed own answer.
 */
export function choose(
  state: QuestionState,
  question: PendingQuestion,
  index: number,
  stepIndex = state.step,
): QuestionState {
  const draft = state.drafts[stepIndex]
  if (!draft) return state
  if (!question.multiSelect) {
    const picked = draft.choices.includes(index)
    return withDraftAt(state, stepIndex, { choices: picked ? [] : [index], text: '' })
  }
  const choices = draft.choices.includes(index)
    ? draft.choices.filter((choice) => choice !== index)
    : [...draft.choices, index].sort((a, b) => a - b)
  return withDraftAt(state, stepIndex, { ...draft, choices })
}

/**
 * Sets the own-answer text on `stepIndex` (defaults to the shown question).
 * Non-empty text replaces the picked option on a single-select question; on a multi-select
 * question both picked options and typed text are kept.
 */
export function typeText(
  state: QuestionState,
  question: PendingQuestion,
  text: string,
  stepIndex = state.step,
): QuestionState {
  const draft = state.drafts[stepIndex]
  if (!draft) return state
  const replaces = !question.multiSelect && text.trim() !== ''
  return withDraftAt(state, stepIndex, { choices: replaces ? [] : draft.choices, text })
}

export function goTo(state: QuestionState, step: number): QuestionState {
  if (state.drafts.length === 0) return state
  return {
    ...state,
    step: Math.min(Math.max(step, 0), state.drafts.length - 1),
    review: false,
  }
}

/** Moves to the final summary step when there is more than one question. */
export function goReview(state: QuestionState): QuestionState {
  return state.drafts.length > 1 ? { ...state, review: true } : state
}

/** Returns from the final summary step to the active question. */
export function leaveReview(state: QuestionState): QuestionState {
  return { ...state, review: false }
}

/** Moves forward one question, or into the final summary step when `withReview` is set. */
export function advance(state: QuestionState, withReview = true): QuestionState {
  if (state.step < state.drafts.length - 1) {
    return { ...state, step: state.step + 1, review: false }
  }
  return withReview ? goReview(state) : state
}

/**
 * Clears the current question's answer and moves forward (or to review when `withReview` is set).
 * On the last question without review, returns the cleared state ready to submit.
 */
export function skipQuestion(state: QuestionState, withReview: boolean): QuestionState {
  const cleared = withDraft(state, { choices: [], text: '' })
  return advance(cleared, withReview)
}

/** The answered questions only, which is what a submit gives the agent. */
export function toAnswers(state: QuestionState): QuestionAnswer[] {
  const answers: QuestionAnswer[] = []
  state.drafts.forEach((draft, question) => {
    if (!isAnswered(draft)) return
    const text = draft.text.trim()
    answers.push({ question, choices: draft.choices, ...(text ? { text } : {}) })
  })
  return answers
}
