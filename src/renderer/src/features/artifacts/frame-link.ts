// The window's side of the page runtime in each artifact frame: what drives the frame, posted into
// it, and the picks it reports, which reach this page only checked. On the desktop they come from
// main, which took them from the page's own origin; in the web client, over the port this page
// hands the frame, whose capability messages the web client relays to the host untouched.

import {
  isModeKey,
  noCapability,
  parsePageMessage,
  parseSelectMessage,
  RUNTIME_VERSION,
  SELECT_RATES,
  selectRate,
  type DriveMessage,
  type ModeKey,
  type PageBox,
  type PageKey,
  type PageScrollReport,
  type PageSelection,
  type SelectMessage,
  type SelectRate,
} from '@shared/artifact-runtime/page-messages'
import type { DeckReport } from '@shared/artifact-runtime/deck-sheet'
import type { DocReport } from '@shared/artifact-runtime/document-sheet'
import type { BookReport } from '@shared/artifact-runtime/workbook-sheet'
import { isWeb } from '@renderer/lib/platform'
import { listenPageErrors, receivePageError } from './page-errors'

/** What a select message carries besides a single pick: multi-selection, located element, pin, typed text, live anchor bounds, or pin hover/repin. */
export type PickExtra = Pick<
  SelectMessage,
  'selections' | 'located' | 'pin' | 'pinBox' | 'typed' | 'anchor' | 'hoverPin' | 'repinned'
>
type PickListener = (selection: PageSelection | null, extra: PickExtra) => void
type KeyListener = (key: PageKey) => void
type ModeListener = (key: ModeKey) => void
type ScrollListener = (report: PageScrollReport) => void
type FollowMovedListener = () => void
type DocListener = (report: DocReport) => void
type DeckListener = (report: DeckReport) => void
type BookListener = (report: BookReport) => void
type RuntimeRelay = (url: string, port: MessagePort) => () => void

let relay: RuntimeRelay | null = null

/**
 * The web client's relay of the capability messages the frame at `url` posts on `port`, which
 * returns the detach. The desktop app sets none, since its pages ask main.
 */
export function setRuntimeRelay(next: RuntimeRelay): void {
  relay = next
}

const channels = new Map<
  string,
  {
    origin: string
    listener: PickListener
    key: () => KeyListener | null
    mode: () => ModeListener | null
    scroll: () => ScrollListener | null
    followMoved: () => FollowMovedListener | null
    doc: () => DocListener | null
    deck: () => DeckListener | null
    book: () => BookListener | null
  }
>()
let listening = false

function deliver(origin: string, message: SelectMessage): void {
  const entry = channels.get(message.channel)
  if (!entry || entry.origin !== origin) return
  if (message.key) {
    if (isModeKey(message.key)) entry.mode()?.(message.key)
    else entry.key()?.(message.key)
  } else if (message.scroll) entry.scroll()?.(message.scroll)
  else if (message.moved) entry.followMoved()?.()
  else if (message.doc) entry.doc()?.(message.doc)
  else if (message.deck) entry.deck()?.(message.deck)
  else if (message.book) entry.book()?.(message.book)
  else
    entry.listener(message.selection, {
      selections: message.selections,
      located: message.located,
      pin: message.pin,
      pinBox: message.pinBox,
      typed: message.typed,
      anchor: message.anchor,
      hoverPin: message.hoverPin,
      repinned: message.repinned,
    })
}

/** Main's picks, from every frame of an origin this window opened. */
function listen(): void {
  if (listening || isWeb) return
  listening = true
  window.kettu.artifacts.onSelected((event) => {
    const message = parseSelectMessage(event.message)
    if (message) deliver(event.origin, message)
  })
}

