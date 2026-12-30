import { describe, expect, it, vi } from 'vitest'
import { ALREADY_ANSWERED } from '@shared/agent-host'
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

describe('GenUiCards.submitGenUi (#13900)', () => {
  const submit = { sessionId: 's1', entryId: 'g1', action: 'submit', state: { q1: 'C' } }
  const setup = (status: 'active' | 'submitted' | 'dismissed') => {
    const entry = { kind: 'genui', id: 'g1', title: 'Pick', interaction: 'passive', status }
    const host = {
      recordOf: vi.fn(),
      revive: vi.fn(async () => ({ id: 's1', thread: { byId: { g1: entry } } })),
      now: () => 1000,
      genuiWaits: { has: () => false },
      emit: vi.fn(() => true),
      persist: vi.fn(),
      touch: vi.fn(),
      queue: vi.fn(async () => ({ itemId: 'q1' })),
    }
    return { cards: new GenUiCards(host as unknown as GenUiCardsHost), host }
  }

  it.each(['submitted', 'dismissed'] as const)(
    'rejects a %s passive card with ALREADY_ANSWERED',
    async (status) => {
      const { cards, host } = setup(status)
      await expect(cards.submitGenUi(submit)).rejects.toMatchObject({
        code: 'not_found',
        data: { reason: ALREADY_ANSWERED, device: null },
      })
      expect(host.emit).not.toHaveBeenCalled()
      expect(host.persist).not.toHaveBeenCalled()
      expect(host.touch).not.toHaveBeenCalled()
      expect(host.queue).not.toHaveBeenCalled()
    },
  )

  it('submits an active passive card and queues a follow-up turn', async () => {
    const { cards, host } = setup('active')
    await cards.submitGenUi(submit)
    expect(host.emit).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({ changes: expect.objectContaining({ status: 'submitted' }) }),
    ])
    expect(host.persist).toHaveBeenCalledTimes(1)
    expect(host.touch).toHaveBeenCalledTimes(1)
    expect(host.queue).toHaveBeenCalledTimes(1)
  })
})
