// Logs when a window's page stops responding and how that ended. Electron's own `unresponsive`
// event is not enough: it fires only while the user's input goes unanswered, and later than a
// stall worth knowing about, so main asks each visible page for a reply instead.

import type { BrowserWindow, Session, WebContents } from 'electron'
import type { WindowContent } from '@shared/window-content'
import { createLogger, type Logger } from './log'
import { heldByPage } from './memory-log'

const PING_MS = 2_000
const REPORT_AFTER_MS = 5_000
// A check this much later than planned means that main itself, or the computer, stood still.
const LATE_MS = 2_000
const STACK_WAIT_MS = 1_000
const HOUR_MS = 60 * 60 * 1000
const MAX_PER_HOUR = 3
const MAX_FRAMES = 20

export type WindowKind = 'main' | 'panel' | 'floating'

export interface WatchedPage {
  window: WindowKind
  /** False while no reply is to be expected: hidden, still loading or stopped in DevTools. */
  watchable(): boolean
  /** Resolves once the page's main thread runs. */
  ping(): Promise<unknown>
  /** The JavaScript call stack as V8 writes it; never settles while no script runs. */
  stack(): Promise<string | void>
  url(): string
  /** How much the page holds, in numbers and kinds only. */
  held(): object
}

export type HangEnd = 'closed' | 'reloaded' | 'crashed'

const END_TEXT: Record<HangEnd, string> = {
  closed: 'A window was closed before it responded again',
  reloaded: 'A window was reloaded before it responded again',
  crashed: 'A window lost its process before it responded again',
}

interface Hang {
  /** Settles once the first entry is written, or is known not to be: then false. */
  written: Promise<boolean>
}

interface Entry {
  page: WatchedPage
  shows: WindowContent | null
  /** When it last told what it shows, which it does at each switch. */
  switchedAt: number
  ping: symbol | null
  since: number
  /** How long the page has not replied, without the time the computer slept. */
  waitedMs: number
  hang: Hang | null
}

export interface HangWatchOptions {
  log: Pick<Logger, 'info' | 'warn'>
  /** A debugger may stop pages from outside, which only the missing call stack tells. */
  debugged: boolean
}

export class HangWatch<Key extends object> {
  private readonly entries = new Map<Key, Entry>()
  private readonly reports: number[] = []
  private timer: NodeJS.Timeout | null = null
  private lastCheck = 0
  private suspended = false

  constructor(private readonly options: HangWatchOptions) {}

  add(key: Key, page: WatchedPage): void {
    this.entries.set(key, {
      page,
      shows: null,
      switchedAt: 0,
      ping: null,
      since: 0,
      waitedMs: 0,
      hang: null,
    })
    if (this.timer) return
    this.lastCheck = Date.now()
    this.timer = setInterval(() => this.check(), PING_MS)
    this.timer.unref()
  }

  setContent(key: Key, content: WindowContent): void {
    const entry = this.entries.get(key)
    if (!entry) return
    entry.shows = content
    entry.switchedAt = Date.now()
  }

  setSuspended(suspended: boolean): void {
    this.suspended = suspended
  }

  /** The page is gone; a reloaded one goes on being watched. */
  end(key: Key, how: HangEnd): void {
    const entry = this.entries.get(key)
    if (!entry) return
    this.finish(entry, END_TEXT[how])
    entry.ping = null
    entry.shows = null
    if (how !== 'closed') return
    this.entries.delete(key)
    if (this.entries.size > 0 || !this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }

  private check(): void {
    const passed = this.sinceCheck()
    this.lastCheck = Date.now()
    for (const entry of this.entries.values()) {
      if (passed === null || (!entry.hang && !entry.page.watchable())) {
        if (!entry.hang) entry.ping = null
        continue
      }
      if (entry.hang || entry.ping) entry.waitedMs += passed
      if (!entry.ping) this.send(entry)
      else if (!entry.hang && entry.waitedMs >= REPORT_AFTER_MS) {
        this.report(entry, entry.page.stack())
      }
    }
  }

  /** The time since the last check, or null when main or the computer stood still in it. */
  private sinceCheck(): number | null {
    const passed = Date.now() - this.lastCheck
    return this.suspended || passed < 0 || passed > PING_MS + LATE_MS ? null : passed
  }

  private send(entry: Entry): void {
    const ping = Symbol('ping')
    entry.ping = ping
    if (!entry.hang) {
      entry.since = Date.now()
      entry.waitedMs = 0
    }
    entry.page.ping().then(
      () => {
        if (entry.ping !== ping) return
        entry.ping = null
        entry.waitedMs += this.sinceCheck() ?? 0
        // Late, but back before a check saw it.
        if (!entry.hang && entry.waitedMs >= REPORT_AFTER_MS) this.report(entry, null)
        this.finish(entry, 'A window responded again')
      },
      // The page went away or refused, which says nothing about its main thread: ask again.
      () => {
        if (entry.ping === ping) entry.ping = null
      },
    )
  }

  private report(entry: Entry, raw: Promise<string | void> | null): void {
    const now = Date.now()
    while (this.reports.length > 0 && now - this.reports[0]! >= HOUR_MS) this.reports.shift()
    if (this.reports.length >= MAX_PER_HOUR) {
      entry.hang = { written: Promise.resolve(false) }
      return
    }
    this.reports.push(now)
    const { page, shows, switchedAt, since } = entry
    const url = page.url()
    const held = page.held()
    const write = (text: string | void): boolean => {
      const stack = text ? stackFrames(text, url) : []
      if (stack.length === 0 && this.options.debugged) return false
      this.options.log.warn('A window stopped responding', {
        window: page.window,
        shows: shows?.main ?? 'unknown',
        side: shows?.side ?? null,
        since: new Date(since).toISOString(),
        // The page may switch once more after it was asked, and get stuck by that.
        afterSwitchMs: shows ? Math.max(0, since - switchedAt) : null,
        held,
        stack: stack.length > 0 ? stack : 'not available',
      })
      return true
    }
    entry.hang = {
      written: raw ? within(raw, STACK_WAIT_MS).then(write) : Promise.resolve(write()),
    }
  }

  private finish(entry: Entry, message: string): void {
    const { hang, page, waitedMs } = entry
    entry.hang = null
    if (!hang) return
    const seconds = Math.round(waitedMs / 100) / 10
    void hang.written.then((written) => {
      if (written) this.options.log.info(message, { window: page.window, seconds })
    })
  }
}

/** What `promise` gives within `ms`; nothing when it fails or takes longer. */
function within(promise: Promise<string | void>, ms: number): Promise<string | void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve()
      },
    )
  })
}

