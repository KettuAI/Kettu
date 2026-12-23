import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowShrink01Icon,
  Cancel01Icon,
  Delete02Icon,
  Layers01Icon,
  LeftToRightListDashIcon,
  MinusSignIcon,
  PlusSignIcon,
  RotateLeft01Icon,
  ArrowReloadHorizontalIcon,
  LinkSquare02Icon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { DOCUMENT_ENTRY } from '@shared/artifact-document-anchors'
import type { DocWriting } from '@shared/artifact-runtime/document-sheet'
import { ARTIFACT_ENTRY, isWebPageFile } from '@shared/artifact-files'
import { headingSlug } from '@shared/artifact-links'
import { MIN_TOC_HEADINGS } from '@shared/markdown-toc'
import { shouldShowViewerBackButton } from '@shared/artifact-switcher'
import {
  exitCompareMode,
  resolveArtifactCompareView,
  returnToLatestVersion,
  shouldClearStaleCompare,
  toggleCompareMode,
} from '@shared/artifact-compare'
import type { ArtifactPosition } from '@shared/artifact-positions'
import type { ArtifactScrollTarget } from '@shared/artifact-scroll'
import { NO_SESSION, versionInHand } from '@shared/artifacts'
import { CANVAS_SPLIT_NOTE } from '@shared/artifact-canvas'
import { slotArtifactType } from '@shared/plugin-slots'
import { emitAppEvent } from '@renderer/app/events'
import { Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentCursorStyles } from '@renderer/components/affect/agent-cursors'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { toast } from '@renderer/components/ui/toast'
import { useChanges } from '@renderer/features/session/entries/artifact-changes'
import {
  attachArtifactToDraft,
  toAttachedArtifact,
} from '@renderer/features/session/composer/artifact-attachments'
import { newSessionDraftId } from '@renderer/features/session/composer/drafts'
import { useNarrowWindow, usePhoneWindow } from '@renderer/features/shell/narrow'
import { PaneBody } from '@renderer/features/shell/panel-button'
import {
  artifactHost,
  artifactRefOf,
  errorMessage,
  hintArtifactHost,
  host,
} from '@renderer/lib/host'
import { backTo, canShow } from '@renderer/app/history'
import { useDark } from '@renderer/hooks/use-dark'
import { hostOfBotKey } from '@renderer/lib/host'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { useHostHas, useHostHasRecord } from '@renderer/lib/host-features'
import { hostOfPath } from '@renderer/lib/host-paths'
import { basename, longAgo } from '@renderer/lib/format'
import { isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import {
  hasSavedArtifactScroll,
  savedCamera,
  setViewerState,
  useViewerState,
  viewerStateOf,
  type ViewerMode,
} from '@renderer/stores/artifact-viewer'
import { isHostReturning, useSaysHostAway } from '@renderer/features/shell/host-notice'
import { setDeckSlide, useDeckSlide } from '@renderer/stores/artifact-deck'
import { unsavedOf } from '@renderer/stores/artifact-unsaved'
import {
  restoreArtifact,
  restoreVersion,
  setPaneSelection,
  useArtifactsStore,
} from '@renderer/stores/artifacts'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useConnectionStore } from '@renderer/stores/connection'
import { usePluginNames } from '@renderer/stores/plugin-names'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { resetTocWidth, setTocWidth, useTocWidth } from '@renderer/stores/toc-width'
import { getUnsavedGuardSnapshot } from '@renderer/stores/unsaved-guard'
import { currentComposerTarget } from '@renderer/features/files/mention-lines'
import {
  artifactPageShown,
  closeArtifact,
  isNewSessionNoProjectPanel,
  isNewSessionPanel,
  keepDoc,
  newSessionPanelHost,
  newSessionPanelPath,
  openArtifact,
  openArtifacts,
  MAIN_ARTIFACT_PANEL,
  openSessionWithArtifact,
  panelSession,
  useViewStore,
} from '@renderer/stores/view'
import { anchorOf, anchorsOfGroup } from './anchors'
import { useArtifactHostConnected, useArtifactHostName, useArtifactShares } from './artifact-host'
import { useArtifactWalk } from '@renderer/stores/artifact-walk'
import { useChangeWalk } from './use-change-walk'
import {
  landingPlace,
  normalizeWebPageFile,
  resolveWebPageFile,
  type PlaceAsk,
} from './change-walk'
import { keepPosition } from './positions'
import { ChangePill } from './change-pill'
import { atMaxZoom, atMinZoom } from './camera'
import { CanvasEditor, type CanvasStates } from './canvas-editor'
import { CanvasControls, useCanvasState } from './canvas-controls'
import { saveCanvas, useCanvasUnsaved } from './canvas-unsaved'
import { changeCount } from './change-words'
import { canInlineDeckThread, canInlineDocThread } from './comment-threads'
import type { PageActions } from './canvas-view'
import { DeckPresent } from './deck-present'
import { DeckSheet } from './deck-sheet'
import { DocumentSheet } from './document-sheet'
import { useWorkbook } from './use-workbook'
import { WorkbookSheet } from './workbook-sheet'
import { ArtifactEditor, useEditorState, type EditorMode } from './editor'
import { ArtifactExport } from './export-button'
import { AgentFollowLayer } from './agent-follow'
import type { AgentFollow, AgentSight } from './agent-follow-model'
import { isEditable, modeKey } from './keys'
import { artifactKind, daysLeft } from './model'
import { takeVersion } from './saved-version'
import { guardArtifactLeave, useArtifactTitle } from './unsaved'
import { HeldCard } from './edit-panel'
import { handOffPageErrors, handOffRepair } from './page-error-handoff'
import { Waiting } from './page-frame'
import { PageSheet, type SheetAgent } from './page-sheet'
import { copyPageErrors } from './page-sheet-helpers'
import { usePageErrors } from './page-errors'
import { PresenceFaces } from './presence-faces'
import { CanvasPresent } from './canvas-present'
import { canvasSheets } from './canvas-sheets'
import { PreviewOnly } from './preview-only'
import {
  canvasPageName,
  reportMissing,
  useArtifact,
  useArtifactStates,
  useListsRead,
} from './use-artifact'
import { useComments } from './use-comments'
import { useDeck, slideName } from './use-deck'
import { staticCanvas, useCanvasDoc } from './use-canvas-doc'
import { clampSize, useDocActions } from './use-doc-actions'
import {
  noteAuthor,
  usePresentAgents,
  useVisitors,
  useWriter,
  type Writer,
} from './use-present-agents'
import { useVersions, versionNote } from './use-versions'
import { PageChip } from './page-chip'
import { canvasContent, useViewerTools, type ToolContent } from './viewer-tools'
import {
  PageCrumb,
  ViewerBar,
  ViewerCorner,
  type BarFiles,
  type BarPage,
  type BarProps,
  type PanelPlace,
} from './viewer-bar'
import { modesOf } from './viewer-modes'
import { useSwitcher } from './use-switcher'
import { ArtifactSurface, ViewerEmpty } from './viewer-parts'
import { ArtifactShell, DockButton, DockRule, ViewerSlot, type RightContent } from './viewer-shell'
import { useShell } from './viewer-shell-context'
import { SkeletonRows, StageNote } from './viewer-states'
import './viewer.css'

/** Where the viewer shows: the main area, or a session's side panel beside its thread. */
export type ViewerPlace =
  | { where: 'main'; id: string; history?: boolean }
  | { where: 'panel'; id: string; panel: string; projectPath: string | null; maximized: boolean }

/** The editor's mode for the viewer's: View leaves a page live, Edit picks what to change. */
function editorMode(mode: ViewerMode): EditorMode {
  return mode === 'comment' ? 'comment' : mode === 'edit' ? 'select' : null
}

/**
 * An artifact, live, away from the app and the machine, in its one viewer: the same component in
 * the main area and in a session's side panel, for every kind, laid out by its own width.
 */
