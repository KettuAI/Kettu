import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Alert02Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkSquare02Icon,
  Delete02Icon,
  DeletePutBackIcon,
  FolderAddIcon,
  Search01Icon,
  SlidersHorizontalIcon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import { flushSync } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { artifactModifiedAt, NO_SESSION, type ArtifactSummary } from '@shared/artifacts'
import { shownAccess } from '@shared/sharing'
import type { AgentId } from '@shared/thread'
import {
  Dropdown,
  FilterButton,
  Icon,
  Popover,
  SearchField,
  SectionHead,
  Tabs,
} from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { EmptyNote } from '@renderer/components/ui/empty'
import { Notice } from '@renderer/features/routines/kit'
import {
  GRID_COLUMN_GAP,
  GRID_ROW_GAP,
  GROUP_HEAD_HEIGHT,
  buildVirtualGridLayout,
  computeColumns,
  estimateCardHeight,
  findVisibleRange,
  resolveCardFocusTarget,
  type FocusMoveKey,
  type VirtualGroupInput,
  type VirtualGridLayout,
  type VisibleRange,
} from '@renderer/lib/artifacts-virtual'
import { useUiScale } from '@renderer/lib/ui-scale'
import { basename, longAgo } from '@renderer/lib/format'
import { useHostContext } from '@renderer/lib/host-features'
import { hostOfPath } from '@renderer/lib/host-paths'
import { artifactHost } from '@renderer/lib/host'
import { PAGE_TITLE, PageHead } from '@renderer/features/shell/top-bar'
import { AwayContent, WindowHostAway } from '@renderer/features/shell/window-host-away'
import {
  useActiveHostWorkspace,
  useHostName,
  useNamesHosts,
  useWindowHost,
  useWindowHosts,
} from '@renderer/stores/window-host'
import { useWindowArtifacts } from './window-artifacts'
import { isMac, isMod, isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { agentName, useAgentsStore } from '@renderer/stores/agents'
import {
  artifactListShown,
  askArtifactDialog,
  clearArtifactsFilters,
  retryArtifacts,
  setArtifactsAgentFilter,
  setArtifactsBinOpen,
  setArtifactsFilter,
  setArtifactsKindFilter,
  setArtifactsOnlyChanged,
  setArtifactsProjectFilter,
  setArtifactsStatusFilter,
  toggleArtifactsGroupFolded,
  useArtifactsStore,
  type BatchArtifactTarget,
} from '@renderer/stores/artifacts'
import { findProjectForPath, useProjectsStore } from '@renderer/stores/projects'
import { localSharing } from '@renderer/stores/sharing'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  leaveArtifactsFolder,
  ONLINE_HOSTS,
  openArtifact,
  returnedTo,
  useViewStore,
} from '@renderer/stores/view'
import { openArtifactsFolder, setArtifactsArrange } from '@renderer/stores/artifacts-folder'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { artifactSharing, isArtifactPublishedNow } from './artifact-host'
import { ArtifactCard, CardSkeleton, type SelectEvent } from './artifact-card'
import type { OpenAt } from './artifact-tile'
import { askForArtifact } from './ask'
import { runBatchRestore, runBatchSoftDelete } from './batch-ops'
import {
  groupSelectionState,
  invertSelectionInView,
  pruneArtifactSelection,
  selectAllInView,
  toggleArtifactSelection,
  toggleGroupSelection,
  type SelectionScope,
} from './batch-selection'
import { LiveBulkBar, SelectHint, TrashBulkBar } from './bulk-bar'
import { moveFocusAmong } from './card-focus'
import { FolderPicker } from './folder-picker'
import { EmptyFolder, FolderHead, FolderTiles, type FolderMenu } from './folders'
import { growInto, shrinkFrom } from './glide'
import { ImportError, ImportMenu } from './import-menu'
import { isEditable } from './keys'
import { KIND_ICON } from './kinds'
import {
  agentsOf,
  ARRANGEMENTS,
  ARTIFACT_KINDS,
  ARTIFACT_STATUSES,
  artifactKind,
  filterArtifacts,
  isUnseen,
  NO_PROJECT,
  projectsOf,
  type ArtifactArrange,
  type ArtifactKind,
  type ArtifactStatus,
} from './model'
import { GroupHeader, type SessionInfo } from './page-groups'
import {
  createFolder,
  dissolveFolder,
  moveArtifacts,
  pinArtifacts,
  placeArtifacts,
  placeFolder,
  placePinned,
  renameFolder,
} from './shelf-actions'
import {
  cardPlace,
  shiftedIndex,
  TILE_ROW_GAP,
  useShelfDrag,
  type CardDrag,
  type ShelfDrag,
  type SlotGroup,
} from './shelf-drag'
import {
  folderById,
  FOLDERS_GROUP,
  pageGroups,
  PINNED_GROUP,
  REST_GROUP,
  type Folder,
} from './shelf-model'
import { ShelfTray } from './shelf-tray'
import { KindSketch } from './sketch'
import { useCellMotion } from './use-cell-motion'
import { useShelved } from './use-shelved'
import { readWaitingReplies, useWaitingCounts } from './waiting-replies'
import { useArtifactShelfStore } from '@renderer/stores/artifact-shelf'
import './artifacts.css'
import './shelf.css'

/** Where each list was scrolled when it was left, for Back: a folder's by its id, the page's by ''. */
const scrolledTo = new Map<string, number>()
/** What the page being opened is to start with, such as everything in a folder selected. */
let startWith: PageStart | null = null

interface PageStart {
  select?: 'all'
  into?: Folder
}

function takeStart(): PageStart | null {
  const start = startWith
  startWith = null
  return start
}

function openFolder(folder: Folder, start: PageStart | null = null): void {
  startWith = start
  openArtifactsFolder(folder.id)
}

/** To the page with everything on it, where a selection goes into `folder`. */
function pickFor(folder: Folder): void {
  startWith = { into: folder }
  leaveArtifactsFolder()
}
/** A folder tile's height, as the cards' own stylesheet has it. */
const TILE_HEIGHT = 58
/** 缓存上次测得的网格宽度、视口高度与单卡高度，再次切回产物页时首帧即可精准虚拟化无跳动。 */
let lastGridWidth = 960
let lastViewportHeight = 760
let lastCardHeight: number | null = null
let lastCardHeightWidth = 0

const EMPTY_SELECTION: ReadonlySet<string> = new Set()
/** 回收站超过该数量时自动启用虚拟网格，避免大批量删除后展开卡顿。 */
const TRASH_VIRTUAL_THRESHOLD = 24
const FOCUS_MOVE_KEYS = new Set<string>([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
])

function toBatchTarget(artifact: ArtifactSummary): BatchArtifactTarget {
  return {
    id: artifact.id,
    title: artifact.title,
    versions: artifact.version,
    published: isArtifactPublishedNow(artifact.id),
  }
}

/** The area the viewer takes, which the page's own scroller covers. */
function viewerArea(): DOMRect | null {
  return document.querySelector<HTMLElement>('.k-arts-scroll')?.getBoundingClientRect() ?? null
}

function pageOf(id: string): HTMLElement | null {
  return (
    document
      .querySelector(`[data-artifact-card="${CSS.escape(id)}"]`)
      ?.querySelector<HTMLElement>('.k-art__page') ?? null
  )
}

/** Opens the viewer from a card, its page growing into it; Back returns to the card. */
function openFromPage(id: string, { history = false, at }: { history?: boolean; at?: OpenAt }) {
  useArtifactsStore.setState({ opened: id })
  growInto(pageOf(id), viewerArea(), () =>
    openArtifact(id, { history, page: at?.page, slide: at?.slide }),
  )
}

/** In the tooltip only, so it reads the time as it opens. */
function VersionTime({ artifact }: { artifact: ArtifactSummary }) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  const at = artifactModifiedAt(artifact)
  return (
    <span>
      {at !== null
        ? t('card.when', { version: artifact.version, time: longAgo(at, now) })
        : t('card.version', { version: artifact.version })}
    </span>
  )
}

/** Published so that someone else can open it, by its code or its link. */
function isPublished(id: string): boolean {
  const pages = artifactSharing(id).useSharingStore.getState().status?.published ?? []
  return pages.some((page) => page.id === id && shownAccess(page) !== 'private')
}

/**
 * Every artifact as a card, the pinned ones and the folders apart, the most recently modified first
 * or as the user arranges them, under its search and filters, with what changed since the user last
 * opened it; Recently deleted is a row at the foot, open with `deleted`. With `folder`, what is in
 * that folder alone.
 */
