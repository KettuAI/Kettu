import { EXTERNAL_BROWSER_TAB_ID } from '@shared/browser'
import {
  TAB_WINDOW_KINDS,
  tabWindowId,
  tabWindowKey,
  type ScreenPoint,
  type TabWindowKind,
} from '@shared/tab-window'
import { popOutFiles } from '@renderer/app/files-window'
import { keepPositionNow } from '@renderer/features/artifacts/positions'
import { guardArtifactLeave } from '@renderer/features/artifacts/unsaved'
import { flushDraft } from '@renderer/features/session/composer/drafts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { sideWindowOf } from '@renderer/stores/sides'
import { surfaceKey, type TabKind } from '@renderer/stores/surface-tabs'
import { canOpenTabWindows, isAwayTab, openTabWindow } from '@renderer/stores/tab-windows'
import { isTerminalReadOnly, useTerminalsStore } from '@renderer/stores/terminals'
import { docKey, keepDoc, panelSession, useViewStore } from '@renderer/stores/view'

/** The kinds that a Bot's chat has on its page, which shows what they lead to by itself. */
const ON_BOT_PAGE: ReadonlySet<TabWindowKind> = new Set(['browser', 'terminal', 'artifact'])
const IN_PROJECT: ReadonlySet<TabWindowKind> = new Set(['files', 'diff', 'git'])

/** The kind of window the tab can move to; null where it stays, as in New session's panel. */
export function popOutKind(
  { panel, projectPath }: { panel: string; projectPath: string | null },
  tab: TabKind,
  id: string,
): TabWindowKind | null {
  const kind = TAB_WINDOW_KINDS.find((other) => other === tab)
  const sessionId = panelSession(panel)
  if (!kind || !canOpenTabWindows() || sessionId === null) return null
  if (kind === 'browser' && id === EXTERNAL_BROWSER_TAB_ID) return null
  if (kind === 'terminal' && isTerminalReadOnly(id)) return null
  // The notice that an agent answers no side chats is a tab without one.
  if (kind === 'side' && id === '') return null
  if (IN_PROJECT.has(kind) && projectPath === null) return null
  const session = useSessionsStore.getState().byId[sessionId]
  if (!ON_BOT_PAGE.has(kind) && (!session || session.origin === 'bot_main')) return null
  return isAwayTab(panel, surfaceKey(kind, id)) ? null : kind
}

const isFloating = (sessionId: string, sideId: string): boolean =>
  sideWindowOf(sessionId).floats.includes(sideId)

/** Moves a tab of the panel to a window of its own, which opens where it was dropped if it was. */
export function popOutTab(
  { panel, projectPath }: { panel: string; projectPath: string | null },
  kind: TabWindowKind,
  id: string,
  at?: ScreenPoint,
): void {
  const sessionId = panelSession(panel)
  if (sessionId === null) return
  const target = { kind, id: tabWindowId(kind, sessionId, id), sessionId, projectPath }
  switch (kind) {
    case 'terminal': {
      const { byId, active, split } = useTerminalsStore.getState()
      const [left, right] = [active[panel], split[panel]]
      // The two sides of a split go together.
      const pair =
        right && left && (id === left || id === right) ? { id: left, beside: right } : { id }
      openTabWindow({ ...target, projectPath: byId[id]?.projectPath ?? projectPath, ...pair }, at)
      return
    }
    case 'artifact':
      keepDoc(panel, `artifact:${id}`)
      popOutArtifact(id, { sessionId, projectPath }, at)
      return
    case 'files':
      void popOutFiles({ sessionId, projectPath }, at)
      return
    case 'diff': {
      const key = tabWindowKey({ kind, id })
      const doc = useViewStore.getState().sideDocs[panel]?.find((tab) => docKey(tab) === key)
      if (doc?.kind !== 'diff') return
      keepDoc(panel, key)
      openTabWindow({ ...target, diff: doc }, at)
      return
    }
    case 'side':
      // What is written in it and not sent goes along.
      flushDraft(id)
      openTabWindow({ ...target, ...(isFloating(sessionId, id) && { floated: true }) }, at)
      return
    default:
      openTabWindow(target, at)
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
