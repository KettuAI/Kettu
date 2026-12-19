import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostPairingState } from '@shared/remote/hosts'
import { generateKeyPair } from '@shared/remote/noise'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DeviceStore } from './devices'
import { DiscoveryRequests } from './discovery'
import { HostStore } from './hosts'
import { LoopbackListener } from './loopback'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { memoryPorts } from './testing/memory'
import type { WslProgram } from './wsl'

const log = (): void => {}
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/**
 * Creates a fake `wsl.exe` Node script supporting:
 * - `exec /bin/sleep infinity`: stays alive until killed (keepalive handle)
 * - `sh -s` setup probe: prints kettu-wsl systemd + kettu-ssh system/version/host JSON
 * - `sh -c "... bridge <port>"`: bridges stdio to 127.0.0.1:<port>
 */
function makeFakeWslProgram(
  dir: string,
  hostInfo: { publicKey: string; port: number; version: string },
): WslProgram {
  const scriptPath = path.join(dir, 'fake-wsl.cjs')
  writeFileSync(
    scriptPath,
    `
const net = require('node:net');
const args = process.argv.slice(2);
const info = ${JSON.stringify(hostInfo)};
if (args.includes('/bin/sleep')) {
  setInterval(() => {}, 1000);
  process.stdin.resume();
  return;
}
const last = args[args.length - 1] || '';
if (last.includes('bridge ')) {
  const m = /bridge\\s+(\\d+)/.exec(last);
  const port = Number(m[1]);
  const sock = net.createConnection({ host: '127.0.0.1', port });
  sock.on('connect', () => {
    process.stdin.pipe(sock);
    sock.pipe(process.stdout);
  });
  sock.on('error', (err) => {
    process.stderr.write('kettu bridge: cannot reach 127.0.0.1:' + port + ' (' + err.code + ')\\n');
    process.exit(1);
  });
  return;
}
if (args.includes('sh') && args.includes('-s')) {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { stdin += c; });
  process.stdin.on('end', () => {
    if (stdin.includes('kettu-ssh system')) {
      process.stdout.write('kettu-wsl systemd 1\\n');
      process.stdout.write('kettu-ssh system Linux x86_64\\n');
      process.stdout.write('kettu-ssh version ' + info.version + '\\n');
      process.stdout.write('kettu-ssh host ' + JSON.stringify({
        publicKey: info.publicKey,
        name: 'ubuntu-wsl',
        platform: 'linux',
        version: info.version,
        port: info.port,
        service: true,
      }) + '\\n');
      process.exit(0);
    }
    process.exit(0);
  });
  return;
}
process.exit(0);
`,
    'utf8',
  )
  return { command: process.execPath, args: [scriptPath] }
}

