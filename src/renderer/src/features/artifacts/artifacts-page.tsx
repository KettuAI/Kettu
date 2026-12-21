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
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkSquare02Icon,
  Delete02Icon,
  DeletePutBackIcon,
  File01Icon,
  Folder01Icon,
  Search01Icon,
  SlidersHorizontalIcon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { NO_SESSION, type ArtifactSummary } from '@shared/artifacts'
import type { AgentId } from '@shared/thread'
import {
  Dropdown,
  FilterButton,
  Icon,
  SearchField,
  SectionHead,
  Tabs,
} from '@renderer/components/affect/app-shell'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Notice } from '@renderer/features/routines/kit'
import {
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
import { basename, longAgo } from '@renderer/lib/format'
import { useHostContext } from '@renderer/lib/host-features'
import { hostOfPath } from '@renderer/lib/host-paths'
import { artifactHost } from '@renderer/lib/host'
import { NO_PROJECT_ICON } from '@renderer/features/shell/no-project-icon'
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
  dismissImportFailure,
  importArtifact,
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
  type ImportFailure,
} from '@renderer/stores/artifacts'
import { useProjectsStore } from '@renderer/stores/projects'
import { isProjectRepository } from '@renderer/stores/project-repos'
import { localSharing } from '@renderer/stores/sharing'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  ONLINE_HOSTS,
  openArtifact,
  returnedTo,
  setArtifactsView,
  useViewStore,
} from '@renderer/stores/view'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { artifactSharing, isArtifactPublishedNow } from './artifact-host'
import { ArtifactCard, CardSkeleton } from './artifact-card'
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
  type GroupCheckState,
  type SelectionScope,
} from './batch-selection'
import { growInto, shrinkFrom } from './glide'
import { isEditable } from './keys'
import { KIND_ICON } from './kinds'
import {
  agentsOf,
  ARRANGEMENTS,
  ARTIFACT_KINDS,
  ARTIFACT_STATUSES,
  artifactKind,
  filterArtifacts,
  groupArtifacts,
  isUnseen,
  NO_PROJECT,
  projectsOf,
  type ArtifactArrange,
  type ArtifactKind,
  type ArtifactStatus,
  type Group,
} from './model'
import { KindSketch } from './sketch'
import { readWaitingReplies, useWaitingCounts } from './waiting-replies'
import './artifacts.css'

interface SessionInfo {
  title: string | null
  updatedAt: number
  projectPath: string
  agentId: AgentId
}

/** Where the list was scrolled when the viewer opened, for Back. */
let scrolledTo = 0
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
  return (
    <span>
      {t('card.when', { version: artifact.version, time: longAgo(artifact.updatedAt, now) })}
    </span>
  )
}

/** Published so that someone else can open it, by its code or its link. */
function isPublished(id: string): boolean {
  const pages = artifactSharing(id).useSharingStore.getState().status?.published ?? []
  return pages.some(
    (page) => page.id === id && (page.access === 'public' || page.access === 'code'),
  )
}

/**
 * Every artifact as a card, the most recently opened first or as the user arranges them, under
 * its search and filters, with what changed since the user last opened it; Recently deleted is a
 * row at the foot, open with `deleted`.
 */
