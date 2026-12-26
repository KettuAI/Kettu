import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowExpandIcon,
  BorderAll02Icon,
  ChartColumnIcon,
  Comment01Icon,
  FilterIcon,
  FunctionIcon,
  PaintBucketIcon,
  PercentIcon,
  SortingAZ01Icon,
  TextBoldIcon,
  TextItalicIcon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { CommentAnchor, CommentThread } from '@shared/artifact-comments'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import { RUNTIME_VERSION } from '@shared/artifact-runtime/page-messages'
import {
  BOOK_TRACKED,
  type BookBox,
  type BookFormat,
  type BookReport,
  type BookState,
  type BookTrack,
} from '@shared/artifact-runtime/workbook-sheet'
import {
  shownSheetIndex,
  cellName,
  parseCell,
  parseRange,
  SHEET_FILLS,
} from '@shared/artifact-sheet'
import { editedCellText, overCell, shownCellText, type OverCell } from '@shared/cell-edit'
import { Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { dropUnsaved, useArtifactUnsavedStore } from '@renderer/stores/artifact-unsaved'
import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import { ArtifactIframe } from './artifact-iframe'
import {
  cellSoFar,
  useFollowScroll,
  useFrameFollowStop,
  type AgentFollow,
} from './agent-follow-model'
import { showHeldLockToast } from './held-lock'
import { WriterBadge } from './row-marks'
import { toast } from '@renderer/components/ui/toast'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { rangeKey, type PlaceAsk, type SheetWalk } from './change-walk'
import { CommentPin } from './comment-pin'
import { useCommentSurface } from './comment-surface-context'
import { commentPinState, matchingOpenThread, threadNumbers } from './comment-threads'
import { ListCard, type ContentsRow } from './contents-parts'
import { FrameLink } from './frame-link'
import { useModeKeys } from './mode-keys'
import { Waiting } from './page-frame'
import { copyFromSheet } from './sheet-copy'
import { sheetSave } from './sheet-save'
import { useSheetUnsaved } from './unsaved'
import { CLIENT } from './viewer-edits'
import { useFrameKept } from './use-frame-kept'
import { pageUrl, type ShownVersion } from './use-artifact'
import { rangeAnchor, type WorkbookOutline } from './use-workbook'
import {
  DockButton,
  DockMenu,
  ViewerDock,
  ViewerZoom,
  type DockAsk,
  type DockTool,
} from './viewer-dock'
import { useBarSave, useShell } from './viewer-shell-context'
import './document-sheet.css'
import './workbook-sheet.css'

/** The sizes the grid can be looked at in. */
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2]
const PIN = 22
/** The keys the agent's cells, and the cell it is at, are tracked by. */
const AGENT_RANGE = 'agent'
const AGENT_CELL = 'agent-cell'

/** What the workbook does with comments, which the viewer's comment tools take over from here. */
export interface BookComments {
  threads: CommentThread[] | null
  /** Pins show while comments are on screen: in Comment, or with the comments card open. */
  shown: boolean
  draft: (anchor: CommentAnchor, close: () => void) => ReactNode
  thread: (
    thread: CommentThread,
    number: number,
    close: () => void,
    onNewThread?: (() => void) | null,
  ) => ReactNode
}

/** The sheets that have a tab, by their index in the workbook, and the way to one. */
export interface BookPlaces {
  sheets: readonly { index: number; name: string }[]
  current: number
  go: (index: number) => void
}

interface Draft {
  sheet: number
  range: string
  box: BookBox
}

type Save = Extract<BookReport, { t: 'save' }>
type Hover = Extract<BookReport, { t: 'hover'; cell: string }>
type Layout = Extract<BookReport, { t: 'layout' }>

const NUMBERS = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })

function numberText(value: number): string {
  return NUMBERS.format(value)
}

/** A card's left edge under the cells it is for, kept inside the grid as `.ads-pop` is sized. */
function popLeft(x: number): string {
  return `clamp(8px, ${x}px, calc(100% - min(320px, calc(100% - 32px)) - 8px))`
}

/**
 * A sheet artifact in the viewer: Kettu's formula bar on top, the grid in the sheet's own viewer
 * in a frame the window drives, the sheet tabs and the selection's sum under it. The frame reports the selection, where pinned cells lie, cells picked and how an edit
 * saves, and nothing it reports is more than data.
 */
/** A value that reads as a number, which a cell aligns right. */
const NUMBER_START = /^-?[\d.]/

