// Stalled-screenshot recovery and occluded/minimized capture fallback for external CDP targets
// (both Desktop extension tabs and direct CDP AutoConnect tabs).

import { SCREENSHOT_JPEG_QUALITY } from './cdp'
import type { CdpTarget } from './transport'

/** How long an initial external `Page.captureScreenshot` may stall before waking the compositor. */
export const EXTERNAL_SCREENSHOT_STALL_MS = 2_000
/** Faster stall threshold immediately after a mouse click on an external tab. */
export const EXTERNAL_SCREENSHOT_POST_CLICK_STALL_MS = 1_200
/** Grace period for the original capture to resolve once the compositor capturer hold is active. */
export const EXTERNAL_SCREENSHOT_WAKE_WAIT_MS = 1_200
/** Timeout for retrying `Page.captureScreenshot` while the compositor capturer hold is active. */
export const EXTERNAL_SCREENSHOT_RETRY_MS = 1_800
/** Timeout for occluded/minimized view-level (`fromSurface: false`) / screencast fallback. */
export const EXTERNAL_SCREENSHOT_FALLBACK_MS = 1_800
/** Per-command bound for best-effort recovery CDP commands so a wedged pipe cannot stall recovery. */
export const EXTERNAL_SCREENSHOT_CMD_MS = 800
/** Window after `mouseReleased` during which post-click stall detection triggers faster. */
const POST_CLICK_WINDOW_MS = 10_000
/** Window during which a tab that recently stalled proactively holds a screencast capturer ref. */
const OCCLUDED_HINT_TTL_MS = 60_000

const TIMEOUT_ERROR_RE = /\btimed?\s*out\b/i

export interface ExternalScreenshotTimings {
  stallMs?: number
  postClickStallMs?: number
  wakeWaitMs?: number
  retryMs?: number
  fallbackMs?: number
  cmdTimeoutMs?: number
  postClickWindowMs?: number
  occludedHintTtlMs?: number
}

export interface SteadyExternalScreenshotOptions {
  timeoutMs?: number
  signal?: AbortSignal
  log?: (level: 'warn' | 'error', message: string) => void
  timings?: ExternalScreenshotTimings
}

interface ObservedTabState {
  lastClickAt: number
  occludedUntil: number
  lastCaptureParams: Record<string, unknown> | null
}

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  return new Error(typeof reason === 'string' && reason ? reason : 'The screenshot was cancelled.')
}

function isTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return TIMEOUT_ERROR_RE.test(message)
}

function isEmptyScreenshotPayload(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || !('data' in value)) return false
  const data = (value as { data?: unknown }).data
  return typeof data === 'string' && data.length === 0
}

function isNonEmptyScreenshotPayload(value: unknown): value is { data: string } {
  if (typeof value !== 'object' || value === null || !('data' in value)) return false
  const data = (value as { data?: unknown }).data
  return typeof data === 'string' && data.length > 0
}

function isClippedOrFullPage(params: Record<string, unknown> | null): boolean {
  if (!params) return false
  return params.clip !== undefined || params.captureBeyondViewport === true
}

function buildViewFallbackParams(
  observed: Record<string, unknown> | null,
): Record<string, unknown> {
  const base: Record<string, unknown> = observed
    ? { ...observed }
    : { format: 'jpeg', quality: SCREENSHOT_JPEG_QUALITY }
  delete base.captureBeyondViewport
  return {
    ...base,
    fromSurface: false,
  }
}

type RaceOutcome<T> =
  | { kind: 'resolved'; value: T }
  | { kind: 'rejected'; error: unknown }
  | { kind: 'timeout' }
  | { kind: 'aborted'; error: Error }

function raceWithTimeout<T>(
  promises: readonly Promise<T>[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RaceOutcome<T>> {
  if (signal?.aborted) {
    return Promise.resolve({ kind: 'aborted', error: abortReason(signal) })
  }
  if (timeoutMs <= 0) {
    return Promise.resolve({ kind: 'timeout' })
  }
  return new Promise<RaceOutcome<T>>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (outcome: RaceOutcome<T>): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    const onAbort = (): void => finish({ kind: 'aborted', error: abortReason(signal!) })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs)
      timer.unref?.()
    }
    for (const promise of promises) {
      promise.then(
        (value) => finish({ kind: 'resolved', value }),
        (error) => finish({ kind: 'rejected', error }),
      )
    }
  })
}