export default function ArtifactsPage({ deleted }: { deleted: boolean }) {
  const { t, i18n } = useTranslation(['artifacts', 'common'])
  const { list, deleted: trash, away, read } = useWindowArtifacts()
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
  const openedAt = useArtifactsStore((s) => s.openedAt)
  const importFailed = useArtifactsStore((s) => s.importFailed)
  const foldedGroups = useArtifactsStore((s) => s.foldedGroups)
  const binOpen = useArtifactsStore((s) => s.binOpen)
  const arrange = useViewStore((s) => s.artifactsView.arrange)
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
      returnedTo(deleted ? { kind: 'artifacts', deleted: true } : { kind: 'artifacts' }),
  )
  const [hasScrolled, setHasScrolled] = useState(() => shouldRestoreScroll)
  const [viewport, setViewport] = useState(() => ({
    width: lastGridWidth,
    height: lastViewportHeight,
    listOffset: 0,
    scrollTop: shouldRestoreScroll ? scrolledTo : 0,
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
    scrolledTo = 0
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
  useLayoutEffect(() => {
    const view = scroller.current
    if (!view) return
    const { opened } = useArtifactsStore.getState()
    if (ready && opened) {
      view.scrollTop = scrolledTo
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
    if (ready && !deleted && returnedTo({ kind: 'artifacts' })) {
      view.scrollTop = scrolledTo
      const targetTop = scrolledTo
      const frame = requestAnimationFrame(() => {
        setViewport((prev) =>
          prev.scrollTop === targetTop ? prev : { ...prev, scrollTop: targetTop },
        )
      })
      return () => cancelAnimationFrame(frame)
    }
    if (!deleted) view.scrollTop = 0
    return undefined
  }, [ready, deleted])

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
  const groups = useMemo(
    () => groupArtifacts(shown, arrange, { projects, collator, opened: openedAt }),
    [shown, arrange, projects, collator, openedAt],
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

  const toggleCardSelection = (
    scope: SelectionScope,
    id: string,
    event: MouseEvent<HTMLButtonElement>,
  ) => {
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

  // 预先按路径索引项目名称，避免每张卡片渲染时线性扫描 projects 与 folders。
  const projectNameByPath = useMemo(() => {
    const map = new Map<string, string>()
    for (const project of projects) {
      map.set(project.path, project.name)
      if (project.folders) {
        for (const folder of project.folders) {
          if (!map.has(folder)) map.set(folder, project.name)
        }
      }
    }
    return map
  }, [projects])
  const projectNameForPath = useCallback(
    (path: string): string => projectNameByPath.get(path) ?? basename(path),
    [projectNameByPath],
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
  // The time the line ends with: when it was opened here or written, whichever is later.
  const timeOf = (artifact: ArtifactSummary): number => {
    const opened = openedAt[artifact.id] ?? 0
    return opened > artifact.updatedAt ? opened : artifact.updatedAt
  }
  const query = filter.trim()

  const toggleSelectionRef = useRef(toggleCardSelection)
  useLayoutEffect(() => {
    toggleSelectionRef.current = toggleCardSelection
  })
  const handleToggleSelection = useCallback(
    (scope: SelectionScope, id: string, event: MouseEvent<HTMLButtonElement>) => {
      toggleSelectionRef.current(scope, id, event)
    },
    [],
  )

  // 计算主网格行级虚拟化布局，仅挂载视口及上下缓冲区内的行。
  const cols = computeColumns(viewport.width)
  const cardHeight = measuredCardHeight ?? estimateCardHeight(viewport.width, cols)
  const virtualInputs = useMemo<VirtualGroupInput<ArtifactSummary>[]>(
    () =>
      groups.map((g) => ({
        key: g.key,
        isAll: g.of.kind === 'all',
        folded: folded.has(g.key),
        artifacts: g.artifacts,
      })),
    [groups, folded],
  )
  const layout = useMemo(
    () => buildVirtualGridLayout(virtualInputs, cols, cardHeight),
    [virtualInputs, cols, cardHeight],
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

  const handleScroll = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget
    const nextScrollTop = el.scrollTop
    scrolledTo = nextScrollTop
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
  }, [])

  const handleLiveCardsKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    const from = event.target as HTMLElement
    const fromId = from.dataset.artifactCard
    if (
      !fromId ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      !FOCUS_MOVE_KEYS.has(event.key)
    ) {
      return
    }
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
    scrolledTo = desiredScrollTop
    setViewport((prev) =>
      prev.scrollTop === desiredScrollTop ? prev : { ...prev, scrollTop: desiredScrollTop },
    )
  }, [])

  const handleCardFocus = useCallback((event: FocusEvent<HTMLElement>) => {
    const id = (event.target as HTMLElement).dataset.artifactCard
    if (id) setActive(id)
  }, [])

  const liveCardsProps = {
    onKeyDown: handleLiveCardsKeyDown,
    onFocus: handleCardFocus,
  }
  const trashCardsProps = {
    onKeyDown: moveCardFocus,
    onFocus: handleCardFocus,
  }
  const renderTileCell = (
    artifact: ArtifactSummary,
    tabbable: string | null,
    enterIndex: number | null,
    scope: SelectionScope,
  ) => {
    const isScopeSelecting = scope === 'live' ? liveSelecting : trashSelecting
    const isSelected =
      scope === 'live'
        ? activeLiveSelection.has(artifact.id)
        : activeTrashSelection.has(artifact.id)
    const sessionInfo = sessions.get(artifact.sessionId)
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
        enterIndex={enterIndex}
        onToggleSelection={handleToggleSelection}
      />
    )
  }
  const clearFilters = () => {
    setArtifactsFilter('')
    setArtifactsKindFilter(null)
    setArtifactsProjectFilter([])
    setArtifactsAgentFilter([])
    setArtifactsStatusFilter([])
    setArtifactsOnlyChanged(false)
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
  else if (list.length === 0) body = away ? null : <NoArtifacts />
  else if (shown.length === 0) body = <NoMatch query={filter} onClear={clearFilters} />
  else {
    body = (
      <>
        {error && <ListError error={error} />}
        <div
          ref={cardsBox}
          {...liveCardsProps}
          className="k-arts__cards k-arts__cards--virtual"
          style={{ height: layout.totalHeight }}
        >
          {visibleRowIndices.map((rowIdx) => {
            const row = layout.rows[rowIdx]!
            if (row.kind === 'group-head') {
              const g = groups[row.groupIndex]!
              const groupIds = g.artifacts.map((a) => a.id)
              const groupSel = liveSelecting
                ? groupSelectionState(groupIds, activeLiveSelection)
                : null
              return (
                <div
                  key={row.key}
                  className="k-arts__vrow k-arts__group-vrow"
                  data-folded={folded.has(g.key) || undefined}
                  style={{ top: row.top, height: row.height }}
                >
                  <GroupHeader
                    group={g}
                    info={g.of.kind === 'session' ? sessions.get(g.of.sessionId) : undefined}
                    projectName={projectNameForPath}
                    folded={folded.has(g.key)}
                    onFold={() => toggleArtifactsGroupFolded(g.key)}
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
            const isSampleRow = rowIdx === firstVisibleCardRowIdx
            return (
              <div
                key={row.key}
                ref={isSampleRow ? firstRow : undefined}
                className="k-arts__vrow k-arts__grid-row"
                style={{ top: row.top, '--cols': layout.cols } as CSSProperties}
              >
                {row.items.map((artifact, colIdx) => {
                  const seq = row.startIndex + colIdx
                  const enterIndex = !hasScrolled && seq < 9 ? seq : null
                  return renderTileCell(artifact, tabbable, enterIndex, 'live')
                })}
              </div>
            )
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
    <div className="k-arts-shell">
      <div ref={scroller} onScroll={handleScroll} className="k-arts-scroll">
        <div aria-hidden className="k-arts-drag app-region-drag" />
        <div
          ref={pageContent}
          className="ui-as-page k-arts"
          data-bulk-bar={showBulkBar || undefined}
        >
          <h1 className="ui-as-page-title">{t('page.title')}</h1>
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
                  <ArrangeMenu arrange={arrange} />
                  <SearchField
                    placeholder={t('page.filter')}
                    width={172}
                    value={filter}
                    onChange={setArtifactsFilter}
                  />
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
                  {!isWeb && <ImportMenu />}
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
          {any && liveSelecting && activeLiveSelection.size === 0 && (
            <p className="k-arts__line k-arts__select-hint" aria-live="polite">
              <span>{t('page.selectHint')}</span>
              <button
                type="button"
                className="k-arts__link"
                disabled={batchBusy}
                onClick={selectAllLive}
              >
                {t('page.selectAllInView', { count: orderedLiveIds.length })}
              </button>
              <button
                type="button"
                className="k-arts__link k-arts__link--muted"
                disabled={batchBusy}
                onClick={exitSelectMode}
              >
                {t('common:actions.cancel')}
              </button>
            </p>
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
          {list !== null && trash !== null && trash.length > 0 && (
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
                    {trash.map((artifact, i) =>
                      renderTileCell(
                        artifact,
                        binTabbable,
                        i < 9 && trash.length <= TRASH_VIRTUAL_THRESHOLD ? i : null,
                        'trash',
                      ),
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      {showBulkBar && (
        <div className="k-arts__bulk-bar" role="toolbar" aria-label={t('batch.toolbar')}>
          {showLiveBulkBar ? (
            <>
              <span className="k-arts__bulk-count k-num">
                {t('batch.selectedCount', { count: activeLiveSelection.size })}
              </span>
              <button
                type="button"
                className="k-arts__bulk-btn"
                disabled={batchBusy || activeLiveSelection.size === orderedLiveIds.length}
                onClick={selectAllLive}
              >
                {t('batch.selectAllInView', { count: orderedLiveIds.length })}
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn"
                disabled={batchBusy}
                onClick={invertLive}
              >
                {t('batch.invert')}
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn k-arts__bulk-btn--danger"
                disabled={batchBusy}
                onClick={() => void handleBatchSoftDelete()}
              >
                {batchBusy ? <TurnDots phase="working" /> : <Icon icon={Delete02Icon} size={13} />}
                <span>
                  {batchBusy
                    ? t('batch.moving')
                    : t('batch.moveToTrash', { count: activeLiveSelection.size })}
                </span>
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn k-arts__bulk-btn--ghost"
                disabled={batchBusy}
                onClick={exitSelectMode}
              >
                <span>{t('batch.cancel')}</span>
                <kbd className="k-arts__bulk-kbd">Esc</kbd>
              </button>
            </>
          ) : (
            <>
              <span className="k-arts__bulk-count k-num">
                {t('batch.selectedCount', { count: activeTrashSelection.size })}
              </span>
              <button
                type="button"
                className="k-arts__bulk-btn"
                disabled={batchBusy || activeTrashSelection.size === orderedTrashIds.length}
                onClick={selectAllTrash}
              >
                {t('batch.selectAll', { count: orderedTrashIds.length })}
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn"
                disabled={batchBusy}
                onClick={invertTrash}
              >
                {t('batch.invert')}
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn k-arts__bulk-btn--accent"
                disabled={batchBusy}
                onClick={() => void handleBatchRestore(selectedTrashArtifacts)}
              >
                {batchBusy ? (
                  <TurnDots phase="working" />
                ) : (
                  <Icon icon={DeletePutBackIcon} size={13} />
                )}
                <span>
                  {batchBusy
                    ? t('batch.restoring')
                    : t('batch.restore', { count: activeTrashSelection.size })}
                </span>
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn k-arts__bulk-btn--danger"
                disabled={batchBusy}
                onClick={() => handleBatchErase(selectedTrashArtifacts, 'selected')}
              >
                <Icon icon={Delete02Icon} size={13} />
                <span>{t('batch.erase', { count: activeTrashSelection.size })}</span>
              </button>
              <button
                type="button"
                className="k-arts__bulk-btn k-arts__bulk-btn--ghost"
                disabled={batchBusy}
                onClick={exitSelectMode}
              >
                <span>{t('batch.cancel')}</span>
                <kbd className="k-arts__bulk-kbd">Esc</kbd>
              </button>
            </>
          )}
        </div>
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
  enterIndex,
  onToggleSelection,
}: {
  artifact: ArtifactSummary
  agent: AgentId | null
  agentHost: string | null
  at: number
  host: string | null
  projectLabel: string
  sessionLabel: string
  tabbable: boolean
  query: string
  away: boolean
  scope: SelectionScope
  selecting: boolean
  selected: boolean
  enterIndex: number | null
  onToggleSelection: (
    scope: SelectionScope,
    id: string,
    event: MouseEvent<HTMLButtonElement>,
  ) => void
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
            onToggle: (event: MouseEvent<HTMLButtonElement>) =>
              onToggleSelection(scope, artifact.id, event),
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
    }),
    [tabbable, query, projectLabel, sessionLabel, artifact],
  )

  return (
    <div
      className="k-arts__cell"
      data-enter={enterIndex !== null ? '' : undefined}
      style={enterIndex !== null ? ({ '--i': enterIndex } as CSSProperties) : undefined}
    >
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
    </div>
  )
})

/** 项目或会话分组的虚拟标题行，支持点击折叠与批量勾选。 */
function GroupHeader({
  group,
  info,
  projectName,
  folded,
  onFold,
  selection,
}: {
  group: Group
  info: SessionInfo | undefined
  projectName: (path: string) => string
  folded: boolean
  onFold: () => void
  selection?: {
    state: GroupCheckState
    selectedCount: number
    disabled: boolean
    onToggle: () => void
  }
}) {
  const { t } = useTranslation(['artifacts', 'common'])
  const of = group.of
  let mark: ReactNode
  let label: string
  let where: string | null = null
  if (of.kind === 'project') {
    mark = <ProjectMark icon={of.icon} repo={isProjectRepository(of)} folderSize={18} />
    label = of.name
  } else if (of.kind === 'no-project') {
    mark = <Icon icon={NO_PROJECT_ICON} size={16} />
    label = t('page.noProject')
  } else if (of.kind === 'session') {
    mark = info ? (
      <AgentMark agent={info.agentId} size={14} hostId={hostOfPath(info.projectPath)} />
    ) : null
    label =
      of.sessionId === NO_SESSION
        ? t('page.imported')
        : info
          ? (info.title ?? t('common:untitledSession'))
          : t('page.deletedSession')
    where = info ? projectName(info.projectPath) : null
  } else {
    return null
  }
  return (
    <div className="k-arts__group-row" role="heading" aria-level={2}>
      {selection && (
        <Checkbox
          className="k-arts__group-check"
          checked={selection.state === 'on'}
          indeterminate={selection.state === 'mixed'}
          disabled={selection.disabled}
          aria-label={t('page.selectGroup', { name: label })}
          onCheckedChange={selection.onToggle}
        />
      )}
      <button type="button" className="k-arts__group-head" aria-expanded={!folded} onClick={onFold}>
        {mark}
        <span className="k-arts__group-name">{label}</span>
        <small className="k-num">
          {selection && selection.selectedCount > 0
            ? t('page.groupSelected', {
                selected: selection.selectedCount,
                total: group.artifacts.length,
              })
            : group.artifacts.length}
        </small>
        {where && <small className="k-arts__group-where">{where}</small>}
        <span className="k-arts__group-fold">
          <Icon icon={ArrowDown01Icon} size={13} />
        </span>
      </button>
    </div>
  )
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

/** Recent, By project, By session or Name, named on its button. */
function ArrangeMenu({ arrange }: { arrange: ArtifactArrange }) {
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
          onSelect: () => setArtifactsView({ arrange: a }),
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

/** No artifacts yet: the four kinds fill the page, each a card that asks an agent for one. */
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

/**
 * The cards are one Tab stop: `←` `→` move through them in reading order, `↑` `↓` to the nearest
 * card in the row above or below, `Home` and `End` to the first and last.
 */
function moveCardFocus(event: KeyboardEvent<HTMLElement>): void {
  const from = event.target as HTMLElement
  if (!from.dataset.artifactCard || event.altKey || event.metaKey || event.ctrlKey) return
  const cards = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>('[data-artifact-card]'),
  )
  const at = cards.indexOf(from)
  let to: HTMLElement | undefined
  switch (event.key) {
    case 'ArrowLeft':
      to = cards[at - 1]
      break
    case 'ArrowRight':
      to = cards[at + 1]
      break
    case 'Home':
      to = cards[0]
      break
    case 'End':
      to = cards.at(-1)
      break
    case 'ArrowUp':
    case 'ArrowDown':
      to = nearestInNextRow(cards, from, event.key === 'ArrowUp' ? -1 : 1)
      break
    default:
      return
  }
  event.preventDefault()
  to?.focus()
}

function nearestInNextRow(
  cards: HTMLElement[],
  from: HTMLElement,
  direction: -1 | 1,
): HTMLElement | undefined {
  const origin = from.getBoundingClientRect()
  const centre = origin.left + origin.width / 2
  let row: number | null = null
  let best: { card: HTMLElement; distance: number } | undefined
  for (const card of cards) {
    const box = card.getBoundingClientRect()
    const ahead = direction < 0 ? box.top < origin.top - 1 : box.top > origin.top + 1
    if (!ahead) continue
    // The nearest row first, then the card closest to the same column.
    const closer = row === null || (direction < 0 ? box.top > row + 1 : box.top < row - 1)
    if (closer) {
      row = box.top
      best = undefined
    } else if (Math.abs(box.top - row!) > 1) {
      continue
    }
    const distance = Math.abs(box.left + box.width / 2 - centre)
    if (!best || distance < best.distance) best = { card, distance }
  }
  return best?.card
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

/**
 * Import: an HTML file or a folder, since Windows and Linux have no dialog that picks either,
 * each opening the projects to import into, the sidebar's in its order and then No project.
 */
function ImportMenu({
  align = 'end',
  trigger,
}: {
  align?: 'start' | 'end'
  trigger?: ReactElement
}) {
  const { t } = useTranslation('artifacts')
  const projects = useProjectsStore((s) => s.projects)
  // A file is read by the host it lies on, so it goes into a project of this computer's.
  const own = useMemo(() => projects.filter((p) => hostOfPath(p.path) === null), [projects])
  const host = useWindowHost()
  if (host.kind === 'one' && host.hostId !== null) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          trigger ?? (
            <Button
              size="md"
              variant="secondary"
              icon={<Icon icon={Upload04Icon} size={14} />}
              aria-label={t('page.import')}
            >
              {t('page.importShort')}
            </Button>
          )
        }
      />
      <DropdownMenuContent align={align}>
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('page.importWhat')}</DropdownMenuLabel>
          {(['file', 'folder'] as const).map((kind) => (
            <DropdownMenuSub key={kind}>
              <DropdownMenuSubTrigger>
                <Icon icon={kind === 'file' ? File01Icon : Folder01Icon} size={15} />
                {t(`page.importKind.${kind}`)}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-58 max-w-(--available-width)">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{t('page.importInto')}</DropdownMenuLabel>
                  {own.map((project) => (
                    <DropdownMenuItem
                      key={project.path}
                      onClick={() => void importArtifact(project.path, kind)}
                    >
                      <ProjectMark
                        icon={project.icon}
                        repo={isProjectRepository(project)}
                        folderSize={17}
                      />
                      <span className="truncate">{project.name}</span>
                    </DropdownMenuItem>
                  ))}
                  {own.length > 0 && <DropdownMenuSeparator />}
                  <DropdownMenuItem onClick={() => void importArtifact(null, kind)}>
                    <Icon icon={NO_PROJECT_ICON} size={16} />
                    {t('page.noProject')}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function ImportError({ failure }: { failure: ImportFailure }) {
  const { t } = useTranslation(['artifacts', 'common'])
  return (
    <Notice
      tone="red"
      mark={<Icon icon={Alert02Icon} size={16} />}
      title={t('page.importFailedTitle')}
      action={
        <button
          type="button"
          className="ui-as-icon-btn"
          aria-label={t('page.dismiss')}
          onClick={dismissImportFailure}
        >
          <Icon icon={Cancel01Icon} size={15} />
        </button>
      }
    >
      {t(`page.importFailed.${failure}`)}
    </Notice>
  )
}

function NoMatch({ query, onClear }: { query: string; onClear: () => void }) {
  const { t } = useTranslation('artifacts')
  return (
    <div className="k-arts__none">
      <div className="ui-as-empty">
        <span className="ui-as-empty__icon">
          <Icon icon={Search01Icon} size={18} />
        </span>
        <b className="ui-as-empty__title">{t('page.noMatch')}</b>
        <p className="ui-as-empty__text">
          {query.trim()
            ? t('page.noMatchQuery', { query: query.trim() })
            : t('page.noMatchFilters')}
        </p>
      </div>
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
