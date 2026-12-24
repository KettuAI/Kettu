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
  ArrowDown01Icon,
  CheckListIcon,
  Comment01Icon,
  FlowchartIcon,
  FunctionIcon,
  GitCompareIcon,
  Heading01Icon,
  Heading02Icon,
  Heading03Icon,
  InformationCircleIcon,
  LeftToRightListBulletIcon,
  LeftToRightListNumberIcon,
  Link01Icon,
  MinusSignIcon,
  PlusSignIcon,
  QuoteDownIcon,
  Redo02Icon,
  SourceCodeIcon,
  TableIcon,
  TextBoldIcon,
  TextFontIcon,
  TextIcon,
  TextItalicIcon,
  TextStrikethroughIcon,
  Undo02Icon,
  CodeIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useReducedMotionConfig } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { findParagraph, paragraphPlace } from '@shared/artifact-changes'
import type { CommentAnchor, CommentThread } from '@shared/artifact-comments'
import { DOCUMENT_ENTRY } from '@shared/artifact-document-anchors'
import { isImagePath } from '@shared/artifact-document'
import { ARTIFACT_ENTRY, artifactFileType } from '@shared/artifact-files'
import type { ArtifactPlace } from '@shared/artifact-links'
import {
  DOC_TRACKED,
  type DocAsk,
  type DocBox,
  type DocHeading,
  type DocReport,
  type DocState,
  type DocWriting,
} from '@shared/artifact-runtime/document-sheet'
import { diagramRefKey, type DiagramRef } from '@shared/diagram-embed'
import { DARK_PALETTE, LIGHT_PALETTE } from '@shared/diagram/palette'
import { diagramSvg } from '@shared/diagram/svg'
import { MIN_TOC_HEADINGS, findActiveHeadingId } from '@shared/markdown-toc'
import { RUNTIME_VERSION, snippet } from '@shared/artifact-runtime/page-messages'
import {
  clampArtifactScrollPosition,
  isArtifactScrollRestoreSettled,
  shouldRestoreArtifactScroll,
  type ArtifactScrollPosition,
  type ArtifactScrollTarget,
} from '@shared/artifact-scroll'
import { Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { openPicture } from '@renderer/features/session/markdown/open-picture'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { useDark } from '@renderer/hooks/use-dark'
import { copyOrTell } from '@renderer/lib/clipboard'
import { host } from '@renderer/lib/host'
import { formatShortcut } from '@renderer/lib/platform'
import { DOC_SIZES, setDocSize, useDocSize } from '@renderer/stores/artifact-doc-size'
import { closeViewer, openViewer, useViewerStore } from '@renderer/stores/viewer'
import { ArtifactIframe } from './artifact-iframe'
import { useFollowScroll, type AgentFollow } from './agent-follow-model'
import { dropUnsaved, useArtifactUnsavedStore } from '@renderer/stores/artifact-unsaved'
import {
  saveArtifactScroll,
  savedArtifactScroll,
  type ViewerMode,
} from '@renderer/stores/artifact-viewer'
import { CommentPin } from './comment-pin'
import { useCommentSurface } from './comment-surface-context'
import { commentPinState, matchingOpenThread, threadNumbers } from './comment-threads'
import { FrameLink } from './frame-link'
import { useModeKeys } from './mode-keys'
import { OutlineCard } from './outline-card'
import type { PlaceAsk, SheetWalk } from './change-walk'
import type { SheetAgent } from './page-sheet'
import { Waiting } from './page-frame'
import { sheetSave } from './sheet-save'
import { useSheetUnsaved } from './unsaved'
import { CLIENT } from './viewer-edits'
import { useFrameKept } from './use-frame-kept'
import { useDocParagraphs } from './use-doc-paragraphs'
import { useEmbeddedDiagrams } from './use-embedded-diagrams'
import { DiagramPicker } from './diagram-picker'
import { framePageUrl, type ShownVersion } from './use-artifact'
import {
  DockButton,
  DockMenu,
  DockRule,
  ViewerDock,
  ViewerZoom,
  type DockAsk,
  type DockTool,
} from './viewer-dock'
import { useBarSave, useShell } from './viewer-shell-context'
import { columnPlace, useCardGlide } from './card-room'
import './document-sheet.css'

/** The reading column, and the room on either side of it in the main area and in the side panel. */
const COLUMN = 720
const PAD = 64
const PAD_COMPACT = 28
/** Where a heading lands when the sheet is scrolled to it, under the floating controls. */
const LAND = 64
/** The most paragraphs of the section on screen whose places are tracked to tell where it is. */
const HERE_TRACKED = 80
/** What the caret keeps clear of: a notice at the top and the tools at the foot. */
const CARET_TOP = 64
const CARET_BOTTOM = 96
/** Room under a revealed block, so the line the caret is on after it stays clear of the tools. */
const REVEAL_BOTTOM = 148
/** The foot of the sheet the dock and the Follow chip cover. */
const DOCK_ROOM = 96
/** The room between two pins on one block. */
const PIN_GAP = 28
/** The most a comment opened under a block is wide. */
const POP_WIDTH = 560

/** What the sheet does with comments, which the viewer's comment tools take over from here. */
export interface DocComments {
  threads: CommentThread[] | null
  /** Whether pins show. */
  shown: boolean
  /** Whether the host anchors threads on a document's blocks; an older one takes the page alone. */
  blocks: boolean
  /** The comment being written under a block, pinned to `anchor`, until it saves or `close`. */
  draft: (anchor: CommentAnchor, close: () => void) => ReactNode
  /** What opens under a block for one of its threads, numbered as its pin. */
  thread: (
    thread: CommentThread,
    number: number,
    close: () => void,
    onNewThread?: (() => void) | null,
  ) => ReactNode
}

/** A box in the window, for a popover beside it. */
export type WindowBox = { left: number; top: number; right: number; bottom: number }

/** How a typed change is saving, as the document reports it. */
type Save = Extract<DocReport, { t: 'save' }>
type Format = Extract<DocReport, { t: 'format' }>

interface Draft {
  at: number
  tag: string
  text: string
  box: DocBox
  /** The words selected, which the frame marks while the comment is written. */
  quote: string | null
  /** Words are written in it, so nothing but its own buttons closes it. */
  typed?: boolean
}

/** A document's sections as the bar offers them, and the way to one. */
export interface DocOutline {
  sections: readonly { slug: string; text: string }[]
  /** The one on screen, from 0. */
  current: number
  go: (index: number) => void
}

type Selection = Extract<DocReport, { t: 'select' }> & { at: number }

const EMPTY_DIAGRAM_REFS: readonly DiagramRef[] = []

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

/**
 * A document artifact on paper that fills the viewer: the document's own editor in a frame as tall
 * as the document, scrolled here, so the pins in its margin, a comment under a block and the bar
 * over selected words lie on the page with it. Edit types straight into the document, View only
 * reads it, and a click in Comment comments on a block. The viewer reports
 * its layout, the caret and the words selected; nothing it reports is more than data.
 */
export function DocumentSheet({
  id,
  panel,
  url,
  shown,
  title,
  reloads,
  since,
  latest,
  mode,
  onMode,
  walk,
  asked,
  onAsked,
  comments,
  agent,
  ask: askAgent,
  onAsk,
  onOutline,
  focusThread,
  writing = null,
  follow = null,
  byline,
  onComments,
  onTyped,
  onHere,
  skipInitialRestore = false,
  project = null,
  onOpenDiagram,
}: {
  id: string
  /** Session or panel identifier used to isolate saved scroll positions. */
  panel: string
  url: string
  shown: ShownVersion
  title: string
  reloads: number
  since: number
  latest: boolean
  mode: ViewerMode
  onMode: (mode: ViewerMode) => void
  /** What changed, which the sheet marks and the viewer's pill walks. */
  walk: SheetWalk | null
  /** A section or a changed passage to bring into view, until it is. */
  asked: PlaceAsk | null
  onAsked: (seq: number) => void
  comments: DocComments
  agent: SheetAgent | null
  /** Asking an agent, last among the tools. */
  ask: DockAsk | null
  /** Asks the agent about the document, or about the words or block in `anchor`, beside `at`. */
  onAsk: ((anchor: CommentAnchor | null, at: WindowBox | null) => void) | null
  /** The document's sections and the one on screen, for the bar; null when it has too few. */
  onOutline: (outline: DocOutline | null) => void
  /** A thread chosen in the comments card, to open under its block and scroll to. */
  focusThread: { thread: string; seq: number } | null
  /** An agent writing it: the section it holds, the tag's words and its cursor. */
  writing?: DocWriting | null
  /** The agent writing it, for Follow. */
  follow?: AgentFollow | null
  /** The line under the title. */
  byline: string[]
  /** Opens or closes the comments card. */
  onComments: () => void
  /** The first change typed in it saves. */
  onTyped: () => void
  /** The section and paragraph on screen, for this device to come back to; null at the top. */
  onHere?: (place: ArtifactPlace | null) => void
  /** True when an explicit open or anchor request takes precedence over saved scroll restoration. */
  skipInitialRestore?: boolean
  /** The document's project folder (or scratch folder), used to scope embedded diagrams. */
  project?: string | null
  /** Opens a referenced diagram artifact, optionally landing on a specific page. */
  onOpenDiagram?: (diagramId: string, page?: string) => void
}) {
  const { t } = useTranslation('artifacts')
  const { tier, leftCard, insets } = useShell()
  const surface = useCommentSurface()
  const reduce = useReducedMotionConfig()
  const dark = useDark()
  const root = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const [room, setRoom] = useState(0)
  const size = useDocSize(id)
  const compact = tier === 'narrow'
  const version = shown.version
  const editing = latest && mode === 'edit'

  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const resizeDefer = createShellResizeDeferrer(el, () => {
      setRoom(Math.round(el.clientWidth))
    })
    const observer = new ResizeObserver(([entry]) => {
      if (resizeDefer.defer()) return
      if (entry) setRoom(Math.round(entry.contentRect.width))
    })
    observer.observe(el)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [])
  const walked = !!walk && latest && version === walk.to
  const marking = walked && walk.marking
  const docParagraphs = useDocParagraphs(id, version)
  const paragraphs = docParagraphs?.paragraphs ?? null
  const embeddedDiagrams = useEmbeddedDiagrams(
    id,
    project,
    docParagraphs?.diagrams ?? EMPTY_DIAGRAM_REFS,
  )
  const [diagramPickerOpen, setDiagramPickerOpen] = useState(false)
  const {
    frame: width,
    left: textLeft,
    width: textWidth,
    pad,
  } = columnPlace(room || 1280, insets.right, COLUMN, compact ? PAD_COMPACT : PAD)
  useCardGlide(content, insets.right, { left: textLeft, top: 0, size: 1 })

  // A document opens ready to type in.
  const opened = useRef(false)
  useEffect(() => {
    if (opened.current || !latest) return
    opened.current = true
    if (mode !== 'edit') onMode('edit')
  }, [latest, mode, onMode])

  // What the viewer reported last.
  const [layout, setLayout] = useState<Extract<DocReport, { t: 'layout' }> | null>(null)
  const [view, setView] = useState({ top: 0, height: 0, scrollHeight: 0 })
  const [embedded, setEmbedded] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [openThread, setOpenThread] = useState<string | null>(null)
  // An empty comment box goes with the mode it was opened in.
  const [draftMode, setDraftMode] = useState(mode)
  if (draftMode !== mode) {
    setDraftMode(mode)
    if (draft && !draft.typed) setDraft(null)
  }
  const [selection, setSelection] = useState<Selection | null>(null)
  const selectionRef = useRef<Selection | null>(null)
  useEffect(() => {
    selectionRef.current = selection
  }, [selection])
  const pictureReq = useRef(0)
  useEffect(() => {
    return () => {
      pictureReq.current += 1
    }
  }, [])
  const [format, setFormat] = useState<Format | null>(null)
  const [save, setSave] = useState<Save | null>(null)
  const { place, frameKept, frame, renewFrame } = useFrameKept(id, 'document')
  const [loaded, setLoaded] = useState(false)
  // A change typed that did not confirm saved before the viewer was left, to verify or restore.
  const kept = useArtifactUnsavedStore((s) => {
    const failed = s.byId[id]?.document
    if (failed?.kind === 'document') return failed.from === frame ? null : failed.kept
    return s.pendingDocuments[id] ?? null
  })

  // The document's frame, loaded once for the artifact; versions come in through the viewer.
  const origin = url.slice(0, -1)
  const [src] = useState(() => `${framePageUrl(url, shown)}?theme=${dark ? 'dark' : 'light'}`)
  const link = useMemo(() => new FrameLink(origin, () => {}), [origin])
  useModeKeys(link)
  const [prevReloads, setPrevReloads] = useState(reloads)
  if (reloads !== prevReloads) {
    setPrevReloads(reloads)
    setEmbedded(false)
    setLayout(null)
    setLoaded(false)
  }
  const ask = useCallback(
    (what: DocAsk) => {
      if (what === 'diagram') {
        setDiagramPickerOpen(true)
        return
      }
      link.post({ v: RUNTIME_VERSION, kind: 'select-doc-do', do: what })
    },
    [link],
  )
  useEffect(() => {
    link.post({ v: RUNTIME_VERSION, kind: 'select-diagrams', diagrams: embeddedDiagrams.snapshots })
  }, [link, embeddedDiagrams.snapshots])
  const { reportSaveState, resetUnsaved } = useSheetUnsaved({
    id,
    slot: 'document',
    version: Math.max(version, save?.version ?? 0),
    failed: !!save && ['failed', 'conflict', 'refused'].includes(save.state),
    onRetry: () => ask('retry'),
    onDiscard: () => {
      frameKept.reset()
      setSave(null)
      dropUnsaved(id, 'document')
    },
  })
  const attachFrame = useCallback((el: HTMLIFrameElement | null) => link.attach(el), [link])
  const handlePortReady = useCallback(() => {
    renewFrame()
    link.loaded()
  }, [link, renewFrame])
  const handleLoaded = useCallback(() => setLoaded(true), [])

  // What changed, and Changes, which shows its earlier words in the text.
  const passages = useMemo(
    () => (walk?.changes.kind === 'sections' && walked ? walk.changes.passages : []),
    [walk, walked],
  )
  const [changesOn, setChangesOn] = useState(false)
  // The block landed on: a changed passage the pill walks to, or a heading a link names.
  const [step, setStep] = useState<number | null>(null)
  // Another walk starts with Changes off.
  const walkKey = walk ? `${walk.from}:${walk.to}` : null
  const [stepsOf, setStepsOf] = useState(walkKey)
  if (stepsOf !== walkKey) {
    setStepsOf(walkKey)
    setStep(null)
    setChangesOn(false)
  }
  const changedSlugs = useMemo(
    () => new Set(passages.map((p) => p.section).filter((s) => s !== null)),
    [passages],
  )

  // Pins: threads on the document's blocks matching the active tab (open or resolved).
  const openPins = useMemo(() => {
    if (!comments.shown || !latest) return []
    const all = comments.threads ?? []
    return all.filter(
      (thread) =>
        thread.resolvedAt === null &&
        thread.anchor.path === DOCUMENT_ENTRY &&
        thread.anchor.offset !== null &&
        !thread.anchor.missing,
    )
  }, [comments.shown, comments.threads, latest])
  const pins = useMemo(() => {
    if (!comments.shown || !latest) return []
    const all = comments.threads ?? []
    const numbers = threadNumbers(all)
    return all
      .filter((thread) =>
        surface.showResolved ? thread.resolvedAt !== null : thread.resolvedAt === null,
      )
      .map((thread) => ({ thread, n: numbers.get(thread.id) ?? 0 }))
      .filter(({ thread }) => {
        const { anchor } = thread
        if (anchor.path !== DOCUMENT_ENTRY || anchor.offset === null) return false
        return !anchor.missing || commentPinState(thread, surface.activeThreadIds) !== 'gone'
      })
  }, [comments.shown, comments.threads, latest, surface.showResolved, surface.activeThreadIds])
  const [lastPinPlaces, setLastPinPlaces] = useState<Record<string, { y: number; height: number }>>(
    {},
  )
  const open = pins.find((p) => p.thread.id === openThread) ?? null
  const [keptOpenPlace, setKeptOpenPlace] = useState<{
    id: string
    place: { y: number; height: number }
  } | null>(null)
  const focus = draft?.at ?? open?.thread.anchor.offset ?? null

  // The comment opened under a block takes room there, which the frame leaves open below it.
  const [popHeight, setPopHeight] = useState(0)
  const popObserver = useRef<ResizeObserver | null>(null)
  const popRef = useCallback((el: HTMLDivElement | null) => {
    popObserver.current?.disconnect()
    if (!el) return
    popObserver.current = new ResizeObserver(([entry]) => {
      if (entry) setPopHeight(Math.ceil(entry.borderBoxSize[0]?.blockSize ?? 0))
    })
    popObserver.current.observe(el)
  }, [])
  const roomHeight = focus !== null && popHeight > 0 ? popHeight + 20 : 0

  // A paragraph asked for, by where it starts in the shown version; null when the section no longer
  // has it, and undefined while the version's paragraphs are read.
  const seek = useMemo(() => {
    if (asked?.section === undefined || !asked.paragraph) return null
    if (!docParagraphs || docParagraphs.version !== version) return undefined
    const found = paragraphs ? findParagraph(paragraphs, asked.section, asked.paragraph) : null
    return found ? found.from : null
  }, [asked, docParagraphs, paragraphs, version])
  // The section at the top of the sheet, by every heading, and its paragraphs, whose places tell
  // which of them is on screen.
  const lineY = view.top + LAND + 24
  const screenSection = useMemo(() => {
    let slug: string | null = null
    for (const h of layout?.headings ?? []) if (h.y <= lineY) slug = h.slug
    return slug
  }, [layout, lineY])
  const screenParagraphs = useMemo(
    () =>
      screenSection === null || !paragraphs || docParagraphs?.version !== version
        ? []
        : paragraphs.filter((p) => p.section === screenSection).slice(0, HERE_TRACKED),
    [screenSection, paragraphs, docParagraphs, version],
  )

  const track = useMemo(() => {
    const offsets = new Set<number>()
    for (const pin of pins) offsets.add(pin.thread.anchor.offset!)
    for (const passage of passages) offsets.add(passage.from)
    if (draft) offsets.add(draft.at)
    if (typeof seek === 'number') offsets.add(seek)
    for (const paragraph of screenParagraphs) offsets.add(paragraph.from)
    return [...offsets].slice(0, DOC_TRACKED)
  }, [pins, passages, draft, seek, screenParagraphs])

  const marksFrom = walk?.from ?? 0
  const sectionVersions = useMemo(
    () => (walk && marking ? Object.fromEntries(walk.marks) : undefined),
    [walk, marking],
  )
  const quote = draft?.quote ?? null
  const bylineKey = byline.join('\n')
  useEffect(() => {
    const state: DocState = {
      client: CLIENT,
      embed: embedded,
      pad,
      size,
      theme: dark ? 'dark' : 'light',
      mode: latest ? mode : 'view',
      version,
      track,
      marks:
        marking && passages.length
          ? { from: marksFrom, passages, sections: sectionVersions }
          : null,
      changes: changesOn && marking,
      step,
      focus,
      still: !!reduce,
      writing,
      kept,
      compact,
      room: focus !== null && roomHeight ? { at: focus, height: roomHeight } : null,
      quote,
      byline: bylineKey ? bylineKey.split('\n') : [],
    }
    link.post({ v: RUNTIME_VERSION, kind: 'select-doc', channel: link.channel, state })
  }, [
    link,
    embedded,
    pad,
    size,
    dark,
    latest,
    mode,
    version,
    track,
    marking,
    passages,
    marksFrom,
    sectionVersions,
    changesOn,
    step,
    focus,
    reduce,
    writing,
    kept,
    compact,
    roomHeight,
    quote,
    bylineKey,
  ])

  // The caret kept in sight while typing moves it past the window's edges. Ignore the initial
  // mount selection report from the editor so opening a document never yanks a restored scroll.
  const caretSeen = useRef('')
  const scrollTarget = useMemo<ArtifactScrollTarget>(
    () => ({ panel, artifactId: id, version, page: DOCUMENT_ENTRY }),
    [panel, id, version],
  )
  const latestTargetRef = useRef<ArtifactScrollTarget>(scrollTarget)
  const skipInitialRestoreRef = useRef(skipInitialRestore)
  const initializedPanelRef = useRef<string | null>(null)
  const prevVersionRef = useRef(version)
  const readyToSaveRef = useRef(false)
  const restoreRef = useRef<{
    target: ArtifactScrollPosition
    appliedTop: number | null
    settleTimer: ReturnType<typeof setTimeout> | null
  } | null>(null)
  const lastProgrammaticTopRef = useRef<number | null>(null)
  const clearPendingRestore = useCallback((markReady = true) => {
    const pending = restoreRef.current
    if (pending?.settleTimer) clearTimeout(pending.settleTimer)
    restoreRef.current = null
    if (markReady) readyToSaveRef.current = true
  }, [])
  useLayoutEffect(() => {
    latestTargetRef.current = scrollTarget
    skipInitialRestoreRef.current = skipInitialRestore
  })
  const suppressCaretUntilRef = useRef(0)
  const followCaret = useCallback((box: DocBox) => {
    const sc = scroller.current
    const key = `${box.x}:${box.y}`
    if (!sc || key === caretSeen.current) return
    const initial = caretSeen.current === ''
    caretSeen.current = key
    if (initial || restoreRef.current !== null || Date.now() < suppressCaretUntilRef.current) return
    if (box.y < sc.scrollTop + CARET_TOP) sc.scrollTop = Math.max(0, box.y - CARET_TOP)
    else if (box.y + box.height > sc.scrollTop + sc.clientHeight - CARET_BOTTOM) {
      sc.scrollTop = box.y + box.height - sc.clientHeight + CARET_BOTTOM
    }
  }, [])

  // An edit still on its way to be saved is kept as the frame goes or loads again, since its last
  // save may not get through.
  useEffect(() => {
    frameKept.reset()
    resetUnsaved()
    return () => frameKept.leave(place)
  }, [frameKept, place, reloads, resetUnsaved])

  const typedOnce = useRef(false)
  const onReport = useRef<(doc: DocReport) => void>(() => {})
  useEffect(() => {
    onReport.current = (doc) => {
      switch (doc.t) {
        case 'layout':
          setLayout(doc)
          // Reports reach this window, so the viewer can lay the whole document out for it.
          setEmbedded(true)
          return
        case 'pick': {
          // A double click picks words; in View/Edit their bar offers commenting, while in
          // Comment mode document-viewer already ignores non-collapsed selections synchronously.
          if (mode !== 'comment' && selectionRef.current) return
          selectionRef.current = null
          const existing = comments.blocks
            ? matchingOpenThread(
                comments.threads ?? [],
                {
                  version,
                  path: DOCUMENT_ENTRY,
                  page: null,
                  offset: doc.at,
                  tag: doc.tag,
                  text: doc.text,
                  missing: false,
                },
                openThread,
              )
            : null
          if (existing) {
            setDraft(null)
            setOpenThread(existing.id)
          } else {
            setOpenThread(null)
            setDraft({ at: doc.at, tag: doc.tag, text: doc.text, box: doc.box, quote: null })
          }
          return
        }
        case 'select': {
          const sc = scroller.current
          if (sc && doc.at !== null) {
            const top = sc.scrollTop
            const height = sc.clientHeight
            const scrollHeight = sc.scrollHeight
            setView((prev) =>
              prev.top === top && prev.height === height && prev.scrollHeight === scrollHeight
                ? prev
                : { top, height, scrollHeight },
            )
          }
          const next = doc.at === null ? null : (doc as Selection)
          if (
            next &&
            doc.at !== null &&
            doc.final &&
            mode === 'comment' &&
            latest &&
            comments.blocks
          ) {
            // Comment mode: releasing a text selection opens the comment box directly without
            // needing an extra click on the selection bar, and does not block the next single click.
            selectionRef.current = null
            setSelection(null)
            setOpenThread(null)
            setDraft({
              at: next.at,
              tag: next.tag,
              text: next.text || snippet(next.quote),
              box: next.box,
              quote: snippet(next.quote),
            })
            return
          }
          selectionRef.current = next
          setSelection(next)
          if (next) setDraft((d) => (d && d.quote === null && !d.typed ? null : d))
          return
        }
        case 'format':
          setFormat(doc)
          // Never scroll-follow the caret while a non-empty text selection is active.
          if (doc.caret && !selectionRef.current) followCaret(doc.caret.box)
          return
        case 'diagram': {
          const req = ++pictureReq.current
          void import('@renderer/features/session/markdown/mermaid-render')
            .then(async (mermaid) => {
              const variables = mermaid.readMermaidThemeVariables()
              const result = await mermaid.requestMermaidPicture({
                code: doc.code,
                themeKey: mermaid.mermaidThemeKey(variables),
                variables,
              }).promise
              if (req !== pictureReq.current || 'error' in result) return
              const label = t('doc.blocks.diagram')
              openPicture({
                key: `doc-diagram:${id}:${version}:${req}`,
                xml: result.viewXml ?? result.xml,
                name: label,
                alt: label,
                from: null,
              })
            })
            .catch(() => {})
          return
        }
        case 'image': {
          if (!isImagePath(doc.src) || !shown.paths.has(doc.src)) return
          const req = ++pictureReq.current
          void host('artifacts.file', { id, version, path: doc.src })
            .then(({ bytes, type }) => {
              if (req !== pictureReq.current) return
              const name = doc.src.split('/').pop() ?? doc.src
              openViewer({
                sessionId: null,
                projectPath: null,
                draft: null,
                surface: 'media',
                item: {
                  key: `doc-image:${id}:${version}:${doc.src}`,
                  source: {
                    kind: 'bytes',
                    media: 'image',
                    mimeType: type || artifactFileType(doc.src),
                    data: bytesToBase64(new Uint8Array(bytes)),
                  },
                  name,
                  alt: doc.alt || name,
                },
                from: null,
              })
            })
            .catch(() => {})
          return
        }
        case 'save':
          setSave((prev) =>
            prev &&
            prev.state === 'editing' &&
            doc.state === 'editing' &&
            prev.version === doc.version &&
            prev.undo === doc.undo
              ? prev
              : doc,
          )
          if (!typedOnce.current && doc.state === 'saving') {
            typedOnce.current = true
            onTyped()
          }
          frameKept.report(place, doc)
          reportSaveState(doc.state)
          return
        case 'kept':
          frameKept.long(place, doc.seq, doc.kept)
          return
        case 'copy': {
          // The frame may not write the clipboard, so its code blocks copy through this window.
          const answer = (ok: boolean) =>
            link.post({ v: RUNTIME_VERSION, kind: 'select-doc-copied', id: doc.id, ok })
          void copyOrTell(doc.text).then(answer)
          return
        }
        case 'pick-diagram':
          if (editing) setDiagramPickerOpen(true)
          return
        case 'open-diagram':
          onOpenDiagram?.(doc.id, doc.page)
          return
        case 'expand-diagram': {
          const key = diagramRefKey({ id: doc.id, ...(doc.page ? { page: doc.page } : {}) })
          const snap = embeddedDiagrams.snapshots[key]
          if (snap?.status !== 'ready' || !snap.page) return
          const req = ++pictureReq.current
          const { svg } = diagramSvg(snap.page, dark ? DARK_PALETTE : LIGHT_PALETTE)
          const label = snap.title || t('doc.blocks.diagram')
          openPicture({
            key: `doc-embed-diagram:${id}:${doc.id}:${doc.page ?? ''}:${snap.version ?? 0}:${req}`,
            xml: svg,
            name: label,
            alt: label,
            from: null,
          })
          return
        }
        case 'restore-diagram':
          void embeddedDiagrams.restore(doc.id)
          return
        case 'retry-diagram':
          embeddedDiagrams.retry(doc.id)
          return
        case 'reveal': {
          const sc = scroller.current
          if (!sc) return
          suppressCaretUntilRef.current = Date.now() + 900
          const topPad = CARET_TOP
          const bottomPad = REVEAL_BOTTOM
          const avail = sc.clientHeight - topPad - bottomPad
          let nextTop: number | null = null
          if (doc.box.height > avail) {
            nextTop = Math.max(0, doc.box.y - topPad)
          } else if (doc.box.y < sc.scrollTop + topPad) {
            nextTop = Math.max(0, doc.box.y - topPad)
          } else if (doc.box.y + doc.box.height > sc.scrollTop + sc.clientHeight - bottomPad) {
            nextTop = Math.max(0, doc.box.y + doc.box.height - sc.clientHeight + bottomPad)
          }
          if (nextTop !== null) {
            sc.scrollTo({ top: nextTop, behavior: reduce ? 'auto' : 'smooth' })
          }
          return
        }
      }
    }
  })
  const escape = useRef<() => boolean>(() => false)
  useEffect(() => {
    link.open()
    link.docs((doc) => onReport.current(doc))
    link.keys((key) => {
      if (key !== 'Escape') return
      if (useViewerStore.getState().request !== null) closeViewer()
      else escape.current()
    })
    return () => link.dispose()
  }, [link])

  const outline = useMemo(() => layout?.headings ?? [], [layout])
  const headingCount = outline.length

  // The section on screen: the last heading near the top, or the one picked in the TOC while
  // the sheet stays where the pick took it, which near the end can leave later headings in view.
  const [picked, setPicked] = useState<{ slug: string; top: number } | null>(null)
  const headingPositions = useMemo(() => outline.map((h) => ({ id: h.slug, top: h.y })), [outline])
  const current = useMemo(
    () =>
      findActiveHeadingId(headingPositions, {
        scrollTop: view.top,
        viewportHeight: view.height,
        scrollHeight: view.scrollHeight || (layout?.height ?? 0),
        activationOffset: LAND + 24,
        picked: picked ? { id: picked.slug, targetTop: picked.top } : null,
      }),
    [headingPositions, view.top, view.height, view.scrollHeight, layout?.height, picked],
  )
  const currentIndex = useMemo(() => {
    if (outline.length === 0) return -1
    const idx = current ? outline.findIndex((h) => h.slug === current) : 0
    return idx >= 0 ? idx : 0
  }, [outline, current])
  const sectionsKey = JSON.stringify(outline.map((h) => [h.slug, h.text]))
  const goToSection = useRef<(index: number) => void>(() => {})
  useEffect(() => {
    if (currentIndex < 0 || headingCount < MIN_TOC_HEADINGS) onOutline(null)
    else
      onOutline({
        sections: (JSON.parse(sectionsKey) as [string, string][]).map(([slug, text]) => ({
          slug,
          text,
        })),
        current: currentIndex,
        go: (index) => goToSection.current(index),
      })
  }, [onOutline, sectionsKey, currentIndex, headingCount])
  const scrollFrame = useRef(0)
  const followScroll = useFollowScroll(follow)
  const movedByUser = followScroll.moved
  const syncView = useCallback(() => {
    cancelAnimationFrame(scrollFrame.current)
    scrollFrame.current = requestAnimationFrame(() => {
      const sc = scroller.current
      if (!sc) return
      setView({
        top: sc.scrollTop,
        height: sc.clientHeight,
        scrollHeight: sc.scrollHeight,
      })
    })
  }, [])
  const onScroll = useCallback(() => {
    const sc = scroller.current
    if (!sc) return
    const pending = restoreRef.current
    if (pending) {
      if (pending.appliedTop === null) {
        syncView()
        return
      }
      if (Math.abs(sc.scrollTop - pending.appliedTop) <= 2) {
        syncView()
        return
      }
      clearPendingRestore(true)
    }
    const programmaticTop = lastProgrammaticTopRef.current
    if (programmaticTop !== null) {
      lastProgrammaticTopRef.current = null
      if (Math.abs(sc.scrollTop - programmaticTop) <= 2) {
        if (readyToSaveRef.current) {
          saveArtifactScroll(latestTargetRef.current, { x: sc.scrollLeft, y: sc.scrollTop })
        }
        syncView()
        return
      }
    }
    movedByUser()
    if (readyToSaveRef.current) {
      saveArtifactScroll(latestTargetRef.current, { x: sc.scrollLeft, y: sc.scrollTop })
    }
    syncView()
  }, [clearPendingRestore, movedByUser, syncView])
  useEffect(() => {
    const sc = scroller.current
    if (!sc) return
    const observer = new ResizeObserver(syncView)
    observer.observe(sc)
    if (sc.firstElementChild) observer.observe(sc.firstElementChild)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(scrollFrame.current)
    }
  }, [syncView, room])

  // A column that gets narrower beside a card breaks its lines anew: the paragraph being read stays
  // where it was on screen.
  const readAt = useRef<{ at: number; part: number; gap: number; until: number } | null>(null)
  const columnWas = useRef(textWidth)
  useLayoutEffect(() => {
    if (columnWas.current === textWidth) return
    columnWas.current = textWidth
    const top = scroller.current?.scrollTop ?? 0
    readAt.current = null
    if (top <= 0 || !layout) return
    // The places come in no order: the one at the view's top, else the nearest to it.
    const off = (p: { y: number; height: number }) => Math.max(p.y - top, top - (p.y + p.height), 0)
    const read = layout.places.reduce<(typeof layout.places)[number] | null>(
      (best, p) => (best === null || off(p) < off(best) ? p : best),
      null,
    )
    if (!read) return
    const part = Math.max(0, Math.min(1, (top - read.y) / Math.max(1, read.height)))
    readAt.current = {
      at: read.at,
      part,
      gap: top - (read.y + part * read.height),
      until: performance.now() + 1000,
    }
  }, [textWidth, layout])
  useLayoutEffect(() => {
    const read = readAt.current
    const sc = scroller.current
    if (!read || !sc || !layout) return
    const now = layout.places.find((p) => p.at === read.at)
    if (!now || performance.now() > read.until) return
    const top = Math.round(now.y + read.part * now.height + read.gap)
    if (Math.abs(sc.scrollTop - top) < 1) return
    sc.scrollTop = top
    lastProgrammaticTopRef.current = sc.scrollTop
    syncView()
  }, [layout, syncView])

  // Queue scroll restoration on initial mount and on panel switches while mounted; in-place
  // version changes keep the current viewport without replaying another version's saved offset.
  useLayoutEffect(() => {
    if (initializedPanelRef.current === null) {
      initializedPanelRef.current = panel
      prevVersionRef.current = version
      const saved = savedArtifactScroll({ panel, artifactId: id, version, page: DOCUMENT_ENTRY })
      if (
        shouldRestoreArtifactScroll({
          saved,
          hasExplicitNavigation: skipInitialRestoreRef.current,
        }) &&
        saved
      ) {
        restoreRef.current = { target: saved, appliedTop: null, settleTimer: null }
      } else {
        clearPendingRestore(false)
      }
      readyToSaveRef.current = false
      return
    }
    if (initializedPanelRef.current !== panel) {
      const sc = scroller.current
      if (readyToSaveRef.current && !restoreRef.current && sc) {
        saveArtifactScroll(
          {
            panel: initializedPanelRef.current,
            artifactId: id,
            version: prevVersionRef.current,
            page: DOCUMENT_ENTRY,
          },
          { x: sc.scrollLeft, y: sc.scrollTop },
        )
      }
      clearPendingRestore(false)
      initializedPanelRef.current = panel
      prevVersionRef.current = version
      if (!skipInitialRestoreRef.current) {
        const saved = savedArtifactScroll({ panel, artifactId: id, version, page: DOCUMENT_ENTRY })
        restoreRef.current = {
          target: saved ?? { x: 0, y: 0 },
          appliedTop: null,
          settleTimer: null,
        }
        readyToSaveRef.current = false
      } else {
        readyToSaveRef.current = true
      }
      return
    }
    if (prevVersionRef.current !== version) {
      const sc = scroller.current
      if (readyToSaveRef.current && !restoreRef.current && sc) {
        saveArtifactScroll(
          {
            panel,
            artifactId: id,
            version: prevVersionRef.current,
            page: DOCUMENT_ENTRY,
          },
          { x: sc.scrollLeft, y: sc.scrollTop },
        )
      }
      prevVersionRef.current = version
      clearPendingRestore(false)
      readyToSaveRef.current = false
    }
  }, [panel, id, version, clearPendingRestore])

  // Apply a pending scroll restore once the target version's embedded layout height is mounted.
  useLayoutEffect(() => {
    const sc = scroller.current
    if (!sc || room <= 0 || !embedded || !layout || layout.version !== version) return
    const pending = restoreRef.current
    if (!pending) {
      readyToSaveRef.current = true
      return
    }
    if (pending.appliedTop !== null && Math.abs(sc.scrollTop - pending.appliedTop) > 2) {
      clearPendingRestore(true)
      return
    }
    const maxY = Math.max(0, Math.max(sc.scrollHeight, layout.height) - sc.clientHeight)
    const clamped = clampArtifactScrollPosition(pending.target, { maxX: 0, maxY })
    sc.scrollTop = clamped.y
    const actualTop = sc.scrollTop
    pending.appliedTop = actualTop
    lastProgrammaticTopRef.current = actualTop
    syncView()
    if (isArtifactScrollRestoreSettled({ x: 0, y: pending.target.y }, { x: 0, y: actualTop })) {
      clearPendingRestore(true)
    } else if (!pending.settleTimer) {
      pending.settleTimer = setTimeout(() => {
        if (restoreRef.current === pending) clearPendingRestore(true)
      }, 1_500)
    }
  }, [room, embedded, layout, version, panel, id, clearPendingRestore, syncView])

  const hasScroller = room > 0
  useEffect(() => {
    if (!hasScroller) return
    const sc = scroller.current
    return () => {
      if (readyToSaveRef.current && !restoreRef.current && sc) {
        saveArtifactScroll(latestTargetRef.current, { x: sc.scrollLeft, y: sc.scrollTop })
      }
    }
  }, [hasScroller])

  useEffect(() => {
    return () => {
      clearPendingRestore(false)
      initializedPanelRef.current = null
    }
  }, [clearPendingRestore])

  useEffect(() => {
    if (!embedded || view.height === 0) return
    link.post({ v: RUNTIME_VERSION, kind: 'select-doc-view', top: view.top, height: view.height })
  }, [link, embedded, view.top, view.height, loaded])

  const placeOf = useCallback(
    (at: number) => layout?.places.find((p) => p.at === at) ?? null,
    [layout],
  )
  // Where this device is in the document: the last paragraph of the section on screen that starts
  // above the line, else the section; nothing above the first heading.
  const hereKey = useMemo(() => {
    if (screenSection === null || view.height === 0) return null
    let found: (typeof screenParagraphs)[number] | null = null
    for (const paragraph of screenParagraphs) {
      const place = placeOf(paragraph.from)
      if (place && place.y <= lineY) found = paragraph
    }
    const place: ArtifactPlace = (found && paragraphPlace(found)) || {
      kind: 'section',
      slug: screenSection,
    }
    return JSON.stringify(place)
  }, [screenSection, screenParagraphs, placeOf, lineY, view.height])
  useEffect(() => {
    onHere?.(hereKey === null ? null : (JSON.parse(hereKey) as ArtifactPlace))
  }, [onHere, hereKey])

  // A box on the sheet's content in the window, read when a popover opens beside it.
  const windowBox = (box: DocBox): WindowBox | null => {
    const rect = content.current?.getBoundingClientRect()
    if (!rect) return null
    const left = rect.left + box.x
    const top = rect.top + box.y
    return { left, top, right: left + box.width, bottom: top + box.height }
  }
  const scrollTo = useCallback(
    (y: number) => {
      clearPendingRestore(true)
      scroller.current?.scrollTo({
        top: Math.max(0, y - LAND),
        behavior: reduce ? 'auto' : 'smooth',
      })
    },
    [clearPendingRestore, reduce],
  )
  // The agent's cursor: whether it is in sight, and in sight again whenever Follow asks.
  const agentAt = layout?.agent ?? null
  const writingSection = writing?.section ?? null
  const sectionName = writingSection
    ? (layout?.headings.find((h) => h.slug === writingSection)?.text ?? null)
    : null
  const onSight = follow?.onSight
  useEffect(() => {
    if (!onSight) return
    if (!agentAt || view.height === 0) return onSight(null, sectionName)
    const sight =
      agentAt.y + agentAt.height < view.top
        ? 'above'
        : agentAt.y > view.top + view.height - DOCK_ROOM
          ? 'below'
          : 'in'
    onSight(sight, sectionName)
  }, [onSight, agentAt, view.top, view.height, sectionName])
  const revealSeq = follow?.reveal ?? ''
  const agentY = agentAt?.y ?? null
  const markRevealed = followScroll.revealed
  useEffect(() => {
    const sc = scroller.current
    if (!revealSeq || agentY === null || !sc) return
    clearPendingRestore(true)
    markRevealed()
    sc.scrollTo({
      top: Math.max(0, agentY - sc.clientHeight / 3),
      behavior: reduce ? 'auto' : 'smooth',
    })
  }, [revealSeq, agentY, reduce, markRevealed, clearPendingRestore])

  const goTo = (heading: DocHeading) => {
    const sc = scroller.current
    if (sc) {
      const top = Math.min(Math.max(0, heading.y - LAND), sc.scrollHeight - sc.clientHeight)
      setPicked({ slug: heading.slug, top })
    }
    scrollTo(heading.y)
  }

  // A thread chosen in the comments card opens under its block, which comes into view once placed.
  const [focusSeen, setFocusSeen] = useState(focusThread?.seq ?? 0)
  if (focusThread && focusSeen !== focusThread.seq) {
    setFocusSeen(focusThread.seq)
    setDraft(null)
    setOpenThread(focusThread.thread)
  }
  const scrolledFor = useRef(0)
  useEffect(() => {
    if (!focusThread || scrolledFor.current === focusThread.seq) return
    const pin = pins.find((p) => p.thread.id === focusThread.thread)
    const place = pin ? placeOf(pin.thread.anchor.offset!) : null
    if (!place) return
    scrolledFor.current = focusThread.seq
    scrollTo(place.y)
  }, [focusThread, pins, placeOf, scrollTo])

  // A place asked for: a changed passage once its place is known, or a section's heading.
  const [askedSeen, setAskedSeen] = useState<{ seq: number; y: number | null } | null>(null)
  if (asked && layout && askedSeen?.seq !== asked.seq) {
    let y: number | null = null
    let at: number | null = null
    let waits = false
    if (asked.at !== undefined) {
      at = asked.at
      y = placeOf(asked.at)?.y ?? null
      // A passage not laid out yet waits for the next layout.
      waits = y === null && passages.some((p) => p.from === asked.at)
    } else if (asked.section !== undefined && seek !== null) {
      // A paragraph waits for the version's paragraphs, then for its place.
      at = seek ?? null
      y = at === null ? null : (placeOf(at)?.y ?? null)
      waits = y === null
    } else if (asked.section !== undefined) {
      const heading = layout.headings.find((h) => h.slug === asked.section)
      if (heading) {
        at = heading.at
        y = heading.y
      }
    }
    if (!waits) {
      setAskedSeen({ seq: asked.seq, y })
      setStep(asked.flash ? at : null)
    }
  }
  const askScrolled = useRef(0)
  useEffect(() => {
    if (!askedSeen || askScrolled.current === askedSeen.seq) return
    askScrolled.current = askedSeen.seq
    if (askedSeen.y !== null) scrollTo(askedSeen.y)
    else clearPendingRestore(true)
    onAsked(askedSeen.seq)
  }, [askedSeen, scrollTo, clearPendingRestore, onAsked])

  // Esc lets go of one layer at a time: the selected words, the comment being written, the thread
  // open, then Changes.
  useEffect(() => {
    escape.current = () => {
      if (selection) setSelection(null)
      else if (draft) setDraft(null)
      else if (openThread) setOpenThread(null)
      else if (changesOn) setChangesOn(false)
      else return false
      return true
    }
  })
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (useViewerStore.getState().request !== null) return
      const active = document.activeElement
      if (active && active !== document.body && !root.current?.contains(active)) return
      if (escape.current()) event.preventDefault()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  // What a comment or a question points at: a block of the document, or the page on older hosts.
  const anchorAt = (at: number, tag: string, text: string): CommentAnchor =>
    comments.blocks
      ? { version, path: DOCUMENT_ENTRY, page: null, offset: at, tag, text, missing: false }
      : {
          version,
          path: ARTIFACT_ENTRY,
          page: null,
          offset: null,
          tag: null,
          text: snippet(text),
          missing: false,
        }

  // A change saved stays said only while typing goes on; one that did not save stays said.
  const [modeWas, setModeWas] = useState(mode)
  if (modeWas !== mode) {
    setModeWas(mode)
    if (mode !== 'edit') setFormat(null)
    if (mode !== 'edit' && save && ['saved', 'editing', 'saving'].includes(save.state))
      setSave(null)
  }

  const commentOn = (
    target: { at: number; tag: string; text: string; box: DocBox },
    words: string | null,
  ) => {
    setSelection(null)
    setOpenThread(null)
    setDraft({
      at: target.at,
      tag: target.tag,
      // Keep the block's leading words in `text` so host re-anchoring across versions matches;
      // keep the selected words in `quote` for display and prompt context.
      text: target.text || (words ? snippet(words) : ''),
      box: target.box,
      quote: words ? snippet(words) : null,
    })
  }

  // A thread opened, or a comment begun, is scrolled into view once laid out under its block.
  const shownAt = draft?.at ?? openThread
  useEffect(() => {
    if (shownAt === null) return
    const frame = requestAnimationFrame(() =>
      content.current
        ?.querySelector('.ads-pop')
        ?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' }),
    )
    return () => cancelAnimationFrame(frame)
  }, [shownAt, reduce])

  const registerWalkHome = surface.registerWalkHome
  const cancelWalkHome = surface.cancelWalkHome
  useEffect(() => {
    registerWalkHome({
      capture: () => scroller.current?.scrollTop ?? 0,
      restore: (snap) => {
        if (typeof snap !== 'number') return
        scroller.current?.scrollTo({ top: snap, behavior: reduce ? 'auto' : 'smooth' })
      },
    })
    return () => registerWalkHome(null)
  }, [registerWalkHome, reduce])

  const pinPlaceSnapshot: Record<string, { y: number; height: number }> = {}
  for (const { thread } of pins) {
    const found = placeOf(thread.anchor.offset!)
    if (found) pinPlaceSnapshot[thread.id] = { y: found.y, height: found.height }
  }
  const hasNewPinPlace = Object.entries(pinPlaceSnapshot).some(
    ([tid, p]) => lastPinPlaces[tid]?.y !== p.y || lastPinPlaces[tid]?.height !== p.height,
  )
  if (hasNewPinPlace) {
    setLastPinPlaces((prev) => ({ ...prev, ...pinPlaceSnapshot }))
  }

  const sheetHeight = embedded && layout ? layout.height : null
  const pinLeft = compact ? textLeft + textWidth + 3 : textLeft + textWidth + 22
  const popWidth = Math.min(textWidth, POP_WIDTH)
  const popStyle = (place: { y: number; height: number }) => ({
    top: place.y + place.height + 10,
    left: textLeft + textWidth - popWidth,
    width: popWidth,
  })

  useEffect(() => {
    goToSection.current = (index) => {
      const heading = outline[index]
      if (heading) goTo(heading)
    }
  })
  const saying =
    latest &&
    save &&
    !(save.state === 'saved' && (save.version === null || save.version < shown.version)) &&
    (editing || save.state !== 'saved')
      ? save
      : null
  const canComment = latest && comments.blocks
  const caret = format?.caret ?? null

  return (
    <div ref={root} className="ads-room" data-compact={compact || undefined}>
      {room > 0 && (
        <div
          ref={scroller}
          className="ads-sheet"
          data-embedded={embedded || undefined}
          onScroll={onScroll}
          onWheel={() => {
            cancelWalkHome()
            if (restoreRef.current) clearPendingRestore(true)
          }}
          onTouchStart={() => {
            cancelWalkHome()
            if (restoreRef.current) clearPendingRestore(true)
          }}
          onPointerDown={() => {
            cancelWalkHome()
            if (restoreRef.current) clearPendingRestore(true)
            if (compact && leftCard?.shown) leftCard.setShown(false)
          }}
        >
          <div
            ref={content}
            className="ads-content"
            style={{ width, ...(sheetHeight !== null && { height: sheetHeight }) }}
          >
            <ArtifactIframe
              iframeRef={attachFrame}
              src={src}
              reloadSeq={reloads}
              title={title}
              onPortReady={handlePortReady}
              onLoad={handleLoaded}
              className="ads-frame"
              dataLoaded={loaded}
            />
            {pins.map(({ thread, n }) => {
              const livePlace = placeOf(thread.anchor.offset!)
              const place = livePlace ?? lastPinPlaces[thread.id] ?? null
              if (!place) return null
              const before = pins.filter(
                (p) => p.thread.anchor.offset === thread.anchor.offset && p.n < n,
              ).length
              const active = openThread === thread.id
              return (
                <CommentPin
                  key={thread.id}
                  thread={thread}
                  n={n}
                  state={commentPinState(thread, surface.activeThreadIds)}
                  held={surface.heldIds.has(thread.id)}
                  active={active}
                  hovered={surface.hoveredThreadId === thread.id}
                  draggable={surface.canRepin && latest && comments.blocks}
                  style={{ left: pinLeft, top: place.y + 4 + before * PIN_GAP }}
                  onOpen={() => {
                    setDraft(null)
                    setOpenThread(active ? null : thread.id)
                  }}
                  onHover={(on) => surface.onHoverThread(on ? thread.id : null)}
                  onDragDrop={async (cx, cy) => {
                    const rect = content.current?.getBoundingClientRect()
                    if (
                      !rect ||
                      cx < rect.left ||
                      cx > rect.right ||
                      cy < rect.top ||
                      cy > rect.bottom
                    ) {
                      surface.warnNowhereToPin()
                      return false
                    }
                    const y = cy - rect.top
                    const blockByAt = new Map((docParagraphs?.blocks ?? []).map((b) => [b.from, b]))
                    const candidates: {
                      at: number
                      y: number
                      height: number
                      tag: string
                      text: string
                    }[] = []
                    for (const h of layout?.headings ?? []) {
                      const real = blockByAt.get(h.at)
                      candidates.push({
                        at: h.at,
                        y: h.y,
                        height: 28,
                        tag: real?.tag ?? 'h2',
                        text: real?.text || h.text,
                      })
                    }
                    for (const p of layout?.places ?? []) {
                      if (candidates.some((c) => c.at === p.at)) continue
                      const real = blockByAt.get(p.at)
                      if (!real) continue
                      candidates.push({
                        at: p.at,
                        y: p.y,
                        height: Math.max(20, p.height),
                        tag: real.tag,
                        text: real.text,
                      })
                    }
                    const best = candidates.reduce<(typeof candidates)[number] | null>(
                      (acc, item) => {
                        const dist =
                          y < item.y
                            ? item.y - y
                            : y > item.y + item.height
                              ? y - (item.y + item.height)
                              : 0
                        if (dist > 64) return acc
                        if (!acc) return item
                        const accDist =
                          y < acc.y
                            ? acc.y - y
                            : y > acc.y + acc.height
                              ? y - (acc.y + acc.height)
                              : 0
                        return dist < accDist ? item : acc
                      },
                      null,
                    )
                    if (!best) {
                      surface.warnNowhereToPin()
                      return false
                    }
                    return surface.repin(thread.id, anchorAt(best.at, best.tag, snippet(best.text)))
                  }}
                />
              )
            })}
            {open &&
              (() => {
                const livePlace = placeOf(open.thread.anchor.offset!)
                if (
                  livePlace &&
                  (keptOpenPlace?.id !== open.thread.id ||
                    keptOpenPlace.place.y !== livePlace.y ||
                    keptOpenPlace.place.height !== livePlace.height)
                ) {
                  setKeptOpenPlace({ id: open.thread.id, place: livePlace })
                }
                const place =
                  livePlace ??
                  (keptOpenPlace?.id === open.thread.id
                    ? keptOpenPlace.place
                    : { y: view.top + LAND, height: 24 })
                return (
                  <div ref={popRef} className="ads-pop" style={popStyle(place)}>
                    {comments.thread(
                      open.thread,
                      open.n,
                      () => setOpenThread(null),
                      () => {
                        const at = open.thread.anchor.offset
                        if (at === null) return
                        setOpenThread(null)
                        setDraft({
                          at,
                          tag: open.thread.anchor.tag ?? 'p',
                          text: open.thread.anchor.text,
                          box: { x: textLeft, y: place.y, width: textWidth, height: place.height },
                          quote: null,
                        })
                      },
                    )}
                  </div>
                )
              })()}
            {draft &&
              (() => {
                const base = anchorAt(draft.at, draft.tag, draft.text)
                const anchor = draft.quote ? { ...base, quote: draft.quote } : base
                const place = placeOf(draft.at) ?? {
                  y: draft.box.y,
                  height: draft.box.height,
                }
                return (
                  <div
                    key={`${draft.at}`}
                    ref={popRef}
                    className="ads-pop"
                    style={popStyle(place)}
                    onInput={(event) => {
                      const typed = (event.target as HTMLTextAreaElement).value !== ''
                      setDraft((d) => d && { ...d, typed })
                    }}
                  >
                    {comments.draft(anchor, () => setDraft(null))}
                  </div>
                )
              })()}
          </div>
          {!loaded && <Waiting since={since} id={id} />}
        </div>
      )}
      {room > 0 && selection && mode !== 'comment' && (
        <SelectionBar
          selection={selection}
          width={width}
          scrollTop={view.top}
          viewportHeight={view.height}
          compact={compact}
          agent={agent}
          format={editing ? (format?.marks ?? []) : null}
          onFormat={ask}
          onComment={canComment ? () => commentOn(selection, selection.quote) : null}
          onAsk={
            onAsk
              ? () => {
                  onAsk(
                    anchorAt(selection.at, selection.tag, snippet(selection.quote)),
                    windowBox(selection.box),
                  )
                  setSelection(null)
                }
              : null
          }
        />
      )}
      {layout && headingCount >= MIN_TOC_HEADINGS && (
        <OutlineCard
          artifactId={id}
          headings={outline}
          current={current}
          changed={changedSlugs}
          marking={marking}
          version={walk?.to ?? version}
          marks={walked ? walk.marks : undefined}
          comments={sectionComments(
            outline,
            openPins.map((thread) => thread.anchor.offset!),
          )}
          onPick={goTo}
          writing={latest ? writing?.section : null}
        />
      )}
      <DocTools
        editing={editing}
        format={format}
        save={saying}
        changes={
          marking && passages.length > 0 && !editing
            ? { on: changesOn, toggle: () => setChangesOn((on) => !on) }
            : null
        }
        ask={askAgent && (onAsk ? { ...askAgent, onAsk: () => onAsk(null, null) } : askAgent)}
        onCommand={ask}
        onComment={
          canComment
            ? () => {
                if (selection) commentOn(selection, selection.quote)
                else if (editing && caret) commentOn(caret, null)
                else onComments()
              }
            : null
        }
      />
      <ViewerZoom
        label={t('doc.size', { percent: size })}
        name={t('doc.sizeLabel')}
        onStep={(direction) => {
          const next = DOC_SIZES[DOC_SIZES.indexOf(size) + direction]
          if (next) setDocSize(id, next)
        }}
        items={DOC_SIZES.map((n) => ({
          label: t('doc.size', { percent: n }),
          checked: n === size,
          onSelect: () => setDocSize(id, n),
        }))}
      />
      <DiagramPicker
        open={diagramPickerOpen}
        hostArtifactId={id}
        project={project}
        onOpenChange={setDiagramPickerOpen}
        onPick={(picked) =>
          ask({
            op: 'insert-diagram',
            id: picked.id,
            ...(picked.page ? { page: picked.page } : {}),
            alt: picked.title,
          })
        }
      />
    </div>
  )
}

