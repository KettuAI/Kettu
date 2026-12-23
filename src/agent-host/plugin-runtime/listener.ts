// The HTTP server behind `network.listen`: it takes requests on this computer, and on the local
// network once the user opened it, and has the plugin's script answer them. A page in a browser
// can send requests to this computer too, so three things are checked before the script hears of
// one: the address has the secret only the plugin was given, `Host` is a name of this listener's
// own (or a site could have its name lead here), and a page of another site is one the plugin
// named.

import { isUtf8 } from 'node:buffer'
import { createHash, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import os from 'node:os'
import { classifyHost } from '@shared/network-host'
import { PluginRequestError } from '@shared/plugin-host'
import type { PluginFiles } from './files'
import { base64Bytes } from './network'
import { BodyReader, BodyWriter, type HeldStream, type PluginStreams } from './streams'

/** A body goes with the request while its JSON fits beside the headers, else in parts. */
const INLINE_CHARS = 900_000
/** How long a body may take to come in before the script gets it in parts instead. */
const INLINE_WAIT_MS = 10_000
/** Requests one plugin has not answered yet, past which the next ones are turned away. */
const WAITING_MAX = 128
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/
// The connection's own fields, and those that say which sites may read an answer.
const OWN_HEADERS = /^(?:connection|content-length|transfer-encoding|keep-alive|upgrade|trailer)$/
const CORS_HEADERS = /^access-control-/

/** A request as the script's `network.request` listener gets it. */
export interface ListenerRequest {
  /** Names the request for `network.write` and `network.finish`, after an answer with `more`. */
  id: string
  /** The `name` of the listener it came to. */
  listener: string
  method: string
  /** What follows the listener's address, `/` at least, as the caller wrote it. */
  path: string
  /** From the `?`, or empty. */
  search: string
  /** What `search` names; of a name given twice, the first. */
  query: Record<string, string>
  headers: Record<string, string>
  /** The body; null when it comes in parts, behind `bodyHandle`. */
  body: string | null
  encoding: 'text' | 'base64'
  /** What `network.read` takes for a body too large or too slow to come with the request. */
  bodyHandle: string | null
  /** The caller's address. */
  from: string
}

export interface ListenerOptions {
  pluginId: string
  name: string
  /** The first part of every path, which nobody can guess. */
  secret: string
  /** The sites whose pages may call it. */
  origins: ReadonlySet<string>
  /** Names it is reached by from elsewhere, as through a tunnel. */
  hosts: ReadonlySet<string>
  streams: PluginStreams
  files: PluginFiles
  /** Asks the script. */
  ask(request: ListenerRequest): Promise<unknown>
  /** Why a request was turned away or not answered, for the plugin's log. */
  note(text: string): void
  record(fact: { count?: number; sent?: number; received?: number }): void
}

/** This computer's own addresses on its networks. */
export function lanAddresses(): string[] {
  return Object.values(os.networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((item) => item.family === 'IPv4' && !item.internal)
    .map((item) => item.address)
    .filter((address) => ['private-lan', 'cgnat'].includes(classifyHost(address).kind))
}

function digest(text: string): Buffer {
  return createHash('sha256').update(text).digest()
}

/** Whether a page or a program may send this request, and the site an answer is readable by. */
export function originAllowed(
  request: { method?: string; headers: http.IncomingHttpHeaders },
  own: readonly string[],
  origins: ReadonlySet<string>,
): { allowed: boolean; cors: string | null } {
  const { origin } = request.headers
  if (origin !== undefined) {
    if (own.includes(origin)) return { allowed: true, cors: null }
    return origins.has(origin) ? { allowed: true, cors: origin } : { allowed: false, cors: null }
  }
  // A browser names the site only for some requests, but always says that there is another one.
  const site = request.headers['sec-fetch-site']
  if (site === undefined || site === 'none' || site === 'same-origin') {
    return { allowed: true, cors: null }
  }
  // Following a link here is how a sign-in comes back; the page it left never sees the answer.
  const link =
    (request.method === 'GET' || request.method === 'HEAD') &&
    request.headers['sec-fetch-mode'] === 'navigate' &&
    request.headers['sec-fetch-dest'] === 'document'
  return { allowed: link, cors: null }
}

function headersOf(raw: http.IncomingHttpHeaders): Record<string, string> {
  return Object.fromEntries(
    Object.entries(raw).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, Array.isArray(value) ? value.join(', ') : value]],
    ),
  )
}

