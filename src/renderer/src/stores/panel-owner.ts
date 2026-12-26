// Which project what a side panel shows was started from.

import { allPanes, type Layout } from '@renderer/features/split/layout'
import { useSessionsStore } from './sessions'
import { newSessionPanelPath, useViewStore } from './view'

/** The project a New session panel's folder was chosen in, when it is an extra folder of it. */
function newPanelProjectOwner(panel: string, layout: Layout): string | undefined {
  const folder = newSessionPanelPath(panel)
  if (folder === null) return undefined
  for (const { view } of allPanes(layout)) {
    if (view.kind === 'new' && view.projectPath === folder) return view.projectOwner
  }
  return undefined
}

/**
 * The project the session or New session of a side panel was started from, when it works in an
 * extra folder of it: other projects may have that folder too.
 */
export function panelProjectOwner(panel: string): string | undefined {
  return (
    useSessionsStore.getState().byId[panel]?.projectOwner ??
    newPanelProjectOwner(panel, useViewStore.getState().layout)
  )
}

/** `panelProjectOwner` for a component. */
export function usePanelProjectOwner(panel: string | null): string | undefined {
  const ofSession = useSessionsStore((s) => (panel ? s.byId[panel]?.projectOwner : undefined))
  const ofNew = useViewStore((s) => (panel ? newPanelProjectOwner(panel, s.layout) : undefined))
  return ofSession ?? ofNew
}
