import { describe, expect, it } from 'vitest'
import {
  isSessionCardDraftEmpty,
  parseSessionCardDrafts,
  pruneSessionCardDrafts,
  restoreFormCardDraft,
  restorePlanCardDraft,
  restoreQuestionCardDraft,
  sanitizeSessionCardDraftForStorage,
  type SessionCardDraft,
} from './card-drafts'
import type { FormField } from './thread'

describe('session card drafts (#11326)', () => {
  it('parses valid question, option, plan, form, and decision drafts and drops malformed entries', () => {
    const parsed = parseSessionCardDrafts({
      'req-q': {
        kind: 'question',
        step: 1,
        review: true,
        drafts: [
          { choices: [0], text: '' },
          { choices: [1, 2], text: 'extra details' },
        ],
      },
      'req-opt': { kind: 'option', winner: 'opt-2' },
      'req-plan': { kind: 'plan', chosen: 'exit-plan-auto', note: 'Keep tests passing' },
      'req-form': {
        kind: 'form',
        values: { name: 'Kettu', retries: 3, enabled: true, tags: ['a', 'b'] },
      },
      'dec-1': { kind: 'decision', note: 'Prefer option B' },
      'bad-kind': { kind: 'unknown', foo: 1 },
      'bad-q': { kind: 'question', step: 'nope', review: false, drafts: [] },
      'bad-form': { kind: 'form', values: { nested: { nope: true } } },
    })

    expect(parsed).toEqual({
      'req-q': {
        kind: 'question',
        step: 1,
        review: true,
        drafts: [
          { choices: [0], text: '' },
          { choices: [1, 2], text: 'extra details' },
        ],
      },
      'req-opt': { kind: 'option', winner: 'opt-2' },
      'req-plan': { kind: 'plan', chosen: 'exit-plan-auto', note: 'Keep tests passing' },
      'req-form': {
        kind: 'form',
        values: { name: 'Kettu', retries: 3, enabled: true, tags: ['a', 'b'] },
      },
      'dec-1': { kind: 'decision', note: 'Prefer option B' },
    })
  })

  it('strips secret question texts before storage while preserving non-secret answers', () => {
    const draft: SessionCardDraft = {
      kind: 'question',
      step: 1,
      review: false,
      drafts: [
        { choices: [0], text: 'public note' },
        { choices: [], text: 'super-secret-api-key' },
      ],
    }

    const sanitized = sanitizeSessionCardDraftForStorage(draft, new Set([1]))
    expect(sanitized).toEqual({
      kind: 'question',
      step: 1,
      review: false,
      drafts: [
        { choices: [0], text: 'public note' },
        { choices: [], text: '' },
      ],
    })
    expect(JSON.stringify(sanitized)).not.toContain('super-secret-api-key')

    // A draft that only held secret text becomes empty for persistence.
    const secretOnly: SessionCardDraft = {
      kind: 'question',
      step: 0,
      review: false,
      drafts: [{ choices: [], text: 'top-secret' }],
    }
    const strippedSecretOnly = sanitizeSessionCardDraftForStorage(secretOnly, new Set([0]))
    expect(isSessionCardDraftEmpty(strippedSecretOnly)).toBe(true)
  })

  it('restores question drafts with clamped step and merges in-memory secret texts without leaking across counts', () => {
    const stored: SessionCardDraft = {
      kind: 'question',
      step: 5,
      review: true,
      drafts: [
        { choices: [1], text: 'first' },
        { choices: [], text: '' },
      ],
    }

    const restored = restoreQuestionCardDraft(stored, 2, { 1: 'secret-token' })
    expect(restored).toEqual({
      step: 1,
      review: true,
      drafts: [
        { choices: [1], text: 'first' },
        { choices: [], text: 'secret-token' },
      ],
    })

    // Mismatched question count falls back cleanly instead of applying stale answers.
    expect(restoreQuestionCardDraft(stored, 3, { 1: 'secret-token' })).toEqual({
      step: 0,
      review: false,
      drafts: [
        { choices: [], text: '' },
        { choices: [], text: '' },
        { choices: [], text: '' },
      ],
    })
  })

  it('restores plan and form drafts safely against current options and fields', () => {
    expect(
      restorePlanCardDraft(
        { kind: 'plan', chosen: 'removed-mode', note: 'Update API' },
        ['exit-plan-auto', 'exit-plan-default'],
        'exit-plan-auto',
      ),
    ).toEqual({ chosen: 'exit-plan-auto', note: 'Update API' })

    const fields: FormField[] = [
      { key: 'title', title: 'Title', type: 'text', required: true },
      { key: 'retries', title: 'Retries', type: 'number', integer: true, required: false },
      { key: 'enabled', title: 'Enabled', type: 'boolean', required: false, default: false },
      {
        key: 'tags',
        title: 'Tags',
        type: 'choices',
        choices: [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ],
        required: false,
      },
    ]

    expect(
      restoreFormCardDraft(
        {
          kind: 'form',
          values: {
            title: 'Draft title',
            retries: '4',
            enabled: true,
            tags: ['a', 'unknown'],
            staleKey: 'ignored',
          },
        },
        fields,
        { enabled: false, tags: [] },
      ),
    ).toEqual({
      title: 'Draft title',
      retries: '4',
      enabled: true,
      tags: ['a'],
    })
  })

  it('prunes drafts whose requests are no longer pending while keeping active ones', () => {
    const cards: Record<string, SessionCardDraft> = {
      'req-1': { kind: 'option', winner: 'a' },
      'req-2': { kind: 'plan', chosen: 'mode-1', note: 'still open' },
    }
    const next = pruneSessionCardDrafts(cards, new Set(['req-2']))
    expect(next).toEqual({
      'req-2': { kind: 'plan', chosen: 'mode-1', note: 'still open' },
    })
    expect(pruneSessionCardDrafts(next, new Set(['req-2']))).toBe(next)
  })
})
