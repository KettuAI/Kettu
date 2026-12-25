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
    oauth: { kind: 'browser' } as never,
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

it('clears failed connect state when closing the dialog so reopening returns to the form', async () => {
  const host = makeHost()
  render(
    <HostScopeContext.Provider value={host.scope}>
      <ConnectButton server={CATALOG_SERVER} />
    </HostScopeContext.Provider>,
  )

  fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
  // Deselect Codex so only Claude Code is chosen.
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }))
  const formButtons = screen.getAllByRole('button', { name: 'Connect' })
  fireEvent.click(formButtons[formButtons.length - 1]!)

  await waitFor(() =>
    expect(host.useMarketplace.getState().connecting[CATALOG_SERVER.id]?.phase).toBe('waiting'),
  )
  expect(host.savedPuts[0]?.agents).toEqual(['claude-code'])

  await act(async () => {
    marketConnectionChanged(
      {
        type: 'market.connectionChanged',
        serverId: CATALOG_SERVER.id,
        loginId: 'login-1',
        connection: { state: 'error', message: 'Access denied' },
        error: 'Access denied',
      },
      host.useMarketplace,
    )
  })

  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy())

  // Close via the action Close button inside the failure panel.
  const closeButtons = screen.getAllByRole('button', { name: 'Close' })
  fireEvent.click(closeButtons[closeButtons.length - 1]!)
  expect(host.useMarketplace.getState().connecting[CATALOG_SERVER.id]).toBeUndefined()

  fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Claude Code' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Codex' })).toBeTruthy()

  // Also check closing a failed dialog via the header close button (onOpenChange(false)).
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }))
  fireEvent.click(screen.getAllByRole('button', { name: 'Connect' }).at(-1)!)
  await waitFor(() =>
    expect(host.useMarketplace.getState().connecting[CATALOG_SERVER.id]?.phase).toBe('waiting'),
  )
  await act(async () => {
    marketConnectionChanged(
      {
        type: 'market.connectionChanged',
        serverId: CATALOG_SERVER.id,
        loginId: 'login-2',
        connection: { state: 'error', message: 'Access denied' },
        error: 'Access denied',
      },
      host.useMarketplace,
    )
  })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy())
  const headerClose = document.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!
  fireEvent.click(headerClose)
  expect(host.useMarketplace.getState().connecting[CATALOG_SERVER.id]).toBeUndefined()

  fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Claude Code' })).toBeTruthy()
})

it('keeps the selected agents when retrying in the same dialog or after failing in background', async () => {
  const host = makeHost()
  render(
    <HostScopeContext.Provider value={host.scope}>
      <ConnectButton server={CATALOG_SERVER} />
    </HostScopeContext.Provider>,
  )

  fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }))
  const submit = screen.getAllByRole('button', { name: 'Connect' }).at(-1)!
  fireEvent.click(submit)

  await waitFor(() =>
    expect(host.useMarketplace.getState().connecting[CATALOG_SERVER.id]?.phase).toBe('waiting'),
  )
  expect(host.savedPuts[0]?.agents).toEqual(['claude-code'])

  // Fail while dialog is still open and retry directly in the same dialog.
  await act(async () => {
    marketConnectionChanged(
      {
        type: 'market.connectionChanged',
        serverId: CATALOG_SERVER.id,
        loginId: 'login-1',
        connection: { state: 'error', message: 'Timed out' },
        error: 'Timed out',
      },
      host.useMarketplace,
    )
  })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

  await waitFor(() => expect(host.savedPuts).toHaveLength(2))
  expect(host.savedPuts[1]?.agents).toEqual(['claude-code'])

  // Close dialog while waiting, fail while closed, reopen and retry: agents must still stay narrow.
  const closeHeaderBtn = screen.getByRole('button', { name: 'Close' })
  fireEvent.click(closeHeaderBtn)
  await act(async () => {
    marketConnectionChanged(
      {
        type: 'market.connectionChanged',
        serverId: CATALOG_SERVER.id,
        loginId: 'login-2',
        connection: { state: 'error', message: 'Denied' },
        error: 'Denied',
      },
      host.useMarketplace,
    )
  })
  await waitFor(() =>
    expect(host.useMarketplace.getState().connecting[CATALOG_SERVER.id]?.phase).toBe('failed'),
  )

  fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

  await waitFor(() => expect(host.savedPuts).toHaveLength(3))
  expect(host.savedPuts[2]?.agents).toEqual(['claude-code'])
})
