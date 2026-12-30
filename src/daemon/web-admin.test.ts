// Unit tests for daemon web-admin CLI parsing, environment parsing, report formatting, and control validation.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HELP, parseCommand } from './args'
import {
  callControl,
  ControlError,
  serveControl,
  type ControlHandlers,
  type ControlServer,
} from './control'
import { parseListenEnv, parseWebAdminEnv, WEB_REMOTE_ADMIN_ENV } from './daemon'
import { runningReport, webAdminReport } from './report'

const cleanup: { server?: ControlServer; dir?: string }[] = []

afterEach(async () => {
  while (cleanup.length > 0) {
    const entry = cleanup.pop()!
    if (entry.server) await entry.server.close()
    if (entry.dir) await rm(entry.dir, { recursive: true, force: true })
  }
})

async function startControl(overrides: Partial<ControlHandlers>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-web-admin-'))
  const socketPath = path.join(dir, 'control.sock')
  const stub = async () => {
    throw new Error('unexpected call')
  }
  const handlers: ControlHandlers = {
    status: stub,
    'busy.get': stub,
    'host.socket': stub,
    'devices.list': stub,
    'devices.remove': stub,
    'requests.get': stub,
    'requests.subscribe': stub,
    'requests.answer': stub,
    'pair.open': stub,
    'pair.answer': stub,
    'direct.get': stub,
    'direct.port': stub,
    'direct.listen': stub,
    'direct.add': stub,
    'direct.remove': stub,
    'direct.web': stub,
    'web-admin.get': stub,
    'web-admin.set': stub,
    'terminal.get': stub,
    'terminal.set': stub,
    'relay.get': stub,
    'relay.use': stub,
    'relay.add': stub,
    'relay.remove': stub,
    'relay.toggle': stub,
    'relay.order': stub,
    'relay.mode': stub,
    'relay.set': stub,
    'ssh.setup': stub,
    'report.build': stub,
    'verbose.set': stub,
    'perf.set': stub,
    'account.reload': stub,
    'hosts.list': stub,
    'hosts.discover': stub,
    'hosts.pair': stub,
    'hosts.pairDiscovered': stub,
    'hosts.addSsh': stub,
    'hosts.pairMatch': stub,
    'hosts.remove': stub,
    'mcp.external.get': stub,
    'mcp.external.set': stub,
    'mcp.external.rotateToken': stub,
    'agents.cli.get': stub,
    'agents.cli.set': stub,
    'sync.status': stub,
    'sync.init': stub,
    'sync.restore': stub,
    'sync.handoff': stub,
    'sync.now': stub,
    'sync.setEnabled': stub,
    'sync.setDomain': stub,
    'sync.setBackend': stub,
    'sync.setAutoTrustHandoff': stub,
    'sync.setRequireExecutableGate': stub,
    'sync.reset': stub,
    'proxy.get': stub,
    'proxy.set': stub,
    ...overrides,
  }
  const server = await serveControl(socketPath, handlers, () => {})
  cleanup.push({ server, dir })
  return socketPath
}

