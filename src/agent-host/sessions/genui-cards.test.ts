import { describe, expect, it, vi } from 'vitest'
import { GenUiCards, type GenUiCardsHost } from './genui-cards'

describe('GenUiCards.genuiUpdated (#14120)', () => {
  it('does not overwrite status or state of a submitted card', () => {
    const emit = vi.fn(() => true)
    const touch = vi.fn()
    const entry = {
      kind: 'genui',
      id: 'g1',
      mode: 'spec',
      title: 'Pick',
      interaction: 'passive',
      status: 'submitted',
      state: { q1: 'B' },
    }
    const host = {
      live: new Map([['s1', { id: 's1', thread: { byId: { g1: entry } } }]]),
      genuiWaits: { has: () => false },
      emit,
      touch,
    } as unknown as GenUiCardsHost
    const cards = new GenUiCards(host)

    expect(cards.genuiUpdated('s1', 'g1', { status: 'dismissed' }, 1000)).toEqual({
      entryId: 'g1',
      status: 'submitted',
      state: { q1: 'B' },
    })
    expect(cards.genuiUpdated('s1', 'g1', { patchState: { q1: 'A' }, title: 'New' }, 1000)).toEqual(
      { entryId: 'g1', status: 'submitted', state: { q1: 'B' } },
    )
    expect(emit).not.toHaveBeenCalled()
    expect(touch).not.toHaveBeenCalled()
  })
})