function newChannel(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

type Sticky =
  | 'select-mode'
  | 'select-pins'
  | 'select-source'
  | 'select-anchor'
  | 'select-keys'
  | 'select-scroll-track'
  | 'select-follow'
  | 'select-doc'
  | 'select-deck'
  | 'select-book'
  | 'select-diagrams'
  | 'params'

const CLIP_OVERFLOW = new Set(['hidden', 'auto', 'scroll', 'clip'])
const SCROLL_OVERFLOW = new Set(['auto', 'scroll'])

/**
 * One frame's link: messages into its page, of which the last mode, pins and pick are sent again
 * whenever the frame loads a page, and the picks it reports, for `listener`.
 */
export class FrameLink {
  readonly channel = newChannel()
  private frame: HTMLIFrameElement | null = null
  private port: MessagePort | null = null
  /** The frame whose page holds `port`. */
  private portFrame: HTMLIFrameElement | null = null
  private detachRuntime: (() => void) | null = null
  private readonly sticky = new Map<Sticky, DriveMessage>()
  private second = 0
  /** The messages the frame sent over its port in `second`, by kind. */
  private sent: Record<SelectRate, number> = { pick: 0, anchor: 0, save: 0, kept: 0 }
  private onKey: KeyListener | null = null
  private onMode: ModeListener | null = null
  private onScroll: ScrollListener | null = null
  private onFollowMoved: FollowMovedListener | null = null
  private onDoc: DocListener | null = null
  private onDeck: DeckListener | null = null
  private onBook: BookListener | null = null

  /** `origin` is the artifact's URL as `artifact:open` gave it, without its last slash. */
  constructor(
    private readonly origin: string,
    private readonly listener: PickListener,
  ) {}

  /** Moves the keyboard into the frame, where its page focuses what is typed in place. */
  focus(): void {
    this.frame?.focus()
  }

  /** Whether an iframe window is currently attached and able to receive messages. */
  hasFrame(): boolean {
    return !!this.frame?.contentWindow
  }

  /** Translates a viewport-relative box inside the iframe into window coordinates. */
  viewportBox(box: PageBox): { left: number; top: number; right: number; bottom: number } | null {
    const frame = this.frame
    if (!frame) return null
    const rect = frame.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const scaleX = frame.offsetWidth > 0 ? rect.width / frame.offsetWidth : 1
    const scaleY = frame.offsetHeight > 0 ? rect.height / frame.offsetHeight : 1
    return {
      left: rect.left + box.x * scaleX,
      top: rect.top + box.y * scaleY,
      right: rect.left + (box.x + box.width) * scaleX,
      bottom: rect.top + (box.y + box.height) * scaleY,
    }
  }

  /**
   * Visible window-coordinate bounds of this iframe, clipped by scrolling/overflowing host
   * ancestors (such as an opened canvas frame's scroller) and the window viewport. When the whole
   * iframe lies outside its host clip, returns the host clip so popovers dock at its visible edge.
   */
  visibleBounds(
    container?: HTMLElement | null,
  ): { left: number; top: number; right: number; bottom: number } | null {
    const frame = this.frame
    if (!frame) return null
    const rect = frame.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    let clipLeft = -Infinity
    let clipTop = -Infinity
    let clipRight = Infinity
    let clipBottom = Infinity
    let current = frame.parentElement ?? null
    const getStyle = typeof getComputedStyle === 'function' ? getComputedStyle : null
    while (current) {
      const style = getStyle ? getStyle(current) : null
      const clipX =
        current === container || (style !== null && CLIP_OVERFLOW.has(style.overflowX ?? ''))
      const clipY =
        current === container || (style !== null && CLIP_OVERFLOW.has(style.overflowY ?? ''))
      if (clipX || clipY) {
        const bounds = current.getBoundingClientRect()
        if (clipX) {
          clipLeft = Math.max(clipLeft, bounds.left)
          clipRight = Math.min(clipRight, bounds.right)
        }
        if (clipY) {
          clipTop = Math.max(clipTop, bounds.top)
          clipBottom = Math.min(clipBottom, bounds.bottom)
        }
      }
      if (current === container) break
      current = current.parentElement ?? null
    }
    if (typeof window !== 'undefined' && typeof window.innerWidth === 'number') {
      clipLeft = Math.max(clipLeft, 0)
      clipRight = Math.min(clipRight, window.innerWidth)
    }
    if (typeof window !== 'undefined' && typeof window.innerHeight === 'number') {
      clipTop = Math.max(clipTop, 0)
      clipBottom = Math.min(clipBottom, window.innerHeight)
    }
    const left = Math.max(rect.left, clipLeft)
    const top = Math.max(rect.top, clipTop)
    const right = Math.min(rect.right, clipRight)
    const bottom = Math.min(rect.bottom, clipBottom)
    if (right > left && bottom > top) return { left, top, right, bottom }
    if (
      Number.isFinite(clipLeft) &&
      Number.isFinite(clipTop) &&
      Number.isFinite(clipRight) &&
      Number.isFinite(clipBottom) &&
      clipRight > clipLeft &&
      clipBottom > clipTop
    ) {
      return { left: clipLeft, top: clipTop, right: clipRight, bottom: clipBottom }
    }
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
  }

  /**
   * Smoothly scrolls the nearest host-side scroll container (for example a long canvas frame's
   * `.k-ce-open` scroller) so `box` returns to the center of the visible area.
   */
  scrollHostToBox(box: PageBox, container?: HTMLElement | null): void {
    const frame = this.frame
    const target = this.viewportBox(box)
    if (!frame || !target) return
    const getStyle = typeof getComputedStyle === 'function' ? getComputedStyle : null
    let current = frame.parentElement ?? null
    while (current) {
      const style = getStyle ? getStyle(current) : null
      const scrollY =
        current.scrollHeight > current.clientHeight &&
        (style === null || SCROLL_OVERFLOW.has(style.overflowY ?? ''))
      const scrollX =
        current.scrollWidth > current.clientWidth &&
        (style === null || SCROLL_OVERFLOW.has(style.overflowX ?? ''))
      if (scrollY || scrollX) {
        const bounds = current.getBoundingClientRect()
        const centerX = (target.left + target.right) / 2
        const centerY = (target.top + target.bottom) / 2
        const nextLeft = scrollX
          ? Math.max(
              0,
              Math.min(
                current.scrollWidth - current.clientWidth,
                current.scrollLeft + (centerX - (bounds.left + bounds.width / 2)),
              ),
            )
          : current.scrollLeft
        const nextTop = scrollY
          ? Math.max(
              0,
              Math.min(
                current.scrollHeight - current.clientHeight,
                current.scrollTop + (centerY - (bounds.top + bounds.height / 2)),
              ),
            )
          : current.scrollTop
        if (
          Math.abs(nextLeft - current.scrollLeft) > 1 ||
          Math.abs(nextTop - current.scrollTop) > 1
        ) {
          if (typeof current.scrollTo === 'function') {
            current.scrollTo({ left: nextLeft, top: nextTop, behavior: 'smooth' })
          } else {
            current.scrollLeft = nextLeft
            current.scrollTop = nextTop
          }
        }
        break
      }
      if (current === container) break
      current = current.parentElement ?? null
    }
  }

  /** Takes the frame's picks, until `dispose`. */
  open(): void {
    channels.set(this.channel, {
      origin: this.origin,
      listener: this.listener,
      key: () => this.onKey,
      // Only the page that has the keyboard changes the mode.
      mode: () => (this.frame && document.activeElement === this.frame ? this.onMode : null),
      scroll: () => this.onScroll,
      followMoved: () => this.onFollowMoved,
      doc: () => this.onDoc,
      deck: () => this.onDeck,
      book: () => this.onBook,
    })
    listen()
    listenPageErrors()
  }

  attach(frame: HTMLIFrameElement | null): void {
    this.frame = frame
    // A ref set again on each render detaches and attaches the same frame, whose page keeps its port.
    if (frame && frame !== this.portFrame) this.closePort()
  }

  /** The frame the page shows in, while it is attached. */
  shown(): HTMLIFrameElement | null {
    return this.frame
  }

  /** The frame loaded a page: its port on the web, and what drives it, again. */
  loaded(): void {
    if (isWeb) this.connect()
    for (const message of this.sticky.values()) this.send(message)
  }

  /** Takes the keys the page passes on, until null, as `select-keys` asks it to. */
  keys(listener: KeyListener | null): void {
    if (listener === this.onKey) return
    const was = this.onKey !== null
    this.onKey = listener
    if (was !== (listener !== null)) this.askKeys()
  }

  /** Takes the mode keys the page passes on while it has the keyboard, until null. */
  modes(listener: ModeListener | null): void {
    if (listener === this.onMode) return
    const was = this.onMode !== null
    this.onMode = listener
    if (was !== (listener !== null)) this.askKeys()
  }

  private askKeys(): void {
    this.post({
      v: RUNTIME_VERSION,
      kind: 'select-keys',
      on: this.onKey !== null,
      modes: this.onMode !== null,
      channel: this.channel,
    })
  }

  /** Takes the page's document scroll reports, until null, as `select-scroll-track` asks it to. */
  scrolls(listener: ScrollListener | null): void {
    if (listener === this.onScroll) return
    const was = this.onScroll !== null
    this.onScroll = listener
    if (was !== (listener !== null)) {
      this.post({
        v: RUNTIME_VERSION,
        kind: 'select-scroll-track',
        on: listener !== null,
        channel: this.channel,
      })
    }
  }

  /** Fires when the user wheels or drags inside the iframe while following, until null. */
  followMoved(listener: FollowMovedListener | null): void {
    if (listener === this.onFollowMoved) return
    const was = this.onFollowMoved !== null
    this.onFollowMoved = listener
    if (was !== (listener !== null)) {
      this.post({
        v: RUNTIME_VERSION,
        kind: 'select-follow',
        on: listener !== null,
        channel: this.channel,
      })
    }
  }

  /** Takes what a document viewer reports, until null. */
  docs(listener: DocListener | null): void {
    this.onDoc = listener
  }

  /** Takes what a slides viewer reports, until null. */
  decks(listener: DeckListener | null): void {
    this.onDeck = listener
  }

  /** Takes what a sheet viewer reports, until null. */
  books(listener: BookListener | null): void {
    this.onBook = listener
  }

  post(message: DriveMessage): void {
    if (
      message.kind === 'select-mode' ||
      message.kind === 'select-pins' ||
      message.kind === 'select-source' ||
      message.kind === 'select-anchor' ||
      message.kind === 'select-keys' ||
      message.kind === 'select-scroll-track' ||
      message.kind === 'select-follow' ||
      message.kind === 'select-doc' ||
      message.kind === 'select-deck' ||
      message.kind === 'select-book' ||
      message.kind === 'select-diagrams'
    ) {
      this.sticky.set(message.kind, message)
    }
    this.send(message)
  }

  /** Keeps a message for the next page the frame loads, without sending it to this one. */
  keep(message: DriveMessage & { kind: Sticky }): void {
    this.sticky.set(message.kind, message)
  }

  /** Sends a kept kind of message to no later page. */
  forget(kind: Sticky): void {
    this.sticky.delete(kind)
  }

  dispose(): void {
    channels.delete(this.channel)
    this.closePort()
    this.frame = null
  }

  private send(message: DriveMessage): void {
    // The page has an opaque or artifact origin of its own, which no target origin can name.
    this.frame?.contentWindow?.postMessage(message, '*')
  }

  private closePort(): void {
    const port = this.port
    const detach = this.detachRuntime
    this.detachRuntime = null
    this.port = null
    this.portFrame = null
    if (port) port.onmessage = null
    if (detach) {
      // The runtime relay owns draining and closing the port so pagehide content.write calls land.
      detach()
    } else {
      port?.close()
    }
  }

  private connect(): void {
    const target = this.frame?.contentWindow
    if (!target) return
    this.closePort()
    const { port1, port2 } = new MessageChannel()
    this.port = port1
    this.portFrame = this.frame
    const relays = relay
    this.detachRuntime = relays ? relays(`${this.origin}/`, port1) : null
    port1.onmessage = (event) => {
      const parsed = parsePageMessage(event.data)
      if (!parsed) return
      if (parsed.kind === 'select') {
        const allowed = this.allow(selectRate(parsed.message))
        if (parsed.message.channel !== this.channel || !allowed) return
        deliver(this.origin, parsed.message)
        return
      }
      if (parsed.kind === 'error') {
        receivePageError(this.origin, parsed.message)
        return
      }
      if (relays || parsed.message.kind === 'cancel') return
      port1.postMessage(noCapability(parsed.message))
    }
    const message: DriveMessage = { v: RUNTIME_VERSION, kind: 'transport' }
    target.postMessage(message, '*', [port2])
  }

  private allow(kind: SelectRate): boolean {
    const second = Math.floor(Date.now() / 1000)
    if (second !== this.second) {
      this.second = second
      this.sent = { pick: 0, anchor: 0, save: 0, kept: 0 }
    }
    return ++this.sent[kind] <= SELECT_RATES[kind]
  }
}
