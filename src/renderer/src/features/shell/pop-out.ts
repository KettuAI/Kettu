import { EXTERNAL_BROWSER_TAB_ID } from '@shared/browser'
import type { ScreenPoint, TabWindowKind } from '@shared/tab-window'
import { keepPositionNow } from '@renderer/features/artifacts/positions'
import { guardArtifactLeave } from '@renderer/features/artifacts/unsaved'
import type { TabKind } from '@renderer/stores/surface-tabs'
import { canOpenTabWindows, openTabWindow, tabWindowOf } from '@renderer/stores/tab-windows'
import { isTerminalReadOnly, useTerminalsStore } from '@renderer/stores/terminals'
import { keepDoc, panelSession } from '@renderer/stores/view'

/** The kind of window the tab can move to; null where it stays, as in New session's panel. */
export function popOutKind(panel: string, kind: TabKind, id: string): TabWindowKind | null {
  if (kind !== 'browser' && kind !== 'terminal' && kind !== 'artifact') return null
  if (!canOpenTabWindows() || panelSession(panel) === null) return null
  if (kind === 'browser' && id === EXTERNAL_BROWSER_TAB_ID) return null
  if (kind === 'terminal' && isTerminalReadOnly(id)) return null
  return tabWindowOf(kind, id) === null ? kind : null
}

/** Moves a tab of the panel to a window of its own, which opens where it was dropped if it was. */
export function popOutTab(
  { panel, projectPath }: { panel: string; projectPath: string | null },
  kind: TabWindowKind,
  id: string,
  at?: ScreenPoint,
): void {
  const sessionId = panelSession(panel)
  if (kind === 'terminal') {
    const { byId, active, split } = useTerminalsStore.getState()
    const folder = byId[id]?.projectPath ?? projectPath
    const [left, right] = [active[panel], split[panel]]
    // The two sides of a split go together.
    const pair =
      right && left && (id === left || id === right) ? { id: left, beside: right } : { id }
    openTabWindow({ kind, sessionId, projectPath: folder, ...pair }, at)
  } else if (kind === 'browser') openTabWindow({ kind, id, sessionId, projectPath }, at)
  else {
    keepDoc(panel, `artifact:${id}`)
    popOutArtifact(id, { sessionId, projectPath }, at)
  }
}

/** Moves an artifact to a window of its own, once it has no edits left to save where it shows. */
export function popOutArtifact(
  id: string,
  from: { sessionId: string | null; projectPath: string | null },
  at?: ScreenPoint,
): void {
  guardArtifactLeave(id, () => {
    keepPositionNow(id)
    openTabWindow({ kind: 'artifact', id, ...from }, at)
  })
}
