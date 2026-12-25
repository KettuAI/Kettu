// What the direct port answers browsers: the web client's files over HTTP, the files of the
// artifact frames its sessions opened, and its channel as a WebSocket at /channel, each binary
// message one Noise message. The direct listener hands over each connection that starts with an
// HTTP request; nothing here listens on its own.

import { createHash } from 'node:crypto'
import { createReadStream, type Stats } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { WebSocketServer, type WebSocket } from 'ws'
import { ARTIFACT_ENTRY, artifactFileType, isHtmlPath } from '@shared/artifact-files'
import { parseServed, servedHtml } from '@shared/artifact-page'
import {
  ARTIFACT_PERMISSIONS_POLICY,
  NO_LINK_LOOKUPS,
  SANDBOX_DIRECTIVE,
  SANDBOX_FRAME_PATHS,
  SANDBOX_SHELL_HTML,
  artifactCsp,
  sandboxFrameHeaders,
} from '@shared/artifact-policy'
import { VIEWER_PREFIX, viewerBase, viewerPage } from '@shared/artifact-types'
import { fileAnswer } from '@shared/byte-range'
import { EMBEDDED_DIAGRAMS_PATH } from '@shared/diagram-embed'
import { t } from '@shared/hosts-text'
import { matchLocale, type Locale } from '@shared/locale'
import { MAX_NOISE_MESSAGE } from '@shared/remote/noise'
import type { Transport } from '@shared/remote/transport'
import type { LogFn } from '../agent-host/storage'
import { FRAME_PATH } from './frames'
import { CLOSE_GRACE_MS, sourceOf, type HandshakeLimits } from './limits'
import type { RemoteServer } from './server'
import { acceptsGzip, GzipCache, isTextType } from './web-gzip'

/** How long an HTTP connection has for its first request's headers. */
const FIRST_REQUEST_TIMEOUT_MS = 5_000

/** How long an idle keep-alive HTTP connection has for the next request's headers. */
const REQUEST_TIMEOUT_MS = 10_000

/** HTTP connections at once: a few for each browser loading the client. More are cut. */
export const MAX_HTTP_CONNECTIONS = 64

/** HTTP connections one source may hold at once, so a single peer cannot starve others. */
export const MAX_HTTP_CONNECTIONS_PER_SOURCE = 12

/** How often a WebSocket is pinged; one that did not answer the ping before is cut. */
const PING_MS = 30_000

const CHANNEL_PATH = '/channel'

/** The web client's service worker, which its build names with a hash, as every asset. */
const MEDIA_WORKER_PREFIX = '/assets/media-worker-'

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

const PAGE_HEADERS = {
  'Content-Security-Policy': PAGE_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
}

/** A Host header as a browser sends it: a name or an address, and a port. */
const HOST = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?$/

/**
 * The policy of an artifact frame's files. The sandbox gives the frame an opaque origin, but
 * 'self' would still name the web client's whole origin, so the artifact's own sources are its
 * frame's folder alone, `host` and `folder` as the request named them. A policy cannot name an
 * IPv6 address, so a page opened on one keeps 'self'. A `strict` one names no CDN.
 */
export function frameCsp(host: string, folder: string, strict = false): string {
  const own = host.startsWith('[') ? "'self'" : `${host}${folder}`
  return [
    SANDBOX_DIRECTIVE,
    "frame-ancestors 'self'",
    ...artifactCsp(strict)
      .split('; ')
      .map((directive) =>
        directive
          .split(' ')
          .map((source) => (source === "'self'" ? own : source))
          .join(' '),
      ),
  ].join('; ')
}

/**
 * The frame's opaque origin makes its requests for its own files cross-origin, which `Origin: null`
 * tells, so those may read the answer, a missing file's included.
 */
function frameCors(request: IncomingMessage): Record<string, string> {
  return request.headers.origin === 'null'
    ? { 'Access-Control-Allow-Origin': 'null', Vary: 'Origin' }
    : { Vary: 'Origin' }
}

