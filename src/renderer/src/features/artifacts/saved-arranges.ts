// How the Artifacts page and its folders are arranged, as the last run saved it, and how the
// window's history tells the page's views apart.

import { ARRANGEMENTS, type ArtifactArrange } from './model'

export interface SavedArtifactsDisplay {
  arrange?: string
  folders?: unknown
  /** An earlier run's grouping and sort. */
  group?: string
  sort?: string
}

export interface ArtifactsArranges {
  arrange: ArtifactArrange
  /** Each folder that differs, by the id it has on a host. */
  folders: Record<string, ArtifactArrange>
}

const isArrange = (value: unknown): value is ArtifactArrange =>
  ARRANGEMENTS.includes(value as ArtifactArrange)

/** The arrangements saved, or the one an earlier run's grouping and sort come closest to. */
export function savedArranges(saved: SavedArtifactsDisplay | undefined): ArtifactsArranges {
  const { arrange, folders, group, sort } = saved ?? {}
  return {
    arrange: isArrange(arrange)
      ? arrange
      : group === 'project-session'
        ? 'project'
        : sort === 'name'
          ? 'name'
          : 'recent',
    folders:
      typeof folders === 'object' && folders !== null && !Array.isArray(folders)
        ? Object.fromEntries(
            Object.entries(folders).filter((entry): entry is [string, ArtifactArrange] =>
              isArrange(entry[1]),
            ),
          )
        : {},
  }
}

/** The page itself, its Recently deleted view or one of its folders, as one step of the history. */
export function artifactsViewKey(view: { deleted?: true; folder?: string }): string {
  if (view.folder) return `artifacts:folder:${view.folder}`
  return view.deleted ? 'artifacts:deleted' : 'artifacts'
}
