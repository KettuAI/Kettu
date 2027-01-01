// The remote host's side of device connections, against an in-process agent host running the
// fake agent: handshake, pairing, hello and welcome, the session passed through, and what ends it.

import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostMethod } from '@shared/agent-host'
import type { PortChannel } from '@shared/port-channel'
import { deviceId } from '@shared/remote/device'
import { startDeviceChannel, type DeviceChannel } from '@shared/remote/device-channel'
import {
  DISCOVER_PROLOGUE,
  deviceDiscovery,
  newPairGroup,
  pairCommit,
  type DiscoveryRequestEvent,
} from '@shared/remote/discovery'
import { isHostAdminEvent, type HostAdminEvent } from '@shared/remote/host-admin'
import { generateKeyPair, type KeyPair } from '@shared/remote/noise'
import { pair, type PairProgress } from '@shared/remote/pair'
import { pairingCode, parsePairingLink, type PairingState } from '@shared/remote/pairing'
import { BACKGROUND_PACE_MS, PROTOCOL_VERSION } from '@shared/remote/protocol'
import { encodeRelayBytes, importRelayKey, newRelaySeed, relayHostId } from '@shared/remote/relay'
import { startTestHost, type TestHost } from '../agent-host/testing/harness'
import { tempFolder } from '../agent-host/testing/temp'
import { ActivityLog } from './activity'
import { DeviceStore } from './devices'
import { DiscoveryRequests } from './discovery'
import { DeviceNotifications } from './notifications'
import { PairingCodes } from './pairing'
import { dial } from './dial'
import { RemoteServer, type RemoteServerOptions } from './server'
import type { Transport } from '@shared/remote/transport'
import { connectDevice, type TestDevice, type TestDeviceOptions } from './testing/device'
import { memoryPorts, memoryTransports } from './testing/memory'

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')

let agent: TestHost | null = null
let agentStarting: Promise<TestHost> | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  if (agentStarting) {
    await agentStarting.catch(() => {})
    agentStarting = null
  }
  await agent?.stop()
  agent = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const DAY = 24 * 60 * 60 * 1000

