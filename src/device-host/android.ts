// An Android emulator or phone through scrcpy's server, pushed over adb and reached through a
// forward tunnel: one socket for H.264, one for control.

import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { connect, type Socket } from 'node:net'
import type { Env } from '../agent-host/find-command'
import type { DeviceInput, DeviceScreen } from '@shared/device-host'
import { t } from '@shared/hosts-text'
import { prepareAdbServer } from './adb-server'
import { AnnexBToAvcc } from './annexb'
import { parseAdbDevices, run } from './discovery'

export { prepareAdbServer } from './adb-server'
import { DriverError, type DeviceDriver, type DriverEvents } from './driver'
import { freePort, helperPath } from './runtime'
import {
  ANDROID_KEYCODE,
  backMessage,
  clipboardMessage,
  keycodeMessage,
  resetVideoMessage,
  rotateMessage,
  SCRCPY_CODEC_H264,
  SCRCPY_VERSION,
  ScrcpyVideoReader,
  scrollMessage,
  textChunks,
  textMessage,
  touchMessage,
  type ScreenPoint,
} from './scrcpy'

const DEVICE_PATH = '/data/local/tmp/kettu-scrcpy-server.jar'
const CONNECT_TIMEOUT_MS = 15_000

const KEYCODE_BY_CODE: Record<string, number> = {
  Enter: ANDROID_KEYCODE.enter,
  NumpadEnter: ANDROID_KEYCODE.enter,
  Backspace: ANDROID_KEYCODE.del,
  Delete: ANDROID_KEYCODE.forwardDel,
  Tab: ANDROID_KEYCODE.tab,
  Escape: ANDROID_KEYCODE.back,
  ArrowUp: ANDROID_KEYCODE.dpadUp,
  ArrowDown: ANDROID_KEYCODE.dpadDown,
  ArrowLeft: ANDROID_KEYCODE.dpadLeft,
  ArrowRight: ANDROID_KEYCODE.dpadRight,
  Home: ANDROID_KEYCODE.moveHome,
  End: ANDROID_KEYCODE.moveEnd,
  PageUp: ANDROID_KEYCODE.pageUp,
  PageDown: ANDROID_KEYCODE.pageDown,
  Space: ANDROID_KEYCODE.space,
}

const BUTTON_KEYCODE: Partial<Record<string, number>> = {
  home: ANDROID_KEYCODE.home,
  recents: ANDROID_KEYCODE.appSwitch,
  lock: ANDROID_KEYCODE.power,
  volumeUp: ANDROID_KEYCODE.volumeUp,
  volumeDown: ANDROID_KEYCODE.volumeDown,
}

function connectOnce(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    const onConnect = (): void => {
      socket.off('error', onError)
      resolve(socket)
    }
    const onError = (error: Error): void => {
      socket.off('connect', onConnect)
      socket.destroy()
      reject(error)
    }
    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
}

type VideoWaitOutcome =
  | { kind: 'ready' }
  | { kind: 'retry' }
  | { kind: 'timeout' }
  | { kind: 'stopped' }
  | { kind: 'protocol'; error: DriverError }

export interface AndroidDriverDeps {
  helperPath?: typeof helperPath
  prepareAdbServer?: typeof prepareAdbServer
  run?: typeof run
  freePort?: typeof freePort
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  connectOnce?: typeof connectOnce
  connectTimeoutMs?: number
  connectRetryMs?: number
}

export class AndroidDriver implements DeviceDriver {
  private server: ChildProcess | null = null
  private video: Socket | null = null
  private control: Socket | null = null
  private port = 0
  private removingForward: Promise<void> | null = null
  private abortConnect: (() => void) | null = null
  private events: DriverEvents | null = null
  private size: { width: number; height: number } | null = null
  private codec: string | null = null
  private stopped = false
  private clipboardSequence = 1

