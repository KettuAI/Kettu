import { describe, expect, it } from 'vitest'
import {
  clearDecisionSelection,
  decisionSelectionKey,
  defaultDecisionOptionId,
  recordDecisionSelection,
  resolveDecisionSelectedId,
  validateDecisionOptionsInput,
  type DecisionSelectionEntry,
} from './decision'

describe('decision selection helpers', () => {
  const withRecommended = [{ id: 'A', recommended: true as const }, { id: 'B' }, { id: 'C' }]
  const withoutRecommended = [{ id: 'A' }, { id: 'B' }]

  it('defaults to the recommended option only when no explicit selection exists', () => {
    expect(defaultDecisionOptionId(withRecommended)).toBe('A')
    expect(defaultDecisionOptionId(withoutRecommended)).toBeNull()
    expect(resolveDecisionSelectedId(undefined, 1, withRecommended)).toBe('A')
    expect(resolveDecisionSelectedId(undefined, 1, withoutRecommended)).toBeNull()
  })

  it('preserves an explicit non-recommended selection for the matching version', () => {
    expect(resolveDecisionSelectedId({ version: 1, optionId: 'B' }, 1, withRecommended)).toBe('B')
    expect(resolveDecisionSelectedId({ version: 1, optionId: 'B' }, 1, withoutRecommended)).toBe(
      'B',
    )
  })

  it('falls back to the default option when version changes or stored option no longer exists', () => {
    expect(resolveDecisionSelectedId({ version: 1, optionId: 'B' }, 2, withRecommended)).toBe('A')
    expect(
      resolveDecisionSelectedId({ version: 1, optionId: 'B' }, 2, withoutRecommended),
    ).toBeNull()
    expect(resolveDecisionSelectedId({ version: 1, optionId: 'removed' }, 1, withRecommended)).toBe(
      'A',
    )
    expect(
      resolveDecisionSelectedId({ version: 1, optionId: 'removed' }, 1, withoutRecommended),
    ).toBeNull()
  })

  it('builds collision-free session and entry selection keys', () => {
    expect(decisionSelectionKey('s:1', 'd')).not.toBe(decisionSelectionKey('s', '1:d'))
    expect(decisionSelectionKey('session-1', 'layout')).not.toBe(
      decisionSelectionKey('session-2', 'layout'),
    )
    expect(decisionSelectionKey('session-1', 'layout')).toBe(
      decisionSelectionKey('session-1', 'layout'),
    )
  })

  it('records selections idempotently, updates versions/options, evicts oldest past limit, and clears cleanly', () => {
    let state: Record<string, DecisionSelectionEntry> = {}

    state = recordDecisionSelection(state, 's1', 'd1', 1, 'B', 2)
    expect(state[decisionSelectionKey('s1', 'd1')]).toEqual({ version: 1, optionId: 'B' })

    // Re-selecting the same version and option returns the exact same map reference.
    const sameRef = recordDecisionSelection(state, 's1', 'd1', 1, 'B', 2)
    expect(sameRef).toBe(state)

    // Updating the option overwrites in place and refreshes recency.
    state = recordDecisionSelection(state, 's1', 'd1', 1, 'C', 2)
    expect(state[decisionSelectionKey('s1', 'd1')]).toEqual({ version: 1, optionId: 'C' })

    // Adding a second decision stays within limit = 2; adding a third evicts the oldest untouched entry.
    state = recordDecisionSelection(state, 's2', 'd1', 1, 'A', 2)
    // Refresh s1:d1 so s2:d1 becomes oldest.
    state = recordDecisionSelection(state, 's1', 'd1', 2, 'B', 2)
    state = recordDecisionSelection(state, 's3', 'd1', 1, 'B', 2)

    expect(state[decisionSelectionKey('s1', 'd1')]).toEqual({ version: 2, optionId: 'B' })
    expect(state[decisionSelectionKey('s3', 'd1')]).toEqual({ version: 1, optionId: 'B' })
    expect(state[decisionSelectionKey('s2', 'd1')]).toBeUndefined()

    // Clearing a missing key returns the same reference; clearing an existing key removes only it.
    expect(clearDecisionSelection(state, 's2', 'd1')).toBe(state)
    const cleared = clearDecisionSelection(state, 's1', 'd1')
    expect(cleared[decisionSelectionKey('s1', 'd1')]).toBeUndefined()
    expect(cleared[decisionSelectionKey('s3', 'd1')]).toEqual({ version: 1, optionId: 'B' })
  })

  it('rejects external frame, embed, and object previews in decision option HTML (#12210)', () => {
    const makeOptions = (html: string) => [
      { id: 'a', label: 'A', summary: 'Option A', then: 'Use A', preview: { html } },
      {
        id: 'b',
        label: 'B',
        summary: 'Option B',
        then: 'Use B',
        preview: { html: '<div>Option B</div>' },
      },
    ]
    for (const bad of [
      '<iframe src="https://example.com"></iframe>',
      '<iframe/src="https://example.com"></iframe>',
      '<iframe title=a\'b src="https://example.com"></iframe>',
      '<frame src="https://example.com">',
      '<embed src="https://example.com/a.svg">',
      '<object data="https://example.com/a.pdf"></object>',
      '<object/data="https://example.com/a.pdf"></object>',
    ]) {
      const checked = validateDecisionOptionsInput(makeOptions(bad))
      expect(checked.ok, `expected rejection for: ${bad}`).toBe(false)
      if (!checked.ok) expect(checked.error).toContain('options[0].preview.html')
    }

    expect(
      validateDecisionOptionsInput(makeOptions('<iframe srcdoc="<p>Inline</p>"></iframe>')).ok,
    ).toBe(true)
    expect(validateDecisionOptionsInput(makeOptions('<svg><circle r="8" /></svg>')).ok).toBe(true)
  })
})
