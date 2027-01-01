import { nameOf } from '@renderer/features/files/paths'
import { DocPane } from '@renderer/features/shell/parts'
import { PaneWindow } from './pane-window'
import type { SessionTab } from './terminal-tab'
import { useWindowName } from './window-items'

/** What changed in one file, in a window of its own. */
export function DiffTabWindow(tab: SessionTab) {
  const { sessionId, projectPath, diff } = tab
  useWindowName(diff ? nameOf(diff.path) : '')
  return (
    <PaneWindow pane="diff" tab={tab}>
      <DocPane projectPath={projectPath ?? ''} panel={sessionId} />
    </PaneWindow>
  )
}
