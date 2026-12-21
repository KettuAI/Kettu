import { compareVersions, VERSION } from './market-publish'

/** First host version that implements `projects.worktreeSettings` and `projects.setWorktreeSettings`. */
export const WORKTREE_SETTINGS_SINCE = '0.0.38'

/**
 * Whether a host reporting `version` implements worktree settings RPCs. Local desktop hosts (null),
 * dev/test builds (`0.0.0` / non-semver), and hosts at or above `WORKTREE_SETTINGS_SINCE` do; older
 * remote hosts hide the item instead of sending an unsupported RPC.
 */
export function hostSupportsWorktreeSettings(version: string | null | undefined): boolean {
  if (!version) return true
  if (version === '0.0.0' || version.startsWith('0.0.0-')) return true
  if (!VERSION.test(version)) return true
  return compareVersions(version, WORKTREE_SETTINGS_SINCE) >= 0
}

export type ProjectMenuItem =
  | 'newSession'
  | 'newRoutine'
  | 'edit'
  | 'pin'
  | 'group'
  | 'sortBy'
  | 'importSessions'
  | 'openInTerminal'
  | 'showInFileManager'
  | 'copyPath'
  | 'worktreeSettings'
  | 'archiveFinished'
  | 'showArchived'
  | 'archive'
  | 'remove'

export interface ProjectMenuContext {
  /** Whether the file manager on this computer can reveal the project folder (desktop + local). */
  revealable: boolean
  /** Whether opening a terminal in this project's folder is allowed. */
  terminal: boolean
  /** Whether the project is not known to be outside a Git repository. */
  git: boolean
  /** Whether the project's host supports worktree settings RPCs. */
  worktreeSettings: boolean
  /** Whether the project's host supports pinning projects. */
  canPin: boolean
  /** Whether the project's host supports named sidebar project groups. */
  canGroup?: boolean
  /** Whether the project's host supports per-project session sorting. */
  canSort?: boolean
  /** Count of finished, archivable sessions in this project (enables one-click Archive finished). */
  finishedCount?: number
  /** Whether the project's host supports archiving projects. */
  canArchive: boolean
  /** Whether the project's folder is missing on disk. */
  gone: boolean
  /** Whether the project's remote host is offline / unreachable. */
  away: boolean
}

/**
 * The groups a project's menu shows, filtered by capabilities and permissions rather than host
 * locality, with no empty groups.
 */
export function projectMenuGroups(ctx: ProjectMenuContext): ProjectMenuItem[][] {
  const groups: ProjectMenuItem[][] = [
    [
      'newSession',
      'newRoutine',
      'edit',
      ...(ctx.canPin ? (['pin'] as const) : []),
      ...(ctx.canGroup ? (['group'] as const) : []),
    ],
    ...(ctx.canSort ? [['sortBy' as const]] : []),
    [
      'importSessions',
      ...(ctx.terminal ? (['openInTerminal'] as const) : []),
      ...(ctx.revealable ? (['showInFileManager'] as const) : []),
      'copyPath',
    ],
    ctx.git && ctx.worktreeSettings ? ['worktreeSettings'] : [],
    [...((ctx.finishedCount ?? 0) > 0 ? (['archiveFinished'] as const) : []), 'showArchived'],
    [...(ctx.canArchive ? (['archive'] as const) : []), 'remove'],
  ]
  return groups.filter((group) => group.length > 0)
}

/**
 * Whether a project menu item is disabled. Actions that require the project folder on disk wait
 * while it is missing (`gone`) or its host is offline (`away`); host-level metadata and Settings
 * navigation only wait while the host is `away`; copying the path string is always available.
 */
export function isProjectMenuItemDisabled(
  item: ProjectMenuItem,
  ctx: Pick<ProjectMenuContext, 'gone' | 'away'>,
): boolean {
  switch (item) {
    case 'copyPath':
      return false
    case 'newSession':
    case 'newRoutine':
    case 'importSessions':
    case 'openInTerminal':
    case 'showInFileManager':
    case 'worktreeSettings':
      return ctx.gone || ctx.away
    case 'edit':
    case 'pin':
    case 'group':
    case 'sortBy':
    case 'archiveFinished':
    case 'showArchived':
    case 'archive':
    case 'remove':
      return ctx.away
  }
}

export type NoProjectMenuItem = 'newSession' | 'pin' | 'sortBy' | 'archiveFinished' | 'showArchived'

export interface NoProjectMenuContext {
  /** True when the No project group belongs to this computer. */
  local: boolean
  /** Whether the host supports pinning the No project group. */
  canPin: boolean
  /** Whether the host supports sorting sessions inside the No project group. */
  canSort?: boolean
  /** Count of finished, archivable sessions in the No project group. */
  finishedCount?: number
  /** Whether the remote host is offline / unreachable. */
  away: boolean
}

/** The groups a No project row's menu shows, with no empty groups. */
export function noProjectMenuGroups(ctx: NoProjectMenuContext): NoProjectMenuItem[][] {
  const groups: NoProjectMenuItem[][] = [
    ['newSession', ...(ctx.canPin ? (['pin'] as const) : [])],
    ...(ctx.canSort ? [['sortBy' as const]] : []),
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
    case 'sortBy':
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
