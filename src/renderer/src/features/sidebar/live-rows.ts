// A sidebar list's sessions and rows, worked out outside React once per change of them. The list
// renders when something it reads or orders by changed, and each row takes its own sessions from
// here, so a step of one session draws its row and not the list around it.

import { useMemo } from 'react'
import type { PinnedSessionSortMode, Project, SessionSummary } from '@shared/agent-host'
import type { TaskSummary } from '@shared/workflow'
import { sameItems } from '@renderer/lib/use-same-list'
import { keepSameNodes, sameInList } from '@renderer/stores/session-nodes'
import {
  groupSessionTree,
  groupSources,
  pinnedSources,
  pinnedSummaries,
  pinnedTree,
  projectGroupSummaries,
  sideChatsForSummaries,
  sortedSidebarRows,
  useSessionsStore,
  type SessionNode,
  type SidebarRow,
} from '@renderer/stores/sessions'

type SessionsById = Record<string, SessionSummary>

export interface LiveTree {
  /** The list's sessions as they are in `byId`; the same tree until one of them changes. */
  tree: (byId: SessionsById) => SessionNode[]
  /** `node` as it is in `byId`, or as it was once the list no longer has its session. */
  node: (byId: SessionsById, node: SessionNode) => SessionNode
}

function liveTree(from: {
  /** What decides the list, by reference: while it stands, a change was of another list's. */
  sources: (byId: SessionsById) => readonly unknown[]
  sessions: (byId: SessionsById) => readonly SessionSummary[]
  build: (
    sessions: readonly SessionSummary[],
    sideChats: readonly SessionSummary[],
  ) => SessionNode[]
}): LiveTree {
  let readFrom: SessionsById | null = null
  let sources: readonly unknown[] = []
  let sessions: readonly SessionSummary[] | null = null
  let sideChats: readonly SessionSummary[] = []
  let nodes: SessionNode[] = []
  let byRoot = new Map<string, SessionNode>()

  const read = (byId: SessionsById): void => {
    if (byId === readFrom) return
    readFrom = byId
    const nextSources = from.sources(byId)
    if (sessions && sameItems(sources, nextSources)) return
    sources = nextSources
    const nextSessions = from.sessions(byId)
    const nextSideChats = sideChatsForSummaries(byId, nextSessions)
    if (sessions && sameItems(sessions, nextSessions) && sameItems(sideChats, nextSideChats)) return
    sessions = nextSessions
    sideChats = nextSideChats
    nodes = keepSameNodes(nodes, from.build(sessions, sideChats))
    byRoot = new Map(nodes.map((node) => [node.summary.id, node]))
  }

  return {
    tree: (byId) => {
      read(byId)
      return nodes
    },
    node: (byId, node) => {
      read(byId)
      return byRoot.get(node.summary.id) ?? node
    },
  }
}

/** A project's sessions, or with a null project those of No project on `hostId`. */
export function projectLiveTree(
  project: Project | null,
  hostId: string | null,
  allProjects: readonly Project[],
  shownBotIds: ReadonlySet<string> | undefined,
): LiveTree {
  return liveTree({
    sources: (byId) => groupSources(byId, project, hostId),
    sessions: (byId) => projectGroupSummaries(byId, project, hostId, allProjects),
    build: (sessions, sideChats) =>
      groupSessionTree(sessions, project, hostId, allProjects, shownBotIds, sideChats),
  })
}

/** The pinned sessions that `lists` takes in. */
export function pinnedLiveTree(lists: (session: SessionSummary) => boolean): LiveTree {
  return liveTree({
    sources: pinnedSources,
    sessions: pinnedSummaries,
    build: (sessions, sideChats) =>
      pinnedTree(Object.fromEntries([...sessions, ...sideChats].map((s) => [s.id, s]))).filter(
        (node) => lists(node.summary),
      ),
  })
}

const sameNodeInList = (a: SessionNode | undefined, b: SessionNode | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && sameInList(a, b))

function sameRow(a: SidebarRow, b: SidebarRow): boolean {
  if (a.id !== b.id) return false
  if (a.kind === 'session') {
    return (
      b.kind === 'session' &&
      sameItems(a.stoppedTasks ?? [], b.stoppedTasks ?? []) &&
      sameInList(a.node, b.node)
    )
  }
  if (a.kind === 'task') {
    return b.kind === 'task' && a.task === b.task && sameNodeInList(a.origin, b.origin)
  }
  return (
    b.kind === 'bot-work' &&
    a.nodes.length === b.nodes.length &&
    a.nodes.every((node, i) => sameNodeInList(node, b.nodes[i]))
  )
}

interface ListedRows {
  tree: SessionNode[]
  rows: SidebarRow[]
}

export interface RowOrder {
  mode: PinnedSessionSortMode
  custom: readonly string[] | undefined
  unlisted: 'top' | 'bottom'
  /** The project's key, under which a Bot's work sessions fold into one row. */
  projectKey?: string
}

function rowsSelector(live: LiveTree, tasks: readonly TaskSummary[], order: RowOrder) {
  let sorted: SessionNode[] | null = null
  let latest: SidebarRow[] = []
  let listed: ListedRows | null = null
  return ({ byId }: { byId: SessionsById }): ListedRows => {
    const tree = live.tree(byId)
    if (listed && tree === sorted) return listed
    sorted = tree
    const { mode, custom, unlisted, projectKey } = order
    const rows = sortedSidebarRows(tree, tasks, mode, custom, unlisted, undefined, projectKey)
    // Every node of the tree is in one of the rows, so the same rows are the same tree.
    const stands = latest.length === rows.length && latest.every((row, i) => sameRow(row, rows[i]!))
    latest = rows
    if (!listed || !stands) listed = { tree, rows }
    return listed
  }
}

/**
 * The list's tree and its rows in order. Both stay the same until the list has to draw something
 * else, so a node's times, its cache and what its turn does now can be older here than in the
 * store: a row takes them from `useLiveRow`.
 */
export function useLiveRows(
  live: LiveTree,
  tasks: readonly TaskSummary[],
  { mode, custom, unlisted, projectKey }: RowOrder,
): ListedRows {
  const select = useMemo(
    () => rowsSelector(live, tasks, { mode, custom, unlisted, projectKey }),
    [live, tasks, mode, custom, unlisted, projectKey],
  )
  return useSessionsStore(select)
}

function rowSelector(row: SidebarRow, live: LiveTree) {
  let last = row
  return ({ byId }: { byId: SessionsById }): SidebarRow => {
    if (last.kind === 'session') {
      const node = live.node(byId, last.node)
      if (node !== last.node) last = { ...last, node }
    } else if (last.kind === 'task') {
      const origin = last.origin && live.node(byId, last.origin)
      if (origin !== last.origin) last = { ...last, origin }
    } else {
      const nodes = last.nodes.map((node) => live.node(byId, node))
      if (!sameItems(nodes, last.nodes)) last = { ...last, nodes }
    }
    return last
  }
}

/** `row` with its sessions as they are now; one leaving the list keeps what it last showed. */
export function useLiveRow(row: SidebarRow, live: LiveTree): SidebarRow {
  const select = useMemo(() => rowSelector(row, live), [row, live])
  return useSessionsStore(select)
}
