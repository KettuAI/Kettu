// Edits a viewer holds that are in no version yet: what a document's, a deck's, a sheet's, an
// element's or a frame's settings' editor saves by itself about a second after the last change.
// Each window says so to the artifact's host, which asks it to save before the latest version is
// taken, in whichever window or on whichever device it is.

import type { CanvasUnsaved } from './artifact-canvas'

/**
 * What a window says of its edits: some wait to be saved, none do, or some waited as the window
 * went away, so whether they were saved is not known.
 */
export const EDITS_STATES = ['pending', 'saved', 'left'] as const
export type EditsState = (typeof EDITS_STATES)[number]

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
