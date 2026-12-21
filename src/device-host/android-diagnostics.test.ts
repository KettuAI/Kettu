import type { ChildProcess } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ActionError, AgentActions } from './agent'
import {
  classifyAndroidFailure,
  detectSilentAndroidActionFailure,
  extractAndroidDiagnosticLogPath,
  extractAndroidUiAutomationConflictLine,
  isAndroidInputInjectionFailure,
  isAndroidUiAutomationConflict,
} from './android-diagnostics'
import type { FoundDevice, Tools } from './discovery'
import { packageRoot } from './runtime'

const ANDROID_PHYSICAL: FoundDevice = {
  id: 'android:192.168.1.42:5555',
  platform: 'android',
  kind: 'physical',
  name: 'Pixel 10',
  osVersion: '17',
  model: null,
  state: 'connected',
  connection: 'network',
  problems: [],
  target: '192.168.1.42:5555',
}

const TOOLS: Tools = { xcrun: null, adb: '/sdk/adb', emulator: '/sdk/emulator' }

const CONFLICT_MESSAGE =
  'UiAutomationService android.accessibilityservice.IAccessibilityServiceClient$Stub$Proxy@7a3b4c5 already registered!'

const tempDirs: string[] = []
const activeServers: net.Server[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-android-diag-test-'))
  tempDirs.push(dir)
  return dir
}

function agentDeviceModuleUrl(file: string): string {
  return pathToFileURL(path.join(packageRoot('agent-device'), 'dist', 'src', file)).href
}

interface FakeHelperStream extends EventEmitter {
  destroy: () => void
}

interface FakeHelperProcess extends EventEmitter {
  stdin: { end: () => void }
  stdout: FakeHelperStream
  stderr: FakeHelperStream
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  kill: (signal?: NodeJS.Signals) => boolean
}

function createFakeStream(): FakeHelperStream {
  const stream = new EventEmitter() as FakeHelperStream
  stream.destroy = () => undefined
  return stream
}

function createFakeHelperProcess(): FakeHelperProcess {
  const proc = new EventEmitter() as FakeHelperProcess
  proc.stdin = { end: () => undefined }
  proc.stdout = createFakeStream()
  proc.stderr = createFakeStream()
  proc.exitCode = null
  proc.signalCode = null
  proc.kill = (sig = 'SIGTERM') => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.signalCode = sig
      proc.emit('exit', null, sig)
      proc.emit('close', null, sig)
    }
    return true
  }
  return proc
}

interface HelperSessionServer {
  secretHex: string
  close: () => Promise<void>
}

async function startFakeHelperSessionServer(
  port: number,
  onCommand: (commandLine: string) => string | null,
): Promise<HelperSessionServer> {
  const secret = randomBytes(32)
  const secretHex = secret.toString('hex')
  const server = net.createServer((socket) => {
    let buffer = ''
    let stage: 'await-client-nonce' | 'await-client-proof' | 'await-command' = 'await-client-nonce'
    let clientNonce = ''
    let serverNonce = ''

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      for (;;) {
        const nl = buffer.indexOf('\n')
        if (nl < 0) break
        const line = buffer.slice(0, nl).replace(/\r$/, '')
        buffer = buffer.slice(nl + 1)

        if (stage === 'await-client-nonce') {
          clientNonce = line
          serverNonce = randomBytes(32).toString('hex')
          const serverMac = createHmac('sha256', secret)
            .update(`agent-device-session-server|${clientNonce}${serverNonce}`)
            .digest('hex')
          socket.write(`${serverNonce} ${serverMac}\n`)
          stage = 'await-client-proof'
        } else if (stage === 'await-client-proof') {
          stage = 'await-command'
        } else {
          const response = onCommand(line)
          if (response === null) {
            socket.destroy()
            return
          }
          socket.end(response)
          return
        }
      }
    })
  })
  activeServers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return {
    secretHex,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}