/** How many open threads each section holds, by the heading above each thread's block. */
function sectionComments(headings: readonly DocHeading[], offsets: readonly number[]) {
  const out = new Map<string, number>()
  for (const at of offsets) {
    let slug: string | null = null
    for (const h of headings) if (h.at <= at) slug = h.slug
    if (slug) out.set(slug, (out.get(slug) ?? 0) + 1)
  }
  return out
}

type BlockKey =
  | 'paragraph'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'quote'
  | 'codeBlock'
  | 'bulletList'
  | 'orderedList'
  | 'taskList'
  | 'table'
  | 'rule'
  | 'callout'
  | 'math'
  | 'diagram'

const TEXT_STYLES = [
  ['paragraph', TextIcon],
  ['heading1', Heading01Icon],
  ['heading2', Heading02Icon],
  ['heading3', Heading03Icon],
  ['quote', QuoteDownIcon],
  ['codeBlock', SourceCodeIcon],
] as const

const LISTS = [
  ['bulletList', LeftToRightListBulletIcon],
  ['orderedList', LeftToRightListNumberIcon],
  ['taskList', CheckListIcon],
] as const

/**
 * The document's tools. Typing: undo and redo, the block's style, bold, italic, a link, lists, a
 * table and more blocks. Reading: the earlier words of what changed. Then a comment.
 */