export function WorkbookSheet({
  id,
  url,
  shown,
  title,
  reloads,
  since,
  latest,
  mode,
  book,
  walk,
  comments,
  ask,
  onAsk,
  asked,
  onAsked,
  focusThread,
  followThread = null,
  held = null,
  follow = null,
  onPlaces,
  writerOf,
}: {
  id: string
  url: string
  shown: ShownVersion
  title: string
  reloads: number
  since: number
  latest: boolean
  mode: ViewerMode
  book: WorkbookOutline | null
  /** What changed, which the grid tints until it was seen. */
  walk: SheetWalk | null
  comments: BookComments
  /** Asking an agent, last among the tools; they ask about the cells selected. */
  ask: DockAsk | null
  /** Asks the agent about the workbook, or cells of it. */
  onAsk: ((anchor: CommentAnchor) => void) | null
  /** Cells asked for by a link, a card or the pill, until they are shown. */
  asked: Pick<PlaceAsk, 'seq' | 'sheet' | 'range' | 'start' | 'flash'> | null
  onAsked: (seq: number) => void
  /** A thread chosen in the comments card, to go to and open. */
  focusThread: { thread: string; seq: number } | null
  /** Active comment thread spot to bring into view while following without opening it. */
  followThread?: { sheet: number; range: string | null; key: string } | null
  /** Agent holding the workbook during its running turn (blocks direct edits; comments stay open). */
  held?: { sessionId: string; name: string; live: boolean; onFollow?: () => void } | null
  /** The agent writing it, for its cursor and Follow. */
  follow?: AgentFollow | null
  /** The sheets and the one shown, for the bar and a CSV export. */
  onPlaces: (places: BookPlaces) => void
  /** Who wrote a version, for a changed cell's card; null for the user or one not known. */
  writerOf?: (version: number) => { name: string; mark: ReactNode } | null
}) {
  const { t } = useTranslation('artifacts')
  const { tier } = useShell()
  const surface = useCommentSurface()
  const gridRef = useRef<HTMLDivElement>(null)
  const hitSeq = useRef(0)
  const pendingHits = useRef(
    new Map<number, (hit: { sheet: number; cell: string | null }) => void>(),
  )
  const [zoom, setZoom] = useState(1)
  const version = shown.version
  const [askedSheet, setSheet] = useState(0)
  const [layout, setLayout] = useState<Layout | null>(null)
  const [save, setSave] = useState<Save | null>(null)
  const [select, setSelect] = useState<BookState['select']>(null)
  const [hover, setHover] = useState<Hover | null>(null)
  // How often the frame turned typed text down; the bar then shows the cell afresh.
  const [unwritten, setUnwritten] = useState(0)
  const sayUnwritten = useCallback(
    (cell: string) => toast(t('sheet.unwritten', { cell }), undefined, { tone: 'warning' }),
    [t],
  )
  // What was typed in the bar and is too long for its cell, by sheet and cell, until it is shortened
  // or dropped: the bar shows it again with the cell.
  const [tooLong] = useState(() => new Map<string, { cell: string; text: string }>())
  const sayTooLong = useCallback(
    (cell: string, over: OverCell, dropped = false) =>
      toast(
        t(dropped ? 'sheet.typedTooLongDropped' : 'sheet.typedTooLong', {
          cell,
          length: numberText(over.length),
          max: numberText(over.max),
        }),
        undefined,
        { tone: 'warning' },
      ),
    [t],
  )
  const sayDropped = useRef(sayTooLong)
  useEffect(() => {
    sayDropped.current = sayTooLong
  })
  useEffect(
    () => () => {
      for (const { cell, text } of tooLong.values()) {
        const over = overCell(text)
        if (over) sayDropped.current(cell, over, true)
      }
      tooLong.clear()
    },
    [tooLong],
  )
  const { place, frameKept, frame, renewFrame } = useFrameKept(id, 'sheet')
  // A change edited in an earlier frame that failed or was flushed on unmount, to verify or restore.
  const kept = useArtifactUnsavedStore((s) => {
    const failed = s.byId[id]?.sheet
    if (failed?.kind === 'sheet') return failed.from === frame ? null : failed.kept
    return s.pendingSheets[id] ?? null
  })
  const sheets = useMemo(() => layout?.sheets ?? book?.sheets ?? [], [layout?.sheets, book?.sheets])
  const hidden = useMemo(
    () => new Set(layout ? layout.hidden : book?.hidden),
    [layout, book?.hidden],
  )
  // A hidden sheet has no tab: asking for it shows the nearest one that has.
  const sheet = hidden.has(askedSheet)
    ? shownSheetIndex(
        sheets.map((_, i) => ({ hidden: hidden.has(i) })),
        askedSheet,
      )
    : askedSheet
  const selectedRange = layout?.selection?.range ?? null
  const sheetName = sheets[sheet] ?? null

  // What changed, tinted on the sheet shown and marked on the tabs of the sheets it touched. An
  // older card lands on the latest version, where its cells are still where they were.
  const walked = !!walk && latest && version >= walk.to
  const marking = walked && walk.marking && walk.changes.kind === 'ranges'
  const changedRanges = useMemo(
    () => (walked && walk.changes.kind === 'ranges' ? walk.changes.ranges : []),
    [walked, walk],
  )
  const marks = useMemo(
    () =>
      marking
        ? changedRanges
            .filter((r) => r.sheet.toLowerCase() === sheetName?.toLowerCase())
            .map((r) => r.range)
        : [],
    [marking, changedRanges, sheetName],
  )
  const changedSheets = useMemo(
    () => new Set(changedRanges.map((r) => r.sheet.toLowerCase())),
    [changedRanges],
  )

  // The cells the agent's call writes, on the sheet it names, and the last of them, where it is.
  const agentPlace = follow?.writing.place
  const agentRange = agentPlace?.kind === 'range' ? agentPlace.range : null
  const agentSheetName = agentPlace?.kind === 'range' ? agentPlace.sheet : null
  const agentSheet = agentSheetName
    ? sheets.findIndex((name) => name.toLowerCase() === agentSheetName.toLowerCase())
    : -1
  const agentCell = useMemo(() => {
    const range = agentRange ? parseRange(agentRange) : null
    return range ? cellName({ row: range.r2, col: range.c2 }) : null
  }, [agentRange])
  // What the call has written into the cell it is at so far, shown over it until the write lands.
  const typedValue = useMemo(() => {
    const typed = follow?.writing.live ? cellSoFar(follow.writing.text) : null
    return typed && typed.cell === agentCell ? typed.value : null
  }, [follow, agentCell])

  // Pins: open threads count on the sheets list; shown pins follow the active tab (open/resolved).
  const numbered = useMemo(() => {
    const all = comments.threads ?? []
    const numbers = threadNumbers(all)
    return all
      .filter((thread) => thread.resolvedAt === null)
      .map((thread) => ({ thread, n: numbers.get(thread.id) ?? 0 }))
  }, [comments.threads])
  const visibleNumbered = useMemo(() => {
    const all = comments.threads ?? []
    const numbers = threadNumbers(all)
    return all
      .filter((thread) =>
        surface.showResolved ? thread.resolvedAt !== null : thread.resolvedAt === null,
      )
      .map((thread) => ({ thread, n: numbers.get(thread.id) ?? 0 }))
  }, [comments.threads, surface.showResolved])
  const pins = useMemo(
    () =>
      comments.shown && latest
        ? visibleNumbered.filter(
            ({ thread: { anchor } }) =>
              anchor.path === ARTIFACT_ENTRY &&
              anchor.page?.number === sheet + 1 &&
              anchor.tag === 'cells' &&
              parseRange(anchor.text) !== null,
          )
        : [],
    [comments.shown, latest, visibleNumbered, sheet],
  )
  const [draft, setDraft] = useState<Draft | null>(null)
  const [openThread, setOpenThread] = useState<string | null>(null)
  const open = pins.find((p) => p.thread.id === openThread) ?? null
  const track = useMemo<BookTrack[]>(() => {
    const out: BookTrack[] = pins.map(({ thread }, i) => ({
      key: `p${i}`,
      range: thread.anchor.text,
    }))
    if (draft && draft.sheet === sheet) out.push({ key: 'draft', range: draft.range })
    if (selectedRange) out.push({ key: 'sel', range: selectedRange })
    if (agentRange && agentSheet === sheet) {
      out.push({ key: AGENT_RANGE, range: agentRange })
      out.push({ key: AGENT_CELL, range: agentCell ?? agentRange })
    }
    return out.slice(0, BOOK_TRACKED)
  }, [pins, draft, sheet, selectedRange, agentRange, agentCell, agentSheet])
  // The frame says where cells lie in its own pixels, which the zoom scales.
  const scaled = (box: BookBox): BookBox => ({
    x: box.x * zoom,
    y: box.y * zoom,
    width: box.width * zoom,
    height: box.height * zoom,
  })
  const placeOf = (key: string) => {
    const box = layout?.places.find((p) => p.key === key)?.box ?? null
    return box && scaled(box)
  }

  // The sheet's frame, loaded once for the artifact; versions come in through the viewer.
  const origin = url.slice(0, -1)
  const [src] = useState(() => pageUrl(url, shown.version))
  const link = useMemo(() => new FrameLink(origin, () => {}), [origin])
  useModeKeys(link)
  useFrameFollowStop(link)
  const { reportSaveState, resetUnsaved } = useSheetUnsaved({
    id,
    slot: 'sheet',
    version: Math.max(version, save?.version ?? 0),
    failed: !!save && ['failed', 'conflict', 'refused'].includes(save.state),
    onRetry: () => link.post({ v: RUNTIME_VERSION, kind: 'select-book-do', do: 'retry' }),
    onDiscard: () => {
      frameKept.reset()
      setSave(null)
      dropUnsaved(id, 'sheet')
    },
  })
  const [loaded, setLoaded] = useState(false)
  const [prevReloads, setPrevReloads] = useState(reloads)
  if (reloads !== prevReloads) {
    setPrevReloads(reloads)
    setLoaded(false)
    // A reloaded frame starts again from the version shown, so an edit it was saving is gone.
    setSave(null)
    setLayout(null)
  }

  useEffect(() => {
    const state: BookState = {
      client: CLIENT,
      sheet,
      mode: latest ? mode : 'view',
      version,
      track,
      marks,
      select,
      before: marking ? walk.from : null,
      kept,
      copies: true,
    }
    link.post({ v: RUNTIME_VERSION, kind: 'select-book', channel: link.channel, state })
  }, [link, sheet, latest, mode, version, track, marks, select, marking, walk?.from, kept])

  // An edit still on its way to be saved is kept as the frame goes or loads again, since its last
  // save may not get through.
  useEffect(() => {
    frameKept.reset()
    resetUnsaved()
    return () => frameKept.leave(place)
  }, [frameKept, place, reloads, resetUnsaved])

  const onReport = useRef<(report: BookReport) => void>(() => {})
  useEffect(() => {
    onReport.current = (report) => {
      switch (report.t) {
        case 'layout':
          setLayout(report)
          return
        case 'pick': {
          const anchor = rangeAnchor(
            version,
            report.sheet,
            sheets[report.sheet] ?? null,
            report.range,
          )
          const existing = matchingOpenThread(comments.threads ?? [], anchor, openThread)
          if (existing) {
            setDraft(null)
            setOpenThread(existing.id)
          } else {
            setOpenThread(null)
            setDraft({ sheet: report.sheet, range: report.range, box: scaled(report.box) })
          }
          return
        }
        case 'save':
          setSave(report)
          frameKept.report(place, report)
          reportSaveState(report.state)
          if (held && latest && (report.state === 'refused' || report.state === 'conflict')) {
            showHeldLockToast(t, {
              agent: held.name,
              where: sheetName || null,
              live: held.live,
              action: 'edit',
              onFollow: held.onFollow ?? null,
            })
          }
          return
        case 'kept':
          frameKept.long(place, report.seq, report.kept)
          return
        case 'hover':
          setHover(report.cell === null ? null : { ...report, box: scaled(report.box) })
          return
        case 'unwritten':
          setUnwritten((n) => n + 1)
          sayUnwritten(report.cell)
          return
        case 'copy':
          void copyFromSheet(link.shown(), report)
          return
        case 'hit': {
          const resolve = pendingHits.current.get(report.seq)
          if (resolve) {
            pendingHits.current.delete(report.seq)
            resolve({ sheet: report.sheet, cell: report.cell })
          }
        }
      }
    }
  })
  useEffect(() => {
    link.open()
    link.books((report) => onReport.current(report))
    return () => link.dispose()
  }, [link])

  const goTo = useCallback(
    (range: string) => setSelect((was) => ({ range, seq: (was?.seq ?? 0) + 1 })),
    [],
  )
  const walkHomeRef = useRef({ sheet, range: selectedRange })
  useEffect(() => {
    walkHomeRef.current = { sheet, range: selectedRange }
  })
  const registerWalkHome = surface.registerWalkHome
  const cancelWalkHome = surface.cancelWalkHome
  useEffect(() => {
    registerWalkHome({
      capture: () => ({ ...walkHomeRef.current }),
      restore: (snap) => {
        const saved = snap as { sheet: number; range: string | null } | null
        if (!saved) return
        setSheet(saved.sheet)
        if (saved.range) goTo(saved.range)
      },
    })
    return () => registerWalkHome(null)
  }, [registerWalkHome, goTo])

  /** Programmatic sheet switch (follow/walk) that preserves walk-home state. */
  const selectSheet = useCallback((index: number) => {
    setSheet(index)
    setDraft(null)
    setOpenThread(null)
  }, [])

  const showSheet = useCallback(
    (index: number) => {
      cancelWalkHome()
      selectSheet(index)
    },
    [cancelWalkHome, selectSheet],
  )

  const namesKey = JSON.stringify(sheets.flatMap((name, i) => (hidden.has(i) ? [] : [[i, name]])))
  useEffect(
    () =>
      onPlaces({
        sheets: (JSON.parse(namesKey) as [number, string][]).map(([index, name]) => ({
          index,
          name,
        })),
        current: sheet,
        go: showSheet,
      }),
    [onPlaces, namesKey, sheet, showSheet],
  )

  // Follow: the agent's cells out of sight show the chip, and a reveal goes to them.
  const followScroll = useFollowScroll(follow)
  const onSight = follow?.onSight
  const agentInView =
    agentSheet === sheet && layout?.places.some((p) => p.key === AGENT_CELL && p.box !== null)
  useEffect(() => {
    if (!onSight) return
    if (!agentRange || agentSheet < 0) return onSight(null, null)
    onSight(agentInView ? 'in' : 'below', `${agentSheetName} \u203a ${agentRange}`)
  }, [onSight, agentRange, agentSheet, agentSheetName, agentInView])
  // Only a new ask reveals; the cells it names are read when it comes.
  const revealSeq = follow?.reveal ?? ''
  const markRevealed = followScroll.revealed
  const agentAt = useRef({ range: agentRange, sheet: agentSheet })
  useEffect(() => {
    agentAt.current = { range: agentRange, sheet: agentSheet }
  })
  useEffect(() => {
    const { range, sheet: at } = agentAt.current
    if (!revealSeq || !range || at < 0) return
    markRevealed()
    selectSheet(at)
    goTo(range)
  }, [revealSeq, markRevealed, selectSheet, goTo])
  const [followThreadSeen, setFollowThreadSeen] = useState('')
  if (followThread && followThreadSeen !== followThread.key) {
    setFollowThreadSeen(followThread.key)
    if (followThread.sheet >= 0) selectSheet(followThread.sheet)
    if (followThread.range && parseRange(followThread.range)) goTo(followThread.range)
  }
  useEffect(() => {
    if (followThreadSeen) markRevealed()
  }, [followThreadSeen, markRevealed])
  const movedByUser = followScroll.moved
  const lastSheet = useRef(sheet)
  useEffect(() => {
    if (lastSheet.current === sheet) return
    lastSheet.current = sheet
    movedByUser()
  }, [sheet, movedByUser])

  // Cells asked for by a card, a link or the pill: their sheet, then the cells selected.
  const [askedSeen, setAskedSeen] = useState(0)
  const landing =
    asked &&
    askedSeen !== asked.seq &&
    sheets.length > 0 &&
    (asked.sheet !== undefined || asked.start)
      ? asked
      : null
  if (landing) {
    setAskedSeen(landing.seq)
    const index = landing.sheet
      ? sheets.findIndex((name) => name.toLowerCase() === landing.sheet!.toLowerCase())
      : 0
    showSheet(Math.max(0, index))
    goTo(index >= 0 && !hidden.has(index) && landing.range ? landing.range : 'A1')
  }
  useEffect(() => {
    if (askedSeen > 0) onAsked(askedSeen)
  }, [askedSeen, onAsked])

  // A thread chosen in the comments card: its sheet, with its cells selected and the thread open.
  const [focusSeen, setFocusSeen] = useState(focusThread?.seq ?? 0)
  if (focusThread && focusSeen !== focusThread.seq) {
    setFocusSeen(focusThread.seq)
    const thread = comments.threads?.find((th) => th.id === focusThread.thread)
    const at = thread?.anchor.page?.number
    if (thread && at) {
      setSheet(at - 1)
      setDraft(null)
      setOpenThread(thread.id)
      if (parseRange(thread.anchor.text)) goTo(thread.anchor.text)
    }
  }

  // Leaving Comment puts the comment being written away; a change saved leaves Edit quietly.
  const [modeWas, setModeWas] = useState(mode)
  if (modeWas !== mode) {
    setModeWas(mode)
    if (mode !== 'comment') setDraft(null)
    if (mode !== 'edit' && save && ['saved', 'editing', 'saving'].includes(save.state))
      setSave(null)
  }

  // Esc lets go of the comment being written, then the thread open, before the viewer's own.
  useEffect(() => {
    if (!draft && !openThread) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      if (draft) setDraft(null)
      else setOpenThread(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [draft, openThread])

  const editing = mode === 'edit' && latest
  const selection = layout?.selection ?? null
  const askCells = () => {
    if (!onAsk) return
    onAsk(
      selection
        ? rangeAnchor(version, sheet, sheetName, selection.range)
        : rangeAnchor(version, sheet, sheetName, 'A1'),
    )
  }
  const format = (value: BookFormat, color?: string) => {
    if (held && latest) {
      showHeldLockToast(t, {
        agent: held.name,
        where: sheetName || null,
        live: held.live,
        action: 'edit',
        onFollow: held.onFollow ?? null,
      })
      return
    }
    link.post({
      v: RUNTIME_VERSION,
      kind: 'select-book-format',
      format: value,
      ...(color && { color }),
    })
  }

  // The sheets as the contents card lists them, with what changed and who comments on them.
  const commented = new Map<number, number>()
  for (const { thread } of numbered) {
    const at = thread.anchor.page?.number
    if (at) commented.set(at - 1, (commented.get(at - 1) ?? 0) + 1)
  }
  const rows = sheets.flatMap((name, i): ContentsRow[] => {
    if (hidden.has(i)) return []
    const last = changedRanges.filter((each) => each.sheet.toLowerCase() === name.toLowerCase())
    const changedIn = Math.max(
      0,
      ...last.map((each) => walk?.marks.get(rangeKey(each.sheet, each.range)) ?? walk?.to ?? 0),
    )
    return [
      {
        id: String(i),
        name,
        changed: last.length > 0,
        mark: marking && last.length > 0 ? t('pages.version', { version: changedIn }) : null,
        comments: commented.get(i) ?? 0,
        writer:
          follow && i === agentSheet ? (
            <WriterBadge agentId={follow.agentId} hostId={follow.hostId} name={follow.name} />
          ) : null,
      },
    ]
  })
  const [tall, setTall] = useState(false)
  // The sheet the bar's cell is on, which the sheet asked for is not until the frame shows it.
  const shownSheet = layout?.sheets[layout.sheet] ?? null
  const barCell = `${shownSheet ?? ''}:${selection?.cell ?? ''}`

  return (
    <>
      <div className="awb" data-tier={tier}>
        <FormulaBar
          key={`${unwritten}:${barCell}:${selection?.input ?? ''}`}
          cell={selection?.cell ?? null}
          input={selection?.input ?? ''}
          cut={selection?.cut ?? false}
          editable={editing}
          tall={tall}
          onTall={setTall}
          onGo={(address) => goTo(address)}
          onInput={(cell, text) =>
            link.post({
              v: RUNTIME_VERSION,
              kind: 'select-book-input',
              cell,
              text,
              sheet: shownSheet ?? '',
              was: selection?.input ?? '',
            })
          }
          onUnwritten={sayUnwritten}
          draft={tooLong.get(barCell)?.text ?? null}
          onDraft={(cell, text) => {
            if (text === null) tooLong.delete(barCell)
            else tooLong.set(barCell, { cell, text })
          }}
          onTooLong={sayTooLong}
        />
        <div ref={gridRef} className="awb-grid">
          <ArtifactIframe
            iframeRef={(el) => link.attach(el)}
            src={src}
            reloadSeq={reloads}
            title={sheetName ?? title}
            onPortReady={() => {
              renewFrame()
              link.loaded()
            }}
            onLoad={() => setLoaded(true)}
            style={
              zoom === 1
                ? undefined
                : {
                    width: `${100 / zoom}%`,
                    height: `${100 / zoom}%`,
                    transform: `scale(${zoom})`,
                  }
            }
            className="awb-frame"
            dataLoaded={loaded}
          />
          {pins.map(({ thread, n }, i) => {
            const box = placeOf(`p${i}`)
            if (!box) return null
            const active = openThread === thread.id
            const dropOnCell = async (cx: number, cy: number): Promise<boolean> => {
              const rect = gridRef.current?.getBoundingClientRect()
              if (!rect || cx < rect.left || cx > rect.right || cy < rect.top || cy > rect.bottom) {
                surface.warnNowhereToPin()
                return false
              }
              const seq = ++hitSeq.current
              const hit = await new Promise<{ sheet: number; cell: string | null }>((resolve) => {
                const timer = setTimeout(() => {
                  pendingHits.current.delete(seq)
                  resolve({ sheet, cell: null })
                }, 400)
                pendingHits.current.set(seq, (value) => {
                  clearTimeout(timer)
                  resolve(value)
                })
                link.post({
                  v: RUNTIME_VERSION,
                  kind: 'select-book-hit',
                  seq,
                  x: (cx - rect.left) / zoom,
                  y: (cy - rect.top) / zoom,
                })
              })
              if (!hit.cell) {
                surface.warnNowhereToPin()
                return false
              }
              return surface.repin(
                thread.id,
                rangeAnchor(version, hit.sheet, sheets[hit.sheet] ?? null, hit.cell),
              )
            }
            return (
              <CommentPin
                key={thread.id}
                thread={thread}
                n={n}
                state={commentPinState(thread, surface.activeThreadIds)}
                held={surface.heldIds.has(thread.id)}
                active={active}
                hovered={surface.hoveredThreadId === thread.id}
                draggable={surface.canRepin && latest}
                style={{ left: box.x + box.width - 3, top: Math.max(0, box.y - PIN + 2) }}
                onOpen={() => {
                  setDraft(null)
                  setOpenThread(active ? null : thread.id)
                }}
                onHover={(on) => surface.onHoverThread(on ? thread.id : null)}
                onDragDrop={dropOnCell}
              />
            )
          })}
          {open &&
            (() => {
              const box = placeOf(`p${pins.indexOf(open)}`)
              const pinLeft = box ? box.x + box.width - 3 : 8
              const pinTop = box ? Math.max(8, box.y - PIN + 2) : 40
              return (
                <div
                  className="ads-pop"
                  style={{ left: popLeft(pinLeft + PIN + 10), top: Math.round(pinTop) }}
                >
                  {comments.thread(
                    open.thread,
                    open.n,
                    () => setOpenThread(null),
                    () => {
                      setOpenThread(null)
                      if (box) setDraft({ sheet, range: open.thread.anchor.text, box })
                    },
                  )}
                </div>
              )
            })()}
          {hover && marks.length > 0 && !draft && !open && (
            <ChangedCell
              hover={hover}
              version={
                walk?.marks.get(
                  rangeKey(
                    sheetName ?? '',
                    marks.find((range) => inRange(range, hover.cell)) ?? '',
                  ),
                ) ??
                walk?.to ??
                version
              }
              writerOf={writerOf}
            />
          )}
          {draft &&
            draft.sheet === sheet &&
            (() => {
              const box = placeOf('draft') ?? draft.box
              return (
                <div
                  key={`${draft.sheet}:${draft.range}`}
                  className="ads-pop"
                  style={{
                    left: popLeft(box.x + box.width + 12),
                    top: Math.round(Math.max(8, box.y)),
                  }}
                >
                  {comments.draft(rangeAnchor(version, sheet, sheetName, draft.range), () =>
                    setDraft(null),
                  )}
                </div>
              )
            })()}
          {follow &&
            (() => {
              const cells = placeOf(AGENT_RANGE)
              const cell = placeOf(AGENT_CELL)
              const idle = !follow.writing.live || undefined
              return (
                <>
                  {cells && follow.writing.live && (
                    <span
                      className="k-agf-cells"
                      style={{
                        left: cells.x,
                        top: cells.y,
                        width: cells.width,
                        height: cells.height,
                      }}
                    />
                  )}
                  {cell && typedValue !== null && (
                    <span
                      className="k-agf-typed"
                      data-number={NUMBER_START.test(typedValue) || undefined}
                      style={{
                        left: cell.x,
                        top: cell.y,
                        width: cell.width,
                        height: cell.height,
                      }}
                    >
                      {typedValue}
                    </span>
                  )}
                  {cell && (
                    <>
                      <span
                        className="k-agf-cell"
                        data-idle={idle}
                        style={{
                          left: cell.x,
                          top: cell.y,
                          width: cell.width,
                          height: cell.height,
                        }}
                      />
                      <span
                        className="k-agf-flag k-agf-flag--end"
                        data-idle={idle}
                        style={{ right: `calc(100% - ${cell.x + cell.width}px)`, top: cell.y - 19 }}
                      >
                        <span aria-hidden className="k-agf-mark">
                          {follow.mark}
                        </span>
                        {follow.name}
                      </span>
                    </>
                  )}
                </>
              )
            })()}
          {!loaded && <Waiting since={since} id={id} look="sheet" />}
        </div>
        <div className="awb-tabs" role="tablist" aria-label={t('sheet.tabs')}>
          {editing && (
            <button
              type="button"
              className="awb-tabadd"
              aria-label={t('sheet.addSheet')}
              title={t('sheet.addSheet')}
              onClick={() => {
                link.post({ v: RUNTIME_VERSION, kind: 'select-book-do', do: 'add-sheet' })
                showSheet(sheets.length)
              }}
            >
              <Icon icon={Add01Icon} size={16} />
            </button>
          )}
          {sheets.map((name, i) =>
            hidden.has(i) ? null : (
              <button
                key={`${i}:${name}`}
                type="button"
                role="tab"
                aria-selected={i === sheet}
                className="awb-tab"
                data-on={i === sheet || undefined}
                data-changed={(marking && changedSheets.has(name.toLowerCase())) || undefined}
                onClick={() => showSheet(i)}
              >
                {follow && i === agentSheet && i !== sheet && (
                  <span aria-hidden className="k-agf-tabmark">
                    {follow.mark}
                  </span>
                )}
                {name}
              </button>
            ),
          )}
          {follow?.writing.live && agentRange ? (
            <span className="awb-status k-agf-status" aria-live="polite">
              <TurnDots phase="working" />
              <span>
                <Trans
                  t={t}
                  i18nKey="viewer.follow.filling"
                  values={{ agent: follow.name, range: agentRange }}
                  components={{ b: <b /> }}
                />
              </span>
            </span>
          ) : null}
          {!(follow?.writing.live && agentRange) && selection?.stats && (
            <span className="awb-status" aria-live="polite">
              <span>
                {t('sheet.sum')} <b>{numberText(selection.stats.sum)}</b>
              </span>
              <i aria-hidden>·</i>
              <span>
                {t('sheet.average')} <b>{numberText(selection.stats.average)}</b>
              </span>
              <i aria-hidden>·</i>
              <span>
                {t('sheet.count')} <b>{NUMBERS.format(selection.stats.count)}</b>
              </span>
            </span>
          )}
        </div>
      </div>
      {rows.length > 1 && (
        <ListCard
          artifactId={id}
          label={t('sheet.sheets')}
          rows={rows}
          current={String(sheet)}
          onPick={(at) => showSheet(Number(at))}
        />
      )}
      <BookTools
        editing={editing}
        save={
          save?.state === 'saved' && save.version !== null && save.version < version
            ? null
            : editing || (save && save.state !== 'saved')
              ? save
              : null
        }
        onRetry={() => link.post({ v: RUNTIME_VERSION, kind: 'select-book-do', do: 'retry' })}
        onUndo={() => link.post({ v: RUNTIME_VERSION, kind: 'select-book-do', do: 'undo' })}
        ask={ask && (onAsk ? { ...ask, onAsk: askCells } : ask)}
        commentOn={mode === 'comment'}
        onFormat={format}
        onComment={() => {
          const box = placeOf('sel')
          if (!selection || !box) return
          setOpenThread(null)
          setDraft({ sheet, range: selection.range, box })
        }}
      />
      <ViewerZoom
        label={t('canvas.zoom', { percent: Math.round(zoom * 100) })}
        name={t('tools.zoom')}
        onStep={(direction) =>
          setZoom(
            (was) =>
              (direction > 0 ? ZOOMS.find((z) => z > was) : ZOOMS.findLast((z) => z < was)) ?? was,
          )
        }
        items={ZOOMS.map((z) => ({
          label: t('canvas.zoom', { percent: Math.round(z * 100) }),
          checked: z === zoom,
          onSelect: () => setZoom(z),
        }))}
      />
    </>
  )
}

/**
 * The cell's address, fx and what the cell holds, typed into in Edit.
 * It is one line high and opens to show more; Alt+Enter breaks the line and Enter submits.
 */
function FormulaBar({
  cell,
  input,
  cut,
  editable,
  tall,
  onTall,
  onGo,
  onInput,
  onUnwritten,
  draft,
  onDraft,
  onTooLong,
}: {
  cell: string | null
  input: string
  /** Whether `input` is only the start of what the cell holds, which is then not edited here. */
  cut: boolean
  editable: boolean
  tall: boolean
  onTall: (tall: boolean) => void
  onGo: (address: string) => void
  onInput: (cell: string, text: string) => void
  /** What was typed for `cell` is gone, since another cell or text took its place in the bar. */
  onUnwritten: (cell: string) => void
  /** What was typed for `cell` before and is too long for it. */
  draft: string | null
  /** Keeps what is typed for `cell` while it is too long, or lets go of it. */
  onDraft: (cell: string, text: string | null) => void
  onTooLong: (cell: string, over: OverCell) => void
}) {
  const { t } = useTranslation('artifacts')
  const cutId = useId()
  const [address, setAddress] = useState(cell ?? '')
  const [text, setText] = useState(() => draft ?? shownCellText(input))
  const writable = editable && !cut && cell !== null && parseCell(cell) !== null
  const over = writable ? overCell(editedCellText(input, text)) : null
  // What the cell was last given, so leaving the bar after Enter does not write it again.
  const given = useRef(input)
  const cancelled = useRef(false)
  const submit = () => {
    if (!writable || cancelled.current) return
    const next = editedCellText(input, text)
    if (next === given.current) return
    given.current = next
    if (over) onTooLong(cell, over)
    else onInput(cell, next)
  }
  const cancel = (field: HTMLTextAreaElement) => {
    given.current = input
    setText(shownCellText(input))
    if (cell) onDraft(cell, null)
    // Leaving the bar submits, and would still see the text just dropped.
    cancelled.current = true
    field.blur()
    cancelled.current = false
  }
  // Typed and not submitted when the bar turns to another cell, as right after a quick switch.
  const dropped = useRef<(() => void) | null>(null)
  useEffect(() => {
    dropped.current = () => {
      if (writable && !over && editedCellText(input, text) !== given.current) onUnwritten(cell)
    }
  })
  useEffect(() => () => dropped.current?.(), [])
  return (
    <div className="awb-fbar" data-tall={tall || undefined}>
      <input
        className="awb-ref"
        value={address}
        aria-label={t('sheet.address')}
        spellCheck={false}
        onChange={(event) => setAddress(event.target.value.toUpperCase())}
        onFocus={(event) => event.target.select()}
        // The address beside the text is that of the cell the text is written to, never one half typed.
        onBlur={() => setAddress(cell ?? '')}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Enter') {
            const range = address.trim()
            if (parseRange(range)) onGo(range)
            else setAddress(cell ?? '')
          } else if (event.key === 'Escape') {
            event.stopPropagation()
            setAddress(cell ?? '')
            event.currentTarget.blur()
          }
        }}
      />
      <span className="awb-fx" aria-hidden>
        <Icon icon={FunctionIcon} size={16} />
      </span>
      <textarea
        className="awb-formula"
        value={writable ? text : shownCellText(input)}
        rows={1}
        wrap={tall ? 'soft' : 'off'}
        readOnly={!writable}
        aria-label={t('sheet.formula')}
        spellCheck={false}
        aria-invalid={over !== null || undefined}
        onChange={(event) => {
          const next = event.target.value
          setText(next)
          if (writable) onDraft(cell, overCell(editedCellText(input, next)) ? next : null)
        }}
        onKeyDown={(event) => {
          // The Enter that picks what an input method offers, which Safari sends as 229.
          if (event.nativeEvent.isComposing || event.keyCode === 229) {
            if (event.key === 'Escape') event.stopPropagation()
            return
          }
          if (event.key === 'Enter') {
            event.preventDefault()
            // Typed as the browser would, so undo takes it back.
            if (!event.altKey) submit()
            else if (writable) document.execCommand('insertText', false, '\n')
          } else if (event.key === 'Escape') {
            event.stopPropagation()
            cancel(event.currentTarget)
          }
        }}
        aria-describedby={cut || over ? cutId : undefined}
        onBlur={submit}
      />
      {cut && (
        <span id={cutId} className="awb-cut" title={t('sheet.inputCut')}>
          {t('sheet.inputCut')}
        </span>
      )}
      {over && (
        <span id={cutId} role="status" className="awb-cut awb-over">
          {t('sheet.typedLength', {
            length: numberText(over.length),
            max: numberText(over.max),
          })}
        </span>
      )}
      <button
        type="button"
        className="awb-undo awb-tall"
        aria-expanded={tall}
        aria-label={t(tall ? 'sheet.formulaLess' : 'sheet.formulaMore')}
        title={t(tall ? 'sheet.formulaLess' : 'sheet.formulaMore')}
        // Keeps the caret in the formula.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onTall(!tall)}
      >
        <Icon icon={ArrowDown01Icon} size={12} />
      </button>
    </div>
  )
}

