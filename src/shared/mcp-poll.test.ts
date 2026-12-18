import { describe, expect, it } from 'vitest'
import type { McpCallRecord, McpServerLog } from './mcp-insight'
import enMarketplace from './locales/en/marketplace.json'
import zhMarketplace from './locales/zh-CN/marketplace.json'
import {
  createMcpPollRunner,
  createMcpPollState,
  mcpPollViewState,
  reduceMcpPollError,
  reduceMcpPollSuccess,
  scopeMcpPollState,
  type McpPollState,
} from './mcp-poll'

const SCOPE = 'local\0srv-1'
const CALLS_QUERY = JSON.stringify([SCOPE, false, 'day', ''])
const FAILED_CALLS_QUERY = JSON.stringify([SCOPE, true, 'day', ''])

function makeCall(overrides: Partial<McpCallRecord> = {}): McpCallRecord {
  return {
    at: 1_700_000_000_000,
    serverId: 'srv-1',
    sessionId: 'sess-1',
    agentId: 'claude-code',
    tool: 'read_file',
    ms: 42,
    bytes: 512,
    result: 'ok',
    ...overrides,
  }
}

function makeLog(overrides: Partial<McpServerLog> = {}): McpServerLog {
  return {
    instance: 'inst-1',
    serverId: 'srv-1',
    sessionId: 'sess-1',
    folder: '/workspace/app',
    running: true,
    text: 'server started\n',
    ...overrides,
  }
}

describe('mcp-poll state transitions', () => {
  it('stays in error view instead of empty when the initial poll fails', () => {
    const initial = createMcpPollState<McpCallRecord>(SCOPE)
    expect(mcpPollViewState(initial)).toBe('loading')

    const failed = reduceMcpPollError(initial, 'Host disconnected', CALLS_QUERY, SCOPE)
    expect(failed.items).toBeNull()
    expect(failed.error).toBe('Host disconnected')
    expect(mcpPollViewState(failed)).toBe('error')
  })

  it('preserves loaded calls when a subsequent poll fails and clears the error on identical recovery', () => {
    const existing = [makeCall({ tool: 'search' })]
    const loaded = reduceMcpPollSuccess(
      createMcpPollState<McpCallRecord>(SCOPE),
      existing,
      CALLS_QUERY,
      SCOPE,
    )
    expect(mcpPollViewState(loaded)).toBe('ready')
    expect(loaded.error).toBeNull()

    const stale = reduceMcpPollError(loaded, 'RPC timed out', CALLS_QUERY, SCOPE)
    expect(stale.items).toBe(existing)
    expect(stale.error).toBe('RPC timed out')
    expect(mcpPollViewState(stale)).toBe('ready')

    // Repeating the same failure returns the same reference.
    expect(reduceMcpPollError(stale, 'RPC timed out', CALLS_QUERY, SCOPE)).toBe(stale)

    // Reconnecting with the exact same payload still clears the error banner.
    const recovered = reduceMcpPollSuccess(
      stale,
      [makeCall({ tool: 'search' })],
      CALLS_QUERY,
      SCOPE,
    )
    expect(recovered.items).toBe(existing)
    expect(recovered.error).toBeNull()
    expect(mcpPollViewState(recovered)).toBe('ready')

    // Steady-state identical poll keeps reference equality.
    expect(
      reduceMcpPollSuccess(recovered, [makeCall({ tool: 'search' })], CALLS_QUERY, SCOPE),
    ).toBe(recovered)
  })

  it('only shows empty state after an explicit empty success and flags staleness if a later poll fails', () => {
    const loadedEmpty = reduceMcpPollSuccess(
      createMcpPollState<McpServerLog>(SCOPE),
      [],
      SCOPE,
      SCOPE,
    )
    expect(loadedEmpty.items).toEqual([])
    expect(loadedEmpty.error).toBeNull()
    expect(mcpPollViewState(loadedEmpty)).toBe('empty')

    const staleEmpty = reduceMcpPollError(loadedEmpty, 'Host offline', SCOPE, SCOPE)
    expect(staleEmpty.items).toEqual([])
    expect(staleEmpty.error).toBe('Host offline')
    expect(mcpPollViewState(staleEmpty)).toBe('empty')
  })

  it('switches to error view instead of showing old filter results when a new filter query fails first', () => {
    const loadedAll = reduceMcpPollSuccess(
      createMcpPollState<McpCallRecord>(SCOPE),
      [makeCall({ result: 'ok' })],
      CALLS_QUERY,
      SCOPE,
    )

    const failedFilter = reduceMcpPollError(
      loadedAll,
      'Host disconnected',
      FAILED_CALLS_QUERY,
      SCOPE,
    )
    expect(failedFilter.items).toBeNull()
    expect(failedFilter.error).toBe('Host disconnected')
    expect(mcpPollViewState(failedFilter)).toBe('error')
  })

  it('resets state when switching to a different server or host scope', () => {
    const loaded = reduceMcpPollSuccess(
      createMcpPollState<McpServerLog>(SCOPE),
      [makeLog()],
      SCOPE,
      SCOPE,
    )
    const otherScope = 'remote-1\0srv-2'
    const scoped = scopeMcpPollState(loaded, otherScope)
    expect(scoped.scopeKey).toBe(otherScope)
    expect(scoped.items).toBeNull()
    expect(scoped.error).toBeNull()
    expect(mcpPollViewState(scoped)).toBe('loading')
  })
})

