import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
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
 * - `--exec /bin/sleep infinity`: stays alive until killed (keepalive handle)
 * - `--exec sh -s` setup probe: prints kettu-wsl systemd + kettu-ssh system/version/host JSON
 * - `--exec sh -c "... bridge <port>"`: bridges stdio to 127.0.0.1:<port>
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
if (!args.includes('--exec') || args.includes('--')) {
  process.stderr.write('expected --exec (not --): ' + JSON.stringify(args) + '\\n');
  process.exit(2);
}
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

interface ManagedRunSpawn {
  pid: number
  version: string
  port: number
  startedAt: number
  exitedAt: number | null
}

interface ManagedWslHarnessOptions {
  dir: string
  publicKey: string
  servers: Record<string, number>
  initialVersion: string
  targetVersion: string
  sigtermExitDelayMs?: number
  installDelayMs?: number
  uninstallDelayMs?: number
  coldStartProbesBeforeReady?: number
  installShouldFail?: boolean
  uninstallResult?: 'done' | 'foreign'
  onInstallStart?: () => void
  onUninstallStart?: () => void
}

async function createManagedWslHarness(options: ManagedWslHarnessOptions) {
  let installedVersion = options.initialVersion
  let installShouldFail = options.installShouldFail ?? false
  let uninstallResult: 'done' | 'foreign' = options.uninstallResult ?? 'done'
  let coldStartProbesRemaining = 0
  const spawns: ManagedRunSpawn[] = []
  const aliveByPid = new Map<number, ManagedRunSpawn>()
  const holdSockets = new Set<net.Socket>()
  const events: Array<{
    kind: string
    at: number
    aliveManagedCount: number
    version?: string
    pid?: number
  }> = []

  const activeManaged = (): ManagedRunSpawn | null => {
    for (const spawn of aliveByPid.values()) return spawn
    return null
  }

  // TCP hold server tracks the exact lifetime of every managed `kettu run` child process.
  const holdServer = net.createServer((socket) => {
    holdSockets.add(socket)
    let own: ManagedRunSpawn | null = null
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buf += chunk
      let idx: number
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line.startsWith('start:')) continue
        const pid = Number(line.slice('start:'.length))
        const version = installedVersion
        const port = options.servers[version]!
        own = { pid, version, port, startedAt: Date.now(), exitedAt: null }
        spawns.push(own)
        aliveByPid.set(pid, own)
        if (version === options.targetVersion && options.coldStartProbesBeforeReady) {
          coldStartProbesRemaining = options.coldStartProbesBeforeReady
        }
        events.push({
          kind: 'managed-run-start',
          at: own.startedAt,
          aliveManagedCount: aliveByPid.size,
          version,
          pid,
        })
        socket.write('ack\n')
      }
    })
    socket.once('close', () => {
      holdSockets.delete(socket)
      if (own && own.exitedAt === null) {
        own.exitedAt = Date.now()
        aliveByPid.delete(own.pid)
        events.push({
          kind: 'managed-run-exit',
          at: own.exitedAt,
          aliveManagedCount: aliveByPid.size,
          version: own.version,
          pid: own.pid,
        })
      }
    })
  })
  await new Promise<void>((resolve) => holdServer.listen(0, '127.0.0.1', () => resolve()))
  const holdPort = (holdServer.address() as net.AddressInfo).port
  cleanups.push(async () => {
    for (const s of holdSockets) s.destroy()
    await new Promise<void>((resolve) => holdServer.close(() => resolve()))
  })

  // HTTP control server coordinates fake `wsl.exe` setup, install, uninstall, and bridge checks.
  const ctrlServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const json = (status: number, payload: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }

      if (req.url === '/setup') {
        const running = activeManaged()
        let host: Record<string, unknown> | null = null
        if (running) {
          if (coldStartProbesRemaining > 0) {
            coldStartProbesRemaining--
          } else {
            host = {
              publicKey: options.publicKey,
              name: 'ubuntu-wsl',
              platform: 'linux',
              version: running.version,
              port: running.port,
              service: false,
            }
          }
        }
        json(200, { installedVersion, host })
        return
      }

      if (req.url === '/bridge') {
        const { port } = JSON.parse(body) as { port: number }
        const running = activeManaged()
        const ready = running !== null && running.port === port && coldStartProbesRemaining === 0
        json(200, { allow: ready })
        return
      }

      if (req.url === '/install') {
        events.push({
          kind: 'install-start',
          at: Date.now(),
          aliveManagedCount: aliveByPid.size,
          version: installedVersion,
        })
        options.onInstallStart?.()
        if (options.installDelayMs) {
          await new Promise((r) => setTimeout(r, options.installDelayMs))
        }
        if (installShouldFail) {
          events.push({
            kind: 'install-failed',
            at: Date.now(),
            aliveManagedCount: aliveByPid.size,
          })
          json(200, { code: 1, stdout: '', stderr: 'simulated install failure\n' })
          return
        }
        installedVersion = options.targetVersion
        events.push({
          kind: 'install-done',
          at: Date.now(),
          aliveManagedCount: aliveByPid.size,
          version: installedVersion,
        })
        json(200, { code: 0, stdout: 'installed\n', stderr: '' })
        return
      }

      if (req.url === '/uninstall') {
        events.push({
          kind: 'uninstall-start',
          at: Date.now(),
          aliveManagedCount: aliveByPid.size,
        })
        options.onUninstallStart?.()
        if (options.uninstallDelayMs) {
          await new Promise((r) => setTimeout(r, options.uninstallDelayMs))
        }
        events.push({
          kind: 'uninstall-status-check',
          at: Date.now(),
          aliveManagedCount: aliveByPid.size,
        })
        if (uninstallResult === 'foreign') {
          json(200, {
            code: 1,
            stdout: 'kettu-uninstall foreign /usr/local/bin/kettu\n',
            stderr: 'not installed by Kettu\n',
          })
          return
        }
        if (aliveByPid.size > 0) {
          json(200, {
            code: 1,
            stdout: 'kettu-uninstall running\n',
            stderr: 'daemon still running\n',
          })
          return
        }
        json(200, { code: 0, stdout: 'kettu-uninstall done\n', stderr: '' })
        return
      }

      json(404, {})
    })
  })
  await new Promise<void>((resolve) => ctrlServer.listen(0, '127.0.0.1', () => resolve()))
  const ctrlPort = (ctrlServer.address() as net.AddressInfo).port
  cleanups.push(() => new Promise<void>((resolve) => ctrlServer.close(() => resolve())))

  const sigtermDelay = options.sigtermExitDelayMs ?? 0
  const scriptPath = path.join(options.dir, 'fake-managed-wsl.cjs')
  writeFileSync(
    scriptPath,
    `
const http = require('node:http');
const net = require('node:net');

const args = process.argv.slice(2);
if (!args.includes('--exec') || args.includes('--')) {
  process.stderr.write('expected --exec (not --): ' + JSON.stringify(args) + '\\n');
  process.exit(2);
}
const last = args[args.length - 1] || '';

function post(route, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload || {});
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: ${ctrlPort},
        path: route,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

if (last.includes('exec "$k" run')) {
  let exiting = false;
  const sock = net.createConnection({ host: '127.0.0.1', port: ${holdPort} }, () => {
    sock.write('start:' + process.pid + '\\n');
  });
  sock.on('close', () => process.exit(0));
  sock.on('error', () => process.exit(0));
  const delayedExit = () => {
    if (exiting) return;
    exiting = true;
    setTimeout(() => {
      sock.destroy();
      process.exit(0);
    }, ${sigtermDelay});
  };
  process.on('SIGTERM', delayedExit);
  process.stdin.on('end', () => {
    if (${sigtermDelay} === 0) process.exit(0);
  });
  setInterval(() => {}, 1000);
  return;
}

if (args.includes('/bin/sleep')) {
  setInterval(() => {}, 1000);
  process.stdin.resume();
  return;
}

if (last.includes('bridge ')) {
  const m = /bridge\\s+(\\d+)/.exec(last);
  const port = Number(m[1]);
  post('/bridge', { port })
    .then(({ allow }) => {
      if (!allow) {
        process.stderr.write('kettu bridge: cannot reach 127.0.0.1:' + port + ' (ECONNREFUSED)\\n');
        process.exit(1);
      }
      const sock = net.createConnection({ host: '127.0.0.1', port });
      sock.on('connect', () => {
        process.stdin.pipe(sock);
        sock.pipe(process.stdout);
      });
      sock.on('error', (err) => {
        process.stderr.write('kettu bridge: cannot reach 127.0.0.1:' + port + ' (' + err.code + ')\\n');
        process.exit(1);
      });
    })
    .catch(() => process.exit(1));
  return;
}

if (args.includes('sh') && args.includes('-s')) {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { stdin += c; });
  process.stdin.on('end', () => {
    if (stdin.includes('kettu-ssh system')) {
      post('/setup', {})
        .then(({ installedVersion, host }) => {
          process.stdout.write('kettu-wsl systemd 0\\n');
          process.stdout.write('kettu-ssh system Linux x86_64\\n');
          if (installedVersion) {
            process.stdout.write('kettu-ssh version ' + installedVersion + '\\n');
          }
          if (host) {
            process.stdout.write('kettu-ssh host ' + JSON.stringify(host) + '\\n');
          } else {
            process.stdout.write('kettu-ssh failed 3\\n');
          }
          process.exit(0);
        })
        .catch(() => process.exit(1));
      return;
    }
    if (stdin.includes('FAKE_WSL_INSTALL')) {
      post('/install', {})
        .then(({ code, stdout, stderr }) => {
          if (stdout) process.stdout.write(stdout);
          if (stderr) process.stderr.write(stderr);
          process.exit(code);
        })
        .catch(() => process.exit(1));
      return;
    }
    if (stdin.includes('kettu-uninstall') || stdin.includes('uninstall')) {
      post('/uninstall', {})
        .then(({ code, stdout, stderr }) => {
          if (stdout) process.stdout.write(stdout);
          if (stderr) process.stderr.write(stderr);
          process.exit(code);
        })
        .catch(() => process.exit(1));
      return;
    }
    process.exit(0);
  });
  return;
}

process.exit(0);
`,
    'utf8',
  )

  return {
    program: { command: process.execPath, args: [scriptPath] } satisfies WslProgram,
    spawns,
    events,
    aliveByPid,
    setInstalledVersion: (version: string) => {
      installedVersion = version
    },
    setInstallShouldFail: (fail: boolean) => {
      installShouldFail = fail
    },
    setUninstallResult: (next: 'done' | 'foreign') => {
      uninstallResult = next
    },
  }
}

