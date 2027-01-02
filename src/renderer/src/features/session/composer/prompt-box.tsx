import { PartBoundary } from '@renderer/components/part-boundary'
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
import { useTranslation } from 'react-i18next'
import { ATTACHMENT_LIMIT } from '@shared/attachments'
import { SESSION_MENTION_LIMIT, type SessionBrowseScope } from '@shared/bot-session-mentions'
import {
  backspaceAttachmentStep,
  resolveVisibleAttachmentHiddenKeys,
} from '@shared/composer-attachments'
import { HOST_MENTION_LIMIT } from '@shared/host-mentions'
import {
  clearMentionQuery,
  filterMentionableBots,
  mentionBrowseRestoreKey,
  parentMentionBrowseFolder,
  removeMentionTrigger,
  resolveMentionArrowNavigation,
  resolveMentionMenuLayout,
  type MentionBrowseFolder,
  type MentionSpan,
} from '@shared/mention-menu'
import { MODEL_MENTION_LIMIT, type ModelMentionRef } from '@shared/model-mentions'
import { resolvePromptBoxBotId } from '@shared/sidebar-drafts'
import type { AgentId, SlashCommand } from '@shared/thread'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { Spinner } from '@renderer/components/ui/spinner'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import '@renderer/features/swarm/swarm.css'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { basename } from '@renderer/lib/format'
import { isWeb, menuCollisionPadding } from '@renderer/lib/platform'
import { useWheelHighlight } from '@renderer/lib/use-wheel-highlight'
import { useLiveHighlight } from '@renderer/lib/use-live-highlight'
import { cn } from '@renderer/lib/utils'
import { PLUGIN_REF_LIMITS } from '@shared/plugin-refs'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { parentOf } from '@renderer/features/session/new-session/host-folders'
import { useSideChat } from '@renderer/features/side-window/side-context'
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
import { AttachedArtifactChips } from './artifact-picker'
import { attachArtifactToDraft, toAttachedArtifact } from './artifact-attachments'
import { useArtifactDrop } from './artifact-drop'
import { ArtifactsNote } from './artifacts-note'
import { AttachmentTray } from './attachment-tray'
import { attachMention } from './attachments'
import { BrowserAnnotationChips } from './browser-annotation-chips'
import { DelegateRecipientChip } from './delegate-picker'
import { setDraftDelegateTarget, type DelegateTarget } from './delegation'
import { readDraft } from './drafts'
import { ComposerEditor } from './editor'
import {
  formatGitHubRefInsertion,
  hashPickerShown,
  hashRefAt,
  replaceHashRef,
  type GitHubRefRow,
} from './github-picker'
import { addDraftHostMention, useMentionableHosts } from './host-mentions'
import {
  ArtifactPickerPopover,
  DelegateAgentPickerPopover,
  HostAttachmentDialogs,
  ModelAssignPopover,
  ModelChipModePopover,
} from './composer-picker-popovers'
import {
  ArtifactBrowseHeader,
  ArtifactMentionItem,
  AssignModelEntryItem,
  BrowseArtifactsMentionItem,
  BrowseFilesMentionItem,
  BrowseHostsMentionItem,
  BrowseSessionsMentionItem,
  BrowserTabMentionItem,
  GitHubRefFooter,
  GitHubRefHeading,
  GitHubRefItem,
  HostBrowseHeader,
  HostMentionItem,
  MentionDivider,
  MentionFooter,
  MentionHeading,
  MentionItem,
  ModelCandidateMentionItem,
  PluginGroupHeading,
  PluginGroupNote,
  PluginItem,
  ProjectSessionMentionItem,
  SessionBrowseHeader,
} from './composer-popovers-lazy'
import type { ModelAssignInitialValue } from './model-assign-picker'
import {
  addDraftModelMention,
  rememberAssignment,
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
  popoverKey,
  replaceMention,
  type MentionRow,
} from './mentions'
import {
  ARTIFACT_BROWSE_PAGE_SIZE,
  ARTIFACT_MATCHES,
  ASSIGN_MODEL_ENTRY_ROW,
  BROWSE_ARTIFACTS_ROW,
  BROWSE_FILES_ROW,
  firstSelectablePopoverIndex,
  HOST_INLINE_LIMIT,
  isArtifactRow,
  isAssignModelEntryRow,
  isBotRow,
  isBrowseArtifactsRow,
  isBrowseFilesRow,
  isBrowseHostsRow,
  isBrowseSessionsRow,
  isBrowserTabRow,
  isGitHubRefRow,
  isHostRow,
  isMentionRow,
  isModelCandidateRow,
  isPluginRow,
  isProjectSessionRow,
  moveSelectablePopoverHighlight,
  NO_ARTIFACT_ROWS,
  NO_KEYS,
  popoverItemKey,
  SESSION_BROWSE_PAGE_SIZE,
  shownNote,
  type ArtifactBrowseState,
  type ArtifactMentionRow,
  type BotMentionRow,
  type BrowseArtifactsMentionRow,
  type BrowseHostsMentionRow,
  type BrowseSessionsMentionRow,
  type HostMentionRow,
  type MentionBrowseScope,
  type MentionView,
  type ModelCandidateMentionRow,
  type PopoverItem,
  type PopoverView,
  type ProjectSessionMentionRow,
  type SessionBrowseState,
} from './prompt-box-items'
import {
  POPOVER_SIDE_OFFSET,
  resolvePopoverPlacement,
  viewportBounds,
  type PopoverKind,
  type PopoverSide,
} from './popover-position'
import { usePromptChips } from './prompt-chips'
import { ResizeGrip } from './resize-grip'
import { SlashItem } from './slash-item'
import {
  applySlashChoice,
  isMultiAgentSlashCommand,
  keepsCompletedSlash,
  orderSlashMatches,
  slashAt,
  slashMatchName,
  SlashPopoverTracker,
  type CompletedSlash,
} from './slash'
import { slashKeys } from './slash-list'
import { addDraftMention } from './plugin-mentions'
import {
  addDraftSessionMention,
  findExistingSessionMentionEnd,
  useBotGrantedSessions,
  useRegularMentionableSessions,
} from './session-mentions'
import { useStashPreview } from './stash-preview'
import { useAttachmentRemoval } from './use-attachment-removal'
import { useGitHubRefPicker } from './use-github-ref-picker'
import { useMentionList } from './use-mention-list'
import { usePluginMentions, type PluginRow } from './use-plugin-mentions'
import { useBoxText, type PromptBoxState } from './use-prompt-box'
import { useSelectableArtifacts } from './use-selectable-artifacts'
import { usePanelProjectOwner } from '@renderer/stores/panel-owner'

// The box both composers share, the session's and New session's: the text with its slash, `@`,
// and `#` popovers and the attachments, kept in a draft, inside the Chat Composer's writing area.
// What sends, and how, is each one's own.

