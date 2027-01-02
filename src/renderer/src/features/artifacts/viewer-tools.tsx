// The viewer's tools over whatever kind it shows: comments with their pins, drafts and threads,
// asking an agent about a selection, the properties of a picked element, and the history. The
// content tells them where things are through `ToolContent`; the cards and popovers are the same
// for every kind.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import {
  hasThreadHistory,
  isPending,
  waitsForUser,
  type CommentAnchor,
  type CommentBatch,
  type CommentThread,
} from '@shared/artifact-comments'
import { returnToLatestVersion } from '@shared/artifact-compare'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import type { ArtifactSummary, VersionSummary } from '@shared/artifacts'
import type { CanvasDoc } from '@shared/canvas-doc'
import { emitAppEvent, onAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { flushDraft, readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { errorMessage, host } from '@renderer/lib/host'
import { ownTab } from '@renderer/lib/window-role'
import { agentName } from '@renderer/stores/agents'
import {
  setViewerState,
  viewerStateOf,
  type RightCard,
  type ViewerMode,
} from '@renderer/stores/artifact-viewer'
import { setPaneSelection } from '@renderer/stores/artifacts'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { openSessionWithArtifact, useViewStore } from '@renderer/stores/view'
import { anchorLabel, anchorOf, anchorsOfGroup } from './anchors'
import { AskPop } from './ask-pop'
import {
  anchorChip,
  anchorMessage,
  elementPicture,
  type AskChip,
  type AskMessage,
} from './ask-subject'
import {
  useArtifactHostConnected,
  useArtifactHostName,
  useArtifactRecord,
  whenArtifactHostConnected,
} from './artifact-host'
import type { CanvasControls } from './canvas-controls'
import { docLayout } from './canvas-model'
import { composerInSight } from './composers'
import { consumePendingThreadFocus, registerCanvasRevealHandler } from './comment-stash'
import { CommentDraft, DeleteCommentDialog, ThreadPop } from './comment-pop'
import { CommentSendControl } from './comment-send-popover'
import {
  matchingOpenThread,
  openOrder,
  pinsFor,
  runBatchThreadOp,
  threadNumbers,
} from './comment-threads'
import { CommentsCard } from './comments-card'
import type { CommentSurfaceValue } from './comment-surface-context'
import type { CommentsArtifact } from './comment-send'
import type { ArtifactAgentWork } from './use-agent-work'
import { EditPanel, type HeldBy } from './edit-panel'
import type { AnchorTrackSpec, ArtifactEditor, EditorState, Picked } from './editor'
import { frameHandOff } from './handoff'
import { pointBox, unionRects, type LiveAnchor } from './pop-place'
import { NEW_SESSION, useSendTargets } from './send-targets'
import type { Presence, ShownVersion } from './use-artifact'
import type { ChangeWalk } from './use-change-walk'
import { HistoryCard } from './version-history'
import type { RightContent } from './viewer-shell'
import './viewer-tools.css'

type Box = { left: number; top: number; right: number; bottom: number }

/**
 * How a kind handled revealing a thread chosen in the Comments card: `'inline'` when the content
 * opens the thread itself (such as under a document block or on a slide), a viewport box beside its
 * pin, or `null` to open the thread popover centred in the content area.
 */
export type RevealOutcome = 'inline' | Box | null

/**
 * What a kind's content tells the tools: how to bring a thread's anchor into view. The canvas opens
 * or frames the frame it is in; a page scrolls to it and locates its pin; a document or a deck,
 * which draw their own pins, bring their own place forward when the thread is pinned there.
 */
export interface ToolContent {
  reveal(thread: CommentThread): RevealOutcome | Promise<RevealOutcome>
}

/** What Ask is about: frames of a canvas, one element, or the whole artifact. */
type AskSubject =
  | { kind: 'frames'; ids: string[] }
  | { kind: 'element'; anchor: CommentAnchor; page: number | null; fromIframe?: boolean }
  | { kind: 'whole'; path: string }

/** Resolves the canvas page index for a comment thread's anchor, or null for single-page artifacts. */
function threadPageIndex(
  thread: CommentThread,
  doc: CanvasDoc | null,
  shown: ShownVersion | null,
): number | null {
  if (!shown?.canvas) return null
  if (doc) {
    const page = doc.pages.find((p) => p.file === thread.anchor.path)
    if (!page) return null
    const index = shown.canvas.pages.findIndex((p) => p.id === page.id)
    return index >= 0 ? index : null
  }
  const number = thread.anchor.page?.number
  if (number === undefined) return null
  const index = shown.canvas.pages.findIndex((p) => p.number === number)
  return index >= 0 ? index : null
}

export interface ToolsInput {
  id: string
  title: string
  summary: ArtifactSummary | null
  shown: ShownVersion | null
  head: number | null
  /** The latest version shows and can be changed. */
  latest: boolean
  editable: 'yes' | 'earlier' | 'deleted'
  mode: ViewerMode
  right: RightCard | null
  picked: number | null
  editor: ArtifactEditor | null
  editing: EditorState
  threads: CommentThread[] | null
  batches?: readonly CommentBatch[]
  agentWork?: ArtifactAgentWork
  commentsError: string | null
  versions: VersionSummary[] | null
  versionsError: string | null
  reviewBeforeVersion?: number | null
  onPreviewBefore?: (version: number | null) => void
  onEnterCommentMode?: () => void
  onHoverThread?: (threadId: string | null) => void
  /** What changed, which the history goes through. */
  walk: ChangeWalk | null
  onStep: (direction: 1 | -1) => void
  presence: Presence | null
  /** The canvas document shown, its active page, and any opened frame id. */
  doc: CanvasDoc | null
  page: string | null
  opened?: string | null
  /** Canvas camera controls so thread popovers over canvas pins follow camera motion live. */
  controls?: CanvasControls | null
  /** The session beside the artifact, in a side panel; null in the main area. */
  beside: { panel: string; projectPath: string } | null
  content: ToolContent
  /** The content area, for a popover's place when nothing on it says where. */
  area: React.RefObject<HTMLDivElement | null>
  root: React.RefObject<HTMLDivElement | null>
  /** Follows an agent session (offered from EditPanel when a picked element is held). */
  onFollowSession?: (sessionId: string) => void
}

const emptyBatches: readonly CommentBatch[] = []
const emptyAgentWork: ArtifactAgentWork = {
  sessions: [],
  activeThreadIds: new Set(),
  activeThreadAgents: new Map(),
  runningBatch: null,
  pausedQueue: null,
  reviewBatch: null,
}
const noopPreview = (): void => {}

/** The viewer's tools: the right card they fill, the popovers over the content, and their acts. */
export function useViewerTools(input: ToolsInput) {
  const { t } = useTranslation('artifacts')
  const {
    id,
    title,
    summary,
    shown,
    head,
    latest,
    editor,
    editing,
    threads,
    batches = emptyBatches,
    agentWork = emptyAgentWork,
    versions,
    reviewBeforeVersion = null,
    onPreviewBefore = noopPreview,
    onHoverThread: onExternalHoverThread,
  } = input
  const beside = input.beside
  const offline = !useArtifactHostConnected(id)
  const hostName = useArtifactHostName(id)
  // A comment written while the computer is away stays in its draft and is saved once it is back.
  const waiting = offline
    ? hostName
      ? t('viewer.offline.sendsLater', { host: hostName })
      : t('viewer.offline.sendsLaterLocal')
    : null
  const besideSession = useSessionsStore((s) =>
    beside && s.byId[beside.panel] ? beside.panel : null,
  )
  const project = summary?.project ?? beside?.projectPath ?? ''

  const targets = useSendTargets({
    versions,
    presence: input.presence,
    lastWriter: summary?.sessionId ?? null,
    beside: besideSession,
  })
  const [picked, setPicked] = useState<string | null>(null)
  const target =
    picked && (picked === NEW_SESSION || targets.sessions.some((s) => s.id === picked))
      ? picked
      : (targets.sessions[0]?.id ?? NEW_SESSION)
  // An older host cannot move a thread's anchor, delete, or edit comments, so hide unsupported acts.
  const canEditComments = input.editable !== 'deleted'
  const canRepin = useArtifactRecord(id, 'repin') && input.editable === 'yes'
  const canDeleteComment = useArtifactRecord(id, 'deleteComment') && canEditComments
  const canDeleteMessage = useArtifactRecord(id, 'deleteCommentMessage') && canEditComments
  const canEditMessage = useArtifactRecord(id, 'commentBatches') && canEditComments

  const [tab, setTab] = useState<'open' | 'resolved'>('open')
  const [selected, setSelected] = useState<string | null>(null)
  const [hoveredThreadId, setHoveredThreadId] = useState<string | null>(null)
  const [heldIds, setHeldIds] = useState<ReadonlySet<string>>(() => new Set())
  const [sendOpen, setSendOpen] = useState(false)
  const [reviewRound, setReviewRound] = useState<readonly string[] | null>(null)
  const walkHomeHandlerRef = useRef<{
    capture: () => unknown
    restore: (snapshot: unknown) => void
  } | null>(null)
  const walkHomeSnapshotRef = useRef<{ captured: boolean; snapshot: unknown }>({
    captured: false,
    snapshot: null,
  })
  const captureWalkHome = useCallback(() => {
    if (walkHomeSnapshotRef.current.captured) return
    const handler = walkHomeHandlerRef.current
    if (!handler) return
    walkHomeSnapshotRef.current = { captured: true, snapshot: handler.capture() }
  }, [])
  const cancelWalkHome = useCallback(() => {
    walkHomeSnapshotRef.current = { captured: false, snapshot: null }
  }, [])
  const restoreWalkHome = useCallback(() => {
    const saved = walkHomeSnapshotRef.current
    walkHomeSnapshotRef.current = { captured: false, snapshot: null }
    if (!saved.captured) return
    walkHomeHandlerRef.current?.restore(saved.snapshot)
  }, [])
  const registerCanvasReveal = useCallback(
    (fn: ((thread: CommentThread) => Promise<Box | null>) | null) => {
      registerCanvasRevealHandler(id, fn)
    },
    [id],
  )
  const registerWalkHome = useCallback(
    (handler: { capture: () => unknown; restore: (snapshot: unknown) => void } | null) => {
      walkHomeHandlerRef.current = handler
    },
    [],
  )
  const activeThreadIds = agentWork.activeThreadIds
  const activeThreadAgents = agentWork.activeThreadAgents
  const batchPinsVisible = !!agentWork.runningBatch || !!agentWork.reviewBatch
  /** A thread opened from the Comments card (e.g. missing anchor, View mode, or resolved thread). */
  const [cardThread, setCardThread] = useState<{ id: string; at: Box | null } | null>(null)
  /** An explicit new-thread draft opened from an existing thread on the same element. */
  const [forcedDraft, setForcedDraft] = useState<{
    id: number
    artifactId: string
    anchor: CommentAnchor
    page: number | null
    at: Box | null
  } | null>(null)
  /** Keeps a `draftPick` CommentDraft mounted while saving or retaining post-save edits. */
  const [holdDraftPick, setHoldDraftPick] = useState<Picked | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<
    | {
        kind: 'single'
        artifactId: string
        thread: CommentThread
        onDeleted?: () => void
      }
    | {
        kind: 'batch'
        artifactId: string
        threads: CommentThread[]
        onDeleted?: (removedIds: readonly string[]) => void
      }
    | null
  >(null)
  const [deleting, setDeleting] = useState(false)
  const activeForcedDraft = forcedDraft?.artifactId === id ? forcedDraft : null
  const activeDeleteTarget = deleteTarget?.artifactId === id ? deleteTarget : null
  const focusSeq = useRef(0)
  const popSeq = useRef(0)
  const [repinning, setRepinning] = useState<string | null>(null)
  const [ask, setAsk] = useState<{ id: number; at: Box | null; subject: AskSubject } | null>(null)
  const commentsOpen = input.right === 'comments' || input.mode === 'comment' || batchPinsVisible
  const numbers = useMemo(() => threadNumbers(threads ?? []), [threads])
  const closeCardThread = useCallback(() => {
    focusSeq.current += 1
    setCardThread(null)
  }, [])
  useEffect(
    () => () => {
      focusSeq.current += 1
    },
    [],
  )
  // A direct click or marquee selection supersedes a card-opened thread, explicit draft, or prior Ask.
  useEffect(() => {
    if (!editor) return
    return editor.subscribe(() => {
      const state = editor.get()
      if (state.pin || state.picked || state.pickedGroup) {
        closeCardThread()
        setForcedDraft(null)
      }
      if (state.pickedGroup) setAsk(null)
    })
  }, [editor, closeCardThread])
  // A click in Comment pins a draft there, or reuses an existing open thread on the same element.
  const draftPick = editing.mode === 'comment' ? editing.picked : null
  const draftAnchor = draftPick && !repinning && shown && latest ? anchorOf(draftPick, shown) : null
  const matchedPickThread =
    draftAnchor && holdDraftPick !== draftPick
      ? matchingOpenThread(threads ?? [], draftAnchor, selected)
      : null
  const activeCardThread = commentsOpen && !editing.pin && !matchedPickThread ? cardThread : null
  const openThread = repinning
    ? null
    : editing.pin
      ? ((threads ?? []).find((th) => numbers.get(th.id) === editing.pin!.n) ?? null)
      : matchedPickThread
        ? matchedPickThread
        : activeCardThread
          ? ((threads ?? []).find((th) => th.id === activeCardThread.id) ?? null)
          : null
  const openThreadNumber = editing.pin
    ? editing.pin.n
    : openThread
      ? (numbers.get(openThread.id) ?? 0)
      : 0
  const openThreadAt = editing.pin
    ? (editing.pin.box ?? (editing.pin.point ? pointBox(editing.pin.point) : null))
    : matchedPickThread
      ? (draftPick?.box ?? (draftPick?.point ? pointBox(draftPick.point) : null))
      : (activeCardThread?.at ?? null)
  const openThreadPage = editing.pin
    ? editing.pin.page
    : matchedPickThread
      ? (draftPick?.page ?? null)
      : openThread
        ? threadPageIndex(openThread, input.doc, shown)
        : null

  // Pins show while the comments do: the open ones, or the resolved ones in their tab.
  // On a zoomed-out canvas document (no frame opened), CanvasCommentPins draws crisp screen-space
  // + clustered pins over the frames, so suppress duplicate scaled pins inside the background iframes.
  const canvasOverview = !!input.doc && !input.opened
  const showResolved = input.right === 'comments' && tab === 'resolved'
  useEffect(() => {
    if (!editor || !shown) return
    editor.setPins(
      latest && commentsOpen && !canvasOverview
        ? pinsFor(threads, shown, {
            resolved: showResolved,
            active: openThread?.id ?? selected,
            activeThreadIds,
            heldIds,
          })
        : () => [],
    )
  }, [
    editor,
    shown,
    threads,
    latest,
    commentsOpen,
    canvasOverview,
    showResolved,
    selected,
    openThread?.id,
    activeThreadIds,
    heldIds,
  ])

  const summaryProject = summary?.project ?? null
  const summaryVersion = summary?.version ?? null
  const artifactInfo = useMemo<CommentsArtifact | null>(
    () =>
      summaryProject !== null && summaryVersion !== null
        ? { id, title, version: head ?? summaryVersion, project: summaryProject }
        : null,
    [id, title, head, summaryVersion, summaryProject],
  )

  // Marquee multi-selection in Edit mode opens AskPop automatically when not beside a session.
  const marqueeGroup =
    !beside &&
    input.mode === 'edit' &&
    editing.mode === 'select' &&
    editing.pickedGroup &&
    editing.pickedGroup.selections.length > 0 &&
    shown &&
    artifactInfo
      ? editing.pickedGroup
      : null
  const marqueeAnchors = useMemo(
    () => (marqueeGroup && shown ? anchorsOfGroup(marqueeGroup, shown) : []),
    [marqueeGroup, shown],
  )

  // Track the anchored element(s) inside their iframe whenever an iframe-backed popover is open.
  let activeAnchorSpec: AnchorTrackSpec | null = null
  if (ask && artifactInfo) {
    if (ask.subject.kind === 'element' && ask.subject.fromIframe) {
      activeAnchorSpec = {
        page: ask.subject.page,
        target: ask.subject.anchor.offset !== null ? ask.subject.anchor.offset : 'picked',
      }
    }
  } else if (marqueeGroup) {
    activeAnchorSpec = { page: marqueeGroup.page, target: 'picked' }
  } else if (activeForcedDraft && shown && latest) {
    if (!activeForcedDraft.anchor.missing && activeForcedDraft.anchor.offset !== null) {
      activeAnchorSpec = { page: activeForcedDraft.page, target: activeForcedDraft.anchor.offset }
    }
  } else if (openThread) {
    if (!openThread.anchor.missing && openThread.anchor.offset !== null && !summary?.type) {
      activeAnchorSpec = { page: openThreadPage, target: openThread.anchor.offset }
    }
  } else if (draftPick && draftAnchor && !repinning && editor && shown && latest) {
    activeAnchorSpec = { page: draftPick.page, target: 'picked' }
  }

  const anchorPage = activeAnchorSpec?.page ?? null
  const anchorTarget = activeAnchorSpec?.target ?? null
  useEffect(() => {
    if (!editor) return
    if (anchorTarget === null) {
      editor.trackAnchor(null)
      return
    }
    editor.trackAnchor({ page: anchorPage, target: anchorTarget }, input.area.current)
    return () => editor.trackAnchor(null)
  }, [editor, anchorPage, anchorTarget, input.area])

  const canvasControls = input.controls ?? null
  const canvasPinThreadId =
    canvasOverview && openThread && !ask && !marqueeGroup && !activeForcedDraft
      ? openThread.id
      : null
  const pinCorner = !!openThread && !ask && !marqueeGroup && !activeForcedDraft
  const areaRef = input.area
  const liveAnchor = useMemo<LiveAnchor | null>(() => {
    if (canvasPinThreadId && canvasControls) {
      return createCanvasPinAnchor(areaRef, canvasPinThreadId, canvasControls)
    }
    if (editor && anchorTarget !== null) {
      return createEditorLiveAnchor(editor, pinCorner)
    }
    return null
  }, [canvasPinThreadId, canvasControls, areaRef, editor, anchorTarget, pinCorner])
  const returnToAnchor = useCallback(() => {
    editor?.scrollToAnchor()
  }, [editor])

  const repinThread = useCallback(
    async (threadId: string, anchor: CommentAnchor): Promise<boolean> => {
      if (!canRepin) return false
      try {
        await host('artifacts.repin', { id, threadId, anchor })
        return true
      } catch (reason: unknown) {
        toast(t('comments.repinFailed', { error: errorMessage(reason) }), undefined, {
          tone: 'warning',
        })
        return false
      }
    },
    [canRepin, id, t],
  )

  const warnNowhereToPin = useCallback(() => {
    toast(t('comments.nowhereToPin'), undefined, { tone: 'info' })
  }, [t])

  const openDraft = useCallback(
    (anchor: CommentAnchor, at: Box | null) => {
      if (!latest || input.editable !== 'yes') return
      editor?.clearPin()
      editor?.clearPick()
      closeCardThread()
      setForcedDraft({ id: ++popSeq.current, artifactId: id, anchor, page: null, at })
    },
    [latest, input.editable, editor, closeCardThread, id],
  )

  // Dragging a pin inside a web page or opened canvas frame reports the dropped HTML element here.
  useEffect(() => {
    if (!editor || !shown || !canRepin) return
    return editor.onPinRepin(({ n, page, selection }) => {
      const targetThread = (threads ?? []).find((th) => numbers.get(th.id) === n)
      if (!targetThread) return
      if (!selection) {
        warnNowhereToPin()
        return
      }
      const nextAnchor = anchorOf({ page, selection, point: null, box: null }, shown)
      void repinThread(targetThread.id, nextAnchor)
    })
  }, [editor, shown, canRepin, threads, numbers, repinThread, warnNowhereToPin])

  // Hover peek card for iframe-rendered pins (Web pages & opened Canvas frames) after 140ms delay.
  const [iframePeek, setIframePeek] = useState<{
    thread: CommentThread
    left: number
    top: number
  } | null>(null)
  useEffect(() => {
    const hovered = editing.hoverPin
    if (!hovered || !hovered.box || openThread || draftPick || activeForcedDraft || sendOpen) {
      return
    }
    const thread = (threads ?? []).find((th) => numbers.get(th.id) === hovered.n)
    if (!thread) return
    const timer = setTimeout(() => {
      const left = Math.min(window.innerWidth - 260, Math.max(8, hovered.box!.right + 8))
      const top = Math.min(window.innerHeight - 108, Math.max(8, hovered.box!.top - 6))
      setIframePeek({ thread, left, top })
    }, 140)
    return () => {
      clearTimeout(timer)
      setIframePeek(null)
    }
  }, [editing.hoverPin, openThread, draftPick, activeForcedDraft, sendOpen, threads, numbers])

  useEffect(() => {
    if (!repinning || !shown || !editor) return
    return editor.subscribe(() => {
      const state = editor.get()
      if (state.mode !== 'comment') return
      let anchor: CommentAnchor
      if (state.picked) {
        anchor = anchorOf(state.picked, shown)
        editor.clearPick()
      } else if (state.pin) {
        const hit = (threads ?? []).find((th) => numbers.get(th.id) === state.pin!.n)
        editor.clearPin()
        if (!hit || hit.anchor.missing || (hit.anchor.offset === null && hit.anchor.tag === null)) {
          return
        }
        anchor = { ...hit.anchor, version: shown.version, missing: false }
      } else {
        return
      }
      setRepinning(null)
      host('artifacts.repin', {
        id,
        threadId: repinning,
        anchor,
      }).catch((reason: unknown) =>
        toast(t('comments.repinFailed', { error: errorMessage(reason) }), undefined, {
          tone: 'warning',
        }),
      )
    })
  }, [repinning, shown, editor, id, t, threads, numbers])

  /** Leaving Comment clears transient comment popovers quietly (no unsent toast reminder). */
  const leftComment = useCallback(
    (next: ViewerMode) => {
      if (input.mode !== 'comment' || next === 'comment') return
      setRepinning(null)
      setForcedDraft(null)
      closeCardThread()
      onPreviewBefore(null)
    },
    [input.mode, closeCardThread, onPreviewBefore],
  )

  const focusThread = useCallback(
    (thread: CommentThread) => {
      const seq = ++focusSeq.current
      onPreviewBefore(null)
      setSelected(thread.id)
      setAsk(null)
      setRepinning(null)
      setForcedDraft(null)
      editor?.clearPick()
      editor?.clearPin()
      const outcome = input.content.reveal(thread)
      const apply = (result: RevealOutcome) => {
        if (focusSeq.current !== seq) return
        setCardThread(result === 'inline' ? null : { id: thread.id, at: result })
      }
      if (outcome && typeof outcome === 'object' && 'then' in outcome) {
        void outcome.then(apply, () => apply(null))
      } else {
        apply(outcome)
      }
    },
    [editor, input.content, onPreviewBefore],
  )

  // Jump directly to a specific thread when clicked from a chat comment-batch card.
  const focusThreadRef = useRef(focusThread)
  useEffect(() => {
    focusThreadRef.current = focusThread
  })
  const jumpToThreadId = useCallback(
    (threadId: string) => {
      const targetThread = (threads ?? []).find((th) => th.id === threadId)
      if (!targetThread) return false
      setTab(targetThread.resolvedAt !== null ? 'resolved' : 'open')
      setViewerState(id, { right: 'comments' })
      focusThreadRef.current(targetThread)
      return true
    },
    [threads, id],
  )
  useEffect(() => {
    if (!threads || threads.length === 0) return
    const pendingId = consumePendingThreadFocus(id)
    if (!pendingId) return
    const frameId = requestAnimationFrame(() => jumpToThreadId(pendingId))
    return () => cancelAnimationFrame(frameId)
  }, [id, threads, jumpToThreadId])
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'focus-artifact-thread' || event.artifactId !== id) return
        if (jumpToThreadId(event.threadId)) consumePendingThreadFocus(id)
      }),
    [id, jumpToThreadId],
  )

  const trailFor = useCallback(
    (currentId: string | null): CommentThread[] => {
      const all = threads ?? []
      if (reviewRound && reviewRound.length > 0) {
        const byId = new Map(all.map((th) => [th.id, th]))
        const roundList = reviewRound
          .map((tid) => byId.get(tid))
          .filter((th): th is CommentThread => !!th && (waitsForUser(th) || th.id === currentId))
        if (roundList.length > 0) return roundList
      }
      return openOrder(all, activeThreadIds)
    },
    [threads, reviewRound, activeThreadIds],
  )

  const stepThread = useCallback(
    (direction: 1 | -1) => {
      const currentId = openThread?.id ?? selected
      const trail = trailFor(currentId)
      if (trail.length === 0) return
      const idx = currentId ? trail.findIndex((th) => th.id === currentId) : -1
      const next =
        idx < 0
          ? direction > 0
            ? trail[0]!
            : trail.at(-1)!
          : trail[(idx + direction + trail.length) % trail.length]!
      focusThread(next)
    },
    [openThread?.id, selected, trailFor, focusThread],
  )

  const startReviewWalk = useCallback(() => {
    const waiting = agentWork.reviewBatch?.threads ?? []
    if (waiting.length === 0) return
    setTab('open')
    captureWalkHome()
    setReviewRound(waiting.map((th) => th.id))
    focusThread(waiting[0]!)
  }, [agentWork.reviewBatch, captureWalkHome, focusThread])

  const finishReviewStep = useCallback(
    (settledThread: CommentThread, outcome: 'resolved' | 'replied') => {
      onPreviewBefore(null)
      editor?.clearPin()
      editor?.clearPick()
      closeCardThread()
      const roundIds =
        reviewRound ??
        (agentWork.reviewBatch?.threads.some((th) => th.id === settledThread.id)
          ? agentWork.reviewBatch.threads.map((th) => th.id)
          : null)
      if (!roundIds || !roundIds.includes(settledThread.id)) return
      const byId = new Map((threads ?? []).map((th) => [th.id, th]))
      const remaining = roundIds
        .filter((tid) => tid !== settledThread.id)
        .map((tid) => byId.get(tid))
        .filter((th): th is CommentThread => !!th && waitsForUser(th))
      if (remaining.length > 0) {
        const at = roundIds.indexOf(settledThread.id)
        const next = remaining.find((th) => roundIds.indexOf(th.id) > at) ?? remaining[0]!
        focusThread(next)
        return
      }
      setReviewRound(null)
      restoreWalkHome()
      if (agentWork.reviewBatch) {
        void host('artifacts.dismissCommentBatch', {
          id,
          batchId: agentWork.reviewBatch.batch.id,
        }).catch(() => {})
      }
      // Never show a completion toast if another top notice (running/paused batch or remaining waits)
      // still occupies the same top-center slot.
      const stillNoticed =
        !!agentWork.runningBatch ||
        !!agentWork.pausedQueue ||
        (threads ?? []).some((th) => th.id !== settledThread.id && waitsForUser(th))
      if (stillNoticed) return
      const nextDrafts =
        (threads ?? []).filter((th) => th.id !== settledThread.id && isPending(th)).length +
        (outcome === 'replied' ? 1 : 0)
      const targetSession =
        targets.sessions.find((s) => s.id === target) ?? targets.sessions[0] ?? null
      const agentLabel = targetSession
        ? agentName(targetSession.agentId, hostOfSession(targetSession))
        : t('ask.agent')
      toast(
        nextDrafts > 0
          ? t('comments.reviewDoneWithDrafts', { count: nextDrafts })
          : t('comments.reviewAllDone'),
        nextDrafts > 0
          ? {
              label: t('comments.handOverTo', { agent: agentLabel }),
              onClick: () => setSendOpen(true),
            }
          : undefined,
        { tone: nextDrafts > 0 ? 'info' : 'success' },
      )
    },
    [
      onPreviewBefore,
      editor,
      closeCardThread,
      reviewRound,
      agentWork.reviewBatch,
      agentWork.runningBatch,
      agentWork.pausedQueue,
      threads,
      focusThread,
      restoreWalkHome,
      id,
      targets.sessions,
      target,
      t,
    ],
  )

  const allLooksGood = useCallback(
    (changedList: readonly CommentThread[]) => {
      if (!canEditComments || changedList.length === 0) return
      onPreviewBefore(null)
      const snapshot = [...changedList]
      void runBatchThreadOp(
        snapshot,
        (thread) =>
          host('artifacts.resolve', { id, threadId: thread.id, resolved: true }).then(
            () => undefined,
          ),
        errorMessage,
      ).then((result) => {
        if (result.succeededIds.length > 0) {
          if (openThread && result.succeededIds.includes(openThread.id)) {
            editor?.clearPin()
            editor?.clearPick()
            closeCardThread()
          }
          setReviewRound(null)
          restoreWalkHome()
          const stillAsks = (agentWork.reviewBatch?.asksThreads.length ?? 0) > 0
          if (agentWork.reviewBatch) {
            const batchChangedIds = new Set(result.succeededIds)
            if (
              !stillAsks ||
              agentWork.reviewBatch.changedThreads.every((th) => batchChangedIds.has(th.id))
            ) {
              if (!stillAsks) {
                void host('artifacts.dismissCommentBatch', {
                  id,
                  batchId: agentWork.reviewBatch.batch.id,
                }).catch(() => {})
              }
            }
          }
          // Skip the toast if a top notice (remaining questions, running or paused batch) stays visible.
          const stillNoticed = stillAsks || !!agentWork.runningBatch || !!agentWork.pausedQueue
          if (!stillNoticed) {
            const undoneIds = [...result.succeededIds]
            toast(
              t('comments.resolvedCount', { count: undoneIds.length }),
              {
                label: t('menu.undo'),
                onClick: () => {
                  void Promise.all(
                    undoneIds.map((tid) =>
                      host('artifacts.resolve', { id, threadId: tid, resolved: false }),
                    ),
                  ).catch(() => {})
                },
              },
              { tone: 'success' },
            )
          }
        }
        if (result.firstError !== null) {
          toast(t('comments.resolveFailed', { error: result.firstError }), undefined, {
            tone: 'warning',
          })
        }
      })
    },
    [
      canEditComments,
      onPreviewBefore,
      id,
      openThread,
      editor,
      closeCardThread,
      restoreWalkHome,
      agentWork.reviewBatch,
      agentWork.runningBatch,
      agentWork.pausedQueue,
      t,
    ],
  )

  const afterThreadsRemoved = (threadIds: readonly string[], onDeleted?: () => void) => {
    if (threadIds.length === 0) return
    const removed = new Set(threadIds)
    if (selected !== null && removed.has(selected)) setSelected(null)
    if (repinning !== null && removed.has(repinning)) setRepinning(null)
    if (cardThread && removed.has(cardThread.id)) closeCardThread()
    if (openThread && removed.has(openThread.id)) {
      editor?.clearPin()
      editor?.clearPick()
      closeCardThread()
    } else if (openThread && editing.pin) {
      // Deleting an earlier thread shifts pin numbers, so anchor the open popover by id.
      setCardThread({ id: openThread.id, at: openThreadAt })
      editor?.clearPin()
    }
    onDeleted?.()
  }

  const requestDelete = (thread: CommentThread, onDeleted?: () => void) => {
    if (!canDeleteComment) return
    if (!hasThreadHistory(thread)) {
      if (deleting) return
      setDeleting(true)
      const body = thread.comments[0]?.body ?? ''
      const anchor = thread.anchor
      host('artifacts.deleteComment', { id, threadId: thread.id })
        .then(
          () => {
            afterThreadsRemoved([thread.id], onDeleted)
            if (body) {
              toast(
                t('comments.deletedOne'),
                {
                  label: t('menu.undo'),
                  onClick: () => {
                    void host('artifacts.comment', { id, anchor, body }).catch(() => {})
                  },
                },
                { tone: 'info' },
              )
            }
          },
          (reason: unknown) =>
            toast(t('comments.deleteFailed', { error: errorMessage(reason) }), undefined, {
              tone: 'warning',
            }),
        )
        .finally(() => setDeleting(false))
      return
    }
    setDeleteTarget({ kind: 'single', artifactId: id, thread, onDeleted })
  }

  const deleteUnsentDrafts = (drafts: readonly CommentThread[]) => {
    if (!canDeleteComment || drafts.length === 0 || deleting) return
    const pureDrafts = drafts.filter((th) => !hasThreadHistory(th))
    if (pureDrafts.length !== drafts.length) {
      setDeleteTarget({ kind: 'batch', artifactId: id, threads: [...drafts] })
      return
    }
    setDeleting(true)
    const saved = pureDrafts.map((th) => ({ anchor: th.anchor, body: th.comments[0]?.body ?? '' }))
    void runBatchThreadOp(
      pureDrafts,
      (thread) => host('artifacts.deleteComment', { id, threadId: thread.id }),
      errorMessage,
    )
      .then((result) => {
        if (result.succeededIds.length > 0) {
          afterThreadsRemoved(result.succeededIds)
          const restore = saved.filter((_, idx) =>
            result.succeededIds.includes(pureDrafts[idx]!.id),
          )
          toast(
            t('comments.deletedMany', { count: result.succeededIds.length }),
            {
              label: t('menu.undo'),
              onClick: () => {
                void Promise.all(
                  restore.map((item) =>
                    item.body
                      ? host('artifacts.comment', { id, anchor: item.anchor, body: item.body })
                      : Promise.resolve(),
                  ),
                ).catch(() => {})
              },
            },
            { tone: 'info' },
          )
        }
        if (result.firstError !== null) {
          toast(t('comments.deleteFailed', { error: result.firstError }), undefined, {
            tone: 'warning',
          })
        }
      })
      .finally(() => setDeleting(false))
  }

  const confirmDelete = () => {
    const target = activeDeleteTarget
    if (!target || deleting) return
    setDeleteTarget(null)
    setDeleting(true)
    if (target.kind === 'single') {
      const { thread, onDeleted } = target
      host('artifacts.deleteComment', { id, threadId: thread.id })
        .then(
          () => afterThreadsRemoved([thread.id], onDeleted),
          (reason: unknown) =>
            toast(t('comments.deleteFailed', { error: errorMessage(reason) }), undefined, {
              tone: 'warning',
            }),
        )
        .finally(() => setDeleting(false))
      return
    }
    const { threads: batch, onDeleted } = target
    runBatchThreadOp(
      batch,
      (thread) => host('artifacts.deleteComment', { id, threadId: thread.id }),
      errorMessage,
    )
      .then((result) => {
        if (result.succeededIds.length > 0) {
          afterThreadsRemoved(result.succeededIds)
          onDeleted?.(result.succeededIds)
        }
        if (result.failedIds.length > 0 && result.firstError !== null) {
          toast(
            result.succeededIds.length > 0
              ? t('comments.deleteBatchPartial', {
                  done: result.succeededIds.length,
                  total: batch.length,
                  error: result.firstError,
                })
              : t('comments.deleteFailed', { error: result.firstError }),
            undefined,
            { tone: 'warning' },
          )
        }
      })
      .finally(() => setDeleting(false))
  }

  const deleteMessage = async (
    thread: CommentThread,
    commentN: number,
    onThreadRemoved?: () => void,
  ): Promise<void> => {
    if (!canDeleteMessage) return
    const updated = await host('artifacts.deleteCommentMessage', {
      id,
      threadId: thread.id,
      commentN,
    })
    if (updated === null) afterThreadsRemoved([thread.id], onThreadRemoved)
  }

  const resolveFromCard = (thread: CommentThread, nextResolved: boolean) => {
    if (!canEditComments) return
    host('artifacts.resolve', { id, threadId: thread.id, resolved: nextResolved })
      .then(() => {
        if (nextResolved && openThread?.id === thread.id) {
          editor?.clearPin()
          editor?.clearPick()
          closeCardThread()
        } else if (!nextResolved) {
          setTab('open')
        }
      })
      .catch((reason: unknown) =>
        toast(t('comments.resolveFailed', { error: errorMessage(reason) }), undefined, {
          tone: 'warning',
        }),
      )
  }

  // Beside a session whose composer shows there is no popover: what is selected rides above it.
  const toComposer = (anchor: CommentAnchor, others: CommentAnchor[] = []): boolean => {
    if (!beside || !composerInSight(beside.panel)) return false
    setAsk(null)
    setPaneSelection({ sessionId: beside.panel, artifactId: id, title, anchor, others })
    emitAppEvent({ kind: 'focus-composer', sessionId: beside.panel })
    return true
  }

  const frameAnchor = (frameId: string): CommentAnchor | null => {
    const page = shown?.canvas?.pages.find((p) => p.id === frameId)
    if (!page || !shown) return null
    return {
      version: shown.version,
      path: page.file ?? ARTIFACT_ENTRY,
      page: { number: page.number, name: page.name },
      offset: null,
      tag: null,
      text: '',
      missing: false,
    }
  }

  /** Ask about canvas frames, from the bar over them. */
  const askFrames = (ids: string[]) => {
    if (ids.length === 0) return
    const anchors = ids.map(frameAnchor).filter((a): a is CommentAnchor => a !== null)
    if (anchors[0] && toComposer(anchors[0], anchors.slice(1))) return
    const boxes = [...(input.root.current?.querySelectorAll('.k-ce-sel') ?? [])].map((el) =>
      el.getBoundingClientRect(),
    )
    const at = unionRects(boxes)
    setAsk({ id: ++popSeq.current, at, subject: { kind: 'frames', ids } })
  }

  /** Ask about the element picked in Edit. */
  const askElement = () => {
    if (!editing.picked || !shown) return
    const anchor = anchorOf(editing.picked, shown)
    if (toComposer(anchor)) return
    const at =
      editor?.getAnchor()?.box ??
      editing.picked.box ??
      (editing.picked.point ? pointBox(editing.picked.point) : null)
    setAsk({
      id: ++popSeq.current,
      at,
      subject: { kind: 'element', anchor, page: editing.picked.page, fromIframe: true },
    })
  }

  /** Ask about the whole artifact, from a sheet's or a deck's dock; a document names its text file. */
  const askWhole = (path: string = ARTIFACT_ENTRY) => {
    if (!shown) return
    const anchor: CommentAnchor = {
      version: shown.version,
      path,
      page: null,
      offset: null,
      tag: null,
      text: '',
      missing: false,
    }
    if (toComposer(anchor)) return
    setAsk({ id: ++popSeq.current, at: null, subject: { kind: 'whole', path } })
  }

  /** Ask about an anchor a kind found itself, such as words selected in a document, beside `at`. */
  const askAnchor = (anchor: CommentAnchor | null, at: Box | null, wholePath?: string) => {
    if (!anchor) return askWhole(wholePath)
    if (toComposer(anchor)) return
    setAsk({ id: ++popSeq.current, at, subject: { kind: 'element', anchor, page: null } })
  }

  /** A saved comment shows in the card, on its tab, picked. */
  const saveComment = async (anchor: CommentAnchor, body: string) => {
    await whenArtifactHostConnected(id)
    const thread = await host('artifacts.comment', { id, anchor, body })
    setViewerState(id, { right: 'comments' })
    setSelected(thread.id)
    setTab('open')
  }

  /** What a document, deck, sheet or diagram opens beside a pin: a draft or a thread. */
  const docDraft = (anchor: CommentAnchor, close: () => void) => (
    <CommentDraft
      artifactId={id}
      anchor={anchor}
      at={null}
      waiting={waiting}
      inline
      onCancel={close}
      onSave={(body) => saveComment(anchor, body)}
      onSaved={close}
    />
  )
  const docThread = (
    thread: CommentThread,
    n: number,
    close: () => void,
    onNewThread?: (() => void) | null,
  ) => (
    <ThreadPop
      key={thread.id}
      artifactId={id}
      thread={thread}
      n={n}
      versions={versions}
      activeThreadIds={activeThreadIds}
      at={null}
      inline
      canResolve={canEditComments}
      canEditMessage={canEditMessage}
      canStep={trailFor(thread.id).length > 1}
      onStep={stepThread}
      previewingBefore={reviewBeforeVersion !== null}
      onPreviewBefore={onPreviewBefore}
      onAfterReview={(outcome) => {
        close()
        finishReviewStep(thread, outcome)
      }}
      onClose={() => {
        close()
        if (reviewRound) {
          setReviewRound(null)
          restoreWalkHome()
        }
      }}
      onRepin={null}
      onReopened={() => setTab('open')}
      onDelete={canDeleteComment ? () => requestDelete(thread, close) : null}
      onDeleteMessage={
        canDeleteMessage ? (commentN) => deleteMessage(thread, commentN, close) : null
      }
      onNewThread={
        latest && input.editable === 'yes' && thread.resolvedAt === null && !thread.anchor.missing
          ? (onNewThread ?? null)
          : null
      }
    />
  )

  /** Comment on the element picked in Edit: in Comment the pick opens a draft where it is. */
  const commentElement = () => setViewerState(id, { mode: 'comment', right: 'comments' })

  const askChips: AskChip[] =
    ask?.subject.kind === 'frames'
      ? ask.subject.ids.map((frameId) => ({
          key: frameId,
          label: shown?.canvas?.pages.find((p) => p.id === frameId)?.name ?? frameId,
        }))
      : ask?.subject.kind === 'element'
        ? [anchorChip(ask.subject.anchor)]
        : [{ key: 'whole', label: title }]

  const askMessage = (): AskMessage => {
    const subject = ask!.subject
    const version = shown?.version ?? head ?? 1
    if (subject.kind === 'frames' && input.doc) {
      const first = input.doc.pages.find((p) => p.id === subject.ids[0])
      const layout = docLayout(input.doc, first?.canvas ?? input.doc.canvases[0]!.id)
      return (words) =>
        frameHandOff({ artifact: { id, title, version }, layout, ids: subject.ids, ask: words })
    }
    const anchor = subject.kind === 'element' ? subject.anchor : null
    const page =
      subject.kind === 'element' && subject.page !== null
        ? (shown?.canvas?.pages[subject.page] ?? null)
        : null
    const rect = input.area.current?.getBoundingClientRect()
    return anchorMessage(
      {
        artifactId: id,
        title,
        anchor: anchor ?? {
          version,
          path: subject.kind === 'whole' ? subject.path : ARTIFACT_ENTRY,
          page: null,
          offset: null,
          tag: null,
          text: '',
          missing: false,
        },
      },
      async () => {
        // A document and a deck are drawn by their own viewer, which a picture does not show.
        if (summary?.type) return null
        const box = anchor && editor ? await editor.locatePicked() : null
        return elementPicture({
          artifactId: id,
          version,
          file: page?.file ?? null,
          width: page?.width ?? rect?.width ?? 1280,
          height: page?.height ?? rect?.height ?? 800,
          box,
        })
      },
    )
  }

  const openSession = (sessionId: string) => {
    const session = useSessionsStore.getState().byId[sessionId]
    if (session) openSessionWithArtifact(session.id, session.projectPath, id)
    // Its panel, maximized, covers the session.
    if (sessionId === beside?.panel) useViewStore.setState({ sidePaneMaximized: false })
    setAsk(null)
    if (marqueeGroup) editor?.clearPick()
  }

  const attachSession =
    target !== NEW_SESSION ? (targets.sessions.find((s) => s.id === target) ?? null) : null

  const attachAnchorsToComposer = (anchors: CommentAnchor[], draftText: string) => {
    if (!attachSession || anchors.length === 0) return
    setPaneSelection({
      sessionId: attachSession.id,
      artifactId: id,
      title,
      anchor: anchors[0]!,
      others: anchors.slice(1),
    })
    if (draftText.trim()) {
      const existing = readDraft(attachSession.id)
      writeDraft(attachSession.id, existing.trim() ? `${existing}\n\n${draftText}` : draftText)
      flushDraft(attachSession.id)
      emitAppEvent({ kind: 'draft-written', draft: attachSession.id })
    }
    setAsk(null)
    openSessionWithArtifact(attachSession.id, attachSession.projectPath, id)
    requestAnimationFrame(() =>
      emitAppEvent({ kind: 'focus-composer', sessionId: attachSession.id }),
    )
  }

  const marqueeMessage = (): AskMessage => {
    const group = marqueeGroup!
    const version = shown?.version ?? head ?? 1
    const page = group.page !== null ? (shown?.canvas?.pages[group.page] ?? null) : null
    const rect = input.area.current?.getBoundingClientRect()
    return anchorMessage(
      {
        artifactId: id,
        title,
        anchor: marqueeAnchors[0]!,
        others: marqueeAnchors.slice(1),
      },
      async () => {
        if (summary?.type) return null
        const boxes = editor ? await editor.locatePickedGroup() : []
        return elementPicture({
          artifactId: id,
          version,
          file: page?.file ?? null,
          width: page?.width ?? rect?.width ?? 1280,
          height: page?.height ?? rect?.height ?? 800,
          boxes,
        })
      },
    )
  }

  // Who holds the picked element: an agent whose running turn wrote its frame or the artifact.
  const heldBy = useHeldBy(input, editing)
  const askLabel = t('edit.askAbout', {
    agent: targets.sessions[0] ? agentName(targets.sessions[0].agentId) : t('ask.agent'),
  })

  // The right card for the tools that have one.
  let right: RightContent | null = null
  const close = () => {
    closeCardThread()
    setForcedDraft(null)
    onPreviewBefore(null)
    editor?.clearPin()
    editor?.clearPick()
    setViewerState(id, (s) =>
      s.right === 'history' ? { right: null, ...returnToLatestVersion() } : { right: null },
    )
  }
  const propsShown =
    input.mode === 'edit' &&
    editing.mode === 'select' &&
    !!editing.picked &&
    !editing.pickedGroup &&
    !!editor &&
    !!head
  if (propsShown && editor && shown && editing.picked) {
    right = {
      key: `props:${editing.picked.page}:${editing.picked.selection.path}:${editing.picked.selection.src}`,
      body: (
        <EditPanel
          id={id}
          version={shown.version}
          frameVersion={shown.loadFrom.get(editing.picked.selection.path) ?? shown.version}
          editable={input.editable}
          picked={editing.picked}
          editor={editor}
          heldBy={heldBy}
          askLabel={askLabel}
          onAsk={askElement}
          onComment={commentElement}
          onOpenSession={openSession}
          onFollow={input.onFollowSession}
        />
      ),
      onClose: () => editor.clearPick(),
    }
  } else if (input.right === 'history') {
    right = {
      key: 'history',
      body: (
        <HistoryCard
          id={id}
          versions={versions}
          batches={batches}
          error={input.versionsError}
          shown={input.picked}
          head={head}
          walk={input.walk}
          onStep={input.onStep}
        />
      ),
      onClose: close,
    }
  } else if (input.right === 'comments' && artifactInfo) {
    right = {
      key: 'comments',
      body: (
        <CommentsCard
          artifact={artifactInfo}
          threads={threads}
          error={input.commentsError}
          versions={versions}
          targets={targets}
          target={target}
          activeThreadIds={activeThreadIds}
          workingAgentName={agentWork.runningBatch?.agentName ?? null}
          heldIds={heldIds}
          selected={openThread?.id ?? selected}
          tab={tab}
          onTab={setTab}
          pageFiles={
            input.doc
              ? new Set(
                  input.doc.pages
                    .filter((p) => p.canvas === (input.page ?? input.doc!.canvases[0]?.id))
                    .map((p) => p.file),
                )
              : null
          }
          onFocus={focusThread}
          onHoverThread={(tid) => {
            setHoveredThreadId(tid)
            input.onHoverThread?.(tid)
          }}
          canResolve={canEditComments}
          onResolve={resolveFromCard}
          onAllLooksGood={canEditComments ? allLooksGood : null}
          onDelete={canDeleteComment ? (thread) => requestDelete(thread) : null}
          onDeleteUnsent={canDeleteComment ? deleteUnsentDrafts : null}
          onEnterCommentMode={
            input.mode !== 'comment' && input.editable === 'yes' ? input.onEnterCommentMode : null
          }
          emptyText={
            input.mode === 'comment'
              ? t(input.doc ? 'comments.emptyTextOn' : 'comments.emptyTextPageOn')
              : t(input.doc ? 'comments.emptyText' : 'comments.emptyTextPage')
          }
        />
      ),
      onClose: close,
    }
  }

  // The popovers over the content.
  let popover: React.ReactNode = null
  if (ask && artifactInfo) {
    popover = (
      <AskPop
        key={`ask:${ask.id}`}
        at={ask.at}
        liveAnchor={liveAnchor}
        onReturnToAnchor={liveAnchor ? returnToAnchor : null}
        chips={askChips}
        onRemoveChip={
          ask.subject.kind === 'frames'
            ? (key) =>
                setAsk((was) =>
                  was && was.subject.kind === 'frames'
                    ? {
                        ...was,
                        subject: { kind: 'frames', ids: was.subject.ids.filter((x) => x !== key) },
                      }
                    : was,
                )
            : null
        }
        targets={targets}
        target={target}
        onTarget={setPicked}
        project={project}
        message={askMessage()}
        onOpenSession={openSession}
        onClose={() => setAsk(null)}
      />
    )
  } else if (marqueeGroup && marqueeAnchors.length > 0 && artifactInfo) {
    const marqueeChips = marqueeAnchors.map((anchor, index) => anchorChip(anchor, index))
    const multi = marqueeAnchors.length > 1
    popover = (
      <AskPop
        key={`marquee:${marqueeGroup.id}`}
        at={marqueeGroup.box}
        liveAnchor={liveAnchor}
        onReturnToAnchor={liveAnchor ? returnToAnchor : null}
        offscreenNote={multi ? t('ask.selectionOffscreen') : undefined}
        backLabel={multi ? t('ask.backToSelection') : undefined}
        selectionCount={marqueeAnchors.length}
        chips={marqueeChips}
        onRemoveChip={(key) => {
          const index = marqueeChips.findIndex((chip) => chip.key === key)
          if (index >= 0) editor?.removeFromPickedGroup(index)
        }}
        onAttachToComposer={
          // The composer that shows what is attached is in another window than the tab's own.
          attachSession && !ownTab()
            ? (draftText) => attachAnchorsToComposer(marqueeAnchors, draftText)
            : null
        }
        targets={targets}
        target={target}
        onTarget={setPicked}
        project={project}
        message={marqueeMessage()}
        onOpenSession={openSession}
        onClose={() => editor?.clearPick()}
      />
    )
  } else if (activeForcedDraft && shown && latest) {
    popover = (
      <CommentDraft
        key={`new:${activeForcedDraft.id}`}
        artifactId={id}
        anchor={activeForcedDraft.anchor}
        at={activeForcedDraft.at}
        liveAnchor={liveAnchor}
        onReturnToAnchor={liveAnchor ? returnToAnchor : null}
        waiting={waiting}
        onCancel={() => setForcedDraft(null)}
        onSave={(body) => saveComment(activeForcedDraft.anchor, body)}
        onSaved={() => setForcedDraft(null)}
      />
    )
  } else if (openThread) {
    const canStartNewHere =
      latest &&
      input.editable === 'yes' &&
      openThread.resolvedAt === null &&
      !openThread.anchor.missing
    popover = (
      <ThreadPop
        key={openThread.id}
        artifactId={id}
        thread={openThread}
        n={openThreadNumber}
        versions={versions}
        activeThreadIds={activeThreadIds}
        at={openThreadAt}
        liveAnchor={liveAnchor}
        onReturnToAnchor={liveAnchor ? returnToAnchor : null}
        canResolve={canEditComments}
        canEditMessage={canEditMessage}
        canStep={trailFor(openThread.id).length > 1}
        onStep={stepThread}
        previewingBefore={reviewBeforeVersion !== null}
        onPreviewBefore={onPreviewBefore}
        onAfterReview={(outcome) => finishReviewStep(openThread, outcome)}
        onClose={() => {
          onPreviewBefore(null)
          editor?.clearPin()
          editor?.clearPick()
          closeCardThread()
          if (reviewRound) {
            setReviewRound(null)
            restoreWalkHome()
          }
        }}
        onReopened={() => setTab('open')}
        onDelete={canDeleteComment ? () => requestDelete(openThread) : null}
        onDeleteMessage={
          canDeleteMessage ? (commentN) => deleteMessage(openThread, commentN) : null
        }
        onNewThread={
          canStartNewHere && shown
            ? () => {
                const anchor = draftAnchor ?? {
                  ...openThread.anchor,
                  version: shown.version,
                  missing: false,
                }
                const at = editor?.getAnchor()?.box ?? openThreadAt
                const page = openThreadPage
                editor?.clearPin()
                editor?.clearPick()
                closeCardThread()
                setForcedDraft({ id: ++popSeq.current, artifactId: id, anchor, page, at })
              }
            : null
        }
        onRepin={
          canRepin && editor && !summary?.type && openThread.anchor.missing
            ? () => {
                setRepinning(openThread.id)
                closeCardThread()
                editor.clearPin()
                editor.clearPick()
                if (input.mode !== 'comment') {
                  setViewerState(id, { mode: 'comment', right: 'comments' })
                }
                toast(t('comments.repinHint'), undefined, { tone: 'info' })
              }
            : null
        }
      />
    )
  } else if (draftPick && draftAnchor && !repinning && editor && shown && latest) {
    popover = (
      <CommentDraft
        key={`${draftPick.page}:${draftPick.selection.src}:${draftPick.point?.x},${draftPick.point?.y}`}
        artifactId={id}
        anchor={draftAnchor}
        at={draftPick.box ?? (draftPick.point ? pointBox(draftPick.point) : null)}
        liveAnchor={liveAnchor}
        onReturnToAnchor={liveAnchor ? returnToAnchor : null}
        waiting={waiting}
        onCancel={() => {
          setHoldDraftPick(null)
          editor.clearPick()
        }}
        onSave={async (body) => {
          setHoldDraftPick(draftPick)
          await saveComment(draftAnchor, body)
        }}
        onSaved={() => {
          setHoldDraftPick(null)
          if (editor.get().picked === draftPick) editor.clearPick()
        }}
      />
    )
  }

  const sendControl = (
    <CommentSendControl
      artifact={artifactInfo}
      threads={threads}
      mode={input.mode}
      targets={targets}
      target={target}
      onTarget={setPicked}
      heldIds={heldIds}
      onToggleHold={(tid) =>
        setHeldIds((prev) => {
          const next = new Set(prev)
          if (next.has(tid)) next.delete(tid)
          else next.add(tid)
          return next
        })
      }
      onSetHoldAll={(hold, ids) => setHeldIds(hold ? new Set(ids) : new Set())}
      open={sendOpen}
      onOpenChange={setSendOpen}
      onHoverThread={(tid) => {
        setHoveredThreadId(tid)
        input.onHoverThread?.(tid)
      }}
      onOpenSession={openSession}
    />
  )

  const commentSurface = useMemo<CommentSurfaceValue>(
    () => ({
      activeThreadIds,
      activeThreadAgents,
      heldIds,
      showResolved,
      sendOpen,
      canRepin,
      repin: repinThread,
      warnNowhereToPin,
      hoveredThreadId,
      onHoverThread: (tid) => {
        setHoveredThreadId(tid)
        onExternalHoverThread?.(tid)
      },
      threads,
      activeThreadId: openThread?.id ?? selected,
      draftAnchor: activeForcedDraft?.anchor ?? draftAnchor,
      pinsVisible: latest && commentsOpen,
      focusThread,
      openDraft,
      registerCanvasReveal,
      registerWalkHome,
      cancelWalkHome,
    }),
    [
      activeThreadIds,
      activeThreadAgents,
      heldIds,
      showResolved,
      sendOpen,
      canRepin,
      repinThread,
      warnNowhereToPin,
      hoveredThreadId,
      onExternalHoverThread,
      threads,
      openThread?.id,
      selected,
      activeForcedDraft?.anchor,
      draftAnchor,
      latest,
      commentsOpen,
      focusThread,
      openDraft,
      registerCanvasReveal,
      registerWalkHome,
      cancelWalkHome,
    ],
  )

  const overlay: React.ReactNode =
    popover || activeDeleteTarget || (iframePeek && !sendOpen) ? (
      <>
        {popover}
        {iframePeek &&
          !popover &&
          !sendOpen &&
          createPortal(
            <div className="k-cpeek" style={{ left: iframePeek.left, top: iframePeek.top }}>
              <span className="k-cpeek__where">{anchorLabel(iframePeek.thread.anchor)}</span>
              {iframePeek.thread.comments[0] && (
                <span className="k-cpeek__text">{iframePeek.thread.comments[0].body}</span>
              )}
              {iframePeek.thread.comments.length > 1 && (
                <span className="k-cpeek__reply">{iframePeek.thread.comments.at(-1)?.body}</span>
              )}
            </div>,
            document.body,
          )}
        <DeleteCommentDialog
          thread={activeDeleteTarget?.kind === 'single' ? activeDeleteTarget.thread : null}
          threads={activeDeleteTarget?.kind === 'batch' ? activeDeleteTarget.threads : null}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={confirmDelete}
        />
      </>
    ) : null

  /** Esc closes a popover first before closing the card. */
  const escape = (): boolean => {
    if (activeDeleteTarget) return true
    if (sendOpen) {
      setSendOpen(false)
      return true
    }
    if (ask) {
      setAsk(null)
      return true
    }
    if (repinning) {
      setRepinning(null)
      return true
    }
    if (activeForcedDraft) {
      setForcedDraft(null)
      return true
    }
    if (activeCardThread) {
      closeCardThread()
      setSelected(null)
      onPreviewBefore(null)
      if (reviewRound) {
        setReviewRound(null)
        restoreWalkHome()
      }
      return true
    }
    if (reviewBeforeVersion !== null) {
      onPreviewBefore(null)
      return true
    }
    if (selected !== null) setSelected(null)
    return false
  }

  return {
    right,
    overlay,
    sendControl,
    commentSurface,
    commentTab: tab,
    heldIds,
    openSendPopover: () => setSendOpen(true),
    startReviewWalk,
    allLooksGood,
    stepThread,
    focusThread,
    hasOpenPopover: !!popover || sendOpen,
    askFrames,
    askWhole,
    askAnchor,
    docDraft,
    docThread,
    leftComment,
    escape,
  }
}

