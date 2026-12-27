// Pure helpers for the unified `@` mention popup menu:
// section grouping with a clear visual divider between delegation/Bot/session targets and
// "Reference files" workspace resources, trigger removal when picking an Agent delegation target,
// top-level workspace browsing entries (directories + files), and Bot handoff resource context.

export interface MentionSpan {
  /** Index of the `@` character in the text. */
  start: number
  /** Characters typed after `@` up to the caret. */
  query: string
}

export interface MentionMenuLayoutInput {
  /** True when the composer belongs to a Bot chat (`bot_main` or empty Bot composer). */
  inBotChat: boolean
  /** True when the user clicked into the dedicated "Reference files" browse view. */
  fileBrowseMode: boolean
  /** True when the user opened the dedicated "Reference sessions" browse view. */
  sessionBrowseMode?: boolean
  /** True when the user opened the dedicated "Computers" browse view. */
  hostBrowseMode?: boolean
  /** True when the user opened the dedicated "Reference artifacts" browse view. */
  artifactBrowseMode?: boolean
  /** Number of matching Bot rows in the top section. */
  botCount: number
  /** Number of matching delegatable Agent rows in the top section. */
  agentCount: number
  /** True when the single "Assign agent & model ›" entry row is shown in the top section. */
  hasModelAssignEntry?: boolean
  /** Number of keyword-matched `agent × model` candidate rows in the top section. */
  modelCandidateCount?: number
  /** True when the "Browse all computers ›" entry or overflow row is displayed. */
  hasBrowseHostsEntry?: boolean
  /** Number of matching computer rows in the top section. */
  hostCount?: number
  /** True when the "Reference sessions ›" entry or overflow row is displayed. */
  hasBrowseSessionsEntry?: boolean
  /** Number of matching session rows in the top section. */
  sessionCount: number
  /** True when the composer should display a muted empty note for Sessions. */
  showEmptySessionsNote: boolean
  /** True when the clickable "Reference files" browse entry row is displayed. */
  hasBrowseFilesEntry: boolean
  /** Number of workspace file/folder rows currently shown. */
  fileCount: number
  /** True when the "Reference artifacts" entry or overflow row is displayed. */
  hasBrowseArtifactsEntry?: boolean
  /** Number of matching artifact rows. */
  artifactCount?: number
  /** Number of matching browser tab rows. */
  browserTabCount: number
  /** True when at least one plugin mention group or searching/error note is shown. */
  pluginVisible: boolean
}

export interface MentionMenuLayout {
  /** Whether the upper delegation / Bot / project-session zone is shown. */
  showTopZone: boolean
  /** Whether the lower workspace resource zone (files, artifacts, browser tabs, plugins) is shown. */
  showBottomZone: boolean
  /** Whether a clear visual divider separates the upper and lower zones. */
  showDivider: boolean
  /** Whether the "Reference files" group heading is shown above the file/folder rows. */
  showReferenceFilesHeading: boolean
  /** Whether the "Bots" sub-group is rendered inside the upper zone. */
  showBotsGroup: boolean
  /** Whether the "Delegate to agent" sub-group is rendered inside the upper zone. */
  showAgentsGroup: boolean
  /** Whether the inline "Assign agent & model" sub-group is rendered inside the upper zone. */
  showModelAssignGroup: boolean
  /** Whether the "Computers" sub-group is rendered inside the upper zone. */
  showHostsGroup: boolean
  /** Whether the "Project sessions" sub-group is rendered inside the upper zone (Bot chat only). */
  showSessionsGroup: boolean
}

/**
 * Decides which sections and dividers appear in the unified `@` popup menu so delegation / Bot /
 * computer / project-session targets sit cleanly above a visual divider and "Reference files"
 * workspace resources sit below it without duplicate or orphaned dividers.
 */
