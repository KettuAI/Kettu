import { useCallback } from 'react'
import type { ArtifactLocation } from '@shared/artifact-links'
import { toast } from '@renderer/components/ui/toast'
import { artifactHost, learnArtifactHost } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { setViewerState } from '@renderer/stores/artifact-viewer'
import { landArtifact } from '@renderer/stores/artifact-walk'
import { artifactStanding, useArtifactsStore } from '@renderer/stores/artifacts'
import { MAIN_ARTIFACT_PANEL, openArtifact, openArtifactTab } from '@renderer/stores/view'
import { landingPlace } from './change-walk'
import { readPlaceOutline } from './place-outline'

/** Opens a diagram embedded in the artifact `id`, beside it in the panel `panel` when it has one. */
export function useOpenDiagram(
  id: string,
  panel: string | null,
): (diagramId: string, page?: string) => void {
  return useCallback(
    (diagramId: string, page?: string) => {
      const hostId = artifactHost(id)
      if (hostId !== null) learnArtifactHost(diagramId, hostId)
      if (panel) {
        openArtifactTab(panel, diagramId, { fromPanel: true })
        if (page) setViewerState(diagramId, { page })
      } else {
        openArtifact(diagramId, page ? { page } : undefined)
      }
    },
    [id, panel],
  )
}

/** Opens a `kettu://artifact/...` link from inside artifact `id` and lands on its place. */
export function useOpenArtifactLink(
  id: string,
  panel: string | null,
): (location: ArtifactLocation) => void {
  return useCallback(
    ({ artifactId, place }: ArtifactLocation) => {
      const state = useArtifactsStore.getState()
      const standing = artifactStanding(state, artifactId)
      if (standing === 'hidden' || standing === 'erased') {
        toast(i18n.t('artifacts:link.erased'), undefined, { tone: 'warning' })
        return
      }
      const hostId = artifactHost(id)
      if (hostId !== null) learnArtifactHost(artifactId, hostId)
      const summary =
        state.list?.find((a) => a.id === artifactId) ??
        state.deleted?.find((a) => a.id === artifactId) ??
        null
      const targetPanel = panel ?? MAIN_ARTIFACT_PANEL
      if (panel) openArtifactTab(panel, artifactId, { preview: true, fromPanel: true })
      else openArtifact(artifactId)
      if (place?.kind !== 'slide' || place.slug === null || !summary) {
        landArtifact(targetPanel, artifactId, 'link', { place })
        return
      }
      void readPlaceOutline(artifactId, summary.version, 'slides').then((read) =>
        landArtifact(targetPanel, artifactId, 'link', { place: landingPlace(place, read) }),
      )
    },
    [id, panel],
  )
}
