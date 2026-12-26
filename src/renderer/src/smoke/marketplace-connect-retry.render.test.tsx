import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { AgentStatus } from '@shared/agent-host'
import type { CatalogServer, MarketServer } from '@shared/marketplace'
import { applyListEdit, DEFAULT_SETTINGS, type ListEdit, type SettingsFile } from '@shared/settings'
import { ConnectButton } from '@renderer/features/marketplace/connect'
import { applyLanguage } from '@renderer/lib/i18n'
import { HostScopeContext, LOCAL_SCOPE, type HostScope } from '@renderer/stores/host-scope'
import {
  createMarketplaceStore,
  marketConnectionChanged,
  type MarketplaceStoreHook,
} from '@renderer/stores/marketplace'

const CATALOG_SERVER: CatalogServer = {
  id: 'oauth-notes',
  title: 'Notes',
  publisher: 'Acme',
  official: false,
  description: 'Remote notes server',
  version: '1.0.0',
  updated: null,
  repository: null,
  website: null,
  brand: null,
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: 'https://notes.example.com/mcp',
    headers: [],
    oauth: { flow: 'browser' },
  },
}

function makeAgent(id: 'claude-code' | 'codex', name: string): AgentStatus {
  return {
    id,
    name,
    available: true,
    enabled: true,
    skills: true,
    capabilities: { mcpHttp: true },
  } as unknown as AgentStatus
}

function makeHost() {
  const savedPuts: MarketServer[] = []
  let loginSeq = 0
  const useSettings = create<{
    settings: SettingsFile
    update: (patch: Partial<SettingsFile>) => Promise<void>
  }>((set, get) => ({
    settings: {
      ...DEFAULT_SETTINGS,
      marketplace: { ...DEFAULT_SETTINGS.marketplace, mcp: [] },
    },
    update: vi.fn(
      async (
        patch: Partial<SettingsFile> & {
          marketplace?: Partial<SettingsFile['marketplace']> & {
            mcpEdit?: ListEdit<MarketServer>
          }
        },
      ) => {
        const edit = patch.marketplace?.mcpEdit
        const nextMcp = edit
          ? applyListEdit(get().settings.marketplace.mcp, edit)
          : patch.marketplace?.mcp
        if (edit?.put) {
          for (const item of edit.put) {
            if (item.id === CATALOG_SERVER.id) savedPuts.push(item)
          }
        }
        if (nextMcp) {
          set({
            settings: {
              ...get().settings,
              marketplace: { ...get().settings.marketplace, mcp: nextMcp },
            },
          })
        }
      },
    ),
  }))

  const useAgents = create(() => ({
    order: ['claude-code', 'codex'] as const,
    byId: {
      'claude-code': makeAgent('claude-code', 'Claude Code'),
      codex: makeAgent('codex', 'Codex'),
    },
  }))

  const request = vi.fn(async (method: string) => {
    if (method === 'market.connect') {
      loginSeq += 1
      return {
        kind: 'browser',
        loginId: `login-${loginSeq}`,
        url: 'https://auth.example.com/start',
      }
    }
    if (method === 'market.cancelConnect') return {}
    if (method === 'market.checkMcp') return {}
    return {}
  })

  const useMarketplace: MarketplaceStoreHook = createMarketplaceStore(
    request as never,
    vi.fn().mockResolvedValue(undefined) as never,
  )

  const scope = {
    ...LOCAL_SCOPE,
    hostId: null,
    request,
    useSettingsStore: useSettings,
    useAgentsStore: useAgents,
    useMarketplaceStore: useMarketplace,
  } as unknown as HostScope

  return { scope, savedPuts, useMarketplace, request }
}

beforeEach(() => {
  applyLanguage('en')
  vi.spyOn(window, 'open').mockImplementation(() => null)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const connecting = (host: ReturnType<typeof makeHost>) =>
  host.useMarketplace.getState().connecting[CATALOG_SERVER.id]
// The dialog's module loads on first use, so a button of it can take a moment to be there.
const press = async (name: string) =>
  fireEvent.click(await screen.findByRole('button', { name }, { timeout: 10_000 }))

/** The host's word that a sign-in ended without one. */
const fail = (host: ReturnType<typeof makeHost>, loginId: string) =>
  act(async () => {
    marketConnectionChanged(
      {
        type: 'market.connectionChanged',
        serverId: CATALOG_SERVER.id,
        loginId,
        connection: { state: 'error', message: 'Access denied' },
        error: 'Access denied',
      },
      host.useMarketplace,
    )
  })

it('clears failed connect state when closing the dialog so reopening starts over', async () => {
  const host = makeHost()
  render(
    <HostScopeContext.Provider value={host.scope}>
      <ConnectButton server={CATALOG_SERVER} />
    </HostScopeContext.Provider>,
  )

  // The button in the failure panel closes the dialog, and so does the one in its corner.
  const ways = [
    () => fireEvent.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!),
    () => fireEvent.click(document.querySelector('[data-slot="dialog-close"], .mkt-box__x')!),
  ]
  for (const [index, close] of ways.entries()) {
    await press('Connect Notes')
    await press('Connect in browser')
    await waitFor(() => expect(connecting(host)?.phase).toBe('waiting'))
    await fail(host, `login-${index + 1}`)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy())
    close()
    expect(connecting(host)).toBeUndefined()
  }

  await press('Connect Notes')
  expect(await screen.findByRole('button', { name: 'Connect in browser' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
})

it('keeps the agents a server is limited to when signing in again and retrying', async () => {
  const host = makeHost()
  const kept = {
    ...CATALOG_SERVER,
    name: 'notes',
    source: 'registry',
    agents: ['claude-code'],
    on: true,
  } as unknown as MarketServer
  await host.scope.useSettingsStore.getState().update({ marketplace: { mcp: [kept] } } as never)
  const agents = () => host.scope.useSettingsStore.getState().settings.marketplace.mcp[0]?.agents
  render(
    <HostScopeContext.Provider value={host.scope}>
      <ConnectButton server={CATALOG_SERVER} kept={kept} />
    </HostScopeContext.Provider>,
  )

  await press('Connect Notes')
  await press('Connect in browser')
  await waitFor(() => expect(connecting(host)?.phase).toBe('waiting'))
  await fail(host, 'login-1')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy())
  await press('Retry')
  await waitFor(() => expect(connecting(host)?.phase).toBe('waiting'))
  expect(agents()).toEqual(['claude-code'])

  // Closed while it waits, it fails out of sight; opened again it says so and can be retried.
  await press('Close')
  await fail(host, 'login-2')
  await waitFor(() => expect(connecting(host)?.phase).toBe('failed'))
  await press('Connect Notes')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy())
  await press('Retry')
  await waitFor(() => expect(connecting(host)?.phase).toBe('waiting'))
  expect(agents()).toEqual(['claude-code'])
})