export default function ArtifactsPage({
  deleted,
  folder: folderId = null,
}: {
  deleted: boolean
  folder?: string | null
}) {
  const { t, i18n } = useTranslation(['artifacts', 'common'])
  const { list: everything, deleted: trash, away, read } = useWindowArtifacts()
  const shelved = useShelved(everything)
  const shelves = useArtifactShelfStore((s) => s.byHost)
  const older = useArtifactShelfStore((s) => s.older)
  const folder = folderById(shelved.folders, folderId)
  const list = folderId === null ? everything : (folder?.artifacts ?? null)
  const place = folderId ?? ''
  const windowHost = useWindowHost()
  const activeWorkspace = useActiveHostWorkspace()
  const windowHostList = useWindowHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const namesHosts = useNamesHosts()
  const hostName = useHostName()
  // Every host side by side: each card of another host says which one it is on.
  const hostOf = (id: string): string | null => {
    const hostId = artifactHost(id)
    return namesHosts && windowHost.kind === 'all' && hostId !== null ? hostName(hostId) : null
  }
  const error = useArtifactsStore((s) => s.error)
  const filter = useArtifactsStore((s) => s.filter)
  const kindFilter = useArtifactsStore((s) => s.kindFilter)
  const projectFilter = useArtifactsStore((s) => s.projectFilter)
  const agentFilter = useArtifactsStore((s) => s.agentFilter)
  const statusFilter = useArtifactsStore((s) => s.statusFilter)
  const onlyChanged = useArtifactsStore((s) => s.onlyChanged)
  const importFailed = useArtifactsStore((s) => s.importFailed)
  const foldedGroups = useArtifactsStore((s) => s.foldedGroups)
  const binOpen = useArtifactsStore((s) => s.binOpen)
  const arrange = useViewStore((s) =>
    folderId === null
      ? s.artifactsView.arrange
      : ((folder?.parts ?? []).flatMap((part) => s.artifactsView.folders[part.id] ?? [])[0] ??
        'recent'),
  )
  const setArrange = (next: ArtifactArrange): void =>
    setArtifactsArrange(folder ? folder.parts.map((part) => part.id) : null, next)
  const resetSeq = useViewStore((s) => s.sidebarResetSeq.artifacts)
  const projects = useProjectsStore((s) => s.projects)
  const sessions = useSessionInfo(list, trash)
  const scroller = useRef<HTMLDivElement>(null)
  const cardsBox = useRef<HTMLDivElement>(null)
  const pageContent = useRef<HTMLDivElement>(null)
  const firstRow = useRef<HTMLDivElement | null>(null)
  const bin = useRef<HTMLDivElement>(null)
  const [initialOpened] = useState(() => useArtifactsStore.getState().opened)
  const [shouldRestoreScroll] = useState(
    () =>
      initialOpened !== null ||
      returnedTo({
        kind: 'artifacts',
        ...(deleted ? { deleted: true } : {}),
        ...(folderId !== null ? { folder: folderId } : {}),
      }),
  )
  const [hasScrolled, setHasScrolled] = useState(() => shouldRestoreScroll)
  const [viewport, setViewport] = useState(() => ({
    width: lastGridWidth,
    height: lastViewportHeight,
    listOffset: 0,
    scrollTop: shouldRestoreScroll ? (scrolledTo.get(place) ?? 0) : 0,
  }))
  const [measuredCardHeight, setMeasuredCardHeight] = useState<number | null>(() =>
    lastCardHeightWidth === lastGridWidth ? lastCardHeight : null,
  )
  const [active, setActive] = useState<string | null>(null)
  const folded = useMemo(() => new Set(foldedGroups), [foldedGroups])
  const prevResetSeqRef = useRef(resetSeq)
  const [selectionScope, setSelectionScope] = useState<SelectionScope | null>(null)
  const [rawSelectedIds, setRawSelectedIds] = useState<ReadonlySet<string>>(EMPTY_SELECTION)
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(null)
  const [batchBusy, setBatchBusy] = useState(false)
  // The folder whose name is being typed, or a new one before the page has it.
  const [naming, setNaming] = useState<string | 'new' | null>(null)
  // The folder the page's selection is being made for.
  const [into, setInto] = useState<Folder | null>(null)
  // Cards let go over New folder or the other folders, until one is picked for them.
  const [dropped, setDropped] = useState<{ ids: readonly string[]; naming: boolean } | null>(null)
  const wantsReplies = statusFilter.includes('reply')
  const wantsPublished = statusFilter.includes('published')
  // 仅当启用“待回复”或“已发布”状态筛选时才订阅全量映射，避免卡片逐个拉取评论数触发整页级联重渲染。
  const replies = useWaitingCounts(wantsReplies)
  const published = localSharing.useSharingStore((s) =>
    wantsPublished ? s.status?.published : undefined,
  )
  const shortcutsRef = useRef({
    selecting: false,
    exitSelectMode: () => {},
    selectAll: () => {},
  })
  const pendingFocusRef = useRef<string | null>(null)
  const scrollRafRef = useRef(0)
  const latestVirtualRef = useRef<{
    layout: VirtualGridLayout<ArtifactSummary>
    range: VisibleRange
    overscan: number
    listOffset: number
    viewportHeight: number
  } | null>(null)

  useEffect(() => {
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [])

  // 从外部跳入「最近删除」时展开底部抽屉并滚动到可见区域。
  useEffect(() => {
    if (!deleted) return
    setArtifactsBinOpen(true)
    requestAnimationFrame(() => bin.current?.scrollIntoView({ block: 'start' }))
  }, [deleted])

  // 原地再次点击侧边栏「产出品」重置回首页时，同步将列表滚动条与虚拟视口归零。
  useEffect(() => {
    if (resetSeq === prevResetSeqRef.current) return
    prevResetSeqRef.current = resetSeq
    scrolledTo.set('', 0)
    if (scroller.current) scroller.current.scrollTop = 0
    const frame = requestAnimationFrame(() => {
      setViewport((prev) => (prev.scrollTop === 0 ? prev : { ...prev, scrollTop: 0 }))
    })
    return () => cancelAnimationFrame(frame)
  }, [resetSeq])

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || useViewStore.getState().settings.open) return
      // Not while a menu or tooltip of the page takes the key.
      const onPage =
        event.target === document.body || scroller.current?.contains(event.target as Node)
      if (isMod(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        const field = scroller.current?.querySelector<HTMLInputElement>('.ui-as-search input')
        field?.focus()
        field?.select()
      } else if (
        isMod(event) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'a' &&
        shortcutsRef.current.selecting &&
        useArtifactsStore.getState().dialog === null &&
        onPage &&
        !isEditable(event.target)
      ) {
        event.preventDefault()
        shortcutsRef.current.selectAll()
      } else if (event.key === 'Escape' && onPage && !isEditable(event.target)) {
        if (useArtifactsStore.getState().dialog !== null) return
        if (shortcutsRef.current.selecting) {
          event.preventDefault()
          shortcutsRef.current.exitSelectMode()
        } else if (useArtifactsStore.getState().filter) {
          event.preventDefault()
          setArtifactsFilter('')
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // 从查看器返回或从其他会话切回产出品页时恢复滚动位置；仅在从查看器返回时聚焦原卡片并播放缩放动画。
  const ready = list !== null
  // The folder was dissolved, here or elsewhere, or the window went over to a host without it.
  const gone = folderId !== null && everything !== null && folder === null
  useEffect(() => {
    if (gone) leaveArtifactsFolder({ gone: true })
  }, [gone])
  useLayoutEffect(() => {
    const view = scroller.current
    if (!view) return
    const { opened } = useArtifactsStore.getState()
    if (ready && opened) {
      view.scrollTop = scrolledTo.get(place) ?? 0
      const card = view.querySelector<HTMLElement>(`[data-artifact-card="${CSS.escape(opened)}"]`)
      // Its focus event makes it the cards' Tab stop.
      card?.focus({ preventScroll: true })
      shrinkFrom(
        card?.querySelector<HTMLElement>('.k-art__page') ?? null,
        view.getBoundingClientRect(),
      )
      useArtifactsStore.setState({ opened: null })
      return
    }
    if (
      ready &&
      !deleted &&
      returnedTo({ kind: 'artifacts', ...(place ? { folder: place } : {}) })
    ) {
      const targetTop = scrolledTo.get(place) ?? 0
      view.scrollTop = targetTop
      const frame = requestAnimationFrame(() => {
        setViewport((prev) =>
          prev.scrollTop === targetTop ? prev : { ...prev, scrollTop: targetTop },
        )
      })
      return () => cancelAnimationFrame(frame)
    }
    if (!deleted) view.scrollTop = 0
    return undefined
  }, [ready, deleted, place])

  // Needs your reply counts every artifact once it is picked; cards in view count their own.
  useEffect(() => {
    if (wantsReplies && list) readWaitingReplies(list.map((a) => a.id))
  }, [wantsReplies, list])

  const collator = useMemo(
    () => new Intl.Collator(i18n.language, { numeric: true, sensitivity: 'base' }),
    [i18n.language],
  )
  const agentOf = useMemo(() => {
    return (id: string): AgentId | null => sessions.get(id)?.agentId ?? null
  }, [sessions])
  const hasStatus = useMemo(
    () =>
      (artifact: ArtifactSummary, status: ArtifactStatus): boolean =>
        status === 'updated'
          ? isUnseen(artifact)
          : status === 'reply'
            ? (replies.get(artifact.id) ?? 0) > 0
            : isPublished(artifact.id),
    // Published pages are read when the filter runs; this keeps it in step with them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [replies, published],
  )
  // The search's count is out of what the other filters keep.
  const filtered = useMemo(
    () =>
      list
        ? filterArtifacts(list, {
            title: '',
            kind: kindFilter,
            project: projectFilter,
            agent: agentFilter,
            agentOf,
            status: statusFilter,
            hasStatus,
          }).filter((artifact) => !onlyChanged || isUnseen(artifact))
        : [],
    [list, kindFilter, projectFilter, agentFilter, agentOf, statusFilter, hasStatus, onlyChanged],
  )
  const shown = useMemo(
    () =>
      filter.trim()
        ? filterArtifacts(filtered, { title: filter, kind: null, project: [] })
        : filtered,
    [filtered, filter],
  )
  const finding =
    !!filter.trim() ||
    kindFilter !== null ||
    projectFilter.length > 0 ||
    agentFilter.length > 0 ||
    statusFilter.length > 0 ||
    onlyChanged
  const groups = useMemo(
    () =>
      pageGroups(
        shown,
        shelved,
        arrange,
        { projects, collator },
        { finding, inFolder: folderId !== null, folded, naming: naming === 'new' },
      ),
    [shown, shelved, arrange, projects, collator, finding, folderId, folded, naming],
  )
  const changedCount = useMemo(() => (list ? list.filter(isUnseen).length : 0), [list])
  const orderedLiveIds = useMemo(
    () => groups.flatMap((g) => g.artifacts.map((a) => a.id)),
    [groups],
  )
  const renderedLiveIds = useMemo(
    () => groups.flatMap((g) => (folded.has(g.key) ? [] : g.artifacts.map((a) => a.id))),
    [groups, folded],
  )
  const orderedTrashIds = useMemo(() => (trash ?? []).map((a) => a.id), [trash])

  // Drop selected ids that a filter, search, or host change hid so they never return if filters widen.
  const filterKey = JSON.stringify([
    filter,
    kindFilter,
    projectFilter,
    agentFilter,
    statusFilter,
    onlyChanged,
    windowHostList,
  ])
  const [filterKeyWas, setFilterKeyWas] = useState(filterKey)
  if (filterKey !== filterKeyWas) {
    setFilterKeyWas(filterKey)
    if (selectionScope === 'live' && rawSelectedIds.size > 0) {
      const pruned = pruneArtifactSelection(rawSelectedIds, orderedLiveIds)
      if (pruned.size !== rawSelectedIds.size) setRawSelectedIds(pruned)
      if (selectionAnchorId !== null && !orderedLiveIds.includes(selectionAnchorId)) {
        setSelectionAnchorId(null)
      }
    }
  }

  const liveSelecting = !away && selectionScope === 'live' && orderedLiveIds.length > 0
  const trashSelecting =
    !away && selectionScope === 'trash' && binOpen && orderedTrashIds.length > 0
  const activeLiveSelection = useMemo(
    () =>
      liveSelecting ? pruneArtifactSelection(rawSelectedIds, orderedLiveIds) : EMPTY_SELECTION,
    [liveSelecting, rawSelectedIds, orderedLiveIds],
  )
  const activeTrashSelection = useMemo(
    () =>
      trashSelecting ? pruneArtifactSelection(rawSelectedIds, orderedTrashIds) : EMPTY_SELECTION,
    [trashSelecting, rawSelectedIds, orderedTrashIds],
  )

  const exitSelectMode = () => {
    setInto(null)
    setSelectionScope(null)
    setRawSelectedIds(EMPTY_SELECTION)
    setSelectionAnchorId(null)
  }

  const toggleLiveSelectMode = () => {
    if (batchBusy || away) return
    if (liveSelecting) {
      exitSelectMode()
    } else if (orderedLiveIds.length > 0) {
      setSelectionScope('live')
      setRawSelectedIds(EMPTY_SELECTION)
      setSelectionAnchorId(null)
    }
  }

  const toggleTrashSelectMode = () => {
    if (batchBusy || away) return
    if (trashSelecting) {
      exitSelectMode()
    } else if (orderedTrashIds.length > 0) {
      setArtifactsBinOpen(true)
      setSelectionScope('trash')
      setRawSelectedIds(EMPTY_SELECTION)
      setSelectionAnchorId(null)
    }
  }

  const toggleCardSelection = (scope: SelectionScope, id: string, event: SelectEvent) => {
    if (batchBusy || away) return
    const ordered = scope === 'live' ? renderedLiveIds : orderedTrashIds
    const current = scope === 'live' ? activeLiveSelection : activeTrashSelection
    const alreadyInScope = selectionScope === scope
    if (!alreadyInScope) {
      const initialAnchor = event.shiftKey && active && ordered.includes(active) ? active : null
      const next = toggleArtifactSelection(
        EMPTY_SELECTION,
        ordered,
        id,
        initialAnchor,
        event.shiftKey,
      )
      if (scope === 'trash') setArtifactsBinOpen(true)
      setSelectionScope(scope)
      setRawSelectedIds(next.selected)
      setSelectionAnchorId(next.anchorId)
      return
    }
    const next = toggleArtifactSelection(current, ordered, id, selectionAnchorId, event.shiftKey)
    setRawSelectedIds(next.selected)
    setSelectionAnchorId(next.anchorId)
  }

  const toggleGroup = (groupIds: readonly string[]) => {
    if (batchBusy || !liveSelecting) return
    setRawSelectedIds(toggleGroupSelection(activeLiveSelection, groupIds))
    setSelectionAnchorId(groupIds.at(-1) ?? null)
  }

  const selectAllLive = () => {
    if (batchBusy || !liveSelecting) return
    setRawSelectedIds(selectAllInView(orderedLiveIds))
    setSelectionAnchorId(orderedLiveIds.at(-1) ?? null)
  }

  const invertLive = () => {
    if (batchBusy || !liveSelecting) return
    setRawSelectedIds(invertSelectionInView(orderedLiveIds, activeLiveSelection))
    setSelectionAnchorId(null)
  }

  const selectAllTrash = () => {
    if (batchBusy || !trashSelecting) return
    setRawSelectedIds(selectAllInView(orderedTrashIds))
    setSelectionAnchorId(orderedTrashIds.at(-1) ?? null)
  }

  const invertTrash = () => {
    if (batchBusy || !trashSelecting) return
    setRawSelectedIds(invertSelectionInView(orderedTrashIds, activeTrashSelection))
    setSelectionAnchorId(null)
  }

  const afterBatchRemoved = (succeededIds: readonly string[], requestedCount: number) => {
    if (succeededIds.length >= requestedCount) {
      exitSelectMode()
      return
    }
    if (succeededIds.length === 0) return
    const removed = new Set(succeededIds)
    setRawSelectedIds((prev) => new Set([...prev].filter((id) => !removed.has(id))))
  }

  const selectedLiveArtifacts = useMemo(
    () => shown.filter((artifact) => activeLiveSelection.has(artifact.id)),
    [shown, activeLiveSelection],
  )
  const selectedTrashArtifacts = useMemo(
    () => (trash ?? []).filter((artifact) => activeTrashSelection.has(artifact.id)),
    [trash, activeTrashSelection],
  )

  const handleBatchSoftDelete = async () => {
    if (selectedLiveArtifacts.length === 0 || batchBusy || away) return
    const targets = selectedLiveArtifacts.map(toBatchTarget)
    if (targets.some((item) => item.published)) {
      askArtifactDialog({
        kind: 'deleteBatch',
        items: targets,
        onDone: (succeededIds) => afterBatchRemoved(succeededIds, targets.length),
      })
      return
    }
    setBatchBusy(true)
    try {
      const result = await runBatchSoftDelete(targets)
      afterBatchRemoved(result.succeededIds, targets.length)
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchRestore = async (items: readonly ArtifactSummary[]) => {
    if (items.length === 0 || batchBusy || away) return
    setBatchBusy(true)
    try {
      const result = await runBatchRestore(items)
      if (selectionScope === 'trash') {
        afterBatchRemoved(result.succeededIds, items.length)
      }
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchErase = (items: readonly ArtifactSummary[], mode: 'selected' | 'emptyTrash') => {
    if (items.length === 0 || batchBusy || away) return
    const targets = items.map(toBatchTarget)
    askArtifactDialog({
      kind: 'eraseBatch',
      mode,
      items: targets,
      onDone: (succeededIds) => {
        if (selectionScope === 'trash') {
          afterBatchRemoved(succeededIds, targets.length)
        }
      },
    })
  }

  useLayoutEffect(() => {
    shortcutsRef.current = {
      selecting: liveSelecting || trashSelecting,
      exitSelectMode,
      selectAll: () => {
        if (liveSelecting) selectAllLive()
        else if (trashSelecting) selectAllTrash()
      },
    }
  })

  const projectNameForPath = useCallback(
    (path: string): string => findProjectForPath(projects, path)?.name ?? basename(path),
    [projects],
  )
  const projectName = useCallback(
    (artifact: ArtifactSummary): string =>
      artifact.scratch ? t('page.noProject') : projectNameForPath(artifact.project),
    [projectNameForPath, t],
  )
  const sessionName = useCallback(
    (id: string): string => {
      if (id === NO_SESSION) return t('page.imported')
      const info = sessions.get(id)
      if (!info) return t('page.deletedSession')
      return info.title ?? t('common:untitledSession')
    },
    [sessions, t],
  )
  // The time the line ends with: when the artifact's content was last modified.
  const timeOf = (artifact: ArtifactSummary): number | null => artifactModifiedAt(artifact)
  const query = filter.trim()

  const toggleSelectionRef = useRef(toggleCardSelection)
  useLayoutEffect(() => {
    toggleSelectionRef.current = toggleCardSelection
  })
  const handleToggleSelection = useCallback(
    (scope: SelectionScope, id: string, event: SelectEvent) => {
      toggleSelectionRef.current(scope, id, event)
    },
    [],
  )

  /** Whether its host can keep it in a folder, pinned and in the user's order. */
  const keeps = (id: string): boolean => !away && !older.includes(artifactHost(id) ?? '')
  const olderHost = older[0] ?? null
  const updateFirst =
    olderHost !== null ? t('shelf.older', { host: hostName(olderHost || null) }) : null

  // What opened this page asked for a selection along with it.
  const [asked] = useState(takeStart)
  const startRef = useRef(asked)
  useEffect(() => {
    const start = startRef.current
    if (!start || list === null) return
    startRef.current = null
    if (start.select === 'all') setRawSelectedIds(new Set(list.map((artifact) => artifact.id)))
    if (start.into) setInto(start.into)
    setSelectionScope('live')
  }, [list])
  const canKeepFolder = (of: Folder): boolean =>
    !away && of.parts.some((part) => !older.includes(part.hostId ?? ''))
  const menuOf = (of: Folder): FolderMenu => ({
    onRename: () => setNaming(of.id),
    onSelectAll: () => {
      if (folderId === null) return openFolder(of, { select: 'all' })
      setSelectionScope('live')
      setRawSelectedIds(new Set(of.artifacts.map((artifact) => artifact.id)))
    },
    onDissolve: () =>
      dissolveFolder(of, folderId === null ? undefined : () => openArtifactsFolder(of.id)),
  })
  const newFolder = (): void => {
    if (folded.has(FOLDERS_GROUP)) toggleArtifactsGroupFolded(FOLDERS_GROUP)
    setNaming('new')
  }
  const folderHost = windowHost.kind === 'one' ? windowHost.hostId : null
  const noNewFolder = away || finding || older.includes(folderHost ?? '')

  // 计算主网格行级虚拟化布局，仅挂载视口及上下缓冲区内的行。
  const scale = useUiScale()
  const cols = computeColumns(viewport.width)
  const cardHeight = measuredCardHeight ?? estimateCardHeight(viewport.width, cols, scale)
  const tiles = shelved.folders.length + (naming === 'new' ? 1 : 0)
  const virtualInputs = useMemo<VirtualGroupInput<ArtifactSummary>[]>(() => {
    const tileRows = Math.ceil(tiles / cols)
    const underRest = groups.findIndex((g) => g.key === REST_GROUP && g.artifacts.length === 0)
    return groups.map((g, i) => ({
      key: g.key,
      isAll: g.of.kind === 'all',
      folded: folded.has(g.key),
      artifacts: g.artifacts,
      sub: underRest >= 0 && i > underRest,
      ...(g.of.kind === 'folders'
        ? { block: tileRows * TILE_HEIGHT * scale + (tileRows - 1) * TILE_ROW_GAP }
        : {}),
    }))
  }, [groups, folded, tiles, cols, scale])
  const layout = useMemo(
    () => buildVirtualGridLayout(virtualInputs, cols, cardHeight, GROUP_HEAD_HEIGHT * scale),
    [virtualInputs, cols, cardHeight, scale],
  )
  const overscanPx = Math.max(480, cardHeight * 2)
  const baseRange = useMemo(
    () =>
      findVisibleRange(
        layout.rows,
        Math.max(0, viewport.scrollTop - viewport.listOffset),
        viewport.height,
        overscanPx,
      ),
    [layout.rows, viewport.scrollTop, viewport.listOffset, viewport.height, overscanPx],
  )
  // 若是从查看器返回且目标卡片恰好不在估算窗口内，临时并入该行以保证聚焦与缩回动画精准命中。
  const extraRowIndex = useMemo(() => {
    if (!initialOpened) return null
    const pos = layout.positions.get(initialOpened)
    if (!pos) return null
    if (pos.virtualRowIndex >= baseRange.start && pos.virtualRowIndex < baseRange.end) return null
    return pos.virtualRowIndex
  }, [initialOpened, layout.positions, baseRange.start, baseRange.end])

  useLayoutEffect(() => {
    latestVirtualRef.current = {
      layout,
      range: baseRange,
      overscan: overscanPx,
      listOffset: viewport.listOffset,
      viewportHeight: viewport.height,
    }
  }, [layout, baseRange, overscanPx, viewport.listOffset, viewport.height])

  const slots = groups.flatMap((g): SlotGroup[] => {
    const first =
      g.sorts && !folded.has(g.key) ? layout.positions.get(g.artifacts[0]?.id ?? '') : undefined
    return first
      ? [{ key: g.key, ids: g.artifacts.map((a) => a.id), pinned: g.pinned, top: first.top }]
      : []
  })
  const headTop = (key: string): number | null =>
    layout.rows.find((row) => row.kind === 'group-head' && row.groupKey === key)?.top ?? null
  const hasPinned = groups[0]?.key === PINNED_GROUP
  const drop = (done: ShelfDrag): void => {
    if (done.kind === 'folder') {
      if (done.at !== done.from) placeFolder(shelved.folders, done.id, done.at)
      return
    }
    const { ids, over } = done
    if (over === null) return dropBetween(done)
    if (over === 'new' || over === 'more') return setDropped({ ids, naming: over === 'new' })
    if (over === 'pin' || over === 'unpin') pinArtifacts(ids, over === 'pin')
    else moveArtifacts(ids, over === 'out' ? null : folderById(shelved.folders, over.slice(7)))
    if (ids.length > 1) exitSelectMode()
  }
  /** Gives the cards the place they were let go at, the others picked beside the one held. */
  const dropBetween = ({ lead, ids, group: key, from, at }: CardDrag): void => {
    const group = groups.find((g) => g.key === key)
    if (!group || (at === from && ids.length === 1)) return
    const pinned = shelved.pins.has(lead)
    const side = pinned
      ? group.artifacts.slice(0, group.pinned || undefined)
      : group.artifacts.slice(group.pinned)
    const start = pinned ? 0 : group.pinned
    const own = new Set(side.map((artifact) => artifact.id))
    const moving = ids.filter((id) => own.has(id))
    if (at === from && moving.length === 1) return
    const before = side.filter(
      (artifact, i) =>
        !moving.includes(artifact.id) && shiftedIndex(i, from - start, at - start) < at - start,
    ).length
    if (pinned) placePinned(side, moving, before, shelved)
    else placeArtifacts(side, moving, before, shelved, arrange, setArrange)
  }
  const { drag, onPointerDown } = useShelfDrag({
    scroller,
    box: cardsBox,
    columns: cols,
    cardHeight: layout.cardHeight,
    slots,
    pinnedEnd: hasPinned ? (headTop(FOLDERS_GROUP) ?? headTop(REST_GROUP)) : null,
    restTop: hasPinned ? headTop(REST_GROUP) : null,
    folders: shelved.folders.map((item) => item.id),
    take: (id) =>
      !keeps(id) || batchBusy || into
        ? null
        : liveSelecting && activeLiveSelection.has(id)
          ? orderedLiveIds.filter((other) => activeLiveSelection.has(other))
          : [id],
    isPinned: (id) => shelved.pins.has(id),
    canPlaceFolders: !away && naming === null,
    onDrop: drop,
  })
  const cardDrag = drag?.kind === 'cards' ? drag : null
  const folderDrag = drag?.kind === 'folder' ? drag : null
  useCellMotion({
    layout,
    drag,
    kept: shelves,
    box: cardsBox,
    scroller,
    listTop: viewport.listOffset,
    onScroll: (top) => setViewport((prev) => ({ ...prev, scrollTop: top })),
  })
  /** From the keyboard, which stays on the card, or on the one in its place once it is far off. */
  const togglePin = (id: string): void => {
    const next = orderedLiveIds[orderedLiveIds.indexOf(id) + 1]
    flushSync(() => pinArtifacts([id], !shelved.pins.has(id)))
    const card = (of: string | undefined): HTMLElement | null =>
      of === undefined
        ? null
        : (cardsBox.current?.querySelector<HTMLElement>(
            `[data-artifact-card="${CSS.escape(of)}"]`,
          ) ?? null)
    ;(card(id) ?? card(next))?.focus({ preventScroll: true })
  }
  const togglePinRef = useRef(togglePin)
  useLayoutEffect(() => {
    togglePinRef.current = togglePin
  })

  // 使用单个 ResizeObserver 同步容器宽度、视口高度、列表偏移量与真实首卡高度。
  const hasLiveCards = list !== null && shown.length > 0 && !(away && !read)
  useEffect(() => {
    const view = scroller.current
    const box = cardsBox.current
    if (!view || !box || typeof ResizeObserver === 'undefined') return

    const syncMetrics = () => {
      const nextWidth = Math.round(box.clientWidth)
      const nextHeight = Math.round(view.clientHeight)
      const nextOffset = Math.max(
        0,
        Math.round(
          box.getBoundingClientRect().top - view.getBoundingClientRect().top + view.scrollTop,
        ),
      )
      if (nextWidth > 0) lastGridWidth = nextWidth
      if (nextHeight > 0) lastViewportHeight = nextHeight
      setViewport((prev) => {
        if (
          (nextWidth <= 0 || prev.width === nextWidth) &&
          (nextHeight <= 0 || prev.height === nextHeight) &&
          Math.abs(prev.listOffset - nextOffset) < 2
        ) {
          return prev
        }
        return {
          ...prev,
          width: nextWidth > 0 ? nextWidth : prev.width,
          height: nextHeight > 0 ? nextHeight : prev.height,
          listOffset: nextOffset,
        }
      })
      if (nextWidth > 0 && Math.abs(nextWidth - lastCardHeightWidth) > 1) {
        setMeasuredCardHeight(null)
      }
      const sample = firstRow.current
      if (sample && sample.isConnected) {
        const measured = Math.round(sample.offsetHeight)
        if (measured >= 120) {
          lastCardHeight = measured
          lastCardHeightWidth = nextWidth > 0 ? nextWidth : lastGridWidth
          setMeasuredCardHeight((prev) =>
            prev !== null && Math.abs(prev - measured) < 1 ? prev : measured,
          )
        }
      }
    }

    const observer = new ResizeObserver(syncMetrics)
    observer.observe(view)
    observer.observe(box)
    if (pageContent.current) observer.observe(pageContent.current)
    return () => observer.disconnect()
  }, [hasLiveCards])

  // 当首张样本卡片切换（例如首行滚出或筛选变化）时补测一次真实高度。
  const firstVisibleCardRowIdx = useMemo(() => {
    for (let idx = baseRange.start; idx < baseRange.end; idx++) {
      if (layout.rows[idx]?.kind === 'card-row') return idx
    }
    return -1
  }, [layout.rows, baseRange.start, baseRange.end])
  useEffect(() => {
    const sample = firstRow.current
    if (!sample || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const measured = Math.round(sample.offsetHeight)
      if (measured < 120) return
      lastCardHeight = measured
      lastCardHeightWidth = lastGridWidth
      setMeasuredCardHeight((prev) =>
        prev !== null && Math.abs(prev - measured) < 1 ? prev : measured,
      )
    })
    observer.observe(sample)
    return () => observer.disconnect()
  }, [firstVisibleCardRowIdx, viewport.width])

  useEffect(() => {
    return () => {
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current)
    }
  }, [])

  // 键盘跨行跳转滚入新虚拟行后自动把焦点交给目标卡片。
  useLayoutEffect(() => {
    const targetId = pendingFocusRef.current
    const view = scroller.current
    if (!targetId || !view) return
    const card = view.querySelector<HTMLElement>(`[data-artifact-card="${CSS.escape(targetId)}"]`)
    if (!card) return
    pendingFocusRef.current = null
    card.focus({ preventScroll: true })
  })

  const handleScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      const el = event.currentTarget
      const nextScrollTop = el.scrollTop
      scrolledTo.set(place, nextScrollTop)
      setHasScrolled((prev) => (prev ? prev : true))
      if (scrollRafRef.current) return
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = 0
        const currentTop = scroller.current?.scrollTop ?? nextScrollTop
        const snap = latestVirtualRef.current
        if (!snap) return
        const nextRange = findVisibleRange(
          snap.layout.rows,
          Math.max(0, currentTop - snap.listOffset),
          snap.viewportHeight,
          snap.overscan,
        )
        // 仅当可见虚拟行区间真正发生变化时才更新状态，同一行内滚动零 React 重渲染。
        if (nextRange.start !== snap.range.start || nextRange.end !== snap.range.end) {
          setViewport((prev) =>
            prev.scrollTop === currentTop ? prev : { ...prev, scrollTop: currentTop },
          )
        }
      })
    },
    [place],
  )

  const handleLiveCardsKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      const from = event.target as HTMLElement
      const fromId = from.dataset.artifactCard
      if (!fromId || event.altKey || event.metaKey || event.ctrlKey) return
      if (event.key.toLowerCase() === 'p' && !event.repeat) {
        event.preventDefault()
        togglePinRef.current(fromId)
        return
      }
      if (!FOCUS_MOVE_KEYS.has(event.key)) return
      const snap = latestVirtualRef.current
      if (!snap) return
      const target = resolveCardFocusTarget(snap.layout, fromId, event.key as FocusMoveKey)
      if (!target) return
      event.preventDefault()
      const view = scroller.current
      if (!view) return
      const existing = view.querySelector<HTMLElement>(
        `[data-artifact-card="${CSS.escape(target.id)}"]`,
      )
      const rowTopInScroller = snap.listOffset + target.top
      const rowBottomInScroller = rowTopInScroller + target.height
      const viewTop = view.scrollTop
      const viewBottom = viewTop + view.clientHeight
      let desiredScrollTop = viewTop
      if (rowTopInScroller < viewTop + 16) {
        desiredScrollTop = Math.max(0, rowTopInScroller - 16)
      } else if (rowBottomInScroller > viewBottom - 16) {
        desiredScrollTop = Math.max(0, rowBottomInScroller - view.clientHeight + 16)
      }
      if (existing && desiredScrollTop === viewTop) {
        existing.focus()
        return
      }
      pendingFocusRef.current = target.id
      view.scrollTop = desiredScrollTop
      scrolledTo.set(place, desiredScrollTop)
      setViewport((prev) =>
        prev.scrollTop === desiredScrollTop ? prev : { ...prev, scrollTop: desiredScrollTop },
      )
    },
    [place],
  )

  const handleCardFocus = useCallback((event: FocusEvent<HTMLElement>) => {
    const id = (event.target as HTMLElement).dataset.artifactCard
    if (id) setActive(id)
  }, [])

  const liveCardsProps = {
    onKeyDown: handleLiveCardsKeyDown,
    onFocus: handleCardFocus,
    onPointerDown,
  }
  const trashCardsProps = {
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => moveFocusAmong(event, '[data-artifact-card]'),
    onFocus: handleCardFocus,
  }
  const renderTileCell = (
    artifact: ArtifactSummary,
    tabbable: string | null,
    scope: SelectionScope,
  ) => {
    const isScopeSelecting = scope === 'live' ? liveSelecting : trashSelecting
    const isSelected =
      scope === 'live'
        ? activeLiveSelection.has(artifact.id)
        : activeTrashSelection.has(artifact.id)
    const sessionInfo = sessions.get(artifact.sessionId)
    const live = scope === 'live'
    return (
      <ArtifactTileCell
        key={artifact.id}
        artifact={artifact}
        agent={sessionInfo?.agentId ?? null}
        agentHost={hostOfPath(sessionInfo?.projectPath ?? '')}
        at={timeOf(artifact)}
        host={hostOf(artifact.id)}
        projectLabel={projectName(artifact)}
        sessionLabel={sessionName(artifact.sessionId)}
        tabbable={artifact.id === tabbable}
        query={query}
        away={away}
        scope={scope}
        selecting={isScopeSelecting}
        selected={isSelected}
        pinned={live && shelved.pins.has(artifact.id)}
        pins={live && keeps(artifact.id)}
        folder={
          live && folderId === null ? (shelved.folderOf.get(artifact.id)?.name ?? null) : null
        }
        inFolder={folderId !== null}
        onToggleSelection={handleToggleSelection}
      />
    )
  }
  const projectChoices = useMemo(
    () => (list ? projectsOf(list, { projects, collator }) : []),
    [list, projects, collator],
  )
  const agentChoices = useAgentChoices(list, agentOf)
  const filterGroups = [
    {
      id: 'agent',
      label: t('page.agent'),
      options: agentChoices.map((id) => ({ id, label: agentName(id) })),
    },
    {
      id: 'project',
      label: t('page.project'),
      options: projectChoices.map((of) =>
        of.kind === 'project'
          ? { id: of.path, label: of.name }
          : { id: NO_PROJECT, label: t('page.noProject') },
      ),
    },
    {
      id: 'status',
      label: t('page.status'),
      options: ARTIFACT_STATUSES.map((id) => ({ id, label: t(`page.statuses.${id}`) })),
    },
  ]
  const chips = filterGroups.flatMap((group) => {
    const picked: readonly string[] =
      group.id === 'agent' ? agentFilter : group.id === 'project' ? projectFilter : statusFilter
    return group.options
      .filter((option) => picked.includes(option.id))
      .map((option) => ({ group, option }))
  })
  const removeChip = (group: string, id: string) => {
    if (group === 'agent') setArtifactsAgentFilter(agentFilter.filter((a) => a !== id))
    else if (group === 'project') setArtifactsProjectFilter(projectFilter.filter((p) => p !== id))
    else setArtifactsStatusFilter(statusFilter.filter((s) => s !== id))
  }

  let body: ReactNode
  const visibleRowIndices: number[] = []
  for (let idx = baseRange.start; idx < baseRange.end; idx++) visibleRowIndices.push(idx)
  if (extraRowIndex !== null) {
    if (extraRowIndex < baseRange.start) visibleRowIndices.unshift(extraRowIndex)
    else visibleRowIndices.push(extraRowIndex)
  }
  let firstVisibleCardId: string | null = null
  let activeIsVisible = false
  for (const idx of visibleRowIndices) {
    const row = layout.rows[idx]
    if (!row || row.kind !== 'card-row') continue
    for (const artifact of row.items) {
      if (firstVisibleCardId === null) firstVisibleCardId = artifact.id
      if (artifact.id === active) activeIsVisible = true
    }
  }
  const tabbable = activeIsVisible ? active : firstVisibleCardId
  const any = list !== null && list.length > 0
  const binTabbable = trash?.some((a) => a.id === active) ? active : (trash?.[0]?.id ?? null)
  if (away && !read) body = null
  else if (list === null && error) body = <ListError error={error} />
  else if (list === null) body = <LoadingList />
  else if (list.length === 0 && folder)
    body = (
      <EmptyFolder
        onPick={canKeepFolder(folder) && everything?.length ? () => pickFor(folder) : null}
      />
    )
  else if (list.length === 0) body = away ? null : <NoArtifacts />
  else if (shown.length === 0) body = <NoMatch query={filter} onClear={clearArtifactsFilters} />
  else {
    body = (
      <>
        {error && <ListError error={error} />}
        <div
          ref={cardsBox}
          {...liveCardsProps}
          className="k-arts__cards k-arts__cards--virtual"
          data-sorting={drag ? '' : undefined}
          data-dropping={cardDrag?.over ? '' : undefined}
          style={
            {
              height: layout.totalHeight,
              '--cols': layout.cols,
              '--gap': `${GRID_COLUMN_GAP}px`,
            } as CSSProperties
          }
        >
          {visibleRowIndices.map((rowIdx) => {
            const row = layout.rows[rowIdx]!
            const g = groups[row.groupIndex]!
            if (row.kind === 'block') {
              return (
                <div key={row.key} className="k-arts__vrow" style={{ top: row.top }}>
                  <FolderTiles
                    folders={shelved.folders}
                    renaming={naming}
                    creating={naming === 'new'}
                    canChange={canKeepFolder}
                    over={cardDrag?.over?.startsWith('folder:') ? cardDrag.over.slice(7) : null}
                    held={folderDrag?.id ?? null}
                    shiftOf={(i) => tileShift(i, folderDrag, layout.cols)}
                    menuOf={menuOf}
                    onOpen={openFolder}
                    onRename={(of, name) => {
                      setNaming(null)
                      renameFolder(of, name)
                    }}
                    onCreate={(name) => {
                      setNaming(null)
                      createFolder(name, [], folderHost)
                    }}
                    onCancel={() => setNaming(null)}
                  />
                </div>
              )
            }
            if (row.kind === 'group-head') {
              const groupIds = g.members.map((a) => a.id)
              const groupSel =
                liveSelecting && groupIds.length > 0
                  ? groupSelectionState(groupIds, activeLiveSelection)
                  : null
              const folders = g.of.kind === 'folders'
              return (
                <div
                  key={row.key}
                  className="k-arts__vrow k-arts__group-vrow"
                  data-folded={folded.has(g.key) || undefined}
                  data-sub={virtualInputs[row.groupIndex]?.sub || undefined}
                  data-drop-here={dropsOn(g.key, cardDrag) || undefined}
                  style={{ top: row.top, height: row.height }}
                >
                  <GroupHeader
                    group={g}
                    count={folders ? shelved.folders.length : groupIds.length}
                    info={g.of.kind === 'session' ? sessions.get(g.of.sessionId) : undefined}
                    projectName={projectNameForPath}
                    folded={folded.has(g.key)}
                    onFold={() => toggleArtifactsGroupFolded(g.key)}
                    onAdd={folders && !noNewFolder ? newFolder : undefined}
                    selection={
                      groupSel
                        ? {
                            state: groupSel.state,
                            selectedCount: groupSel.selectedCount,
                            disabled: batchBusy,
                            onToggle: () => toggleGroup(groupIds),
                          }
                        : undefined
                    }
                  />
                </div>
              )
            }
            return row.items.map((artifact, colIdx) => {
              const seq = row.startIndex + colIdx
              const enters = !hasScrolled && seq < 9
              const moved = cardPlace(layout, cardDrag, artifact.id)?.moved
              const held = cardDrag?.lead === artifact.id
              return (
                <div
                  key={artifact.id}
                  ref={rowIdx === firstVisibleCardRowIdx && colIdx === 0 ? firstRow : undefined}
                  className="k-arts__cell"
                  data-cell={artifact.id}
                  data-enter={enters ? '' : undefined}
                  data-held={held || undefined}
                  data-along={(!held && cardDrag?.ids.includes(artifact.id)) || undefined}
                  style={
                    {
                      top: row.top,
                      '--col': colIdx,
                      '--i': enters ? seq : undefined,
                      translate: moved
                        ? `calc(${moved.columns} * (100% + var(--gap))) ${moved.rows * (layout.cardHeight + GRID_ROW_GAP)}px`
                        : undefined,
                    } as CSSProperties
                  }
                >
                  {renderTileCell(artifact, tabbable, 'live')}
                </div>
              )
            })
          })}
        </div>
      </>
    )
  }

  const kindTabs = [ALL, ...ARTIFACT_KINDS] as const
  const tabLabel = (kind: (typeof kindTabs)[number]) =>
    kind === ALL ? t('page.allKinds') : t(`page.kindsPlural.${kind}`)
  const strip = !query && changedCount > 0 && !statusFilter.includes('updated')
  const showLiveBulkBar = liveSelecting && activeLiveSelection.size > 0
  const showTrashBulkBar = trashSelecting && activeTrashSelection.size > 0
  const showBulkBar = showLiveBulkBar || showTrashBulkBar

  return (
    <div data-kettu-region="artifacts" className="k-arts-shell">
      <PageHead
        page="artifacts"
        title={folder?.name ?? t('page.title')}
        parent={
          folderId !== null
            ? { title: t('page.title'), onOpen: () => leaveArtifactsFolder() }
            : undefined
        }
      />
      <div ref={scroller} onScroll={handleScroll} className="k-arts-scroll">
        <div
          ref={pageContent}
          className="ui-as-page k-arts"
          data-bulk-bar={showBulkBar || undefined}
        >
          {folder ? (
            <FolderHead
              folder={folder}
              folders={shelved.folders}
              renaming={naming === folder.id}
              canChange={canKeepFolder(folder)}
              menu={menuOf(folder)}
              onRename={(name) => {
                setNaming(null)
                renameFolder(folder, name)
              }}
              onCancel={() => setNaming(null)}
              onLeave={() => leaveArtifactsFolder()}
            />
          ) : (
            folderId === null && (
              <>
                <h1 className={PAGE_TITLE}>{t('page.title')}</h1>
                <p className="ui-as-page-sub">
                  {!namesHosts
                    ? t('page.description')
                    : windowHost.kind === 'all'
                      ? activeWorkspace
                        ? t('page.descriptionOn', { host: activeWorkspace.name })
                        : t(
                            hostFilter === ONLINE_HOSTS
                              ? 'page.descriptionOnline'
                              : 'page.descriptionAll',
                          )
                      : windowHost.hostId === null
                        ? t(isMac ? 'page.descriptionThisMac' : 'page.descriptionThisComputer')
                        : t('page.descriptionOn', { host: hostName(windowHost.hostId) })}
                </p>
                {any && <MakeRow />}
              </>
            )
          )}
          {any && (
            <SectionHead
              title={t('page.title')}
              count={shown.length}
              left={
                <Tabs
                  items={kindTabs.map(tabLabel)}
                  value={tabLabel(kindFilter ?? ALL)}
                  onChange={(label) =>
                    setArtifactsKindFilter(
                      ARTIFACT_KINDS.find((kind) => tabLabel(kind) === label) ?? null,
                    )
                  }
                />
              }
              right={
                <>
                  <FilterButton
                    label={t('page.filterLabel')}
                    groups={filterGroups}
                    value={{
                      agent: [...agentFilter],
                      project: [...projectFilter],
                      status: [...statusFilter],
                    }}
                    onChange={(value) => {
                      setArtifactsAgentFilter(
                        agentChoices.filter((id) => value.agent?.includes(id)),
                      )
                      setArtifactsProjectFilter(value.project ?? [])
                      setArtifactsStatusFilter(
                        ARTIFACT_STATUSES.filter((s) => value.status?.includes(s)),
                      )
                    }}
                  />
                  <ArrangeMenu arrange={arrange} onArrange={setArrange} />
                  <SearchField
                    placeholder={t('page.filter')}
                    width={172}
                    value={filter}
                    onChange={setArtifactsFilter}
                  />
                  {folderId === null && (
                    <button
                      type="button"
                      className="ui-as-tool k-af-new"
                      aria-label={t('folder.new')}
                      title={
                        older.includes(folderHost ?? '') && updateFirst
                          ? updateFirst
                          : t('folder.new')
                      }
                      disabled={noNewFolder}
                      onClick={newFolder}
                    >
                      <Icon icon={FolderAddIcon} size={15} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="ui-as-tool ui-as-tool--label k-arts__select-btn"
                    aria-pressed={liveSelecting}
                    data-selecting={liveSelecting || undefined}
                    disabled={away || orderedLiveIds.length === 0 || batchBusy}
                    onClick={toggleLiveSelectMode}
                  >
                    <Icon icon={CheckmarkSquare02Icon} size={14} />
                    <span>
                      {liveSelecting && activeLiveSelection.size > 0
                        ? t('page.selectCount', { count: activeLiveSelection.size })
                        : t('page.select')}
                    </span>
                  </button>
                  {!isWeb && folderId === null && <ImportMenu />}
                </>
              }
            />
          )}
          {any && chips.length > 0 && (
            <div className="k-arts__chips">
              {chips.map(({ group, option }) => (
                <span key={`${group.id}:${option.id}`} className="k-arts__chip">
                  <span className="k-arts__chip-group">{group.label}</span>
                  {option.label}
                  <button
                    type="button"
                    aria-label={t('page.removeFilter', { value: option.label })}
                    onClick={() => removeChip(group.id, option.id)}
                  >
                    <Icon icon={Cancel01Icon} size={11} />
                  </button>
                </span>
              ))}
              <button
                type="button"
                className="k-arts__link"
                onClick={() => {
                  setArtifactsAgentFilter([])
                  setArtifactsProjectFilter([])
                  setArtifactsStatusFilter([])
                }}
              >
                {t('page.clearAll')}
              </button>
            </div>
          )}
          {any && query && (
            <p className="k-arts__line" aria-live="polite">
              {t('page.matchCount', { shown: shown.length, count: filtered.length, query })}
            </p>
          )}
          {any && liveSelecting && (
            <SelectHint
              into={into?.name}
              none={activeLiveSelection.size === 0}
              total={orderedLiveIds.length}
              busy={batchBusy}
              onSelectAll={selectAllLive}
              onExit={exitSelectMode}
            />
          )}
          {any && strip && (
            <p className="k-arts__line" key={onlyChanged ? 'only' : 'all'}>
              <i className="k-art__dot" aria-hidden />
              {onlyChanged
                ? t('page.showingChanged', { count: changedCount })
                : t('page.changedLine', { count: changedCount })}
              <button
                type="button"
                className="k-arts__link"
                onClick={() => setArtifactsOnlyChanged(!onlyChanged)}
              >
                {onlyChanged ? t('page.showAll') : t('page.showChanged')}
              </button>
            </p>
          )}
          {importFailed && <ImportError failure={importFailed} />}
          <WindowHostAway read={read} className="mt-4" />
          <AwayContent away={away}>{body}</AwayContent>
          {folderId === null && list !== null && trash !== null && trash.length > 0 && (
            <div ref={bin} className="k-arts__bin-box" data-open={binOpen || undefined}>
              <div className="k-arts__bin-strip">
                <button
                  type="button"
                  className="k-arts__bin"
                  aria-expanded={binOpen}
                  onClick={() => {
                    const next = !binOpen
                    setArtifactsBinOpen(next)
                    if (!next && selectionScope === 'trash') exitSelectMode()
                  }}
                >
                  <Icon icon={Delete02Icon} size={14} />
                  <span className="k-arts__bin-title">{t('page.recentlyDeleted')}</span>
                  <span className="k-arts__bin-meta k-num">
                    ({t('page.trashSummary', { count: trash.length })})
                  </span>
                  <span className="k-arts__bin-chevron">
                    <Icon icon={ArrowRight01Icon} size={13} />
                  </span>
                </button>
                <div className="k-arts__bin-actions">
                  <button
                    type="button"
                    className="k-arts__bin-action"
                    aria-pressed={trashSelecting}
                    data-active={trashSelecting || undefined}
                    disabled={away || batchBusy}
                    onClick={toggleTrashSelectMode}
                  >
                    <Icon icon={CheckmarkSquare02Icon} size={13} />
                    <span>
                      {trashSelecting && activeTrashSelection.size > 0
                        ? t('page.trashSelectCount', { count: activeTrashSelection.size })
                        : t('page.trashSelect')}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="k-arts__bin-action k-arts__bin-action--accent"
                    disabled={away || batchBusy}
                    onClick={() =>
                      void handleBatchRestore(
                        trashSelecting && activeTrashSelection.size > 0
                          ? selectedTrashArtifacts
                          : trash,
                      )
                    }
                  >
                    {batchBusy ? (
                      <TurnDots phase="working" />
                    ) : (
                      <Icon icon={DeletePutBackIcon} size={13} />
                    )}
                    <span>
                      {trashSelecting && activeTrashSelection.size > 0
                        ? t('batch.restore', { count: activeTrashSelection.size })
                        : t('page.trashRestoreAll')}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="k-arts__bin-action k-arts__bin-action--danger"
                    disabled={away || batchBusy}
                    onClick={() => handleBatchErase(trash, 'emptyTrash')}
                  >
                    <span>{t('page.trashEmpty')}</span>
                  </button>
                </div>
              </div>
              {binOpen && (
                <div className="k-arts__bin-body">
                  <p className="k-arts__bin-note">
                    {trashSelecting && activeTrashSelection.size === 0 ? (
                      <>
                        <span>{t('page.trashSelectHint')}</span>
                        <button
                          type="button"
                          className="k-arts__link"
                          disabled={batchBusy}
                          onClick={selectAllTrash}
                        >
                          {t('page.trashSelectAll', { count: orderedTrashIds.length })}
                        </button>
                        <button
                          type="button"
                          className="k-arts__link k-arts__link--muted"
                          disabled={batchBusy}
                          onClick={exitSelectMode}
                        >
                          {t('common:actions.cancel')}
                        </button>
                      </>
                    ) : (
                      t('page.deletedNote')
                    )}
                  </p>
                  <div {...trashCardsProps} className="k-arts__grid">
                    {trash.map((artifact, i) => (
                      <div
                        key={artifact.id}
                        className="k-arts__cell"
                        data-enter={
                          i < 9 && trash.length <= TRASH_VIRTUAL_THRESHOLD ? '' : undefined
                        }
                        style={{ '--i': i } as CSSProperties}
                      >
                        {renderTileCell(artifact, binTabbable, 'trash')}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      {showLiveBulkBar && !drag && (
        <LiveBulkBar
          ids={[...activeLiveSelection]}
          pinned={[...activeLiveSelection].every((id) => shelved.pins.has(id))}
          into={into?.name ?? null}
          keep={[...activeLiveSelection].some(keeps) ? null : updateFirst}
          count={activeLiveSelection.size}
          total={orderedLiveIds.length}
          busy={batchBusy}
          onSelectAll={selectAllLive}
          onInvert={invertLive}
          onExit={exitSelectMode}
          onPin={() => {
            const ids = orderedLiveIds.filter((id) => activeLiveSelection.has(id))
            exitSelectMode()
            pinArtifacts(ids, !ids.every((id) => shelved.pins.has(id)))
          }}
          onPutInto={() => {
            const ids = orderedLiveIds.filter((id) => activeLiveSelection.has(id))
            const to = into && folderById(shelved.folders, into.id)
            exitSelectMode()
            if (!to) return
            moveArtifacts(ids, to)
            openFolder(to)
          }}
          onDelete={() => void handleBatchSoftDelete()}
        />
      )}
      {showTrashBulkBar && (
        <TrashBulkBar
          count={activeTrashSelection.size}
          total={orderedTrashIds.length}
          busy={batchBusy}
          onSelectAll={selectAllTrash}
          onInvert={invertTrash}
          onExit={exitSelectMode}
          onRestore={() => void handleBatchRestore(selectedTrashArtifacts)}
          onErase={() => handleBatchErase(selectedTrashArtifacts, 'selected')}
        />
      )}
      {cardDrag && (
        <ShelfTray
          drag={cardDrag}
          columns={layout.cols}
          folders={shelved.folders.filter((item) => item !== folder)}
          pinned={cardDrag.ids.every((id) => shelved.pins.has(id))}
          inside={cardDrag.ids.some((id) => shelved.folderOf.has(id))}
        />
      )}
      {dropped && (
        <span className="k-af-dropped">
          <Popover open onClose={() => setDropped(null)} side="top" className="ui-as-menu k-af-pop">
            <FolderPicker
              ids={dropped.ids}
              naming={dropped.naming}
              focus
              onDone={() => setDropped(null)}
              onMoved={dropped.ids.length > 1 ? exitSelectMode : undefined}
            />
          </Popover>
        </span>
      )}
    </div>
  )
}

/** 稳定的单张产物网格卡片包装器：隔离内联闭包与对象，使 ArtifactCard 的 memo 真正生效。 */
const ArtifactTileCell = memo(function ArtifactTileCell({
  artifact,
  agent,
  agentHost,
  at,
  host,
  projectLabel,
  sessionLabel,
  tabbable,
  query,
  away,
  scope,
  selecting,
  selected,
  pinned,
  pins,
  folder,
  inFolder,
  onToggleSelection,
}: {
  artifact: ArtifactSummary
  agent: AgentId | null
  agentHost: string | null
  at: number | null
  host: string | null
  projectLabel: string
  sessionLabel: string
  tabbable: boolean
  query: string
  away: boolean
  scope: SelectionScope
  selecting: boolean
  selected: boolean
  pinned: boolean
  /** Its host can pin it. */
  pins: boolean
  /** The folder it is in, where the page shows more than that folder. */
  folder: string | null
  /** In a folder, whose pinned ones have no heading of their own and carry a mark. */
  inFolder: boolean
  onToggleSelection: (scope: SelectionScope, id: string, event: SelectEvent) => void
}) {
  const { t } = useTranslation('artifacts')
  const kind = artifactKind(artifact)
  const what = useMemo(
    () => [
      t('card.kindVersion', {
        kind: t(`page.kinds.${kind}`),
        version: artifact.version,
      }),
    ],
    [t, kind, artifact.version],
  )
  const handleOpen = useCallback(
    (openAt?: OpenAt) => openFromPage(artifact.id, { at: openAt }),
    [artifact.id],
  )
  const menu = useMemo(
    () => ({
      onOpen: () => openFromPage(artifact.id, {}),
      pinKey: true,
      onVersionHistory: () => openFromPage(artifact.id, { history: true }),
    }),
    [artifact.id],
  )
  const selection = useMemo(
    () =>
      away
        ? undefined
        : {
            active: selecting,
            selected,
            onToggle: (event: SelectEvent) => onToggleSelection(scope, artifact.id, event),
          },
    [away, selecting, selected, onToggleSelection, scope, artifact.id],
  )
  const page = useMemo(
    () => ({
      tabbable,
      query,
      tip: () => (
        <>
          <span>{projectLabel}</span>
          <span>{sessionLabel}</span>
          <VersionTime artifact={artifact} />
        </>
      ),
      folder,
      pin: pins
        ? {
            on: pinned,
            marked: pinned && inFolder,
            toggle: () => pinArtifacts([artifact.id], !pinned),
          }
        : undefined,
    }),
    [tabbable, query, projectLabel, sessionLabel, artifact, folder, pins, pinned, inFolder],
  )

  return (
    <ArtifactCard
      id={artifact.id}
      title={artifact.title}
      summary={artifact}
      standing={artifact.deletedAt === null ? 'live' : 'deleted'}
      form="tile"
      still={artifact.version}
      agent={agent}
      agentHost={agentHost}
      what={what}
      at={at}
      host={host}
      current
      onOpen={handleOpen}
      menu={menu}
      selection={selection}
      page={page}
    />
  )
})

/** Whether letting go of the cards now pins them or takes their pins away, as this section tells. */
function dropsOn(group: string, drag: CardDrag | null): boolean {
  return (
    (group === PINNED_GROUP && drag?.over === 'pin') ||
    (group === REST_GROUP && drag?.over === 'unpin')
  )
}

/** How a folder's tile lies while another is dragged past it, from its own place. */
function tileShift(
  index: number,
  drag: Extract<ShelfDrag, { kind: 'folder' }> | null,
  columns: number,
): { columns: number; rows: number } | null {
  if (!drag) return null
  const to = shiftedIndex(index, drag.from, drag.at)
  if (to === index) return null
  return {
    columns: (to % columns) - (index % columns),
    rows: Math.floor(to / columns) - Math.floor(index / columns),
  }
}

const ALL = 'all'

/** The agents whose sessions made the artifacts, in the sidebar's order. */
function useAgentChoices(
  list: ArtifactSummary[] | null,
  agentOf: (sessionId: string) => AgentId | null,
): AgentId[] {
  const order = useAgentsStore((s) => s.order)
  return useMemo(() => (list ? agentsOf(list, agentOf, order) : []), [list, agentOf, order])
}

/** Recent, By project, By session, Name or the user's own order, named on its button. */
function ArrangeMenu({
  arrange,
  onArrange,
}: {
  arrange: ArtifactArrange
  onArrange: (arrange: ArtifactArrange) => void
}) {
  const { t } = useTranslation('artifacts')
  return (
    <Dropdown
      align="end"
      className="k-arts__menu"
      items={[
        { label: t('page.arrange'), heading: true },
        ...ARRANGEMENTS.map((a) => ({
          label: t(`page.arrangements.${a}`),
          checked: a === arrange,
          onSelect: () => onArrange(a),
        })),
      ]}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="ui-as-tool ui-as-tool--label"
          aria-label={t('page.arrangeMenu', { value: t(`page.arrangements.${arrange}`) })}
          aria-expanded={open}
          aria-haspopup="menu"
          data-active={arrange !== 'recent' || undefined}
          onClick={toggle}
        >
          <Icon icon={SlidersHorizontalIcon} size={15} />
          {t(`page.arrangements.${arrange}`)}
        </button>
      )}
    />
  )
}

/** One tile for each kind, which opens New session asking for it. */
function MakeRow() {
  const { t } = useTranslation('artifacts')
  return (
    <div className="k-arts__make">
      <span className="k-arts__make-label">{t('page.askLabel')}</span>
      <div className="k-arts__make-row">
        {ARTIFACT_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            className="k-arts__make-tile"
            data-kind={kind}
            onClick={() => askForArtifact(kind)}
          >
            <span className="k-arts__make-mark">
              <Icon icon={KIND_ICON[kind]} size={15} />
            </span>
            <span className="k-arts__make-text">
              <b>{t(`page.askKinds.${kind}.name`)}</b>
              <small>{t(`page.askKinds.${kind}.line`)}</small>
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}

/** No artifacts yet: the kinds fill the page, each a card that asks an agent for one. */
function NoArtifacts() {
  const { t } = useTranslation('artifacts')
  return (
    <div className="k-arts__empty">
      <h2>{t('page.askLabel')}</h2>
      <p>{t('page.askHint')}</p>
      <div className="k-arts__empty-grid">
        {ARTIFACT_KINDS.map((kind: ArtifactKind, i) => (
          <div
            key={kind}
            data-kettu-slot="artifact-card"
            className="k-art k-arts__cell"
            data-enter=""
            data-kind={kind}
            data-form="tile"
            style={{ '--i': i } as CSSProperties}
          >
            <button type="button" className="k-art__open" onClick={() => askForArtifact(kind)}>
              <span className="k-art__head">
                <b className="k-art__name k-arts__empty-name">
                  <span className="k-arts__make-mark" data-kind={kind}>
                    <Icon icon={KIND_ICON[kind]} size={13} />
                  </span>
                  {t(`page.askKinds.${kind}.name`)}
                </b>
                <span className="ui-as-meta k-art__meta">
                  <span>{t(`page.askKinds.${kind}.line`)}</span>
                </span>
              </span>
              <span className="k-art__panel">
                <span aria-hidden className="k-art__glow">
                  <i />
                  <i />
                  <i />
                </span>
                <span className="k-art__page">
                  <KindSketch kind={kind} title={t(`page.askKinds.${kind}.name`)} />
                </span>
              </span>
            </button>
          </div>
        ))}
      </div>
      {!isWeb && (
        <div className="k-arts__empty-import">
          <span>{t('page.importLine')}</span>
          <ImportMenu
            align="start"
            trigger={
              <Button size="md" variant="secondary" icon={<Icon icon={Upload04Icon} size={14} />}>
                {t('page.importEllipsis')}
              </Button>
            }
          />
        </div>
      )}
    </div>
  )
}

/** The title, update time and folder of each session the artifacts show under. */
function useSessionInfo(...lists: (ArtifactSummary[] | null)[]): Map<string, SessionInfo> {
  const [list, trash] = lists
  const ids = useMemo(
    () => [...new Set([...(list ?? []), ...(trash ?? [])].map((a) => a.sessionId))],
    [list, trash],
  )
  // Flat values, so a running session's other changes do not render the page again.
  const flat = useSessionsStore(
    useShallow((s) =>
      ids.flatMap((id) => {
        const session = s.byId[id]
        return session
          ? [session.title, session.updatedAt, session.projectPath, session.agentId]
          : [null, null, null, null]
      }),
    ),
  )
  return useMemo(() => {
    const map = new Map<string, SessionInfo>()
    ids.forEach((id, i) => {
      const updatedAt = flat[i * 4 + 1] as number | null
      if (updatedAt === null) return
      map.set(id, {
        title: flat[i * 4] as string | null,
        updatedAt,
        projectPath: flat[i * 4 + 2] as string,
        agentId: flat[i * 4 + 3] as AgentId,
      })
    })
    return map
  }, [ids, flat])
}

function LoadingList() {
  const { t } = useTranslation('artifacts')
  return (
    <div aria-busy aria-label={t('page.loading')} className="k-arts__grid">
      {Array.from({ length: 4 }, (_, i) => (
        <CardSkeleton key={i} />
      ))}
    </div>
  )
}

function NoMatch({ query, onClear }: { query: string; onClear: () => void }) {
  const { t } = useTranslation('artifacts')
  return (
    <div className="k-arts__none">
      <EmptyNote
        icon={<Icon icon={Search01Icon} size={18} />}
        title={t('page.noMatch')}
        text={
          query.trim() ? t('page.noMatchQuery', { query: query.trim() }) : t('page.noMatchFilters')
        }
      />
      <Button size="md" variant="secondary" onClick={onClear}>
        {t('page.clearFilters')}
      </Button>
    </div>
  )
}

function ListError({ error }: { error: string }) {
  const { t } = useTranslation(['artifacts', 'common'])
  const onHost = useHostContext()
  return (
    <Notice
      tone="red"
      mark={<Icon icon={Alert02Icon} size={16} />}
      title={t('page.errorTitle')}
      action={
        <Button size="md" variant="secondary" onClick={retryArtifacts}>
          {t('common:actions.retry')}
        </Button>
      }
    >
      {t('page.errorDescription', { error, ...onHost })}
    </Notice>
  )
}
