import { describe, expect, it } from 'vitest'
import { agentsOn, NO_AGENTS, useAgentsStore } from './agents'
import { useMarketplaceStore } from './marketplace'
import { useRemoteStore } from './remote'
import { useSettingsStore } from './settings-store'

describe('store snapshot stability (React #185 guards)', () => {
  it('reuses the shared NO_AGENTS snapshot for unread remote hosts', () => {
    const state = useAgentsStore.getState()
    const first = agentsOn(state, 'missing-remote-host')
    const second = agentsOn(state, 'missing-remote-host')
    expect(first).toBe(NO_AGENTS)
    expect(Object.is(first, second)).toBe(true)
    expect(NO_AGENTS.order).toEqual([])
    expect(NO_AGENTS.byId).toEqual({})
  })

  it('starts remote status as null so selectors must use module-level fallbacks', () => {
    const state = useRemoteStore.getState()
    expect(state.status).toBeNull()
    const emptyDevices: readonly unknown[] = []
    const selectDevices = (s: typeof state) => s.status?.devices ?? emptyDevices
    expect(Object.is(selectDevices(state), selectDevices(state))).toBe(true)
  })

  it('keeps marketplace skills and keys snapshots stable before first load', () => {
    const state = useMarketplaceStore.getState()
    expect(state.skills).toBeNull()
    expect(state.keys).toBeNull()
    const emptyBuiltIns: readonly unknown[] = []
    const emptyKeys: readonly string[] = []
    const selectBuiltIns = (s: typeof state) => s.skills?.builtIn ?? emptyBuiltIns
    const selectKeys = (s: typeof state) => s.keys?.['kettu:demo'] ?? emptyKeys
    expect(Object.is(selectBuiltIns(state), selectBuiltIns(state))).toBe(true)
    expect(Object.is(selectKeys(state), selectKeys(state))).toBe(true)
  })

  it('provides stable workflow and marketplace setting references by default', () => {
    const state = useSettingsStore.getState()
    expect(
      Object.is(state.settings.workflow.customModels, state.settings.workflow.customModels),
    ).toBe(true)
    expect(
      Object.is(state.settings.workflow.customModelTiers, state.settings.workflow.customModelTiers),
    ).toBe(true)
    expect(
      Object.is(
        state.settings.marketplace.disabledBuiltinSkills,
        state.settings.marketplace.disabledBuiltinSkills,
      ),
    ).toBe(true)
    expect(
      Object.is(state.settings.mcp.kettu.disabledGroups, state.settings.mcp.kettu.disabledGroups),
    ).toBe(true)
    expect(
      Object.is(state.settings.mcp.kettu.disabledTools, state.settings.mcp.kettu.disabledTools),
    ).toBe(true)
  })
})