export function resolveMentionMenuLayout(input: MentionMenuLayoutInput): MentionMenuLayout {
  if (input.artifactBrowseMode) {
    return {
      showTopZone: false,
      showBottomZone: true,
      showDivider: false,
      showReferenceFilesHeading: false,
      showBotsGroup: false,
      showAgentsGroup: false,
      showModelAssignGroup: false,
      showHostsGroup: false,
      showSessionsGroup: false,
    }
  }
  if (input.hostBrowseMode) {
    return {
      showTopZone: true,
      showBottomZone: false,
      showDivider: false,
      showReferenceFilesHeading: false,
      showBotsGroup: false,
      showAgentsGroup: false,
      showModelAssignGroup: false,
      showHostsGroup: true,
      showSessionsGroup: false,
    }
  }
  if (input.sessionBrowseMode) {
    return {
      showTopZone: true,
      showBottomZone: false,
      showDivider: false,
      showReferenceFilesHeading: false,
      showBotsGroup: false,
      showAgentsGroup: false,
      showModelAssignGroup: false,
      showHostsGroup: false,
      showSessionsGroup: true,
    }
  }
  if (input.fileBrowseMode) {
    return {
      showTopZone: false,
      showBottomZone: true,
      showDivider: false,
      showReferenceFilesHeading: true,
      showBotsGroup: false,
      showAgentsGroup: false,
      showModelAssignGroup: false,
      showHostsGroup: false,
      showSessionsGroup: false,
    }
  }

  const showHostsGroup = Boolean(input.hasBrowseHostsEntry) || (input.hostCount ?? 0) > 0
  const showSessionsGroup =
    Boolean(input.hasBrowseSessionsEntry) || input.sessionCount > 0 || input.showEmptySessionsNote
  const showBotsGroup = input.botCount > 0
  const showModelAssignGroup =
    Boolean(input.hasModelAssignEntry) || (input.modelCandidateCount ?? 0) > 0
  const showAgentsGroup = !input.inBotChat && input.agentCount > 0
  const showTopZone =
    showHostsGroup || showSessionsGroup || showBotsGroup || showModelAssignGroup || showAgentsGroup

  const hasFileSection = input.hasBrowseFilesEntry || input.fileCount > 0
  const showBottomZone =
    hasFileSection ||
    Boolean(input.hasBrowseArtifactsEntry) ||
    (input.artifactCount ?? 0) > 0 ||
    input.browserTabCount > 0 ||
    input.pluginVisible
  const showDivider = showTopZone && showBottomZone

  return {
    showTopZone,
    showBottomZone,
    showDivider,
    showReferenceFilesHeading: hasFileSection,
    showBotsGroup,
    showAgentsGroup,
    showModelAssignGroup,
    showHostsGroup,
    showSessionsGroup,
  }
}

/**
 * Removes the active `@query` span from `text` when the user picks a delegation target agent
 * (which renders as the recipient chip above the editor instead of inline text), collapsing any
 * redundant space created at the join while preserving surrounding text and inline `@file` chips.
 */
export function removeMentionTrigger(
  text: string,
  mention: MentionSpan,
): { text: string; caret: number } {
  const before = text.slice(0, mention.start)
  const after = text.slice(mention.start + 1 + mention.query.length)
  if (before === '') {
    const trimmedAfter = after.startsWith(' ') ? after.slice(1) : after
    return { text: trimmedAfter, caret: 0 }
  }
  if (before.endsWith(' ') && after.startsWith(' ')) {
    return { text: `${before}${after.slice(1)}`, caret: before.length }
  }
  return { text: `${before}${after}`, caret: before.length }
}

/**
 * Filters sorted Bots for the `@` mention popover, excluding the active chat's own Bot (matched
 * by full renderer-scoped Bot ID so remote `kettu-host:<hostId>:<rawBotId>` Bots exclude
 * themselves without colliding across hosts).
 */
export function filterMentionableBots<
  TBot extends { readonly id: string; readonly handle: string; readonly name: string },
