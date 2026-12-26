// Edits a viewer holds that are in no version yet: what a document's, a deck's, a sheet's, an
// element's or a frame's settings' editor saves by itself about a second after the last change.
// Each window says so to the artifact's host, which asks it to save before the latest version is
// taken, in whichever window or on whichever device it is.

import type { CanvasSaved, CanvasState, CanvasUnsaved } from './artifact-canvas'
import type { ParamValue } from './artifact-params'
import type { PreviewStyle } from './artifact-runtime/page-messages'
import type { CanvasOp } from './canvas-doc'

/**
 * What a window says of its edits: some wait to be saved, none do, or some waited as the window
 * went away, so whether they were saved is not known.
 */
export const EDITS_STATES = ['pending', 'saved', 'left'] as const
export type EditsState = (typeof EDITS_STATES)[number]

/** Whether `value` can be the id a window gives itself, as it tells of its edits and saves them. */
export function isEditsClient(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(value)
}

/** How long the host waits for the windows it asked to save. */
export const EDITS_WAIT_MS = 5_000
/** How long a window gives its own editors, so its answer reaches a waiting host in time. */
export const EDITS_SAVE_MS = 4_000

/** Why the edits in a viewer are not saved: a save failed, or the viewer did not say. */
export type EditsUnsaved = 'failed' | 'no_answer'

/** `artifacts.saveFirst`: the latest version, and why it is without edits of the user's. */
export interface SavedFirst {
  version: number
  /** Null when the version holds every edit made before the call. */
  unsaved: EditsUnsaved | CanvasUnsaved | null
}

/** The host's methods about changes that are in no version yet, part of `HostContract`. */
export interface ArtifactEditsContract {
  // The live canvas document a client works on: the latest version's, with the operations clients
  // sent since that are not yet in a version.
  'artifacts.canvas': { params: { id: string }; result: CanvasState }
  // The user's operations on a canvas, applied in the order they arrive, the last one winning per
  // property; every port showing the artifact gets them as an `artifacts.canvas` event, the sender
  // knowing its own by `client` and `clientSeq`, and they become a version once the canvas has been
  // quiet a while. An old canvas is split into the canvas format first.
  'artifacts.canvasOps': {
    params: { id: string; ops: CanvasOp[]; client: string; clientSeq: number }
    result: { seq: number }
  }
  // Saves the user's operations on a canvas as a version now, as Retry does after a save failed and
  // an export does first; `saved` is false while some still are not in a version.
  'artifacts.canvasSave': { params: { id: string }; result: CanvasSaved }
  // What a window says of the edits its viewers hold and have not saved yet. `client` is the
  // window's own id, as windows share a connection; `ask` names the `artifacts.saveEdits` answered.
  'artifacts.edits': {
    params: { id: string; client: string; state: EditsState; ask?: number }
    result: void
  }
  // Saves every change of the user's that is in no version yet, wherever its viewer is open, before
  // the latest version, which it gives, leaves Kettu.
  'artifacts.saveFirst': { params: { id: string }; result: SavedFirst }
  // Converts an old canvas, still one `index.html`, into the canvas format as a new version;
  // `from` is the version converted, null when it already was a canvas document.
  'artifacts.canvasConvert': {
    params: { id: string }
    result: { version: number; from: number | null }
  }
  // New values for the parameters a page declares, written into its file as the user's version;
  // `conflict` when the file changed since `baseVersion`.
  'artifacts.setParams': {
    params: {
      id: string
      baseVersion: number
      path: string
      values: Record<string, ParamValue>
      /** The window that saves, as `artifacts.edits` names it. */
      client?: string
    }
    result: { version: number }
  }
  // The user's direct edit of a diagram (`diagram.json`) as a new version; merges cleanly at the
  // page, node and edge level when another version landed since `baseVersion`, while refusing edits
  // to any node held by an agent's running turn.
  'artifacts.writeDiagram': {
    params: {
      id: string
      baseVersion: number
      text: string
      /** The window that saves, as `artifacts.edits` names it. */
      client?: string
    }
    result: { version: number; merged: boolean; text: string }
  }
  // The user's direct edit of one element as a new version; `conflict` when the file changed since
  // `baseVersion`. `style` sets properties of its start tag's style; `text` replaces the text of an
  // element that holds text alone.
  'artifacts.editElement': {
    params: {
      id: string
      baseVersion: number
      path: string
      offset: number
      style: PreviewStyle | null
      text: string | null
      /** The window that saves, as `artifacts.edits` names it. */
      client?: string
    }
    result: { version: number }
  }
}