function queryOf(search: string): Record<string, string> {
  const query: Record<string, string> = Object.create(null) as Record<string, string>
  for (const [name, value] of new URLSearchParams(search)) query[name] ??= value
  return query
}

interface ScriptAnswer {
  status: number
  headers: Record<string, string | string[]>
  body: string | Uint8Array | HeldStream | null
  more: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class PluginListener {
  private server: http.Server | null = null
  private boundPort = 0
  private lan = false
  private waiting = 0
  private readonly secret: Buffer

  constructor(private readonly options: ListenerOptions) {
    this.secret = digest(options.secret)
  }

  get port(): number {
    return this.boundPort
  }

  /** Where it is reached on this computer. */
  get url(): string {
    return `http://127.0.0.1:${this.boundPort}/${this.options.secret}`
  }

  /** Where the local network reaches it; null while the user keeps it to this computer. */
  get lanUrl(): string | null {
    const address = this.lan ? lanAddresses()[0] : undefined
    return address ? `http://${address}:${this.boundPort}/${this.options.secret}` : null
  }

  /** Takes requests on `port`, any free one for 0; again with other values, it moves there. */
  async listen(port: number, lan: boolean): Promise<void> {
    await this.close()
    const server = http.createServer((request, response) => {
      this.serve(request, response).catch((error: unknown) => {
        this.options.note(`A request failed: ${(error as Error).message}`)
        response.destroy()
      })
    })
    server.headersTimeout = 15_000
    // A long body is read as fast as the script reads it.
    server.requestTimeout = 0
    server.on('connection', (socket) => {
      const from = classifyHost(socket.remoteAddress ?? '')
      const near = lan && ['private-lan', 'link-local', 'cgnat'].includes(from.kind)
      if (from.kind !== 'loopback' && !near) socket.destroy()
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen({ port, host: lan ? '0.0.0.0' : '127.0.0.1', exclusive: true }, () => {
        server.off('error', reject)
        server.on('error', (error) => this.options.note(`The listener failed: ${error.message}`))
        resolve()
      })
    })
    this.server = server
    this.lan = lan
    this.boundPort = (server.address() as { port: number }).port
  }

  /** Stops taking requests and drops the ones it has. */
  async close(): Promise<void> {
    const server = this.server
    this.server = null
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  /** The origins that are this listener itself, when `host` is one of its names; else null. */
  private ownOrigins(host: string | undefined): string[] | null {
    if (host === undefined) return null
    const url = URL.parse(`http://${host}`)
    if (!url || url.host !== host.toLowerCase()) return null
    const name = url.hostname
    if (this.options.hosts.has(name)) return [`http://${url.host}`, `https://${url.host}`]
    if (url.port !== String(this.boundPort)) return null
    const names = ['127.0.0.1', 'localhost']
    if (this.lan) {
      const computer = os.hostname().toLowerCase().replace(/\.$/, '')
      names.push(...lanAddresses(), computer, `${computer.split('.')[0]}.local`)
    }
    return names.includes(name) ? [`http://${url.host}`] : null
  }

  private async serve(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    request.on('error', () => {})
    response.on('error', () => {})
    const refuse = (status: number, text: string, note?: string): void => {
      if (note) this.options.note(note)
      if (response.headersSent || response.destroyed) return void response.destroy()
      response.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        // What is left of a body nobody reads would be taken for the next request.
        connection: 'close',
      })
      response.end(text)
    }
    const own = this.ownOrigins(request.headers.host)
    if (!own) {
      return refuse(
        403,
        'This address is not one of the listener.',
        `Refused a request for the host ${(request.headers.host ?? '(none)').slice(0, 200)}. A name it is reached by from elsewhere goes into "hosts" of network.listen.`,
      )
    }
    const target = /^\/([^/?]*)(\/[^?]*)?(\?.*)?$/.exec(request.url ?? '')
    if (!target || !timingSafeEqual(digest(target[1]!), this.secret)) {
      return refuse(404, 'Not found.')
    }
    const { allowed, cors } = originAllowed(request, own, this.options.origins)
    if (!allowed) {
      return refuse(
        403,
        'This site may not call the listener.',
        `Refused a request from the site ${(request.headers.origin ?? '(not named)').slice(0, 200)}. A site whose pages may call it goes into "origins" of network.listen.`,
      )
    }
    const readable: Record<string, string> =
      cors === null
        ? { 'cross-origin-resource-policy': 'same-origin' }
        : { 'access-control-allow-origin': cors, 'access-control-expose-headers': '*' }
    if (cors !== null && request.method === 'OPTIONS') {
      const method = request.headers['access-control-request-method']
      if (method !== undefined) {
        response.writeHead(204, {
          ...readable,
          vary: 'origin',
          'access-control-allow-methods': method,
          'access-control-allow-headers': request.headers['access-control-request-headers'] ?? '*',
          'access-control-allow-private-network': 'true',
          'access-control-max-age': '600',
        })
        response.end()
        return
      }
    }
    if (this.waiting >= WAITING_MAX) {
      return refuse(503, 'The plugin has too many requests to answer.', 'Too many requests wait')
    }
    this.waiting++
    try {
      await this.ask(request, response, target[2] ?? '/', target[3] ?? '', readable, refuse)
    } finally {
      this.waiting--
    }
  }