>(
  bots: readonly TBot[],
  options: {
    activeBotId: string | null
    query: string
    limit: number
  },
): TBot[] {
  if (options.limit <= 0) return []
  const q = options.query.trim().toLowerCase()
  const out: TBot[] = []
  for (const bot of bots) {
    if (options.activeBotId && bot.id === options.activeBotId) continue
    if (q && !bot.handle.toLowerCase().includes(q) && !bot.name.toLowerCase().includes(q)) continue
    out.push(bot)
    if (out.length >= options.limit) break
  }
  return out
}

/**
 * Strips a leading `@handle` (ASCII `@` or full-width `＠`) from a draft message when the user
 * cancels a Bot handoff banner before sending, keeping the rest of the message intact.
 */
export function stripLeadingBotMention(text: string, handle: string): string {
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`^\\s*[@\\uFF20]${escaped}(?:[ \\t]+|\\r?\\n|$)`, 'i')
  if (!re.test(text)) return text
  return text.replace(re, '')
}

export interface WorkspaceBrowseEntry {
  path: string
  folder: boolean
}

export interface MentionBrowseFolder {
  /** Workspace-relative folder path without leading/trailing slashes (`''` for a specific root's top level). */
  path: string
  /** Workspace root path when browsing inside a specific root of a multi-folder project. */
  rootPath?: string
  /** Display label of `rootPath` in multi-folder projects. */
  rootLabel?: string
}

export interface MentionBreadcrumbCrumb {
  label: string
  /** Target folder navigated to when clicked (`null` returns to workspace root). */
  target: MentionBrowseFolder | null
  /** True for the rightmost (currently open) folder segment. */
  current: boolean
}

export interface MentionBreadcrumbTrail {
  /** True when intermediate ancestor segments were collapsed into an ellipsis. */
  elided: boolean
  /** Visible clickable/current segments after the workspace root crumb. */
  segments: MentionBreadcrumbCrumb[]
  /** Full workspace-relative folder path (with trailing `/`) for tooltips. */
  fullPath: string
}

export type MentionArrowAction =
  | 'none'
  | 'enter_browse_files'
  | 'enter_browse_hosts'
  | 'enter_browse_sessions'
  | 'enter_browse_artifacts'
  | 'enter_folder'
  | 'navigate_up'
  | 'open_model_picker'

/** Normalizes a workspace-relative path to slash-separated form without leading/trailing slashes. */
export function normalizeWorkspacePath(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '')
}

/**
 * Lists direct child directories (first, sorted) followed by direct child files (sorted) inside
 * `folderPath` (`''` means workspace root) for the `@` Reference files browse view.
 */
export function workspaceEntriesInFolder(
  files: readonly string[],
  folderPath: string,
  emptyFolders: readonly string[] = [],
  limit = 50,
): WorkspaceBrowseEntry[] {
  if (limit <= 0) return []
  const base = normalizeWorkspacePath(folderPath)
  const prefix = base ? `${base}/` : ''
  const childFolders = new Set<string>()
  const childFiles = new Set<string>()

  for (const raw of files) {
    const normalized = normalizeWorkspacePath(raw)
    if (!normalized) continue
    if (prefix && !normalized.startsWith(prefix)) continue
    const rest = prefix ? normalized.slice(prefix.length) : normalized
    if (!rest) continue
    const slash = rest.indexOf('/')
    if (slash > 0) childFolders.add(`${prefix}${rest.slice(0, slash)}`)
    else if (slash < 0) childFiles.add(`${prefix}${rest}`)
  }

  for (const raw of emptyFolders) {
    const normalized = normalizeWorkspacePath(raw)
    if (!normalized) continue
    if (prefix && !normalized.startsWith(prefix)) continue
    const rest = prefix ? normalized.slice(prefix.length) : normalized
    if (!rest) continue
    const slash = rest.indexOf('/')
    childFolders.add(`${prefix}${slash > 0 ? rest.slice(0, slash) : rest}`)
  }

  const folders: WorkspaceBrowseEntry[] = [...childFolders]
    .sort((a, b) => a.localeCompare(b))
    .map((path) => ({ path, folder: true }))
  const directFiles: WorkspaceBrowseEntry[] = [...childFiles]
    .sort((a, b) => a.localeCompare(b))
    .map((path) => ({ path, folder: false }))

  return [...folders, ...directFiles].slice(0, limit)
}

