import type { ScreenPoint } from '@shared/tab-window'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { ownSession, ownTab } from '@renderer/lib/window-role'
import { autoSaveFile, closeFileTab, saveFile, unsavedFiles } from '@renderer/stores/files'
import { inOwnWindow } from '@renderer/stores/session-windows'
import { openTabWindow, showTabWindow, tabWindowOf } from '@renderer/stores/tab-windows'
import {
  filesHeld,
  holdFiles,
  readHeldFiles,
  releaseHeldFiles,
  sessionOfFilesKey,
} from '@renderer/stores/tab-window-view'
import { docKey, fileDocsOf, useViewStore } from '@renderer/stores/view'
import { savePanel } from './session-window'

// The open files of a session, which go to the window of its Files tab and come back from there.
// Edits live in the window that made them, so they are saved before the files change windows.

function keep(sessionId: string): void {
  const view = useViewStore.getState()
  holdFiles(sessionId, {
    tabs: fileDocsOf(view, sessionId),
    active: view.sideFile[sessionId] ?? null,
  })
}

/** Moves the session's open files to a window of their own. */
export async function popOutFiles(
  from: { sessionId: string; projectPath: string | null },
  at?: ScreenPoint,
  save: typeof saveFile = autoSaveFile,
): Promise<void> {
  const { sessionId } = from
  // The window there is has the files; what is open here would take their place.
  if (showTabWindow('files', sessionId)) return
  if (!(await savePanel(sessionId, save))) {
    toast(i18n.t('sidebar:row.windowUnsaved'), {
      label: i18n.t('sidebar:row.windowSave'),
      onClick: () => void popOutFiles(from, at, saveFile),
    })
    return
  }
  keep(sessionId)
  openTabWindow({ kind: 'files', id: sessionId, ...from }, at)
}

/** In the files' own window: keeps which are open, for a restart and for the panel. */
export function keepOwnFiles(sessionId: string): void {
  keep(sessionId)
  useViewStore.subscribe((view, before) => {
    if (
      view.sideDocs[sessionId] !== before.sideDocs[sessionId] ||
      view.sideFile[sessionId] !== before.sideFile[sessionId]
    ) {
      keep(sessionId)
    }
  })
}

/** In the files' own window: saves what can be saved before the files leave it. */
export async function saveOwnFiles(): Promise<void> {
  await Promise.all(unsavedFiles().map(({ projectPath, path }) => autoSaveFile(projectPath, path)))
}

/** The panel lets go of its files, which another window shows from now on. */
export function leaveFiles(sessionId: string, projectPath: string): void {
  const edited = new Set(unsavedFiles().map(({ path }) => path))
  for (const { id } of fileDocsOf(useViewStore.getState(), sessionId)) {
    if (!edited.has(id)) closeFileTab(sessionId, projectPath, id)
  }
}

/** Whether this window has the session's side panel. */
function hasPanel(sessionId: string): boolean {
  const own = ownSession()
  return own ? own.sessionId === sessionId : !ownTab() && !inOwnWindow(sessionId)
}

/** Takes over the files that their closed window had open. */
function takeFilesBack(sessionId: string): void {
  const held = readHeldFiles(sessionId)
  releaseHeldFiles(sessionId)
  if (!held || held.tabs.length === 0) return
  useViewStore.setState((s) => {
    const taken = new Set(held.tabs.map(docKey))
    const others = (s.sideDocs[sessionId] ?? []).filter((tab) => !taken.has(docKey(tab)))
    const { active } = held
    return {
      sideDocs: { ...s.sideDocs, [sessionId]: [...others, ...held.tabs] },
      ...(active !== null && { sideFile: { ...s.sideFile, [sessionId]: active } }),
    }
  })
}

/** Takes every session's files back whose window has closed, now and as others close. */
export function followFilesWindows(): () => void {
  const settle = (): void => {
    for (const sessionId of filesHeld()) {
      if (hasPanel(sessionId) && tabWindowOf('files', sessionId) === null) takeFilesBack(sessionId)
    }
  }
  // A closing window's last save may arrive after the news that it closed.
  window.addEventListener('storage', ({ key, newValue }) => {
    if (newValue !== null && sessionOfFilesKey(key) !== null) settle()
  })
  return settle
}
