// The window's side of a plugin's own page: it hands the page its port, reads what comes through
// it, and stops a page that floods the window or no longer answers. The page is never believed: it
// names no plugin and no view, and whatever it may not say is dropped.

import { Bucket } from '@shared/plugin-frame/bucket'
import { PLUGIN_FRAME_LIMITS } from '@shared/plugin-frame/policy'
import {
  FRAME_PORT,
  FRAME_READY,
  readFrameSaid,
  type FrameSaid,
  type FrameTold,
} from '@shared/plugin-frame/protocol'

/**
 * Why a page was stopped: it never started, did not answer, said too much, kept taking the keyboard
 * or went to another address.
 */
export type FrameStop = 'failed' | 'hung' | 'flood' | 'focus' | 'left'

const START_MS = 15_000
const PING_MS = 5_000
/** Pings in a row a page may leave unanswered. */
const MISSED = 3
const LOG_LINES = 20
const LOG_MS = 60_000

/** The document for a web client's empty shell, which asks for it by the nonce in its address. */
export interface ShellDocument {
  nonce: string
  html: string
}

export interface FrameEvents {
  /** The page's own script is about to run. */
  live(): void
  said(said: Exclude<FrameSaid, { t: 'pong' | 'left' }>): void
  stopped(why: FrameStop): void
}

export interface FrameLink {
  tell(told: FrameTold): void
  close(): void
}

export function connectFrame(
  frame: HTMLIFrameElement,
  shell: ShellDocument | null,
  events: FrameEvents,
  rate: { perSecond: number; burst: number } = PLUGIN_FRAME_LIMITS,
): FrameLink {
  const { charsPerSecond } = PLUGIN_FRAME_LIMITS
  const count = new Bucket(rate.perSecond, rate.burst)
  const chars = new Bucket(charsPerSecond, 2 * charsPerSecond)
  const lines = new Bucket(LOG_LINES / (LOG_MS / 1000), LOG_LINES)
  const { port1: port, port2 } = new MessageChannel()
  let handed = false
  let written = false
  let missed = 0
  let pings: ReturnType<typeof setInterval> | undefined

  const close = (): void => {
    window.removeEventListener('message', onMessage)
    clearTimeout(start)
    clearInterval(pings)
    port.onmessage = null
    port.close()
  }
  const stop = (why: FrameStop): void => {
    close()
    events.stopped(why)
  }
  const start = setTimeout(() => stop('failed'), START_MS)

  function onMessage({ source, data }: MessageEvent): void {
    if (source === null || source !== frame.contentWindow) return
    if (!count.take()) return stop('flood')
    const said = data as { t?: unknown; kettuSandbox?: unknown; nonce?: unknown } | null
    if (shell && !written && said?.kettuSandbox === 'ready' && said.nonce === shell.nonce) {
      written = true
      frame.contentWindow!.postMessage({ kettuSandbox: 'render', ...shell }, '*')
    } else if (!handed && said?.t === FRAME_READY) {
      handed = true
      clearTimeout(start)
      frame.contentWindow!.postMessage({ t: FRAME_PORT }, '*', [port2])
      pings = setInterval(() => {
        missed += 1
        if (missed > MISSED) stop('hung')
        else port.postMessage({ t: 'ping' } satisfies FrameTold)
      }, PING_MS)
      events.live()
    }
  }
  window.addEventListener('message', onMessage)

  port.onmessage = ({ data }) => {
    if (!count.take()) return stop('flood')
    const said = readFrameSaid(data)
    if (!said) return
    missed = 0
    if (said.t === 'left') return stop('left')
    if (said.t === 'message' && !chars.take(said.json.length)) return stop('flood')
    if (said.t === 'pong' || (said.t === 'log' && !lines.take())) return
    events.said(said)
  }

  return { tell: (told) => port.postMessage(told), close }
}
