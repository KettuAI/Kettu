// Pure switcher menu entry builder and main-bar back-button policy for the Artifact viewer.

import type { ArtifactSummary } from './artifacts'

/** How many recent artifacts in the same project the title switcher menu lists. */
export const SWITCHER_MAX_SHOWN = 8

/** Viewer placement: standalone in the main area or embedded inside a session side panel. */
export type ArtifactViewerPlace = 'main' | 'panel'

/** Kinds supported by the Artifact switcher's create action. */
export type SwitcherArtifactKind = 'document' | 'slides' | 'sheet' | 'diagram' | 'web' | 'canvas'

/** A structured entry in the Artifact viewer's title switcher menu. */
export type ArtifactSwitcherEntry<T extends Pick<ArtifactSummary, 'id'> = ArtifactSummary> =
  | { kind: 'artifact'; artifact: T; current: boolean }
  | { kind: 'ask'; artifactKind: SwitcherArtifactKind; divider: boolean }
  | { kind: 'all'; divider: boolean }

/** Whether the Artifact viewer bar shows the Back to Artifacts button (main view only). */
export function shouldShowViewerBackButton(where: ArtifactViewerPlace): boolean {
  return where === 'main'
}

/**
 * Builds the title switcher menu entries: up to `limit` recent artifacts in the project (always
 * keeping `own` visible even when older than the latest `limit`), followed by the create action
 * for `currentKind` and the "All Artifacts" navigation entry.
 */
export function buildArtifactSwitcherEntries<T extends Pick<ArtifactSummary, 'id'>>({
  currentId,
  currentKind,
  latest,
  own,
  limit = SWITCHER_MAX_SHOWN,
}: {
  currentId: string
  currentKind: SwitcherArtifactKind
  latest: readonly T[]
  own?: T
  limit?: number
}): ArtifactSwitcherEntry<T>[] {
  const safeLimit = Math.max(1, Math.floor(limit))
  const capped = latest.slice(0, safeLimit)
  const rows =
    own && !capped.some((item) => item.id === own.id)
      ? [own, ...capped.slice(0, safeLimit - 1)]
      : capped

  return [
    ...rows.map((artifact) => ({
      kind: 'artifact' as const,
      artifact,
      current: artifact.id === currentId,
    })),
    {
      kind: 'ask',
      artifactKind: currentKind,
      divider: rows.length > 0,
    },
    {
      kind: 'all',
      divider: true,
    },
  ]
}
