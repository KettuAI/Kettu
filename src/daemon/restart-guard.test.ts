import { describe, expect, it, vi } from 'vitest'
import type { DaemonStatus } from './control'
import { confirmDaemonRestart, formatRestartWarning } from './restart-guard'

const RUNNING_DAEMON: DaemonStatus = {
  version: '0.1.85',
  pid: 2000,
  startedAt: 1_700_000_000_000,
  stopping: false,
  dataPath: '/tmp/kettu-data',
  service: true,
  key: { storage: 'file', path: '/tmp/kettu-data/key', private: true },
  hosts: {
    agent: { state: 'ready', pid: 2001, restarts: 0 },
    terminal: { state: 'ready', pid: 2002, restarts: 0 },
    remote: { state: 'ready', pid: 2003, restarts: 0 },
  },
  connectedDevices: 1,
  direct: null,
}

describe('confirmDaemonRestart incomplete busy-probe guard (#7472)', () => {
  it('warns and requires confirmation when terminalsCovered is false even with empty lists', async () => {
    const writes: string[] = []
    const errors: string[] = []
    const ask = vi.fn(async () => 'n')

    const interactiveAllowed = await confirmDaemonRestart({
      action: 'restart',
      force: false,
      running: RUNNING_DAEMON,
      platform: 'darwin',
      callerPid: 9999,
      fetchBusyWork: async () => ({
        sessions: [],
        terminals: [],
        systemdCgroupKill: false,
        sessionsCovered: true,
        terminalsCovered: false,
      }),
      terminal: {
        write: (text) => writes.push(text),
        error: (msg) => errors.push(msg),
        interactive: true,
        ask,
      },
    })
    expect(interactiveAllowed).toBe(false)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(writes.join('')).toContain('could not verify active sessions or terminals')
    expect(errors).toHaveLength(0)

    const nonInteractiveErrors: string[] = []
    const nonInteractiveAllowed = await confirmDaemonRestart({
      action: 'update',
      force: false,
      running: RUNNING_DAEMON,
      platform: 'darwin',
      callerPid: 9999,
      fetchBusyWork: async () => ({
        sessions: [],
        terminals: [],
        systemdCgroupKill: false,
        sessionsCovered: false,
        terminalsCovered: true,
      }),
      terminal: {
        write: () => {},
        error: (msg) => nonInteractiveErrors.push(msg),
        interactive: false,
        ask: vi.fn(async () => null),
      },
    })
    expect(nonInteractiveAllowed).toBe(false)
    expect(nonInteractiveErrors[0]).toContain('--force')
  })

  it('proceeds without prompt when both probes are covered and empty', async () => {
    const ask = vi.fn(async () => 'n')
    const allowed = await confirmDaemonRestart({
      action: 'restart',
      force: false,
      running: RUNNING_DAEMON,
      platform: 'darwin',
      callerPid: 9999,
      fetchBusyWork: async () => ({
        sessions: [],
        terminals: [],
        systemdCgroupKill: false,
        sessionsCovered: true,
        terminalsCovered: true,
      }),
      terminal: {
        write: () => {},
        error: () => {},
        interactive: true,
        ask,
      },
    })
    expect(allowed).toBe(true)
    expect(ask).not.toHaveBeenCalled()
  })

  it('appends partial-uncertainty note when known work and incomplete probe coexist', () => {
    const warning = formatRestartWarning('update', {
      sessions: [
        {
          sessionId: 'sess-1',
          agentId: 'codex',
          title: 'Build',
          turnStartedAt: 1_700_000_000_000,
          background: null,
        },
      ],
      terminals: [],
      systemdCgroupKill: false,
      sessionsCovered: true,
      terminalsCovered: false,
    })
    expect(warning).toContain('Active sessions (1):')
    expect(warning).toContain('Could not verify all running sessions or terminals')
  })
})
