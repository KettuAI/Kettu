import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { CanvasDoc } from '@shared/canvas-doc'
import type { CommentThread } from '@shared/artifact-comments'
import { DOCUMENT_ENTRY } from '@shared/artifact-document-anchors'
import type { DocWriting } from '@shared/artifact-runtime/document-sheet'
import { isWebPageFile } from '@shared/artifact-files'
import { shouldShowViewerBackButton } from '@shared/artifact-switcher'
import { nodeName } from '@shared/diagram/drawing'
import { backTo, canShow } from '@renderer/app/history'
import { hostOfBotKey } from '@renderer/lib/host'
import { ownTab } from '@renderer/lib/window-role'
import { setDeckSlide } from '@renderer/stores/artifact-deck'
import { setViewerState } from '@renderer/stores/artifact-viewer'
import { useBotsStore } from '@renderer/stores/bots'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { taskGone } from '@renderer/stores/task-absence'
import { useTasksStore } from '@renderer/stores/tasks'
import { closeArtifact, openArtifacts, useViewStore } from '@renderer/stores/view'
import type { AgentSight, FollowControl } from './agent-follow-model'
import { normalizeWebPageFile } from './change-walk'
import { invokeCanvasRevealHandler } from './comment-stash'
import type { DocOutline } from './document-sheet'
import type { ArtifactEditor } from './editor'
import type { PresentClient, ViewerPresence } from './presence-faces-model'
import { showHeldLockToast } from './held-lock'
import type { RunningCommentBatch } from './use-agent-work'
import type { Presence } from './use-artifact'
import type { DeckOutline } from './use-deck'
import type { ReadDiagram } from './use-diagram'
import {
  usePresentAgents,
  useVisitors,
  useWriter,
  useWriters,
  type PresentAgent,
  type Writer,
} from './use-present-agents'

/** Stops follow on user wheel or drag (>4px) anywhere on the viewer stage; plain clicks never stop. */
export function useStageFollowStop(
  areaRef: RefObject<HTMLDivElement | null>,
  followingNow: string | null,
  stopFollow: () => void,
): void {
  useEffect(() => {
    const el = areaRef.current
    if (!el || followingNow === null) return
    const ignored = (target: EventTarget | null) =>
      target instanceof Element &&
      Boolean(
        target.closest(
          '.k-cpin, [data-over], .avs-pill, .avs-dock, .avs-card, .k-vt-pop, .k-csend-pop',
        ),
      )
    const onWheel = (event: WheelEvent) => {
      if (ignored(event.target)) return
      stopFollow()
    }
    let drag: { id: number; x: number; y: number } | null = null
    const onDown = (event: PointerEvent) => {
      if (event.button !== 0 || ignored(event.target)) return
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY }
    }
    const onMove = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= 4) return
      drag = null
      stopFollow()
    }
    const onEnd = (event: PointerEvent) => {
      if (drag && event.pointerId === drag.id) drag = null
    }
    el.addEventListener('wheel', onWheel, { capture: true, passive: true })
    el.addEventListener('pointerdown', onDown, { capture: true, passive: true })
    window.addEventListener('pointermove', onMove, { capture: true, passive: true })
    window.addEventListener('pointerup', onEnd, { capture: true, passive: true })
    window.addEventListener('pointercancel', onEnd, { capture: true, passive: true })
    return () => {
      el.removeEventListener('wheel', onWheel, true)
      el.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onEnd, true)
      window.removeEventListener('pointercancel', onEnd, true)
    }
  }, [areaRef, followingNow, stopFollow])
}

