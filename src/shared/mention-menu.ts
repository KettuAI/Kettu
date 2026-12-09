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
  /** Number of matching Bot rows in the top section. */
  botCount: number
  /** Number of matching delegatable Agent rows in the top section. */
  agentCount: number
  /** Number of matching granted project session rows (Bot chat only). */
  sessionCount: number
  /** True when the Bot chat should display a muted empty note for Project sessions. */
  showEmptySessionsNote: boolean
  /** True when the clickable "Reference files" browse entry row is displayed. */
  hasBrowseFilesEntry: boolean
  /** Number of workspace file/folder rows currently shown. */
  fileCount: number
  /** Number of matching browser tab rows. */
  browserTabCount: number
  /** True when at least one plugin mention group or searching/error note is shown. */
  pluginVisible: boolean
}

export interface MentionMenuLayout {
  /** Whether the upper delegation / Bot / project-session zone is shown. */
  showTopZone: boolean
  /** Whether the lower workspace resource zone ("Reference files", browser tabs, plugins) is shown. */
  showBottomZone: boolean
  /** Whether a clear visual divider separates the upper and lower zones. */
  showDivider: boolean
  /** Whether the "Reference files" group heading is shown above the file/folder rows. */
  showReferenceFilesHeading: boolean
  /** Whether the "Bots" sub-group is rendered inside the upper zone. */
  showBotsGroup: boolean
  /** Whether the "Delegate to agent" sub-group is rendered inside the upper zone. */
  showAgentsGroup: boolean
  /** Whether the "Project sessions" sub-group is rendered inside the upper zone (Bot chat only). */
  showSessionsGroup: boolean
}

/**
 * Decides which sections and dividers appear in the unified `@` popup menu so delegation / Bot /
 * project-session targets sit cleanly above a visual divider and "Reference files" workspace
 * resources sit below it without duplicate or orphaned dividers.
 */
export function resolveMentionMenuLayout(input: MentionMenuLayoutInput): MentionMenuLayout {
  if (input.fileBrowseMode) {
    return {
      showTopZone: false,
      showBottomZone: true,
      showDivider: false,
      showReferenceFilesHeading: true,
      showBotsGroup: false,
      showAgentsGroup: false,
      showSessionsGroup: false,
    }
  }

  const showSessionsGroup =
    input.inBotChat && (input.sessionCount > 0 || input.showEmptySessionsNote)
  const showBotsGroup = input.botCount > 0
  const showAgentsGroup = !input.inBotChat && input.agentCount > 0
  const showTopZone = showSessionsGroup || showBotsGroup || showAgentsGroup

  const hasFileSection = input.hasBrowseFilesEntry || input.fileCount > 0
  const showBottomZone = hasFileSection || input.browserTabCount > 0 || input.pluginVisible
  const showDivider = showTopZone && showBottomZone

  return {
    showTopZone,
    showBottomZone,
    showDivider,
    showReferenceFilesHeading: hasFileSection,
    showBotsGroup,
    showAgentsGroup,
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

/**
 * Lists direct top-level workspace directories (first, sorted) followed by top-level files
 * (sorted) for the "Reference files" browse view when no search characters have been typed yet.
 */
export function topLevelWorkspaceEntries(
  files: readonly string[],
  emptyFolders: readonly string[] = [],
  limit = 50,
): WorkspaceBrowseEntry[] {
  if (limit <= 0) return []
  const topFolders = new Set<string>()
  const topFiles = new Set<string>()

  for (const raw of files) {
    const normalized = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!normalized) continue
    const slash = normalized.indexOf('/')
    if (slash > 0) topFolders.add(normalized.slice(0, slash))
    else if (slash < 0) topFiles.add(normalized)
  }

  for (const raw of emptyFolders) {
    const normalized = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!normalized) continue
    const slash = normalized.indexOf('/')
    topFolders.add(slash > 0 ? normalized.slice(0, slash) : normalized)
  }

  const folders: WorkspaceBrowseEntry[] = [...topFolders]
    .sort((a, b) => a.localeCompare(b))
    .map((path) => ({ path, folder: true }))
  const rootFiles: WorkspaceBrowseEntry[] = [...topFiles]
    .sort((a, b) => a.localeCompare(b))
    .map((path) => ({ path, folder: false }))

  return [...folders, ...rootFiles].slice(0, limit)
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
    const formatted = item.folder && !trimmed.endsWith('/') ? `${trimmed}/` : trimmed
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
