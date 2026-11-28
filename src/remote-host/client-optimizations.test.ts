// Tests for desktop HostClient remote optimizations: negotiating TOOL_DIGESTS_FEATURE and
// syncing outbound patch pace across connected, newly connected, and resumed remote sessions.

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PortChannel } from '@shared/port-channel'
import type { PortDevice } from '@shared/remote/device'
import { generateKeyPair } from '@shared/remote/noise'
import { TOOL_DIGESTS_FEATURE, type DirectAddress } from '@shared/remote/protocol'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DeviceStore } from './devices'
import { DiscoveryRequests } from './discovery'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { memoryPorts, memoryTransports } from './testing/memory'

const ADDR: DirectAddress = { host: '127.0.0.1', port: 47991 }
const log = (): void => {}
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-client-opt-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for condition')
}

async function setupPair(options: { initialPaceMs?: number } = {}) {
  const hostDir = tempDir()
  const clientDir = tempDir()
  const hostKey = await generateKeyPair()
  const deviceKey = await generateKeyPair()

  const devices = await DeviceStore.load(hostDir, log)
  await devices.add({
    publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
    name: 'Desktop',
    kind: 'desktop',
    platform: 'darwin',
    model: '',
  })

  const openedDevices: PortDevice[] = []
  let hostAgentPort: PortChannel | null = null
  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity: await ActivityLog.load(hostDir, log),
    pairing: new PairingCodes({ hostKey: hostKey.publicKey, addresses: () => [], send: () => {} }),
    discovery: new DiscoveryRequests({ send: () => {} }),
    host: { name: 'Mac Studio', platform: 'darwin', version: '0.1.36' },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async (device) => {
      openedDevices.push(device)
      const [serverSide, agentSide] = memoryPorts()
      hostAgentPort = agentSide
      return serverSide
    },
    terminal: false,
    openTerminalPort: async () => null,
    changed: () => {},
    log,
  })
  cleanups.push(() => server.stop('stopping'))

  const hosts = await HostStore.load(clientDir, log)
  const known = await hosts.add({
    publicKey: Buffer.from(hostKey.publicKey).toString('base64'),
    name: 'Mac Studio',
    platform: 'darwin',
    version: '0.1.36',
    addresses: [ADDR],
    deviceName: 'Desktop',
  })

  const mainEvents: unknown[] = []
  const transports: ReturnType<typeof memoryTransports>[0][] = []
  const client = new HostClient({
    key: deviceKey,
    hosts,
    client: { kind: 'desktop', version: '0.1.36', platform: 'darwin' },
    name: () => 'Desktop',
    openMainPort: async () => {
      const [clientSide, mainSide] = memoryPorts()
      mainSide.onMessage((msg) => mainEvents.push(msg))
      return clientSide
    },
    changed: () => {},
    pairing: () => {},
    connect: async () => {
      const [clientTransport, serverTransport] = memoryTransports()
      transports.push(clientTransport)
      server.accept(serverTransport, 'direct')
      return clientTransport
    },
    retryDelay: () => 20,
    networkCheckMs: null,
    log,
  })
  cleanups.push(() => client.stop())
  if (options.initialPaceMs !== undefined) client.setPace(options.initialPaceMs)
  client.start()

  await waitFor(() =>
    client.list().some((h) => h.id === known!.id && h.connection.state === 'online'),
  )
  await waitFor(() => hostAgentPort !== null)

  return {
    client,
    server,
    known: known!,
    openedDevices,
    hostAgentPort: () => hostAgentPort!,
    mainEvents,
    dropCurrentTransport: () => transports.at(-1)?.close(),
  }
}

describe('HostClient remote optimizations', () => {
  it('negotiates TOOL_DIGESTS_FEATURE in hello and opens remote agent port with toolDigests', async () => {
    const { client, openedDevices } = await setupPair()

    expect(client.hello().features).toContain(TOOL_DIGESTS_FEATURE)
    expect(openedDevices).toHaveLength(1)
    expect(openedDevices[0]!.toolDigests).toBe(true)
  })

  it('paces remote patches while hidden (250ms) and restores immediate delivery (0ms) when shown', async () => {
    const { client, hostAgentPort, mainEvents } = await setupPair()

    const pushPatch = (seq: number, text: string): void => {
      hostAgentPort().send({
        type: 'event',
        event: {
          type: 'session.patches',
          batch: {
            sessionId: 's1',
            seq,
            patches: [{ op: 'entry.appendText', id: 'e1', text }],
          },
        },
      })
    }

    const patchBatches = () =>
      mainEvents.filter(
        (m) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: unknown; event?: { type?: unknown } }).type === 'event' &&
          (m as { event?: { type?: unknown } }).event?.type === 'session.patches',
      )

    // Enable 250ms pace and wait briefly so the server receives the pace frame.
    client.setPace(250)
    await new Promise((resolve) => setTimeout(resolve, 40))

    // First batch sends immediately and arms the 250ms pace window; bursts within 250ms coalesce.
    pushPatch(1, 'a')
    await waitFor(() => patchBatches().length === 1)

    pushPatch(2, 'b')
    pushPatch(3, 'c')
    pushPatch(4, 'd')
    await new Promise((resolve) => setTimeout(resolve, 60))
    // Still held by the 250ms pace window.
    expect(patchBatches()).toHaveLength(1)

    // Restoring 0ms pace flushes coalesced patches immediately without waiting the full 250ms.
    client.setPace(0)
    await waitFor(() => patchBatches().length === 2)
    const second = (
      patchBatches()[1] as {
        event: { batch: { from: number; seq: number; patches: { text: string }[] } }
      }
    ).event.batch
    expect(second.from).toBe(2)
    expect(second.seq).toBe(4)
    expect(second.patches).toEqual([{ op: 'entry.appendText', id: 'e1', text: 'bcd' }])
  })

  it('applies initial hidden pace on connect and resets pace to 0ms when resuming after showing', async () => {
    const { client, hostAgentPort, mainEvents, dropCurrentTransport } = await setupPair({
      initialPaceMs: 250,
    })

    const patchBatches = () =>
      mainEvents.filter(
        (m) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: unknown; event?: { type?: unknown } }).type === 'event' &&
          (m as { event?: { type?: unknown } }).event?.type === 'session.patches',
      )

    const pushPatch = (seq: number, text: string): void => {
      hostAgentPort().send({
        type: 'event',
        event: {
          type: 'session.patches',
          batch: {
            sessionId: 's1',
            seq,
            patches: [{ op: 'entry.appendText', id: 'e1', text }],
          },
        },
      })
    }

    // Wait briefly for the post-welcome pace message to reach the server.
    await new Promise((resolve) => setTimeout(resolve, 40))
    pushPatch(1, 'a')
    await waitFor(() => patchBatches().length === 1)
    pushPatch(2, 'b')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(patchBatches()).toHaveLength(1)

    // Drop the transport while hidden, then restore visibility (pace 0ms) before reconnect resumes.
    dropCurrentTransport()
    client.setPace(0)

    // Once resumed with pace 0ms, pending and new patches flush immediately.
    await waitFor(() => patchBatches().length >= 2)
    const before = patchBatches().length
    pushPatch(3, 'c')
    await waitFor(() => patchBatches().length === before + 1)
    pushPatch(4, 'd')
    await waitFor(() => patchBatches().length === before + 2)
  })
})
