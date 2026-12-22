import { compareVersions, VERSION } from './market-publish'
import { PROJECT_FOLDER_CHANGE_SINCE } from './project-move'

/** First host version that implements `projects.worktreeSettings` and `projects.setWorktreeSettings`. */
export const WORKTREE_SETTINGS_SINCE = '0.0.38'

/**
 * Whether a host reporting `version` implements worktree settings RPCs. Local desktop hosts (null),
 * dev/test builds (`0.0.0` / non-semver), and hosts at or above `WORKTREE_SETTINGS_SINCE` do; older
 * remote hosts hide the item instead of sending an unsupported RPC.
 */
export function hostSupportsWorktreeSettings(version: string | null | undefined): boolean {
  return hostIsSince(version, WORKTREE_SETTINGS_SINCE)
}

/** First host version that takes a null project, No project, for an import. */
export const NO_PROJECT_IMPORT_SINCE = '0.1.95'

/** Whether a host reporting `version` imports sessions into No project. */
export function hostImportsToNoProject(version: string | null | undefined): boolean {
  return hostIsSince(version, NO_PROJECT_IMPORT_SINCE)
}

/** First host version whose webhook calls may name a session with `sessionKey`. */
export const WEBHOOK_SESSIONS_SINCE = '0.1.97'

/** Whether a host reporting `version` lets webhook calls go on in a session. */
export function hostKeepsWebhookSessions(version: string | null | undefined): boolean {
  return hostIsSince(version, WEBHOOK_SESSIONS_SINCE)
}

/** Whether a host reporting `version` can give a project another folder. */
export function hostChangesProjectFolder(version: string | null | undefined): boolean {
  return hostIsSince(version, PROJECT_FOLDER_CHANGE_SINCE)
}

/** Whether a host reporting `version` is at `since` or later; an unknown version counts as new. */
export function hostIsSince(version: string | null | undefined, since: string): boolean {
  if (!version) return true
  if (version === '0.0.0' || version.startsWith('0.0.0-')) return true
  if (!VERSION.test(version)) return true
  return compareVersions(version, since) >= 0
}

export type ProjectMenuItem =
  | 'newSession'
  | 'newRoutine'
  | 'pin'
  | 'group'
  | 'openWith'
  | 'importSessions'
  | 'archiveFinished'
  | 'showArchived'
  | 'settings'
  | 'changeFolder'
  | 'archive'
  | 'remove'

/** The items of a project menu's Open with submenu. */
export type ProjectOpenWithItem =
  'openInTerminal' | 'showInFileManager' | 'copyPath' | 'openInEditor'

export interface ProjectMenuContext {
  /** Whether the file manager on this computer can reveal the project folder (desktop + local). */
  revealable: boolean
  /** Whether opening a terminal in this project's folder is allowed. */
  terminal: boolean
  /** Whether the project's host supports pinning projects. */
  canPin: boolean
  /** Whether the project's host supports named sidebar project groups. */
  canGroup?: boolean
  /** Count of finished, archivable sessions in this project (enables one-click Archive finished). */
  finishedCount?: number
  /** Whether the project's host supports archiving projects. */
  canArchive: boolean
  /** Whether the project's folder is missing on disk. */
  gone: boolean
  /** Whether the project's remote host is offline / unreachable. */
  away: boolean
  /** Whether the project's host is of a version that can change its folder; true when left out. */
  canChangeFolder?: boolean
}

/**
 * The groups a project's menu shows, filtered by capabilities and permissions rather than host
 * locality, with no empty groups. Sorting lives on the headings, not on a project's row.
 */
export function projectMenuGroups(ctx: ProjectMenuContext): ProjectMenuItem[][] {
  const groups: ProjectMenuItem[][] = [
    ['newSession', 'newRoutine'],
    [...(ctx.canPin ? (['pin'] as const) : []), ...(ctx.canGroup ? (['group'] as const) : [])],
    ['openWith', 'importSessions'],
    [...((ctx.finishedCount ?? 0) > 0 ? (['archiveFinished'] as const) : []), 'showArchived'],
    ['settings', 'changeFolder', ...(ctx.canArchive ? (['archive'] as const) : []), 'remove'],
  ]
  return groups.filter((group) => group.length > 0)
}

