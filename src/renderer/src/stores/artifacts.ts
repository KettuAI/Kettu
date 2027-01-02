import { create } from 'zustand'
import type { CommentAnchor } from '@shared/artifact-comments'
import type { ArtifactOfficeFile } from '@shared/artifact-office-file'
import type { ArtifactImportKind, ArtifactImportResult, ArtifactSummary } from '@shared/artifacts'
import type { HostEvent } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import {
  parseOpened,
  withOpened,
  type ArtifactKind,
  type ArtifactStatus,
  type OpenedTimes,
} from '@renderer/features/artifacts/model'
import { artifactHost, errorMessage, host, hostAt, learnArtifactHost } from '@renderer/lib/host'
import { readJson, writeJson } from '@renderer/lib/storage'
import { notifyOffscreenCommentBatch } from '@renderer/features/artifacts/comment-stash'
import { loadArtifactShelf, receiveShelfPatch } from './artifact-shelf'
import { receiveWriting } from './artifact-writing'

const OPENED_KEY = 'artifacts.opened'

interface ArtifactsStore {
  /** Every artifact outside Recently deleted, newest first; null until the first read. */
  list: ArtifactSummary[] | null
  /** Recently deleted, the latest deletion first; null until the first read. */
  deleted: ArtifactSummary[] | null
  /** Opaque ids of artifacts owned by another Kettu account and hidden from the current account. */
  hidden: ReadonlySet<string>
  /**
   * The other hosts whose artifacts are in the lists. Until a host's are, nothing says an artifact
   * of its sessions is gone.
   */
  hostsRead: readonly string[]
  /** The lists last read from each other host that is away now, for a window narrowed to it. */
  awayLists: Readonly<Record<string, ArtifactSummary[]>>
  /** The other hosts whose last read failed, each until a read succeeds. */
  hostsFailed: readonly string[]
  /** Why the last read failed, until a read succeeds. */
  error: string | null
  /** The page's filters, kept while the viewer shows so Back returns to the same list. */
  filter: string
  kindFilter: ArtifactKind | null
  /** Projects' folders, or NO_PROJECT; none keeps every project. */
  projectFilter: readonly string[]
  /** The agents of the sessions the artifacts show under; none keeps every agent. */
  agentFilter: readonly AgentId[]
  /** Updated, Needs your reply, Published; none keeps every artifact. */
  statusFilter: readonly ArtifactStatus[]
  /** Only the artifacts changed since they were last opened, from the line over the cards. */
  onlyChanged: boolean
  /** When this device last showed each artifact. */
  openedAt: OpenedTimes
  /** The card the viewer was opened from, which takes the focus back. */
  opened: string | null
  /** 产出品列表页中用户折叠的分组键，切离再切回产出品页时保留（非持久化）。 */
  foldedGroups: readonly string[]
  /** 产出品列表页底部「最近删除」抽屉是否展开，切离再切回产出品页时保留（非持久化）。 */
  binOpen: boolean
  /** Why the last import failed, until it is dismissed or another import starts. */
  importFailed: ImportFailure | null
  /** The rename or permanent delete waiting for the user's answer. */
  dialog: ArtifactDialog | null
  /** The element picked in an artifact beside a session's thread, which its composer offers. */
  paneSelection: PaneSelection | null
}

/** An element, or a page, picked in the artifact pane, as context for the session beside it. */
export interface PaneSelection {
  /** The session, by the panel the artifact is in. */
  sessionId: string
  artifactId: string
  title: string
  anchor: CommentAnchor
  /** More frames selected with the first, which go with it. */
  others?: CommentAnchor[]
}

export interface BatchArtifactTarget {
  id: string
  title: string
  versions: number
  published: boolean
}

