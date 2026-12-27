import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPair } from '@shared/remote/noise'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DeviceStore } from './devices'
import { DiscoveryRequests } from './discovery'
import { HostStore } from './hosts'
import { LoopbackListener } from './loopback'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import type { SshProgram } from './ssh'
import { memoryPorts } from './testing/memory'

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

function readLog(filePath: string): string[] {
  try {
    return readFileSync(filePath, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
  } catch {
    return []
  }
}

/**
 * Creates a fake `ssh` Node script supporting `-W host:port` stdio forwarding and `sh -s` setup
 * probes while recording every invocation to `logPath`.
 */
function makeFakeSshProgram(
  dir: string,
  hostInfo: { publicKey: string; port: number; version: string },
  logPath: string,
): SshProgram {
  const scriptPath = path.join(dir, 'fake-ssh.cjs')
  writeFileSync(
    scriptPath,
    `
const fs = require('node:fs');
const net = require('node:net');
const args = process.argv.slice(2);
const info = ${JSON.stringify(hostInfo)};
const logPath = ${JSON.stringify(logPath)};
const wIdx = args.indexOf('-W');
if (wIdx !== -1) {
  const target = args[wIdx + 1] || '';
  fs.appendFileSync(logPath, 'forward:' + target + '\\n');
  const port = Number(target.split(':').pop());
  const sock = net.createConnection({ host: '127.0.0.1', port });
  sock.on('connect', () => {
    process.stdin.pipe(sock);
    sock.pipe(process.stdout);
  });
  sock.on('close', () => process.exit(0));
  sock.on('error', () => {
    process.stderr.write('channel 0: open failed: connect failed: Connection refused\\n');
    process.exit(255);
  });
  process.stdin.on('end', () => sock.end());
  return;
}
fs.appendFileSync(logPath, 'cmd:' + (args[args.length - 1] || '') + '\\n');
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  if (stdin.includes('kettu-ssh system')) {
    process.stdout.write('kettu-ssh system Linux x86_64\\n');
    process.stdout.write('kettu-ssh version ' + info.version + '\\n');
    process.stdout.write('kettu-ssh host ' + JSON.stringify({
      publicKey: info.publicKey,
      name: 'cloud-sandbox',
      platform: 'linux',
      version: info.version,
      port: info.port,
      service: true,
    }) + '\\n');
  }
  process.exit(0);
});
`,
    'utf8',
  )
  return { command: process.execPath, args: [scriptPath] }
}

async function createSshServer(
  hostDir: string,
  hostKey: Awaited<ReturnType<typeof generateKeyPair>>,
  devicePub: string,
  options?: {
    getSessions?: () => unknown[]
    onAgentPort?: (hostEnd: ReturnType<typeof memoryPorts>[1]) => void
  },
) {
  const devices = await DeviceStore.load(hostDir, log)
  await devices.add({
    publicKey: devicePub,
    name: 'MacBook',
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
      addresses: () => [],
      relay: () => null,
      send: () => {},
    }),
    discovery: new DiscoveryRequests({ send: () => {} }),
    host: { name: 'cloud-sandbox', platform: 'linux', version: '0.1.90' },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async () => {
      const [remoteEnd, hostEnd] = memoryPorts()
      hostEnd.onMessage((msg) => {
        const req = msg as { type?: string; id?: number; method?: string }
        if (req?.type === 'request' && req.method === 'sessions.list') {
          hostEnd.send({ type: 'response', id: req.id, result: options?.getSessions?.() ?? [] })
        }
      })
      options?.onAgentPort?.(hostEnd)
      return remoteEnd
    },
    relay: () => null,
    changed: () => {},
    log,
  })
  const loopback = await LoopbackListener.start(server, null, log)
  return { server, loopback, port: loopback.port! }
}