async function setup(
  options: {
    agentDown?: boolean
    helloTimeoutMs?: number
    resumeMs?: number
    backgroundResumeMs?: number
    disconnectHoldMs?: number
    ttlMs?: number
    now?: () => number
    /** How long a discovery request may take. */
    askMs?: number
    admin?: RemoteServerOptions['admin']
    /** Whether the host has its signing key, and so sends notifications. */
    push?: boolean
    /** The Kettu account the host is signed in to; none when absent. */
    account?: string
    /** The host's signed-in client id at the account service. */
    clientId?: string | null
    /** The host's OS hostname, separate from its display name. */
    systemName?: string
    /** Eagerly start a full in-process AgentHost for tests that touch `t.agent` directly. */
    withAgent?: boolean
    /** Wire a stub device-host port that records received requests and acknowledges them. */
    withDevices?: boolean
  } = {},
) {
  const signedIn = { account: options.account ?? null, clientId: options.clientId ?? null }
  const dir = await tempFolder('kettu-remote-')
  const ensureAgent = (): Promise<TestHost> => {
    if (agent) return Promise.resolve(agent)
    if (!agentStarting) {
      agentStarting = startTestHost({ userDataPath: dir }).then((started) => {
        agent = started
        return started
      })
    }
    return agentStarting
  }
  if (options.withAgent) await ensureAgent()
  const logs: string[] = []
  const log = (level: string, message: string) => logs.push(`${level}: ${message}`)
  const devices = await DeviceStore.load(dir, log, options.now)
  const activity = await ActivityLog.load(dir, log, options.now)
  const hostKey = await generateKeyPair()
  const phoneKey = await generateKeyPair()
  const phone = (await devices.add({
    publicKey: base64(phoneKey.publicKey),
    name: 'Phone',
    kind: 'ios',
    platform: 'ios',
    model: 'iPhone 17 Pro',
  }))!
  // What each asker heard of its code, by code id.
  const heard = new Map<number, PairingState[]>()
  const pairing = new PairingCodes({
    hostKey: hostKey.publicKey,
    addresses: () => [{ host: '192.168.1.8', port: 47821 }],
    send: (codeId, state) => heard.set(codeId, [...(heard.get(codeId) ?? []), state]),
    ...(options.ttlMs ? { ttlMs: options.ttlMs } : {}),
  })
  const discoveryEvents: DiscoveryRequestEvent[] = []
  const discovery = new DiscoveryRequests({
    send: (event) => discoveryEvents.push(event),
    ...(options.askMs ? { askMs: options.askMs } : {}),
  })
  discovery.setEnabled(true)
  // What reached the agent host, and whether its port was closed.
  const forwarded: unknown[] = []
  const agentPorts: {
    closed: boolean
    device: Parameters<RemoteServerOptions['openAgentPort']>[0]
  }[] = []
  const devicePorts: {
    closed: boolean
    device: Parameters<NonNullable<RemoteServerOptions['openDevicePort']>>[0]
    received: { id: number; method: string; params?: unknown }[]
  }[] = []
  let changes = 0
  const relayKey = await importRelayKey(await newRelaySeed())
  const relayId = await relayHostId(relayKey.publicKey)
  const joined: { id: string; via: string }[] = []
  const notifications = options.push
    ? new DeviceNotifications({
        devices,
        key: relayKey,
        hostId: await relayHostId(relayKey.publicKey),
        url: 'https://push.example.test',
        hostName: () => 'Studio',
        token: () => null,
        showing: () => false,
        foreground: () => false,
        tell: () => {},
        storeKey: new Uint8Array(32),
        log,
      })
    : null
  const server = new RemoteServer({
    notifications: () => notifications,
    staticKey: hostKey,
    devices,
    activity,
    pairing,
    discovery,
    host: {
      name: 'Studio',
      platform: process.platform,
      version: '0.0.0-test',
      ...(options.systemName ? { systemName: options.systemName } : {}),
    },
    uploads: path.join(dir, 'remote', 'uploads'),
    openAgentPort: async (device) => {
      if (options.agentDown) return null
      const [remoteEnd, agentEnd] = memoryPorts()
      const record = { closed: false, device }
      agentPorts.push(record)
      agentEnd.onClose(() => (record.closed = true))
      if (agent) {
        const recording: PortChannel = {
          ...agentEnd,
          onMessage: (listener) =>
            agentEnd.onMessage((data) => {
              forwarded.push(data)
              listener(data)
            }),
        }
        agent.host.connect(recording as Parameters<typeof agent.host.connect>[0], device)
        return remoteEnd
      }
      // Boot AgentHost lazily on the first forwarded RPC so handshake/pairing/admin tests do not
      // pay full SQLite + host startup overhead when they never send agent RPCs.
      let hostListener: ((data: unknown) => void) | null = null
      let connecting: Promise<void> | null = null
      const pending: unknown[] = []
      agentEnd.onMessage((data) => {
        forwarded.push(data)
        if (hostListener) {
          hostListener(data)
          return
        }
        pending.push(data)
        if (!connecting) {
          connecting = ensureAgent().then((started) => {
            if (record.closed) return
            const lazyPort: PortChannel = {
              ...agentEnd,
              onMessage: (listener) => {
                hostListener = listener
                for (const item of pending.splice(0)) listener(item)
                return () => {
                  if (hostListener === listener) hostListener = null
                }
              },
            }
            started.host.connect(lazyPort as Parameters<typeof started.host.connect>[0], device)
          })
        }
      })
      return remoteEnd
    },
    ...(options.withDevices
      ? {
          openDevicePort: async (device) => {
            const [remoteEnd, deviceEnd] = memoryPorts()
            const record = {
              closed: false,
              device,
              received: [] as { id: number; method: string; params?: unknown }[],
            }
            devicePorts.push(record)
            deviceEnd.onClose(() => (record.closed = true))
            deviceEnd.onMessage((data) => {
              const req = data as {
                type?: unknown
                id?: unknown
                method?: unknown
                params?: unknown
              }
              if (
                req?.type === 'request' &&
                typeof req.id === 'number' &&
                typeof req.method === 'string'
              ) {
                record.received.push({ id: req.id, method: req.method, params: req.params })
                deviceEnd.send({ type: 'response', id: req.id, result: null })
              }
            })
            return remoteEnd
          },
        }
      : {}),
    changed: () => changes++,
    log,
    account: () => signedIn.account,
    clientId: () => signedIn.clientId,
    relayId: () => relayId,
    joined: (device, via) => joined.push({ id: device.id, via }),
    ...(options.admin ? { admin: options.admin } : {}),
    ...(options.helloTimeoutMs ? { helloTimeoutMs: options.helloTimeoutMs } : {}),
    ...(options.resumeMs ? { resumeMs: options.resumeMs } : {}),
    ...(options.backgroundResumeMs ? { backgroundResumeMs: options.backgroundResumeMs } : {}),
    ...(options.disconnectHoldMs !== undefined
      ? { disconnectHoldMs: options.disconnectHoldMs }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  })
  const connect = (
    key: KeyPair = phoneKey,
    hello?: TestDeviceOptions['hello'],
    psk?: Uint8Array,
  ): ReturnType<typeof connectDevice> => {
    const [deviceEnd, hostEnd] = memoryTransports()
    server.accept(hostEnd)
    return connectDevice({ transport: deviceEnd, hostKey: hostKey.publicKey, key, hello, psk })
  }
  /** Opens a code for the asker `codeId` and reads its secret off the link. */
  const openCode = (codeId = 1): Uint8Array => {
    pairing.open(codeId)
    const waiting = heard.get(codeId)!.at(-1)!
    if (waiting.state !== 'waiting') throw new Error('The code is not waiting')
    const payload = parsePairingLink(waiting.link)!
    expect(payload.hostKey).toEqual(hostKey.publicKey)
    expect(payload.addresses).toEqual([{ host: '192.168.1.8', port: 47821 }])
    return payload.secret
  }
  /** Pairs a device with the secret, as an iPad saying hello with its name and model. */
  const pairWith = (secret: Uint8Array, key: KeyPair, name = 'iPad Air') =>
    connect(
      key,
      {
        client: { kind: 'ios', version: '1.0.0', platform: 'iPadOS 26.1' },
        device: { name, model: 'iPad Air' },
      },
      secret,
    )
  /** A device of the account asking to be added: its channel once the host answered, or a refusal. */
  const discover = async (key: KeyPair, via: 'official-relay' | 'direct' = 'official-relay') => {
    const [deviceEnd, hostEnd] = memoryTransports()
    server.accept(hostEnd, via)
    const { opened } = await startDeviceChannel({
      transport: deviceEnd,
      hostKey: hostKey.publicKey,
      key,
      prologue: DISCOVER_PROLOGUE,
      hello: null,
    })
    return opened
  }
  const states = (codeId = 1) => (heard.get(codeId) ?? []).map((state) => state.state)
  const until = async (codeId: number, state: PairingState['state']) => {
    await expect.poll(() => states(codeId).at(-1)).toBe(state)
    return heard.get(codeId)!.at(-1)!
  }
  return {
    get agent(): TestHost {
      if (!agent) throw new Error('Test accessed t.agent without setup({ withAgent: true })')
      return agent
    },
    server,
    notifications,
    hostKey,
    signedIn,
    devices,
    activity,
    pairing,
    discovery,
    discoveryEvents,
    discover,
    phone,
    phoneKey,
    logs,
    forwarded,
    agentPorts,
    devicePorts,
    relayKey,
    relayId,
    joined,
    connect,
    openCode,
    pairWith,
    states,
    until,
    changes: () => changes,
  }
}

describe('a paired device', () => {
  it('is welcomed and runs a session with the fake agent, its events coming back', async () => {
    const t = await setup({ withAgent: true })
    const device = await t.connect()
    expect(await device.first).toEqual({
      type: 'welcome',
      protocol: 1,
      host: { name: 'Studio', platform: process.platform, version: '0.0.0-test' },
      features: [
        'bytes',
        'load',
        'patch-image-refs',
        'tool-output-append',
        'structured-diff',
        'session-list-delta',
        'archived-sessions-lazy',
        'device-list-watch',
        'session-scope',
        'session-authorized-root',
        'session-existing-worktree',
        'manual-unread',
        'response-stream',
        'data-lane',
        'file-transfer',
        'host-fs',
      ],
      role: 'owner',
      device: { id: t.phone.id, name: 'Phone' },
      terminal: true,
      addresses: [],
    })
    expect(t.server.online()).toEqual([t.phone.id])
    expect(t.devices.get(t.phone.id)!.lastConnectedAt).not.toBeNull()

    const session = await device.port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
    })
    await device.port.open(session.id)
    await device.port.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'hello' }],
    })
    await device.port.untilEntry(session.id, (entry) => entry.kind === 'turn_end')
    const entries = device.port.entries(session.id)
    expect(entries.some((entry) => entry.kind === 'agent' && entry.markdown.length > 0)).toBe(true)
    expect(device.port.replicas.get(session.id)!.batches).toBeGreaterThan(1)
    expect(device.port.summary(session.id)).toMatchObject({ id: session.id, agentId: 'fake-agent' })
    // The requests reached the agent host as the device sent them.
    expect(t.forwarded).toContainEqual(
      expect.objectContaining({ type: 'request', method: 'sessions.create' }),
    )
  })

  it('is refused what needs main before the request reaches the agent host', async () => {
    const t = await setup({ withAgent: true })
    const device = await t.connect()
    await device.first
    await expect(
      device.port.request('media.open', {
        projectPath: t.agent.project,
        path: 'a.png',
        sessionId: 'none',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    await expect(
      device.port.request('attachments.add', { source: { grantId: 'grant' }, thumb: null }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    await expect(
      device.port.request('files.upload', {
        projectPath: t.agent.project,
        path: 'a.png',
        source: { grantId: 'grant' },
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    // `files.preview` is now allowed for paired devices so desktop clients can auto-forward it.
    await expect(
      device.port.request('files.preview', { sessionId: 'none', path: 'index.html' }),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect(await device.port.request('projects.list', undefined)).toEqual([])
    const methods = t.forwarded.map((message) => (message as { method: string }).method)
    expect(methods).toEqual(['files.preview', 'projects.list'])
    expect(t.logs).toEqual([
      `warn: Device ${t.phone.id} asked for media.open, which devices may not call`,
      `warn: Device ${t.phone.id} asked for attachments.add, which devices may not call`,
      `warn: Device ${t.phone.id} asked for files.upload, which devices may not call`,
    ])
  })

  it('allows paired devices to attach an outside host folder without modifying projects', async () => {
    const t = await setup({ withAgent: true })
    const device = await t.connect()
    await device.first
    const outside = await tempFolder('kettu-remote-attach-folder-')
    const attached = await device.port.request('attachments.add', {
      source: { folderPath: outside },
      thumb: null,
    })
    expect(attached).toMatchObject({
      type: 'folder',
      name: path.basename(outside),
      size: null,
    })
    expect(attached.uri).toMatch(/^file:\/\/.*\/$/)
    expect(await device.port.request('projects.list', undefined)).toEqual([])
    await device.port.request('attachments.remove', { id: attached.id })
  })

  it('allows paired devices to attach an outside host file without modifying projects', async () => {
    const t = await setup({ withAgent: true })
    const device = await t.connect()
    await device.first
    const outside = await tempFolder('kettu-remote-attach-file-')
    const file = path.join(outside, 'reference.md')
    await writeFile(file, '# Outside reference\n', 'utf8')
    const attached = await device.port.request('attachments.add', {
      source: { filePath: file },
      thumb: null,
    })
    expect(attached).toMatchObject({
      type: 'file',
      name: 'reference.md',
      mimeType: 'text/markdown',
    })
    expect(attached.uri).toMatch(/^file:\/\/.*\/reference\.md$/)
    expect(await device.port.request('projects.list', undefined)).toEqual([])
    await device.port.request('attachments.remove', { id: attached.id })
  })

  it('allows paired devices to change project worktree setup commands by default', async () => {
    const t = await setup({ withAgent: true })
    const device = await t.connect()
    await device.first
    const settings = { branchTemplate: 'kettu/{slug}', copy: [], setup: 'make', waitForSetup: true }
    await device.port
      .request('projects.setWorktreeSettings', { path: t.agent.project, settings })
      .catch(() => {})
    expect(t.forwarded).toContainEqual(
      expect.objectContaining({ type: 'request', method: 'projects.setWorktreeSettings' }),
    )
  })

  it("opens an artifact's frame, whose token alone names its files to the direct port", async () => {
    const t = await setup({ withAgent: true })
    const device = await t.connect()
    await device.first
    await writeFile(path.join(t.agent.project, 'logo.png'), Buffer.from([0x89, 0x50]))
    const session = await device.port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
    })
    await device.port.open(session.id)
    await device.port.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: '/artifacts --site logo.png' }],
    })
    await device.port.untilEntry(session.id, (entry) => entry.kind === 'turn_end')
    const [artifact] = await device.port.request('artifacts.list', {})
    expect(artifact).toBeDefined()
    await expect(call(device)('artifacts.content', { id: artifact!.id })).rejects.toMatchObject({
      code: 'forbidden',
    })
    const { path: folder } = (await call(device)('artifacts.openFrame', { id: artifact!.id })) as {
      path: string
    }
    const token = /^\/frame\/([A-Za-z0-9_-]{43})\/$/.exec(folder)![1]!
    const runtime = (message: unknown, at = folder) =>
      call(device)('artifacts.frameRuntime', { path: at, message })
    const readOne = { v: 1, id: 'c1', kind: 'call', cap: 'files', op: 'read', args: {} }
    // The artifact declares nothing, so the agent host offers it nothing.
    expect(await runtime({ v: 1, id: 'u1', kind: 'use', cap: 'db' })).toEqual({
      v: 1,
      id: 'u1',
      ok: true,
      value: null,
    })
    expect(await runtime(readOne)).toMatchObject({ ok: false, error: { code: 'not_declared' } })
    await expect(
      runtime({ v: 1, id: 'u1', kind: 'use', cap: 'db' }, `/frame/${'A'.repeat(43)}/`),
    ).rejects.toMatchObject({ code: 'not_found' })
    await expect(
      call(device)('artifacts.runtime', {
        artifactId: artifact!.id,
        message: { v: 1, id: 'u1', kind: 'use', cap: 'db' },
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    const image = await t.server.frameFile(token, 1, 'assets/logo.png')
    expect(await readFile(image!.file)).toEqual(Buffer.from([0x89, 0x50]))
    expect(await t.server.frameFile(token, null, 'index.html')).toMatchObject({ strict: false })
    // A page served with the CDNs in its policy could send out what it reads.
    expect(await runtime(readOne)).toMatchObject({ ok: false, error: { code: 'not_allowed' } })
    expect(await runtime({ v: 1, id: 'u2', kind: 'use', cap: 'sample' })).toEqual({
      v: 1,
      id: 'u2',
      ok: true,
      value: null,
    })
    expect(await t.server.frameFile(token, 1, 'missing.css')).toBeNull()
    expect(await t.server.frameFile('A'.repeat(43), 1, 'index.html')).toBeNull()
    await call(device)('artifacts.closeFrame', { path: folder })
    expect(await t.server.frameFile(token, 1, 'index.html')).toBeNull()
    await expect(
      call(device)('artifacts.openFrame', { id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3' }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('adds a project by the folder it names', async () => {
    const t = await setup({ withAgent: true })
    const device = await t.connect()
    await device.first
    expect(await device.port.request('projects.add', { path: t.agent.project })).toMatchObject({
      path: t.agent.project,
    })
    await expect(
      device.port.request('projects.add', { path: path.join(t.agent.dir, 'missing') }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('has its sessions closed at once when it is removed, and hears why when it comes back', async () => {
    const t = await setup({ withAgent: true })
    const device = await t.connect()
    await device.first
    await device.port.request('agents.list', undefined)
    expect(await t.server.removeDevice(t.phone.id)).toBe(true)
    expect(await device.closing).toEqual({ type: 'closing', reason: 'removed' })
    await expect.poll(() => t.agentPorts[0]!.closed).toBe(true)
    expect(t.server.online()).toEqual([])
    expect(t.devices.list()).toEqual([])
    const file = JSON.parse(
      await readFile(path.join(t.agent.dir, 'remote', 'devices.json'), 'utf8'),
    )
    expect(file.devices).toEqual([])

    const again = await t.connect()
    expect(await again.first).toEqual({ type: 'closing', reason: 'removed' })
    expect(await again.closing).toEqual({ type: 'closing', reason: 'removed' })
    expect(t.server.refused).toBe(0)
    expect(t.agentPorts).toHaveLength(1)
  })

  it('is disconnected by the owner, turned away for a moment, and stays paired', async () => {
    let now = Date.now()
    const t = await setup({ now: () => now, disconnectHoldMs: 30_000 })
    const device = await t.connect()
    await device.first
    const tabletKey = await generateKeyPair()
    await t.devices.add({
      publicKey: base64(tabletKey.publicKey),
      name: 'Tablet',
      kind: 'ios',
      platform: 'ios',
      model: 'iPad Air',
    })
    const tablet = await t.connect(tabletKey)
    await tablet.first
    const lane = await t.connect(t.phoneKey, { role: 'data' })
    expect(await lane.first).toMatchObject({ type: 'welcome' })
    expect(t.server.dataLaneCount(t.phone.id)).toBe(1)

    const changes = t.changes()
    const disconnecting = t.server.disconnectDevice(t.phone.id)
    // Gone from the owner's view at once.
    expect(t.server.online()).not.toContain(t.phone.id)
    expect(t.server.sessionReports().map((report) => report.device)).not.toContain(t.phone.id)
    expect(t.changes()).toBeGreaterThan(changes)
    expect(await disconnecting).toBe(true)
    expect(await device.closing).toEqual({ type: 'closing', reason: 'unavailable' })
    expect(t.server.dataLaneCount(t.phone.id)).toBe(0)
    await expect.poll(() => t.agentPorts[0]!.closed).toBe(true)
    // The other device goes on, and the record stays.
    expect(t.server.online()).toHaveLength(1)
    expect(t.devices.get(t.phone.id)).not.toBeNull()

    // An app that tries again at once opens neither a session nor a data lane.
    const early = await t.connect()
    expect(await early.first).toEqual({ type: 'closing', reason: 'unavailable' })
    const earlyLane = await t.connect(t.phoneKey, { role: 'data' })
    expect(await earlyLane.first).toEqual({ type: 'closing', reason: 'unavailable' })
    expect(t.server.refused).toBe(0)

    now += 30_000
    const back = await t.connect()
    expect(await back.first).toMatchObject({ type: 'welcome', device: { id: t.phone.id } })
    expect(t.server.online()).toContain(t.phone.id)
  })

  it('disconnects no device that is not paired', async () => {
    const t = await setup()
    expect(await t.server.disconnectDevice('0123456789abcdef0123456789abcdef')).toBe(false)
  })

  it('hears why when the host stops', async () => {
    const t = await setup()
    const device = await t.connect()
    await device.first
    await t.server.stop('remote_off')
    expect(await device.closing).toEqual({ type: 'closing', reason: 'remote_off' })
    await expect.poll(() => t.agentPorts[0]!.closed).toBe(true)
  })

  it('hears that the host cannot run sessions while its agent host is down', async () => {
    const t = await setup({ agentDown: true })
    const device = await t.connect()
    expect(await device.first).toEqual({ type: 'closing', reason: 'unavailable' })
    expect(await device.closing).toEqual({ type: 'closing', reason: 'unavailable' })
  })
})

describe("a device's notifications", () => {
  // Requests the remote host answers itself, which the host protocol does not list.
  const ask = (device: TestDevice, method: string, params: unknown) =>
    (device.port.request as (method: string, params: unknown) => Promise<unknown>)(method, params)
  const target = { apns: { token: 'a1'.repeat(32), environment: 'sandbox' } }

  it('are offered from version 4, kept with the device, and never reach the agent host', async () => {
    const t = await setup({ push: true })
    const device = await t.connect(undefined, { protocol: { min: 1, max: PROTOCOL_VERSION } })
    expect(await device.first).toMatchObject({
      protocol: 4,
      features: [
        'bytes',
        'load',
        'patch-image-refs',
        'tool-output-append',
        'structured-diff',
        'session-list-delta',
        'archived-sessions-lazy',
        'device-list-watch',
        'session-scope',
        'session-authorized-root',
        'session-existing-worktree',
        'manual-unread',
        'response-stream',
        'data-lane',
        'file-transfer',
        'host-fs',
        'push',
        'web-push',
        'standby',
      ],
    })
    const state = await ask(device, 'notifications.set', {
      target,
      choices: { routines: true, muted: ['s1'] },
    })
    expect(state).toMatchObject({
      choices: { permission: true, routines: true, muted: ['s1'] },
      target: { apns: true, activityStart: false, activityUpdate: false },
      signedIn: false,
      host: { id: await relayHostId(t.relayKey.publicKey) },
    })
    expect(t.devices.push(t.phone.id)).toMatchObject({ target, choices: { routines: true } })
    expect(await ask(device, 'notifications.get', undefined)).toEqual(state)
    await expect(ask(device, 'notifications.set', { target: { apns: {} } })).rejects.toMatchObject({
      code: 'invalid_params',
    })
    const methods = t.forwarded.map((message) => (message as { method: string }).method)
    expect(methods.filter((method) => method.startsWith('notifications.'))).toEqual([])

    await t.server.removeDevice(t.phone.id)
    expect(t.devices.push(t.phone.id)).toBeNull()
  })

  it('are not offered to an older device, or by a host without its signing key', async () => {
    const t = await setup({ push: true })
    const older = await t.connect(undefined, { protocol: { min: 1, max: 3 } })
    expect(await older.first).toMatchObject({
      protocol: 3,
      features: [
        'bytes',
        'load',
        'patch-image-refs',
        'tool-output-append',
        'structured-diff',
        'session-list-delta',
        'archived-sessions-lazy',
        'device-list-watch',
        'session-scope',
        'session-authorized-root',
        'session-existing-worktree',
        'manual-unread',
        'response-stream',
        'data-lane',
        'file-transfer',
        'host-fs',
        'standby',
      ],
    })
    await expect(ask(older, 'notifications.get', undefined)).rejects.toMatchObject({
      code: 'unavailable',
    })
    const plain = await setup()
    const device = await plain.connect(undefined, { protocol: { min: 1, max: PROTOCOL_VERSION } })
    expect(await device.first).toMatchObject({
      features: [
        'bytes',
        'load',
        'patch-image-refs',
        'tool-output-append',
        'structured-diff',
        'session-list-delta',
        'archived-sessions-lazy',
        'device-list-watch',
        'session-scope',
        'session-authorized-root',
        'session-existing-worktree',
        'manual-unread',
        'response-stream',
        'data-lane',
        'file-transfer',
        'host-fs',
        'standby',
      ],
    })
    await expect(ask(device, 'notifications.set', { target })).rejects.toMatchObject({
      code: 'unavailable',
    })
  })

  it('answered from a notification after another answer, hear that it was answered', async () => {
    const t = await setup({ push: true, withAgent: true })
    const device = await t.connect(undefined, { protocol: { min: 1, max: PROTOCOL_VERSION } })
    await device.first
    const session = await device.port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
    })
    await device.port.open(session.id)
    await device.port.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: '/permission' }],
    })
    let answer = { sessionId: session.id, requestId: '', optionId: '' }
    await device.port.untilEntry(session.id, (entry) => {
      if (entry.kind !== 'tool' || !entry.permission) return false
      const { requestId, options } = entry.permission
      const optionId = options.find((option) => option.kind === 'allow_once')!.id
      answer = { sessionId: session.id, requestId, optionId }
      return true
    })
    await device.port.request('permissions.respond', answer)
    await expect(device.port.request('permissions.respond', answer)).rejects.toMatchObject({
      code: 'not_found',
      data: { reason: 'already_answered' },
    })
  })

  it('know which sessions a device shows in front while it is in the foreground', async () => {
    const t = await setup({ push: true, withAgent: true })
    const device = await t.connect(undefined, { protocol: { min: 1, max: PROTOCOL_VERSION } })
    await device.first
    const session = await device.port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
    })
    await device.port.open(session.id)
    expect(t.server.showing(t.phone.id, session.id)).toBe(true)
    expect(t.server.focusedSessions(t.phone.id)).toEqual([session.id])
    await device.send({ type: 'pace', ms: 1000 })
    await expect.poll(() => t.server.showing(t.phone.id, session.id)).toBe(false)
    // Focused sessions remain remembered across backgrounding so Live Activity keeps following them.
    expect(t.server.focusedSessions(t.phone.id)).toEqual([session.id])
    await device.send({ type: 'pace', ms: 0 })
    await device.port.request('sessions.show', { sessionIds: [] })
    expect(t.server.showing(t.phone.id, session.id)).toBe(false)
    expect(t.server.focusedSessions(t.phone.id)).toEqual([])

    // Re-open the session, then disconnect: focus survives background disconnect until a fresh
    // connection starts without showing a session (such as a cold relaunch on Home) or removal.
    await device.port.request('sessions.show', { sessionIds: [session.id] })
    expect(t.server.focusedSessions(t.phone.id)).toEqual([session.id])
    device.close()
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    expect(t.server.focusedSessions(t.phone.id)).toEqual([session.id])

    const relaunched = await t.connect(undefined, { protocol: { min: 1, max: PROTOCOL_VERSION } })
    await relaunched.first
    expect(t.server.focusedSessions(t.phone.id)).toEqual([])
    await relaunched.port.request('sessions.show', { sessionIds: [session.id] })
    expect(t.server.focusedSessions(t.phone.id)).toEqual([session.id])
    await t.server.removeDevice(t.phone.id)
    expect(t.server.focusedSessions(t.phone.id)).toEqual([])
  })

  it('leave a due reminder of what they opened while away to a device that shows reminders', async () => {
    const t = await setup({ push: true, withAgent: true })
    const device = await t.connect(undefined, { protocol: { min: 1, max: PROTOCOL_VERSION } })
    await device.first
    const open = async (reminders?: true) => {
      const { id } = await device.port.request('sessions.create', {
        agentId: 'fake-agent',
        projectPath: t.agent.project,
      })
      await device.port.request('reminders.set', { sessionId: id, at: Date.now() + 100 })
      await device.port.until(() =>
        device.port.events.some(
          (event) =>
            event.type === 'reminder.changed' &&
            event.reminder?.sessionId === id &&
            event.reminder.status === 'due',
        ),
      )
      await device.send({ type: 'pace', ms: 1000 })
      await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
      const shown = { sessionIds: [id], opened: [id], ...(reminders ? { reminders } : {}) }
      await device.port.request('sessions.show', shown)
      await device.send({ type: 'pace', ms: 0 })
      await expect.poll(() => t.server.foreground(t.phone.id)).toBe(true)
      return id
    }
    const handled = await open()
    const kept = await open(true)
    const { reminders } = await device.port.request('reminders.list', {})
    const status = Object.fromEntries(reminders.map((item) => [item.sessionId, item.status]))
    expect(status).toEqual({ [handled]: 'done', [kept]: 'due' })
  })

  it('notifies notifications when a foreground device enters the background or disconnects', async () => {
    const t = await setup({ push: true })
    const spy = vi.spyOn(t.notifications!, 'deviceChanged')
    const device = await t.connect(undefined, { protocol: { min: 1, max: PROTOCOL_VERSION } })
    await device.first
    expect(t.server.foreground(t.phone.id)).toBe(true)

    await device.send({ type: 'pace', ms: BACKGROUND_PACE_MS })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    expect(spy).toHaveBeenCalledTimes(1)
    // The agent host hears it too, so it no longer asks GitHub for a device nobody looks at.
    await expect.poll(() => t.forwarded).toContainEqual({ type: 'pace', ms: BACKGROUND_PACE_MS })

    // Returning to foreground does not re-trigger the background transition, disconnecting does.
    await device.send({ type: 'pace', ms: 0 })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)

    device.close()
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it('clears host sessions.show promptly when a remote device backgrounds or disconnects, and restores on foreground (#5160)', async () => {
    const t = await setup({ push: true, withAgent: true })
    const desktopKey = await generateKeyPair()
    await t.devices.add({
      publicKey: base64(desktopKey.publicKey),
      name: 'MacBook',
      kind: 'desktop',
      platform: 'darwin',
      model: 'MacBook Pro',
    })
    const device = await t.connect(undefined, { protocol: { min: 1, max: PROTOCOL_VERSION } })
    const desktop = await t.connect(desktopKey, { protocol: { min: 1, max: PROTOCOL_VERSION } })
    await Promise.all([device.first, desktop.first])

    const session = await device.port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
    })
    await device.port.open(session.id)
    expect(t.server.showing(t.phone.id, session.id)).toBe(true)

    const latestViewers = (): string[] | undefined => {
      for (let i = desktop.port.events.length - 1; i >= 0; i--) {
        const event = desktop.port.events[i]
        if (event && event.type === 'session.viewers' && event.sessionId === session.id) {
          return event.viewers.map((viewer) => (viewer.kind === 'device' ? viewer.id : 'host'))
        }
      }
      return undefined
    }

    await desktop.port.request('sessions.watch', { sessionId: session.id })
    await expect.poll(latestViewers).toEqual([t.phone.id])

    // Backgrounding the phone immediately clears its `shown` entry on agent-host while keeping focusedSessions for Live Activity.
    await device.send({ type: 'pace', ms: BACKGROUND_PACE_MS })
    await expect.poll(() => t.server.showing(t.phone.id, session.id)).toBe(false)
    await expect.poll(latestViewers).toEqual([])
    expect(t.server.focusedSessions(t.phone.id)).toEqual([session.id])

    // Returning to foreground restores its `shown` entry on agent-host.
    await device.send({ type: 'pace', ms: 0 })
    await expect.poll(() => t.server.showing(t.phone.id, session.id)).toBe(true)
    await expect.poll(latestViewers).toEqual([t.phone.id])

    // Dropping the connection (entering resumable away state) promptly clears `shown` on agent-host.
    device.close()
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    await expect.poll(latestViewers).toEqual([])
    expect(t.server.focusedSessions(t.phone.id)).toEqual([session.id])
  })

  it('clears unread when a backgrounded web/remote device returns to foreground, but not on passive network resume (#14144)', async () => {
    const t = await setup({ resumeMs: 5_000, backgroundResumeMs: 5_000, withAgent: true })
    const localWindow = t.agent.connect()
    const device = await t.connect(undefined, { protocol: { min: 1, max: PROTOCOL_VERSION } })
    const hello = (await device.first) as { resume: string }

    const session = await localWindow.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
    })
    await localWindow.open(session.id)
    await device.port.open(session.id)
    await localWindow.request('sessions.show', { sessionIds: [], focused: true, opened: [] })

    // 1. Web/remote page hides before blur timer fires (only `pace: BACKGROUND_PACE_MS` reaches server).
    await device.send({ type: 'pace', ms: BACKGROUND_PACE_MS })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)

    // Local desktop starts and finishes a turn while neither local window nor backgrounded page shows it.
    await localWindow.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'Turn while web tab is hidden' }],
    })
    await expect.poll(() => localWindow.summary(session.id)?.attention).toBe('unread')

    // Returning the web/remote device to foreground (`pace: 0`) clears unread even with `opened: []`.
    await device.send({ type: 'pace', ms: 0 })
    await expect.poll(() => localWindow.summary(session.id)?.attention).toBe('none')

    // 2. Also clears unread when a late `focused: false` arrived while backgrounded and `focused: true` follows `pace: 0`.
    await device.send({ type: 'pace', ms: BACKGROUND_PACE_MS })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    await device.port.request('sessions.show', {
      sessionIds: [session.id],
      focused: false,
      opened: [],
    })
    await localWindow.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'Second turn while hidden' }],
    })
    await expect.poll(() => localWindow.summary(session.id)?.attention).toBe('unread')

    await device.send({ type: 'pace', ms: 0 })
    await device.port.request('sessions.show', {
      sessionIds: [session.id],
      focused: true,
      opened: [],
    })
    await expect.poll(() => localWindow.summary(session.id)?.attention).toBe('none')

    // 3. A transient network drop/resume while `paceMs === 0` (passive reconnect) does NOT clear unread.
    const receivedBeforeDrop = device.received()
    device.close()
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    await localWindow.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'Turn during transient disconnect' }],
    })
    await expect.poll(() => localWindow.summary(session.id)?.attention).toBe('unread')

    const resumed = await t.connect(undefined, {
      protocol: { min: 1, max: PROTOCOL_VERSION },
      resume: { token: hello.resume, received: receivedBeforeDrop },
    })
    const resumedWelcome = (await resumed.first) as { resume: string; resumed?: object }
    expect(resumedWelcome.resumed).toBeDefined()
    await expect.poll(() => t.server.showing(t.phone.id, session.id)).toBe(true)
    expect(localWindow.summary(session.id)?.attention).toBe('unread')

    // 4. Malformed non-array `sessionIds` sent while backgrounded is still rejected by `agent-host`
    // without wiping `DeviceSession`'s saved `shown` set, and empty `sessionIds: []` with `focused: true`
    // while backgrounded stays `focused: false` on `agent-host`.
    await resumed.send({ type: 'pace', ms: BACKGROUND_PACE_MS })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    await expect(
      resumed.port.request('sessions.show', { sessionIds: 'invalid' as unknown as string[] }),
    ).rejects.toThrow()
    await expect(
      resumed.port.request('sessions.show', { sessionIds: [123 as unknown as string] }),
    ).rejects.toThrow()
    await resumed.send({ type: 'pace', ms: 0 })
    await expect.poll(() => t.server.showing(t.phone.id, session.id)).toBe(true)
    await resumed.send({ type: 'pace', ms: BACKGROUND_PACE_MS })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    await resumed.port.request('sessions.show', { sessionIds: [], focused: true })
    await localWindow.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'Turn while backgrounded on empty show' }],
    })
    await expect.poll(() => localWindow.summary(session.id)?.attention).toBe('unread')
    await resumed.send({ type: 'pace', ms: 0 })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(true)
    // Refocusing on an empty page does not allow a later passive `opened: []` restore to clear unread;
    // explicitly opening `session.id` (`opened: [session.id]`) clears it.
    await resumed.port.request('sessions.show', {
      sessionIds: [session.id],
      focused: true,
      opened: [],
    })
    expect(localWindow.summary(session.id)?.attention).toBe('unread')
    await resumed.port.request('sessions.show', {
      sessionIds: [session.id],
      focused: true,
      opened: [session.id],
    })
    await expect.poll(() => localWindow.summary(session.id)?.attention).toBe('none')

    // Submitting a prompt from a focused device after a passive network resume promotes it back to active for its own turn.
    const receivedBeforePromptDrop = receivedBeforeDrop + resumed.received()
    resumed.close()
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    const resumedPrompt = await t.connect(undefined, {
      protocol: { min: 1, max: PROTOCOL_VERSION },
      resume: { token: resumedWelcome.resume, received: receivedBeforePromptDrop },
    })
    const resumedPromptWelcome = (await resumedPrompt.first) as { resume: string; resumed?: object }
    expect(resumedPromptWelcome.resumed).toBeDefined()
    await expect.poll(() => t.server.showing(t.phone.id, session.id)).toBe(true)
    await resumedPrompt.port.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'Remote turn after passive resume' }],
    })
    await expect.poll(() => localWindow.summary(session.id)?.status).toBe('ready')
    expect(localWindow.summary(session.id)?.attention).toBe('none')

    // 5. Chatless Bot (`shown.size === 0`, `hostShownBot === true`) clears `bot.unread` when returning from background pace,
    // including when backgrounded with no previously selected Bot (`shownBot === null`),
    // while preserving `bot.unread` on passive transient network resume (`paceMs === 0`).
    const bot = await localWindow.request('bots.create', {
      name: 'Remote Chatless Bot',
      handle: 'remotechatless',
      agentId: 'fake-agent',
      grants: [{ kind: 'project', hostId: null, path: t.agent.project, level: 'commands' }],
    })
    const job0 = await localWindow.request('bots.dispatch', {
      botId: bot.id,
      targetHostId: null,
      projectPath: t.agent.project,
      worktree: false,
      title: 'Unread before first Bot open',
      prompt: 'Run job before device selects Bot',
    })
    await expect.poll(() => localWindow.summary(job0.sessionId!)?.status).toBe('ready')
    await expect
      .poll(async () => (await localWindow.request('bots.get', { botId: bot.id })).unread)
      .toBe(true)
    await resumedPrompt.send({ type: 'pace', ms: BACKGROUND_PACE_MS })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    // Older client sends `sessions.show({ sessionIds: [] })` while backgrounded with `shownBot === null`.
    await resumedPrompt.port.request('sessions.show', { sessionIds: [] })
    await resumedPrompt.send({ type: 'pace', ms: 0 })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(true)
    await resumedPrompt.port.request('bots.show', { botId: bot.id, opened: true })
    await expect
      .poll(async () => (await localWindow.request('bots.get', { botId: bot.id })).unread)
      .toBe(false)
    await resumedPrompt.send({ type: 'pace', ms: BACKGROUND_PACE_MS })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    // Sending `sessions.show({ sessionIds: [], focused: true })` while backgrounded rewrites to `focused: false`,
    // and returning to foreground (`pace: 0`) with `shown.size === 0` restores `focused: true` before replaying `bots.show`.
    await resumedPrompt.port.request('sessions.show', { sessionIds: [], focused: true })
    const job1 = await localWindow.request('bots.dispatch', {
      botId: bot.id,
      targetHostId: null,
      projectPath: t.agent.project,
      worktree: false,
      title: 'Backgrounded chatless job',
      prompt: 'Run job while away',
    })
    await expect.poll(() => localWindow.summary(job1.sessionId!)?.status).toBe('ready')
    await expect
      .poll(async () => (await localWindow.request('bots.get', { botId: bot.id })).unread)
      .toBe(true)
    await resumedPrompt.send({ type: 'pace', ms: 0 })
    await expect
      .poll(async () => (await localWindow.request('bots.get', { botId: bot.id })).unread)
      .toBe(false)

    // If another device creates the Bot's first chat and marks it manually unread while this device is backgrounded,
    // returning to foreground clears `bot.unread` without clearing `manualUnread`.
    await resumedPrompt.send({ type: 'pace', ms: BACKGROUND_PACE_MS })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    const { sessionId: botChatId } = await localWindow.request('bots.sendMain', {
      botId: bot.id,
      text: 'First chat while device away',
    })
    await expect.poll(() => localWindow.summary(botChatId)?.status).toBe('ready')
    await localWindow.request('sessions.markUnread', { sessionId: botChatId, unread: true })
    expect(localWindow.summary(botChatId)?.manualUnread).toBe(true)
    await resumedPrompt.send({ type: 'pace', ms: 0 })
    await expect
      .poll(async () => (await localWindow.request('bots.get', { botId: bot.id })).unread)
      .toBe(false)
    expect(localWindow.summary(botChatId)?.manualUnread).toBe(true)
    expect(localWindow.summary(botChatId)?.attention).toBe('unread')

    // Transient network drop (`paceMs === 0`) on a chatless Bot preserves `bot.unread` upon passive resume.
    const bot2 = await localWindow.request('bots.create', {
      name: 'Remote Chatless Drop Bot',
      handle: 'remotechatlessdrop',
      agentId: 'fake-agent',
      grants: [{ kind: 'project', hostId: null, path: t.agent.project, level: 'commands' }],
    })
    await resumedPrompt.port.request('bots.show', { botId: bot2.id, opened: true })
    const receivedBeforeBotDrop = receivedBeforePromptDrop + resumedPrompt.received()
    resumedPrompt.close()
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    const job2 = await localWindow.request('bots.dispatch', {
      botId: bot2.id,
      targetHostId: null,
      projectPath: t.agent.project,
      worktree: false,
      title: 'Transient drop chatless job',
      prompt: 'Run job during drop',
    })
    await expect.poll(() => localWindow.summary(job2.sessionId!)?.status).toBe('ready')
    await expect
      .poll(async () => (await localWindow.request('bots.get', { botId: bot2.id })).unread)
      .toBe(true)
    const resumed2 = await t.connect(undefined, {
      protocol: { min: 1, max: PROTOCOL_VERSION },
      resume: { token: resumedPromptWelcome.resume, received: receivedBeforeBotDrop },
    })
    const resumedWelcome2 = (await resumed2.first) as { resumed?: object }
    expect(resumedWelcome2.resumed).toBeDefined()
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await localWindow.request('bots.get', { botId: bot2.id })).unread).toBe(true)

    // 6. Legacy `0.2.1` client compatibility: a `0.2.1` client omits `focused`/`opened` on empty
    // `sessions.show({ sessionIds: [] })` and always sends `bots.show({ ..., opened: false })`.
    // After a background/foreground `pace` round-trip, opening two unread chatless Bots (`bot3`, `bot2`)
    // with `opened: false` clears unread on both.
    const bot3 = await localWindow.request('bots.create', {
      name: 'Remote Legacy First Bot',
      handle: 'remotelegacyfirst',
      agentId: 'fake-agent',
      grants: [{ kind: 'project', hostId: null, path: t.agent.project, level: 'commands' }],
    })
    const job3 = await localWindow.request('bots.dispatch', {
      botId: bot3.id,
      targetHostId: null,
      projectPath: t.agent.project,
      worktree: false,
      title: 'Legacy first chatless job',
      prompt: 'Run job for legacy first Bot',
    })
    await expect.poll(() => localWindow.summary(job3.sessionId!)?.status).toBe('ready')
    await expect
      .poll(async () => (await localWindow.request('bots.get', { botId: bot3.id })).unread)
      .toBe(true)
    resumed2.close()
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    const legacy = await t.connect(undefined, { protocol: { min: 1, max: PROTOCOL_VERSION } })
    await legacy.first
    await legacy.port.request('sessions.show', { sessionIds: [] })
    await legacy.send({ type: 'pace', ms: BACKGROUND_PACE_MS })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(false)
    await legacy.send({ type: 'pace', ms: 0 })
    await expect.poll(() => t.server.foreground(t.phone.id)).toBe(true)
    await legacy.port.request('bots.show', { botId: bot3.id, opened: false })
    await expect
      .poll(async () => (await localWindow.request('bots.get', { botId: bot3.id })).unread)
      .toBe(false)
    await legacy.port.request('bots.show', { botId: bot2.id, opened: false })
    await expect
      .poll(async () => (await localWindow.request('bots.get', { botId: bot2.id })).unread)
      .toBe(false)
  })
})