/**
 * Lists direct top-level workspace directories (first, sorted) followed by top-level files
 * (sorted) for the "Reference files" browse view when no search characters have been typed yet.
 */
export function topLevelWorkspaceEntries(
  files: readonly string[],
  emptyFolders: readonly string[] = [],
  limit = 50,
): WorkspaceBrowseEntry[] {
  return workspaceEntriesInFolder(files, '', emptyFolders, limit)
}

/**
 * Returns the parent folder when stepping up one level from `folder`, or `null` when stepping up
 * returns to the combined workspace root.
 */
export function parentMentionBrowseFolder(folder: MentionBrowseFolder): MentionBrowseFolder | null {
  const normalized = normalizeWorkspacePath(folder.path)
  if (!normalized) return null
  const slash = normalized.lastIndexOf('/')
  if (slash < 0) return null
  return {
    path: normalized.slice(0, slash),
    ...(folder.rootPath ? { rootPath: folder.rootPath } : {}),
    ...(folder.rootLabel ? { rootLabel: folder.rootLabel } : {}),
  }
}

/**
 * Builds the clickable breadcrumb trail shown in the `@` Reference files header when inside a
 * folder, collapsing overly deep ancestor chains to the last `maxSegments` segments.
 */
export function buildMentionBreadcrumbs(
  folder: MentionBrowseFolder,
  maxSegments = 4,
): MentionBreadcrumbTrail {
  const normalized = normalizeWorkspacePath(folder.path)
  const rootMeta = {
    ...(folder.rootPath ? { rootPath: folder.rootPath } : {}),
    ...(folder.rootLabel ? { rootLabel: folder.rootLabel } : {}),
  }
  const all: MentionBreadcrumbCrumb[] = []
  if (folder.rootLabel) {
    all.push({
      label: folder.rootLabel,
      target: { path: '', ...rootMeta },
      current: normalized === '',
    })
  }
  if (normalized) {
    const parts = normalized.split('/')
    let acc = ''
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      acc = acc ? `${acc}/${part}` : part
      all.push({
        label: part,
        target: { path: acc, ...rootMeta },
        current: i === parts.length - 1,
      })
    }
  }
  const cap = Math.max(1, maxSegments)
  const elided = all.length > cap
  const segments = elided ? all.slice(all.length - cap) : all
  const fullParts = [folder.rootLabel, normalized].filter(Boolean).join('/')
  return {
    elided,
    segments,
    fullPath: fullParts ? `${fullParts}/` : '',
  }
}

/**
 * Computes the parent directory label shown beside a row's basename, stripping `browseBasePath`
 * when browsing inside a folder so direct children do not repeat their parent path while preserving
 * exact UTF-16 offsets into `rowPath` for match highlighting.
 */
export function relativeMentionDir(
  rowPath: string,
  browseBasePath: string | null,
): { text: string; offset: number } | null {
  const slash = rowPath.lastIndexOf('/')
  if (slash < 0) return null
  const dir = rowPath.slice(0, slash)
  if (!browseBasePath) return { text: dir, offset: 0 }
  const base = normalizeWorkspacePath(browseBasePath)
  if (!base) return { text: dir, offset: 0 }
  if (dir === base) return null
  const prefix = `${base}/`
  if (dir.startsWith(prefix)) {
    return { text: dir.slice(prefix.length), offset: prefix.length }
  }
  return { text: dir, offset: 0 }
}

/**
 * Clears the typed query after `@` (preserving ASCII `@` or full-width `＠`) when drilling into a
 * folder so direct children appear immediately without leaving stale search text in the editor.
 */
export function clearMentionQuery(
  text: string,
  mention: MentionSpan,
): { text: string; caret: number } {
  const caret = mention.start + 1
  if (mention.query === '') return { text, caret }
  const before = text.slice(0, caret)
  const after = text.slice(caret + mention.query.length)
  return { text: `${before}${after}`, caret }
}