/** Builds a LiveAnchor tracking a canvas overview droplet pin as the camera moves. */
function createCanvasPinAnchor(
  areaRef: React.RefObject<HTMLDivElement | null>,
  threadId: string,
  controls: CanvasControls,
): LiveAnchor {
  return {
    get: () => {
      const rootEl = areaRef.current
      const pinEl = rootEl?.querySelector<HTMLElement>(`[data-pin="${CSS.escape(threadId)}"]`)
      if (!pinEl) return null
      const r = pinEl.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return null
      const areaRect = rootEl?.getBoundingClientRect()
      return {
        box: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
        clip: areaRect
          ? {
              left: areaRect.left,
              top: areaRect.top,
              right: areaRect.right,
              bottom: areaRect.bottom,
            }
          : null,
      }
    },
    // The camera tells its listeners before React has moved the pin, so the pin is measured on the
    // next frame. Measured at once, the popover would stay where the pin was one step earlier.
    subscribe: (listener) => {
      let raf = 0
      const stop = controls.subscribe(() => {
        cancelAnimationFrame(raf)
        raf = requestAnimationFrame(listener)
      })
      return () => {
        cancelAnimationFrame(raf)
        stop()
      }
    },
  }
}

/** Builds a LiveAnchor backed by an iframe element, anchoring thread popovers to its pin corner. */
function createEditorLiveAnchor(editor: ArtifactEditor, pinCorner: boolean): LiveAnchor {
  return {
    get: () => {
      const raw = editor.getAnchor()
      if (!raw?.box || !pinCorner) return raw
      const { box, clip } = raw
      const maxRight = clip ? clip.right - 22 : box.right
      const pinLeft = Math.min(maxRight, Math.max(clip ? clip.left + 2 : 0, box.right - 3))
      const pinTop = Math.max(clip ? clip.top + 2 : 0, box.top - 20)
      return {
        box: { left: pinLeft, top: pinTop, right: pinLeft + 22, bottom: pinTop + 22 },
        clip,
      }
    },
    subscribe: (listener) => editor.subscribeAnchor(listener),
    onHostLayout: () => editor.recomputeAnchor(),
  }
}

