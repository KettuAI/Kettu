// Pairing page state machine and same-document `/pair` URL fragment watcher.
// Coordinates link pairing (with AbortSignal cancellation), hosted discovery pairing, and
// fragment-only navigation resets so a fresh `#NEW` pairing link discards stale terminal state.

import type { PairProgress } from '@shared/remote/pair'
import {
  BROWSER_PAIRING_PATH,
  normalizeShortPairingCode,
  parseBrowserPairingLink,
  type PairingPayload,
} from '@shared/remote/pairing'
import {
  redeemShortPairingCode,
  type RedeemShortPairingResult,
  type ShortPairingFetch,
} from '@shared/remote/short-pairing'
import type { DiscoveryPairProgress, HostedDiscoveredHost } from './hosted/discovery'

/** Active one-click discovery pairing controller handed back to the pairing page. */
export interface DiscoveryPairController {
  confirm(): void
  cancel(): void
  /** Resolves true once the host added this browser and the app is opening. */
  readonly done: Promise<boolean>
}

/** Active discovery pairing state displayed on the pairing page. */
export interface ActiveDiscoveryPairing {
  host: HostedDiscoveredHost
  progress: DiscoveryPairProgress
  added: boolean
}

export interface PairingLocationLike {
  readonly pathname: string
  readonly hash: string
  readonly href: string
}

export interface PairingFragmentTarget {
  addEventListener(type: 'hashchange' | 'popstate', listener: () => void): void
  removeEventListener(type: 'hashchange' | 'popstate', listener: () => void): void
}

export interface PairingStateSnapshot {
  link: string
  invalid: boolean
  progress: PairProgress | null
  added: boolean
  linkOpen: boolean
  discoveryPairing: ActiveDiscoveryPairing | null
}

export interface PairingControllerOptions {
  initial: PairingPayload | null
  /** Initial pathname + hash observed when the page rendered, to catch pre-effect changes. */
  initialKey?: string
  onPair(
    payload: PairingPayload,
    progress: (state: PairProgress) => void,
    signal: AbortSignal,
  ): Promise<boolean>
  redeemShortCode?: (code: string, signal: AbortSignal) => Promise<RedeemShortPairingResult>
  pairDiscovery?: (
    host: HostedDiscoveredHost,
    progress: (state: DiscoveryPairProgress) => void,
  ) => DiscoveryPairController
  onRefreshHosts?: () => void
  onChange(state: PairingStateSnapshot): void
  location?: PairingLocationLike | null
  target?: PairingFragmentTarget | null
}

export interface LinkPairingCopyKeys {
  readonly toggle: 'pair.linkToggleHosted' | 'pair.linkToggle'
  readonly label: 'pair.linkLabelHosted' | 'pair.linkLabel'
  readonly placeholder: 'pair.linkPlaceholderHosted' | 'pair.linkPlaceholder'
  readonly invalid: 'pair.notLinkHosted' | 'pair.notLink'
}

/**
 * Selects the `web` locale keys for manual pairing. Only hosted web builds redeem 8-character
 * short codes through the Kettu account service; self-hosted web builds stay isolated from cloud
 * lookups and prompt only for a full pairing link.
 */
export function linkPairingCopyKeys(hosted: boolean): LinkPairingCopyKeys {
  return hosted
    ? {
        toggle: 'pair.linkToggleHosted',
        label: 'pair.linkLabelHosted',
        placeholder: 'pair.linkPlaceholderHosted',
        invalid: 'pair.notLinkHosted',
      }
    : {
        toggle: 'pair.linkToggle',
        label: 'pair.linkLabel',
        placeholder: 'pair.linkPlaceholder',
        invalid: 'pair.notLink',
      }
}

/**
 * Returns a short-code redeemer for hosted builds (`accountBase` non-empty), or undefined for
 * self-hosted builds so 8-character short codes fail validation locally without cloud requests.
 */
export function shortCodeRedeemerFor(
  accountBase: string | null | undefined,
  fetch?: ShortPairingFetch,
): ((code: string, signal: AbortSignal) => Promise<RedeemShortPairingResult>) | undefined {
  const base = accountBase?.trim()
  if (!base) return undefined
  return (code, signal) =>
    redeemShortPairingCode({
      base,
      code,
      signal,
      ...(fetch ? { fetch } : {}),
    })
}

