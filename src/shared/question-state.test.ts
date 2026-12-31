import { describe, expect, it } from 'vitest'
import type { PendingQuestion } from './thread'
import {
  advance,
  answeredCount,
  choose,
  goReview,
  goTo,
  isAnswered,
  leaveReview,
  skipQuestion,
  startQuestions,
  toAnswers,
  typeText,
} from './question-state'

const SINGLE: PendingQuestion = {
  header: 'Storage',
  question: 'Where should sync data live?',
  multiSelect: false,
  options: [{ label: 'Own server' }, { label: 'Managed' }, { label: 'Export only' }],
  allowsText: true,
  secret: false,
}

const MULTI: PendingQuestion = {
  header: 'Platforms',
  question: 'Which platforms first?',
  multiSelect: true,
  options: [{ label: 'iOS' }, { label: 'Android' }, { label: 'Web' }],
  allowsText: true,
  secret: false,
}

const TEXT_ONLY: PendingQuestion = {
  header: 'Key',
  question: 'API key?',
  multiSelect: false,
  options: [],
  allowsText: true,
  secret: true,
}

describe('question-state', () => {
  it('starts empty and counts answered questions accurately', () => {
    const state = startQuestions(3)
    expect(state.step).toBe(0)
    expect(state.review).toBe(false)
    expect(answeredCount(state)).toBe(0)
    expect(toAnswers(state)).toEqual([])
  })

  it('toggles single-select choices and clears conflicting own-answer text', () => {
    let state = startQuestions(1)
    state = choose(state, SINGLE, 1)
    expect(state.drafts[0]).toEqual({ choices: [1], text: '' })
    expect(isAnswered(state.drafts[0]!)).toBe(true)

    // Pressing the picked single choice again clears it.
    state = choose(state, SINGLE, 1)
    expect(state.drafts[0]).toEqual({ choices: [], text: '' })
    expect(isAnswered(state.drafts[0]!)).toBe(false)

    // Typing non-empty text clears a picked single option; whitespace alone does not.
    state = choose(state, SINGLE, 0)
    state = typeText(state, SINGLE, '   ')
    expect(state.drafts[0]).toEqual({ choices: [0], text: '   ' })

    state = typeText(state, SINGLE, 'iCloud')
    expect(state.drafts[0]).toEqual({ choices: [], text: 'iCloud' })

    // Picking an option afterwards clears the typed text.
    state = choose(state, SINGLE, 2)
    expect(state.drafts[0]).toEqual({ choices: [2], text: '' })
  })

  it('keeps both picked options and own-answer text on multi-select questions', () => {
    let state = startQuestions(1)
    state = choose(state, MULTI, 2)
    state = choose(state, MULTI, 0)
    expect(state.drafts[0]!.choices).toEqual([0, 2])

    state = typeText(state, MULTI, 'Desktop')
    expect(state.drafts[0]).toEqual({ choices: [0, 2], text: 'Desktop' })

    // Unpicking one option keeps the other and the typed text.
    state = choose(state, MULTI, 0)
    expect(state.drafts[0]).toEqual({ choices: [2], text: 'Desktop' })
    expect(toAnswers(state)).toEqual([{ question: 0, choices: [2], text: 'Desktop' }])
  })

  it('clears the skipped question and advances, submitting only answered questions', () => {
    let state = startQuestions(3)
    state = choose(state, SINGLE, 0)
    state = advance(state, false)
    state = choose(state, MULTI, 1)
    state = typeText(state, MULTI, 'Desktop')

    // Skipping question 2 clears its answer and moves to question 3.
    state = skipQuestion(state, false)
    expect(state.step).toBe(2)
    expect(state.drafts[1]).toEqual({ choices: [], text: '' })

    // Skipping on the last question without review clears it and leaves earlier answers intact.
    state = typeText(state, TEXT_ONLY, 'secret')
    state = skipQuestion(state, false)
    expect(state.step).toBe(2)
    expect(state.review).toBe(false)
    expect(toAnswers(state)).toEqual([{ question: 0, choices: [0] }])
  })

  it('enters review on the last question only when guided review is enabled and count > 1', () => {
    let single = startQuestions(1)
    single = advance(single, true)
    expect(single.review).toBe(false)
    expect(goReview(single).review).toBe(false)

    let multi = startQuestions(2)
    multi = choose(multi, SINGLE, 0)
    multi = advance(multi, true)
    expect(multi.step).toBe(1)
    expect(multi.review).toBe(false)

    multi = skipQuestion(multi, true)
    expect(multi.review).toBe(true)
    expect(toAnswers(multi)).toEqual([{ question: 0, choices: [0] }])

    multi = leaveReview(multi)
    expect(multi.review).toBe(false)
    expect(multi.step).toBe(1)

    multi = goTo(multi, 99)
    expect(multi.step).toBe(1)
    multi = goTo(multi, -5)
    expect(multi.step).toBe(0)
  })

  it('trims submitted text and omits empty answers across multiple questions', () => {
    let state = startQuestions(3)
    state = choose(state, SINGLE, 0, 0)
    state = typeText(state, MULTI, '   ', 1)
    state = typeText(state, TEXT_ONLY, '  re_secret_123  ', 2)

    expect(answeredCount(state)).toBe(2)
    expect(toAnswers(state)).toEqual([
      { question: 0, choices: [0] },
      { question: 2, choices: [], text: 're_secret_123' },
    ])
  })
})
