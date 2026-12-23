// `network.fetch` and `network.download`: how a plugin's script reaches the network over http, and
// the checks every other way to it shares.
//
// What a plugin may reach is what its permissions say: the domains of `network:<domain>`, over
// https on the default port and with no redirect followed, or with `network:*` any public address,
// where each redirect is followed after it passed the same check as the address before it. This
// computer and private networks stay closed to both. Only an origin the user typed into one of the
// plugin's settings opens there, with `network.custom`. Direct connections filter the resolved
// addresses through `publicLookup`; proxied ones honor Settings › Advanced, the environment's proxy
// variables or the OS system proxy, and still refuse loopback, private and reserved hosts before
// tunneling.

import { PLUGIN_DOWNLOAD_TIMEOUT_MS } from '@shared/plugin-host'
import { PLUGIN_SYNC_LIMITS } from '@shared/plugin-sync'
import { customUrlOrigin } from '@shared/plugin-bot-channels'
import { domainCovers } from '@shared/plugins'
import { grantedDomains, type PluginApiCall, type PluginCallContext } from './call'
import { PLUGIN_FILE_MAX_BYTES, type PluginFiles } from './files'
import {
  createHttpOpener,
  readWhole,
  ResponseTooLarge,
  type HttpsTransportOptions,
} from './http-open'
import { isPublicHost } from './public-address'

export type { HttpsTransportOptions } from './http-open'
export {
  formatPluginNetworkError,
  isPublicAddress,
  isPublicHost,
  isTimeoutError,
  publicLookup,
} from './public-address'

export const FETCH_URL_CHARS = 2048
export const FETCH_REQUEST_BYTES = 256 * 1024
export const FETCH_RESPONSE_BYTES = 256 * 1024
/**
 * Expanded `network.fetch` body caps for plugins that declare `syncBackend`.
 * Adds 512 KiB of envelope headroom above `PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes` (2 MiB)
 * while staying within `PLUGIN_SYNC_MESSAGE_LIMIT_CHARS` (3 MiB) after `hostCall` JSON framing.
 */
export const FETCH_SYNC_REQUEST_BYTES = PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes + 512 * 1024
export const FETCH_SYNC_RESPONSE_BYTES = PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes + 512 * 1024
export const FETCH_TIMEOUT_MS = 20_000
export const FETCH_MIN_TIMEOUT_MS = 1_000
export const FETCH_MAX_TIMEOUT_MS = 60_000
// What a failed download hands back of its body, enough for a platform's error message.
const DOWNLOAD_ERROR_BODY_BYTES = 4096
const MAX_HEADERS = 50
// The usual ones, and WebDAV's for making a folder and listing one.
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'MKCOL', 'PROPFIND'] as const
/** With `network:*`: any method but the one that turns the connection into a tunnel. */
const ANY_METHOD = /^(?!CONNECT$)[A-Z][A-Z0-9-]{0,39}$/
const HEADER_NAME = /^[A-Za-z0-9-]{1,100}$/
const ANY_HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/
// The connection's own fields, which the transport sets.
const FORBIDDEN_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'keep-alive',
  'expect',
  'proxy-authorization',
  'proxy-connection',
])
// As the manifest writes a domain: lowercase labels and a letters-only last one.
const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

export interface HttpRequest {
  url: URL
  method: string
  headers: Record<string, string>
  body: string | Uint8Array | null
  /** Optional response body cap in bytes; defaults to `FETCH_RESPONSE_BYTES`. */
  maxResponseBytes?: number
  signal: AbortSignal
}

export interface HttpResponse {
  status: number
  /** Lowercase names; a header sent more than once is joined with ", ". */
  headers: Record<string, string>
  /** The body as UTF-8 text. */
  body: string
}

export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>

export interface BinaryHttpRequest {
  url: URL
  headers: Record<string, string>
  maxBytes: number
  /** When true, resolves with the first `maxBytes` prefix instead of rejecting larger responses. */
  truncate?: boolean
  signal: AbortSignal
}

export interface BinaryHttpResponse {
  status: number
  /** Lowercase names; a header sent more than once is joined with ", ". */
  headers: Record<string, string>
  body: Buffer
  truncated?: boolean
}