  /** Has the script answer a request that passed the checks. */
  private async ask(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    path: string,
    search: string,
    readable: Record<string, string>,
    refuse: (status: number, text: string, note?: string) => void,
  ): Promise<void> {
    const { streams, pluginId, name } = this.options
    const answered = Promise.withResolvers<void>()
    const stream: HeldStream = {
      kind: 'listen',
      target: name,
      ready: answered.promise,
      close: () => void response.destroy(),
    }
    const id = streams.hold(pluginId, stream)
    let bodyHandle: string | null = null
    response.on('close', () => {
      streams.forget(id)
      if (bodyHandle !== null) streams.forget(bodyHandle)
    })
    try {
      const body = await this.body(request)
      if ('reader' in body) {
        bodyHandle = streams.hold(pluginId, {
          kind: 'listen',
          target: name,
          reader: body.reader,
          close: () => void response.destroy(),
        })
      }
      this.options.record({ received: 'size' in body ? body.size : 0 })
      if (response.destroyed) return
      let answer: ScriptAnswer
      try {
        answer = this.answer(
          await this.options.ask({
            id,
            listener: name,
            method: request.method ?? 'GET',
            path,
            search,
            query: queryOf(search),
            headers: headersOf(request.headers),
            body: 'text' in body ? body.text : null,
            encoding: 'text' in body ? body.encoding : 'text',
            bodyHandle,
            from: request.socket.remoteAddress ?? '',
          }),
        )
      } catch (error) {
        const code = error instanceof PluginRequestError ? error.code : 'failed'
        const why = (error as Error).message
        if (code === 'timeout') return refuse(504, 'The plugin did not answer in time.', why)
        return refuse(500, 'The plugin could not answer.', why)
      }
      await this.send(response, answer, readable, stream, id)
    } finally {
      answered.resolve()
    }
  }

