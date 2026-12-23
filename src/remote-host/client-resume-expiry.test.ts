import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPair } from '@shared/remote/noise'
import type { Transport } from '@shared/remote/transport'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DeviceStore } from './devices'
import { DiscoveryRequests } from './discovery'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { memoryPorts, memoryTransports } from './testing/memory'

const log = (): void => {}
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('HostClient kept-session expiry during stalled reconnect', () => {
  it('closes the kept host port and aborts the stale-resume dial when resumeMs elapses while trying', async () => {
    const hostDir = tempDir('kettu-resume-host-')
    const clientDir = tempDir('kettu-resume-client-')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()

    const devices = await DeviceStore.load(hostDir, log)
    await devices.add({
      publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
      name: 'Laptop',
      kind: 'desktop',
      platform: 'darwin',
      model: '',
    })

    const server = new RemoteServer({
      staticKey: hostKey,
      devices,
      activity: await ActivityLog.load(hostDir, log),
      pairing: new PairingCodes({
        hostKey: hostKey.publicKey,
        addresses: () => [{ host: '127.0.0.1', port: 19999 }],
        relay: () => null,
        send: () => {},
      }),
      discovery: new DiscoveryRequests({ send: () => {} }),
      host: { name: 'Studio', platform: 'darwin', version: '0.1.82' },
      uploads: path.join(hostDir, 'uploads'),
      openAgentPort: async () => memoryPorts()[0],
      relay: () => null,
      changed: () => {},
      log,
      resumeMs: 120,
    })
    cleanups.push(() => server.stop('stopping'))

    const hosts = await HostStore.load(clientDir, log)
    const known = (await hosts.add({
      publicKey: Buffer.from(hostKey.publicKey).toString('base64'),
      name: 'Studio',
      platform: 'darwin',
      version: '0.1.82',
      deviceName: 'Laptop',
      addresses: [{ host: '127.0.0.1', port: 19999 }],
    }))!

    let attempt = 0
    let activeClientTransport: Transport | null = null
    let stalledAborted = false
    let releaseAttempt3!: () => void
    const attempt3Gate = new Promise<void>((resolve) => {
      releaseAttempt3 = resolve
    })
    const openedPorts: string[] = []
    const closedPorts: string[] = []

    const client = new HostClient({
      key: deviceKey,
      hosts,
      client: { kind: 'desktop', version: '0.1.82', platform: 'macOS' },
      name: () => 'Laptop',
      openMainPort: async (hostId) => {
        openedPorts.push(hostId)
        return memoryPorts()[0]
      },
      hostPortClosed: (hostId) => {
        closedPorts.push(hostId)
      },
      changed: () => {},
      pairing: () => {},
      connect: async (_address, signal) => {
        attempt++
        if (attempt === 2) {
          // Simulate a stalled dial carrying the soon-to-expire resume token.
          return await new Promise<Transport>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                stalledAborted = true
                reject(new Error('aborted'))
              },
              { once: true },
            )
          })
        }
        if (attempt === 3) {
          await attempt3Gate
        }
        const [a, b] = memoryTransports()
        activeClientTransport = a
        server.accept(b, 'direct')
        return a
      },
      retryDelay: () => 20,
      timeoutMs: 10_000,
      resumeMs: 120,
      networkCheckMs: null,
      log,
    })
    cleanups.push(() => {
      releaseAttempt3()
      client.stop()
    })
    client.start()

    // 1. Wait for initial online session and host port.
    await vi.waitFor(
      () => {
        expect(client.statusOf(known.id)?.connection.state).toBe('online')
        expect(openedPorts).toHaveLength(1)
      },
      { timeout: 10_000 },
    )
    const closedBeforeDrop = closedPorts.length

    // 2. Drop the transport; attempt #2 starts and stalls in connect(). A timer may fire a moment
    //    before `Date.now()` gets there, which a wall clock that stands still makes certain.
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    activeClientTransport!.close()
    await vi.waitFor(() => expect(attempt).toBe(2), { timeout: 10_000 })

    // 3. Even though dial timeoutMs is 10s, resumeMs (120ms) expires the kept session promptly:
    //    closing the stale port, aborting the stale-resume dial, and starting fresh attempt #3.
    await vi.waitFor(
      () => {
        expect(closedPorts.length).toBeGreaterThan(closedBeforeDrop)
        expect(stalledAborted).toBe(true)
        expect(attempt).toBe(3)
      },
      { timeout: 10_000 },
    )
    now.mockRestore()

    // 4. Releasing attempt #3 brings the host cleanly back online on a brand-new host port.
    releaseAttempt3()
    await vi.waitFor(
      () => {
        expect(openedPorts).toHaveLength(2)
        expect(client.statusOf(known.id)?.connection.state).toBe('online')
      },
      { timeout: 10_000 },
    )
  })
})