  constructor(
    private readonly serial: string,
    private readonly adb: string,
    private readonly resourcesPath: string | null,
    private readonly env: Env,
    private readonly log: (message: string) => void,
    private readonly deps: AndroidDriverDeps = {},
  ) {}

  async start(events: DriverEvents): Promise<void> {
    this.events = events
    const findHelper = this.deps.helperPath ?? helperPath
    const prepare = this.deps.prepareAdbServer ?? prepareAdbServer
    const runCmd = this.deps.run ?? run
    const nextPort = this.deps.freePort ?? freePort
    const spawnProcess = this.deps.spawn ?? spawn
    const dial = this.deps.connectOnce ?? connectOnce

    const jar = await findHelper('scrcpy-server', this.resourcesPath)
    if (!jar) {
      throw new DriverError('helper_missing', t('devices.notInstalled', { name: 'scrcpy-server' }))
    }
    await prepare(this.adb, this.env)
    if (this.stopped) throw new DriverError('stopped', 'Stopped')
    await runCmd(this.adb, ['-s', this.serial, 'push', jar, DEVICE_PATH], this.env, 60_000)
    if (this.stopped) throw new DriverError('stopped', 'Stopped')
    const scid = randomInt(1, 0x7fffffff).toString(16).padStart(8, '0')
    const port = await nextPort()
    if (this.stopped) throw new DriverError('stopped', 'Stopped')
    await runCmd(
      this.adb,
      ['-s', this.serial, 'forward', `tcp:${port}`, `localabstract:scrcpy_${scid}`],
      this.env,
    )
    this.port = port
    try {
      if (this.stopped) throw new DriverError('stopped', 'Stopped')
      const server = spawnProcess(
        this.adb,
        [
          '-s',
          this.serial,
          'shell',
          `CLASSPATH=${DEVICE_PATH}`,
          'app_process',
          '/',
          'com.genymobile.scrcpy.Server',
          SCRCPY_VERSION,
          `scid=${scid}`,
          'log_level=info',
          'tunnel_forward=true',
          'audio=false',
          'control=true',
          'video_codec=h264',
          'max_size=1920',
          'video_bit_rate=8000000',
          'max_fps=60',
          'cleanup=true',
          'clipboard_autosync=false',
        ],
        {
          env: this.env as NodeJS.ProcessEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      )
      this.server = server
      server.stdout?.on('data', (chunk: Buffer) => this.log(chunk.toString().trimEnd()))
      server.stderr?.on('data', (chunk: Buffer) => this.log(chunk.toString().trimEnd()))
      server.once('error', (error) => {
        if (this.server === server) this.server = null
        if (!this.stopped) this.end(error.message)
      })
      server.once('exit', (code) => {
        if (this.server === server) this.server = null
        if (!this.stopped) this.end(t('devices.androidStopped', { code: code ?? 'signal' }))
      })
      this.video = await this.connectVideo(port)
      if (this.stopped) throw new DriverError('stopped', 'Stopped')
      this.control = await dial(port)
      if (this.stopped) throw new DriverError('stopped', 'Stopped')
      this.control.on('error', (error) => this.log(`Control socket: ${error.message}`))
      // Device messages (clipboard, acknowledgements) are not used.
      this.control.on('data', () => undefined)
      events.input(true)
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.teardown()
    await this.removeForward()
  }

  requestKeyframe(): void {
    // The server's capture starts with a keyframe; a reset before it exists kills its control thread.
    if (this.codec) this.write(resetVideoMessage())
  }

  send(input: DeviceInput): void {
    const size = this.size
    switch (input.type) {
      case 'touch': {
        if (!size) return
        const action = input.phase === 'begin' ? 'down' : input.phase === 'move' ? 'move' : 'up'
        this.write(touchMessage(action, input.finger ?? 0, this.point(input.x, input.y, size)))
        break
      }
      case 'scroll': {
        if (!size) return
        const notches = (delta: number): number => Math.max(-16, Math.min(16, -delta / 40))
        this.write(
          scrollMessage(this.point(input.x, input.y, size), notches(input.dx), notches(input.dy)),
        )
        break
      }
      case 'key': {
        const keycode = KEYCODE_BY_CODE[input.code]
        if (keycode !== undefined) this.write(keycodeMessage(input.phase, keycode))
        break
      }
      case 'text':
        // Injected text goes through the keyboard's character map, which has no CJK; those paste.
        if (/^[\x20-\x7e\n]*$/.test(input.text)) {
          for (const chunk of textChunks(input.text)) this.write(textMessage(chunk))
        } else {
          this.write(clipboardMessage(this.clipboardSequence++, input.text, true))
        }
        break
      case 'button':
        if (input.button === 'rotate') this.write(rotateMessage())
        else if (input.button === 'back') {
          this.write(backMessage('down'))
          this.write(backMessage('up'))
        } else {
          const keycode = BUTTON_KEYCODE[input.button]
          if (keycode === undefined) break
          this.write(keycodeMessage('down', keycode))
          this.write(keycodeMessage('up', keycode))
        }
        break
    }
  }

  screenshot(): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      execFile(
        this.adb,
        ['-s', this.serial, 'exec-out', 'screencap', '-p'],
        { env: this.env, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 15_000 },
        (error, stdout) => (error ? reject(error) : resolve(new Uint8Array(stdout))),
      )
    })
  }

  private point(x: number, y: number, size: { width: number; height: number }): ScreenPoint {
    return { x: x * size.width, y: y * size.height, width: size.width, height: size.height }
  }

  private write(message: Uint8Array): void {
    if (this.control && !this.control.destroyed) this.control.write(message)
  }

  /** The forward tunnel accepts before the server listens; its dummy byte says it does. */
  private async connectVideo(port: number): Promise<Socket> {
    const dial = this.deps.connectOnce ?? connectOnce
    const timeoutMs = this.deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
    const retryMs = this.deps.connectRetryMs ?? 250
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (this.stopped) throw new DriverError('stopped', 'Stopped')
      try {
        const socket = await dial(port)
        if (this.stopped) {
          socket.destroy()
          throw new DriverError('stopped', 'Stopped')
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          socket.destroy()
          throw new DriverError('connect', t('devices.androidStreamSlow'))
        }
        this.video = socket
        const reader = new ScrcpyVideoReader()
        const converter = new AnnexBToAvcc()
        const outcome = await this.awaitVideoSocket(socket, reader, converter, remaining)
        if (outcome.kind === 'ready') {
          if (this.stopped) {
            if (!socket.destroyed) socket.destroy()
            if (this.video === socket) this.video = null
            throw new DriverError('stopped', 'Stopped')
          }
          return socket
        }
        if (!socket.destroyed) socket.destroy()
        if (this.video === socket) this.video = null
        if (outcome.kind === 'stopped') throw new DriverError('stopped', 'Stopped')
        if (outcome.kind === 'timeout') {
          throw new DriverError('connect', t('devices.androidStreamSlow'))
        }
        if (outcome.kind === 'protocol') throw outcome.error
      } catch (error) {
        if (error instanceof DriverError) throw error
        // Not listening yet.
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new DriverError('connect', t('devices.androidStreamSlow'))
      await this.sleepConnectRetry(Math.min(retryMs, Math.max(1, remaining)))
    }
  }

  private awaitVideoSocket(
    socket: Socket,
    reader: ScrcpyVideoReader,
    converter: AnnexBToAvcc,
    waitMs: number,
  ): Promise<VideoWaitOutcome> {
    return new Promise((resolve) => {
      let phase: 'waiting' | 'ready' | 'failed' = 'waiting'
      let timer: ReturnType<typeof setTimeout> | null = null
      const abort = (): void => {
        settle({ kind: 'stopped' })
      }
      const settle = (outcome: VideoWaitOutcome): void => {
        if (phase !== 'waiting') return
        phase = outcome.kind === 'ready' ? 'ready' : 'failed'
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (this.abortConnect === abort) this.abortConnect = null
        resolve(outcome)
      }
      this.abortConnect = abort
      timer = setTimeout(
        () => {
          settle({ kind: 'timeout' })
          if (this.video === socket) this.video = null
          if (!socket.destroyed) socket.destroy()
        },
        Math.max(1, waitMs),
      )

      socket.on('data', (chunk: Buffer) => {
        if (this.stopped || phase === 'failed' || chunk.length === 0) return
        try {
          const videoEvents = reader.push(new Uint8Array(chunk))
          if (phase === 'waiting') {
            this.onVideo(videoEvents, converter)
            if (this.stopped) {
              settle({ kind: 'stopped' })
              return
            }
            settle({ kind: 'ready' })
            return
          }
          this.onVideo(videoEvents, converter)
        } catch (error) {
          const message =
            (error instanceof Error ? error.message || error.name : String(error)) ||
            t('devices.androidVideoStopped')
          this.log(`Video stream error: ${message}`)
          if (phase === 'waiting') {
            settle({ kind: 'protocol', error: new DriverError('protocol', message) })
            if (this.video === socket) this.video = null
            if (!socket.destroyed) socket.destroy()
            return
          }
          phase = 'failed'
          this.end(message)
          if (!socket.destroyed) socket.destroy()
        }
      })

      socket.once('close', () => {
        if (phase === 'waiting') {
          if (this.video === socket) this.video = null
          settle({ kind: 'retry' })
          return
        }
        if (phase === 'ready' && !this.stopped) {
          phase = 'failed'
          this.end(t('devices.androidVideoStopped'))
        }
      })

      socket.on('error', (error: Error) => {
        if (phase === 'waiting') {
          settle({ kind: 'retry' })
          if (this.video === socket) this.video = null
          if (!socket.destroyed) socket.destroy()
          return
        }
        if (phase === 'ready' && !this.stopped) {
          phase = 'failed'
          const message = error.message || error.name || t('devices.androidVideoStopped')
          this.log(`Video socket: ${message}`)
          this.end(message)
          if (!socket.destroyed) socket.destroy()
        }
      })
    })
  }

  private sleepConnectRetry(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (this.abortConnect === finish) this.abortConnect = null
        resolve()
      }
      const timer = setTimeout(finish, ms)
      this.abortConnect = finish
    })
  }

  private onVideo(events: ReturnType<ScrcpyVideoReader['push']>, converter: AnnexBToAvcc): void {
    for (const event of events) {
      if (this.stopped) return
      if (event.type === 'codec' && event.codec !== SCRCPY_CODEC_H264) {
        this.end(t('devices.noH264'))
      } else if (event.type === 'disabled') {
        this.end(event.error ? t('devices.encoderFailed') : t('devices.videoDisabled'))
      } else if (event.type === 'session') {
        this.size = { width: event.width, height: event.height }
        converter.reset()
        this.emitScreen()
      } else if (event.type === 'packet') {
        const unit = converter.push(event.data)
        if (unit.description) {
          this.codec = unit.description.codec
          this.events?.frame('description', unit.description.config)
          this.emitScreen()
        }
        if (!event.config && unit.data.length > 0) {
          this.events?.frame(unit.key || event.key ? 'key' : 'delta', unit.data)
        }
      }
    }
  }

  private emitScreen(): void {
    if (!this.size || !this.codec) return
    const screen: DeviceScreen = {
      ...this.size,
      orientation: this.size.width > this.size.height ? 'landscape_left' : 'portrait',
      codec: this.codec,
    }
    this.events?.screen(screen)
  }

  private teardown(): void {
    const abort = this.abortConnect
    this.abortConnect = null
    abort?.()
    this.video?.destroy()
    this.video = null
    this.control?.destroy()
    this.control = null
    const server = this.server
    this.server = null
    server?.kill('SIGTERM')
  }

  private removeForward(): Promise<void> {
    if (this.removingForward) return this.removingForward
    const port = this.port
    if (!port) return Promise.resolve()
    this.port = 0
    const runCmd = this.deps.run ?? run
    this.removingForward = runCmd(
      this.adb,
      ['-s', this.serial, 'forward', '--remove', `tcp:${port}`],
      this.env,
    )
      .then(() => undefined)
      .catch(() => undefined)
    return this.removingForward
  }

  private end(error: string | null): void {
    if (this.stopped) return
    this.stopped = true
    this.teardown()
    void this.removeForward()
    this.events?.ended(error)
  }
}