/** The agent whose running turn wrote what the picked element is in, which it holds until then. */
function useHeldBy(input: ToolsInput, editing: EditorState): HeldBy | null {
  const sessions = input.presence?.sessions ?? []
  const pick = editing.picked
  const type = input.summary?.type ?? null
  let piece: HeldBy['piece'] = 'page'
  const holder = pick
    ? sessions.find((s) => {
        const livePlace = s.writing?.live ? s.writing.place : null
        if (livePlace?.kind === 'frame' && s.writing?.path === pick.selection.path) {
          piece = 'frame'
          return true
        }
        if (livePlace?.kind === 'file' && livePlace.path === pick.selection.path) {
          piece = 'page'
          return true
        }
        return (s.held ?? []).some((held) => {
          if (held.kind === 'whole') return true
          if (held.kind === 'frame' && held.file === pick.selection.path) {
            piece = 'frame'
            return true
          }
          // A section or a slide: the document's or the deck's viewer knows which; the card
          // holds every element of a typed artifact while its turn writes any of it.
          if ((held.kind === 'section' || held.kind === 'slide') && !!type) {
            piece = held.kind
            return true
          }
          return false
        })
      })
    : undefined
  const session = useSessionsStore((s) => (holder ? (s.byId[holder.sessionId] ?? null) : null))
  if (!holder) return null
  return {
    sessionId: holder.sessionId,
    piece,
    agent: session
      ? {
          name: agentName(session.agentId, hostOfSession(session)),
          id: session.agentId,
          hostId: hostOfSession(session),
        }
      : null,
  }
}

