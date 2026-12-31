import { describe, expect, it, vi } from 'vitest'
import { ALREADY_ANSWERED } from '@shared/agent-host'
import { GENUI_FORMAT } from '@shared/genui'
import {
  applyPatches,
  applyPatchInPlace,
  coalescePatches,
  type GenUiEntry,
  type Patch,
  type ThreadState,
} from '@shared/thread'
import { GenUiCards, type GenUiCardsHost } from './genui-cards'

describe('GenUiCards.genuiUpdated (#14120)', () => {
  it('does not overwrite status or state of a submitted card', () => {
    const emit = vi.fn(() => true)
    const touch = vi.fn()
    const entry = {
      kind: 'genui',
      id: 'g1',
      after: null,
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
  const submit = { sessionId: 's1', entryId: 'g1', action: 'pick', state: { q1: 'B' } }
  const answered = { code: 'not_found', data: { reason: ALREADY_ANSWERED } }

  function setup() {
    const entry: GenUiEntry = {
      kind: 'genui',
      id: 'g1',
      format: GENUI_FORMAT,
      mode: 'html',
      html: '<button>Pick</button>',
      title: 'Pick',
      interaction: 'passive',
      status: 'active',
      state: {},
      after: null,
    }
    const byId: ThreadState['byId'] = { g1: entry, g2: { ...entry, id: 'g2', status: 'dismissed' } }
    const live = { id: 's1', thread: { order: ['g1', 'g2'], byId } as ThreadState }
    const wire: Patch[] = []
    let now = 1000
    const sessions = new Map([[live.id, live]])
    const host = {
      recordOf: vi.fn(),
      live: sessions,
      revive: async (id: string) => sessions.get(id),
      now: () => now++,
      emit: vi.fn((target: typeof live, patches: Patch[]) => {
        const received: Patch[] = JSON.parse(JSON.stringify(patches))
        wire.push(...received)
        for (const patch of patches) applyPatchInPlace(target.thread, patch)
        return true
      }),
      persist: vi.fn((target: typeof live) => structuredClone(target.thread.byId.g1)),
      touch: vi.fn(),
      queue: vi.fn(async () => ({ itemId: null })),
    }
    return { cards: new GenUiCards(host as unknown as GenUiCardsHost), host, live, wire }
  }

  it('rolls back only on pages that already contain the card', async () => {
    const { cards, host, live, wire } = setup()
    const full = structuredClone(live.thread)
    const latest = { ...full, order: ['g2'], byId: { g2: full.byId.g2 } }
    host.queue.mockRejectedValueOnce(new Error('disabled'))
    const device = { id: 'm', name: 'Phone' }
    await expect(cards.submitGenUi(submit, undefined, device)).rejects.toThrow('disabled')

    for (const patches of [wire, coalescePatches(wire)]) {
      const page = applyPatches(latest, patches, { partial: true })
      expect(page.order).toEqual(['g2'])
      expect(page.byId).not.toHaveProperty('g1')
      const loaded = applyPatches(full, patches, { partial: true })
      expect(loaded.order).toEqual(['g1', 'g2'])
      expect(loaded.byId.g1).toEqual(live.thread.byId.g1)
      expect(loaded.byId.g1).not.toHaveProperty('submission')
      expect(loaded.byId.g1).not.toHaveProperty('device')
    }

    await cards.submitGenUi({ ...submit, state: { q1: 'C' } })
    const retried = applyPatches(full, coalescePatches(wire))
    expect(retried.byId.g1).toMatchObject({
      status: 'submitted',
      submission: { state: { q1: 'C' } },
    })
    expect(retried.byId.g1).not.toHaveProperty('device')
  })

  it('leaves the card untouched when formatting the notice fails', async () => {
    const { cards, host, live } = setup()
    const payload = {
      get value(): string {
        throw new Error('format failed')
      },
    }
    await expect(cards.submitGenUi({ ...submit, payload })).rejects.toThrow('format failed')
    expect(live.thread.byId.g1).toMatchObject({ status: 'active' })
    expect(host.emit).not.toHaveBeenCalled()
    expect(host.persist).not.toHaveBeenCalled()
    expect(host.queue).not.toHaveBeenCalled()
  })

  it('persists a retryable draft after a reload and queue rejection', async () => {
    const { cards, host, live } = setup()
    const device = { id: 'm', name: 'Phone' }
    host.queue.mockImplementationOnce(async () => {
      host.live.set(live.id, structuredClone(live))
      throw new Error('disabled')
    })
    await expect(cards.submitGenUi(submit, undefined, device)).rejects.toThrow('disabled')
    const current = host.live.get(live.id)!
    const draft = current.thread.byId.g1
    expect(draft).toMatchObject({
      status: 'active',
      state: submit.state,
      fallbackMarkdown: '**Pick**\n- q1: B',
    })
    expect(draft).not.toHaveProperty('submission')
    expect(draft).not.toHaveProperty('device')
    expect(draft).not.toHaveProperty('artifactId')
    expect(current.thread.order).toEqual(['g1', 'g2'])
    expect(host.persist).toHaveBeenCalledTimes(2)
    expect(host.persist.mock.results[0].value).toMatchObject({
      device,
      submission: { state: submit.state },
    })
    expect(host.persist.mock.results[1].value).toEqual(draft)

    await cards.submitGenUi(submit)
    expect(current.thread.byId.g1).toMatchObject({ status: 'submitted', state: submit.state })
    expect(host.queue).toHaveBeenCalledTimes(2)
  })

  it('rejects submitted and dismissed cards without side effects', async () => {
    const { cards, host, live } = setup()
    await cards.submitGenUi(submit)
    host.emit.mockClear()
    host.persist.mockClear()
    host.touch.mockClear()
    host.queue.mockClear()
    const duplicate = { ...submit, state: { q1: 'C' } }
    await expect(cards.submitGenUi(duplicate)).rejects.toMatchObject(answered)
    await expect(cards.submitGenUi({ ...submit, entryId: 'g2' })).rejects.toMatchObject(answered)
    expect(live.thread.byId.g1).toMatchObject({ status: 'submitted', state: submit.state })
    expect(host.emit).not.toHaveBeenCalled()
    expect(host.persist).not.toHaveBeenCalled()
    expect(host.touch).not.toHaveBeenCalled()
    expect(host.queue).not.toHaveBeenCalled()
  })

  it('keeps an artifact created while queueing and blocks a concurrent submission', async () => {
    const { cards, host, live } = setup()
    host.queue.mockImplementationOnce(async () => {
      await expect(cards.submitGenUi(submit)).rejects.toMatchObject(answered)
      await cards.genuiPromoted(live.id, 'g1', 'art1')
      throw new Error('disabled')
    })
    await expect(cards.submitGenUi(submit)).rejects.toThrow('disabled')
    expect(live.thread.byId.g1).toMatchObject({ status: 'active', artifactId: 'art1' })
    expect(host.queue).toHaveBeenCalledTimes(1)
  })

  it('does not reopen a card whose status changed while queueing', async () => {
    const { cards, host, live } = setup()
    host.queue.mockImplementationOnce(async () => {
      applyPatchInPlace(live.thread, { op: 'entry.update', id: 'g1', changes: { status: 'error' } })
      throw new Error('disabled')
    })
    await expect(cards.submitGenUi(submit)).rejects.toThrow('disabled')
    expect(live.thread.byId.g1).toMatchObject({ status: 'error' })
    expect(host.persist).toHaveBeenCalledTimes(1)
  })
})
