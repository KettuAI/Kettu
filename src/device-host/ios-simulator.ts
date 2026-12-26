// An iOS simulator through serve-sim (Apache-2.0), run as this host's child on loopback with a
// token of its own: its `stream.avcc` carries the frames, its helper socket the input.

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type { Env } from '../agent-host/find-command'
import { t } from '@shared/hosts-text'
import type {
  DeviceFrame,
  DeviceInput,
  DeviceOrientation,
  DeviceScreen,
  FrameKind,
} from '@shared/device-host'
import { asciiKey, DriverError, hidUsage, type DeviceDriver, type DriverEvents } from './driver'
import { run } from './discovery'
import { framePlan, type FramePlan } from './frame'
import { FRAME_TAG, FrameReader, FramingError, frameJson, taggedJson } from './framing'
import { freePort, nodeCommand, packageRoot } from './runtime'
import { stopOrphanedServeSims } from './serve-sim-orphans'

const START_TIMEOUT_MS = 60_000
/** How long `simctl bootstatus` may take; a first boot migrates data for minutes, so gets longer. */
const BOOT_WAIT_MS = 180_000
const MIGRATING_BOOT_WAIT_MS = 600_000
const INPUT_ADMITTED = 0x83
const SCREEN_CONFIG = 0x82
const PASTE = 0x12
const MAX_FRAME_IMAGE_BYTES = 4 * 1024 * 1024
const MAX_SCREENSHOT_BYTES = 64 * 1024 * 1024
const SCREENSHOT_TIMEOUT_MS = 15_000
const FRAME_TIMEOUT_MS = 5_000
const MAX_CONSECUTIVE_FRAMING_ERRORS = 3
const ORIENT_WAIT_MS = 5_000
const ORIENT_POLL_MS = 100

const KIND_BY_TAG: Record<number, FrameKind> = {
  [FRAME_TAG.description]: 'description',
  [FRAME_TAG.keyframe]: 'key',
  [FRAME_TAG.delta]: 'delta',
  [FRAME_TAG.seed]: 'seed',
}

interface Started {
  url: string
  token: string
}

export interface IosSimulatorDriverDeps {
  serveSimScript?: () => string
  stopOrphanedServeSims?: typeof stopOrphanedServeSims
  freePort?: typeof freePort
  nodeCommand?: typeof nodeCommand
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  fetch?: typeof fetch
  createWebSocket?: (url: string, protocols: string[]) => WebSocket
  startTimeoutMs?: number
  stopGraceMs?: number
  screenshotTimeoutMs?: number
  frameTimeoutMs?: number
  maxScreenshotBytes?: number
}

function serveSimScript(): string {
  return path.join(packageRoot('@expo/serve-sim'), 'dist', 'serve-sim.js')
}

function codecOf(description: Uint8Array): string {
  const hex = (byte: number): string => byte.toString(16).padStart(2, '0')
  return `avc1.${hex(description[1] ?? 0x42)}${hex(description[2] ?? 0xe0)}${hex(description[3] ?? 0x1e)}`
}

export class IosSimulatorDriver implements DeviceDriver {
  private child: ChildProcess | null = null
  private stopping: Promise<void> | null = null
  private readonly stopController = new AbortController()
  private abortStart: ((error: Error) => void) | null = null
  private started: Started | null = null
  private events: DriverEvents | null = null
  private video: AbortController | null = null
  private videoRetryTimer: ReturnType<typeof setTimeout> | null = null
  private inputRetryTimer: ReturnType<typeof setTimeout> | null = null
  private consecutiveFramingErrors = 0
  private socket: WebSocket | null = null
  private admitted = false
  private stopped = false
  private orientation: DeviceOrientation = 'portrait'
  private size: { width: number; height: number } | null = null
  private codec: string | null = null
  private nextPaste = 1
  private framed: Promise<DeviceFrame | null> | null = null
  /** The frame's pressable buttons, which `frameButton` inputs name. */
  private frameButtons: FramePlan['hid'] = new Map()

  constructor(
    private readonly udid: string,
    private readonly env: Env,
    private readonly log: (message: string) => void,
    private readonly deps: IosSimulatorDriverDeps = {},
  ) {}

