import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import type { ArtifactKind } from './model'

/**
 * The modes each kind offers, in the order its mode menu lists them. A document is commented on by
 * selecting text in either mode, so it has no Comment mode; live content needs one, where a click
 * must mean one thing.
 */
export const KIND_MODES: Readonly<Record<ArtifactKind, readonly ViewerMode[]>> = {
  document: ['edit', 'view'],
  canvas: ['view', 'comment', 'edit'],
  web: ['view', 'comment', 'edit'],
  slides: ['view', 'comment', 'edit'],
  sheet: ['view', 'comment', 'edit'],
  // Changed through an agent until it can be drawn by hand.
  diagram: ['view', 'comment'],
}

export function modesOf(kind: ArtifactKind | null): readonly ViewerMode[] {
  return kind ? KIND_MODES[kind] : KIND_MODES.canvas
}

/** The mode a kind shows for `mode`: one it lacks reads as View. */
export function shownMode(kind: ArtifactKind | null, mode: ViewerMode): ViewerMode {
  return modesOf(kind).includes(mode) ? mode : 'view'
}