describe('a device session after its connection drops', () => {
  const protocol = { min: 1, max: PROTOCOL_VERSION }

  /** Connects, asks for `pace`, drops the connection and comes back once the foreground window passed. */
  async function dropAndReturn(pace: number) {
    const t = await setup({ resumeMs: 50, backgroundResumeMs: 5_000 })
    const device = await t.connect(undefined, { protocol })
    const { resume: token } = (await device.first) as { resume: string }
    await device.send({ type: 'pace', ms: pace })
    await new Promise((resolve) => setTimeout(resolve, 20))
    device.close()
    await new Promise((resolve) => setTimeout(resolve, 200))
    const again = await t.connect(undefined, {
      protocol,
      resume: { token, received: device.received() },
    })
    return (await again.first) as { resumed?: unknown }
  }

  it('waits longer for a device that went to the background', async () => {
    expect((await dropAndReturn(BACKGROUND_PACE_MS)).resumed).toEqual({ request: 0 })
  })

  it('waits the foreground window for a device in the foreground', async () => {
    expect((await dropAndReturn(0)).resumed).toBeUndefined()
  })
})

describe('a device session moving to another path', () => {
  const protocol = { min: 1, max: PROTOCOL_VERSION }
  const renames = (messages: unknown[]): string[] =>
    messages
      .filter((message) => (message as { type?: unknown }).type === 'host.renamed')
      .map((message) => (message as { name: string }).name)
  const typeOf = (message: unknown) => (message as { type?: unknown }).type

  /** A connection of the phone with a hello of its own, counting from `received`. */
  function open(t: Awaited<ReturnType<typeof setup>>, hello: object, received = 0) {
    const [deviceEnd, hostEnd] = memoryTransports()
    t.server.accept(hostEnd)
    return connectDevice({
      transport: deviceEnd,
      hostKey: t.hostKey.publicKey,
      key: t.phoneKey,
      hello: { protocol, ...hello },
      received,
    })
  }

  it('goes on on the new connection with nothing lost or repeated, keeping the old as standby', async () => {
    const t = await setup()
    const relay = await t.connect(undefined, { protocol })
    const welcome = (await relay.first) as { resume: string; features: string[] }
    expect(welcome.features).toContain('standby')
    t.server.setHostName('A1')
    t.server.setHostName('A2')
    await expect.poll(() => renames(relay.messages)).toEqual(['A1', 'A2'])

    // From its hello on the new path the device reads nothing of its session on the old one.
    const received = relay.received()
    const before = renames(relay.messages)
    const seen = relay.messages.length
    const direct = await open(
      t,
      { resume: { token: welcome.resume, received }, standby: 'keep' },
      received,
    )
    // These leave on the old connection while the hello is on its way.
    t.server.setHostName('B1')
    t.server.setHostName('B2')
    expect(await direct.first).toMatchObject({ type: 'welcome', resumed: { request: 0 } })
    t.server.setHostName('C1')
    await expect.poll(() => renames(direct.messages)).toEqual(['B1', 'B2', 'C1'])
    expect([...before, ...renames(direct.messages)]).toEqual(['A1', 'A2', 'B1', 'B2', 'C1'])

    // The old connection is the standby: nothing of the session comes on it after it says so.
    await expect.poll(() => relay.messages.slice(seen).map(typeOf)).toContain('standby')
    const standingBy = relay.messages.indexOf(
      relay.messages.slice(seen).find((message) => typeOf(message) === 'standby'),
    )
    expect(renames(relay.messages.slice(standingBy))).toEqual([])
    expect(t.server.online()).toEqual([t.phone.id])
  })

  it('loses the standby too when the owner disconnects the device', async () => {
    const t = await setup()
    const relay = await t.connect(undefined, { protocol })
    const welcome = (await relay.first) as { resume: string }
    const received = relay.received()
    const direct = await open(
      t,
      { resume: { token: welcome.resume, received }, standby: 'keep' },
      received,
    )
    const moved = (await direct.first) as { resume: string }
    await expect.poll(() => relay.messages.map(typeOf)).toContain('standby')
    expect(await t.server.disconnectDevice(t.phone.id)).toBe(true)
    expect(await direct.closing).toEqual({ type: 'closing', reason: 'unavailable' })
    expect(await relay.closing).toEqual({ type: 'closing', reason: 'unavailable' })
    // Nor does the token of the session that ended bring it back.
    const resumed = await open(t, { resume: { token: moved.resume, received: 0 } })
    expect(await resumed.first).toEqual({ type: 'closing', reason: 'unavailable' })
    expect(t.server.online()).toEqual([])
  })

  it('promotes the standby when the path it moved to fails, going on from what came', async () => {
    const t = await setup()
    const relay = await t.connect(undefined, { protocol })
    const welcome = (await relay.first) as { resume: string }
    t.server.setHostName('A1')
    await expect.poll(() => renames(relay.messages)).toEqual(['A1'])
    const received = relay.received()
    const direct = await open(
      t,
      { resume: { token: welcome.resume, received }, standby: 'keep' },
      received,
    )
    const moved = (await direct.first) as { resume: string }
    await expect.poll(() => relay.messages.map(typeOf)).toContain('standby')
    t.server.setHostName('B1')
    await expect.poll(() => renames(direct.messages)).toEqual(['B1'])

    // The direct path goes; the standby takes the session over at once, without a handshake.
    direct.close()
    await expect.poll(() => t.server.online()).toEqual([])
    t.server.setHostName('C1')
    const promoted = relay.messages.length
    await relay.send({ type: 'standby.promote', received: direct.received() })
    await expect.poll(() => relay.messages.slice(promoted).map(typeOf)).toContain('welcome')
    const again = relay.messages.slice(promoted)
    expect(again[0]).toMatchObject({ type: 'welcome', resumed: { request: 0 } })
    expect((again[0] as { resume: string }).resume).not.toBe(moved.resume)
    t.server.setHostName('D1')
    await expect.poll(() => renames(relay.messages.slice(promoted))).toEqual(['C1', 'D1'])
    expect(t.server.online()).toEqual([t.phone.id])
  })

  it('takes a joining connection as the standby without spending the token', async () => {
    const t = await setup()
    const direct = await t.connect(undefined, { protocol })
    const welcome = (await direct.first) as { resume: string }
    const relay = await open(t, { resume: { token: welcome.resume, received: 0 }, standby: 'join' })
    expect(await relay.first).toEqual({ type: 'standby' })
    t.server.setHostName('A1')
    await expect.poll(() => renames(direct.messages)).toEqual(['A1'])
    expect(relay.messages).toEqual([])

    // The welcome's token still resumes the session.
    direct.close()
    await expect.poll(() => t.server.online()).toEqual([])
    const back = await open(t, { resume: { token: welcome.resume, received: direct.received() } })
    expect(await back.first).toMatchObject({ type: 'welcome', resumed: { request: 0 } })
  })

  it('ends a joining connection whose session is gone', async () => {
    const t = await setup()
    const relay = await open(t, { resume: { token: 'gone', received: 0 }, standby: 'join' })
    expect(await relay.closing).toBeNull()
    expect(relay.messages).toEqual([])
    expect(t.agentPorts).toEqual([])
  })

  it('is resumed through the route that wins a dial, the slower one saying nothing', async () => {
    const t = await setup()
    const first = await t.connect(undefined, { protocol })
    const { resume: token } = (await first.first) as { resume: string }
    first.close()
    await expect.poll(() => t.server.online()).toEqual([])

    // The slow route's answer comes last, but what it sends reaches the host first. Each end hears
    // its messages, and then the close, `ms` late.
    const late = (transport: Transport, ms: number): Transport => ({
      ...transport,
      onMessage: (listener) =>
        transport.onMessage((message) => void setTimeout(() => listener(message), ms)),
      onClose: (listener) => transport.onClose(() => void setTimeout(listener, ms)),
    })
    const routes: Record<string, { up: number; down: number }> = {
      fast: { up: 40, down: 0 },
      slow: { up: 0, down: 60 },
    }
    const result = await dial({
      addresses: [
        { host: 'fast', port: 1 },
        { host: 'slow', port: 1 },
      ],
      connect: async (address) => {
        const [deviceEnd, hostEnd] = memoryTransports()
        const { up, down } = routes[address.host]!
        t.server.accept(late(hostEnd, up))
        return late(deviceEnd, down)
      },
      start: (transport) =>
        startDeviceChannel({
          transport,
          hostKey: t.hostKey.publicKey,
          key: t.phoneKey,
          hello: null,
        }),
      hello: {
        type: 'hello',
        protocol,
        client: { kind: 'ios', version: '1.0.0', platform: 'ios' },
        resume: { token, received: first.received() },
      },
      timeoutMs: 5_000,
    })
    if (result.kind !== 'open') throw new Error(`Not open: ${result.kind}`)
    const welcome = await new Promise((resolve) => result.channel.onMessage(resolve))
    expect(welcome).toMatchObject({ type: 'welcome', resumed: { request: 0 } })
    expect(t.agentPorts).toHaveLength(1)
  })
})

