import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { SURFACE_ICON } from '@renderer/features/shell/surface-icons'
import { PaneWindow } from './pane-window'
import type { SessionTab } from './terminal-tab'
import { useTabThread } from './use-tab-thread'
import { useWindowName } from './window-items'
import { SessionLink, TabName } from './window-menu'

const BoardWindowPane = lazyPart(() =>
  import('@renderer/features/board/board-pane').then((module) => ({
    default: module.BoardWindowPane,
  })),
)

/** A session's board in a window of its own. */
export function BoardTabWindow(tab: SessionTab) {
  const { sessionId, projectPath } = tab
  const { t } = useTranslation('shell')
  const name = t('headerTools.board')
  useTabThread(sessionId)
  useWindowName(name)
  return (
    <PaneWindow
      pane="board"
      tab={tab}
      lead={
        <>
          <TabName icon={<PaneIcon icon={SURFACE_ICON.board} size={15} />} name={name} />
          <SessionLink />
        </>
      }
    >
      <BoardWindowPane sessionId={sessionId} projectPath={projectPath} />
    </PaneWindow>
  )
}