/** Why there are no commands to list yet: none reported so far, or no project chosen. */
export type SlashNote = 'loading' | 'chooseProject'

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
  const inSide = useSideChat() !== null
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
  const stashPreview = useStashPreview(source)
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
  const group = useRef<HTMLDivElement>(null)
  useArtifactDrop(group, draft, hostId, disabled)
  const removal = useAttachmentRemoval(draft, editor, box.setError)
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
  // Tracks second-level "Computers" browse mode when more than 4 computers exist.
  const [hostBrowse, setHostBrowse] = useState<{ start: number } | null>(null)
  // Tracks second-level "Reference sessions" browse mode (resets every time `@` closes/reopens).
  const [sessionBrowse, setSessionBrowse] = useState<SessionBrowseState | null>(null)
  // Tracks second-level "Reference artifacts" browse mode, which resets the same way.
  const [artifactBrowse, setArtifactBrowse] = useState<ArtifactBrowseState | null>(null)
  const [sessionLimitNotice, setSessionLimitNotice] = useState<{
    start: number
    query: string
  } | null>(null)
  const [highlightTarget, setHighlightTarget] = useState<string | null>(null)
  const canBrowseFiles = !box.noProject && projectPath !== null
  const hasSessionProject = !inBotChat && !box.noProject && projectPath !== null
  const currentProjectName = useMemo(() => {
    if (!hasSessionProject || !projectPath) return null
    return ownerProject?.name ?? hostPath(projectPath).split(/[\\/]/).filter(Boolean).pop() ?? null
  }, [hasSessionProject, ownerProject?.name, projectPath])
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
  if (hostBrowse !== null && (!shown || mention?.start !== hostBrowse.start)) {
    setHostBrowse(null)
  }
  if (sessionBrowse !== null && (!shown || mention?.start !== sessionBrowse.start)) {
    setSessionBrowse(null)
  }
  if (artifactBrowse !== null && (!shown || mention?.start !== artifactBrowse.start)) {
    setArtifactBrowse(null)
  }
  if (
    sessionLimitNotice !== null &&
    (!shown ||
      !mention ||
      mention.start !== sessionLimitNotice.start ||
      mention.query !== sessionLimitNotice.query)
  ) {
    setSessionLimitNotice(null)
  }
  const fileBrowseMode =
    shown &&
    canBrowseFiles &&
    mention !== null &&
    browseScope !== null &&
    browseScope.start === mention.start &&
    browseScope.projectPath === projectPath
  const browseFolder = fileBrowseMode ? browseScope.folder : null
  const hostBrowseMode =
    shown &&
    !fileBrowseMode &&
    mention !== null &&
    hostBrowse !== null &&
    hostBrowse.start === mention.start
  const sessionBrowseMode =
    shown &&
    !fileBrowseMode &&
    !hostBrowseMode &&
    mention !== null &&
    sessionBrowse !== null &&
    sessionBrowse.start === mention.start
  const artifactBrowseMode =
    shown &&
    !fileBrowseMode &&
    !hostBrowseMode &&
    !sessionBrowseMode &&
    mention !== null &&
    artifactBrowse !== null &&
    artifactBrowse.start === mention.start
  // The first screen of the menu, with its groups, rather than a second-level list.
  const firstScreen =
    shown && !fileBrowseMode && !hostBrowseMode && !sessionBrowseMode && !artifactBrowseMode
  const sessionBrowseScope: SessionBrowseScope =
    sessionBrowseMode && hasSessionProject ? sessionBrowse.scope : 'all'
  const showArchivedSessions = sessionBrowseMode && !inBotChat ? sessionBrowse.showArchived : false
  const sessionVisibleLimit = sessionBrowseMode
    ? sessionBrowse.visibleLimit
    : SESSION_BROWSE_PAGE_SIZE

  const effectiveCanAssignModel = (canAssignModel ?? canDelegate) && !disabled
  const [modelAssignState, setModelAssignState] = useState<
    | {
        mode: 'insert'
        mention: MentionSpan
        initial: ModelAssignInitialValue | null
        /** A key opened the picker, so the keys go on in it. */
        focus?: 'rail' | 'list'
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
    targetHostId: string | null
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
    query: firstScreen ? mention!.query : null,
    enabled: effectiveCanAssignModel,
  })
  const modelCandidateRows = useMemo<ModelCandidateMentionRow[]>(
    () => modelCandidates.map((candidate) => ({ kind: 'model_candidate', candidate })),
    [modelCandidates],
  )
  const hasModelAssignEntry =
    effectiveCanAssignModel &&
    firstScreen &&
    mention?.query === '' &&
    assignAgents.agents.length > 0
  const { parentAgentId, parentConfig } = useParentPermissionContext({
    sessionId: box.sessionId,
    agentId,
    hostId,
  })
  const { providers: hostProviders, configs: hostProviderConfigs } = useHostModelProviders(hostId)
  const mentionableHosts = useMentionableHosts({
    enabled: shown && !fileBrowseMode && !sessionBrowseMode && !artifactBrowseMode,
    composerHostId: hostId,
    query:
      shown && !fileBrowseMode && !sessionBrowseMode && !artifactBrowseMode ? mention!.query : null,
  })
  const { hostRows, browseHostsOverflow, browseHostRows } = useMemo(() => {
    if (!mentionableHosts.hasMultipleHosts || !mention) {
      return {
        hostRows: [] as HostMentionRow[],
        browseHostsOverflow: null as BrowseHostsMentionRow | null,
        browseHostRows: [] as HostMentionRow[],
      }
    }
    const matched = mentionableHosts.rows
    if (hostBrowseMode) {
      return {
        hostRows: [] as HostMentionRow[],
        browseHostsOverflow: null as BrowseHostsMentionRow | null,
        browseHostRows: matched.map<HostMentionRow>((host) => ({ kind: 'host', host })),
      }
    }
    const emptyQuery = mention.query.trim() === ''
    if (emptyQuery) {
      if (matched.length <= HOST_INLINE_LIMIT) {
        return {
          hostRows: matched.map<HostMentionRow>((host) => ({ kind: 'host', host })),
          browseHostsOverflow: null as BrowseHostsMentionRow | null,
          browseHostRows: [] as HostMentionRow[],
        }
      }
      return {
        hostRows: matched
          .slice(0, HOST_INLINE_LIMIT - 1)
          .map<HostMentionRow>((host) => ({ kind: 'host', host })),
        browseHostsOverflow: {
          kind: 'browse_hosts',
          totalCount: mentionableHosts.totalCount,
        } as const,
        browseHostRows: [] as HostMentionRow[],
      }
    }
    return {
      hostRows: matched
        .slice(0, HOST_INLINE_LIMIT)
        .map<HostMentionRow>((host) => ({ kind: 'host', host })),
      browseHostsOverflow:
        matched.length > HOST_INLINE_LIMIT
          ? ({
              kind: 'browse_hosts',
              totalCount: mentionableHosts.totalCount,
              moreCount: matched.length - HOST_INLINE_LIMIT,
            } as const)
          : null,
      browseHostRows: [] as HostMentionRow[],
    }
  }, [mentionableHosts, mention, hostBrowseMode])
  const grantedSessions = useBotGrantedSessions(
    activeBotId,
    shown && !fileBrowseMode && !hostBrowseMode && !artifactBrowseMode ? mention!.query : null,
    box.sessionId,
  )
  const regularSessions = useRegularMentionableSessions({
    enabled: shown && !inBotChat && !fileBrowseMode && !hostBrowseMode && !artifactBrowseMode,
    query:
      shown && !inBotChat && !fileBrowseMode && !hostBrowseMode && !artifactBrowseMode
        ? mention!.query
        : null,
    excludeSessionId: box.sessionId,
    hostId,
    projectPath: hasSessionProject ? projectPath : null,
    includeArchived: showArchivedSessions,
  })
  const totalSessionsCount = inBotChat ? grantedSessions.rows.length : regularSessions.all.length
  const projectSessionsCount = inBotChat ? 0 : regularSessions.thisProject.length
  const {
    projectSessionRows,
    browseSessionsEntry,
    browseSessionsOverflow,
    browseProjectSessions,
    browseOtherSessions,
    hasMoreBrowseSessions,
    showEmptySessionsNote,
  } = useMemo(() => {
    const emptyQuery = !mention || mention.query.trim() === ''
    if (inBotChat) {
      const matched = grantedSessions.rows
      if (sessionBrowseMode) {
        const sliced = matched
          .slice(0, sessionVisibleLimit)
          .map<ProjectSessionMentionRow>((session) => ({ kind: 'project_session', session }))
        return {
          projectSessionRows: [] as ProjectSessionMentionRow[],
          browseSessionsEntry: null as BrowseSessionsMentionRow | null,
          browseSessionsOverflow: null as BrowseSessionsMentionRow | null,
          browseProjectSessions: sliced,
          browseOtherSessions: [] as ProjectSessionMentionRow[],
          hasMoreBrowseSessions: matched.length > sliced.length,
          showEmptySessionsNote: false,
        }
      }
      if (emptyQuery) {
        return {
          projectSessionRows: matched
            .slice(0, 3)
            .map<ProjectSessionMentionRow>((session) => ({ kind: 'project_session', session })),
          browseSessionsEntry:
            grantedSessions.totalCount > 0
              ? ({ kind: 'browse_sessions', totalCount: grantedSessions.totalCount } as const)
              : null,
          browseSessionsOverflow: null as BrowseSessionsMentionRow | null,
          browseProjectSessions: [] as ProjectSessionMentionRow[],
          browseOtherSessions: [] as ProjectSessionMentionRow[],
          hasMoreBrowseSessions: false,
          showEmptySessionsNote: matched.length === 0,
        }
      }
      return {
        projectSessionRows: matched
          .slice(0, 4)
          .map<ProjectSessionMentionRow>((session) => ({ kind: 'project_session', session })),
        browseSessionsEntry: null as BrowseSessionsMentionRow | null,
        browseSessionsOverflow:
          matched.length > 4
            ? ({
                kind: 'browse_sessions',
                totalCount: grantedSessions.totalCount,
                moreCount: matched.length - 4,
              } as const)
            : null,
        browseProjectSessions: [] as ProjectSessionMentionRow[],
        browseOtherSessions: [] as ProjectSessionMentionRow[],
        hasMoreBrowseSessions: false,
        showEmptySessionsNote: false,
      }
    }

    // Regular chats and New session page.
    if (sessionBrowseMode) {
      if (sessionBrowseScope === 'project' && hasSessionProject) {
        const sliced = regularSessions.thisProject
          .slice(0, sessionVisibleLimit)
          .map<ProjectSessionMentionRow>((session) => ({ kind: 'project_session', session }))
        return {
          projectSessionRows: [] as ProjectSessionMentionRow[],
          browseSessionsEntry: null as BrowseSessionsMentionRow | null,
          browseSessionsOverflow: null as BrowseSessionsMentionRow | null,
          browseProjectSessions: sliced,
          browseOtherSessions: [] as ProjectSessionMentionRow[],
          hasMoreBrowseSessions: regularSessions.thisProject.length > sliced.length,
          showEmptySessionsNote: false,
        }
      }
      const projSliced = regularSessions.thisProject
        .slice(0, sessionVisibleLimit)
        .map<ProjectSessionMentionRow>((session) => ({ kind: 'project_session', session }))
      const remaining = Math.max(0, sessionVisibleLimit - projSliced.length)
      const otherSliced = regularSessions.other
        .slice(0, remaining)
        .map<ProjectSessionMentionRow>((session) => ({ kind: 'project_session', session }))
      return {
        projectSessionRows: [] as ProjectSessionMentionRow[],
        browseSessionsEntry: null as BrowseSessionsMentionRow | null,
        browseSessionsOverflow: null as BrowseSessionsMentionRow | null,
        browseProjectSessions: projSliced,
        browseOtherSessions: otherSliced,
        hasMoreBrowseSessions: regularSessions.all.length > projSliced.length + otherSliced.length,
        showEmptySessionsNote: false,
      }
    }

    if (emptyQuery) {
      const firstRows = (hasSessionProject ? regularSessions.thisProject : regularSessions.all)
        .filter((session) => session.parentTitle === undefined)
        .slice(0, 3)
        .map<ProjectSessionMentionRow>((session) => ({ kind: 'project_session', session }))
      return {
        projectSessionRows: firstRows,
        browseSessionsEntry:
          regularSessions.totalUnfiltered > 0
            ? ({ kind: 'browse_sessions', totalCount: regularSessions.totalUnfiltered } as const)
            : null,
        browseSessionsOverflow: null as BrowseSessionsMentionRow | null,
        browseProjectSessions: [] as ProjectSessionMentionRow[],
        browseOtherSessions: [] as ProjectSessionMentionRow[],
        hasMoreBrowseSessions: false,
        showEmptySessionsNote:
          hasSessionProject &&
          regularSessions.thisProject.length === 0 &&
          regularSessions.totalUnfiltered > 0,
      }
    }

    const matched = regularSessions.all
    return {
      projectSessionRows: matched
        .slice(0, 4)
        .map<ProjectSessionMentionRow>((session) => ({ kind: 'project_session', session })),
      browseSessionsEntry: null as BrowseSessionsMentionRow | null,
      browseSessionsOverflow:
        matched.length > 4
          ? ({
              kind: 'browse_sessions',
              totalCount: regularSessions.totalUnfiltered,
              moreCount: matched.length - 4,
            } as const)
          : null,
      browseProjectSessions: [] as ProjectSessionMentionRow[],
      browseOtherSessions: [] as ProjectSessionMentionRow[],
      hasMoreBrowseSessions: false,
      showEmptySessionsNote: false,
    }
  }, [
    inBotChat,
    mention,
    grantedSessions.rows,
    grantedSessions.totalCount,
    regularSessions,
    sessionBrowseMode,
    sessionBrowseScope,
    hasSessionProject,
    sessionVisibleLimit,
  ])
  const botsById = useBotsStore((s) => (firstScreen ? s.byId : null))
  const botRows = useMemo<BotMentionRow[]>(() => {
    if (!firstScreen || !mention || !botsById) return []
    const limit =
      mention.query.trim() === '' &&
      (hasModelAssignEntry ||
        modelCandidateRows.length > 0 ||
        projectSessionRows.length > 0 ||
        browseSessionsEntry !== null)
        ? 4
        : 6
    return filterMentionableBots(sortedBots(botsById), {
      activeBotId,
      query: mention.query,
      limit,
    }).map((bot) => ({ kind: 'bot', bot }))
  }, [
    firstScreen,
    mention,
    botsById,
    activeBotId,
    hasModelAssignEntry,
    modelCandidateRows.length,
    projectSessionRows.length,
    browseSessionsEntry,
  ])
  const projectOwner = usePanelProjectOwner(box.sidePanel)
  const files = useMentionList(
    draft,
    projectPath,
    shown && !hostBrowseMode && !sessionBrowseMode && !artifactBrowseMode ? mention!.query : null,
    fileBrowseMode,
    browseFolder,
    projectOwner,
  )
  const browseFiles = firstScreen && canBrowseFiles && mention?.query === ''
  // The same choice as the `+` menu's Attach artifact.
  const selectable = useSelectableArtifacts({
    enabled: firstScreen || artifactBrowseMode,
    refresh: firstScreen || artifactBrowseMode,
    draft,
    projectPath: box.artifactProjectPath,
    noProject: box.noProject,
    hostId,
    query: mention?.query ?? '',
    titleOnly: true,
  })
  const artifactLimit = artifactBrowseMode
    ? artifactBrowse.visibleLimit
    : firstScreen && mention?.query !== ''
      ? ARTIFACT_MATCHES
      : 0
  const artifactRows = useMemo<ArtifactMentionRow[]>(
    () =>
      artifactLimit === 0
        ? NO_ARTIFACT_ROWS
        : selectable.items
            .slice(0, artifactLimit)
            .map((artifact) => ({ kind: 'artifact', artifact })),
    [selectable.items, artifactLimit],
  )
  const moreArtifacts = selectable.items.length - artifactRows.length
  const artifactsEntry = useMemo<BrowseArtifactsMentionRow | null>(() => {
    if (!firstScreen) return null
    if (mention?.query === '') return BROWSE_ARTIFACTS_ROW
    return moreArtifacts > 0 ? { kind: 'browse_artifacts', moreCount: moreArtifacts } : null
  }, [firstScreen, mention?.query, moreArtifacts])
  const browserTabs = useMentionBrowserTabs(box.sidePanel, firstScreen ? mention!.query : null)
  const plugins = usePluginMentions(hostId, firstScreen ? mention!.query : null)
  const mentions = useMemo<MentionView>(
    () => ({
      ...files,
      inBotChat,
      hasProject: hasSessionProject,
      currentProjectName,
      fileBrowseMode,
      hostBrowseMode,
      sessionBrowseMode,
      sessionBrowseScope,
      showArchivedSessions,
      searchingArchived: regularSessions.searchingArchived,
      totalSessionsCount,
      projectSessionsCount,
      browseFolder,
      query: shown && mention ? mention.query : '',
      hosts: hostRows,
      browseHostsOverflow,
      browseHosts: browseHostRows,
      browseSessionsEntry,
      browseSessionsOverflow,
      projectSessions: projectSessionRows,
      browseProjectSessions,
      browseOtherSessions,
      hasMoreBrowseSessions,
      showEmptySessionsNote,
      hasBotGrants: grantedSessions.hasGrants,
      sessionLimitNotice: sessionLimitNotice !== null,
      bots: botRows,
      hasModelAssignEntry,
      modelCandidates: modelCandidateRows,
      browseFiles,
      artifactBrowseMode,
      artifactsEntry,
      artifacts: artifactRows,
      hasMoreArtifacts: moreArtifacts > 0,
      artifactsAvailable: selectable.availableCount,
      artifactsNote: selectable.note,
      browserTabs,
      plugins,
    }),
    [
      files,
      inBotChat,
      hasSessionProject,
      currentProjectName,
      fileBrowseMode,
      hostBrowseMode,
      sessionBrowseMode,
      sessionBrowseScope,
      showArchivedSessions,
      regularSessions.searchingArchived,
      totalSessionsCount,
      projectSessionsCount,
      browseFolder,
      shown,
      mention,
      hostRows,
      browseHostsOverflow,
      browseHostRows,
      browseSessionsEntry,
      browseSessionsOverflow,
      projectSessionRows,
      browseProjectSessions,
      browseOtherSessions,
      hasMoreBrowseSessions,
      showEmptySessionsNote,
      grantedSessions.hasGrants,
      sessionLimitNotice,
      botRows,
      hasModelAssignEntry,
      modelCandidateRows,
      browseFiles,
      artifactBrowseMode,
      artifactsEntry,
      artifactRows,
      moreArtifacts,
      selectable.availableCount,
      selectable.note,
      browserTabs,
      plugins,
    ],
  )
  const filesReady =
    !!files.files &&
    !(files.files.error && !files.files.paths.length && !files.files.folders.length)
  // With nothing typed it shows the clean assignment entry / Sessions / Bot top zone and
  // "Reference files" entry below a divider; typed, only while something matches.
  const mentionOpen =
    shown &&
    modelAssignState === null &&
    (fileBrowseMode ||
      hostBrowseMode ||
      sessionBrowseMode ||
      artifactBrowseMode ||
      artifactsEntry !== null ||
      artifactRows.length > 0 ||
      botRows.length > 0 ||
      hasModelAssignEntry ||
      modelCandidateRows.length > 0 ||
      hostRows.length > 0 ||
      browseHostsOverflow !== null ||
      browseSessionsEntry !== null ||
      browseSessionsOverflow !== null ||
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
        hostBrowseMode: listing.hostBrowseMode,
        sessionBrowseMode: listing.sessionBrowseMode,
        artifactBrowseMode: listing.artifactBrowseMode,
        hasBrowseArtifactsEntry: listing.artifactsEntry !== null,
        artifactCount: listing.artifacts.length,
        botCount: listing.bots.length,
        agentCount: 0,
        hasModelAssignEntry: listing.hasModelAssignEntry,
        modelCandidateCount: listing.modelCandidates.length,
        hasBrowseHostsEntry: listing.browseHostsOverflow !== null,
        hostCount: listing.hostBrowseMode ? listing.browseHosts.length : listing.hosts.length,
        hasBrowseSessionsEntry:
          listing.browseSessionsEntry !== null || listing.browseSessionsOverflow !== null,
        sessionCount: listing.sessionBrowseMode
          ? listing.browseProjectSessions.length + listing.browseOtherSessions.length
          : listing.projectSessions.length,
        showEmptySessionsNote: listing.showEmptySessionsNote,
        hasBrowseFilesEntry: listing.browseFiles,
        fileCount: listing.rows.length,
        browserTabCount: listing.browserTabs.length,
        pluginVisible: listing.plugins.rows.length > 0 || listing.plugins.groups.some(shownNote),
      })
    : null
  // With nothing typed the entry sits beside "Reference files"; typed, it follows the matches.
  const artifactsFirst =
    listing !== null &&
    listing.artifactsEntry !== null &&
    listing.artifactsEntry.moreCount === undefined
  const rows: PopoverItem[] =
    showing === 'slash'
      ? slashMatches
      : listing
        ? listing.hostBrowseMode
          ? listing.browseHosts
          : listing.sessionBrowseMode
            ? [...listing.browseProjectSessions, ...listing.browseOtherSessions]
            : listing.fileBrowseMode
              ? [...listing.rows]
              : listing.artifactBrowseMode
                ? listing.artifacts
                : [
                    ...(listing.hasModelAssignEntry ? [ASSIGN_MODEL_ENTRY_ROW] : []),
                    ...listing.modelCandidates,
                    ...listing.hosts,
                    ...(listing.browseHostsOverflow ? [listing.browseHostsOverflow] : []),
                    ...(listing.browseSessionsEntry ? [listing.browseSessionsEntry] : []),
                    ...listing.projectSessions,
                    ...(listing.browseSessionsOverflow ? [listing.browseSessionsOverflow] : []),
                    ...listing.bots,
                    ...(listing.browseFiles ? [BROWSE_FILES_ROW] : []),
                    ...(artifactsFirst ? [listing.artifactsEntry!] : []),
                    ...listing.rows,
                    ...listing.artifacts,
                    ...(listing.artifactsEntry && !artifactsFirst ? [listing.artifactsEntry] : []),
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
  const sessionBrowseKey = hostBrowseMode
    ? ':hosts'
    : sessionBrowseMode
      ? `:sessions:${sessionBrowseScope}:${showArchivedSessions ? '1' : '0'}`
      : artifactBrowseMode
        ? ':artifacts'
        : ''
  // Named by what is typed even while nothing matches, so a list whose last row left is still known.
  const slashList = slash && slash.start !== slashDismissed ? `/${slash.start}:${slash.query}` : ''
  const mentionList =
    shown && mention
      ? `@${mention.start}:${mention.query}${fileBrowseMode ? `:browse:${browseFolderKey}` : sessionBrowseKey}`
      : ''
  const hashList = hashOpen && hash ? `#${hash.start}:${hash.query}` : ''
  const listKey =
    (slashOpen && slashList) || (mentionOpen && mentionList) || hashList || slashList || mentionList
  const defaultIndex = firstSelectablePopoverIndex(rows)
  const restoredIndex =
    highlightTarget && !(fileBrowseMode && files.matching)
      ? rows.findIndex((item) =>
          highlightTarget === 'browse_files'
            ? isBrowseFilesRow(item)
            : highlightTarget === 'browse_hosts'
              ? isBrowseHostsRow(item)
              : highlightTarget === 'browse_sessions'
                ? isBrowseSessionsRow(item)
                : highlightTarget === 'browse_artifacts'
                  ? isBrowseArtifactsRow(item)
                  : isMentionRow(item) &&
                    item.folder &&
                    mentionBrowseRestoreKey(item) === highlightTarget,
        )
      : -1
  // Files match a moment after the typing, and are listed before artifacts, tabs and plugins.
  const filesPending =
    files.matching || (canBrowseFiles && mention?.query !== '' && files.files === undefined)
  const live = useLiveHighlight({
    list: listKey,
    // The menu's rows stay behind the model picker it opened, and are gone once it closes.
    keys:
      open || modelAssignState !== null
        ? rows.map((item) => popoverItemKey(item, listing?.plugins, commandKeys))
        : NO_KEYS,
    start: restoredIndex >= 0 ? restoredIndex : defaultIndex,
    provisional: (index) => {
      const item = rows[index]!
      if (isMentionRow(item)) return files.matching
      if (isPluginRow(item)) {
        return filesPending || (listing?.plugins.groups[item.group]?.searching ?? false)
      }
      return (
        filesPending &&
        (isBrowserTabRow(item) ||
          isArtifactRow(item) ||
          (isBrowseArtifactsRow(item) && item.moreCount !== undefined))
      )
    },
  })
  if (highlightTarget !== null) {
    if (restoredIndex >= 0) {
      live.highlight(restoredIndex)
      setHighlightTarget(null)
    } else if (mention?.query) {
      setHighlightTarget(null)
    }
  }
  const active = open ? live.active : defaultIndex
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
    if (!attachmentsDisabled) {
      const left = attachMention(
        draft,
        row.rootPath ?? projectPath,
        row.path,
        row.folder,
        mentionAttachName(row, projectPath),
      )
      box.limitError(left)
      // The name would stand for nothing without its attachment, so the text stays as it was.
      if (left > 0) return
    }
    const next = replaceMention(source.text, mention, inserted)
    update(next.text, next.caret)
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
    rememberAssignment(hostId, input)
    requestAnimationFrame(() => box.focus())
    return true
  }
  const openModelAssignPickerFromMention = (
    initial: ModelAssignInitialValue | null = null,
    focus?: 'rail' | 'list',
  ) => {
    if (!mention || !effectiveCanAssignModel) return
    setChipModePopover(null)
    setModelAssignState({
      mode: 'insert',
      mention: { start: mention.start, query: mention.query },
      initial,
      focus,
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
      const targetHostId = model.clientHostId !== undefined ? model.clientHostId : hostId
      if (part === 'mode' && !inBotChat) {
        setModelAssignState(null)
        setChipModePopover({
          chipId: model.id,
          targetAgentId: model.agentId,
          targetHostId,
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
          targetHostId,
        },
      })
    },
    [effectiveCanAssignModel, hostId, inBotChat],
  )
  const chooseHost = (row: HostMentionRow) => {
    if (!mention || !row.host.selectable) return
    const liveText = editor.current?.text() ?? source.text
    const token = addDraftHostMention(draft, liveText, {
      hostId: row.host.hostId,
      clientHostId: row.host.clientHostId,
      name: row.host.name,
      ...(row.host.hostName ? { hostName: row.host.hostName } : {}),
      platform: row.host.platform,
      status: row.host.status,
    })
    if (token === null) {
      box.setError(t('mentions.computerLimit', { count: HOST_MENTION_LIMIT }))
      return
    }
    setHostBrowse(null)
    const before = `${liveText.slice(0, mention.start)}${token}`
    const after = liveText.slice(mention.start + 1 + mention.query.length)
    const nextText = after.startsWith(' ') ? `${before}${after}` : `${before} ${after}`
    update(nextText, before.length + 1)
  }
  const chooseBrowseHosts = () => {
    if (!mention) return
    setHighlightTarget(null)
    setBrowseScope(null)
    setSessionBrowse(null)
    setArtifactBrowse(null)
    setHostBrowse({ start: mention.start })
  }
  const chooseProjectSession = (row: ProjectSessionMentionRow) => {
    if (!mention || row.session.offline) return
    const liveText = editor.current?.text() ?? source.text
    const alreadyReferenced = findExistingSessionMentionEnd(draft, liveText, row.session.sessionId)
    if (alreadyReferenced !== null) {
      // Already referenced in this draft: remove the typed `@query` and move caret after the existing chip.
      const cleaned = removeMentionTrigger(liveText, mention)
      const afterExisting = findExistingSessionMentionEnd(
        draft,
        cleaned.text,
        row.session.sessionId,
      )
      const targetCaret =
        afterExisting !== null
          ? cleaned.text[afterExisting] === ' '
            ? afterExisting + 1
            : afterExisting
          : cleaned.caret
      setSessionLimitNotice(null)
      setSessionBrowse(null)
      update(cleaned.text, targetCaret)
      return
    }
    const token = addDraftSessionMention(draft, liveText, {
      sessionId: row.session.sessionId,
      hostId: row.session.hostId,
      clientHostId: row.session.clientHostId,
      ...(row.session.hostName ? { hostName: row.session.hostName } : {}),
      projectPath: row.session.projectPath,
      projectName: row.session.projectName,
      title: row.session.title,
      status: row.session.status,
    })
    if (token === null) {
      // Over the 12-session limit: show inline note at the bottom of the menu, keep menu open.
      setSessionLimitNotice({ start: mention.start, query: mention.query })
      return
    }
    setSessionLimitNotice(null)
    setSessionBrowse(null)
    const before = `${liveText.slice(0, mention.start)}${token}`
    const after = liveText.slice(mention.start + 1 + mention.query.length)
    const nextText = after.startsWith(' ') ? `${before}${after}` : `${before} ${after}`
    update(nextText, before.length + 1)
  }
  const chooseBrowseSessions = () => {
    if (!mention) return
    setHighlightTarget(null)
    setBrowseScope(null)
    setSessionLimitNotice(null)
    setSessionBrowse({
      start: mention.start,
      scope: hasSessionProject ? 'project' : 'all',
      showArchived: false,
      visibleLimit: SESSION_BROWSE_PAGE_SIZE,
    })
  }
  const chooseBrowseFiles = () => {
    if (!mention || !canBrowseFiles || !projectPath) return
    setHighlightTarget(null)
    setSessionBrowse(null)
    setBrowseScope({ start: mention.start, projectPath, folder: null })
  }
  const chooseBrowseArtifacts = () => {
    if (!mention) return
    setHighlightTarget(null)
    setBrowseScope(null)
    setSessionBrowse(null)
    setSessionLimitNotice(null)
    setArtifactBrowse({ start: mention.start, visibleLimit: ARTIFACT_BROWSE_PAGE_SIZE })
  }
  const chooseArtifact = (row: ArtifactMentionRow) => {
    if (!mention) return
    const cleaned = removeMentionTrigger(editor.current?.text() ?? source.text, mention)
    attachArtifactToDraft(draft, toAttachedArtifact(row.artifact, hostId))
    setArtifactBrowse(null)
    update(cleaned.text, cleaned.caret)
  }
  const chooseItem = (item: PopoverItem | undefined) => {
    if (!item) return
    if (isGitHubRefRow(item)) chooseGitHubRef(item)
    else if (isAssignModelEntryRow(item)) openModelAssignPickerFromMention(null, 'rail')
    else if (isModelCandidateRow(item)) chooseModelCandidate(item)
    else if (isHostRow(item)) chooseHost(item)
    else if (isBrowseHostsRow(item)) chooseBrowseHosts()
    else if (isBrowseSessionsRow(item)) chooseBrowseSessions()
    else if (isBotRow(item)) chooseBot(item)
    else if (isProjectSessionRow(item)) chooseProjectSession(item)
    else if (isBrowseFilesRow(item)) chooseBrowseFiles()
    else if (isBrowseArtifactsRow(item)) chooseBrowseArtifacts()
    else if (isArtifactRow(item)) chooseArtifact(item)
    else if (isBrowserTabRow(item)) chooseBrowserTab(item)
    else if (isPluginRow(item)) choosePlugin(item)
    else if (isMentionRow(item)) choose(item)
    else if (slash) {
      const current = editor.current?.text() ?? source.text
      const next = applySlashChoice(current, slash, item, commands)
      setCompletedSlash({ start: next.start, name: next.name })
      setSlashDismissed(next.start)
      slashTracker.reset(draft, next.text, next.caret)
      update(next.text, next.caret)
    }
  }
  const highlightRow = (index: number) => {
    if (highlightTarget !== null) setHighlightTarget(null)
    live.highlight(index)
  }
  const wheelHighlight = useWheelHighlight(highlightRow)
  const dismiss = () => {
    if (slash && (slashOpen || slashNote)) setSlashDismissed(slash.start)
    if (mentionOpen && mention) {
      setMentionDismissed(mention.start)
      setBrowseScope(null)
      setHostBrowse(null)
      setSessionBrowse(null)
      setArtifactBrowse(null)
      setSessionLimitNotice(null)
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

  const navigateBackFromHosts = () => {
    setHighlightTarget('browse_hosts')
    setHostBrowse(null)
  }

  // Left arrow or back button exits the second-level session browser or steps up in folder browse mode.
  const navigateBackFromSessions = () => {
    setHighlightTarget('browse_sessions')
    setSessionBrowse(null)
    setSessionLimitNotice(null)
  }

  const navigateBackFromArtifacts = () => {
    setHighlightTarget('browse_artifacts')
    setArtifactBrowse(null)
  }

  const navigateUp = () => {
    if (hostBrowse) {
      navigateBackFromHosts()
      return
    }
    if (artifactBrowse) {
      navigateBackFromArtifacts()
      return
    }
    if (sessionBrowse) {
      navigateBackFromSessions()
      return
    }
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
    if (removal.removalKey.holds(event)) {
      event.preventDefault()
      return true
    }
    if (removal.selected !== null && event.key !== 'Backspace') {
      removal.clear()
      if (event.key === 'Escape') {
        event.preventDefault()
        return true
      }
    }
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
      live.highlight(moveSelectablePopoverHighlight(rows, active, event.key))
      return true
    }
    const row = rows[active]
    // In the second-level session browser: Tab toggles This project | All, and Backspace on empty
    // query returns to the first screen without deleting `@`.
    if (mentionOpen && mention && sessionBrowseMode && !modified && !composing) {
      if (event.key === 'Tab') {
        event.preventDefault()
        if (!inBotChat && hasSessionProject) {
          setSessionBrowse((prev) =>
            prev
              ? {
                  ...prev,
                  scope: prev.scope === 'project' ? 'all' : 'project',
                  visibleLimit: SESSION_BROWSE_PAGE_SIZE,
                }
              : prev,
          )
        }
        return true
      }
      if (event.key === 'Backspace' && mention.query === '') {
        event.preventDefault()
        navigateBackFromSessions()
        return true
      }
    }
    if (mentionOpen && mention && hostBrowseMode && !modified && !composing) {
      if (event.key === 'Tab' && rows.length === 0) {
        event.preventDefault()
        return true
      }
      if (event.key === 'Backspace' && mention.query === '') {
        event.preventDefault()
        navigateBackFromHosts()
        return true
      }
    }
    // The artifact list has no scope for Tab to switch, so there it picks the row as elsewhere.
    if (mentionOpen && mention && artifactBrowseMode && !modified && !composing) {
      if (event.key === 'Tab' && rows.length === 0) {
        event.preventDefault()
        return true
      }
      if (event.key === 'Backspace' && mention.query === '') {
        event.preventDefault()
        navigateBackFromArtifacts()
        return true
      }
    }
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
        hostBrowseMode,
        sessionBrowseMode,
        artifactBrowseMode,
        hasBrowseFolder: browseFolder !== null,
        activeIsBrowseFiles: Boolean(row && isBrowseFilesRow(row)),
        activeIsBrowseHosts: Boolean(row && isBrowseHostsRow(row)),
        activeIsBrowseSessions: Boolean(row && isBrowseSessionsRow(row)),
        activeIsBrowseArtifacts: Boolean(row && isBrowseArtifactsRow(row)),
        activeIsFolder: Boolean(row && isMentionRow(row) && row.folder),
        activeIsModelAssign: Boolean(
          row && (isAssignModelEntryRow(row) || isModelCandidateRow(row)),
        ),
      })
      if (arrowAction === 'open_model_picker') {
        event.preventDefault()
        if (row && isModelCandidateRow(row)) {
          const { agentId, modelId, defaultEffort } = row.candidate
          openModelAssignPickerFromMention(
            { agentId, modelId, effort: defaultEffort ?? null },
            'list',
          )
        } else {
          openModelAssignPickerFromMention(null, 'rail')
        }
        return true
      }
      if (arrowAction === 'enter_browse_hosts') {
        event.preventDefault()
        chooseBrowseHosts()
        return true
      }
      if (arrowAction === 'enter_browse_sessions') {
        event.preventDefault()
        chooseBrowseSessions()
        return true
      }
      if (arrowAction === 'enter_browse_artifacts') {
        event.preventDefault()
        chooseBrowseArtifacts()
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
    // The row it was meant for may just have left the list, and with the last one the list itself.
    if (!modified && (event.key === 'Enter' || (open && event.key === 'Tab')) && live.takeLost()) {
      event.preventDefault()
      return true
    }
    if (
      event.key === 'Enter' &&
      !modified &&
      mentionOpen &&
      (fileBrowseMode || hostBrowseMode || sessionBrowseMode || artifactBrowseMode) &&
      rows.length === 0
    ) {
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
    if (!open && !modified && event.key === 'Escape' && box.leaveHistory()) return true
    if (
      !open &&
      !modified &&
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      box.moveHistory(event.key === 'ArrowDown')
    )
      return true
    const step = backspaceAttachmentStep({
      event,
      selected: removal.selectedNow(),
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
    if (step.kind !== 'clear') {
      event.preventDefault()
      if (step.kind === 'select') removal.select(step.attachment)
      else if (step.kind === 'remove') removal.remove(step.attachment)
      return true
    }
    removal.clear()
    onKeyDown(event, { popoverOpen: open })
    return event.defaultPrevented
  }
  /** The heading of the group a row of the slash list is in. */
  const slashGroup = (index: number) => {
    const command = slashMatches[index]
    return command && isMultiAgentSlashCommand(command)
      ? t('slash.multiAgentGroup')
      : t('slash.heading')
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

  const modelGroup = listing?.hasModelAssignEntry
    ? 'mentions.recentAssignments'
    : 'mentions.assignModelGroup'
  const mentionModelAssignStart = 0
  const mentionModelAssignCount =
    !listing ||
    listing.fileBrowseMode ||
    listing.hostBrowseMode ||
    listing.sessionBrowseMode ||
    listing.artifactBrowseMode
      ? 0
      : (listing.hasModelAssignEntry ? 1 : 0) + listing.modelCandidates.length
  const mentionHostsStart = mentionModelAssignStart + mentionModelAssignCount
  const mentionHostsOverflowIndex = mentionHostsStart + (listing?.hosts.length ?? 0)
  const mentionHostsTotal =
    !listing ||
    listing.fileBrowseMode ||
    listing.hostBrowseMode ||
    listing.sessionBrowseMode ||
    listing.artifactBrowseMode
      ? 0
      : listing.hosts.length + (listing.browseHostsOverflow ? 1 : 0)
  const mentionSessionsStart = mentionHostsStart + mentionHostsTotal
  const mentionSessionsRowsStart = mentionSessionsStart + (listing?.browseSessionsEntry ? 1 : 0)
  const mentionSessionsOverflowIndex =
    mentionSessionsRowsStart + (listing?.projectSessions.length ?? 0)
  const mentionSessionsTotal =
    !listing ||
    listing.fileBrowseMode ||
    listing.hostBrowseMode ||
    listing.sessionBrowseMode ||
    listing.artifactBrowseMode
      ? 0
      : (listing.browseSessionsEntry ? 1 : 0) +
        listing.projectSessions.length +
        (listing.browseSessionsOverflow ? 1 : 0)
  const mentionBotsStart = mentionSessionsStart + mentionSessionsTotal
  const mentionTopCount =
    !listing ||
    listing.fileBrowseMode ||
    listing.hostBrowseMode ||
    listing.sessionBrowseMode ||
    listing.artifactBrowseMode
      ? 0
      : mentionModelAssignCount + mentionHostsTotal + mentionSessionsTotal + listing.bots.length
  const mentionBrowseIndex = mentionTopCount
  const mentionBrowseEnd = mentionTopCount + (listing?.browseFiles ? 1 : 0)
  const mentionFilesStart = mentionBrowseEnd + (artifactsFirst ? 1 : 0)
  const mentionArtifactsStart = mentionFilesStart + (listing?.rows.length ?? 0)
  const mentionArtifactsEnd = mentionArtifactsStart + (listing?.artifacts.length ?? 0)
  const mentionArtifactsEntryIndex = artifactsFirst ? mentionBrowseEnd : mentionArtifactsEnd
  const mentionBrowserTabsStart =
    mentionArtifactsEnd + (listing?.artifactsEntry && !artifactsFirst ? 1 : 0)
  const mentionPluginsBaseStart = mentionBrowserTabsStart + (listing?.browserTabs.length ?? 0)

  const flatBrowse = Boolean(
    listing?.hostBrowseMode || listing?.sessionBrowseMode || listing?.artifactBrowseMode,
  )
  const artifactsEntryItem = listing?.artifactsEntry && (
    <BrowseArtifactsMentionItem
      id={optionId(mentionArtifactsEntryIndex)}
      subtitle={
        listing.artifactsEntry.moreCount !== undefined
          ? t('mentions.browseArtifactsMore', { count: listing.artifactsEntry.moreCount })
          : (listing.artifactsNote?.text ??
            t('mentions.browseArtifactsCount', { count: listing.artifactsAvailable }))
      }
      highlighted={mentionArtifactsEntryIndex === active}
      onHighlight={() => highlightRow(mentionArtifactsEntryIndex)}
      onChoose={chooseBrowseArtifacts}
    />
  )
  const artifactItems = (start: number) =>
    listing?.artifacts.map((row, i) => {
      const { artifact } = row
      const projectName =
        box.noProject || box.artifactProjectPath !== null
          ? null
          : artifact.scratch
            ? t('artifacts.noProject')
            : (projects.find((p) => p.path === artifact.project)?.name ??
              basename(artifact.project))
      return (
        <ArtifactMentionItem
          key={artifact.id}
          id={optionId(start + i)}
          artifact={artifact}
          projectName={projectName}
          query={listing.query}
          highlighted={start + i === active}
          onHighlight={() => highlightRow(start + i)}
          onChoose={() => chooseArtifact(row)}
        />
      )
    })

  return (
    <>
      <div
        ref={group}
        className="kettu-prompt"
        data-disabled={disabled || undefined}
        data-prompt-draft={draft}
        data-prompt-session={box.sessionId ?? undefined}
        data-prompt-bot={activeBotId ?? undefined}
        data-prompt-host={hostId ?? undefined}
      >
        {!inSide && <ResizeGrip editor={editor} />}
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
          onRemove={removal.remove}
          onUndo={removal.undoLast}
          removalKey={removal.removalKey}
          onLeave={box.focus}
          hidden={trayHidden}
          selected={removal.selected}
        />
        <span className="sr-only" aria-live="polite">
          {removal.notice}
        </span>
        <div className="kettu-prompt__editor flex min-h-0 min-w-0 shrink flex-col">
          <ComposerEditor
            ref={editor}
            initialText={source.text}
            readInitialText={() => readDraft(draft)}
            label={label}
            placeholder={placeholder}
            suggestion={suggestion}
            preview={stashPreview}
            disabled={disabled}
            chipContext={chips.chipContext}
            size={size}
            popover={open ? { listId, activeId: active >= 0 ? optionId(active) : undefined } : null}
            onChange={(next, caret) => {
              removal.clear()
              box.changed(next, caret)
            }}
            onCaret={setCaret}
            onKeyDown={keyDown}
            // Undo while a sent message shows puts the draft back, as Escape does.
            onUndo={(depth) =>
              removal.undo(depth) || (box.historyPosition !== null && box.leaveHistory())
            }
            onPaste={box.onPaste}
            onFocus={() => {
              setFocused(true)
              box.onActivity?.()
            }}
            onBlur={blur}
            onCompositionStart={() => {
              box.cancelHistory()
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
                        ? 'w-[calc(440px*var(--ui-scale))] max-w-(--available-width)'
                        : 'w-96 max-w-(--available-width)'
                      : 'w-max min-w-[calc(280px*var(--ui-scale))] max-w-[min(540px*var(--ui-scale),var(--available-width))]',
                )}
              >
                {open && (
                  <PartBoundary>
                    {hashListing ? (
                      <GitHubRefHeading id={`${listId}-label`} picker={hashListing} />
                    ) : listing && listing.hostBrowseMode ? (
                      <HostBrowseHeader
                        id={`${listId}-label`}
                        query={listing.query}
                        onBack={navigateBackFromHosts}
                      />
                    ) : listing && listing.sessionBrowseMode ? (
                      <SessionBrowseHeader
                        id={`${listId}-label`}
                        query={listing.query}
                        inBotChat={listing.inBotChat}
                        hasProject={listing.hasProject}
                        scope={listing.sessionBrowseScope}
                        projectCount={listing.projectSessionsCount}
                        allCount={listing.totalSessionsCount}
                        showArchived={listing.showArchivedSessions}
                        onBack={navigateBackFromSessions}
                        onScopeChange={(nextScope) =>
                          setSessionBrowse((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  scope: nextScope,
                                  visibleLimit: SESSION_BROWSE_PAGE_SIZE,
                                }
                              : prev,
                          )
                        }
                        onShowArchivedChange={(nextArchived) =>
                          setSessionBrowse((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  showArchived: nextArchived,
                                  visibleLimit: SESSION_BROWSE_PAGE_SIZE,
                                }
                              : prev,
                          )
                        }
                      />
                    ) : listing && listing.artifactBrowseMode ? (
                      <ArtifactBrowseHeader
                        id={`${listId}-label`}
                        query={listing.query}
                        onBack={navigateBackFromArtifacts}
                      />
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
                          {slashGroup(0)}
                        </div>
                      )
                    )}
                    <div
                      {...wheelHighlight}
                      role="listbox"
                      id={listId}
                      aria-labelledby={
                        showing === 'slash' ||
                        hashListing ||
                        Boolean(listing?.fileBrowseMode) ||
                        Boolean(listing?.hostBrowseMode) ||
                        Boolean(listing?.sessionBrowseMode) ||
                        Boolean(listing?.artifactBrowseMode)
                          ? `${listId}-label`
                          : undefined
                      }
                      aria-label={
                        showing !== 'slash' &&
                        !hashListing &&
                        !listing?.fileBrowseMode &&
                        !listing?.hostBrowseMode &&
                        !listing?.sessionBrowseMode &&
                        !listing?.artifactBrowseMode
                          ? label
                          : undefined
                      }
                      onScroll={(event) => {
                        const el = event.currentTarget
                        if (el.scrollTop + el.clientHeight < el.scrollHeight - 48) return
                        if (listing?.artifactBrowseMode && listing.hasMoreArtifacts) {
                          setArtifactBrowse((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  visibleLimit: prev.visibleLimit + ARTIFACT_BROWSE_PAGE_SIZE,
                                }
                              : prev,
                          )
                        }
                        if (listing?.sessionBrowseMode && listing.hasMoreBrowseSessions) {
                          setSessionBrowse((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  visibleLimit: prev.visibleLimit + SESSION_BROWSE_PAGE_SIZE,
                                }
                              : prev,
                          )
                        }
                      }}
                      className={cn(
                        'relative isolate min-h-0 flex-1 scroll-fade-y scrollbar-gutter-stable overflow-y-auto overscroll-contain pointer-fine:-mr-1.25',
                        // The names share a column, so every description starts on one line.
                        showing === 'slash' &&
                          'grid auto-rows-max grid-cols-[fit-content(42%)_minmax(0,1fr)_auto] content-start',
                        rows.length === 0 &&
                          !listing?.showEmptySessionsNote &&
                          !listing?.hostBrowseMode &&
                          !listing?.sessionBrowseMode &&
                          !listing?.artifactBrowseMode &&
                          !listing?.plugins.groups.some(shownNote) &&
                          'hidden',
                      )}
                    >
                      <GlideHighlight className="-z-1 rounded-md" />
                      {listing && mentionLayout && listing.hostBrowseMode && (
                        <div role="group">
                          {listing.browseHosts.map((row, i) => (
                            <HostMentionItem
                              key={row.host.key}
                              id={optionId(i)}
                              row={row.host}
                              query={listing.query}
                              highlighted={i === active}
                              onHighlight={() => highlightRow(i)}
                              onChoose={() => chooseHost(row)}
                            />
                          ))}
                        </div>
                      )}
                      {listing && mentionLayout && listing.sessionBrowseMode && (
                        <>
                          {listing.browseProjectSessions.length === 0 &&
                          listing.browseOtherSessions.length === 0 ? (
                            <p className="px-2 py-2 text-small text-tertiary">
                              {listing.searchingArchived ? (
                                <span className="flex items-center gap-2">
                                  <Spinner className="size-3.5" />
                                  {t('mentions.sessionsSearchingArchived')}
                                </span>
                              ) : !listing.inBotChat &&
                                listing.sessionBrowseScope === 'project' &&
                                listing.query.trim() !== '' ? (
                                <>
                                  {t('mentions.sessionsEmptySearchInProject', {
                                    query: listing.query.trim(),
                                  })}
                                  <button
                                    type="button"
                                    tabIndex={-1}
                                    onMouseDown={(event) => event.preventDefault()}
                                    onClick={() =>
                                      setSessionBrowse((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              scope: 'all',
                                              visibleLimit: SESSION_BROWSE_PAGE_SIZE,
                                            }
                                          : prev,
                                      )
                                    }
                                    className="cursor-pointer font-medium text-primary hover:underline"
                                  >
                                    {t('mentions.sessionsScopeAll')}
                                  </button>
                                </>
                              ) : !listing.inBotChat &&
                                listing.sessionBrowseScope === 'project' &&
                                listing.query.trim() === '' ? (
                                t('mentions.sessionsEmptyProject')
                              ) : (
                                t('mentions.sessionsEmptyAll')
                              )}
                            </p>
                          ) : (
                            <>
                              {listing.browseProjectSessions.length > 0 && (
                                <div role="group">
                                  {!listing.inBotChat && listing.sessionBrowseScope === 'all' && (
                                    <div className="flex h-6.5 shrink-0 items-center px-2 text-small font-medium text-tertiary">
                                      {listing.currentProjectName
                                        ? `${t('mentions.sessionsScopeProject')} · ${listing.currentProjectName}`
                                        : t('mentions.sessionsScopeProject')}
                                    </div>
                                  )}
                                  {listing.browseProjectSessions.map((row, i) => (
                                    <ProjectSessionMentionItem
                                      key={row.session.sessionId}
                                      id={optionId(i)}
                                      row={row.session}
                                      showProject={listing.inBotChat}
                                      query={listing.query}
                                      highlighted={i === active}
                                      onHighlight={() => highlightRow(i)}
                                      onChoose={() => chooseProjectSession(row)}
                                    />
                                  ))}
                                </div>
                              )}
                              {listing.browseOtherSessions.length > 0 && (
                                <div
                                  role="group"
                                  className={cn(listing.browseProjectSessions.length > 0 && 'mt-1')}
                                >
                                  <div className="flex h-6.5 shrink-0 items-center px-2 text-small font-medium text-tertiary">
                                    {t('mentions.sessionsOtherGroup')}
                                  </div>
                                  {listing.browseOtherSessions.map((row, i) => {
                                    const index = listing.browseProjectSessions.length + i
                                    return (
                                      <ProjectSessionMentionItem
                                        key={row.session.sessionId}
                                        id={optionId(index)}
                                        row={row.session}
                                        showProject
                                        query={listing.query}
                                        highlighted={index === active}
                                        onHighlight={() => highlightRow(index)}
                                        onChoose={() => chooseProjectSession(row)}
                                      />
                                    )
                                  })}
                                </div>
                              )}
                            </>
                          )}
                        </>
                      )}
                      {listing?.artifactBrowseMode && (
                        <>
                          {listing.artifactsNote && (
                            <ArtifactsNote note={listing.artifactsNote} className="px-2 py-2" />
                          )}
                          {artifactItems(0)}
                        </>
                      )}
                      {listing && mentionLayout && !flatBrowse && (
                        <>
                          {mentionLayout.showModelAssignGroup && (
                            <div
                              role="group"
                              aria-labelledby={`${listId}-model-assign`}
                              className={cn(
                                (mentionLayout.showHostsGroup ||
                                  mentionLayout.showSessionsGroup ||
                                  mentionLayout.showBotsGroup) &&
                                  'mb-1',
                              )}
                            >
                              {listing.hasModelAssignEntry && (
                                <AssignModelEntryItem
                                  id={optionId(mentionModelAssignStart)}
                                  highlighted={mentionModelAssignStart === active}
                                  onHighlight={() => highlightRow(mentionModelAssignStart)}
                                  onChoose={() => openModelAssignPickerFromMention(null)}
                                />
                              )}
                              {listing.modelCandidates.length > 0 && (
                                <div
                                  id={`${listId}-model-assign`}
                                  className="flex h-6.5 shrink-0 items-center justify-between gap-2 px-2 text-small font-medium text-tertiary"
                                >
                                  <span className="shrink-0">{t(modelGroup)}</span>
                                  <span className="min-w-0 truncate text-caption font-normal text-tertiary">
                                    {t('mentions.assignModelGroupHint')}
                                  </span>
                                </div>
                              )}
                              {listing.modelCandidates.map((row, i) => {
                                const index =
                                  mentionModelAssignStart +
                                  (listing.hasModelAssignEntry ? 1 : 0) +
                                  i
                                return (
                                  <ModelCandidateMentionItem
                                    key={popoverItemKey(row, listing.plugins, commandKeys)}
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
                          {mentionLayout.showHostsGroup && (
                            <div
                              role="group"
                              aria-labelledby={`${listId}-hosts`}
                              className={cn(
                                (mentionLayout.showSessionsGroup || mentionLayout.showBotsGroup) &&
                                  'mb-1',
                              )}
                            >
                              <div
                                id={`${listId}-hosts`}
                                className="flex h-6.5 shrink-0 items-center justify-between gap-2 px-2 text-small font-medium text-tertiary"
                              >
                                <span className="shrink-0">{t('mentions.computers')}</span>
                                <span className="min-w-0 truncate text-caption font-normal text-tertiary">
                                  {t('mentions.computersHint')}
                                </span>
                              </div>
                              {listing.hosts.map((row, i) => {
                                const index = mentionHostsStart + i
                                return (
                                  <HostMentionItem
                                    key={row.host.key}
                                    id={optionId(index)}
                                    row={row.host}
                                    query={listing.query}
                                    highlighted={index === active}
                                    onHighlight={() => highlightRow(index)}
                                    onChoose={() => chooseHost(row)}
                                  />
                                )
                              })}
                              {listing.browseHostsOverflow && (
                                <BrowseHostsMentionItem
                                  id={optionId(mentionHostsOverflowIndex)}
                                  totalCount={listing.browseHostsOverflow.totalCount}
                                  moreCount={listing.browseHostsOverflow.moreCount}
                                  highlighted={mentionHostsOverflowIndex === active}
                                  onHighlight={() => highlightRow(mentionHostsOverflowIndex)}
                                  onChoose={chooseBrowseHosts}
                                />
                              )}
                            </div>
                          )}
                          {mentionLayout.showSessionsGroup && (
                            <div
                              role="group"
                              aria-labelledby={`${listId}-sessions`}
                              className={cn(mentionLayout.showBotsGroup && 'mb-1')}
                            >
                              <div
                                id={`${listId}-sessions`}
                                className="flex h-6.5 shrink-0 items-center justify-between gap-2 px-2 text-small font-medium text-tertiary"
                              >
                                <span className="shrink-0">
                                  {listing.inBotChat
                                    ? t('mentions.projectSessions')
                                    : t('mentions.sessions')}
                                </span>
                                <span className="min-w-0 truncate text-caption font-normal text-tertiary">
                                  {listing.inBotChat
                                    ? t('mentions.projectSessionsHint')
                                    : listing.hasProject && listing.query.trim() === ''
                                      ? t('mentions.sessionsHint')
                                      : null}
                                </span>
                              </div>
                              {listing.browseSessionsEntry && (
                                <BrowseSessionsMentionItem
                                  id={optionId(mentionSessionsStart)}
                                  totalCount={listing.browseSessionsEntry.totalCount}
                                  highlighted={mentionSessionsStart === active}
                                  onHighlight={() => highlightRow(mentionSessionsStart)}
                                  onChoose={chooseBrowseSessions}
                                />
                              )}
                              {listing.projectSessions.map((row, i) => {
                                const index = mentionSessionsRowsStart + i
                                const isThisProject =
                                  !listing.inBotChat &&
                                  'isThisProject' in row.session &&
                                  row.session.isThisProject
                                return (
                                  <ProjectSessionMentionItem
                                    key={row.session.sessionId}
                                    id={optionId(index)}
                                    row={row.session}
                                    showProject={!isThisProject}
                                    query={listing.query}
                                    highlighted={index === active}
                                    onHighlight={() => highlightRow(index)}
                                    onChoose={() => chooseProjectSession(row)}
                                  />
                                )
                              })}
                              {listing.browseSessionsOverflow && (
                                <BrowseSessionsMentionItem
                                  id={optionId(mentionSessionsOverflowIndex)}
                                  totalCount={listing.browseSessionsOverflow.totalCount}
                                  moreCount={listing.browseSessionsOverflow.moreCount}
                                  highlighted={mentionSessionsOverflowIndex === active}
                                  onHighlight={() => highlightRow(mentionSessionsOverflowIndex)}
                                  onChoose={chooseBrowseSessions}
                                />
                              )}
                              {listing.showEmptySessionsNote && (
                                <p className="px-2 py-1 text-small text-tertiary">
                                  {listing.inBotChat
                                    ? listing.hasBotGrants
                                      ? t('mentions.projectSessionsEmpty')
                                      : t('mentions.projectSessionsNoGrants')
                                    : t('mentions.sessionsEmptyProject')}
                                </p>
                              )}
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
                              {artifactsFirst && artifactsEntryItem}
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
                          {artifactsFirst &&
                            !mentionLayout.showReferenceFilesHeading &&
                            artifactsEntryItem}
                          {listing.artifacts.length > 0 && (
                            <div
                              role="group"
                              aria-labelledby={`${listId}-artifacts`}
                              className={cn(
                                listing.rows.length > 0 && 'mt-1 border-t border-subtle pt-1',
                              )}
                            >
                              <div
                                id={`${listId}-artifacts`}
                                className="flex h-6.5 shrink-0 items-center px-2 text-small font-medium text-tertiary"
                              >
                                {t('mentions.artifacts')}
                              </div>
                              {artifactItems(mentionArtifactsStart)}
                              {!artifactsFirst && artifactsEntryItem}
                            </div>
                          )}
                          {!listing.fileBrowseMode && listing.browserTabs.length > 0 && (
                            <div
                              role="group"
                              aria-labelledby={`${listId}-browser-tabs`}
                              className={cn(
                                mentionBrowserTabsStart > mentionTopCount &&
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
                                    (mentionBrowserTabsStart > mentionTopCount ||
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
                            !isHostRow(item) &&
                            !isBrowseHostsRow(item) &&
                            !isBrowseSessionsRow(item) &&
                            !isProjectSessionRow(item) &&
                            !isBrowseFilesRow(item) &&
                            !isBrowseArtifactsRow(item) &&
                            !isArtifactRow(item) &&
                            !isMentionRow(item) &&
                            !isBrowserTabRow(item) &&
                            !isPluginRow(item) ? (
                            <Fragment key={commandKeys.get(item)!}>
                              {index > 0 && slashGroup(index) !== slashGroup(index - 1) && (
                                <div
                                  role="presentation"
                                  className="col-span-3 mt-1 flex h-6.5 items-center border-t border-subtle px-2 pt-1 text-small font-medium text-tertiary"
                                >
                                  {slashGroup(index)}
                                </div>
                              )}
                              <SlashItem
                                id={optionId(index)}
                                command={item}
                                displayName={slash ? slashMatchName(item, slash.query) : item.name}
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
                    {listing && listing.sessionLimitNotice && (
                      <p
                        role="alert"
                        data-mention-session-limit=""
                        className="shrink-0 border-t border-subtle px-2.5 pt-1.5 pb-1 text-small text-danger"
                      >
                        {t('mentions.sessionLimit', { count: SESSION_MENTION_LIMIT })}
                      </p>
                    )}
                    {listing && !flatBrowse && (
                      <MentionFooter
                        list={listing}
                        browseMode={listing.fileBrowseMode}
                        browseFolder={listing.browseFolder}
                        query={listing.query}
                        more={
                          listing.fileBrowseMode
                            ? 0
                            : mentionHostsTotal +
                              mentionSessionsTotal +
                              listing.bots.length +
                              (listing.hasModelAssignEntry ? 1 : 0) +
                              listing.modelCandidates.length +
                              (listing.browseFiles ? 1 : 0) +
                              listing.artifacts.length +
                              listing.browserTabs.length +
                              listing.plugins.rows.length
                        }
                        activeRow={activeMentionRow}
                        suppressNoProject={listing.inBotChat}
                        suppressKeysHint={Boolean(mentionLayout?.showReferenceFilesHeading)}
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
                  </PartBoundary>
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
      {effectiveCanAssignModel && modelAssignState !== null && (
        <ModelAssignPopover
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setModelAssignState(null)
              requestAnimationFrame(() => box.focus())
            }
          }}
          anchorRef={() =>
            modelAssignState.mode === 'edit' ? modelAssignState.anchor : group.current
          }
          hostId={hostId}
          sessionId={box.sessionId}
          currentAgentId={agentId}
          agents={assignAgents.agents}
          delegateById={assignAgents.delegateById}
          inBotChat={inBotChat}
          initialValue={modelAssignState.initial}
          editing={modelAssignState.mode === 'edit'}
          onBackToMenu={
            modelAssignState.mode === 'insert'
              ? () => {
                  setModelAssignState(null)
                  setMentionDismissed(null)
                  requestAnimationFrame(() => box.focus())
                }
              : undefined
          }
          onEscapeMenu={
            modelAssignState.mode === 'insert'
              ? () => setMentionDismissed(modelAssignState.mention.start)
              : undefined
          }
          focusOnOpen={modelAssignState.mode === 'insert' ? modelAssignState.focus : undefined}
          onCommit={(resolved) => {
            if (modelAssignState.mode === 'edit') {
              if (updateDraftModelMention(draft, modelAssignState.chipId, resolved)) {
                rememberAssignment(hostId, resolved)
              }
              requestAnimationFrame(() => box.focus())
            } else {
              insertModelChipAtMention(modelAssignState.mention, resolved)
            }
          }}
        />
      )}
      {effectiveCanAssignModel && !inBotChat && chipModePopover !== null && (
        <ModelChipModePopover
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setChipModePopover(null)
              requestAnimationFrame(() => box.focus())
            }
          }}
          anchor={chipModePopover.anchor}
          hostId={chipModePopover.targetHostId ?? hostId}
          composerHostId={hostId}
          sessionId={box.sessionId}
          currentAgentId={agentId}
          targetAgentId={chipModePopover.targetAgentId}
          selectedModeId={chipModePopover.selectedModeId}
          delegateById={
            (chipModePopover.targetHostId ?? hostId) === hostId
              ? assignAgents.delegateById
              : undefined
          }
          onSelectMode={(choice) => {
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
      {!attachmentsDisabled && (hostId !== null || isWeb) && (
        <HostAttachmentDialogs
          draft={draft}
          hostId={hostId}
          remoteHostName={remoteHostName}
          initialRemoteFolder={initialRemoteFolder}
          initialRemoteFileFolder={initialRemoteFileFolder}
          maxSelect={Math.max(0, ATTACHMENT_LIMIT - attachments.length)}
          remoteFolderPickerMounted={box.remoteFolderPickerMounted}
          remoteFolderPickerOpen={box.remoteFolderPickerOpen}
          setRemoteFolderPickerOpen={box.setRemoteFolderPickerOpen}
          remoteFilePickerMounted={box.remoteFilePickerMounted}
          remoteFilePickerOpen={box.remoteFilePickerOpen}
          setRemoteFilePickerOpen={box.setRemoteFilePickerOpen}
          onLimitError={box.limitError}
          onFocus={box.focus}
        />
      )}
      {chips.overlays}
      <TextDialog target={viewing} onClose={() => setViewing(null)} />
    </>
  )
})
