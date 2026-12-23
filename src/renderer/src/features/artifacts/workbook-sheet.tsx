import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowExpandIcon,
  BorderAll02Icon,
  ChartColumnIcon,
  Clock01Icon,
  Comment01Icon,
  FilterIcon,
  FunctionIcon,
  MoreHorizontalIcon,
  PaintBucketIcon,
  PercentIcon,
  SortingAZ01Icon,
  TextBoldIcon,
  TextItalicIcon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { CommentAnchor, CommentThread } from '@shared/artifact-comments'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import { RUNTIME_VERSION } from '@shared/artifact-runtime/page-messages'
import {
  BOOK_INPUT_CHARS,
  BOOK_TRACKED,
  type BookBox,
  type BookFormat,
  type BookKept,
  type BookReport,
  type BookSaveState,
  type BookState,
  type BookTrack,
} from '@shared/artifact-runtime/workbook-sheet'
import {
  shownSheetIndex,
  cellName,
  parseCell,
  parseRange,
  SHEET_FILLS,
  SHEET_LIMITS,
} from '@shared/artifact-sheet'
import { editedCellText, shownCellText } from '@shared/cell-edit'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import {
  dropPendingSheet,
  dropUnsaved,
  keepPendingSheet,
  keepUnsaved,
  useArtifactUnsavedStore,
} from '@renderer/stores/artifact-unsaved'
import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import { ArtifactIframe } from './artifact-iframe'
import { cellSoFar, useFollowScroll, type AgentFollow } from './agent-follow-model'
import { toast } from '@renderer/components/ui/toast'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { rangeKey, type PlaceAsk, type SheetWalk } from './change-walk'
import { matchingOpenThread, threadNumbers } from './comment-threads'
import { FrameLink } from './frame-link'
import { Waiting } from './page-frame'
import type { SheetAgent } from './page-sheet'
import { copyFromSheet } from './sheet-copy'
import { sheetSave } from './sheet-save'
import { SaveChip } from './tool-parts'
import { useSheetUnsaved } from './unsaved'
import { pageUrl, type ShownVersion } from './use-artifact'
import { rangeAnchor, type WorkbookOutline } from './use-workbook'
import { DockButton, DockRule, ViewerSlot } from './viewer-shell'
import { useShell } from './viewer-shell-context'
import './document-sheet.css'
import './workbook-sheet.css'