export default function ArtifactViewer(place: ViewerPlace) {
  const { id } = place
  const { t, i18n } = useTranslation(['artifacts', 'common'])
  const panel = place.where === 'panel' ? place : null
  const narrow = useNarrowWindow()
  const phone = usePhoneWindow()
  // A session's panel hints the host it runs on when the artifact's owner is not yet known.
  const onHost = panel
    ? panel.projectPath !== null
      ? hostOfPath(panel.projectPath)
      : isNewSessionPanel(panel.panel)
        ? newSessionPanelHost(panel.panel)
        : null
    : null
  hintArtifactHost(id, onHost)

  const opened = useRef(place.where === 'main' && place.history === true)
  useEffect(() => {
    if (opened.current) setViewerState(id, { right: 'history', ...exitCompareMode() })
    opened.current = false
  }, [id])

  const state = useViewerState(id, (s) => s)
  const picked = state.version
  // What is presented, from: a document's frame by its id, or a page's place as a string.
  const [presenting, setPresenting] = useState<string | null>(null)
  const frame = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLDivElement>(null)
  const [since] = useState(() => performance.now())
  const artifact = useArtifact(id, picked)
  const listsRead = useListsRead(id)
  const controls = useMemo(() => new CanvasControls(), [])
  const canvasState = useCanvasState(controls)
  const { summary, shown, url } = artifact
  const head = summary?.version ?? null
  const { versions, error: versionsError } = useVersions(id, head)
  const states = useArtifactStates(artifact, listsRead)
  // Offline: the computer the artifact is kept on, another host or this one's agent host.
  const offline = !useArtifactHostConnected(id)
  const hostName = useArtifactHostName(id)
  const earlier = picked !== null && head !== null && picked < head ? picked : null
  const title = summary?.title ?? shown?.title ?? ''
  useArtifactTitle(id, title)
  const kind = summary ? artifactKind(summary) : null
  // A web page: one page of its own, neither a canvas nor a typed document or deck.
  const webPage = !!shown && !shown.canvas && !summary?.type
  const isDocument = !!shown && summary?.type === 'document'
  const isDeck = !!shown && summary?.type === 'slides'
  const isBook = !!shown && summary?.type === 'sheet'
  // Where a sheet's formula bar keeps the mode, at its end.
  const [sheetEnd, setSheetEnd] = useState<HTMLElement | null>(null)
  const [sheetPill, setSheetPill] = useState<HTMLElement | null>(null)
  const book = useWorkbook(id, isBook && shown ? shown.version : null)
  const [bookSheet, setBookSheet] = useState(0)
  const deck = useDeck(id, isDeck && shown ? shown.version : null)
  const deckSlide = useDeckSlide(id)
  // An agent's newest version, which what it changed compares with the version before: a frame,
  // the web page, a slide.
  const lastWrite = versions?.[0] ?? null
  const agentWrite =
    lastWrite && lastWrite.author !== null && lastWrite.version > 1 && lastWrite.version === head
      ? { before: lastWrite.version - 1, after: lastWrite.version }
      : null
  // While the pill counts a range, before and after compares the same versions.
  const walkRange = useArtifactWalk((s) => s.ranges[id] ?? null)
  const compareRange =
    walkRange && walkRange.to === head
      ? { before: walkRange.from, after: walkRange.to }
      : agentWrite
  const pageChanges = useChanges(
    id,
    compareRange?.before ?? null,
    compareRange?.after ?? null,
    (webPage || isDeck || !!shown?.canvas) && compareRange !== null,
  )
  // A web page compares when the agent changed it at all, a deck when it changed the slide shown.
  const pageCompare =
    compareRange && pageChanges && changeCount(pageChanges).count > 0
      ? webPage ||
        (isDeck &&
          pageChanges.kind === 'slides' &&
          pageChanges.slides.some((s) => s.number === deckSlide))
        ? { before: compareRange.before, after: compareRange.after }
        : null
      : null
  const compareView = resolveArtifactCompareView({
    compare: state.compare,
    pageCompare,
    earlier,
    head,
    hasShown: !!shown,
    isDeck,
    deckSlide,
  })
  const comparing = compareView.comparing
  // Turning to another slide leaves slide comparison and returns to latest; stale compare state
  // (for example after a newer version arrives) clears without discarding the viewed version.
  useEffect(() => {
    if (compareView.resettingComparedSlide) {
      setViewerState(id, returnToLatestVersion())
      return
    }
    if (shouldClearStaleCompare(state.compare, head, picked)) {
      setViewerState(id, exitCompareMode())
    }
  }, [id, compareView.resettingComparedSlide, state.compare, head, picked])
  // Publishing takes the account the host keeps, which the daemon has none of.
  const shares = useArtifactShares(id)
  // Only a desktop host renders a page apart from the window.
  const renders = useHostHas('thumbnails') === true
  const editor = useMemo(() => (url ? new ArtifactEditor(url.slice(0, -1)) : null), [url])
  useEffect(() => () => editor?.dispose(), [editor])
  // A change that did not save before the viewer was left shows again where it was made.
  useEffect(() => {
    const kept = unsavedOf(id)
    if (kept.length === 0) return
    const params = kept.find((change) => change.kind === 'params')
    if (params?.kind === 'params')
      setViewerState(id, { right: 'tweaks', selection: [params.frame] })
    if (kept.some((change) => change.kind !== 'params')) setViewerState(id, { mode: 'edit' })
    const element = kept.find((change) => change.kind === 'element')
    if (editor && element?.kind === 'element') editor.repick(element.page, element.src)
  }, [id, editor])
  // Pins and the picked outline take the theme's colors, again when the color mode changes.
  const dark = useDark()
  useEffect(() => editor?.restyle(), [editor, dark])
  const editing = useEditorState(editor)
  const { threads, error: commentsError } = useComments(id)
  // A version just written counts as the latest while it loads, so editing goes on across it.
  const latest = !!shown && earlier === null && !states.inTrash && !states.gone
  const viewerPanel = panel?.panel ?? MAIN_ARTIFACT_PANEL
  const pageAsked = useViewStore((s) => {
    const asked = s.sideArtifactPage[viewerPanel]
    return asked?.artifactId === id ? asked : null
  })
  const activeScrollTarget = useMemo<ArtifactScrollTarget | null>(() => {
    if (!shown) return null
    if (isDocument) {
      return { panel: viewerPanel, artifactId: id, version: shown.version, page: DOCUMENT_ENTRY }
    }
    if (webPage) {
      return {
        panel: viewerPanel,
        artifactId: id,
        version: shown.version,
        page: resolveWebPageFile(state.file, shown.paths),
      }
    }
    if (shown.doc && state.opened) {
      return {
        panel: viewerPanel,
        artifactId: id,
        version: shown.version,
        page: `frame:${state.opened}`,
      }
    }
    if (!shown.canvas && summary?.type && !isDeck && !isBook) {
      return { panel: viewerPanel, artifactId: id, version: shown.version, page: ARTIFACT_ENTRY }
    }
    return null
  }, [
    shown,
    isDocument,
    webPage,
    state.file,
    state.opened,
    summary?.type,
    isDeck,
    isBook,
    viewerPanel,
    id,
  ])
  const hasSavedScroll = activeScrollTarget !== null && hasSavedArtifactScroll(activeScrollTarget)
  // What changed, walked by the one pill every kind shares, and where the viewer lands.
  const changeWalk = useChangeWalk({
    id,
    panel: viewerPanel,
    summary: summary ?? null,
    versions,
    ready: !!shown && (latest || comparing) && !states.error,
    positioned: pageAsked !== null,
    latest: !states.inTrash && (earlier === null || comparing),
    hasSavedScroll,
  })
  const walk = changeWalk.walk
  const doneAsk = changeWalk.done
  // A request's place as each kind finds it: a slide by its title in this version, and the start
  // of a deck or a document.
  const asked = changeWalk.ask
  const walkAsk = useMemo((): PlaceAsk | null => {
    if (!asked) return null
    if (asked.start && isDeck) return { ...asked, slide: 1 }
    if (asked.start && isDocument) return { ...asked, at: 0 }
    if (asked.slide === undefined || asked.slug === undefined) return asked
    if (deck === undefined) return null
    const slides = deck?.slides.map((s, i) => ({ number: i + 1, title: s.title })) ?? null
    const place = landingPlace(
      { kind: 'slide', number: asked.slide, slug: asked.slug },
      slides ? { slides } : null,
    )
    return place.kind === 'slide' ? { ...asked, slide: place.number } : asked
  }, [asked, isDeck, isDocument, deck])
  // A canvas's page and a web page's file are the viewer's own to show.
  const docShownNow = !!shown?.doc
  useEffect(() => {
    if (!walkAsk) return
    if (docShownNow && (walkAsk.page !== undefined || walkAsk.start)) {
      setViewerState(id, { page: walkAsk.page ?? null, opened: null, selection: [] })
    } else if (webPage && (walkAsk.file !== undefined || walkAsk.start)) {
      const file = walkAsk.start ? null : normalizeWebPageFile(walkAsk.file)
      setViewerState(id, { file })
    } else return
    doneAsk(walkAsk.seq)
  }, [walkAsk, docShownNow, webPage, id, doneAsk])
  const sheetWalk = useMemo(
    () =>
      walk
        ? {
            from: walk.range.from,
            to: walk.range.to,
            changes: walk.changes,
            at: walk.at,
            marks: walk.marks,
          }
        : null,
    [walk],
  )
  const [docChangesShown, setDocChangesShown] = useState(false)
  const askShown = useCallback(
    (seq: number) => {
      if (seq < 0) doneAsk(seq)
      else artifactPageShown(panel?.panel ?? MAIN_ARTIFACT_PANEL, seq)
    },
    [doneAsk, panel?.panel],
  )
  // Comment and Edit act on the latest version only; elsewhere the viewer only shows. Edit pauses
  // while the computer is away, and comes back on its own when it returns.
  const mode: ViewerMode = !latest
    ? 'view'
    : offline && state.mode === 'edit'
      ? 'comment'
      : state.mode
  // Commenting on it or editing it keeps its tab, which a preview would give up to the next click;
  // a document opens ready to type in, so only what is typed in it keeps it.
  const besidePanel = panel?.panel ?? null
  useEffect(() => {
    if (besidePanel && mode !== 'view' && !isDocument) keepDoc(besidePanel, `artifact:${id}`)
  }, [besidePanel, mode, id, isDocument])
  // A canvas document: the latest is edited live on the host, an earlier one only shown.
  const docShown = shown?.doc ?? null
  const legacyCanvas = !!shown?.canvas && !docShown
  const liveCanvas = useCanvasDoc(id, latest && (!!docShown || legacyCanvas))
  const shownCanvas = useMemo(
    () => (latest || !docShown ? liveCanvas : staticCanvas(docShown)),
    [latest, docShown, liveCanvas],
  )
  const doc = shownCanvas.doc
  const canvasUnsaved = useCanvasUnsaved(id)
  const [savingCanvas, setSavingCanvas] = useState(false)
  // A canvas in the earlier format of one HTML file turns into a canvas document the first time it
  // opens, once: a version that already did, and was undone, stays as it is.
  const [converted, setConverted] = useState<{ from: number; to: number } | null>(null)
  const [undoingConvert, setUndoingConvert] = useState(false)
  const convertAsked = useRef(false)
  useEffect(() => {
    if (!latest || !legacyCanvas || !liveCanvas.legacy || !versions || convertAsked.current) return
    convertAsked.current = true
    if (versions.some((v) => v.note === CANVAS_SPLIT_NOTE)) return
    host('artifacts.canvasConvert', { id }).then(
      (made) => {
        if (made.from !== null) setConverted({ from: made.from, to: made.version })
      },
      (reason: unknown) => console.error('An old canvas was not converted', reason),
    )
  }, [id, latest, legacyCanvas, liveCanvas.legacy, versions])
  // Where this device is in it, kept on its host for the next time a list opens it: a canvas page
  // with its camera or the frame open on it, a slide, a web page's file. Only once it landed, so the
  // place it shows first is never kept over the one it lands on.
  const landed = changeWalk.landed
  const canvasPage =
    docShown && doc
      ? ((doc.canvases.find((c) => c.id === state.page) ?? doc.canvases[0])?.id ?? null)
      : null
  const slideTitle = isDeck ? (deck?.slides[deckSlide - 1]?.title ?? null) : null
  const deckRead = !!deck
  // The document's section and paragraph on screen, as its sheet says.
  const [docHere, setDocHere] = useState<{
    id: string
    place: ArtifactPosition['place'] | null
  } | null>(null)
  const docHereKey = docHere?.id === id && docHere.place ? JSON.stringify(docHere.place) : null
  const onDocHere = useCallback(
    (place: ArtifactPosition['place'] | null) => setDocHere({ id, place }),
    [id],
  )
  const webFile = webPage && shown ? resolveWebPageFile(state.file, shown.paths) : null
  const here = useMemo((): ArtifactPosition['place'] | null => {
    if (!latest || !landed) return null
    if (canvasPage !== null) {
      return state.opened ? { kind: 'frame', id: state.opened } : { kind: 'page', id: canvasPage }
    }
    if (isDeck && deckRead) {
      return {
        kind: 'slide',
        number: deckSlide,
        slug: (slideTitle && headingSlug(slideTitle)) || null,
      }
    }
    if (webFile !== null) return { kind: 'file', path: webFile }
    if (isDocument && docHereKey) return JSON.parse(docHereKey) as ArtifactPosition['place']
    return null
  }, [
    isDocument,
    docHereKey,
    latest,
    landed,
    canvasPage,
    state.opened,
    isDeck,
    deckRead,
    deckSlide,
    slideTitle,
    webFile,
  ])
  // The camera moves without a render: what it is when the place changes, zooms or the viewer
  // closes is kept.
  const zoom = canvasState.zoom
  useEffect(() => {
    if (!here) return
    const keep = (): void =>
      keepPosition(id, {
        place: here,
        camera: here.kind === 'page' ? savedCamera(id, here.id) : null,
      })
    keep()
    return keep
  }, [id, here, zoom])
  const [following, setFollowing] = useState<string | null>(null)
  const agents = usePresentAgents(artifact.presence, summary?.deletedAt != null)
  const writer = useWriter(artifact.presence, summary?.deletedAt != null)
  const visitors = useVisitors(id)
  const followingNow = following && agents.some((a) => a.sessionId === following) ? following : null
  // Following the agent writing it: the view moves only once the user asks it to, or opens it from
  // a card of the write, and each new place is then brought into sight.
  const writing = writer?.writing ?? null
  const followingWriter = !!writer && followingNow === writer.sessionId
  const [agentSight, setAgentSight] = useState<{ sight: AgentSight; label: string | null }>({
    sight: null,
    label: null,
  })
  const onAgentSight = useCallback((sight: AgentSight, label: string | null) => {
    setAgentSight((was) => (was.sight === sight && was.label === label ? was : { sight, label }))
  }, [])
  const [follows, setFollows] = useState(0)
  const placeKey = writing ? JSON.stringify([writing.call, writing.place, writing.path]) : null
  const reveal = followingWriter && placeKey ? `${follows}:${placeKey}` : ''
  const followWriter = useCallback((sessionId: string) => {
    setFollowing(sessionId)
    setFollows((n) => n + 1)
  }, [])
  const request = changeWalk.request
  const [requestTaken, setRequestTaken] = useState<number | null>(null)
  if (request && writer && requestTaken !== request.seq) {
    setRequestTaken(request.seq)
    if (writer.writing?.live && (request.source === 'created' || request.source === 'updated')) {
      setFollowing(writer.sessionId)
    }
  }
  // Deleted while it shows, it stays on screen, dimmed, until it is restored or left.
  const showing = !!(url && shown) && !states.error && !artifact.stopped

  // The canvas document sets the editor's mode itself, as a frame it enters is picked in.
  useEffect(() => {
    if (!editor || docShown) return
    editor.setMode(editorMode(mode))
  }, [editor, mode, docShown])

  // A document lays out its own pins beside its blocks, on a host that anchors threads on them.
  const docBlocks = useHostHasRecord('documentSheet') === true
  const [docHeadings, setDocHeadings] = useState(0)
  const [docSection, setDocSection] = useState<{
    id: string
    section: { text: string; index: number; count: number } | null
  } | null>(null)
  const onDocSection = useCallback(
    (section: { text: string; index: number; count: number } | null) =>
      setDocSection((was) =>
        was &&
        was.id === id &&
        was.section?.text === section?.text &&
        was.section?.index === section?.index &&
        was.section?.count === section?.count
          ? was
          : { id, section },
      ),
    [id],
  )
  const shownDocSection = docSection?.id === id ? docSection.section : null
  const [webScale, setWebScale] = useState(1)
  const webErrors = usePageErrors(webPage && url ? url.slice(0, -1) : null)
  const [docFocus, setDocFocus] = useState<{ thread: string; seq: number } | null>(null)

  // What is picked beside a session is the context its composer offers, until something else is.
  const projectPath = panel?.projectPath ?? null
  useEffect(() => {
    if (!projectPath || editing.mode !== 'select' || !shown) return
    if (editing.pickedGroup && editing.pickedGroup.selections.length > 0) {
      const anchors = anchorsOfGroup(editing.pickedGroup, shown)
      if (anchors[0]) {
        setPaneSelection({
          projectPath,
          artifactId: id,
          title,
          anchor: anchors[0],
          others: anchors.slice(1),
        })
        emitAppEvent({ kind: 'focus-composer' })
      }
      return
    }
    if (!editing.picked) return
    setPaneSelection({
      projectPath,
      artifactId: id,
      title,
      anchor: anchorOf(editing.picked, shown),
    })
  }, [projectPath, editing.mode, editing.picked, editing.pickedGroup, shown, id, title])
  const choosePage = useCallback(
    (index: number) => {
      const page = shown?.canvas?.pages[index]
      if (!projectPath || !page || !shown) return
      setPaneSelection({
        projectPath,
        artifactId: id,
        title,
        anchor: {
          version: shown.version,
          path: ARTIFACT_ENTRY,
          page: { number: page.number, name: page.name },
          offset: null,
          tag: null,
          text: '',
          missing: false,
        },
      })
    },
    [shown, projectPath, id, title],
  )
  useEffect(
    () => () => {
      if (projectPath && useArtifactsStore.getState().paneSelection?.artifactId === id) {
        setPaneSelection(null)
      }
    },
    [id, projectPath],
  )

  const pageName = useMemo(
    () => (shown?.canvas ? canvasPageName(shown, (number) => t('canvas.page', { number })) : null),
    [shown, t],
  )

  const downloadPng = useCallback(
    (index: number | null) => {
      if (!shown) return
      const page = index === null ? null : (shown.canvas?.pages[index] ?? null)
      const rect = area.current?.getBoundingClientRect()
      const size = page
        ? clampSize(page.width, page.height)
        : clampSize(rect?.width ?? 1280, rect?.height ?? 800)
      const name = page && pageName ? `${title} - ${pageName(index!)}` : title
      takeVersion(
        { id, version: shown.version, canvas: shown.canvas !== null, latest },
        (version) =>
          window.kettu.artifacts.png(
            artifactRefOf(id),
            version,
            page ? { group: page.group, index: page.index } : null,
            size,
            name,
          ),
        (error) =>
          toast(t('canvas.pngFailed', { error: errorMessage(error) }), undefined, {
            tone: 'warning',
          }),
      )
    },
    [shown, latest, id, title, pageName, t],
  )
  const actions = useMemo<PageActions>(
    () => ({
      download: renders ? downloadPng : null,
      present: (index) => setPresenting(String(index)),
    }),
    [renders, downloadPng],
  )
  const docActions = useDocActions({
    id,
    title,
    shown: shown ?? null,
    latest,
    doc,
    summary: summary ?? null,
    agents,
    present: setPresenting,
  })
  // Which frames count as changed: those the pill walks, else those the agent's last write changed.
  const frameChanges = walk?.changes ?? pageChanges
  const changedFrames = useMemo<ReadonlySet<string>>(
    () => new Set(frameChanges?.kind === 'frames' ? frameChanges.frames.map((f) => f.id) : []),
    [frameChanges],
  )
  const frameComments = useMemo(() => {
    const out = new Map<string, number>()
    if (!doc || !threads) return out
    for (const thread of threads) {
      if (thread.resolvedAt !== null) continue
      for (const page of doc.pages) {
        if (page.file === thread.anchor.path) out.set(page.id, (out.get(page.id) ?? 0) + 1)
      }
    }
    return out
  }, [doc, threads])

  const commentsShown = state.right === 'comments' || mode === 'comment'
  const deckSlides = deck?.slides.length ?? 0
  const content = useMemo<ToolContent>(
    () =>
      shown?.canvas
        ? canvasContent({
            id,
            doc,
            shown,
            panel: panel?.panel ?? MAIN_ARTIFACT_PANEL,
            editor,
            focusLegacy: (index) => controls.commands?.focus(index),
          })
        : isDocument
          ? {
              reveal: (thread) => {
                if (!canInlineDocThread(thread, { latest, commentsOpen: commentsShown })) {
                  return null
                }
                setDocFocus((was) => ({ thread: thread.id, seq: (was?.seq ?? 0) + 1 }))
                return 'inline'
              },
            }
          : isDeck
            ? {
                reveal: (thread) => {
                  if (
                    !canInlineDeckThread(thread, {
                      latest,
                      commentsOpen: commentsShown,
                      slideCount: deckSlides,
                    })
                  ) {
                    return null
                  }
                  setDocFocus((was) => ({ thread: thread.id, seq: (was?.seq ?? 0) + 1 }))
                  return 'inline'
                },
              }
            : {
                reveal: (thread) =>
                  !thread.anchor.missing && thread.anchor.offset !== null && editor
                    ? editor.revealPin(null, thread.anchor.offset)
                    : null,
              },
    [
      id,
      doc,
      shown,
      panel?.panel,
      editor,
      controls,
      isDocument,
      isDeck,
      latest,
      commentsShown,
      deckSlides,
    ],
  )
  const tools = useViewerTools({
    id,
    title,
    summary: summary ?? null,
    shown: shown ?? null,
    head,
    latest,
    editable: states.inTrash || states.gone ? 'deleted' : earlier !== null ? 'earlier' : 'yes',
    mode,
    right: state.right,
    picked,
    editor,
    editing,
    threads,
    commentsError,
    versions,
    versionsError,
    presence: artifact.presence ?? null,
    doc,
    page: state.page,
    beside: panel && projectPath ? { panel: panel.panel, projectPath } : null,
    content,
    area,
    root: frame,
  })
  // The frame bar's and the sheets' Ask open the tools' Ask, beside what it is about or above the
  // composer; read when pressed, so what holds them is not made again on every render.
  const toolsNow = useRef(tools)
  useEffect(() => {
    toolsNow.current = tools
  })
  const canvasActions = useMemo<typeof docActions>(
    () => ({ ...docActions, handOff: (ids) => toolsNow.current.askFrames(ids) }),
    [docActions],
  )
  const compareBefore = compareRange?.before ?? null
  const compareAfter = compareRange?.after ?? null
  const compare = useMemo(
    () =>
      latest && compareBefore !== null && compareAfter !== null
        ? { before: compareBefore, after: compareAfter }
        : null,
    [latest, compareBefore, compareAfter],
  )
  // Edit on a document section or a slide an agent is writing: the card says it is locked, until
  // closed for this writer.
  const [heldClosed, setHeldClosed] = useState<string | null>(null)
  const heldPiece = writer?.pieces?.find(
    (p) => p.kind === 'section' || (p.kind === 'slide' && p.number === deckSlide),
  )
  const heldShown =
    mode === 'edit' &&
    !!writer &&
    (isDocument || isDeck) &&
    !!heldPiece &&
    heldClosed !== writer.sessionId
  const heldRight: RightContent | null =
    heldShown && writer && heldPiece
      ? {
          key: `held:${writer.sessionId}`,
          body: (
            <HeldCard
              heldBy={{
                sessionId: writer.sessionId,
                piece: heldPiece.kind === 'slide' ? 'slide' : 'section',
                agent: {
                  name: writer.name,
                  id: writer.agentId,
                  hostId: writer.hostId,
                },
              }}
              onOpenSession={(sessionId) => {
                const session = useSessionsStore.getState().byId[sessionId]
                if (session) openSessionWithArtifact(session.id, session.projectPath, id)
              }}
            />
          ),
          onClose: () => setHeldClosed(writer.sessionId),
        }
      : null
  const right: RightContent | null =
    tools.right ??
    heldRight ??
    (state.right === 'tweaks' && docShown
      ? { key: 'tweaks', body: null, onClose: () => setViewerState(id, { right: null }) }
      : null)
  const rightKey = right?.key ?? null

  const setMode = useCallback(
    (next: ViewerMode) => {
      tools.leftComment(next)
      setViewerState(id, (s) => ({
        mode: next,
        // Comment opens the comments, and leaving it puts them away.
        right: next === 'comment' ? 'comments' : s.right === 'comments' ? null : s.right,
      }))
    },
    [id, tools],
  )
  // Read when called, from a key, a card close button, or the Outline opening in its place.
  const rightNow = useRef(right)
  useLayoutEffect(() => {
    rightNow.current = right
  })
  const closeRight = useCallback(
    (after?: () => void) => {
      const key = rightNow.current?.key ?? null
      if (key === null) {
        after?.()
        return
      }
      const finish = () => {
        if (rightNow.current?.key === key) rightNow.current.onClose()
        after?.()
      }
      if (key === 'tweaks' || key.startsWith('props:')) {
        guardArtifactLeave(id, finish)
      } else {
        finish()
      }
    },
    [id],
  )
  const shellRight: RightContent | null = right ? { ...right, onClose: () => closeRight() } : null
  const toggleHistory = () =>
    setViewerState(id, (s) =>
      s.right === 'history'
        ? { right: null, ...returnToLatestVersion() }
        : { right: 'history', ...exitCompareMode() },
    )

  const maximized = panel?.maximized ?? false
  const setMaximized = (on: boolean) => useViewStore.setState({ sidePaneMaximized: on })

  // Esc goes back one layer at a time: the pick, the opened frame or the selection, the right
  // card, then the expanded panel. It never closes the side panel or leaves the viewer.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isEditable(event.target)) return
      if (getUnsavedGuardSnapshot().pending !== null) return
      const root = frame.current
      const active = document.activeElement
      const mine =
        !!root &&
        (root.contains(active) || (place.where === 'main' && (!active || active === document.body)))
      if (!mine) return
      const key = modeKey(event)
      if (key) {
        if (!latest || (key !== 'view' && !summary) || !modesOf(kind).includes(key)) return
        event.preventDefault()
        setMode(key)
        return
      }
      // Enter types the picked element's text in place.
      const pickedSelection = editor?.get().picked?.selection
      if (
        event.key === 'Enter' &&
        mode === 'edit' &&
        editor &&
        pickedSelection?.textOnly &&
        !pickedSelection.scriptedText
      ) {
        event.preventDefault()
        editor.textEdit(true)
        return
      }
      if (event.key !== 'Escape') return
      const now = viewerStateOf(id)
      if (tools.escape()) {
        // A popover closed.
      } else if (editor?.escape()) {
        // The pick let go of.
      } else if (now.opened !== null) setViewerState(id, { opened: null })
      else if (now.selection.length > 0) setViewerState(id, { selection: [] })
      else if (rightKey) closeRight()
      else if (panel && maximized && !phone && !narrow) setMaximized(false)
      else return
      event.preventDefault()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    editor,
    latest,
    summary,
    kind,
    setMode,
    id,
    rightKey,
    closeRight,
    panel,
    maximized,
    narrow,
    phone,
    place.where,
    tools,
    mode,
  ])

  // One restore at a time: a second click would restore over the version the first one wrote.
  const [restoring, setRestoring] = useState(false)
  const restore = (run: () => Promise<unknown>): void => {
    if (restoring) return
    setRestoring(true)
    run()
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      .finally(() => setRestoring(false))
  }

  // The pill at the content's top, one at a time and in this order for every kind: the computer
  // offline, the artifact deleted while it shows, an earlier version picked in History, Recently
  // deleted, a canvas whose changes are not saved, an agent writing it, an old canvas, then what changed, which stays while the
  // before-and-after switch shows the version before, since it says what that compares.
  let pill: React.ReactNode = null
  const changePill =
    walk && !walk.dismissed ? (
      <ChangePill
        walk={{
          ...walk,
          dismiss: () => {
            if (comparing) setViewerState(id, returnToLatestVersion())
            walk.dismiss()
          },
        }}
        label={
          isDocument && docChangesShown
            ? t(phone ? 'doc.changesFrom' : 'doc.showingFrom', { version: walk.range.from })
            : undefined
        }
        onStep={(direction) => changeWalk.step(direction, state.opened !== null)}
        onSeeThen={
          earlier === walk.range.to
            ? null
            : (version) => setViewerState(id, { version, ...exitCompareMode() })
        }
      />
    ) : null
  const remoteHost = artifactHost(id)
  const saysOffline = offline && !states.error
  // The window's notice says that this computer's host stopped, with what to do about it; while
  // the host comes back by itself, the pill says so in the notice's place.
  const noticeSays = useConnectionStore((s) => !isHostReturning(s.agentHost)) && remoteHost === null
  useSaysHostAway(saysOffline && remoteHost === null && !noticeSays)
  if (saysOffline) {
    pill = noticeSays ? null : (
      <Pill
        lead={hostName ? t('viewer.offline.named', { host: hostName }) : t('viewer.offline.local')}
        rest={<span>{t('viewer.offline.reconnecting')}</span>}
        keepRest
        mark={<span aria-hidden className="k-vs-pulse" />}
        actions={
          remoteHost !== null && !isWeb
            ? [
                {
                  label: t('viewer.offline.retryNow'),
                  quiet: true,
                  run: () =>
                    void window.kettu.hosts
                      .reconnect(remoteHost)
                      .catch((error: unknown) =>
                        console.error(`Could not reach ${remoteHost}`, error),
                      ),
                },
              ]
            : []
        }
      />
    )
  } else if (states.gone && summary?.deletedAt != null) {
    pill = (
      <Pill
        lead={t('viewer.deletedLead')}
        rest={<DeletedAgo deletedAt={summary.deletedAt} />}
        mark={
          <span aria-hidden className="avs-pill__icon">
            <Icon icon={Delete02Icon} size={15} />
          </span>
        }
        actions={[
          {
            label: t('menu.restore'),
            busy: restoring,
            run: () => restore(() => restoreArtifact(id)),
          },
        ]}
      />
    )
  } else if (compareView.showEarlierBanner && shown && earlier !== null && head !== null) {
    const record = versions?.find((v) => v.version === earlier)
    pill = (
      <Pill
        lead={t('viewer.earlierLead', { version: earlier, head })}
        rest={record ? <EarlierRest createdAt={record.createdAt} note={record.note} /> : null}
        actions={[
          {
            label: t('viewer.restoreVersion'),
            busy: restoring,
            restores: true,
            run: () =>
              restore(async () => {
                // No dialog: the version is written as the newest, which Undo takes back.
                const { version: made } = await host('artifacts.restoreVersion', {
                  id,
                  version: earlier,
                  baseVersion: head,
                })
                setViewerState(id, returnToLatestVersion())
                toast(
                  t('history.restored', { version: earlier, made }),
                  {
                    label: t('edit.undo'),
                    onClick: () =>
                      void restoreVersion(id, head, made).catch((error: unknown) =>
                        toast(errorMessage(error), undefined, { tone: 'warning' }),
                      ),
                  },
                  { tone: 'success' },
                )
              }),
          },
          {
            label: t('viewer.backToLatest'),
            run: () => setViewerState(id, returnToLatestVersion()),
          },
        ]}
      />
    )
  } else if (states.inTrash && summary?.deletedAt != null) {
    pill = (
      <Pill
        lead={t('viewer.inTrash')}
        rest={<DaysLeft deletedAt={summary.deletedAt} />}
        actions={[
          {
            label: t('menu.restore'),
            busy: restoring,
            restores: true,
            run: () => restore(() => restoreArtifact(id)),
          },
        ]}
      />
    )
  } else if (canvasUnsaved && latest && docShown) {
    pill = (
      <Pill
        lead={t('canvas.unsaved.lead')}
        rest={<span>{t(`canvas.unsaved.${canvasUnsaved}`)}</span>}
        keepRest
        actions={[
          {
            label: t('viewer.offline.retryNow'),
            busy: savingCanvas,
            run: () => {
              setSavingCanvas(true)
              void saveCanvas(artifactHost(id), id).finally(() => setSavingCanvas(false))
            },
          },
        ]}
      />
    )
  } else if (writer && latest && head !== null) {
    pill = (
      <Pill
        lead={writingLead(t, writer, head, doc?.pages ?? null)}
        rest={null}
        mark={<span aria-hidden className="k-vs-pulse" data-tone="writing" />}
        actions={
          panel?.panel === writer.sessionId
            ? []
            : [
                {
                  label: t('viewer.writing.openSession'),
                  quiet: true,
                  run: () => {
                    const session = useSessionsStore.getState().byId[writer.sessionId]
                    if (session) openSessionWithArtifact(session.id, session.projectPath, id)
                  },
                },
              ]
        }
      />
    )
  } else if (showing && latest && legacyCanvas && liveCanvas.legacy) {
    pill = (
      <Pill
        lead={t('board.legacy')}
        rest={null}
        actions={[
          {
            label: t('board.legacySplit'),
            run: () =>
              liveCanvas.start([{ op: 'set', id: 'canvas-1', key: 'name', value: 'Canvas 1' }]),
          },
        ]}
      />
    )
  } else if (changePill) {
    pill = changePill
  }
  // The notice takes the pill's turn, so the content keeps the pill's room: a canvas would fit again
  // each time one gave way to the other.
  const pillRoom = pill !== null || saysOffline

  // Chat opens the session writing it, or the one that wrote it last, with it beside the thread.
  const sessionId =
    artifact.presence?.sessions.find((s) => s.editing)?.sessionId ??
    (summary && summary.sessionId !== NO_SESSION ? summary.sessionId : null)
  const chatSession = useSessionsStore((s) => (sessionId ? (s.byId[sessionId] ?? null) : null))

  // A web page asks, and hands its errors to, the session it sits beside, or else the chat's.
  const besideSession = useSessionsStore((s) => (panel ? (s.byId[panel.panel] ?? null) : null))
  const target = besideSession ?? chatSession
  const sheetAgent = useMemo<SheetAgent | null>(() => {
    if (!target || !summary || !shown) return null
    const hostId = hostOfPath(target.projectPath)
    return {
      name: agentName(target.agentId, hostId),
      mark: <AgentMark agent={target.agentId} size={14} hostId={hostId} />,
      ask: () => toolsNow.current.askWhole(),
      fixErrors: (pages) =>
        handOffPageErrors({
          artifact: { id, title, version: shown.version, project: summary.project },
          pages,
          session: target.id,
        }),
    }
  }, [target, summary, shown, id, title])
  const targetName = target ? agentName(target.agentId, hostOfPath(target.projectPath)) : ''
  const repair = useCallback(
    (file: string | null, reason: string) => {
      if (!summary || !shown) return
      void handOffRepair({
        artifact: { id, title, version: shown.version, project: summary.project },
        file,
        reason,
        session: target?.id ?? null,
      })
        .then((sent) => {
          if (sent) toast(t('viewer.repairSent', { agent: targetName }))
        })
        .catch((error: unknown) => toast(sendErrorMessage(error), undefined, { tone: 'warning' }))
    },
    [summary, shown, id, title, target, targetName, t],
  )
  const writerAgentId = writer?.agentId ?? null
  const writerHost = writer?.hostId ?? null
  const writerMark = useMemo(
    () =>
      writerAgentId ? (
        <AgentMark agent={writerAgentId} size={13} hostId={writerHost} mono dot={null} />
      ) : null,
    [writerAgentId, writerHost],
  )
  const writerSession = writer?.sessionId ?? null
  const onPageFile = useCallback(
    (file: string | null) => setViewerState(id, { file: normalizeWebPageFile(file) }),
    [id],
  )
  const agentFollow = useMemo((): AgentFollow | null => {
    if (!writer || !writing || !latest || !writerMark) return null
    return {
      writing,
      agentId: writer.agentId,
      hostId: writer.hostId,
      name: writer.name,
      mark: writerMark,
      following: followingWriter,
      reveal,
      onSight: onAgentSight,
      onMoved: () => setFollowing(null),
    }
  }, [writer, writing, latest, writerMark, followingWriter, reveal, onAgentSight])
  const followed = followingNow ? agents.find((a) => a.sessionId === followingNow) : undefined
  const followLayer =
    showing && latest ? (
      <AgentFollowLayer
        following={
          followed
            ? {
                name: agentName(followed.agentId, followed.hostId),
                mark: (
                  <AgentMark
                    agent={followed.agentId}
                    size={13}
                    hostId={followed.hostId}
                    mono
                    dot={null}
                  />
                ),
                onStop: () => setFollowing(null),
              }
            : null
        }
        chip={
          agentFollow && writing?.live && writerSession
            ? {
                name: agentFollow.name,
                mark: agentFollow.mark,
                place: agentSight.label,
                sight: agentSight.sight,
                onFollow: () => followWriter(writerSession),
              }
            : null
        }
      />
    ) : null
  // What a document or a deck marks while an agent writes it; a piece of another kind holds all.
  const writerName = writer && latest ? writer.name : null
  const writerPieces = writer?.pieces ?? null
  // Under a document's title: who wrote the version shown, its project, its day and its number.
  const shownEntry = shown ? versions?.find((v) => v.version === shown.version) : undefined
  const authorSession = useSessionsStore((s) =>
    shownEntry?.author ? (s.byId[shownEntry.author] ?? null) : null,
  )
  const authorPlugin = usePluginNames(remoteHost)(shownEntry?.author ?? null)
  const docByline = useMemo(() => {
    if (!isDocument || !shown || !summary) return []
    const parts: string[] = []
    if (shownEntry?.author === null) parts.push(t('doc.byline.you'))
    else if (authorSession) {
      parts.push(agentName(authorSession.agentId, hostOfPath(authorSession.projectPath)))
    } else if (authorPlugin !== null) parts.push(authorPlugin)
    if (!summary.scratch) parts.push(basename(summary.project))
    if (shownEntry) {
      const day = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' })
      parts.push(day.format(shownEntry.createdAt))
    }
    parts.push(t('viewer.version', { version: shown.version }))
    if (summary.projectFile) parts.push(t('doc.byline.synced', { path: summary.projectFile }))
    return parts
  }, [isDocument, shown, summary, shownEntry, authorSession, authorPlugin, t, i18n.language])
  const writerAgent = writer?.agentId ?? null
  // Who wrote a version, as a changed cell's card names it.
  const bookWriterOf = useCallback(
    (version: number) => {
      const author = versions?.find((v) => v.version === version)?.author
      const session = author ? useSessionsStore.getState().byId[author] : null
      if (!session) return null
      const hostId = hostOfPath(session.projectPath)
      return {
        name: agentName(session.agentId, hostId),
        mark: <AgentMark agent={session.agentId} size={12} hostId={hostId} />,
      }
    },
    [versions],
  )
  const docWriting = useMemo((): DocWriting | null => {
    if (writerName === null) return null
    const held = writerPieces?.find((p) => p.kind === 'section')
    const at = writing?.place?.kind === 'section' ? writing.place.slug : null
    const inDoc = !!writing && (writing.path === null || writing.path === DOCUMENT_ENTRY)
    return {
      section: at ?? (held?.kind === 'section' ? held.slug : null),
      tag: t('viewer.writing.tag', { agent: writerName }),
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
  }, [writerName, writerPieces, writing, writerAgent, t])
  const deckWriting = useMemo(() => {
    if (writerName === null) return null
    const slides = (writerPieces ?? []).flatMap((p) => (p.kind === 'slide' ? [p.number] : []))
    if (slides.length) return slides
    // A call that has written nothing yet holds only the slide it is writing, which the deck adds.
    return writing?.place?.kind === 'slide' && !writerPieces?.length ? [] : null
  }, [writerName, writerPieces, writing])
  const waitingFor = offline
    ? hostName
      ? t('viewer.offline.waiting', { host: hostName })
      : t('viewer.offline.waitingLocal')
    : null
  const hasDoc = !!docShown
  const askWhole = useCallback(() => toolsNow.current.askWhole(), [])
  const canvasStates = useMemo<CanvasStates | null>(() => {
    if (!hasDoc) return null
    const mark = writer ? (
      <AgentMark agent={writer.agentId} size={13} hostId={writer.hostId} mono dot={null} />
    ) : null
    return {
      held: new Map(
        writer && latest && mark
          ? [
              ...(writer.pieces ?? []).flatMap((piece) =>
                piece.kind === 'frame' ? [[piece.id, { name: writer.name, mark }] as const] : [],
              ),
              ...(writer.writing?.place?.kind === 'frame'
                ? [[writer.writing.place.id, { name: writer.name, mark }] as const]
                : []),
            ]
          : [],
      ),
      writing:
        writer && latest && mark && writer.writing?.live && writer.writing.place?.kind === 'frame'
          ? { frame: writer.writing.place.id, session: writer.sessionId }
          : null,
      waitingFor,
      ask:
        target && summary
          ? {
              agent: targetName,
              mark: (
                <AgentMark
                  agent={target.agentId}
                  size={14}
                  hostId={hostOfPath(target.projectPath)}
                />
              ),
              whole: askWhole,
              repair,
            }
          : null,
    }
  }, [hasDoc, writer, latest, waitingFor, target, summary, targetName, askWhole, repair])

  // Explicit open requests, change landings, or thread focus take precedence over restoring an
  // older saved scroll offset on mount.
  const skipInitialScrollRestore = Boolean(
    walkAsk !== null ||
    docFocus !== null ||
    pageAsked !== null ||
    (changeWalk.request !== null &&
      (changeWalk.request.place !== null ||
        changeWalk.request.source === 'created' ||
        changeWalk.request.source === 'updated')),
  )

  let body: React.ReactNode
  let layout: 'float' | 'beside' = 'beside'
  let ground: 'dots' | 'plain' = 'plain'
  if (states.error === 'previewOnly') {
    body = (
      <PreviewOnly id={id} title={title} canvas={kind === 'canvas'} summary={summary ?? null} />
    )
  } else if (states.error) {
    if (kind === 'canvas' || kind === 'slides') ground = 'dots'
    // The shell stays: the kind's sketch, why, Retry or what else may open, and the agent's repair.
    const missing = states.error === 'missing'
    const shownNumber = picked ?? head
    const previous = shownNumber !== null && shownNumber > 1 ? shownNumber - 1 : null
    const reason = t(`viewer.error.${states.error}`)
    body = (
      <StageNote
        kind={kind}
        danger
        title={kind ? t(`viewer.failed.${kind}`) : t('viewer.errorTitle')}
        text={missing ? t('viewer.error.missing') : reason}
        quiet={
          summary && target && states.error !== 'notFound' ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() =>
                void handOffRepair({
                  artifact: {
                    id,
                    title,
                    version: shownNumber ?? summary.version,
                    project: summary.project,
                  },
                  file: null,
                  reason,
                  session: target.id,
                })
                  .then((sent) => {
                    if (sent) toast(t('viewer.repairSent', { agent: targetName }))
                  })
                  .catch((error: unknown) =>
                    toast(errorMessage(error), undefined, { tone: 'warning' }),
                  )
              }
            >
              {t('viewer.repair', { agent: targetName })}
            </Button>
          ) : null
        }
      >
        {missing ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setViewerState(id, { right: 'history', ...exitCompareMode() })}
            >
              {t('menu.versionHistory')}
            </Button>
            <Button variant="secondary" size="sm" onClick={() => reportMissing(id, picked)}>
              {t('viewer.reportProblem')}
            </Button>
          </>
        ) : (
          states.error !== 'notFound' && (
            <Button size="sm" onClick={artifact.retry}>
              {t('viewer.retry')}
            </Button>
          )
        )}
        {previous !== null && states.error !== 'notFound' && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              artifact.retry()
              setViewerState(id, { version: previous, ...exitCompareMode() })
            }}
          >
            {t('viewer.openVersion', { version: previous })}
          </Button>
        )}
      </StageNote>
    )
  } else if (artifact.stopped && !(url && webPage)) {
    body = (
      <ViewerEmpty title={t('viewer.stoppedTitle')} text={t('viewer.stoppedDescription')}>
        <Button variant="secondary" size="sm" onClick={artifact.restart}>
          {t('viewer.reload')}
        </Button>
      </ViewerEmpty>
    )
  } else if (url && shown) {
    const typed = !!summary?.type
    // A canvas document draws its own dots, which follow its camera.
    if (docShown) layout = 'float'
    else if (shown.canvas || isDeck) {
      layout = 'float'
      ground = 'dots'
    }
    body = (
      <>
        {docShown ? (
          <CanvasEditor
            artifactId={id}
            panel={viewerPanel}
            url={url}
            version={shown.version}
            loadFrom={shown.loadFrom}
            title={title}
            canvas={shownCanvas}
            files={shown.paths}
            readOnly={!latest}
            mode={mode}
            controls={controls}
            editor={latest ? (editor ?? undefined) : undefined}
            actions={canvasActions}
            agents={latest ? agents : []}
            following={followingNow}
            follow={agentFollow}
            onViewPage={(page) => void host('artifacts.view', { id, page }).catch(() => {})}
            sessionName={(session) => noteAuthor(agents, session, t('board.note.agent'))}
            reloads={artifact.reloads}
            show={
              walkAsk?.frame
                ? {
                    pageId: walkAsk.frame,
                    seq: walkAsk.seq,
                    open: walkAsk.open,
                    flash: walkAsk.flash,
                  }
                : pageAsked
            }
            onShown={askShown}
            pill={pillRoom}
            changed={changedFrames}
            marks={walk?.marks}
            comments={frameComments}
            compare={compare}
            states={canvasStates}
          />
        ) : shown.canvas ? (
          <ArtifactSurface
            url={url}
            shown={shown}
            title={title}
            reloads={artifact.reloads}
            since={since}
            controls={controls}
            top={pillRoom ? PILL_ROOM : 0}
            bottom={DOCK_ROOM}
            editor={latest ? (editor ?? undefined) : undefined}
            actions={actions}
            onPageChosen={choosePage}
          />
        ) : isDeck ? (
          <DeckSheet
            id={id}
            url={url}
            shown={shown}
            title={title}
            reloads={artifact.reloads}
            since={since}
            band={pillRoom}
            latest={latest}
            mode={mode}
            where={place.where}
            deck={deck ?? null}
            walk={sheetWalk}
            comments={{
              threads,
              shown: latest && (state.right === 'comments' || mode === 'comment'),
              draft: tools.docDraft,
              thread: tools.docThread,
            }}
            agent={sheetAgent}
            onAsk={(anchor) => toolsNow.current.askAnchor(anchor, null)}
            onPresent={(slide) => setPresenting(String(slide))}
            asked={walkAsk?.slide !== undefined ? walkAsk : pageAsked}
            onAsked={askShown}
            focusThread={docFocus}
            writing={
              writerName !== null && writerMark
                ? { slides: deckWriting, name: writerName, mark: writerMark }
                : null
            }
            follow={agentFollow}
            compare={
              pageCompare && compareView.showCompareSwitch
                ? {
                    from: pageCompare.before,
                    to: pageCompare.after,
                    showingBefore: comparing,
                    onChange: (before) =>
                      setViewerState(id, toggleCompareMode(before, pageCompare, deckSlide)),
                  }
                : null
            }
          />
        ) : isBook ? (
          <WorkbookSheet
            id={id}
            url={url}
            shown={shown}
            title={title}
            reloads={artifact.reloads}
            since={since}
            latest={latest}
            mode={mode}
            book={book ?? null}
            walk={sheetWalk}
            comments={{
              threads,
              shown: latest && (state.right === 'comments' || mode === 'comment'),
              draft: tools.docDraft,
              thread: tools.docThread,
            }}
            agent={sheetAgent}
            onAsk={(anchor) => toolsNow.current.askAnchor(anchor, null)}
            asked={walkAsk?.sheet !== undefined || (walkAsk?.start && isBook) ? walkAsk : null}
            onAsked={askShown}
            focusThread={docFocus}
            endRef={setSheetEnd}
            pillRef={setSheetPill}
            writerOf={bookWriterOf}
            follow={agentFollow}
            onSheet={setBookSheet}
          />
        ) : isDocument ? (
          <DocumentSheet
            id={id}
            panel={viewerPanel}
            url={url}
            shown={shown}
            title={title}
            reloads={artifact.reloads}
            since={since}
            latest={latest}
            mode={mode}
            onMode={setMode}
            walk={sheetWalk}
            asked={walkAsk?.at !== undefined || walkAsk?.section !== undefined ? walkAsk : null}
            onAsked={askShown}
            onChangesShown={setDocChangesShown}
            comments={{
              threads,
              shown: latest,
              blocks: docBlocks,
              draft: tools.docDraft,
              thread: tools.docThread,
            }}
            agent={sheetAgent}
            onAsk={(anchor, at) =>
              toolsNow.current.askAnchor(anchor, at, docBlocks ? DOCUMENT_ENTRY : ARTIFACT_ENTRY)
            }
            onHeadings={setDocHeadings}
            onSection={panel ? onDocSection : undefined}
            focusThread={docFocus}
            writing={docWriting}
            follow={agentFollow}
            byline={docByline}
            onComments={() =>
              setViewerState(id, (s) => ({ right: s.right === 'comments' ? null : 'comments' }))
            }
            onTyped={() => {
              if (besidePanel) keepDoc(besidePanel, `artifact:${id}`)
            }}
            onHere={onDocHere}
            skipInitialRestore={skipInitialScrollRestore}
          />
        ) : typed ? (
          <div className="avs-paper avs-paper--typed">
            <ArtifactSurface
              url={url}
              shown={shown}
              title={title}
              reloads={artifact.reloads}
              since={since}
              controls={controls}
              top={0}
              editor={latest ? (editor ?? undefined) : undefined}
              scrollTarget={{
                panel: viewerPanel,
                artifactId: id,
                version: shown.version,
                page: ARTIFACT_ENTRY,
              }}
              skipInitialRestore={skipInitialScrollRestore}
            />
          </div>
        ) : (
          <PageSheet
            id={id}
            panel={viewerPanel}
            url={url}
            shown={shown}
            title={title}
            reloads={artifact.reloads}
            since={since}
            editor={latest ? (editor ?? undefined) : undefined}
            before={earlier}
            stopped={artifact.stopped}
            onRestart={artifact.restart}
            onReload={artifact.reload}
            onBrowser={
              isWeb
                ? null
                : () =>
                    void window.kettu.artifacts
                      .openExternal(artifactRefOf(id), shown.version)
                      .catch((error: unknown) => console.error(`Could not open ${id}`, error))
            }
            compare={
              pageCompare && compareView.showCompareSwitch
                ? {
                    from: pageCompare.before,
                    to: pageCompare.after,
                    showingBefore: comparing,
                    onChange: (before) =>
                      setViewerState(id, toggleCompareMode(before, pageCompare)),
                  }
                : null
            }
            agent={sheetAgent}
            writer={writer && latest && writerMark ? { name: writer.name, mark: writerMark } : null}
            file={normalizeWebPageFile(state.file)}
            onFile={onPageFile}
            onScale={panel ? setWebScale : undefined}
            follow={agentFollow}
            skipInitialRestore={skipInitialScrollRestore}
          />
        )}
        {legacyCanvas && pageName && <LegacyCanvasDock controls={controls} />}
        {/* A document's and a sheet's own capsules ask, with or without a session beside them; a
            deck's asks the agent beside it, so this is its Ask only without one. */}
        {typed && latest && summary && !isDocument && !isBook && !(isDeck && target) && (
          <AskDock onAsk={() => tools.askWhole()} />
        )}
      </>
    )
  } else {
    // The ground the canvas opens on, so nothing jumps when it arrives.
    if (kind === 'canvas' || kind === 'slides') ground = 'dots'
    body = (
      <Waiting
        since={since}
        id={id}
        look={kind === 'web' || kind === 'document' ? 'sheet' : 'card'}
      />
    )
  }

  // The page on screen after the title, for a canvas: a document's page with the frame opened on
  // it, or for a canvas of one file the frame in focus.
  let page: BarPage | null = null
  let chip: ReactNode = null
  let canvasPlace: Extract<PanelPlace, { kind: 'canvas' }> | null = null
  // The canvas page holding the frame an agent's call writes now.
  const writingFrame = writing?.live && writing.place?.kind === 'frame' ? writing.place.id : null
  const writingPage =
    (writingFrame && doc?.pages.find((p) => p.id === writingFrame)?.canvas) || null
  if (showing && doc) {
    const at = Math.max(
      0,
      doc.canvases.findIndex((c) => c.id === state.page),
    )
    const current = doc.canvases[at]
    if (current) {
      const frame = state.opened
        ? (doc.pages.find((p) => p.id === state.opened)?.name ?? null)
        : null
      const pageWriter =
        writer && writerMark && writingPage !== null && writingPage !== current.id
          ? { name: writer.name, mark: writerMark }
          : null
      canvasPlace = {
        kind: 'canvas',
        pageId: current.id,
        name: current.name,
        index: at,
        count: doc.canvases.length,
        frame,
        writer: pageWriter,
      }
      chip = (
        <PageChip
          pageId={current.id}
          name={current.name}
          index={at}
          count={doc.canvases.length}
          frame={frame}
          writer={pageWriter}
        />
      )
    }
  } else if (showing && pageName && shown?.canvas && canvasState.focused !== null) {
    const count = shown.canvas.pages.length
    page = {
      name: pageName(canvasState.focused),
      items: [
        ...Array.from({ length: count }, (_, i) => ({
          label: pageName(i),
          checked: i === canvasState.focused,
          onSelect: () => controls.commands?.focus(i),
        })),
        {
          label: t('canvas.backToCanvas'),
          divider: true,
          onSelect: () => controls.commands?.focus(null),
        },
      ],
    }
  }

  const present = (): void => {
    if (isDeck) {
      if (deck) setPresenting(String(Math.min(deckSlide, deck.slides.length)))
      return
    }
    if (!shown?.canvas) return
    if (docShown) {
      const target = state.opened ?? state.selection[0] ?? null
      const index = target ? shown.canvas.pages.findIndex((p) => p.id === target) : -1
      const first = shown.canvas.pages.findIndex((p) => {
        const placed = doc?.pages.find((d) => d.id === p.id)
        return placed && placed.canvas === (state.page ?? doc?.canvases[0]?.id)
      })
      const from = shown.canvas.pages[Math.max(0, index >= 0 ? index : first)]
      setPresenting(from?.id ?? null)
    } else setPresenting(String(canvasState.focused ?? canvasState.selected))
  }

  const presenceItems: MenuItem[] = agents.map((agent) => ({
    label: agent.name,
    logo: <AgentMark agent={agent.agentId} size={14} hostId={agent.hostId} />,
    checked: followingNow === agent.sessionId,
    onSelect: () => setFollowing(followingNow === agent.sessionId ? null : agent.sessionId),
  }))

  // Waiting for the content: the shell shows, its cards hold placeholder rows.
  const opening = !showing && !states.error && !artifact.stopped
  const tocWidth = useTocWidth((s) => s.width)
  const leftCard = useMemo(
    () =>
      showing && isDocument
        ? docHeadings >= MIN_TOC_HEADINGS
          ? {
              title: (
                <>
                  {t('outline.short')}
                  <small className="ads-count">{t('outline.count', { count: docHeadings })}</small>
                </>
              ),
              width: place.where === 'panel' ? PAGES_CARD_W : undefined,
              resizable:
                place.where === 'main'
                  ? {
                      width: tocWidth,
                      onCommit: setTocWidth,
                      onReset: resetTocWidth,
                    }
                  : undefined,
              pop: place.where === 'panel',
              // Collapsed by default so the TOC does not crowd document body width.
              byDefault: false,
              open: rightKey !== null ? false : state.left,
              onOpenChange: (open: boolean) => {
                // The Outline comes back in place of a right card at every width.
                if (open && rightKey !== null) {
                  closeRight(() => setViewerState(id, { left: true }))
                  return
                }
                setViewerState(id, { left: open })
              },
            }
          : null
        : showing && docShown
          ? {
              title: doc ? (
                <>
                  {t('pages.title')}
                  <small className="ads-count">
                    {t('pages.heading', {
                      pages: t('pages.chipTotal', { count: doc.canvases.length }),
                      frames: t('pages.frames', { count: doc.pages.length }),
                    })}
                  </small>
                </>
              ) : (
                t('pages.title')
              ),
              width: PAGES_CARD_W,
              pop: true,
              // Never open over the canvas by itself; open/closed is remembered per artifact.
              byDefault: false,
              open: state.left,
              onOpenChange: (open: boolean) => setViewerState(id, { left: open }),
            }
          : showing && isDeck && place.where === 'panel' && deck && deck.slides.length > 0
            ? {
                title: (
                  <>
                    {t('deck.slides')}
                    <small className="ads-count">
                      {t('card.slides', { count: deck.slides.length })}
                    </small>
                  </>
                ),
                width: SLIDES_CARD_W,
                pop: true,
                byDefault: false,
                open: state.left,
                onOpenChange: (open: boolean) => setViewerState(id, { left: open }),
              }
            : opening && summary && kind !== 'web' && kind !== 'slides'
              ? {
                  title: kind === 'document' ? t('outline.short') : t('pages.title'),
                  byDefault: false,
                  open: state.left,
                  onOpenChange: (open: boolean) => setViewerState(id, { left: open }),
                }
              : null,
    [
      opening,
      summary,
      kind,
      showing,
      isDocument,
      isDeck,
      deck,
      docHeadings,
      rightKey,
      closeRight,
      place.where,
      docShown,
      doc,
      tocWidth,
      state.left,
      id,
      t,
    ],
  )

  // A web page's HTML files, the entry first, when it has more than one.
  const htmlFiles =
    showing && kind === 'web' && shown
      ? [...shown.paths]
          .filter(isWebPageFile)
          .sort((a, b) =>
            a === ARTIFACT_ENTRY ? -1 : b === ARTIFACT_ENTRY ? 1 : a.localeCompare(b),
          )
      : []
  const currentFile = shown ? resolveWebPageFile(state.file, shown.paths) : ARTIFACT_ENTRY
  const files: BarFiles | null =
    htmlFiles.length > 1
      ? {
          current: currentFile,
          count: htmlFiles.length,
          items: htmlFiles.map((file) => ({
            label: file,
            description:
              writing?.live && writing.place?.kind === 'file' && writing.place.path === file
                ? t('viewer.writing.row')
                : undefined,
            checked: file === currentFile,
            onSelect: () => setViewerState(id, { file: normalizeWebPageFile(file) }),
          })),
        }
      : null

  const switcher = useSwitcher(summary, place.where === 'main')
  const panelPlace: PanelPlace | null = panel
    ? canvasPlace
      ? canvasPlace
      : page
        ? { kind: 'legacy-canvas', page }
        : files
          ? { kind: 'web', files }
          : showing && isDocument && shownDocSection
            ? { kind: 'document', section: shownDocSection }
            : showing && isDeck && deck && deck.slides.length > 0
              ? (() => {
                  const n = Math.min(Math.max(1, deckSlide), deck.slides.length)
                  const slide = deck.slides[n - 1]!
                  return {
                    kind: 'slides',
                    title: slideName(slide),
                    current: n,
                    count: deck.slides.length,
                  }
                })()
              : null
    : null
  const versionTone: 'earlier' | 'new' | null =
    earlier !== null && head !== null
      ? 'earlier'
      : latest &&
          ((changeWalk.arrived && !walk?.dismissed) ||
            (!!walk && !walk.dismissed && walk.range.to === head))
        ? 'new'
        : null
  const webBrowser =
    !isWeb && shown
      ? () =>
          void window.kettu.artifacts
            .openExternal(artifactRefOf(id), shown.version)
            .catch((error: unknown) => console.error(`Could not open ${id}`, error))
      : null
  const panelSessionId = panel ? panelSession(panel.panel) : null
  const showBackButton = shouldShowViewerBackButton(place.where)
  const mainBack = useViewStore((s) =>
    place.where === 'main' && s.main.kind === 'artifact' ? s.main.back : null,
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
    return task ? !task.archivedAt : !s.loaded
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
  const handleMainBack = () => {
    const current = useViewStore.getState().main
    const back = current.kind === 'artifact' ? current.back : null
    if (back && back.kind !== 'launch' && canShow(back)) {
      backTo(back, closeArtifact)
    } else {
      openArtifacts({ reset: true })
    }
  }
  const onReference =
    panel && summary
      ? () => {
          const draft =
            currentComposerTarget(panel.panel)?.draft ??
            panelSessionId ??
            newSessionDraftId({
              projectPath: newSessionPanelPath(panel.panel) ?? panel.projectPath,
              noProject: isNewSessionNoProjectPanel(panel.panel),
              hostId: onHost,
            })
          attachArtifactToDraft(draft, toAttachedArtifact(summary))
        }
      : undefined
  const barProps: BarProps = {
    where: place.where,
    kind,
    title,
    switcher,
    onBack: showBackButton ? handleMainBack : null,
    backLabel: showBackButton ? mainBackLabel : undefined,
    files,
    version: shown
      ? {
          number: shown.version,
          at: versions?.find((v) => v.version === shown.version)?.createdAt ?? null,
        }
      : null,
    versionTone,
    headVersion: head,
    panelPlace,
    web:
      panel && webPage && shown
        ? {
            id,
            scale: webScale,
            onReload: artifact.stopped ? artifact.restart : artifact.reload,
            onBrowser: webBrowser,
            errors: webErrors,
            onCopyErrors: () => copyPageErrors(webErrors),
            agent: sheetAgent,
            canAsk: latest,
          }
        : null,
    historyOpen: rightKey === 'history',
    onVersion: toggleHistory,
    mode,
    onMode: setMode,
    comments: threads?.filter((thread) => thread.resolvedAt === null).length ?? 0,
    modesOff: !showing
      ? t('viewer.modes.off')
      : states.inTrash || states.gone
        ? t('viewer.modes.deleted')
        : earlier !== null
          ? t('viewer.modes.earlier', { version: head })
          : null,
    editOff: offline
      ? hostName
        ? t('viewer.offline.editPaused', { host: hostName })
        : t('viewer.offline.editPausedLocal')
      : null,
    presence: showing ? (
      <PresenceFaces
        agents={panel ? agents.slice(0, 3) : agents}
        presence={artifact.presence}
        pageName={(pageId) =>
          pageId ? (doc?.pages.find((p) => p.id === pageId)?.name ?? null) : null
        }
        following={followingNow}
        onFollow={setFollowing}
        visitors={visitors}
      />
    ) : null,
    presenceItems: showing ? presenceItems : [],
    onChat:
      place.where === 'main' && chatSession
        ? () => openSessionWithArtifact(chatSession.id, chatSession.projectPath, id)
        : null,
    onPresent: showing && !states.gone && (shown?.canvas || (isDeck && deck)) ? present : null,
    onOpenMain: panel ? () => openArtifact(id) : null,
    share:
      showing && shown && shares && !states.gone && !states.inTrash
        ? {
            id,
            title,
            shown: shown.version,
            head: head ?? shown.version,
            canvas: shown.canvas !== null,
            latest,
          }
        : null,
    exporting:
      showing && shown && summary && !summary.deletedAt ? (
        <ArtifactExport
          id={id}
          title={title}
          version={shown.version}
          latest={latest}
          files={shown.files}
          type={summary.type}
          canvas={shown.canvas !== null}
          project={summary.scratch ? null : summary.project}
          projectFile={summary.projectFile ?? null}
          officeFile={summary.officeFile ?? null}
          sheet={isBook ? bookSheet : undefined}
          size={panel ? 'sm' : 'md'}
          onDownloadPng={renders && !shown.canvas ? () => downloadPng(null) : undefined}
        />
      ) : null,
    menu: summary
      ? {
          target: {
            id,
            title,
            version: shown?.version ?? summary.version,
            latest: earlier === null,
            versions: summary.version,
            files: shown?.files ?? summary.files,
            sessionId: summary.sessionId,
            kind: artifactKind(summary),
            project: summary.project,
            scratch: summary.scratch,
            deletedAt: summary.deletedAt,
            type: summary.type,
            officeFile: summary.officeFile ?? null,
            ...(isBook && { sheet: bookSheet }),
          },
          options: {
            onReference,
            onReload: artifact.reload,
            historyOpen: rightKey === 'history',
            onVersionHistory: toggleHistory,
            onDeleted: place.where === 'main' ? handleMainBack : undefined,
            onDownloadPng: renders && shown && !shown.canvas ? () => downloadPng(null) : undefined,
          },
        }
      : null,
    slot: {
      hostId: onHost,
      facts:
        showing && shown && summary && !summary.deletedAt && !states.gone
          ? { types: slotArtifactType(summary.type ?? null, !!shown.canvas) }
          : null,
      subject: () => ({ kind: 'artifact', id }),
      sessionId: panelSessionId ?? chatSession?.id,
    },
  }
  const bar = <ViewerBar {...barProps} />

  const shell = (
    <ArtifactShell
      where={place.where}
      bar={bar}
      layout={layout}
      ground={ground}
      left={leftCard}
      right={shellRight}
      expanded={maximized}
      corner={<ViewerCorner {...barProps} />}
      start={panel ? null : (chip ?? (page ? <PageCrumb page={page} /> : null))}
    >
      <div ref={area} className="avs-stage" data-fault={states.gone ? 'deleted' : undefined}>
        {showing && <AgentCursorStyles />}
        {body}
        {followLayer}
        {showing && tools.overlay}
      </div>
      {/* A sheet's pill stands in its formula bar, between the address and the mode. */}
      {pill &&
        (isBook && sheetPill ? (
          createPortal(pill, sheetPill)
        ) : (
          <ViewerSlot slot="pill">{pill}</ViewerSlot>
        ))}
      {converted && latest && doc && (
        <ConvertedNote
          pages={doc.canvases.length}
          frames={doc.pages.length}
          undoing={undoingConvert}
          onUndo={() => {
            setUndoingConvert(true)
            restoreVersion(id, converted.from, converted.to)
              .then(
                () => {
                  setConverted(null)
                  liveCanvas.reload()
                },
                (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
              )
              .finally(() => setUndoingConvert(false))
          }}
          onClose={() => setConverted(null)}
        />
      )}
      {isBook && sheetEnd && createPortal(<ViewerCorner {...barProps} inline />, sheetEnd)}
      {opening && (
        <>
          <ViewerSlot slot="left">
            <SkeletonRows nested={kind === 'canvas'} />
          </ViewerSlot>
          {!(panel && kind === 'web') && (
            <OpeningDock
              kind={
                kind === 'canvas' || kind === 'slides'
                  ? 'canvas'
                  : kind === 'document'
                    ? 'document'
                    : 'web'
              }
            />
          )}
        </>
      )}
    </ArtifactShell>
  )

  return (
    <div ref={frame} className="contents">
      {panel ? (
        <PaneBody aria-label={title || undefined} className="avs-pane">
          {shell}
        </PaneBody>
      ) : (
        <div data-kettu-region="artifact" className="avs-main">
          {shell}
        </div>
      )}
      {presenting !== null && url && isDeck && deck && (
        <DeckPresent
          artifactId={id}
          url={url}
          deck={deck}
          title={title}
          start={Number(presenting) || 1}
          onExit={(last) => {
            setDeckSlide(id, last)
            setPresenting(null)
          }}
        />
      )}
      {presenting !== null && url && shown && !isDeck && (
        <CanvasPresent
          artifactId={id}
          url={url}
          shown={shown}
          title={title}
          sheets={canvasSheets(
            docShown ? doc : null,
            shown.canvas?.pages ?? null,
            pageName ?? (() => title),
            title,
          )}
          start={presenting}
          onExit={() => setPresenting(null)}
        />
      )}
    </div>
  )
}

/** Said once after an old canvas was converted to pages; Undo restores the version before. */
function ConvertedNote({
  pages,
  frames,
  undoing,
  onUndo,
  onClose,
}: {
  pages: number
  frames: number
  undoing: boolean
  onUndo: () => void
  onClose: () => void
}) {
  const { t } = useTranslation('artifacts')
  return (
    <div role="status" className="k-cv-note">
      <Icon icon={Layers01Icon} size={15} />
      <span>
        <b>{t('pages.converted')}</b>{' '}
        {t('pages.convertedText', {
          pages: t('pages.chipTotal', { count: pages }),
          frames: t('pages.frames', { count: frames }),
        })}
      </span>
      <span aria-hidden className="k-cv-note__rule" />
      <button type="button" className="k-cv-note__undo" disabled={undoing} onClick={onUndo}>
        {t('pages.undoConvert')}
      </button>
      <button
        type="button"
        className="k-cv-note__close"
        aria-label={t('pages.closeNote')}
        title={t('pages.closeNote')}
        onClick={onClose}
      >
        <Icon icon={Cancel01Icon} size={14} />
      </button>
    </div>
  )
}

/** The room the pill and the dock take over a canvas of one file, which its fit keeps clear. */
const PILL_ROOM = 56
/** The Pages card of a canvas document, a little wider than the other kinds' left cards. */
const PAGES_CARD_W = 288
/** The Slides navigator card in the side panel. */
const SLIDES_CARD_W = 200
const DOCK_ROOM = 48

/**
 * The pill at the content's top: what shows instead of the latest version, or what happens to the
 * whole artifact, and what to do. `mark` takes the dot's place; a quiet action is a ghost button.
 */
function Pill({
  lead,
  rest,
  mark,
  keepRest = false,
  actions,
}: {
  lead: string
  rest: React.ReactNode
  mark?: React.ReactNode
  /** Keep the rest when narrow too, as a short word that something is under way. */
  keepRest?: boolean
  actions: Array<{
    label: string
    busy?: boolean
    restores?: boolean
    quiet?: boolean
    run: () => void
  }>
}) {
  const { tier } = useShell()
  return (
    <div role="status" className="avs-pill__in" data-actions={actions.length > 0 || undefined}>
      {mark ?? <span className="avs-pill__dot" aria-hidden />}
      <span className="avs-pill__text">
        <b>{lead}</b>
        {(keepRest || tier !== 'narrow') && rest}
      </span>
      {actions.map((action, i) => (
        <Button
          key={action.label}
          variant={i === 0 && !action.quiet ? 'secondary' : 'ghost'}
          size="sm"
          icon={action.restores ? <Icon icon={RotateLeft01Icon} size={14} /> : undefined}
          loading={action.busy}
          onClick={action.run}
        >
          {action.label}
        </Button>
      ))}
    </div>
  )
}

/** " · 52 min ago · Three onboarding directions", after "Version 1 of 3". */
function EarlierRest({ createdAt, note }: { createdAt: number; note: string | null }) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  const said = versionNote(note, t)
  return <span>{` · ${longAgo(createdAt, now)}${said ? ` · ${said}` : ''}`}</span>
}