/**
 * How a canvas brings an anchor into view: an element opens its frame at reading size and scrolls
 * to it; a frame's own comment frames the frame on its page.
 */
export function canvasContent(input: {
  id: string
  doc: CanvasDoc | null
  shown: ShownVersion | null
  panel: string
  editor: ArtifactEditor | null
  focusLegacy: (index: number) => void
  revealCanvasThread?: (thread: CommentThread) => Promise<Box | null>
}): ToolContent {
  return {
    reveal: (thread) => {
      const { anchor } = thread
      const { doc, shown } = input
      if (doc && shown) {
        const page = doc.pages.find((p) => p.file === anchor.path)
        if (!page) return null
        // Keep the canvas in overview mode (never open a frame during review walk or list click);
        // switch page if needed and let CanvasCommentPins pan/zoom cleanly when not already legible.
        const current = viewerStateOf(input.id)
        if (current.page !== page.canvas || current.opened !== null) {
          setViewerState(input.id, { page: page.canvas, opened: null })
        }
        if (input.revealCanvasThread) return input.revealCanvasThread(thread)
        const pinEl = document.querySelector<HTMLElement>(`[data-pin="${CSS.escape(thread.id)}"]`)
        if (pinEl) {
          const r = pinEl.getBoundingClientRect()
          if (r.width > 0 && r.height > 0) {
            return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
          }
        }
        return null
      }
      const number = anchor.page?.number
      const index = shown?.canvas?.pages.findIndex((p) => p.number === number) ?? -1
      if (index >= 0) {
        input.focusLegacy(index)
        if (anchor.offset !== null && !anchor.missing && input.editor) {
          return input.editor.revealPin(index, anchor.offset)
        }
        return null
      }
      if (anchor.offset !== null && !anchor.missing && input.editor) {
        return input.editor.revealPin(null, anchor.offset)
      }
      return null
    },
  }
}
