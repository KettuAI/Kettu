// A physical iPhone or iPad through one of Kettu's helpers: on iOS 27 and later the device's own
// display and HID services, before that USB screen capture with input left to the agent's runner.
// Both speak the tagged framing over stdio.

import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Env } from '../agent-host/find-command'
import type { DeviceInput, DeviceOrientation, DeviceScreen, FrameKind } from '@shared/device-host'
import { t } from '@shared/hosts-text'
import { asciiKey, DriverError, hidUsage, type DeviceDriver, type DriverEvents } from './driver'
import { encodeJsonFrame, FRAME_TAG, FrameReader, frameJson } from './framing'
import { helperPath } from './runtime'

const XCRUN = '/usr/bin/xcrun'
const DDI_MOUNT_TIMEOUT_MS = 60_000
const DDI_KILL_GRACE_MS = 2_000
const START_TIMEOUT_MS = 60_000
const PASTEBOARD_TIMEOUT_MS = 10_000

const KIND_BY_TAG: Record<number, FrameKind> = {
  [FRAME_TAG.description]: 'description',
  [FRAME_TAG.keyframe]: 'key',
  [FRAME_TAG.delta]: 'delta',
}

/** The helper's error codes, as the pane names the step that is missing. */
const HELPER_ERRORS = [
  'no-device',
  'unsupported-ios',
  'developer-mode-off',
  'ddi-not-mounted',
  'not-paired',
  'camera-in-use',
  'permission',
] as const

function helperError(code: string, message: unknown): string {
  const known = HELPER_ERRORS.find((error) => error === code)
  return known ? t(`devices.helperErrors.${known}`) : String(message ?? code)
}

export function majorVersion(osVersion: string | null): number {
  return Number.parseInt(osVersion?.split('.')[0] ?? '', 10) || 0
}

export interface IosDeviceDriverDeps {
  mountDdi?: (udid: string, env: Env, signal: AbortSignal) => Promise<void>
  spawnDdi?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  ddiTimeoutMs?: number
  spawnPasteboard?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess
  pasteboardTimeoutMs?: number
  helperPath?: typeof helperPath
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  startTimeoutMs?: number
  stopGraceMs?: number
}

function summarizeProbeStderr(stderr: string): string | null {
  for (const rawLine of stderr.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length > 0) return line.slice(0, 240)
  }
  return null
}

function terminateChildOnly(child: ChildProcess): void {
  if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') return
  try {
    child.kill('SIGTERM')
  } catch {
    return
  }
  const killTimer = setTimeout(() => {
    if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') return
    try {
      child.kill('SIGKILL')
    } catch {
      // Child already exited.
    }
  }, DDI_KILL_GRACE_MS)
  killTimer.unref?.()
  child.once('exit', () => clearTimeout(killTimer))
  child.once('error', () => clearTimeout(killTimer))
}

function defaultMountDdi(
  udid: string,
  env: Env,
  signal: AbortSignal,
  spawnProcess: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess = spawn,
  timeoutMs = DDI_MOUNT_TIMEOUT_MS,
): Promise<void> {
  if (signal.aborted) return Promise.reject(new DriverError('stopped', 'Stopped'))
  return new Promise<void>((resolve, reject) => {
    const child = spawnProcess(
      XCRUN,
      ['devicectl', 'device', 'info', 'ddiServices', '--device', udid],
      { env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'ignore', 'pipe'] },
    )
    let stderr = ''
    let done = false
    const finish = (error: Error | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }
    const onAbort = (): void => {
      terminateChildOnly(child)
      finish(new DriverError('stopped', 'Stopped'))
    }
    const timer = setTimeout(() => {
      terminateChildOnly(child)
      finish(new DriverError('ddi-mount-timeout', t('devices.ddiProbeTimedOut')))
    }, timeoutMs)
    signal.addEventListener('abort', onAbort, { once: true })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4_096) stderr += chunk.toString()
    })
    child.once('error', (error) => {
      finish(
        new DriverError('ddi-not-mounted', t('devices.ddiProbeFailed', { reason: error.message })),
      )
    })
    child.once('exit', (code, exitSignal) => {
      if (code === 0) {
        finish(null)
        return
      }
      const reason =
        summarizeProbeStderr(stderr) ?? `devicectl exited (${code ?? exitSignal ?? 'unknown'})`
      finish(new DriverError('ddi-not-mounted', t('devices.ddiProbeFailed', { reason })))
    })
  })
}