async function sendBounded(
  target: CdpTarget,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted || target.isDestroyed() || target.isCrashed()) return false
  const cmd = Promise.resolve().then(() => target.sendCommand(method, params))
  void cmd.catch(() => {})
  const outcome = await raceWithTimeout([cmd], timeoutMs, signal)
  return outcome.kind === 'resolved'
}

/**
 * Tracks external CDP target interactions and stabilizes `Page.captureScreenshot` against
 * minimized/occluded browser compositor stalls without stealing window focus.
 */
export class ExternalScreenshotHelper {
  private readonly tabs = new Map<string, ObservedTabState>()
  private readonly observedTargets = new WeakMap<CdpTarget, Map<string, CdpTarget>>()
  private readonly now: () => number

  constructor(
    private readonly defaultTimings: ExternalScreenshotTimings = {},
    now: () => number = Date.now,
  ) {
    this.now = now
  }

  /**
   * Returns a lightweight CdpTarget proxy that observes `Input.dispatchMouseEvent` clicks and the
   * exact `Page.captureScreenshot` parameters so fallback captures preserve clip and quality.
   */
  observeTarget(tabId: string, target: CdpTarget): CdpTarget {
    let byTab = this.observedTargets.get(target)
    if (!byTab) {
      byTab = new Map()
      this.observedTargets.set(target, byTab)
    }
    const existing = byTab.get(tabId)
    if (existing) return existing

    const state = this.stateOf(tabId)
    const wrapped: CdpTarget = {
      getURL: () => target.getURL(),
      getTitle: () => target.getTitle(),
      isDestroyed: () => target.isDestroyed(),
      isCrashed: () => target.isCrashed(),
      onMessage: (listener) => target.onMessage(listener),
      sendCommand: <T = unknown>(method: string, params?: Record<string, unknown>) => {
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
          state.lastClickAt = this.now()
        } else if (method === 'Page.captureScreenshot') {
          state.lastCaptureParams = params ? { ...params } : {}
        }
        return target.sendCommand<T>(method, params)
      },
    }
    byTab.set(tabId, wrapped)
    return wrapped
  }

  /** Drops tracked state when a tab closes or detaches permanently. */
  forgetTab(tabId: string): void {
    this.tabs.delete(tabId)
  }

  /**
   * Runs an external browser screenshot with bounded stall detection, occluded compositor wake-up
   * (`Emulation.setFocusEmulationEnabled` + `Page.startScreencast` capturer hold + layout flush),
   * capture retry, and view/screencast fallback when `fromSurface: true` stalls on minimized or
   * occluded Windows browsers.
   */
  async steady<T>(
    tabId: string,
    target: CdpTarget,
    capture: () => Promise<T>,
    options: SteadyExternalScreenshotOptions = {},
  ): Promise<T> {
    const signal = options.signal
    if (signal?.aborted) throw abortReason(signal)

    const timings = { ...this.defaultTimings, ...options.timings }
    const stallBaseMs = timings.stallMs ?? EXTERNAL_SCREENSHOT_STALL_MS
    const postClickStallMs = timings.postClickStallMs ?? EXTERNAL_SCREENSHOT_POST_CLICK_STALL_MS
    const wakeWaitMs = timings.wakeWaitMs ?? EXTERNAL_SCREENSHOT_WAKE_WAIT_MS
    const retryMs = timings.retryMs ?? EXTERNAL_SCREENSHOT_RETRY_MS
    const fallbackMs = timings.fallbackMs ?? EXTERNAL_SCREENSHOT_FALLBACK_MS
    const cmdTimeoutMs = timings.cmdTimeoutMs ?? EXTERNAL_SCREENSHOT_CMD_MS
    const postClickWindowMs = timings.postClickWindowMs ?? POST_CLICK_WINDOW_MS
    const occludedHintTtlMs = timings.occludedHintTtlMs ?? OCCLUDED_HINT_TTL_MS

    const startedAt = this.now()
    const overallDeadline =
      options.timeoutMs !== undefined ? startedAt + Math.max(0, options.timeoutMs) : Infinity
    const remaining = (): number =>
      Number.isFinite(overallDeadline) ? Math.max(0, overallDeadline - this.now()) : Infinity
    const bounded = (budgetMs: number): number => {
      const rem = remaining()
      return Number.isFinite(rem) ? Math.min(budgetMs, rem) : budgetMs
    }

    const state = this.stateOf(tabId)
    state.lastCaptureParams = null
    const recentClick = state.lastClickAt > 0 && startedAt - state.lastClickAt <= postClickWindowMs
    const knownOccluded = state.occludedUntil > startedAt
    const firstStallMs = recentClick || knownOccluded ? postClickStallMs : stallBaseMs

    let closed = false
    let screencastRequested = false
    let offScreencast: (() => void) | null = null
    let latestScreencastData: string | null = null
    let resolveScreencastFrame: ((value: { data: string }) => void) | null = null
    const screencastFramePromise = new Promise<{ data: string }>((resolve) => {
      resolveScreencastFrame = resolve
    })

    const ensureScreencastListener = (): void => {
      if (offScreencast || closed) return
      offScreencast = target.onMessage((method, params) => {
        if (method !== 'Page.screencastFrame') return
        const sessionId = params.sessionId
        if (typeof sessionId === 'number' && !target.isDestroyed()) {
          void target.sendCommand('Page.screencastFrameAck', { sessionId }).catch(() => {})
        }
        const data = params.data
        if (typeof data === 'string' && data.length > 0) {
          latestScreencastData = data
          resolveScreencastFrame?.({ data })
          resolveScreencastFrame = null
        }
      })
    }

    const wakeCompositor = async (): Promise<void> => {
      if (closed || signal?.aborted || target.isDestroyed() || target.isCrashed()) return
      ensureScreencastListener()
      const quality =
        typeof state.lastCaptureParams?.quality === 'number'
          ? state.lastCaptureParams.quality
          : SCREENSHOT_JPEG_QUALITY
      await sendBounded(
        target,
        'Emulation.setFocusEmulationEnabled',
        { enabled: true },
        bounded(cmdTimeoutMs),
        signal,
      )
      if (closed || signal?.aborted || target.isDestroyed() || target.isCrashed()) return
      if (!screencastRequested) {
        screencastRequested = true
        await sendBounded(
          target,
          'Page.startScreencast',
          { format: 'jpeg', quality, everyNthFrame: 1 },
          bounded(cmdTimeoutMs),
          signal,
        )
        if (closed) {
          if (!target.isDestroyed()) {
            void target.sendCommand('Page.stopScreencast', {}).catch(() => {})
          }
          return
        }
      }
      if (closed || signal?.aborted || target.isDestroyed() || target.isCrashed()) return
      // Non-mutating layout flush nudges Blink/Viz to commit a frame while capturer ref is held.
      await sendBounded(
        target,
        'Runtime.evaluate',
        {
          expression: 'void document.documentElement?.getBoundingClientRect()',
          silent: true,
          returnByValue: true,
        },
        bounded(cmdTimeoutMs),
        signal,
      )
    }

    const cleanup = (): void => {
      closed = true
      offScreencast?.()
      offScreencast = null
      if (screencastRequested) {
        screencastRequested = false
        if (!target.isDestroyed()) {
          void target.sendCommand('Page.stopScreencast', {}).catch(() => {})
        }
      }
    }

    const startAttempt = (): {
      promise: Promise<T>
      isPending: () => boolean
      isFailed: () => boolean
    } => {
      let pending = true
      let failed = false
      const promise = Promise.resolve()
        .then(capture)
        .then((value) => {
          pending = false
          if (isEmptyScreenshotPayload(value)) {
            failed = true
            throw new Error('External browser screenshot returned an empty frame.')
          }
          return value
        })
      promise.catch(() => {
        pending = false
        failed = true
      })
      return {
        promise,
        isPending: () => pending,
        isFailed: () => failed,
      }
    }

    try {
      // Tabs that already stalled on an occluded/minimized window proactively hold a screencast
      // capturer ref before capturing so subsequent screenshots resolve immediately.
      if (knownOccluded) {
        await wakeCompositor()
        if (signal?.aborted) throw abortReason(signal)
      }

      const primary = startAttempt()
      const firstBudget = bounded(firstStallMs)
      const first = await raceWithTimeout([primary.promise], firstBudget, signal)

      if (first.kind === 'resolved') return first.value
      if (first.kind === 'aborted') throw first.error
      if (first.kind === 'rejected' && !isTimeoutError(first.error)) {
        // Blank occluded frames fall through to compositor recovery; genuine CDP errors rethrow.
        const isBlankFrame =
          first.error instanceof Error && first.error.message.includes('empty frame')
        if (!isBlankFrame) throw first.error
      }
      if (remaining() <= 0) {
        throw new Error('External browser screenshot timed out.')
      }

      // Mark tab as occluded so follow-up captures wake the compositor up front.
      state.occludedUntil = this.now() + occludedHintTtlMs
      options.log?.(
        'warn',
        `External browser screenshot stalled on ${tabId}; waking occluded compositor and retrying.`,
      )

      const livePromises = (): Promise<T>[] => (primary.isPending() ? [primary.promise] : [])

      // Stage 1: wake the occluded compositor without stealing focus; if the original capture was
      // waiting on a missing BeginMainFrame, it may resolve as soon as the capturer ref attaches.
      const wakePromise = wakeCompositor()
      if (primary.isPending()) {
        const duringWake = await Promise.race([
          wakePromise.then(() => ({ kind: 'wake_done' as const })),
          raceWithTimeout([primary.promise], bounded(cmdTimeoutMs * 3), signal),
        ])
        if (duringWake.kind === 'resolved') return duringWake.value
        if (duringWake.kind === 'aborted') throw duringWake.error
      } else {
        await wakePromise
      }
      if (signal?.aborted) throw abortReason(signal)

      if (primary.isPending() && remaining() > 0) {
        const afterWake = await raceWithTimeout([primary.promise], bounded(wakeWaitMs), signal)
        if (afterWake.kind === 'resolved') return afterWake.value
        if (afterWake.kind === 'aborted') throw afterWake.error
      }

      // Stage 2: retry `capture()` with the compositor capturer hold already active.
      let retry: ReturnType<typeof startAttempt> | null = null
      if (remaining() > 0 && !target.isDestroyed() && !target.isCrashed()) {
        retry = startAttempt()
        const racers = [...livePromises(), retry.promise]
        const retried = await raceWithTimeout(racers, bounded(retryMs), signal)
        if (retried.kind === 'resolved') return retried.value
        if (retried.kind === 'aborted') throw retried.error
        if (retried.kind === 'rejected' && !isTimeoutError(retried.error)) {
          const isBlankFrame =
            retried.error instanceof Error && retried.error.message.includes('empty frame')
          if (!isBlankFrame && !primary.isPending()) throw retried.error
        }
      }

      // Stage 3: occluded/minimized capture fallback when `fromSurface: true` still stalls.
      if (remaining() > 0 && !target.isDestroyed() && !target.isCrashed()) {
        const clipped = isClippedOrFullPage(state.lastCaptureParams)
        if (!clipped && latestScreencastData) {
          return { data: latestScreencastData } as T
        }
        const fallbackParams = buildViewFallbackParams(state.lastCaptureParams)
        const viewCapture = Promise.resolve()
          .then(() =>
            target.sendCommand<{ data?: string }>('Page.captureScreenshot', fallbackParams),
          )
          .then((result) => {
            if (!isNonEmptyScreenshotPayload(result)) {
              throw new Error('Fallback view screenshot returned an empty frame.')
            }
            return result as T
          })
        void viewCapture.catch(() => {})

        // Ignore fallback rejections while other in-flight captures or screencast may still win.
        const fallbackCandidates: Promise<T>[] = []
        if (primary.isPending()) fallbackCandidates.push(primary.promise)
        if (retry?.isPending()) fallbackCandidates.push(retry.promise)
        fallbackCandidates.push(
          viewCapture.catch(
            () =>
              new Promise<T>(() => {
                // Keep racing other candidates until the fallback window ends.
              }),
          ),
        )
        if (!clipped) {
          fallbackCandidates.push(screencastFramePromise as Promise<T>)
        }

        const fallback = await raceWithTimeout(fallbackCandidates, bounded(fallbackMs), signal)
        if (fallback.kind === 'resolved') return fallback.value
        if (fallback.kind === 'aborted') throw fallback.error
        if (!clipped && latestScreencastData) {
          return { data: latestScreencastData } as T
        }
      }

      // Stage 4: if time still remains before the outer deadline/signal, wait for any live capture.
      const remainingLive: Promise<T>[] = []
      if (primary.isPending()) remainingLive.push(primary.promise)
      if (retry?.isPending()) remainingLive.push(retry.promise)
      if (remainingLive.length > 0 && remaining() > 0) {
        const finalWait = await raceWithTimeout(remainingLive, remaining(), signal)
        if (finalWait.kind === 'resolved') return finalWait.value
        if (finalWait.kind === 'aborted') throw finalWait.error
        if (finalWait.kind === 'rejected') throw finalWait.error
      }

      throw new Error('External browser screenshot timed out after occluded recovery.')
    } finally {
      cleanup()
    }
  }

  private stateOf(tabId: string): ObservedTabState {
    let state = this.tabs.get(tabId)
    if (!state) {
      state = { lastClickAt: 0, occludedUntil: 0, lastCaptureParams: null }
      this.tabs.set(tabId, state)
    }
    return state
  }
}