function DocTools({
  editing,
  format,
  save,
  changes,
  ask,
  onCommand,
  onComment,
}: {
  editing: boolean
  format: Format | null
  save: Save | null
  changes: { on: boolean; toggle: () => void } | null
  ask: DockAsk | null
  onCommand: (ask: DocAsk) => void
  onComment: (() => void) | null
}) {
  const { t } = useTranslation('artifacts')
  useBarSave(save ? sheetSave(save, t) : null, () => onCommand('retry'))
  const block = format?.block ?? 'paragraph'
  const marks = format?.marks ?? []
  const label = (key: BlockKey) => t(`doc.blocks.${key}`)
  const styleName =
    TEXT_STYLES.find(([key]) => key === block)?.[0] ??
    (block === 'heading' ? 'heading3' : 'paragraph')
  const styles: MenuItem[] = TEXT_STYLES.map(([key, icon]) => ({
    label: label(key),
    icon,
    checked: key === block,
    onSelect: () => onCommand(key),
  }))
  const lists: MenuItem[] = LISTS.map(([key, icon]) => ({
    label: label(key),
    icon,
    checked: key === block,
    onSelect: () => onCommand(key),
  }))
  const inserts: MenuItem[] = [
    { label: label('rule'), icon: MinusSignIcon, onSelect: () => onCommand('rule') },
    { label: label('callout'), icon: InformationCircleIcon, onSelect: () => onCommand('callout') },
    { label: label('math'), icon: FunctionIcon, onSelect: () => onCommand('math') },
    { label: label('diagram'), icon: FlowchartIcon, onSelect: () => onCommand('diagram') },
    {
      label: t('doc.marks.strike'),
      icon: TextStrikethroughIcon,
      checked: marks.includes('strike'),
      divider: true,
      onSelect: () => onCommand('strike'),
    },
    {
      label: t('doc.marks.code'),
      icon: CodeIcon,
      checked: marks.includes('code'),
      onSelect: () => onCommand('code'),
    },
  ]
  const does = (
    id: DocAsk & string,
    group: string,
    name: string,
    icon: IconSvgElement,
    also: { pressed?: boolean; disabled?: boolean; shortcut?: string } = {},
  ): DockTool => ({
    id,
    group,
    node: (
      <DockButton
        label={also.shortcut ? `${name} ${also.shortcut}` : name}
        icon={icon}
        pressed={also.pressed}
        disabled={also.disabled}
        onClick={() => onCommand(id)}
      />
    ),
    more: [
      {
        label: name,
        icon,
        checked: also.pressed,
        disabled: also.disabled,
        shortcut: also.shortcut,
        onSelect: () => onCommand(id),
      },
    ],
  })
  return (
    <ViewerDock
      ask={ask}
      tools={[
        ...(editing
          ? [
              does('undo', 'save', t('doc.undo'), Undo02Icon, {
                disabled: !format?.undo,
                shortcut: formatShortcut('Mod+Z'),
              }),
              does('redo', 'save', t('doc.redo'), Redo02Icon, {
                disabled: !format?.redo,
                shortcut: formatShortcut('Mod+Shift+Z'),
              }),
            ]
          : []),
        ...(editing
          ? [
              {
                id: 'style',
                group: 'text',
                node: (
                  <DockMenu label={t('doc.blockStyle')} items={styles}>
                    <span className="ads-style">
                      {label(styleName)}
                      <Icon icon={ArrowDown01Icon} size={12} />
                    </span>
                  </DockMenu>
                ),
                more: [{ label: t('doc.blockStyle'), icon: TextFontIcon, submenu: styles }],
              },
              does('bold', 'text', t('doc.marks.bold'), TextBoldIcon, {
                pressed: marks.includes('bold'),
              }),
              does('italic', 'text', t('doc.marks.italic'), TextItalicIcon, {
                pressed: marks.includes('italic'),
              }),
              does('link', 'text', t('doc.marks.link'), Link01Icon, {
                pressed: marks.includes('link'),
              }),
              {
                id: 'lists',
                group: 'blocks',
                node: (
                  <DockMenu label={t('doc.lists')} icon={LeftToRightListBulletIcon} items={lists} />
                ),
                more: [{ label: t('doc.lists'), icon: LeftToRightListBulletIcon, submenu: lists }],
              },
              does('table', 'blocks', label('table'), TableIcon, { pressed: format?.table }),
              does('diagram', 'blocks', label('diagram'), FlowchartIcon),
              {
                id: 'insert',
                group: 'blocks',
                node: <DockMenu label={t('doc.more')} icon={PlusSignIcon} items={inserts} />,
                more: [{ label: t('doc.more'), icon: PlusSignIcon, submenu: inserts }],
              },
            ]
          : []),
        changes && {
          id: 'changes',
          group: 'changes',
          node: (
            <DockButton
              label={t('doc.changes')}
              icon={GitCompareIcon}
              pressed={changes.on}
              onClick={changes.toggle}
            />
          ),
          more: [
            {
              label: t('doc.changes'),
              icon: GitCompareIcon,
              checked: changes.on,
              onSelect: changes.toggle,
            },
          ],
        },
        onComment && {
          id: 'comment',
          group: 'comment',
          node: <DockButton label={t('doc.comment')} icon={Comment01Icon} onClick={onComment} />,
          more: [{ label: t('doc.comment'), icon: Comment01Icon, onSelect: onComment }],
        },
      ]}
    />
  )
}