/** Parses the pairing payload from `/pair#<payload>` on `loc`, or null when absent or invalid. */
export function readPairingLink(
  loc: Pick<PairingLocationLike, 'pathname' | 'href'>,
): PairingPayload | null {
  return loc.pathname === BROWSER_PAIRING_PATH ? parseBrowserPairingLink(loc.href) : null
}

/** Stable pathname + hash key used to deduplicate paired `popstate` and `hashchange` events. */
export function pairingLocationKey(loc: Pick<PairingLocationLike, 'pathname' | 'hash'>): string {
  return `${loc.pathname}${loc.hash}`
}

function pathFromLocationKey(key: string): string {
  const hashAt = key.indexOf('#')
  return hashAt >= 0 ? key.slice(0, hashAt) : key
}

export function initialPairingState(initial: PairingPayload | null): PairingStateSnapshot {
  return {
    link: '',
    invalid: false,
    progress: initial ? { state: 'connecting' } : null,
    added: false,
    linkOpen: false,
    discoveryPairing: null,
  }
}

/**
 * Owns link-pairing and discovery-pairing lifecycles for the web pairing page and reacts to
 * same-document fragment changes (`hashchange` and `popstate`) on `/pair`.
 */
export class PairingController {
  private state: PairingStateSnapshot
  private run = 0
  private linkAbort: AbortController | null = null
  private discoverySession: DiscoveryPairController | null = null
  private stopWatching: (() => void) | null = null
  private started = false
  private disposed = false

  constructor(private readonly options: PairingControllerOptions) {
    this.state = initialPairingState(options.initial)
  }

  get snapshot(): PairingStateSnapshot {
    return this.state
  }