/** Whether `cell` lies in `range`. */
function inRange(range: string, cell: string): boolean {
  const r = parseRange(range)
  const at = parseCell(cell)
  return !!r && !!at && at.row >= r.r1 && at.row <= r.r2 && at.col >= r.c1 && at.col <= r.c2
}

/** The card over a changed cell the pointer rests on: the cell, what it held and holds, by whom. */
function ChangedCell({
  hover,
  version,
  writerOf,
}: {
  hover: Hover
  version: number
  writerOf?: (version: number) => { name: string; mark: ReactNode } | null
}) {
  const { t } = useTranslation('artifacts')
  const writer = writerOf?.(version) ?? null
  return (
    <div
      role="tooltip"
      className="awb-cellcard"
      style={{ left: popLeft(hover.box.x), top: hover.box.y + hover.box.height + 6 }}
    >
      <p className="awb-cellcard__where">
        {hover.label ? `${hover.cell} · ${hover.label}` : hover.cell}
      </p>
      <p className="awb-cellcard__values">
        {hover.before ? <s>{hover.before}</s> : <i>{t('sheet.cellEmpty')}</i>}
        <span aria-hidden>→</span>
        {hover.after ? <b>{hover.after}</b> : <i>{t('sheet.cellEmpty')}</i>}
      </p>
      <p className="awb-cellcard__by">
        {writer?.mark}
        {writer
          ? t('sheet.cellBy', { name: writer.name, version })
          : t('sheet.cellIn', { version })}
      </p>
    </div>
  )
}