/** Back button visibility, label, and click handler for the main-area artifact viewer. */
export function useViewerBackButton(where: 'main' | 'panel'): {
  showBackButton: boolean
  mainBackLabel: string
  handleMainBack: () => void
} {
  const { t } = useTranslation('artifacts')
  const showBackButton = !ownTab() && shouldShowViewerBackButton(where)
  const mainBack = useViewStore((s) =>
    where === 'main' && s.main.kind === 'artifact' ? s.main.back : null,
  )
  const backSessionOk = useSessionsStore((s) => {
    if (!showBackButton || !mainBack) return true
    if (mainBack.kind !== 'session' && (mainBack.kind !== 'new' || !mainBack.parentId)) return true
    const targetId = mainBack.kind === 'session' ? mainBack.sessionId : mainBack.parentId!
    for (let cur = s.byId[targetId]; cur; cur = s.byId[cur.parentId ?? '']) {
      if (cur.archivedAt) return false
      if (!cur.parentId) return true
    }
    return false
  })
  const backBotOk = useBotsStore((s) => {
    if (!showBackButton || !mainBack) return true
    if (mainBack.kind !== 'bot' && mainBack.kind !== 'bot-edit') return true
    const botId = mainBack.botId
    if (botId === null) return true
    if (botId in s.byId) return true
    const home = hostOfBotKey(botId)
    return home === null ? !s.loaded : !(home in s.loadedHosts)
  })
  const backRoutineOk = useRoutinesStore(
    (s) =>
      !showBackButton ||
      mainBack?.kind !== 'routine' ||
      mainBack.routineId === null ||
      !s.loaded ||
      mainBack.routineId in s.byId,
  )
  const backTaskOk = useTasksStore((s) => {
    if (!showBackButton || mainBack?.kind !== 'task') return true
    const task = s.summaries[mainBack.taskId]
    return task ? !task.archivedAt : !taskGone(mainBack.taskId)
  })
  const canReturnBack =
    showBackButton &&
    mainBack !== null &&
    mainBack.kind !== 'launch' &&
    backSessionOk &&
    backBotOk &&
    backRoutineOk &&
    backTaskOk &&
    canShow(mainBack)
  const mainBackLabel = (() => {
    if (!canReturnBack || !mainBack) return t('page.backToArtifacts')
    switch (mainBack.kind) {
      case 'session':
      case 'new':
      case 'bot':
        return t('page.backToChat')
      case 'artifacts':
        return mainBack.deleted ? t('page.backToRecentlyDeleted') : t('page.backToArtifacts')
      case 'overview':
        return t('page.backToOverview')
      default:
        return t('page.backToPrevious')
    }
  })()
  const handleMainBack = useCallback(() => {
    if (ownTab()) return window.kettu.app.closeWindow()
    const current = useViewStore.getState().main
    const back = current.kind === 'artifact' ? current.back : null
    if (back && back.kind !== 'launch' && canShow(back)) {
      backTo(back, closeArtifact)
    } else {
      openArtifacts({ reset: true })
    }
  }, [])
  return { showBackButton, mainBackLabel, handleMainBack }
}