function frameHeaders(
  request: IncomingMessage,
  host: string,
  folder: string,
  strict: boolean,
): Record<string, string> {
  return {
    'Content-Security-Policy': frameCsp(host, folder, strict),
    ...NO_LINK_LOOKUPS,
    'Permissions-Policy': ARTIFACT_PERMISSIONS_POLICY,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    ...frameCors(request),
  }
}

/** The token and the rest of a frame's path, as escaped in the URL, or null for another path. */
export function framePath(pathname: string): { token: string; rest: string } | null {
  if (!pathname.startsWith(FRAME_PATH)) return null
  const slash = pathname.indexOf('/', FRAME_PATH.length)
  if (slash < 0) return null
  return { token: pathname.slice(FRAME_PATH.length, slash), rest: pathname.slice(slash) }
}

const IMMUTABLE = 'public, max-age=31536000, immutable'

/**
 * Vite emits content-hashed assets directly under `/assets/` as `<name>-<hash>.<ext>` (8-char
 * base64url by default, or hex). Unhashed subtrees like `/assets/pdfjs/` and unhashed filenames
 * must revalidate with `no-cache` instead of being cached as immutable.
 */
const HASHED_ASSET = /^\/assets\/[^/]+-(?:[0-9a-f]{6,}|[A-Za-z0-9_-]{8})\.[A-Za-z0-9]+$/

export function isHashedAsset(pathname: string): boolean {
  return HASHED_ASSET.test(pathname)
}

interface WebFile {
  file: string
  type: string
}

interface HttpConnection {
  timer: ReturnType<typeof setTimeout> | null
  source: string | null
}

export interface WebServerOptions {
  /** The folder of the web client's built files, or null in a build without one. */
  root: string | null
  /** The type viewers' built files; by default the folder beside the web client's. */
  viewers?: string | null
  server: Pick<RemoteServer, 'accept' | 'refusedOne' | 'frameFile'> &
    Partial<Pick<RemoteServer, 'frameType' | 'frameEmbeddedDiagrams'>>
  /** The direct port's, which a WebSocket's handshake spends like a TCP connection's. */
  limits: HandshakeLimits
  log: LogFn
  requestTimeoutMs?: number
}

/** The web client's files and channel on the direct port. */
export class WebServer {
  private readonly http: Server
  private readonly sockets: WebSocketServer
  /** HTTP connections, each with its source and the timer that cuts it while it waits for a request. */
  private readonly connections = new Map<Socket, HttpConnection>()
  private readonly connectionsBySource = new Map<string, number>()
  private files: Promise<Map<string, WebFile> | null> | null = null
  private viewerFiles: Promise<Map<string, WebFile> | null> | null = null
  private readonly gzipped = new GzipCache()
  private readonly etags = new EtagCache()