function buildValidOneShotInstrumentationOutput(): string {
  const xml =
    '<hierarchy rotation="0"><node index="0" text="Settings" resource-id="com.example:id/title" class="android.widget.TextView" package="com.example" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,200]" /></hierarchy>'
  const payloadBase64 = Buffer.from(xml, 'utf8').toString('base64')
  return [
    'INSTRUMENTATION_STATUS: agentDeviceProtocol=android-snapshot-helper-v1',
    'INSTRUMENTATION_STATUS: outputFormat=uiautomator-xml',
    'INSTRUMENTATION_STATUS: chunkIndex=0',
    'INSTRUMENTATION_STATUS: chunkCount=1',
    `INSTRUMENTATION_STATUS: payloadBase64=${payloadBase64}`,
    'INSTRUMENTATION_STATUS_CODE: 2',
    'INSTRUMENTATION_RESULT: agentDeviceProtocol=android-snapshot-helper-v1',
    'INSTRUMENTATION_RESULT: ok=true',
    'INSTRUMENTATION_RESULT: helperApiVersion=3',
    'INSTRUMENTATION_RESULT: rootPresent=true',
    'INSTRUMENTATION_RESULT: windowCount=1',
    'INSTRUMENTATION_RESULT: nodeCount=1',
    'INSTRUMENTATION_RESULT: truncated=false',
    'INSTRUMENTATION_RESULT: pixelDensity=3',
    'INSTRUMENTATION_RESULT: displayWidth=1080',
    'INSTRUMENTATION_RESULT: displayHeight=2400',
    'INSTRUMENTATION_CODE: -1',
  ].join('\n')
}