  /** The body, whole when it is small and here soon, else to be read in parts. */
  private async body(
    request: http.IncomingMessage,
  ): Promise<{ text: string; encoding: 'text' | 'base64'; size: number } | { reader: BodyReader }> {
    const first: Buffer[] = []
    let size = 0
    let settled = false
    const whole = await new Promise<boolean>((resolve) => {
      const settle = (ended: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        request.off('data', take)
        request.pause()
        resolve(ended)
      }
      const take = (chunk: Buffer): void => {
        first.push(chunk)
        size += chunk.length
        if (size > INLINE_CHARS) settle(false)
      }
      const timer = setTimeout(() => settle(false), INLINE_WAIT_MS)
      request.on('data', take)
      request.once('end', () => settle(true))
      request.once('close', () => settle(request.readableEnded))
    })
    if (whole) {
      const bytes = Buffer.concat(first)
      if (isUtf8(bytes)) {
        const text = bytes.toString('utf8')
        if (JSON.stringify(text).length <= INLINE_CHARS) return { text, encoding: 'text', size }
      }
      const text = bytes.toString('base64')
      if (text.length <= INLINE_CHARS) return { text, encoding: 'base64', size }
    }
    return { reader: new BodyReader(request, (error) => error as Error, first) }
  }

  /** What the script answered, or an error that says what is wrong with it. */
  private answer(value: unknown): ScriptAnswer {
    if (!isRecord(value)) {
      throw new Error('A "network.request" listener must return { status, headers, body }')
    }
    const { status = 200, headers = {}, body = null, more = false } = value
    if (!Number.isInteger(status) || (status as number) < 200 || (status as number) > 599) {
      throw new Error('The status of an answer must be a whole number from 200 to 599')
    }
    if (!isRecord(headers)) throw new Error('The headers of an answer must be an object')
    const sent: Record<string, string | string[]> = {}
    for (const [name, text] of Object.entries(headers)) {
      const key = name.toLowerCase()
      const texts = Array.isArray(text) ? (text as unknown[]) : [text]
      if (!HEADER_NAME.test(name) || !texts.every((item) => typeof item === 'string')) {
        throw new Error(`The header "${name.slice(0, 100)}" is not a name and text`)
      }
      if (OWN_HEADERS.test(key) || CORS_HEADERS.test(key)) {
        throw new Error(`The header "${name}" is set by Kettu`)
      }
      sent[key] = text as string | string[]
    }
    return {
      status: status as number,
      headers: sent,
      body: this.answerBody(body),
      more: more === true,
    }
  }

  private answerBody(body: unknown): ScriptAnswer['body'] {
    if (body === null || typeof body === 'string') return body
    if (isRecord(body) && body.base64 !== undefined) return base64Bytes(body.base64, 'body.base64')
    if (isRecord(body) && typeof body.handle === 'string') {
      const file = this.options.files.take(this.options.pluginId, body.handle)
      if (file) return file
      const held = this.options.streams.get(this.options.pluginId, body.handle)
      if (held.reader) return held
    }
    throw new Error('The body of an answer must be text, { base64 } or { handle }')
  }

  private async send(
    response: http.ServerResponse,
    answer: ScriptAnswer,
    readable: Record<string, string>,
    stream: HeldStream,
    id: string,
  ): Promise<void> {
    const { status, body, more } = answer
    const gone = (): string | null =>
      response.destroyed ? 'The other side has closed the connection' : null
    const whole = typeof body === 'string' || body instanceof Uint8Array || body === null
    const bytes = !whole ? null : typeof body === 'string' ? Buffer.from(body) : body
    const vary = [answer.headers.vary ?? [], 'origin'].flat().join(', ')
    response.writeHead(status, {
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      ...(bytes && bytes.length > 0
        ? {
            'content-type':
              typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream',
          }
        : {}),
      ...answer.headers,
      ...readable,
      vary,
      ...(whole && !more && status !== 204 && status !== 304
        ? { 'content-length': String(bytes?.length ?? 0) }
        : {}),
    })
    const writer = new BodyWriter(response, gone)
    if (bytes && bytes.length > 0) {
      await writer.write(bytes)
      this.options.record({ count: 0, sent: bytes.length })
    } else if (!whole) {
      const passed = body as HeldStream
      this.options.record({ count: 0, sent: await passed.reader!.pipeTo(writer) })
    }
    if (!more) {
      writer.end()
      return
    }
    response.flushHeaders()
    stream.writer = writer
    stream.finish = () => {
      writer.end()
      this.options.streams.forget(id)
      return Promise.resolve(null)
    }
  }
}