export type BinaryHttpTransport = (request: BinaryHttpRequest) => Promise<BinaryHttpResponse>

/** The text of an answer, for one that is small enough and not compressed. */
function textTransport(options: HttpsTransportOptions, custom: boolean): HttpTransport {
  const open = createHttpOpener(options)
  return async (request) => {
    const exchange = await open({ ...request, custom })
    const { status, headers, stream } = await exchange.answer
    const encoding = headers['content-encoding']
    if (encoding !== undefined && encoding.toLowerCase() !== 'identity') {
      stream.destroy()
      throw new Error(`The response is encoded as ${encoding.slice(0, 40)}`)
    }
    const limit = request.maxResponseBytes
    const maxBytes =
      typeof limit === 'number' && Number.isFinite(limit) && limit > 0
        ? Math.floor(limit)
        : FETCH_RESPONSE_BYTES
    const { body } = await readWhole(exchange, { maxBytes })
    return { status, headers, body: body.toString('utf8') }
  }
}

function binaryTransport(options: HttpsTransportOptions, custom: boolean): BinaryHttpTransport {
  const open = createHttpOpener(options)
  return async ({ url, headers, maxBytes, truncate, signal }) => {
    const exchange = await open({ url, method: 'GET', headers, body: null, custom, signal })
    const answer = await exchange.answer
    const { body, truncated } = await readWhole(exchange, { maxBytes, truncate })
    return {
      status: answer.status,
      headers: answer.headers,
      body,
      ...(truncated ? { truncated } : {}),
    }
  }
}

/**
 * Sends the request to a public address, through the agents' proxy or OS system proxy when one
 * applies and directly otherwise, reading at most `request.maxResponseBytes` (defaulting to
 * `FETCH_RESPONSE_BYTES`). Over https, or plain http too with `allowHttp`.
 */
export function createHttpsTransport(options: HttpsTransportOptions = {}): HttpTransport {
  return textTransport(options, false)
}

/**
 * Sends a request to a user-configured custom origin (`network.custom`), allowing http or https,
 * custom ports and private/loopback addresses explicitly entered in the plugin's URL settings.
 */
export function createCustomHttpTransport(options: HttpsTransportOptions = {}): HttpTransport {
  return textTransport(options, true)
}

/**
 * Sends a GET request over https (or http when `allowHttp` is true) to a public address, honoring
 * proxy settings and reading at most `request.maxBytes` raw bytes.
 */
export function createBinaryHttpsTransport(
  options: HttpsTransportOptions = {},
): BinaryHttpTransport {
  return binaryTransport(options, false)
}

/** Binary GET transport for user-configured `network.custom` origins. */
export function createCustomBinaryTransport(
  options: HttpsTransportOptions = {},
): BinaryHttpTransport {
  return binaryTransport(options, true)
}

export const httpsTransport: HttpTransport = createHttpsTransport()
export const customHttpTransport: HttpTransport = createCustomHttpTransport()
export const customBinaryTransport: BinaryHttpTransport = createCustomBinaryTransport()

/** Whether the plugin may reach any public address, and not only the domains it names. */
export function reachesAny(permissions: readonly string[]): boolean {
  return permissions.includes('network:*')
}

/**
 * Checks whether a URL is one the plugin's permissions let it reach, and whether it is `custom`: an
 * origin the user typed, which alone may be on this computer or a private network.
 */