describe('HostClient local WSL 2 lifecycle & in-place linking', () => {
  it('enforces startup policy (on_demand idle vs on_launch), manual disconnect vs wake, and resume boundaries', async () => {
    const hostDir = tempDir('kettu-wsl-host-')
    const clientDir = tempDir('kettu-wsl-client-')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const hostPub = Buffer.from(hostKey.publicKey).toString('base64')

    const devices = await DeviceStore.load(hostDir, log)
    await devices.add({
      publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
      name: 'WinBox',
      kind: 'desktop',
      platform: 'win32',
      model: '',
    })

    const server = new RemoteServer({
      staticKey: hostKey,
      devices,
      activity: await ActivityLog.load(hostDir, log),
      pairing: new PairingCodes({
        hostKey: hostKey.publicKey,
        addresses: () => [],
        relay: () => null,
        send: () => {},
      }),
      discovery: new DiscoveryRequests({ send: () => {} }),
      host: { name: 'ubuntu-wsl', platform: 'linux', version: '0.1.90' },
      uploads: path.join(hostDir, 'uploads'),
      openAgentPort: async () => memoryPorts()[0],
      relay: () => null,
      changed: () => {},
      log,
    })
    cleanups.push(() => server.stop('stopping'))

    const loopback = await LoopbackListener.start(server, null, log)
    cleanups.push(() => loopback.stop())
    const port = loopback.port!

    const wsl = makeFakeWslProgram(clientDir, { publicKey: hostPub, port, version: '0.1.90' })
    const trackedPids = new Set<number>()

    const hosts = await HostStore.load(clientDir, log)
    const added = (await hosts.add({
      publicKey: hostPub,
      name: 'ubuntu-wsl',
      platform: 'linux',
      version: '0.1.90',
      deviceName: 'WinBox',
      addresses: [],
      wsl: { distro: 'Ubuntu-24.04', port, startup: 'on_demand' },
    }))!

    const client = new HostClient({
      key: deviceKey,
      hosts,
      wsl,
      onWslPid: (pid, alive) => {
        if (alive) trackedPids.add(pid)
        else trackedPids.delete(pid)
      },
      client: { kind: 'desktop', version: '0.1.90', platform: 'win32' },
      name: () => 'WinBox',
      account: () => null,
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: () => {},
      log,
      networkCheckMs: null,
      autoHealMs: null,
    })
    cleanups.push(() => client.stop())

    // 1. on_demand starts idle without spawning wsl.exe; resume() must not auto-wake it.
    client.start()
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      wslPaused: 'idle',
    })
    expect(trackedPids.size).toBe(0)
    client.resume()
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      wslPaused: 'idle',
    })
    expect(trackedPids.size).toBe(0)

    // 2. Switching startup policy to on_launch wakes and connects with active keepalive PID.
    const setRes = await client.manageWsl(added.id, { kind: 'startup', startup: 'on_launch' })
    expect(setRes).toEqual({ ok: true })
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
    })
    expect(trackedPids.size).toBeGreaterThan(0)

    // 3. Explicit disconnect drops session, releases keepalive, and suppresses resume().
    const discRes = await client.manageWsl(added.id, { kind: 'disconnect' })
    expect(discRes).toEqual({ ok: true })
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      wslPaused: 'disconnected',
    })
    await vi.waitFor(() => expect(trackedPids.size).toBe(0))
    client.resume()
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      wslPaused: 'disconnected',
    })

    // 4. Explicit wake reconnects cleanly.
    const wakeRes = await client.manageWsl(added.id, { kind: 'wake' })
    expect(wakeRes).toEqual({ ok: true })
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
    })
    expect(trackedPids.size).toBeGreaterThan(0)

    // 5. Stopping client releases all wsl.exe handles.
    await client.stop()
    await vi.waitFor(() => expect(trackedPids.size).toBe(0))
  })

  it('addWsl links an already manually-paired host in place by publicKey without duplicating it', async () => {
    const hostDir = tempDir('kettu-wsl-link-host-')
    const clientDir = tempDir('kettu-wsl-link-client-')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const hostPub = Buffer.from(hostKey.publicKey).toString('base64')

    const devices = await DeviceStore.load(hostDir, log)
    await devices.add({
      publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
      name: 'WinBox',
      kind: 'desktop',
      platform: 'win32',
      model: '',
    })

    const server = new RemoteServer({
      staticKey: hostKey,
      devices,
      activity: await ActivityLog.load(hostDir, log),
      pairing: new PairingCodes({
        hostKey: hostKey.publicKey,
        addresses: () => [],
        relay: () => null,
        send: () => {},
      }),
      discovery: new DiscoveryRequests({ send: () => {} }),
      host: { name: 'ubuntu-wsl', platform: 'linux', version: '0.1.90' },
      uploads: path.join(hostDir, 'uploads'),
      openAgentPort: async () => memoryPorts()[0],
      relay: () => null,
      changed: () => {},
      log,
    })
    cleanups.push(() => server.stop('stopping'))

    const loopback = await LoopbackListener.start(server, null, log)
    cleanups.push(() => loopback.stop())
    const port = loopback.port!

    const wsl = makeFakeWslProgram(clientDir, { publicKey: hostPub, port, version: '0.1.90' })
    const hosts = await HostStore.load(clientDir, log)

    // Pre-existing manually paired host (via `kettu pair`, no `wsl` route yet, custom displayName).
    const existing = (await hosts.add({
      publicKey: hostPub,
      name: 'ubuntu-wsl',
      displayName: 'My Work Ubuntu',
      platform: 'linux',
      version: '0.1.90',
      deviceName: 'WinBox',
      addresses: [{ host: '172.25.0.10', port: 4567 }],
    }))!

    const events: HostPairingState[] = []
    const client = new HostClient({
      key: deviceKey,
      hosts,
      wsl,
      client: { kind: 'desktop', version: '0.1.90', platform: 'win32' },
      name: () => 'WinBox',
      account: () => null,
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: (_pairId, state) => events.push(state),
      log,
      networkCheckMs: null,
      autoHealMs: null,
    })
    cleanups.push(() => client.stop())

    client.addWsl(1, 'Ubuntu-24.04', 'on_launch', 'Win')

    await vi.waitFor(() => {
      expect(events.some((e) => e.state === 'added')).toBe(true)
    })

    const addedEvent = events.find((e) => e.state === 'added')
    expect(addedEvent?.state).toBe('added')
    if (addedEvent?.state === 'added') {
      expect(addedEvent.updated).toBe(true)
      expect(addedEvent.host.id).toBe(existing.id)
      expect(addedEvent.host.displayName).toBe('My Work Ubuntu')
      expect(addedEvent.host.wsl).toEqual({
        distro: 'Ubuntu-24.04',
        port,
        startup: 'on_launch',
      })
    }
    // Must not duplicate the host entry.
    expect(hosts.list()).toHaveLength(1)
  })
})
