import type { ArtifactSummary } from '@shared/artifacts'
import { ownTab } from '@renderer/lib/window-role'
import { canOpenTabWindows } from '@renderer/stores/tab-windows'
import { panelSession } from '@renderer/stores/view'
import { popOutArtifact } from '@renderer/features/shell/pop-out'

// What the viewer does differently around a window of its own.

/** The session's panel the viewer stands in, which its own window still goes by. */
interface Beside {
  panel: string
  projectPath: string
}

/** The session the artifact was opened beside, also once it has a window of its own. */
export function openedBeside(panel: { panel: string; projectPath: string | null } | null) {
  const own = ownTab()
  const from = panel ?? { panel: own?.sessionId ?? '', projectPath: own?.projectPath ?? null }
  return from.panel && from.projectPath ? (from as Beside) : null
}

/** Moves the artifact to a window of its own; null where there are none or it has one. */
export function toOwnWindow(
  summary: ArtifactSummary | null,
  panel: { panel: string; projectPath: string | null } | null,
): (() => void) | null {
  if (!summary || summary.deletedAt !== null || !canOpenTabWindows()) return null
  const sessionId = panel && panelSession(panel.panel)
  if (panel && sessionId === null) return null
  const projectPath = panel?.projectPath ?? summary.project
  return () => popOutArtifact(summary.id, { sessionId, projectPath })
}