  constructor(private readonly options: WebServerOptions) {
    // Any other upgrade, such as curl's h2c, gets an HTTP/1.1 answer, where Node.js has the option.
    this.http = createServer({
      shouldUpgradeCallback: (request) => request.headers.upgrade?.toLowerCase() === 'websocket',
    })
    this.http.on('request', (request: IncomingMessage, response: ServerResponse) =>
      this.respond(request, response),
    )
    this.http.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) =>
      this.upgrade(request, socket as Socket, head),
    )
    this.sockets = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_NOISE_MESSAGE,
      perMessageDeflate: false,
      clientTracking: false,
    })
  }

  /** Answers a connection whose first bytes, still unread, are an HTTP request. */
  take(socket: Socket): void {
    if (socket.destroyed) return
    const source = socket.remoteAddress ? sourceOf(socket.remoteAddress) : null
    const sourceCount = source !== null ? (this.connectionsBySource.get(source) ?? 0) : 0
    if (
      this.connections.size >= MAX_HTTP_CONNECTIONS ||
      (source !== null && sourceCount >= MAX_HTTP_CONNECTIONS_PER_SOURCE)
    ) {
      return void socket.destroy()
    }
    this.connections.set(socket, { timer: null, source })
    if (source !== null) this.connectionsBySource.set(source, sourceCount + 1)
    socket.once('close', () => this.forget(socket))
    this.wait(socket, FIRST_REQUEST_TIMEOUT_MS)
    this.http.emit('connection', socket)
  }

  /** Ends every HTTP connection; the channels opened from one go on, as TCP ones do. */
  endAll(): void {
    for (const socket of this.connections.keys()) socket.destroy()
  }

  private wait(socket: Socket, defaultTimeout = REQUEST_TIMEOUT_MS): void {
    const entry = this.connections.get(socket)
    if (!entry) return
    clearTimeout(entry.timer ?? undefined)
    const timeout = this.options.requestTimeoutMs ?? defaultTimeout
    entry.timer = setTimeout(() => socket.destroy(), timeout)
  }

  private stopWaiting(socket: Socket): void {
    const entry = this.connections.get(socket)
    if (!entry) return
    clearTimeout(entry.timer ?? undefined)
    entry.timer = null
  }

  private forget(socket: Socket): void {
    const entry = this.connections.get(socket)
    if (!entry) return
    clearTimeout(entry.timer ?? undefined)
    this.connections.delete(socket)
    if (entry.source !== null) {
      const remaining = (this.connectionsBySource.get(entry.source) ?? 1) - 1
      if (remaining <= 0) this.connectionsBySource.delete(entry.source)
      else this.connectionsBySource.set(entry.source, remaining)
    }
  }

  private respond(request: IncomingMessage, response: ServerResponse): void {
    const socket = request.socket as Socket
    this.stopWaiting(socket)
    response.once('finish', () => this.wait(socket))
    this.answer(request, response).catch((error: unknown) => {
      this.options.log('warn', `The web client could not be served: ${logText(error)}`)
      if (response.headersSent) response.destroy()
      else plain(response, 500, t('remote.pageUnreadable', { lng: requestLocale(request) }))
    })
  }

  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return plain(response, 405, 'Only GET and HEAD are allowed.', { Allow: 'GET, HEAD' })
    }
    const url = URL.parse(request.url ?? '', 'http://host')
    const frame = url ? framePath(url.pathname) : null
    if (url && frame) return this.frame(request, response, frame, url.searchParams)
    if (url?.pathname === SANDBOX_FRAME_PATHS.plugin) return pluginShell(request, response)
    const files = await this.load()
    const index = files?.get('/index.html')
    if (!files || !index) {
      return plain(response, 503, t('remote.pageNoWebClient', { lng: requestLocale(request) }))
    }
    const pathname = pathOf(request.url)
    if (pathname === null) return plain(response, 400, 'The path is not valid.')
    const file = files.get(pathname)
    if (pathname.startsWith('/assets/')) {
      if (!file) return plain(response, 404, notFound(request))
      // It answers the page's media URLs, so it takes the whole site from its folder.
      const worker: Record<string, string> = pathname.startsWith(MEDIA_WORKER_PREFIX)
        ? { 'Service-Worker-Allowed': '/' }
        : {}
      const hashed = isHashedAsset(pathname)
      const headers = {
        ...PAGE_HEADERS,
        ...worker,
        'Cache-Control': hashed ? IMMUTABLE : 'no-cache',
      }
      return this.client(request, response, file, headers, !hashed)
    }
    if (!file && !isPageRoute(pathname)) return plain(response, 404, notFound(request))
    // The client's own routes, such as /pair, are its page too.
    const headers = { ...PAGE_HEADERS, 'Cache-Control': 'no-cache' }
    return this.client(request, response, file ?? index, headers, true)
  }

  /** A file of the web client, a text one compressed for a browser that takes it so. */
  private async client(
    request: IncomingMessage,
    response: ServerResponse,
    file: WebFile,
    headers: Record<string, string>,
    revalidate: boolean,
  ): Promise<void> {
    const info = await stat(file.file)
    const text = isTextType(file.type)
    let base: Record<string, string> = text ? { ...headers, Vary: 'Accept-Encoding' } : headers
    if (revalidate) {
      const etag = await this.etags.get(file.file, info)
      base = {
        ...base,
        ETag: etag,
        'Last-Modified': info.mtime.toUTCString(),
      }
      if (isFresh(request, etag)) {
        response.writeHead(304, base)
        response.end()
        return
      }
    }
    if (!text) return send(request, response, file, base, info.size)
    const body = acceptsGzip(request.headers['accept-encoding'])
      ? await this.gzipped.get(file.file, info)
      : null
    if (!body) return send(request, response, file, base, info.size)
    response.writeHead(200, {
      ...base,
      'Content-Type': file.type,
      'Content-Encoding': 'gzip',
      'Content-Length': body.length,
    })
    response.end(request.method === 'HEAD' ? undefined : body)
  }

  /** A file of the artifact a frame's token names, under the frame's own policy. */
  private async frame(
    request: IncomingMessage,
    response: ServerResponse,
    { token, rest }: { token: string; rest: string },
    params: URLSearchParams,
  ): Promise<void> {
    const host = request.headers.host
    if (!host || !HOST.test(host)) return plain(response, 400, 'The host is not valid.')
    const wanted = parseServed(rest, params)
    if (!wanted) return plain(response, 404, notFound(request), frameCors(request))
    if (wanted.path === EMBEDDED_DIAGRAMS_PATH) {
      const resolved = await this.options.server.frameEmbeddedDiagrams?.(token, wanted.version)
      if (!resolved) return plain(response, 404, notFound(request), frameCors(request))
      const headers = frameHeaders(request, host, `${FRAME_PATH}${token}/`, false)
      if (resolved.kind === 'unsupported') {
        const body = Buffer.from(JSON.stringify({ error: 'unsupported' }), 'utf8')
        response.writeHead(501, {
          ...headers,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
        })
        return void response.end(request.method === 'HEAD' ? undefined : body)
      }
      if (resolved.kind === 'too_large') {
        return plain(response, 413, 'Payload too large.', frameCors(request))
      }
      response.writeHead(200, {
        ...headers,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': resolved.body.length,
      })
      return void response.end(request.method === 'HEAD' ? undefined : resolved.body)
    }
    if (wanted.path === ARTIFACT_ENTRY || wanted.path.startsWith(VIEWER_PREFIX)) {
      const typed = await this.options.server.frameType?.(token, wanted.version)
      if (typed) {
        const headers = frameHeaders(request, host, `${FRAME_PATH}${token}/`, false)
        if (wanted.path.startsWith(VIEWER_PREFIX)) {
          const viewers = await this.loadViewers()
          const file = viewers?.get(`/${wanted.path.slice(VIEWER_PREFIX.length)}`)
          if (!file) return plain(response, 404, notFound(request), frameCors(request))
          return send(
            request,
            response,
            { file: file.file, type: artifactFileType(wanted.path) },
            headers,
          )
        }
        const page = viewerPage(
          typed.type,
          typed.version,
          requestLocale(request),
          viewerBase(wanted.version),
        )
        if (!page) return plain(response, 404, notFound(request), frameCors(request))
        const html = servedHtml(page, null, {
          path: ARTIFACT_ENTRY,
          transport: 'port',
          version: typed.version,
        })
        const body = Buffer.from(html, 'utf8')
        const type = artifactFileType(ARTIFACT_ENTRY)
        response.writeHead(200, { ...headers, 'Content-Type': type, 'Content-Length': body.length })
        return void response.end(request.method === 'HEAD' ? undefined : body)
      }
    }
    const found = await this.options.server.frameFile(token, wanted.version, wanted.path)
    if (!found) return plain(response, 404, notFound(request), frameCors(request))
    const headers = frameHeaders(request, host, `${FRAME_PATH}${token}/`, found.strict)
    const type = artifactFileType(wanted.path)
    if (!isHtmlPath(wanted.path)) {
      return sendPart(request, response, { file: found.file, type }, headers)
    }
    // The page's runtime talks to the client over the port it hands the frame, never to this port.
    const html = servedHtml(await readFile(found.file, 'utf8'), wanted.page, {
      path: wanted.path,
      transport: 'port',
      ...(wanted.version !== null ? { version: wanted.version } : {}),
    })
    const body = Buffer.from(html, 'utf8')
    response.writeHead(200, { ...headers, 'Content-Type': type, 'Content-Length': body.length })
    response.end(request.method === 'HEAD' ? undefined : body)
  }

  /** The type viewers' files, read once, as the web client's are. */
  private loadViewers(): Promise<Map<string, WebFile> | null> {
    const { root, log } = this.options
    // out/viewers lies beside out/web, in the app, the daemon's build and its package alike.
    const viewers = this.options.viewers ?? (root ? path.join(root, '..', 'viewers') : null)
    this.viewerFiles ??= viewers
      ? readRoot(viewers).catch((error: NodeJS.ErrnoException) => {
          log('warn', `Cannot read the artifact viewers: ${error.message}`)
          this.viewerFiles = null
          return null
        })
      : Promise.resolve(null)
    return this.viewerFiles
  }

  /** The root's files, read once; requests never reach the file system by their path. */
  private load(): Promise<Map<string, WebFile> | null> {
    const { root, log } = this.options
    this.files ??= root
      ? readRoot(root).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') log('warn', `Cannot read the web client: ${error.message}`)
          return null
        })
      : Promise.resolve(null)
    return this.files
  }

  private upgrade(request: IncomingMessage, socket: Socket, head: Buffer): void {
    // A channel now, which the direct listener ends as it ends TCP ones.
    this.forget(socket)
    const address = socket.remoteAddress
    const wanted =
      request.method === 'GET' &&
      request.headers.upgrade?.toLowerCase() === 'websocket' &&
      pathOf(request.url) === CHANNEL_PATH &&
      sameOrigin(request)
    const settle = wanted && address ? this.options.limits.admit(address) : null
    if (!settle) {
      socket.destroy()
      if (address) this.options.server.refusedOne()
      return
    }
    // A request ws turns down never reaches the callback; its socket closes.
    socket.once('close', settle)
    this.sockets.handleUpgrade(request, socket, head, (ws) => {
      this.options.server.accept(webSocketTransport(ws, settle))
    })
  }
}

