// What the launch builders of the plain ACP harnesses share: the key's name and placeholder, how a
// base URL is made to fit what a harness appends, and the user's own folder they may be given.

import type { AcpProviderLaunchInput, ProviderUserContext } from './acp-launch'

/** Sent as the key when a provider needs none, for a harness that wants one set. */
export const KEYLESS = 'local-no-key'

/** The variable that carries the key of a provider session to a harness that expands references. */
export const KEY_VARIABLE = 'KETTU_PROVIDER_KEY'

export function unsupported(input: AcpProviderLaunchInput): never {
  throw new Error(`${input.harnessId} cannot use a ${input.protocol} endpoint directly`)
}

export function hasHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
  const wanted = name.toLowerCase()
  return Object.keys(headers).some((header) => header.toLowerCase() === wanted)
}

export function trimSlashes(url: string): string {
  return url.replace(/\/+$/, '')
}

/** An Anthropic endpoint's base with its `/v1`, which Kettu's own endpoints may leave out. */
export function withVersion(url: string): string {
  const base = trimSlashes(url)
  return /\/v1$/i.test(base) ? base : `${base}/v1`
}

export function withoutVersion(url: string): string {
  return trimSlashes(url).replace(/\/v1$/i, '')
}

/** What a harness takes as the key of a provider that needs none. */
export function keyOf(input: AcpProviderLaunchInput): string {
  return input.token ?? KEYLESS
}

/** Whether the endpoint takes a key, and so a request header or variable has to carry it. */
export function keyed(input: AcpProviderLaunchInput): boolean {
  return input.token !== null && input.authKind !== 'none'
}

/** The effort a model starts on, the way the model menu picks it. */
export function startingEffort(levels: readonly string[]): string | null {
  const tunable = levels.filter((level) => !['', 'none', 'off', 'default'].includes(level))
  if (tunable.length === 0) return null
  return tunable.includes('medium') ? 'medium' : tunable[0]!
}

export function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
  } catch {
    return false
  }
}

/**
 * The variables that keep a Python HTTP client off the system proxy for a local endpoint, which
 * macOS hands it even for the loopback address; the bypass list the user set stays in it.
 */
export function loopbackBypass(input: AcpProviderLaunchInput): Record<string, string> {
  if (!isLoopback(input.baseUrl)) return {}
  const env = input.user?.env ?? {}
  const own = (env.NO_PROXY ?? env.no_proxy ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  const list = [...new Set([...own, '127.0.0.1', 'localhost', '::1'])].join(',')
  return { NO_PROXY: list, no_proxy: list }
}

export function requireUser(input: AcpProviderLaunchInput): ProviderUserContext {
  if (!input.user) throw new Error(`${input.harnessId} needs the user's own folder to start`)
  return input.user
}