describe('createMcpPollRunner', () => {
  it('supports retrying after initial failure and ignores out-of-order stale failures', async () => {
    let state: McpPollState<McpServerLog> = createMcpPollState(SCOPE)
    const pending: {
      resolve: (value: McpServerLog[]) => void
      reject: (reason?: unknown) => void
    }[] = []

    const runner = createMcpPollRunner<McpServerLog>({
      scopeKey: SCOPE,
      queryKey: SCOPE,
      fetch: () =>
        new Promise<McpServerLog[]>((resolve, reject) => {
          pending.push({ resolve, reject })
        }),
      formatError: (error) => (error instanceof Error ? error.message : String(error)),
      onUpdate: (updater) => {
        state = updater(state)
      },
    })

    // First poll fails -> error state (not empty).
    const first = runner.poll()
    pending[0]!.reject(new Error('Host disconnected'))
    await first
    expect(mcpPollViewState(state)).toBe('error')
    expect(state.error).toBe('Host disconnected')

    // Second poll starts and hangs; third poll (manual retry) succeeds first.
    const slow = runner.poll()
    const retry = runner.poll()
    const logs = [makeLog({ text: 'reconnected\n' })]
    pending[2]!.resolve(logs)
    await retry
    expect(mcpPollViewState(state)).toBe('ready')
    expect(state.items).toEqual(logs)
    expect(state.error).toBeNull()

    // Late rejection from the older slow poll must not overwrite the newer success.
    pending[1]!.reject(new Error('Stale timeout'))
    await slow
    expect(mcpPollViewState(state)).toBe('ready')
    expect(state.items).toEqual(logs)
    expect(state.error).toBeNull()
  })

  it('ignores late completions after dispose', async () => {
    let state: McpPollState<McpCallRecord> = createMcpPollState(SCOPE)
    let rejectPending: ((reason?: unknown) => void) | null = null

    const runner = createMcpPollRunner<McpCallRecord>({
      scopeKey: SCOPE,
      queryKey: CALLS_QUERY,
      fetch: () =>
        new Promise<McpCallRecord[]>((_resolve, reject) => {
          rejectPending = reject
        }),
      formatError: (error) => (error instanceof Error ? error.message : String(error)),
      onUpdate: (updater) => {
        state = updater(state)
      },
    })

    const inFlight = runner.poll()
    runner.dispose()
    rejectPending!(new Error('aborted'))
    await inFlight
    expect(mcpPollViewState(state)).toBe('loading')
    expect(state.error).toBeNull()
  })
})

describe('mcp calls and logs error locales', () => {
  it('defines load failure, stale refresh failure, and retry copy in both en and zh-CN', () => {
    for (const key of [
      'callsLoadFailed',
      'callsRefreshFailed',
      'logsLoadFailed',
      'logsRefreshFailed',
      'retry',
    ] as const) {
      expect(enMarketplace.mcp.page[key]).toEqual(expect.any(String))
      expect(enMarketplace.mcp.page[key].trim().length).toBeGreaterThan(0)
      expect(zhMarketplace.mcp.page[key]).toEqual(expect.any(String))
      expect(zhMarketplace.mcp.page[key].trim().length).toBeGreaterThan(0)
    }
  })
})
