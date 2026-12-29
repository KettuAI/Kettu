// The Models table shows only the favorites it can name right now, so what it saves is checked
// against what the host keeps: no change made from it may lose a favorite it does not show.

import { act, cleanup, render, screen, fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import { reorderPinnedModels, type AgentOptions, type HostParams } from '@shared/agent-host'
import type { HostRequest } from '@renderer/lib/host'
import type { HostInfo } from '@shared/remote/host-admin'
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
const OTHER = 'other-host'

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

/**
 * The table over a host that keeps `pinned` and reports only `shown`: this computer, or with `info`
 * another one that says so of itself.
 */
async function mount(pinned: string[], shown: string[], info?: Partial<HostInfo>) {
  applyLanguage('en')
  seedStores()
  const host = { pinned, shown }
  const publish = () =>
    act(() => {
      const byId: Partial<Record<AgentId, AgentOptions>> = {
        [AGENT]: {
          agentId: AGENT,
          config: models(...host.shown),
          remembered: {},
          levels: {},
          pinned: [...host.pinned],
          observedAt: 1,
        },
      }
      useAgentOptionsStore.setState(info ? { hosts: { [OTHER]: byId } } : { loaded: true, byId })
    })
  publish()
  useAgentProvidersStore.setState({
    byHost: {
      [info ? OTHER : '__local__']: { providers: [], configs: {}, loaded: true, loading: false },
    },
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
  const other = info && {
    hostId: OTHER,
    useInfoStore: create(() => ({ info: info as HostInfo })),
  }
  render(
    <HostScopeContext value={{ ...LOCAL_SCOPE, request, ...other }}>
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
    const hidden = Array.from({ length: 7 }, (_, i) => `hidden-${i + 1}`)
    const table = await mount([...hidden, 'a'], ['a', 'b'])
    expect(screen.getByRole<HTMLButtonElement>('switch', { name: 'b' }).disabled).toBe(true)
    await table.toggle('a')
    expect(table.host.pinned).toEqual(hidden)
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

describe('an older host that takes four favorite models', () => {
  it('is held to four', async () => {
    const older = await mount(['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd', 'e'], {
      pinnedModels: true,
    })
    const e = () => screen.getByRole<HTMLButtonElement>('switch', { name: 'e' })
    expect(e().disabled).toBe(true)
    await older.toggle('a')
    expect(e().disabled).toBe(false)
  })

  it('leaves a host that says eight free to take more', async () => {
    const newer = await mount(['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd', 'e'], {
      pinnedModels: true,
      maxPinnedModels: 8,
    })
    await newer.toggle('e')
    expect(newer.host.pinned).toEqual(['a', 'b', 'c', 'd', 'e'])
  })
})

describe('Antigravity Kettu-triggered idle auto-compact setting (#10199)', () => {
  it('shows default Off with Kettu description and updates settings without calling agents.autoCompact', async () => {
    applyLanguage('en')
    seedStores()
    const agyStatus = {
      ...useAgentsStore.getState().byId[AGENT]!,
      id: 'antigravity' as AgentId,
      harnessId: 'antigravity' as const,
      name: 'Antigravity',
      harnessName: 'Antigravity',
    }
    const request = vi.fn(async () => new Promise(() => {})) as unknown as HostRequest
    const patches: unknown[] = []
    const baseState = LOCAL_SCOPE.useSettingsStore.getState()
    const useSettingsStore = create((set) => ({
      ...baseState,
      update: vi.fn(
        async (patch: { agents?: { antigravity?: { autoCompactThreshold?: number | false } } }) => {
          patches.push(patch)
          const next = patch.agents?.antigravity?.autoCompactThreshold
          if (next !== undefined) {
            set((state: typeof baseState) => ({
              ...state,
              settings: {
                ...state.settings,
                agents: {
                  ...state.settings.agents,
                  antigravity: {
                    ...state.settings.agents.antigravity,
                    autoCompactThreshold: next,
                  },
                },
              },
            }))
          }
        },
      ),
    }))

    render(
      <HostScopeContext
        value={{
          ...LOCAL_SCOPE,
          request,
          useSettingsStore: useSettingsStore as unknown as typeof LOCAL_SCOPE.useSettingsStore,
        }}
      >
        <FavoriteModelsGroup status={agyStatus} />
      </HostScopeContext>,
    )
    await settle()

    expect(request).not.toHaveBeenCalledWith('agents.autoCompact', expect.anything())
    expect(
      screen.getAllByText(
        /Optionally send \/compact after a turn once context reaches this share \(off by default/i,
      ).length,
    ).toBeGreaterThan(0)

    const trigger = screen.getByRole('combobox', { name: 'Auto-compact: All models' })
    expect(trigger.textContent).toContain('Off')

    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('option', { name: '85%' }))
    expect(patches).toContainEqual({ agents: { antigravity: { autoCompactThreshold: 85 } } })

    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('option', { name: '70%' }))
    expect(patches).toContainEqual({ agents: { antigravity: { autoCompactThreshold: 70 } } })

    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('option', { name: 'Off' }))
    expect(patches).toContainEqual({ agents: { antigravity: { autoCompactThreshold: false } } })
  })

  it('disables Antigravity idle auto-compact at 85% with upgrade note on remote hosts older than 0.1.109 (#11457)', async () => {
    applyLanguage('en')
    seedStores()
    const agyStatus = {
      ...useAgentsStore.getState().byId[AGENT]!,
      id: 'antigravity' as AgentId,
      harnessId: 'antigravity' as const,
      name: 'Antigravity',
      harnessName: 'Antigravity',
    }
    const request = vi.fn(async () => new Promise(() => {})) as unknown as HostRequest
    const update = vi.fn(async () => {})
    const baseState = LOCAL_SCOPE.useSettingsStore.getState()
    const useSettingsStore = create(() => ({
      ...baseState,
      settings: {
        ...baseState.settings,
        agents: { ...baseState.settings.agents, antigravity: { autoCompactThreshold: 60 } },
      },
      update,
    }))
    const oldInfo = create(() => ({
      info: { version: '0.1.108', pinnedModels: true } as HostInfo,
    }))

    render(
      <HostScopeContext
        value={{
          ...LOCAL_SCOPE,
          hostId: 'studio',
          request,
          useInfoStore: oldInfo,
          useSettingsStore: useSettingsStore as unknown as typeof LOCAL_SCOPE.useSettingsStore,
        }}
      >
        <FavoriteModelsGroup status={agyStatus} />
      </HostScopeContext>,
    )
    await settle()

    const trigger = screen.getByRole<HTMLButtonElement>('combobox', {
      name: 'Auto-compact: All models',
    })
    expect(trigger.disabled).toBe(true)
    expect(trigger.textContent).toContain('85%')
    expect(screen.getByText(/Studio needs Kettu 0\.1\.109 or later/i)).toBeTruthy()
    expect(update).not.toHaveBeenCalled()

    // Also verify zh-CN copy and that 0.1.109+ remote hosts remain editable.
    cleanup()
    applyLanguage('zh-CN')
    render(
      <HostScopeContext
        value={{
          ...LOCAL_SCOPE,
          hostId: 'studio',
          request,
          useInfoStore: oldInfo,
          useSettingsStore: useSettingsStore as unknown as typeof LOCAL_SCOPE.useSettingsStore,
        }}
      >
        <FavoriteModelsGroup status={agyStatus} />
      </HostScopeContext>,
    )
    await settle()
    expect(screen.getByText(/Studio 需要升级到 Kettu 0\.1\.109 或更高版本/)).toBeTruthy()

    cleanup()
    applyLanguage('en')
    const newInfo = create(() => ({
      info: { version: '0.1.109', pinnedModels: true } as HostInfo,
    }))
    render(
      <HostScopeContext
        value={{
          ...LOCAL_SCOPE,
          hostId: 'studio',
          request,
          useInfoStore: newInfo,
          useSettingsStore: useSettingsStore as unknown as typeof LOCAL_SCOPE.useSettingsStore,
        }}
      >
        <FavoriteModelsGroup status={agyStatus} />
      </HostScopeContext>,
    )
    await settle()
    const enabledTrigger = screen.getByRole<HTMLButtonElement>('combobox', {
      name: 'Auto-compact: All models',
    })
    expect(enabledTrigger.disabled).toBe(false)
    expect(enabledTrigger.textContent).toContain('60%')
  })
})