describe('the handshake', () => {
  it('refuses a key the host does not know at the first message, only counting it', async () => {
    const t = await setup()
    const stranger = await generateKeyPair()
    const device = await t.connect(stranger)
    expect(await device.closing).toBeNull()
    expect(t.server.refused).toBe(1)
    expect(t.changes()).toBe(1)
    expect(t.agentPorts).toEqual([])
    expect(t.logs).toEqual([])
  })

  it('lets a removed device finish it and tells it why after its hello, not counting it', async () => {
    const t = await setup()
    await t.server.removeDevice(t.phone.id)
    const changes = t.changes()
    const device = await t.connect()
    expect(await device.first).toEqual({ type: 'closing', reason: 'removed' })
    expect(await device.closing).toEqual({ type: 'closing', reason: 'removed' })
    expect(t.server.refused).toBe(0)
    expect(t.changes()).toBe(changes)
    expect(t.agentPorts).toEqual([])
    expect(t.server.online()).toEqual([])
    expect(t.logs).toEqual([`info: Told device ${t.phone.id} that it was removed`])
    expect(t.activity.list(t.phone.id).map((event) => event.kind)).toEqual(['removed'])

    // A stranger is still dropped at its first message, and only counted.
    const stranger = await t.connect(await generateKeyPair())
    expect(await stranger.closing).toBeNull()
    expect(t.server.refused).toBe(1)
    expect(t.logs).toHaveLength(1)
  })

  it('tells a removed device nothing before its hello', async () => {
    const t = await setup({ helloTimeoutMs: 50 })
    await t.server.removeDevice(t.phone.id)
    const device = await t.connect(undefined, null)
    expect(await device.closing).toBeNull()
    expect(t.server.refused).toBe(0)
    expect(t.logs).toEqual([])
  })

  it('welcomes a removed device paired again between its handshake and its hello', async () => {
    const t = await setup()
    await t.server.removeDevice(t.phone.id)
    const device = await t.connect(undefined, null)
    expect(await device.answered).toBe(true)
    await t.devices.add({
      publicKey: base64(t.phoneKey.publicKey),
      name: 'Phone',
      kind: 'ios',
      platform: 'ios',
      model: 'iPhone 17 Pro',
    })
    await device.send({
      type: 'hello',
      protocol: { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION },
      client: { kind: 'ios', version: '1.0.0', platform: 'ios' },
    })
    expect(await device.first).toMatchObject({ type: 'welcome', device: { id: t.phone.id } })
    expect(t.server.online()).toEqual([t.phone.id])
    expect(t.logs).toEqual([])
  })

  it('refuses a first message that is not a handshake', async () => {
    const t = await setup()
    const [deviceEnd, hostEnd] = memoryTransports()
    t.server.accept(hostEnd)
    const closed = new Promise<void>((resolve) => deviceEnd.onClose(resolve))
    deviceEnd.send(new Uint8Array(96))
    await closed
    expect(t.server.refused).toBe(1)
  })

  it('closes a connection that says no hello in time', async () => {
    const t = await setup({ helloTimeoutMs: 50 })
    const device = await t.connect(undefined, null)
    expect(await device.closing).toBeNull()
    expect(t.agentPorts).toEqual([])
  })
})

describe('hello and welcome', () => {
  it('agrees on the newest version both sides speak', async () => {
    const t = await setup()
    const device = await t.connect(undefined, { protocol: { min: 1, max: 7 } })
    expect(await device.first).toMatchObject({ type: 'welcome', protocol: PROTOCOL_VERSION })
  })

  it('says to update the host when the device speaks only newer versions, then closes', async () => {
    const t = await setup()
    const newer = { min: PROTOCOL_VERSION + 1, max: PROTOCOL_VERSION + 2 }
    const device = await t.connect(undefined, { protocol: newer })
    expect(await device.first).toEqual({ type: 'closing', reason: 'update_host' })
    expect(await device.closing).toEqual({ type: 'closing', reason: 'update_host' })
    expect(t.agentPorts).toEqual([])
  })

  it('closes on a hello that is not one', async () => {
    const t = await setup()
    const device = await t.connect(undefined, { client: { kind: 'ios' } })
    expect(await device.first).toEqual({ type: 'closing', reason: 'invalid' })
  })

  it('ignores fields it does not know', async () => {
    const t = await setup()
    const device = await t.connect(undefined, { resume: 'token', model: 'iPhone' })
    expect(await device.first).toMatchObject({ type: 'welcome' })
  })
})

describe('pairing', () => {
  it('adds a device whose secret checks out once the asker agrees, and runs its session', async () => {
    const t = await setup({ withAgent: true })
    const secret = t.openCode()
    const padKey = await generateKeyPair()
    const pad = await t.pairWith(secret, padKey)
    const asked = await t.until(1, 'confirm')
    const clientHash = await pad.handshakeHash
    expect(clientHash).not.toBeNull()
    const expectedCode = await pairingCode(clientHash!)
    expect(expectedCode).toMatch(/^\d{6}$/)
    expect(asked).toMatchObject({
      state: 'confirm',
      code: expectedCode,
      device: {
        name: 'iPad Air',
        model: 'iPad Air',
        kind: 'ios',
        platform: 'iPadOS 26.1',
        known: false,
      },
    })
    if (asked.state !== 'confirm' || !asked.attempt) throw new Error('Expected confirm attempt')
    // Nothing is added before the answer.
    expect(t.devices.list()).toHaveLength(1)
    expect(t.pairing.answer(1, { add: true, name: 'My iPad', attempt: asked.attempt })).toBe(true)

    const id = await deviceId(padKey.publicKey)
    expect(await pad.first).toMatchObject({ type: 'welcome', device: { id, name: 'My iPad' } })
    expect(await t.until(1, 'added')).toMatchObject({
      state: 'added',
      device: { id, name: 'My iPad', model: 'iPad Air', kind: 'ios', platform: 'iPadOS 26.1' },
    })
    expect(t.devices.get(id)).toMatchObject({ name: 'My iPad', model: 'iPad Air' })
    expect(t.server.online()).toEqual([id])
    // The code paired its one device.
    expect(t.pairing.current()).toBeNull()

    const session = await pad.port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
    })
    await expect
      .poll(() => t.activity.list(id).map((event) => event.kind))
      .toEqual(['session-created', 'connected', 'paired'])
    expect(t.activity.list(id)[0]).toMatchObject({ sessionId: session.id })

    // Once added, the device connects as any paired device does.
    pad.close()
    const again = await t.connect(padKey)
    expect(await again.first).toMatchObject({ type: 'welcome', device: { id } })
  })

  it('counts a wrong secret as one attempt, and the fifth voids the code', async () => {
    const t = await setup()
    const secret = t.openCode()
    for (let i = 0; i < 5; i++) {
      const wrong = crypto.getRandomValues(new Uint8Array(32))
      const device = await t.pairWith(wrong, await generateKeyPair())
      expect(await device.closing).toBeNull()
    }
    expect(await t.until(1, 'void')).toEqual({ state: 'void', reason: 'attempts' })
    expect(t.server.refused).toBe(5)
    const late = await t.pairWith(secret, await generateKeyPair())
    expect(await late.closing).toBeNull()
    expect(t.devices.list()).toHaveLength(1)
  })

  it('takes no attempt for a handshake from a key the host does not know', async () => {
    const t = await setup()
    const secret = t.openCode()
    for (let i = 0; i < 6; i++) {
      const stranger = await t.connect(await generateKeyPair())
      expect(await stranger.closing).toBeNull()
    }
    expect(t.server.refused).toBe(6)
    const pad = await t.pairWith(secret, await generateKeyPair())
    await t.until(1, 'confirm')
    pad.close()
  })

  it('voids the code after five minutes', async () => {
    const t = await setup({ ttlMs: 50 })
    const secret = t.openCode()
    expect(await t.until(1, 'void')).toEqual({ state: 'void', reason: 'expired' })
    const late = await t.pairWith(secret, await generateKeyPair())
    expect(await late.closing).toBeNull()
  })

  it('voids the code when Add device closes, or another opens', async () => {
    const t = await setup()
    const first = t.openCode(1)
    const second = t.openCode(2)
    expect(await t.until(1, 'void')).toEqual({ state: 'void', reason: 'replaced' })
    expect(t.states(2)).toEqual(['waiting'])
    const replaced = await t.pairWith(first, await generateKeyPair())
    expect(await replaced.closing).toBeNull()
    t.pairing.close(2)
    expect(await t.until(2, 'void')).toEqual({ state: 'void', reason: 'closed' })
    const closed = await t.pairWith(second, await generateKeyPair())
    expect(await closed.closing).toBeNull()
  })

  it('closes the device the asker rejects, with the reason, and voids the code', async () => {
    const t = await setup()
    const secret = t.openCode()
    const pad = await t.pairWith(secret, await generateKeyPair())
    const asked = await t.until(1, 'confirm')
    if (asked.state !== 'confirm' || !asked.attempt) throw new Error('Expected confirm attempt')
    expect(t.pairing.answer(1, { add: false, name: 'iPad Air', attempt: asked.attempt })).toBe(true)
    expect(await pad.first).toEqual({ type: 'closing', reason: 'rejected' })
    expect(await t.until(1, 'void')).toEqual({ state: 'void', reason: 'rejected' })
    expect(t.devices.list()).toHaveLength(1)
    const again = await t.pairWith(secret, await generateKeyPair())
    expect(await again.closing).toBeNull()
  })

  it('gives the code back when the device leaves before the answer', async () => {
    const t = await setup()
    const secret = t.openCode()
    const pad = await t.pairWith(secret, await generateKeyPair())
    await t.until(1, 'confirm')
    pad.close()
    expect(await t.until(1, 'waiting')).toMatchObject({ state: 'waiting' })
    const next = await t.pairWith(secret, await generateKeyPair(), 'Other iPad')
    expect(await t.until(1, 'confirm')).toMatchObject({ device: { name: 'Other iPad' } })
    next.close()
  })

  it('rejects stale or missing attempt answers after a different device claims the reopened code', async () => {
    const t = await setup()
    const secret = t.openCode()
    const first = await t.pairWith(secret, await generateKeyPair(), 'First iPhone')
    const firstConfirm = await t.until(1, 'confirm')
    if (firstConfirm.state !== 'confirm' || !firstConfirm.attempt) {
      throw new Error('Expected first confirm attempt')
    }
    const firstAttempt = firstConfirm.attempt

    // First device drops before the owner answers; the same code returns to waiting.
    first.close()
    expect(await t.until(1, 'waiting')).toMatchObject({ state: 'waiting' })

    // A second device claims the same code and gets a distinct attempt nonce.
    const secondKey = await generateKeyPair()
    const second = await t.pairWith(secret, secondKey, 'Second iPhone')
    const secondConfirm = await t.until(1, 'confirm')
    if (secondConfirm.state !== 'confirm' || !secondConfirm.attempt) {
      throw new Error('Expected second confirm attempt')
    }
    const secondAttempt = secondConfirm.attempt
    expect(secondAttempt).not.toBe(firstAttempt)

    // Stale approval/rejection for the first attempt and missing attempt are all rejected.
    expect(t.pairing.answer(1, { add: true, name: 'First iPhone', attempt: firstAttempt })).toBe(
      false,
    )
    expect(t.pairing.answer(1, { add: false, name: '', attempt: firstAttempt })).toBe(false)
    expect(t.pairing.answer(1, { add: true, name: 'First iPhone', attempt: '' })).toBe(false)
    expect(t.devices.list()).toHaveLength(1)

    // Answering with the second attempt's nonce adds the second device; duplicate answers are ignored.
    expect(t.pairing.answer(1, { add: true, name: 'Second iPhone', attempt: secondAttempt })).toBe(
      true,
    )
    expect(t.pairing.answer(1, { add: true, name: 'Duplicate', attempt: secondAttempt })).toBe(
      false,
    )
    const secondId = await deviceId(secondKey.publicKey)
    expect(await second.first).toMatchObject({
      type: 'welcome',
      device: { id: secondId, name: 'Second iPhone' },
    })
    expect(await t.until(1, 'added')).toMatchObject({
      state: 'added',
      device: { id: secondId, name: 'Second iPhone' },
    })
    second.close()
  })

  it('pairs a known key again, replacing its entry', async () => {
    const t = await setup()
    const secret = t.openCode()
    const phone = await t.pairWith(secret, t.phoneKey, 'Phone again')
    const asked = await t.until(1, 'confirm')
    expect(asked).toMatchObject({ device: { known: true } })
    if (asked.state !== 'confirm' || !asked.attempt) throw new Error('Expected confirm attempt')
    expect(t.pairing.answer(1, { add: true, name: 'Phone again', attempt: asked.attempt })).toBe(
      true,
    )
    expect(await phone.first).toMatchObject({ type: 'welcome', device: { id: t.phone.id } })
    expect(t.devices.list()).toEqual([
      expect.objectContaining({ id: t.phone.id, name: 'Phone again', model: 'iPad Air' }),
    ])
  })

  it('pairs a removed device again, which then connects as any paired device does', async () => {
    const t = await setup()
    await t.server.removeDevice(t.phone.id)
    const secret = t.openCode()
    const phone = await t.pairWith(secret, t.phoneKey, 'Phone again')
    const asked = await t.until(1, 'confirm')
    expect(asked).toMatchObject({ device: { known: false } })
    if (asked.state !== 'confirm' || !asked.attempt) throw new Error('Expected confirm attempt')
    expect(t.pairing.answer(1, { add: true, name: 'Phone again', attempt: asked.attempt })).toBe(
      true,
    )
    expect(await phone.first).toMatchObject({ type: 'welcome', device: { id: t.phone.id } })
    phone.close()
    const again = await t.connect()
    expect(await again.first).toMatchObject({ type: 'welcome', device: { id: t.phone.id } })
    expect(t.logs).toEqual([])
  })

  it('closes a pairing device whose hello has no name, spending an attempt', async () => {
    const t = await setup()
    const secret = t.openCode()
    for (let i = 0; i < 5; i++) {
      const device = await t.connect(await generateKeyPair(), undefined, secret)
      expect(await device.first).toEqual({ type: 'closing', reason: 'invalid' })
    }
    expect(await t.until(1, 'void')).toEqual({ state: 'void', reason: 'attempts' })
  })

  it('derives the exact same 6-digit verification code on both host and client during Noise IKpsk1 pairing', async () => {
    const t = await setup()
    t.pairing.open(1)
    const waiting = await t.until(1, 'waiting')
    if (waiting.state !== 'waiting') throw new Error('Expected waiting state')
    const payload = parsePairingLink(waiting.link)!
    const clientKey = await generateKeyPair()
    const progress: PairProgress[] = []

    const pairingPromise = pair(
      {
        dial: async () => {
          const [deviceEnd, hostEnd] = memoryTransports()
          t.server.accept(hostEnd)
          return deviceEnd
        },
        payload,
        key: clientKey,
        client: { kind: 'web', version: '1.0.0', platform: 'macOS' },
        device: { name: 'Chrome · macOS', model: 'Chrome' },
      },
      (state) => progress.push(state),
    )

    const asked = await t.until(1, 'confirm')
    if (asked.state !== 'confirm') throw new Error('Expected confirm state')
    await expect.poll(() => progress.find((state) => state.state === 'waiting')).toBeDefined()
    const clientWaiting = progress.find((state) => state.state === 'waiting')!
    if (clientWaiting.state !== 'waiting') throw new Error('Expected waiting progress')

    expect(asked.code).toMatch(/^\d{6}$/)
    expect(clientWaiting.code).toBe(asked.code)

    expect(
      t.pairing.answer(1, { add: true, name: 'Chrome · macOS', attempt: asked.attempt! }),
    ).toBe(true)
    const paired = await pairingPromise
    expect(paired).not.toBeNull()
    expect(await pairingCode(paired!.opened.channel.handshakeHash)).toBe(asked.code)
    paired!.opened.channel.close()
  })

  it('aborts an in-flight pairing cleanly without reporting failure and allows a fresh challenge to pair', async () => {
    const t = await setup()
    t.pairing.open(1)
    const firstWaiting = await t.until(1, 'waiting')
    if (firstWaiting.state !== 'waiting') throw new Error('Expected waiting state')
    const firstPayload = parsePairingLink(firstWaiting.link)!
    const clientKey = await generateKeyPair()

    const firstProgress: PairProgress[] = []
    const abortFirst = new AbortController()
    let firstHostClosed = false

    const firstAttempt = pair(
      {
        dial: async () => {
          const [deviceEnd, hostEnd] = memoryTransports()
          hostEnd.onClose(() => {
            firstHostClosed = true
          })
          t.server.accept(hostEnd)
          return deviceEnd
        },
        payload: firstPayload,
        key: clientKey,
        client: { kind: 'web', version: '1.0.0', platform: 'macOS' },
        device: { name: 'Edge · Windows', model: 'Edge' },
        signal: abortFirst.signal,
      },
      (state) => firstProgress.push(state),
    )

    await t.until(1, 'confirm')
    await expect.poll(() => firstProgress.some((state) => state.state === 'waiting')).toBe(true)

    abortFirst.abort()
    expect(await firstAttempt).toBeNull()
    expect(firstHostClosed).toBe(true)
    expect(firstProgress.some((state) => state.state === 'failed')).toBe(false)

    // Starting a new host pairing challenge succeeds with normal host confirmation.
    t.pairing.open(2)
    const secondWaiting = await t.until(2, 'waiting')
    if (secondWaiting.state !== 'waiting') throw new Error('Expected waiting state')
    const secondPayload = parsePairingLink(secondWaiting.link)!
    const secondProgress: PairProgress[] = []
    const secondAttempt = pair(
      {
        dial: async () => {
          const [deviceEnd, hostEnd] = memoryTransports()
          t.server.accept(hostEnd)
          return deviceEnd
        },
        payload: secondPayload,
        key: clientKey,
        client: { kind: 'web', version: '1.0.0', platform: 'macOS' },
        device: { name: 'Edge · Windows', model: 'Edge' },
      },
      (state) => secondProgress.push(state),
    )

    const secondConfirm = await t.until(2, 'confirm')
    if (secondConfirm.state !== 'confirm') throw new Error('Expected confirm state')
    await expect
      .poll(() => secondProgress.find((state) => state.state === 'waiting'))
      .toEqual({ state: 'waiting', code: secondConfirm.code })

    expect(
      t.pairing.answer(2, { add: true, name: 'Edge · Windows', attempt: secondConfirm.attempt! }),
    ).toBe(true)
    const paired = await secondAttempt
    expect(paired).not.toBeNull()
    paired!.opened.channel.close()
  })
})