/** Manages who-is-here presence, explicit user follow, reading/thread reveal, and device jumps. */
export function useViewerFollow({
  id,
  presence,
  deleted,
  runningBatch,
  latest,
  showing,
  threads,
  docShown,
  doc,
  docOutline,
  deck,
  diagram,
  isDocument,
  isBook,
  isDiagram,
  isDeck,
  webPage,
  currentPage,
  editor,
}: {
  id: string
  presence: Presence | null
  deleted: boolean
  runningBatch: RunningCommentBatch | null
  latest: boolean
  showing: boolean
  threads: readonly CommentThread[] | null
  docShown: boolean
  doc: CanvasDoc | null
  docOutline: DocOutline | null
  deck: DeckOutline | null | undefined
  diagram: ReadDiagram | null | undefined
  isDocument: boolean
  isBook: boolean
  isDiagram: boolean
  isDeck: boolean
  webPage: boolean
  currentPage: string | null
  editor: ArtifactEditor | null
}) {
  const { t } = useTranslation('artifacts')
  const [following, setFollowing] = useState<{ artifactId: string; sessionId: string } | null>(null)
  const agents = usePresentAgents(presence, deleted, runningBatch)
  const writers = useWriters(presence, deleted, runningBatch)
  const writer = useWriter(presence, deleted, runningBatch)
  const visitors = useVisitors(id)
  const followingRequested = following?.artifactId === id ? following.sessionId : null
  const followedAgent =
    followingRequested && latest
      ? (agents.find((a) => a.sessionId === followingRequested) ?? null)
      : null
  // Reconcile during render so leaving, turn end, or artifact switch clears follow permanently
  // and a later turn never resumes automatically.
  if (following && (following.artifactId !== id || !followedAgent)) {
    setFollowing(null)
  }
  const followingNow = followedAgent?.sessionId ?? null
  const stopFollow = useCallback(() => setFollowing(null), [])
  const [follows, setFollows] = useState(0)
  const followSession = useCallback(
    (sessionId: string | null) => {
      if (!sessionId) {
        setFollowing(null)
        return
      }
      setFollowing({ artifactId: id, sessionId })
      setFollows((n) => n + 1)
    },
    [id],
  )

  // Following only starts when the user presses a face, follow button, or follow chip.
  const followTarget = followedAgent?.writing ? followedAgent : writer?.writing ? writer : null
  const writing = followTarget?.writing ?? null
  const followingTarget = !!followTarget && followingNow === followTarget.sessionId
  const [agentSight, setAgentSight] = useState<{ sight: AgentSight; label: string | null }>({
    sight: null,
    label: null,
  })
  const onAgentSight = useCallback((sight: AgentSight, label: string | null) => {
    setAgentSight((was) => (was.sight === sight && was.label === label ? was : { sight, label }))
  }, [])
  const placeKey = writing ? JSON.stringify([writing.call, writing.place, writing.path]) : null
  const reveal = followingTarget && placeKey ? `${follows}:${placeKey}` : ''
  const followControl = useMemo<FollowControl>(
    () => ({ following: followingNow !== null, stop: stopFollow }),
    [followingNow, stopFollow],
  )

  // One-shot jump target on canvas (from pressing a device face or following a reading agent).
  const [jumpAsk, setJumpAsk] = useState<{
    pageId: string
    seq: number
    open: boolean
    flash: boolean
  } | null>(null)
  const clearJumpAsk = useCallback((seq: number) => {
    setJumpAsk((was) => (was?.seq === seq ? null : was))
  }, [])

  // Reveal the active comment thread when following a comment-batch agent without opening it,
  // altering mode, or opening any canvas frame.
  const followedThread = useMemo(() => {
    if (!followedAgent?.activeThreadId || !threads) return null
    return threads.find((th) => th.id === followedAgent.activeThreadId) ?? null
  }, [followedAgent, threads])
  const followedThreadKey = followedThread ? `${follows}:${followedThread.id}` : null
  const lastFollowedThreadKey = useRef<string | null>(null)
  useEffect(() => {
    if (
      !followedThread ||
      !followedThreadKey ||
      lastFollowedThreadKey.current === followedThreadKey
    ) {
      return
    }
    lastFollowedThreadKey.current = followedThreadKey
    if (docShown && doc) {
      const targetFrame = doc.pages.find((p) => p.file === followedThread.anchor.path)
      if (targetFrame && targetFrame.canvas !== currentPage) {
        setViewerState(id, { page: targetFrame.canvas, selection: [], opened: null })
      }
      void invokeCanvasRevealHandler(id, followedThread)
    } else if (isDeck && followedThread.anchor.page?.number) {
      setDeckSlide(id, followedThread.anchor.page.number)
    } else if (webPage && isWebPageFile(followedThread.anchor.path)) {
      setViewerState(id, { file: normalizeWebPageFile(followedThread.anchor.path) })
      if (followedThread.anchor.offset !== null && editor) {
        void editor.revealPin(null, followedThread.anchor.offset)
      }
    }
  }, [followedThread, followedThreadKey, docShown, doc, currentPage, id, isDeck, webPage, editor])

  // Turn canvas page (and reveal frame when no live reveal runs) whenever following an agent whose
  // writing, held piece, or reading focus is on another canvas page or frame.
  const followCanvasTarget = useMemo(() => {
    if (!followedAgent || !docShown || !doc || followedThread) return null
    const wPlace = followedAgent.writing?.place
    if (wPlace?.kind === 'frame') {
      const hit = doc.pages.find((p) => p.id === wPlace.id)
      if (hit) return { canvas: hit.canvas, frameId: hit.id, key: `w:${hit.id}` }
    }
    if (wPlace?.kind === 'file' && followedAgent.writing?.path) {
      const hit = doc.pages.find((p) => p.file === followedAgent.writing!.path)
      if (hit) return { canvas: hit.canvas, frameId: hit.id, key: `wf:${hit.id}` }
    }
    const heldFrame = followedAgent.held?.find((h) => h.kind === 'frame')
    if (heldFrame && heldFrame.kind === 'frame') {
      const hit = doc.pages.find((p) => p.id === heldFrame.id)
      if (hit) return { canvas: hit.canvas, frameId: hit.id, key: `h:${hit.id}` }
    }
    const focus = followedAgent.focus
    if (focus) {
      const hit = doc.pages.find((p) => (focus.page ? p.id === focus.page : p.file === focus.path))
      if (hit) return { canvas: hit.canvas, frameId: hit.id, key: `f:${hit.id}` }
      if (focus.page && doc.canvases.some((c) => c.id === focus.page)) {
        return { canvas: focus.page, frameId: null, key: `fc:${focus.page}` }
      }
    }
    return null
  }, [followedAgent, docShown, doc, followedThread])
  const followCanvasKey = followCanvasTarget
    ? `${follows}:${followedAgent?.sessionId}:${followCanvasTarget.key}`
    : null
  const [seenCanvasFollowKey, setSeenCanvasFollowKey] = useState<string | null>(null)
  const [readingAskSeq, setReadingAskSeq] = useState(0)
  if (followCanvasTarget && followCanvasKey && seenCanvasFollowKey !== followCanvasKey) {
    setSeenCanvasFollowKey(followCanvasKey)
    if (
      followCanvasTarget.frameId &&
      (!followingTarget || followCanvasTarget.canvas !== currentPage)
    ) {
      const nextSeq = readingAskSeq + 1
      setReadingAskSeq(nextSeq)
      setJumpAsk({
        seq: nextSeq,
        pageId: followCanvasTarget.frameId,
        open: false,
        flash: false,
      })
    }
  }
  const appliedCanvasFollowKey = useRef<string | null>(null)
  useEffect(() => {
    if (
      !followCanvasTarget ||
      !followCanvasKey ||
      appliedCanvasFollowKey.current === followCanvasKey
    ) {
      return
    }
    appliedCanvasFollowKey.current = followCanvasKey
    if (followCanvasTarget.canvas !== currentPage) {
      setViewerState(id, { page: followCanvasTarget.canvas, selection: [], opened: null })
    }
  }, [followCanvasTarget, followCanvasKey, currentPage, id])

  // Follow a reading agent to its current web file.
  const readingWebPath =
    webPage &&
    followedAgent &&
    !followedAgent.writing &&
    !followedAgent.activeThreadId &&
    followedAgent.focus?.path &&
    isWebPageFile(followedAgent.focus.path)
      ? followedAgent.focus.path
      : null
  const readingWebKey = readingWebPath ? `${follows}:${readingWebPath}` : null
  const appliedReadingWebKey = useRef<string | null>(null)
  useEffect(() => {
    if (!readingWebPath || !readingWebKey || appliedReadingWebKey.current === readingWebKey) return
    appliedReadingWebKey.current = readingWebKey
    setViewerState(id, { file: normalizeWebPageFile(readingWebPath) })
  }, [readingWebPath, readingWebKey, id])

  const docFollowThread =
    isDocument && followedThread && followedThreadKey && followedThread.anchor.offset !== null
      ? { at: followedThread.anchor.offset, key: followedThreadKey }
      : null
  const bookFollowThread =
    isBook && followedThread && followedThreadKey && followedThread.anchor.page?.number
      ? {
          sheet: followedThread.anchor.page.number - 1,
          range: followedThread.anchor.text || null,
          key: followedThreadKey,
        }
      : null
  const diagramFollowThread =
    isDiagram && followedThread?.anchor.nodes && followedThreadKey
      ? {
          page: followedThread.anchor.nodes.page,
          ids: followedThread.anchor.nodes.ids,
          key: followedThreadKey,
        }
      : null

  const agentWhere = useCallback(
    (agent: PresentAgent): string | null => {
      if (agent.activeThreadId && threads) {
        const th = threads.find((item) => item.id === agent.activeThreadId)
        if (th) {
          if (th.anchor.page?.name) return th.anchor.page.name
          const frame = doc?.pages.find((p) => p.file === th.anchor.path)
          if (frame) return frame.name
          if (th.anchor.text) return th.anchor.text
        }
      }
      const wPlace = agent.writing?.place
      if (wPlace) {
        switch (wPlace.kind) {
          case 'frame':
            return doc?.pages.find((p) => p.id === wPlace.id)?.name ?? agent.writing?.name ?? null
          case 'section':
            return (
              docOutline?.sections.find((s) => s.slug === wPlace.slug)?.text ??
              agent.writing?.name ??
              null
            )
          case 'slide':
            return (
              deck?.slides[wPlace.number - 1]?.title ||
              t('viewer.follow.slide', { number: wPlace.number })
            )
          case 'range':
            return `${wPlace.sheet} \u203a ${wPlace.range}`
          case 'node': {
            const node = diagram?.diagram.pages
              .find((p) => p.id === wPlace.page)
              ?.nodes.find((n) => n.id === wPlace.id)
            return (node ? nodeName(node, 40) : null) ?? agent.writing?.name ?? null
          }
          case 'file':
            return wPlace.path
        }
      }
      const focus = agent.focus
      if (focus) {
        if (doc) {
          const hit = doc.pages.find((p) =>
            focus.page ? p.id === focus.page : p.file === focus.path,
          )
          if (hit) return hit.name
          if (focus.page) {
            const canvasHit = doc.canvases.find((c) => c.id === focus.page)
            if (canvasHit) return canvasHit.name
          }
        }
        if (focus.path && isWebPageFile(focus.path)) return focus.path
      }
      return null
    },
    [threads, doc, docOutline, deck, diagram, t],
  )

  const devicePageName = useCallback(
    (pageId: string | null): string | null => {
      if (!pageId || !doc) return null
      return (
        doc.pages.find((p) => p.id === pageId)?.name ??
        doc.canvases.find((c) => c.id === pageId)?.name ??
        null
      )
    },
    [doc],
  )

  const onVisitDevice = useCallback(
    (client: PresentClient) => {
      setFollowing(null)
      if (!doc || !client.page) return
      if (doc.canvases.some((c) => c.id === client.page)) {
        setViewerState(id, { page: client.page, selection: [], opened: null })
        return
      }
      const targetFrame = doc.pages.find((p) => p.id === client.page)
      if (targetFrame) {
        if (targetFrame.canvas !== currentPage) {
          setViewerState(id, { page: targetFrame.canvas, selection: [], opened: null })
        }
        setJumpAsk((was) => ({
          seq: (was?.seq ?? 0) + 1,
          pageId: targetFrame.id,
          open: false,
          flash: false,
        }))
      }
    },
    [doc, id, currentPage],
  )

  const viewerPresence = useMemo<ViewerPresence | null>(
    () =>
      showing
        ? {
            agents,
            clients: presence?.clients ?? [],
            visitors,
            following: followingNow,
            agentWhere,
            pageName: devicePageName,
            onFollow: followSession,
            onVisitDevice,
          }
        : null,
    [
      showing,
      agents,
      presence?.clients,
      visitors,
      followingNow,
      agentWhere,
      devicePageName,
      followSession,
      onVisitDevice,
    ],
  )

  return {
    agents,
    writers,
    writer,
    followingNow,
    followedAgent,
    stopFollow,
    followSession,
    followTarget,
    writing,
    followingTarget,
    agentSight,
    onAgentSight,
    reveal,
    followControl,
    docFollowThread,
    bookFollowThread,
    diagramFollowThread,
    agentWhere,
    jumpAsk,
    clearJumpAsk,
    viewerPresence,
  }
}