/**
 * Whether a page of this host opened the WebSocket. Only browsers send an Origin, and only they
 * can be led by another site's page to connect, so a request without one may.
 */
function sameOrigin(request: IncomingMessage): boolean {
  const { origin, host } = request.headers
  if (origin === undefined) return true
  const page = URL.parse(origin)
  if (!page || !host || (page.protocol !== 'http:' && page.protocol !== 'https:')) return false
  // Read with the page's scheme, so a default port drops from both alike.
  return URL.parse(`${page.protocol}//${host}`)?.host === page.host
}

/** A refusal worded in the browser's own language. */
function notFound(request: IncomingMessage): string {
  return t('remote.pageNotFound', { lng: requestLocale(request) })
}

/** An error as a log line says it: in English where it keeps its words that way. */
function logText(error: unknown): string {
  const { log, message } = (error ?? {}) as { log?: unknown; message?: unknown }
  return typeof log === 'string' ? log : String(message ?? error)
}

const MAX_ACCEPT_LANGUAGE_BYTES = 512
const MAX_ACCEPT_LANGUAGE_ENTRIES = 32
const MAX_ACCEPT_LANGUAGE_PARAMS = 8
const QUALITY_VALUE = /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/

/** The interface language the browser asks for, which a type's viewer speaks. */
function requestLocale(request: IncomingMessage): Locale {
  const raw = request.headers['accept-language']
  if (typeof raw !== 'string' || raw.trim() === '') return 'en'
  const ranked: { tag: string; q: number; index: number }[] = []
  const parts = raw.slice(0, MAX_ACCEPT_LANGUAGE_BYTES).split(',', MAX_ACCEPT_LANGUAGE_ENTRIES)
  for (let index = 0; index < parts.length; index++) {
    const [rawTag = '', ...params] = parts[index]!.split(';', MAX_ACCEPT_LANGUAGE_PARAMS)
    const tag = rawTag.trim()
    if (tag === '') continue
    let q = 1
    for (const param of params) {
      const trimmed = param.trim()
      if (trimmed.length >= 2 && (trimmed[0] === 'q' || trimmed[0] === 'Q') && trimmed[1] === '=') {
        const value = trimmed.slice(2).trim()
        if (QUALITY_VALUE.test(value)) q = Number(value)
        break
      }
    }
    if (q === 0) continue
    ranked.push({ tag: tag === '*' ? 'en' : tag, q, index })
  }
  ranked.sort((a, b) => b.q - a.q || a.index - b.index)
  return matchLocale(ranked.map((entry) => entry.tag))
}