/** The tools: undo, the formats and the charts while editing; the filter and comment always. */
function BookTools({
  editing,
  save,
  ask,
  commentOn,
  onFormat,
  onComment,
  onRetry,
  onUndo,
}: {
  editing: boolean
  save: Save | null
  ask: DockAsk | null
  commentOn: boolean
  onFormat: (format: BookFormat, color?: string) => void
  onComment: () => void
  onRetry: () => void
  onUndo: () => void
}) {
  const { t } = useTranslation('artifacts')
  useBarSave(save ? sheetSave(save, t) : null, onRetry)
  const undo = {
    label: t('doc.undo'),
    icon: Undo02Icon,
    disabled: !save?.undo || save.state === 'saving',
  }
  const does = (id: BookFormat, group: string, label: string, icon: IconSvgElement): DockTool => ({
    id,
    group,
    node: <DockButton label={label} icon={icon} onClick={() => onFormat(id)} />,
    more: [{ label, icon, onSelect: () => onFormat(id) }],
  })
  const picks = (
    id: string,
    group: string,
    label: string,
    icon: IconSvgElement,
    items: MenuItem[],
  ): DockTool => ({
    id,
    group,
    node: <DockMenu label={label} icon={icon} items={items} />,
    more: [{ label, icon, submenu: items }],
  })
  const numberItems: MenuItem[] = (['plain', 'number', 'currency', 'percent'] as const).map(
    (f) => ({ label: t(`sheet.format.${f}`), onSelect: () => onFormat(f) }),
  )
  const fillItems: MenuItem[] = [
    ...SHEET_FILLS.map((fill) => ({
      label: t(`sheet.fill.${fill.name}`),
      logo: <span className="awb-swatch" style={{ background: fill.color }} aria-hidden />,
      onSelect: () => onFormat('fill', fill.color),
    })),
    { label: t('sheet.fill.none'), divider: true, onSelect: () => onFormat('fill-none') },
  ]
  const borderItems: MenuItem[] = (
    ['border-all', 'border-outer', 'border-bottom', 'border-none'] as const
  ).map((f) => ({ label: t(`sheet.border.${f}`), onSelect: () => onFormat(f) }))
  const chartItems: MenuItem[] = (
    ['chart-column', 'chart-bar', 'chart-line', 'chart-area', 'chart-pie'] as const
  ).map((f) => ({ label: t(`sheet.chart.${f}`), onSelect: () => onFormat(f) }))
  const sortItems: MenuItem[] = [
    { label: t('sheet.sortAsc'), onSelect: () => onFormat('sort-asc') },
    { label: t('sheet.sortDesc'), onSelect: () => onFormat('sort-desc') },
  ]
  return (
    <ViewerDock
      ask={ask}
      tools={[
        (editing || save) && {
          id: 'undo',
          group: 'save',
          node: <DockButton {...undo} onClick={onUndo} />,
          more: [{ ...undo, onSelect: onUndo }],
        },
        ...(editing
          ? [
              does('bold', 'text', t('sheet.bold'), TextBoldIcon),
              does('italic', 'text', t('sheet.italic'), TextItalicIcon),
              picks('number', 'cells', t('sheet.format.label'), PercentIcon, numberItems),
              picks('fill', 'cells', t('sheet.fill.label'), PaintBucketIcon, fillItems),
              picks('border', 'cells', t('sheet.border.label'), BorderAll02Icon, borderItems),
              does('merge', 'cells', t('sheet.merge'), ArrowExpandIcon),
              picks('sort', 'data', t('sheet.sort'), SortingAZ01Icon, sortItems),
            ]
          : []),
        does('filter', 'data', t('sheet.filter'), FilterIcon),
        editing && picks('chart', 'data', t('sheet.chart.label'), ChartColumnIcon, chartItems),
        {
          id: 'comment',
          group: 'comment',
          node: (
            <DockButton
              label={t('sheet.comment')}
              icon={Comment01Icon}
              pressed={commentOn}
              onClick={onComment}
            />
          ),
          more: [{ label: t('sheet.comment'), icon: Comment01Icon, onSelect: onComment }],
        },
      ]}
    />
  )
}
