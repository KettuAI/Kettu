// The loopback redirect a desktop sign-in comes back on (RFC 8252 section 7.3): a server on
// 127.0.0.1 with a port of the system's choosing, waiting for the browser at `/callback`.

import { createServer, type ServerResponse } from 'node:http'

export type CallbackResult =
  | { kind: 'code'; code: string }
  /** The user cancelled on the sign-in page. */
  | { kind: 'denied' }
  | { kind: 'error'; error: string }
  | { kind: 'timeout' }
  /** Closed here before anything came, as by Cancel. */
  | { kind: 'closed' }

export type LoopbackReply = { location: string } | { status: number; text: string }

export interface Loopback {
  redirectUri: string
  /** The first callback that carries the state, or why none came. */
  result: Promise<CallbackResult>
  /** Whether the loopback server is still listening for incoming connections. */
  readonly listening: boolean
  /** Resolves once the loopback server stops listening and all connections have closed. */
  readonly closed: Promise<void>
  /** Answers the browser that brought a code or an error, then stops listening. */
  answer(reply: LoopbackReply): void
  close(): void
}

const TEXT_HEADERS = {
  'content-type': 'text/plain; charset=utf-8',
  'cache-control': 'no-store',
  connection: 'close',
}

/** Upper bound for flushing a localhost callback response before forcing remaining sockets closed. */
const RESPONSE_FLUSH_TIMEOUT_MS = 1_000

function isResponseClosed(response: ServerResponse): boolean {
  return (
    response.destroyed ||
    response.closed ||
    response.writableEnded ||
    response.writableFinished ||
    !response.socket ||
    response.socket.destroyed ||
    response.socket.writableEnded
  )
}

function send(
  response: ServerResponse,
  reply: LoopbackReply,
  done?: () => void,
  flushTimeoutMs = RESPONSE_FLUSH_TIMEOUT_MS,
): () => void {
  let finished = false
  let guard: ReturnType<typeof setTimeout> | null = null
  const cleanup = (): void => {
    if (guard) {
      clearTimeout(guard)
      guard = null
    }
    response.off('close', finish)
    response.off('error', finish)
  }
  const finish = (): void => {
    if (finished) return
    finished = true
    cleanup()
    done?.()
  }
  if (isResponseClosed(response)) {
    finish()
    return cleanup
  }
  response.once('close', finish)
  response.once('error', finish)
  if (done) {
    guard = setTimeout(finish, flushTimeoutMs)
    guard.unref?.()
  }
  try {
    if ('location' in reply) {
      // The page the browser goes on to never sees the code in a referrer.
      response.writeHead(302, {
        location: reply.location,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        connection: 'close',
      })
      response.end()
    } else {
      response.writeHead(reply.status, TEXT_HEADERS)
      response.end(reply.text)
    }
  } catch {
    finish()
    return cleanup
  }
  if (!finished && (response.destroyed || response.closed)) finish()
  return cleanup
}

/** Listens for the browser to come back with `state`, for at most `timeoutMs`. */
export function listenLoopback({
  state,
  timeoutMs,
  flushTimeoutMs = RESPONSE_FLUSH_TIMEOUT_MS,
}: {
  state: string
  timeoutMs: number
  flushTimeoutMs?: number
}): Promise<Loopback> {
  const server = createServer()
  const closedPromise = new Promise<void>((done) => {
    server.once('close', done)
  })
  let settled = false
  let closed = false
  let answering = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let waiting: ServerResponse | null = null
  let detachWaiting: (() => void) | null = null
  let cancelPendingSend: (() => void) | null = null
  let resolve!: (result: CallbackResult) => void
  const result = new Promise<CallbackResult>((done) => (resolve = done))

  const clearWaitTimer = (): void => {
    if (!timer) return
    clearTimeout(timer)
    timer = null
  }
  const takeWaiting = (): ServerResponse | null => {
    const response = waiting
    waiting = null
    detachWaiting?.()
    detachWaiting = null
    return response
  }
  const stopAccepting = (): void => {
    if (closed) return
    clearWaitTimer()
    server.close()
    server.closeIdleConnections()
  }
  const closeServer = (): void => {
    if (closed) return
    closed = true
    clearWaitTimer()
    takeWaiting()
    cancelPendingSend?.()
    cancelPendingSend = null
    server.close()
    server.closeAllConnections()
  }
  const replyAndClose = (reply: LoopbackReply): void => {
    if (closed) return
    const response = takeWaiting()
    // Stop accepting new connections immediately; an open callback socket stays alive only long
    // enough to flush `reply` cleanly.
    stopAccepting()
    if (!response || isResponseClosed(response)) {
      closeServer()
      return
    }
    cancelPendingSend?.()
    cancelPendingSend = null
    const cancel = send(response, reply, closeServer, flushTimeoutMs)
    if (!closed) cancelPendingSend = cancel
  }
  const settle = (value: CallbackResult): void => {
    if (settled) return
    settled = true
    clearWaitTimer()
    resolve(value)
  }

  server.on('request', (request, response) => {
    const url = URL.parse(request.url ?? '/', 'http://127.0.0.1')
    if (!url || request.method !== 'GET' || url.pathname !== '/callback') {
      send(response, { status: 404, text: 'Not found' })
      return
    }
    if (settled) {
      send(response, { status: 410, text: 'This sign-in is over. Go back to Kettu.' })
      return
    }
    // Anything else on this computer can reach the port, so only the state counts; the wait goes on.
    if (url.searchParams.get('state') !== state) {
      send(response, {
        status: 400,
        text: 'This is not the sign-in Kettu is waiting for. Go back to Kettu and sign in again.',
      })
      return
    }
    const error = url.searchParams.get('error')
    const code = url.searchParams.get('code')
    if (!error && !code) {
      send(response, { status: 400, text: 'The sign-in came back without a code.' })
      return
    }
    if (!isResponseClosed(response)) {
      waiting = response
      const onWaitingClosed = (): void => {
        if (waiting === response) takeWaiting()
      }
      detachWaiting = () => {
        response.off('close', onWaitingClosed)
        response.off('error', onWaitingClosed)
      }
      response.once('close', onWaitingClosed)
      response.once('error', onWaitingClosed)
    }
    settle(
      error
        ? error === 'access_denied'
          ? { kind: 'denied' }
          : { kind: 'error', error }
        : { kind: 'code', code: code! },
    )
  })

  return new Promise((done, fail) => {
    const onStartupError = (error: Error): void => {
      closeServer()
      fail(error)
    }
    server.once('error', onStartupError)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onStartupError)
      server.on('error', closeServer)
      const address = server.address()
      if (!address || typeof address === 'string') {
        closeServer()
        fail(new Error('The loopback server has no port'))
        return
      }
      timer = setTimeout(() => {
        settle({ kind: 'timeout' })
        closeServer()
      }, timeoutMs)
      done({
        redirectUri: `http://127.0.0.1:${address.port}/callback`,
        result,
        get listening() {
          return server.listening
        },
        closed: closedPromise,
        answer: (reply) => {
          if (closed || answering) return
          answering = true
          replyAndClose(reply)
        },
        close: () => {
          settle({ kind: 'closed' })
          if (closed) return
          if (answering) {
            closeServer()
            return
          }
          answering = true
          replyAndClose({ status: 410, text: 'Kettu stopped this sign-in.' })
        },
      })
    })
  })
}
