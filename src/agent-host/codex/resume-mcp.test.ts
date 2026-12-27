import { describe, expect, it, vi } from 'vitest'
import { threadResponse } from '../testing/fake-app-server'
import { McpStartup } from './mcp-status'
import type { McpServerStatus } from './protocol'
import {
  ensureResumedKettuMcp,
  inspectResumedKettuMcp,
  logMcpStartupFailure,
  sessionConfig,
} from './resume-mcp'

const serverStatus = (name: string, overrides: Partial<McpServerStatus> = {}): McpServerStatus => ({
  name,
  runtimeStatus: 'connected',
  tools: { report_step: {} },
  toolsError: null,
  authStatus: 'bearerToken',
  ...overrides,
})

describe('codex resume-mcp helpers (#11236)', () => {
  it('tracks the resolved kettu MCP server key including collision renames', () => {
    const kettu = {
      type: 'http' as const,
      name: 'kettu',
      url: 'http://127.0.0.1:9/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer tok' }],
      autoAllow: ['report_step'],
    }
    const plain = sessionConfig('/project', { mcpServers: [kettu] })
    expect(plain.kettuMcpName).toBe('kettu')

    const renamed = sessionConfig('/project', { mcpServers: [kettu] }, ['/project'], {
      names: new Set(['kettu']),
      enabled: new Set(['kettu']),
      transports: new Map([['kettu', { command: 'kettu-mcp-bridge' }]]),
      computerUsePlugins: new Set(),
      own: new Set(['kettu']),
      ownPlugins: new Set(),
    })
    expect(renamed.kettuMcpName).toBe('kettu-kettu')
    expect(sessionConfig('/project', {}).kettuMcpName).toBeNull()
  })

  it('logs failed and cancelled MCP startup status notifications', () => {
    const logs: Array<[string, string]> = []
    const log = (level: 'info' | 'warn' | 'error', message: string) => {
      logs.push([level, message])
    }
    logMcpStartupFailure({ threadId: 'thr-1', name: 'kettu', status: 'ready', error: null }, log)
    logMcpStartupFailure({ threadId: 'thr-1', name: 'kettu', status: 'starting', error: null }, log)
    logMcpStartupFailure(
      { threadId: 'thr-1', name: 'kettu', status: 'failed', error: 'HTTP 503' },
      log,
    )
    logMcpStartupFailure({ threadId: null, name: 'kettu', status: 'cancelled', error: null }, log)
    expect(logs).toEqual([
      ['warn', 'Codex MCP server "kettu" failed on thread thr-1: HTTP 503'],
      ['warn', 'Codex MCP server "kettu" cancelled: unknown error'],
    ])
  })

  it('classifies missing, failed, disabled, toolsError, starting, and connected kettu servers', () => {
    expect(inspectResumedKettuMcp('kettu', [serverStatus('kettu')], null)).toEqual({ kind: 'ok' })
    expect(
      inspectResumedKettuMcp('kettu', [serverStatus('kettu', { runtimeStatus: 'starting' })], null),
    ).toEqual({ kind: 'starting' })
    expect(inspectResumedKettuMcp('kettu', [serverStatus('fastctx')], null)).toMatchObject({
      kind: 'unhealthy',
      reason: 'missing',
    })
    expect(inspectResumedKettuMcp('kettu', [], null)).toMatchObject({
      kind: 'unhealthy',
      reason: 'missing',
    })
    expect(
      inspectResumedKettuMcp(
        'kettu',
        [serverStatus('kettu', { runtimeStatus: 'failed', toolsError: 'connection refused' })],
        null,
      ),
    ).toEqual({ kind: 'unhealthy', reason: 'failed', detail: 'connection refused' })
    expect(
      inspectResumedKettuMcp(
        'kettu',
        [serverStatus('kettu', { runtimeStatus: 'connected', toolsError: '401 Unauthorized' })],
        null,
      ),
    ).toEqual({ kind: 'unhealthy', reason: 'toolsError', detail: '401 Unauthorized' })
    expect(
      inspectResumedKettuMcp('kettu', [serverStatus('kettu')], {
        status: 'failed',
        error: 'handshake reset',
        reauthenticate: false,
        version: 2,
      }),
    ).toEqual({ kind: 'unhealthy', reason: 'failed', detail: 'handshake reset' })
  })

  it('waits when kettu is starting and recovers without retrying once it becomes ready', async () => {
    const startup = new McpStartup()
    const beforeStartupVersion = startup.version()
    let calls = 0
    const logs: Array<[string, string]> = []
    const retryResume = vi.fn(async () => threadResponse('thr-1'))
    const unsubscribe = vi.fn(async () => ({ status: 'unsubscribed' }))
    const response = threadResponse('thr-1')

    const result = await ensureResumedKettuMcp({
      threadId: 'thr-1',
      kettuMcpName: 'kettu',
      response,
      beforeStartupVersion,
      startup,
      listMcpServers: async () => {
        calls += 1
        if (calls === 1) {
          setTimeout(() => {
            startup.record({ threadId: 'thr-1', name: 'kettu', status: 'ready', error: null })
          }, 0)
          return [serverStatus('kettu', { runtimeStatus: 'starting', tools: {} })]
        }
        return [serverStatus('kettu')]
      },
      unsubscribe,
      waitClosed: async () => {},
      retryResume,
      isClosed: () => false,
      log: (level, message) => logs.push([level, message]),
      startupWaitMs: 500,
      closeWaitMs: 10,
    })

    expect(result).toBe(response)
    expect(unsubscribe).not.toHaveBeenCalled()
    expect(retryResume).not.toHaveBeenCalled()
    expect(logs).toEqual([])
  })

  it('does not unsubscribe an active thread when kettu MCP is missing, and still logs a warning', async () => {
    const startup = new McpStartup()
    const logs: Array<[string, string]> = []
    const unsubscribe = vi.fn(async () => ({ status: 'unsubscribed' }))
    const retryResume = vi.fn(async () => threadResponse('thr-active'))
    const active = threadResponse('thr-active')
    active.thread.status = { type: 'active', activeFlags: [] }

    const result = await ensureResumedKettuMcp({
      threadId: 'thr-active',
      kettuMcpName: 'kettu',
      response: active,
      beforeStartupVersion: startup.version(),
      startup,
      listMcpServers: async () => [serverStatus('fastctx')],
      unsubscribe,
      waitClosed: async () => {},
      retryResume,
      isClosed: () => false,
      log: (level, message) => logs.push([level, message]),
      closeWaitMs: 10,
    })

    expect(result).toBe(active)
    expect(unsubscribe).not.toHaveBeenCalled()
    expect(retryResume).not.toHaveBeenCalled()
    expect(logs).toEqual([
      ['warn', expect.stringContaining('skipping reload while thread is active')],
    ])
  })
})