export function checkPluginNetworkTarget(
  url: URL,
  permissions: readonly string[],
  customOrigins: readonly string[],
  protocols: { public: string; custom: readonly string[] },
): { custom: boolean } {
  if (url.username !== '' || url.password !== '') {
    throw new Error('An address with a user name or password cannot be reached')
  }
  const normalized = customUrlOrigin(url.toString())
  if (
    permissions.includes('network.custom') &&
    protocols.custom.includes(url.protocol) &&
    normalized !== null &&
    customOrigins.includes(normalized)
  ) {
    return { custom: true }
  }
  if (reachesAny(permissions)) {
    // `network:*` takes the plain protocol too: https: and http:, wss: and ws:.
    const plain = protocols.public.replace('s:', ':')
    if (url.protocol !== protocols.public && url.protocol !== plain) {
      throw new Error(
        `Only ${protocols.public.slice(0, -1)} and ${plain.slice(0, -1)} addresses can be reached`,
      )
    }
    if (!isPublicHost(url.hostname)) {
      throw new Error(
        `${url.hostname} is on this computer or a private network, which "network:*" leaves out. ` +
          'The user has to enter the address in one of the plugin\'s settings of type "url", with ' +
          'the permission "network.custom".',
      )
    }
    return { custom: false }
  }
  if (url.protocol !== protocols.public) {
    throw new Error(`Only ${protocols.public.slice(0, -1)} addresses can be reached`)
  }
  if (url.port !== '') {
    throw new Error(`Only the default ${protocols.public.slice(0, -1)} port can be reached`)
  }
  const host = url.hostname
  const domains = grantedDomains(permissions)
  if (!HOST_NAME.test(host) || !domains.some((domain) => domainCovers(domain, host))) {
    throw new Error(
      `${host} is not among the domains this plugin may reach (${domains.join(', ')}). ` +
        `It needs the permission "network:${host}" or a configured URL setting with "network.custom".`,
    )
  }
  if (!isPublicHost(host)) {
    throw new Error(`${host} is on this computer or a private network`)
  }
  return { custom: false }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether the address of a server a plugin adds, such as a model provider's, is one the user typed;
 * any other has to be public.
 */
export function addedServer(
  address: string,
  permissions: readonly string[],
  customOrigins: readonly string[],
): { url: URL; custom: boolean } {
  const url = URL.parse(address)
  if (!url) throw new Error('The address is not a valid URL')
  const reach = ['network:*', ...permissions.filter((item) => item === 'network.custom')]
  const { custom } = checkPluginNetworkTarget(url, reach, customOrigins, {
    public: 'https:',
    custom: ['https:', 'http:'],
  })
  return { url, custom }
}

/** The headers a script asked for, by lowercase name; `any` takes every name http allows. */
export function sentHeaders(value: unknown, any = false): Record<string, string> {
  const out: Record<string, string> = {}
  if (value === undefined) return out
  if (!isRecord(value) || Object.keys(value).length > MAX_HEADERS) {
    throw new Error(`headers must be an object of at most ${MAX_HEADERS} strings`)
  }
  for (const [name, text] of Object.entries(value)) {
    if (
      !(any ? ANY_HEADER_NAME : HEADER_NAME).test(name) ||
      typeof text !== 'string' ||
      text.length > 8192
    ) {
      throw new Error(`The header "${name.slice(0, 100)}" is not a name and a string`)
    }
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw new Error(`The header "${name}" is set by Kettu`)
    }
    out[name.toLowerCase()] = text
  }
  return out
}

export function readTimeout(value: unknown, fallback: number, max = FETCH_MAX_TIMEOUT_MS): number {
  if (value === undefined) return fallback
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < FETCH_MIN_TIMEOUT_MS ||
    value > max
  ) {
    throw new Error(`timeoutMs must be between ${FETCH_MIN_TIMEOUT_MS} and ${max}`)
  }
  return Math.round(value)
}

/** The checked address of a plugin's request, and whether it is one of its custom origins. */
export function pluginTarget(
  target: unknown,
  pluginId: string,
  permissions: readonly string[],
  customOrigins: ((pluginId: string) => readonly string[]) | undefined,
): { url: URL; custom: boolean } {
  if (typeof target !== 'string' || target.length > FETCH_URL_CHARS) {
    throw new Error(`The address must be text of at most ${FETCH_URL_CHARS} characters`)
  }
  const url = URL.parse(target)
  if (url === null) throw new Error('The address is not a valid URL')
  const { custom } = checkPluginNetworkTarget(url, permissions, customOrigins?.(pluginId) ?? [], {
    public: 'https:',
    custom: ['https:', 'http:'],
  })
  return { url, custom }
}

