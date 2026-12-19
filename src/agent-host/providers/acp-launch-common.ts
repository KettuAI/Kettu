// What the launch builders of the plain ACP harnesses share: the key's name and placeholder, how a
// base URL is made to fit what a harness appends, and the user's own folder they may be given.

import { randomBytes } from 'node:crypto'
import type { AcpProviderLaunchInput, ProviderUserContext } from './acp-launch'

/** Sent as the key when a provider needs none, for a harness that wants one set. */
export const KEYLESS = 'local-no-key'

/** The variable that carries the key of a provider session to a harness that expands references. */
export const KEY_VARIABLE = 'KETTU_PROVIDER_KEY'

/**
 * A name for the variable that carries the key, which no file of the user's or of a project's can
 * know, for a harness that reads its own folders' variables over the process's.
 */
export function secretVariable(): string {
  return `KETTU_KEY_${randomBytes(6).toString('hex').toUpperCase()}`
}

export function unsupported(input: AcpProviderLaunchInput): never {
  throw new Error(`${input.harnessId} cannot use a ${input.protocol} endpoint directly`)
}

export function hasHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
  const wanted = name.toLowerCase()
  return Object.keys(headers).some((header) => header.toLowerCase() === wanted)
}

function rewriteUrlPath(raw: string, transform: (pathname: string) => string): string {
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return transform(trimmed.replace(/\/+$/, ''))
  }
  const nextPath = transform(parsed.pathname.replace(/\/+$/, '')).replace(/\/+$/, '')
  const normalizedPath = nextPath && !nextPath.startsWith('/') ? `/${nextPath}` : nextPath
  const auth =
    parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
      : ''
  return `${parsed.protocol}//${auth}${parsed.host}${normalizedPath}${parsed.search}${parsed.hash}`
}

export function trimSlashes(url: string): string {
  return rewriteUrlPath(url, (pathname) => pathname)
}

/** Appends `suffix` to `url`'s pathname while preserving any query parameters. */
export function appendUrlPath(url: string, suffix: string): string {
  const cleanSuffix = suffix.replace(/^\/+/, '')
  if (!cleanSuffix) return trimSlashes(url)
  return rewriteUrlPath(url, (pathname) => `${pathname}/${cleanSuffix}`)
}

/** An Anthropic endpoint's base with its `/v1`, which Kettu's own endpoints may leave out. */
export function withVersion(url: string): string {
  return rewriteUrlPath(url, (pathname) => (/\/v1$/i.test(pathname) ? pathname : `${pathname}/v1`))
}

export function withoutVersion(url: string): string {
  return rewriteUrlPath(url, (pathname) => pathname.replace(/\/v1$/i, ''))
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
 * macOS hands it even for the loopback address; the bypass list the user set stays in it. A
 * harness that serves its tools on a port of its own asks for it with `always`.
 */
export function loopbackBypass(
  input: AcpProviderLaunchInput,
  always = false,
): Record<string, string> {
  if (!always && !isLoopback(input.baseUrl)) return {}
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

/** A name as a TOML key, quoted unless it is a bare one. */
export function tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)
}

/** A TOML value, written on one line, for a `-c` flag or the table of a file. */
export function tomlValue(value: string | number | boolean | readonly unknown[] | object): string {
  if (typeof value === 'string') return JSON.stringify(value).replace(/\u007f/g, '\\u007f')
  if (typeof value === 'number') return String(Math.trunc(value))
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(', ')}]`
  const entries = Object.entries(value).map(
    ([name, entry]) => `${tomlKey(name)}=${tomlValue(entry)}`,
  )
  return `{${entries.join(', ')}}`
}
