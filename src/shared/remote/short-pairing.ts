// Client helpers for 8-character short pairing codes backed by the Kettu account service.
// Short codes are a convenience alias over the standard Noise IKpsk1 pairing link (valid for at
// most 5 minutes); hosts still require explicit 6-digit verification code confirmation before
// adding any device.

import { normalizeShortPairingCode, parsePairingLink } from './pairing'

/** Default Kettu account service origin used when callers do not supply a custom base URL. */
export const DEFAULT_SHORT_PAIRING_BASE = 'https://www.kettu.sh'

const CREATE_TIMEOUT_MS = 4_000
const REDEEM_TIMEOUT_MS = 8_000
const REVOKE_TIMEOUT_MS = 3_000

/** Fetch signature shared by Node, Electron `accountFetch`, proxied daemon fetch, and browsers. */
export type ShortPairingFetch = (url: string, init: RequestInit) => Promise<Response>

/** A short-lived 8-character pairing code returned by the account service. */
export interface ShortPairingCode {
  code: string
  expiresAt: number
}

/** Outcome of redeeming a user-entered 8-character short pairing code. */
export type RedeemShortPairingResult =
  | { ok: true; link: string; expiresAt: number }
  | { ok: false; reason: 'invalid' | 'not_found' | 'rate_limited' | 'unreachable' }

function withTimeout(
  timeoutMs: number,
  external?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const onAbort = (): void => controller.abort(external?.reason)
  if (external) {
    if (external.aborted) controller.abort(external.reason)
    else external.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    },
  }
}

function endpoint(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`
}

/**
 * Registers a pairing link with the account service to obtain an 8-character short code.
 * Best-effort: returns null on any network error, timeout, or non-2xx response so pairing never
 * blocks when the cloud service is unreachable or disabled.
 */
export async function createShortPairingCode(options: {
  base?: string
  link: string
  expiresAt?: number
  token?: string | null
  fetch?: ShortPairingFetch
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<ShortPairingCode | null> {
  if (!parsePairingLink(options.link)) return null
  const fetchFn: ShortPairingFetch = options.fetch ?? globalThis.fetch
  const base = options.base ?? DEFAULT_SHORT_PAIRING_BASE
  const { signal, cleanup } = withTimeout(options.timeoutMs ?? CREATE_TIMEOUT_MS, options.signal)
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (options.token) headers.authorization = `Bearer ${options.token}`
    const response = await fetchFn(endpoint(base, '/api/v1/pairing-codes'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        link: options.link,
        ...(typeof options.expiresAt === 'number' ? { expiresAt: options.expiresAt } : {}),
      }),
      signal,
    })
    if (!response.ok) return null
    const data = (await response.json().catch(() => null)) as {
      code?: unknown
      expiresAt?: unknown
    } | null
    if (!data || typeof data.code !== 'string' || typeof data.expiresAt !== 'number') return null
    const normalized = normalizeShortPairingCode(data.code)
    if (!normalized) return null
    return { code: normalized, expiresAt: data.expiresAt }
  } catch {
    return null
  } finally {
    cleanup()
  }
}

/**
 * Exchanges a user-entered 8-character short code for the underlying `https://kettu.sh/pair#...`
 * pairing link.
 */
export async function redeemShortPairingCode(options: {
  base?: string
  code: string
  fetch?: ShortPairingFetch
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<RedeemShortPairingResult> {
  const normalized = normalizeShortPairingCode(options.code)
  if (!normalized) return { ok: false, reason: 'invalid' }
  const fetchFn: ShortPairingFetch = options.fetch ?? globalThis.fetch
  const base = options.base ?? DEFAULT_SHORT_PAIRING_BASE
  const { signal, cleanup } = withTimeout(options.timeoutMs ?? REDEEM_TIMEOUT_MS, options.signal)
  try {
    const response = await fetchFn(endpoint(base, '/api/v1/pairing-codes/redeem'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: normalized }),
      signal,
    })
    if (response.status === 400) return { ok: false, reason: 'invalid' }
    if (response.status === 404) return { ok: false, reason: 'not_found' }
    if (response.status === 429) return { ok: false, reason: 'rate_limited' }
    if (!response.ok) return { ok: false, reason: 'unreachable' }
    const data = (await response.json().catch(() => null)) as {
      link?: unknown
      expiresAt?: unknown
    } | null
    if (!data || typeof data.link !== 'string' || !parsePairingLink(data.link)) {
      return { ok: false, reason: 'unreachable' }
    }
    return {
      ok: true,
      link: data.link,
      expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : 0,
    }
  } catch {
    return { ok: false, reason: 'unreachable' }
  } finally {
    cleanup()
  }
}

/**
 * Best-effort revocation of a short pairing code when pairing finishes, is rejected, or is
 * cancelled before its 5-minute TTL expires.
 */
export async function revokeShortPairingCode(options: {
  base?: string
  code: string
  fetch?: ShortPairingFetch
  timeoutMs?: number
}): Promise<void> {
  const normalized = normalizeShortPairingCode(options.code)
  if (!normalized) return
  const fetchFn: ShortPairingFetch = options.fetch ?? globalThis.fetch
  const base = options.base ?? DEFAULT_SHORT_PAIRING_BASE
  const { signal, cleanup } = withTimeout(options.timeoutMs ?? REVOKE_TIMEOUT_MS)
  try {
    await fetchFn(endpoint(base, '/api/v1/pairing-codes/revoke'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: normalized }),
      signal,
    })
  } catch {
    // Best-effort cleanup; expired codes are removed automatically by the service.
  } finally {
    cleanup()
  }
}

/** Where one link's short code stands, for a view of it. */
export type ShortCodeState =
  | { state: 'idle' }
  | { state: 'asking' }
  | { state: 'failed' }
  /** `revoked` once its link is no longer waiting for a device. */
  | { state: 'ready'; code: string; revoked: boolean }

/**
 * The short code of one pairing link. Making one hands the link to the account service, so it is
 * asked for only when the owner says so, once at a time, and never again by itself; a code left
 * unused is revoked.
 */
export class ShortCodeRequest {
  private current: ShortCodeState = { state: 'idle' }
  private dropped = false

  constructor(
    private readonly options: {
      create: () => Promise<{ code: string } | null>
      revoke: (code: string) => unknown
      changed: (state: ShortCodeState) => void
    },
  ) {}

  /** Asks for the code, unless one is asked for or there already. */
  async ask(): Promise<void> {
    const { state } = this.current
    if (this.dropped || state === 'asking' || state === 'ready') return
    this.set({ state: 'asking' })
    const made = await this.options.create().catch(() => null)
    if (this.dropped) {
      if (made) this.options.revoke(made.code)
      return
    }
    this.set(made ? { state: 'ready', code: made.code, revoked: false } : { state: 'failed' })
  }

  /** The link is no longer shown, or no longer waits: its code goes, also one still on its way. */
  drop(): void {
    if (this.dropped) return
    this.dropped = true
    if (this.current.state === 'ready') {
      this.options.revoke(this.current.code)
      this.set({ ...this.current, revoked: true })
    } else this.set({ state: 'idle' })
  }

  private set(state: ShortCodeState): void {
    this.current = state
    this.options.changed(state)
  }
}
