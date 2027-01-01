import { useEffect, useSyncExternalStore } from 'react'
import { Archive02Icon, ArrowTurnBackwardIcon } from '@hugeicons/core-free-icons'
import {
  appendSessionMentionTokens,
  splitSessionMentionsPrompt,
  type SessionMentionRef,
} from '@shared/bot-session-mentions'
import type { BrowserElementAnnotation } from '@shared/browser'
import {
  decideRestorePlacement,
  EMPTY_SESSION_CANCEL_RESTORE_STATE,
  inspectActiveTurnUserEntry,
  latestTurnEndId,
  markTrackedPromptQueued,
  recordSentPrompt,
  removeTrackedPrompt,
  resolveCancelRestoreTarget,
  userContentAttachmentIds,
  userContentText,
  type CancelRestorePayload,
  type ComposerDraftPresence,
  type SessionCancelRestoreState,
  type UserThreadEntry,
} from '@shared/composer-restore'
import {
  referencedHostMentions,
  splitHostMentionsPrompt,
  type HostMentionRef,
} from '@shared/host-mentions'
import {
  referencedModelMentions,
  splitModelMentionsPrompt,
  type ModelMentionRef,
} from '@shared/model-mentions'
import type { PluginMentionRef } from '@shared/plugin-refs'
import { referencedDraftSessionMentions } from '@shared/prompt-stash'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { stripLegacyBotContext, type UserContent } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { draftAttachments, type DraftAttachment } from '@renderer/stores/attachments'
import { stashPrompt } from '@renderer/stores/prompt-stash'
import { commentsOf } from '@renderer/stores/reply-comments'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  draftArtifactAttachments,
  setDraftArtifactAttachments,
  splitAttachedArtifactsPrompt,
} from './artifact-attachments'
import {
  attachClonedRestoreToDraft,
  cloneSentAttachmentsForRestore,
  contentAttachments,
  releaseUnusedSavedAttachments,
  savedAttachmentsOf,
} from './attachments'
import {
  draftBrowserAnnotations,
  setDraftBrowserAnnotations,
  splitBrowserAnnotationsPrompt,
} from './browser-annotations'
import { restoreDraftDelegateTarget } from './delegation'
import { referencedDraftQuotes, setDraftQuotes } from './draft-quotes'
import { setSendAside } from './draft-send'
import {
  flushDraft,
  readDraft,
  writeDraft,
  type AttachedArtifact,
  type DelegateTarget,
  type DraftQuote,
  type SavedAttachment,
} from './drafts'
import { currentHostPerspective, setDraftHostMentions } from './host-mentions'
import { setDraftModelMentions } from './model-mentions'
import { contentMentions, setDraftMentions } from './plugin-mentions'
import { restoreEditableSessionMentions, setDraftSessionMentions } from './session-mentions'
import { restoreStashedPromptInScope } from './use-prompt-stash'
import type { Taken } from './use-prompt-box'

export interface ComposerRestoreExtras {
  mentions: readonly PluginMentionRef[]
  quotes: readonly DraftQuote[]
  sessionMentions: readonly SessionMentionRef[]
  modelMentions?: readonly ModelMentionRef[]
  hostMentions?: readonly HostMentionRef[]
  artifacts: readonly AttachedArtifact[]
  browserAnnotations: readonly BrowserElementAnnotation[]
  delegateTarget: DelegateTarget | null
}

type TrackedSessionState = SessionCancelRestoreState<SavedAttachment, ComposerRestoreExtras>
type RestorePayload = CancelRestorePayload<SavedAttachment, ComposerRestoreExtras>

const MAX_TRACKED_SESSIONS = 100
const EMPTY_EXTRAS: ComposerRestoreExtras = {
  mentions: [],
  quotes: [],
  sessionMentions: [],
  modelMentions: [],
  hostMentions: [],
  artifacts: [],
  browserAnnotations: [],
  delegateTarget: null,
}

interface StoppingEntry {
  turnStartedAt: number | null
  rpcPending: boolean
}

const sessionStates = new Map<string, TrackedSessionState>()
const inFlightCancels = new Set<string>()
const stoppingSessions = new Map<string, StoppingEntry>()
const stoppingListeners = new Set<() => void>()
let nextSnapshotSeq = 1

function emitStoppingChange(): void {
  for (const listener of stoppingListeners) listener()
}

function subscribeStopping(listener: () => void): () => void {
  stoppingListeners.add(listener)
  return () => {
    stoppingListeners.delete(listener)
  }
}

