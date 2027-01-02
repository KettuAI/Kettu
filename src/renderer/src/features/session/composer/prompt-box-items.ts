// Popover item row types, guards, stable keys, and selectable highlight helpers shared by `prompt-box.tsx`.

import type { ArtifactSummary } from '@shared/artifacts'
import type {
  GrantedBotSessionRow,
  MentionableSessionRow,
  SessionBrowseScope,
} from '@shared/bot-session-mentions'
import type { BotView } from '@shared/bots'
import type { MentionableHostRow } from '@shared/host-mentions'
import type { MentionBrowseFolder } from '@shared/mention-menu'
import type { MatchedModelMentionCandidate } from '@shared/model-mentions'
import type { SlashCommand } from '@shared/thread'
import type { GitHubRefRow } from './github-picker'
import type { BrowserTabMentionRow } from './mention-surfaces'
import { moveHighlight, type MentionRow } from './mentions'
import type { GitHubRefPickerState } from './use-github-ref-picker'
import type { MentionList } from './use-mention-list'
import type { PluginMentionGroup, PluginMentions, PluginRow } from './use-plugin-mentions'
import type { SelectableArtifactsNote } from './use-selectable-artifacts'

export type BotMentionRow = { kind: 'bot'; bot: BotView }
export type AssignModelEntryRow = { kind: 'assign_model_entry' }
export type ModelCandidateMentionRow = {
  kind: 'model_candidate'
  candidate: MatchedModelMentionCandidate
}
export type HostMentionRow = { kind: 'host'; host: MentionableHostRow }
export type BrowseHostsMentionRow = {
  kind: 'browse_hosts'
  totalCount: number
  moreCount?: number
}
export type BrowseSessionsMentionRow = {
  kind: 'browse_sessions'
  totalCount: number
  moreCount?: number
}
export type ProjectSessionMentionRow = {
  kind: 'project_session'
  session: GrantedBotSessionRow | MentionableSessionRow
}
export type BrowseFilesMentionRow = { kind: 'browse_files' }
/** `moreCount` is set on the row for the matches the first screen leaves out. */
export type BrowseArtifactsMentionRow = { kind: 'browse_artifacts'; moreCount?: number }
export type ArtifactMentionRow = { kind: 'artifact'; artifact: ArtifactSummary }

export const ASSIGN_MODEL_ENTRY_ROW: AssignModelEntryRow = { kind: 'assign_model_entry' }
export const BROWSE_FILES_ROW: BrowseFilesMentionRow = { kind: 'browse_files' }
export const BROWSE_ARTIFACTS_ROW: BrowseArtifactsMentionRow = { kind: 'browse_artifacts' }
export const HOST_INLINE_LIMIT = 4
export const SESSION_BROWSE_PAGE_SIZE = 40
export const ARTIFACT_BROWSE_PAGE_SIZE = 40
/** Matching artifacts shown beside the other groups while a query is typed. */
export const ARTIFACT_MATCHES = 4
export const NO_ARTIFACT_ROWS: ArtifactMentionRow[] = []
export const NO_KEYS: (string | null)[] = []

export type PopoverItem =
  | SlashCommand
  | BotMentionRow
  | AssignModelEntryRow
  | ModelCandidateMentionRow
  | HostMentionRow
  | BrowseHostsMentionRow
  | BrowseSessionsMentionRow
  | ProjectSessionMentionRow
  | BrowseFilesMentionRow
  | BrowseArtifactsMentionRow
  | ArtifactMentionRow
  | MentionRow
  | BrowserTabMentionRow
  | PluginRow
  | GitHubRefRow

/** What the `@` mention popover shows across inline model assignment, computers, sessions, Bots, and workspace resources. */
export interface MentionView extends MentionList {
  inBotChat: boolean
  hasProject: boolean
  currentProjectName: string | null
  fileBrowseMode: boolean
  hostBrowseMode: boolean
  sessionBrowseMode: boolean
  sessionBrowseScope: SessionBrowseScope
  showArchivedSessions: boolean
  /** Hosts are still searching their archived sessions for the query. */
  searchingArchived: boolean
  totalSessionsCount: number
  projectSessionsCount: number
  browseFolder: MentionBrowseFolder | null
  query: string
  hosts: HostMentionRow[]
  browseHostsOverflow: BrowseHostsMentionRow | null
  browseHosts: HostMentionRow[]
  browseSessionsEntry: BrowseSessionsMentionRow | null
  browseSessionsOverflow: BrowseSessionsMentionRow | null
  projectSessions: ProjectSessionMentionRow[]
  browseProjectSessions: ProjectSessionMentionRow[]
  browseOtherSessions: ProjectSessionMentionRow[]
  hasMoreBrowseSessions: boolean
  showEmptySessionsNote: boolean
  hasBotGrants: boolean
  sessionLimitNotice: boolean
  bots: BotMentionRow[]
  hasModelAssignEntry: boolean
  modelCandidates: ModelCandidateMentionRow[]
  browseFiles: boolean
  artifactBrowseMode: boolean
  artifactsEntry: BrowseArtifactsMentionRow | null
  artifacts: ArtifactMentionRow[]
  hasMoreArtifacts: boolean
  artifactsAvailable: number
  artifactsNote: SelectableArtifactsNote | null
  browserTabs: BrowserTabMentionRow[]
  plugins: PluginMentions
}

