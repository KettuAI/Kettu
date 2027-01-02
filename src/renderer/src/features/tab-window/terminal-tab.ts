import type { TabWindowTarget } from '@shared/tab-window'
import { useTabWindows } from '@renderer/stores/tab-windows'
import {
  createTerminal,
  loadTerminals,
  toggleSplit,
  useTerminalsStore,
} from '@renderer/stores/terminals'

// Which terminal a terminal's window is for. It goes along with what becomes of the one it opened
// with: a new shell in its place, a split, and the end.

export type SessionTab = TabWindowTarget & { sessionId: string }

function shown(panel: string): { id: string | null; beside: string | null } {
  const { active, split } = useTerminalsStore.getState()
  return { id: active[panel] ?? null, beside: split[panel] ?? null }
}

/**
 * Lists the session's terminals and shows the window's. The ones a restart of the app ended start
 * again as new shells in the same folder. False when the computer they run on does not answer.
 */
export async function openOwnTerminals({
  id,
  beside,
  sessionId: panel,
  projectPath,
}: SessionTab): Promise<boolean> {
  const folder = projectPath ?? ''
  useTerminalsStore.setState((s) => ({
    active: { ...s.active, [panel]: id },
    split: { ...s.split, [panel]: beside ?? null },
    focusing: id,
  }))
  if (!(await loadTerminals(folder, panel))) return false
  const { byId } = useTerminalsStore.getState()
  if (beside !== undefined && !byId[beside]) {
    useTerminalsStore.setState((s) => ({ split: { ...s.split, [panel]: null } }))
  }
  if (byId[id]) return true
  if (!(await createTerminal(folder, panel))) return false
  if (beside !== undefined && !byId[beside]) await toggleSplit(folder, panel)
  return true
}

/**
 * Tells the other windows which terminals this one shows as that changes, and closes it with the
 * last of them. Returns what ends it.
 */
export function followOwnTerminals(panel: string): () => void {
  const follow = (): void => {
    const { own } = useTabWindows.getState()
    const { id, beside } = shown(panel)
    if (!own) return
    if (id === null) return window.close()
    if (id === own.id && beside === (own.beside ?? null)) return
    useTabWindows.setState({
      own: {
        kind: own.kind,
        id,
        sessionId: own.sessionId,
        projectPath: own.projectPath,
        ...(beside !== null && { beside }),
      },
    })
    if (id !== own.id) window.kettu.tabWindows?.renewed(id)
    window.kettu.tabWindows?.split(beside)
  }
  follow()
  return useTerminalsStore.subscribe(follow)
}
