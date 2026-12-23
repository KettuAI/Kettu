import type { WebContents, WebFrameMain } from 'electron'
import { createLogger } from './log'
import { onPageGone } from './page-cleanup'

const log = createLogger('window')

/** How long a new frame may take to commit its first document. */
export const COMMIT_TIMEOUT_MS = 5_000
/** How often main looks for pending frames the page removed before they committed. */
const REMOVED_POLL_MS = 100
/** Chromium's opaque internal error page committed when a frame navigation fails. */
const CHROME_ERROR_URL = 'chrome-error://chromewebdata/'

export type TrustedSubframeKind = 'artifact' | 'isolated'

export interface SubframeIsolatedEvent {
  frameTreeNodeId: number
  kind: TrustedSubframeKind
  url: string
  reason: string
}

export interface SubframeOptions {
  /** Whether `origin` is an artifact origin the page opened with `artifact:open`. */
  isOpenedArtifact(origin: string): boolean
  /**
   * Whether `url` is an opaque-origin isolated frame (e.g. Tier-2 GenUI) opened by main for this
   * page. Unlike artifact origins, these allow nested subframes only where `mayHoldFrames` says so.
   */
  isOpenedIsolatedFrame?(url: string): boolean
  /**
   * Whether a frame inside the isolated frame at `url` leaves the window its access. A plugin's
   * page is kept from making one by its own script; if one ever came to be, it would be empty and
   * without a connection, and the page must not be able to cost the window anything by it.
   */
  mayHoldFrames?(url: string): boolean
  /** Runs once each time the page loses its access. */
  onRevoked(): void
  /** Runs once each time a revoked page restores access after reloading cleanly. */
  onRestored?(): void
  /** Runs when a trusted subframe times out or fails and is isolated without revoking the window. */
  onSubframeIsolated?(event: SubframeIsolatedEvent): void
  commitTimeoutMs?: number
}

interface TrustedTarget {
  kind: TrustedSubframeKind
  url: string
}

interface Guard {
  revoked: boolean
  /** Frames of the main frame that have not committed a document yet, by frame tree node. */
  pending: Map<number, NodeJS.Timeout>
  /** Verified main-authorized navigation target observed for a pending direct subframe. */
  trustedPending: Map<number, TrustedTarget>
  /** Trusted subframes that timed out or failed to load and stay isolated without revoking IPC. */
  isolatedBroken: Map<number, TrustedTarget>
  /** Frames of the main frame whose document is on an artifact origin the page opened. */
  artifacts: Set<number>
  /** Frames of the main frame holding a sandboxed isolated frame (e.g. GenUI) opened by main. */
  isolated: Set<number>
  /** Those of `isolated` in which a frame costs the window nothing. */
  holders: Set<number>
  /**
   * Trusted URLs, artifact origins, and frame tree nodes observed in this document so a late
   * commit on a frame already unmounted/destroyed during teardown is not misclassified as an
   * untrusted injection. Cleared on main-frame reload.
   */
  knownTrustedUrls: Set<string>
  knownArtifactOrigins: Set<string>
  knownTrustedFrameIds: Set<number>
  /** Maps `processId:routingId` to branch `frameTreeNodeId` for frames that vanish mid-navigation. */
  frameByRouting: Map<string, number>
  waiters: (() => void)[]
  poll: NodeJS.Timeout | null
}

const guards = new WeakMap<WebContents, Guard>()

function originOf(frame: WebFrameMain): string {
  try {
    return frame.origin
  } catch {
    // Its document is gone already.
    return 'null'
  }
}

function safeUrlOf(frame: WebFrameMain): string {
  try {
    return frame.url
  } catch {
    return ''
  }
}

/**
 * Extracts a scheme+host origin from `url`, handling custom schemes (`kettu-artifact://`) whose
 * Node `URL.origin` is reported as `"null"`. Returns null for opaque or hostless URLs.
 */
function urlOrigin(url: string | undefined | null): string | null {
  const parsed = url ? URL.parse(url) : null
  if (!parsed) return null
  if (parsed.origin && parsed.origin !== 'null') return parsed.origin
  if (parsed.host) return `${parsed.protocol}//${parsed.host}`
  return null
}

function isErrorPageUrl(url: string | undefined | null): boolean {
  return (
    typeof url === 'string' &&
    (url === 'chrome-error://chromewebdata' || url.startsWith(CHROME_ERROR_URL))
  )
}