/** What the contents card of a kind lists. */
/** Shows the unified held-turn toast when the user tries to edit a document section held by an agent. */
export function useDocHeldAttempt({
  latest,
  writers,
  docOutline,
  followSession,
}: {
  latest: boolean
  writers: readonly Writer[]
  docOutline: DocOutline | null
  followSession: (sessionId: string | null) => void
}): () => void {
  const { t } = useTranslation('artifacts')
  return useCallback(() => {
    if (!latest || writers.length === 0) return
    const holder =
      writers.find(
        (w) =>
          w.writing?.place?.kind === 'section' ||
          (w.pieces ?? []).some((p) => p.kind === 'section' || p.kind === 'whole'),
      ) ?? writers[0]!
    const slug =
      holder.writing?.place?.kind === 'section'
        ? holder.writing.place.slug
        : (holder.pieces?.find((p) => p.kind === 'section')?.slug ?? null)
    const sectionName = slug
      ? (docOutline?.sections.find((s) => s.slug === slug)?.text ?? holder.writing?.name ?? null)
      : null
    showHeldLockToast(t, {
      agent: holder.name,
      where: sectionName,
      live: holder.writing?.live === true,
      action: 'edit',
      onFollow: () => followSession(holder.sessionId),
    })
  }, [latest, writers, docOutline, t, followSession])
}