const LAPTOP_HELLO = {
  type: 'hello',
  protocol: { min: 1, max: 1 },
  client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
  device: { name: 'Laptop', model: 'MacBook Air' },
}

/** The channel's JSON messages from here on, in order. */
function heard(channel: DeviceChannel): unknown[] {
  const messages: unknown[] = []
  channel.onMessage((value) => messages.push(value))
  return messages
}

describe('pairing with a device of the account', () => {
  it('adds the device only once the owner said add and the device that the codes match', async () => {
    const t = await setup()
    const laptopKey = await generateKeyPair()
    const exchange = await deviceDiscovery(await t.discover(laptopKey))
    if (!('code' in exchange)) throw new Error('The host refused the exchange')
    const messages = heard(exchange.channel)
    await exchange.channel.send(LAPTOP_HELLO)
    await expect.poll(() => t.discoveryEvents.length).toBe(1)
    expect(t.discoveryEvents[0]).toMatchObject({
      requestId: 1,
      request: {
        state: 'confirm',
        code: exchange.code,
        device: { name: 'Laptop', model: 'MacBook Air', kind: 'desktop', known: false },
      },
    })

    t.discovery.answer(1, true, 'Desk laptop')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(messages).toEqual([])
    expect(t.devices.list()).toHaveLength(1)

    await exchange.channel.send({ type: 'pair-confirm' })
    const id = await deviceId(laptopKey.publicKey)
    await expect
      .poll(() => messages[0])
      .toMatchObject({
        type: 'welcome',
        device: { id, name: 'Desk laptop' },
      })
    expect(t.discoveryEvents.at(-1)).toEqual({
      requestId: 1,
      request: { state: 'closed', reason: 'added' },
    })
    expect(t.activity.list(id).at(-1)).toMatchObject({ kind: 'paired', via: 'account' })
  })

  it('takes it only through the relay and while it is on, never as an attempt at the code', async () => {
    const t = await setup()
    const secret = t.openCode()
    for (let i = 0; i < 5; i++) {
      await expect(t.discover(await generateKeyPair(), 'direct')).rejects.toThrow()
    }
    t.discovery.setEnabled(false)
    await expect(t.discover(await generateKeyPair())).rejects.toThrow()
    expect(t.server.refused).toBe(6)
    expect(t.discoveryEvents).toEqual([])
    // Six refusals, and the code still takes its device.
    const pad = await t.pairWith(secret, await generateKeyPair())
    await t.until(1, 'confirm')
    pad.close()
  })

  it('closes a reveal that is not the nonce the commit named', async () => {
    const t = await setup()
    const channel = await t.discover(await generateKeyPair())
    const messages = heard(channel)
    const nonce = new Uint8Array(32).fill(7)
    await channel.send({ type: 'pair-commit', commit: await pairCommit(nonce) })
    await expect.poll(() => messages.length).toBe(1)
    expect(messages[0]).toMatchObject({ type: 'pair-nonce' })
    await channel.send({ type: 'pair-reveal', nonce: encodeRelayBytes(new Uint8Array(32)) })
    await channel.closed
    expect(messages.at(-1)).toEqual({ type: 'closing', reason: 'invalid' })
    expect(t.discoveryEvents).toEqual([])
  })

  it('ends on a hello in place of the commit', async () => {
    const t = await setup()
    const channel = await t.discover(await generateKeyPair())
    const messages = heard(channel)
    await channel.send(LAPTOP_HELLO)
    await channel.closed
    expect(messages).toEqual([{ type: 'closing', reason: 'invalid' }])
  })

  it('turns away a second device while one is asked, saying why', async () => {
    const t = await setup()
    const first = await deviceDiscovery(await t.discover(await generateKeyPair()))
    if (!('code' in first)) throw new Error('The host refused the exchange')
    await first.channel.send(LAPTOP_HELLO)
    await expect.poll(() => t.discoveryEvents.length).toBe(1)
    const second = await deviceDiscovery(await t.discover(await generateKeyPair()))
    expect(second).toEqual({ closing: 'busy' })

    // The first device leaving ends its request.
    first.channel.close()
    await expect
      .poll(() => t.discoveryEvents.at(-1)?.request)
      .toEqual({
        state: 'closed',
        reason: 'cancelled',
      })
  })

  it('takes a batch only when it names this host, and tells the owner what its code is made of', async () => {
    const t = await setup()
    const other = 'a'.repeat(26)
    const outside = await t.discover(await generateKeyPair())
    const refused = heard(outside)
    await outside.send({
      type: 'pair-commit',
      commit: await pairCommit(new Uint8Array(32).fill(1)),
      group: newPairGroup([other, 'b'.repeat(26)]),
    })
    await outside.closed
    expect(refused).toEqual([{ type: 'closing', reason: 'invalid' }])

    const group = newPairGroup([other, t.relayId])
    const exchange = await deviceDiscovery(await t.discover(await generateKeyPair()), group)
    if (!('code' in exchange)) throw new Error('The host refused the exchange')
    await exchange.channel.send(LAPTOP_HELLO)
    await expect.poll(() => t.discoveryEvents.length).toBe(1)
    expect(t.discoveryEvents[0]!.request).toMatchObject({
      state: 'confirm',
      code: exchange.code,
      deviceConfirmed: false,
      transcript: exchange.transcript,
      group,
    })
    await exchange.channel.send({ type: 'pair-confirm' })
    await expect
      .poll(() => t.discoveryEvents.at(-1)?.request)
      .toMatchObject({ state: 'confirm', deviceConfirmed: true })
  })

  it('says a device joined by any path once, not when it is added again', async () => {
    const t = await setup()
    const exchange = await deviceDiscovery(await t.discover(await generateKeyPair()))
    if (!('code' in exchange)) throw new Error('The host refused the exchange')
    await exchange.channel.send(LAPTOP_HELLO)
    await exchange.channel.send({ type: 'pair-confirm' })
    await expect.poll(() => t.discoveryEvents.length).toBeGreaterThan(0)
    t.discovery.answer(1, true, 'Laptop', { id: t.phone.id, name: 'Phone' })
    await expect.poll(() => t.joined.map((entry) => entry.via)).toEqual(['account'])
    expect(t.discoveryEvents.at(-1)?.request).toEqual({
      state: 'closed',
      reason: 'added',
      answeredOn: 'Phone',
    })

    const key = await generateKeyPair()
    const device = {
      publicKey: base64(key.publicKey),
      name: 'Studio',
      kind: 'desktop',
      platform: 'macOS 26',
      model: '',
    }
    await t.server.addDevice(device, 'reverse')
    await t.server.addDevice(device, 'ssh')
    expect(t.joined.map((entry) => entry.via)).toEqual(['account', 'reverse'])
    expect(t.activity.list(await deviceId(key.publicKey)).map((event) => event.kind)).toEqual([
      'paired',
      'paired',
    ])
  })

  it('closes the device the owner rejects, with the reason', async () => {
    const t = await setup()
    const exchange = await deviceDiscovery(await t.discover(await generateKeyPair()))
    if (!('code' in exchange)) throw new Error('The host refused the exchange')
    const messages = heard(exchange.channel)
    await exchange.channel.send(LAPTOP_HELLO)
    await exchange.channel.send({ type: 'pair-confirm' })
    await expect
      .poll(() => t.discoveryEvents.at(-1)?.request)
      .toMatchObject({ state: 'confirm', deviceConfirmed: true })
    t.discovery.answer(1, false, '')
    await exchange.channel.closed
    expect(messages).toEqual([{ type: 'closing', reason: 'rejected' }])
    expect(t.devices.list()).toHaveLength(1)
  })

  it('lets the same approver correct the device name before confirmation while still rejecting other approvers', async () => {
    const t = await setup()
    const laptopKey = await generateKeyPair()
    const exchange = await deviceDiscovery(await t.discover(laptopKey))
    if (!('code' in exchange)) throw new Error('The host refused the exchange')
    const messages = heard(exchange.channel)
    await exchange.channel.send(LAPTOP_HELLO)
    await expect.poll(() => t.discoveryEvents.length).toBe(1)

    expect(t.discovery.answer(1, true, 'Mistyped laptop')).toBe(true)
    // Another device overrides the first answer neither with a name of its own nor with a no.
    const phone = { id: t.phone.id, name: 'Phone' }
    expect(t.discovery.answer(1, true, 'Other device name', phone)).toBe(false)
    expect(t.discovery.answer(1, false, '', phone)).toBe(false)
    // Re-running `kettu requests add <name>` from the host updates the pending name.
    expect(t.discovery.answer(1, true, 'Corrected laptop')).toBe(true)

    await exchange.channel.send({ type: 'pair-confirm' })
    const id = await deviceId(laptopKey.publicKey)
    await expect
      .poll(() => messages[0])
      .toMatchObject({
        type: 'welcome',
        device: { id, name: 'Corrected laptop' },
      })
    expect(t.devices.get(id)?.name).toBe('Corrected laptop')
  })
})