export type ArtifactDialog =
  | { kind: 'rename'; id: string; title: string }
  | { kind: 'delete'; id: string; title: string; onDeleted?: () => void }
  | {
      kind: 'deleteBatch'
      items: readonly BatchArtifactTarget[]
      onDone?: (succeededIds: readonly string[]) => void
    }
  | { kind: 'erase'; id: string; title: string; versions: number; published: boolean }
  | {
      kind: 'eraseBatch'
      mode: 'selected' | 'emptyTrash'
      items: readonly BatchArtifactTarget[]
      onDone?: (succeededIds: readonly string[]) => void
    }
  // A document's version written into its project, whose folder `project` is; `synced` is the
  // file it is kept in sync with already.
  // A version written over the Office file the artifact was opened from; `sync` keeps it so.
  | {
      kind: 'saveBack'
      id: string
      version: number
      file: ArtifactOfficeFile
      sync: boolean
      /** The file changed outside Kettu since it was opened or last written. */
      changed?: boolean
    }
  | {
      kind: 'saveToProject'
      id: string
      title: string
      version: number
      project: string
      synced: string | null
    }

function dialogHasArtifact(dialog: ArtifactDialog, match: (id: string) => boolean): boolean {
  if (dialog.kind === 'deleteBatch' || dialog.kind === 'eraseBatch') {
    return dialog.items.some((item) => match(item.id))
  }
  return match(dialog.id)
}

export type ImportFailure = Extract<ArtifactImportResult, { failed: string }>['failed'] | 'failed'

export const useArtifactsStore = create<ArtifactsStore>()(() => ({
  list: null,
  deleted: null,
  hidden: new Set(),
  hostsRead: [],
  awayLists: {},
  hostsFailed: [],
  error: null,
  filter: '',
  kindFilter: null,
  projectFilter: [],
  agentFilter: [],
  statusFilter: [],
  onlyChanged: false,
  openedAt: parseOpened(readJson<unknown>(OPENED_KEY, {})),
  opened: null,
  foldedGroups: [],
  binOpen: false,
  importFailed: null,
  dialog: null,
  paneSelection: null,
}))

/** Where an artifact stands in the lists read so far: shown, deleted, hidden (another account), or gone for good. */
export type ArtifactStanding = 'live' | 'deleted' | 'erased' | 'hidden'

export function artifactStanding(
  s: Pick<ArtifactsStore, 'list' | 'deleted' | 'hostsRead'> & { hidden?: ReadonlySet<string> },
  id: string,
): ArtifactStanding {
  if (s.list?.some((a) => a.id === id)) return 'live'
  if (s.deleted?.some((a) => a.id === id)) return 'deleted'
  if (s.hidden?.has(id)) return 'hidden'
  // Until both lists of its host arrive, nothing says it is gone.
  const hostId = artifactHost(id)
  if (hostId !== null && !s.hostsRead.includes(hostId)) return 'live'
  return s.list && s.deleted ? 'erased' : 'live'
}

/** A host's two lists and hidden ids as last read; this computer's under null. */
interface HostLists {
  list: ArtifactSummary[]
  deleted: ArtifactSummary[]
  hidden: string[]
}

let shown = 0
const lists = new Map<string | null, HostLists>()
/** This computer, and the other hosts whose session is open. */
const hosts = new Set<string | null>([null])
const stale = new Set<string | null>([null])
const reading = new Set<string | null>()
const readAgain = new Set<string | null>()
const readPromises = new Map<string | null, Promise<void>>()
const hiddenListeners = new Set<(hidden: ReadonlySet<string>) => void>()

/** Registers a listener invoked whenever the set of account-hidden artifact ids is published. */
export function onHiddenArtifacts(listener: (hidden: ReadonlySet<string>) => void): () => void {
  hiddenListeners.add(listener)
  return () => hiddenListeners.delete(listener)
}

/** Every host's artifacts in one list each, ordered as a host orders its own. */
function publish(): void {
  const own = lists.get(null)
  if (!own) return
  const others = [...lists].filter(([hostId]) => hostId !== null).map(([, value]) => value)
  const hidden = new Set<string>([...own.hidden, ...others.flatMap((entry) => entry.hidden)])
  useArtifactsStore.setState((s) => ({
    list:
      others.length === 0
        ? own.list
        : [own, ...others].flatMap((l) => l.list).sort((a, b) => b.updatedAt - a.updatedAt),
    deleted:
      others.length === 0
        ? own.deleted
        : [own, ...others]
            .flatMap((l) => l.deleted)
            .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0)),
    hidden,
    hostsRead: [...lists.keys()].filter((hostId) => hostId !== null),
    ...(s.dialog && dialogHasArtifact(s.dialog, (id) => hidden.has(id)) ? { dialog: null } : {}),
    ...(s.paneSelection && hidden.has(s.paneSelection.artifactId) ? { paneSelection: null } : {}),
  }))
  if (hidden.size > 0) {
    for (const listener of [...hiddenListeners]) listener(hidden)
  }
}

