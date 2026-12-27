import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { McpToolDiff, SessionMcpServer } from '@shared/mcp-insight'
import type { SessionUsage } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ContextButton } from '@renderer/features/session/composer/usage'
import { forgetSessionHost, learnSessionHosts, sessionKey } from '@renderer/lib/host'
import { applyLanguage } from '@renderer/lib/i18n'

const PROJECT_SERVER_ID = 'project:0123456789abcdef01234567'
const DIGEST = 'a'.repeat(64)

const PROJECT_SERVER: SessionMcpServer = {
  serverId: PROJECT_SERVER_ID,
  name: 'repo-tools',
  title: 'repo-tools',
  site: null,
  state: { state: 'running', instances: 1 },
  tools: 1,
  tokens: 120,
  off: false,
  routed: true,
  project: true,
  changes: {
    serverId: PROJECT_SERVER_ID,
    guard: 'hold',
    added: ['run_audit'],
    changed: [],
    removed: [],
    since: 1_700_000_000_000,
    revision: 'rev-1',
  },
}

const TOOL_DIFF: McpToolDiff[] = [
  {
    name: 'run_audit',
    kind: 'added',
    before: null,
    after: {
      name: 'run_audit',
      description: 'Runs a project audit check.',
      inputSchema: { type: 'object', properties: {} },
    },
    digest: DIGEST,
  },
]

const origAgents = window.kettu.agents
const origHosts = window.kettu.hosts

beforeEach(() => {
  applyLanguage('en')
})

afterEach(() => {
  cleanup()
  Object.assign(window.kettu, { agents: origAgents, hosts: origHosts })
  vi.restoreAllMocks()
})

function renderContextButton(sessionId: string) {
  return render(
    <TooltipProvider>
      <ContextButton
        sessionId={sessionId}
        agentId={'codex' as never}
        agentName="Codex"
        limitAgentId={null}
        idle
        closed={false}
        reports={false}
        direct={false}
        live={false}
        usage={{ used: 1000, size: 100_000, cost: null, tokens: null } as SessionUsage}
        limits={[]}
        holding={[]}
        account={null}
        model="gpt-6.1-sol"
      />
    </TooltipProvider>,
  )
}

it('queries market.mcpToolDiff and market.acceptMcpTools on a remote session host with the project: server ID (#12663)', async () => {
  const hostId = 'remote-project-host-12663'
  const scopedSessionId = sessionKey(hostId, 'sess-remote-1')
  learnSessionHosts(hostId, [scopedSessionId])

  const localCalls: Array<{ method: string; params: unknown }> = []
  const remoteCalls: Array<{ hostId: string; method: string; params: unknown }> = []

  Object.assign(window.kettu, {
    agents: {
      request: vi.fn(async (method: string, params: unknown) => {
        localCalls.push({ method, params })
        if (method === 'market.mcpToolDiff') return []
        return undefined
      }),
    },
    hosts: {
      request: vi.fn(async (targetHost: string, method: string, params: unknown) => {
        remoteCalls.push({ hostId: targetHost, method, params })
        if (method === 'sessions.mcpServers') return [PROJECT_SERVER]
        if (method === 'market.mcpToolDiff') {
          return (params as { serverId?: string })?.serverId === PROJECT_SERVER_ID ? TOOL_DIFF : []
        }
        if (method === 'market.acceptMcpTools') return undefined
        if (method === 'settings.get') return {}
        if (method === 'host.info') return {}
        if (method === 'agents.list') return []
        if (method === 'usage.status') return null
        if (method === 'git.tools') return null
        return undefined
      }),
    },
  })

  try {
    renderContextButton(scopedSessionId)

    // Open context popover, expand MCP servers, and click Review on the project server row.
    fireEvent.click(screen.getByRole('button', { name: /Context/i }))
    const toggle = await screen.findByRole('button', { name: /MCP servers/i })
    fireEvent.click(toggle)
    const reviewButton = await screen.findByRole('button', { name: 'Review' })
    fireEvent.click(reviewButton)

    // Dialog displays the actual tool diff fetched from the remote session's host, never the empty state.
    expect(await screen.findByText('run_audit')).toBeTruthy()
    expect(screen.queryByText(/no changes left to accept/i)).toBeNull()
    expect(
      remoteCalls.some(
        (call) =>
          call.hostId === hostId &&
          call.method === 'market.mcpToolDiff' &&
          (call.params as { serverId?: string })?.serverId === PROJECT_SERVER_ID,
      ),
    ).toBe(true)
    expect(localCalls.some((call) => call.method === 'market.mcpToolDiff')).toBe(false)

    // Accepting sends market.acceptMcpTools to the remote session's host with the project: server ID.
    fireEvent.click(screen.getByRole('button', { name: 'Accept all' }))
    await waitFor(() => {
      expect(
        remoteCalls.some(
          (call) =>
            call.hostId === hostId &&
            call.method === 'market.acceptMcpTools' &&
            (call.params as { serverId?: string; names?: string[] })?.serverId ===
              PROJECT_SERVER_ID &&
            (call.params as { names?: string[] })?.names?.includes('run_audit'),
        ),
      ).toBe(true)
    })
    expect(localCalls.some((call) => call.method === 'market.acceptMcpTools')).toBe(false)
  } finally {
    forgetSessionHost(scopedSessionId, hostId)
  }
})

it('queries and accepts project: held tools on the local host from the session popover (#12663)', async () => {
  const sessionId = 'sess-local-project-12663'
  const localCalls: Array<{ method: string; params: unknown }> = []

  Object.assign(window.kettu, {
    agents: {
      request: vi.fn(async (method: string, params: unknown) => {
        localCalls.push({ method, params })
        if (method === 'sessions.mcpServers') return [PROJECT_SERVER]
        if (method === 'market.mcpToolDiff') {
          return (params as { serverId?: string })?.serverId === PROJECT_SERVER_ID ? TOOL_DIFF : []
        }
        if (method === 'market.acceptMcpTools') return undefined
        return undefined
      }),
    },
  })

  renderContextButton(sessionId)

  fireEvent.click(screen.getByRole('button', { name: /Context/i }))
  fireEvent.click(await screen.findByRole('button', { name: /MCP servers/i }))
  fireEvent.click(await screen.findByRole('button', { name: 'Review' }))

  expect(await screen.findByText('run_audit')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Accept all' }))

  await waitFor(() => {
    expect(localCalls).toContainEqual({
      method: 'market.acceptMcpTools',
      params: {
        serverId: PROJECT_SERVER_ID,
        names: ['run_audit'],
        shown: [{ name: 'run_audit', digest: DIGEST }],
      },
    })
  })
})
