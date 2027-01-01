import {
  REMOVED_WHILE_STARTING,
  type RetrySwitchAgentParams,
  type ReturnedMessage,
  type SessionPinScope,
  type SessionSummary,
} from '@shared/agent-host'
import { hostOfScopedBotId } from '@shared/bot-sidebar-dedupe'
import { referencedHostMentions } from '@shared/host-mentions'
import { referencedModelMentions } from '@shared/model-mentions'
import { PLUGIN_REF_ID, PLUGIN_REF_LIMITS } from '@shared/plugin-refs'
import { PLUGIN_ID } from '@shared/plugins'
import { referencedDraftQuotes, referencedDraftSessionMentions } from '@shared/prompt-stash'
import { randomId } from '@shared/random-id'
import { browserRegionNoteText, restoreRewoundBrowserRegionNotes } from '@shared/attachments'
import { userContentText as promptText } from '@shared/composer-restore'
import { formatRewoundDraftMetadata, splitRewoundDraftMetadata } from '@shared/rewound-draft'
import {
  failedAfterTurnEnd,
  retryableTurn,
  stripLegacyBotContext,
  type AgentId,
  type QueuedPrompt,
  type SessionProviderView,
  type UserContent,
} from '@shared/thread'
import {
  clearSessionCancelRestore,
  trackNewSessionSend,
} from '@renderer/features/session/composer/cancel-restore'
import { removeStashedPromptsForDeletedSession } from '@renderer/features/session/composer/use-prompt-stash'
import {
  clearDraft,
  clearSessionDrafts,
  draftedSessions,
  flushDraft,
  NEW_SESSION_DRAFT,
  newSessionDraftId,
  readDraft,
  writeDraft,
  writeDraftAttachments,
} from '@renderer/features/session/composer/drafts'
import {
  draftArtifactAttachments,
  formatAttachedArtifactsPrompt,
  hydrateDraftArtifactAttachments,
  setDraftArtifactAttachments,
} from '@renderer/features/session/composer/artifact-attachments'
import {
  draftBrowserAnnotations,
  formatBrowserAnnotationsPrompt,
  hydrateDraftBrowserAnnotations,
  setDraftBrowserAnnotations,
} from '@renderer/features/session/composer/browser-annotations'
import {
  draftDelegateTarget,
  hydrateDraftDelegateTarget,
  setDraftDelegateTarget,
} from '@renderer/features/session/composer/delegation'
import { bringSendBack, setSendAside } from '@renderer/features/session/composer/draft-send'
import {
  noteDraftReturned,
  putBackMessage,
  takeDraft,
  takeReturnedMessage,
  type FirstMessage,
} from '@renderer/features/session/composer/returned-messages'
import { textAbove } from '@renderer/features/session/composer/returned-text'
import { mentionResolver, NO_SURFACES, pluginRefs } from '@renderer/features/session/composer/chips'
import { draftQuotes, setDraftQuotes } from '@renderer/features/session/composer/draft-quotes'
import {
  draftHostMentions,
  setDraftHostMentions,
} from '@renderer/features/session/composer/host-mentions'
import {
  draftModelMentions,
  setDraftModelMentions,
} from '@renderer/features/session/composer/model-mentions'
import {
  draftMentions,
  hydrateDraftMentions,
  setDraftMentions,
} from '@renderer/features/session/composer/plugin-mentions'
import {
  draftSessionMentions,
  noteSessionMentionDeleted,
  setDraftSessionMentions,
} from '@renderer/features/session/composer/session-mentions'
import {
  attachmentsOver,
  awaitAttachments,
  sentAttachmentCount,
} from '@renderer/features/session/composer/attachment-room'
import {
  attachmentContent,
  attachmentsOverMessage,
  contentAttachments,
  dropAttachments,
  hydrateDraftAttachments,
  releaseResent,
  releaseResentDraft,
  resetAttachments,
  restoreAttachments,
  savedAttachmentsOf,
} from '@renderer/features/session/composer/attachments'
import { noteGoneSession, saysGone } from './gone-sessions'
import {
  clearDraftPromptRefs,
  hydrateInlinePromptRefs,
  restoreParsedPromptRefs,
  splitRestorablePrompt,
} from './restorable-prompt'
import { composeNewSessionDraftText } from '@renderer/features/session/new-session/first-prompt'
import { loadMarkdown, preloadRenderers } from '@renderer/features/session/markdown/preload'
import { refreshQueue, settleQueuedRequest } from '@renderer/features/session/queue-request'
import { toast } from '@renderer/components/ui/toast'
import {
  errorCode,
  errorMessage,
  forgetSessionHost,
  host,
  hostAt,
  sessionHost,
} from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { sessionFolder } from '@renderer/lib/session-folder'
import {
  commitDraftBrowserTransfer,
  hasDraftBrowser,
  transferDraftBrowserToSession,
} from '@renderer/stores/browser'
import { readHostDefaultAgent } from '@renderer/features/session/new-session/default-agent'
import {
  claimPreparedForCreate,
  sessionStarted,
} from '@renderer/features/session/new-session/prepared'
import { roleStarted, useRoleChoice } from '@renderer/features/session/new-session/role-choice'
import {
  picksOf,
  settlePick,
  useAgentOptionsStore,
  type OptionValues,
} from '@renderer/stores/agent-options'
import { clearStagedSwitch, stagedSwitchTarget } from '@renderer/features/session/send-with-switch'
import { setPendingSwitch } from '@renderer/stores/agent-switch'
import { agentName, useAgentsStore } from '@renderer/stores/agents'
import {
  draftAttachments,
  setDraftAttachments,
  type DraftAttachment,
} from '@renderer/stores/attachments'
import {
  activeProjects,
  findProjectForPath,
  findProjectForSession,
  isFolderMissing,
  projectFolders,
  projectOwnsPath,
  useProjectsStore,
} from '@renderer/stores/projects'
import {
  hostSupportsArchivedLazy,
  hydrateSessionSummary,
  scheduleArchivedStatsRefresh,
} from '@renderer/stores/archived-sessions'
import {
  childSummaries,
  hostOfSession,
  isScratchFolder,
  listedSubSessions,
  sessionArchived,
  sessionTitle,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { closeOwnWindow } from '@renderer/stores/session-windows'
import {
  activeWorkspaceNewSessionScope,
  allowsTerminal,
  useHostsStore,
} from '@renderer/stores/hosts'
import {
  assignTerminals,
  busyTerminalsOf,
  loadTerminals,
  type TerminalState,
} from '@renderer/stores/terminals'
import { openProjectFolder } from '@renderer/stores/project-open'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  allPanes,
  findPane,
  focusedPane,
  isSplit,
  paneWithSession,
} from '@renderer/features/split/layout'
import { newSessionPaneDraft } from '@renderer/features/split/new-session-project'
import {
  addPendingSession,
  clonePendingWorktree,
  failPendingSession,
  paneOfPending,
  pendingForPane,
  removePendingSession,
  usePendingSession,
  type PendingSession,
  type PendingSessionWorktree,
  type SubmittedNewSessionDraft,
} from '@renderer/stores/pending-sessions'
import { focusSession, forgetSession } from '@renderer/stores/threads'
import { clearFileReviewsSession } from '@renderer/stores/file-reviews'
import { forgetFilePanel } from '@renderer/stores/files'
import { clearReplyCommentsSession, commentsOf } from '@renderer/stores/reply-comments'
import { clearSideWindow } from '@renderer/stores/sides'
import {
  chooseNewSessionHost,
  clearFloatingBoardAutoHidden,
  clearSubmittedNewSessionDraft,
  closeLayoutSession,
  closeSplitPane,
  expandPinnedGroup,
  handDraftBoardPanel,
  handDraftBrowserPanel,
  newSessionAt,
  newSessionNoProjectPanel,
  newSessionPanel,
  openNewSession,
  openSession,
  paneViewOf,
  placeNewSession,
  showCreatedSession,
  useViewStore,
} from '@renderer/stores/view'
import { emitAppEvent } from './events'
import { goneHosts, hostListed } from './host-sessions'
import { withAutomaticNavigation } from './navigation-context'
import { followSessionChange } from './session-changes'
import {
  clearExistingWorktree,
  clearManualWhere,
  selectExistingWorktree,
  setExistingWorktree,
  setManualWhere,
  useWorktreeChoice,
  writeSlug,
  type ExistingWorktreeSelection,
} from '@renderer/stores/worktree-choice'
import {
  chooseNewSessionMode,
  useWorkflowChoice,
} from '@renderer/features/session/new-session/workflow-choice'
import { isExistingWorktreeRequest } from '@shared/existing-worktree'

export {
  usePendingSession,
  type PendingSession,
  type PendingSessionWorktree,
  type SubmittedNewSessionDraft,
}

/** Asks for a folder and opens it as a project; null when that ended without one to go to. */
export async function addProjectFromDialog(): Promise<string | null> {
  const path = await window.kettu.dialogs.openProject()
  if (!path) return null
  return (await openProjectFolder(path))?.path ?? null
}

/** Open project from the menu, the keyboard or search, which have no place to show a failure. */
export async function openProjectDialog(): Promise<void> {
  let path: string | null
  try {
    path = await addProjectFromDialog()
  } catch (error) {
    toast(i18n.t('shell:openProjectFailed', { error: errorMessage(error) }), undefined, {
      tone: 'warning',
    })
    return
  }
  if (path) newSession(path)
}

/**
 * The New session screen, with the default agent, in the given project or the selected one; with
 * No project when asked, or when the selected folder is a scratch session's.
 */
