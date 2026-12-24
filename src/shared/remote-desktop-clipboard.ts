// The clipboard's text as it goes between a computer and the device that controls it: in parts
// over `rd/control`, whose messages are small.

import type { RemoteDesktopInputEvent } from './remote-desktop'

/** The longest text that is carried over, in UTF-16 units. */
export const REMOTE_DESKTOP_CLIPBOARD_CHARS = 1_000_000
/** Of one part. Escaped in JSON, a unit takes up to six bytes of a message's 64 KiB. */
const PART_CHARS = 10_000
const MAX_PARTS = Math.ceil(REMOTE_DESKTOP_CLIPBOARD_CHARS / (PART_CHARS - 1))
/** Of one `text` input event, which takes 4 KiB: a unit is at most three bytes of UTF-8. */
const TYPED_CHARS = 1_300

export interface RemoteDesktopClipboardPart {
  type: 'clipboard'
  /** Which text it is a part of. The sender counts them up. */
  id: number
  part: number
  parts: number
  text: string
  /** From a viewer whose user pasted: the computer is to paste the text as well. */
  paste?: boolean
}

/** What a clipboard has to give: its text, or why there is none to share. */
export type ClipboardText = { kind: 'text'; text: string } | { kind: 'none' | 'private' | 'long' }

/** This device's own clipboard, as a page that shows another computer's screen may use it. */
export interface RemoteDesktopOwnClipboard {
  read(): Promise<ClipboardText>
  /**
   * Rejects when the clipboard does not get the text. A write that waits for its turn, or for
   * another program, gives up once `signal` is aborted.
   */
  write(text: string, signal?: AbortSignal): Promise<void>
}

/**
 * Writes texts one after another. Of those that wait only the newest is written, and the one being
 * written is told by its signal to stop trying, so that the newest stays on the clipboard.
 */
export function writesNewest(
  write: (text: string, signal: AbortSignal) => Promise<void>,
): (text: string) => Promise<void> {
  let newest = new AbortController()
  let last: Promise<void> | null = null
  const writeAfter = async (
    before: Promise<void> | null,
    text: string,
    signal: AbortSignal,
  ): Promise<void> => {
    // Without a wait when there is none: a browser asks for the user's click just before.
    if (before) await before.catch(() => {})
    if (signal.aborted) return
    try {
      await write(text, signal)
    } catch (error) {
      if (!signal.aborted) throw error
    }
  }
  return async (text) => {
    newest.abort()
    newest = new AbortController()
    const writing = writeAfter(last, text, newest.signal)
    last = writing
    try {
      await writing
    } finally {
      if (last === writing) last = null
    }
  }
}

/**
 * The writes of a page that asks another process to do them, which no signal reaches. It stops
 * waiting instead, and the next write it asks for ends the one before it there.
 */
export function writesElsewhere(
  write: (text: string) => Promise<void>,
): (text: string, signal?: AbortSignal) => Promise<void> {
  return (text, signal) =>
    new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('A newer text came')), {
        once: true,
      })
      write(text).then(resolve, reject)
    })
}

/** Cuts text to pieces of `size` units at most, never inside a surrogate pair. */
function piecesOf(text: string, size: number): string[] {
  const pieces: string[] = []
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + size, text.length)
    const last = text.charCodeAt(end - 1)
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1
    pieces.push(text.slice(at, end))
    at = end
  }
  return pieces
}

export function clipboardParts(
  id: number,
  text: string,
  paste = false,
): RemoteDesktopClipboardPart[] {
  const pieces = piecesOf(text, PART_CHARS)
  return pieces.map((piece, part) => ({
    type: 'clipboard',
    id,
    part,
    parts: pieces.length,
    text: piece,
    ...(paste ? { paste } : {}),
  }))
}

/** The input that types text out, for a computer whose clipboard is not to hold it. */
export function typedText(text: string): RemoteDesktopInputEvent[] {
  return piecesOf(text, TYPED_CHARS).map((piece) => ({ kind: 'text', text: piece }))
}

const isCount = (value: unknown, below: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < below

/** Checks a part that came over the lane; null for anything else. */
export function parseClipboardPart(
  value: Readonly<Record<string, unknown>>,
): RemoteDesktopClipboardPart | null {
  const { id, part, parts, text, paste } = value
  if (!isCount(id, Number.MAX_SAFE_INTEGER)) return null
  if (!isCount(parts, MAX_PARTS + 1) || !isCount(part, parts)) return null
  if (typeof text !== 'string' || text.length === 0 || text.length > PART_CHARS) return null
  return { type: 'clipboard', id, part, parts, text, ...(paste === true ? { paste } : {}) }
}

/** Puts parts back together. They come in order, and a new text ends one that is not complete. */
export class ClipboardAssembler {
  private id = -1
  private pieces: string[] = []

  push(part: RemoteDesktopClipboardPart): string | null {
    if (part.part === 0) {
      this.id = part.id
      this.pieces = []
    }
    if (part.id !== this.id || part.part !== this.pieces.length) return null
    this.pieces.push(part.text)
    if (this.pieces.length < part.parts) return null
    const text = this.pieces.join('')
    this.id = -1
    this.pieces = []
    return text.length <= REMOTE_DESKTOP_CLIPBOARD_CHARS ? text : null
  }
}

/** Whether something may be copied by it: a shortcut, a click on a button or in a menu, Enter. */
export function mayCopy(event: RemoteDesktopInputEvent): boolean {
  if (event.kind === 'mouseButton') return event.action !== 'down'
  if (event.kind !== 'key' || event.action === 'up') return false
  if (event.code === 'Enter' || event.code === 'NumpadEnter') return true
  // Not asked for its modifier, which may have come as a key of its own.
  return event.code === 'KeyC' || event.code === 'KeyX' || event.code === 'Insert'
}
