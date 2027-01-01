import { useTranslation } from 'react-i18next'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { ArtifactsListPane, RequestsPane, SwarmPane } from '@renderer/features/shell/parts'
import { SURFACE_ICON } from '@renderer/features/shell/surface-icons'
import { useTabThread } from './use-tab-thread'
import { PaneWindow } from './pane-window'
import type { SessionTab } from './terminal-tab'
import { SWARM_NARROW, useNarrowerThan } from './title-room'
import { useWindowName } from './window-items'
import { SessionLink, TabName } from './window-menu'

type PlainKind = 'requests' | 'swarm' | 'artifacts'

/** The window of a pane without tools of its own: what it is and its session, over the pane. */
export function PlainTabWindow(tab: SessionTab & { kind: PlainKind }) {
  const { kind } = tab
  const { t } = useTranslation('shell')
  const name = t(`surfaces.list.${kind}`)
  useTabThread(tab.sessionId)
  useWindowName(name)
  return (
    <PaneWindow
      pane={kind}
      tab={tab}
      lead={
        <>
          <TabName icon={<PaneIcon icon={SURFACE_ICON[kind]} size={16} />} name={name} />
          <SessionLink />
        </>
      }
    >
      <PlainPane {...tab} />
    </PaneWindow>
  )
}

function PlainPane({ kind, sessionId, projectPath }: SessionTab & { kind: PlainKind }) {
  const narrow = useNarrowerThan(SWARM_NARROW)
  switch (kind) {
    case 'requests':
      return <RequestsPane panel={sessionId} />
    case 'swarm':
      return <SwarmPane panel={sessionId} maximized={!narrow} />
    case 'artifacts':
      return <ArtifactsListPane panel={sessionId} projectPath={projectPath} />
  }
}
