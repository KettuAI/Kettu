// The window's side of the workbook, as the sheet viewer sees it: the state it drives the viewer
// with, the one-off asks, and the reports the page script passes back.

import { useEffect, useSyncExternalStore } from 'react'
import { RUNTIME_VERSION } from '@shared/artifact-capabilities'
import { COPY_MESSAGE_BYTES } from '@shared/artifact-runtime/page-messages'
import {
  BOOK_FORMATS,
  BOOK_INPUT_CHARS,
  BOOK_REPORT_EVENT,
  bookRange,
  type BookDrive,
  type BookFormat,
  type BookReport,
  type BookState,
} from '@shared/artifact-runtime/workbook-sheet'

export type BookAsk =
  | { do: 'undo' | 'retry' | 'add-sheet' }
  | {
      do: 'input'
      text: string
      cell: string | null
      shown: { sheet: string | null; was: string | null }
    }
  | { do: 'format'; format: BookFormat; color: string | null }
  | { do: 'hit'; seq: number; x: number; y: number }

const COLOR = /^#[0-9a-fA-F]{6}$/

/** Only the window that holds the frame drives it. */
function fromParent(event: MessageEvent): BookDrive | null {
  if (event.source !== window.parent || window.parent === window) return null
  const data = event.data as Partial<BookDrive> | null
  if (!data || typeof data !== 'object' || data.v !== RUNTIME_VERSION) return null
  return data.kind === 'select-book' ||
    data.kind === 'select-book-do' ||
    data.kind === 'select-book-input' ||
    data.kind === 'select-book-format' ||
    data.kind === 'select-book-hit'
    ? (data as BookDrive)
    : null
}

// The window drives the frame once it loads, which can be before the viewer has mounted, so the
// state is kept here from the start.
let latest: BookState | null = null
const changed = new Set<() => void>()
let asked: ((ask: BookAsk) => void) | null = null
window.addEventListener('message', (event) => {
  const drive = fromParent(event)
  if (!drive) return
  switch (drive.kind) {
    case 'select-book':
      latest = drive.state
      for (const notify of changed) notify()
      return
    case 'select-book-do':
      if (drive.do === 'undo' || drive.do === 'retry' || drive.do === 'add-sheet') {
        asked?.({ do: drive.do })
      }
      return
    case 'select-book-input':
      if (typeof drive.text === 'string' && drive.text.length <= BOOK_INPUT_CHARS) {
        // An older window names no cell and means the active one.
        asked?.({
          do: 'input',
          text: drive.text,
          cell: bookRange(drive.cell),
          shown: {
            sheet: typeof drive.sheet === 'string' ? drive.sheet : null,
            was: typeof drive.was === 'string' ? drive.was : null,
          },
        })
      }
      return
    case 'select-book-format':
      if ((BOOK_FORMATS as readonly unknown[]).includes(drive.format)) {
        const color =
          typeof drive.color === 'string' && COLOR.test(drive.color) ? drive.color : null
        asked?.({ do: 'format', format: drive.format, color })
      }
      return
    case 'select-book-hit':
      if (
        Number.isSafeInteger(drive.seq) &&
        drive.seq >= 1 &&
        typeof drive.x === 'number' &&
        Number.isFinite(drive.x) &&
        typeof drive.y === 'number' &&
        Number.isFinite(drive.y)
      ) {
        asked?.({ do: 'hit', seq: drive.seq, x: drive.x, y: drive.y })
      }
  }
})
const subscribe = (notify: () => void): (() => void) => {
  changed.add(notify)
  return () => changed.delete(notify)
}

/** The state the window drives the viewer with; null while nothing drives it, as in a copy. */
export function useDrive(onAsk: (ask: BookAsk) => void): BookState | null {
  useEffect(() => {
    asked = onAsk
    return () => {
      if (asked === onAsk) asked = null
    }
  })
  return useSyncExternalStore(subscribe, () => latest)
}

/** Hands a report to the page script, which sends it to the window. */
export function report(book: BookReport): void {
  window.dispatchEvent(new CustomEvent(BOOK_REPORT_EVENT, { detail: book }))
}

/** The most a copy's report may be, less what the page script wraps it in. */
const COPY_BYTES = COPY_MESSAGE_BYTES - 2_048

/** Hands copied cells to the window to put on the clipboard; false when no window does that. */
export function copyThroughWindow(text: string, html: string): boolean {
  if (!latest?.copies) return false
  const fits = (copy: BookReport) =>
    new TextEncoder().encode(JSON.stringify(copy)).length <= COPY_BYTES
  const whole: BookReport = { t: 'copy', text, html }
  const plain: BookReport = { t: 'copy', text, html: null }
  report(fits(whole) ? whole : fits(plain) ? plain : { t: 'copy', text: null, html: null })
  return true
}
