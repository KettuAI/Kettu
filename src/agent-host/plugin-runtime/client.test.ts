import { EventEmitter } from 'node:events'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { createRequire } from 'node:module'
import type WebSocket from 'ws'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { redactLogText } from '@shared/log/process-log'
import { createRedactor, REDACTED } from '@shared/log/redact'
import {
  PLUGIN_LOG_BUFFER_LIMIT,
  PLUGIN_MESSAGE_LIMIT_CHARS,
  PluginRequestError,
  type AgentToPluginHost,
  type PluginHostToAgent,
} from '@shared/plugin-host'
import { PLUGIN_EVENT_PERMISSIONS } from '@shared/plugin-events'
import type { PluginClickContract } from '@shared/plugin-slot-content'
import type { PluginViewDecl } from '@shared/plugin-views'
import { PLUGIN_PERMISSIONS } from '@shared/plugins'
import { PLUGIN_SYNC_LIMITS, pluginSyncBackendId, syncBackendTrigger } from '@shared/plugin-sync'
import type { PortChannel } from '@shared/port-channel'
import { loadEngine, type Engine } from '../../plugin-host/engine'
import { createPluginDomains, type PluginHostParts } from '../host/plugin-domains'
import { PluginInterface } from '../host/plugin-interface'
import { uiDomain } from './domains/ui'
import { ViewRefreshes } from './view-refreshes'
import { PluginViews } from './views'
import { readPackage, readPackageFolder } from '../plugins/package'
import { createPluginService, type PluginService } from '../../plugin-host/start'
import type { PluginApiCall } from './call'
import { PluginHostClient } from './client'
import { PluginFiles } from './files'
import { RANDOM_BYTES_MAX, createPluginApi, type PluginApiDeps } from './functions'
import { InstalledScripts } from './installed'
import {
  FETCH_REQUEST_BYTES,
  FETCH_RESPONSE_BYTES,
  createCustomHttpTransport,
  type HttpTransport,
} from './network'
import { PluginSessionInfos } from './session-info'
import { PluginStorage } from './storage'
import { PluginSyncBackendDispatcher } from './sync-backend'
import { PluginWebSockets } from './ws'
import { tempFolder } from '../testing/temp'

let engine: Engine

beforeAll(async () => {
  const wasm = createRequire(import.meta.url).resolve('@jitl/quickjs-wasmfile-release-sync/wasm')
  engine = await loadEngine(new Uint8Array(await readFile(wasm)))
})

interface End<Out> extends PortChannel<Out> {
  raw(message: unknown): void
}

/** Two ends of a port that carries only what JSON can, as the real ones do. */
function pair(): [End<AgentToPluginHost>, End<PluginHostToAgent>] {
  const end = <Out>(): End<Out> & { peer: End<unknown> | null; deliver(data: unknown): void } => {
    let listener: ((data: unknown) => void) | null = null
    const queued: unknown[] = []
    const closers: (() => void)[] = []
    let open = true
    const self = {
      peer: null as End<unknown> | null,
      deliver: (data: unknown) => (listener ? listener(data) : queued.push(data)),
      raw: (message: unknown) => {
        if (!open) return
        const copy: unknown = JSON.parse(JSON.stringify(message))
        const peer = self.peer as unknown as { deliver(data: unknown): void }
        queueMicrotask(() => peer.deliver(copy))
      },
      send: (message: Out) => self.raw(message),
      onMessage: (next: (data: unknown) => void) => {
        listener = next
        for (const data of queued.splice(0)) next(data)
      },
      onClose: (next: () => void) => closers.push(next),
      close: () => {
        if (!open) return
        open = false
        const peer = self.peer as unknown as { closed(): void }
        queueMicrotask(() => peer.closed())
      },
      closed: () => {
        open = false
        for (const closer of closers) closer()
      },
    }
    return self
  }
  const a = end<AgentToPluginHost>()
  const b = end<PluginHostToAgent>()
  a.peer = b
  b.peer = a
  return [a, b]
}

interface Setup {
  client: PluginHostClient
  wants: boolean[]
  logs: string[]
  /** What the agent host's end of the current port receives is also served; this is its end. */
  agentEnd(): End<AgentToPluginHost>
  /** Ends the plugin host's process, as a crash does. */
  crashHost(): void
  add(id: string, source: string, activation?: string[], permissions?: string[]): void
}

function setup(
  functions: Record<string, PluginApiCall> = {},
  options?: {
    redact?: (pluginId: string, text: string) => string
    limits?: { callMs?: number; answerMs?: number; memoryBytes?: number }
  },
): Setup {
  const scripts = new Map<string, string>()
  const wants: boolean[] = []
  const logs: string[] = []
  let service: PluginService | null = null
  let agent: End<AgentToPluginHost> | null = null
  const startHost = (): void => {
    service = createPluginService({
      engine,
      readScript: async (path) => scripts.get(path)!,
      log: (pluginId, level, text) => logs.push(`${pluginId} ${level} ${text}`),
      limits: { callMs: 100, answerMs: 1000, ...options?.limits },
    })
    const [agentEnd, hostEnd] = pair()
    agent = agentEnd
    service.connect(hostEnd)
    client.attach(agentEnd)
  }
  const client: PluginHostClient = new PluginHostClient({
    want: (run) => {
      wants.push(run)
      if (run) queueMicrotask(startHost)
      else service?.stop()
    },
    functions,
    ...(options?.redact ? { redact: options.redact } : {}),
    log: () => {},
    timings: { startMs: 1000, idleStopMs: 50, crashWindowMs: 200 },
  })
  return {
    client,
    wants,
    logs,
    agentEnd: () => agent!,
    crashHost: () => {
      service?.stop()
      queueMicrotask(startHost)
    },
    add: (id, source, activation = ['command:run'], permissions = []) => {
      scripts.set(`/${id}.js`, source)
      client.register({ id, scriptPath: `/${id}.js`, activation }, permissions)
    },
  }
}