afterEach(async () => {
  await Promise.all(
    activeServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    ),
  )
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('android-diagnostics classification and silent failure guards', () => {
  it('classifies UiAutomationService already-registered conflicts without misleading ADB restart advice', () => {
    const raw = [
      `Error (COMMAND_FAILED): Android snapshot helper failed: ${CONFLICT_MESSAGE}`,
      'Next: adb timed out — run adb kill-server && adb start-server, check adb devices, then retry.',
    ].join('\n')

    expect(isAndroidUiAutomationConflict(raw)).toBe(true)
    expect(extractAndroidUiAutomationConflictLine(raw)).toBe(CONFLICT_MESSAGE)

    const classified = classifyAndroidFailure({ stderr: raw })
    expect(classified?.code).toBe('uiautomation_conflict')
    expect(classified?.message).toContain(CONFLICT_MESSAGE)
    expect(classified?.message).toContain('Another UiAutomation')
    expect(classified?.message).toContain('Restarting the ADB server will not clear')
    expect(classified?.message).not.toContain('adb kill-server')
  })

  it('extracts concise UiAutomation conflict text even from NDJSON diagnostic log tails', () => {
    const logTail = JSON.stringify({
      level: 'warn',
      phase: 'android_snapshot_helper_session_fallback',
      data: {
        deviceKey: 'android:192.168.1.42:5555',
        reason: CONFLICT_MESSAGE,
        instrumentation: { statusCode: 2 },
      },
    })

    const classified = classifyAndroidFailure({
      stderr: 'Error (COMMAND_FAILED): Android snapshot helper failed: adb timed out after 30000ms',
      logTail,
    })
    expect(classified?.code).toBe('uiautomation_conflict')
    expect(classified?.message).toContain(`Android UI automation conflict: ${CONFLICT_MESSAGE}`)
    expect(classified?.message).not.toContain('"phase"')
    expect(classified?.message).not.toContain('adb kill-server')
  })

  it('extracts POSIX and Windows diagnostic log paths without false positives', () => {
    expect(extractAndroidDiagnosticLogPath('Log: /tmp/agent-device/diag.ndjson\n')).toBe(
      '/tmp/agent-device/diag.ndjson',
    )
    expect(
      extractAndroidDiagnosticLogPath(
        'Diagnostics Log: C:\\Users\\Test User\\AppData\\Local\\Temp\\diag.ndjson\n',
      ),
    ).toBe('C:\\Users\\Test User\\AppData\\Local\\Temp\\diag.ndjson')
    expect(extractAndroidDiagnosticLogPath('Catalog: /not/a/diagnostic/log')).toBeUndefined()
  })

  it('detects silent Android tap failures on exit 0 without false-positiving on settled diff labels', () => {
    expect(
      isAndroidInputInjectionFailure(
        'java.lang.SecurityException: Injecting to another application requires INJECT_EVENTS permission',
      ),
    ).toBe(true)

    const conflictTap = detectSilentAndroidActionFailure(
      { type: 'tap', x: 540, y: 1200, long: false },
      [
        'Tapped (540, 1200)',
        'not settled after 480ms',
        `hint: Settle observation unavailable (Android snapshot helper failed: ${CONFLICT_MESSAGE}). The action itself succeeded; take a snapshot to observe the result.`,
      ].join('\n'),
      '',
    )
    expect(conflictTap?.code).toBe('uiautomation_conflict')
    expect(conflictTap?.message).toContain(CONFLICT_MESSAGE)

    const deniedTap = detectSilentAndroidActionFailure(
      { type: 'tap', x: 540, y: 1200, long: false },
      'Tapped (540, 1200)',
      'java.lang.SecurityException: Injecting to another application requires INJECT_EVENTS permission',
    )
    expect(deniedTap?.code).toBe('input_injection_failed')
    expect(deniedTap?.message).toContain('INJECT_EVENTS')

    // App UI text inside a settled accessibility diff must NOT trigger a false-positive failure.
    const normalDiffWithSecurityText = detectSilentAndroidActionFailure(
      { type: 'tap', ref: '@e1', long: false },
      [
        'Tapped @e1 (540, 1200)',
        'settled after 180ms: +1 -0 (~10 unchanged)',
        '+ @e4 [text] "SecurityException: INJECT_EVENTS"',
        '= @e2 [button] "UiAutomationService already registered!"',
      ].join('\n'),
      '',
    )
    expect(normalDiffWithSecurityText).toBeNull()

    // Normal transient settle timeout remains non-fatal.
    const transientSettle = detectSilentAndroidActionFailure(
      { type: 'tap', x: 540, y: 1200, long: false },
      [
        'Tapped (540, 1200)',
        'not settled after 10000ms',
        'hint: The UI kept changing for the whole settle budget, so no settled diff is shown.',
      ].join('\n'),
      '',
    )
    expect(transientSettle).toBeNull()
  })
})

describe('AgentActions Android UiAutomation conflict and tap failure handling', () => {
  it('rewrites Android snapshot failures backed by a UiAutomation conflict log without ADB restart guidance', async () => {
    const dataDir = await makeTempDir()
    const diagLog = path.join(dataDir, 'diag-conflict.ndjson')
    await writeFile(
      diagLog,
      `${JSON.stringify({
        level: 'warn',
        phase: 'android_snapshot_helper_session_fallback',
        data: { reason: CONFLICT_MESSAGE, instrumentation: { statusCode: 2 } },
      })}\n`,
    )

    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      () => {},
      'darwin',
      {
        execCli: async (args) => {
          if (args[0] === 'snapshot') {
            return {
              code: 1,
              stdout: '',
              stderr: [
                'Error (COMMAND_FAILED): Android snapshot helper failed: adb timed out after 30000ms. Next: adb timed out — run adb kill-server && adb start-server, check adb devices, then retry.',
                `Log: ${diagLog}`,
              ].join('\n'),
            }
          }
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )

    await expect(
      actions.run('s1', ANDROID_PHYSICAL, { type: 'snapshot' }, new AbortController().signal),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ActionError &&
        error.code === 'uiautomation_conflict' &&
        error.message.includes(CONFLICT_MESSAGE) &&
        error.message.includes('Restarting the ADB server will not clear') &&
        !error.message.includes('adb kill-server'),
    )
    await actions.dispose()
  })

  it('rejects Android device_tap when agent-device exits 0 with a silent UiAutomation or INJECT_EVENTS failure', async () => {
    const dataDir = await makeTempDir()
    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      () => {},
      'darwin',
      {
        execCli: async (args) => {
          if (args[0] === 'press') {
            return {
              code: 0,
              stdout: [
                'Tapped (540, 1200)',
                'not settled after 480ms',
                `hint: Settle observation unavailable (Android snapshot helper failed: ${CONFLICT_MESSAGE}). The action itself succeeded; take a snapshot to observe the result.`,
              ].join('\n'),
              stderr: '',
            }
          }
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )

    await expect(
      actions.run(
        's1',
        ANDROID_PHYSICAL,
        { type: 'tap', x: 540, y: 1200, long: false },
        new AbortController().signal,
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ActionError &&
        error.code === 'uiautomation_conflict' &&
        error.message.includes(CONFLICT_MESSAGE),
    )
    await actions.dispose()
  })
})

describe('patched agent-device Android snapshot fail-fast and input error detection', () => {
  const fakeDevice = {
    platform: 'android',
    id: '192.168.1.42:5555',
    name: 'Pixel 10',
    kind: 'device',
  }

  const fakeApkBytes = Buffer.from('fake-android-snapshot-helper-apk')
  const fakeApkSha256 = createHash('sha256').update(fakeApkBytes).digest('hex')

  async function makeFakeArtifact() {
    const dir = await makeTempDir()
    const apkPath = path.join(dir, 'fake-helper.apk')
    await writeFile(apkPath, fakeApkBytes)
    return {
      apkPath,
      manifest: {
        name: 'android-snapshot-helper',
        version: '0.22.7',
        versionCode: 22007,
        sha256: fakeApkSha256,
        packageName: 'com.callstack.agentdevice.snapshothelper',
        instrumentationRunner: 'com.callstack.agentdevice.snapshothelper/.SnapshotInstrumentation',
        helperApiVersion: 3,
        outputFormat: 'uiautomator-xml',
        statusProtocol: 'android-snapshot-helper-v1',
      },
    }
  }

  async function loadPatchedModules() {
    await import(agentDeviceModuleUrl('c001q.js'))
    const execMod = (await import(agentDeviceModuleUrl('exec.js'))) as {
      b: <T>(
        ctx: { host: { env: NodeJS.ProcessEnv; cwd: string }; requestEnv: undefined },
        fn: () => Promise<T>,
      ) => Promise<T>
    }
    const mechanics = (await import(agentDeviceModuleUrl('c0n16.js'))) as {
      snapshotAndroid: (
        device: typeof fakeDevice,
        options: Record<string, unknown>,
      ) => Promise<{ nodes: unknown[] }>
      pressAndroid: (
        device: typeof fakeDevice,
        x: number,
        y: number,
        options?: Record<string, unknown>,
      ) => Promise<void>
      backAndroid: (device: typeof fakeDevice) => Promise<void>
      typeAndroid: (device: typeof fakeDevice, text: string) => Promise<void>
      withAndroidAdbProvider: <T>(
        provider: Record<string, unknown>,
        scope: { serial: string },
        fn: () => Promise<T>,
      ) => Promise<T>
      resetAndroidSnapshotHelperSessions: () => Promise<void>
      resetAndroidSnapshotHelperInstallCache: () => void
    }
    const interactionsMod = (await import(agentDeviceModuleUrl('c0l00.js'))) as {
      a: (ctx: Record<string, unknown>) => {
        press: (
          target: Record<string, unknown>,
          options?: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>
      }
    }
    const contracts = (await import(agentDeviceModuleUrl('sdk-contracts.js'))) as {
      C: new (
        code: string,
        message: string,
        details?: Record<string, unknown>,
        cause?: unknown,
      ) => Error & { code: string; details?: Record<string, unknown> }
    }
    const adbErrors = (await import(agentDeviceModuleUrl('c0n00.js'))) as {
      assertAndroidInputShellResult: (
        result: { exitCode: number; stdout: string; stderr: string },
        action: string,
      ) => unknown
    }
    const hostCtx = { host: { env: { ...process.env }, cwd: process.cwd() }, requestEnv: undefined }
    return { execMod, mechanics, interactionsMod, contracts, adbErrors, hostCtx }
  }

  function makeInstalledHelperProvider(
    execCalls: string[][],
    extra: {
      onForward?: (port: number) => void
      onOneShotInstrument?: (args: string[]) => { exitCode: number; stdout: string; stderr: string }
      spawn?: (args: string[]) => ChildProcess
    } = {},
  ) {
    return {
      exec: async (args: string[]) => {
        execCalls.push(args)
        if (args[0] === 'forward' && args[1]?.startsWith('tcp:')) {
          extra.onForward?.(Number(args[1].slice(4)))
        }
        const joined = args.join(' ')
        if (joined.includes('pm path')) {
          return {
            exitCode: 0,
            stdout: 'package:/data/app/com.callstack.agentdevice.snapshothelper/base.apk\n',
            stderr: '',
          }
        }
        if (joined.includes('dumpsys package')) {
          return {
            exitCode: 0,
            stdout:
              'Package [com.callstack.agentdevice.snapshothelper] (1234):\n    versionCode=22007 minSdk=23 targetSdk=36\n',
            stderr: '',
          }
        }
        if (joined.includes('pm list instrumentation')) {
          return {
            exitCode: 0,
            stdout:
              'instrumentation:com.callstack.agentdevice.snapshothelper/.SnapshotInstrumentation (target=com.callstack.agentdevice.snapshothelper)\n',
            stderr: '',
          }
        }
        if (joined.includes('pidof')) {
          return { exitCode: 0, stdout: 'AGENT_DEVICE_NO_HELPER\n', stderr: '' }
        }
        if (joined.includes('am instrument') && !joined.includes('authenticated-session-v1')) {
          if (extra.onOneShotInstrument) return extra.onOneShotInstrument(args)
          throw new Error('Unexpected fallback to one-shot instrumentation!')
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      pull: async (_remotePath: string, localPath: string) => {
        await writeFile(localPath, fakeApkBytes)
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      ...(extra.spawn ? { spawn: extra.spawn } : {}),
    }
  }

  it('fails fast on persistent helper UiAutomationService already-registered conflict without falling back to one-shot instrumentation', async () => {
    const { execMod, mechanics, hostCtx } = await loadPatchedModules()
    const fakeArtifact = await makeFakeArtifact()
    await mechanics.resetAndroidSnapshotHelperSessions()
    mechanics.resetAndroidSnapshotHelperInstallCache()

    const execCalls: string[][] = []
    let forwardedPort = 0

    const helperAdb = makeInstalledHelperProvider(execCalls, {
      onForward: (port) => {
        forwardedPort = port
      },
      spawn: (args: string[]) => {
        const socketIdx = args.indexOf('sessionSocket')
        const socketName = socketIdx >= 0 ? args[socketIdx + 1] : ''
        const proc = createFakeHelperProcess()
        void startFakeHelperSessionServer(forwardedPort, (cmdLine) => {
          const [, requestId = ''] = cmdLine.split(' ')
          return [
            'agentDeviceProtocol=android-snapshot-helper-v1',
            'outputFormat=uiautomator-xml',
            `requestId=${requestId}`,
            'ok=false',
            'errorType=java.lang.IllegalStateException',
            `message=${CONFLICT_MESSAGE}`,
            '',
            '',
          ].join('\n')
        }).then(({ secretHex }) => {
          proc.stdout.emit(
            'data',
            [
              'INSTRUMENTATION_STATUS: agentDeviceProtocol=android-snapshot-helper-v1',
              'INSTRUMENTATION_STATUS: sessionReady=true',
              `INSTRUMENTATION_STATUS: sessionSocket=${socketName}`,
              `INSTRUMENTATION_STATUS: sessionSecret=${secretHex}`,
              'INSTRUMENTATION_STATUS: sessionCommands=input,screenshot,focus,snapshot-immediate,snapshot-short-idle',
              'INSTRUMENTATION_STATUS_CODE: 2',
              '',
            ].join('\n'),
          )
        })
        return proc as unknown as ChildProcess
      },
    })

    try {
      let caught: (Error & { details?: Record<string, unknown> }) | null = null
      try {
        await execMod.b(hostCtx, () =>
          mechanics.snapshotAndroid(fakeDevice, {
            helperAdb,
            helperArtifact: fakeArtifact,
          }),
        )
      } catch (error) {
        caught = error as Error & { details?: Record<string, unknown> }
      }

      expect(caught).not.toBeNull()
      expect(caught?.message).toContain(CONFLICT_MESSAGE)
      expect(caught?.details?.androidCaptureFailureReason).toBe('uiautomation-conflict')
      expect(caught?.details?.retriable).toBe(false)
      expect(String(caught?.details?.hint ?? '')).toContain('UiAutomation')
      expect(String(caught?.details?.hint ?? '')).not.toContain('adb kill-server')

      // Must NOT invoke one-shot instrumentation fallback at all.
      const oneShotCalls = execCalls.filter(
        (args) => args.includes('instrument') && !args.includes('authenticated-session-v1'),
      )
      expect(oneShotCalls).toEqual([])
    } finally {
      await mechanics.resetAndroidSnapshotHelperSessions()
      mechanics.resetAndroidSnapshotHelperInstallCache()
    }
  })

  it('fails fast when persistent helper exits before ready with a UiAutomation conflict in instrumentation output', async () => {
    const { execMod, mechanics, hostCtx } = await loadPatchedModules()
    const fakeArtifact = await makeFakeArtifact()
    await mechanics.resetAndroidSnapshotHelperSessions()
    mechanics.resetAndroidSnapshotHelperInstallCache()

    const execCalls: string[][] = []
    const helperAdb = makeInstalledHelperProvider(execCalls, {
      spawn: () => {
        const proc = createFakeHelperProcess()
        setTimeout(() => {
          proc.stdout.emit(
            'data',
            [
              `INSTRUMENTATION_RESULT: shortMsg=java.lang.IllegalStateException: ${CONFLICT_MESSAGE}`,
              'INSTRUMENTATION_CODE: 0',
              '',
            ].join('\n'),
          )
          proc.exitCode = 1
          proc.emit('exit', 1, null)
          proc.emit('close', 1, null)
        }, 5)
        return proc as unknown as ChildProcess
      },
    })

    try {
      let caught: (Error & { details?: Record<string, unknown> }) | null = null
      try {
        await execMod.b(hostCtx, () =>
          mechanics.snapshotAndroid(fakeDevice, {
            helperAdb,
            helperArtifact: fakeArtifact,
          }),
        )
      } catch (error) {
        caught = error as Error & { details?: Record<string, unknown> }
      }

      expect(caught).not.toBeNull()
      expect(caught?.message).toContain(CONFLICT_MESSAGE)
      expect(caught?.details?.androidCaptureFailureReason).toBe('uiautomation-conflict')
      expect(caught?.details?.retriable).toBe(false)
      expect(String(caught?.details?.hint ?? '')).not.toContain('adb kill-server')

      const oneShotCalls = execCalls.filter(
        (args) => args.includes('instrument') && !args.includes('authenticated-session-v1'),
      )
      expect(oneShotCalls).toEqual([])
    } finally {
      await mechanics.resetAndroidSnapshotHelperSessions()
      mechanics.resetAndroidSnapshotHelperInstallCache()
    }
  })

  it('preserves one-shot instrumentation fallback for normal transient persistent helper failures', async () => {
    const { execMod, mechanics, hostCtx } = await loadPatchedModules()
    const fakeArtifact = await makeFakeArtifact()
    await mechanics.resetAndroidSnapshotHelperSessions()
    mechanics.resetAndroidSnapshotHelperInstallCache()

    const execCalls: string[][] = []
    let forwardedPort = 0

    const helperAdb = makeInstalledHelperProvider(execCalls, {
      onForward: (port) => {
        forwardedPort = port
      },
      onOneShotInstrument: () => ({
        exitCode: 0,
        stdout: buildValidOneShotInstrumentationOutput(),
        stderr: '',
      }),
      spawn: (args: string[]) => {
        const socketIdx = args.indexOf('sessionSocket')
        const socketName = socketIdx >= 0 ? args[socketIdx + 1] : ''
        const proc = createFakeHelperProcess()
        void startFakeHelperSessionServer(forwardedPort, (cmdLine) => {
          const [, requestId = ''] = cmdLine.split(' ')
          return [
            'agentDeviceProtocol=android-snapshot-helper-v1',
            'outputFormat=uiautomator-xml',
            `requestId=${requestId}`,
            'ok=false',
            'errorType=java.io.IOException',
            'message=Transient binder disconnect',
            '',
            '',
          ].join('\n')
        }).then(({ secretHex }) => {
          proc.stdout.emit(
            'data',
            [
              'INSTRUMENTATION_STATUS: agentDeviceProtocol=android-snapshot-helper-v1',
              'INSTRUMENTATION_STATUS: sessionReady=true',
              `INSTRUMENTATION_STATUS: sessionSocket=${socketName}`,
              `INSTRUMENTATION_STATUS: sessionSecret=${secretHex}`,
              'INSTRUMENTATION_STATUS: sessionCommands=input,screenshot,focus',
              'INSTRUMENTATION_STATUS_CODE: 2',
              '',
            ].join('\n'),
          )
        })
        return proc as unknown as ChildProcess
      },
    })

    try {
      const snapshot = await execMod.b(hostCtx, () =>
        mechanics.snapshotAndroid(fakeDevice, {
          helperAdb,
          helperArtifact: fakeArtifact,
        }),
      )

      expect(snapshot.nodes.length).toBeGreaterThan(0)
      const oneShotCalls = execCalls.filter(
        (args) => args.includes('instrument') && !args.includes('authenticated-session-v1'),
      )
      expect(oneShotCalls.length).toBe(1)
    } finally {
      await mechanics.resetAndroidSnapshotHelperSessions()
      mechanics.resetAndroidSnapshotHelperInstallCache()
    }
  })

  it('surfaces UiAutomation conflict during press --settle instead of claiming the action succeeded, while keeping transient settle failures non-fatal', async () => {
    const { interactionsMod, contracts } = await loadPatchedModules()
    const makeSessions = () => {
      const store = new Map<string, Record<string, unknown>>([['s1', { name: 's1' }]])
      return {
        get: async (name: string) => store.get(name),
        set: async (session: Record<string, unknown>) => {
          store.set(String(session.name), session)
        },
      }
    }

    // 1. Pre-action baseline UiAutomation conflict fails fast before dispatching the tap.
    let tapCalledOnPreConflict = false
    const preConflictInteractions = interactionsMod.a({
      backend: {
        platform: 'android',
        captureSnapshot: async () => {
          throw new contracts.C(
            'COMMAND_FAILED',
            `Android snapshot helper failed: ${CONFLICT_MESSAGE}`,
            {
              androidCaptureFailureReason: 'uiautomation-conflict',
              retriable: false,
            },
          )
        },
        tap: async () => {
          tapCalledOnPreConflict = true
        },
      },
      sessions: makeSessions(),
    })

    await expect(
      preConflictInteractions.press(
        { kind: 'point', x: 540, y: 1200 },
        { session: 's1', settle: { quietMs: 50, timeoutMs: 500 } },
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(CONFLICT_MESSAGE) &&
        (error as { details?: Record<string, unknown> }).details?.dispatched === 'no',
    )
    expect(tapCalledOnPreConflict).toBe(false)

    // 2. Post-action settle UiAutomation conflict throws (dispatched=unknown) rather than claiming success.
    let captures = 0
    const postConflictInteractions = interactionsMod.a({
      backend: {
        platform: 'android',
        captureSnapshot: async () => {
          captures += 1
          if (captures === 1) {
            return { snapshot: { nodes: [], createdAt: Date.now() } }
          }
          throw new contracts.C(
            'COMMAND_FAILED',
            `Android snapshot helper failed: ${CONFLICT_MESSAGE}`,
            {
              androidCaptureFailureReason: 'uiautomation-conflict',
              retriable: false,
            },
          )
        },
        tap: async () => undefined,
      },
      sessions: makeSessions(),
    })

    await expect(
      postConflictInteractions.press(
        { kind: 'point', x: 540, y: 1200 },
        { session: 's1', settle: { quietMs: 50, timeoutMs: 500 } },
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(CONFLICT_MESSAGE) &&
        (error as { details?: Record<string, unknown> }).details?.dispatched === 'unknown',
    )

    // 3. Normal transient accessibility timeout during settle remains best-effort and does not fail the tap.
    let tapCalledOnTransient = false
    const transientInteractions = interactionsMod.a({
      backend: {
        platform: 'android',
        captureSnapshot: async () => {
          throw new contracts.C(
            'COMMAND_FAILED',
            'Timed out waiting for Android UiAutomation to connect',
            {
              androidCaptureFailureReason: 'accessibility-timeout',
            },
          )
        },
        tap: async () => {
          tapCalledOnTransient = true
        },
      },
      sessions: makeSessions(),
    })

    const transientResult = await transientInteractions.press(
      { kind: 'point', x: 540, y: 1200 },
      { session: 's1', settle: { quietMs: 50, timeoutMs: 500 } },
    )
    expect(tapCalledOnTransient).toBe(true)
    expect((transientResult.settle as { settled?: boolean })?.settled).toBe(false)
  })

  it('surfaces Android input tap/keyevent/text failures even when adb shell exits 0', async () => {
    const { execMod, mechanics, adbErrors, hostCtx } = await loadPatchedModules()
    await mechanics.resetAndroidSnapshotHelperSessions()

    // Exit 0 with INJECT_EVENTS SecurityException on stdout must reject (not silently succeed).
    await expect(
      execMod.b(hostCtx, () =>
        mechanics.withAndroidAdbProvider(
          {
            exec: async () => ({
              exitCode: 0,
              stdout:
                'java.lang.SecurityException: Injecting to another application requires INJECT_EVENTS permission\n',
              stderr: '',
            }),
          },
          { serial: fakeDevice.id },
          () => mechanics.pressAndroid(fakeDevice, 540, 1200),
        ),
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes('INJECT_EVENTS') &&
        (error as { details?: Record<string, unknown> }).details?.dispatched === 'no' &&
        String((error as { details?: Record<string, unknown> }).details?.hint ?? '').includes(
          'Developer Options',
        ),
    )

    // Exit 0 with Exception occurred while executing 'tap' on stderr must reject with the root cause.
    await expect(
      execMod.b(hostCtx, () =>
        mechanics.withAndroidAdbProvider(
          {
            exec: async () => ({
              exitCode: 0,
              stdout: '',
              stderr: "Exception occurred while executing 'tap':\njava.lang.RuntimeException: fail",
            }),
          },
          { serial: fakeDevice.id },
          () => mechanics.pressAndroid(fakeDevice, 540, 1200),
        ),
      ),
    ).rejects.toThrow(/java\.lang\.RuntimeException: fail/)

    // Exit 0 with SecurityException on backAndroid keyevent must reject.
    await expect(
      execMod.b(hostCtx, () =>
        mechanics.withAndroidAdbProvider(
          {
            exec: async () => ({
              exitCode: 0,
              stdout: '',
              stderr:
                'java.lang.SecurityException: Injecting to another application requires INJECT_EVENTS permission\n',
            }),
          },
          { serial: fakeDevice.id },
          () => mechanics.backAndroid(fakeDevice),
        ),
      ),
    ).rejects.toThrow(/INJECT_EVENTS/)

    // typeAndroid must NOT misclassify SecurityException/INJECT_EVENTS as a non-ASCII error.
    await expect(
      execMod.b(hostCtx, () =>
        mechanics.withAndroidAdbProvider(
          {
            exec: async (args: string[]) => {
              if (args.includes('dumpsys')) return { exitCode: 0, stdout: '', stderr: '' }
              return {
                exitCode: 0,
                stdout: '',
                stderr:
                  "Exception occurred while executing 'text':\njava.lang.SecurityException: Injecting to another application requires INJECT_EVENTS permission\n",
              }
            },
          },
          { serial: fakeDevice.id },
          () => mechanics.typeAndroid(fakeDevice, 'hello'),
        ),
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes('INJECT_EVENTS') &&
        !error.message.includes('non-ASCII'),
    )

    // Normal clean adb shell input tap (exit 0, empty stdout/stderr) still succeeds.
    await expect(
      execMod.b(hostCtx, () =>
        mechanics.withAndroidAdbProvider(
          {
            exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
          },
          { serial: fakeDevice.id },
          () => mechanics.pressAndroid(fakeDevice, 540, 1200),
        ),
      ),
    ).resolves.toBeUndefined()

    // Benign linker warning alone does not false-positive.
    expect(
      adbErrors.assertAndroidInputShellResult(
        { exitCode: 0, stdout: '', stderr: 'WARNING: linker: unused DT entry' },
        'tap',
      ),
    ).toBeDefined()
  })
})