export type SentBody = string | Uint8Array | null

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export function base64Bytes(value: unknown, what: string): Uint8Array {
  if (typeof value !== 'string' || !BASE64.test(value)) {
    throw new Error(`${what} must be standard base64`)
  }
  return Buffer.from(value, 'base64')
}

/**
 * What a script sends: text, `{ base64 }`, or `{ handle }` of a file `network.download` kept, which
 * is used up by it. Call it once everything else about the request is known to be right.
 */
export function sentBody(
  value: unknown,
  pluginId: string,
  files: PluginFiles | undefined,
  maxBytes: number,
): SentBody {
  if (value === undefined || value === null) return null
  let body: string | Uint8Array
  if (typeof value === 'string') body = value
  else if (isRecord(value) && value.handle !== undefined) {
    const bytes = files?.take(pluginId, value.handle) ?? null
    if (!bytes) throw new Error('The file handle is unknown, already used or expired')
    return bytes
  } else if (isRecord(value) && value.base64 !== undefined) {
    body = base64Bytes(value.base64, 'body.base64')
  } else throw new Error('The body must be text, { base64 } or { handle }')
  if (byteLength(body) > maxBytes) {
    throw new Error(
      `The body is larger than ${Math.ceil(maxBytes / 1024)} KB; send it in parts with network.start`,
    )
  }
  return body
}

export function byteLength(body: SentBody): number {
  if (body === null) return 0
  return typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength
}

export function requestMethod(value: unknown, permissions: readonly string[]): string {
  if (value !== undefined && typeof value !== 'string') throw new Error('The method must be text')
  const method = value?.toUpperCase() ?? 'GET'
  if (reachesAny(permissions)) {
    if (!ANY_METHOD.test(method)) throw new Error('The method is not one a request can have')
  } else if (!(METHODS as readonly string[]).includes(method)) {
    throw new Error(`The method must be one of ${METHODS.join(', ')}`)
  }
  return method
}

/** One request of a plugin's that passed the check, before or after a redirect. */
export interface Hop {
  url: URL
  custom: boolean
  method: string
  headers: Record<string, string>
  body: SentBody
}

export const MAX_REDIRECTS = 10
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
/** What says who is asking, which goes to no other origin than the one it was given for. */
const OWN_HEADERS = new Set(['authorization', 'cookie', 'x-api-key', 'x-goog-api-key', 'api-key'])

/** The headers that go on to where a request is redirected. */
export function headersAfter(
  headers: Readonly<Record<string, string>>,
  from: URL,
  to: URL,
): Record<string, string> {
  if (from.origin === to.origin) return { ...headers }
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !OWN_HEADERS.has(name.toLowerCase())),
  )
}

/** Where an answer sends the request on to; null for one that does not redirect. */
export function redirectOf(status: number, location: string | undefined): string | null {
  return REDIRECTS.has(status) && location ? location : null
}

/** The address a redirect leads to, once it passed the check the first one did. */
export function redirectTarget(
  from: URL,
  location: string,
  check: (target: string) => { url: URL; custom: boolean },
): { url: URL; custom: boolean } {
  const target = URL.parse(location, from.href)
  if (!target) throw new Error(`${from.host} redirects to an address that is not valid`)
  target.hash = ''
  try {
    return check(target.href)
  } catch (error) {
    throw new Error(`${from.host} redirects elsewhere: ${(error as Error).message}`, {
      cause: error,
    })
  }
}

/** Whether a redirect is followed: as asked, else for a plugin that may reach any address. */
export function followsRedirects(value: unknown, permissions: readonly string[]): boolean {
  if (value === undefined) return reachesAny(permissions)
  if (value !== 'follow' && value !== 'manual') {
    throw new Error('redirect must be "follow" or "manual"')
  }
  return value === 'follow'
}

function nextHop(
  hop: Hop,
  status: number,
  location: string,
  check: (target: string) => { url: URL; custom: boolean },
): Hop {
  const next = redirectTarget(hop.url, location, check)
  const headers = headersAfter(hop.headers, hop.url, next.url)
  // As a browser does it: 303 asks for a GET, and so does an older redirect of a POST.
  const asGet =
    (status === 303 && hop.method !== 'HEAD') || (status <= 302 && hop.method === 'POST')
  if (!asGet) return { ...next, method: hop.method, headers, body: hop.body }
  delete headers['content-type']
  return { ...next, method: 'GET', headers, body: null }
}