export function newSession(
  projectPath: string | null = null,
  noProject = false,
  hostId?: string | null,
): void {
  const start = newSessionStart(projectPath, noProject, hostId)
  if (!start[2]) {
    const targetProject =
      start[0] ??
      useViewStore.getState().newSessionDraft?.projectPath ??
      useViewStore.getState().projectPath
    if (targetProject !== null) clearExistingWorktree(targetProject)
  }
  openNewSession(...start)
}

/**
 * Opens New session in `projectPath` (switching out of workflow mode if active) with an existing
 * live worktree pre-selected so any agent and model can be chosen on that worktree.
 */
export function openNewSessionInWorktree(
  projectPath: string,
  worktree: ExistingWorktreeSelection,
): void {
  selectExistingWorktree(projectPath, worktree)
  if (useWorkflowChoice.getState().modes[projectPath] === 'workflow') {
    chooseNewSessionMode(projectPath, 'chat')
  }
  openNewSession(...newSessionStart(projectPath, false))
}

/**
 * Resolves the target host when opening a No project new session from a global shortcut or menu
 * command, keeping remote-host workflows on their current host.
 */
function currentNewSessionHost(): string | null {
  const { projectPath: selected, newSessionDraft, main } = useViewStore.getState()
  let resolved: string | null = null
  if (main.kind === 'new') {
    if (main.botId) resolved = hostOfScopedBotId(main.botId)
    else if (main.noProject) resolved = main.hostId ?? null
    else resolved = selected !== null ? hostOfPath(selected) : (main.hostId ?? null)
  } else if (selected !== null) {
    resolved = hostOfPath(selected)
  } else if (newSessionDraft) {
    if (newSessionDraft.botId) resolved = hostOfScopedBotId(newSessionDraft.botId)
    else if (newSessionDraft.noProject) resolved = newSessionDraft.hostId ?? null
    else if (newSessionDraft.projectPath !== null) {
      resolved = hostOfPath(newSessionDraft.projectPath)
    } else {
      resolved = newSessionDraft.hostId ?? null
    }
  }
  const wsScope = activeWorkspaceNewSessionScope()
  if (wsScope && !wsScope.memberHostIds.includes(resolved)) return wsScope.defaultHostId
  return resolved
}

/**
 * Opens the New session screen directly in No project mode on `hostId` (or the current host when
 * omitted), without changing the regular `newSession()` behavior that remembers the last project.
 */
export function newSessionNoProject(hostId?: string | null): void {
  const targetHost = hostId !== undefined ? hostId : currentNewSessionHost()
  newSession(null, true, targetHost)
}

/**
 * New session as `newSession` opens it, in place of what the main area showed, such as a session
 * that went; Settings stays as it is.
 */
export function newSessionInPlace(
  projectPath: string | null = null,
  noProject = false,
  hostId?: string | null,
): void {
  if (closeOwnWindow()) return
  placeNewSession(...newSessionStart(projectPath, noProject, hostId))
}

function newSessionStart(
  projectPath: string | null,
  noProject: boolean,
  hostId?: string | null,
): [string | null, AgentId | null, boolean, string | null | undefined] {
  const { projectPath: selected, newSessionDraft, main } = useViewStore.getState()
  const inScratch =
    !newSessionDraft &&
    projectPath === null &&
    selected !== null &&
    !useProjectsStore.getState().projects.some((project) => projectOwnsPath(project, selected)) &&
    isScratchFolder(useSessionsStore.getState().byId, selected)
  const resolvedHost =
    hostId !== undefined
      ? hostId
      : inScratch && selected !== null
        ? hostOfPath(selected)
        : undefined
  const draft = main.kind === 'new' ? { ...main, projectPath: selected } : newSessionDraft
  const nextNoProject = noProject || inScratch || (projectPath === null && !!draft?.noProject)
  const effectiveProject = projectPath ?? draft?.projectPath ?? selected
  const targetHost = nextNoProject
    ? (resolvedHost ?? draft?.hostId ?? null)
    : effectiveProject !== null
      ? hostOfPath(effectiveProject)
      : (resolvedHost ?? draft?.hostId ?? null)
  if (projectPath === null && hostId === undefined) {
    const wsScope = activeWorkspaceNewSessionScope()
    if (wsScope) {
      const targetOffline =
        targetHost !== null &&
        wsScope.remoteHosts.some((host) => host.id === targetHost && !host.online)
      if (!wsScope.memberHostIds.includes(targetHost) || (draft === null && targetOffline)) {
        const defaultHost = wsScope.defaultHostId
        if (nextNoProject) {
          return [
            null,
            readHostDefaultAgent(defaultHost, useAgentsStore.getState()),
            true,
            defaultHost,
          ]
        }
        const firstProject =
          activeProjects(useProjectsStore.getState().projects).find(
            (project) => hostOfPath(project.path) === defaultHost && !project.missing,
          )?.path ?? null
        return [
          firstProject,
          readHostDefaultAgent(defaultHost, useAgentsStore.getState()),
          false,
          firstProject === null ? defaultHost : undefined,
        ]
      }
    }
  }
  return [
    projectPath,
    readHostDefaultAgent(targetHost, useAgentsStore.getState()),
    noProject || inScratch,
    resolvedHost,
  ]
}

/** Resolves the draft key for the currently shown or remembered New session target. */
export function resolveCurrentNewSessionDraft(
  state: {
    main: { kind: string } | null
    newSessionDraft: Parameters<typeof newSessionPaneDraft>[0] | null
    projectPath: string | null
  },
  projects: Parameters<typeof newSessionPaneDraft>[2],
): string {
  const { main, newSessionDraft, projectPath } = state
  const view =
    main && main.kind === 'new'
      ? { ...(main as Parameters<typeof newSessionPaneDraft>[0]), projectPath }
      : newSessionDraft
  if (view?.kind === 'new') return newSessionPaneDraft(view, projectPath, projects)
  return newSessionDraftId({ projectPath })
}

/** Draft key for the currently shown or remembered New session target. */
export function currentNewSessionDraft(): string {
  const { main, newSessionDraft, projectPath } = useViewStore.getState()
  const projects = useProjectsStore.getState().projects
  return resolveCurrentNewSessionDraft({ main, newSessionDraft, projectPath }, projects)
}

/**
 * Whether New session's draft still is this first message, its text and its attachments; one that
 * could not be added is left out of the message, so it is left out here too.
 */
function draftIsPrompt(
  prompt: readonly UserContent[],
  draft: string,
  expectedText: string = promptText(prompt),
): boolean {
  hydrateInlinePromptRefs(draft)
  const attachments = contentAttachments(prompt)
  const items = draftAttachments(draft).filter((item) => item.status !== 'failed')
  const composed = composeNewSessionDraftText({
    text: readDraft(draft),
    quotes: draftQuotes(draft),
    sessionMentions: draftSessionMentions(draft),
    modelMentions: draftModelMentions(draft),
    hostMentions: draftHostMentions(draft),
    browserAnnotations: draftBrowserAnnotations(draft),
    artifacts: draftArtifactAttachments(draft),
  })
  return (
    composed.trim() === expectedText.trim() &&
    items.length === attachments.length &&
    items.every(
      (item, i) =>
        item.attachment?.id === attachments[i]?.id &&
        (item.browserNote ?? '') === (attachments[i]?.browserNote ?? ''),
    )
  )
}

const draftIsEmpty = (draft = NEW_SESSION_DRAFT) =>
  !readDraft(draft).trim() &&
  draftAttachments(draft).length === 0 &&
  draftArtifactAttachments(draft).length === 0 &&
  draftBrowserAnnotations(draft).length === 0

/**
 * Puts a message whose send failed back in its draft: its text above what was written since,
 * after a blank line, and its attachments before the draft's own.
 */
export function putBackDraft(draft: string, text: string, held: readonly DraftAttachment[]): void {
  const written = readDraft(draft)
  writeDraft(draft, textAbove(text, written))
  if (held.length > 0) setDraftAttachments(draft, [...held, ...draftAttachments(draft)])
  flushDraft(draft)
  emitAppEvent({ kind: 'draft-written', draft })
}

function removedWhileStarting(error: unknown): boolean {
  const data = (error as { data?: { reason?: unknown } } | null)?.data
  return errorCode(error) === 'not_found' && data?.reason === REMOVED_WHILE_STARTING
}