/**
 * Whether `caret` sits at the end of the current `@` token (end of text or followed by whitespace),
 * ensuring `ArrowRight`/`ArrowLeft` never hijack cursor movement inside a typed word.
 */
export function isCaretAtMentionEnd(text: string, caret: number | null): boolean {
  if (caret === null || caret < 0 || caret > text.length) return false
  return caret === text.length || /\s/.test(text[caret]!)
}

/**
 * Decides whether `ArrowRight` or `ArrowLeft` should navigate folders in the `@` mention popover
 * without interfering with normal caret movement inside a typed search term.
 */
export function resolveMentionArrowNavigation(input: {
  key: string
  mentionOpen: boolean
  composing: boolean
  modified: boolean
  text: string
  caret: number | null
  query: string
  fileBrowseMode: boolean
  hostBrowseMode?: boolean
  sessionBrowseMode?: boolean
  artifactBrowseMode?: boolean
  hasBrowseFolder: boolean
  activeIsBrowseFiles: boolean
  activeIsBrowseHosts?: boolean
  activeIsBrowseSessions?: boolean
  activeIsBrowseArtifacts?: boolean
  activeIsFolder: boolean
  activeIsModelAssign?: boolean
}): MentionArrowAction {
  if (!input.mentionOpen || input.composing || input.modified) return 'none'
  if (input.key !== 'ArrowRight' && input.key !== 'ArrowLeft') return 'none'
  if (!isCaretAtMentionEnd(input.text, input.caret)) return 'none'

  if (input.key === 'ArrowRight') {
    if (input.activeIsModelAssign) return 'open_model_picker'
    if (input.activeIsBrowseHosts) return 'enter_browse_hosts'
    if (input.activeIsBrowseSessions) return 'enter_browse_sessions'
    if (input.activeIsBrowseArtifacts) return 'enter_browse_artifacts'
    if (input.activeIsFolder) return 'enter_folder'
    if (input.activeIsBrowseFiles) return 'enter_browse_files'
    return 'none'
  }

  // `ArrowLeft` only navigates up when there is no active filter query to move the caret through.
  if (
    input.query === '' &&
    (input.fileBrowseMode ||
      input.hostBrowseMode ||
      input.sessionBrowseMode ||
      input.artifactBrowseMode ||
      input.hasBrowseFolder)
  ) {
    return 'navigate_up'
  }
  return 'none'
}

/** Stable key for restoring row highlight to a folder after navigating back to its parent. */
export function mentionBrowseRestoreKey(
  folder: Pick<MentionBrowseFolder, 'path' | 'rootPath'>,
): string {
  return `d:${folder.rootPath ?? ''}\0${normalizeWorkspacePath(folder.path)}`
}

export interface HandoffWorkspaceResource {
  path: string
  folder: boolean
}

/**
 * Appends referenced workspace files and directories to a Bot handoff message body so handing off
 * a task via `@bot` carries exact workspace paths in the same message.
 */
export function formatBotHandoffResources(
  body: string,
  resources: readonly HandoffWorkspaceResource[],
): string {
  if (resources.length === 0) return body
  const seen = new Set<string>()
  const lines: string[] = []
  for (const item of resources) {
    const trimmed = item.path.trim()
    if (!trimmed) continue
    const formatted =
      item.folder && !/[\\/]$/.test(trimmed)
        ? `${trimmed}${trimmed.startsWith('\\\\') ? '\\' : '/'}`
        : trimmed
    const key = `${item.folder ? 'd' : 'f'}:${formatted}`
    if (seen.has(key)) continue
    seen.add(key)
    lines.push(`- ${item.folder ? 'Folder' : 'File'}: \`${formatted.replace(/`/g, "'")}\``)
  }
  if (lines.length === 0) return body
  const header =
    lines.length === 1 ? 'Referenced workspace resource:' : 'Referenced workspace resources:'
  const block = [header, ...lines].join('\n')
  const trimmedBody = body.trimEnd()
  return trimmedBody.trim().length > 0 ? `${trimmedBody}\n\n${block}` : block
}
