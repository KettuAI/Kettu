// The user disconnecting this computer from a host: nothing but the user connects it again.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostConnection } from '@shared/remote/hosts'
import { generateKeyPair } from '@shared/remote/noise'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { memoryPorts, memoryTransports } from './testing/memory'

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const log = (): void => {}
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function setup(options: { startDisconnected?: boolean; disconnectHoldMs?: number } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-disconnect-'))
  const hostKey = await generateKeyPair()
  const deviceKey = await generateKeyPair()
  const devices = await DeviceStore.load(path.join(dir, 'host'), log)
  const device = (await devices.add({
    publicKey: base64(deviceKey.publicKey),
    name: 'Laptop',
    kind: 'desktop',
    platform: 'macOS',
    model: '',
  }))!
  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity: await ActivityLog.load(path.join(dir, 'host'), log),
    pairing: new PairingCodes({ hostKey: hostKey.publicKey, addresses: () => [], send: () => {} }),
    host: { name: 'Studio', platform: 'darwin', version: '1.0.0-test' },
    uploads: path.join(dir, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    changed: () => {},
    disconnectHoldMs: options.disconnectHoldMs,
    log,
  })
  const hosts = await HostStore.load(path.join(dir, 'client'), log)
  const host = (await hosts.add({
    publicKey: base64(hostKey.publicKey),
    name: 'Studio',
    platform: 'darwin',
    version: '1.0.0-test',
    deviceName: 'Laptop',
    addresses: [{ host: '127.0.0.1', port: 47821 }],
  }))!
  let dials = 0
  const states: string[] = []
  const closedPorts: string[] = []
  const client: HostClient = new HostClient({
    key: deviceKey,
    hosts,
    client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
    name: () => 'Laptop',
    openMainPort: async () => memoryPorts()[0],
    hostPortClosed: (id) => closedPorts.push(id),
    changed: () => {
      const state = client.statusOf(host.id)?.connection.state
      if (state && states.at(-1) !== state) states.push(state)
    },
    pairing: () => {},
    connect: async () => {
      dials++
      const [deviceEnd, hostEnd] = memoryTransports()
      server.accept(hostEnd, 'direct')
      return deviceEnd
    },
    ...(options.startDisconnected ? { disconnected: [host.id] } : {}),
    retryDelay: () => 5,
    networkCheckMs: null,
    log,
  })
  cleanups.push(async () => {
    await client.stop()
    await server.stop('stopping')
    await rm(dir, { recursive: true, force: true })
  })
  client.start()
  const connection = (): HostConnection => client.statusOf(host.id)!.connection
  return {
    client,
    server,
    hosts,
    host,
    device,
    connection,
    closedPorts,
    states,
    dials: () => dials,
  }
}

const DISCONNECTED = { state: 'offline', disconnected: true }
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60))

describe('disconnecting from a host', () => {
  it('ends the session, keeps the host, and stays so whatever would try it again', async () => {
    const t = await setup()
    await expect.poll(() => t.connection().state).toBe('online')
    expect(t.client.disconnect(t.host.id)).toBe(true)
    expect(t.connection()).toEqual(DISCONNECTED)
    expect(t.closedPorts).toContain(t.host.id)
    await expect.poll(() => t.server.online()).toEqual([])
    expect(t.hosts.get(t.host.id)).not.toBeNull()

    const before = t.dials()
    t.client.resume()
    t.client.retryOffline()
    t.client.accountChanged()
    t.client.setAddresses(t.host.id, [{ host: '127.0.0.1', port: 47822 }])
    await settle()
    expect(t.dials()).toBe(before)
    expect(t.connection()).toEqual(DISCONNECTED)
    await expect(
      t.client.openDataStream(t.host.id, { kind: 'core', service: 'sync' }),
    ).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(t.dials()).toBe(before)

    await t.client.reconnect(t.host.id)
    await expect.poll(() => t.connection().state).toBe('online')
  })

  it('gives up a try under way', async () => {
    const t = await setup()
    expect(t.client.disconnect(t.host.id)).toBe(true)
    await settle()
    expect(t.connection()).toEqual(DISCONNECTED)
    expect(t.server.online()).toEqual([])
  })

  it('stays disconnected when its process starts again', async () => {
    const t = await setup({ startDisconnected: true })
    await settle()
    expect(t.dials()).toBe(0)
    expect(t.connection()).toEqual(DISCONNECTED)
  })
})

describe('being disconnected by a host', () => {
  it('comes back on its own once the host takes it again', async () => {
    const t = await setup({ disconnectHoldMs: 150 })
    await expect.poll(() => t.connection().state).toBe('online')
    t.states.length = 0
    expect(await t.server.disconnectDevice(t.device.id)).toBe(true)
    expect(t.server.online()).toEqual([])
    // Read from what it went through, as a slow poll finds it online again already.
    await expect.poll(() => t.states).toContain('offline')
    await expect.poll(() => t.connection().state, { timeout: 10_000 }).toBe('online')
    // It went online once, not in and out while the host held it off.
    expect(t.states.filter((state) => state === 'online')).toHaveLength(1)
  })
})