/** Builds the document writing descriptor (held section + live streaming cursor) for DocumentSheet. */
export function buildDocWriting(
  writerName: string | null,
  writerPieces: Writer['pieces'] | null,
  writing: PresentAgent['writing'],
  writerAgent: PresentAgent['agentId'] | null,
  t: TFunction<['artifacts', 'common']>,
): DocWriting | null {
  if (writerName === null) return null
  const held = writerPieces?.find((p) => p.kind === 'section')
  const at = writing?.place?.kind === 'section' ? writing.place.slug : null
  const inDoc = !!writing && (writing.path === null || writing.path === DOCUMENT_ENTRY)
  return {
    section: at ?? (held?.kind === 'section' ? held.slug : null),
    tag: t('viewer.writing.tag', { agent: writerName }),
    ...(writerAgent ? { agent: writerAgent } : {}),
    cursor:
      writing && inDoc && writerAgent
        ? {
            agent: writerAgent,
            name: writerName,
            text: writing.text,
            replacing: writing.replacing,
            live: writing.live,
          }
        : null,
  }
}

/** Extracts slide numbers held by the active writer for DeckSheet. */
export function buildDeckWriting(
  writerName: string | null,
  writerPieces: Writer['pieces'] | null,
  writing: PresentAgent['writing'],
): number[] | null {
  if (writerName === null) return null
  const slides = (writerPieces ?? []).flatMap((p) => (p.kind === 'slide' ? [p.number] : []))
  if (slides.length) return slides
  // A call that has written nothing yet holds only the slide it is writing, which the deck adds.
  return writing?.place?.kind === 'slide' && !writerPieces?.length ? [] : null
}

