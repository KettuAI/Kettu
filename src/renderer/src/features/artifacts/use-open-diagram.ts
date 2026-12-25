import { useCallback } from 'react'
import { artifactHost, learnArtifactHost } from '@renderer/lib/host'
import { setViewerState } from '@renderer/stores/artifact-viewer'
import { openArtifact, openArtifactTab } from '@renderer/stores/view'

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