function markSessionStopping(sessionId: string, turnStartedAt: number | null): StoppingEntry {
  const entry: StoppingEntry = { turnStartedAt, rpcPending: true }
  stoppingSessions.delete(sessionId)
  stoppingSessions.set(sessionId, entry)
  if (stoppingSessions.size > MAX_TRACKED_SESSIONS) {
    const oldest = stoppingSessions.keys().next().value
    if (oldest !== undefined) stoppingSessions.delete(oldest)
  }
  emitStoppingChange()
  return entry
}

/** Clears any local stopping indicator for `sessionId`. */
export function clearSessionStopping(sessionId: string): void {
  if (!stoppingSessions.delete(sessionId)) return
  emitStoppingChange()
}

/** Whether `sessionId` currently has a local stop request pending for its active turn. */
export function isSessionStopping(
  sessionId: string,
  activeRunning: boolean,
  turnStartedAt: number | null,
): boolean {
  if (!activeRunning) return false
  const entry = stoppingSessions.get(sessionId)
  if (!entry) return false
  if (
    entry.turnStartedAt !== null &&
    turnStartedAt !== null &&
    entry.turnStartedAt !== turnStartedAt
  ) {
    return false
  }
  if (entry.turnStartedAt === null && turnStartedAt !== null && !entry.rpcPending) {
    return false
  }
  return true
}

/** Prunes a stale local stopping entry once a turn leaves running or a new turn begins. */
export function syncSessionStopping(
  sessionId: string,
  activeRunning: boolean,
  turnStartedAt: number | null,
): void {
  if (!stoppingSessions.has(sessionId)) return
  if (!isSessionStopping(sessionId, activeRunning, turnStartedAt)) {
    clearSessionStopping(sessionId)
  }
}

/** Subscribes to the local per-session stopping state for the current active turn. */
export function useSessionStopping(
  sessionId: string,
  activeRunning: boolean,
  turnStartedAt: number | null,
): boolean {
  const stopping = useSyncExternalStore(
    subscribeStopping,
    () => isSessionStopping(sessionId, activeRunning, turnStartedAt),
    () => false,
  )
  useEffect(() => {
    if (!stopping) syncSessionStopping(sessionId, activeRunning, turnStartedAt)
  }, [sessionId, stopping, activeRunning, turnStartedAt])
  return stopping
}

function getSessionState(sessionId: string): TrackedSessionState {
  return sessionStates.get(sessionId) ?? EMPTY_SESSION_CANCEL_RESTORE_STATE
}

function setSessionState(sessionId: string, next: TrackedSessionState): void {
  sessionStates.delete(sessionId)
  sessionStates.set(sessionId, next)
  if (sessionStates.size > MAX_TRACKED_SESSIONS) {
    const oldest = sessionStates.keys().next().value
    if (oldest !== undefined) sessionStates.delete(oldest)
  }
}

function hasExtraContent(extras: ComposerRestoreExtras | undefined): boolean {
  return Boolean(extras && (extras.artifacts.length > 0 || extras.browserAnnotations.length > 0))
}

function readCurrentDraftPresence(sessionId: string, liveText?: string): ComposerDraftPresence {
  return {
    text: liveText ?? readDraft(sessionId),
    attachmentCount: draftAttachments(sessionId).length,
    artifactCount: draftArtifactAttachments(sessionId).length,
    browserAnnotationCount: draftBrowserAnnotations(sessionId).length,
    commentCount: commentsOf(sessionId).length,
  }
}