/** The request's path with its dot segments resolved and its escapes decoded, or null. */
function pathOf(url: string | undefined): string | null {
  const parsed = URL.parse(url ?? '', 'http://host')
  if (!parsed) return null
  try {
    return decodeURIComponent(parsed.pathname)
  } catch {
    return null
  }
}

/**
 * Whether a path without a file may be one of the client's own routes, which its page answers. Its
 * routes name no file: media and artifact frames, whose paths do, never get here from the page.
 */
function isPageRoute(pathname: string): boolean {
  return !pathname.startsWith('/api/') && path.posix.extname(pathname).length <= 1
}

/** The files under `root` by their URL path, without symbolic links. */
async function readRoot(root: string): Promise<Map<string, WebFile>> {
  const files = new Map<string, WebFile>()
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    const type = TYPES[path.extname(entry.name).toLowerCase()] ?? 'application/octet-stream'
    files.set(`/${path.relative(root, file).split(path.sep).join('/')}`, { file, type })
  }
  return files
}

/** The empty document a plugin's own page or a card is written into, on an origin of its own. */
function pluginShell(request: IncomingMessage, response: ServerResponse): void {
  const body = Buffer.from(SANDBOX_SHELL_HTML)
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    ...sandboxFrameHeaders('plugin'),
  })
  response.end(request.method === 'HEAD' ? undefined : body)
}

