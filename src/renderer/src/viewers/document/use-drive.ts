// The window's side of the document sheet, as the viewer sees it: the state it drives the viewer
// with, the one-off asks, and the reports the page script passes back to it.

import { useEffect, useSyncExternalStore } from 'react'
import { RUNTIME_VERSION } from '@shared/artifact-capabilities'
import { MESSAGE_BYTES } from '@shared/artifact-runtime/page-messages'
import type { EmbeddedDiagramSnapshots } from '@shared/diagram-embed'
import {
  DOC_REPORT_EVENT,
  isCopyId,
  isDocAsk,
  type DocAsk,
  type DocDrive,
  type DocReport,
  type DocState,
} from '@shared/artifact-runtime/document-sheet'

type DocOrDiagramsDrive =
  | DocDrive
  | { v: typeof RUNTIME_VERSION; kind: 'select-diagrams'; diagrams: EmbeddedDiagramSnapshots }

/** Only the window that holds the frame drives it. */
function fromParent(event: MessageEvent): DocOrDiagramsDrive | null {
  if (event.source !== window.parent || window.parent === window) return null
  const data = event.data as Partial<DocOrDiagramsDrive> | null
  if (!data || typeof data !== 'object' || data.v !== RUNTIME_VERSION) return null
  if (data.kind === 'select-doc') return data as DocDrive
  if (
    data.kind === 'select-diagrams' &&
    typeof data.diagrams === 'object' &&
    data.diagrams !== null &&
    !Array.isArray(data.diagrams)
  ) {
    return data as DocOrDiagramsDrive
  }
  if (data.kind === 'select-doc-view') {
    return Number.isFinite(data.top) && Number.isFinite(data.height) ? (data as DocDrive) : null
  }
  if (data.kind === 'select-doc-copied') {
    return isCopyId(data.id) && typeof data.ok === 'boolean' ? (data as DocDrive) : null
  }
  return data.kind === 'select-doc-do' && isDocAsk(data.do) ? (data as DocDrive) : null
}

export interface DocView {
  top: number
  height: number
}

// The window drives the frame once it loads, which can be before the viewer has mounted, so the
// state is kept here from the start.
let latest: DocState | null = null
let latestDiagrams: EmbeddedDiagramSnapshots = {}
const changed = new Set<() => void>()
let asked: ((ask: DocAsk) => void) | null = null
let shown: DocView | null = null
const copies = new Map<number, (ok: boolean) => void>()
let copyId = 0
window.addEventListener('message', (event) => {
  const drive = fromParent(event)
  if (!drive) return
  if (drive.kind === 'select-doc-copied') {
    copies.get(drive.id)?.(drive.ok)
    copies.delete(drive.id)
  } else if (drive.kind === 'select-doc') {
    latest = drive.state
    for (const notify of changed) notify()
  } else if (drive.kind === 'select-diagrams') {
    latestDiagrams = drive.diagrams
    for (const notify of changed) notify()
  } else if (drive.kind === 'select-doc-view') {
    shown = { top: drive.top, height: drive.height }
    for (const notify of changed) notify()
  } else asked?.(drive.do)
})
const subscribe = (notify: () => void): (() => void) => {
  changed.add(notify)
  return () => changed.delete(notify)
}

/** The state the window drives the viewer with; null while nothing drives it, as in a copy. */
export function useDrive(onAsk: (ask: DocAsk) => void): DocState | null {
  useEffect(() => {
    asked = onAsk
    return () => {
      if (asked === onAsk) asked = null
    }
  })
  return useSyncExternalStore(subscribe, () => latest)
}

/** Embedded diagram snapshots pushed by the host window. */
export function useDiagrams(): EmbeddedDiagramSnapshots {
  return useSyncExternalStore(subscribe, () => latestDiagrams)
}

/** The part of the frame the window shows, when the window scrolls the sheet; else null. */
export function useDocView(): DocView | null {
  return useSyncExternalStore(subscribe, () => shown)
}

/** Hands a report to the page script, which sends it to the window. */
export function report(doc: DocReport): void {
  window.dispatchEvent(new CustomEvent(DOC_REPORT_EVENT, { detail: doc }))
}

/** How long the viewer waits for the window to say a copy reached the clipboard. */
const COPY_WAIT_MS = 5000
/** What a copy may take of a message, leaving room for the message around it. */
const COPY_BYTES = MESSAGE_BYTES - 2_048

/**
 * Puts code on the clipboard through the window, since the frame may not write it: resolves once
 * the window did, rejects when it could not or never answered. Undriven, the page writes it itself.
 */
export function copyThroughWindow(text: string): Promise<void> {
  if (!latest) return navigator.clipboard.writeText(text)
  const doc = { t: 'copy', id: ++copyId, text } as const satisfies DocReport
  if (new TextEncoder().encode(JSON.stringify(doc)).length > COPY_BYTES) {
    return Promise.reject(new Error('The code is too long to copy from the frame.'))
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      copies.delete(doc.id)
      reject(new Error('The window did not answer the copy.'))
    }, COPY_WAIT_MS)
    copies.set(doc.id, (ok) => {
      clearTimeout(timer)
      if (ok) resolve()
      else reject(new Error('The window could not write the clipboard.'))
    })
    report(doc)
  })
}
