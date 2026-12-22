// The Models table shows only the favorites it can name right now, so what it saves is checked
// against the host's own store: no change made from it may lose a favorite it does not show.

import { act, cleanup, render, screen, fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostRequest } from '@renderer/lib/host'
import type { AgentId, ConfigOption } from '@shared/thread'
import { applyLanguage } from '@renderer/lib/i18n'
import { FavoriteModelsGroup } from '@renderer/features/settings/favorite-models'
import * as sortable from '@renderer/features/sidebar/sortable-list'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { useAgentsStore } from '@renderer/stores/agents'
import { HostScopeContext, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { AgentOptionsStore } from '../../../agent-host/agent-options'
import { createValidators } from '../../../agent-host/validate'
import { seedStores, settle } from './fixtures'

const AGENT: AgentId = 'opencode'

const models = (...ids: string[]): ConfigOption[] => [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: ids[0]!,
    choices: ids.map((id) => ({ value: id, name: id })),
  },
]

type Move = Parameters<typeof sortable.SortableList>[0]['onMove']

/** The table over a host that keeps `pinned` and reports only `shown`. */
async function mount(pinned: string[], shown: string[]) {
  applyLanguage('en')
  seedStores()
  const publish = () => {
    const entry = store.get(AGENT)
    act(() =>
      useAgentOptionsStore.setState({ loaded: true, byId: entry ? { [AGENT]: entry } : {} }),
    )
  }
  const store = new AgentOptionsStore({
    file: { load: async () => null, save: () => {}, flush: async () => {} } as never,
    changed: () => {},
  })
  store.started(AGENT, models(...shown), '/repo')
  store.setPinned(AGENT, pinned)
  publish()
  useAgentProvidersStore.setState({
    byHost: { __local__: { providers: [], configs: {}, loaded: true, loading: false } },
  })

  const validate = createValidators('darwin')
  const request = (async (method: string, params: unknown) => {
    if (method === 'agents.setPinnedModels') {
      const p = validate['agents.setPinnedModels'](params)
      if ('reorder' in p && p.reorder) store.reorderPinned(p.agentId, p.models)
      else store.setPinned(p.agentId, p.models)
    } else if (method === 'agents.pinModel') {
      const p = validate['agents.pinModel'](params)
      store.pin(p.agentId, p.model, p.pinned)
    } else return new Promise(() => {})
  }) as unknown as HostRequest

  // The list's gesture is dnd-kit's and needs a real layout; a drop reaches the table through here.
  let drop: Move = () => {}
  vi.spyOn(sortable, 'SortableList').mockImplementation(({ onMove, children }) => {
    drop = onMove
    return children
  })
  render(
    <HostScopeContext value={{ ...LOCAL_SCOPE, request }}>
      <FavoriteModelsGroup status={useAgentsStore.getState().byId[AGENT]!} />
    </HostScopeContext>,
  )
  await settle()
  return {
    store,
    publish,
    kept: () => store.get(AGENT)?.pinned ?? [],
    drop: async (...args: Parameters<Move>) => {
      await act(async () => drop(...args))
      publish()
    },
    toggle: async (name: string) => {
      await act(async () => {
        fireEvent.click(screen.getByRole('switch', { name }))
      })
      publish()
    },
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the favorite models a table cannot show', () => {
  it('stay in place when the shown ones are dragged', async () => {
    const table = await mount(['a', 'hidden', 'b'], ['a', 'b', 'c'])
    await table.drop(0, 1, 'a')
    expect(table.kept()).toEqual(['b', 'hidden', 'a'])
  })

  it('stay when a shown one is added or removed', async () => {
    const table = await mount(['a', 'hidden', 'b'], ['a', 'b', 'c'])
    await table.toggle('c')
    expect(table.kept()).toEqual(['a', 'hidden', 'b', 'c'])
    await table.toggle('a')
    expect(table.kept()).toEqual(['hidden', 'b', 'c'])
  })

  it('count toward the most an agent may have', async () => {
    const table = await mount(['hidden-1', 'hidden-2', 'hidden-3', 'a'], ['a', 'b'])
    expect(screen.getByRole<HTMLButtonElement>('switch', { name: 'b' }).disabled).toBe(true)
    await table.toggle('a')
    expect(table.kept()).toEqual(['hidden-1', 'hidden-2', 'hidden-3'])
  })

  it('stay when another window changed the favorites before the save arrived', async () => {
    const table = await mount(['a', 'b', 'c'], ['a', 'b', 'c', 'd'])
    // This window has not heard of either change yet.
    table.store.pin(AGENT, 'd', true)
    table.store.pin(AGENT, 'b', false)
    await table.drop(0, 2, 'a')
    expect(table.kept()).toEqual(['c', 'a', 'd'])
  })

  it('stay when the list changed under the pointer', async () => {
    const table = await mount(['a', 'b', 'c'], ['a', 'b', 'c'])
    // Picked up as the first of three; `a` then stops being reported, so `b` leads the list.
    table.store.started(AGENT, models('b', 'c'), '/repo')
    table.publish()
    await table.drop(0, 1, 'a')
    expect(table.kept()).toEqual(['a', 'b', 'c'])
  })
})