function read(hostId: string | null): Promise<void> {
  if (!hosts.has(hostId)) return Promise.resolve()
  if (reading.has(hostId)) {
    readAgain.add(hostId)
    return readPromises.get(hostId) ?? Promise.resolve()
  }
  reading.add(hostId)
  stale.delete(hostId)
  const task = Promise.all([
    hostAt(hostId, 'artifacts.list', {}),
    hostAt(hostId, 'artifacts.list', { deleted: true }),
    hostAt(hostId, 'artifacts.hidden', undefined).catch((): string[] => []),
    // With the lists, so that the page never shows them without their folders first.
    loadArtifactShelf(hostId),
  ])
    .then(
      ([list, deleted, hidden]) => {
        if (!hosts.has(hostId)) return
        if (hostId === null) {
          for (const a of [...list, ...deleted]) learnArtifactHost(a.id, null)
          for (const id of hidden) learnArtifactHost(id, null)
        }
        lists.set(hostId, { list, deleted, hidden })
        if (hostId === null) useArtifactsStore.setState({ error: null })
        else {
          forgetAway(hostId)
          setHostFailed(hostId, false)
        }
        publish()
      },
      (error: unknown) => {
        stale.add(hostId)
        // Lists of every host show nothing of one that cannot be read; those of one host say it.
        if (hostId === null) useArtifactsStore.setState({ error: errorMessage(error) })
        else {
          setHostFailed(hostId, true)
          console.warn(`Could not read the artifacts of host ${hostId}`, error)
        }
      },
    )
    .finally(() => {
      reading.delete(hostId)
      if (readPromises.get(hostId) === task) readPromises.delete(hostId)
      if (readAgain.delete(hostId)) void read(hostId)
    })
  readPromises.set(hostId, task)
  return task
}

/**
 * A page, viewer or pane that shows artifacts came into view or left it; while one shows, the lists
 * follow the hosts' changes.
 */
export function artifactListShown(on: boolean): void {
  shown += on ? 1 : -1
  if (on) for (const hostId of [...stale]) read(hostId)
}

/**
 * A host's list changed, or the host came back: read now if a page shows, else on its return.
 * `hostId` is null for this computer.
 */
export function artifactsChanged(hostId: string | null = null): void {
  if (!hosts.has(hostId)) return
  if (shown > 0) read(hostId)
  else stale.add(hostId)
}

/**
 * The signed-in Kettu account changed on this computer: drops stale local summaries immediately and
 * reloads the local artifact lists and hidden ids even when no Artifacts page is mounted, so open
 * viewers, side tabs, dialogs and in-session entries update at once.
 */
export function artifactsAccountChanged(): void {
  lists.delete(null)
  useArtifactsStore.setState((s) => ({
    list: null,
    deleted: null,
    dialog:
      s.dialog && dialogHasArtifact(s.dialog, (id) => artifactHost(id) === null) ? null : s.dialog,
    paneSelection:
      s.paneSelection && artifactHost(s.paneSelection.artifactId) === null ? null : s.paneSelection,
  }))
  read(null)
}

/** Triggers a one-shot local artifact refresh (e.g. at launch to prune persisted hidden tabs). */
export function refreshLocalArtifacts(): void {
  read(null)
}

/** Triggers a one-shot artifact refresh for a specific host (`null` for this computer). */
export function refreshHostArtifacts(hostId: string | null): void {
  void read(hostId)
}

/** Triggers a one-shot read-only refresh of artifact lists for this computer and every open host. */
export async function refreshAllArtifacts(): Promise<void> {
  const targets = [...hosts]
  await Promise.all(
    targets.map(async (hostId) => {
      await read(hostId)
      const followUp = readPromises.get(hostId)
      if (followUp) await followUp
    }),
  )
}