describe('daemon web-admin CLI and control protocol (#4426)', () => {
  it('parses web-admin status/on/off commands and rejects invalid arguments', () => {
    expect(parseCommand(['web-admin'])).toEqual({ kind: 'web-admin' })
    expect(parseCommand(['web-admin', 'status'])).toEqual({ kind: 'web-admin' })
    expect(parseCommand(['web-admin', 'on'])).toEqual({ kind: 'web-admin-set', enabled: true })
    expect(parseCommand(['web-admin', 'off'])).toEqual({ kind: 'web-admin-set', enabled: false })

    expect(parseCommand(['web-admin', 'maybe'])).toEqual({
      kind: 'usage',
      message: "Unknown web-admin command 'maybe'",
    })
    expect(parseCommand(['web-admin', 'on', 'extra'])).toEqual({
      kind: 'usage',
      message: "Unexpected argument 'extra'",
    })
    expect(parseCommand(['web-admin', 'on', '-y'])).toMatchObject({ kind: 'usage' })

    expect(HELP).toContain('web-admin on|off')
    expect(HELP).toContain(WEB_REMOTE_ADMIN_ENV)
  })

  it('parses KETTU_WEB_REMOTE_ADMIN boolean env values strictly without defaulting invalid values to true', () => {
    for (const truthy of ['1', 'true', 'TRUE', 'yes', 'on', ' On ']) {
      expect(parseWebAdminEnv(truthy)).toBe(true)
    }
    for (const falsy of ['0', 'false', 'FALSE', 'no', 'off', ' Off ']) {
      expect(parseWebAdminEnv(falsy)).toBe(false)
    }
    for (const bad of ['', '2', 'enabled', 'maybe']) {
      expect(parseWebAdminEnv(bad)).toBeNull()
    }
  })

  it('formats web-admin reports and includes Web remote admin in running status output', () => {
    expect(webAdminReport(true)).toContain('Web remote admin is on')
    expect(webAdminReport(true)).toContain('kettu web-admin off')
    expect(webAdminReport(false)).toContain('Web remote admin is off')
    expect(webAdminReport(false)).toContain('kettu web-admin on')

    const status = runningReport(
      {
        version: '0.1.61',
        pid: 1234,
        startedAt: 0,
        stopping: false,
        dataPath: '/var/lib/kettu',
        service: true,
        key: { storage: 'file', path: '/var/lib/kettu/key', private: true },
        hosts: {
          agent: { state: 'ready', pid: 1235, restarts: 0 },
          terminal: { state: 'idle', pid: null, restarts: 0 },
          remote: { state: 'ready', pid: 1236, restarts: 0 },
        },
        connectedDevices: 1,
        direct: null,
        webRemoteAdmin: true,
      },
      'signed out',
    )
    expect(status).toContain('Web remote admin:')
    expect(status).toContain('on (relays, discovery, pairing)')
  })

  it('serves and validates web-admin.get and web-admin.set over the daemon control socket', async () => {
    let enabled = false
    const socket = await startControl({
      'web-admin.get': async () => ({ enabled }),
      'web-admin.set': async ({ enabled: next }) => {
        enabled = next
        return { enabled }
      },
    })

    expect(await callControl(socket, 'web-admin.get', undefined)).toEqual({ enabled: false })
    expect(await callControl(socket, 'web-admin.set', { enabled: true })).toEqual({ enabled: true })
    expect(await callControl(socket, 'web-admin.get', undefined)).toEqual({ enabled: true })
    expect(await callControl(socket, 'web-admin.set', { enabled: false })).toEqual({
      enabled: false,
    })

    await expect(
      callControl(socket, 'web-admin.set', { enabled: 'yes' as unknown as boolean }),
    ).rejects.toMatchObject({
      name: ControlError.name,
      code: 'invalid_params',
    })
  })
})

describe('where direct connections listen, for the daemon', () => {
  it('reads KETTU_DIRECT_LISTEN and refuses what it does not understand', () => {
    expect(parseListenEnv('all')).toEqual({ listen: null })
    expect(parseListenEnv('tailscale0, 127.0.0.1,')).toEqual({
      listen: [{ interface: 'tailscale0' }, { address: '127.0.0.1' }],
    })
    for (const text of ['0.0.0.0', '::', ',', '300.1.1.1', 'all,eth0/ipv4,::']) {
      expect(parseListenEnv(text)).toBeNull()
    }
  })

  it('takes only checked picks over the control socket', async () => {
    const taken: unknown[] = []
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-listen-'))
    const socketPath = path.join(dir, 'control.sock')
    const server = await serveControl(
      socketPath,
      {
        'direct.listen': async ({ listen }: { listen: unknown }) => {
          taken.push(listen)
          return { port: 4567, own: [], listen, status: null }
        },
      } as unknown as ControlHandlers,
      () => {},
    )
    cleanup.push({ server, dir })
    await callControl(socketPath, 'direct.listen', { listen: [{ address: '127.0.0.1' }] })
    await callControl(socketPath, 'direct.listen', { listen: null })
    for (const listen of [undefined, 'all', [{ address: '0.0.0.0' }]]) {
      await expect(
        callControl(socketPath, 'direct.listen', { listen } as never),
      ).rejects.toBeInstanceOf(ControlError)
    }
    expect(taken).toEqual([[{ address: '127.0.0.1' }], null])
  })
})
