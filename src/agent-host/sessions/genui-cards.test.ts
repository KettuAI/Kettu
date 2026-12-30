import { describe, expect, it, vi } from 'vitest'
import { ALREADY_ANSWERED } from '@shared/agent-host'
import { applyPatchInPlace, type Patch, type ThreadState } from '@shared/thread'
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

it('allows retry only after a failed passive submission (#13900)', async () => {
  const entry = { kind: 'genui', id: 'g1', title: 'Pick', interaction: 'passive', status: 'active' }
  const byId = { g1: entry, g2: { ...entry, id: 'g2', status: 'dismissed' } }
  let live = { id: 's1', thread: { order: ['g1', 'g2'], byId } as unknown as ThreadState }
  const queue = vi.fn().mockImplementationOnce(async () => {
    live = structuredClone(live)
    throw new Error('disabled')
  })
  const cards = new GenUiCards({
    recordOf: vi.fn(),
    live: { get: () => live },
    revive: async () => live,
    now: Date.now,
    emit: (target: typeof live, [patch]: Patch[]) => applyPatchInPlace(target.thread, patch),
    persist: vi.fn(),
    touch: vi.fn(),
    queue,
  } as unknown as GenUiCardsHost)
  const submit = { sessionId: 's1', entryId: 'g1', action: 'pick', state: { q1: 'B' } }
  const answered = { code: 'not_found', data: { reason: ALREADY_ANSWERED } }

  await expect(cards.submitGenUi(submit)).rejects.toThrow('disabled')
  expect(live.thread.byId.g1).toMatchObject({ status: 'active', state: submit.state })
  await cards.submitGenUi(submit)
  await expect(cards.submitGenUi({ ...submit, state: { q1: 'C' } })).rejects.toMatchObject(answered)
  expect(live.thread.byId.g1).toMatchObject({ status: 'submitted', state: submit.state })
  await expect(cards.submitGenUi({ ...submit, entryId: 'g2' })).rejects.toMatchObject(answered)
  expect(queue).toHaveBeenCalledTimes(2)
})