function payloadFromThreadEntry(entry: UserThreadEntry, hostId: string | null): RestorePayload {
  const raw = stripLegacyBotContext(userContentText(entry.content))
  const parsedArtifacts = splitAttachedArtifactsPrompt(raw)
  const afterArtifacts = parsedArtifacts ? parsedArtifacts.text : raw
  const parsedBrowser = splitBrowserAnnotationsPrompt(afterArtifacts)
  const afterBrowser = parsedBrowser ? parsedBrowser.text : afterArtifacts
  const perspective = currentHostPerspective(hostId)
  const parsedSessions = splitSessionMentionsPrompt(afterBrowser)
  const restoredSessions = parsedSessions
    ? restoreEditableSessionMentions(parsedSessions.text, parsedSessions.sessions, hostId)
    : null
  const afterSessions = restoredSessions ? restoredSessions.text : afterBrowser
  const parsedHosts = splitHostMentionsPrompt(afterSessions, 'h', perspective)
  const afterHosts = parsedHosts ? parsedHosts.text : afterSessions
  const parsedModels = splitModelMentionsPrompt(afterHosts, 'm', perspective)
  const text = appendSessionMentionTokens(
    parsedModels ? parsedModels.text : afterHosts,
    restoredSessions?.unplaced ?? [],
  )
  const attachments: SavedAttachment[] = contentAttachments(entry.content).map((attachment) => ({
    attachment,
    pixels: null,
    scaled: null,
    ...(hostId !== null ? { hostId } : {}),
  }))
  return {
    text,
    attachments,
    extras: {
      mentions: contentMentions(entry.content),
      quotes: [],
      sessionMentions: restoredSessions ? restoredSessions.refs : [],
      modelMentions: parsedModels ? parsedModels.models : [],
      hostMentions: parsedHosts ? parsedHosts.hosts : [],
      artifacts: parsedArtifacts ? parsedArtifacts.artifacts : [],
      browserAnnotations: parsedBrowser ? parsedBrowser.annotations : [],
      delegateTarget: null,
    },
  }
}

function mergeEntryMetadata(
  tracked: RestorePayload,
  entry: UserThreadEntry,
  hostId: string | null,
): RestorePayload {
  if (tracked.attachments.length === 0) return tracked
  const byId = new Map(contentAttachments(entry.content).map((att) => [att.id, att]))
  const merged = tracked.attachments.map((item) => {
    const committed = byId.get(item.attachment.id)
    if (!committed) return item
    const itemHostId = item.hostId ?? hostId
    const attachment = {
      ...committed,
      ...(committed.browserNote === undefined && item.attachment.browserNote !== undefined
        ? { browserNote: item.attachment.browserNote }
        : {}),
      ...(committed.browserCapture !== true &&
      (item.attachment.browserCapture === true ||
        committed.browserNote !== undefined ||
        item.attachment.browserNote !== undefined)
        ? { browserCapture: true as const }
        : {}),
    }
    return {
      ...item,
      attachment,
      ...(itemHostId !== null ? { hostId: itemHostId } : {}),
    }
  })
  return { ...tracked, attachments: merged }
}

function savedWithHost(held: readonly DraftAttachment[], hostId: string | null): SavedAttachment[] {
  return savedAttachmentsOf(held).map((item) =>
    item.hostId !== undefined || hostId === null ? item : { ...item, hostId },
  )
}

/**
 * Records a prompt sent from the session composer so cancelling its active turn can restore the
 * exact composer text, inline quotes, mentions, artifacts, annotations, and attachments.
 */
export function trackComposerSend(
  sessionId: string,
  input: {
    taken: Taken
    content: readonly UserContent[]
    hostId: string | null
    queuedItemId?: string | null
  },
): string {
  const id = `cr-${nextSnapshotSeq++}`
  const wireText = userContentText(input.content)
  // Fall back to formatted wire text when the user sent only reply comments with an empty box.
  const text = input.taken.prompt.trim().length > 0 ? input.taken.prompt : wireText
  const quotes = referencedDraftQuotes(text, input.taken.quotes)
  const afterTurnEndId = latestTurnEndId(useThreadsStore.getState().replicas[sessionId]?.state)

  const next = recordSentPrompt(getSessionState(sessionId), {
    id,
    wireText,
    attachmentIds: userContentAttachmentIds(input.content),
    payload: {
      text,
      attachments: savedWithHost(input.taken.held, input.hostId),
      extras: {
        mentions: input.taken.mentions,
        quotes,
        sessionMentions: referencedDraftSessionMentions(text, input.taken.sessionMentions),
        modelMentions: referencedModelMentions(text, input.taken.modelMentions),
        hostMentions: referencedHostMentions(text, input.taken.hostMentions),
        artifacts: input.taken.artifacts,
        browserAnnotations: input.taken.browserAnnotations,
        delegateTarget: input.taken.delegateTarget,
      },
    },
    queuedItemId: input.queuedItemId ?? null,
    afterTurnEndId,
    sentAt: Date.now(),
  })
  setSessionState(sessionId, next)
  clearSessionStopping(sessionId)
  return id
}

/** Removes a tracked send record when its host request failed and was restored immediately. */
export function untrackComposerSend(sessionId: string, trackedId: string): void {
  const current = sessionStates.get(sessionId)
  if (!current) return
  setSessionState(sessionId, removeTrackedPrompt(current, trackedId))
}

