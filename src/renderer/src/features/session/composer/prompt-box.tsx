import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { Popover } from '@base-ui/react/popover'
import { SparklesIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { ATTACHMENT_LIMIT } from '@shared/attachments'
import { SESSION_MENTION_LIMIT, type GrantedBotSessionRow } from '@shared/bot-session-mentions'
import {
  resolveEmptyBackspaceAttachment,
  resolveVisibleAttachmentHiddenKeys,
} from '@shared/composer-attachments'
import {
  clearMentionQuery,
  filterMentionableBots,
  mentionBrowseRestoreKey,
  parentMentionBrowseFolder,
  resolveMentionArrowNavigation,
  resolveMentionMenuLayout,
  type MentionBrowseFolder,
  type MentionSpan,
} from '@shared/mention-menu'
import {
  MODEL_MENTION_LIMIT,
  type MatchedModelMentionCandidate,
  type ModelMentionRef,
} from '@shared/model-mentions'
import { resolvePromptBoxBotId } from '@shared/sidebar-drafts'
import { isSkillCommand, type AgentId, type SlashCommand } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { Spinner } from '@renderer/components/ui/spinner'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { Glyph } from '@renderer/features/shell/glyph'
import { SWARM_ICON } from '@renderer/features/swarm/swarm-icon'
import { isMultiAgentSlashCommand } from '@renderer/features/swarm/swarm-model'
import '@renderer/features/swarm/swarm.css'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { isWeb, menuCollisionPadding } from '@renderer/lib/platform'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { cn } from '@renderer/lib/utils'
import { PLUGIN_REF_LIMITS } from '@shared/plugin-refs'
import type { BotView } from '@shared/bots'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { HostFolderDialog } from '@renderer/features/session/new-session/host-folder-dialog'
import { parentOf } from '@renderer/features/session/new-session/host-folders'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { draftAttachments } from '@renderer/stores/attachments'
import { sortedBots, useBotsStore } from '@renderer/stores/bots'
import { rememberReferenceSummary, useGitStore } from '@renderer/stores/git'
import { useOtherHost } from '@renderer/stores/hosts'
import {
  collectProjectGitHubRepos,
  findProjectForRepoPath,
  resolveActiveRepository,
} from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { loadKettuCommands } from '@renderer/stores/kettu-commands'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { useWebHostStore } from '@renderer/stores/web-host'
import { TextDialog, type TextDialogTarget } from '../attachments/text-dialog'
import { ArtifactPickerPopover, AttachedArtifactChips } from './artifact-picker'
import { useArtifactDrop } from './artifact-drop'
import { AttachmentTray } from './attachment-tray'
import { attachHostFiles, attachHostFolder, attachMention, removeAttachment } from './attachments'
import { BrowserAnnotationChips } from './browser-annotation-chips'
import { HostFilePickerDialog } from './host-file-picker-dialog'
import { DelegateAgentPickerPopover, DelegateRecipientChip } from './delegate-picker'
import { setDraftDelegateTarget, type DelegateTarget } from './delegation'
import { ComposerEditor } from './editor'
import {
  formatGitHubRefInsertion,
  hashPickerShown,
  hashRefAt,
  replaceHashRef,
  type GitHubRefRow,
} from './github-picker'
import { GitHubRefFooter, GitHubRefHeading, GitHubRefItem } from './github-ref-popover'
import {
  AssignModelEntryItem,
  BrowseFilesMentionItem,
  BrowserTabMentionItem,
  MentionDivider,
  MentionFooter,
  MentionHeading,
  MentionItem,
  ModelCandidateMentionItem,
  PluginGroupHeading,
  PluginGroupNote,
  PluginItem,
  ProjectSessionMentionItem,
} from './mention-popover'
import {
  ModelAssignPopover,
  ModelChipModePopover,
  type ModelAssignInitialValue,
} from './model-assign-picker'
import {
  addDraftModelMention,
  resolveModelMentionMetadata,
  resolveTargetAgentModes,
  updateDraftModelMention,
  useModelAssignAgents,
  useModelMentionCandidates,
  useParentPermissionContext,
  type AddModelMentionInput,
} from './model-mentions'
import { useMentionBrowserTabs, type BrowserTabMentionRow } from './mention-surfaces'
import {
  disambiguateMentionDirs,
  mentionAttachName,
  mentionAt,
  mentionInsertName,
  mentionShown,
  moveHighlight,
  popoverKey,
  replaceMention,
  type MentionRow,
} from './mentions'
import {
  POPOVER_SIDE_OFFSET,
  resolvePopoverPlacement,
  viewportBounds,
  type PopoverKind,
  type PopoverSide,
} from './popover-position'
import { usePromptChips } from './prompt-chips'
import { ResizeGrip } from './resize-grip'
import { commandSourceName } from './command-source'
import {
  applySlashChoice,
  keepsCompletedSlash,
  orderSlashMatches,
  slashAt,
  SlashPopoverTracker,
  type CompletedSlash,
} from './slash'
import { slashKeys } from './slash-list'
import { addDraftMention } from './plugin-mentions'
import { addDraftSessionMention, useBotGrantedSessions } from './session-mentions'
import { useGitHubRefPicker, type GitHubRefPickerState } from './use-github-ref-picker'
import { useMentionList, type MentionList } from './use-mention-list'
import {
  usePluginMentions,
  type PluginMentionGroup,
  type PluginMentions,
  type PluginRow,
} from './use-plugin-mentions'
import { useBoxText, type PromptBoxState } from './use-prompt-box'

// The box both composers share, the session's and New session's: the text with its slash, `@`,
// and `#` popovers and the attachments, kept in a draft, inside the Chat Composer's writing area.
// What sends, and how, is each one's own.

type BotMentionRow = { kind: 'bot'; bot: BotView }
type AssignModelEntryRow = { kind: 'assign_model_entry' }
type ModelCandidateMentionRow = { kind: 'model_candidate'; candidate: MatchedModelMentionCandidate }
type ProjectSessionMentionRow = { kind: 'project_session'; session: GrantedBotSessionRow }
type BrowseFilesMentionRow = { kind: 'browse_files' }
const ASSIGN_MODEL_ENTRY_ROW: AssignModelEntryRow = { kind: 'assign_model_entry' }
const BROWSE_FILES_ROW: BrowseFilesMentionRow = { kind: 'browse_files' }

type PopoverItem =
  | SlashCommand
  | BotMentionRow
  | AssignModelEntryRow
  | ModelCandidateMentionRow
  | ProjectSessionMentionRow
  | BrowseFilesMentionRow
  | MentionRow
  | BrowserTabMentionRow
  | PluginRow
  | GitHubRefRow

/** What the `@` mention popover shows across inline model assignment, Bots/sessions, and workspace resources. */
interface MentionView extends MentionList {
  inBotChat: boolean
  fileBrowseMode: boolean
  browseFolder: MentionBrowseFolder | null
  query: string
  projectSessions: ProjectSessionMentionRow[]
  showEmptySessionsNote: boolean
  hasBotGrants: boolean
  bots: BotMentionRow[]
  hasModelAssignEntry: boolean
  modelCandidates: ModelCandidateMentionRow[]
  browseFiles: boolean
  browserTabs: BrowserTabMentionRow[]
  plugins: PluginMentions
}

interface MentionBrowseScope {
  start: number
  projectPath: string
  folder: MentionBrowseFolder | null
}

type PopoverView =
  'slash' | { kind: 'mention'; view: MentionView } | { kind: 'hash'; view: GitHubRefPickerState }

/** Why there are no commands to list yet: none reported so far, or no project chosen. */
export type SlashNote = 'loading' | 'chooseProject'

const isBotRow = (item: PopoverItem): item is BotMentionRow => 'kind' in item && item.kind === 'bot'
const isAssignModelEntryRow = (item: PopoverItem): item is AssignModelEntryRow =>
  'kind' in item && item.kind === 'assign_model_entry'
const isModelCandidateRow = (item: PopoverItem): item is ModelCandidateMentionRow =>
  'kind' in item && item.kind === 'model_candidate'
const isProjectSessionRow = (item: PopoverItem): item is ProjectSessionMentionRow =>
  'kind' in item && item.kind === 'project_session'
const isBrowseFilesRow = (item: PopoverItem): item is BrowseFilesMentionRow =>
  'kind' in item && item.kind === 'browse_files'
const isMentionRow = (item: PopoverItem): item is MentionRow => 'positions' in item
const isBrowserTabRow = (item: PopoverItem): item is BrowserTabMentionRow => 'browserTab' in item
const isPluginRow = (item: PopoverItem): item is PluginRow => 'plugin' in item
const isGitHubRefRow = (item: PopoverItem): item is GitHubRefRow => 'githubRef' in item

function firstSelectablePopoverIndex(items: readonly PopoverItem[]): number {
  return items.length > 0 ? 0 : -1
}

function moveSelectablePopoverHighlight(
  items: readonly PopoverItem[],
  current: number,
  key: 'ArrowDown' | 'ArrowUp',
): number {
  return moveHighlight(current, items.length, key)
}

/** A source with no items still shows a line when it is searching or failed. */
const shownNote = (group: PluginMentionGroup) => group.error !== null || group.searching

// Confine the portaled popup to the viewport instead of clipping ancestors such as New session's
// ColumnScroller, which starts below the top bar.
const VIEWPORT_BOUNDARY: Element[] = []
// Side placement is decided by `resolvePopoverPlacement` so normal New session boxes stay clear of
// Send while tall composers fall back to the trigger line; `align: 'shift'` keeps mentions in view.
const POPOVER_COLLISION_AVOIDANCE = {
  side: 'none',
  align: 'shift',
  fallbackAxisSide: 'none',
} as const

/** External store for active IME composition state so `useSyncExternalStore` commits atomically with `BoxText`. */
class CompositionStore {
  private readonly listeners = new Set<() => void>()
  public current: { open: boolean } | null = null

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  set(next: { open: boolean } | null): void {
    if (this.current === next) return
    this.current = next
    for (const listener of this.listeners) listener()
  }
}

const getNullComposition = (): null => null

/** The prompt box: what shows on its top edge, the attachments, then the text and its popovers. */
export const PromptBox = memo(function PromptBox({
  box,
  agentId,
  hostId,
  agentName,
  commands,
  commandsNote = null,
  onSlashTyped,
  placeholder,
  suggestion = null,
  label,
  size,
  top,
  botId = null,
  canDelegate = false,
  canAssignModel,
  showBotDirectHint = false,
  onDelegateSelect,
  onKeyDown,
}: {
  box: PromptBoxState
  agentId: AgentId | null
  /** The host the agent is on, null for this computer. */
  hostId: string | null
  agentName: string
  commands: SlashCommand[]
  /** Said in the slash list while it has no commands, which then shows only this line. */
  commandsNote?: SlashNote | null
  /** Called when the user opens a `/` slash word, allowing draft composers to refresh agent commands. */
  onSlashTyped?: () => void
  placeholder: string
  /** A guess at the next message, offered in place of the placeholder; Tab fills it in. */
  suggestion?: string | null
  label: string
  /** 文本区最小高度、内边距与行高（支持 CSS 长度或无单位行高比例）。 */
  size: { minHeight: string; padding: string; lineHeight?: string }
  /** What the box shows before the attachments, such as a notice. */
  top?: ReactNode
  /** Owning Bot id when this composer belongs to a Bot chat; inferred automatically if omitted. */
  botId?: string | null
  /** Whether this composer can delegate tasks to another agent via the `+` menu. */
  canDelegate?: boolean
  /** Whether this composer offers inline `@` agent & model assignment chips (defaults to `canDelegate`). */
  canAssignModel?: boolean
  /** 普通会话中是否在 `@` 面板 Bots 分组标题旁展示「句首 `@` 直达 Bot」轻提示。 */
  showBotDirectHint?: boolean
  /** Called after a delegation recipient is picked from the popover. */
  onDelegateSelect?: (target: DelegateTarget) => void
  /** A key the popovers left to the composer, which calls preventDefault on one it takes. */
  onKeyDown: (event: KeyboardEvent, state?: { popoverOpen: boolean }) => void
}) {
  const { t } = useTranslation('composer')
  const {
    draft,
    projectPath,
    disabled,
    attachmentsDisabled,
    source,
    attachments,
    update,
    editor,
    setCaret,
  } = box
  // The `/` whose list Esc or leaving the box closed.
  const [slashDismissed, setSlashDismissed] = useState<number | null>(null)
  // The slash token just chosen from the list, kept suppressed if selection lands on its edge or
  // the user deletes its trailing space before deleting the chip itself.
  const [completedSlash, setCompletedSlash] = useState<CompletedSlash | null>(null)
  // The `@` whose popover Esc or a click elsewhere closed.
  const [mentionDismissed, setMentionDismissed] = useState<number | null>(null)
  // The `#` whose GitHub reference picker Esc or a click elsewhere closed.
  const [hashDismissed, setHashDismissed] = useState<number | null>(null)
  const [compositionStore] = useState(() => new CompositionStore())
  const [slashTracker] = useState(() => new SlashPopoverTracker(draft, source.text, source.caret))
  const [popover, setPopover] = useState<PopoverView | null>(null)
  const [viewing, setViewing] = useState<TextDialogTarget | null>(null)
  const otherHost = useOtherHost(hostId)
  const webHost = useWebHostStore((s) => s.host)
  const remoteFolderTarget = hostId !== null ? otherHost : isWeb ? webHost : null
  const remoteHostName = remoteFolderTarget?.name?.trim() || undefined
  const remoteHostPlatform = remoteFolderTarget?.platform ?? null
  const initialRemoteFolder = useMemo(() => {
    if (box.noProject || !remoteHostPlatform) return undefined
    const candidate = box.artifactProjectPath ?? box.projectPath
    if (!candidate) return undefined
    if (hostOfPath(candidate) !== hostId) return undefined
    const raw = hostPath(candidate)
    return parentOf(raw, remoteHostPlatform, false) ?? raw
  }, [box.artifactProjectPath, box.noProject, box.projectPath, hostId, remoteHostPlatform])
  const initialRemoteFileFolder = useMemo(() => {
    if (box.noProject) return undefined
    const candidate = box.projectPath ?? box.artifactProjectPath
    if (!candidate) return undefined
    if (hostOfPath(candidate) !== hostId) return undefined
    return hostPath(candidate)
  }, [box.artifactProjectPath, box.noProject, box.projectPath, hostId])
  // The highlighted row, for the list `list` names.
  const [highlight, setHighlight] = useState({ list: '', index: 0 })
  const group = useRef<HTMLDivElement>(null)
  useArtifactDrop(group, draft, hostId, disabled)
  const popup = useRef<HTMLDivElement>(null)
  const listId = useId()
  const projects = useProjectsStore((s) => s.projects)
  const ownerProject = useMemo(
    () =>
      !box.noProject && projectPath ? findProjectForRepoPath(projects, projectPath) : undefined,
    [box.noProject, projectPath, projects],
  )
  const ownerPath = ownerProject?.path ?? null
  const githubReposKey = useGitStore((s) => {
    if (box.noProject || !projectPath) return ''
    const summaries = ownerPath ? s.repositories[ownerPath] : undefined
    const selectedRepo = ownerPath ? s.selectedRepo[ownerPath] : undefined
    const activeRepoRoot = resolveActiveRepository({
      project: ownerProject,
      summaries,
      sessionFolder: projectPath,
      selectedRepo,
    })
    const { repos, currentRepo } = collectProjectGitHubRepos({
      project: ownerProject,
      sessionFolder: projectPath,
      activeRepoRoot,
      statusMap: s.status,
      summaries,
    })
    const cur = currentRepo ? `${currentRepo.owner}/${currentRepo.repo}` : ''
    return `${cur}\0${repos.map((r) => `${r.owner}/${r.repo}`).join(',')}`
  })
  const { githubRepos, currentGitHubRepo } = useMemo(() => {
    if (!githubReposKey) return { githubRepos: [], currentGitHubRepo: null }
    const sep = githubReposKey.indexOf('\0')
    const curStr = githubReposKey.slice(0, sep)
    const listStr = githubReposKey.slice(sep + 1)
    const parse = (raw: string) => {
      const slash = raw.indexOf('/')
      return slash > 0 ? { owner: raw.slice(0, slash), repo: raw.slice(slash + 1) } : null
    }
    return {
      currentGitHubRepo: curStr ? parse(curStr) : null,
      githubRepos: listStr
        ? listStr
            .split(',')
            .map(parse)
            .filter((item): item is { owner: string; repo: string } => item !== null)
        : [],
    }
  }, [githubReposKey])
  const hasGitHubRepos = githubRepos.length > 0

  // Derive composition state via `useSyncExternalStore` subscribed to `source` and composition
  // start/end so ordinary IME typing causes zero re-renders while `@`/`#` triggers commit
  // atomically on SyncLane alongside `useBoxText` (preventing a one-frame popover flash).
  const subscribeComposition = useCallback(
    (listener: () => void) => {
      const unsubscribeSource = source.subscribe(listener)
      const unsubscribeComposition = compositionStore.subscribe(listener)
      return () => {
        unsubscribeSource()
        unsubscribeComposition()
      }
    },
    [source, compositionStore],
  )
  const composition = useSyncExternalStore(
    subscribeComposition,
    () => {
      const active = compositionStore.current
      if (!active) return null
      return mentionAt(source.text, source.caret) !== null ||
        (hasGitHubRepos && hashRefAt(source.text, source.caret) !== null)
        ? active
        : null
    },
    getNullComposition,
  )

  // Read from the text as values, so a key or a caret move renders the box only when one changes.
  const completedAlive = useBoxText(box, (text, caret) =>
    keepsCompletedSlash(text, completedSlash, slashAt(text, caret)),
  )
  if (completedSlash !== null && !completedAlive) setCompletedSlash(null)
  const effectiveCompletedSlash = completedAlive ? completedSlash : null
  const slashKey = useBoxText(box, (text, caret) => {
    const found = slashTracker.sync(draft, text, caret, commands, effectiveCompletedSlash)
    return found ? `${found.start}:${found.query}` : null
  })
  const slash = useMemo(() => {
    if (slashKey === null) return null
    const colon = slashKey.indexOf(':')
    return { start: Number(slashKey.slice(0, colon)), query: slashKey.slice(colon + 1) }
  }, [slashKey])
  // The user's own folder is read as the list opens, since nothing tells the host it changed.
  const slashTyped = slash !== null
  const fireSlashTyped = useEffectEvent(() => {
    onSlashTyped?.()
  })
  useEffect(() => {
    if (!slashTyped) return
    void loadKettuCommands(hostId)
    fireSlashTyped()
  }, [slashTyped, hostId])
  if (slashDismissed !== null && slash?.start !== slashDismissed) setSlashDismissed(null)
  const slashMatches = useMemo(
    () => (slash === null ? [] : orderSlashMatches(commands, slash.query)),
    [slash, commands],
  )
  const multiAgentCount = useMemo(
    () => slashMatches.filter(isMultiAgentSlashCommand).length,
    [slashMatches],
  )
  const commandKeys = useMemo(() => slashKeys(commands), [commands])
  const slashOpen = slash !== null && slashMatches.length > 0 && slash.start !== slashDismissed
  // Only a `/` that starts the text, so a path typed later in a sentence opens nothing.
  const slashNote =
    slash?.start === 0 && commands.length === 0 && slashDismissed !== 0 ? commandsNote : null
  // The line it last said, kept so the popup fades out as it was.
  const [noteShown, setNoteShown] = useState<SlashNote | null>(null)
  if (slashNote !== null && slashNote !== noteShown) setNoteShown(slashNote)
  if (slashOpen && noteShown !== null) setNoteShown(null)

  const mentionKey = useBoxText(box, (text, caret) => {
    const found = mentionAt(text, caret)
    return found ? `${found.start}:${found.query}` : null
  })
  const mention = useMemo(() => {
    if (mentionKey === null) return null
    const colon = mentionKey.indexOf(':')
    return { start: Number(mentionKey.slice(0, colon)), query: mentionKey.slice(colon + 1) }
  }, [mentionKey])
  if (mentionDismissed !== null && mention?.start !== mentionDismissed) setMentionDismissed(null)
  const shown = mentionShown(mention, mentionDismissed, composition)

  // Detect whether this composer is in a Bot chat (either an existing `bot_main` session or an
  // empty Bot composer keyed with `bot:<botId>` / `bot:<botId>:<chatId>`).
  const sessionBotId = useSessionsStore((s) => {
    if (!box.sessionId) return null
    const summary = s.byId[box.sessionId]
    return summary?.origin === 'bot_main' ? (summary.bot?.botId ?? null) : null
  })
  const activeBotId = useMemo(
    () => resolvePromptBoxBotId({ botId, sessionBotId, draft }),
    [botId, sessionBotId, draft],
  )
  const inBotChat = activeBotId !== null

  // Tracks active "Reference files" browse mode and current drilled-in folder for this `@` trigger.
  const [browseScope, setBrowseScope] = useState<MentionBrowseScope | null>(null)
  const [highlightTarget, setHighlightTarget] = useState<string | null>(null)
  const canBrowseFiles = !box.noProject && projectPath !== null
  if (
    browseScope !== null &&
    (!shown ||
      !canBrowseFiles ||
      mention?.start !== browseScope.start ||
      projectPath !== browseScope.projectPath)
  ) {
    setBrowseScope(null)
    if (highlightTarget !== null) setHighlightTarget(null)
  } else if (!shown && highlightTarget !== null) {
    setHighlightTarget(null)
  }
  const fileBrowseMode =
    shown &&
    canBrowseFiles &&
    mention !== null &&
    browseScope !== null &&
    browseScope.start === mention.start &&
    browseScope.projectPath === projectPath
  const browseFolder = fileBrowseMode ? browseScope.folder : null

  const effectiveCanAssignModel = (canAssignModel ?? canDelegate) && !disabled
  const [modelAssignState, setModelAssignState] = useState<
    | {
        mode: 'insert'
        mention: MentionSpan
        initial: ModelAssignInitialValue | null
      }
    | {
        mode: 'edit'
        chipId: string
        anchor: HTMLElement
        initial: ModelAssignInitialValue
      }
    | null
  >(null)
  const [chipModePopover, setChipModePopover] = useState<{
    chipId: string
    targetAgentId: AgentId
    selectedModeId: string | null
    anchor: HTMLElement
  } | null>(null)
  const assignAgents = useModelAssignAgents({
    sessionId: box.sessionId,
    hostId,
    enabled:
      effectiveCanAssignModel && (shown || modelAssignState !== null || chipModePopover !== null),
  })
  const modelCandidates = useModelMentionCandidates({
    hostId,
    agents: assignAgents.agents,
    query: shown && !fileBrowseMode ? mention!.query : null,
    enabled: effectiveCanAssignModel,
  })
  const modelCandidateRows = useMemo<ModelCandidateMentionRow[]>(
    () => modelCandidates.map((candidate) => ({ kind: 'model_candidate', candidate })),
    [modelCandidates],
  )
  const hasModelAssignEntry =
    effectiveCanAssignModel &&
    !fileBrowseMode &&
    mention?.query === '' &&
    assignAgents.agents.length > 0
  const { parentAgentId, parentConfig } = useParentPermissionContext({
    sessionId: box.sessionId,
    agentId,
    hostId,
  })
  const { providers: hostProviders, configs: hostProviderConfigs } = useHostModelProviders(hostId)
  const grantedSessions = useBotGrantedSessions(
    activeBotId,
    shown && !fileBrowseMode ? mention!.query : null,
    box.sessionId,
  )
  const projectSessionRows = useMemo<ProjectSessionMentionRow[]>(
    () => grantedSessions.rows.map((session) => ({ kind: 'project_session', session })),
    [grantedSessions.rows],
  )
  const botsById = useBotsStore((s) => (shown && !fileBrowseMode ? s.byId : null))
  const botRows = useMemo<BotMentionRow[]>(() => {
    if (!shown || !mention || fileBrowseMode || !botsById) return []
    const limit =
      mention.query.trim() === '' &&
      (hasModelAssignEntry || modelCandidateRows.length > 0 || projectSessionRows.length > 0)
        ? 4
        : 6
    return filterMentionableBots(sortedBots(botsById), {
      activeBotId,
      query: mention.query,
      limit,
    }).map((bot) => ({ kind: 'bot', bot }))
  }, [
    shown,
    mention,
    fileBrowseMode,
    botsById,
    activeBotId,
    hasModelAssignEntry,
    modelCandidateRows.length,
    projectSessionRows.length,
  ])
  const files = useMentionList(
    draft,
    projectPath,
    shown ? mention!.query : null,
    fileBrowseMode,
    browseFolder,
  )
  const browseFiles = !fileBrowseMode && canBrowseFiles && mention?.query === ''
  const showEmptySessionsNote =
    inBotChat && !fileBrowseMode && mention?.query === '' && projectSessionRows.length === 0
  const browserTabs = useMentionBrowserTabs(
    box.sidePanel,
    shown && !fileBrowseMode ? mention!.query : null,
  )
  const plugins = usePluginMentions(hostId, shown && !fileBrowseMode ? mention!.query : null)
  const mentions = useMemo<MentionView>(
    () => ({
      ...files,
      inBotChat,
      fileBrowseMode,
      browseFolder,
      query: shown && mention ? mention.query : '',
      projectSessions: projectSessionRows,
      showEmptySessionsNote,
      hasBotGrants: grantedSessions.hasGrants,
      bots: botRows,
      hasModelAssignEntry,
      modelCandidates: modelCandidateRows,
      browseFiles,
      browserTabs,
      plugins,
    }),
    [
      files,
      inBotChat,
      fileBrowseMode,
      browseFolder,
      shown,
      mention,
      projectSessionRows,
      showEmptySessionsNote,
      grantedSessions.hasGrants,
      botRows,
      hasModelAssignEntry,
      modelCandidateRows,
      browseFiles,
      browserTabs,
      plugins,
    ],
  )
  const filesReady =
    !!files.files &&
    !(files.files.error && !files.files.paths.length && !files.files.folders.length)
  // With nothing typed it shows the clean assignment entry / Bot / session top zone and
  // "Reference files" entry below a divider; typed, only while something matches.
  const mentionOpen =
    shown &&
    modelAssignState === null &&
    (fileBrowseMode ||
      botRows.length > 0 ||
      hasModelAssignEntry ||
      modelCandidateRows.length > 0 ||
      projectSessionRows.length > 0 ||
      showEmptySessionsNote ||
      browseFiles ||
      (!inBotChat && files.noProject) ||
      files.used ||
      files.rows.length > 0 ||
      browserTabs.length > 0 ||
      plugins.visible ||
      (mention!.query !== '' && canBrowseFiles && !filesReady))

  const hashKey = useBoxText(box, (text, caret) => {
    if (!hasGitHubRepos) return null
    const found = hashRefAt(text, caret)
    return found ? `${found.start}:${found.query}` : null
  })
  const hash = useMemo(() => {
    if (hashKey === null) return null
    const colon = hashKey.indexOf(':')
    return { start: Number(hashKey.slice(0, colon)), query: hashKey.slice(colon + 1) }
  }, [hashKey])
  if (hashDismissed !== null && hash?.start !== hashDismissed) setHashDismissed(null)
  const hashShown = hasGitHubRepos && hashPickerShown(hash, hashDismissed, composition)
  const githubRefs = useGitHubRefPicker(
    hostId,
    githubRepos,
    hashShown ? hash!.query : null,
    currentGitHubRepo,
  )
  const hashOpen = hashShown

  const mentionPopover = useMemo<PopoverView>(
    () => ({ kind: 'mention', view: mentions }),
    [mentions],
  )
  const hashPopover = useMemo<PopoverView>(() => ({ kind: 'hash', view: githubRefs }), [githubRefs])

  // What the popup shows, kept after it closes so it fades out as it was.
  const showing: PopoverView | null =
    slashOpen || slashNote
      ? 'slash'
      : mentionOpen
        ? mentionPopover
        : hashOpen
          ? hashPopover
          : popover
  if (showing !== popover) setPopover(showing)
  // Keep the trigger index (`@`, `#`, or `/`) so the popup stays put while it fades out.
  const [atStart, setAtStart] = useState(0)
  if (mentionOpen && mention!.start !== atStart) setAtStart(mention!.start)
  const [hashStart, setHashStart] = useState(0)
  if (hashOpen && hash!.start !== hashStart) setHashStart(hash!.start)
  const [slashStart, setSlashStart] = useState(0)
  if (slashOpen && slash!.start !== slashStart) setSlashStart(slash!.start)
  else if (slashNote !== null && slash && slash.start !== slashStart) setSlashStart(slash.start)
  const listing = showing !== 'slash' && showing?.kind === 'mention' ? showing.view : null
  const hashListing = showing !== 'slash' && showing?.kind === 'hash' ? showing.view : null
  const open = slashOpen || slashNote !== null || mentionOpen || hashOpen
  const mentionLayout = listing
    ? resolveMentionMenuLayout({
        inBotChat: listing.inBotChat,
        fileBrowseMode: listing.fileBrowseMode,
        botCount: listing.bots.length,
        agentCount: 0,
        hasModelAssignEntry: listing.hasModelAssignEntry,
        modelCandidateCount: listing.modelCandidates.length,
        sessionCount: listing.projectSessions.length,
        showEmptySessionsNote: listing.showEmptySessionsNote,
        hasBrowseFilesEntry: listing.browseFiles,
        fileCount: listing.rows.length,
        browserTabCount: listing.browserTabs.length,
        pluginVisible: listing.plugins.rows.length > 0 || listing.plugins.groups.some(shownNote),
      })
    : null
  const rows: PopoverItem[] =
    showing === 'slash'
      ? slashMatches
      : listing
        ? listing.fileBrowseMode
          ? [...listing.rows]
          : [
              ...(listing.inBotChat ? listing.projectSessions : []),
              ...(listing.hasModelAssignEntry ? [ASSIGN_MODEL_ENTRY_ROW] : []),
              ...listing.modelCandidates,
              ...listing.bots,
              ...(listing.browseFiles ? [BROWSE_FILES_ROW] : []),
              ...listing.rows,
              ...listing.browserTabs,
              ...listing.plugins.rows,
            ]
        : hashListing
          ? hashListing.rows
          : []
  const popoverKind: PopoverKind =
    showing === 'slash' ? 'slash' : showing?.kind === 'hash' ? 'hash' : 'mention'
  const triggerStart =
    popoverKind === 'slash' ? slashStart : popoverKind === 'hash' ? hashStart : atStart
  const popoverCompact =
    (popoverKind === 'slash' && rows.length === 0 && noteShown !== null) ||
    (popoverKind === 'hash' && rows.length === 0)
  const [popoverSide, setPopoverSide] = useState<PopoverSide>('top')
  // Bumped when the editor's inner scroller moves while open so Floating UI re-reads the line.
  const [scrollTick, setScrollTick] = useState(0)
  useEffect(() => {
    if (!open) return
    const scroller = editor.current?.scrollElement()
    if (!scroller) return
    let frame = 0
    const onScroll = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        setScrollTick((n) => n + 1)
      })
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', onScroll)
      cancelAnimationFrame(frame)
    }
  }, [open, editor])
  const measurePlacement = useCallback(() => {
    const boxRect = group.current?.getBoundingClientRect() ?? new DOMRect()
    const triggerRect = editor.current?.rectOf(triggerStart) ?? null
    return resolvePopoverPlacement({
      kind: popoverKind,
      box: boxRect,
      trigger: triggerRect,
      viewport: viewportBounds(window.innerHeight, menuCollisionPadding),
      sideOffset: POPOVER_SIDE_OFFSET,
      compact: popoverCompact,
    })
  }, [editor, popoverCompact, popoverKind, triggerStart])
  useLayoutEffect(() => {
    if (!open) return
    const sync = () => {
      const next = measurePlacement()
      setPopoverSide((current) => (current === next.side ? current : next.side))
    }
    sync()
  }, [open, measurePlacement, scrollTick])
  const popoverAnchor = useMemo(() => {
    // Reading `scrollTick` makes a new virtual anchor on inner editor scrolls so Base UI updates.
    const tick = scrollTick
    return {
      getBoundingClientRect: () => {
        void tick
        const next = measurePlacement()
        setPopoverSide((current) => (current === next.side ? current : next.side))
        return new DOMRect(next.anchor.x, next.anchor.y, next.anchor.width, next.anchor.height)
      },
      get contextElement() {
        return group.current ?? undefined
      },
    }
  }, [measurePlacement, scrollTick])
  // A list opens, and a new query or folder starts, on its first selectable row (or restored parent folder).
  const browseFolderKey = browseFolder ? `${browseFolder.rootPath ?? ''}\0${browseFolder.path}` : ''
  const listKey = slashOpen
    ? `/${slash.start}:${slash.query}`
    : mentionOpen
      ? `@${mention!.start}:${mention!.query}${fileBrowseMode ? `:browse:${browseFolderKey}` : ''}`
      : hashOpen
        ? `#${hash!.start}:${hash!.query}`
        : ''
  const defaultIndex = firstSelectablePopoverIndex(rows)
  const restoredIndex = highlightTarget
    ? rows.findIndex((item) =>
        highlightTarget === 'browse_files'
          ? isBrowseFilesRow(item)
          : isMentionRow(item) && item.folder && mentionBrowseRestoreKey(item) === highlightTarget,
      )
    : -1
  if (highlight.list !== listKey) {
    const nextIndex = restoredIndex >= 0 ? restoredIndex : Math.max(0, defaultIndex)
    setHighlight({ list: listKey, index: nextIndex })
    if (highlightTarget !== null && (restoredIndex >= 0 || mention?.query !== '')) {
      setHighlightTarget(null)
    }
  } else if (highlightTarget !== null && restoredIndex >= 0) {
    setHighlight({ list: listKey, index: restoredIndex })
    setHighlightTarget(null)
  }
  const active =
    rows.length === 0
      ? -1
      : highlight.index >= 0 && highlight.index < rows.length
        ? highlight.index
        : defaultIndex
  const mentionRows = listing?.rows
  const mentionDisambiguations = useMemo(
    () => (mentionRows && mentionRows.length > 1 ? disambiguateMentionDirs(mentionRows) : null),
    [mentionRows],
  )
  const hasDuplicateMentions = (mentionDisambiguations?.size ?? 0) > 0
  const activeItem = active >= 0 ? rows[active] : undefined
  const activeMentionRow = activeItem && isMentionRow(activeItem) ? activeItem : null
  const optionId = (index: number) => `${listId}-${index}`
  useLayoutEffect(() => {
    if (open && active >= 0)
      document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, active, listId])
  const choose = (row: MentionRow) => {
    if (!mention || !projectPath) return
    // In text-only mode insert the project-relative path without creating a draft attachment so
    // the mention stays a clickable file chip while keeping attachments empty.
    const inserted = mentionInsertName(
      attachmentsDisabled ? { ...row, disambiguate: true } : row,
      projectPath,
    )
    const next = replaceMention(source.text, mention, inserted)
    update(next.text, next.caret)
    if (attachmentsDisabled) return
    box.limitError(
      attachMention(
        draft,
        row.rootPath ?? projectPath,
        row.path,
        row.folder,
        mentionAttachName(row, projectPath),
      ),
    )
  }
  const chooseBrowserTab = (row: BrowserTabMentionRow) => {
    if (!mention) return
    const next = replaceMention(source.text, mention, row.mention)
    update(next.text, next.caret)
  }
  const choosePlugin = (row: PluginRow) => {
    if (!mention) return
    const group = plugins.groups[row.group]
    if (!group) return
    const word = addDraftMention(
      draft,
      source.text,
      {
        pluginId: group.source.pluginId,
        source: group.decl.id,
        item: row.item.id,
        name: row.item.title,
      },
      row.word,
    )
    if (word === null) {
      box.setError(t('mentions.pluginLimit', { count: PLUGIN_REF_LIMITS.perMessage }))
      return
    }
    const next = replaceMention(source.text, mention, word)
    update(next.text, next.caret)
  }
  const chooseGitHubRef = (row: GitHubRefRow) => {
    if (!hash) return
    rememberReferenceSummary(row.item, hostId)
    const current = editor.current?.text() ?? source.text
    const insertion = formatGitHubRefInsertion(row.item, currentGitHubRepo)
    const next = replaceHashRef(current, hash, insertion)
    update(next.text, next.caret)
  }
  const chooseBot = (row: BotMentionRow) => {
    if (!mention) return
    if (mention.start === 0) setDraftDelegateTarget(draft, null)
    const next = replaceMention(source.text, mention, row.bot.handle)
    update(next.text, next.caret)
  }
  const insertModelChipAtMention = (span: MentionSpan, input: AddModelMentionInput): boolean => {
    const liveText = editor.current?.text() ?? source.text
    const token = addDraftModelMention(draft, liveText, input)
    if (token === null) {
      box.setError(t('mentions.modelAssignLimit', { count: MODEL_MENTION_LIMIT }))
      return false
    }
    const before = `${liveText.slice(0, span.start)}${token}`
    const after = liveText.slice(span.start + 1 + span.query.length)
    const nextText = after.startsWith(' ') ? `${before}${after}` : `${before} ${after}`
    update(nextText, before.length + 1)
    requestAnimationFrame(() => box.focus())
    return true
  }
  const openModelAssignPickerFromMention = (initial: ModelAssignInitialValue | null = null) => {
    if (!mention || !effectiveCanAssignModel) return
    setChipModePopover(null)
    setModelAssignState({
      mode: 'insert',
      mention: { start: mention.start, query: mention.query },
      initial,
    })
  }
  const chooseModelCandidate = (row: ModelCandidateMentionRow) => {
    if (!mention) return
    const agent = assignAgents.agents.find((a) => a.id === row.candidate.agentId)
    if (!agent) {
      openModelAssignPickerFromMention({
        agentId: row.candidate.agentId,
        modelId: row.candidate.modelId,
        effort: row.candidate.defaultEffort ?? null,
      })
      return
    }
    const hostOptions = optionsOn(useAgentOptionsStore.getState(), hostId)
    const targetModes = resolveTargetAgentModes({
      targetAgentId: agent.id,
      targetOptions: hostOptions[agent.id],
      delegateRow: assignAgents.delegateById.get(agent.id),
      parentAgentId,
      parentConfig,
    })
    const resolved = resolveModelMentionMetadata({
      agent,
      modelId: row.candidate.modelId,
      effort: row.candidate.defaultEffort ?? null,
      mode: null,
      includeMode: !inBotChat,
      agentOptions: hostOptions[agent.id],
      providers: hostProviders,
      providerConfig: hostProviderConfigs[agent.id],
      targetModes,
    })
    insertModelChipAtMention(mention, resolved)
  }
  const handleOpenModelChip = useCallback(
    (model: ModelMentionRef, element: HTMLElement, part?: string) => {
      if (!effectiveCanAssignModel) return
      if (part === 'mode' && !inBotChat) {
        setModelAssignState(null)
        setChipModePopover({
          chipId: model.id,
          targetAgentId: model.agentId,
          selectedModeId: model.mode ?? null,
          anchor: element,
        })
        return
      }
      setChipModePopover(null)
      setModelAssignState({
        mode: 'edit',
        chipId: model.id,
        anchor: element,
        initial: {
          agentId: model.agentId,
          modelId: model.modelId,
          effort: model.effort ?? null,
          mode: model.mode ?? null,
        },
      })
    },
    [effectiveCanAssignModel, inBotChat],
  )
  const chooseProjectSession = (row: ProjectSessionMentionRow) => {
    if (!mention) return
    const token = addDraftSessionMention(draft, source.text, {
      sessionId: row.session.sessionId,
      hostId: row.session.hostId,
      clientHostId: row.session.clientHostId,
      ...(row.session.hostName ? { hostName: row.session.hostName } : {}),
      projectPath: row.session.projectPath,
      projectName: row.session.projectName,
      title: row.session.title,
    })
    if (token === null) {
      box.setError(t('mentions.sessionLimit', { count: SESSION_MENTION_LIMIT }))
      return
    }
    const before = `${source.text.slice(0, mention.start)}${token}`
    const after = source.text.slice(mention.start + 1 + mention.query.length)
    const nextText = after.startsWith(' ') ? `${before}${after}` : `${before} ${after}`
    update(nextText, before.length + 1)
  }
  const chooseBrowseFiles = () => {
    if (!mention || !canBrowseFiles || !projectPath) return
    setHighlightTarget(null)
    setBrowseScope({ start: mention.start, projectPath, folder: null })
  }
  const chooseItem = (item: PopoverItem | undefined) => {
    if (!item) return
    if (isGitHubRefRow(item)) chooseGitHubRef(item)
    else if (isAssignModelEntryRow(item)) openModelAssignPickerFromMention(null)
    else if (isModelCandidateRow(item)) chooseModelCandidate(item)
    else if (isBotRow(item)) chooseBot(item)
    else if (isProjectSessionRow(item)) chooseProjectSession(item)
    else if (isBrowseFilesRow(item)) chooseBrowseFiles()
    else if (isBrowserTabRow(item)) chooseBrowserTab(item)
    else if (isPluginRow(item)) choosePlugin(item)
    else if (isMentionRow(item)) choose(item)
    else if (slash) {
      const current = editor.current?.text() ?? source.text
      const next = applySlashChoice(current, slash, item, commands)
      const insertedStart = isSkillCommand(item) ? slash.start : 0
      setCompletedSlash({ start: insertedStart, name: item.name })
      setSlashDismissed(insertedStart)
      slashTracker.reset(draft, next.text, next.caret)
      update(next.text, next.caret)
    }
  }
  const highlightRow = (index: number) => {
    if (highlightTarget !== null) setHighlightTarget(null)
    if (index !== active) setHighlight({ list: listKey, index })
  }
  const dismiss = () => {
    if (slash && (slashOpen || slashNote)) setSlashDismissed(slash.start)
    if (mentionOpen && mention) {
      setMentionDismissed(mention.start)
      setBrowseScope(null)
      setHighlightTarget(null)
    }
    if (hashOpen && hash) setHashDismissed(hash.start)
  }
  const [focused, setFocused] = useState(false)
  const chips = usePromptChips({
    draft,
    sessionId: box.sessionId,
    sidePanel: box.sidePanel,
    hostId,
    source,
    attachments,
    commands,
    agentName,
    projectPath,
    editor,
    anchor: group,
    focused,
    popoverOpen: open || modelAssignState !== null || chipModePopover !== null,
    onOpenModelChip: effectiveCanAssignModel ? handleOpenModelChip : undefined,
  })

  const trayHidden = resolveVisibleAttachmentHiddenKeys(chips.hidden, attachmentsDisabled)

  const clearActiveMentionQuery = () => {
    if (!mention || mention.query === '') return
    const liveText = editor.current?.text() ?? source.text
    const cleared = clearMentionQuery(liveText, mention)
    if (cleared.text !== liveText) update(cleared.text, cleared.caret)
  }

  // Right arrow, Tab, or the folder action button enters a folder to browse its direct children.
  const openFolder = (row: MentionRow) => {
    if (!mention || !canBrowseFiles || !projectPath) return
    clearActiveMentionQuery()
    setHighlightTarget(null)
    setBrowseScope({
      start: mention.start,
      projectPath,
      folder: {
        path: row.path,
        ...(row.rootPath ? { rootPath: row.rootPath } : {}),
        ...(row.rootLabel ? { rootLabel: row.rootLabel } : {}),
      },
    })
  }

  // Left arrow or breadcrumb back button steps up one directory level, or exits browse mode at root.
  const navigateUp = () => {
    if (!browseScope) return
    clearActiveMentionQuery()
    if (browseScope.folder !== null) {
      const current = browseScope.folder
      const parent = parentMentionBrowseFolder(current)
      setHighlightTarget(current.path ? mentionBrowseRestoreKey(current) : null)
      setBrowseScope({ ...browseScope, folder: parent })
      return
    }
    setHighlightTarget('browse_files')
    setBrowseScope(null)
  }

  const navigateToFolder = (target: MentionBrowseFolder | null) => {
    if (!browseScope) return
    clearActiveMentionQuery()
    setHighlightTarget(null)
    setBrowseScope({ ...browseScope, folder: target })
  }

  const keyDown = (event: KeyboardEvent): boolean => {
    const modified = event.shiftKey || event.ctrlKey || event.altKey || event.metaKey
    const composing = event.isComposing || event.keyCode === 229
    const handling = popoverKey(event.key, {
      composing,
      modified,
      slashOpen,
      mentionOpen,
      mentionRows: mentionOpen && rows.length > 0,
      hashOpen,
      hashRows: githubRefs.rows.length > 0,
    })
    // IME composition: no key reaches a popover, and Enter confirms the candidate, never sends.
    if (handling === 'block') return false
    if (chips.keyDown(event)) return true
    if (
      open &&
      !modified &&
      rows.length > 0 &&
      (event.key === 'ArrowDown' || event.key === 'ArrowUp')
    ) {
      if (highlightTarget !== null) setHighlightTarget(null)
      setHighlight({
        list: listKey,
        index: moveSelectablePopoverHighlight(rows, active, event.key),
      })
      return true
    }
    const row = rows[active]
    if (mentionOpen && mention && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
      const liveText = editor.current?.text() ?? source.text
      const sel = editor.current?.selection()
      const liveCaret = sel ? (sel.from === sel.to ? sel.to : null) : source.caret
      const arrowAction = resolveMentionArrowNavigation({
        key: event.key,
        mentionOpen,
        composing,
        modified,
        text: liveText,
        caret: liveCaret,
        query: mention.query,
        fileBrowseMode,
        hasBrowseFolder: browseFolder !== null,
        activeIsBrowseFiles: Boolean(row && isBrowseFilesRow(row)),
        activeIsFolder: Boolean(row && isMentionRow(row) && row.folder),
        activeIsModelAssign: Boolean(
          row && (isAssignModelEntryRow(row) || isModelCandidateRow(row)),
        ),
      })
      if (arrowAction === 'open_model_picker') {
        event.preventDefault()
        if (row && isModelCandidateRow(row)) {
          openModelAssignPickerFromMention({
            agentId: row.candidate.agentId,
            modelId: row.candidate.modelId,
            effort: row.candidate.defaultEffort ?? null,
          })
        } else {
          openModelAssignPickerFromMention(null)
        }
        return true
      }
      if (arrowAction === 'enter_folder' && row && isMentionRow(row) && row.folder) {
        event.preventDefault()
        openFolder(row)
        return true
      }
      if (arrowAction === 'enter_browse_files') {
        event.preventDefault()
        chooseBrowseFiles()
        return true
      }
      if (arrowAction === 'navigate_up') {
        event.preventDefault()
        navigateUp()
        return true
      }
    }
    if (event.key === 'Escape' && (handling === 'popover' || (slashNote && !modified))) {
      if (fileBrowseMode && browseFolder === null && mention && mention.query === '') {
        setHighlightTarget('browse_files')
        setBrowseScope(null)
        return true
      }
      dismiss()
      return true
    }
    if (event.key === 'Enter' && !modified && mentionOpen && fileBrowseMode && rows.length === 0) {
      event.preventDefault()
      return true
    }
    if (handling === 'choose' && row && isMentionRow(row) && row.folder) {
      openFolder(row)
      return true
    }
    if (handling === 'popover' || handling === 'choose') {
      chooseItem(row)
      return true
    }
    if (!open && !modified && box.historyPosition && event.key === 'Escape') {
      box.leaveHistory()
      return true
    }
    if (
      !open &&
      !modified &&
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      box.moveHistory(event.key === 'ArrowDown')
    )
      return true
    const backspaceAttachment = resolveEmptyBackspaceAttachment({
      event,
      text: source.text.length > 0 ? source.text : (editor.current?.text() ?? source.text),
      selection: editor.current?.selection() ?? null,
      disabled,
      popoverOpen:
        open ||
        modelAssignState !== null ||
        chipModePopover !== null ||
        box.artifactPickerOpen ||
        box.delegatePickerOpen ||
        box.remoteFolderPickerOpen ||
        box.remoteFilePickerOpen ||
        viewing !== null,
      composing: compositionStore.current !== null,
      attachments: draftAttachments(draft),
      hidden: trayHidden,
    })
    if (backspaceAttachment) {
      event.preventDefault()
      removeAttachment(draft, backspaceAttachment.key)
      box.focus()
      return true
    }
    onKeyDown(event, { popoverOpen: open })
    return event.defaultPrevented
  }
  useOverlayPresence(open, { dismissible: true })
  // Base UI closes on a press outside the popup; a press in the box, its anchor, only moves the caret.
  const openChange = (next: boolean, details: Popover.Root.ChangeEventDetails) => {
    if (next) return
    if (details.reason === 'outside-press') {
      const target = details.event.target
      if (target instanceof Node && group.current?.contains(target)) {
        details.cancel()
        return
      }
    }
    dismiss()
  }
  // Focus leaving the box closes the popover.
  const blur = (event: FocusEvent) => {
    setFocused(false)
    if (event.relatedTarget instanceof Node && popup.current?.contains(event.relatedTarget)) return
    dismiss()
  }

  const mentionSessionsStart = 0
  const mentionModelAssignStart = listing && listing.inBotChat ? listing.projectSessions.length : 0
  const mentionModelAssignCount =
    !listing || listing.fileBrowseMode
      ? 0
      : (listing.hasModelAssignEntry ? 1 : 0) + listing.modelCandidates.length
  const mentionBotsStart = mentionModelAssignStart + mentionModelAssignCount
  const mentionTopCount =
    !listing || listing.fileBrowseMode
      ? 0
      : (listing.inBotChat ? listing.projectSessions.length : 0) +
        mentionModelAssignCount +
        listing.bots.length
  const mentionBrowseIndex = mentionTopCount
  const mentionFilesStart = mentionTopCount + (listing?.browseFiles ? 1 : 0)
  const mentionBrowserTabsStart = mentionFilesStart + (listing?.rows.length ?? 0)
  const mentionPluginsBaseStart = mentionBrowserTabsStart + (listing?.browserTabs.length ?? 0)

  return (
    <>
      <div ref={group} className="kettu-prompt" data-disabled={disabled || undefined}>
        <ResizeGrip editor={editor} />
        {top}
        <DelegateRecipientChip
          draft={draft}
          hostId={hostId}
          visible={canDelegate}
          onChange={box.openDelegatePicker}
          onLeave={box.focus}
        />
        <AttachedArtifactChips draft={draft} sessionId={box.sessionId} onLeave={box.focus} />
        <BrowserAnnotationChips draft={draft} onLeave={box.focus} />
        <AttachmentTray
          draft={draft}
          sessionId={box.sessionId}
          agentId={agentId}
          hostId={hostId}
          agentName={agentName}
          projectPath={projectPath}
          onOpen={setViewing}
          onPasteAsText={box.pasteAsText}
          onError={box.setError}
          onLeave={box.focus}
          hidden={trayHidden}
        />
        <div className="kettu-prompt__editor flex min-h-0 min-w-0 shrink flex-col">
          <ComposerEditor
            ref={editor}
            initialText={source.text}
            label={label}
            placeholder={placeholder}
            suggestion={suggestion}
            disabled={disabled}
            chipContext={chips.chipContext}
            size={size}
            popover={open ? { listId, activeId: active >= 0 ? optionId(active) : undefined } : null}
            onChange={box.changed}
            onCaret={setCaret}
            onKeyDown={keyDown}
            onPaste={box.onPaste}
            onFocus={() => {
              setFocused(true)
              box.onActivity?.()
            }}
            onBlur={blur}
            onCompositionStart={() => {
              compositionStore.set({ open: mentionOpen || hashOpen })
            }}
            onCompositionEnd={() => {
              compositionStore.set(null)
            }}
          />
        </div>
      </div>
      <Popover.Root open={open} onOpenChange={openChange}>
        <Popover.Portal>
          <HostPopoverTopLayer>
            <Popover.Positioner
              anchor={popoverAnchor}
              side={popoverSide}
              align="start"
              sideOffset={POPOVER_SIDE_OFFSET}
              collisionBoundary={VIEWPORT_BOUNDARY}
              collisionPadding={menuCollisionPadding}
              collisionAvoidance={POPOVER_COLLISION_AVOIDANCE}
              className="isolate z-(--layer-menu) outline-none app-region-no-drag"
            >
              <Popover.Popup
                ref={popup}
                data-kettu-slot="popover"
                data-overlay-layer=""
                initialFocus={false}
                finalFocus={false}
                className={cn(
                  'flex origin-(--transform-origin) flex-col overflow-hidden bg-popover text-popover-foreground shadow-menu [animation-duration:calc(100ms*var(--motion-scale))] outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
                  listing
                    ? 'max-h-[min(var(--available-height),380px)]'
                    : 'max-h-[min(var(--available-height),320px)]',
                  'rounded-xl p-1.25',
                  showing === 'slash'
                    ? 'w-[min(var(--anchor-width),540px)]'
                    : hashListing
                      ? (hashListing.repos?.length ?? 0) > 1
                        ? 'w-[440px] max-w-(--available-width)'
                        : 'w-96 max-w-(--available-width)'
                      : 'w-[540px] max-w-(--available-width)',
                )}
              >
                {hashListing ? (
                  <GitHubRefHeading id={`${listId}-label`} picker={hashListing} />
                ) : listing && listing.fileBrowseMode ? (
                  <MentionHeading
                    id={`${listId}-label`}
                    list={listing}
                    hasDuplicates={hasDuplicateMentions}
                    browseMode
                    browseFolder={listing.browseFolder}
                    onBack={navigateUp}
                    onNavigateFolder={navigateToFolder}
                  />
                ) : (
                  showing === 'slash' &&
                  rows.length > 0 && (
                    <div
                      id={`${listId}-label`}
                      className="flex h-6.5 shrink-0 items-center px-2 text-small font-medium text-tertiary"
                    >
                      {multiAgentCount > 0 ? t('slash.multiAgentGroup') : t('slash.heading')}
                    </div>
                  )
                )}
                <div
                  role="listbox"
                  id={listId}
                  aria-labelledby={
                    showing === 'slash' || hashListing || Boolean(listing?.fileBrowseMode)
                      ? `${listId}-label`
                      : undefined
                  }
                  aria-label={
                    showing !== 'slash' && !hashListing && !listing?.fileBrowseMode
                      ? label
                      : undefined
                  }
                  className={cn(
                    'relative isolate min-h-0 flex-1 scroll-fade-y overflow-y-auto overscroll-contain',
                    // The names share a column, so every description starts on one line.
                    showing === 'slash' &&
                      'grid auto-rows-max grid-cols-[fit-content(42%)_minmax(0,1fr)_auto] content-start',
                    rows.length === 0 &&
                      !listing?.showEmptySessionsNote &&
                      !listing?.plugins.groups.some(shownNote) &&
                      'hidden',
                  )}
                >
                  <GlideHighlight className="-z-1 rounded-md" />
                  {listing && mentionLayout && (
                    <>
                      {mentionLayout.showSessionsGroup && (
                        <div
                          role="group"
                          aria-labelledby={`${listId}-sessions`}
                          className={cn(
                            (mentionLayout.showModelAssignGroup || mentionLayout.showBotsGroup) &&
                              'mb-1',
                          )}
                        >
                          <div
                            id={`${listId}-sessions`}
                            className="flex h-6.5 shrink-0 items-center justify-between gap-2 px-2 text-small font-medium text-tertiary"
                          >
                            <span className="shrink-0">{t('mentions.projectSessions')}</span>
                            <span className="min-w-0 truncate text-caption font-normal text-tertiary">
                              {t('mentions.projectSessionsHint')}
                            </span>
                          </div>
                          {listing.projectSessions.length > 0 ? (
                            listing.projectSessions.map((row, i) => {
                              const index = mentionSessionsStart + i
                              return (
                                <ProjectSessionMentionItem
                                  key={row.session.sessionId}
                                  id={optionId(index)}
                                  row={row.session}
                                  highlighted={index === active}
                                  onHighlight={() => highlightRow(index)}
                                  onChoose={() => chooseProjectSession(row)}
                                />
                              )
                            })
                          ) : (
                            <p className="px-2 py-1 text-small text-tertiary">
                              {listing.hasBotGrants
                                ? t('mentions.projectSessionsEmpty')
                                : t('mentions.projectSessionsNoGrants')}
                            </p>
                          )}
                        </div>
                      )}
                      {mentionLayout.showModelAssignGroup && (
                        <div
                          role="group"
                          aria-labelledby={`${listId}-model-assign`}
                          className={cn(mentionLayout.showBotsGroup && 'mb-1')}
                        >
                          {listing.modelCandidates.length > 0 && (
                            <div
                              id={`${listId}-model-assign`}
                              className="flex h-6.5 shrink-0 items-center justify-between gap-2 px-2 text-small font-medium text-tertiary"
                            >
                              <span className="shrink-0">{t('mentions.assignModelGroup')}</span>
                              <span className="min-w-0 truncate text-caption font-normal text-tertiary">
                                {t('mentions.assignModelGroupHint')}
                              </span>
                            </div>
                          )}
                          {listing.hasModelAssignEntry && (
                            <AssignModelEntryItem
                              id={optionId(mentionModelAssignStart)}
                              highlighted={mentionModelAssignStart === active}
                              onHighlight={() => highlightRow(mentionModelAssignStart)}
                              onChoose={() => openModelAssignPickerFromMention(null)}
                            />
                          )}
                          {listing.modelCandidates.map((row, i) => {
                            const index =
                              mentionModelAssignStart + (listing.hasModelAssignEntry ? 1 : 0) + i
                            return (
                              <ModelCandidateMentionItem
                                key={`${row.candidate.agentId}:${row.candidate.modelId}`}
                                id={optionId(index)}
                                candidate={row.candidate}
                                hostId={hostId}
                                highlighted={index === active}
                                onHighlight={() => highlightRow(index)}
                                onChoose={() => chooseModelCandidate(row)}
                                onOpenPicker={() =>
                                  openModelAssignPickerFromMention({
                                    agentId: row.candidate.agentId,
                                    modelId: row.candidate.modelId,
                                    effort: row.candidate.defaultEffort ?? null,
                                  })
                                }
                              />
                            )
                          })}
                        </div>
                      )}
                      {mentionLayout.showBotsGroup && (
                        <div role="group" aria-labelledby={`${listId}-bots`}>
                          <div
                            id={`${listId}-bots`}
                            className="flex h-6.5 shrink-0 items-center justify-between gap-2 px-2 text-small font-medium text-tertiary"
                          >
                            <span className="shrink-0">{t('mentions.bots')}</span>
                            {showBotDirectHint && (
                              <span className="min-w-0 truncate text-caption font-normal text-tertiary">
                                {t('mentions.botsDirectHint')}
                              </span>
                            )}
                          </div>
                          {listing.bots.map((row, i) => {
                            const index = mentionBotsStart + i
                            return (
                              <div
                                key={row.bot.id}
                                role="option"
                                id={optionId(index)}
                                aria-selected={index === active}
                                data-highlighted={index === active ? '' : undefined}
                                onMouseDown={(event) => event.preventDefault()}
                                onMouseMove={() => highlightRow(index)}
                                onClick={() => chooseBot(row)}
                                className="flex min-h-7.5 cursor-default items-center gap-2 rounded-md px-2 text-menu outline-none select-none"
                              >
                                <BotAvatar
                                  avatar={row.bot.avatar}
                                  name={row.bot.name}
                                  botId={row.bot.id}
                                  size={20}
                                  status={row.bot.status}
                                />
                                <span className="truncate font-medium text-primary">
                                  {row.bot.name}
                                </span>
                                <span className="shrink-0 font-mono text-hint text-tertiary">
                                  @{row.bot.handle}
                                </span>
                              </div>
                            )
                          })}
                        </div>
                      )}
                      {mentionLayout.showDivider && <MentionDivider />}
                      {mentionLayout.showReferenceFilesHeading && (
                        <div
                          role="group"
                          aria-labelledby={
                            listing.fileBrowseMode ? `${listId}-label` : `${listId}-files`
                          }
                        >
                          {!listing.fileBrowseMode && (
                            <MentionHeading
                              id={`${listId}-files`}
                              list={listing}
                              hasDuplicates={hasDuplicateMentions}
                            />
                          )}
                          {listing.browseFiles && (
                            <BrowseFilesMentionItem
                              id={optionId(mentionBrowseIndex)}
                              list={listing}
                              highlighted={mentionBrowseIndex === active}
                              onHighlight={() => highlightRow(mentionBrowseIndex)}
                              onChoose={chooseBrowseFiles}
                            />
                          )}
                          {listing.rows.map((row, i) => {
                            const index = mentionFilesStart + i
                            return (
                              <MentionItem
                                key={`${row.folder ? 'd' : 'f'}:${row.rootPath ?? ''}\0${row.path}`}
                                id={optionId(index)}
                                row={row}
                                highlighted={index === active}
                                disambiguation={mentionDisambiguations?.get(row)}
                                browseBasePath={listing.browseFolder?.path ?? null}
                                hideRootLabel={Boolean(listing.browseFolder?.rootPath)}
                                onHighlight={() => highlightRow(index)}
                                onChoose={choose}
                                onOpenFolder={openFolder}
                              />
                            )
                          })}
                        </div>
                      )}
                      {!listing.fileBrowseMode && listing.browserTabs.length > 0 && (
                        <div
                          role="group"
                          aria-labelledby={`${listId}-browser-tabs`}
                          className={cn(
                            (listing.browseFiles || listing.rows.length > 0) &&
                              'mt-1 border-t border-subtle pt-1',
                          )}
                        >
                          <div
                            id={`${listId}-browser-tabs`}
                            className="flex h-6.5 shrink-0 items-center px-2 text-small font-medium text-tertiary"
                          >
                            {t('mentions.browserTabs')}
                          </div>
                          {listing.browserTabs.map((row, i) => {
                            const index = mentionBrowserTabsStart + i
                            return (
                              <BrowserTabMentionItem
                                key={row.id}
                                id={optionId(index)}
                                row={row}
                                highlighted={index === active}
                                onHighlight={() => highlightRow(index)}
                                onChoose={chooseBrowserTab}
                              />
                            )
                          })}
                        </div>
                      )}
                      {!listing.fileBrowseMode &&
                        listing.plugins.groups.map((group, g) => {
                          const start = mentionPluginsBaseStart + listing.plugins.starts[g]!
                          if (group.items.length === 0 && !shownNote(group)) return null
                          return (
                            <div
                              key={`${group.source.pluginId}:${group.decl.id}`}
                              role="group"
                              aria-labelledby={`${listId}-group-${g}`}
                              className={cn(
                                (listing.browseFiles ||
                                  listing.rows.length > 0 ||
                                  listing.browserTabs.length > 0 ||
                                  g > 0) &&
                                  'mt-1 border-t border-subtle pt-1',
                              )}
                            >
                              <PluginGroupHeading id={`${listId}-group-${g}`} group={group} />
                              {group.items.length === 0 && <PluginGroupNote group={group} />}
                              {listing.plugins.rows
                                .slice(
                                  listing.plugins.starts[g],
                                  listing.plugins.starts[g]! + group.items.length,
                                )
                                .map((row, i) => (
                                  <PluginItem
                                    key={row.item.id}
                                    id={optionId(start + i)}
                                    row={row}
                                    group={group}
                                    highlighted={start + i === active}
                                    onHighlight={() => highlightRow(start + i)}
                                    onChoose={choosePlugin}
                                  />
                                ))}
                            </div>
                          )
                        })}
                    </>
                  )}
                  {!listing &&
                    rows.map((item, index) =>
                      isGitHubRefRow(item) ? (
                        <GitHubRefItem
                          key={`${item.item.owner}/${item.item.repo}:${item.item.kind}:${item.item.number}`}
                          id={optionId(index)}
                          row={item}
                          highlighted={index === active}
                          repos={hashListing?.repos}
                          currentRepo={hashListing?.currentRepo}
                          onHighlight={() => highlightRow(index)}
                          onChoose={chooseGitHubRef}
                        />
                      ) : !isBotRow(item) &&
                        !isAssignModelEntryRow(item) &&
                        !isModelCandidateRow(item) &&
                        !isProjectSessionRow(item) &&
                        !isBrowseFilesRow(item) &&
                        !isMentionRow(item) &&
                        !isBrowserTabRow(item) &&
                        !isPluginRow(item) ? (
                        <Fragment key={commandKeys.get(item)!}>
                          {multiAgentCount > 0 && index === multiAgentCount && (
                            <div
                              role="presentation"
                              className="col-span-3 mt-1 flex h-6.5 items-center border-t border-subtle px-2 pt-1 text-small font-medium text-tertiary"
                            >
                              {t('slash.heading')}
                            </div>
                          )}
                          <SlashItem
                            id={optionId(index)}
                            command={item}
                            agentId={agentId}
                            hostId={hostId}
                            highlighted={index === active}
                            onHighlight={() => highlightRow(index)}
                            onChoose={() => chooseItem(item)}
                          />
                        </Fragment>
                      ) : null,
                    )}
                </div>
                {listing && (
                  <MentionFooter
                    list={listing}
                    browseMode={listing.fileBrowseMode}
                    browseFolder={listing.browseFolder}
                    query={listing.query}
                    more={
                      listing.fileBrowseMode
                        ? 0
                        : listing.projectSessions.length +
                          listing.bots.length +
                          (listing.hasModelAssignEntry ? 1 : 0) +
                          listing.modelCandidates.length +
                          (listing.browseFiles ? 1 : 0) +
                          listing.browserTabs.length +
                          listing.plugins.rows.length
                    }
                    activeRow={activeMentionRow}
                    suppressNoProject={listing.inBotChat}
                  />
                )}
                {hashListing && <GitHubRefFooter picker={hashListing} />}
                {showing === 'slash' && rows.length === 0 && noteShown && (
                  <p className="shrink-0 px-3 pt-1 pb-1.5 text-small text-tertiary">
                    {noteShown === 'loading' ? (
                      <span className="flex items-center gap-2">
                        <Spinner className="size-3.5" />
                        {t('slash.loading')}
                      </span>
                    ) : (
                      t('slash.chooseProject')
                    )}
                  </p>
                )}
              </Popover.Popup>
            </Popover.Positioner>
          </HostPopoverTopLayer>
        </Popover.Portal>
      </Popover.Root>
      <ArtifactPickerPopover
        open={box.artifactPickerOpen}
        onOpenChange={box.setArtifactPickerOpen}
        anchor={group}
        draft={draft}
        projectPath={box.artifactProjectPath}
        noProject={box.noProject}
        hostId={hostId}
        onPicked={() => requestAnimationFrame(() => box.focus())}
      />
      {effectiveCanAssignModel && (
        <ModelAssignPopover
          open={modelAssignState !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setModelAssignState(null)
              requestAnimationFrame(() => box.focus())
            }
          }}
          anchorRef={() =>
            modelAssignState?.mode === 'edit' ? modelAssignState.anchor : group.current
          }
          hostId={hostId}
          sessionId={box.sessionId}
          currentAgentId={agentId}
          agents={assignAgents.agents}
          delegateById={assignAgents.delegateById}
          inBotChat={inBotChat}
          initialValue={modelAssignState?.initial ?? null}
          editing={modelAssignState?.mode === 'edit'}
          onBackToMenu={
            modelAssignState?.mode === 'insert'
              ? () => {
                  setModelAssignState(null)
                  setMentionDismissed(null)
                  requestAnimationFrame(() => box.focus())
                }
              : undefined
          }
          onCommit={(resolved) => {
            if (!modelAssignState) return
            if (modelAssignState.mode === 'edit') {
              updateDraftModelMention(draft, modelAssignState.chipId, resolved)
              requestAnimationFrame(() => box.focus())
            } else {
              insertModelChipAtMention(modelAssignState.mention, resolved)
            }
          }}
        />
      )}
      {effectiveCanAssignModel && !inBotChat && (
        <ModelChipModePopover
          open={chipModePopover !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setChipModePopover(null)
              requestAnimationFrame(() => box.focus())
            }
          }}
          anchor={chipModePopover?.anchor ?? null}
          hostId={hostId}
          sessionId={box.sessionId}
          currentAgentId={agentId}
          targetAgentId={chipModePopover?.targetAgentId ?? null}
          selectedModeId={chipModePopover?.selectedModeId ?? null}
          delegateById={assignAgents.delegateById}
          onSelectMode={(choice) => {
            if (!chipModePopover) return
            updateDraftModelMention(draft, chipModePopover.chipId, {
              mode: choice.id,
              modeLabel: choice.name,
            })
            setChipModePopover(null)
            requestAnimationFrame(() => box.focus())
          }}
        />
      )}
      {canDelegate && (
        <DelegateAgentPickerPopover
          open={box.delegatePickerOpen}
          onOpenChange={box.setDelegatePickerOpen}
          anchor={group}
          draft={draft}
          sessionId={box.sessionId}
          hostId={hostId}
          onSelect={onDelegateSelect}
          onPicked={() => requestAnimationFrame(() => box.focus())}
        />
      )}
      {!attachmentsDisabled && (hostId !== null || isWeb) && box.remoteFolderPickerMounted && (
        <HostFolderDialog
          hostId={hostId}
          open={box.remoteFolderPickerOpen}
          onOpenChange={box.setRemoteFolderPickerOpen}
          pickOnly
          purpose="attach"
          initialFolder={initialRemoteFolder}
          onOpened={async (pickedPath) => {
            await attachHostFolder(draft, pickedPath, hostId, remoteHostName)
            box.setRemoteFolderPickerOpen(false)
            requestAnimationFrame(() => box.focus())
          }}
        />
      )}
      {!attachmentsDisabled && (hostId !== null || isWeb) && box.remoteFilePickerMounted && (
        <HostFilePickerDialog
          hostId={hostId}
          open={box.remoteFilePickerOpen}
          onOpenChange={box.setRemoteFilePickerOpen}
          initialFolder={initialRemoteFileFolder}
          maxSelect={Math.max(0, ATTACHMENT_LIMIT - attachments.length)}
          onAttach={(pickedFiles) => {
            const left = attachHostFiles(draft, pickedFiles, hostId, remoteHostName)
            box.limitError(left)
            box.setRemoteFilePickerOpen(false)
            requestAnimationFrame(() => box.focus())
          }}
        />
      )}
      {chips.overlays}
      <TextDialog target={viewing} onClose={() => setViewing(null)} />
    </>
  )
})