const BOOT_TIMEOUT_MS = 240_000
const BOOT_POLL_MS = 2_000
/** How long an emulator that did not come up gets to exit after each way of stopping it. */
const STOP_GRACE_MS = 5_000

/**
 * Starts an AVD without a window of its own, and resolves with its serial once it has booted. One
 * that does not come up within `timeoutMs` is stopped again before this rejects.
 */
export async function bootEmulator(
  emulator: string,
  adb: string,
  avd: string,
  env: Env,
  timeoutMs = BOOT_TIMEOUT_MS,
): Promise<string> {
  await prepareAdbServer(adb, env)
  const before = new Set(parseAdbDevices(await run(adb, ['devices'], env)).map((row) => row.serial))
  const child = spawn(
    emulator,
    ['-avd', avd, '-no-window', '-no-audio', '-no-boot-anim', '-gpu', 'host'],
    {
      env: env as NodeJS.ProcessEnv,
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    },
  )
  child.unref()
  const launch = { exited: false, error: null as Error | null }
  child.once('error', (error) => {
    launch.exited = true
    launch.error = error
  })
  child.once('exit', () => {
    launch.exited = true
  })
  // Emulators adb lists after this one started, which may also be the user's.
  const appeared = new Set<string>()
  try {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(BOOT_POLL_MS, deadline - Date.now())),
      )
      if (launch.error) throw launch.error
      const rows = parseAdbDevices(await run(adb, ['devices'], env).catch(() => ''))
      for (const row of rows) {
        if (before.has(row.serial) || !row.serial.startsWith('emulator-')) continue
        appeared.add(row.serial)
        if (row.state !== 'device') continue
        const booted = await run(
          adb,
          ['-s', row.serial, 'shell', 'getprop sys.boot_completed'],
          env,
          5_000,
        ).catch(() => '')
        if (booted.trim() === '1') return row.serial
      }
    }
    throw new Error(t('devices.emulatorBoot'))
  } catch (error) {
    if (!launch.exited) await stopLaunched(child, adb, avd, appeared, env)
    throw error
  }
}

/**
 * Stops an emulator `bootEmulator` started, while its process still runs: through the console of
 * the listed emulator running its AVD, which an AVD runs only once, then by signals.
 */
async function stopLaunched(
  child: ChildProcess,
  adb: string,
  avd: string,
  serials: Set<string>,
  env: Env,
): Promise<void> {
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  let killed = false
  for (const serial of serials) {
    // The console answers with the AVD's name, then OK.
    const name = await run(adb, ['-s', serial, 'emu', 'avd', 'name'], env, 5_000).catch(() => '')
    if (name.split(/\r?\n/)[0]?.trim() !== avd) continue
    await run(adb, ['-s', serial, 'emu', 'kill'], env, 5_000).catch(() => undefined)
    killed = true
  }
  if (killed && (await exitsWithin(exited, STOP_GRACE_MS))) return
  child.kill('SIGTERM')
  if (await exitsWithin(exited, STOP_GRACE_MS)) return
  child.kill('SIGKILL')
  await exitsWithin(exited, STOP_GRACE_MS)
}

function exitsWithin(exited: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    void exited.then(() => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}