async function startFakeDaemonServer(
  hostDir: string,
  hostKey: Awaited<ReturnType<typeof generateKeyPair>>,
  deviceKey: Awaited<ReturnType<typeof generateKeyPair>>,
  version: string,
): Promise<{ server: RemoteServer; loopback: LoopbackListener; port: number }> {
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
    host: { name: 'ubuntu-wsl', platform: 'linux', version },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    relay: () => null,
    changed: () => {},
    log,
  })
  cleanups.push(() => server.stop('stopping'))
  const loopback = await LoopbackListener.start(server, null, log)
  cleanups.push(() => loopback.stop())
  return { server, loopback, port: loopback.port! }
}

describe('HostClient non-systemd WSL 2 update & uninstall maintenance lifecycle', () => {
  it('update() suspends auto-reconnect, waits for old keepalive exit, force-restarts new version, and retries cold-start port probe', async () => {
    const oldHostDir = tempDir('kettu-wsl-old-')
    const newHostDir = tempDir('kettu-wsl-new-')
    const clientDir = tempDir('kettu-wsl-upd-')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const hostPub = Buffer.from(hostKey.publicKey).toString('base64')

    const oldDaemon = await startFakeDaemonServer(oldHostDir, hostKey, deviceKey, '0.1.80')
    const newDaemon = await startFakeDaemonServer(newHostDir, hostKey, deviceKey, '0.1.90')

    const clientRef: { current: HostClient | null } = { current: null }
    const harness = await createManagedWslHarness({
      dir: clientDir,
      publicKey: hostPub,
      servers: { '0.1.80': oldDaemon.port, '0.1.90': newDaemon.port },
      initialVersion: '0.1.80',
      targetVersion: '0.1.90',
      sigtermExitDelayMs: process.platform === 'win32' ? 0 : 80,
      installDelayMs: 220,
      coldStartProbesBeforeReady: 2,
      onInstallStart: () => {
        // Trigger external reconnect/wake paths mid-install to verify maintenance blocks them.
        clientRef.current?.resume()
        clientRef.current?.retryOffline()
      },
    })

    const hosts = await HostStore.load(clientDir, log)
    const added = (await hosts.add({
      publicKey: hostPub,
      name: 'ubuntu-wsl',
      platform: 'linux',
      version: '0.1.80',
      deviceName: 'WinBox',
      addresses: [],
      wsl: { distro: 'Ubuntu-24.04', port: oldDaemon.port, startup: 'on_launch', managedRun: true },
    }))!

    const client = new HostClient({
      key: deviceKey,
      hosts,
      wsl: harness.program,
      installScript: async () => 'FAKE_WSL_INSTALL\n',
      retryDelay: () => 25,
      wslProbeIntervalMs: 30,
      wslColdStartProbes: 8,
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
    clientRef.current = client
    cleanups.push(() => client.stop())

    client.start()
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
      expect(client.statusOf(added.id)?.version).toBe('0.1.80')
    })
    expect(harness.spawns).toHaveLength(1)
    const initialSpawn = harness.spawns[0]!
    expect(initialSpawn.version).toBe('0.1.80')

    const result = await client.manageWsl(added.id, { kind: 'update' })
    expect(result).toEqual({ ok: true })

    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
      expect(client.statusOf(added.id)?.version).toBe('0.1.90')
    })

    // Old keepalive exited BEFORE install started, and zero old-version respawns occurred mid-install.
    const installStart = harness.events.find((e) => e.kind === 'install-start')
    const installDone = harness.events.find((e) => e.kind === 'install-done')
    expect(installStart).toBeDefined()
    expect(installDone).toBeDefined()
    expect(installStart!.aliveManagedCount).toBe(0)
    expect(installDone!.aliveManagedCount).toBe(0)
    expect(initialSpawn.exitedAt).not.toBeNull()
    expect(initialSpawn.exitedAt!).toBeLessThanOrEqual(installStart!.at)

    // Exactly two managed-run spawns total: initial 0.1.80 and post-update 0.1.90.
    expect(harness.spawns.map((s) => s.version)).toEqual(['0.1.80', '0.1.90'])
    expect(harness.spawns[1]!.pid).not.toBe(initialSpawn.pid)
    expect(hosts.get(added.id)?.wsl?.port).toBe(newDaemon.port)
    expect(hosts.get(added.id)?.wsl?.managedRun).toBe(true)
  })

  it('wakeWsl(..., { forceRestartKeepalive: true }) restarts keepalive instead of short-circuiting on an open session', async () => {
    const oldHostDir = tempDir('kettu-wsl-force-old-')
    const newHostDir = tempDir('kettu-wsl-force-new-')
    const clientDir = tempDir('kettu-wsl-force-client-')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const hostPub = Buffer.from(hostKey.publicKey).toString('base64')

    const oldDaemon = await startFakeDaemonServer(oldHostDir, hostKey, deviceKey, '0.1.80')
    const newDaemon = await startFakeDaemonServer(newHostDir, hostKey, deviceKey, '0.1.90')

    const harness = await createManagedWslHarness({
      dir: clientDir,
      publicKey: hostPub,
      servers: { '0.1.80': oldDaemon.port, '0.1.90': newDaemon.port },
      initialVersion: '0.1.80',
      targetVersion: '0.1.90',
      coldStartProbesBeforeReady: 1,
    })

    const hosts = await HostStore.load(clientDir, log)
    const added = (await hosts.add({
      publicKey: hostPub,
      name: 'ubuntu-wsl',
      platform: 'linux',
      version: '0.1.80',
      deviceName: 'WinBox',
      addresses: [],
      wsl: { distro: 'Ubuntu-24.04', port: oldDaemon.port, startup: 'on_launch', managedRun: true },
    }))!

    const client = new HostClient({
      key: deviceKey,
      hosts,
      wsl: harness.program,
      retryDelay: () => 25,
      wslProbeIntervalMs: 30,
      wslColdStartProbes: 8,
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

    client.start()
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
      expect(client.statusOf(added.id)?.version).toBe('0.1.80')
    })

    // Disk binary changed while session is still open; forceRestartKeepalive must not short-circuit.
    harness.setInstalledVersion('0.1.90')
    await client.wakeWsl(added.id, { forceRestartKeepalive: true })

    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
      expect(client.statusOf(added.id)?.version).toBe('0.1.90')
    })
    expect(harness.spawns.map((s) => s.version)).toEqual(['0.1.80', '0.1.90'])
    expect(harness.spawns[0]!.exitedAt).not.toBeNull()
    expect(hosts.get(added.id)?.wsl?.port).toBe(newDaemon.port)
  })

  it('update() failure cleanly lifts maintenance suspension for both active and paused hosts', async () => {
    const oldHostDir = tempDir('kettu-wsl-fail-host-')
    const clientDir = tempDir('kettu-wsl-fail-client-')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const hostPub = Buffer.from(hostKey.publicKey).toString('base64')

    const oldDaemon = await startFakeDaemonServer(oldHostDir, hostKey, deviceKey, '0.1.80')
    const harness = await createManagedWslHarness({
      dir: clientDir,
      publicKey: hostPub,
      servers: { '0.1.80': oldDaemon.port, '0.1.90': oldDaemon.port },
      initialVersion: '0.1.80',
      targetVersion: '0.1.90',
      installDelayMs: 120,
      installShouldFail: true,
    })

    const hosts = await HostStore.load(clientDir, log)
    const added = (await hosts.add({
      publicKey: hostPub,
      name: 'ubuntu-wsl',
      platform: 'linux',
      version: '0.1.80',
      deviceName: 'WinBox',
      addresses: [],
      wsl: { distro: 'Ubuntu-24.04', port: oldDaemon.port, startup: 'on_launch', managedRun: true },
    }))!

    let throwPlanError = false
    const client = new HostClient({
      key: deviceKey,
      hosts,
      wsl: harness.program,
      installScript: async () => {
        if (throwPlanError) throw new Error('simulated release fetch error')
        return 'FAKE_WSL_INSTALL\n'
      },
      retryDelay: () => 25,
      wslProbeIntervalMs: 30,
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

    client.start()
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
    })

    // 1. Active host: install script fails, maintenance lifts, and host reconnects cleanly.
    const failedRes = await client.manageWsl(added.id, { kind: 'update' })
    expect(failedRes.ok).toBe(false)
    if (!failedRes.ok) expect(failedRes.reason).toBe('wsl_install')
    const installFailed = harness.events.find((e) => e.kind === 'install-failed')
    expect(installFailed?.aliveManagedCount).toBe(0)

    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
    })

    // 2. Active host: installPlan throws, finally lifts maintenance and host reconnects cleanly.
    throwPlanError = true
    const thrownRes = await client.manageWsl(added.id, { kind: 'update' })
    expect(thrownRes.ok).toBe(false)
    if (!thrownRes.ok) expect(thrownRes.reason).toBe('wsl_install')
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
    })
    throwPlanError = false

    // 3. Disconnected host: failing update stays disconnected, and explicit wake works afterward.
    expect(await client.manageWsl(added.id, { kind: 'disconnect' })).toEqual({ ok: true })
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      wslPaused: 'disconnected',
    })

    const failedWhilePaused = await client.manageWsl(added.id, { kind: 'update' })
    expect(failedWhilePaused.ok).toBe(false)
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      wslPaused: 'disconnected',
    })

    expect(await client.manageWsl(added.id, { kind: 'wake' })).toEqual({ ok: true })
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
    })
  })

  it('uninstall() suspends auto-reconnect and waits for keepalive exit to avoid uninstall_running, and recovers on rollback', async () => {
    const hostDir = tempDir('kettu-wsl-uninst-host-')
    const clientDir = tempDir('kettu-wsl-uninst-client-')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const hostPub = Buffer.from(hostKey.publicKey).toString('base64')

    const daemon = await startFakeDaemonServer(hostDir, hostKey, deviceKey, '0.1.90')
    const clientRef: { current: HostClient | null } = { current: null }
    const harness = await createManagedWslHarness({
      dir: clientDir,
      publicKey: hostPub,
      servers: { '0.1.90': daemon.port },
      initialVersion: '0.1.90',
      targetVersion: '0.1.90',
      sigtermExitDelayMs: process.platform === 'win32' ? 0 : 80,
      uninstallDelayMs: 220,
      uninstallResult: 'foreign',
      onUninstallStart: () => {
        // Trigger wake/retry mid-uninstall to verify maintenance prevents respawning `kettu run`.
        clientRef.current?.resume()
        clientRef.current?.retryOffline()
      },
    })

    const trackedPids = new Set<number>()
    const hosts = await HostStore.load(clientDir, log)
    const added = (await hosts.add({
      publicKey: hostPub,
      name: 'ubuntu-wsl',
      platform: 'linux',
      version: '0.1.90',
      deviceName: 'WinBox',
      addresses: [],
      wsl: { distro: 'Ubuntu-24.04', port: daemon.port, startup: 'on_launch', managedRun: true },
    }))!

    const client = new HostClient({
      key: deviceKey,
      hosts,
      wsl: harness.program,
      onWslPid: (pid, alive) => {
        if (alive) trackedPids.add(pid)
        else trackedPids.delete(pid)
      },
      retryDelay: () => 25,
      wslProbeIntervalMs: 30,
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
    clientRef.current = client
    cleanups.push(() => client.stop())

    client.start()
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
    })

    // 1. Rollback case: uninstall fails (foreign), host is kept and reconnects after maintenance ends.
    const rollbackRes = await client.manageWsl(added.id, { kind: 'uninstall', data: false })
    expect(rollbackRes.ok).toBe(false)
    if (!rollbackRes.ok) expect(rollbackRes.reason).toBe('uninstall_foreign')
    expect(hosts.get(added.id)).not.toBeNull()
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
    })

    // 2. Success case: old keepalive exits before uninstall runs, no respawn occurs during slow logout.
    harness.setUninstallResult('done')
    const spawnsBeforeSuccess = harness.spawns.length
    const prevSpawn = harness.spawns[harness.spawns.length - 1]!
    const okRes = await client.manageWsl(added.id, { kind: 'uninstall', data: false })
    expect(okRes).toEqual({ ok: true })

    const uninstallStarts = harness.events.filter((e) => e.kind === 'uninstall-start')
    const statusChecks = harness.events.filter((e) => e.kind === 'uninstall-status-check')
    const lastStart = uninstallStarts[uninstallStarts.length - 1]!
    const lastCheck = statusChecks[statusChecks.length - 1]!
    expect(lastStart.aliveManagedCount).toBe(0)
    expect(lastCheck.aliveManagedCount).toBe(0)
    expect(prevSpawn.exitedAt).not.toBeNull()
    expect(prevSpawn.exitedAt!).toBeLessThanOrEqual(lastStart.at)

    // Host removed and no keepalive respawned during or after uninstall.
    expect(hosts.list()).toHaveLength(0)
    expect(harness.spawns).toHaveLength(spawnsBeforeSuccess)
    await new Promise((r) => setTimeout(r, 80))
    expect(harness.spawns).toHaveLength(spawnsBeforeSuccess)
    expect(trackedPids.size).toBe(0)
  })
})