/** " · just now", after "Deleted". */
function DeletedAgo({ deletedAt }: { deletedAt: number }) {
  const now = useNow()
  return <span>{` · ${longAgo(deletedAt, now)}`}</span>
}

/** What the writing pill says: the slide, section or frame the agent holds, else the version. */
function writingLead(
  t: TFunction<['artifacts', 'common']>,
  writer: Writer,
  head: number,
  frames: readonly { id: string; name: string }[] | null,
): string {
  const piece = writer.pieces?.find((p) => p.kind !== 'whole')
  if (piece?.kind === 'slide') {
    return t('viewer.writing.slide', { agent: writer.name, number: piece.number })
  }
  if (piece?.kind === 'frame') {
    const name = frames?.find((f) => f.id === piece.id)?.name
    if (name) return t('viewer.writing.piece', { agent: writer.name, name })
  }
  if (piece?.kind === 'section') {
    return t('viewer.writing.section', { agent: writer.name })
  }
  return t('viewer.writing.version', {
    agent: writer.name,
    version: versionInHand(head, writer.writing),
  })
}

function DaysLeft({ deletedAt }: { deletedAt: number }) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  return <span>{t('viewer.daysLeft', { count: daysLeft(deletedAt, now) })}</span>
}

/** A canvas of one file's dock: its zoom on the overview, or the pages around the one in focus. */
function LegacyCanvasDock({ controls }: { controls: CanvasControls }) {
  const { t } = useTranslation('artifacts')
  const state = useCanvasState(controls)
  const commands = controls.commands
  const focused = state.focused
  return (
    <ViewerSlot slot="dock">
      {focused === null ? (
        <>
          <DockButton
            label={t('canvas.zoomOut')}
            icon={MinusSignIcon}
            disabled={atMinZoom(state.zoom)}
            onClick={() => commands?.zoomStep(-1)}
          />
          <DockButton label={t('canvas.fitAll')} onClick={() => commands?.fitAll()}>
            <span className="avs-dock__pct">
              {t('canvas.zoom', { percent: Math.round(state.zoom * 100) })}
            </span>
          </DockButton>
          <DockButton
            label={t('canvas.zoomIn')}
            icon={PlusSignIcon}
            disabled={atMaxZoom(state.zoom)}
            onClick={() => commands?.zoomStep(1)}
          />
        </>
      ) : (
        <>
          <DockButton
            label={t('canvas.previous')}
            icon={ArrowLeft01Icon}
            disabled={focused === 0}
            onClick={() => commands?.focus(focused - 1)}
          />
          <span className="avs-dock__count">
            {t('canvas.counter', { number: focused + 1, count: state.count })}
          </span>
          <DockButton
            label={t('canvas.next')}
            icon={ArrowRight01Icon}
            disabled={focused === state.count - 1}
            onClick={() => commands?.focus(focused + 1)}
          />
          <DockRule />
          <DockButton
            label={t('canvas.backToCanvas')}
            icon={ArrowShrink01Icon}
            onClick={() => commands?.focus(null)}
          />
        </>
      )}
    </ViewerSlot>
  )
}
/** The dock while the content loads: what its kind will offer, dimmed and out of reach. */
function OpeningDock({ kind }: { kind: 'canvas' | 'document' | 'web' }) {
  const { t } = useTranslation('artifacts')
  const none = () => {}
  const { tier, leftCard: left } = useShell()
  const narrow = tier === 'narrow'
  const ask = (
    <>
      <DockRule />
      <DockButton label={t('ask.whole')} icon={SparklesIcon} disabled onClick={none}>
        {t('ask.short')}
      </DockButton>
    </>
  )
  return (
    <ViewerSlot slot="dock">
      {kind === 'document' && left && (
        <>
          <DockButton
            label={t('outline.title')}
            icon={LeftToRightListDashIcon}
            pressed={left.shown}
            onClick={() => left.setShown(!left.shown)}
          />
          <DockRule />
        </>
      )}
      <span className="avs-dock__off" aria-disabled>
        {kind === 'canvas' ? (
          <>
            {tier === 'wide' && (
              <DockButton label={t('canvas.fitWidth')} disabled onClick={none}>
                {t('canvas.fitWidth')}
              </DockButton>
            )}
            <DockButton label={t('canvas.zoomOut')} icon={MinusSignIcon} disabled onClick={none} />
            <span className="avs-dock__pct">{t('canvas.zoom', { percent: 100 })}</span>
            <DockButton label={t('canvas.zoomIn')} icon={PlusSignIcon} disabled onClick={none} />
          </>
        ) : kind === 'document' ? (
          <>
            {!narrow && (
              <DockButton label={t('doc.smaller')} icon={MinusSignIcon} disabled onClick={none} />
            )}
            <span className="avs-dock__pct">{t('doc.size', { percent: 100 })}</span>
            {!narrow && (
              <DockButton label={t('doc.larger')} icon={PlusSignIcon} disabled onClick={none} />
            )}
            {!narrow && ask}
          </>
        ) : (
          <>
            <DockButton label={t('sheet.width.label')} disabled onClick={none}>
              {t('sheet.width.fill')}
            </DockButton>
            <DockRule />
            <DockButton
              label={t('viewer.reload')}
              icon={ArrowReloadHorizontalIcon}
              disabled
              onClick={none}
            />
            {!narrow && (
              <DockButton
                label={t('viewer.openInBrowser')}
                icon={LinkSquare02Icon}
                disabled
                onClick={none}
              />
            )}
            {!narrow && ask}
          </>
        )}
      </span>
    </ViewerSlot>
  )
}

/** A document's or a deck's dock: asking an agent about the whole of it. */
function AskDock({ onAsk }: { onAsk: () => void }) {
  const { t } = useTranslation('artifacts')
  return (
    <ViewerSlot slot="dock">
      <DockButton label={t('ask.whole')} icon={SparklesIcon} onClick={onAsk}>
        {t('ask.short')}
      </DockButton>
    </ViewerSlot>
  )
}
