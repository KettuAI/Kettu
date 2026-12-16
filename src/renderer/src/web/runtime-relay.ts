// The web client's relay of a frame's capability messages. Each message the frame's page posts on
// the port it was handed goes over the encrypted channel, as it is, with the frame's folder, which
// names the artifact; each answer comes back to the port. The relay reads only a message's kind
// and id, to route the answers, and never acts on one.

import type { HostEvent } from '@shared/agent-host'
import {
  errorAnswer,
  isCapabilityKind,
  messageHeader,
  RUNTIME_VERSION,
  type RuntimeAnswer,
} from '@shared/artifact-capabilities'
import type { HostLink } from '@shared/remote/link'

let relays = 0
/** Brief window after detach to drain final `content.write` messages posted during iframe pagehide. */
const DETACH_DRAIN_MS = 50
/** Upper bound on waiting for in-flight frame `content.write` requests before closing the frame token. */
const WRITE_DRAIN_TIMEOUT_MS = 10_000

const frameDrains = new Map<string, Set<Promise<void>>>()

function trackFrameDrain(path: string, work: Promise<void>): void {
  if (!path) return
  let set = frameDrains.get(path)
  if (!set) {
    set = new Set()
    frameDrains.set(path, set)
  }
  set.add(work)
  void work.finally(() => {
    set.delete(work)
    if (set.size === 0) frameDrains.delete(path)
  })
}

/**
 * Waits for any draining or in-flight `content.write` calls on `frameUrl` so `artifacts.closeFrame`
 * does not invalidate the frame token before a pagehide flush reaches the host.
 */
export async function waitForFrameRuntimeWrites(frameUrl: string): Promise<void> {
  const path = URL.parse(frameUrl)?.pathname ?? ''
  if (!path) return
  const pending = frameDrains.get(path)
  if (!pending || pending.size === 0) return
  await Promise.allSettled([...pending])
}

function isContentWriteMessage(message: unknown): boolean {
  const payload = (typeof message === 'object' && message !== null ? message : {}) as {
    kind?: unknown
    cap?: unknown
    op?: unknown
  }
  return payload.kind === 'call' && payload.cap === 'content' && payload.op === 'write'
}

/**
 * Relays the capability messages of the frame at `frameUrl` that arrive on `port`; the editor's
 * own messages on the same port are left to it. Returns the detach, which ends the frame's streams
 * and briefly drains final `content.write` flushes before closing `port`.
 */
export function attachRuntimePort(
  link: HostLink,
  frameUrl: string,
  port: MessagePort,
  allowCapability?: (frameUrl: string, cap: string) => boolean,
): () => void {
  const path = URL.parse(frameUrl)?.pathname ?? ''
  const relay = ++relays
  const streams = new Set<string>()
  const inFlightWrites = new Set<Promise<void>>()
  let attached = true
  let draining = false
  let closed = false
  const post = (answer: RuntimeAnswer): void => {
    if (attached) port.postMessage(answer)
  }
  const offEvents = link.onHostEvent((value) => {
    const event = value as HostEvent
    if (event.type !== 'artifacts.runtime' || !streams.has(event.stream)) return
    post(event.answer)
  })
  const send = (message: unknown, stream?: string): Promise<RuntimeAnswer> =>
    (
      link.request('artifacts.frameRuntime', {
        path,
        message,
        ...(stream === undefined ? {} : { stream }),
      }) as Promise<RuntimeAnswer>
    ).catch(() => errorAnswer(messageHeader(message), 'failed', 'The host did not answer.'))
  const trackWrite = (work: Promise<unknown>): void => {
    const settled = work.then(
      () => undefined,
      () => undefined,
    )
    inFlightWrites.add(settled)
    trackFrameDrain(path, settled)
    void settled.finally(() => inFlightWrites.delete(settled))
  }
  const onMessage = (event: MessageEvent): void => {
    const message: unknown = event.data
    const payload = (typeof message === 'object' && message !== null ? message : {}) as {
      kind?: unknown
      cap?: unknown
    }
    const kind = payload.kind
    if (!isCapabilityKind(kind)) return
    if (draining && !isContentWriteMessage(message)) return
    const header = messageHeader(message)
    const { id } = header
    if (kind === 'cancel') {
      const stream = `${relay}:${id}`
      if (streams.delete(stream)) void send(message, stream)
      return
    }
    // Strict isolation guard: never relay host/project data capabilities from a lax frame.
    if (
      allowCapability &&
      typeof payload.cap === 'string' &&
      !allowCapability(frameUrl, payload.cap)
    ) {
      post(
        kind === 'use'
          ? { ...header, ok: true, value: null }
          : errorAnswer(header, 'not_allowed', 'Reload in strict sandbox to use this capability.'),
      )
      return
    }
    if (kind !== 'stream') {
      const request = send(message).then(post)
      if (isContentWriteMessage(message)) trackWrite(request)
      return
    }
    const stream = `${relay}:${id}`
    streams.add(stream)
    void send(message, stream).then((last) => {
      if (!streams.delete(stream)) return
      post(last)
    })
  }
  port.addEventListener('message', onMessage)
  port.start()
  return () => {
    if (draining || closed) return
    attached = false
    draining = true
    offEvents()
    for (const stream of streams) {
      void send(
        { v: RUNTIME_VERSION, id: stream.slice(stream.indexOf(':') + 1), kind: 'cancel' },
        stream,
      )
    }
    streams.clear()
    const drain = new Promise<void>((resolve) => {
      setTimeout(() => {
        if (!closed) {
          closed = true
          port.removeEventListener('message', onMessage)
          port.close()
        }
        if (inFlightWrites.size === 0) {
          resolve()
          return
        }
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          clearTimeout(cap)
          resolve()
        }
        const cap = setTimeout(finish, WRITE_DRAIN_TIMEOUT_MS)
        void Promise.allSettled([...inFlightWrites]).finally(finish)
      }, DETACH_DRAIN_MS)
    })
    trackFrameDrain(path, drain)
  }
}
