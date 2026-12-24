// Why a download failed, in words. Every download and update takes them from here: the host it did
// not get through to, what went wrong there and whether a proxy was used. What the runtime said,
// such as "fetch failed" and its causes, goes to the log alone.

import { words, type HostsKey } from '@shared/hosts-text'
import { writeLog } from '@shared/log/process-log'
import { HostError } from './errors'
import { redactCredentialsInText } from './proxy-resolve'
import { routeOf } from './request-route'

type Kind = 'notFound' | 'refused' | 'reset' | 'timedOut' | 'certificate' | 'unreachable'

const KINDS: Readonly<Record<string, Kind>> = {
  ENOTFOUND: 'notFound',
  EAI_AGAIN: 'notFound',
  EAI_NODATA: 'notFound',
  EAI_NONAME: 'notFound',
  ECONNREFUSED: 'refused',
  ECONNRESET: 'reset',
  ECONNABORTED: 'reset',
  EPIPE: 'reset',
  UND_ERR_SOCKET: 'reset',
  ERR_STREAM_PREMATURE_CLOSE: 'reset',
  ETIMEDOUT: 'timedOut',
  UND_ERR_CONNECT_TIMEOUT: 'timedOut',
  UND_ERR_HEADERS_TIMEOUT: 'timedOut',
  UND_ERR_BODY_TIMEOUT: 'timedOut',
  EHOSTUNREACH: 'unreachable',
  EHOSTDOWN: 'unreachable',
  ENETUNREACH: 'unreachable',
  ENETDOWN: 'unreachable',
  EADDRNOTAVAIL: 'unreachable',
}
const CERTIFICATE =
  /^(?:CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_|ERR_TLS_CERT_|HOSTNAME_MISMATCH$|INVALID_CA$)/
/** What fetch says for any failure of the network, the reason being in its cause. */
const BARE = /^(?:fetch failed|terminated)$/

/** What failed on the way to a server, told by the error's causes; null for another failure. */
function kindOf(chain: readonly unknown[]): Kind | null {
  for (const error of chain) {
    const { code, name } = error as { code?: unknown; name?: unknown }
    if (name === 'TimeoutError') return 'timedOut'
    if (typeof code !== 'string') continue
    if (CERTIFICATE.test(code)) return 'certificate'
    if (Object.hasOwn(KINDS, code)) return KINDS[code]!
  }
  return chain.some((error) => BARE.test((error as Error).message)) ? 'unreachable' : null
}

/** The error, what caused it, and the tries at each address of a host it holds. */
function chainOf(error: unknown): unknown[] {
  const chain: unknown[] = []
  const add = (next: unknown): void => {
    if (typeof next !== 'object' || next === null || chain.includes(next) || chain.length > 12) {
      return
    }
    chain.push(next)
    add((next as Error).cause)
    if (next instanceof AggregateError) next.errors.forEach(add)
  }
  add(error)
  return chain
}

export interface FailureWords {
  /** In the user's language. */
  message: string
  /** The same in English, for what agents and logs read. */
  log: string
  /** Nothing came through the network, which another try or another proxy may change. */
  network: boolean
}

/** Why the request to `url` failed; `answer` is what it had answered when its body broke off. */
export function failureWords(error: unknown, url: string, answer?: Response): FailureWords {
  const chain = chainOf(error)
  const route = routeOf(error) ?? routeOf(answer)
  const proxy = route?.proxy ?? null
  const kind = kindOf(chain)
  const say = (key: HostsKey, params: Record<string, string>): FailureWords => ({
    ...words(key, params),
    network: true,
  })
  const host = route?.host ?? URL.parse(url)?.host ?? url
  // Up to the answer a request through a proxy talks to the proxy alone, which also looks the
  // host's name up, so these are the proxy's failures. Past its tunnel it is the host again.
  if (proxy !== null && !answer && kind !== 'reset' && kind !== 'certificate') {
    const silent = kind !== null || chain.some((e) => /timed out/i.test((e as Error).message))
    return say(silent ? 'download.proxySilent' : 'download.proxyFailed', { proxy, host })
  }
  if (kind === null) {
    const message = redactCredentialsInText(error instanceof Error ? error.message : String(error))
    return { message, log: message, network: false }
  }
  const { message, log } = words(`download.${kind}`, { host })
  if (!route) return { message, log, network: true }
  const key = proxy === null ? 'download.direct' : 'download.viaProxy'
  return {
    message: words(key, { reason: message, proxy: proxy ?? '' }).message,
    log: words(key, { reason: log, proxy: proxy ?? '' }).log,
    network: true,
  }
}

/** Everything the runtime said of a failure, on one line and without any sign-in. */
export function failureDetail(error: unknown): string {
  const said = chainOf(error).map((part) => {
    const { name, message, code } = part as NodeJS.ErrnoException
    return `${name}: ${message}${code ? ` [${code}]` : ''}`
  })
  return redactCredentialsInText(said.join('; caused by ') || String(error))
}

/** `failureWords` for the user, with the whole error in the log. */
export function downloadFailure(error: unknown, url: string, answer?: Response): FailureWords {
  const failure = failureWords(error, url, answer)
  const at = URL.parse(url)
  const from = at ? `${at.origin}${at.pathname}` : 'an address'
  writeLog('warn', 'network', `Downloading ${from} failed: ${failureDetail(error)}`)
  return failure
}

/** A download that got nothing through the network, already told in words. */
export class DownloadError extends Error {}

/** Whether what failed was a download that got nothing through the network. */
export function isDownloadError(error: unknown): boolean {
  return chainOf(error).some((part) => part instanceof DownloadError)
}

/** The error for `message`, which says why a download failed. */
export function downloadError(message: string, failure: FailureWords, cause: unknown): Error {
  return failure.network ? new DownloadError(message, { cause }) : new Error(message, { cause })
}

/** The same for a request of the page's, whose `data` tells it to offer the proxy's settings. */
export function downloadHostError(message: string, failure: FailureWords): HostError {
  return new HostError('unavailable', message, failure.network ? { network: true } : undefined)
}