const MAX_ETAG_CACHE_ENTRIES = 512
const STREAM_HASH_THRESHOLD_BYTES = 256 * 1024

interface KeptEtag {
  size: number
  mtimeMs: number
  ctimeMs: number
  ino: number
  tag: Promise<string>
}

/** Content-based weak ETags cached by file metadata with a bounded entry count. */
export class EtagCache {
  private readonly kept = new Map<string, KeptEtag>()

  constructor(private readonly maxEntries = MAX_ETAG_CACHE_ENTRIES) {}

  get(
    file: string,
    info: Pick<Stats, 'size' | 'mtimeMs' | 'ctimeMs' | 'ino'>,
  ): Promise<string> {
    const known = this.kept.get(file)
    if (
      known &&
      known.size === info.size &&
      known.mtimeMs === info.mtimeMs &&
      known.ctimeMs === info.ctimeMs &&
      known.ino === info.ino
    ) {
      this.kept.delete(file)
      this.kept.set(file, known)
      return known.tag
    }
    const tag = hashFileTag(file, info.size)
    const entry: KeptEtag = {
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      ino: info.ino,
      tag,
    }
    this.kept.delete(file)
    while (this.kept.size >= this.maxEntries) {
      const oldest = this.kept.keys().next().value
      if (oldest === undefined) break
      this.kept.delete(oldest)
    }
    this.kept.set(file, entry)
    tag.catch(() => {
      if (this.kept.get(file) === entry) this.kept.delete(file)
    })
    return tag
  }

  get size(): number {
    return this.kept.size
  }
}

async function hashFileTag(file: string, size: number): Promise<string> {
  const hash = createHash('sha256')
  if (size <= STREAM_HASH_THRESHOLD_BYTES) {
    hash.update(await readFile(file))
  } else {
    for await (const chunk of createReadStream(file)) {
      hash.update(chunk as Buffer)
    }
  }
  // Weak ETag covers both plain and gzipped representations of the same file.
  return `W/"${hash.digest('hex').slice(0, 24)}"`
}