/**
 * A slash command's row: its name as the box draws it, what it does in the next column, and where
 * it comes from at the row's end: its plugin, Yours, Kettu, or the agent's mark for the agent's own.
 */
function SlashItem({
  id,
  command,
  agentId,
  hostId,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  command: SlashCommand
  agentId: AgentId | null
  hostId: string | null
  highlighted: boolean
  onHighlight: () => void
  onChoose: () => void
}) {
  const skill = isSkillCommand(command)
  const lower = command.name.trim().toLowerCase()
  const isSwarmEntry = lower === 'swarm' || lower === 'swarm board'
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      data-slash-kind={isSwarmEntry ? 'swarm' : skill ? 'skill' : 'command'}
      // Pressing a row keeps the focus, and with it the caret, in the box.
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={onChoose}
      className="col-span-3 grid h-8 cursor-default grid-cols-subgrid items-center gap-x-5 rounded-md px-2 text-menu outline-none select-none"
    >
      <span className="flex min-w-0 items-center gap-1.5 font-medium text-primary">
        {isSwarmEntry ? (
          <Glyph icon={SWARM_ICON} className="size-3.25 shrink-0 text-control-on" />
        ) : (
          skill && <Glyph icon={SparklesIcon} className="size-3.25 shrink-0 text-control-on" />
        )}
        <span className="truncate">
          <span className="text-tertiary">/</span>
          {command.name}
        </span>
      </span>
      <span className="truncate text-hint text-tertiary">{command.description}</span>
      <SlashSource command={command} agentId={agentId} hostId={hostId} />
    </div>
  )
}