  start(): void {
    if (this.disposed || this.started) return
    this.started = true

    const target =
      this.options.target !== undefined
        ? this.options.target
        : typeof window !== 'undefined'
          ? window
          : null
    const loc =
      this.options.location !== undefined
        ? this.options.location
        : typeof window !== 'undefined'
          ? window.location
          : null

    let handledFromLocation = false
    if (target && loc) {
      let lastKey = this.options.initialKey ?? pairingLocationKey(loc)
      let lastPath = pathFromLocationKey(lastKey)

      const sync = (): void => {
        if (this.disposed) return
        const nextKey = pairingLocationKey(loc)
        if (nextKey === lastKey) return
        const prevPath = lastPath
        lastKey = nextKey
        lastPath = loc.pathname
        if (loc.pathname !== BROWSER_PAIRING_PATH && prevPath !== BROWSER_PAIRING_PATH) return
        handledFromLocation = true
        this.applyLocationPayload(readPairingLink(loc))
      }

      target.addEventListener('hashchange', sync)
      target.addEventListener('popstate', sync)
      this.stopWatching = () => {
        target.removeEventListener('hashchange', sync)
        target.removeEventListener('popstate', sync)
      }
      // Pick up any fragment navigation that landed between initial render and effect mount.
      sync()
    }

    if (!handledFromLocation && this.options.initial) {
      this.startLink(this.options.initial, false)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.run++
    this.stopWatching?.()
    this.stopWatching = null
    this.cancelActiveAttempts()
  }

  setLink(next: string): void {
    if (this.disposed) return
    this.update({ link: next, invalid: false })
  }

  toggleLink(): void {
    if (this.disposed) return
    this.update({ linkOpen: !this.state.linkOpen })
  }

  submitLink(): void {
    if (this.disposed) return
    const payload = parseBrowserPairingLink(this.state.link)
    if (payload) {
      this.startLink(payload, false)
      return
    }
    const shortCode = normalizeShortPairingCode(this.state.link)
    if (shortCode && this.options.redeemShortCode) {
      this.startShortCode(shortCode)
      return
    }
    this.update({ invalid: true })
  }

  startDiscovery(host: HostedDiscoveredHost): void {
    if (this.disposed || !this.options.pairDiscovery) return
    const run = ++this.run
    this.cancelActiveAttempts()
    this.update({
      progress: null,
      added: false,
      invalid: false,
      discoveryPairing: { host, progress: { state: 'connecting' }, added: false },
    })
    const session = this.options.pairDiscovery(host, (next) => {
      if (this.disposed || run !== this.run) return
      const current = this.state.discoveryPairing
      if (!current || current.host.relayId !== host.relayId) return
      this.update({ discoveryPairing: { ...current, progress: next } })
    })
    this.discoverySession = session
    void session.done.then((ok) => {
      if (this.disposed || run !== this.run) return
      this.discoverySession = null
      if (!ok) return
      const current = this.state.discoveryPairing
      if (!current) return
      this.update({ discoveryPairing: { ...current, added: true } })
    })
  }

  confirmDiscovery(): void {
    if (this.disposed) return
    this.discoverySession?.confirm()
  }

  cancelDiscovery(): void {
    if (this.disposed) return
    this.run++
    this.cancelActiveAttempts()
    this.update({ discoveryPairing: null })
    this.options.onRefreshHosts?.()
  }

  retryDiscovery(): void {
    if (this.disposed) return
    const current = this.state.discoveryPairing
    if (current) this.startDiscovery(current.host)
  }

  private applyLocationPayload(payload: PairingPayload | null): void {
    if (payload) {
      this.startLink(payload, true)
    } else {
      this.resetToIdle()
    }
  }

  private resetToIdle(): void {
    if (this.disposed) return
    this.run++
    this.cancelActiveAttempts()
    this.update({
      link: '',
      invalid: false,
      progress: null,
      added: false,
      linkOpen: false,
      discoveryPairing: null,
    })
    this.options.onRefreshHosts?.()
  }

  private startShortCode(shortCode: string): void {
    if (this.disposed || !this.options.redeemShortCode) return
    const run = ++this.run
    this.cancelActiveAttempts()
    const controller = new AbortController()
    this.linkAbort = controller
    this.update({
      invalid: false,
      added: false,
      linkOpen: false,
      discoveryPairing: null,
      progress: { state: 'connecting' },
    })
    void this.options.redeemShortCode(shortCode, controller.signal).then(
      (redeemed) => {
        if (this.disposed || run !== this.run || controller.signal.aborted) return
        this.linkAbort = null
        if (!redeemed.ok) {
          if (redeemed.reason === 'invalid') {
            this.update({ invalid: true, linkOpen: true, progress: null })
            return
          }
          const reason = redeemed.reason === 'not_found' ? 'void' : 'unreachable'
          this.update({ added: false, linkOpen: true, progress: { state: 'failed', reason } })
          return
        }
        const payload = parseBrowserPairingLink(redeemed.link)
        if (!payload) {
          this.update({
            added: false,
            linkOpen: true,
            progress: { state: 'failed', reason: 'unreachable' },
          })
          return
        }
        this.startLink(payload, false)
      },
      () => {
        if (this.disposed || run !== this.run || controller.signal.aborted) return
        this.linkAbort = null
        this.update({
          added: false,
          linkOpen: true,
          progress: { state: 'failed', reason: 'unreachable' },
        })
      },
    )
  }

  private startLink(payload: PairingPayload, clearInput: boolean): void {
    if (this.disposed) return
    const run = ++this.run
    this.cancelActiveAttempts()
    const controller = new AbortController()
    this.linkAbort = controller
    this.update({
      ...(clearInput ? { link: '' } : {}),
      invalid: false,
      added: false,
      linkOpen: false,
      discoveryPairing: null,
      progress: { state: 'connecting' },
    })
    const report = (next: PairProgress): void => {
      if (this.disposed || run !== this.run || controller.signal.aborted) return
      this.update({ progress: next })
    }
    void Promise.resolve(this.options.onPair(payload, report, controller.signal)).then(
      (ok) => {
        if (this.disposed || run !== this.run || controller.signal.aborted) return
        this.linkAbort = null
        if (ok) {
          this.update({ added: true })
          return
        }
        const progress =
          this.state.progress?.state === 'failed'
            ? this.state.progress
            : ({ state: 'failed', reason: 'unreachable' } as const)
        this.update({ added: false, linkOpen: true, progress })
        this.options.onRefreshHosts?.()
      },
      () => {
        if (this.disposed || run !== this.run || controller.signal.aborted) return
        this.linkAbort = null
        this.update({
          added: false,
          linkOpen: true,
          progress: { state: 'failed', reason: 'unreachable' },
        })
        this.options.onRefreshHosts?.()
      },
    )
  }

  private cancelActiveAttempts(): void {
    const activeLink = this.linkAbort
    this.linkAbort = null
    activeLink?.abort()
    const activeDiscovery = this.discoverySession
    this.discoverySession = null
    activeDiscovery?.cancel()
  }

  private update(patch: Partial<PairingStateSnapshot>): void {
    this.state = { ...this.state, ...patch }
    this.options.onChange(this.state)
  }
}
