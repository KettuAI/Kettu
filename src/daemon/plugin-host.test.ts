import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import type { Server } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentToPluginHost, MainToPluginHost, PluginHostToMain } from '@shared/plugin-host'
import { connectPort, listenPorts, privateSocketPath, type SocketPath } from '@shared/socket-port'
import { PluginHostClient } from '../agent-host/plugin-runtime/client'
import { startPluginHost } from '../plugin-host/start'
import { PluginHost } from './plugin-host'

const PLUGIN_ID = 'p0123456789ab'

const dirs: string[] = []
const sockets: SocketPath[] = []
const servers: Server[] = []
const hosts: PluginHost[] = []
const clients: PluginHostClient[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) client.stop()
  await Promise.all(hosts.splice(0).map((host) => host.stop()))
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    ),
  )
  await Promise.all(sockets.splice(0).map((socket) => socket.remove()))
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 4 })),
  )
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

describe('daemon plugin host', () => {
  it('passes wasmPath and socketPath to the forked process, re-announces when ready, and stops cleanly', async () => {
    const dir = await tempDir('kettu-daemon-plugin-host-')
    const probeModule = path.join(dir, 'probe-plugin-host.mjs')
    const probeOut = path.join(dir, 'init.json')
    const wasmPath = path.join(dir, 'bundle with spaces', 'quickjs.wasm')
    await writeFile(
      probeModule,
      [
        "import { writeFileSync } from 'node:fs'",
        "process.on('message', (msg) => {",
        "  if (msg?.type === 'plugin-host:init') {",
        '    const init = { wasmPath: msg.wasmPath, socketPath: msg.socketPath, execArgv: process.execArgv }',
        '    writeFileSync(process.env.KETTU_PROBE_OUT, JSON.stringify(init))',
        "    process.send?.({ type: 'plugin-host:ready' })",
        "  } else if (msg?.type === 'plugin-host:ping') {",
        "    process.send?.({ type: 'plugin-host:pong', id: msg.id })",
        "  } else if (msg?.type === 'plugin-host:shutdown') {",
        "    process.send?.({ type: 'plugin-host:stopped' })",
        '    setImmediate(() => process.exit(0))',
        '  }',
        '})',
      ].join('\n'),
    )

    const announced: string[] = []
    let resolveReady!: (socketPath: string) => void
    const firstReady = new Promise<string>((resolve) => {
      resolveReady = resolve
    })
    const host = new PluginHost({
      modulePath: probeModule,
      wasmPath,
      env: { ...process.env, KETTU_PROBE_OUT: probeOut },
      ready: (socketPath) => {
        announced.push(socketPath)
        resolveReady(socketPath)
      },
      timings: { readyMs: 10_000, stopMs: 5_000, killGraceMs: 1_000 },
    })
    hosts.push(host)

    host.setWanted(true)
    const socketPath = await firstReady
    expect(socketPath.length).toBeGreaterThan(0)
    const received = JSON.parse(await readFile(probeOut, 'utf8')) as {
      wasmPath: string
      socketPath: string
      execArgv: string[]
    }
    expect(received).toEqual({
      wasmPath,
      socketPath,
      execArgv: ['--max-old-space-size=256'],
    })

    // Re-requesting while already ready re-announces the existing socket without restarting.
    host.setWanted(true)
    expect(announced).toEqual([socketPath, socketPath])

    await host.stop()
  })

  it('loads quickjs.wasm from a bundle path with spaces and runs a plugin over the daemon socket port', async () => {
    const dir = await tempDir('kettu-daemon-quickjs-')
    const bundleDir = path.join(dir, 'bundle with spaces')
    await mkdir(bundleDir, { recursive: true })
    const sourceWasm = createRequire(import.meta.url).resolve(
      '@jitl/quickjs-wasmfile-release-sync/wasm',
    )
    const wasmPath = path.join(bundleDir, 'quickjs.wasm')
    await copyFile(sourceWasm, wasmPath)

    const scriptPath = path.join(bundleDir, 'main.js')
    await writeFile(
      scriptPath,
      'exports.greet = async (n) => `${await kettu.call("host.locale")}:${n + 1}`\n',
    )

    const socket = await privateSocketPath('plugin-host-test')
    sockets.push(socket)

    let deliverControl: ((message: MainToPluginHost) => void) | null = null
    let resolveReady!: () => void
    const hostReady = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    const started = startPluginHost({
      send: (message: PluginHostToMain) => {
        if (message.type === 'plugin-host:ready') resolveReady()
      },
      onMessage: (listener) => {
        deliverControl = listener
      },
    })
    const server = await listenPorts(socket.path, (port) => started.connect(port))
    servers.push(server)

    deliverControl!({ type: 'plugin-host:init', wasmPath, socketPath: socket.path })
    await hostReady

    const client = new PluginHostClient({
      want: (run) => {
        if (!run) return
        void connectPort<AgentToPluginHost>(socket.path).then((port) => client.attach(port))
      },
      functions: {
        'host.locale': { permission: null, run: () => 'en' },
      },
      log: () => {},
    })
    clients.push(client)
    client.register({ id: PLUGIN_ID, scriptPath, activation: ['event:test'] }, [])

    await client.activate(PLUGIN_ID, 'event:test')
    const answer = await client.call(PLUGIN_ID, 'greet', [41])
    expect(answer).toBe('en:42')

    client.stop()
  })
})