async function code(run: Promise<unknown>): Promise<string> {
  try {
    await run
  } catch (error) {
    if (error instanceof PluginRequestError) return error.code
    throw error
  }
  return 'ok'
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('the plugin host over its port', () => {
  it('starts the process only for a declared trigger and lets it go when idle', async () => {
    const { client, wants, add } = setup()
    add('hello', `exports.greet = (name) => 'Hello, ' + name`)
    expect(await code(client.activate('hello', 'command:other'))).toBe('not_declared')
    expect(await code(client.activate('stranger', 'command:run'))).toBe('invalid')
    expect(await code(client.call('hello', 'greet', ['you']))).toBe('not_active')
    expect(wants).toEqual([])
    await client.activate('hello', 'command:run')
    expect(wants).toEqual([true])
    expect(await client.call('hello', 'greet', ['you'])).toBe('Hello, you')
    expect(client.status()).toEqual([{ id: 'hello', state: 'active', crashes: 0, reason: null }])
    await client.unregister('hello')
    await wait(120)
    expect(wants).toEqual([true, false])
    expect(client.status()).toEqual([])
  })

  it('round-trips calls and events and answers host functions from its own list only', async () => {
    const seen: unknown[] = []
    const { client, add } = setup({
      'sessions.count': {
        permission: null,
        run: ({ pluginId }, args) => {
          seen.push([pluginId, args])
          return 3
        },
      },
    })
    add(
      'counter',
      `let events = 0
       kettu.on('tick', (payload) => { events += payload.by })
       exports.events = () => events
       exports.count = () => kettu.call('sessions.count', 'open')
       exports.reach = (name) => kettu.call(name).then(() => 'answered', (error) => error.message)`,
    )
    await client.activate('counter', 'command:run')
    await client.deliverEvent('counter', 'tick', { by: 2 })
    await client.deliverEvent('counter', 'tick', { by: 3 })
    expect(await client.call('counter', 'events', [])).toBe(5)
    expect(await client.call('counter', 'count', [])).toBe(3)
    expect(seen).toEqual([['counter', ['open']]])
    for (const name of [
      'sessions.delete',
      'constructor',
      'toString',
      '__proto__',
      'hasOwnProperty',
    ]) {
      expect(await client.call('counter', 'reach', [name])).toBe(`No host function "${name}"`)
    }
  })

  it('refuses malformed requests', async () => {
    const { client, add, agentEnd } = setup()
    add('ok', `exports.ping = () => 1`)
    await client.activate('ok', 'command:run')
    const answers: PluginHostToAgent[] = []
    const end = agentEnd()
    end.onMessage((data) => answers.push(data as PluginHostToAgent))
    const bad = [
      {
        type: 'activate',
        requestId: 9001,
        plugin: { id: '../x', scriptPath: '/x.js', activation: ['a'] },
        trigger: 'a',
      },
      {
        type: 'activate',
        requestId: 9002,
        plugin: { id: 'x', scriptPath: 7, activation: ['a'] },
        trigger: 'a',
      },
      {
        type: 'activate',
        requestId: 9003,
        plugin: { id: 'x', scriptPath: '/x.js', activation: 'a' },
        trigger: 'a',
      },
      { type: 'call', requestId: 9004, pluginId: 'ok', name: 'ping', args: 'no' },
      { type: 'call', requestId: 9005, pluginId: {}, name: 'ping', args: [] },
      { type: 'event', requestId: 9006, pluginId: 'ok', name: 5 },
      { type: 'launch', requestId: 9007 },
      { type: 'deactivate', requestId: 9008, pluginId: 'ok', forget: 'yes' },
    ]
    for (const message of bad) end.raw(message)
    end.raw({ type: 'call', requestId: 'x', pluginId: 'ok', name: 'ping', args: [] })
    end.raw('call')
    await wait(20)
    expect(
      answers
        .filter((answer) => answer.type === 'answer')
        .map((answer) => 'error' in answer && answer.error.code),
    ).toEqual(bad.map(() => 'invalid'))
  })

  it('keeps a crashing plugin away from the others and disabled across a host restart', async () => {
    const { client, add, crashHost, logs } = setup()
    add('steady', `let calls = 0; exports.next = () => ++calls`)
    add('wild', `exports.spin = () => { for (;;) {} }`)
    await client.activate('steady', 'command:run')
    expect(await client.call('steady', 'next', [])).toBe(1)
    for (let crash = 0; crash < 3; crash++) {
      await client.activate('wild', 'command:run')
      expect(await code(client.call('wild', 'spin', []))).toBe('crashed')
    }
    expect(await client.call('steady', 'next', [])).toBe(2)
    expect(client.status()).toContainEqual({
      id: 'wild',
      state: 'disabled',
      crashes: 3,
      reason: 'deadline',
    })
    expect(await code(client.activate('wild', 'command:run'))).toBe('disabled')
    expect(logs.some((line) => line.startsWith('wild error') && line.includes('disabled'))).toBe(
      true,
    )

    crashHost()
    await wait(20)
    // The new process holds no script, and still refuses the disabled plugin.
    expect(await code(client.call('steady', 'next', []))).toBe('not_active')
    expect(client.status().map((plugin) => [plugin.id, plugin.state])).toEqual([
      ['wild', 'disabled'],
    ])
    client.register({ id: 'wild', scriptPath: '/wild.js', activation: ['command:run'] })
    expect(await code(client.activate('wild', 'command:run'))).toBe('disabled')
    await client.activate('steady', 'command:run')
    expect(await client.call('steady', 'next', [])).toBe(1)

    await client.enable('wild')
    await client.activate('wild', 'command:run')
    expect(client.status().find((plugin) => plugin.id === 'wild')?.state).toBe('active')
  })

  it('recovers a crash-disabled plugin after unregister/register while another plugin keeps plugin-host alive', async () => {
    const { client, add } = setup()
    add('steady', `let calls = 0; exports.next = () => ++calls`)
    add('wild', `exports.spin = () => { for (;;) {} }`)

    await client.activate('steady', 'command:run')
    expect(await client.call('steady', 'next', [])).toBe(1)

    for (let crash = 0; crash < 3; crash++) {
      await client.activate('wild', 'command:run')
      expect(await code(client.call('wild', 'spin', []))).toBe('crashed')
    }
    expect(client.status().find((plugin) => plugin.id === 'wild')?.state).toBe('disabled')

    // Disabling or reloading unregisters 'wild' (clearing client.statuses) while 'steady' keeps plugin-host alive.
    await client.unregister('wild')
    expect(client.status().find((plugin) => plugin.id === 'wild')).toBeUndefined()
    expect(await client.call('steady', 'next', [])).toBe(2)

    // Re-registering and enabling must clear the circuit breaker inside the still-running plugin-host.
    add('wild', `exports.ok = () => 'recovered'`)
    await client.enable('wild')
    await client.activate('wild', 'command:run')
    expect(await client.call('wild', 'ok', [])).toBe('recovered')
    expect(client.status().find((plugin) => plugin.id === 'wild')).toMatchObject({
      state: 'active',
      crashes: 0,
      reason: null,
    })
  })

  it('clears crash-disabled state on update, rollback, and reinstall, but not on same-version re-registration', async () => {
    const scriptsMap = new Map<string, string>([
      ['/steady.js', `let calls = 0; exports.next = () => ++calls`],
      ['/wild-bad.js', `exports.run = () => { for (;;) {} }`],
      ['/wild-v2.js', `exports.run = () => 'v2-ok'`],
      ['/wild-v1-rollback.js', `exports.run = () => 'v1-rollback-ok'`],
      ['/wild-v3.js', `exports.run = () => 'v3-reinstall-ok'`],
    ])
    const service = createPluginService({
      engine,
      readScript: async (scriptPath) => scriptsMap.get(scriptPath)!,
      log: () => {},
      limits: { callMs: 100, answerMs: 1000 },
    })
    const client = new PluginHostClient({
      want: () => {},
      functions: {},
      log: () => {},
      timings: { startMs: 1000, idleStopMs: 5000, crashWindowMs: 5000 },
    })
    const [agentEnd, hostEnd] = pair()
    service.connect(hostEnd)
    const starting = client.start()
    client.attach(agentEnd)
    await starting

    const installed = new InstalledScripts(client, (_id, error) => {
      throw error
    })
    const steady = {
      id: 'steady',
      scriptPath: '/steady.js',
      activation: ['command:run'],
      revision: 'steady-1',
      permissions: [],
    }
    const wildV1 = {
      id: 'wild',
      scriptPath: '/wild-bad.js',
      activation: ['command:run'],
      revision: 'rev-1',
      permissions: [],
    }
    await installed.sync([steady, wildV1])
    await client.activate('steady', 'command:run')

    const tripBreaker = async () => {
      for (let crash = 0; crash < 3; crash++) {
        await client.activate('wild', 'command:run')
        expect(await code(client.call('wild', 'run', []))).toBe('crashed')
      }
      expect(client.status().find((plugin) => plugin.id === 'wild')?.state).toBe('disabled')
    }

    await tripBreaker()

    // Re-syncing the same revision or directly re-registering the same version keeps it disabled.
    await installed.sync([steady, wildV1])
    expect(await code(client.activate('wild', 'command:run'))).toBe('disabled')
    client.register({ id: 'wild', scriptPath: '/wild-bad.js', activation: ['command:run'] })
    expect(await code(client.activate('wild', 'command:run'))).toBe('disabled')

    // Updating to a new revision clears the circuit breaker without manual enable().
    const wildV2 = {
      id: 'wild',
      scriptPath: '/wild-v2.js',
      activation: ['command:run'],
      revision: 'rev-2',
      permissions: [],
    }
    await installed.sync([steady, wildV2])
    await client.activate('wild', 'command:run')
    expect(await client.call('wild', 'run', [])).toBe('v2-ok')
    expect(client.status().find((plugin) => plugin.id === 'wild')).toMatchObject({
      state: 'active',
      crashes: 0,
      reason: null,
    })

    // Trip again on a bad v2.1, then roll back to rev-1: rollback clears the circuit breaker.
    await installed.sync([
      steady,
      {
        id: 'wild',
        scriptPath: '/wild-bad.js',
        activation: ['command:run'],
        revision: 'rev-2.1',
        permissions: [],
      },
    ])
    await tripBreaker()
    await installed.sync([
      steady,
      {
        id: 'wild',
        scriptPath: '/wild-v1-rollback.js',
        activation: ['command:run'],
        revision: 'rev-1',
        permissions: [],
      },
    ])
    await client.activate('wild', 'command:run')
    expect(await client.call('wild', 'run', [])).toBe('v1-rollback-ok')

    // Trip again, then uninstall: plugin-host must drop the entry so status updates stay clean,
    // and reinstalling later activates without manual enable().
    await installed.sync([
      steady,
      {
        id: 'wild',
        scriptPath: '/wild-bad.js',
        activation: ['command:run'],
        revision: 'rev-2.2',
        permissions: [],
      },
    ])
    await tripBreaker()
    await installed.sync([steady])
    expect(client.status().find((plugin) => plugin.id === 'wild')).toBeUndefined()
    expect(await client.call('steady', 'next', [])).toBe(1)

    await installed.sync([
      steady,
      {
        id: 'wild',
        scriptPath: '/wild-v3.js',
        activation: ['command:run'],
        revision: 'rev-3',
        permissions: [],
      },
    ])
    await client.activate('wild', 'command:run')
    expect(await client.call('wild', 'run', [])).toBe('v3-reinstall-ok')

    service.stop()
    client.stop()
  })

  it('fails what waits when it stops', async () => {
    const { client, add, wants } = setup()
    add('slow', `exports.never = () => new Promise(() => {})`)
    await client.activate('slow', 'command:run')
    const waiting = code(client.call('slow', 'never', []))
    client.stop()
    expect(await waiting).toBe('unavailable')
    expect(wants).toEqual([true, false])
    expect(await code(client.start())).toBe('unavailable')
  })

  it('closes plugin WebSockets and clears held files when the plugin host disconnects or drops a plugin', async () => {
    class FakeSocket extends EventEmitter {
      readyState = 1
      terminated = 0
      terminate(): void {
        this.terminated++
        this.readyState = 3
      }
      close(): void {
        this.terminate()
      }
    }
    const created: FakeSocket[] = []
    const sockets = new PluginWebSockets({
      deliver: () => {},
      createSocket: () => {
        const ws = new FakeSocket()
        created.push(ws)
        return ws as unknown as WebSocket
      },
    })
    const files = new PluginFiles()
    const client = new PluginHostClient({
      want: () => {},
      functions: {},
      log: () => {},
      onStatus: (statuses, dropped) => {
        const active = new Set<string>()
        for (const st of statuses) {
          if (st.state === 'active') active.add(st.id)
          else {
            sockets.closeAll(st.id)
            files.clear(st.id)
          }
        }
        for (const id of dropped) {
          if (active.has(id)) continue
          sockets.closeAll(id)
          files.clear(id)
        }
      },
      timings: { startMs: 1000, idleStopMs: 10_000, crashWindowMs: 10_000 },
    })

    const attachFakePort = () => {
      let onMsg: (data: unknown) => void = () => {}
      let onClose: () => void = () => {}
      const port: PortChannel<AgentToPluginHost> = {
        send: () => {},
        onMessage: (cb) => {
          onMsg = cb
        },
        onClose: (cb) => {
          onClose = cb
        },
        close: () => {},
      }
      const starting = client.start()
      client.attach(port)
      return { starting, emit: (data: unknown) => onMsg(data), disconnect: () => onClose() }
    }

    client.register({ id: 'example', scriptPath: '/example.js', activation: ['command:run'] })
    const first = attachFakePort()
    await first.starting
    first.emit({
      type: 'status',
      plugins: [{ id: 'example', state: 'active', crashes: 0, reason: null }],
    })
    const ws1 = sockets.open('example', ['network:example.com'], { url: 'wss://example.com' })
    const file1 = files.put('example', new Uint8Array([1, 2, 3]))
    expect(created).toHaveLength(1)
    expect(created[0]!.terminated).toBe(0)
    expect(files.has('example', file1.handle)).toBe(true)

    // Plugin-host process disconnects while agent host stays alive.
    first.disconnect()
    expect(client.status()).toEqual([])
    expect(created[0]!.terminated).toBe(1)
    expect(files.has('example', file1.handle)).toBe(false)
    expect(() => sockets.send('example', { id: ws1.id, data: 'hi' })).toThrow(
      'Unknown WebSocket id',
    )

    // Reconnecting and opening one replacement socket leaves only the replacement open.
    const second = attachFakePort()
    await second.starting
    second.emit({
      type: 'status',
      plugins: [{ id: 'example', state: 'active', crashes: 0, reason: null }],
    })
    const ws2 = sockets.open('example', ['network:example.com'], { url: 'wss://example.com' })
    expect(created).toHaveLength(2)
    expect(created[1]!.terminated).toBe(0)

    // Vanishing from a status update also closes sockets owned by the dropped plugin.
    second.emit({ type: 'status', plugins: [] })
    expect(created[1]!.terminated).toBe(1)
    expect(() => sockets.send('example', { id: ws2.id, data: 'hi' })).toThrow(
      'Unknown WebSocket id',
    )

    client.stop()
    sockets.dispose()
    files.dispose()
  })

  it('cancels pending activation when disabled or updated while awaiting plugin-host start', async () => {
    const runCase = async (kind: 'disable' | 'update') => {
      const readPaths: string[] = []
      const scriptsMap = new Map<string, string>([
        ['/v1.js', `exports.version = () => 'v1'`],
        ['/v2.js', `exports.version = () => 'v2'`],
      ])
      let wakeWant: () => void = () => {}
      const wanted = new Promise<void>((resolve) => {
        wakeWant = resolve
      })
      const client = new PluginHostClient({
        want: (run) => {
          if (run) wakeWant()
        },
        functions: {},
        log: () => {},
        timings: { startMs: 1000, idleStopMs: 5000, crashWindowMs: 5000 },
      })
      const installed = new InstalledScripts(client, (_id, error) => {
        throw error
      })
      await installed.sync([
        {
          id: 'demo',
          scriptPath: '/v1.js',
          activation: ['session.started'],
          revision: 'rev-1',
          permissions: [],
        },
      ])

      const pendingActivate = client.activate('demo', 'session.started')
      await wanted

      if (kind === 'disable') {
        await installed.sync([])
      } else {
        await installed.sync([
          {
            id: 'demo',
            scriptPath: '/v2.js',
            activation: ['session.started'],
            revision: 'rev-2',
            permissions: [],
          },
        ])
      }

      const service = createPluginService({
        engine,
        readScript: async (scriptPath) => {
          readPaths.push(scriptPath)
          return scriptsMap.get(scriptPath)!
        },
        log: () => {},
        limits: { callMs: 100, answerMs: 1000 },
      })
      const [agentEnd, hostEnd] = pair()
      service.connect(hostEnd)
      client.attach(agentEnd)

      const errCode = await code(pendingActivate)
      expect(errCode).toBe(kind === 'disable' ? 'invalid' : 'not_active')
      expect(readPaths).toEqual([])
      expect(client.status()).toEqual([])

      if (kind === 'disable') {
        expect(await code(client.activate('demo', 'session.started'))).toBe('invalid')
        expect(readPaths).toEqual([])
      } else {
        await client.activate('demo', 'session.started')
        expect(readPaths).toEqual(['/v2.js'])
        expect(await client.call('demo', 'version', [])).toBe('v2')
      }

      service.stop()
      client.stop()
    }

    await runCase('disable')
    await runCase('update')
  })

  it('aborts an in-flight activation on an attached port when unregistered or updated mid-load', async () => {
    const readPaths: string[] = []
    let releaseV1: () => void = () => {}
    const v1Gate = new Promise<void>((resolve) => {
      releaseV1 = resolve
    })
    let v1Started: () => void = () => {}
    const v1Reading = new Promise<void>((resolve) => {
      v1Started = resolve
    })

    const service = createPluginService({
      engine,
      readScript: async (scriptPath) => {
        readPaths.push(scriptPath)
        if (scriptPath === '/v1.js') {
          v1Started()
          await v1Gate
          return `exports.version = () => 'v1'`
        }
        return `exports.version = () => 'v2'`
      },
      log: () => {},
      limits: { callMs: 100, answerMs: 1000 },
    })
    const client = new PluginHostClient({
      want: () => {},
      functions: {},
      log: () => {},
      timings: { startMs: 1000, idleStopMs: 5000, crashWindowMs: 5000 },
    })
    const [agentEnd, hostEnd] = pair()
    service.connect(hostEnd)
    const starting = client.start()
    client.attach(agentEnd)
    await starting

    const installed = new InstalledScripts(client, (_id, error) => {
      throw error
    })
    await installed.sync([
      {
        id: 'demo',
        scriptPath: '/v1.js',
        activation: ['session.started'],
        revision: 'rev-1',
        permissions: [],
      },
    ])

    // Start v1 activation; it suspends inside readScript before status becomes active.
    const v1Activate = client.activate('demo', 'session.started')
    await v1Reading
    expect(client.status()).toEqual([])

    // Update to v2 while v1 is still loading on the plugin host.
    await installed.sync([
      {
        id: 'demo',
        scriptPath: '/v2.js',
        activation: ['session.started'],
        revision: 'rev-2',
        permissions: [],
      },
    ])

    // Activate v2 immediately while v1's readScript is still unresolved, then release v1.
    const v2Activate = client.activate('demo', 'session.started')
    await v2Activate
    releaseV1()

    expect(await code(v1Activate)).toBe('not_active')
    expect(readPaths).toEqual(['/v1.js', '/v2.js'])
    expect(await client.call('demo', 'version', [])).toBe('v2')

    service.stop()
    client.stop()
  })
})

/** A script that passes a call on and reports what became of it. */
const RELAY = `exports.call = (name, ...args) =>
  kettu.call(name, ...args).then((value) => ({ ok: value }), (error) => ({ error: error.message }))`

function apiDeps() {
  const sessions = {
    list: vi.fn(() => []),
    turns: vi.fn(async () => ({ turns: [], total: 0 })),
    get: vi.fn(() => null),
    infos: new PluginSessionInfos({
      refs: {
        of: async (folders) => folders.map(() => ({ projectKey: null, projectName: null })),
      },
      mode: () => null,
    }),
    projectFolders: vi.fn(async () => []),
    startedBy: vi.fn(() => []),
    agents: vi.fn(() => []),
    defaultAgent: vi.fn(() => null),
    project: vi.fn(),
    start: vi.fn(async () => 'new'),
    send: vi.fn(async () => ({ delivered: 'sent' as const })),
    fork: vi.fn(async () => 'fork'),
    limits: () => ({ atOnce: null, perDay: null }),
    widestMode: () => 'default' as const,
    now: () => 0,
  }
  const transport = vi.fn<HttpTransport>(async () => ({
    status: 200,
    headers: {},
    body: 'fine',
  }))
  const deps: PluginApiDeps = {
    locale: () => 'zh-CN',
    colorMode: () => null,
    sessions: sessions as unknown as PluginApiDeps['sessions'],
    own: {
      setting: vi.fn(() => 'on'),
      secret: vi.fn(() => null),
      storage: { get: vi.fn(), set: vi.fn(), delete: vi.fn(), keys: vi.fn() },
      setStatus: vi.fn(),
    },
    channels: { answer: vi.fn() },
    transport,
  }
  return { deps, sessions, transport }
}

describe('the plugin API', () => {
  it('answers a call only to a plugin that has its permission, naming the one it lacks', async () => {
    const { deps, sessions, transport } = apiDeps()
    const api = createPluginApi(deps)
    const { client, add } = setup(api)
    add('bare', RELAY)
    await client.activate('bare', 'command:run')
    let gated = 0
    for (const [name, call] of Object.entries(api)) {
      if (call.permission === null) continue
      gated++
      // A call that takes any of several names them all.
      const needs =
        call.permission === 'network'
          ? '"network:<domain>"'
          : [call.permission]
              .flat()
              .map((permission) => `"${permission}"`)
              .join(' or ')
      expect(
        await client.call('bare', 'call', [name, 'https://api.example.com/', {}]),
        name,
      ).toEqual({ error: expect.stringContaining(needs) })
    }
    expect(gated).toBeGreaterThan(0)
    expect(transport).not.toHaveBeenCalled()
    for (const fn of Object.values(sessions)) {
      if (vi.isMockFunction(fn)) expect(fn).not.toHaveBeenCalled()
    }
  })

  it('opens each permission to its own calls and no others', async () => {
    const { deps } = apiDeps()
    const api = createPluginApi(deps)
    const { client, add } = setup(api)
    const network = ['network.custom', 'network:*']
    for (const [index, permission] of PLUGIN_PERMISSIONS.entries()) {
      const id = `only-${index}`
      add(id, RELAY, ['command:run'], [permission])
      await client.activate(id, 'command:run')
      for (const [name, call] of Object.entries(api)) {
        if (call.permission === null) continue
        if ([call.permission].flat().includes(permission)) continue
        if (network.includes(permission) && call.permission === 'network') continue
        const answer = (await client.call(id, 'call', [name, {}])) as {
          error?: string
        }
        expect(answer.error, `${permission} for ${name}`).toContain('needs the permission')
      }
    }
    // Every call asks for a permission a plugin can declare.
    for (const call of Object.values(api)) {
      if (call.permission === null || call.permission === 'network') continue
      for (const permission of [call.permission].flat()) {
        expect(PLUGIN_PERMISSIONS as readonly string[]).toContain(permission)
      }
    }
  })

  it('answers the calls that need no permission', async () => {
    const { client, add } = setup(createPluginApi(apiDeps().deps))
    add('bare', RELAY)
    await client.activate('bare', 'command:run')
    expect(await client.call('bare', 'call', ['api.version'])).toEqual({ ok: 1 })
    expect(await client.call('bare', 'call', ['app.locale'])).toEqual({ ok: 'zh-CN' })
    expect(await client.call('bare', 'call', ['app.colorMode'])).toEqual({ ok: null })
  })

  it('gives each plugin its own settings, secrets and storage, with no permission, and no other plugin’s', async () => {
    const dir = await tempFolder('kettu-plugin-own-')
    await mkdir(path.join(dir, 'one'))
    await mkdir(path.join(dir, 'two'))
    const { deps } = apiDeps()
    deps.own = {
      setting: (pluginId, key) => {
        if (key !== 'mode') throw new Error(`${pluginId} declares no setting ${key}`)
        return pluginId === 'one' ? 'deep' : 'fast'
      },
      secret: (pluginId, key) => (pluginId === 'one' && key === 'token' ? 'tok-1' : null),
      storage: new PluginStorage(
        (id) => path.join(dir, id),
        () => {},
      ),
      setStatus: () => {},
    }
    const { client, add } = setup(createPluginApi(deps))
    add('one', RELAY)
    add('two', RELAY)
    await client.activate('one', 'command:run')
    await client.activate('two', 'command:run')
    const call = (id: string, ...args: unknown[]) => client.call(id, 'call', args)
    expect(await call('one', 'settings.get', 'mode')).toEqual({ ok: 'deep' })
    expect(await call('two', 'settings.get', 'mode')).toEqual({ ok: 'fast' })
    expect(await call('one', 'settings.get', 'other')).toEqual({
      error: 'one declares no setting other',
    })
    expect(await call('one', 'settings.secret', 'token')).toEqual({ ok: 'tok-1' })
    expect(await call('two', 'settings.secret', 'token')).toEqual({ ok: null })
    expect(await call('one', 'storage.set', 'seen', { n: 3 })).toEqual({ ok: null })
    expect(await call('one', 'storage.get', 'seen')).toEqual({ ok: { n: 3 } })
    expect(await call('two', 'storage.get', 'seen')).toEqual({ ok: null })
    expect(await call('one', 'storage.keys')).toEqual({ ok: ['seen'] })
    expect(await call('one', 'storage.delete', 'seen')).toEqual({ ok: null })
    expect(await call('one', 'storage.keys')).toEqual({ ok: [] })
    expect(await call('one', 'storage.get', 7)).toEqual({
      error: expect.stringContaining('storage key'),
    })
  })

  it('sets the plugin’s own status line without a permission, and says why one is refused', async () => {
    const { deps } = apiDeps()
    const lines: [string, unknown][] = []
    deps.own.setStatus = (pluginId, value) => {
      if (typeof value === 'string' && value.length > 120) throw new Error('Too long')
      lines.push([pluginId, value])
    }
    const { client, add } = setup(createPluginApi(deps))
    add('bare', RELAY)
    await client.activate('bare', 'command:run')
    const status = (...args: unknown[]) => client.call('bare', 'call', ['status.set', ...args])
    expect(await status('Sends to #release')).toEqual({ ok: null })
    expect(await status()).toEqual({ ok: null })
    expect(await status('x'.repeat(121))).toEqual({ error: 'Too long' })
    expect(lines).toEqual([
      ['bare', 'Sends to #release'],
      ['bare', null],
    ])
  })

  it('gives random bytes as hex without a permission, up to its cap, and refuses any other length', async () => {
    const { client, add } = setup(createPluginApi(apiDeps().deps))
    add('bare', RELAY)
    await client.activate('bare', 'command:run')
    const bytes = (length: unknown) => client.call('bare', 'call', ['random.bytes', length])
    const first = (await bytes(16)) as { ok: string }
    const second = (await bytes(16)) as { ok: string }
    expect(first.ok).toMatch(/^[0-9a-f]{32}$/)
    expect(second.ok).not.toBe(first.ok)
    expect(((await bytes(RANDOM_BYTES_MAX)) as { ok: string }).ok).toHaveLength(
      RANDOM_BYTES_MAX * 2,
    )
    for (const bad of [0, RANDOM_BYTES_MAX + 1, 1.5, -1, '8', null]) {
      expect(await bytes(bad), String(bad)).toEqual({
        error: expect.stringContaining('whole number of 1 to'),
      })
    }
  })

  it('has no call that runs commands, reads files or reaches credentials, whatever is granted', async () => {
    const { deps } = apiDeps()
    const api = createPluginApi(deps)
    const { client, add } = setup(api)
    add('all', RELAY, ['command:run'], [...PLUGIN_PERMISSIONS, 'network:example.com'])
    await client.activate('all', 'command:run')
    for (const name of [
      'shell.run',
      'process.exec',
      'child_process.spawn',
      'fs.readFile',
      'fs.writeFile',
      'projects.readFile',
      'files.read',
      'system.permissions',
      'camera.capture',
      'credentials.get',
      'agent.credentials',
      'github.token',
      'plugins.data',
      'plugins.list',
      'window.eval',
      'sessions.delete',
      'constructor',
      '__proto__',
    ]) {
      expect(await client.call('all', 'call', [name]), name).toEqual({
        error: `No host function "${name}"`,
      })
    }
  })

  it('only adds calls within a version', () => {
    // The calls version 1 shipped with; one that goes missing or no longer takes its permission
    // breaks plugins.
    const shipped: Record<string, string | null> = {
      'api.version': null,
      'app.locale': null,
      'app.colorMode': null,
      'settings.get': null,
      'settings.secret': null,
      'storage.get': null,
      'storage.set': null,
      'storage.delete': null,
      'storage.keys': null,
      'random.bytes': null,
      'network.fetch': 'network',
      'sessions.list': 'sessions.summary',
      'sessions.read': 'sessions.content',
      'sessions.start': 'sessions.start',
      'sessions.send': 'sessions.start',
    }
    const api = createPluginApi(apiDeps().deps)
    for (const [name, permission] of Object.entries(shipped)) {
      expect([api[name]?.permission].flat(), name).toContain(permission)
    }
    expect(api['crypto.sha256']?.permission).toBeNull()
    expect(api['crypto.hmacSha256']?.permission).toBeNull()
    expect(api['encoding.base64Encode']?.permission).toBeNull()
    expect(api['encoding.base64Decode']?.permission).toBeNull()
  })
})

describe('the sample plugin and the published types', () => {
  const folder = path.resolve('packages/plugin-api')

  it('is a package Kettu installs, asking for what its script uses', async () => {
    const pkg = readPackage(await readPackageFolder(path.join(folder, 'sample')), '0.0.0')
    expect(pkg.contents.permissions).toEqual([
      'sessions.summary',
      'prompt.attach',
      'requests.check',
      'system.notify',
      'network:hooks.example.com',
    ])
    expect(pkg.contents.events).toEqual([
      'session.beforeSend',
      'session.permissionRequested',
      'session.needsUser',
    ])
    expect(pkg.contents.slots).toMatchObject([
      { slot: 'sidebar.page', id: 'digest', view: 'digest', icon: { viewBox: '0 0 24 24' } },
      { slot: 'message.action', id: 'count-words', icon: 'chart' },
      { slot: 'artifact.action', id: 'post-artifact' },
      { slot: 'browser.action', id: 'post-page' },
      { slot: 'composer.action', id: 'insert-digest' },
      { slot: 'statusbar.item', id: 'waiting', view: 'states' },
      { slot: 'search.source', id: 'find-state' },
      { slot: 'export.format', id: 'outline', when: { of: ['conversation'] } },
      { slot: 'notice.kind', id: 'post-failed' },
    ])
    expect(pkg.contents.warnings).toEqual([])
    expect(pkg.contents.mentions).toMatchObject([{ id: 'states' }])
    expect(pkg.contents.links).toMatchObject([
      { id: 'state', patterns: ['https://hooks.example.com/digest/{state}'] },
    ])
    expect(pkg.manifest.kettu).toMatchObject({ api: 1, script: 'sh.kettu/main.js' })
  })

  it('runs through the engine and reaches only what its manifest names', async () => {
    const source = await readFile(path.join(folder, 'sample/sh.kettu/main.js'), 'utf8')
    const { deps, sessions, transport } = apiDeps()
    sessions.list.mockReturnValue([
      { id: 'a', status: 'running', origin: 'user', archivedAt: null },
      { id: 'b', status: 'running', origin: 'user', archivedAt: null },
      { id: 'c', status: 'ready', origin: 'user', archivedAt: null },
    ] as never)
    const changed = vi.fn()
    const parts = {
      plugins: { views: () => [{ id: 'digest' }] },
      pluginViews: { refreshes: { changed } },
    }
    const domains = uiDomain(() => parts as never).calls
    const { client, add } = setup(createPluginApi({ ...deps, domains }))
    add('sample', source, ['command:run'], ['sessions.summary', 'network:hooks.example.com'])
    await client.activate('sample', 'command:run')
    expect(await client.call('sample', 'digest', [])).toEqual({ running: 2, ready: 1 })
    expect(await client.call('sample', 'post', [])).toBe(200)
    expect(transport).toHaveBeenCalledTimes(1)
    const sent = transport.mock.calls[0]![0]
    expect(sent.url.href).toBe('https://hooks.example.com/digest')
    expect(sent).toMatchObject({ method: 'POST', body: '{"running":2,"ready":1}' })
    expect(changed).toHaveBeenCalledWith('sample', 'digest', undefined)

    add('narrow', source, ['command:run'], ['sessions.summary'])
    await client.activate('narrow', 'command:run')
    await expect(client.call('narrow', 'post', [])).rejects.toMatchObject({
      message: expect.stringContaining('needs the permission "network:<domain>"'),
    })
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it('attaches its digest to a message and denies a recursive delete, through the hooks', async () => {
    const source = await readFile(path.join(folder, 'sample/sh.kettu/main.js'), 'utf8')
    const { deps, sessions } = apiDeps()
    sessions.list.mockReturnValue([
      { id: 'a', status: 'running', origin: 'user', archivedAt: null },
    ] as never)
    const { client, add } = setup(createPluginApi(deps))
    add(
      'sample',
      source,
      ['session.beforeSend', 'session.permissionRequested'],
      ['sessions.summary'],
    )
    await client.activate('sample', 'session.beforeSend')
    expect(await client.hook('sample', 'session.beforeSend', { sessionId: 'a' })).toEqual([
      { attach: [{ title: 'Working sessions', text: '{"running":1}' }] },
    ])
    const request = (command: string) => ({ sessionId: 'a', request: { command } })
    expect(
      await client.hook('sample', 'session.permissionRequested', request('rm -rf build')),
    ).toEqual([{ deny: 'A recursive delete is not allowed here.' }])
    expect(await client.hook('sample', 'session.permissionRequested', request('ls'))).toEqual([
      null,
    ])
  })

  it('lists its sessions’ states for an @, and what one adds and shows as a link, through the hooks', async () => {
    const source = await readFile(path.join(folder, 'sample/sh.kettu/main.js'), 'utf8')
    const { deps, sessions } = apiDeps()
    sessions.list.mockReturnValue([
      { id: 'a', status: 'running', origin: 'user', archivedAt: null },
      { id: 'b', status: 'ready', origin: 'user', archivedAt: null },
    ] as never)
    const { client, add } = setup(createPluginApi(deps))
    add('sample', source, ['mention:states', 'link:state'], ['sessions.summary'])
    await client.activate('sample', 'mention:states')
    expect(
      await client.hook('sample', 'mention.search', {
        source: 'states',
        query: 'ru',
        locale: 'en',
      }),
    ).toEqual([{ items: [{ id: 'running', title: 'running', subtitle: 'sessions', end: '1' }] }])
    expect(
      await client.hook('sample', 'mention.content', {
        source: 'states',
        item: 'ready',
        locale: 'en',
      }),
    ).toEqual([{ title: 'Sessions that are ready', text: '1 sessions are ready now.' }])
    await client.activate('sample', 'link:state')
    expect(
      await client.hook('sample', 'link.card', {
        link: 'state',
        url: 'https://hooks.example.com/digest/running',
        match: { state: 'running' },
        locale: 'en',
      }),
    ).toEqual([
      {
        template: 'summary',
        label: 'running',
        end: 'now',
        title: 'Sessions that are running',
        badges: [{ text: '1', tone: 'info' }],
        fields: [{ label: 'Count', value: '1', mono: true }],
      },
    ])
  })

  /** The sample as a window reaches it, with more of a script after its own. */
  const shown = async (more: string, permissions: string[] = []) => {
    const pkg = readPackage(await readPackageFolder(path.join(folder, 'sample')), '0.0.0')
    const own = await readFile(path.join(folder, 'sample/sh.kettu/main.js'), 'utf8')
    const sent: { ports: readonly string[]; event: unknown }[] = []
    const broadcast = vi.fn()
    const session = { id: 's1', title: 'Plan', projectPath: '/work', status: 'ready' }
    const parts = {
      hub: {
        isUserPort: (id: string) => id === 'window',
        has: () => true,
        interactivePorts: () => ['window', 'phone'],
        send: (ports: readonly string[], event: unknown) => sent.push({ ports, event }),
        broadcast,
      },
      plugins: {
        titleOf: () => 'Digest',
        slots: () => pkg.contents.slots,
        views: () => pkg.contents.views,
        permissionsOf: () => [],
      },
      platform: 'darwin',
      projects: {
        list: () => [{ path: '/work', name: 'Work', missing: false, archivedAt: null }],
        find: (folder: string) => (folder === '/work' ? { path: '/work' } : undefined),
      },
      projectRefs: {
        of: async (folders: readonly string[]) =>
          folders.map((folder) =>
            folder === '/work'
              ? { projectKey: 'repo:work', projectName: 'Work' }
              : { projectKey: null, projectName: null },
          ),
      },
      workflows: {
        list: async () => [
          {
            id: 'bugfix',
            name: 'Bugfix',
            workflow: { steps: [] },
            problems: [],
            approval: 'approved',
            enabled: true,
          },
        ],
      },
      artifacts: { get: async () => null },
      sessions: { pluginSessions: { get: (id: string) => (id === 's1' ? session : null) } },
      settings: { locale: 'en', workflow: { enabled: true } },
      log: () => {},
    } as unknown as PluginHostParts
    const hold: { ui?: PluginInterface } = {}
    const { deps, sessions } = apiDeps()
    const domains = createPluginDomains(() => ({ ...parts, ...hold.ui!.shown }))
    const { client, add } = setup(createPluginApi({ ...deps, domains: domains.calls }))
    const ui = new PluginInterface(
      () => parts,
      new PluginViews({
        client,
        views: () => pkg.contents.views,
        actions: () => [],
        locale: () => 'en',
        log: () => {},
        note: () => {},
        context: async () => null,
        subjects: { of: async () => null },
        images: {} as never,
        page: async () => '',
        refreshes: {} as never,
      }),
    )
    hold.ui = ui
    const wakes = pkg.contents.slots!.map(({ id }) => `slot:${id}`)
    add('sample', `${own}\n${more}`, wakes, permissions)
    return { ui, client, sessions, sent, broadcast }
  }

  it('answers a click on its entry with only what was clicked, and may then take the user on', async () => {
    const { ui, client, sent, broadcast } = await shown(`
      const told = []
      exports.told = () => told
      exports.jump = () => kettu.call('ui.focusSession', 's1').then(() => 'went', (e) => e.message)
      kettu.on('slot.run', async (asked) => {
        told.push(asked)
        await kettu.call('ui.setBadge', 'digest', told.length)
        if (asked.text === 'go') await kettu.call('ui.focusSession', 's1')
        if (asked.text === 'compose') {
          await kettu.call('ui.compose', {
            project: 'repo:work',
            workflowId: 'bugfix',
            text: 'From click',
          })
        }
      })`)
    const click = (text: string, port = 'window') =>
      ui.run(
        {
          pluginId: 'sample',
          entryId: 'count-words',
          subject: { kind: 'text', text },
          sessionId: 's1',
        },
        port,
      )

    expect(await click('three plain words')).toEqual({ ok: true, notice: '3 words' })
    expect(await client.call('sample', 'told', [])).toEqual([
      { slot: 'message.action', id: 'count-words', locale: 'en', text: 'three plain words' },
    ])
    expect(broadcast).toHaveBeenCalledWith({
      type: 'plugins.badges',
      badges: { sample: { digest: 1 } },
    })
    expect(sent).toEqual([])

    await click('go')
    expect(sent).toEqual([
      {
        ports: ['window'],
        event: {
          type: 'plugins.ui',
          pluginId: 'sample',
          title: 'Digest',
          request: { kind: 'session', sessionId: 's1' },
        },
      },
    ])
    // That click is used up, and one a program sent never counts.
    expect(await client.call('sample', 'jump', [])).toContain('answer to a user')
    await click('one', 'program')
    expect(await client.call('sample', 'jump', [])).toContain('answer to a user')
    await click('one')
    expect(await client.call('sample', 'jump', [])).toBe('went')
    expect(sent).toHaveLength(2)

    await click('compose')
    expect(sent.at(-1)).toEqual({
      ports: ['window'],
      event: {
        type: 'plugins.ui',
        pluginId: 'sample',
        title: 'Digest',
        request: {
          kind: 'compose',
          projectPath: '/work',
          workflowId: 'bugfix',
          text: 'From click',
          focus: true,
        },
      },
    })
  })

  it('shows the line it set, lists its results and makes a file of a long text, part by part', async () => {
    const { ui, client, sessions, broadcast } = await shown(
      `exports.count = () => kettu.call('sessions.list', {}).then(({ sessions }) =>
        kettu.call('ui.setItem', 'waiting', { text: 'Now', value: String(sessions.length) }))`,
      ['sessions.summary'],
    )
    const waiting = { status: 'awaiting_permission', origin: 'user', archivedAt: null }
    sessions.list.mockReturnValue([{ id: 'a', ...waiting }] as never)
    const ask = <M extends keyof PluginClickContract>(
      method: M,
      params: PluginClickContract[M]['params'],
    ) => ui.handlers[method](params as never, { portId: 'window' } as never)
    const line = { pluginId: 'sample', entryId: 'waiting' }
    expect(await ask('plugins.slotItems', line)).toEqual({
      ok: true,
      items: [{ text: 'Waiting', value: '1', tone: 'warning' }],
    })
    sessions.list.mockReturnValue(['a', 'b'].map((id) => ({ id, ...waiting })) as never)
    await client.call('sample', 'count', [])
    const items = [{ text: 'Now', value: '2' }]
    expect(await ask('plugins.slotItems', line)).toEqual({ ok: true, items })
    await vi.waitFor(() =>
      expect(broadcast).toHaveBeenLastCalledWith({
        type: 'plugins.items',
        ...line,
        sessionId: null,
        shows: { items },
      }),
    )

    const found = { pluginId: 'sample', entryId: 'find-state', query: 'await' }
    expect(await ask('plugins.slotSearch', found)).toMatchObject({
      ok: true,
      rows: [{ id: 'awaiting_permission', subtitle: '2 sessions', open: { view: 'state' } }],
    })
    const text = `# One\n${`${'words '.repeat(20)}\n`.repeat(4_000)}## Two\n`
    const made = await ask('plugins.slotExport', {
      pluginId: 'sample',
      entryId: 'outline',
      of: 'conversation',
      title: 'Plan',
      text,
    })
    expect(made).toEqual({
      ok: true,
      name: 'Plan.md',
      content: [{ text: '# One\n' }, { text: '## Two\n' }],
    })
  })

  it('gives a page of blocks and has it read again once it changed, through the hooks', async () => {
    const source = await readFile(path.join(folder, 'sample/sh.kettu/main.js'), 'utf8')
    const manifest = JSON.parse(
      await readFile(path.join(folder, 'sample/plugin.json'), 'utf8'),
    ) as {
      extensions: { 'sh.kettu': { views: PluginViewDecl[] } }
    }
    const decls = manifest.extensions['sh.kettu'].views
    const { deps, sessions } = apiDeps()
    sessions.list.mockReturnValue([
      { id: 'a', status: 'running', origin: 'user', archivedAt: null },
    ] as never)
    const send = vi.fn()
    const refreshes = new ViewRefreshes({ open: () => true, send })
    const parts = { plugins: { views: () => decls }, pluginViews: { refreshes } }
    const domains = uiDomain(() => parts as never).calls
    const { client, add } = setup(createPluginApi({ ...deps, domains }))
    add('sample', source, ['view:digest'], ['sessions.summary', 'network:hooks.example.com'])
    const note = vi.fn()
    const views = new PluginViews({
      client,
      views: () => decls,
      actions: () => [],
      locale: () => 'en',
      log: () => {},
      note,
      context: async () => null,
      subjects: { of: async () => null },
      images: { fill: async () => {} } as never,
      page: async () => '',
      refreshes,
    })
    const window = { portId: 'window', drawsPages: true, drawsFrames: true }
    const read = () => views.data('sample', 'digest', {}, {}, window)
    expect(await read()).toMatchObject({
      ok: true,
      view: {
        kind: 'page',
        blocks: [
          { type: 'stats', items: [{ value: 1 }, { value: 'Never' }] },
          { type: 'table', rows: [{ id: 'running', cells: { state: 'running', count: 1 } }] },
          { type: 'buttons' },
        ],
      },
    })
    expect(note).not.toHaveBeenCalled()

    expect(await views.act('sample', 'digest', {}, { action: 'post' })).toEqual({
      ok: true,
      notice: 'Posted, the webhook answered 200',
    })
    expect(send).toHaveBeenCalledWith(['window'], {
      type: 'plugins.viewChanged',
      pluginId: 'sample',
      views: [{ view: 'digest' }],
    })
    expect(JSON.stringify(await read())).toContain('"label":"Last posted","value":17')
    refreshes.dispose()
  })

  it('lists the calls and events the host answers, no more and no fewer', async () => {
    const types = await readFile(path.join(folder, 'index.d.ts'), 'utf8')
    const names = (block: string): string[] => {
      const body = types.split(`export interface ${block} {`)[1]!.split('\n}\n')[0]!
      return [...body.matchAll(/^ {2}'([A-Za-z0-9.]+)': /gm)].map((match) => match[1]!)
    }
    const domains = createPluginDomains(() => {
      throw new Error('No call runs here')
    }).calls
    const api = createPluginApi({ ...apiDeps().deps, domains })
    expect(names('KettuCalls').sort()).toEqual(Object.keys(api).sort())
    expect(names('KettuEvents').sort()).toEqual(Object.keys(PLUGIN_EVENT_PERMISSIONS).sort())
  })
})

describe('plugin runtime log ring buffer and secret redaction', () => {
  it('caps buffered logs at 200 entries per plugin in chronological order and supports clearLogs', async () => {
    const { client, add } = setup()
    add(
      'noisy',
      `exports.spam = () => {
        for (let i = 1; i <= 240; i++) console.log('line-' + i)
        console.debug('dbg-final')
        console.warn('warn-final')
        console.error('err-final')
        return 'ok'
      }`,
    )
    await client.activate('noisy', 'command:run')
    expect(await client.call('noisy', 'spam', [])).toBe('ok')
    await wait(20)

    const entries = client.logs('noisy')
    expect(entries).toHaveLength(PLUGIN_LOG_BUFFER_LIMIT)
    expect(entries[0]!.text).toBe('line-44')
    expect(entries.at(-3)).toMatchObject({ level: 'debug', text: 'dbg-final', source: 'plugin' })
    expect(entries.at(-2)).toMatchObject({ level: 'warn', text: 'warn-final', source: 'plugin' })
    expect(entries.at(-1)).toMatchObject({ level: 'error', text: 'err-final', source: 'plugin' })

    // Another plugin's buffer is completely isolated.
    expect(client.logs('other')).toEqual([])

    client.clearLogs('noisy')
    expect(client.logs('noisy')).toEqual([])
  })

  it('redacts plugin secrets, bearer tokens, API keys, and URL passwords before buffering', async () => {
    const pluginSecret = 's3-super-secret-key-987654'
    const redactor = createRedactor({
      home: '/Users/alice',
      platform: 'darwin',
      secrets: () => [pluginSecret],
    })
    const { client, add } = setup({}, { redact: (_id, text) => redactor(text) })
    add(
      'leaky',
      `exports.emit = () => {
        console.info('key=' + '${pluginSecret}')
        console.warn('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig12345678')
        console.error('https://bob:topsecretpass@s3.example.com/bucket api_key=sk-ant-api03-abcdef1234567890 /Users/alice/work')
        return 'done'
      }`,
    )
    await client.activate('leaky', 'command:run')
    expect(await client.call('leaky', 'emit', [])).toBe('done')
    await wait(20)

    const joined = client
      .logs('leaky')
      .map((entry) => entry.text)
      .join('\n')
    expect(joined).not.toContain(pluginSecret)
    expect(joined).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(joined).not.toContain('topsecretpass')
    expect(joined).not.toContain('sk-ant-api03-abcdef1234567890')
    expect(joined).not.toContain('/Users/alice')
    expect(joined).toContain(REDACTED)
    expect(joined).toContain('~/work')
  })

  it('masks in the plugin host’s own log the secrets a script was given', async () => {
    const key = 'entered-by-the-user-0123'
    const secret = 'Zq3v'.repeat(8)
    const { client, add, logs } = setup({
      'settings.secret': { permission: null, run: () => key },
      'network.listen': {
        permission: null,
        run: () => ({
          handle: 'h1',
          name: 'Hook',
          port: 4100,
          url: `http://127.0.0.1:4100/${secret}`,
        }),
      },
    })
    add(
      'talker',
      `exports.talk = async () => {
        console.log('key', await kettu.call('settings.secret', 'key'))
        const { url } = await kettu.call('network.listen', { name: 'Hook' })
        console.log('listening on ' + url)
      }`,
    )
    await client.activate('talker', 'command:run')
    await client.call('talker', 'talk', [])
    const written = redactLogText(logs.join('\n'))
    expect(written).toContain(`key ${REDACTED}`)
    expect(written).toContain(`listening on http://127.0.0.1:4100/${REDACTED}`)
    expect(written).not.toContain(key)
  })

  it('records crash and circuit breaker disable events and retains them across host idle stop', async () => {
    const { client, add } = setup()
    add('spin', 'exports.hang = () => { while (true) {} }')
    for (let i = 0; i < 3; i++) {
      await client.activate('spin', 'command:run')
      expect(await code(client.call('spin', 'hang', []))).toBe('crashed')
    }
    await wait(120)

    const entries = client.logs('spin')
    expect(
      entries.some(
        (entry) => entry.level === 'error' && /disabled after 3 crashes/i.test(entry.text),
      ),
    ).toBe(true)

    await client.enable('spin')
    expect(client.logs('spin').some((entry) => /re-enabled/i.test(entry.text))).toBe(true)
  })

  it('round-trips a 2 MiB ciphertext sync item via network.fetch for syncBackend plugins while keeping non-sync plugins capped (#7682)', async () => {
    const stored = new Map<string, string>()
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const url = req.url ?? '/'
        if (req.method === 'PUT') {
          stored.set(url, Buffer.concat(chunks).toString('utf8'))
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{"ok":true}')
          return
        }
        if (url === '/over-default') {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end('R'.repeat(FETCH_RESPONSE_BYTES + 1))
          return
        }
        const body = stored.get(url)
        if (body === undefined) {
          res.writeHead(404)
          res.end('missing')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(body)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    const syncPluginId = 'p112233445566'
    const regularPluginId = 'paabbccddeeff'
    const { deps } = apiDeps()
    const api = createPluginApi({
      ...deps,
      customOrigins: () => [origin],
      customTransport: createCustomHttpTransport(),
    })
    const { client, add } = setup(api, {
      limits: { callMs: 2_000, answerMs: 10_000, memoryBytes: 64 * 1024 * 1024 },
    })

    try {
      add(
        syncPluginId,
        `
          let nextRevision = 1
          kettu.on('sync.putItem', async (req) => {
            const revision = nextRevision++
            const etag = '"rev-' + revision + '"'
            const updatedAt = 1700000000000 + revision
            const record = {
              domain: req.domain,
              itemId: req.itemId,
              revision,
              etag,
              schemaVersion: req.schemaVersion,
              sizeBytes: Math.floor((req.ciphertextBase64.length * 3) / 4),
              deleted: false,
              tombstoneExpiresAt: null,
              deviceId: req.deviceId || null,
              updatedAt,
              ciphertextBase64: req.ciphertextBase64,
            }
            const res = await kettu.call(
              'network.fetch',
              '${origin}/vault/' + encodeURIComponent(req.domain + ':' + req.itemId),
              { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(record) },
            )
            if (res.status !== 200) throw new Error('PUT failed: ' + res.status)
            return { ok: true, revision, etag, sizeBytes: record.sizeBytes, updatedAt }
          })
          kettu.on('sync.getItem', async (req) => {
            const res = await kettu.call(
              'network.fetch',
              '${origin}/vault/' + encodeURIComponent(req.domain + ':' + req.itemId),
            )
            if (res.status === 404) return null
            if (res.status !== 200) throw new Error('GET failed: ' + res.status)
            return JSON.parse(res.body)
          })
        `,
        [syncBackendTrigger('webdav')],
        ['network.custom'],
      )
      add(
        regularPluginId,
        `
          exports.put = (size) =>
            kettu.call('network.fetch', '${origin}/regular', {
              method: 'PUT',
              body: 'x'.repeat(size),
            }).then(() => 'ok', (error) => error.message)
          exports.get = (path) =>
            kettu.call('network.fetch', '${origin}' + path)
              .then(() => 'ok', (error) => error.message)
        `,
        ['command:run'],
        ['network.custom'],
      )

      const dispatcher = new PluginSyncBackendDispatcher({
        client,
        syncBackendOf: (id) =>
          id === syncPluginId ? { id: 'webdav', title: { en: 'WebDAV' } } : null,
        log: () => {},
      })
      const backendId = pluginSyncBackendId(syncPluginId, 'webdav')
      const maxCiphertext = Buffer.alloc(
        Math.floor((PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes * 3) / 4),
        0x5a,
      ).toString('base64')
      expect(maxCiphertext.length).toBe(PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes)

      const putAnswer = await dispatcher.invoke({
        backendId,
        action: 'putItem',
        payload: {
          domain: 'skills',
          itemId: 'multi-file-skill',
          generation: 1,
          expectedEtag: null,
          schemaVersion: 1,
          ciphertextBase64: maxCiphertext,
          deviceId: 'dev-a',
        },
      })
      expect(putAnswer).toMatchObject({ ok: true, result: { ok: true, revision: 1 } })

      const getAnswer = await dispatcher.invoke({
        backendId,
        action: 'getItem',
        payload: { domain: 'skills', itemId: 'multi-file-skill' },
      })
      expect(getAnswer).toMatchObject({
        ok: true,
        result: {
          domain: 'skills',
          itemId: 'multi-file-skill',
          revision: 1,
          ciphertextBase64: maxCiphertext,
        },
      })

      // Non-sync plugins sharing the same host remain strictly capped at 256 KB / 1 MiB.
      await client.activate(regularPluginId, 'command:run')
      expect(await client.call(regularPluginId, 'put', [FETCH_REQUEST_BYTES + 1])).toContain(
        'larger than 256 KB',
      )
      expect(await client.call(regularPluginId, 'put', [PLUGIN_MESSAGE_LIMIT_CHARS + 1])).toContain(
        'The arguments are too large',
      )
      expect(await client.call(regularPluginId, 'get', ['/over-default'])).toContain(
        'larger than 256 KB',
      )
    } finally {
      client.stop()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('clears host load-failure backoff on plugin update (unregister/register) and enable()', async () => {
    let source = `throw new Error('broken v1')`
    let reads = 0
    const clock = { now: 1_000_000 }
    const service = createPluginService({
      engine,
      readScript: async (scriptPath) => {
        if (scriptPath === '/steady.js') return `exports.ok = () => 'steady'`
        reads++
        return source
      },
      log: () => {},
      now: () => clock.now,
      limits: { callMs: 100, answerMs: 1000 },
    })
    const client = new PluginHostClient({
      want: () => {},
      functions: {},
      log: () => {},
      timings: { startMs: 1000, idleStopMs: 5000, crashWindowMs: 5000 },
    })
    const [agentEnd, hostEnd] = pair()
    service.connect(hostEnd)
    const starting = client.start()
    client.attach(agentEnd)
    await starting

    try {
      const installed = new InstalledScripts(client, (_id, error) => {
        throw error
      })
      const steady = {
        id: 'steady',
        scriptPath: '/steady.js',
        activation: ['command:run'],
        revision: 'steady-1',
        permissions: [],
      }
      const targetV1 = {
        id: 'target',
        scriptPath: '/target.js',
        activation: ['command:run'],
        revision: 'v1',
        permissions: [],
      }
      await installed.sync([steady, targetV1])
      await client.activate('steady', 'command:run')

      await expect(client.activate('target', 'command:run')).rejects.toThrow('broken v1')
      expect(reads).toBe(1)
      // Still inside 5s backoff: rejected without re-reading script.
      await expect(client.activate('target', 'command:run')).rejects.toThrow('broken v1')
      expect(reads).toBe(1)

      // enable() clears load-failure backoff immediately.
      await client.enable('target')
      await expect(client.activate('target', 'command:run')).rejects.toThrow('broken v1')
      expect(reads).toBe(2)

      // Updating the plugin (same scriptPath, new revision) unregisters and clears backoff immediately.
      source = `exports.ok = () => 'fixed v2'`
      await installed.sync([steady, { ...targetV1, revision: 'v2' }])
      await client.activate('target', 'command:run')
      expect(reads).toBe(3)
      expect(await client.call('target', 'ok', [])).toBe('fixed v2')
    } finally {
      client.stop()
      service.stop()
    }
  })
})
