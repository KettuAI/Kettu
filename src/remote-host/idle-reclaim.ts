import net from 'node:net'
import type { PortChannel } from '@shared/port-channel'
import { Downloads, type AnyDownloadSource, type DownloadsOptions } from './downloads'
import type { Connect } from './forwards'
import { UploadCounts } from './uploads'

const IDLE_MS = 60_000
const MAX_GC_PAUSE_MS = 100

interface PendingRequest {
  method: string
  sessionId?: string
  terminalId?: string
  decryptedAt: number
}

// HostForwards calls this only after validating the grant. Preserve its loopback dial options.
const connectForward: Connect = (host, port) =>
  net.connect({ host, port, allowHalfOpen: true, autoSelectFamily: true })

type Download = ReturnType<Downloads['open']>

/** A session can remain active after the device asks for background pacing. */
export class DeviceControlActivity {
  private readonly pendingRequests = new Map<number, PendingRequest>()
  private transfers = 0

  constructor(
    private readonly noteActivity?: () => void,
    private readonly dial: Connect = connectForward,
  ) {}

  isBusy(foreground: boolean, uploads: number): boolean {
    return foreground || uploads > 0 || this.pendingRequests.size > 0 || this.transfers > 0
  }

  startRequest(id: number, request: PendingRequest): void {
    // Bound request timing metadata even for a peer that never reads answers.
    if (this.pendingRequests.size >= 4096) {
      const oldest = this.pendingRequests.keys().next().value
      if (oldest !== undefined) this.pendingRequests.delete(oldest)
    }
    this.pendingRequests.set(id, request)
  }

  finishRequest(id: number): PendingRequest | undefined {
    const request = this.pendingRequests.get(id)
    if (!request) return undefined
    this.pendingRequests.delete(id)
    this.notifyIfDrained()
    return request
  }

  clearRequests(): void {
    this.pendingRequests.clear()
  }

  trackDownload(download: Download): Download {
    this.transfers++
    // Downloads resolves finished on success, cancellation and failure alike.
    void download.finished.then(this.transferEnded)
    return download
  }

  readonly connect: Connect = (host, port) => {
    const socket = this.dial(host, port)
    this.transfers++
    // A half-close can leave the other direction streaming indefinitely.
    socket.once('close', this.transferEnded)
    return socket
  }

  private readonly transferEnded = (): void => {
    this.transfers--
    this.notifyIfDrained()
  }

  private notifyIfDrained(): void {
    if (!this.transfers && !this.pendingRequests.size) this.noteActivity?.()
  }
}

/** All response bodies, including streamed JSON and archive downloads, pass through open. */
export class ControlDownloads extends Downloads {
  constructor(
    private readonly activity: DeviceControlActivity,
    options: DownloadsOptions,
  ) {
    super(options)
  }

  override open(source: AnyDownloadSource): Download {
    return this.activity.trackDownload(super.open(source))
  }
}

/** Observe the shared release point for claimed, cancelled and expired uploads. */
export class ControlUploadCounts extends UploadCounts {
  constructor(
    max: number,
    maxUnwritten: number | undefined,
    private readonly noteActivity?: () => void,
  ) {
    super(max, maxUnwritten)
  }

  override release(deviceId: string): void {
    super.release(deviceId)
    if (this.of(deviceId) === 0) this.noteActivity?.()
  }
}

interface IdleTimer {
  cancel(): void
}

function createIdleTimer(run: () => void, delay: number): IdleTimer {
  const timer = setTimeout(run, delay).unref()
  return { cancel: () => clearTimeout(timer) }
}

interface ReclaimerOptions {
  isBusy(): boolean
  warn(message: string): void
  gc?: (() => void) | null
  now?: () => number
  createTimer?: typeof createIdleTimer
}

export class RemoteHostIdleReclaimer {
  private timer: IdleTimer | null = null
  private readonly now: () => number
  private readonly createTimer: typeof createIdleTimer
  private gc: (() => void) | null
  private pending = 0
  private lastActivityAt = Number.NEGATIVE_INFINITY

  constructor(private readonly options: ReclaimerOptions) {
    const {
      gc = globalThis.gc,
      now = () => performance.now(),
      createTimer = createIdleTimer,
    } = options
    this.gc = typeof gc === 'function' ? gc : null
    this.now = now
    this.createTimer = createTimer
  }

  // Hot event paths only update a timestamp while the timer is armed.
  readonly noteActivity = (): void => {
    if (!this.gc) return
    this.lastActivityAt = this.now()
    if (!this.timer) this.arm(IDLE_MS)
  }

  schedule(): void {
    if (this.gc && !this.timer) this.arm(IDLE_MS)
  }

  private arm(delay: number): void {
    this.timer = this.createTimer(this.reclaim, Math.ceil(delay))
  }

  // Overlapping requests share a counter. Only the last completion starts the quiet window.
  track<T>(work: Promise<T>): Promise<T> {
    if (!this.gc) return work
    this.pending++
    return work.finally(this.finished)
  }

  // Only a dedicated binary viewer port has the same lifetime as the session.
  trackBinaryViewer<T>(port: PortChannel<T>): PortChannel<T> {
    if (!this.gc) return port
    this.pending++
    let closed = false
    const release = (): void => {
      if (closed) return
      closed = true
      this.finished()
    }
    return {
      send: (message) => port.send(message),
      onMessage: (listener) => port.onMessage(listener),
      onClose: (listener) =>
        port.onClose(() => {
          release()
          listener()
        }),
      close: () => {
        release()
        port.close()
      },
    }
  }

  stop(): void {
    this.gc = null
    this.timer?.cancel()
    this.timer = null
  }

  private readonly finished = (): void => {
    this.pending--
    if (this.pending === 0) this.noteActivity()
  }

  private readonly reclaim = (): void => {
    this.timer = null
    if (!this.gc) return
    const remaining = IDLE_MS - (this.now() - this.lastActivityAt)
    if (remaining > 0) return this.arm(remaining)
    if (this.pending > 0 || this.options.isBusy()) return this.schedule()
    const started = this.now()
    try {
      this.gc()
    } catch (error) {
      this.stop()
      this.options.warn(`Remote host idle GC failed; disabling manual GC: ${String(error)}`)
      return
    }
    const elapsed = this.now() - started
    if (elapsed <= MAX_GC_PAUSE_MS) return
    this.stop()
    this.options.warn(`Remote host GC paused for ${Math.round(elapsed)} ms; disabling manual GC`)
  }
}