/** Updates a tracked send's queued item ID so queued follow-ups do not hijack active cancels. */
export function markComposerSendQueued(
  sessionId: string,
  trackedId: string,
  queuedItemId: string | null,
): void {
  const current = sessionStates.get(sessionId)
  if (!current) return
  setSessionState(sessionId, markTrackedPromptQueued(current, trackedId, queuedItemId))
}

/** Records the initial prompt sent when creating a new session so cancelling Turn 1 can restore it. */
export function trackNewSessionSend(
  sessionId: string,
  input: {
    prompt: readonly UserContent[]
    hostId: string | null
    held: readonly DraftAttachment[] | null
    heldText: string
    heldMentions: readonly PluginMentionRef[]
    heldQuotes: readonly DraftQuote[]
    heldSessionMentions?: readonly SessionMentionRef[]
    heldModelMentions?: readonly ModelMentionRef[]
    heldHostMentions?: readonly HostMentionRef[]
    heldArtifacts: readonly AttachedArtifact[]
    heldBrowserAnnotations: readonly BrowserElementAnnotation[]
  },
): void {
  const id = `cr-${nextSnapshotSeq++}`
  const wireText = userContentText(input.prompt)
  let payload: RestorePayload
  if (input.held !== null) {
    const text = input.heldText
    payload = {
      text,
      attachments: savedWithHost(input.held, input.hostId),
      extras: {
        mentions: input.heldMentions,
        quotes: referencedDraftQuotes(text, input.heldQuotes),
        sessionMentions: referencedDraftSessionMentions(text, input.heldSessionMentions ?? []),
        modelMentions: referencedModelMentions(text, input.heldModelMentions ?? []),
        hostMentions: referencedHostMentions(text, input.heldHostMentions ?? []),
        artifacts: input.heldArtifacts,
        browserAnnotations: input.heldBrowserAnnotations,
        delegateTarget: null,
      },
    }
  } else {
    const raw = stripLegacyBotContext(wireText)
    const parsedArtifacts = splitAttachedArtifactsPrompt(raw)
    const afterArtifacts = parsedArtifacts ? parsedArtifacts.text : raw
    const parsedBrowser = splitBrowserAnnotationsPrompt(afterArtifacts)
    const afterBrowser = parsedBrowser ? parsedBrowser.text : afterArtifacts
    const perspective = currentHostPerspective(input.hostId)
    const parsedSessions = splitSessionMentionsPrompt(afterBrowser)
    const restoredSessions = parsedSessions
      ? restoreEditableSessionMentions(parsedSessions.text, parsedSessions.sessions, input.hostId)
      : null
    const afterSessions = restoredSessions ? restoredSessions.text : afterBrowser
    const parsedHosts = splitHostMentionsPrompt(afterSessions, 'h', perspective)
    const afterHosts = parsedHosts ? parsedHosts.text : afterSessions
    const parsedModels = splitModelMentionsPrompt(afterHosts, 'm', perspective)
    const text = appendSessionMentionTokens(
      parsedModels ? parsedModels.text : afterHosts,
      restoredSessions?.unplaced ?? [],
    )
    payload = {
      text,
      attachments: contentAttachments(input.prompt).map((attachment) => ({
        attachment,
        pixels: null,
        scaled: null,
        ...(input.hostId !== null ? { hostId: input.hostId } : {}),
      })),
      extras: {
        mentions: contentMentions(input.prompt),
        quotes: [],
        sessionMentions: restoredSessions ? restoredSessions.refs : [],
        modelMentions: parsedModels ? parsedModels.models : [],
        hostMentions: parsedHosts ? parsedHosts.hosts : [],
        artifacts: parsedArtifacts ? parsedArtifacts.artifacts : [],
        browserAnnotations: parsedBrowser ? parsedBrowser.annotations : [],
        delegateTarget: null,
      },
    }
  }

  const next = recordSentPrompt(getSessionState(sessionId), {
    id,
    wireText,
    attachmentIds: userContentAttachmentIds(input.prompt),
    payload,
    queuedItemId: null,
    afterTurnEndId: null,
    sentAt: Date.now(),
  })
  setSessionState(sessionId, next)
  clearSessionStopping(sessionId)
}

/** Clears tracked cancel-restore state for a deleted session. */
export function clearSessionCancelRestore(sessionId: string): void {
  sessionStates.delete(sessionId)
  inFlightCancels.delete(sessionId)
  clearSessionStopping(sessionId)
}

