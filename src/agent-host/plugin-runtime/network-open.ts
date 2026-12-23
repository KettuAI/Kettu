// `network.open` and `network.start`: requests whose bodies cross in parts. `open` sends a request
// and gives its answer as soon as the headers are here; `start` leaves the request itself open, for
// the script to write its body. Both reach what `network.fetch` reaches, checked the same way.

import { PLUGIN_OPEN_MAX_TIMEOUT_MS, PLUGIN_OPEN_TIMEOUT_MS } from '@shared/plugin-host'
import { options as given, whole } from './args'
import type { PluginApiCall } from './call'
import type { PluginFiles } from './files'
import type { HttpAnswer, HttpExchange, HttpOpener } from './http-open'
import type { PluginLives } from './lives'
import {
  followsRedirects,
  OWN_REQUEST_HEADERS,
  pluginTarget,
  reachesAny,
  readTimeout,
  recordRequest,
  requestMethod,
  sendFollowing,
  sentBody,
  sentHeaders,
} from './network'
import { BodyReader, BodyWriter, PART_JSON_CHARS, type PluginStreams } from './streams'

export interface NetworkOpenDeps {
  open: HttpOpener
  streams: PluginStreams
  lives: PluginLives
  files?: PluginFiles
  customOrigins?: (pluginId: string) => readonly string[]
}

interface Opened {
  handle: string
  status: number
  headers: Record<string, string>
  url: string
}

/** Ends a request whose headers do not come in time, and leaves the body as long as it likes. */
class HeadersDeadline {
  private readonly late = new AbortController()
  private timer: ReturnType<typeof setTimeout> | undefined
  readonly signal = this.late.signal

  start(ms: number): void {
    const error = new DOMException('No answer in time', 'TimeoutError')
    this.timer = setTimeout(() => this.late.abort(error), ms)
  }

  met(): void {
    clearTimeout(this.timer)
  }
}

function readable(exchange: HttpExchange, answer: HttpAnswer, url: URL) {
  return {
    kind: 'network' as const,
    target: url.host,
    reader: new BodyReader(answer.stream, exchange.explain),
    close: () => void answer.stream.destroy(),
  }
}

export function openCalls(deps: () => NetworkOpenDeps): Record<string, PluginApiCall> {
  const checker =
    (pluginId: string, permissions: readonly string[]) =>
    (address: unknown): { url: URL; custom: boolean } =>
      pluginTarget(address, pluginId, permissions, deps().customOrigins)
  return {
    'network.open': {
      permission: 'network',
      async run(context, [target, init]) {
        const { pluginId, permissions } = context
        const { open, streams, lives, files } = deps()
        const check = checker(pluginId, permissions)
        const first = check(target)
        const o = given(init, ['method', 'headers', 'body', 'timeoutMs', 'redirect'])
        const method = requestMethod(o.method, permissions)
        const timeoutMs = readTimeout(
          o.timeoutMs,
          PLUGIN_OPEN_TIMEOUT_MS,
          PLUGIN_OPEN_MAX_TIMEOUT_MS,
        )
        const follow = followsRedirects(o.redirect, permissions)
        const headers = {
          ...OWN_REQUEST_HEADERS,
          ...sentHeaders(o.headers, reachesAny(permissions)),
        }
        if (o.body !== undefined && o.body !== null && (method === 'GET' || method === 'HEAD')) {
          throw new Error(`A ${method} request has no body`)
        }
        const body = sentBody(o.body, pluginId, files, PART_JSON_CHARS)
        const deadline = new HeadersDeadline()
        const signal = AbortSignal.any([lives.signal(pluginId), deadline.signal])
        deadline.start(timeoutMs)
        try {
          const { answer, url } = await sendFollowing(
            { ...first, method, headers, body },
            follow,
            check,
            async (hop) => {
              recordRequest(context, hop)
              const exchange = await open({ ...hop, signal })
              return { ...(await exchange.answer), exchange }
            },
            (passed) => void passed.stream.destroy(),
          )
          signal.throwIfAborted()
          const { status, headers: got, exchange } = answer
          const handle = streams.hold(pluginId, readable(exchange, answer, url))
          return { handle, status, headers: got, url: url.href } satisfies Opened
        } finally {
          deadline.met()
        }
      },
    },
    'network.start': {
      permission: 'network',
      async run(context, [target, init]) {
        const { pluginId, permissions } = context
        const { open, streams, lives } = deps()
        const { url, custom } = checker(pluginId, permissions)(target)
        const o = given(init, ['method', 'headers', 'size'])
        const method = requestMethod(o.method ?? 'POST', permissions)
        if (method === 'GET' || method === 'HEAD') {
          throw new Error(`A ${method} request has no body; use network.open`)
        }
        const size = whole(o, 'size', 0, Number.MAX_SAFE_INTEGER, -1)
        const headers = {
          ...OWN_REQUEST_HEADERS,
          ...sentHeaders(o.headers, reachesAny(permissions)),
          ...(size < 0 ? {} : { 'content-length': String(size) }),
        }
        const deadline = new HeadersDeadline()
        const signal = AbortSignal.any([lives.signal(pluginId), deadline.signal])
        recordRequest(context, { url, headers })
        const exchange = await open({ url, method, headers, body: 'parts', custom, signal })
        let ended: string | null = null
        let finishing = false
        exchange.answer.then(
          () => (ended = 'The server has answered already; network.finish gives its answer'),
          (error: Error) => (ended = error.message),
        )
        const writer = new BodyWriter(exchange.outgoing, () => ended, size < 0 ? null : size)
        const handle = streams.hold(pluginId, {
          kind: 'network',
          target: url.host,
          writer,
          close: () => void exchange.outgoing.destroy(),
          async finish(_, own, options) {
            const timeoutMs = readTimeout(
              options.timeoutMs,
              PLUGIN_OPEN_TIMEOUT_MS,
              PLUGIN_OPEN_MAX_TIMEOUT_MS,
            )
            if (finishing) throw new Error('It is finished already')
            // A server may answer before it has the whole body, as when it refuses it.
            if (ended === null) writer.end()
            finishing = true
            deadline.start(timeoutMs)
            try {
              const answer = await exchange.answer
              signal.throwIfAborted()
              streams.replace(pluginId, own, readable(exchange, answer, url))
              const { status, headers: got } = answer
              return { handle: own, status, headers: got, url: url.href } satisfies Opened
            } catch (error) {
              streams.forget(own)
              throw error
            } finally {
              deadline.met()
            }
          },
        })
        return { handle }
      },
    },
  }
}