describe('ending a request of the account that was approved', () => {
  const phone = { id: 'phone-1', name: 'Phone' }

  /** A laptop asks and the phone says add; `stall` holds back its record until it is called. */
  async function approved(options: { askMs?: number } = {}) {
    const t = await setup(options)
    const key = await generateKeyPair()
    const id = await deviceId(key.publicKey)
    const exchange = await deviceDiscovery(await t.discover(key))
    if (!('code' in exchange)) throw new Error('The host refused the exchange')
    const { channel } = exchange
    const messages = heard(channel)
    let release = (): void => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const add = t.devices.add.bind(t.devices)
    const adds: Promise<unknown>[] = []
    const stall = (): void => {
      vi.spyOn(t.devices, 'add').mockImplementation((...args) => {
        const adding = held.then(() => add(...args))
        adds.push(adding)
        return adding
      })
    }
    await channel.send(LAPTOP_HELLO)
    await expect.poll(() => t.discoveryEvents.length).toBe(1)
    expect(t.discovery.answer(1, true, 'Laptop', phone)).toBe(true)
    const confirm = () => channel.send({ type: 'pair-confirm' })
    const ended = () => t.discoveryEvents.at(-1)?.request
    /** Nothing of the laptop is kept, in memory or on disk, even once its record may be written. */
    const nothingKept = async (): Promise<void> => {
      release()
      await Promise.all(adds)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(t.devices.list().map((device) => device.id)).toEqual([t.phone.id])
      expect(t.devices.removedWithKey(key.publicKey)).toBeNull()
      expect(t.activity.list(id)).toEqual([])
      expect(t.joined).toEqual([])
      expect(messages.filter((value) => (value as { type: string }).type === 'welcome')).toEqual([])
    }
    return { t, id, channel, messages, stall, adds, confirm, ended, nothingKept }
  }

  it('takes the add back for the approver alone, and a later confirm adds nothing', async () => {
    const { t, channel, messages, confirm, ended, nothingKept } = await approved()
    // Another device of the same name is another approver, and so is the host itself.
    expect(t.discovery.answer(1, false, '', { id: 'phone-2', name: 'Phone' })).toBe(false)
    expect(t.discovery.answer(1, false, '')).toBe(false)
    expect(t.discoveryEvents).toHaveLength(1)

    expect(t.discovery.answer(1, false, '', phone)).toBe(true)
    await confirm().catch(() => {})
    await channel.closed
    expect(messages).toEqual([{ type: 'closing', reason: 'rejected' }])
    expect(ended()).toEqual({ state: 'closed', reason: 'rejected', answeredOn: 'Phone' })
    await nothingKept()
  })

  it('keeps a device whose confirm came first, and says so to a late taking back', async () => {
    const { t, id, messages, confirm, ended } = await approved()
    await confirm()
    await expect.poll(() => messages[0]).toMatchObject({ type: 'welcome' })
    expect(t.discovery.answer(1, false, '', phone)).toBe(false)
    expect(ended()).toEqual({ state: 'closed', reason: 'added', answeredOn: 'Phone' })
    expect(t.devices.get(id)?.name).toBe('Laptop')
  })

  it('says the device confirmed, and still takes the add back before it is stored', async () => {
    const { t, channel, messages, stall, adds, confirm, ended, nothingKept } = await approved()
    stall()
    await confirm()
    await expect
      .poll(ended)
      .toMatchObject({ state: 'confirm', deviceConfirmed: true, approved: true })
    await expect.poll(() => adds.length).toBe(1)
    expect(t.discovery.answer(1, false, '', phone)).toBe(true)
    await channel.closed
    expect(messages).toEqual([{ type: 'closing', reason: 'rejected' }])
    expect(ended()).toMatchObject({ state: 'closed', reason: 'rejected' })
    await nothingKept()
  })

  it('expires when it stalls after both sides said yes', async () => {
    const { t, channel, stall, confirm, ended, nothingKept } = await approved({ askMs: 1_500 })
    stall()
    await confirm()
    await expect.poll(ended, { timeout: 5_000 }).toEqual({ state: 'closed', reason: 'expired' })
    await channel.closed
    expect(t.discovery.answer(1, true, 'Laptop', phone)).toBe(false)
    await nothingKept()
    // The next device may ask.
    const next = await deviceDiscovery(await t.discover(await generateKeyPair()))
    expect('code' in next).toBe(true)
  })

  it('keeps nothing of a device that left while it was being added', async () => {
    const { channel, stall, adds, confirm, ended, nothingKept } = await approved()
    stall()
    await confirm()
    await expect.poll(() => adds.length).toBe(1)
    channel.close()
    await expect.poll(ended).toEqual({ state: 'closed', reason: 'cancelled' })
    await nothingKept()
  })
})

describe('a device name', () => {
  it('changes from the owner and from the device, each telling the device', async () => {
    const t = await setup()
    const device = await t.connect()
    await device.first
    expect(await t.server.renameDevice(t.phone.id, '  Work phone ', 'owner')).toMatchObject({
      name: 'Work phone',
    })
    await expect.poll(() => device.notices).toEqual([{ type: 'renamed', name: 'Work phone' }])

    await device.send({ type: 'rename', name: 'Pocket' })
    await expect.poll(() => t.devices.get(t.phone.id)?.name).toBe('Pocket')
    await expect.poll(() => device.notices).toHaveLength(2)
    expect(device.notices[1]).toEqual({ type: 'renamed', name: 'Pocket' })
    expect(
      t.activity
        .list(t.phone.id)
        .filter((event) => event.kind === 'renamed')
        .map((event) => event.kind === 'renamed' && [event.from, event.to, event.by]),
    ).toEqual([
      ['Work phone', 'Pocket', 'device'],
      ['Phone', 'Work phone', 'owner'],
    ])
    // A rename does not reach the agent host.
    expect(t.forwarded).toEqual([])
  })

  it('updates open and resumed sessions when an already-paired device is re-added under a new name', async () => {
    const t = await setup()
    const device = await t.connect(undefined, { protocol: { min: 1, max: PROTOCOL_VERSION } })
    const { resume: token } = (await device.first) as { resume: string }

    const readded = await t.server.addDevice(
      {
        publicKey: t.phone.publicKey,
        name: 'Corrected phone',
        kind: t.phone.kind,
        platform: t.phone.platform,
        model: t.phone.model,
      },
      'account',
    )
    expect(readded?.name).toBe('Corrected phone')
    await expect.poll(() => device.notices).toEqual([{ type: 'renamed', name: 'Corrected phone' }])

    // Dropping and resuming the session must carry the updated name, never the stale pre-readd name.
    device.close()
    const resumed = await t.connect(undefined, {
      protocol: { min: 1, max: PROTOCOL_VERSION },
      resume: { token, received: device.received() },
    })
    expect(await resumed.first).toMatchObject({
      type: 'welcome',
      resumed: { request: 0 },
      device: { id: t.phone.id, name: 'Corrected phone' },
    })
  })

  it('stays when the new one is empty once cleaned up', async () => {
    const t = await setup()
    expect(await t.server.renameDevice(t.phone.id, ' \n ', 'owner')).toBeNull()
    expect(t.devices.get(t.phone.id)?.name).toBe('Phone')
  })
})

describe('the host name', () => {
  it('reaches every connected device when it changes, and the next welcomes', async () => {
    const t = await setup()
    const device = await t.connect()
    expect(await device.first).toMatchObject({ host: { name: 'Studio' } })
    t.server.setHostName('Studio')
    t.server.setHostName('')
    t.server.setHostName('Desk')
    await expect.poll(() => device.notices).toEqual([{ type: 'host.renamed', name: 'Desk' }])
    expect(t.forwarded).toEqual([])
    const again = await t.connect()
    expect(await again.first).toMatchObject({ host: { name: 'Desk' } })
  })

  it('reaches a device that was away when it changed, once it is back', async () => {
    const t = await setup()
    const protocol = { min: 1, max: PROTOCOL_VERSION }
    const device = await t.connect(undefined, { protocol })
    const { resume: token } = (await device.first) as { resume: string }
    device.close()
    await expect.poll(() => t.server.online()).toEqual([])
    t.server.setHostName('Desk')
    const again = await t.connect(undefined, {
      protocol,
      resume: { token, received: device.received() },
    })
    expect(await again.first).toMatchObject({ host: { name: 'Desk' }, resumed: { request: 0 } })
  })

  it('keeps systemName and sends clientId in welcomes while signed in, omitting clientId when signed out', async () => {
    const family = '550e8400-e29b-41d4-a716-446655440000'
    const t = await setup({
      account: 'acc-1',
      clientId: family,
      systemName: 'Miyuu-mini.local',
    })
    t.server.setHostName('mini')
    const first = await t.connect(t.phoneKey, { account: 'acc-1' })
    expect(await first.first).toMatchObject({
      type: 'welcome',
      host: { name: 'mini', systemName: 'Miyuu-mini.local' },
      account: 'acc-1',
      clientId: family,
    })

    const signedOut = await setup({ clientId: family, systemName: 'Miyuu-mini.local' })
    const second = await signedOut.connect()
    const welcome = (await second.first) as Record<string, unknown>
    expect(welcome).toMatchObject({
      type: 'welcome',
      host: { name: 'Studio', systemName: 'Miyuu-mini.local' },
    })
    expect(welcome).not.toHaveProperty('clientId')
  })
})

describe('devices not seen for 90 days', () => {
  it('are removed, unless a session is open', async () => {
    let now = Date.now()
    const t = await setup({ now: () => now })
    const tabletKey = await generateKeyPair()
    const tablet = (await t.devices.add({
      publicKey: base64(tabletKey.publicKey),
      name: 'Tablet',
      kind: 'ios',
      platform: 'iPadOS 26.1',
      model: 'iPad Air',
    }))!
    const phone = await t.connect()
    await phone.first
    now += 90 * DAY - 1
    await t.server.sweep()
    expect(t.devices.list()).toHaveLength(2)
    now += 1
    await t.server.sweep()
    // The phone is online, so it was seen.
    expect(t.devices.list().map((device) => device.id)).toEqual([t.phone.id])
    expect(t.activity.list(tablet.id)[0]).toMatchObject({ kind: 'removed', by: 'unseen' })
    const back = await t.connect(tabletKey)
    expect(await back.first).toEqual({ type: 'closing', reason: 'removed' })
  })

  it('are looked for every hour', async () => {
    const hour = 60 * 60 * 1000
    let now = Date.now()
    const t = await setup({ now: () => now })
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      t.server.startSweeping()
      // Age the device without replaying 90 days of hourly callbacks.
      now += 90 * DAY - hour
      await vi.advanceTimersByTimeAsync(hour)
      expect(t.devices.list()).toHaveLength(1)
      now += hour
      await vi.advanceTimersByTimeAsync(hour - 1)
      expect(t.devices.list()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(t.devices.list()).toEqual([])
      await expect
        .poll(() => t.activity.list(t.phone.id))
        .toEqual([{ kind: 'removed', by: 'unseen', at: now }])
    } finally {
      try {
        await t.server.stop('stopping')
      } finally {
        vi.useRealTimers()
      }
    }
  })
})

describe('reset', () => {
  it('removes every device, closing its sessions, and voids the code', async () => {
    const t = await setup()
    const device = await t.connect()
    await device.first
    t.openCode()
    await t.server.reset()
    expect(await device.closing).toEqual({ type: 'closing', reason: 'removed' })
    expect(t.devices.list()).toEqual([])
    expect(t.states()).toEqual(['waiting', 'void'])
    expect(t.activity.list(t.phone.id)[0]).toMatchObject({ kind: 'removed', by: 'reset' })
  })

  it('forgets the removed devices too, so each is dropped as a stranger after', async () => {
    const t = await setup({ withAgent: true })
    const tabletKey = await generateKeyPair()
    const tablet = (await t.devices.add({
      publicKey: base64(tabletKey.publicKey),
      name: 'Tablet',
      kind: 'ios',
      platform: 'iPadOS 26.1',
      model: 'iPad Air',
    }))!
    await t.server.removeDevice(tablet.id)
    await t.server.reset()
    for (const key of [t.phoneKey, tabletKey]) {
      const device = await t.connect(key)
      expect(await device.closing).toBeNull()
    }
    expect(t.server.refused).toBe(2)
    expect(t.logs).toEqual([])
    const file = JSON.parse(
      await readFile(path.join(t.agent.dir, 'remote', 'devices.json'), 'utf8'),
    )
    expect(file).toEqual({ version: 1, devices: [], removed: [] })
  })
})

describe("a device's activity", () => {
  it('names a session by the title it had at the time', async () => {
    const t = await setup({ withAgent: true })
    const device = await t.connect()
    await device.first
    const session = await device.port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
    })
    const rename = async (title: string): Promise<void> => {
      await device.port.request('sessions.rename', { sessionId: session.id, title })
      await expect.poll(() => device.port.summary(session.id)?.title).toBe(title)
    }
    await rename('Fix the login')
    await device.port.request('sessions.archive', { sessionId: session.id })
    await rename('Login, done')
    await device.port.request('sessions.delete', { sessionId: session.id })
    const sessions = () =>
      t.activity
        .list(t.phone.id)
        .flatMap((event) => ('sessionId' in event ? [[event.kind, event.title]] : []))
    await expect.poll(sessions).toEqual([
      ['session-deleted', 'Login, done'],
      ['session-archived', 'Fix the login'],
      ['session-created', null],
    ])
  })

  it('logs no new connection for a device back within minutes', async () => {
    const t = await setup()
    const first = await t.connect()
    await first.first
    first.close()
    await expect.poll(() => t.server.online()).toEqual([])
    const again = await t.connect()
    await again.first
    expect(t.activity.list(t.phone.id).map((event) => event.kind)).toEqual(['connected'])
  })
})

/** A device's call of the host's parent, which the test port only knows the agent host's way. */
function call(device: TestDevice) {
  return (method: string, params?: unknown): Promise<unknown> =>
    device.port.request(method as HostMethod, params as never)
}