/**
 * Sends a request and follows where it is redirected to, up to `MAX_REDIRECTS` times. Every address
 * passes the check a first one does before anything is sent there. `drop` lets go of the answers
 * on the way.
 */
export async function sendFollowing<T extends { status: number; headers: Record<string, string> }>(
  first: Hop,
  follow: boolean,
  check: (target: string) => { url: URL; custom: boolean },
  send: (hop: Hop) => Promise<T>,
  drop: (answer: T) => void = () => {},
): Promise<{ answer: T; url: URL; redirected: boolean }> {
  let hop = first
  for (let count = 0; ; count++) {
    const answer = await send(hop)
    const location = redirectOf(answer.status, answer.headers.location)
    if (!follow || location === null) {
      return { answer, url: hop.url, redirected: count > 0 }
    }
    drop(answer)
    if (count >= MAX_REDIRECTS) {
      throw new Error(`${first.url.host} redirects more than ${MAX_REDIRECTS} times`)
    }
    hop = nextHop(hop, answer.status, location, check)
  }
}

/** What a request takes along: its address and headers can carry as much as its body. */
export function requestBytes(
  url: URL,
  headers: Readonly<Record<string, string>>,
  body: SentBody = null,
): number {
  let bytes = Buffer.byteLength(url.pathname + url.search) + byteLength(body)
  for (const [name, value] of Object.entries(headers)) {
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value)
  }
  return bytes
}

/** Counts a request before it goes out: one that fails can still have taken its data along. */
export function recordRequest(
  { record }: PluginCallContext,
  { url, headers, body = null }: Pick<Hop, 'url' | 'headers'> & { body?: SentBody },
): void {
  record?.({ kind: 'network', target: url.host, sent: requestBytes(url, headers, body) })
}

/** Counts what a server answered to a request that is counted already. */
export function recordAnswer({ record }: PluginCallContext, url: URL, received: number): void {
  record?.({ kind: 'network', target: url.host, count: 0, received })
}

/** What every request says of itself unless the script says otherwise. */
export const OWN_REQUEST_HEADERS = { 'user-agent': 'Kettu', 'accept-encoding': 'identity' }

export interface NetworkFetchOptions {
  /** User-configured origins from `url` settings for plugins holding `network.custom`. */
  customOrigins?: (pluginId: string) => readonly string[]
  /** Transport used for `network.custom` origins (allows http/custom ports/private hosts). */
  customTransport?: HttpTransport
  /** Whether a plugin declares `syncBackend` and receives expanded sync payload caps. */
  isSyncBackend?: (pluginId: string) => boolean
  /** Told the status of each final answer. */
  answered?: (pluginId: string, status: number) => void
  /** The downloads a request may send on. */
  files?: PluginFiles
}