/** Starts a session in the project, or with a null `projectPath` in a scratch folder on `targetHostId`. */
export async function createSession(
  agentId: AgentId,
  projectPath: string | null,
  parentId: string | null = null,
  prompt: UserContent[] | null = null,
  options: OptionValues | null = null,
  preparedId: string | null = null,
  paneId: string = newSessionAt() ?? '',
  worktree: PendingSessionWorktree | null = null,
  role: string | null = null,
  targetHostId: string | null = null,
  submittedDraft: SubmittedNewSessionDraft | null = null,
  provider?: SessionProviderView | null,
  retriedMessageId: string | null = null,
): Promise<void> {
  const messageId = retriedMessageId ?? randomId()
  const hostId =
    projectPath !== null ? hostOfPath(projectPath) : parentId ? sessionHost(parentId) : targetHostId
  const startFolder = projectPath ?? (parentId ? null : (submittedDraft?.scratchFolder ?? null))
  const requestedWorktree = clonePendingWorktree(worktree)
  const draftKey =
    submittedDraft?.draft ??
    newSessionDraftId({
      projectPath,
      noProject: !parentId && projectPath === null,
      scratchFolder: submittedDraft?.scratchFolder,
      hostId,
      parentId,
    })
  const expectedDraftText = submittedDraft?.text ?? (prompt !== null ? promptText(prompt) : '')
  const startedAt = Date.now()
  const pendingId = addPendingSession({
    messageId,
    paneId: paneId || null,
    agentId,
    hostId,
    projectPath,
    parentId,
    prompt,
    options,
    ...(provider !== undefined ? { provider } : {}),
    worktree: requestedWorktree,
    ...(role ? { role } : {}),
    ...(submittedDraft ? { submittedDraft } : {}),
    startedAt,
    error: null,
  })
  // 记录本次发起时的临时选项与 worktree slug 快照，防止并发新建下一个会话后被误清。
  const submittedPicks = picksOf(useAgentOptionsStore.getState(), hostId, agentId)
  // A retry's are those it was sent with; one the user made since is for the next session.
  const picksSnapshot = submittedPicks
    ? Object.fromEntries(
        Object.entries(submittedPicks).filter(
          ([id, value]) => retriedMessageId === null || options?.[id] === value,
        ),
      )
    : null
  // The agent that was set stands, so a plugin that routes turns may choose another account.
  const view = paneViewOf(paneId)
  const routable =
    view?.kind === 'new' &&
    !view.agentChosen &&
    !parentId &&
    (!submittedPicks || Object.keys(submittedPicks).length === 0) &&
    provider === undefined &&
    retriedMessageId === null
  const isNewWorktreeRequest =
    requestedWorktree !== null && !isExistingWorktreeRequest(requestedWorktree)
  const submittedSlug = isNewWorktreeRequest ? useWorktreeChoice.getState().slug : null
  // Clear a one-off composer workspace override on submit so the next new session returns to its
  // default policy; restore it below if session creation fails.
  const submittedManualWhere =
    !parentId && projectPath ? (useWorktreeChoice.getState().manual[projectPath] ?? null) : null
  const submittedExistingWorktree =
    !parentId && projectPath ? (useWorktreeChoice.getState().existing[projectPath] ?? null) : null
  if (!parentId && projectPath && submittedManualWhere !== null) {
    clearManualWhere(projectPath, submittedManualWhere)
  }
  if (!parentId && projectPath && submittedExistingWorktree !== null) {
    clearExistingWorktree(projectPath, submittedExistingWorktree.path)
  }
  // 若本次显式指定了服务商或切回官方，跳过默认预热句柄，由后端按实际参数新建。
  const effectivePreparedId = provider !== undefined ? null : preparedId
  if (!requestedWorktree && !role && effectivePreparedId) {
    claimPreparedForCreate(hostId, agentId, effectivePreparedId)
  }
  useViewStore.setState((s) => ({
    projectPath: projectPath ?? s.projectPath,
    settings: { ...s.settings, open: false },
  }))
  preloadRenderers()
  // The host sends the first message once the session has started, also after a sign-in. It
  // leaves the draft as it goes, so a window reloaded meanwhile does not offer it again; a retry
  // takes only what is that message's own. The host keeps the attachments' records for the message.
  let held: FirstMessage | null = null
  let heldDraft = draftKey
  if (prompt !== null && retriedMessageId !== null) {
    const taken = takeReturnedMessage(retriedMessageId)
    if (taken) {
      held = taken.message
      heldDraft = taken.draft
    }
  } else if (prompt !== null && draftIsPrompt(prompt, draftKey, expectedDraftText)) {
    held = takeDraft(draftKey)
  }
  if (held) emitAppEvent({ kind: 'draft-written', draft: heldDraft })
  try {
    const language = i18n.language || undefined
    const createParams = {
      agentId,
      projectPath: startFolder,
      ...(!parentId && submittedDraft?.projectOwner
        ? { projectOwner: submittedDraft.projectOwner }
        : {}),
      ...(parentId ? { parentId } : {}),
      ...(options && Object.keys(options).length > 0 ? { options } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(prompt !== null ? { prompt, ...(language ? { language } : {}) } : {}),
      ...(effectivePreparedId ? { preparedId: effectivePreparedId } : {}),
      ...(requestedWorktree ? { worktree: requestedWorktree } : {}),
      ...(role ? { role } : {}),
      ...(routable ? { routable: true as const } : {}),
      requestId: messageId,
    }
    const summary = await (startFolder === null && !parentId && hostId !== null
      ? hostAt(hostId, 'sessions.create', createParams)
      : host('sessions.create', createParams))
    // 仅清理仍属于本次启动请求的预热会话与临时草稿选项，避免误伤并发新建会话的配置。
    sessionStarted(hostId, agentId, summary.id, effectivePreparedId)
    if (role && useRoleChoice.getState().ref === role) roleStarted()
    if (
      isNewWorktreeRequest &&
      submittedSlug !== null &&
      useWorktreeChoice.getState().slug === submittedSlug
    ) {
      writeSlug(null)
    }
    if (picksSnapshot) {
      for (const [optionId, value] of Object.entries(picksSnapshot)) {
        settlePick(hostId, agentId, optionId, value)
      }
    }
    useSessionsStore.getState().upsert(summary)
    if (prompt !== null) {
      trackNewSessionSend(summary.id, {
        prompt,
        hostId,
        held: held?.attachments ?? null,
        heldText: held?.text ?? '',
        heldMentions: held?.mentions ?? [],
        heldQuotes: held?.quotes ?? [],
        heldSessionMentions: held?.sessionMentions ?? [],
        heldModelMentions: held?.modelMentions ?? [],
        heldHostMentions: held?.hostMentions ?? [],
        heldArtifacts: held?.artifacts ?? [],
        heldBrowserAnnotations: held?.browserAnnotations ?? [],
      })
    }
    if (paneOfPending(pendingId) !== null) {
      // 用户仍停留在当前启动视图，先预加载线程与 Markdown 渲染器以实现无闪烁过渡。
      await Promise.all([focusSession(summary.id), loadMarkdown().catch(() => {})])
    }
    const draftBrowserPanel =
      projectPath !== null ? newSessionPanel(projectPath) : newSessionNoProjectPanel(hostId)
    const transferredBrowser =
      !isWeb && draftBrowserPanel !== null && hasDraftBrowser(draftBrowserPanel)
        ? await transferDraftBrowserToSession(draftBrowserPanel, summary.id, summary.projectPath)
        : false
    const attachedPaneId = paneOfPending(pendingId)
    if (transferredBrowser && draftBrowserPanel !== null) {
      commitDraftBrowserTransfer(draftBrowserPanel, summary.id)
    }
    if (attachedPaneId !== null) {
      // 仅在仍绑定该 pane 时把该 pane 原地切为新会话；若用户中途已切走则静默加入侧边栏。
      const shown = showCreatedSession(
        attachedPaneId,
        summary.id,
        summary.projectPath,
        draftBrowserPanel,
      )
      removePendingSession(pendingId)
      if (shown && projectPath !== null) void assignTerminals(projectPath, summary.id)
    } else {
      if (transferredBrowser && draftBrowserPanel !== null) {
        handDraftBrowserPanel(draftBrowserPanel, summary.id)
      }
      if (draftBrowserPanel !== null) {
        handDraftBoardPanel(draftBrowserPanel, summary.id)
      }
      if (!parentId) {
        clearSubmittedNewSessionDraft({
          projectPath,
          noProject: projectPath === null,
          hostId,
        })
      }
      removePendingSession(pendingId)
    }
  } catch (error) {
    if (
      !parentId &&
      projectPath &&
      submittedExistingWorktree !== null &&
      useWorktreeChoice.getState().existing[projectPath] === undefined
    ) {
      setExistingWorktree(projectPath, submittedExistingWorktree)
    }
    if (
      !parentId &&
      projectPath &&
      submittedManualWhere !== null &&
      useWorktreeChoice.getState().manual[projectPath] === undefined
    ) {
      setManualWhere(projectPath, submittedManualWhere)
    }
    // Back to New session's draft, above what was written there meanwhile. The tiles it left with
    // keep their pixel sizes; a retry that left the user's own text alone puts back only into an
    // empty draft.
    if (held) {
      putBackMessage(heldDraft, messageId, held)
      emitAppEvent({ kind: 'draft-written', draft: heldDraft })
    } else if (prompt !== null && draftIsEmpty(draftKey)) {
      const parsed = splitRestorablePrompt(expectedDraftText, hostId)
      writeDraft(draftKey, parsed.text)
      restoreParsedPromptRefs(draftKey, parsed)
      restoreAttachments(draftKey, prompt, hostId)
      flushDraft(draftKey)
      noteDraftReturned(draftKey, messageId)
      emitAppEvent({ kind: 'draft-written', draft: draftKey })
    }
    // Deleted, or its project removed, while it started: nothing is left to show.
    if (removedWhileStarting(error)) {
      removePendingSession(pendingId)
      return
    }
    const shownInPane = failPendingSession(pendingId, {
      message: errorMessage(error),
      code: errorCode(error),
    })
    if (!shownInPane) {
      // 用户已切去其他会话或新开草稿，不覆盖当前画面，改为轻提示告知并已恢复草稿。
      toast(
        i18n.t('session:pending.couldntStart', { agent: agentName(agentId, hostId) }),
        undefined,
        { tone: 'warning', description: errorMessage(error) },
      )
    }
  }
}

function resolveSessionHost(sessionId: string): string | null {
  const direct = sessionHost(sessionId)
  if (direct !== null) return direct
  const summary = useSessionsStore.getState().byId[sessionId]
  return summary ? hostOfSession(summary) : null
}

/**
 * Edit from a message: the host sets the turns from it aside and gives the message back, which goes
 * into the composer above what it held, after a blank line, with the caret at the end. What it
 * held is kept with the edit for Put back. Nothing starts while the attachments of both do not fit
 * in one message. Should they stop fitting while the host works, all of them are kept, and the
 * composer sends once enough are removed. `over` is how many must be, and `edited` whether it went.
 */
export async function editFromMessage(
  sessionId: string,
  entryId: string,
): Promise<{ edited: boolean; over: number }> {
  const hostId = resolveSessionHost(sessionId)
  hydrateDraftAttachments(sessionId)
  const incoming = sentAttachmentCount(sessionId, entryId)
  const over = attachmentsOver(sessionId, incoming)
  if (over > 0) return { edited: false, over }
  hydrateInlinePromptRefs(sessionId)
  hydrateDraftMentions(sessionId)
  hydrateDraftArtifactAttachments(sessionId)
  hydrateDraftBrowserAnnotations(sessionId)
  hydrateDraftDelegateTarget(sessionId)
  const held = draftAttachments(sessionId).filter((item) => item.status === 'ready')
  const rawText = readDraft(sessionId)
  const withBrowser = formatBrowserAnnotationsPrompt(rawText, draftBrowserAnnotations(sessionId))
  const withArtifacts = formatAttachedArtifactsPrompt(
    withBrowser,
    draftArtifactAttachments(sessionId),
  )
  const text = formatRewoundDraftMetadata(
    withArtifacts,
    {
      quotes: draftQuotes(sessionId),
      modelMentions: draftModelMentions(sessionId),
      hostMentions: draftHostMentions(sessionId),
      sessionMentions: draftSessionMentions(sessionId),
      delegateTarget: draftDelegateTarget(sessionId),
    },
    rawText,
  )
  const mentions = pluginRefs(
    rawText,
    mentionResolver([], null, NO_SURFACES, draftMentions(sessionId)),
  )
    .filter(
      (ref) =>
        PLUGIN_ID.test(ref.pluginId) &&
        PLUGIN_REF_ID.test(ref.source) &&
        ref.item.length > 0 &&
        ref.item.length <= PLUGIN_REF_LIMITS.itemId &&
        ref.word.length > 0 &&
        ref.word.length <= PLUGIN_REF_LIMITS.itemWord &&
        !/\s/.test(ref.word) &&
        ref.name.length > 0 &&
        ref.name.length <= PLUGIN_REF_LIMITS.itemTitle,
    )
    .slice(0, PLUGIN_REF_LIMITS.perMessage)
  const draft: UserContent[] = [
    ...(text.trim() ? [{ type: 'text' as const, text }] : []),
    ...attachmentContent(held),
    ...mentions.map((ref) => ({
      type: 'ref' as const,
      ref: { kind: 'plugin' as const, ...ref },
    })),
  ]
  const originalEntry = useThreadsStore.getState().replicas[sessionId]?.state?.byId[entryId]
  const originalContent = originalEntry?.kind === 'user' ? originalEntry.content : []
  const wasRewound = Boolean(useThreadsStore.getState().replicas[sessionId]?.state?.session.rewound)
  const room = awaitAttachments(sessionId, incoming)
  const { content } = await host('sessions.rewind', { sessionId, entryId, draft }).finally(
    room.release,
  )
  setSendAside(sessionId, wasRewound)
  const returned = restoreRewoundBrowserRegionNotes(content, originalContent)
  const parsed = splitRestorablePrompt(promptText(returned), hostId)
  const message = parsed.text
  const written = readDraft(sessionId)
  writeDraft(sessionId, !message ? written : written.trim() ? `${message}\n\n${written}` : message)
  restoreParsedPromptRefs(sessionId, parsed)
  const items = draftAttachments(sessionId)
  const left = restoreAttachments(sessionId, returned, hostId)
  // The message's attachments go in front of those the composer held.
  const added = draftAttachments(sessionId).slice(items.length)
  setDraftAttachments(sessionId, [...added, ...items])
  flushDraft(sessionId)
  emitAppEvent({ kind: 'draft-written', draft: sessionId, focus: true })
  return { edited: true, over: left }
}

const inFlightQueueEdits = new Set<string>()

async function rollbackQueuedEdit(
  sessionId: string,
  item: Pick<QueuedPrompt, 'id' | 'content'> & Partial<Pick<QueuedPrompt, 'comments'>>,
): Promise<boolean> {
  try {
    const result = await host('sessions.restoreUnqueued', { sessionId, itemId: item.id })
    if (result?.restored) return true
  } catch (error) {
    if (errorCode(error) !== 'unknown_method') throw error
  }
  // Older remote hosts ignore `holdForEdit` and hold no recovery snapshot; only re-queue when the
  // session is still busy or its queue is paused so an edited prompt is never auto-sent.
  const summary = useSessionsStore.getState().byId[sessionId]
  const threadSession = useThreadsStore.getState().replicas[sessionId]?.state?.session
  const status = threadSession?.status ?? summary?.status
  const canRequeueWithoutAutoSend =
    status === 'running' || status === 'awaiting_permission' || threadSession?.queuePaused === true
  if (!canRequeueWithoutAutoSend) return false
  await host('sessions.queue', {
    sessionId,
    content: item.content,
    ...(item.comments ? { comments: item.comments } : {}),
    requestId: `restore:${item.id}`,
  })
  return true
}

/**
 * Unqueues a pending message and restores its text, attachments, attached artifact chips, and
 * browser element annotation chips into the originating session's draft (even if the user switched
 * sessions while the unqueue request was in flight). Checks attachment capacity both before and
 * after unqueue so queued attachments and host cache files are never deleted on overflow.
 * A message that already left the queue leaves the draft as it is. Returns how many attachments did
 * not fit under the composer limit.
 */
export async function editQueuedMessage(
  sessionId: string,
  item: Pick<QueuedPrompt, 'id' | 'content'> & Partial<Pick<QueuedPrompt, 'comments'>>,
  hostId: string | null = resolveSessionHost(sessionId),
): Promise<number> {
  const editKey = `${sessionId}\0${item.id}`
  if (inFlightQueueEdits.has(editKey)) return 0

  const incomingCount = contentAttachments(item.content).length
  const preOverflow = attachmentsOver(sessionId, incomingCount)
  if (preOverflow > 0) return preOverflow

  inFlightQueueEdits.add(editKey)
  const room = awaitAttachments(sessionId, incomingCount)
  let unqueued = false
  let finalized = false
  try {
    unqueued = await settleQueuedRequest(
      sessionId,
      item.id,
      host('sessions.unqueue', { sessionId, itemId: item.id, holdForEdit: true }),
    )
    if (!unqueued) return 0

    // Attachments may have been added while `sessions.unqueue` was in flight.
    const postOverflow = room.settle(incomingCount)
    if (postOverflow > 0) {
      await rollbackQueuedEdit(sessionId, item)
      finalized = true
      await refreshQueue(sessionId)
      return postOverflow
    }

    if (incomingCount > 0) hydrateDraftAttachments(sessionId)
    const overflow = restoreAttachments(sessionId, item.content, hostId)
    if (incomingCount > 0) {
      writeDraftAttachments(sessionId, savedAttachmentsOf(draftAttachments(sessionId)))
    }
    const parsed = splitRestorablePrompt(promptText(item.content), hostId)
    restoreParsedPromptRefs(sessionId, parsed, {
      hydrateFirst: true,
      hydrateArtifactsAndBrowser: true,
    })
    const body = parsed.text.trim() ? parsed.text.trimEnd() : ''
    const links = item.content.flatMap((c) =>
      c.type === 'ref' && c.ref.kind === 'link' && c.ref.uri.trim() ? [c.ref.uri.trim()] : [],
    )
    const text = [body, ...links].filter(Boolean).join(' ')
    if (text) {
      const written = readDraft(sessionId).replace(/\s+$/, '')
      writeDraft(sessionId, written ? `${written}\n\n${text}` : text)
    }
    // Last, so that a message that went back to the queue leaves the send as it was.
    setSendAside(sessionId, true)
    flushDraft(sessionId)
    finalized = true
    void host('sessions.discardUnqueued', { sessionId, itemId: item.id }).catch(() => {})
    emitAppEvent(
      text
        ? { kind: 'draft-written', draft: sessionId, focus: true }
        : { kind: 'focus-composer', sessionId },
    )
    return overflow
  } catch (error) {
    if (unqueued && !finalized) {
      await rollbackQueuedEdit(sessionId, item).catch(() => {})
      await refreshQueue(sessionId)
    }
    throw error
  } finally {
    room.release()
    inFlightQueueEdits.delete(editKey)
  }
}

/** Put back: the turns an edit set aside return, and the composer holds what it did before it. */
export async function putBackRewound(sessionId: string): Promise<void> {
  const hostId = resolveSessionHost(sessionId)
  const { draft } = await host('sessions.putBack', { sessionId })
  const raw = promptText(draft)
  const meta = splitRewoundDraftMetadata(raw)
  const parsed = splitRestorablePrompt(meta ? meta.text : raw, hostId)
  if (!meta) hydrateInlinePromptRefs(sessionId)
  const quotes = referencedDraftQuotes(parsed.text, meta ? meta.quotes : draftQuotes(sessionId))
  const modelMentions = referencedModelMentions(parsed.text, [
    ...parsed.modelMentions,
    ...(meta ? meta.modelMentions : draftModelMentions(sessionId)),
  ])
  const hostMentions = referencedHostMentions(parsed.text, [
    ...parsed.hostMentions,
    ...(meta ? meta.hostMentions : draftHostMentions(sessionId)),
  ])
  const sessionMentions = referencedDraftSessionMentions(
    parsed.text,
    meta ? meta.sessionMentions : draftSessionMentions(sessionId),
  )
  writeDraft(sessionId, parsed.text)
  setDraftArtifactAttachments(sessionId, parsed.artifacts)
  setDraftBrowserAnnotations(sessionId, parsed.browserAnnotations)
  setDraftQuotes(sessionId, quotes)
  setDraftModelMentions(sessionId, modelMentions)
  setDraftHostMentions(sessionId, hostMentions)
  setDraftSessionMentions(sessionId, sessionMentions)
  setDraftDelegateTarget(sessionId, meta?.delegateTarget ?? null)
  resetAttachments(sessionId, draft, hostId)
  bringSendBack(sessionId, hostId)
  flushDraft(sessionId)
  emitAppEvent({ kind: 'draft-written', draft: sessionId })
}

/**
 * Retries the session's failed or limit-stopped turn. Consumes an explicit `switchAgent` override
 * (e.g. from the limit card's backup account button) or any staged bottom-bar `pendingSwitch` so
 * context handoff happens before re-running the failed turn. If the failed message was returned to
 * an untouched draft, clears that draft so it is not sent twice.
 */
export async function retrySession(
  sessionId: string,
  options?: {
    content?: readonly UserContent[]
    switchAgent?: RetrySwitchAgentParams
  },
): Promise<void> {
  const staged = options?.switchAgent ? null : stagedSwitchTarget(sessionId)
  const switchAgent: RetrySwitchAgentParams | undefined = options?.switchAgent ?? staged?.target
  const state = useThreadsStore.getState().replicas[sessionId]?.state
  const failed = state ? retryableTurn(state) : null
  const continuesInPlace =
    state !== null && state !== undefined && failed !== null && failedAfterTurnEnd(state, failed)
  const retryContent = options?.content ?? failed?.prompt.content
  await host('sessions.retry', switchAgent ? { sessionId, switchAgent } : { sessionId })
  if (staged) {
    clearStagedSwitch(sessionId, staged.kind)
  } else if (options?.switchAgent) {
    setPendingSwitch(sessionId, null)
  }
  if (continuesInPlace || !retryContent || retryContent.length === 0) return
  clearReturnedDraft(
    sessionId,
    promptText(retryContent),
    contentAttachments(retryContent).map((a) => a.id),
    retryContent,
  )
}

/**
 * Clears a session's composer draft when it still holds the failed prompt and nothing else, so
 * retrying from this or another device never leaves a stale returned draft. Anything the user
 * added, changed or removed since keeps the whole draft.
 */
export function clearReturnedDraft(
  sessionId: string,
  expectedText: string | undefined,
  expectedAttachmentIds: readonly string[] | undefined,
  retryContent?: readonly UserContent[],
  expectedBrowserNotes?: readonly { id: string; note: string }[],
): void {
  if (expectedText === undefined) return
  hydrateDraftAttachments(sessionId)
  hydrateInlinePromptRefs(sessionId)
  hydrateDraftBrowserAnnotations(sessionId)
  hydrateDraftArtifactAttachments(sessionId)
  hydrateDraftDelegateTarget(sessionId)
  const composed = composeNewSessionDraftText({
    text: readDraft(sessionId),
    quotes: draftQuotes(sessionId),
    sessionMentions: draftSessionMentions(sessionId),
    modelMentions: draftModelMentions(sessionId),
    hostMentions: draftHostMentions(sessionId),
    browserAnnotations: draftBrowserAnnotations(sessionId),
    artifacts: draftArtifactAttachments(sessionId),
  })
  const heldItems = draftAttachments(sessionId)
  const expectedNotes = retryContent
    ? new Map(
        contentAttachments(retryContent).flatMap((attachment) =>
          attachment.browserNote ? [[attachment.id, attachment.browserNote] as const] : [],
        ),
      )
    : expectedBrowserNotes
      ? new Map(expectedBrowserNotes.flatMap(({ id, note }) => (note ? [[id, note] as const] : [])))
      : null
  let normalizedExpected = stripLegacyBotContext(expectedText)
  if (expectedNotes === null) {
    const draftNotes = new Map(
      heldItems.flatMap((item) => {
        const id = item.attachment?.id
        return id && item.browserNote ? [[id, item.browserNote] as const] : []
      }),
    )
    const suffix = (expectedAttachmentIds ?? [])
      .flatMap((id) => {
        const note = draftNotes.get(id)
        return note ? [browserRegionNoteText(id, note)] : []
      })
      .join('\n\n')
    if (suffix) {
      const withBoundary = `\n\n${suffix}`
      if (normalizedExpected.endsWith(withBoundary)) {
        normalizedExpected = normalizedExpected.slice(0, -withBoundary.length)
      } else if (normalizedExpected === suffix) {
        normalizedExpected = ''
      } else {
        return
      }
    }
  }
  normalizedExpected = normalizedExpected.trim()
  if (draftIsEmpty(sessionId) || composed.trim() !== normalizedExpected) return
  // One still being added or no longer available has no id, so it matches none.
  const held = heldItems.map((item) => item.attachment?.id ?? '')
  if (held.sort().join('\n') !== [...(expectedAttachmentIds ?? [])].sort().join('\n')) return
  if (expectedNotes !== null) {
    const draftNotes = new Map(
      heldItems.flatMap((item) => {
        const id = item.attachment?.id
        return id ? [[id, item.browserNote ?? ''] as const] : []
      }),
    )
    const ids = new Set([...draftNotes.keys(), ...(expectedAttachmentIds ?? [])])
    for (const id of ids) {
      if ((draftNotes.get(id) ?? '') !== (expectedNotes.get(id) ?? '')) return
    }
  }
  // Neither comes back with a message, so the user added it since.
  if (commentsOf(sessionId).length > 0 || draftDelegateTarget(sessionId)) return
  clearDraftPromptRefs(sessionId)
  clearDraft(sessionId)
  if (retryContent) releaseResent(sessionId, retryContent)
  else releaseResentDraft(sessionId)
  emitAppEvent({ kind: 'draft-written', draft: sessionId })
}

/**
 * Sends the session's failed turn again, from the thread. Its message, when the host gave it back
 * to the draft and the draft still holds only that, leaves the draft, so it does not go twice.
 */
export async function retryTurn(sessionId: string, content: readonly UserContent[]): Promise<void> {
  await retrySession(sessionId, { content })
}

/**
 * Takes the messages the host kept to give back, for a session, for New session (null), or every
 * one when `sessionId` is undefined, into its draft: an empty one gets the text and attachments,
 * one written since gets the text after a blank line and the attachments after its own.
 */
export async function takeReturnedMessages(
  sessionId?: string | null,
  hostId: string | null = null,
): Promise<void> {
  const requestHostId = hostId ?? (sessionId ? resolveSessionHost(sessionId) : null)
  let messages: ReturnedMessage[]
  try {
    // New session's (null) are the host's that sent them back.
    messages = await (sessionId && hostId === null
      ? host('sessions.takeReturned', { sessionId })
      : hostAt(hostId, 'sessions.takeReturned', sessionId === undefined ? {} : { sessionId }))
  } catch (error) {
    console.warn(`Could not take the returned messages: ${errorMessage(error)}`)
    return
  }
  let over = 0
  for (const { sessionId: messageSessionId, content } of messages) {
    const draft = messageSessionId ?? currentNewSessionDraft()
    const messageHostId =
      requestHostId ?? (messageSessionId ? resolveSessionHost(messageSessionId) : null)
    const parsed = splitRestorablePrompt(promptText(content), messageHostId)
    const text = parsed.text
    const written = readDraft(draft)
    const next = draftIsEmpty(draft) || !written ? text : text ? `${written}\n\n${text}` : written
    writeDraft(draft, next)
    restoreParsedPromptRefs(draft, parsed, { hydrateFirst: true })
    over = Math.max(over, restoreAttachments(draft, content, messageHostId))
    setSendAside(draft, true)
    flushDraft(draft)
    emitAppEvent({ kind: 'draft-written', draft })
  }
  // The host gave its copies away, so all are kept; the composer holds Send until enough are gone.
  if (over > 0) toast(attachmentsOverMessage(over), undefined, { tone: 'warning' })
}

/**
 * New session's send: creates the session with its first message, as a sub-session when the
 * screen was opened for one and its parent is still listed.
 */
export function startNewSession(
  agentId: AgentId,
  projectPath: string | null,
  prompt: UserContent[],
  options: OptionValues | null,
  preparedId: string | null = null,
  worktree: PendingSessionWorktree | null = null,
  role: string | null = null,
  hostId: string | null = null,
  paneId?: string | null,
  submittedDraft: SubmittedNewSessionDraft | null = null,
  provider?: SessionProviderView | null,
): Promise<void> {
  const { main, layout } = useViewStore.getState()
  const targetPane = paneId ? findPane(layout, paneId) : undefined
  const parentId =
    targetPane?.view.kind === 'new'
      ? targetPane.view.parentId
      : main.kind === 'new'
        ? main.parentId
        : undefined
  const parent = parentId ? useSessionsStore.getState().byId[parentId] : undefined
  return parent
    ? createSession(
        agentId,
        parent.projectPath,
        parent.id,
        prompt,
        options,
        preparedId,
        paneId ?? undefined,
        null,
        role,
        null,
        submittedDraft,
        provider,
      )
    : createSession(
        agentId,
        projectPath,
        null,
        prompt,
        options,
        preparedId,
        paneId ?? undefined,
        worktree,
        role,
        hostId,
        submittedDraft,
        provider,
      )
}

/**
 * Forks the session into a new one in the same project and shows it; from `entryId`, a reply's
 * agent message, up to the end of that reply's turn.
 */
export async function forkSession(
  sessionId: string,
  entryId?: string,
  worktree?: 'new' | 'same',
): Promise<void> {
  let summary: SessionSummary
  try {
    summary = await host('sessions.fork', {
      sessionId,
      ...(entryId ? { entryId } : {}),
      ...(worktree ? { worktree } : {}),
    })
  } catch (error) {
    // Deleted, or its project removed, while it started: nothing is left to show.
    if (removedWhileStarting(error)) return
    throw error
  }
  useSessionsStore.getState().upsert(summary)
  openSession(summary.id, summary.projectPath, { created: summary.origin !== 'subagent' })
}

export function cancelPendingSession(id?: string): void {
  if (id) {
    removePendingSession(id)
    return
  }
  const focused = focusedPane(useViewStore.getState().layout).id
  const pending = pendingForPane(usePendingSession.getState(), focused)
  if (pending) removePendingSession(pending.id)
}

export function retryPendingSession(id?: string): void {
  const state = usePendingSession.getState()
  const pending = id
    ? state.byId[id]
    : pendingForPane(state, focusedPane(useViewStore.getState().layout).id)
  // One still starting is on its way: a second press must not send its message twice.
  if (pending && pending.error !== null) {
    void createSession(
      pending.agentId,
      pending.projectPath,
      pending.parentId,
      pending.prompt,
      pending.options,
      null,
      pending.paneId ?? undefined,
      pending.worktree ?? null,
      pending.role ?? null,
      pending.hostId ?? null,
      pending.submittedDraft ?? null,
      pending.provider,
      pending.messageId,
    )
  }
}

export async function pinSession(
  sessionId: string,
  pinned: boolean,
  scope?: SessionPinScope,
): Promise<void> {
  const summary = useSessionsStore.getState().byId[sessionId]
  const hostId = summary ? hostOfSession(summary) : sessionHost(sessionId)
  const supportsSidebar = useProjectsStore.getState().noProjects[hostId ?? '']?.sidebarPins === true
  const wireScope =
    pinned && scope !== undefined
      ? scope === 'sidebar' && !supportsSidebar
        ? undefined
        : scope
      : undefined
  await host(
    'sessions.pin',
    pinned && wireScope !== undefined
      ? { sessionId, pinned, scope: wireScope }
      : { sessionId, pinned },
  )
  if (pinned && wireScope !== 'project') {
    expandPinnedGroup()
  }
}

/**
 * Closes the session with its sub-sessions, or without them when `subSessions` is false, leaving
 * them in the list on their own, and takes it off the list; Settings lists it.
 */
export async function archiveSession(sessionId: string, subSessions = true): Promise<void> {
  const { byId } = useSessionsStore.getState()
  const summary = byId[sessionId]
  const askedHost = sessionHost(sessionId)
  const left = subSessions ? [] : listedSubSessions(byId, sessionId).map((s) => s.id)
  const archived = archivedWith([sessionId], subSessions)
  // Its row leaves at once, and its view with it; the host closes it behind, and a failure brings
  // it back.
  const settle = useSessionsStore.getState().archiveNow(sessionId, left)
  try {
    const params = subSessions ? { sessionId } : { sessionId, subSessions }
    await followSessionChange('archive', host('sessions.archive', params))
  } catch (error) {
    settle(false)
    if (saysGone(error, summary, askedHost)) return removeGone(sessionId)
    throw error
  }
  settle(true)
  for (const id of archived) {
    cleanupArchivedSession(id)
  }
  const { main, layout } = useViewStore.getState()
  // In a split every pane of an archived session closes; in the only pane, New session takes it.
  if (!isSplit(layout) && main.kind === 'session' && archived.includes(main.sessionId)) {
    leaveSession(summary)
  }
  for (const id of archived) closeSessionInSplit(id)
}

/**
 * Archives multiple sessions in parallel, committing all optimistic archives in one store update
 * and rolling back any failures in one store update.
 */
export async function archiveMany(
  sessionIds: readonly string[],
  subSessions = true,
): Promise<PromiseSettledResult<void>[]> {
  if (sessionIds.length === 0) return []
  const { byId } = useSessionsStore.getState()
  const uniqueIds = [...new Set(sessionIds)]
  const entryById = new Map<
    string,
    {
      sessionId: string
      summary: SessionSummary | undefined
      leaving: string[]
      archived: string[]
    }
  >()
  for (const sessionId of uniqueIds) {
    const leaving = subSessions ? [] : listedSubSessions(byId, sessionId).map((s) => s.id)
    entryById.set(sessionId, {
      sessionId,
      summary: byId[sessionId],
      leaving,
      archived: archivedWith([sessionId], subSessions),
    })
  }
  const entries = [...entryById.values()]
  const settle = useSessionsStore
    .getState()
    .archiveMany(entries.map(({ sessionId, leaving }) => ({ sessionId, leaving })))
  const promiseById = new Map<string, Promise<void>>()
  const goneIds = new Set<string>()
  for (const { sessionId, summary } of entries) {
    const askedHost = sessionHost(sessionId)
    promiseById.set(
      sessionId,
      followSessionChange(
        'archive',
        host('sessions.archive', subSessions ? { sessionId } : { sessionId, subSessions }),
      ).then(
        () => undefined,
        (error: unknown) => {
          if (!saysGone(error, summary, askedHost)) throw error
          goneIds.add(sessionId)
        },
      ),
    )
  }
  const results = await Promise.allSettled(
    sessionIds.map((sessionId) => promiseById.get(sessionId)!),
  )
  const succeededById = new Map<string, boolean>()
  results.forEach((result, index) => {
    const sessionId = sessionIds[index]!
    if (!succeededById.has(sessionId)) {
      succeededById.set(sessionId, result.status === 'fulfilled' && !goneIds.has(sessionId))
    }
  })
  settle(
    entries.map(({ sessionId }) => ({
      sessionId,
      archived: succeededById.get(sessionId) === true,
    })),
  )
  for (const id of goneIds) removeGone(id)
  const archivedSet = new Set<string>()
  let leaveSummary: SessionSummary | undefined
  const { main, layout } = useViewStore.getState()
  const activeSingleId = !isSplit(layout) && main.kind === 'session' ? main.sessionId : null
  for (const entry of entries) {
    if (succeededById.get(entry.sessionId) !== true) continue
    for (const id of entry.archived) {
      archivedSet.add(id)
      if (activeSingleId !== null && id === activeSingleId && leaveSummary === undefined) {
        leaveSummary = entry.summary
      }
    }
  }
  if (archivedSet.size > 0) {
    for (const id of archivedSet) {
      cleanupArchivedSession(id)
    }
    if (activeSingleId !== null && archivedSet.has(activeSingleId)) {
      leaveSession(leaveSummary)
    }
    for (const id of archivedSet) closeSessionInSplit(id)
  }
  return results
}

export async function unarchiveSession(sessionId: string): Promise<void> {
  const targetHost = sessionHost(sessionId)
  await followSessionChange('unarchive', host('sessions.unarchive', { sessionId }))
  scheduleArchivedStatsRefresh(targetHost)
}

/**
 * Archives every completed/failed non-running sub-session under `parentId`, excluding `excludeIds`
 * and any sub-session whose subtree has running or unverified terminals, and cleans up local
 * renderer caches and split panes for the archived sessions.
 */
export async function archiveCompletedSubsessions(
  parentId: string,
  options: {
    includeFailed?: boolean
    excludeIds?: readonly string[]
    candidateIds?: readonly string[]
  } = {},
): Promise<{
  archived: Array<{ id: string; title: string }>
  skipped: Array<{ id: string; title: string; reason: string }>
  skippedForTerminals: number
}> {
  const probeIds = options.candidateIds?.length
    ? [...new Set([parentId, ...options.candidateIds])]
    : [parentId]
  const terminalStake = await terminalsAtStake(probeIds)
  const baseExcluded = new Set(options.excludeIds ?? [])
  const terminalBlocked = new Set<string>()
  for (const terminal of terminalStake.terminals) {
    const sid = terminal.sessionId ?? terminal.owner?.sessionId ?? null
    if (sid && sid !== parentId) terminalBlocked.add(sid)
  }
  for (const id of terminalStake.unverifiedSessionIds) {
    if (id !== parentId) terminalBlocked.add(id)
  }
  const parentUnverified = terminalStake.unverifiedSessionIds.includes(parentId)
  const { byId } = useSessionsStore.getState()
  const knownCandidates = (
    options.candidateIds ??
    descendantIds(parentId).filter((id) => {
      const s = byId[id]
      return (
        s !== undefined &&
        s.archivedAt === null &&
        s.origin !== 'subagent' &&
        s.origin !== 'bot_main'
      )
    })
  ).filter((id) => id !== parentId && !baseExcluded.has(id))

  const skippedEntries = (ids: readonly string[], reason: string) =>
    ids.map((id) => ({
      id,
      title: byId[id] ? sessionTitle(byId[id]) : id,
      reason,
    }))

  // If the parent's own project terminal list failed, fail closed because unknown sub-sessions on
  // the host could also have running terminals in that project.
  if (parentUnverified) {
    return {
      archived: [],
      skipped: skippedEntries(knownCandidates, 'terminal state unverified'),
      skippedForTerminals: Math.max(knownCandidates.length, 1),
    }
  }

  const mergedExcludeIds = [...new Set([...baseExcluded, ...terminalBlocked])]
  // Fail closed if combined exclusions exceed the host validator cap (50) rather than truncating.
  if (mergedExcludeIds.length > 50) {
    const blocked = knownCandidates.filter((id) =>
      treeIds(id).some((member) => terminalBlocked.has(member)),
    )
    return {
      archived: [],
      skipped: skippedEntries(
        blocked.length > 0 ? blocked : knownCandidates,
        'has running or unverified terminal',
      ),
      skippedForTerminals: Math.max(blocked.length, terminalBlocked.size, 1),
    }
  }

  const blockedCandidates = knownCandidates.filter((id) =>
    treeIds(id).some((member) => terminalBlocked.has(member)),
  )
  if (
    options.candidateIds !== undefined &&
    knownCandidates.length > 0 &&
    blockedCandidates.length === knownCandidates.length
  ) {
    return {
      archived: [],
      skipped: skippedEntries(blockedCandidates, 'has running or unverified terminal'),
      skippedForTerminals: blockedCandidates.length,
    }
  }

  const targetHost = sessionHost(parentId)
  const result = await hostAt(targetHost, 'sessions.archiveCompletedSubsessions', {
    sessionId: parentId,
    ...(options.includeFailed === undefined ? {} : { includeFailed: options.includeFailed }),
    ...(mergedExcludeIds.length === 0 && options.excludeIds === undefined
      ? {}
      : { excludeIds: mergedExcludeIds }),
  })
  if (result.archived.length > 0) {
    const archivedIds = new Set(
      archivedWith(
        result.archived.map((item) => item.id),
        true,
      ),
    )
    for (const item of result.archived) archivedIds.add(item.id)
    for (const id of archivedIds) {
      cleanupArchivedSession(id)
      closeSessionInSplit(id)
    }
    scheduleArchivedStatsRefresh(targetHost)
  }
  const skippedForTerminals =
    terminalBlocked.size === 0
      ? 0
      : result.skipped.filter(
          (item) =>
            item.reason === 'excluded' &&
            !baseExcluded.has(item.id) &&
            treeIds(item.id).some((member) => terminalBlocked.has(member)),
        ).length
  return { ...result, skippedForTerminals }
}

/**
 * Archives a project so it leaves the sidebar while keeping its sessions and history.
 * Closes split panes showing its active sessions and moves a single pane off them.
 */
export async function archiveProject(path: string): Promise<void> {
  const before = useProjectsStore.getState().projects
  const target = before.find((p) => p.path === path)
  const { byId } = useSessionsStore.getState()
  const ownIds = Object.values(byId)
    .filter((summary) => !summary.scratch && findProjectForSession(before, summary)?.path === path)
    .map((summary) => summary.id)
  await useProjectsStore.getState().archive(path)
  for (const id of ownIds) {
    cleanupArchivedSession(id)
  }
  const ownSet = new Set(ownIds)
  const remaining = activeProjects(useProjectsStore.getState().projects)
  const hostId = hostOfPath(path)
  const fallbackProject =
    remaining.find((p) => hostOfPath(p.path) === hostId)?.path ?? remaining[0]?.path ?? null
  const ownsPath = (candidate: string | null | undefined): boolean =>
    !!candidate &&
    (candidate === path ||
      findProjectForPath(before, candidate)?.path === path ||
      (target !== undefined &&
        findProjectForPath(before, candidate) === undefined &&
        projectOwnsPath(target, candidate)))
  useViewStore.setState((s) => {
    const selectedOwns = ownsPath(s.projectPath)
    const draftOwns = s.newSessionDraft !== null && ownsPath(s.newSessionDraft.projectPath)
    if (!selectedOwns && !draftOwns) return s
    return {
      ...(selectedOwns ? { projectPath: fallbackProject } : {}),
      ...(draftOwns
        ? { newSessionDraft: { ...s.newSessionDraft!, projectPath: fallbackProject } }
        : {}),
    }
  })
  // Close split panes first so a split containing only this project's sessions leaves the final
  // pane cleanly via New session below.
  for (const id of ownIds) {
    if (!sessionArchived(byId, id)) closeSessionInSplit(id)
  }
  const { main, layout } = useViewStore.getState()
  if (
    !isSplit(layout) &&
    main.kind === 'session' &&
    ownSet.has(main.sessionId) &&
    !sessionArchived(byId, main.sessionId)
  ) {
    newSessionInPlace(fallbackProject)
  }
}

export async function unarchiveProject(path: string): Promise<void> {
  await useProjectsStore.getState().unarchive(path)
}

export { markSessionUnread, markSessionsRead } from '@renderer/stores/sessions'

/** A null or empty title goes back to the agent's. */
export async function renameSession(sessionId: string, title: string | null): Promise<void> {
  await host('sessions.rename', { sessionId, title })
}

/**
 * Regenerates a session's title with the host's configured lightweight model using its latest
 * conversation context and the client's current UI language.
 */
export async function regenerateSessionTitle(sessionId: string): Promise<string | null> {
  const store = useSessionsStore.getState()
  if (store.regeneratingTitles[sessionId]) return null
  store.setRegeneratingTitle(sessionId, true)
  const language = i18n.language || undefined
  try {
    const result = await host('sessions.regenerateTitle', {
      sessionId,
      ...(language ? { language } : {}),
    })
    if (result.fallbackFrom && result.agent) {
      toast(
        i18n.t('sidebar:row.regenerateTitleFallback', {
          from: result.fallbackFrom,
          agent: result.agent,
        }),
      )
    }
    return result.title
  } finally {
    useSessionsStore.getState().setRegeneratingTitle(sessionId, false)
  }
}

/** Releases ephemeral renderer caches held for a session that left active view on archive. */
function cleanupArchivedSession(sessionId: string): void {
  forgetSession(sessionId)
  clearSideWindow(sessionId)
  clearFileReviewsSession(sessionId)
  clearReplyCommentsSession(sessionId)
  clearFloatingBoardAutoHidden(sessionId)
}

/** Releases all renderer caches, drafts, attachments, and split panes for a deleted/removed session. */
function cleanupDeletedSession(sessionId: string): void {
  noteSessionMentionDeleted(sessionId)
  forgetSession(sessionId)
  clearSideWindow(sessionId)
  clearFileReviewsSession(sessionId)
  forgetFilePanel(sessionId)
  clearFloatingBoardAutoHidden(sessionId)
  setDraftArtifactAttachments(sessionId, [])
  setDraftBrowserAnnotations(sessionId, [])
  setDraftQuotes(sessionId, [])
  setDraftMentions(sessionId, [])
  setDraftSessionMentions(sessionId, [])
  setDraftDelegateTarget(sessionId, null)
  clearSessionDrafts(sessionId)
  // Clear reply comments after `clearSessionDrafts` so any still-mounted selector reading `storedComments`
  // sees an empty draft and cannot repopulate the module-level `stored` cache.
  clearReplyCommentsSession(sessionId)
  clearSessionCancelRestore(sessionId)
  dropAttachments(sessionId)
  removeStashedPromptsForDeletedSession(sessionId)
  closeSessionInSplit(sessionId)
}

/**
 * Deletes the session and its descendants. Its row leaves at once, and its view with it through
 * `followShownSession`; the host deletes it behind, and a failure brings it back.
 */
export async function deleteSession(
  sessionId: string,
  options?: { onRestore?: () => void },
): Promise<void> {
  const targetHost = sessionHost(sessionId)
  const summary = useSessionsStore.getState().byId[sessionId]
  const removed = treeIds(sessionId)
  const settle = useSessionsStore.getState().deleteNow(sessionId)
  try {
    await followSessionChange('delete', host('sessions.delete', { sessionId }))
  } catch (error) {
    options?.onRestore?.()
    settle(false)
    // Its sub-sessions come back: the host said nothing of them.
    if (saysGone(error, summary, targetHost)) return removeGone(sessionId)
    throw error
  }
  settle(true)
  scheduleArchivedStatsRefresh(targetHost)
  for (const id of removed) {
    cleanupDeletedSession(id)
  }
}

/** A session the host removed: off the list, its replica dropped and its draft cleared. */
export function sessionRemoved(sessionId: string): void {
  useSessionsStore.getState().remove(sessionId)
  cleanupDeletedSession(sessionId)
}

/** Takes a session its own host no longer has off the list, as when the host removes it. */
export function removeGone(sessionId: string, hostId?: string | null): void {
  noteGoneSession(sessionId)
  sessionRemoved(sessionId)
  forgetSessionHost(sessionId, hostId)
}

/**
 * After a session left the list: its pane closes while the split holds others; in the only pane
 * it stays for New session, which the main view leaves for as it did before a split.
 */
function closeSessionInSplit(sessionId: string): void {
  const { layout } = useViewStore.getState()
  if (isSplit(layout) && paneWithSession(layout, sessionId)) closeLayoutSession(sessionId)
}

/**
 * Closes the panes a launch kept for these sessions of hosts not listed yet, once a host's lists
 * came without its session or the host is no longer known here; a session settled leaves the set.
 */
export function closeUnlistedPanes(waiting: Set<string>): void {
  const hosts = useHostsStore.getState().status?.hosts ?? null
  for (const pane of allPanes(useViewStore.getState().layout)) {
    const view = pane.view
    if (view.kind !== 'session' || !waiting.has(view.sessionId)) continue
    const hostId = hostOfPath(view.projectPath)
    if (hostId === null || useSessionsStore.getState().byId[view.sessionId]) {
      waiting.delete(view.sessionId)
      continue
    }
    const gone = goneHosts([hostId], hosts).length > 0
    if (!hostListed(hostId) && !gone) continue
    waiting.delete(view.sessionId)
    if (!gone && hostSupportsArchivedLazy(hostId)) {
      const paneId = pane.id
      const targetSessionId = view.sessionId
      void hydrateSessionSummary(targetSessionId, hostId, { includeFamily: true }).then((found) => {
        if (found || useSessionsStore.getState().byId[targetSessionId]) return
        forgetSessionHost(targetSessionId)
        withAutomaticNavigation(() => {
          const { layout, main } = useViewStore.getState()
          if (isSplit(layout)) {
            if (allPanes(layout).some((p) => p.id === paneId)) closeSplitPane(paneId)
          } else if (main.kind === 'session' && main.sessionId === targetSessionId) {
            newSessionInPlace()
          }
        })
      })
      continue
    }
    forgetSessionHost(view.sessionId)
    withAutomaticNavigation(() => {
      const { layout, main } = useViewStore.getState()
      if (isSplit(layout)) closeSplitPane(pane.id)
      else if (main.kind === 'session' && main.sessionId === view.sessionId) newSessionInPlace()
    })
  }
}

/**
 * Asks the host for its one-time removal of the sessions left with no message, keeping those
 * with an unsent draft, which only the renderer knows of.
 */
export async function removeEmptySessions(): Promise<void> {
  try {
    const localDrafts = draftedSessions().filter((id) => !id.startsWith('kettu-host:'))
    await host('sessions.removeEmpty', { keep: localDrafts })
  } catch (error) {
    console.warn(`Could not remove the sessions with no message: ${errorMessage(error)}`)
  }
}

/** After the shown session goes: New session where it ran, with No project for a scratch one. */
export function leaveSession(summary: SessionSummary | undefined): void {
  if (summary?.scratch) newSessionInPlace(null, true, hostOfSession(summary))
  else newSessionInPlace(summary?.projectPath ?? null)
}

/**
 * 窗口切换主机筛选范围后，若当前展示的会话不属于新的可见主机范围，则离开该会话：
 * - 分屏模式下关闭该会话所属分屏；
 * - 单屏模式下回到新会话，并将新建会话默认主机设为目标主机（多主机集合默认回退到本机 `null`）。
 *
 * 参数兼容传入单台目标主机（`string | null`）或可见主机集合（`readonly (string | null)[]`）。
 */
export function leaveSessionOffHost(
  allowed: string | null | readonly (string | null)[],
  options?: { keepOpen?: boolean },
): void {
  // Workspace switches keep the currently open session in view and mark it with RemoteHostPill.
  if (options?.keepOpen) return
  const { main, layout } = useViewStore.getState()
  if (main.kind !== 'session') return
  const summary = useSessionsStore.getState().byId[main.sessionId]
  if (!summary) return
  const sessionHost = hostOfSession(summary)
  const inScope = Array.isArray(allowed) ? allowed.includes(sessionHost) : sessionHost === allowed
  if (inScope) return
  if (isSplit(layout) && paneWithSession(layout, main.sessionId)) {
    closeLayoutSession(main.sessionId)
    return
  }
  const fallbackHost = Array.isArray(allowed)
    ? allowed.length === 1
      ? allowed[0]!
      : null
    : allowed
  newSessionInPlace()
  chooseNewSessionHost(fallbackHost, null)
}

/**
 * Leaves a shown session that drops out of the list, deleted here, by the agent host or with its
 * parent, or that becomes archived, including when its own agent archives it. New session for a
 * sub-session whose parent goes becomes one for a session of its own. Returns the unsubscribe.
 */
export function followShownSession(): () => void {
  return useSessionsStore.subscribe((state, previous) => {
    const { layout } = useViewStore.getState()
    // A split pane that is not the main view still closes, as when the menu archives it.
    if (isSplit(layout)) {
      const ids = allPanes(layout).flatMap((pane) =>
        pane.view.kind === 'session' ? [pane.view.sessionId] : [],
      )
      for (const id of ids) {
        if (!leftTheList(state.byId, id)) continue
        if (stayedOpenOnAutoArchive(state.byId, id)) continue
        if (!previous.byId[id] || sessionArchived(previous.byId, id)) continue
        closeLayoutSession(id)
      }
    }
    const { main, layout: now } = useViewStore.getState()
    const shownId =
      main.kind === 'session' ? main.sessionId : main.kind === 'new' ? main.parentId : undefined
    if (!shownId || !leftTheList(state.byId, shownId)) return
    if (main.kind === 'session' && stayedOpenOnAutoArchive(state.byId, shownId)) return
    const gone = previous.byId[shownId]
    // Opening one that is already archived, such as from its started entry, stays.
    if (!gone || sessionArchived(previous.byId, shownId)) return
    // In a split the pane closes; the main view follows the pane that takes the focus.
    if (isSplit(now) && paneWithSession(now, shownId)) {
      closeLayoutSession(shownId)
      return
    }
    leaveSession(gone)
  })
}

/** Auto-archived sessions stay open in place while being viewed so the user does not lose context. */
function stayedOpenOnAutoArchive(byId: Record<string, SessionSummary>, id: string): boolean {
  const s = byId[id]
  return Boolean(s && s.archivedAt !== null && s.autoArchived)
}

/** Gone from the list, or archived with an ancestor. The record of an archived session stays. */
function leftTheList(byId: Record<string, SessionSummary>, id: string): boolean {
  return !byId[id] || sessionArchived(byId, id)
}

/** All sessions under a session, for the confirmation that names how many go with it. */
export function descendantCount(sessionId: string): number {
  return descendantIds(sessionId).length
}

/** A session and every session under it. */
export function treeIds(sessionId: string): string[] {
  return [sessionId, ...descendantIds(sessionId)]
}

/** What archiving these sessions closes: all of their trees, or without the sub-sessions left. */
export function archivedWith(sessionIds: readonly string[], subSessions: boolean): string[] {
  const { byId } = useSessionsStore.getState()
  const picked = new Set(sessionIds)
  const result = sessionIds.flatMap((id) => {
    const left = subSessions
      ? []
      : listedSubSessions(byId, id)
          .filter((s) => !picked.has(s.id))
          .map((s) => s.id)
    const staying = new Set(left.flatMap((child) => [child, ...descendantIds(child)]))
    return [id, ...descendantIds(id)].filter((item) => !staying.has(item))
  })
  return [...new Set(result)]
}

/** Busy terminals at stake for a session set, plus any sessions whose terminal list failed. */
export interface TerminalsAtStake {
  terminals: TerminalState[]
  unverifiedSessionIds: string[]
}

/**
 * The terminals with a command running that archiving these sessions would end, read from their
 * projects' hosts first, since a window lists a project's terminals only once it shows them.
 * Any project whose terminal list fails to load marks its sessions unverified so callers fail closed.
 */
export async function terminalsAtStake(sessionIds: readonly string[]): Promise<TerminalsAtStake> {
  const all = [...new Set(sessionIds.flatMap((id) => [id, ...descendantIds(id)]))]
  const { byId } = useSessionsStore.getState()
  const projects = useProjectsStore.getState().projects
  const sessionsByPath = new Map<string, string[]>()
  const unverified = new Set<string>()
  for (const id of all) {
    const summary = byId[id]
    if (!summary) {
      if (allowsTerminal(sessionHost(id))) unverified.add(id)
      continue
    }
    const candidatePaths = new Set<string>()
    if (summary.projectPath) candidatePaths.add(summary.projectPath)
    const folder = sessionFolder(summary)
    if (folder) candidatePaths.add(folder)
    if (summary.worktree?.path) candidatePaths.add(summary.worktree.path)
    for (const repo of summary.worktree?.repositories ?? []) {
      if (repo.path) candidatePaths.add(repo.path)
    }
    if (!summary.worktree) {
      const owner = findProjectForSession(projects, summary)
      if (owner) {
        for (const extra of projectFolders(owner)) {
          if (extra && !isFolderMissing(owner, extra)) candidatePaths.add(extra)
        }
      }
    }
    if (candidatePaths.size === 0) {
      if (allowsTerminal(sessionHost(id))) unverified.add(id)
      continue
    }
    for (const path of candidatePaths) {
      if (!allowsTerminal(hostOfPath(path))) continue
      const list = sessionsByPath.get(path)
      if (list) list.push(id)
      else sessionsByPath.set(path, [id])
    }
  }
  // Starting this computer's terminal host only to list nothing would hold the archive back.
  const local = [...sessionsByPath.keys()].some((path) => hostOfPath(path) === null)
  const listLocal = local && (await window.kettu.terminals.running())
  await Promise.all(
    [...sessionsByPath]
      .filter(([path]) => listLocal || hostOfPath(path) !== null)
      .map(async ([path, ids]) => {
        const ok = await loadTerminals(path)
        if (!ok) {
          for (const id of ids) unverified.add(id)
        }
      }),
  )
  return { terminals: busyTerminalsOf(all), unverifiedSessionIds: [...unverified] }
}

function descendantIds(sessionId: string): string[] {
  const { byId } = useSessionsStore.getState()
  const ids: string[] = []
  const seen = new Set<string>([sessionId])
  const walk = (id: string) => {
    for (const s of childSummaries(byId, id)) {
      if (seen.has(s.id)) continue
      seen.add(s.id)
      ids.push(s.id)
      walk(s.id)
    }
  }
  walk(sessionId)
  return ids
}