describe("an owner's calls beyond its sessions", () => {
  it("reach the host's parent with the device's id, and its answers come back", async () => {
    const asked: { deviceId: string; method: string; params: unknown }[] = []
    const t = await setup({
      admin: async (deviceId, method, params) => {
        asked.push({ deviceId, method, params })
        return method === 'settings.get'
          ? { result: { git: { backgroundFetch: true } } }
          : { error: { code: 'invalid_params', message: 'A device keeps these settings itself' } }
      },
    })
    const device = await t.connect()
    await device.first
    const admin = call(device)
    expect(await admin('settings.get')).toEqual({ git: { backgroundFetch: true } })
    await expect(
      admin('settings.update', { patch: { appearance: { theme: 'dark' } } }),
    ).rejects.toMatchObject({
      code: 'invalid_params',
      message: 'A device keeps these settings itself',
    })
    expect(asked).toEqual([
      { deviceId: t.phone.id, method: 'settings.get', params: undefined },
      {
        deviceId: t.phone.id,
        method: 'settings.update',
        params: { patch: { appearance: { theme: 'dark' } } },
      },
    ])
    // Neither reached the agent host, which still takes the rest.
    expect(await device.port.request('projects.list', undefined)).toEqual([])
    const methods = t.forwarded.map((message) => (message as { method: string }).method)
    expect(methods).toEqual(['projects.list'])
  })

  it('are refused while nothing answers them', async () => {
    const t = await setup()
    const device = await t.connect()
    await device.first
    await expect(call(device)('host.info')).rejects.toMatchObject({ code: 'forbidden' })
    expect(t.forwarded).toEqual([])
    expect(t.logs).toEqual([
      `warn: Device ${t.phone.id} asked for host.info, which it may not call`,
    ])
  })

  it("answer a parent that fails with the host's own error", async () => {
    const t = await setup({ admin: () => Promise.reject(new Error('gone')) })
    const device = await t.connect()
    await device.first
    await expect(call(device)('host.info')).rejects.toMatchObject({ code: 'internal' })
    expect(t.logs).toContain(`warn: Device ${t.phone.id}'s host.info failed before answering: gone`)
  })

  it('logs classified admin error details and strips internal log lines on the wire (#8348)', async () => {
    const t = await setup({
      admin: async (_deviceId, method) => {
        if (method === 'artifacts.printPdf') {
          return {
            error: {
              code: 'unsupported',
              message: 'This artifact cannot be exported as PDF',
              log: 'Canvas artifacts do not support PDF export',
            },
          }
        }
        return { result: null }
      },
    })
    const device = await t.connect()
    await device.first
    let caught: unknown
    try {
      await call(device)('artifacts.printPdf', {
        id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
        version: 1,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({
      code: 'unsupported',
      message: 'This artifact cannot be exported as PDF',
    })
    expect((caught as { log?: unknown }).log).toBeUndefined()
    expect(t.logs).toContain(
      `warn: Device ${t.phone.id}'s artifacts.printPdf failed (unsupported): Canvas artifacts do not support PDF export`,
    )
  })
})

describe('a problem report of the host', () => {
  const request = { description: 'It froze', range: { kind: 'hour' }, extras: [], context: null }

  it("is built by the host's parent for the owner's device, never by the agent host", async () => {
    const asked: string[] = []
    const t = await setup({
      admin: async (deviceId, method) => {
        asked.push(`${deviceId} ${method}`)
        return { result: { ok: true, zip: 'UEsFBg==', files: [], size: 4 } }
      },
    })
    const device = await t.connect()
    await device.first
    expect(await call(device)('host.report', { request })).toMatchObject({ ok: true })
    expect(asked).toEqual([`${t.phone.id} host.report`])
    expect(t.forwarded).toEqual([])
  })

  it('is refused to a device while the host takes no owner calls', async () => {
    const t = await setup()
    const device = await t.connect()
    await device.first
    await expect(call(device)('host.report', { request })).rejects.toMatchObject({
      code: 'forbidden',
    })
    expect(t.forwarded).toEqual([])
  })

  it("cannot be read from the agent host's diagnostics, which it no longer answers", async () => {
    const t = await setup({ admin: async () => ({ result: null }) })
    const device = await t.connect()
    await device.first
    await expect(call(device)('diagnostics.collect')).rejects.toMatchObject({
      code: 'unknown_method',
    })
  })
})

describe("the host's events", () => {
  it('reach every owner device that is welcomed, or the one they are for', async () => {
    const t = await setup({ admin: async () => ({ result: null }) })
    const tabletKey = await generateKeyPair()
    const tablet = (await t.devices.add({
      publicKey: base64(tabletKey.publicKey),
      name: 'Tablet',
      kind: 'ios',
      platform: 'ios',
      model: 'iPad Air',
    }))!
    const phone = await t.connect()
    const pad = await t.connect(tabletKey)
    await Promise.all([phone.first, pad.first])
    const changed: HostAdminEvent = {
      type: 'remote.changed',
      status: {
        state: 'on',
        hostName: 'Studio',
        systemName: 'studio',
        devices: [],
        online: [],
        plainTextKey: false,
        direct: { state: 'off' },
      },
    }
    const pairing: HostAdminEvent = {
      type: 'remote.pairing',
      event: { codeId: 1, pairing: { state: 'void', reason: 'closed' } },
    }
    t.server.adminEvent(changed, null)
    t.server.adminEvent(pairing, tablet.id)
    // The agent host's own events, such as an agent's status, may come in between.
    await expect.poll(() => pad.port.events.filter(isHostAdminEvent)).toEqual([changed, pairing])
    await expect.poll(() => phone.port.events.filter(isHostAdminEvent)).toEqual([changed])
  })

  it('flushes queued updates.changed admin events to connected devices before stopping', async () => {
    const t = await setup()
    const phone = await t.connect()
    await phone.first
    const restarting: HostAdminEvent = {
      type: 'updates.changed',
      status: {
        state: { kind: 'ready', version: '0.1.29' },
        mode: 'install',
        readOnly: false,
        current: '0.1.28',
        updatedFrom: null,
        dismissed: null,
        restartWhenIdle: null,
        phase: 'restarting',
        requestId: 'req-1',
        initiator: { kind: 'remote', deviceId: t.phone.id, deviceName: 'Phone' },
        confirmation: null,
        hostConfirmation: null,
        outcome: null,
        progress: null,
      },
    }
    t.server.adminEvent(restarting, null)
    await t.server.flushAdminEvents()
    await t.server.stop('stopping')
    // 等待设备侧通道读完关闭前到达的帧后再断言，避免内存传输与异步解密尚未落地。
    expect(await phone.closing).toEqual({ type: 'closing', reason: 'stopping' })
    expect(phone.port.events.filter(isHostAdminEvent)).toContainEqual(restarting)
  })
})

describe("a desktop app's browser", () => {
  /** A dev server on this host's loopback, which answers every request with `body`. */
  async function devServer(body: string): Promise<number> {
    const server = net.createServer((socket) => {
      socket.once('data', () => socket.end(`HTTP/1.0 200 OK\r\n\r\n${body}`))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    return (server.address() as net.AddressInfo).port
  }

  it('opens a dev server here through a forward the agent host granted', async () => {
    const t = await setup({ withAgent: true })
    const app = await t.connect(undefined, {
      client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
      features: ['browser'],
    })
    await app.first
    const created = await app.port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
      prompt: [{ type: 'text', text: 'Open the app' }],
    })
    await app.port.untilStatus(created.id, 'ready')
    const devPort = await devServer('hello from the host')
    const answered = t.agent.host.browserCall({
      callId: 21,
      sessionId: created.id,
      tool: 'browser_navigate',
      args: { url: `http://127.0.0.1:${devPort}/` },
      projectPath: t.agent.project,
    })
    await app.port.until(() => app.port.events.some((event) => event.type === 'browser.call'))

    // A port the agent did not open stays shut; the granted one reaches the server.
    await app.send({
      type: 'forward.open',
      stream: 1,
      sessionId: created.id,
      host: '127.0.0.1',
      port: devPort + 1,
    })
    await expect.poll(() => app.cancels.map((cancel) => cancel.stream)).toEqual([1])
    expect(app.cancels[0]!.error).toMatchObject({ code: 'forbidden' })
    await app.send({
      type: 'forward.open',
      stream: 3,
      sessionId: created.id,
      host: '127.0.0.1',
      port: devPort,
    })
    await app.sendBytes(3, new TextEncoder().encode('GET / HTTP/1.0\r\n\r\n'))
    const response = new TextDecoder().decode(await app.download(3))
    expect(response).toBe('HTTP/1.0 200 OK\r\n\r\nhello from the host')

    await app.port.request('browser.answer', {
      callId: 21,
      answer: { result: { text: 'Opened the page.', value: {} } },
    })
    expect(await answered).toEqual({ result: { text: 'Opened the page.', value: {} } })

    // An id not above the last the device opened breaks the protocol.
    await app.send({
      type: 'forward.open',
      stream: 3,
      sessionId: created.id,
      host: '127.0.0.1',
      port: devPort,
    })
    expect(await app.closing).toEqual({ type: 'closing', reason: 'invalid' })
  })

  it('grants explicit companion forward_ports while still refusing undeclared ports', async () => {
    const t = await setup({ withAgent: true })
    const app = await t.connect(undefined, {
      client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
      features: ['browser'],
    })
    await app.first
    const created = await app.port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
      prompt: [{ type: 'text', text: 'Open the full-stack app' }],
    })
    await app.port.untilStatus(created.id, 'ready')

    const frontendPort = await devServer('frontend-ok')
    const backendPort = await devServer('backend-ok')
    const unapprovedPort = await devServer('secret-service')

    const answered = t.agent.host.browserCall({
      callId: 23,
      sessionId: created.id,
      tool: 'browser_navigate',
      args: {
        url: `http://127.0.0.1:${frontendPort}/`,
        forward_ports: [backendPort],
      },
      projectPath: t.agent.project,
    })
    await app.port.until(() => app.port.events.some((event) => event.type === 'browser.call'))

    // Undeclared port stays forbidden even when companion ports are present.
    await app.send({
      type: 'forward.open',
      stream: 1,
      sessionId: created.id,
      host: '127.0.0.1',
      port: unapprovedPort,
    })
    await expect.poll(() => app.cancels.map((cancel) => cancel.stream)).toEqual([1])
    expect(app.cancels[0]!.error).toMatchObject({ code: 'forbidden' })

    // Both the main port and the explicitly declared companion port work.
    await app.send({
      type: 'forward.open',
      stream: 3,
      sessionId: created.id,
      host: '127.0.0.1',
      port: frontendPort,
    })
    await app.sendBytes(3, new TextEncoder().encode('GET / HTTP/1.0\r\n\r\n'))
    expect(new TextDecoder().decode(await app.download(3))).toBe(
      'HTTP/1.0 200 OK\r\n\r\nfrontend-ok',
    )

    await app.send({
      type: 'forward.open',
      stream: 5,
      sessionId: created.id,
      host: '127.0.0.1',
      port: backendPort,
    })
    await app.sendBytes(5, new TextEncoder().encode('GET /api HTTP/1.0\r\n\r\n'))
    expect(new TextDecoder().decode(await app.download(5))).toBe(
      'HTTP/1.0 200 OK\r\n\r\nbackend-ok',
    )

    await app.port.request('browser.answer', {
      callId: 23,
      answer: { result: { text: 'Opened.', value: {} } },
    })
    expect(await answered).toEqual({ result: { text: 'Opened.', value: {} } })
  })

  it('is not one a phone’s port serves', async () => {
    const t = await setup({ withAgent: true })
    const phone = await t.connect()
    await phone.first
    const created = await phone.port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
      prompt: [{ type: 'text', text: 'Open the app' }],
    })
    await phone.port.untilStatus(created.id, 'ready')
    void t.agent.host.browserCall({
      callId: 22,
      sessionId: created.id,
      tool: 'browser_snapshot',
      args: {},
      projectPath: t.agent.project,
    })
    expect(t.agent.sent).toContainEqual(
      expect.objectContaining({ type: 'host:browser-call', callId: 22 }),
    )
    await expect(
      phone.port.request('browser.answer', {
        callId: 22,
        answer: { result: { text: 'no', value: {} } },
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    await expect(
      phone.port.request('browser.reportTabs', {
        sessionId: created.id,
        tabs: [],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('lists and streams session browser tabs to paired devices with strict isolation and cleanup', async () => {
    const t = await setup({ withAgent: true })
    const phone = await t.connect()
    await phone.first
    const app = await t.connect(undefined, {
      client: { kind: 'desktop', version: '1.0.0', platform: 'macOS 26.1' },
      features: ['browser'],
    })
    await app.first

    const s1 = await phone.port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
      prompt: [{ type: 'text', text: 'First session' }],
    })
    const s2 = await phone.port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: t.agent.project,
      prompt: [{ type: 'text', text: 'Second session' }],
    })
    await phone.port.untilStatus(s1.id, 'ready')
    await phone.port.untilStatus(s2.id, 'ready')

    // Unknown sessions and sessions with no open tabs return an empty list.
    expect(await phone.port.request('browser.tabs', { sessionId: 'missing-session' })).toEqual({
      tabs: [],
    })
    expect(await phone.port.request('browser.tabs', { sessionId: s1.id })).toEqual({ tabs: [] })

    // Host's desktop window reports tabs for s1; phone can query them and receives them on watch.
    const hostTab = {
      id: 't1',
      url: 'https://example.com/docs',
      title: 'Docs',
      active: true,
      by: 'user' as const,
      allowed: false,
    }
    t.agent.host.browserTabsChanged(s1.id, [hostTab])
    expect(await phone.port.request('browser.tabs', { sessionId: s1.id })).toEqual({
      tabs: [hostTab],
    })
    // Strict session isolation: s2 has no tabs.
    expect(await phone.port.request('browser.tabs', { sessionId: s2.id })).toEqual({ tabs: [] })

    await phone.port.request('sessions.watch', { sessionId: s1.id })
    await phone.port.until(() =>
      phone.port.events.some((event) => event.type === 'browser.tabs' && event.sessionId === s1.id),
    )

    // Subsequent updates from main push to watchers of s1; s2 updates never leak to s1 watchers.
    const hostTabUpdated = { ...hostTab, title: 'API Reference', allowed: true }
    t.agent.host.browserTabsChanged(s1.id, [hostTabUpdated])
    t.agent.host.browserTabsChanged(s2.id, [{ ...hostTab, id: 't-other', title: 'Secret' }])
    await phone.port.until(() =>
      phone.port.events.some(
        (event) =>
          event.type === 'browser.tabs' &&
          event.sessionId === s1.id &&
          event.tabs[0]?.title === 'API Reference',
      ),
    )
    expect(
      phone.port.events.some((event) => event.type === 'browser.tabs' && event.sessionId === s2.id),
    ).toBe(false)

    // Closing the host's tabs clears s1 and notifies watchers with an empty list.
    t.agent.host.browserTabsChanged(s1.id, [])
    await phone.port.until(() =>
      phone.port.events.some(
        (event) =>
          event.type === 'browser.tabs' && event.sessionId === s1.id && event.tabs.length === 0,
      ),
    )
    expect(await phone.port.request('browser.tabs', { sessionId: s1.id })).toEqual({ tabs: [] })

    // A paired desktop app can report tabs for s1; disconnecting clears them automatically.
    const remoteTab = {
      id: 't9',
      url: 'http://localhost:5173/',
      title: 'Local Dev',
      active: true,
      by: 'agent' as const,
      allowed: true,
    }
    await app.port.request('browser.reportTabs', { sessionId: s1.id, tabs: [remoteTab] })
    expect(await phone.port.request('browser.tabs', { sessionId: s1.id })).toEqual({
      tabs: [remoteTab],
    })
    await app.close()
    await expect
      .poll(() => phone.port.request('browser.tabs', { sessionId: s1.id }))
      .toEqual({ tabs: [] })
  })
})

describe('a device of another account', () => {
  const OTHER = { account: 'account-b' }

  it("is welcomed with the host's account, and turned away once it names another", async () => {
    const t = await setup({ account: 'account-a' })
    const same = await t.connect(undefined, { account: 'account-a' })
    expect(await same.first).toMatchObject({ type: 'welcome', account: 'account-a' })
    expect(t.devices.get(t.phone.id)!.account).toBe('account-a')
    same.close()

    const other = await t.connect(undefined, OTHER)
    expect(await other.first).toEqual({ type: 'closing', reason: 'other_account' })
    expect(await other.closing).toEqual({ type: 'closing', reason: 'other_account' })
    // The device list marks it, and the host was never left with a session for it.
    expect(t.devices.get(t.phone.id)!.account).toBe('account-b')
    await expect.poll(() => t.server.online()).toEqual([])
  })

  it('connects when its hello names no account, or the host is signed in to none', async () => {
    const signedOut = await setup()
    const any = await signedOut.connect(undefined, OTHER)
    expect(await any.first).toMatchObject({ type: 'welcome' })
    expect(await any.first).not.toHaveProperty('account')

    const t = await setup({ account: 'account-a' })
    const none = await t.connect()
    expect(await none.first).toMatchObject({ type: 'welcome', account: 'account-a' })
    expect(t.devices.get(t.phone.id)!.account).toBeNull()
  })

  it('cannot resume its session under another account', async () => {
    const t = await setup({ account: 'account-a' })
    const protocol = { min: 1, max: PROTOCOL_VERSION }
    const device = await t.connect(undefined, { protocol, account: 'account-a' })
    const { resume: token } = (await device.first) as { resume: string }
    device.close()
    const again = await t.connect(undefined, {
      protocol,
      account: 'account-b',
      resume: { token, received: device.received() },
    })
    expect(await again.first).toEqual({ type: 'closing', reason: 'other_account' })
  })

  it('is closed when the host signs in to another account, and works when it signs back', async () => {
    const t = await setup({ account: 'account-a' })
    const device = await t.connect(undefined, { account: 'account-a' })
    await device.first
    t.signedIn.account = 'account-b'
    t.server.accountChanged()
    expect(await device.closing).toEqual({ type: 'closing', reason: 'other_account' })

    t.signedIn.account = 'account-a'
    const back = await t.connect(undefined, { account: 'account-a' })
    expect(await back.first).toMatchObject({ type: 'welcome', account: 'account-a' })
  })

  it('pairing with the code is turned away without voiding the code or asking the owner', async () => {
    const t = await setup({ account: 'account-a' })
    const secret = t.openCode()
    const stranger = await t.connect(
      await generateKeyPair(),
      {
        client: { kind: 'ios', version: '1.0.0', platform: 'iOS 26.1' },
        device: { name: 'Their phone', model: 'iPhone 17' },
        ...OTHER,
      },
      secret,
    )
    expect(await stranger.closing).toEqual({ type: 'closing', reason: 'other_account' })
    // The code was handed back, and its asker never asked.
    expect(new Set(t.states())).toEqual(new Set(['waiting']))
    expect(t.server.refused).toBe(0)
    // No attempt was spent: the code still adds the owner's device.
    const padKey = await generateKeyPair()
    const pad = await t.connect(
      padKey,
      {
        client: { kind: 'ios', version: '1.0.0', platform: 'iPadOS 26.1' },
        device: { name: 'iPad Air', model: 'iPad Air' },
        account: 'account-a',
      },
      secret,
    )
    const asked = await t.until(1, 'confirm')
    if (asked.state !== 'confirm' || !asked.attempt) throw new Error('Expected confirm attempt')
    expect(t.pairing.answer(1, { add: true, name: 'iPad Air', attempt: asked.attempt })).toBe(true)
    expect(await pad.first).toMatchObject({ type: 'welcome', account: 'account-a' })
    expect(t.devices.get(await deviceId(padKey.publicKey))!.account).toBe('account-a')
  })

  it('asking as a device of the account is turned away before the owner hears of it', async () => {
    const t = await setup({ account: 'account-a' })
    const exchange = await deviceDiscovery(await t.discover(await generateKeyPair()))
    if (!('code' in exchange)) throw new Error('The host refused the exchange')
    const messages = heard(exchange.channel)
    await exchange.channel.send({ ...LAPTOP_HELLO, ...OTHER })
    await exchange.channel.closed
    expect(messages).toEqual([{ type: 'closing', reason: 'other_account' }])
    expect(t.discoveryEvents).toEqual([])
    // It counted as no strike: the next device of the account is asked about.
    const next = await deviceDiscovery(await t.discover(await generateKeyPair()))
    if (!('code' in next)) throw new Error('The host refused the exchange')
    await next.channel.send({ ...LAPTOP_HELLO, account: 'account-a' })
    await expect.poll(() => t.discoveryEvents.length).toBe(1)
  })
})

describe('control lane file.read and file.archive', () => {
  it('streams arbitrary files with byte ranges and directories as live ZIP archives', async () => {
    const t = await setup()
    const device = await t.connect()
    const welcome = (await device.first) as { features?: string[] }
    expect(welcome.features).toEqual(
      expect.arrayContaining([
        'file-transfer',
        'host-fs',
        'archived-sessions-lazy',
        'device-list-watch',
        'session-scope',
        'session-authorized-root',
        'session-existing-worktree',
        'manual-unread',
      ]),
    )

    const testDir = await tempFolder('kettu-file-read-')
    const samplePath = path.join(testDir, 'sample.bin')
    const sampleBytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
    await writeFile(samplePath, sampleBytes)

    const slice = (await (device.port.request as (m: string, p: unknown) => Promise<unknown>)(
      'file.read',
      { path: samplePath, offset: 10, length: 10 },
    )) as {
      kind: 'granted'
      name: string
      size: number
      offset: number
      length: number
      bytes: { $stream: number; size?: number }
    }
    expect(slice.kind).toBe('granted')
    expect(slice.name).toBe('sample.bin')
    expect(slice.size).toBe(sampleBytes.length)
    expect(slice.offset).toBe(10)
    expect(slice.length).toBe(10)
    const sliceBytes = await device.download(slice.bytes.$stream)
    expect(Buffer.from(sliceBytes).toString('utf8')).toBe('abcdefghij')

    // Directory returns is_directory for file.read
    const dirRes = await (device.port.request as (m: string, p: unknown) => Promise<unknown>)(
      'file.read',
      { path: testDir },
    )
    expect(dirRes).toEqual({ kind: 'is_directory' })

    // Live ZIP archive over control lane
    const archive = (await (device.port.request as (m: string, p: unknown) => Promise<unknown>)(
      'file.archive',
      { paths: [samplePath], archiveName: 'bundle' },
    )) as {
      kind: 'granted'
      archiveName: string
      entryCount: number
      bytes: { $stream: number; size?: number }
    }
    expect(archive.kind).toBe('granted')
    expect(archive.archiveName).toBe('bundle.zip')
    expect(archive.entryCount).toBe(1)
    const zipBuf = Buffer.from(await device.download(archive.bytes.$stream))
    expect(zipBuf.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    expect(zipBuf.includes(sampleBytes)).toBe(true)

    // Project-relative symlink escaping projectPath is rejected on file.read and file.archive
    const outsideDir = await tempFolder('kettu-file-read-outside-')
    const secretFile = path.join(outsideDir, 'secret.txt')
    await writeFile(secretFile, 'do-not-leak', 'utf8')
    await symlink(secretFile, path.join(testDir, 'escape.txt'))
    await symlink(samplePath, path.join(testDir, 'in-root.bin'))

    const okLink = (await (device.port.request as (m: string, p: unknown) => Promise<unknown>)(
      'file.read',
      { projectPath: testDir, path: 'in-root.bin', offset: 0, length: 5 },
    )) as { kind: string }
    expect(okLink.kind).toBe('granted')

    await expect(
      (device.port.request as (m: string, p: unknown) => Promise<unknown>)('file.read', {
        projectPath: testDir,
        path: 'escape.txt',
      }),
    ).rejects.toThrow(/escapes/i)
    await expect(
      (device.port.request as (m: string, p: unknown) => Promise<unknown>)('file.archive', {
        projectPath: testDir,
        paths: ['escape.txt'],
      }),
    ).rejects.toThrow(/escapes/i)
  })

  it('rejects unreadable root and nested directories in file.archive while still archiving real empty folders (#7523)', async () => {
    const t = await setup()
    const device = await t.connect()
    await device.first

    const req = device.port.request.bind(device.port) as (m: string, p: unknown) => Promise<unknown>
    const rootDir = await tempFolder('kettu-file-archive-perm-')

    // 1. Real empty directory still archives cleanly.
    const emptyDir = path.join(rootDir, 'empty-dir')
    await mkdir(emptyDir)
    const emptyRes = (await req('file.archive', { paths: [emptyDir] })) as {
      kind: 'granted'
      archiveName: string
      entryCount: number
      bytes: { $stream: number }
    }
    expect(emptyRes.kind).toBe('granted')
    expect(emptyRes.archiveName).toBe('empty-dir.zip')
    expect(emptyRes.entryCount).toBe(1)
    const emptyZip = Buffer.from(await device.download(emptyRes.bytes.$stream))
    expect(emptyZip.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    expect(emptyZip.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(true)

    // 2. Non-existent path still returns not_found.
    const missingRes = await req('file.archive', {
      paths: [path.join(rootDir, 'does-not-exist')],
    })
    expect(missingRes).toEqual({ kind: 'not_found' })

    if (process.platform === 'win32' || process.getuid?.() === 0) return

    // 3. Unreadable root directory rejects with forbidden and failing archivePath.
    const privateDir = path.join(rootDir, 'private')
    await mkdir(privateDir)
    await writeFile(path.join(privateDir, 'notes.txt'), 'secret\n', 'utf8')
    cleanups.push(async () => {
      await chmod(privateDir, 0o755).catch(() => {})
    })
    await chmod(privateDir, 0o000)
    try {
      await expect(req('file.archive', { paths: [privateDir] })).rejects.toMatchObject({
        code: 'forbidden',
        message: expect.stringContaining('private'),
        data: { archivePath: 'private', errno: 'EACCES' },
      })
    } finally {
      await chmod(privateDir, 0o755)
    }

    // 4. Unreadable nested subdirectory rejects with forbidden instead of omitting entries.
    const bundleDir = path.join(rootDir, 'bundle')
    const secretSub = path.join(bundleDir, 'secret')
    await mkdir(secretSub, { recursive: true })
    await writeFile(path.join(bundleDir, 'ok.txt'), 'ok\n', 'utf8')
    await writeFile(path.join(secretSub, 'hidden.txt'), 'hidden\n', 'utf8')
    cleanups.push(async () => {
      await chmod(secretSub, 0o755).catch(() => {})
    })
    await chmod(secretSub, 0o000)
    try {
      await expect(req('file.archive', { paths: [bundleDir] })).rejects.toMatchObject({
        code: 'forbidden',
        message: expect.stringContaining('bundle/secret'),
        data: { archivePath: 'bundle/secret', errno: 'EACCES' },
      })
    } finally {
      await chmod(secretSub, 0o755)
    }

    // 5. Failed archive calls release fileReads slots so subsequent archive calls succeed.
    const afterRes = (await req('file.archive', { paths: [bundleDir] })) as {
      kind: 'granted'
      entryCount: number
      bytes: { $stream: number }
    }
    expect(afterRes.kind).toBe('granted')
    expect(afterRes.entryCount).toBe(2)
    const afterZip = Buffer.from(await device.download(afterRes.bytes.$stream))
    expect(afterZip.includes(Buffer.from('hidden\n'))).toBe(true)
  })

  it('preserves cross-directory duplicate filenames and fails cleanly past depth 64 in file.archive (#7223, #7225)', async () => {
    const t = await setup()
    const device = await t.connect()
    await device.first

    const req = device.port.request.bind(device.port) as (m: string, p: unknown) => Promise<unknown>
    const projectDir = await tempFolder('kettu-file-archive-integrity-')

    // 1. Multi-selecting A/note.txt and B/note.txt archives both entries with distinct paths.
    await mkdir(path.join(projectDir, 'A'), { recursive: true })
    await mkdir(path.join(projectDir, 'B'), { recursive: true })
    await writeFile(path.join(projectDir, 'A', 'note.txt'), 'AAA', 'utf8')
    await writeFile(path.join(projectDir, 'B', 'note.txt'), 'BBB', 'utf8')
    await writeFile(path.join(projectDir, 'A', 'x.txt'), 'XXX', 'utf8')
    await writeFile(path.join(projectDir, 'A', 'y.txt'), 'YYY', 'utf8')

    const crossRes = (await req('file.archive', {
      projectPath: projectDir,
      paths: ['A/note.txt', 'B/note.txt'],
    })) as {
      kind: 'granted'
      archiveName: string
      entryCount: number
      bytes: { $stream: number }
    }
    expect(crossRes.kind).toBe('granted')
    expect(crossRes.entryCount).toBe(2)
    const crossZip = await JSZip.loadAsync(
      Buffer.from(await device.download(crossRes.bytes.$stream)),
    )
    expect(Object.keys(crossZip.files).sort()).toEqual(['A/note.txt', 'B/note.txt'])
    expect(await crossZip.file('A/note.txt')?.async('string')).toBe('AAA')
    expect(await crossZip.file('B/note.txt')?.async('string')).toBe('BBB')

    // Same-folder multi-select keeps clean basenames.
    const sameRes = (await req('file.archive', {
      projectPath: projectDir,
      paths: ['A/x.txt', 'A/y.txt'],
    })) as {
      kind: 'granted'
      entryCount: number
      bytes: { $stream: number }
    }
    expect(sameRes.kind).toBe('granted')
    expect(sameRes.entryCount).toBe(2)
    const sameZip = await JSZip.loadAsync(Buffer.from(await device.download(sameRes.bytes.$stream)))
    expect(Object.keys(sameZip.files).sort()).toEqual(['x.txt', 'y.txt'])
    expect(await sameZip.file('x.txt')?.async('string')).toBe('XXX')
    expect(await sameZip.file('y.txt')?.async('string')).toBe('YYY')

    // 2. Depth 64 succeeds; depth 65 rejects explicitly and releases fileReads slot.
    const deep = path.join(projectDir, 'deep')
    await mkdir(deep)
    await writeFile(path.join(deep, 'top.txt'), 'top', 'utf8')
    let cur = deep
    let d63 = deep
    for (let level = 1; level <= 64; level++) {
      cur = path.join(cur, 'd')
      await mkdir(cur)
      if (level === 63) d63 = cur
    }
    const d64 = cur
    await writeFile(path.join(d63, 'ok.txt'), 'ok', 'utf8')

    const okDepthRes = (await req('file.archive', {
      projectPath: projectDir,
      paths: ['deep'],
    })) as {
      kind: 'granted'
      entryCount: number
      bytes: { $stream: number }
    }
    expect(okDepthRes.kind).toBe('granted')
    expect(okDepthRes.entryCount).toBe(3)
    await device.download(okDepthRes.bytes.$stream)

    await writeFile(path.join(d64, 'lost.txt'), 'lost', 'utf8')
    await expect(
      req('file.archive', { projectPath: projectDir, paths: ['deep'] }),
    ).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringMatching(/depth.*64/i),
      data: {
        archivePath: `deep/${'d/'.repeat(64)}lost.txt`,
        errno: 'DEPTH_LIMIT',
      },
    })

    // Subsequent archive calls still succeed (fileReads slot was released on error).
    const afterRes = (await req('file.archive', {
      projectPath: projectDir,
      paths: ['A/note.txt'],
    })) as {
      kind: 'granted'
      entryCount: number
      bytes: { $stream: number }
    }
    expect(afterRes.kind).toBe('granted')
    expect(afterRes.entryCount).toBe(1)
    await device.download(afterRes.bytes.$stream)
  })

  it('preserves leading spaces in project-relative file.read and file.archive paths (#7228)', async () => {
    const t = await setup()
    const device = await t.connect()
    await device.first

    const req = device.port.request.bind(device.port) as (m: string, p: unknown) => Promise<unknown>
    const projectDir = await tempFolder('kettu-file-read-leading-space-')
    const outsideDir = await tempFolder('kettu-file-read-space-outside-')
    await writeFile(path.join(projectDir, ' note.txt'), 'selected', 'utf8')
    await writeFile(path.join(projectDir, 'note.txt'), 'other', 'utf8')
    await writeFile(path.join(projectDir, 'only-trimmed.txt'), 'trimmed', 'utf8')
    await writeFile(path.join(outsideDir, 'secret.txt'), 'do-not-leak', 'utf8')
    await symlink(outsideDir, path.join(projectDir, ' '))

    // file.read reads " note.txt" verbatim rather than trimming to "note.txt".
    const readSpaced = (await req('file.read', {
      projectPath: projectDir,
      path: ' note.txt',
    })) as {
      kind: 'granted'
      name: string
      bytes: { $stream: number }
    }
    expect(readSpaced.kind).toBe('granted')
    expect(readSpaced.name).toBe(' note.txt')
    expect(Buffer.from(await device.download(readSpaced.bytes.$stream)).toString('utf8')).toBe(
      'selected',
    )

    // Missing leading-space file returns not_found instead of falling back to the trimmed name.
    expect(
      await req('file.read', {
        projectPath: projectDir,
        path: ' only-trimmed.txt',
      }),
    ).toEqual({ kind: 'not_found' })

    // file.archive also archives " note.txt" verbatim.
    const archiveSpaced = (await req('file.archive', {
      projectPath: projectDir,
      paths: [' note.txt'],
    })) as {
      kind: 'granted'
      entryCount: number
      bytes: { $stream: number }
    }
    expect(archiveSpaced.kind).toBe('granted')
    expect(archiveSpaced.entryCount).toBe(1)
    const zip = await JSZip.loadAsync(
      Buffer.from(await device.download(archiveSpaced.bytes.$stream)),
    )
    expect(Object.keys(zip.files)).toEqual([' note.txt'])
    expect(await zip.file(' note.txt')?.async('string')).toBe('selected')

    // Leading-space path starting with " /" is still project-scoped and rejects symlink escapes.
    await expect(
      req('file.read', {
        projectPath: projectDir,
        path: ' /secret.txt',
      }),
    ).rejects.toThrow(/escapes/i)
  })
})

describe('structured-diff hello negotiation', () => {
  it('forwards structuredDiff to openAgentPort only when hello advertises structured-diff', async () => {
    const t = await setup()
    const legacy = await t.connect(undefined, { features: ['image-refs'] })
    await legacy.first
    expect(t.agentPorts[0]!.device.structuredDiff).toBeUndefined()
    await legacy.close()

    const modern = await t.connect(undefined, { features: ['image-refs', 'structured-diff'] })
    await modern.first
    expect(t.agentPorts[1]!.device.structuredDiff).toBe(true)
    await modern.close()
  })
})

describe('patch-image-refs hello negotiation', () => {
  it('forwards patchImageRefs to openAgentPort only when hello advertises patch-image-refs', async () => {
    const t = await setup()
    const legacy = await t.connect(undefined, { features: ['image-refs'] })
    const legacyWelcome = (await legacy.first) as { features?: string[] }
    expect(legacyWelcome.features).toContain('patch-image-refs')
    expect(t.agentPorts[0]!.device.patchImageRefs).toBeUndefined()
    await legacy.close()

    const modern = await t.connect(undefined, { features: ['image-refs', 'patch-image-refs'] })
    await modern.first
    expect(t.agentPorts[1]!.device.patchImageRefs).toBe(true)
    await modern.close()
  })
})

describe('plugin-agents hello negotiation', () => {
  it('forwards pluginAgents to openAgentPort only when hello advertises plugin-agents', async () => {
    const t = await setup()
    const older = await t.connect(undefined, { features: ['image-refs', 'plugin-pages'] })
    await older.first
    expect(t.agentPorts[0]!.device.pluginAgents).toBeUndefined()
    await older.close()

    const current = await t.connect(undefined, { features: ['plugin-agents'] })
    await current.first
    expect(t.agentPorts[1]!.device.pluginAgents).toBe(true)
    await current.close()
  })
})

describe('device-list-watch negotiation and watch lifecycle', () => {
  it('forwards deviceListWatch to openDevicePort only when hello advertises device-list-watch', async () => {
    const t = await setup({ withDevices: true })

    const legacy = await t.connect(undefined, { features: ['image-refs'] })
    await legacy.first
    await (legacy.port.request as (m: string, p: unknown) => Promise<unknown>)('devices.list', {})
    expect(t.devicePorts).toHaveLength(1)
    expect(t.devicePorts[0]!.device.deviceListWatch).toBeUndefined()
    await legacy.close()

    const modern = await t.connect(undefined, { features: ['image-refs', 'device-list-watch'] })
    await modern.first
    await (modern.port.request as (m: string, p: unknown) => Promise<unknown>)('devices.list', {})
    expect(t.devicePorts).toHaveLength(2)
    expect(t.devicePorts[1]!.device.deviceListWatch).toBe(true)
    await modern.close()
  })

  it('suspends device list watching on background pace or disconnect and restores on resume', async () => {
    const t = await setup({ withDevices: true, resumeMs: 5_000 })
    const protocol = { min: 2, max: PROTOCOL_VERSION }
    const client = await t.connect(undefined, { protocol, features: ['device-list-watch'] })
    const welcome = (await client.first) as { resume?: string }
    const req = (m: string, p: unknown): Promise<unknown> =>
      (client.port.request as (m: string, p: unknown) => Promise<unknown>)(m, p)

    // Unwatching before any device request succeeds without opening a device port.
    await expect(req('devices.unwatchList', {})).resolves.toBeNull()
    expect(t.devicePorts).toHaveLength(0)

    // Starting watch opens the device port and forwards devices.watchList.
    await expect(req('devices.watchList', {})).resolves.toBeNull()
    expect(t.devicePorts).toHaveLength(1)
    const port = t.devicePorts[0]!
    expect(port.received.map((item) => item.method)).toEqual(['devices.watchList'])

    // Background pace sends an internal unwatchList; foreground restores watchList.
    await client.send({ type: 'pace', ms: BACKGROUND_PACE_MS })
    await expect
      .poll(() => port.received.map((item) => item.method))
      .toEqual(['devices.watchList', 'devices.unwatchList'])
    await client.send({ type: 'pace', ms: 0 })
    await expect
      .poll(() => port.received.map((item) => item.method))
      .toEqual(['devices.watchList', 'devices.unwatchList', 'devices.watchList'])

    // Dropping the transport (resumable away state) immediately unwatches; resuming restores it.
    client.close()
    await expect
      .poll(() => port.received.map((item) => item.method))
      .toEqual([
        'devices.watchList',
        'devices.unwatchList',
        'devices.watchList',
        'devices.unwatchList',
      ])
    expect(port.closed).toBe(false)

    const resumed = await t.connect(undefined, {
      protocol,
      features: ['device-list-watch'],
      resume: { token: welcome.resume!, received: client.received() },
    })
    await resumed.first
    await expect
      .poll(() => port.received.map((item) => item.method))
      .toEqual([
        'devices.watchList',
        'devices.unwatchList',
        'devices.watchList',
        'devices.unwatchList',
        'devices.watchList',
      ])

    // Explicit unwatch stops watching, and ending the server session closes the device port.
    await (resumed.port.request as (m: string, p: unknown) => Promise<unknown>)(
      'devices.unwatchList',
      {},
    )
    expect(port.received.at(-1)?.method).toBe('devices.unwatchList')
    await t.server.stop('stopping')
    await expect.poll(() => port.closed).toBe(true)
  })
})