function raceWithStop(work: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    void work.catch(() => undefined)
    return Promise.reject(new DriverError('stopped', 'Stopped'))
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new DriverError('stopped', 'Stopped'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export class IosDeviceDriver implements DeviceDriver {
  private child: ChildProcess | null = null
  private stopping: Promise<void> | null = null
  private readonly stopController = new AbortController()
  private abortStart: ((error: Error) => void) | null = null
  private events: DriverEvents | null = null
  private stopped = false
  private hid = false
  private textQueue: Promise<void> = Promise.resolve()
  private textPending = 0

  constructor(
    private readonly udid: string,
    private readonly osVersion: string | null,
    private readonly resourcesPath: string | null,
    private readonly env: Env,
    private readonly log: (message: string) => void,
    private readonly deps: IosDeviceDriverDeps = {},
  ) {}

  async start(events: DriverEvents): Promise<void> {
    this.events = events
    if (this.stopped) throw new DriverError('stopped', 'Stopped')
    const modern = majorVersion(this.osVersion) >= 27
    const findHelper = this.deps.helperPath ?? helperPath
    const spawnProcess = this.deps.spawn ?? spawn
    // Only iOS 27+ `kettu-ios-device` uses CoreDevice DDI services; pre-iOS 27 USB screen capture
    // uses CoreMediaIO/AVFoundation and does not need a DDI probe.
    if (modern) {
      const mountDdi =
        this.deps.mountDdi ??
        ((udid, env, signal) =>
          defaultMountDdi(udid, env, signal, this.deps.spawnDdi ?? spawn, this.deps.ddiTimeoutMs))
      try {
        await raceWithStop(
          mountDdi(this.udid, this.env, this.stopController.signal),
          this.stopController.signal,
        )
      } catch (error) {
        if (this.stopped || (error instanceof DriverError && error.code === 'stopped')) {
          throw new DriverError('stopped', 'Stopped')
        }
        if (error instanceof DriverError) throw error
        const reason = error instanceof Error ? error.message : String(error)
        throw new DriverError('ddi-not-mounted', t('devices.ddiProbeFailed', { reason }))
      }
      if (this.stopped) throw new DriverError('stopped', 'Stopped')
    }
    const name = modern ? 'kettu-ios-device' : 'kettu-ios-usb-capture'
    const helper = await findHelper(name, this.resourcesPath)
    if (this.stopped) throw new DriverError('stopped', 'Stopped')
    if (!helper) throw new DriverError('helper_missing', t('devices.notInstalled', { name }))
    const child = spawnProcess(helper, ['stream', '--udid', this.udid], {
      env: this.env as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    if (this.stopped) {
      await this.stop()
      throw new DriverError('stopped', 'Stopped')
    }
    child.stdin?.on('error', () => undefined)
    child.stderr?.on('data', (chunk: Buffer) => this.log(chunk.toString().trimEnd()))
    const reader = new FrameReader()
    let phase: 'starting' | 'ready' | 'failed' = 'starting'
    let settle: ((error: Error | null) => void) | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    const ready = new Promise<void>((resolve, reject) => {
      settle = (error) => {
        if (!settle) return
        settle = null
        this.abortStart = null
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (error) {
          phase = 'failed'
          reject(error)
        } else if (this.stopped) {
          phase = 'failed'
          reject(new DriverError('stopped', 'Stopped'))
        } else {
          phase = 'ready'
          resolve()
        }
      }
      timer = setTimeout(
        () => settle?.(new DriverError('start_timeout', t('devices.deviceStreamSlow'))),
        this.deps.startTimeoutMs ?? START_TIMEOUT_MS,
      )
    })
    const failStart = (error: Error): boolean => {
      if (phase !== 'starting') return false
      settle?.(error)
      return true
    }
    this.abortStart = (error) => {
      failStart(error)
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.stopped || phase === 'failed') return
      try {
        for (const frame of reader.push(new Uint8Array(chunk))) {
          if (this.stopped) return
          const kind = KIND_BY_TAG[frame.tag]
          if (kind) {
            events.frame(kind, frame.payload)
            continue
          }
          const value = frameJson(frame.payload) as Record<string, unknown> | null
          if (!value) continue
          if (frame.tag === FRAME_TAG.screen && value.type === 'screen') {
            const width = Number(value.width)
            const height = Number(value.height)
            if (!(width > 0 && height > 0) || typeof value.codec !== 'string') continue
            const screen: DeviceScreen = {
              width,
              height,
              orientation: (value.orientation as DeviceOrientation) ?? 'portrait',
              codec: value.codec,
            }
            events.screen(screen)
          } else if (frame.tag === FRAME_TAG.status) {
            if (value.type === 'ready') settle?.(null)
            else if (value.type === 'input') {
              this.hid = value.available === true
              events.input(this.hid)
            } else if (value.type === 'error') {
              const code = String(value.code)
              const message = helperError(code, value.message)
              if (failStart(new DriverError(code, message))) return
              if (phase === 'ready') {
                phase = 'failed'
                this.end(message)
                return
              }
            }
          }
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message || error.name : String(error)
        this.log(`Device stream error: ${detail}`)
        const stopped = t('devices.deviceStreamStopped', { code: 'protocol' })
        if (failStart(new DriverError('protocol', stopped))) return
        if (phase === 'ready') {
          phase = 'failed'
          this.end(stopped)
        }
      }
    })
    child.on('error', (error) => {
      if (failStart(new DriverError('helper_spawn', error.message))) {
        if (this.child === child) this.child = null
        return
      }
      if (phase === 'ready' && !this.stopped) {
        phase = 'failed'
        this.end(error.message)
      }
    })
    child.once('exit', (code) => {
      if (this.child === child) this.child = null
      const stopped = t('devices.deviceStreamStopped', { code: code ?? 'signal' })
      if (failStart(new DriverError('helper_exit', stopped))) return
      if (phase === 'ready' && !this.stopped) this.end(stopped)
    })
    try {
      if (this.stopped) throw new DriverError('stopped', 'Stopped')
      await ready
      if (this.stopped) throw new DriverError('stopped', 'Stopped')
    } catch (error) {
      this.abortStart = null
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (phase === 'starting') phase = 'failed'
      await this.stop()
      throw error
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.stopController.abort()
    this.abortStart?.(new DriverError('stopped', 'Stopped'))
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
        if (typeof child.exitCode !== 'number' && typeof child.signalCode !== 'string') {
          try {
            child.kill('SIGKILL')
          } catch {
            // Child already exited.
          }
        }
        finish()
      }, this.deps.stopGraceMs ?? 3_000)
      timer.unref?.()
      child.once('exit', finish)
      child.once('error', finish)
      // Closing stdin asks the helper to stop its stream and exit.
      try {
        child.stdin?.end()
      } catch {
        // Ignore stream close errors while shutting down the helper.
      }
    }).finally(() => {
      if (this.stopping === stopChild) this.stopping = null
    })
    this.stopping = stopChild
    return stopChild
  }

  requestKeyframe(): void {
    this.write(FRAME_TAG.requestKeyframe, { type: 'keyframe' })
  }

  send(input: DeviceInput): void | Promise<void> {
    if (!this.hid) return
    switch (input.type) {
      case 'touch':
        this.write(FRAME_TAG.touch, {
          type: input.phase,
          x: input.x,
          y: input.y,
          id: input.finger ?? 0,
        })
        break
      case 'scroll': {
        const to = (value: number, delta: number): number =>
          Math.min(1, Math.max(0, value - delta * 0.002))
        this.write(FRAME_TAG.touch, { type: 'begin', x: input.x, y: input.y, id: 0 })
        this.write(FRAME_TAG.touch, {
          type: 'move',
          x: to(input.x, input.dx),
          y: to(input.y, input.dy),
          id: 0,
        })
        this.write(FRAME_TAG.touch, {
          type: 'end',
          x: to(input.x, input.dx),
          y: to(input.y, input.dy),
          id: 0,
        })
        break
      }
      case 'key': {
        const usage = hidUsage(input.code)
        if (usage === null) break
        if (this.textPending > 0) {
          return this.enqueueTextInput(() => {
            if (!this.stopped && this.hid) {
              this.write(FRAME_TAG.key, { type: input.phase, usage })
            }
          })
        }
        this.write(FRAME_TAG.key, { type: input.phase, usage })
        break
      }
      case 'text': {
        const keys = [...input.text].map(asciiKey)
        if (this.textPending === 0 && keys.every((key) => key !== null)) {
          this.writeAsciiKeys(keys as Array<{ usage: number; shift: boolean }>)
          break
        }
        return this.enqueueTextInput(() => this.typeText(input.text, keys))
      }
      case 'button':
        if (
          input.button === 'home' ||
          input.button === 'lock' ||
          input.button === 'volumeUp' ||
          input.button === 'volumeDown'
        ) {
          this.write(FRAME_TAG.button, { button: input.button })
        }
        break
    }
  }

  async screenshot(): Promise<Uint8Array> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-shot-'))
    const file = path.join(dir, 'screen.png')
    try {
      await new Promise<void>((resolve, reject) =>
        execFile(
          XCRUN,
          [
            'devicectl',
            'device',
            'capture',
            'screenshot',
            '--device',
            this.udid,
            '--destination',
            file,
          ],
          { env: this.env, timeout: 30_000 },
          (error) => (error ? reject(new DriverError('screenshot', error.message)) : resolve()),
        ),
      )
      return new Uint8Array(await readFile(file))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  private enqueueTextInput(work: () => void | Promise<void>): Promise<void> {
    this.textPending += 1
    const run = this.textQueue.then(() => work())
    const settled = run.finally(() => {
      this.textPending -= 1
    })
    this.textQueue = settled.catch(() => undefined)
    return settled
  }

  private writeAsciiKeys(keys: ReadonlyArray<{ usage: number; shift: boolean }>): void {
    for (const key of keys) {
      if (key.shift) this.write(FRAME_TAG.key, { type: 'down', usage: 0xe1 })
      this.write(FRAME_TAG.key, { type: 'down', usage: key.usage })
      this.write(FRAME_TAG.key, { type: 'up', usage: key.usage })
      if (key.shift) this.write(FRAME_TAG.key, { type: 'up', usage: 0xe1 })
    }
  }

  /** Copies text onto the device pasteboard without logging or echoing the input text. */
  private copyPasteboard(text: string): Promise<void> {
    const signal = this.stopController.signal
    if (this.stopped || signal.aborted) {
      return Promise.reject(new DriverError('stopped', 'Stopped'))
    }
    const spawnPasteboard = this.deps.spawnPasteboard ?? spawn
    const timeoutMs = this.deps.pasteboardTimeoutMs ?? PASTEBOARD_TIMEOUT_MS
    return new Promise<void>((resolve, reject) => {
      const child = spawnPasteboard(
        XCRUN,
        ['devicectl', 'device', 'pasteboard', 'copy', '--device', this.udid],
        {
          env: this.env as NodeJS.ProcessEnv,
          stdio: ['pipe', 'ignore', 'ignore'],
        },
      )
      let done = false
      const finish = (error: Error | null): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve()
      }
      const onAbort = (): void => {
        terminateChildOnly(child)
        finish(new DriverError('stopped', 'Stopped'))
      }
      const timer = setTimeout(() => {
        terminateChildOnly(child)
        this.log('Device pasteboard copy timed out')
        finish(new DriverError('text_input_failed', t('devices.textInputTimedOut')))
      }, timeoutMs)
      signal.addEventListener('abort', onAbort, { once: true })
      child.stdin?.on('error', () => undefined)
      child.once('error', () => {
        this.log('Device pasteboard copy failed to start')
        finish(new DriverError('text_input_failed', t('devices.textInputFailed')))
      })
      child.once('exit', (code, exitSignal) => {
        if (code === 0 && !this.stopped && !signal.aborted) {
          finish(null)
          return
        }
        if (this.stopped || signal.aborted) {
          finish(new DriverError('stopped', 'Stopped'))
          return
        }
        this.log(`Device pasteboard copy exited (${code ?? exitSignal ?? 'unknown'})`)
        finish(new DriverError('text_input_failed', t('devices.textInputFailed')))
      })
      child.stdin?.end(text)
    })
  }

  /** ASCII as keys; other text onto the device's pasteboard and Command+V only on copy success. */
  private async typeText(
    text: string,
    keys: Array<{ usage: number; shift: boolean } | null> = [...text].map(asciiKey),
  ): Promise<void> {
    if (this.stopped || !this.hid) throw new DriverError('stopped', 'Stopped')
    if (keys.every((key) => key !== null)) {
      this.writeAsciiKeys(keys as Array<{ usage: number; shift: boolean }>)
      return
    }
    await this.copyPasteboard(text)
    if (this.stopped || !this.hid) throw new DriverError('stopped', 'Stopped')
    for (const [type, usage] of [
      ['down', 0xe3],
      ['down', 0x19],
      ['up', 0x19],
      ['up', 0xe3],
    ] as const) {
      this.write(FRAME_TAG.key, { type, usage })
    }
  }

  private write(tag: number, value: unknown): void {
    const stdin = this.child?.stdin
    if (stdin && !stdin.destroyed) stdin.write(encodeJsonFrame(tag, value))
  }

  private end(error: string | null): void {
    if (this.stopped) return
    this.stopped = true
    this.stopController.abort()
    void this.stop()
    this.events?.ended(error)
  }
}