function isFresh(request: IncomingMessage, etag: string): boolean {
  const inm = request.headers['if-none-match']
  if (typeof inm !== 'string' || inm.trim() === '') return false
  if (inm.trim() === '*') return true
  const bare = etag.replace(/^W\//, '')
  return inm.split(',').some((tag) => tag.trim().replace(/^W\//, '') === bare)
}

async function send(
  request: IncomingMessage,
  response: ServerResponse,
  { file, type }: WebFile,
  headers: Record<string, string>,
  knownSize?: number,
): Promise<void> {
  const size = knownSize ?? (await stat(file)).size
  response.writeHead(200, { ...headers, 'Content-Type': type, 'Content-Length': size })
  if (request.method === 'HEAD') return void response.end()
  // A browser that stops reading ends it early, which is nothing to log.
  await pipeline(createReadStream(file), response).catch(() => response.destroy())
}

/** A file of an artifact, or the part of it the request asks for. */
async function sendPart(
  request: IncomingMessage,
  response: ServerResponse,
  { file, type }: WebFile,
  headers: Record<string, string>,
): Promise<void> {
  const { size } = await stat(file)
  const { range, 'if-range': ifRange } = request.headers
  // Only a GET asks for a part; a HEAD tells of the whole file.
  const wanted = request.method === 'GET' ? (range ?? null) : null
  const answer = fileAnswer(wanted, typeof ifRange === 'string' ? ifRange : null, size)
  response.writeHead(answer.status, { ...headers, 'Content-Type': type, ...answer.headers })
  if (request.method === 'HEAD' || answer.status === 416) return void response.end()
  const stream = createReadStream(file, answer.range ?? {})
  await pipeline(stream, response).catch(() => response.destroy())
}

function plain(
  response: ServerResponse,
  status: number,
  text: string,
  headers: Record<string, string> = {},
): void {
  const body = `${text}\n`
  response.writeHead(status, {
    ...PAGE_HEADERS,
    ...headers,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  response.end(body)
}

/**
 * A WebSocket channel's transport, one binary message per Noise message; the handshake settles at
 * the host's first message or the end.
 */
export function webSocketTransport(ws: WebSocket, settle: () => void): Transport {
  let open = true
  let closed = false
  let paused = false
  let listener: ((message: Uint8Array) => void) | null = null
  const waiting: Uint8Array[] = []
  const closeListeners: (() => void)[] = []
  let unsent = 0
  const drains: (() => void)[] = []
  let alive = true

  const deliver = (): void => {
    while (open && !paused && listener && waiting.length > 0) listener(waiting.shift()!)
  }
  const drained = (): void => {
    for (const resolve of drains.splice(0)) resolve()
  }
  const end = (code: number): void => {
    if (!open) return
    open = false
    ws.close(code)
    setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref()
  }

  const pinging = setInterval(() => {
    if (!alive) return ws.terminate()
    alive = false
    ws.ping()
  }, PING_MS)
  ws.on('pong', () => (alive = true))
  // A protocol error, such as a message over maxPayload; 'close' follows it.
  ws.on('error', () => {})
  ws.on('message', (data, isBinary) => {
    if (!open) return
    // 1003: the channel carries binary messages only.
    if (!isBinary) return end(1003)
    // A copy, so a message keeps no larger buffer alive.
    waiting.push(new Uint8Array(data as Buffer))
    deliver()
  })
  ws.on('close', () => {
    open = false
    closed = true
    clearInterval(pinging)
    settle()
    drained()
    for (const notify of closeListeners.splice(0)) notify()
  })

  return {
    send: (message) => {
      if (message.length > MAX_NOISE_MESSAGE) throw new RangeError('Noise message is too long')
      settle()
      if (!open || ws.readyState !== ws.OPEN) return
      unsent++
      ws.send(message, { binary: true }, () => {
        if (--unsent === 0) drained()
      })
    },
    onMessage: (next) => {
      listener = next
      deliver()
    },
    onClose: (next) => {
      if (closed) queueMicrotask(next)
      else closeListeners.push(next)
    },
    close: () => {
      settle()
      end(1000)
    },
    pause: () => {
      paused = true
      ws.pause()
    },
    resume: () => {
      if (!paused) return
      paused = false
      deliver()
      // A message handed over may have paused it again.
      if (!paused) ws.resume()
    },
    buffered: () => ws.bufferedAmount,
    drained: () =>
      closed || unsent === 0 ? Promise.resolve() : new Promise((resolve) => drains.push(resolve)),
  }
}