function notifySkippedAttachments(skipped: number): void {
  if (skipped <= 0) return
  toast(i18n.t('composer:cancelRestore.attachmentsSkipped', { count: skipped }), undefined, {
    tone: 'warning',
  })
}

function applyRestoreToComposer(
  sessionId: string,
  payload: RestorePayload,
  cloneHandle: ReturnType<typeof cloneSentAttachmentsForRestore> | null,
): void {
  const extras = payload.extras ?? EMPTY_EXTRAS
  setDraftQuotes(sessionId, referencedDraftQuotes(payload.text, extras.quotes))
  setDraftMentions(sessionId, extras.mentions)
  setDraftSessionMentions(sessionId, extras.sessionMentions)
  setDraftModelMentions(sessionId, extras.modelMentions ?? [])
  setDraftHostMentions(sessionId, extras.hostMentions ?? [])
  setDraftArtifactAttachments(sessionId, extras.artifacts)
  setDraftBrowserAnnotations(sessionId, extras.browserAnnotations)
  if (extras.delegateTarget) {
    restoreDraftDelegateTarget(sessionId, extras.delegateTarget)
  }
  writeDraft(sessionId, payload.text)
  if (cloneHandle) {
    attachClonedRestoreToDraft(
      sessionId,
      payload.attachments,
      cloneHandle,
      notifySkippedAttachments,
    )
  }
  setSendAside(sessionId, true)
  flushDraft(sessionId)
  emitAppEvent({ kind: 'draft-written', draft: sessionId, focus: true })
}

async function applyStashPreservingDraft(
  sessionId: string,
  payload: RestorePayload,
  cloneHandle: ReturnType<typeof cloneSentAttachmentsForRestore> | null,
): Promise<void> {
  const extras = payload.extras ?? EMPTY_EXTRAS
  const cloned = cloneHandle ? await cloneHandle.promise : { restored: [], skipped: 0 }
  const { entry, evicted, persisted } = stashPrompt({
    scopeKey: sessionId,
    text: payload.text,
    attachments: cloned.restored,
    mentions: extras.mentions,
    quotes: referencedDraftQuotes(payload.text, extras.quotes),
    sessionMentions: referencedDraftSessionMentions(payload.text, extras.sessionMentions),
    modelMentions: referencedModelMentions(payload.text, extras.modelMentions ?? []),
    hostMentions: referencedHostMentions(payload.text, extras.hostMentions ?? []),
    artifacts: extras.artifacts,
    browserAnnotations: extras.browserAnnotations,
    delegateTarget: extras.delegateTarget,
  })
  if (evicted.length > 0) {
    releaseUnusedSavedAttachments(evicted.flatMap((item) => item.attachments))
  }
  if (!entry) {
    if (cloned.skipped > 0) notifySkippedAttachments(cloned.skipped)
    return
  }

  const entryId = entry.id
  const skippedLine =
    cloned.skipped > 0
      ? i18n.t('composer:cancelRestore.attachmentsSkipped', { count: cloned.skipped })
      : undefined
  toast(
    i18n.t(
      persisted ? 'composer:cancelRestore.stashed' : 'composer:cancelRestore.stashedMemoryOnly',
    ),
    {
      label: i18n.t('composer:cancelRestore.restore'),
      icon: ArrowTurnBackwardIcon,
      onClick: () => restoreStashedPromptInScope(sessionId, entryId),
    },
    skippedLine
      ? { description: skippedLine, tone: 'warning' }
      : persisted
        ? { icon: Archive02Icon }
        : { tone: 'warning' },
  )
}

/**
 * Whether cloning these attachments may fall back to `attachments.read`, which the host releases
 * once `finishTurn` completes. Committed image/text blobs (`sessions.blob`) and folders survive
 * turn cancellation indefinitely, so `sessions.cancel` can be dispatched ahead of them.
 */
function needsPreCancelAttachmentRead(attachments: readonly SavedAttachment[]): boolean {
  for (const { attachment } of attachments) {
    if (attachment.type === 'folder') continue
    if ((attachment.type === 'image' || attachment.type === 'text') && attachment.blob) continue
    return true
  }
  return false
}

/**
 * Cancels the active turn via `sessions.cancel` and, when opted in via Settings > Conversation,
 * restores the interrupted prompt (and optional attachments) into the composer without overwriting
 * any existing unsent draft. Never alters the underlying `sessions.cancel` protocol.
 */
