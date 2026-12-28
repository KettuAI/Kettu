import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { AgentStatus } from '@shared/agent-host'
import type { MarketServer } from '@shared/marketplace'
import type { McpServerInsight } from '@shared/mcp-insight'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ServerView, type ServerThing } from '@renderer/features/marketplace/server-view'
import { applyLanguage } from '@renderer/lib/i18n'
import { HostScopeContext, LOCAL_SCOPE, type HostScope } from '@renderer/stores/host-scope'
import { createMarketplaceStore, type MarketplaceStoreHook } from '@renderer/stores/marketplace'

const SERVER: MarketServer = {
  id: 'manual:yaak-11236',
  name: 'yaak',
  title: 'Yaak',
  source: 'manual',
  version: null,
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: 'http://127.0.0.1:64343/mcp',
    headers: [],
  },
  agents: 'all',
  on: true,
}

const CACHED_TOOLS: NonNullable<McpServerInsight['tools']> = [
  { name: 'list_requests', summary: 'Lists HTTP requests.', bytes: 180, tags: [], off: false },
  { name: 'send_request', summary: 'Sends an HTTP request.', bytes: 200, tags: [], off: false },
]

function makeThing(): ServerThing {
  return {
    item: `kept:mcp:${SERVER.id}`,
    id: SERVER.id,
    name: SERVER.title,
    line: 'Local HTTP client MCP server',
    tile: () => <span />,
    maker: null,
    entry: null,
    spec: SERVER.spec,
    kept: SERVER,
    examples: [],
    facts: [],
  }
}

function makeScope(getInsight: () => McpServerInsight) {
  const useSettings = create<{ settings: SettingsFile; update: () => Promise<void> }>(() => ({
    settings: {
      ...DEFAULT_SETTINGS,
      marketplace: { ...DEFAULT_SETTINGS.marketplace, mcp: [SERVER] },
    },
    update: vi.fn(async () => undefined),
  }))

  const useAgents = create(() => ({
    order: ['codex'] as const,
    byId: {
      codex: {
        id: 'codex',
        name: 'Codex',
        available: true,
        enabled: true,
        skills: true,
        capabilities: { mcpHttp: true },
      } as unknown as AgentStatus,
    },
  }))

  const request = vi.fn(async (method: string) => {
    if (method === 'market.mcpInsight') return [getInsight()]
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

  return { scope, useMarketplace, request }
}

beforeEach(() => {
  applyLanguage('en')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('shows live mcpRouter error standing instead of Connected when cached tools exist and no check ran (#11236)', async () => {
  const errorInsight: McpServerInsight = {
    serverId: SERVER.id,
    state: {
      state: 'error',
      reason: 'Streamable HTTP error: Failed to open SSE stream: Conflict',
      at: 1_700_000_000_000,
    },
    tools: CACHED_TOOLS,
    agents: [],
    changes: null,
  }
  const { scope } = makeScope(() => errorInsight)

  render(
    <TooltipProvider>
      <HostScopeContext.Provider value={scope}>
        <ServerView
          thing={makeThing()}
          tab="installed"
          back={{ label: 'Back', onBack: () => {} }}
        />
      </HostScopeContext.Provider>
    </TooltipProvider>,
  )

  expect(
    await screen.findByText('Streamable HTTP error: Failed to open SSE stream: Conflict'),
  ).toBeTruthy()
  expect(screen.getAllByText('Can’t connect').length).toBeGreaterThan(0)
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(screen.queryByText('Connected')).toBeNull()
})

it('overrides a stale connected check when live mcpRouter insight reports an error, and clears once healthy (#11236)', async () => {
  let insight: McpServerInsight = {
    serverId: SERVER.id,
    state: { state: 'error', reason: 'fetch failed', at: 1_700_000_000_000 },
    tools: CACHED_TOOLS,
    agents: [],
    changes: null,
  }
  const { scope, useMarketplace } = makeScope(() => insight)
  useMarketplace.getState().mcpCheckChanged(SERVER.id, {
    state: 'connected',
    tools: 2,
    startMs: 5,
    initializeMs: 5,
    toolsMs: 5,
  })

  render(
    <TooltipProvider>
      <HostScopeContext.Provider value={scope}>
        <ServerView
          thing={makeThing()}
          tab="installed"
          back={{ label: 'Back', onBack: () => {} }}
        />
      </HostScopeContext.Provider>
    </TooltipProvider>,
  )

  expect(await screen.findByText('fetch failed')).toBeTruthy()
  expect(screen.getAllByText('Can’t connect').length).toBeGreaterThan(0)
  expect(screen.queryByText('Connected')).toBeNull()

  // Once the router state recovers and polling refreshes, Connected returns.
  insight = {
    serverId: SERVER.id,
    state: { state: 'running', instances: 1 },
    tools: CACHED_TOOLS,
    agents: [],
    changes: null,
  }
  await act(async () => {
    // Trigger useMcpInsight refresh via visibilitychange.
    document.dispatchEvent(new Event('visibilitychange'))
  })

  await waitFor(() => {
    expect(screen.getByText('Connected')).toBeTruthy()
    expect(screen.queryByText('fetch failed')).toBeNull()
  })
})
