import { describe, expect, it } from 'vitest'
import type { ProviderMoved } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { ProviderReferences } from './references'

function setup(options: {
  providers: string[]
  bound: Partial<Record<AgentId, string[]>>
  listComplete?: boolean
  updates?: ((moved: ProviderMoved) => Promise<void> | void)[]
}) {
  const state = {
    providers: options.providers,
    bound: { ...options.bound },
    listComplete: options.listComplete ?? true,
    logged: [] as string[],
  }
  const rebind = (change: (ids: string[]) => string[]) => {
    for (const [id, ids] of Object.entries(state.bound))
      state.bound[id as AgentId] = change(ids ?? [])
  }
  const references = new ProviderReferences({
    providers: () => state.providers.map((id) => ({ id }) as ModelProvider),
    listComplete: () => state.listComplete,
    trustList: () => {
      state.listComplete = true
    },
    allBound: () => Object.values(state.bound).flatMap((ids) => ids ?? []),
    unbind: async (providerId) => rebind((ids) => ids.filter((id) => id !== providerId)),
    updates: [
      ...(options.updates ?? []),
      ({ fromId, toId }) => rebind((ids) => ids.map((id) => (id === fromId ? toId : id))),
    ],
    log: (message) => {
      state.logged.push(message)
    },
  })
  const move = (fromId: string, toId: string) =>
    references.moved({ fromId, toId }, async () => {
      state.providers = state.providers.map((id) => (id === fromId ? toId : id))
    })
  return { state, references, move }
}

describe('ProviderReferences', () => {
  it('turns no provider on for an agent (#10380)', async () => {
    const { state, references, move } = setup({
      providers: ['glm', 'kimi'],
      bound: { 'claude-code': ['glm'], codex: [] },
    })
    await references.start()
    await move('kimi', 'moonshot')
    expect(state.bound).toEqual({ 'claude-code': ['glm'], codex: [] })
  })

  it('goes on after a step of a move fails, and after the move itself does', async () => {
    const { state, references, move } = setup({
      providers: ['old'],
      bound: { 'claude-code': ['old'], codex: [] },
      updates: [() => Promise.reject(new Error('disk full'))],
    })
    await references.start()
    await move('old', 'new')
    expect(state.bound).toEqual({ 'claude-code': ['new'], codex: [] })
    expect(state.logged).toEqual(['Could not update what uses provider old, now new: disk full'])

    const refused = references.moved({ fromId: 'new', toId: 'x' }, () =>
      Promise.reject(new Error('taken')),
    )
    await expect(refused).rejects.toThrow('taken')
    await references.removed('new')
    expect(state.bound).toEqual({ 'claude-code': [], codex: [] })
  })

  it('drops what is bound to a provider that is gone, only when the list was read', async () => {
    const plugin = 'p0123456789ab-main'
    const bound = { 'claude-code': ['gone', 'glm', plugin] }
    const read = setup({ providers: ['glm'], bound })
    await read.references.start()
    expect(read.state.bound['claude-code']).toEqual(['glm', plugin])

    const unread = setup({ providers: [], bound, listComplete: false })
    await unread.references.start()
    expect(unread.state.bound).toEqual(bound)
    expect(unread.state.listComplete).toBe(false)

    // Nothing to lose, as on the first start: from now on the list is all there is.
    const first = setup({ providers: [], bound: {}, listComplete: false })
    await first.references.start()
    expect(first.state.listComplete).toBe(true)
  })
})