function SlashSource({
  command,
  agentId,
  hostId,
}: {
  command: SlashCommand
  agentId: AgentId | null
  hostId: string | null
}) {
  const { t } = useTranslation('composer')
  const swarmShortcut = useFormattedShortcut('toggleSwarm')
  const name = commandSourceName(command.source, t)
  const skill = isSkillCommand(command)
  const lower = command.name.trim().toLowerCase()
  const origin =
    name === null ? (
      agentId ? (
        <AgentMark agent={agentId} size={14} hostId={hostId} />
      ) : null
    ) : (
      <span className="max-w-32 truncate text-small text-tertiary">{name}</span>
    )
  if (lower === 'swarm board') {
    return (
      <span className="flex items-center gap-1.5">
        <span className="ksw-badge ksw-badge--sm ksw-badge--accent">
          {t('slash.swarmBoardBadge', { shortcut: swarmShortcut })}
        </span>
      </span>
    )
  }
  if (lower === 'swarm') {
    return (
      <span className="flex items-center gap-1.5">
        <span className="ksw-badge ksw-badge--sm ksw-badge--fox">
          {t('slash.swarmPreviewBadge')}
        </span>
        {origin}
      </span>
    )
  }
  if (!skill) return origin ?? <span />
  return (
    <span className="flex items-center gap-1.5">
      <span className="rounded bg-control-on-tint px-1.25 py-0.5 text-caption leading-none font-medium text-control-on">
        {t('slash.skill')}
      </span>
      {origin}
    </span>
  )
}