/** A session with another host opened: its artifacts join the lists. */
export function artifactsHostOpened(hostId: string): void {
  hosts.add(hostId)
  artifactsChanged(hostId)
}

/**
 * The session ended, or the host is forgotten: its artifacts leave the lists, and what was read
 * stays aside for a window narrowed to that host.
 */
export function artifactsHostClosed(hostId: string): void {
  hosts.delete(hostId)
  setHostFailed(hostId, false)
  stale.delete(hostId)
  readAgain.delete(hostId)
  const last = lists.get(hostId)
  if (!last) return
  lists.delete(hostId)
  useArtifactsStore.setState((s) => ({ awayLists: { ...s.awayLists, [hostId]: last.list } }))
  publish()
}

function setHostFailed(hostId: string, failed: boolean): void {
  useArtifactsStore.setState((s) =>
    s.hostsFailed.includes(hostId) === failed
      ? s
      : {
          hostsFailed: failed
            ? [...s.hostsFailed, hostId]
            : s.hostsFailed.filter((id) => id !== hostId),
        },
  )
}

function forgetAway(hostId: string): void {
  if (!(hostId in useArtifactsStore.getState().awayLists)) return
  useArtifactsStore.setState((s) => {
    const awayLists = { ...s.awayLists }
    delete awayLists[hostId]
    return { awayLists }
  })
}

type ArtifactEvent = Extract<HostEvent, { type: `artifacts.${string}` }>
type ArtifactEventListener = (event: ArtifactEvent, hostId: string | null) => void

const eventListeners = new Set<ArtifactEventListener>()

/** The host recorded a newer seen version: the lists take it without being read again. */
function markSeen(hostId: string | null, id: string, version: number): void {
  const held = lists.get(hostId)
  if (!held) return
  const patch = (items: ArtifactSummary[]): ArtifactSummary[] =>
    items.some((a) => a.id === id && (a.seen ?? 0) < version)
      ? items.map((a) => (a.id === id ? { ...a, seen: version } : a))
      : items
  const next = { list: patch(held.list), deleted: patch(held.deleted), hidden: held.hidden }
  if (next.list === held.list && next.deleted === held.deleted) return
  lists.set(hostId, next)
  publish()
}

/** Each host's events about its artifacts, with the host, null for this computer. */
export function onArtifactEvent(listener: ArtifactEventListener): () => void {
  eventListeners.add(listener)
  return () => eventListeners.delete(listener)
}

export function receiveArtifactEvent(event: HostEvent, hostId: string | null): void {
  if (!event.type.startsWith('artifacts.')) return
  if (event.type === 'artifacts.seen') markSeen(hostId, event.id, event.version)
  if (event.type === 'artifacts.shelf') receiveShelfPatch(hostId, event.patch)
  if (event.type === 'artifacts.writing') receiveWriting(hostId, event.id, event.writing)
  if (event.type === 'artifacts.commentBatch') {
    const title = useArtifactsStore.getState().list?.find((a) => a.id === event.id)?.title ?? null
    notifyOffscreenCommentBatch(event.id, event.batch, title)
  }
  for (const listener of [...eventListeners]) listener(event as ArtifactEvent, hostId)
}

export function retryArtifacts(): void {
  read(null)
}

export function setArtifactsFilter(filter: string): void {
  useArtifactsStore.setState({ filter })
}

export function setArtifactsKindFilter(kindFilter: ArtifactKind | null): void {
  useArtifactsStore.setState({ kindFilter })
}

export function setArtifactsProjectFilter(projectFilter: readonly string[]): void {
  useArtifactsStore.setState({ projectFilter })
}

export function setArtifactsAgentFilter(agentFilter: readonly AgentId[]): void {
  useArtifactsStore.setState({ agentFilter })
}

export function setArtifactsStatusFilter(statusFilter: readonly ArtifactStatus[]): void {
  useArtifactsStore.setState({ statusFilter })
}

export function setArtifactsOnlyChanged(onlyChanged: boolean): void {
  useArtifactsStore.setState({ onlyChanged })
}