function isFrameGone(frame: WebFrameMain | null | undefined): boolean {
  if (!frame) return true
  try {
    if (typeof frame.isDestroyed === 'function' && frame.isDestroyed()) return true
    if (frame.detached) return true
    return false
  } catch {
    return true
  }
}

/** The frame of `frame`'s branch that the main frame holds: itself, or the ancestor that is. */
function safeBranchOf(frame: WebFrameMain): WebFrameMain | null {
  try {
    let branch = frame
    while (branch.parent && branch.parent.parent !== null) branch = branch.parent
    return branch
  } catch {
    // The frame or an ancestor was disposed mid-walk.
    return null
  }
}

function routingKey(processId: number, routingId: number): string {
  return `${processId}:${routingId}`
}

/**
 * The app's page creates no frame of its own, so main trusts a page with a frame only while every
 * frame holds an artifact or isolated GenUI document the page opened: a new frame is pending until
 * its first document commits, and `isRevoked` turns true for any untrusted origin/URL, for an
 * untrusted frame that does not commit within 5 s, and for unauthorized nested frames. Slow or
 * failed loads on a main-authorized artifact/GenUI frame, or frames already destroyed before
 * commit, isolate/clean up only that subframe without revoking whole-window IPC. The page is
 * trusted again once its main frame loads a new document with no frames.
 */