  async start(events: DriverEvents): Promise<void> {
    this.events = events
    const script = (this.deps.serveSimScript ?? serveSimScript)()
    await (this.deps.stopOrphanedServeSims ?? stopOrphanedServeSims)(
      script,
      this.udid,
      this.env,
      this.log,
    )
    const port = await (this.deps.freePort ?? freePort)()
    // Stopped while it looked for orphans: a serve-sim started now would have nobody to stop it.
    if (this.stopped) return
    const node = (this.deps.nodeCommand ?? nodeCommand)(this.env as NodeJS.ProcessEnv)
    const spawnProcess = this.deps.spawn ?? spawn
    const child = spawnProcess(
      node.file,
      [
        script,
        this.udid,
        '--require-token',
        '-q',
        '--port',
        String(port),
        '--disable',
        'clipboard',
      ],
      {
        // Kettu's patch of serve-sim: it would otherwise open a Device Hub window for the device.
        env: { ...node.env, SERVE_SIM_DEVICE_HUB: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    this.child = child
    child.stderr?.on('data', (chunk: Buffer) => this.log(chunk.toString().trimEnd()))
    let phase: 'starting' | 'ready' | 'failed' = 'starting'
    let settle: ((result: { value: Started } | { error: Error }) => void) | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    let lines: ReturnType<typeof createInterface> | null = null
    const started = new Promise<Started>((resolve, reject) => {
      settle = (result) => {
        if (!settle) return
        settle = null
        this.abortStart = null
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        lines?.close()
        lines = null
        if ('error' in result) {
          phase = 'failed'
          reject(result.error)
        } else if (this.stopped) {
          phase = 'failed'
          reject(new DriverError('stopped', 'Stopped'))
        } else {
          phase = 'ready'
          resolve(result.value)
        }
      }
      timer = setTimeout(
        () =>
          settle?.({
            error: new DriverError('start_timeout', t('devices.simulatorStreamSlow')),
          }),
        this.deps.startTimeoutMs ?? START_TIMEOUT_MS,
      )
      if (child.stdout) {
        lines = createInterface({ input: child.stdout })
        lines.on('line', (line) => {
          const value = (() => {
            try {
              return JSON.parse(line) as Partial<Started>
            } catch {
              return null
            }
          })()
          if (value && typeof value.url === 'string' && typeof value.token === 'string') {
            settle?.({ value: { url: value.url, token: value.token } })
          }
        })
      }
    })
    const failStart = (error: Error): boolean => {
      if (phase !== 'starting') return false
      settle?.({ error })
      return true
    }
    this.abortStart = (error) => {
      failStart(error)
    }
    child.on('error', (error) => {
      if (this.child === child) this.child = null
      if (failStart(new DriverError('helper_spawn', error.message))) return
      if (phase === 'ready' && !this.stopped) this.end(error.message)
    })
    child.once('exit', (code) => {
      if (this.child === child) this.child = null
      if (failStart(new DriverError('start_failed', t('devices.simulatorStreamFailed')))) return
      if (phase === 'ready' && !this.stopped) {
        this.end(t('devices.simulatorStopped', { code: code ?? 'signal' }))
      }
    })
    try {
      if (this.stopped) throw new DriverError('stopped', 'Stopped')
      this.started = await started
      if (this.stopped) throw new DriverError('stopped', 'Stopped')
    } catch (error) {
      this.abortStart = null
      if (phase === 'starting') phase = 'failed'
      // One that never reported its address would run on beside the next try.
      await this.stop()
      throw error
    }
    this.openInput()
    void this.readVideo()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.stopController.abort()
    this.framed = null
    this.clearRetryTimers()
    this.abortStart?.(new DriverError('stopped', 'Stopped'))
    const video = this.video
    this.video = null
    video?.abort()
    const socket = this.socket
    this.socket = null
    socket?.close()
    if (this.stopping) return this.stopping
    const child = this.child
    if (!child) return
    if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') {
      if (this.child === child) this.child = null
      return
    }
    const stopChild = new Promise<void>((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        child.off('exit', finish)
        child.off('error', finish)
        if (this.child === child) this.child = null
        resolve()
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish()
      }, this.deps.stopGraceMs ?? 3_000)
      timer.unref?.()
      child.once('exit', finish)
      child.once('error', finish)
      child.kill('SIGTERM')
    }).finally(() => {
      if (this.stopping === stopChild) this.stopping = null
    })
    this.stopping = stopChild
    return stopChild
  }

