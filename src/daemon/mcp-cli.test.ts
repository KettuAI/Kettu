import { describe, expect, it } from 'vitest'
import type { ExternalMcpStatus } from '@shared/external-mcp'
import { externalMcpReport, runExternalMcpCommand, type ExternalMcpCommand } from './mcp-cli'

function makeStatus(overrides: Partial<ExternalMcpStatus> = {}): ExternalMcpStatus {
  return {
    enabled: true,
    httpEnabled: true,
    configuredPort: 0,
    httpUrl: 'http://127.0.0.1:4568/mcp',
    httpPort: 4568,
    httpToken: 'kettu_mcp_test_token',
    httpError: null,
    bridgeCommand: '/opt/kettu/bin/kettu',
    bridgeArgs: ['mcp', 'connect', 'kettu'],
    toolCount: 12,
    activeConnections: 0,
    ...overrides,
  }
}

describe('kettu mcp CLI formatting', () => {
  it('quotes binary and --data paths with spaces and quotes for POSIX shells', () => {
    const report = externalMcpReport(
      makeStatus({
        bridgeCommand: '/opt/my kettu/bin/kettu',
        bridgeArgs: ['mcp', 'connect', 'kettu', '--data', "/tmp/k0840/data's dir"],
      }),
      'linux',
    )
    expect(report).toContain(
      "Stdio bridge: '/opt/my kettu/bin/kettu' mcp connect kettu --data '/tmp/k0840/data'\\''s dir'",
    )
  })

  it('quotes binary and --data paths with spaces for Windows shells', () => {
    const report = externalMcpReport(
      makeStatus({
        bridgeCommand: 'C:\\Program Files\\Kettu\\kettu-mcp-bridge.exe',
        bridgeArgs: ['mcp', 'connect', 'kettu', '--data', 'C:\\Users\\Jane Doe\\Kettu Dev'],
      }),
      'win32',
    )
    expect(report).toContain(
      "Stdio bridge: & 'C:\\Program Files\\Kettu\\kettu-mcp-bridge.exe' mcp connect kettu --data 'C:\\Users\\Jane Doe\\Kettu Dev'",
    )
  })

  it('keeps clean ASCII bridge commands unquoted', () => {
    const report = externalMcpReport(
      makeStatus({
        bridgeCommand: null,
        bridgeArgs: ['mcp', 'connect', 'kettu', '--data', '/tmp/kettu-data'],
      }),
      'darwin',
    )
    expect(report).toContain('Stdio bridge: kettu mcp connect kettu --data /tmp/kettu-data')
  })

  it('prints a recovery hint when Local HTTP failed to listen', () => {
    const report = externalMcpReport(
      makeStatus({
        configuredPort: 4568,
        httpUrl: null,
        httpPort: null,
        httpError: 'Port 4568 is already in use on 127.0.0.1',
      }),
      'linux',
    )
    expect(report).toContain('Local HTTP: failed (Port 4568 is already in use on 127.0.0.1)')
    expect(report).toContain('kettu mcp port 4568')
    expect(report).toContain('kettu mcp port <port>')
  })
})

describe('kettu mcp CLI exit codes', () => {
  it('exits non-zero with an error line when setting a port fails to listen', async () => {
    const failed = makeStatus({
      configuredPort: 4568,
      httpUrl: null,
      httpPort: null,
      httpError: 'Port 4568 is already in use on 127.0.0.1',
    })
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runExternalMcpCommand(
      { call: async () => failed as never },
      { kind: 'mcp-set', patch: { port: 4568 } },
      {
        write: (text) => stdout.push(text),
        error: (msg) => stderr.push(msg),
        platform: 'linux',
      },
    )
    expect(code).toBe(1)
    expect(stdout.join('')).toContain('Local HTTP: failed')
    expect(stderr.join('')).toContain('Port 4568 is already in use')
  })

  it('exits zero when listening succeeds or when turning HTTP/MCP off', async () => {
    const cases: Array<[ExternalMcpCommand, ExternalMcpStatus]> = [
      [{ kind: 'mcp-set', patch: { port: 4568 } }, makeStatus({ configuredPort: 4568 })],
      [
        { kind: 'mcp-set', patch: { httpEnabled: false } },
        makeStatus({ httpEnabled: false, httpUrl: null, httpPort: null, httpError: null }),
      ],
      [
        { kind: 'mcp-set', patch: { enabled: false } },
        makeStatus({ enabled: false, httpUrl: null, httpPort: null, httpError: null }),
      ],
    ]
    for (const [command, status] of cases) {
      const stderr: string[] = []
      const code = await runExternalMcpCommand({ call: async () => status as never }, command, {
        write: () => {},
        error: (msg) => stderr.push(msg),
        platform: 'linux',
      })
      expect(code).toBe(0)
      expect(stderr).toEqual([])
    }
  })

  it('keeps mcp status exit 0 while still showing failure and recovery hint', async () => {
    const failed = makeStatus({
      configuredPort: 4568,
      httpUrl: null,
      httpPort: null,
      httpError: 'Port 4568 is already in use on 127.0.0.1',
    })
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runExternalMcpCommand(
      { call: async () => failed as never },
      { kind: 'mcp-status' },
      {
        write: (text) => stdout.push(text),
        error: (msg) => stderr.push(msg),
        platform: 'linux',
      },
    )
    expect(code).toBe(0)
    expect(stdout.join('')).toContain('kettu mcp port 4568')
    expect(stderr).toEqual([])
  })

  it('exits zero and explains saved settings take effect after startup when status is pending', async () => {
    const pending = makeStatus({
      enabled: false,
      httpEnabled: true,
      configuredPort: 18998,
      httpUrl: null,
      httpPort: null,
      httpToken: null,
      httpError: null,
      bridgeCommand: null,
      bridgeArgs: [],
      toolCount: 0,
      activeConnections: 0,
      pending: true,
    })
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runExternalMcpCommand(
      { call: async () => pending as never },
      { kind: 'mcp-set', patch: { port: 18998 } },
      {
        write: (text) => stdout.push(text),
        error: (msg) => stderr.push(msg),
        platform: 'linux',
      },
    )
    expect(code).toBe(0)
    expect(stderr).toEqual([])
    const text = stdout.join('')
    expect(text).toContain('18998')
    expect(text).toMatch(/saved/i)
    expect(text).toMatch(/take effect/i)
    expect(text).not.toContain('Tools exposed:')
  })
})
