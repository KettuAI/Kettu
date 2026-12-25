// What the agent host and its clients say about a canvas being worked on.

import type { CanvasDoc, CanvasOp } from './canvas-doc'

/** The note of the version that split an old canvas into the canvas format, which clients name. */
export const CANVAS_SPLIT_NOTE = 'kettu:canvas-split'

/** The starter HTML file written for an empty frame the user added, until an agent draws it. */
export const CANVAS_BLANK_PAGE =
  '<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width">\n</head>\n<body></body>\n</html>\n'

/** SHA-256 hex digest of `CANVAS_BLANK_PAGE`, used to recognize untouched empty frames. */
export const CANVAS_BLANK_PAGE_HASH =
  '3f8bdcbd34597841ed00694bd4f110571c03fa4f09eb615a5dfc7b49f2f8c845'

/**
 * Why the user's changes are not in a version after an attempt to save them, while they stay in the
 * live document: `retrying` when the host keeps trying by itself, `too_large` when the canvas is
 * over its size limit, and `refused` when the latest version cannot take them.
 */
export type CanvasUnsaved = 'retrying' | 'too_large' | 'refused'

/** `artifacts.canvasSave`: what a save of the user's changes came to. */
export interface CanvasSaved {
  /** Whether every change sent before it is in a version. */
  saved: boolean
  /** The latest version, which holds those changes when they are saved. */
  version: number
  /** Why they are not saved; null when they are. */
  unsaved: CanvasUnsaved | null
}

/** `artifacts.canvas`: the live document a client starts from. */
export interface CanvasState {
  /** The latest version. */
  version: number
  /** Counts each change the host applied, for ordering what follows. */
  seq: number
  /** Null for an old canvas, still one `index.html`, or an artifact that is no canvas. */
  doc: CanvasDoc | null
  /** An old canvas: the first change on it splits it into the canvas format. */
  legacy: boolean
  /** Why changes are still not saved, null when none failed; not said by an older host. */
  unsaved?: CanvasUnsaved | null
}

/**
 * `artifacts.canvas` event: operations a client sent, in the order the host applied them, which
 * the client that sent them knows by `client` and `clientSeq`; or the whole document again after
 * a version from elsewhere; or `unsaved` alone, when saving starts to fail or works again.
 */
export interface CanvasEvent {
  id: string
  seq: number
  ops?: CanvasOp[]
  client?: string
  clientSeq?: number
  doc?: CanvasDoc
  version?: number
  unsaved?: CanvasUnsaved | null
  /** Highest canvas `seq` included in the host's completed save of user edits. */
  savedSeq?: number
  /** Version written for `savedSeq`, or `null` when pending ops cancelled back to base. */
  savedVersion?: number | null
}
