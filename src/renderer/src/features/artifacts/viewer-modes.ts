import type { ViewerMode } from '@renderer/stores/artifact-viewer'

/** What every kind of artifact lets the user do with it, in the order of the bar and of V, C, E. */
export const VIEWER_MODES: readonly ViewerMode[] = ['view', 'comment', 'edit']
