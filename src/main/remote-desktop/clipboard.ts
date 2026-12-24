// The clipboard's text between this computer and the device that controls it.

import type { RemoteDesktopInputEvent } from '@shared/remote-desktop'
import {
  ClipboardAssembler,
  clipboardParts,
  mayCopy,
  REMOTE_DESKTOP_CLIPBOARD_CHARS,
  writesNewest,
  type ClipboardText,
  type RemoteDesktopClipboardPart,
  type RemoteDesktopOwnClipboard,
} from '@shared/remote-desktop-clipboard'
import { readOpenText, writeOpenText, type TextClipboard } from '../clipboard-text'
import type { SafeIpcHandle } from '../native-plugins/ipc'

/** When to look after a click or a shortcut: an app may take a moment to copy. */
const LOOKS_AFTER_MS = [100, 300, 700, 1_500]
/**
 * How long an app that is told to paste has the clipboard to itself. On Windows only one at a time
 * can open it, and an app that is turned away pastes nothing.
 */
export const PASTE_MS = 200

/** This computer's clipboard. Lines end in a line feed on the way, and as Windows has them there. */
export function ownClipboard(
  clipboard: TextClipboard,
  platform: NodeJS.Platform = process.platform,
): RemoteDesktopOwnClipboard {
  return {
    async read(): Promise<ClipboardText> {
      const held = await readOpenText(platform, clipboard)
      if (held === null) return { kind: 'private' }
      const text = held.replaceAll('\r\n', '\n')
      if (!text) return { kind: 'none' }
      return text.length > REMOTE_DESKTOP_CLIPBOARD_CHARS
        ? { kind: 'long' }
        : { kind: 'text', text }
    },
    async write(text, signal) {
      const plain = text.replaceAll('\r\n', '\n')
      const own = platform === 'win32' ? plain.replaceAll('\n', '\r\n') : plain
      await writeOpenText(platform, clipboard, own, signal)
    },
  }
}

/** Lets the app's own pages use the same, which have to pass a text that fits. */
export function registerPageClipboardIpc(handle: SafeIpcHandle, clipboard: TextClipboard): void {
  const own = ownClipboard(clipboard)
  const write = writesNewest(own.write)
  handle('remote-desktop:read-clipboard', 0, () => own.read())
  handle('remote-desktop:write-clipboard', 1, async (_, text) => {
    if (typeof text !== 'string' || text.length > REMOTE_DESKTOP_CLIPBOARD_CHARS) {
      throw new Error('Not a text for the clipboard')
    }
    await write(text)
  })
}

/** The device that controls this computer. */
export interface ClipboardPeer {
  readonly viewerId: string
  send(message: RemoteDesktopClipboardPart | { type: 'clipboard.long' }): void
}

/** A text that came from it whole. */
export interface CameText {
  text: string
  paste: boolean
  /** Aborted once a newer one came. One to be pasted has none: that is not to be left out. */
  signal?: AbortSignal
}

/** Shares the clipboard with one device at a time, and only looks at it after that one's input. */
export class ClipboardShare {
  private peer: ClipboardPeer | null = null
  private assembler = new ClipboardAssembler()
  /** What the clipboard held when last looked at, which is not sent again. */
  private known: ClipboardText = { kind: 'none' }
  private looks: NodeJS.Timeout[] = []
  private nextId = 0
  private writes = 0
  /** Ends the writing of the text that came last, unless it is to be pasted. */
  private newest: AbortController | null = null
  private reads = 0
  /** The latest look that has an answer. */
  private answered = 0
  private writing: Promise<void> | null = null
  private pasteUntil = 0

  constructor(
    private readonly clipboard: RemoteDesktopOwnClipboard,
    private readonly warn: (message: string) => void,
  ) {}

  /** Goes on with another device, or with none. What was copied before that stays here. */
  follow(peer: ClipboardPeer | null): void {
    if (peer?.viewerId === this.peer?.viewerId) return
    this.peer = peer
    this.assembler = new ClipboardAssembler()
    this.stopLooking()
    if (peer) void this.look(peer, false)
  }

  /** The device clicked or typed: something may be copied now. */
  noteInput(event: RemoteDesktopInputEvent): void {
    const peer = this.peer
    if (mayPaste(event)) this.leaveForPaste()
    if (!peer || !mayCopy(event)) return
    this.stopLooking()
    this.looks = LOOKS_AFTER_MS.map((ms) =>
      setTimeout(() => void this.look(peer, true), ms).unref(),
    )
  }

  /**
   * Takes a part as it comes, and gives the text once it is complete. What came before it and still
   * waits, or is being written, makes way.
   */
  receive(part: RemoteDesktopClipboardPart): CameText | null {
    const text = this.assembler.push(part)
    if (text === null) return null
    this.newest?.abort()
    this.newest = part.paste ? null : new AbortController()
    return { text, paste: part.paste === true, signal: this.newest?.signal }
  }

  /** Puts a text that came on the clipboard, one at a time, and says whether it is there now. */
  async keep({ text, signal }: CameText): Promise<boolean> {
    if (signal?.aborted) return false
    let kept = true
    this.writes += 1
    const writing = this.clipboard.write(text, signal).then(
      () => {
        this.known = { kind: 'text', text }
        this.leaveForPaste()
      },
      (error: unknown) => {
        kept = false
        if (signal?.aborted) return
        this.warn(`Could not write the clipboard: ${(error as Error).message}`)
      },
    )
    this.writing = writing
    await writing
    if (this.writing === writing) this.writing = null
    return kept
  }

  private leaveForPaste(): void {
    this.pasteUntil = Date.now() + PASTE_MS
  }

  /** Waits until nothing is being written and no app is to paste. */
  private async free(): Promise<void> {
    for (;;) {
      if (this.writing) await this.writing
      const left = this.pasteUntil - Date.now()
      if (left <= 0) return
      await new Promise((resolve) => setTimeout(resolve, left))
    }
  }

  private stopLooking(): void {
    for (const look of this.looks) clearTimeout(look)
    this.looks = []
  }

  private async look(peer: ClipboardPeer, send: boolean): Promise<void> {
    let now: ClipboardText
    let writes: number
    let turn: number
    try {
      await this.free()
      writes = this.writes
      turn = ++this.reads
      now = await this.clipboard.read()
    } catch (error) {
      this.warn(`Could not read the clipboard: ${(error as Error).message}`)
      return
    }
    // What was read may be from before a text that came meanwhile.
    if (this.peer !== peer || this.writes !== writes) return
    // Nor is it sent after what a later look found.
    if (turn < this.answered) return
    this.answered = turn
    const before = this.known
    this.known = now
    if (!send || (now.kind === before.kind && textOf(now) === textOf(before))) return
    if (now.kind === 'long') peer.send({ type: 'clipboard.long' })
    if (now.kind !== 'text') return
    for (const part of clipboardParts(this.nextId++, now.text)) peer.send(part)
  }
}

const mayPaste = (event: RemoteDesktopInputEvent): boolean =>
  event.kind === 'key' &&
  event.action !== 'up' &&
  (event.code === 'KeyV' || event.code === 'Insert')

const textOf = (held: ClipboardText): string | null => (held.kind === 'text' ? held.text : null)