const FUNCTION_NAME = /^(?:(?:async|new) )*[\w$#.<>]{1,80}$/
const SCRIPT_FILE = /^[\w.-]{1,100}\.[cm]?[jt]sx?$/

/**
 * The frames of a V8 call stack as `name (file:line:column)`, and nothing else of its text: a
 * script's address holds the folder Kettu is in, and a frame's name can come from data.
 */
export function stackFrames(raw: string, pageUrl: string): string[] {
  const frames: string[] = []
  for (const line of raw.split('\n')) {
    const frame = /^\s*at (?:(.+?) \()?(.+?)\)?$/.exec(line)
    if (!frame) continue
    const name = frame[1]?.replace(/ \[as .*\]$/, '') ?? '<anonymous>'
    const place = /^(.*):(\d+):(\d+)$/.exec(frame[2]!)
    const file = place && scriptFile(place[1]!, pageUrl)
    const where = file ? `${file}:${place[2]}:${place[3]}` : 'elsewhere'
    frames.push(`${FUNCTION_NAME.test(name) ? name : '<unknown>'} (${where})`)
    if (frames.length === MAX_FRAMES) break
  }
  return frames
}

/** The file name of one of the page's own scripts, or null for any other address. */
function scriptFile(url: string, pageUrl: string): string | null {
  const script = URL.parse(url)
  const base = URL.parse('.', pageUrl)
  if (!script || !base) return null
  if (script.protocol !== base.protocol || script.host !== base.host) return null
  if (!script.pathname.startsWith(base.pathname)) return null
  const name = script.pathname.split('/').pop() ?? ''
  return SCRIPT_FILE.test(name) ? name : null
}

/**
 * Lets main read the call stack of the app's own pages, which Chromium gives only for a page whose
 * response asks for it. The header grants the page nothing and leaves its CSP as it is.
 */
export function allowCallStacks(session: Session, ownPage: (url: string) => boolean): void {
  session.webRequest.onHeadersReceived(
    { urls: ['<all_urls>'], types: ['mainFrame'] },
    ({ url, responseHeaders }, callback) => {
      if (!ownPage(url)) return callback({})
      callback({
        responseHeaders: {
          ...responseHeaders,
          'Document-Policy': ['include-js-call-stacks-in-crash-reports'],
        },
      })
    },
  )
}

export type WindowHangWatch = HangWatch<WebContents>

export function createWindowHangWatch(debugged: boolean): WindowHangWatch {
  return new HangWatch({ log: createLogger('window'), debugged })
}

export function watchWindowHangs(
  watch: WindowHangWatch,
  window: BrowserWindow,
  kind: WindowKind,
): void {
  const contents = window.webContents
  let loaded = false
  watch.add(contents, {
    window: kind,
    watchable: () =>
      loaded &&
      !window.isDestroyed() &&
      !contents.isDestroyed() &&
      window.isVisible() &&
      !window.isMinimized() &&
      !contents.isCrashed() &&
      !contents.isDevToolsOpened() &&
      !contents.debugger.isAttached(),
    ping: async () => contents.mainFrame.executeJavaScript('0'),
    stack: async () => contents.mainFrame.collectJavaScriptCallStack(),
    url: () => contents.getURL(),
    held: () => heldByPage(contents),
  })
  contents.on('did-navigate', () => {
    loaded = true
    watch.end(contents, 'reloaded')
  })
  contents.on('render-process-gone', () => {
    loaded = false
    watch.end(contents, 'crashed')
  })
  window.on('closed', () => watch.end(contents, 'closed'))
}