export interface MentionBrowseScope {
  start: number
  projectPath: string
  folder: MentionBrowseFolder | null
}

export interface SessionBrowseState {
  start: number
  scope: SessionBrowseScope
  showArchived: boolean
  visibleLimit: number
}

export interface ArtifactBrowseState {
  start: number
  visibleLimit: number
}

export type PopoverView =
  'slash' | { kind: 'mention'; view: MentionView } | { kind: 'hash'; view: GitHubRefPickerState }

export const isBotRow = (item: PopoverItem): item is BotMentionRow =>
  'kind' in item && item.kind === 'bot'
export const isAssignModelEntryRow = (item: PopoverItem): item is AssignModelEntryRow =>
  'kind' in item && item.kind === 'assign_model_entry'
export const isModelCandidateRow = (item: PopoverItem): item is ModelCandidateMentionRow =>
  'kind' in item && item.kind === 'model_candidate'
export const isHostRow = (item: PopoverItem): item is HostMentionRow =>
  'kind' in item && item.kind === 'host'
export const isBrowseHostsRow = (item: PopoverItem): item is BrowseHostsMentionRow =>
  'kind' in item && item.kind === 'browse_hosts'
export const isBrowseSessionsRow = (item: PopoverItem): item is BrowseSessionsMentionRow =>
  'kind' in item && item.kind === 'browse_sessions'
export const isProjectSessionRow = (item: PopoverItem): item is ProjectSessionMentionRow =>
  'kind' in item && item.kind === 'project_session'
export const isBrowseFilesRow = (item: PopoverItem): item is BrowseFilesMentionRow =>
  'kind' in item && item.kind === 'browse_files'
export const isBrowseArtifactsRow = (item: PopoverItem): item is BrowseArtifactsMentionRow =>
  'kind' in item && item.kind === 'browse_artifacts'
export const isArtifactRow = (item: PopoverItem): item is ArtifactMentionRow =>
  'kind' in item && item.kind === 'artifact'
export const isMentionRow = (item: PopoverItem): item is MentionRow => 'positions' in item
export const isBrowserTabRow = (item: PopoverItem): item is BrowserTabMentionRow =>
  'browserTab' in item
export const isPluginRow = (item: PopoverItem): item is PluginRow => 'plugin' in item
export const isGitHubRefRow = (item: PopoverItem): item is GitHubRefRow => 'githubRef' in item

export function isSelectablePopoverItem(item: PopoverItem): boolean {
  if (isHostRow(item) && !item.host.selectable) return false
  return !(isProjectSessionRow(item) && item.session.offline)
}

/** What a row is, whatever its place in the list; null for one that cannot be chosen. */
export function popoverItemKey(
  item: PopoverItem,
  plugins: PluginMentions | undefined,
  commandKeys: ReadonlyMap<SlashCommand, string>,
): string | null {
  if (!isSelectablePopoverItem(item)) return null
  if (isBotRow(item)) return `bot:${item.bot.id}`
  if (isHostRow(item)) return `host:${item.host.key}`
  if (isModelCandidateRow(item)) {
    const { agentId, modelId, defaultEffort } = item.candidate
    return `model:${agentId}\0${modelId}\0${defaultEffort ?? ''}`
  }
  if (isProjectSessionRow(item)) {
    return `session:${item.session.clientHostId ?? ''}:${item.session.sessionId}`
  }
  if (isArtifactRow(item)) return `artifact:${item.artifact.id}`
  if (isMentionRow(item)) {
    return `${item.folder ? 'folder' : 'file'}:${item.rootPath ?? ''}\0${item.path}`
  }
  if (isBrowserTabRow(item)) return `tab:${item.id}`
  if (isPluginRow(item)) {
    const group = plugins?.groups[item.group]
    return `plugin:${group?.source.pluginId}:${group?.decl.id}:${item.item.id}`
  }
  if (isGitHubRefRow(item)) {
    return `ref:${item.item.owner}/${item.item.repo}:${item.item.kind}:${item.item.number}`
  }
  if (
    isAssignModelEntryRow(item) ||
    isBrowseHostsRow(item) ||
    isBrowseSessionsRow(item) ||
    isBrowseFilesRow(item) ||
    isBrowseArtifactsRow(item)
  ) {
    return item.kind
  }
  return `command:${commandKeys.get(item)}`
}

export function firstSelectablePopoverIndex(items: readonly PopoverItem[]): number {
  return items.findIndex(isSelectablePopoverItem)
}

export function moveSelectablePopoverHighlight(
  items: readonly PopoverItem[],
  current: number,
  key: 'ArrowDown' | 'ArrowUp',
): number {
  if (items.length === 0) return -1
  let next = current
  for (let i = 0; i < items.length; i++) {
    next = moveHighlight(next, items.length, key)
    if (isSelectablePopoverItem(items[next]!)) return next
  }
  return current
}

/** A source with no items still shows a line when it is searching or failed. */
export const shownNote = (group: PluginMentionGroup) => group.error !== null || group.searching