/**
 * The small bar over selected words: while typing, bold, italic, struck, code and a link; then
 * comment on them, or ask the agent about them.
 */
function SelectionBar({
  selection,
  width,
  scrollTop,
  viewportHeight,
  compact,
  agent,
  format,
  onFormat,
  onComment,
  onAsk,
}: {
  selection: Selection
  width: number
  scrollTop: number
  viewportHeight: number
  compact: boolean
  agent: SheetAgent | null
  /** The marks on the selected words while typing; null while reading. */
  format: readonly string[] | null
  onFormat: (ask: DocAsk) => void
  onComment: (() => void) | null
  onAsk: (() => void) | null
}) {
  const { t } = useTranslation('artifacts')
  const bar = useRef<HTMLDivElement>(null)
  const [half, setHalf] = useState(0)
  const selTop = selection.box.y - scrollTop
  const selBottom = selTop + selection.box.height
  const visible = viewportHeight <= 0 || (selBottom > 0 && selTop < viewportHeight)
  useLayoutEffect(
    () => setHalf((bar.current?.offsetWidth ?? 0) / 2 + 8),
    [visible, format, compact, agent],
  )
  if (!visible) return null
  const center = selection.box.x + selection.box.width / 2
  const above = selTop - 44
  const top =
    above >= 8
      ? above
      : viewportHeight > 0
        ? Math.min(Math.max(8, selBottom + 8), Math.max(8, viewportHeight - 96))
        : Math.max(8, selBottom + 8)
  const marks = [
    ['bold', TextBoldIcon],
    ['italic', TextItalicIcon],
    ['strike', TextStrikethroughIcon],
    ['code', CodeIcon],
    ['link', Link01Icon],
  ] as const
  return (
    <div
      ref={bar}
      role="toolbar"
      aria-label={t('doc.selection')}
      className="ads-selbar"
      style={{
        left: Math.max(half, Math.min(width - half, center)),
        top,
      }}
      onMouseDown={(event) => event.preventDefault()}
    >
      {format && (
        <>
          {marks.map(([mark, icon]) => (
            <DockButton
              key={mark}
              label={t(`doc.marks.${mark}`)}
              icon={icon}
              pressed={format.includes(mark)}
              onClick={() => onFormat(mark)}
            />
          ))}
          {(onComment || onAsk) && <DockRule />}
        </>
      )}
      {onComment && (
        <button type="button" className="avs-dock__btn" data-text="" onClick={onComment}>
          <Icon icon={Comment01Icon} size={16} />
          {t('doc.comment')}
        </button>
      )}
      {onAsk && agent && (
        <button
          type="button"
          className="avs-dock__btn"
          data-text=""
          aria-label={t('sheet.ask', { agent: agent.name })}
          onClick={onAsk}
        >
          <span className="aps-ask__mark" aria-hidden>
            {agent.mark}
          </span>
          {compact ? t('doc.ask') : t('sheet.ask', { agent: agent.name })}
        </button>
      )}
    </div>
  )
}
