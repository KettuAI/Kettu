// The clipboard's text between this device and the computer whose screen it shows and controls.

import type { RemoteDesktopInputEvent } from './remote-desktop'
import {
  ClipboardAssembler,
  clipboardParts,
  REMOTE_DESKTOP_CLIPBOARD_CHARS,
  typedText,
  writesNewest,
  type ClipboardText,
  type RemoteDesktopClipboardPart,
  type RemoteDesktopOwnClipboard,
} from './remote-desktop-clipboard'

/** What the viewer has to say about it: a text too long, or one a browser lets nobody write yet. */
export type ClipboardNotice = { kind: 'long' } | { kind: 'blocked'; text: string }

export interface ViewerClipboardDeps {
  /** This device's; a page in a browser has nothing to read from it. */
  own: RemoteDesktopOwnClipboard
  send(part: RemoteDesktopClipboardPart): void
  type(event: RemoteDesktopInputEvent): void
  say(notice: ClipboardNotice | null): void
}

export class ViewerClipboard {
  private readonly assembler = new ClipboardAssembler()
  private nextId = 0
  /** The text both sides have, which does not go over again. */
  private both: string | null = null
  private writing: Promise<void> = Promise.resolve()
  private readonly writeNewest: (text: string) => Promise<void>
  private writes = 0
  private pasting: Promise<void> | null = null

  constructor(private readonly deps: ViewerClipboardDeps) {
    this.writeNewest = writesNewest(async (text, signal) => deps.own.write(text, signal))
  }

  /** A new connection, whose computer may hold something else by now. */
  reset(): void {
    this.both = null
  }

  /** What was pasted and is not on its way yet. Input that follows it has to wait for it. */
  get pending(): Promise<void> | null {
    return this.pasting
  }

  /** The user pasted `text`. The computer gets it on its clipboard and pastes it, if it `shares`. */
  async paste(text: string, shares: boolean): Promise<void> {
    const before = this.pasting
    const pasting = (async () => {
      await before
      await this.pasteNow(text, shares)
    })()
    this.pasting = pasting
    await pasting
    if (this.pasting === pasting) this.pasting = null
  }

  private async pasteNow(text: string, shares: boolean): Promise<void> {
    if (text.length > REMOTE_DESKTOP_CLIPBOARD_CHARS) {
      this.deps.say({ kind: 'long' })
    } else if (shares && (await this.held()).kind !== 'private') {
      this.sendText(text, true)
    } else {
      for (const event of typedText(text)) this.deps.type(event)
    }
  }

  /** The user turns to the computer: what they copied here is there to be pasted from a menu. */
  async offer(): Promise<void> {
    await this.writing
    const held = await this.held()
    if (held.kind === 'text' && held.text !== this.both) this.sendText(held.text, false)
  }

  /** Something was copied there. */
  async receive(part: RemoteDesktopClipboardPart): Promise<void> {
    const text = this.assembler.push(part)
    if (text === null) return
    this.both = text
    this.writing = this.write(text)
    await this.writing
  }

  async write(text: string): Promise<void> {
    const turn = ++this.writes
    let notice: ClipboardNotice | null = null
    try {
      await this.writeNewest(text)
    } catch {
      notice = { kind: 'blocked', text }
    }
    // A newer text has a notice of its own.
    if (turn === this.writes) this.deps.say(notice)
  }

  private async held(): Promise<ClipboardText> {
    try {
      return await this.deps.own.read()
    } catch {
      // It cannot be told, so it is taken for one that is to be kept.
      return { kind: 'private' }
    }
  }

  private sendText(text: string, paste: boolean): void {
    this.both = text
    for (const part of clipboardParts(this.nextId++, text, paste)) this.deps.send(part)
  }
}