/** What the page is searched for and filtered by, which each of its folders starts without. */
export function clearArtifactsFilters(): void {
  useArtifactsStore.setState({
    filter: '',
    kindFilter: null,
    projectFilter: [],
    agentFilter: [],
    statusFilter: [],
    onlyChanged: false,
  })
}

/** A viewer or pane shows the artifact: the page lists it as just opened. */
export function markArtifactOpened(id: string): void {
  const { openedAt, list, deleted } = useArtifactsStore.getState()
  const known = list && deleted ? new Set([...list, ...deleted].map((a) => a.id)) : null
  const next = withOpened(openedAt, id, Date.now(), known)
  useArtifactsStore.setState({ openedAt: next })
  writeJson(OPENED_KEY, next)
}

// The host announces each change with `artifacts.changed`, which reads the lists again.

export function renameArtifact(id: string, title: string): Promise<void> {
  return host('artifacts.rename', { id, title })
}

/** To Recently deleted, which needs no confirmation since it can be undone. */
export function deleteArtifact(id: string): Promise<void> {
  return host('artifacts.delete', { id })
}

export function restoreArtifact(id: string): Promise<void> {
  return host('artifacts.undelete', { id })
}

/** From Recently deleted, for good. */
export function eraseArtifact(id: string): Promise<void> {
  return host('artifacts.delete', { id, permanently: true })
}

/** Asks main for a file or folder through its open dialog; `project` null is No project. */
export async function importArtifact(
  project: string | null,
  kind: ArtifactImportKind,
): Promise<string | null> {
  useArtifactsStore.setState({ importFailed: null })
  let result: ArtifactImportResult
  try {
    result = await window.kettu.artifacts.import(project, kind)
  } catch (error) {
    console.error('Could not import an artifact', error)
    useArtifactsStore.setState({ importFailed: 'failed' })
    return null
  }
  if (result === null) return null
  if ('failed' in result) {
    useArtifactsStore.setState({ importFailed: result.failed })
    return null
  }
  return result.id
}

export function dismissImportFailure(): void {
  useArtifactsStore.setState({ importFailed: null })
}

export function askArtifactDialog(dialog: ArtifactDialog | null): void {
  useArtifactsStore.setState({ dialog })
}

/** An earlier version written again as the newest, by the user; `baseVersion` is the latest. */
export async function restoreVersion(
  id: string,
  version: number,
  baseVersion: number,
): Promise<void> {
  await host('artifacts.restoreVersion', { id, version, baseVersion })
}

/** What the pane offers its session's composer; null takes it away. */
export function setPaneSelection(selection: PaneSelection | null): void {
  useArtifactsStore.setState({ paneSelection: selection })
}

/** 切换产出品列表页某个分组的折叠状态。 */
export function toggleArtifactsGroupFolded(groupKey: string): void {
  useArtifactsStore.setState((s) => ({
    foldedGroups: s.foldedGroups.includes(groupKey)
      ? s.foldedGroups.filter((key) => key !== groupKey)
      : [...s.foldedGroups, groupKey],
  }))
}

/** 更新产出品列表页底部「最近删除」抽屉的展开状态。 */
export function setArtifactsBinOpen(binOpen: boolean): void {
  useArtifactsStore.setState((s) => (s.binOpen === binOpen ? s : { binOpen }))
}

/** 清空产出品列表页的全部搜索、筛选、分组折叠与回收站展开状态（原地重回首页时调用）。 */
export function resetArtifactsListState(): void {
  const s = useArtifactsStore.getState()
  if (
    s.filter === '' &&
    s.kindFilter === null &&
    s.projectFilter.length === 0 &&
    s.agentFilter.length === 0 &&
    s.statusFilter.length === 0 &&
    !s.onlyChanged &&
    s.opened === null &&
    s.foldedGroups.length === 0 &&
    !s.binOpen
  ) {
    return
  }
  useArtifactsStore.setState({
    filter: '',
    kindFilter: null,
    projectFilter: [],
    agentFilter: [],
    statusFilter: [],
    onlyChanged: false,
    opened: null,
    foldedGroups: [],
    binOpen: false,
  })
}