export function watchSubframes(contents: WebContents, options: SubframeOptions): void {
  const guard: Guard = {
    revoked: false,
    pending: new Map(),
    trustedPending: new Map(),
    isolatedBroken: new Map(),
    artifacts: new Set(),
    isolated: new Set(),
    holders: new Set(),
    knownTrustedUrls: new Set(),
    knownArtifactOrigins: new Set(),
    knownTrustedFrameIds: new Set(),
    frameByRouting: new Map(),
    waiters: [],
    poll: null,
  }
  guards.set(contents, guard)
  const timeoutMs = options.commitTimeoutMs ?? COMMIT_TIMEOUT_MS

  const trustedTarget = (url: string | undefined | null): TrustedTarget | null => {
    if (!url) return null
    const origin = urlOrigin(url)
    if (origin !== null && options.isOpenedArtifact(origin)) {
      return { kind: 'artifact', url }
    }
    if (options.isOpenedIsolatedFrame?.(url) ?? false) {
      return { kind: 'isolated', url }
    }
    return null
  }

  const rememberKnownTrusted = (target: TrustedTarget, id?: number): void => {
    guard.knownTrustedUrls.add(target.url)
    if (target.kind === 'artifact') {
      const origin = urlOrigin(target.url)
      if (origin !== null) guard.knownArtifactOrigins.add(origin)
    }
    if (id !== undefined) guard.knownTrustedFrameIds.add(id)
  }

  const isKnownTrustedTeardownUrl = (url: string | undefined | null): boolean => {
    if (!url) return false
    if (trustedTarget(url) !== null) return true
    if (guard.knownTrustedUrls.has(url)) return true
    const origin = urlOrigin(url)
    return origin !== null && guard.knownArtifactOrigins.has(origin)
  }

  const rememberRouting = (frame: WebFrameMain, branchId: number): void => {
    try {
      guard.frameByRouting.set(routingKey(frame.processId, frame.routingId), branchId)
    } catch {
      // Frame disposed while reading processId/routingId.
    }
  }

  const dropFrameState = (id: number): void => {
    guard.trustedPending.delete(id)
    guard.isolatedBroken.delete(id)
    guard.artifacts.delete(id)
    guard.isolated.delete(id)
    guard.holders.delete(id)
    guard.knownTrustedFrameIds.delete(id)
    for (const [key, mappedId] of guard.frameByRouting) {
      if (mappedId === id) guard.frameByRouting.delete(key)
    }
  }

  const mayNest = (id: number): boolean => guard.artifacts.has(id) || guard.holders.has(id)

  const settle = (): void => {
    if (guard.pending.size > 0) return
    if (guard.poll) clearInterval(guard.poll)
    guard.poll = null
    const waiters = guard.waiters
    guard.waiters = []
    for (const resolve of waiters) resolve()
  }

  const release = (id: number): void => {
    clearTimeout(guard.pending.get(id))
    guard.pending.delete(id)
    settle()
  }

  const forget = (): void => {
    for (const timer of guard.pending.values()) clearTimeout(timer)
    guard.pending.clear()
    guard.trustedPending.clear()
    guard.isolatedBroken.clear()
    guard.artifacts.clear()
    guard.isolated.clear()
    guard.holders.clear()
    guard.knownTrustedUrls.clear()
    guard.knownArtifactOrigins.clear()
    guard.knownTrustedFrameIds.clear()
    guard.frameByRouting.clear()
    settle()
  }

  const revoke = (cause: string): void => {
    if (!guard.revoked) {
      guard.revoked = true
      log.warn(`Refusing IPC and permissions from window ${contents.id} until it reloads: ${cause}`)
      options.onRevoked()
    }
    forget()
  }

  const findDirectChild = (id: number): WebFrameMain | null => {
    if (contents.isDestroyed()) return null
    try {
      const frame = contents.mainFrame.frames.find((f) => f.frameTreeNodeId === id)
      if (!frame || isFrameGone(frame)) return null
      return frame
    } catch {
      return null
    }
  }

  const findInSubtree = (processId: number, routingId: number): WebFrameMain | null => {
    if (contents.isDestroyed()) return null
    try {
      return (
        contents.mainFrame.framesInSubtree.find(
          (f) => f.processId === processId && f.routingId === routingId,
        ) ?? null
      )
    } catch {
      return null
    }
  }

  const pruneRemovedPending = (): void => {
    for (const pending of [...guard.pending.keys()]) {
      if (!findDirectChild(pending)) {
        guard.trustedPending.delete(pending)
        release(pending)
      }
    }
    for (const degradedId of [...guard.isolatedBroken.keys()]) {
      if (!findDirectChild(degradedId)) {
        guard.isolatedBroken.delete(degradedId)
      }
    }
  }

  const isolateSubframe = (id: number, target: TrustedTarget, reason: string): void => {
    const alreadyIsolated = guard.isolatedBroken.has(id)
    guard.isolatedBroken.set(id, target)
    guard.trustedPending.delete(id)
    guard.artifacts.delete(id)
    guard.isolated.delete(id)
    guard.holders.delete(id)
    rememberKnownTrusted(target, id)
    if (!alreadyIsolated) {
      log.warn(
        `Isolating trusted ${target.kind} subframe ${id} in window ${contents.id} (${target.url}) without revoking window IPC: ${reason}`,
      )
      options.onSubframeIsolated?.({
        frameTreeNodeId: id,
        kind: target.kind,
        url: target.url,
        reason,
      })
    }
    release(id)
  }

  const hold = (id: number): void => {
    if (guard.pending.has(id)) return
    guard.pending.set(
      id,
      setTimeout(() => {
        const frame = findDirectChild(id)
        if (!frame) {
          guard.trustedPending.delete(id)
          release(id)
          return
        }
        const trusted = guard.trustedPending.get(id) ?? trustedTarget(safeUrlOf(frame))
        if (trusted) {
          isolateSubframe(id, trusted, `did not commit within ${timeoutMs} ms`)
          return
        }
        revoke(`a frame did not load within ${timeoutMs} ms`)
      }, timeoutMs),
    )
    guard.poll ??= setInterval(pruneRemovedPending, REMOVED_POLL_MS)
  }

  const observeNavigation = (
    frame: WebFrameMain | null | undefined,
    url: string,
    isMainFrame: boolean,
    isSameDocument: boolean,
    prevent?: () => void,
  ): void => {
    if (isMainFrame || isSameDocument || guard.revoked) return
    if (isFrameGone(frame)) return
    const branch = safeBranchOf(frame!)
    if (!branch || branch !== frame) return
    const id = branch.frameTreeNodeId
    rememberRouting(frame!, id)
    const target = trustedTarget(url)
    if (target) {
      guard.trustedPending.set(id, target)
      rememberKnownTrusted(target, id)
      return
    }
    // Untrusted navigation target on a direct subframe: drop any trusted pending marker so a
    // subsequent timeout or commit cannot bypass revocation.
    guard.trustedPending.delete(id)
    guard.knownTrustedFrameIds.delete(id)
    if (guard.isolatedBroken.has(id) && prevent) {
      log.warn(
        `Blocked untrusted navigation (${url || 'about:blank'}) in isolated subframe ${id} of window ${contents.id}`,
      )
      prevent()
    }
  }

  const handleDestroyedFrameNavigate = (
    url: string,
    processId: number,
    routingId: number,
    knownId?: number,
  ): void => {
    const id = knownId ?? guard.frameByRouting.get(routingKey(processId, routingId))
    const trackedTrusted =
      id !== undefined &&
      (guard.trustedPending.has(id) ||
        guard.isolatedBroken.has(id) ||
        guard.artifacts.has(id) ||
        guard.isolated.has(id) ||
        guard.knownTrustedFrameIds.has(id))
    pruneRemovedPending()
    const benignTeardownUrl = url === '' || url === 'about:blank' || isErrorPageUrl(url)
    if (isKnownTrustedTeardownUrl(url) || (trackedTrusted && benignTeardownUrl)) {
      if (id !== undefined) {
        dropFrameState(id)
        release(id)
      }
      log.info(
        `Ignoring navigation on already-destroyed trusted subframe in window ${contents.id} (${url || 'about:blank'})`,
      )
      return
    }
    revoke(`it created a frame (${url || 'about:blank'})`)
  }

  const handleLoadFailure = (
    errorCode: number,
    errorDescription: string,
    validatedURL: string,
    isMainFrame: boolean,
    processId: number,
    routingId: number,
  ): void => {
    if (isMainFrame || guard.revoked) return
    const frame = findInSubtree(processId, routingId)
    let id: number | undefined
    if (frame && !isFrameGone(frame)) {
      const branch = safeBranchOf(frame)
      if (!branch) return
      if (branch !== frame) {
        // Nested iframe failure inside an opened artifact stays isolated to that artifact.
        return
      }
      id = branch.frameTreeNodeId
      rememberRouting(frame, id)
    } else {
      id = guard.frameByRouting.get(routingKey(processId, routingId))
    }
    const target =
      (id !== undefined ? (guard.trustedPending.get(id) ?? guard.isolatedBroken.get(id)) : null) ??
      trustedTarget(validatedURL)
    if (target) {
      if (id !== undefined && findDirectChild(id)) {
        const detail = errorDescription ? `${errorCode} ${errorDescription}` : String(errorCode)
        isolateSubframe(id, target, `load failed (${detail})`)
      } else {
        if (id !== undefined) {
          dropFrameState(id)
          release(id)
        }
        pruneRemovedPending()
      }
      return
    }
    if (id !== undefined && !findDirectChild(id)) {
      guard.trustedPending.delete(id)
      release(id)
    }
  }

  contents.on('frame-created', (_, { frame }) => {
    if (guard.revoked) return
    if (!frame) {
      log.info(`Ignoring already-destroyed frame during frame-created in window ${contents.id}`)
      return
    }
    if (isFrameGone(frame)) {
      log.info(`Ignoring detached frame during frame-created in window ${contents.id}`)
      return
    }
    let parent: WebFrameMain | null
    try {
      parent = frame.parent
    } catch {
      log.info(`Ignoring disposed frame during frame-created in window ${contents.id}`)
      return
    }
    if (parent === null) return
    const branch = safeBranchOf(frame)
    if (!branch || isFrameGone(branch)) {
      log.info(`Ignoring frame with disposed branch during frame-created in window ${contents.id}`)
      return
    }
    if (branch === frame) {
      const id = frame.frameTreeNodeId
      rememberRouting(frame, id)
      const initialTarget = trustedTarget(safeUrlOf(frame))
      if (initialTarget) {
        guard.trustedPending.set(id, initialTarget)
        rememberKnownTrusted(initialTarget, id)
      }
      return hold(id)
    }
    if (!mayNest(branch.frameTreeNodeId)) revoke('it created a frame in a frame')
  })

  contents.on('will-frame-navigate', (details) => {
    observeNavigation(details.frame, details.url, details.isMainFrame, details.isSameDocument, () =>
      details.preventDefault(),
    )
  })

  contents.on('did-start-navigation', (details) => {
    observeNavigation(details.frame, details.url, details.isMainFrame, details.isSameDocument)
  })

  contents.on(
    'did-fail-load',
    (_, errorCode, errorDescription, validatedURL, isMainFrame, processId, routingId) => {
      handleLoadFailure(
        errorCode,
        errorDescription,
        validatedURL,
        isMainFrame,
        processId,
        routingId,
      )
    },
  )

  contents.on(
    'did-fail-provisional-load',
    (_, errorCode, errorDescription, validatedURL, isMainFrame, processId, routingId) => {
      handleLoadFailure(
        errorCode,
        errorDescription,
        validatedURL,
        isMainFrame,
        processId,
        routingId,
      )
    },
  )

  contents.on('did-frame-navigate', (_, url, _code, _status, isMainFrame, processId, routingId) => {
    if (isMainFrame || guard.revoked) return
    const frame = findInSubtree(processId, routingId)
    if (!frame || isFrameGone(frame)) {
      let knownId: number | undefined
      if (frame) {
        try {
          knownId = frame.frameTreeNodeId
        } catch {
          knownId = undefined
        }
      }
      return handleDestroyedFrameNavigate(url, processId, routingId, knownId)
    }
    const branch = safeBranchOf(frame)
    if (!branch || isFrameGone(branch)) {
      return handleDestroyedFrameNavigate(url, processId, routingId)
    }
    const id = branch.frameTreeNodeId
    rememberRouting(frame, id)
    if (branch !== frame) {
      if (!mayNest(id)) revoke(`it created a frame (${url || 'about:blank'})`)
      return
    }
    // By origin, not URL: a page that empties itself with about:blank stays on its own origin.
    const origin = originOf(frame)
    if (options.isOpenedArtifact(origin)) {
      guard.artifacts.add(id)
      guard.isolatedBroken.delete(id)
      guard.trustedPending.delete(id)
      guard.knownArtifactOrigins.add(origin)
      guard.knownTrustedFrameIds.add(id)
      release(id)
      return
    }
    // Sandboxed isolated frames (e.g. GenUI) commit with an opaque ("null") origin on an exact
    // main-issued URL bound to this window and never permit nested subframes. If an already-opened
    // isolated frame clears itself to about:blank while keeping its opaque origin, keep trusting
    // the window without allowing newly created about:blank frames.
    const frameUrl = safeUrlOf(frame)
    if (origin === 'null' && frameUrl === url) {
      if (options.isOpenedIsolatedFrame?.(url) ?? false) {
        guard.isolated.add(id)
        if (options.mayHoldFrames?.(url)) guard.holders.add(id)
        guard.isolatedBroken.delete(id)
        guard.trustedPending.delete(id)
        guard.knownTrustedUrls.add(url)
        guard.knownTrustedFrameIds.add(id)
        release(id)
        return
      }
      if (url === 'about:blank' && guard.isolated.has(id)) {
        release(id)
        return
      }
    }
    // A trusted artifact or isolated GenUI subframe that fails to load may commit Chromium's
    // opaque error page; isolate only that subframe instead of revoking the entire window.
    if (origin === 'null' && isErrorPageUrl(url)) {
      const trusted =
        guard.trustedPending.get(id) ??
        guard.isolatedBroken.get(id) ??
        (guard.artifacts.has(id)
          ? { kind: 'artifact' as const, url }
          : guard.isolated.has(id)
            ? { kind: 'isolated' as const, url }
            : null)
      if (trusted) {
        isolateSubframe(id, trusted, 'committed an error page')
        return
      }
    }
    return revoke(`it created a frame (${url || 'about:blank'})`)
  })
  // Never let a revoked page's beforeunload handler (including a hung or untrusted subframe) block
  // reloading back into a trusted document.
  contents.on('will-prevent-unload', (event) => {
    if (guard.revoked) event.preventDefault()
  })
  // A new document replaces the frames of the old one; one that still has frames stays refused.
  contents.on('did-navigate', () => {
    if (contents.mainFrame.frames.length > 0) return
    const wasRevoked = guard.revoked
    guard.revoked = false
    forget()
    if (wasRevoked) {
      log.info(`Restored IPC and permissions for window ${contents.id} after reload`)
      options.onRestored?.()
    }
  })
  onPageGone(contents, forget)
}

/** Whether the page in `contents` lost its access through a frame since its main frame loaded. */
export function isRevoked(contents: WebContents): boolean {
  return guards.get(contents)?.revoked ?? false
}

/** Whether a specific direct subframe was isolated after a trusted slow-load timeout or failure. */
export function isSubframeIsolated(contents: WebContents, frameTreeNodeId: number): boolean {
  return guards.get(contents)?.isolatedBroken.has(frameTreeNodeId) ?? false
}

/** Whether a frame of the page has not committed its first document yet. */
export function hasPendingFrame(contents: WebContents): boolean {
  return (guards.get(contents)?.pending.size ?? 0) > 0
}

/** Resolves once no frame of the page is pending, or null when none is now. */
export function framesSettled(contents: WebContents): Promise<void> | null {
  const guard = guards.get(contents)
  if (!guard || guard.pending.size === 0) return null
  return new Promise((resolve) => guard.waiters.push(resolve))
}
