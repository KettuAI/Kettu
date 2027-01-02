// Going into a folder of the Artifacts page, and how the page and each folder are arranged.

import type { ArtifactArrange } from '@renderer/features/artifacts/model'
import { clearArtifactsFilters } from '@renderer/stores/artifacts'
import { useViewStore, type MainView } from '@renderer/stores/view'

/** How the page lays its cards out, or one of its folders does, by the ids of the folder's parts. */
export function setArtifactsArrange(
  folder: readonly string[] | null,
  arrange: ArtifactArrange,
): void {
  useViewStore.setState(({ artifactsView }) => ({
    artifactsView: folder
      ? {
          ...artifactsView,
          folders: {
            ...artifactsView.folders,
            ...Object.fromEntries(folder.map((id) => [id, arrange])),
          },
        }
      : { ...artifactsView, arrange },
  }))
}

/** Opens a folder of the Artifacts page. */
export function openArtifactsFolder(folder: string): void {
  const next = { kind: 'artifacts', folder } as const
  useViewStore.setState({ main: next, lastArtifactsView: next })
}

/** Where on the Artifacts page the main area is, or was before a viewer: a folder's id, or ''. */
function artifactsPlace(view: MainView): string | null {
  const page = view.kind === 'artifact' ? view.back : view
  return page.kind === 'artifacts' ? (page.folder ?? '') : null
}

// A search or filter is of the place it was made in: another folder starts without it.
useViewStore.subscribe(({ main }, { main: before }) => {
  if (main === before) return
  const place = artifactsPlace(main)
  const was = artifactsPlace(before)
  if (place !== null && was !== null && place !== was) clearArtifactsFilters()
})