describe('HostClient SSH startup mode and disconnect lifecycle', () => {
  it('enforces on_demand standby, manual disconnect, sandbox drop without reconnect, and address change preservation', async () => {
    const hostDir = tempDir('kettu-ssh-host-')
    const clientDir = tempDir('kettu-ssh-client-')
    const logPath = path.join(clientDir, 'ssh-calls.log')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const hostPub = Buffer.from(hostKey.publicKey).toString('base64')
    const devicePub = Buffer.from(deviceKey.publicKey).toString('base64')

    const { server, loopback, port } = await createSshServer(hostDir, hostKey, devicePub)
    cleanups.push(() => loopback.stop())
    cleanups.push(() => server.stop('stopping'))

    const ssh = makeFakeSshProgram(
      clientDir,
      { publicKey: hostPub, port, version: '0.1.90' },
      logPath,
    )
    const hosts = await HostStore.load(clientDir, log)
    const added = (await hosts.add({
      publicKey: hostPub,
      name: 'cloud-sandbox',
      platform: 'linux',
      version: '0.1.90',
      deviceName: 'MacBook',
      addresses: [],
      ssh: { target: 'dev@sandbox', port, startup: 'on_demand' },
    }))!

    const client = new HostClient({
      key: deviceKey,
      hosts,
      ssh,
      client: { kind: 'desktop', version: '0.1.90', platform: 'darwin' },
      name: () => 'MacBook',
      account: () => null,
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: () => {},
      log,
      retryDelay: () => 20,
      networkCheckMs: null,
      autoHealMs: null,
    })
    cleanups.push(() => client.stop())

    // 1. on_demand starts in standby without spawning ssh; resume() and retryOffline() must not wake it.
    client.start()
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      sshPaused: 'idle',
    })
    client.resume()
    client.retryOffline()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(readLog(logPath)).toEqual([])
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      sshPaused: 'idle',
    })

    // 2. Switching startup to on_launch wakes and connects, and clears default startup from storage.
    expect(await client.manageSsh(added.id, { kind: 'startup', startup: 'on_launch' })).toEqual({
      ok: true,
    })
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
    })
    expect(hosts.get(added.id)?.ssh?.startup).toBeUndefined()

    // 3. Explicit disconnect drops ssh -W, marks disconnected, and suppresses resume() / retryOffline().
    expect(client.disconnect(added.id)).toBe(true)
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      disconnected: true,
    })
    const callsAfterDisconnect = readLog(logPath).length
    client.resume()
    client.retryOffline()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(readLog(logPath).length).toBe(callsAfterDisconnect)

    // 4. Explicit reconnect connects cleanly again.
    expect(await client.manageSsh(added.id, { kind: 'reconnect' })).toEqual({ ok: true })
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection.state).toBe('online')
    })

    // 5. Switching to manual keeps the active session open; when the remote host drops (e.g. sandbox sleep),
    // the client returns to standby without retrying.
    expect(await client.manageSsh(added.id, { kind: 'startup', startup: 'manual' })).toEqual({
      ok: true,
    })
    expect(hosts.get(added.id)?.ssh?.startup).toBe('manual')
    expect(client.statusOf(added.id)?.connection.state).toBe('online')

    const callsBeforeDrop = readLog(logPath).length
    await server.stop('stopping')
    await loopback.stop()
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection).toEqual({
        state: 'offline',
        sshPaused: 'idle',
      })
    })
    // Wait several retryDelay windows and trigger resume/retryOffline: no reconnect dials may fire.
    await new Promise((resolve) => setTimeout(resolve, 120))
    client.resume()
    client.retryOffline()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(readLog(logPath).length).toBe(callsBeforeDrop)

    // 6. Changing SSH address preserves startup policy and does not start a forward tunnel while paused.
    expect(
      await client.manageSsh(added.id, {
        kind: 'address',
        address: { target: 'dev@sandbox-new', sshPort: 2222 },
      }),
    ).toEqual({ ok: true })
    expect(hosts.get(added.id)?.ssh).toEqual({
      target: 'dev@sandbox-new',
      sshPort: 2222,
      port,
      startup: 'manual',
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(readLog(logPath).filter((line) => line.startsWith('forward:')).length).toBe(
      callsBeforeDrop,
    )
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      sshPaused: 'idle',
    })
  })

  it('cancels retry backoff immediately when switching an offline on_launch SSH host to on_demand', async () => {
    const clientDir = tempDir('kettu-ssh-backoff-')
    const logPath = path.join(clientDir, 'ssh-calls.log')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const hostPub = Buffer.from(hostKey.publicKey).toString('base64')

    // Point at a closed port so on_launch fails and enters backoff.
    const ssh = makeFakeSshProgram(
      clientDir,
      { publicKey: hostPub, port: 1, version: '0.1.90' },
      logPath,
    )
    const hosts = await HostStore.load(clientDir, log)
    const added = (await hosts.add({
      publicKey: hostPub,
      name: 'sleeping-box',
      platform: 'linux',
      version: '0.1.90',
      deviceName: 'MacBook',
      addresses: [],
      ssh: { target: 'dev@sleeping-box', port: 1 },
    }))!

    const client = new HostClient({
      key: deviceKey,
      hosts,
      ssh,
      client: { kind: 'desktop', version: '0.1.90', platform: 'darwin' },
      name: () => 'MacBook',
      account: () => null,
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: () => {},
      log,
      retryDelay: () => 50,
      networkCheckMs: null,
      autoHealMs: null,
    })
    cleanups.push(() => client.stop())

    client.start()
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection).toEqual({ state: 'offline' })
    })

    // Switching to on_demand must cancel the pending retry timer and move to standby immediately.
    expect(await client.manageSsh(added.id, { kind: 'startup', startup: 'on_demand' })).toEqual({
      ok: true,
    })
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      sshPaused: 'idle',
    })
    const callsAfterSwitch = readLog(logPath).length
    await new Promise((resolve) => setTimeout(resolve, 180))
    expect(readLog(logPath).length).toBe(callsAfterSwitch)
  })

  it('auto-disconnects an idle on_demand SSH host only after active remote sessions finish', async () => {
    const hostDir = tempDir('kettu-ssh-idle-host-')
    const clientDir = tempDir('kettu-ssh-idle-client-')
    const logPath = path.join(clientDir, 'ssh-calls.log')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const hostPub = Buffer.from(hostKey.publicKey).toString('base64')
    const devicePub = Buffer.from(deviceKey.publicKey).toString('base64')

    let remoteSessions: unknown[] = [{ id: 'sess-1', status: 'running' }]
    const agentEnds: ReturnType<typeof memoryPorts>[1][] = []
    const { server, loopback, port } = await createSshServer(hostDir, hostKey, devicePub, {
      getSessions: () => remoteSessions,
      onAgentPort: (end) => {
        agentEnds.push(end)
      },
    })
    cleanups.push(() => loopback.stop())
    cleanups.push(() => server.stop('stopping'))

    const ssh = makeFakeSshProgram(
      clientDir,
      { publicKey: hostPub, port, version: '0.1.90' },
      logPath,
    )
    const hosts = await HostStore.load(clientDir, log)
    const added = (await hosts.add({
      publicKey: hostPub,
      name: 'cloud-sandbox',
      platform: 'linux',
      version: '0.1.90',
      deviceName: 'MacBook',
      addresses: [],
      ssh: { target: 'dev@sandbox', port, startup: 'on_demand', idleTimeoutMinutes: 5 },
    }))!

    const client = new HostClient({
      key: deviceKey,
      hosts,
      ssh,
      client: { kind: 'desktop', version: '0.1.90', platform: 'darwin' },
      name: () => 'MacBook',
      account: () => null,
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: () => {},
      log,
      retryDelay: () => 20,
      sshIdleTimeoutMs: (route) => (route.idleTimeoutMinutes === 0 ? 0 : 120),
      sshIdleProbeTimeoutMs: 500,
      networkCheckMs: null,
      autoHealMs: null,
    })
    cleanups.push(() => client.stop())

    client.start()
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      sshPaused: 'idle',
    })

    // Wake on demand: connects cleanly.
    expect(await client.wakeOnDemand(added.id)).toBe(true)
    expect(client.statusOf(added.id)?.connection.state).toBe('online')

    // Pre-disconnect probe sees the running remote session, so the host stays online past 120ms.
    await new Promise((resolve) => setTimeout(resolve, 260))
    expect(client.statusOf(added.id)?.connection.state).toBe('online')

    // Once the session completes, the idle timer closes ssh -W and enters standby without retrying.
    remoteSessions = [{ id: 'sess-1', status: 'ready' }]
    agentEnds.at(-1)?.send({
      type: 'event',
      event: { type: 'session.summary', summary: { id: 'sess-1', status: 'ready' } },
    })
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection).toEqual({
        state: 'offline',
        sshPaused: 'idle',
      })
    })
    const callsAfterIdle = readLog(logPath).length
    await new Promise((resolve) => setTimeout(resolve, 160))
    expect(readLog(logPath).length).toBe(callsAfterIdle)

    // Setting idleTimeoutMinutes to 0 disables idle auto-disconnect.
    expect(await client.manageSsh(added.id, { kind: 'idle_timeout', minutes: 0 })).toEqual({
      ok: true,
    })
    expect(hosts.get(added.id)?.ssh?.idleTimeoutMinutes).toBe(0)
    expect(await client.wakeOnDemand(added.id)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 240))
    expect(client.statusOf(added.id)?.connection.state).toBe('online')
  })

  it('retries an unexpected drop within resumeMs when active work is running, then settles to standby', async () => {
    const hostDir = tempDir('kettu-ssh-active-drop-host-')
    const clientDir = tempDir('kettu-ssh-active-drop-client-')
    const logPath = path.join(clientDir, 'ssh-calls.log')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const hostPub = Buffer.from(hostKey.publicKey).toString('base64')
    const devicePub = Buffer.from(deviceKey.publicKey).toString('base64')

    const agentEnds: ReturnType<typeof memoryPorts>[1][] = []
    const { server, loopback, port } = await createSshServer(hostDir, hostKey, devicePub, {
      getSessions: () => [{ id: 'sess-active', status: 'running' }],
      onAgentPort: (end) => {
        agentEnds.push(end)
      },
    })
    cleanups.push(() => loopback.stop())
    cleanups.push(() => server.stop('stopping'))

    const ssh = makeFakeSshProgram(
      clientDir,
      { publicKey: hostPub, port, version: '0.1.90' },
      logPath,
    )
    const hosts = await HostStore.load(clientDir, log)
    const added = (await hosts.add({
      publicKey: hostPub,
      name: 'cloud-sandbox',
      platform: 'linux',
      version: '0.1.90',
      deviceName: 'MacBook',
      addresses: [],
      ssh: { target: 'dev@sandbox', port, startup: 'on_demand', idleTimeoutMinutes: 0 },
    }))!

    const client = new HostClient({
      key: deviceKey,
      hosts,
      ssh,
      client: { kind: 'desktop', version: '0.1.90', platform: 'darwin' },
      name: () => 'MacBook',
      account: () => null,
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: () => {},
      log,
      retryDelay: () => 25,
      resumeMs: 180,
      networkCheckMs: null,
      autoHealMs: null,
    })
    cleanups.push(() => client.stop())

    client.start()
    expect(await client.wakeOnDemand(added.id)).toBe(true)
    // Mark a running remote session so the link knows active work is in flight.
    agentEnds.at(-1)?.send({
      type: 'event',
      event: { type: 'session.summary', summary: { id: 'sess-active', status: 'running' } },
    })
    await new Promise((resolve) => setTimeout(resolve, 30))

    const callsBeforeDrop = readLog(logPath).length
    // Drop the remote server completely (simulating hard cloud sandbox kill mid-turn).
    await server.stop('stopping')
    await loopback.stop()

    // Bounded reconnect must try at least once while active work was running, then settle cleanly
    // into standby once resumeMs elapses without looping forever.
    await vi.waitFor(() => {
      expect(readLog(logPath).length).toBeGreaterThan(callsBeforeDrop)
    })
    await vi.waitFor(() => {
      expect(client.statusOf(added.id)?.connection).toEqual({
        state: 'offline',
        sshPaused: 'idle',
      })
    })
    const callsAfterSettle = readLog(logPath).length
    await new Promise((resolve) => setTimeout(resolve, 140))
    expect(readLog(logPath).length).toBe(callsAfterSettle)
  })

  it('skips uninstall setup probe only when the active session uses the same SSH address', async () => {
    const hostDir = tempDir('kettu-ssh-uninst-host-')
    const clientDir = tempDir('kettu-ssh-uninst-client-')
    const logPath = path.join(clientDir, 'ssh-calls.log')
    const statePath = path.join(clientDir, 'ssh-state.json')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const hostPub = Buffer.from(hostKey.publicKey).toString('base64')
    const devicePub = Buffer.from(deviceKey.publicKey).toString('base64')

    const { server, loopback, port } = await createSshServer(hostDir, hostKey, devicePub)
    cleanups.push(() => loopback.stop())
    cleanups.push(() => server.stop('stopping'))

    writeFileSync(
      statePath,
      JSON.stringify({ mode: 'not_running', publicKey: hostPub, port, version: '0.1.90' }),
      'utf8',
    )
    const scriptPath = path.join(clientDir, 'fake-ssh-uninst.cjs')
    writeFileSync(
      scriptPath,
      `
const fs = require('node:fs');
const net = require('node:net');
const args = process.argv.slice(2);
const logPath = ${JSON.stringify(logPath)};
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const wIdx = args.indexOf('-W');
if (wIdx !== -1) {
  const target = args[wIdx + 1] || '';
  fs.appendFileSync(logPath, 'forward:' + target + '\\n');
  const p = Number(target.split(':').pop());
  const sock = net.createConnection({ host: '127.0.0.1', port: p });
  sock.on('connect', () => {
    process.stdin.pipe(sock);
    sock.pipe(process.stdout);
  });
  sock.on('close', () => process.exit(0));
  sock.on('error', () => process.exit(255));
  process.stdin.on('end', () => sock.end());
  return;
}
const targetHost = args[args.length - 2] || '';
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  if (stdin.includes('kettu-ssh system')) {
    fs.appendFileSync(logPath, 'setup:' + targetHost + '\\n');
    process.stdout.write('kettu-ssh system Linux x86_64\\n');
    if (state.mode === 'ok') {
      process.stdout.write('kettu-ssh version ' + state.version + '\\n');
      process.stdout.write('kettu-ssh host ' + JSON.stringify({
        publicKey: state.publicKey,
        name: 'cloud-sandbox',
        platform: 'linux',
        version: state.version,
        port: state.port,
        service: true,
      }) + '\\n');
    } else if (state.mode === 'not_running') {
      process.stdout.write('kettu-ssh version ' + state.version + '\\n');
      process.stdout.write('kettu-ssh exit 3\\n');
    }
    process.exit(0);
    return;
  }
  fs.appendFileSync(logPath, 'uninstall:' + targetHost + '\\n');
  process.stdout.write('kettu-uninstall done\\n');
  process.exit(0);
});
`,
      'utf8',
    )
    const ssh: SshProgram = { command: process.execPath, args: [scriptPath] }

    const hosts = await HostStore.load(clientDir, log)
    // 1. Connect over direct TCP (not SSH), then attach an SSH route: uninstall must still verify.
    const directHost = (await hosts.add({
      publicKey: hostPub,
      name: 'cloud-sandbox',
      platform: 'linux',
      version: '0.1.90',
      deviceName: 'MacBook',
      addresses: [{ host: '127.0.0.1', port }],
    }))!

    const client = new HostClient({
      key: deviceKey,
      hosts,
      ssh,
      client: { kind: 'desktop', version: '0.1.90', platform: 'darwin' },
      name: () => 'MacBook',
      account: () => null,
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: () => {},
      log,
      retryDelay: () => 20,
      networkCheckMs: null,
      autoHealMs: null,
    })
    cleanups.push(() => client.stop())

    client.start()
    await vi.waitFor(() => {
      expect(client.statusOf(directHost.id)?.connection.state).toBe('online')
    })
    hosts.update(directHost.id, { ssh: { target: 'dev@other-box', port } })

    const directUninstall = await client.manageSsh(directHost.id, {
      kind: 'uninstall',
      data: true,
    })
    expect(directUninstall).toEqual({ ok: false, reason: 'ssh_not_running' })
    expect(readLog(logPath)).toEqual(['setup:dev@other-box'])

    // 2. Start a client with the host added over SSH route A, connect over SSH route A, then move
    // to route B (keeping session on A): uninstall must verify route B rather than skipping.
    await client.remove(directHost.id)
    await client.stop()
    const sshHost = (await hosts.add({
      publicKey: hostPub,
      name: 'cloud-sandbox',
      platform: 'linux',
      version: '0.1.90',
      deviceName: 'MacBook',
      addresses: [],
      ssh: { target: 'dev@box-a', port },
    }))!
    const sshClient = new HostClient({
      key: deviceKey,
      hosts,
      ssh,
      client: { kind: 'desktop', version: '0.1.90', platform: 'darwin' },
      name: () => 'MacBook',
      account: () => null,
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: () => {},
      log,
      retryDelay: () => 20,
      networkCheckMs: null,
      autoHealMs: null,
    })
    cleanups.push(() => sshClient.stop())
    sshClient.start()
    await vi.waitFor(() => {
      expect(sshClient.statusOf(sshHost.id)?.connection.state).toBe('online')
    })

    // Move to dev@box-b while box-b reports the matching host key.
    writeFileSync(
      statePath,
      JSON.stringify({ mode: 'ok', publicKey: hostPub, port, version: '0.1.90' }),
      'utf8',
    )
    expect(
      await sshClient.manageSsh(sshHost.id, {
        kind: 'address',
        address: { target: 'dev@box-b' },
      }),
    ).toEqual({ ok: true })
    expect(sshClient.statusOf(sshHost.id)?.connection.state).toBe('online')

    // Now dev@box-b no longer reports the daemon key: uninstall must probe box-b and refuse.
    writeFileSync(
      statePath,
      JSON.stringify({ mode: 'not_running', publicKey: hostPub, port, version: '0.1.90' }),
      'utf8',
    )
    const beforeMovedUninstall = readLog(logPath).length
    const movedUninstall = await sshClient.manageSsh(sshHost.id, { kind: 'uninstall', data: true })
    expect(movedUninstall).toEqual({ ok: false, reason: 'ssh_not_running' })
    expect(readLog(logPath).slice(beforeMovedUninstall)).toEqual(['setup:dev@box-b'])

    // 3. Reconnect so the active session uses dev@box-b: uninstall skips setup and runs directly.
    sshClient.disconnect(sshHost.id)
    expect(await sshClient.manageSsh(sshHost.id, { kind: 'reconnect' })).toEqual({ ok: true })
    await vi.waitFor(() => {
      expect(sshClient.statusOf(sshHost.id)?.connection.state).toBe('online')
    })
    const beforeSameRouteUninstall = readLog(logPath).length
    const sameRouteUninstall = await sshClient.manageSsh(sshHost.id, {
      kind: 'uninstall',
      data: false,
    })
    expect(sameRouteUninstall).toEqual({ ok: true })
    expect(readLog(logPath).slice(beforeSameRouteUninstall)).toEqual(['uninstall:dev@box-b'])
  })

  it('surfaces and logs the underlying SSH failure on explicit on_demand wake instead of resetting to sshPaused idle (#12870)', async () => {
    const hostDir = tempDir('kettu-ssh-fail-host-')
    const clientDir = tempDir('kettu-ssh-fail-client-')
    const logPath = path.join(clientDir, 'ssh-calls.log')
    const modePath = path.join(clientDir, 'ssh-mode.json')
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    const hostPub = Buffer.from(hostKey.publicKey).toString('base64')
    const devicePub = Buffer.from(deviceKey.publicKey).toString('base64')

    const { server, loopback, port } = await createSshServer(hostDir, hostKey, devicePub)
    cleanups.push(() => loopback.stop())
    cleanups.push(() => server.stop('stopping'))

    writeFileSync(modePath, JSON.stringify({ mode: 'auth_fail' }), 'utf8')
    const scriptPath = path.join(clientDir, 'fake-ssh-fail.cjs')
    writeFileSync(
      scriptPath,
      `
const fs = require('node:fs');
const net = require('node:net');
const args = process.argv.slice(2);
const logPath = ${JSON.stringify(logPath)};
const modePath = ${JSON.stringify(modePath)};
const state = JSON.parse(fs.readFileSync(modePath, 'utf8'));
const wIdx = args.indexOf('-W');
if (wIdx !== -1) {
  const target = args[wIdx + 1] || '';
  fs.appendFileSync(logPath, 'forward:' + target + '\\n');
  if (state.mode === 'auth_fail') {
    process.stderr.write('Permission denied (publickey).\\n');
    process.exit(255);
  }
  const p = Number(target.split(':').pop());
  const sock = net.createConnection({ host: '127.0.0.1', port: p });
  sock.on('connect', () => {
    process.stdin.pipe(sock);
    sock.pipe(process.stdout);
  });
  sock.on('close', () => process.exit(0));
  sock.on('error', () => process.exit(255));
  process.stdin.on('end', () => sock.end());
  return;
}
process.exit(255);
`,
      'utf8',
    )
    const ssh: SshProgram = { command: process.execPath, args: [scriptPath] }
    const hosts = await HostStore.load(clientDir, log)
    const added = (await hosts.add({
      publicKey: hostPub,
      name: 'cloud-sandbox',
      platform: 'linux',
      version: '0.1.90',
      deviceName: 'MacBook',
      addresses: [],
      ssh: { target: 'dev@sandbox', port, startup: 'on_demand' },
    }))!

    const logged: { level: string; message: string }[] = []
    const client = new HostClient({
      key: deviceKey,
      hosts,
      ssh,
      client: { kind: 'desktop', version: '0.1.90', platform: 'darwin' },
      name: () => 'MacBook',
      account: () => null,
      openMainPort: async () => memoryPorts()[0],
      changed: () => {},
      pairing: () => {},
      log: (level, message) => logged.push({ level, message }),
      retryDelay: () => 25,
      networkCheckMs: null,
      autoHealMs: null,
    })
    cleanups.push(() => client.stop())

    client.start()
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      sshPaused: 'idle',
    })

    // Explicit reconnect fails with SSH auth error: must return ssh_auth, preserve sshFailure
    // on HostConnection (NOT sshPaused: 'idle'), log the reason, and stay paused from auto-retries.
    const result = await client.manageSsh(added.id, { kind: 'reconnect' })
    expect(result).toEqual({
      ok: false,
      reason: 'ssh_auth',
      detail: 'Permission denied (publickey).',
    })
    expect(client.statusOf(added.id)?.connection).toEqual({
      state: 'offline',
      sshFailure: { problem: 'auth', detail: 'Permission denied (publickey).' },
    })
    expect(
      logged.some(
        (entry) =>
          entry.level === 'warn' &&
          entry.message.includes('dev@sandbox') &&
          entry.message.includes('Permission denied (publickey).'),
      ),
    ).toBe(true)

    const callsAfterFail = readLog(logPath).length
    client.resume()
    client.retryOffline()
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(readLog(logPath).length).toBe(callsAfterFail)

    // Once SSH succeeds again, an explicit on-demand wake connects and clears sshFailure.
    writeFileSync(modePath, JSON.stringify({ mode: 'ok' }), 'utf8')
    expect(await client.wakeOnDemand(added.id)).toBe(true)
    expect(client.statusOf(added.id)?.connection.state).toBe('online')
    expect(client.sshFailureOf(added.id)).toBeNull()
  })
})
