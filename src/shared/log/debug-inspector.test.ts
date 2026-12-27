// Security boundary tests for Node.js inspector activation guards: SIGUSR1 must never open an
// unauthenticated inspector outside `--debug`, while explicit `--debug` / KETTU_INSPECT=1 keeps
// working cleanly in both parent and forked host processes (#12385).

import { fork, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as viteBuild } from 'vite'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  blockInspectorSignal,
  createBlockedInspectorLogger,
  INSPECT_ENV,
  isInspectorMessage,
} from './debug-inspector'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const describeUnix = describe.skipIf(process.platform === 'win32')

function isLoopbackPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => {
      socket.destroy()
      resolve(false)
    })
  })
}

describe('blockInspectorSignal', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!()
  })

  it('installs a single idempotent SIGUSR1 listener on POSIX and updates onSignal', () => {
    const target = new EventEmitter()
    const calls: string[] = []

    cleanups.push(blockInspectorSignal({ target, platform: 'linux' }))
    expect(target.listenerCount('SIGUSR1')).toBe(1)

    // Calling again with a logger updates the callback without stacking listeners.
    cleanups.push(
      blockInspectorSignal({
        target,
        platform: 'linux',
        onSignal: createBlockedInspectorLogger((message) => calls.push(message)),
      }),
    )
    expect(target.listenerCount('SIGUSR1')).toBe(1)

    target.emit('SIGUSR1')
    target.emit('SIGUSR1')
    expect(calls).toEqual(['Ignoring SIGUSR1: Node.js inspector is only enabled with --debug'])

    // Clearing onSignal keeps SIGUSR1 suppressed silently (e.g. during explicit `--debug`).
    blockInspectorSignal({ target, platform: 'linux', onSignal: undefined })
    expect(target.listenerCount('SIGUSR1')).toBe(1)
    target.emit('SIGUSR1')
    expect(calls).toHaveLength(1)

    // Cleanup removes the listener cleanly.
    cleanups.pop()!()
    expect(target.listenerCount('SIGUSR1')).toBe(0)
  })

  it('is a no-op on Windows where POSIX SIGUSR1 does not exist', () => {
    const target = new EventEmitter()
    const cleanup = blockInspectorSignal({
      target,
      platform: 'win32',
      onSignal: () => {
        throw new Error('should not be registered on win32')
      },
    })
    expect(target.listenerCount('SIGUSR1')).toBe(0)
    cleanup()
  })
})

