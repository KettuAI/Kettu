import type { TabWindowTarget } from '@shared/tab-window'
import { PartBoundary } from '@renderer/components/part-boundary'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { ArtifactViewer } from '@renderer/features/shell/parts'
import { TopBar } from '@renderer/features/shell/top-bar'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { useWindowName } from './window-items'

/** An artifact in a window of its own: the viewer as in the main area, whose bar is the title row. */
export function ArtifactTabWindow({ id, sessionId }: TabWindowTarget) {
  const title = useArtifactsStore((s) => s.list?.find((artifact) => artifact.id === id)?.title)
  useWindowName(title ?? '')
  return (
    <LinkSessionContext value={sessionId}>
      <PartBoundary fallback={<TopBar>{null}</TopBar>}>
        <ArtifactViewer where="main" id={id} />
      </PartBoundary>
    </LinkSessionContext>
  )
}
