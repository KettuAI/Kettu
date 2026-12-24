import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import type { ArtifactKind } from './model'

/** What the user can do with an artifact, in the order of the bar and of V, C and E. */
const VIEWER_MODES: readonly ViewerMode[] = ['view', 'comment', 'edit']

export function modesOf(kind: ArtifactKind | null): readonly ViewerMode[] {
  void kind
  return VIEWER_MODES
}