export function cancelTurnWithRestore(params: {
  sessionId: string
  hostId: string | null
  projectPath: string | null
  sessionActive: boolean
  liveText?: string
  allowRestore?: boolean
  onError: (error: unknown) => void
}): void {
  const {
    sessionId,
    hostId,
    projectPath,
    sessionActive,
    liveText,
    allowRestore = true,
    onError,
  } = params

  const threadState = useThreadsStore.getState().replicas[sessionId]?.state
  const currentTurnStartedAt = threadState?.session.turnStartedAt ?? null
  if (sessionActive && isSessionStopping(sessionId, true, currentTurnStartedAt)) {
    return
  }

  const stoppingEntry = sessionActive ? markSessionStopping(sessionId, currentTurnStartedAt) : null
  const settleStopping = (): void => {
    if (!stoppingEntry || stoppingSessions.get(sessionId) !== stoppingEntry) return
    if (stoppingEntry.turnStartedAt === null) {
      stoppingEntry.turnStartedAt =
        useThreadsStore.getState().replicas[sessionId]?.state?.session.turnStartedAt ?? null
    }
    stoppingEntry.rpcPending = false
  }
  const failStopping = (error: unknown): void => {
    if (stoppingEntry && stoppingSessions.get(sessionId) === stoppingEntry) {
      clearSessionStopping(sessionId)
    }
    onError(error)
  }

  const threadSettings = useSettingsStore.getState().settings.thread
  const settings = {
    restorePrompt:
      threadSettings.restorePromptOnCancel ?? DEFAULT_SETTINGS.thread.restorePromptOnCancel,
    restoreAttachments:
      threadSettings.restoreAttachmentsOnCancel ??
      DEFAULT_SETTINGS.thread.restoreAttachmentsOnCancel,
  }

  if (!allowRestore || !settings.restorePrompt || inFlightCancels.has(sessionId)) {
    host('sessions.cancel', { sessionId }).then(settleStopping, failStopping)
    return
  }

  const currentState = getSessionState(sessionId)
  const activeTurn = inspectActiveTurnUserEntry(threadState)
  const currentDraft = readCurrentDraftPresence(sessionId, liveText)

  const decision = resolveCancelRestoreTarget({
    settings,
    sessionActive,
    state: currentState,
    activeTurn,
    currentDraft,
    fallbackFromEntry: (entry) => payloadFromThreadEntry(entry, hostId),
    mergeEntryPayload: (tracked, entry) => mergeEntryMetadata(tracked, entry, hostId),
    hasExtraContent,
  })

  if (decision.action === 'skip') {
    if (decision.nextState !== currentState) setSessionState(sessionId, decision.nextState)
    host('sessions.cancel', { sessionId }).then(settleStopping, failStopping)
    return
  }

  inFlightCancels.add(sessionId)
  const shouldClone = decision.includeAttachments && decision.payload.attachments.length > 0
  // Byte-uploaded files or uncommitted image/text attachments without a stored blob hash may fall
  // back to `attachments.read`, which turn cleanup releases immediately on cancel; start those
  // reads ahead of `sessions.cancel`. Committed image/text blobs and folders survive cancel, so
  // dispatch `sessions.cancel` first and kick off cloning right after in the same tick.
  let cloneHandle =
    shouldClone && needsPreCancelAttachmentRead(decision.payload.attachments)
      ? cloneSentAttachmentsForRestore(sessionId, decision.payload.attachments, hostId, projectPath)
      : null

  const cancelRequest = host('sessions.cancel', { sessionId })
  if (shouldClone && !cloneHandle) {
    cloneHandle = cloneSentAttachmentsForRestore(
      sessionId,
      decision.payload.attachments,
      hostId,
      projectPath,
    )
  }

  cancelRequest
    .then(() => {
      inFlightCancels.delete(sessionId)
      settleStopping()
      setSessionState(sessionId, decision.nextState)
      // Re-check live draft presence right as cancel settles to guarantee no draft overwrite.
      const placement = decideRestorePlacement(readCurrentDraftPresence(sessionId))
      if (placement === 'restore_to_composer') {
        applyRestoreToComposer(sessionId, decision.payload, cloneHandle)
      } else {
        void applyStashPreservingDraft(sessionId, decision.payload, cloneHandle)
      }
    })
    .catch((error: unknown) => {
      inFlightCancels.delete(sessionId)
      if (cloneHandle) {
        void cloneHandle.promise.then(({ restored }) => releaseUnusedSavedAttachments(restored))
      }
      failStopping(error)
    })
}
