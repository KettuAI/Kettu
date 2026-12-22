// The Models table shows only the favorites it can name right now, so what it saves is checked
// against what the host keeps: no change made from it may lose a favorite it does not show.

import { act, cleanup, render, screen, fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { reorderPinnedModels, type HostParams } from '@shared/agent-host'
import type { HostRequest } from '@renderer/lib/host'
import type { AgentId, ConfigOption } from '@shared/thread'
import { applyLanguage } from '@renderer/lib/i18n'
import { FavoriteModelsGroup } from '@renderer/features/settings/favorite-models'
import * as sortable from '@renderer/features/sidebar/sortable-list'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { useAgentsStore } from '@renderer/stores/agents'
import { HostScopeContext, LOCAL_SCOPE } from '@renderer/stores/host-scope'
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
  const host = { pinned, shown }
  const publish = () =>
    act(() =>
      useAgentOptionsStore.setState({
        loaded: true,
        byId: {
          [AGENT]: {
            agentId: AGENT,
            config: models(...host.shown),
            remembered: {},
            levels: {},
            pinned: [...host.pinned],
            observedAt: 1,
          },
        },
      }),
    )
  publish()
  useAgentProvidersStore.setState({
    byHost: { __local__: { providers: [], configs: {}, loaded: true, loading: false } },
  })

  // As the host answers these two; its own tests hold it to the same.
  const answer = async (method: string, params: unknown) => {
    if (method === 'agents.setPinnedModels') {
      const p = params as HostParams<'agents.setPinnedModels'>
      host.pinned = p.reorder ? reorderPinnedModels(host.pinned, p.models) : p.models
    } else if (method === 'agents.pinModel') {
      const p = params as HostParams<'agents.pinModel'>
      host.pinned = host.pinned.filter((model) => model !== p.model)
      if (p.pinned) host.pinned.push(p.model)
    } else return new Promise(() => {})
  }
  const request = answer as unknown as HostRequest

  // The list's gesture is dnd-kit's and needs a real layout; a drop reaches the table through here.
  let drop: Move = () => {}
  vi.spyOn(sortable, 'SortableList').mockImplementation(({ onMove, children }) => {
    drop = onMove
    return <>{children}</>
  })
  render(
    <HostScopeContext value={{ ...LOCAL_SCOPE, request }}>
      <FavoriteModelsGroup status={useAgentsStore.getState().byId[AGENT]!} />
    </HostScopeContext>,
  )
  await settle()
  return {
    host,
    publish,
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
    expect(table.host.pinned).toEqual(['b', 'hidden', 'a'])
  })

  it('stay when a shown one is added or removed', async () => {
    const table = await mount(['a', 'hidden', 'b'], ['a', 'b', 'c'])
    await table.toggle('c')
    expect(table.host.pinned).toEqual(['a', 'hidden', 'b', 'c'])
    await table.toggle('a')
    expect(table.host.pinned).toEqual(['hidden', 'b', 'c'])
  })

  it('count toward the most an agent may have', async () => {
    const table = await mount(['hidden-1', 'hidden-2', 'hidden-3', 'a'], ['a', 'b'])
    expect(screen.getByRole<HTMLButtonElement>('switch', { name: 'b' }).disabled).toBe(true)
    await table.toggle('a')
    expect(table.host.pinned).toEqual(['hidden-1', 'hidden-2', 'hidden-3'])
  })

  it('stay when another window changed the favorites before the save arrived', async () => {
    const table = await mount(['a', 'b', 'c'], ['a', 'b', 'c', 'd'])
    // This window has not heard of either change yet.
    table.host.pinned = ['a', 'c', 'd']
    await table.drop(0, 2, 'a')
    expect(table.host.pinned).toEqual(['c', 'a', 'd'])
  })

  it('stay when the list changed under the pointer', async () => {
    const table = await mount(['a', 'b', 'c'], ['a', 'b', 'c'])
    // Picked up as the first of three; `a` then stops being reported, so `b` leads the list.
    table.host.shown = ['b', 'c']
    table.publish()
    await table.drop(0, 1, 'a')
    expect(table.host.pinned).toEqual(['a', 'b', 'c'])
  })
})
