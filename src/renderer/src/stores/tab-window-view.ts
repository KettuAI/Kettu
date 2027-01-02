import { tabWindowId, type TabWindowTarget } from '@shared/tab-window'
import { readJson, removeKey, writeJson } from '@renderer/lib/storage'
import { docKey, validDocTab, type DocTab, type FileDocTab } from './view-side-tabs'

// What the window of a tab starts from: its session's side panel with that tab and no other, and
// for a session's files the ones that were open, which the window keeps as they change.

const FILES = 'files-window:v1:'

/** The files open in a window of their own, and which of them is in front. */
export interface HeldFiles {
  tabs: FileDocTab[]
  active: string | null
}

export function holdFiles(sessionId: string, held: HeldFiles): void {
  writeJson(FILES + sessionId, held)
}

export function readHeldFiles(sessionId: string): HeldFiles | null {
  const saved = readJson<Partial<HeldFiles> | null>(FILES + sessionId, null)
  if (typeof saved !== 'object' || saved === null || !Array.isArray(saved.tabs)) return null
  const tabs = saved.tabs
    .filter((tab): tab is FileDocTab => validDocTab(tab) && tab.kind === 'file')
    .map((tab) => ({ ...tab, preview: tab.preview === true }))
  const active = typeof saved.active === 'string' ? saved.active : null
  return { tabs, active }
}

export function releaseHeldFiles(sessionId: string): void {
  removeKey(FILES + sessionId)
}

/** The sessions whose files were left in a window of their own. */
export function filesHeld(): string[] {
  try {
    return Object.keys(localStorage).flatMap((key) =>
      key.startsWith(FILES) ? [key.slice(FILES.length)] : [],
    )
  } catch {
    return []
  }
}

/** The session a storage key belongs to, when it holds that session's files. */
export function sessionOfFilesKey(key: string | null): string | null {
  return key?.startsWith(FILES) ? key.slice(FILES.length) : null
}

/** The tab of a file, a diff or a side chat that the window is for. */
function docOf({ kind, id, sessionId, diff }: TabWindowTarget): DocTab | null {
  if (kind === 'side') return { kind, id, preview: false }
  if (kind !== 'diff' || !diff || sessionId === null) return null
  return { kind, id: id.slice(tabWindowId(kind, sessionId, '').length), preview: false, ...diff }
}

/** The saved view of a panel that has the window's tab open, and nothing else. */
export function panelOfTab(tab: TabWindowTarget): Record<string, unknown> {
  const { kind, sessionId } = tab
  if (sessionId === null || kind === 'browser' || kind === 'terminal' || kind === 'artifact') {
    return {}
  }
  const doc = docOf(tab)
  const held = kind === 'files' ? readHeldFiles(sessionId) : null
  return {
    // A board that floats beside its thread has no place in a panel.
    ...(kind === 'board' ? { boardPlacement: 'side' } : {}),
    sidePanes: { [sessionId]: kind },
    ...(doc
      ? { sideDocs: { [sessionId]: [doc] }, sideDoc: { [sessionId]: docKey(doc) } }
      : { sideTabs: { [sessionId]: [kind] } }),
    ...(held
      ? {
          sideDocs: { [sessionId]: held.tabs },
          sideFile: held.active === null ? {} : { [sessionId]: held.active },
        }
      : {}),
  }
}