  requestKeyframe(): void {
    // A new stream starts with a description and a keyframe from the shared encoder.
    if (!this.started || this.stopped) return
    if (this.videoRetryTimer !== null) {
      clearTimeout(this.videoRetryTimer)
      this.videoRetryTimer = null
    }
    this.video?.abort()
    void this.readVideo()
  }

  send(input: DeviceInput): void {
    switch (input.type) {
      case 'touch': {
        const type = input.phase
        this.post(taggedJson(FRAME_TAG.touch, { type, ...this.rawPoint(input.x, input.y) }))
        break
      }
      case 'scroll': {
        // The simulator has no scroll events: a short drag in the opposite direction.
        const from = this.rawPoint(input.x, input.y)
        const to = this.rawPoint(
          Math.min(1, Math.max(0, input.x - input.dx * 0.002)),
          Math.min(1, Math.max(0, input.y - input.dy * 0.002)),
        )
        this.post(taggedJson(FRAME_TAG.touch, { type: 'begin', ...from }))
        this.post(taggedJson(FRAME_TAG.touch, { type: 'move', ...to }))
        this.post(taggedJson(FRAME_TAG.touch, { type: 'end', ...to }))
        break
      }
      case 'key': {
        const usage = hidUsage(input.code)
        if (usage !== null) this.post(taggedJson(FRAME_TAG.key, { type: input.phase, usage }))
        break
      }
      case 'text':
        this.typeText(input.text)
        break
      case 'button':
        if (input.button === 'rotate') this.rotate()
        else if (input.button === 'home')
          this.post(taggedJson(FRAME_TAG.button, { button: 'home' }))
        else if (input.button === 'lock')
          this.post(taggedJson(FRAME_TAG.button, { button: 'lock' }))
        else if (input.button === 'recents')
          this.post(taggedJson(FRAME_TAG.button, { button: 'app_switcher' }))
        break
      case 'frameButton': {
        const hid = this.frameButtons.get(input.name)
        if (hid) {
          const press = { button: input.name, ...hid, phase: input.phase }
          this.post(taggedJson(FRAME_TAG.button, press))
        }
        break
      }
    }
  }

