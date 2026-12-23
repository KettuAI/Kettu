import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import type { ArtifactKind } from './model'

/** What the user can do with an artifact, in the order of the bar and of V, C and E. */
const VIEWER_MODES: readonly ViewerMode[] = ['view', 'comment', 'edit']
/** A diagram is changed through an agent until it can be drawn by hand. */
const DIAGRAM_MODES: readonly ViewerMode[] = ['view', 'comment']

export function modesOf(kind: ArtifactKind | null): readonly ViewerMode[] {
  return kind === 'diagram' ? DIAGRAM_MODES : VIEWER_MODES
}