/**
 * What a project's Open with submenu holds: the terminal where allowed, then the file manager and
 * code editors for a folder on this computer, and copying the path, which always works.
 */
export function projectOpenWithItems(
  ctx: Pick<ProjectMenuContext, 'revealable' | 'terminal'>,
): ProjectOpenWithItem[] {
  return [
    ...(ctx.terminal ? (['openInTerminal'] as const) : []),
    ...(ctx.revealable ? (['showInFileManager'] as const) : []),
    'copyPath',
    ...(ctx.revealable ? (['openInEditor'] as const) : []),
  ]
}

/**
 * Whether a project menu item is disabled. Actions that require the project folder on disk wait
 * while it is missing (`gone`) or its host is offline (`away`); host-level metadata and Settings
 * navigation only wait while the host is `away`; copying the path string is always available, so
 * Open with, which holds it, is too.
 */
export function isProjectMenuItemDisabled(
  item: ProjectMenuItem | ProjectOpenWithItem,
  ctx: Pick<ProjectMenuContext, 'gone' | 'away' | 'canChangeFolder'>,
): boolean {
  switch (item) {
    case 'copyPath':
    case 'openWith':
      return false
    case 'newSession':
    case 'newRoutine':
    case 'importSessions':
    case 'openInTerminal':
    case 'showInFileManager':
    case 'openInEditor':
      return ctx.gone || ctx.away
    // A missing folder is what it is for.
    case 'changeFolder':
      return ctx.away || ctx.canChangeFolder === false
    case 'settings':
    case 'pin':
    case 'group':
    case 'archiveFinished':
    case 'showArchived':
    case 'archive':
    case 'remove':
      return ctx.away
  }
}

export type NoProjectMenuItem =
  'newSession' | 'pin' | 'importSessions' | 'archiveFinished' | 'showArchived'

export interface NoProjectMenuContext {
  /** True when the No project group belongs to this computer. */
  local: boolean
  /** Whether the host supports pinning the No project group. */
  canPin: boolean
  /** Whether the host can import sessions into No project. */
  canImport: boolean
  /** Count of finished, archivable sessions in the No project group. */
  finishedCount?: number
  /** Whether the remote host is offline / unreachable. */
  away: boolean
}

/** The groups a No project row's menu shows, with no empty groups. */
export function noProjectMenuGroups(ctx: NoProjectMenuContext): NoProjectMenuItem[][] {
  const groups: NoProjectMenuItem[][] = [
    ['newSession', ...(ctx.canPin ? (['pin'] as const) : [])],
    ctx.canImport ? ['importSessions'] : [],
    [...((ctx.finishedCount ?? 0) > 0 ? (['archiveFinished'] as const) : []), 'showArchived'],
  ]
  return groups.filter((group) => group.length > 0)
}

/** Whether a No project menu item is disabled. */
export function isNoProjectMenuItemDisabled(
  item: NoProjectMenuItem,
  ctx: Pick<NoProjectMenuContext, 'away'>,
): boolean {
  switch (item) {
    case 'newSession':
    case 'pin':
    case 'importSessions':
    case 'archiveFinished':
    case 'showArchived':
      return ctx.away
  }
}

const HOST_PATH_PREFIX = 'kettu-host:'
const HOST_PATH_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/

/** Strips any internal `kettu-host:<id>:` prefix so copied paths match what the host uses. */
export function stripHostPathPrefix(path: string): string {
  return path.startsWith(HOST_PATH_PREFIX) ? (HOST_PATH_QUALIFIED.exec(path)?.[2] ?? path) : path
}

/** Formats the host-native primary path shown and copied by the multi-repo hover card button. */
export function projectPrimaryHostPath(project: { path: string }): string {
  return stripHostPathPrefix(project.path)
}

/**
 * Formats the clipboard text for a project's Copy path action: the host-native project path for
 * single-folder projects, or every folder one per line for multi-folder projects.
 */
export function projectCopyPathText(project: {
  path: string
  folders?: readonly string[]
}): string {
  const folders = project.folders && project.folders.length > 0 ? project.folders : [project.path]
  return folders.map(stripHostPathPrefix).join('\n')
}