/** The call's checks and its answer; `transport` sends the request that passed them. */
export function networkFetch(
  transport: HttpTransport,
  fetchOptions: NetworkFetchOptions = {},
): PluginApiCall {
  return {
    permission: 'network',
    async run(context, [target, init]) {
      const { pluginId, permissions, syncBackend } = context
      const check = (address: unknown) =>
        pluginTarget(address, pluginId, permissions, fetchOptions.customOrigins)
      const first = check(target)
      if (init !== undefined && !isRecord(init)) throw new Error('The options must be an object')
      const options = init ?? {}
      const method = requestMethod(options.method, permissions)
      const allowSyncPayload = fetchOptions.isSyncBackend
        ? fetchOptions.isSyncBackend(pluginId)
        : syncBackend === true
      const maxRequestBytes = allowSyncPayload ? FETCH_SYNC_REQUEST_BYTES : FETCH_REQUEST_BYTES
      const maxResponseBytes = allowSyncPayload ? FETCH_SYNC_RESPONSE_BYTES : FETCH_RESPONSE_BYTES
      const hasBody = options.body !== undefined && options.body !== null
      if (hasBody && (method === 'GET' || method === 'HEAD')) {
        throw new Error(`A ${method} request has no body`)
      }
      const timeoutMs = readTimeout(options.timeoutMs, FETCH_TIMEOUT_MS)
      const follow = followsRedirects(options.redirect, permissions)
      const headers = {
        ...OWN_REQUEST_HEADERS,
        ...sentHeaders(options.headers, reachesAny(permissions)),
      }
      const body = sentBody(options.body, pluginId, fetchOptions.files, maxRequestBytes)
      const signal = AbortSignal.timeout(timeoutMs)
      const { answer, url, redirected } = await sendFollowing(
        { ...first, method, headers, body },
        follow,
        check,
        async (hop) => {
          recordRequest(context, hop)
          try {
            const active = hop.custom
              ? (fetchOptions.customTransport ?? customHttpTransport)
              : transport
            const got = await active({
              url: hop.url,
              method: hop.method,
              headers: hop.headers,
              body: hop.body,
              maxResponseBytes,
              signal,
            })
            recordAnswer(context, hop.url, Buffer.byteLength(got.body))
            return got
          } catch (error) {
            if (!(error instanceof ResponseTooLarge)) throw error
            throw new Error(`${error.message}; read it in parts with network.open`, {
              cause: error,
            })
          }
        },
      )
      fetchOptions.answered?.(pluginId, answer.status)
      return redirected ? { ...answer, url: url.href } : answer
    },
  }
}

export interface NetworkDownloadOptions {
  /** Where the downloaded bodies are held for the plugin. */
  files: PluginFiles
  /** User-configured origins from `url` settings for plugins holding `network.custom`. */
  customOrigins?: (pluginId: string) => readonly string[]
  /** Transport used for `network.custom` origins (allows http/custom ports/private hosts). */
  customTransport?: BinaryHttpTransport
}

/**
 * `network.download`: a GET to the same addresses `network.fetch` may reach, whose body, up to
 * `PLUGIN_FILE_MAX_BYTES`, stays on the host behind a handle instead of crossing the plugin's
 * message channel.
 */
export function networkDownload(
  transport: BinaryHttpTransport,
  options: NetworkDownloadOptions,
): PluginApiCall {
  return {
    permission: 'network',
    async run(context, [target, init]) {
      const { pluginId, permissions } = context
      const check = (address: unknown) =>
        pluginTarget(address, pluginId, permissions, options.customOrigins)
      const first = check(target)
      if (init !== undefined && !isRecord(init)) throw new Error('The options must be an object')
      const given = init ?? {}
      if (given.method !== undefined && String(given.method).toUpperCase() !== 'GET') {
        throw new Error('A download is a GET request')
      }
      if (given.body !== undefined) throw new Error('A download has no body')
      const timeoutMs = readTimeout(given.timeoutMs, PLUGIN_DOWNLOAD_TIMEOUT_MS)
      const follow = followsRedirects(given.redirect, permissions)
      const headers = {
        ...OWN_REQUEST_HEADERS,
        ...sentHeaders(given.headers, reachesAny(permissions)),
      }
      options.files.assertRoom(pluginId)
      const signal = AbortSignal.timeout(timeoutMs)
      const { answer: response } = await sendFollowing(
        { ...first, method: 'GET', headers, body: null },
        follow,
        check,
        async (hop) => {
          recordRequest(context, hop)
          const active = hop.custom ? (options.customTransport ?? customBinaryTransport) : transport
          const got = await active({
            url: hop.url,
            headers: hop.headers,
            maxBytes: PLUGIN_FILE_MAX_BYTES,
            signal,
          })
          recordAnswer(context, hop.url, got.body.byteLength)
          return got
        },
      )
      const ok = response.status >= 200 && response.status < 300
      if (!ok || response.body.byteLength === 0) {
        return {
          status: response.status,
          headers: response.headers,
          file: null,
          body: ok ? '' : response.body.subarray(0, DOWNLOAD_ERROR_BODY_BYTES).toString('utf8'),
        }
      }
      return {
        status: response.status,
        headers: response.headers,
        file: options.files.put(pluginId, new Uint8Array(response.body)),
        body: '',
      }
    },
  }
}
