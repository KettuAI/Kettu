import { create } from 'zustand'
import { hostOfPath } from '@renderer/lib/host-paths'
import type { ImportScope } from '@renderer/features/sidebar/import-sessions-model'

/** Custom window event that opens the global Session Import 2.0 dialog from anywhere in the app. */
export const SESSION_IMPORT_OPEN_EVENT = 'kettu:open-session-import'

export interface OpenSessionImportOptions {
  /** Initial folder scope: `'all'` for global entries, `'project'` from a project context menu. */
  scope?: ImportScope
  /** Project path to scope to (or make available for `This project`). */
  projectPath?: string | null
  /** Imports everything picked into No project, whatever folder it is from. */
  noProject?: boolean
  /** Target host ID (`null` for this computer). Derived from `projectPath` when omitted. */
  hostId?: string | null
}

export interface SessionImportDialogState {
  open: boolean
  /** Increments on every open request so reopening resets transient UI state cleanly. */
  requestId: number
  scope: ImportScope
  projectPath: string | null
  noProject: boolean
  hostId: string | null
}

let readDefaultProjectPath: () => string | null = () => null

/** Registers the fallback active project reader from `view.ts` without introducing a module cycle. */
export function registerDefaultImportProjectReader(reader: () => string | null): void {
  readDefaultProjectPath = reader
}

export const useSessionImportStore = create<SessionImportDialogState>()(() => ({
  open: false,
  requestId: 0,
  scope: 'all',
  projectPath: null,
  noProject: false,
  hostId: null,
}))

/**
 * Opens the Session Import 2.0 dialog globally.
 * Opening from a project context menu passes `{ scope: 'project', projectPath }`; global entries
 * default to `'all'` (`All folders`), while keeping the active project available to switch into
 * `This project`.
 */
export function openSessionImportDialog(options: OpenSessionImportOptions = {}): void {
  const noProject = options.noProject === true
  const activeProjectPath = noProject ? null : readDefaultProjectPath()
  const rawProjectPath = options.projectPath !== undefined ? options.projectPath : activeProjectPath
  const explicitHost = options.hostId
  const derivedHost =
    explicitHost !== undefined
      ? explicitHost
      : rawProjectPath !== null
        ? hostOfPath(rawProjectPath)
        : null
  const projectPath =
    rawProjectPath !== null && hostOfPath(rawProjectPath) === derivedHost ? rawProjectPath : null
  const requestedScope: ImportScope = options.scope ?? (options.projectPath ? 'project' : 'all')
  const scope: ImportScope =
    requestedScope === 'project' && projectPath !== null ? 'project' : 'all'

  useSessionImportStore.setState((s) => ({
    open: true,
    requestId: s.requestId + 1,
    scope,
    projectPath,
    noProject,
    hostId: derivedHost,
  }))
}

export function closeSessionImportDialog(): void {
  useSessionImportStore.setState((s) => (s.open ? { open: false } : s))
}

let eventBridgeInstalled = false

/** Installs the global `window` listener for `kettu:open-session-import` custom events once. */
export function installSessionImportEventBridge(): () => void {
  if (typeof window === 'undefined') return () => undefined
  if (eventBridgeInstalled) return () => undefined
  const onEvent = (event: Event) => {
    const detail = (event as CustomEvent<OpenSessionImportOptions | undefined>).detail
    openSessionImportDialog(detail ?? { scope: 'all' })
  }
  eventBridgeInstalled = true
  window.addEventListener(SESSION_IMPORT_OPEN_EVENT, onEvent)
  return () => {
    eventBridgeInstalled = false
    window.removeEventListener(SESSION_IMPORT_OPEN_EVENT, onEvent)
  }
}