  async screenshot(): Promise<Uint8Array> {
    const started = this.started
    if (!started) throw new DriverError('not_started', t('devices.simulatorNotStarted'))
    if (this.stopped) throw new DriverError('stopped', 'Stopped')
    const fetchFn = this.deps.fetch ?? fetch
    const maxBytes = this.deps.maxScreenshotBytes ?? MAX_SCREENSHOT_BYTES
    const req = this.createRequestAbort(this.deps.screenshotTimeoutMs ?? SCREENSHOT_TIMEOUT_MS)
    try {
      const response = await Promise.race([
        fetchFn(`${started.url}/api/screenshot`, {
          method: 'POST',
          headers: { authorization: `Bearer ${started.token}` },
          signal: req.controller.signal,
        }),
        req.aborted,
      ])
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        throw new DriverError(
          'screenshot',
          t('devices.screenshotFailed', { status: response.status }),
        )
      }
      const declaredLength = Number(response.headers.get('content-length'))
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        void response.body?.cancel().catch(() => {})
        this.log(`Simulator screenshot rejected: content-length ${declaredLength} exceeds limit`)
        throw new DriverError('screenshot', t('devices.screenshotTooLarge'))
      }
      if (response.body) {
        const chunks: Uint8Array[] = []
        let total = 0
        const reader = response.body.getReader()
        try {
          for (;;) {
            const next = await Promise.race([reader.read(), req.aborted])
            if (next.done) break
            total += next.value.byteLength
            if (total > maxBytes) {
              void reader.cancel().catch(() => {})
              this.log(`Simulator screenshot rejected: ${total} bytes exceeds limit`)
              throw new DriverError('screenshot', t('devices.screenshotTooLarge'))
            }
            chunks.push(next.value)
          }
        } finally {
          reader.releaseLock()
        }
        const bytes = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          bytes.set(chunk, offset)
          offset += chunk.byteLength
        }
        return bytes
      }
      const buffer = await Promise.race([response.arrayBuffer(), req.aborted])
      if (buffer.byteLength > maxBytes) {
        this.log(`Simulator screenshot rejected: ${buffer.byteLength} bytes exceeds limit`)
        throw new DriverError('screenshot', t('devices.screenshotTooLarge'))
      }
      return new Uint8Array(buffer)
    } catch (error) {
      if (error instanceof DriverError) throw error
      if (this.stopped) throw new DriverError('stopped', 'Stopped')
      if (req.isTimedOut()) {
        this.log('Simulator screenshot timed out')
        throw new DriverError('screenshot', t('devices.screenshotTimedOut'))
      }
      const detail = error instanceof Error ? error.message || error.name : String(error)
      this.log(`Simulator screenshot failed: ${detail}`)
      throw new DriverError('screenshot', t('devices.screenshotError'))
    } finally {
      req.dispose()
    }
  }

  frame(): Promise<DeviceFrame | null> {
    if (!this.started || this.stopped) return Promise.resolve(null)
    // A failed read is tried again by the next client rather than kept.
    if (!this.framed) {
      const pending = this.loadFrame().catch((error: unknown) => {
        if (!this.stopped) this.log(`Simulator frame unavailable: ${String(error)}`)
        if (this.framed === pending) this.framed = null
        return null
      })
      this.framed = pending
    }
    return this.framed
  }

  private async loadFrame(): Promise<DeviceFrame | null> {
    const started = this.started
    if (!started || this.stopped) return null
    const fetchFn = this.deps.fetch ?? fetch
    const headers = { authorization: `Bearer ${started.token}` }
    const req = this.createRequestAbort(this.deps.frameTimeoutMs ?? FRAME_TIMEOUT_MS)
    try {
      const response = await Promise.race([
        fetchFn(`${started.url}/api`, { headers, signal: req.controller.signal }),
        req.aborted,
      ])
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        throw new Error(`/api answered ${response.status}`)
      }
      const meta = (await Promise.race([response.json(), req.aborted])) as { chrome?: unknown }
      const plan = framePlan(meta.chrome)
      if (!plan) return null
      const pictures = new Map<string, Promise<ArrayBuffer>>()
      const picture = (image: string): Promise<ArrayBuffer> => {
        const query = `chrome=${encodeURIComponent(plan.chrome)}&image=${encodeURIComponent(image)}&v=2`
        let loading = pictures.get(image)
        if (!loading) {
          loading = Promise.race([
            fetchFn(`${started.url}/grid/api/devicekit-chrome?${query}`, {
              headers,
              signal: req.controller.signal,
            }),
            req.aborted,
          ]).then(async (answer) => {
            if (!answer.ok) {
              void answer.body?.cancel().catch(() => {})
              throw new Error(`${image} answered ${answer.status}`)
            }
            const png = await Promise.race([answer.arrayBuffer(), req.aborted])
            if (png.byteLength > MAX_FRAME_IMAGE_BYTES) throw new Error(`${image} is too large`)
            return png
          })
          pictures.set(image, loading)
        }
        return loading
      }
      const images = await Promise.all(
        plan.images.map(async ({ image, button, ...area }) => ({
          ...area,
          png: await picture(image),
          ...(button && {
            button: {
              name: button.name,
              hover: button.hover,
              // Without its pressed picture the button still presses; clients brighten it.
              down: button.down
                ? await picture(button.down).catch((error: unknown) => {
                    if (req.controller.signal.aborted || this.stopped) throw error
                    return null
                  })
                : null,
            },
          }),
        })),
      )
      if (req.controller.signal.aborted || this.stopped) {
        throw req.controller.signal.reason ?? new Error('aborted')
      }
      this.frameButtons = plan.hid
      return {
        width: plan.width,
        height: plan.height,
        screen: plan.screen,
        radii: plan.radii,
        body: plan.body,
        images,
      }
    } finally {
      req.dispose()
    }
  }

  private createRequestAbort(timeoutMs: number): {
    controller: AbortController
    isTimedOut: () => boolean
    aborted: Promise<never>
    dispose: () => void
  } {
    const controller = new AbortController()
    let timedOut = false
    const stopSignal = this.stopController.signal
    const onStop = (): void => {
      controller.abort(new DriverError('stopped', 'Stopped'))
    }
    if (stopSignal.aborted) {
      onStop()
    } else {
      stopSignal.addEventListener('abort', onStop, { once: true })
    }
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`Request timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    timer.unref?.()
    const aborted = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) {
        reject(controller.signal.reason ?? new Error('aborted'))
        return
      }
      controller.signal.addEventListener(
        'abort',
        () => reject(controller.signal.reason ?? new Error('aborted')),
        { once: true },
      )
    })
    aborted.catch(() => {})
    return {
      controller,
      isTimedOut: () => timedOut,
      aborted,
      dispose: () => {
        clearTimeout(timer)
        stopSignal.removeEventListener('abort', onStop)
        if (!controller.signal.aborted) {
          controller.abort(new Error('request disposed'))
        }
      },
    }
  }

  /** serve-sim takes points in the framebuffer's own orientation, which stays portrait. */
  private rawPoint(x: number, y: number): { x: number; y: number } {
    const size = this.size
    if (!size || size.width > size.height) return { x, y }
    switch (this.orientation) {
      case 'landscape_left':
        return { x: y, y: 1 - x }
      case 'landscape_right':
        return { x: 1 - y, y: x }
      case 'portrait_upside_down':
        return { x: 1 - x, y: 1 - y }
      default:
        return { x, y }
    }
  }

  async orient(orientation: DeviceOrientation): Promise<boolean> {
    if (!this.admitted) return false
    this.post(taggedJson(FRAME_TAG.orientation, { orientation }))
    // serve-sim sends a screen configuration once the device has turned.
    for (let waited = 0; this.orientation !== orientation && waited < ORIENT_WAIT_MS;) {
      await new Promise((resolve) => setTimeout(resolve, ORIENT_POLL_MS))
      waited += ORIENT_POLL_MS
    }
    return this.orientation === orientation
  }

  private rotate(): void {
    const order: DeviceOrientation[] = [
      'portrait',
      'landscape_left',
      'portrait_upside_down',
      'landscape_right',
    ]
    const next = order[(order.indexOf(this.orientation) + 1) % order.length]!
    this.post(taggedJson(FRAME_TAG.orientation, { orientation: next }))
  }

  /** ASCII goes as keys; anything else through serve-sim's paste, which writes the pasteboard and presses Command+V. */
  private typeText(text: string): void {
    const keys = [...text].map(asciiKey)
    if (keys.every((key) => key !== null)) {
      for (const key of keys) {
        if (key!.shift) this.post(taggedJson(FRAME_TAG.key, { type: 'down', usage: 0xe1 }))
        this.post(taggedJson(FRAME_TAG.key, { type: 'down', usage: key!.usage }))
        this.post(taggedJson(FRAME_TAG.key, { type: 'up', usage: key!.usage }))
        if (key!.shift) this.post(taggedJson(FRAME_TAG.key, { type: 'up', usage: 0xe1 }))
      }
      return
    }
    this.post(taggedJson(PASTE, { requestId: this.nextPaste++, text }))
  }

  private post(message: Uint8Array<ArrayBuffer>): void {
    if (this.socket?.readyState === WebSocket.OPEN && this.admitted) this.socket.send(message)
  }

  private openInput(): void {
    const started = this.started
    if (!started || this.stopped) return
    const url = `${started.url.replace(/^http/, 'ws')}/helper/${this.udid}/ws`
    const protocols = [`serve-sim.token.${started.token}`]
    const socket = this.deps.createWebSocket
      ? this.deps.createWebSocket(url, protocols)
      : new WebSocket(url, protocols)
    socket.binaryType = 'arraybuffer'
    this.socket = socket
    this.admitted = false
    socket.onmessage = (event) => {
      const bytes = new Uint8Array(event.data as ArrayBuffer)
      if (bytes[0] === INPUT_ADMITTED) {
        this.admitted = true
        this.events?.input(true)
        return
      }
      if (bytes[0] !== SCREEN_CONFIG) return
      const config = frameJson(bytes.subarray(1)) as {
        width?: number
        height?: number
        orientation?: DeviceOrientation
        inputUnavailable?: boolean
      } | null
      if (!config || !config.width || !config.height) return
      this.size = { width: config.width, height: config.height }
      this.orientation = config.orientation ?? 'portrait'
      if (config.inputUnavailable) this.events?.input(false)
      this.emitScreen()
    }
    socket.onclose = () => {
      if (this.socket !== socket) return
      this.events?.input(false)
      if (!this.stopped) {
        if (this.inputRetryTimer !== null) clearTimeout(this.inputRetryTimer)
        this.inputRetryTimer = setTimeout(() => {
          this.inputRetryTimer = null
          this.openInput()
        }, 1_000)
        this.inputRetryTimer.unref?.()
      }
    }
  }

  private emitScreen(): void {
    if (!this.size || !this.codec) return
    const screen: DeviceScreen = { ...this.size, orientation: this.orientation, codec: this.codec }
    this.events?.screen(screen)
  }

  private async readVideo(): Promise<void> {
    const started = this.started
    if (!started || this.stopped) return
    const controller = new AbortController()
    this.video = controller
    try {
      const response = await (this.deps.fetch ?? fetch)(
        `${started.url}/helper/${this.udid}/stream.avcc`,
        {
          headers: { authorization: `Bearer ${started.token}` },
          signal: controller.signal,
        },
      )
      if (!response.ok || !response.body) throw new Error(`stream.avcc answered ${response.status}`)
      const reader = new FrameReader()
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        for (const frame of reader.push(chunk)) {
          this.consecutiveFramingErrors = 0
          const kind = KIND_BY_TAG[frame.tag]
          if (!kind) continue
          if (kind === 'description') {
            this.codec = codecOf(frame.payload)
            this.emitScreen()
          }
          this.events?.frame(kind, frame.payload)
        }
      }
      if (!controller.signal.aborted && !this.stopped) this.scheduleVideoRetry(500)
    } catch (error) {
      if (controller.signal.aborted || this.stopped) return
      const message = error instanceof Error ? error.message || error.name : String(error)
      this.log(`Simulator video stopped: ${message}`)
      if (error instanceof FramingError) {
        this.consecutiveFramingErrors += 1
        if (this.consecutiveFramingErrors >= MAX_CONSECUTIVE_FRAMING_ERRORS) {
          this.end(t('devices.simulatorStopped', { code: 'protocol' }))
          return
        }
      }
      this.scheduleVideoRetry(1_000)
    }
  }

  private scheduleVideoRetry(delayMs: number): void {
    if (this.stopped) return
    if (this.videoRetryTimer !== null) clearTimeout(this.videoRetryTimer)
    this.videoRetryTimer = setTimeout(() => {
      this.videoRetryTimer = null
      this.requestKeyframe()
    }, delayMs)
    this.videoRetryTimer.unref?.()
  }

  private clearRetryTimers(): void {
    if (this.videoRetryTimer !== null) {
      clearTimeout(this.videoRetryTimer)
      this.videoRetryTimer = null
    }
    if (this.inputRetryTimer !== null) {
      clearTimeout(this.inputRetryTimer)
      this.inputRetryTimer = null
    }
  }

  private end(error: string | null): void {
    if (this.stopped) return
    void this.stop()
    this.events?.ended(error)
  }
}

/** Starts booting the simulator; false when it was booted already. */
export async function bootSimulator(xcrun: string, udid: string, env: Env): Promise<boolean> {
  let booted = true
  await run(xcrun, ['simctl', 'boot', udid], env, 120_000).catch((error: { stderr?: string }) => {
    // Booting a booted device fails with this; it is what we want.
    if (!/current state: Booted/i.test(error.stderr ?? '')) throw error
    booted = false
  })
  return booted
}

/** Waits until a simulator that is booting is up. */
export function waitUntilBooted(xcrun: string, udid: string, env: Env): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(xcrun, ['simctl', 'bootstatus', udid, '-b'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const begun = Date.now()
    let migrating = false
    let stderr = ''
    createInterface({ input: child.stdout }).on('line', (line) => {
      // The step it waits on, on a line of its own under each status: "\tWaiting on Data Migration".
      if (/^\tWaiting on Data Migration/i.test(line)) migrating = true
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2_000)
    })
    const timer = setInterval(() => {
      const limit = migrating ? MIGRATING_BOOT_WAIT_MS : BOOT_WAIT_MS
      if (Date.now() - begun < limit) return
      clearInterval(timer)
      child.kill('SIGKILL')
      reject(new Error(`simctl bootstatus did not finish within ${limit / 60_000} minutes`))
    }, 1_000)
    child.once('error', (error) => {
      clearInterval(timer)
      reject(error)
    })
    child.once('exit', (code, signal) => {
      clearInterval(timer)
      if (code === 0) resolve()
      else reject(new Error(`simctl bootstatus failed (${code ?? signal}): ${stderr.trim()}`))
    })
  })
}

export async function shutdownSimulator(xcrun: string, udid: string, env: Env): Promise<void> {
  await run(xcrun, ['simctl', 'shutdown', udid], env, 60_000).catch(() => undefined)
}