describeUnix('SIGUSR1 inspector hardening in real Node.js processes', () => {
  let workDir = ''
  let harnessBundle = ''

  beforeAll(async () => {
    workDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-sigusr1-'))
    const entryFile = path.join(workDir, 'harness.ts')
    const buildDir = path.join(workDir, 'dist')
    await writeFile(
      entryFile,
      `
import inspector from 'node:inspector'
import {
  blockInspectorSignal,
  createBlockedInspectorLogger,
  INSPECT_ENV,
  openInspector,
  startHostInspector,
} from ${JSON.stringify(path.join(repoRoot, 'src/shared/log/debug-inspector.ts'))}

const mode = process.argv[2]
const warnings: string[] = []
let sigusr1Count = 0

if (mode === 'daemon-no-debug') {
  const logOnce = createBlockedInspectorLogger((message) => warnings.push(message))
  blockInspectorSignal({
    onSignal: () => {
      sigusr1Count++
      logOnce()
    },
  })
  process.stdout.write('READY\\n')
  process.on('SIGTERM', () => {
    process.stdout.write(
      JSON.stringify({
        url: inspector.url() ?? null,
        sigusr1Count,
        warnings,
      }) + '\\n',
    )
    process.exit(0)
  })
  setInterval(() => {}, 1000)
} else if (mode === 'daemon-debug') {
  blockInspectorSignal({
    onSignal: () => {
      sigusr1Count++
    },
  })
  const initialUrl = openInspector()
  process.stdout.write(JSON.stringify({ ready: true, initialUrl }) + '\\n')
  process.on('SIGTERM', () => {
    const finalUrl = inspector.url() ?? null
    inspector.close()
    process.stdout.write(
      JSON.stringify({
        initialUrl,
        finalUrl,
        sigusr1Count,
      }) + '\\n',
    )
    process.exit(0)
  })
  setInterval(() => {}, 1000)
} else if (mode === 'forked-host') {
  startHostInspector()
  const leakedEnv = process.env[INSPECT_ENV] ?? null
  process.send?.({ type: 'ready', url: inspector.url() ?? null, leakedEnv })
  process.on('message', (message: { type?: string }) => {
    if (message?.type === 'snapshot') {
      const url = inspector.url() ?? null
      process.send?.({ type: 'snapshot', url, leakedEnv })
      if (url) inspector.close()
      process.exit(0)
    }
  })
  setInterval(() => {}, 1000)
}
`,
      'utf8',
    )

    await viteBuild({
      configFile: false,
      logLevel: 'silent',
      resolve: {
        alias: [{ find: '@shared', replacement: path.join(repoRoot, 'src/shared') }],
      },
      ssr: { noExternal: true },
      build: {
        outDir: buildDir,
        emptyOutDir: true,
        ssr: entryFile,
        rollupOptions: {
          output: { entryFileNames: 'harness.mjs', format: 'es' },
        },
      },
    })
    harnessBundle = path.join(buildDir, 'harness.mjs')
  }, 20_000)

  afterAll(async () => {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  })

  it('prevents SIGUSR1 from opening the unauthenticated inspector when --debug is off', async () => {
    const port9229OpenBefore = await isLoopbackPortOpen(9229)
    const child = spawn(process.execPath, [harnessBundle, 'daemon-no-debug'], {
      env: { PATH: process.env.PATH ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    let readyResolve!: () => void
    const ready = new Promise<void>((resolve) => {
      readyResolve = resolve
    })
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (stdout.includes('READY\n')) readyResolve()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })

    try {
      await ready
      // Send SIGUSR1 twice to verify repeated signals stay blocked and log only once.
      process.kill(child.pid!, 'SIGUSR1')
      await new Promise((resolve) => setTimeout(resolve, 100))
      process.kill(child.pid!, 'SIGUSR1')
      await new Promise((resolve) => setTimeout(resolve, 150))

      if (!port9229OpenBefore) {
        expect(await isLoopbackPortOpen(9229)).toBe(false)
      }
      expect(child.exitCode).toBeNull()
      expect(child.signalCode).toBeNull()

      process.kill(child.pid!, 'SIGTERM')
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => child.once('exit', (code, signal) => resolve({ code, signal })),
      )

      expect(exit).toEqual({ code: 0, signal: null })
      expect(stderr).not.toContain('Debugger listening')
      const lines = stdout.trim().split('\n')
      const result = JSON.parse(lines.at(-1)!) as {
        url: string | null
        sigusr1Count: number
        warnings: string[]
      }
      expect(result.url).toBeNull()
      expect(result.sigusr1Count).toBe(2)
      expect(result.warnings).toEqual([
        'Ignoring SIGUSR1: Node.js inspector is only enabled with --debug',
      ])
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  })

  it('keeps explicit --debug inspector open on 127.0.0.1 even when SIGUSR1 arrives', async () => {
    const child = spawn(process.execPath, [harnessBundle, 'daemon-debug'], {
      env: { PATH: process.env.PATH ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let readyResolve!: () => void
    const ready = new Promise<void>((resolve) => {
      readyResolve = resolve
    })
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (stdout.includes('\n')) readyResolve()
    })

    try {
      await ready
      process.kill(child.pid!, 'SIGUSR1')
      await new Promise((resolve) => setTimeout(resolve, 150))

      process.kill(child.pid!, 'SIGTERM')
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => child.once('exit', (code, signal) => resolve({ code, signal })),
      )

      expect(exit).toEqual({ code: 0, signal: null })
      const lines = stdout.trim().split('\n')
      const result = JSON.parse(lines.at(-1)!) as {
        initialUrl: string
        finalUrl: string | null
        sigusr1Count: number
      }
      expect(result.initialUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\//)
      expect(result.finalUrl).toBe(result.initialUrl)
      expect(result.sigusr1Count).toBe(1)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  })

  it('blocks SIGUSR1 in forked hosts without KETTU_INSPECT and opens inspector with KETTU_INSPECT=1', async () => {
    const runForkedHost = async (inspect: boolean) => {
      const child = fork(harnessBundle, ['forked-host'], {
        env: {
          PATH: process.env.PATH ?? '',
          ...(inspect ? { [INSPECT_ENV]: '1' } : {}),
        },
        execArgv: [],
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      })

      let stderr = ''
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })

      const inspectorMessages: string[] = []
      const payloads: {
        readyPayload: { url: string | null; leakedEnv: string | null } | null
        snapshotPayload: { url: string | null; leakedEnv: string | null } | null
      } = { readyPayload: null, snapshotPayload: null }
      let resolveReady!: () => void
      let resolveSnapshot!: () => void
      const ready = new Promise<void>((resolve) => {
        resolveReady = resolve
      })
      const snapshot = new Promise<void>((resolve) => {
        resolveSnapshot = resolve
      })

      child.on('message', (message: unknown) => {
        if (isInspectorMessage(message)) {
          inspectorMessages.push(message.url)
          return
        }
        const msg = message as { type?: string; url?: string | null; leakedEnv?: string | null }
        if (msg.type === 'ready') {
          payloads.readyPayload = { url: msg.url ?? null, leakedEnv: msg.leakedEnv ?? null }
          resolveReady()
        } else if (msg.type === 'snapshot') {
          payloads.snapshotPayload = { url: msg.url ?? null, leakedEnv: msg.leakedEnv ?? null }
          resolveSnapshot()
        }
      })

      try {
        await ready
        process.kill(child.pid!, 'SIGUSR1')
        await new Promise((resolve) => setTimeout(resolve, 150))
        child.send({ type: 'snapshot' })
        await snapshot
        const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) => child.once('exit', (code, signal) => resolve({ code, signal })),
        )
        return {
          exit,
          stderr,
          inspectorMessages,
          readyPayload: payloads.readyPayload,
          snapshotPayload: payloads.snapshotPayload,
        }
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
    }

    const withoutDebug = await runForkedHost(false)
    expect(withoutDebug.exit).toEqual({ code: 0, signal: null })
    expect(withoutDebug.stderr).not.toContain('Debugger listening')
    expect(withoutDebug.inspectorMessages).toEqual([])
    expect(withoutDebug.readyPayload).toEqual({ url: null, leakedEnv: null })
    expect(withoutDebug.snapshotPayload).toEqual({ url: null, leakedEnv: null })

    const withDebug = await runForkedHost(true)
    expect(withDebug.exit).toEqual({ code: 0, signal: null })
    expect(withDebug.inspectorMessages).toHaveLength(1)
    expect(withDebug.inspectorMessages[0]).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\//)
    expect(withDebug.readyPayload).toEqual({
      url: withDebug.inspectorMessages[0],
      leakedEnv: null,
    })
    expect(withDebug.snapshotPayload).toEqual({
      url: withDebug.inspectorMessages[0],
      leakedEnv: null,
    })
  })
})