/** Resolves all canvas frame ids currently held or written by one writing session. */
export function writerCanvasFrameIds(
  w: Writer,
  doc: CanvasDoc | null,
  threads: readonly CommentThread[] | null,
): { ids: string[]; liveId: string | null } {
  const ids = new Set<string>()
  const liveId =
    w.writing?.live && w.writing.place?.kind === 'frame'
      ? w.writing.place.id
      : w.writing?.live && w.writing.place?.kind === 'file' && doc
        ? (doc.pages.find((p) => p.file === w.writing!.path)?.id ?? null)
        : null
  for (const piece of w.pieces ?? []) {
    if (piece.kind === 'frame') ids.add(piece.id)
  }
  if (w.writing?.place?.kind === 'frame') ids.add(w.writing.place.id)
  else if (w.writing?.place?.kind === 'file' && doc) {
    const byFile = doc.pages.find((p) => p.file === w.writing!.path)
    if (byFile) ids.add(byFile.id)
  }
  if (w.focus && doc) {
    const byFocus = doc.pages.find((p) =>
      w.focus?.page ? p.id === w.focus.page : p.file === w.focus?.path,
    )
    if (byFocus) ids.add(byFocus.id)
  }
  if (w.activeThreadId && threads && doc) {
    const th = threads.find((item) => item.id === w.activeThreadId)
    const frame = th ? doc.pages.find((p) => p.file === th.anchor.path) : null
    if (frame) ids.add(frame.id)
  }
  return { ids: [...ids], liveId }
}