const PIN = 26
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
 * in a frame the window drives, the sheet tabs and the selection's sum under it, and the tools in
 * the dock. The frame reports the selection, where pinned cells lie, cells picked and how an edit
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
  agent,
  onAsk,
  asked,
  onAsked,
  focusThread,
  endRef,
  pillRef,
  follow = null,
  onSheet,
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
  /** What changed, which the grid tints and the viewer's pill walks. */
  walk: SheetWalk | null
  comments: BookComments
  agent: SheetAgent | null
  /** Asks the agent about the workbook, or cells of it. */
  onAsk: ((anchor: CommentAnchor) => void) | null
  /** Cells asked for by a link, a card or the pill, until they are shown. */
  asked: Pick<PlaceAsk, 'seq' | 'sheet' | 'range' | 'start' | 'flash'> | null
  onAsked: (seq: number) => void
  /** A thread chosen in the comments card, to go to and open. */
  focusThread: { thread: string; seq: number } | null
  /** Takes the place at the formula bar's end where the viewer puts its mode. */
  endRef?: (el: HTMLElement | null) => void
  /** Takes the place in the formula bar where the viewer puts its pill. */
  pillRef?: (el: HTMLElement | null) => void
  /** The agent writing it, for its cursor and Follow. */
  follow?: AgentFollow | null
  /** The sheet shown, from 0, which a CSV export writes. */
  onSheet?: (index: number) => void
  /** Who wrote a version, for a changed cell's card; null for the user or one not known. */
  writerOf?: (version: number) => { name: string; mark: ReactNode } | null
}) {
  const { t } = useTranslation('artifacts')
  const { tier } = useShell()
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
  const pendingKeptRef = useRef<BookKept | null>(null)
  const saveStateRef = useRef<BookSaveState | null>(null)
  // A change edited in an earlier frame that failed or was flushed on unmount, to verify or restore.
  const kept = useArtifactUnsavedStore((s) => {
    const failed = s.byId[id]?.sheet
    if (failed?.kind === 'sheet') return failed.kept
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
  useEffect(() => onSheet?.(sheet), [onSheet, sheet])

  // What changed, tinted on the sheet shown and marked on the tabs of the sheets it touched. An
  // older card lands on the latest version, where its cells are still where they were.
  const marking = !!walk && latest && version >= walk.to && walk.changes.kind === 'ranges'
  const changedRanges = useMemo(
    () => (marking && walk.changes.kind === 'ranges' ? walk.changes.ranges : []),
    [marking, walk],
  )
  const marks = useMemo(
    () =>
      changedRanges
        .filter((r) => r.sheet.toLowerCase() === sheetName?.toLowerCase())
        .map((r) => r.range),
    [changedRanges, sheetName],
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

  // Pins: the open threads on the sheet shown, numbered as their cards are.
  const numbered = useMemo(() => {
    const all = comments.threads ?? []
    const numbers = threadNumbers(all)
    return all
      .filter((thread) => thread.resolvedAt === null)
      .map((thread) => ({ thread, n: numbers.get(thread.id) ?? 0 }))
  }, [comments.threads])
  const pins = useMemo(
    () =>
      comments.shown && latest
        ? numbered.filter(
            ({ thread: { anchor } }) =>
              anchor.path === ARTIFACT_ENTRY &&
              anchor.page?.number === sheet + 1 &&
              anchor.tag === 'cells' &&
              parseRange(anchor.text) !== null,
          )
        : [],
    [comments.shown, latest, numbered, sheet],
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
  const placeOf = (key: string) => layout?.places.find((p) => p.key === key)?.box ?? null

  // The sheet's frame, loaded once for the artifact; versions come in through the viewer.
  const origin = url.slice(0, -1)
  const [src] = useState(() => pageUrl(url, shown.version))
  const link = useMemo(() => new FrameLink(origin, () => {}), [origin])
  const { reportSaveState, resetUnsaved } = useSheetUnsaved({
    id,
    slot: 'sheet',
    version: Math.max(version, save?.version ?? 0),
    failed: !!save && ['failed', 'conflict', 'refused'].includes(save.state),
    onRetry: () => link.post({ v: RUNTIME_VERSION, kind: 'select-book-do', do: 'retry' }),
    onDiscard: () => {
      pendingKeptRef.current = null
      saveStateRef.current = null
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

  // Keep any in-progress edit diff as an unmount/reload safety net in case the iframe's flush
  // cannot complete before teardown (for example large workbooks or offline failures).
  useEffect(() => {
    pendingKeptRef.current = null
    saveStateRef.current = null
    resetUnsaved()
    return () => {
      const pending = pendingKeptRef.current
      const currentState = saveStateRef.current
      if (pending && (currentState === 'editing' || currentState === 'saving')) {
        keepPendingSheet(id, { ...pending, autoSave: true })
      }
    }
  }, [id, reloads, resetUnsaved])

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
            setDraft({ sheet: report.sheet, range: report.range, box: report.box })
          }
          return
        }
        case 'save':
          setSave(report)
          saveStateRef.current = report.state
          if (report.state === 'saved' || report.kept === null) {
            pendingKeptRef.current = null
            dropUnsaved(id, 'sheet')
          } else if (
            report.state === 'failed' ||
            report.state === 'conflict' ||
            report.state === 'refused'
          ) {
            const unsaved = report.kept ?? pendingKeptRef.current
            pendingKeptRef.current = unsaved
            dropPendingSheet(id)
            if (unsaved) keepUnsaved(id, { kind: 'sheet', kept: { ...unsaved, autoSave: false } })
          } else if (report.kept) {
            pendingKeptRef.current = report.kept
          }
          reportSaveState(report.state)
          return
        case 'hover':
          setHover(report.cell === null ? null : report)
          return
        case 'unwritten':
          setUnwritten((n) => n + 1)
          sayUnwritten(report.cell)
          return
        case 'copy':
          void copyFromSheet(link.shown(), report)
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
  const showSheet = useCallback((index: number) => {
    setSheet(index)
    setDraft(null)
    setOpenThread(null)
  }, [])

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
    showSheet(at)
    goTo(range)
  }, [revealSeq, markRevealed, showSheet, goTo])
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
  const ask =
    onAsk && agent ? { label: t('sheet.ask', { agent: agent.name }), mark: agent.mark } : null
  const askCells = () => {
    if (!onAsk) return
    onAsk(
      selection
        ? rangeAnchor(version, sheet, sheetName, selection.range)
        : rangeAnchor(version, sheet, sheetName, 'A1'),
    )
  }
  const format = (value: BookFormat, color?: string) =>
    link.post({
      v: RUNTIME_VERSION,
      kind: 'select-book-format',
      format: value,
      ...(color && { color }),
    })

  const [tall, setTall] = useState(false)
  // The sheet the bar's cell is on, which the sheet asked for is not until the frame shows it.
  const shownSheet = layout?.sheets[layout.sheet] ?? null

  return (
    <>
      <div className="awb" data-tier={tier}>
        <FormulaBar
          key={`${unwritten}:${shownSheet ?? ''}:${selection?.cell ?? ''}:${selection?.input ?? ''}`}
          cell={selection?.cell ?? null}
          input={selection?.input ?? ''}
          cut={selection?.cut ?? false}
          editable={editing}
          save={
            save?.state === 'saved' && save.version !== null && save.version < version
              ? null
              : editing || (save && save.state !== 'saved')
                ? save
                : null
          }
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
          onRetry={() => link.post({ v: RUNTIME_VERSION, kind: 'select-book-do', do: 'retry' })}
          onUndo={() => link.post({ v: RUNTIME_VERSION, kind: 'select-book-do', do: 'undo' })}
          endRef={endRef}
          pillRef={pillRef}
        />
        <div className="awb-grid">
          <ArtifactIframe
            iframeRef={(el) => link.attach(el)}
            src={src}
            reloadSeq={reloads}
            title={sheetName ?? title}
            onPortReady={() => link.loaded()}
            onLoad={() => setLoaded(true)}
            className="awb-frame"
            dataLoaded={loaded}
          />
          {pins.map(({ thread, n }, i) => {
            const box = placeOf(`p${i}`)
            if (!box) return null
            const active = openThread === thread.id
            return (
              <button
                key={thread.id}
                type="button"
                className="ads-pin"
                data-active={active || undefined}
                style={{ left: box.x + box.width - PIN / 2, top: Math.max(0, box.y - PIN / 2) }}
                aria-label={t('doc.pin', { number: n })}
                aria-expanded={active}
                onClick={() => {
                  setDraft(null)
                  setOpenThread(active ? null : thread.id)
                }}
              >
                {n}
              </button>
            )
          })}
          {open &&
            (() => {
              const box = placeOf(`p${pins.indexOf(open)}`)
              return (
                <div
                  className="ads-pop"
                  style={{ left: popLeft(box?.x ?? 8), top: box ? box.y + box.height + 8 : 40 }}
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
          {draft && draft.sheet === sheet && (
            <div
              key={`${draft.sheet}:${draft.range}`}
              className="ads-pop"
              style={{
                left: popLeft((placeOf('draft') ?? draft.box).x),
                top: (() => {
                  const box = placeOf('draft') ?? draft.box
                  return box.y + box.height + 8
                })(),
              }}
            >
              {comments.draft(rangeAnchor(version, sheet, sheetName, draft.range), () =>
                setDraft(null),
              )}
            </div>
          )}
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
              <Icon icon={Add01Icon} size={15} />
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
                data-changed={changedSheets.has(name.toLowerCase()) || undefined}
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
      <BookDock
        editing={editing}
        narrow={tier === 'narrow'}
        changes={changedRanges.length > 0 ? changedRanges.length : null}
        ask={ask}
        commentOn={mode === 'comment'}
        onFormat={format}
        onComment={() => {
          const box = placeOf('sel')
          if (!selection || !box) return
          setOpenThread(null)
          setDraft({ sheet, range: selection.range, box })
        }}
        onChanges={() => {
          const place = (name: string) =>
            sheets.findIndex((each) => each.toLowerCase() === name.toLowerCase())
          const first = changedRanges.find((range) => !hidden.has(place(range.sheet)))
          if (!first) return
          const index = place(first.sheet)
          if (index >= 0) showSheet(index)
          goTo(first.range)
        }}
        onAsk={ask ? askCells : null}
      />
    </>
  )
}

/**
 * The cell's address, fx and what the cell holds, typed into in Edit; the save state at its end.
 * It is one line high and opens to show more; Alt+Enter breaks the line and Enter submits.
 */
function FormulaBar({
  cell,
  input,
  cut,
  editable,
  save,
  tall,
  onTall,
  onGo,
  onInput,
  onUnwritten,
  onRetry,
  onUndo,
  endRef,
  pillRef,
}: {
  cell: string | null
  input: string
  /** Whether `input` is only the start of what the cell holds, which is then not edited here. */
  cut: boolean
  editable: boolean
  save: Save | null
  tall: boolean
  onTall: (tall: boolean) => void
  onGo: (address: string) => void
  onInput: (cell: string, text: string) => void
  /** What was typed for `cell` is gone, since another cell or text took its place in the bar. */
  onUnwritten: (cell: string) => void
  onRetry: () => void
  onUndo: () => void
  endRef?: (el: HTMLElement | null) => void
  pillRef?: (el: HTMLElement | null) => void
}) {
  const { t } = useTranslation('artifacts')
  const cutId = useId()
  const [address, setAddress] = useState(cell ?? '')
  const [text, setText] = useState(() => shownCellText(input))
  const writable = editable && !cut && cell !== null && parseCell(cell) !== null
  // What the cell was last given, so leaving the bar after Enter does not write it again.
  const given = useRef(input)
  const cancelled = useRef(false)
  const submit = () => {
    if (!writable || cancelled.current) return
    const next = editedCellText(input, text)
    if (next === given.current) return
    given.current = next
    if (next.length > (next.startsWith('=') ? SHEET_LIMITS.formula : BOOK_INPUT_CHARS)) {
      toast(t('sheet.typedTooLong'), undefined, { tone: 'warning' })
    } else onInput(cell, next)
  }
  const cancel = (field: HTMLTextAreaElement) => {
    given.current = input
    setText(shownCellText(input))
    // Leaving the bar submits, and would still see the text just dropped.
    cancelled.current = true
    field.blur()
    cancelled.current = false
  }
  // Typed and not submitted when the bar turns to another cell, as right after a quick switch.
  const dropped = useRef<(() => void) | null>(null)
  useEffect(() => {
    dropped.current = () => {
      if (writable && editedCellText(input, text) !== given.current) onUnwritten(cell)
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
        <Icon icon={FunctionIcon} size={15} />
      </span>
      <textarea
        className="awb-formula"
        value={text}
        rows={1}
        wrap={tall ? 'soft' : 'off'}
        readOnly={!writable}
        aria-label={t('sheet.formula')}
        spellCheck={false}
        maxLength={BOOK_INPUT_CHARS}
        onChange={(event) => setText(event.target.value)}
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
        aria-describedby={cut ? cutId : undefined}
        onBlur={submit}
      />
      {cut && (
        <span id={cutId} className="awb-cut" title={t('sheet.inputCut')}>
          {t('sheet.inputCut')}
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
        <Icon icon={ArrowDown01Icon} size={14} />
      </button>
      {pillRef && <span ref={pillRef} className="awb-fbar__pill" />}
      {save && (
        <span className="awb-fbar__end">
          <SaveChip save={sheetSave(save, t)} onRetry={onRetry} />
          <button
            type="button"
            className="awb-undo"
            aria-label={t('doc.undo')}
            title={t('doc.undo')}
            disabled={!save.undo || save.state === 'saving'}
            onClick={onUndo}
          >
            <Icon icon={Undo02Icon} size={14} />
          </button>
        </span>
      )}
      {endRef && <span ref={endRef} className="awb-fbar__end" />}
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

/** The tools: formats while editing; what changed and the filter while viewing; comment and ask. */
function BookDock({
  editing,
  narrow,
  changes,
  ask,
  commentOn,
  onFormat,
  onComment,
  onChanges,
  onAsk,
}: {
  editing: boolean
  narrow: boolean
  changes: number | null
  ask: { label: string; mark: ReactNode } | null
  commentOn: boolean
  onFormat: (format: BookFormat, color?: string) => void
  onComment: () => void
  onChanges: () => void
  onAsk: (() => void) | null
}) {
  const { t } = useTranslation('artifacts')
  const numberItems: MenuItem[] = (['plain', 'number', 'currency', 'percent'] as const).map(
    (f) => ({
      label: t(`sheet.format.${f}`),
      onSelect: () => onFormat(f),
    }),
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
  const menu = (
    label: string,
    icon: Parameters<typeof Icon>[0]['icon'],
    items: MenuItem[],
    words?: string,
  ) => (
    <Dropdown
      side="top"
      align="start"
      items={items}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          aria-label={words ? undefined : label}
          title={label}
          aria-expanded={open}
          aria-haspopup="menu"
          onClick={toggle}
          className="avs-dock__btn"
          data-text={words ? '' : undefined}
        >
          <Icon icon={icon} size={15} />
          {words}
        </button>
      )}
    />
  )
  const askButton = ask && onAsk && (
    <button
      type="button"
      title={ask.label}
      onClick={onAsk}
      className="avs-dock__btn aps-ask"
      data-text=""
    >
      <span className="aps-ask__mark" aria-hidden>
        {ask.mark}
      </span>
      {!narrow && ask.label}
    </button>
  )
  const comment = (
    <DockButton
      label={t('sheet.comment')}
      icon={Comment01Icon}
      pressed={commentOn}
      onClick={onComment}
    />
  )
  if (!editing) {
    return (
      <ViewerSlot slot="dock">
        {changes !== null && (
          <DockButton label={t('doc.changes')} icon={Clock01Icon} onClick={onChanges}>
            {narrow ? undefined : t('doc.changes')}
          </DockButton>
        )}
        <DockButton
          label={t('sheet.filter')}
          icon={FilterIcon}
          onClick={() => onFormat('filter')}
        />
        <DockRule />
        {comment}
        {askButton}
      </ViewerSlot>
    )
  }
  if (narrow) {
    const more: MenuItem[] = [
      ...numberItems,
      { label: t('sheet.bold'), divider: true, onSelect: () => onFormat('bold') },
      { label: t('sheet.italic'), onSelect: () => onFormat('italic') },
      { label: t('sheet.merge'), onSelect: () => onFormat('merge') },
      { label: t('sheet.sortAsc'), divider: true, onSelect: () => onFormat('sort-asc') },
      { label: t('sheet.sortDesc'), onSelect: () => onFormat('sort-desc') },
      ...chartItems.map((item, i) => (i === 0 ? { ...item, divider: true } : item)),
    ]
    return (
      <ViewerSlot slot="dock">
        {menu(t('viewer.more'), MoreHorizontalIcon, more)}
        {menu(t('sheet.fill.label'), PaintBucketIcon, fillItems)}
        {menu(t('sheet.border.label'), BorderAll02Icon, borderItems)}
        <DockRule />
        {comment}
        {askButton}
      </ViewerSlot>
    )
  }
  return (
    <ViewerSlot slot="dock">
      {menu(t('sheet.format.label'), PercentIcon, numberItems, t('sheet.format.label'))}
      <DockButton
        label={t('sheet.format.percent')}
        icon={PercentIcon}
        onClick={() => onFormat('percent')}
      />
      <DockRule />
      <DockButton label={t('sheet.bold')} icon={TextBoldIcon} onClick={() => onFormat('bold')} />
      <DockButton
        label={t('sheet.italic')}
        icon={TextItalicIcon}
        onClick={() => onFormat('italic')}
      />
      {menu(t('sheet.fill.label'), PaintBucketIcon, fillItems)}
      {menu(t('sheet.border.label'), BorderAll02Icon, borderItems)}
      <DockButton
        label={t('sheet.merge')}
        icon={ArrowExpandIcon}
        onClick={() => onFormat('merge')}
      />
      <DockRule />
      {menu(t('sheet.sort'), SortingAZ01Icon, [
        { label: t('sheet.sortAsc'), onSelect: () => onFormat('sort-asc') },
        { label: t('sheet.sortDesc'), onSelect: () => onFormat('sort-desc') },
      ])}
      <DockButton label={t('sheet.filter')} icon={FilterIcon} onClick={() => onFormat('filter')} />
      {menu(t('sheet.chart.label'), ChartColumnIcon, chartItems)}
      <DockRule />
      {comment}
      {askButton}
    </ViewerSlot>
  )
}
