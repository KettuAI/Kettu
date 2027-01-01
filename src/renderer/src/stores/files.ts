import { create } from 'zustand'
import type { EditorState, Text } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { isActivelyRunning } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import {
  copyFileName,
  isDirectoryReadError,
  isOutsideProjectError,
  isRelativePathWithin,
  onlyLineCountsChanged,
  pruneClipboardPathsForRemoval,
  remapMovedRelativePath,
  retainLazyFolderReadKeys,
  shouldRefreshFilesForGitStatus,
  syncClipboardPathsForMoves,
  type FileContent,
  type FolderList,
  type ProjectPathStat,
} from '@shared/files'
import type { FileDiff } from '@shared/git'
import { mediaUrlVersion, sameMediaGrant } from '@shared/media'
import type { Platform } from '@shared/platform'
import type { TextEncoding } from '@shared/text-encoding'
import {
  classifyReplyProjectRef,
  lookupReplyPathCheck,
  type ReplyPathCheck,
} from '@shared/reply-file-link'
import { botWorkspaceHost, errorCode, errorMessage, host } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { KeepTrying, timedOut } from '@renderer/lib/keep-trying'
import { sessionFolder } from '@renderer/lib/session-folder'
import { readJson, writeJson } from '@renderer/lib/storage'
import { invalidateFilePreviewCache } from '@renderer/features/files/file-hover-cache'
import { resolveRootFileRef, rootFileTabId } from '@renderer/features/files/multi-root'
import {
  FOCUS_MEDIA_INVALIDATE_COOLDOWN_MS,
  invalidateAllMedia,
  invalidateMediaForProject,
  markProjectMediaStale,
  markSessionMediaStale,
  notifyProjectMediaListeners,
  recheckStaleMedia,
} from '@renderer/features/session/media/grants'
import {
  activeBotPageId,
  openDiffOnBotPage,
  openFileOnBotPage,
  revealFolderOnBotPage,
} from '@renderer/features/bots/bot-open-targets'
import {
  forgetFilePanel,
  hasUnsavedEdits,
  heldElsewhere,
  notePanel,
  panelProjectMap,
  panelProjects,
  panelsOf,
  pinFileAcrossPanels,
  pinUnsavedPreviewTab,
  resolvePanelProject,
} from './file-panels'
import { digestOf, listAfterError, listFromAnswer, samePaths } from './file-list-answer'
import {
  endListingPauses,
  forgetList,
  isListMarked,
  isListShown,
  listingEnded,
  listingPaused,
  listingStarted,
  markList,
  noteBusy,
  noteListShown,
  readMarkedLists,
} from './file-list-upkeep'
import { followFileReviewMoves, pruneRemovedFileReviews } from './file-reviews'
import { useGitStore } from './git'
import { hostPlatformById, useHostPlatformsStore } from './host-platforms'
import { explainFolderLink } from './folder-link'
import { isPathWithinRepo, sameRepoPath } from './project-repos'
import { forgetOutsideFiles } from './outside-files'
import { useProjectsStore } from './projects'
import { useSessionsStore } from './sessions'
import { openInSessionPanel } from './tab-windows'
import { useWebHostStore } from './web-host'
import {
  changeDocs,
  closeDoc,
  closeFileTabInView,
  docKey,
  openDoc,
  openFileTab,
  openSingleTab,
  paneProjectPath,
  panelOf,
  selectFileTab,
  shownDoc,
  shownFileTab,
  shownPanel,
  taskPanel,
  useViewStore,
  type DocTab,
  type OpenDocOptions,
} from './view'
import { allPanes, focusedPane } from '@renderer/features/split/layout'

export interface ProjectFiles {
  paths: string[]
  /** Folders with nothing in them, which no path in `paths` names. */
  folders: string[]
  /** Files git ignores, outside `ignoredFolders`; in no other list of the project. */
  ignored: string[]
  /** Folders git ignores as a whole, read with `readProjectFolder` only once opened. */
  ignoredFolders: string[]
  /** Folders truncated or omitted when the list hit FILE_LIST_LIMIT, read on demand when opened. */
  partialFolders: string[]
  /** Symlinked folders pointing outside the project root; shown as non-expandable notices. */
  externalSymlinks: string[]
  /** The same paths, for telling whether a reference in a reply names a file. */
  known: ReadonlySet<string>
  /** 项目内所有已知目录（含文件祖先目录、空目录与被忽略目录），用于区分文件夹引用与文件引用。 */
  knownFolders: ReadonlySet<string>
  /** Optional NFC -> exact disk path maps when the host returns non-NFC Unicode paths (e.g. macOS). */
  normalizedKnown?: ReadonlyMap<string, string>
  normalizedIgnored?: ReadonlyMap<string, string>
  normalizedFolders?: ReadonlyMap<string, string>
  truncated: boolean
  error: string | null
}

/** 面板内请求在文件树中展开并定位的目标文件夹。 */
export interface FolderRevealRequest {
  /** 归属的项目或工作区根路径。 */
  root: string
  /** 相对于 `root` 的目录路径（不含首尾斜杠）。 */
  path: string
  /** 递增序号，确保重复定位同一目录时也能重新触发滚动与展开。 */
  seq: number
}

/** What was read of a folder git ignores, or one in it, whose insides the list leaves unread. */
export type FolderRead =
  | { status: 'loading' }
  | ({ status: 'read' } & FolderList)
  | { status: 'failed'; error: string; outside: boolean }

/** Files and folders cut or copied in a project's tree, for pasting in the same project and host. */
export interface FileClipboard {
  /** The host owning `projectPath`: a remote host id, or null for this computer. */
  hostId: string | null
  projectPath: string
  paths: string[]
  cut: boolean
}

export interface OpenFile {
  /** Tab key / path relative to the project, encoded `root\0path` for another workspace root, or absolute for an agent file. */
  path: string
  /** Workspace root folder when the file lives in an added folder different from the panel's `projectPath`. */
  root?: string
  /** Path relative to `root` when `root` is set. */
  relativePath?: string
  /** Optional Bot session ID authorizing reads from a Bot-granted `root`. */
  sessionId?: string
  /** For a file of that folder, the session it is read through and never written. */
  agent?: { sessionId: string; agentId: AgentId }
  /** The line to show and mark, from a reference such as `src/x.ts:12`. */
  line: number | null
  /** Counts requests to show `line`, so the editor jumps once per request, not on every visit. */
  jump: number
  content: FileContent | null
  error: string | null
  /** The last read failed because the file is no longer on disk; read only with `error`. */
  missing: boolean
  /** The editor holds edits that are not saved. */
  dirty: boolean
  /** The file on disk is not the one the edits started from, and the user has not chosen yet. */
  changedOnDisk: boolean
  /** The version on disk while edits are unsaved, when it differs from theirs. */
  diskVersion: string | null
  /** What the file on disk became while edits are unsaved and conflicted. */
  diskKind: Exclude<FileContent['kind'], 'media'> | 'directory' | null
  /** The version on disk the user chose to overwrite with their edits. */
  kept: string | null
  saving: boolean
  saveError: string | null
  /** Counts dropped edits, so the editor starts over from the file. */
  resets: number
}

/** A file's change, in the working tree or at a commit, which a diff tab shows. */
export interface DiffTarget {
  /** Relative to the repository root, as git names it. */
  path: string
  oldPath: string | null
  /** The commit, or null for the working tree against HEAD. */
  ref: string | null
  /** When true with a non-null `ref`, compares that commit against the working tree. */
  toWorkingTree?: boolean
  /** Optional base commit when comparing two refs, such as a pull request's merge-base to head. */
  baseRef?: string | null
  /** Pull/merge request URL when this diff belongs to a PR's changed files list. */
  prUrl?: string
  /** Target branch name of the PR/MR shown on the left side of split diffs. */
  prBase?: string
  /** Source branch name of the PR/MR shown on the right side of split diffs. */
  prHead?: string
  /** The same file as the Files pane names it, or null when it lies outside the project. */
  projectFile: string | null
  /** Repository root when viewing a diff from a sub-repository or added repository folder. */
  repoPath?: string
}

/** What a diff tab has read of its change. */
export interface DiffView {
  result: FileDiff | null
  error: string | null
}

/** The file tab that asks "Save changes?" before it closes, in the panel it closes in. */
export interface PendingClose {
  projectPath: string
  panel: string
  path: string
}

/** A file tab that `closeFileTabsBatch` could not close cleanly. */
export interface BatchCloseBlockedTab {
  path: string
  reason: 'conflict' | 'save-failed'
  error: string | null
}

/** Outcome of closing a batch of file tabs in a panel. */
export interface BatchCloseResult {
  closed: string[]
  blocked: BatchCloseBlockedTab[]
  focused: string | null
  prompted: string | null
}

interface FilesStore {
  byProject: Record<string, ProjectFiles>
  /** By project, the files its sessions' file tabs show, with what was read of each. */
  open: Record<string, OpenFile[]>
  /** Markdown files show their source instead of the rendered preview, for every file. */
  markdownSource: boolean
  /** SVG files show their source instead of the picture, for every file. */
  svgSource: boolean
  /** The tab that asks first because it has unsaved edits. */
  pending: PendingClose | null
  /** Additional dirty tabs queued behind `pending` during a batch close. */
  pendingQueue: PendingClose[]
  /** By `diffKey`, what the diff tabs of a project's sessions have read. */
  diffs: Record<string, DiffView>
  /** Monotonic per-project refresh counter bumped by `refreshFiles` for inline diff viewers. */
  refreshTick: Record<string, number>
  /** By `agentFolderKey`, the folder a session's agent keeps its own files in, null for none. */
  agentFolders: Record<string, string | null>
  clipboard: FileClipboard | null
  /** By project, then by folder, what was read on demand of ignored or partial folders opened in its trees. */
  folderReads: Record<string, Record<string, FolderRead>>
  /**
   * By project, then by normalized project-relative path, on-demand disk verification results
   * for reply Markdown links that missed the cached file index.
   */
  linkChecks: Record<string, Record<string, ReplyPathCheck>>
  /** 按侧边栏面板记录的最近一次目录定位请求，供文件面板挂载或更新后消费。 */
  revealedFolder: Record<string, FolderRevealRequest>
  /** The tree leaves out what git ignores, on this device. */
  hideIgnored: boolean
}

const HIDE_IGNORED_KEY = 'files-hide-ignored'

export const useFilesStore = create<FilesStore>()(() => ({
  byProject: {},
  open: {},
  markdownSource: false,
  svgSource: false,
  pending: null,
  pendingQueue: [],
  diffs: {},
  refreshTick: {},
  agentFolders: {},
  clipboard: null,
  folderReads: {},
  linkChecks: {},
  revealedFolder: {},
  hideIgnored: readJson<unknown>(HIDE_IGNORED_KEY, false) === true,
}))

export function setHideIgnored(hide: boolean): void {
  useFilesStore.setState({ hideIgnored: hide })
  writeJson(HIDE_IGNORED_KEY, hide)
}

/** Clears the file clipboard when it belongs to `hostId`, as when that host is forgotten. */
export function clearHostFileClipboard(hostId: string | null): void {
  const clipboard = useFilesStore.getState().clipboard
  if (clipboard && clipboard.hostId === hostId) {
    useFilesStore.setState({ clipboard: null })
  }
}

const isWebClient = (): boolean =>
  typeof window !== 'undefined' &&
  (window as { kettu?: { client?: string } }).kettu?.client === 'web'
const MAX_CACHED_PROJECTS_DESKTOP = 16
const MAX_CACHED_PROJECTS_WEB = 8
const MAX_AGENT_FOLDERS = 100

/** A session's agent folder is asked for again when the session moves to another agent. */
export const agentFolderKey = (sessionId: string, agentId: AgentId): string =>
  `${sessionId}\0${agentId}`

const askedFolders = new Set<string>()

/** Asks the session's host once for its agent's own folder, which `agentFolders` then holds. */
export function ensureAgentFolder(sessionId: string, agentId: AgentId): void {
  const key = agentFolderKey(sessionId, agentId)
  if (askedFolders.has(key)) return
  askedFolders.add(key)
  host('files.agentFolder', { sessionId }).then(
    (folder) =>
      useFilesStore.setState((s) => {
        const agentFolders = { ...s.agentFolders }
        if (key in agentFolders) delete agentFolders[key]
        agentFolders[key] = folder
        const keys = Object.keys(agentFolders)
        for (let i = 0; keys.length - i > MAX_AGENT_FOLDERS; i++) {
          const oldest = keys[i]!
          if (oldest === key) continue
          delete agentFolders[oldest]
          askedFolders.delete(oldest)
        }
        return { agentFolders }
      }),
    // Asked again by the next reply that names a file outside the project.
    () => askedFolders.delete(key),
  )
}

/**
 * Each open file's editor state, which the editor keeps current, so edits and their undo history
 * outlive the editor while the pane is hidden or another tab shows. `base` is the text on disk at
 * `version`.
 */
export interface Buffer {
  path: string
  version: string
  /** The encoding `base` was read in, since choosing another changes the text but not the file. */
  encoding?: TextEncoding | null
  base: Text
  state: EditorState
  /** Serializes `state` back to disk text, preserving per-line breaks when tracked. */
  serialize?: (state: EditorState) => string
  /** Whether `state` differs from the saved snapshot at `base`. */
  isDirty?: (state: EditorState, base: Text) => boolean
  /** Records the saved line-ending baseline matching `state` after a write or reload. */
  markSaved?: (state: EditorState) => void
  /** Where the editor was scrolled to when it last left the file. */
  scroll: ReturnType<EditorView['scrollSnapshot']> | null
  /** The last jump request the editor acted on. */
  jumped: number
}

const buffers = new Map<string, Buffer>()

const bufferKey = (projectPath: string, path: string): string => `${projectPath}\0${path}`

interface InFlightSave {
  path: string
  promise: Promise<boolean>
}

interface InFlightCopySave {
  path: string
}

let nextFileReadGen = 0
const fileReadGens = new Map<string, number>()
const pendingMediaRenew = new Set<string>()
const inFlightSaves = new Map<string, InFlightSave>()
const inFlightCopySaves = new Map<string, InFlightCopySave>()

let nextDiffReadGen = 0
const diffReadGens = new Map<string, number>()

function bumpFileReadGen(projectPath: string, path: string): number {
  const gen = ++nextFileReadGen
  fileReadGens.set(bufferKey(projectPath, path), gen)
  return gen
}

function isCurrentFileReadGen(projectPath: string, path: string, gen: number): boolean {
  return fileReadGens.get(bufferKey(projectPath, path)) === gen
}

function clearFileReadGen(projectPath: string, path: string): void {
  const key = bufferKey(projectPath, path)
  fileReadGens.delete(key)
  pendingMediaRenew.delete(key)
  inFlightSaves.delete(key)
  inFlightCopySaves.delete(key)
}

export const getBuffer = (projectPath: string, path: string): Buffer | undefined =>
  buffers.get(bufferKey(projectPath, path))

export function putBuffer(projectPath: string, buffer: Buffer): void {
  buffers.set(bufferKey(projectPath, buffer.path), buffer)
}

function dropBuffer(projectPath: string, path: string): void {
  buffers.delete(bufferKey(projectPath, path))
}

interface Listing {
  done: Promise<void>
  /** Nobody waits for it, so one that somebody waits for takes its place. */
  background: boolean
}

const inFlight = new Map<string, Listing>()

/** Projects to list again after the call in flight, with whether that is in the background. */
const queuedReloads = new Map<string, boolean>()

/** By project, how many views watch it: the Files pane, a shown file and an open `@` list. */
const watchers = new Map<string, number>()

/** By project, how many mounted session views render replies referencing its files. */
const activeSessions = new Map<string, number>()

const isTrackedRoot = (projectPath: string): boolean =>
  watchers.has(projectPath) || activeSessions.has(projectPath)

readMarkedLists({
  used: isTrackedRoot,
  read: (projectPath) => loadFiles(projectPath, { background: true }),
})

/**
 * Lists the project's files; one request at a time per project. Pass `{ queue: true }` when a
 * disk change or mutation occurred so a concurrent in-flight scan is followed by one fresh pass,
 * and `{ background: true }` when nobody waits for the list.
 */
export function loadFiles(
  projectPath: string,
  { queue = false, background = false }: { queue?: boolean; background?: boolean } = {},
): Promise<void> {
  if (background && listingPaused(projectPath)) {
    markList(projectPath)
    return Promise.resolve()
  }
  const running = inFlight.get(projectPath)
  if (running && (background || !running.background)) {
    if (!queue) return running.done
    queuedReloads.set(projectPath, background && queuedReloads.get(projectPath) !== false)
    return running.done.then(() => inFlight.get(projectPath)?.done)
  }
  listingStarted(projectPath)
  queuedReloads.delete(projectPath)
  const held = useFilesStore.getState().byProject[projectPath]
  const known = digestOf(held)
  const listing: Listing = { background, done: Promise.resolve() }
  const replaced = (): boolean => inFlight.get(projectPath) !== listing
  listing.done = host('files.list', {
    projectPath,
    ...(known && { known }),
    ...(background && { background }),
  })
    .then((answer) => {
      // An unchanged list keeps its arrays, so nothing that indexes them works again.
      if (answer.unchanged && held) return held
      return listFromAnswer(answer, useFilesStore.getState().byProject[projectPath])
    })
    .catch((error: unknown) =>
      listAfterError(useFilesStore.getState().byProject[projectPath], errorMessage(error)),
    )
    .then((files) => {
      if (replaced()) return undefined
      listingEnded(projectPath, files.error !== null)
      const prev = useFilesStore.getState().byProject[projectPath]
      if (prev !== files) {
        const limit = isWebClient() ? MAX_CACHED_PROJECTS_WEB : MAX_CACHED_PROJECTS_DESKTOP
        useFilesStore.setState((s) => {
          const byProject = { ...s.byProject }
          if (projectPath in byProject) delete byProject[projectPath]
          byProject[projectPath] = files
          let folderReads = s.folderReads
          let linkChecks = files.error
            ? s.linkChecks
            : pruneProjectLinkChecks(s.linkChecks, projectPath, files, prev !== undefined)
          const keys = Object.keys(byProject)
          for (let i = 0; keys.length - i > limit; i++) {
            const oldest = keys[i]!
            if (
              oldest === projectPath ||
              isTrackedRoot(oldest) ||
              (s.open[oldest]?.length ?? 0) > 0
            ) {
              continue
            }
            delete byProject[oldest]
            forgetList(oldest)
            clearFolderReadTracking(oldest)
            clearPendingLinkCheck(oldest)
            lastLinkCheckAt.delete(oldest)
            clearLinkProbeTracking(oldest)
            if (oldest in folderReads) {
              if (folderReads === s.folderReads) folderReads = { ...s.folderReads }
              delete folderReads[oldest]
            }
            if (oldest in linkChecks) {
              if (linkChecks === s.linkChecks) linkChecks = { ...s.linkChecks }
              delete linkChecks[oldest]
            }
          }
          return { byProject, folderReads, linkChecks }
        })
      } else if (!files.error) {
        useFilesStore.setState((s) => {
          const linkChecks = pruneProjectLinkChecks(s.linkChecks, projectPath, files, false)
          return linkChecks === s.linkChecks ? s : { linkChecks }
        })
      }
      return files.error
        ? undefined
        : readFoldersAgain(projectPath, files.ignoredFolders, files.partialFolders)
    })
    .finally(() => {
      if (replaced()) return
      inFlight.delete(projectPath)
      const again = queuedReloads.get(projectPath)
      queuedReloads.delete(projectPath)
      if (again !== undefined) void loadFiles(projectPath, { background: again })
    })
  inFlight.set(projectPath, listing)
  return listing.done
}

const readingFolders = new Map<string, Promise<FolderRead>>()
let nextFolderReadSeq = 0
const folderReadSeqs = new Map<string, number>()

function bumpFolderReadSeq(projectPath: string, folder: string): number {
  const seq = ++nextFolderReadSeq
  folderReadSeqs.set(`${projectPath}\0${folder}`, seq)
  return seq
}

function clearFolderReadTracking(projectPath: string): void {
  const prefix = `${projectPath}\0`
  for (const key of folderReadSeqs.keys()) {
    if (key.startsWith(prefix)) folderReadSeqs.delete(key)
  }
  clearTimeout(timers.get(projectPath)?.id)
  timers.delete(projectPath)
}

const sameRead = (read: FolderRead | undefined, list: FolderList): boolean =>
  read?.status === 'read' &&
  read.truncated === list.truncated &&
  samePaths(read.files, list.files) &&
  samePaths(read.folders, list.folders) &&
  samePaths(read.externalSymlinks ?? [], list.externalSymlinks ?? [])

const sameFolderRead = (a: FolderRead | undefined, b: FolderRead): boolean => {
  if (a === b) return true
  if (!a || a.status !== b.status) return false
  if (a.status === 'loading') return true
  if (a.status === 'failed' && b.status === 'failed') return a.error === b.error
  if (a.status === 'read' && b.status === 'read') return sameRead(a, b)
  return false
}

function setFolderRead(projectPath: string, folder: string, read: FolderRead | null): void {
  useFilesStore.setState((s) => {
    const current = s.folderReads[projectPath]
    if (read === null) {
      if (!current || !(folder in current)) return s
      const reads = { ...current }
      delete reads[folder]
      return { folderReads: { ...s.folderReads, [projectPath]: reads } }
    }
    if (sameFolderRead(current?.[folder], read)) return s
    const reads = { ...current, [folder]: read }
    return { folderReads: { ...s.folderReads, [projectPath]: reads } }
  })
}

/**
 * Reads the files and folders directly in `folder`, inside an ignored or truncated folder that
 * `files.list` leaves unread or partial; one request at a time per folder.
 */
export function readProjectFolder(projectPath: string, folder: string): Promise<FolderRead> {
  const key = `${projectPath}\0${folder}`
  const running = readingFolders.get(key)
  if (running) return running
  const seq = bumpFolderReadSeq(projectPath, folder)
  setFolderRead(projectPath, folder, { status: 'loading' })
  const request = host('files.listFolder', { projectPath, path: folder })
    .then(
      (list): FolderRead => ({ status: 'read', ...list }),
      (error: unknown): FolderRead => ({
        status: 'failed',
        error: errorMessage(error),
        outside: isOutsideProjectError(error),
      }),
    )
    .then((read) => {
      if (folderReadSeqs.get(key) === seq) setFolderRead(projectPath, folder, read)
      return read
    })
    .finally(() => readingFolders.delete(key))
  readingFolders.set(key, request)
  return request
}

export const readIgnoredFolder = readProjectFolder

/**
 * Reads again the folders read before that are still in an ignored or partial folder of the new
 * list, and forgets the others, which the list itself now names completely or which are gone.
 * What cannot be read again for another reason keeps what it showed.
 */
async function readFoldersAgain(
  projectPath: string,
  ignoredFolders: string[],
  partialFolders: string[],
): Promise<void> {
  const reads = useFilesStore.getState().folderReads[projectPath]
  if (!reads) return
  const initialRetained = retainLazyFolderReadKeys(
    Object.keys(reads),
    ignoredFolders,
    partialFolders,
  )
  const again = initialRetained.filter((folder) => reads[folder]?.status === 'read')
  const startedSeq = new Map(
    again.map((folder) => [folder, folderReadSeqs.get(`${projectPath}\0${folder}`) ?? 0]),
  )
  const results = await Promise.all(
    again.map((folder) =>
      host('files.listFolder', { projectPath, path: folder }).then(
        (list) => ({ folder, list, gone: false }),
        (error: unknown) => ({ folder, list: null, gone: errorCode(error) === 'not_found' }),
      ),
    ),
  )
  // All at once, so a folder and the folders gone from it change together. Re-evaluate retained
  // keys against the latest store state so folders opened concurrently during this refresh are
  // never dropped or overwritten with stale results.
  useFilesStore.setState((s) => {
    const before = s.folderReads[projectPath]
    if (!before) return s
    const latestProject = s.byProject[projectPath]
    const activeIgnored =
      latestProject && !latestProject.error ? latestProject.ignoredFolders : ignoredFolders
    const activePartial =
      latestProject && !latestProject.error ? latestProject.partialFolders : partialFolders
    const retained = new Set(
      retainLazyFolderReadKeys(Object.keys(before), activeIgnored, activePartial),
    )
    const next: Record<string, FolderRead> = {}
    for (const [folder, read] of Object.entries(before)) {
      if (retained.has(folder)) next[folder] = read
    }
    for (const { folder, list, gone } of results) {
      if (!retained.has(folder)) continue
      const key = `${projectPath}\0${folder}`
      if (
        readingFolders.has(key) ||
        (folderReadSeqs.get(key) ?? 0) !== (startedSeq.get(folder) ?? 0)
      ) {
        continue
      }
      if (list && !sameRead(next[folder], list)) next[folder] = { status: 'read', ...list }
      else if (gone) delete next[folder]
    }
    const same =
      Object.keys(next).length === Object.keys(before).length &&
      Object.entries(next).every(([folder, read]) => before[folder] === read)
    return same ? s : { folderReads: { ...s.folderReads, [projectPath]: next } }
  })
}

/** Lists the project's files unless they are already known without an error. */
export function ensureFiles(projectPath: string): void {
  const current = useFilesStore.getState().byProject[projectPath]
  if (!current || current.error !== null) {
    void loadFiles(projectPath, { background: current !== undefined })
  }
}

/** Lists the project's files unless they are known, healthy, and nothing changed on disk since. */
export function ensureFreshFiles(projectPath: string): void {
  const current = useFilesStore.getState().byProject[projectPath]
  // A refresh about to start reads the list too, as at the end of a turn.
  if (current && timers.get(projectPath)?.lists) return
  const queue = isListMarked(projectPath)
  if (!current || current.error !== null || queue) {
    void loadFiles(projectPath, { queue, background: current !== undefined })
  }
}

/**
 * Keeps the project's cached file index up to date with `files.changed`, git updates, and window
 * focus while a session view is mounted, without starting a host filesystem watcher.
 */
export function keepFilesFresh(
  projectPath: string,
  options?: { deferInitial?: boolean },
): () => void {
  const count = activeSessions.get(projectPath) ?? 0
  activeSessions.set(projectPath, count + 1)
  if (!options?.deferInitial) {
    const current = useFilesStore.getState().byProject[projectPath]
    if (!current || current.error !== null) void loadFiles(projectPath)
    else if (isListMarked(projectPath)) refreshFiles(projectPath)
  }
  return () => {
    const next = (activeSessions.get(projectPath) ?? 1) - 1
    if (next > 0) activeSessions.set(projectPath, next)
    else activeSessions.delete(projectPath)
  }
}

const LINK_CHECK_COOLDOWN_MS = 1_500
const MAX_LINK_CHECKS_PER_PROJECT = 256
const ERROR_RETRY_KEY = '\0error'
const checkedLinkMisses = new WeakMap<ProjectFiles, Set<string>>()
const lastLinkCheckAt = new Map<string, number>()
const pendingLinkChecks = new Map<string, Set<string>>()
const linkCheckTimers = new Map<string, ReturnType<typeof setTimeout>>()
const inFlightLinkProbes = new Map<string, Promise<void>>()
const inFlightListFolderProbes = new Map<string, Promise<FolderList>>()
const linkCheckGens = new Map<string, number>()
const unsupportedStatHosts = new Set<string | null>()

function clearPendingLinkCheck(projectPath: string): void {
  const timer = linkCheckTimers.get(projectPath)
  if (timer !== undefined) {
    clearTimeout(timer)
    linkCheckTimers.delete(projectPath)
  }
  pendingLinkChecks.delete(projectPath)
}

function clearLinkProbeTracking(projectPath: string): void {
  linkCheckGens.delete(projectPath)
  for (const key of inFlightLinkProbes.keys()) {
    if (key.startsWith(`${projectPath}\0`)) inFlightLinkProbes.delete(key)
  }
  for (const key of inFlightListFolderProbes.keys()) {
    if (key.startsWith(`${projectPath}\0`)) inFlightListFolderProbes.delete(key)
  }
}

function bumpLinkCheckGen(projectPath: string): number {
  const next = (linkCheckGens.get(projectPath) ?? 0) + 1
  linkCheckGens.set(projectPath, next)
  for (const key of inFlightLinkProbes.keys()) {
    if (key.startsWith(`${projectPath}\0`)) inFlightLinkProbes.delete(key)
  }
  for (const key of inFlightListFolderProbes.keys()) {
    if (key.startsWith(`${projectPath}\0`)) inFlightListFolderProbes.delete(key)
  }
  return next
}

function sameLinkCheck(a: ReplyPathCheck | undefined, b: ReplyPathCheck): boolean {
  if (!a || a.status !== b.status) return false
  if (a.status !== 'exists' || b.status !== 'exists') return true
  return a.kind === b.kind && a.path === b.path
}

function setLinkCheck(
  projectPath: string,
  relativePath: string,
  check: ReplyPathCheck | null,
): void {
  useFilesStore.setState((s) => {
    const current = s.linkChecks[projectPath]
    if (check === null) {
      if (!current || !(relativePath in current)) return s
      const nextProject = { ...current }
      delete nextProject[relativePath]
      const nextAll = { ...s.linkChecks }
      if (Object.keys(nextProject).length === 0) delete nextAll[projectPath]
      else nextAll[projectPath] = nextProject
      return { linkChecks: nextAll }
    }
    if (sameLinkCheck(current?.[relativePath], check)) return s
    const nextProject = { ...current }
    if (relativePath in nextProject) delete nextProject[relativePath]
    nextProject[relativePath] = check
    const keys = Object.keys(nextProject)
    for (let i = 0; keys.length - i > MAX_LINK_CHECKS_PER_PROJECT; i++) {
      const oldest = keys[i]!
      if (oldest === relativePath) continue
      delete nextProject[oldest]
    }
    return { linkChecks: { ...s.linkChecks, [projectPath]: nextProject } }
  })
}

function isIndexedInFiles(files: ProjectFiles, path: string): boolean {
  return files.known.has(path) || files.knownFolders.has(path) || files.ignored.includes(path)
}

function pruneProjectLinkChecks(
  all: Record<string, Record<string, ReplyPathCheck>>,
  projectPath: string,
  files: ProjectFiles,
  clearMissing: boolean,
): Record<string, Record<string, ReplyPathCheck>> {
  const current = all[projectPath]
  if (!current) return all
  let changed = false
  const nextProject: Record<string, ReplyPathCheck> = {}
  for (const [path, check] of Object.entries(current)) {
    const covered =
      isIndexedInFiles(files, path) ||
      (check.status === 'exists' && check.path !== path && isIndexedInFiles(files, check.path))
    if (covered || check.status === 'failed' || (clearMissing && check.status === 'missing')) {
      changed = true
      continue
    }
    nextProject[path] = check
  }
  if (!changed) return all
  const nextAll = { ...all }
  if (Object.keys(nextProject).length === 0) delete nextAll[projectPath]
  else nextAll[projectPath] = nextProject
  return nextAll
}

function isProjectPathStat(value: unknown): value is ProjectPathStat {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { kind?: unknown; path?: unknown }
  return (
    (candidate.kind === 'file' || candidate.kind === 'folder') &&
    typeof candidate.path === 'string' &&
    candidate.path.length > 0
  )
}

function parentFolderOfPath(relativePath: string): string {
  const slash = relativePath.lastIndexOf('/')
  return slash < 0 ? '' : relativePath.slice(0, slash)
}

async function recheckExistingLinks(
  projectPath: string,
  paths: readonly string[],
  gen: number,
): Promise<void> {
  const hostId = hostOfPath(projectPath)
  if (unsupportedStatHosts.has(hostId)) return
  for (const relativePath of paths) {
    if ((linkCheckGens.get(projectPath) ?? 0) !== gen) return
    const files = useFilesStore.getState().byProject[projectPath]
    if (files && !files.error && isIndexedInFiles(files, relativePath)) continue
    try {
      const result = await host('files.stat', { projectPath, path: relativePath })
      if ((linkCheckGens.get(projectPath) ?? 0) !== gen) return
      if (isProjectPathStat(result)) {
        setLinkCheck(projectPath, relativePath, {
          status: 'exists',
          kind: result.kind,
          path: result.path,
        })
      } else if (result === null) {
        setLinkCheck(projectPath, relativePath, { status: 'missing' })
      }
    } catch (error) {
      if ((linkCheckGens.get(projectPath) ?? 0) !== gen) return
      const code = errorCode(error)
      if (code === 'invalid_params') {
        setLinkCheck(projectPath, relativePath, { status: 'missing' })
      } else if (code === 'unknown_method') {
        unsupportedStatHosts.add(hostId)
        return
      }
    }
  }
}

function invalidateLinkChecks(
  projectPath: string,
  options: { keepExisting?: boolean; recheckExisting?: boolean } = {},
): void {
  const gen = bumpLinkCheckGen(projectPath)
  const current = useFilesStore.getState().linkChecks[projectPath]
  if (!current) return
  const keepExisting = options.keepExisting === true
  const existingToRecheck: string[] = []
  let changed = false
  const nextProject: Record<string, ReplyPathCheck> = {}
  for (const [path, check] of Object.entries(current)) {
    if (keepExisting && check.status === 'exists') {
      nextProject[path] = check
      if (options.recheckExisting) existingToRecheck.push(path)
    } else {
      changed = true
    }
  }
  if (changed) {
    useFilesStore.setState((s) => {
      const latest = s.linkChecks[projectPath]
      if (latest !== current) return s
      const nextAll = { ...s.linkChecks }
      if (Object.keys(nextProject).length === 0) delete nextAll[projectPath]
      else nextAll[projectPath] = nextProject
      return { linkChecks: nextAll }
    })
  }
  if (existingToRecheck.length > 0) {
    void recheckExistingLinks(projectPath, existingToRecheck, gen)
  }
}

function scheduleLinkListRefresh(projectPath: string, relativePath: string): void {
  const current = useFilesStore.getState().byProject[projectPath]
  if (!current) {
    void loadFiles(projectPath, { queue: true })
    return
  }
  const missKey = current.error !== null ? ERROR_RETRY_KEY : relativePath
  let misses = checkedLinkMisses.get(current)
  if (misses?.has(missKey)) return
  const now = Date.now()
  const elapsed = now - (lastLinkCheckAt.get(projectPath) ?? 0)
  if (!isListMarked(projectPath) && elapsed < LINK_CHECK_COOLDOWN_MS) {
    let pending = pendingLinkChecks.get(projectPath)
    if (!pending) {
      pending = new Set()
      pendingLinkChecks.set(projectPath, pending)
    }
    pending.add(relativePath)
    if (!linkCheckTimers.has(projectPath)) {
      linkCheckTimers.set(
        projectPath,
        setTimeout(
          () => {
            linkCheckTimers.delete(projectPath)
            const queued = pendingLinkChecks.get(projectPath)
            pendingLinkChecks.delete(projectPath)
            if (!queued || queued.size === 0) return
            const latest = useFilesStore.getState().byProject[projectPath]
            if (!latest) {
              void loadFiles(projectPath, { queue: true })
              return
            }
            const latestMisses = checkedLinkMisses.get(latest)
            if (latest.error !== null && latestMisses?.has(ERROR_RETRY_KEY)) return
            let needsRefresh = false
            for (const path of queued) {
              if (latestMisses?.has(path)) continue
              if (latest.error === null && isIndexedInFiles(latest, path)) {
                continue
              }
              needsRefresh = true
              break
            }
            if (!needsRefresh) return
            const recorded = latestMisses ?? new Set<string>()
            if (!latestMisses) checkedLinkMisses.set(latest, recorded)
            if (latest.error !== null) recorded.add(ERROR_RETRY_KEY)
            else for (const path of queued) recorded.add(path)
            lastLinkCheckAt.set(projectPath, Date.now())
            void loadFiles(projectPath, { queue: true, background: true })
          },
          Math.max(0, LINK_CHECK_COOLDOWN_MS - elapsed),
        ),
      )
    }
    return
  }
  if (!misses) {
    misses = new Set()
    checkedLinkMisses.set(current, misses)
  }
  misses.add(missKey)
  const queued = pendingLinkChecks.get(projectPath)
  if (queued) {
    if (current.error === null) {
      for (const path of queued) misses.add(path)
    }
    clearPendingLinkCheck(projectPath)
  }
  lastLinkCheckAt.set(projectPath, now)
  void loadFiles(projectPath, { queue: true, background: true })
}

async function probeViaListFolder(
  projectPath: string,
  relativePath: string,
  gen: number,
  platform?: Platform,
): Promise<boolean> {
  const parent = parentFolderOfPath(relativePath)
  if (!parent) return false
  const folderKey = `${projectPath}\0${gen}\0${parent}`
  let request = inFlightListFolderProbes.get(folderKey)
  if (!request) {
    request = host('files.listFolder', { projectPath, path: parent }).finally(() => {
      if (inFlightListFolderProbes.get(folderKey) === request) {
        inFlightListFolderProbes.delete(folderKey)
      }
    })
    inFlightListFolderProbes.set(folderKey, request)
  }
  try {
    const list = await request
    if ((linkCheckGens.get(projectPath) ?? 0) !== gen) return true
    if (!list || !Array.isArray(list.files) || !Array.isArray(list.folders)) return false
    const matched = classifyReplyProjectRef(
      {
        path: relativePath,
        line: null,
        absolute: false,
        explicitRelative: false,
        trailingSlash: false,
      },
      undefined,
      { [parent]: { status: 'read', files: list.files, folders: list.folders } },
      true,
      false,
      platform,
    )
    if (matched) {
      setLinkCheck(projectPath, relativePath, {
        status: 'exists',
        kind: matched.kind,
        path: matched.path,
      })
      scheduleLinkListRefresh(projectPath, relativePath)
      return true
    }
    if (!list.truncated) {
      setLinkCheck(projectPath, relativePath, { status: 'missing' })
      if (!useFilesStore.getState().byProject[projectPath]) ensureFiles(projectPath)
      return true
    }
    return false
  } catch (error) {
    if ((linkCheckGens.get(projectPath) ?? 0) !== gen) return true
    const code = errorCode(error)
    if (code === 'not_found' || code === 'invalid_params') {
      setLinkCheck(projectPath, relativePath, { status: 'missing' })
      if (!useFilesStore.getState().byProject[projectPath]) ensureFiles(projectPath)
      return true
    }
    return false
  }
}

async function probeLinkTarget(
  projectPath: string,
  relativePath: string,
  platform?: Platform,
): Promise<void> {
  const hostId = hostOfPath(projectPath)
  const probeKey = `${projectPath}\0${relativePath}`
  const gen = linkCheckGens.get(projectPath) ?? 0
  setLinkCheck(projectPath, relativePath, { status: 'checking' })
  const run = (async () => {
    if (unsupportedStatHosts.has(hostId)) {
      const resolved = await probeViaListFolder(projectPath, relativePath, gen, platform)
      if (!resolved && (linkCheckGens.get(projectPath) ?? 0) === gen) {
        setLinkCheck(projectPath, relativePath, { status: 'failed' })
        scheduleLinkListRefresh(projectPath, relativePath)
      }
      return
    }
    try {
      const result = await host('files.stat', { projectPath, path: relativePath })
      if ((linkCheckGens.get(projectPath) ?? 0) !== gen) return
      if (isProjectPathStat(result)) {
        setLinkCheck(projectPath, relativePath, {
          status: 'exists',
          kind: result.kind,
          path: result.path,
        })
        scheduleLinkListRefresh(projectPath, relativePath)
        return
      }
      if (result === null) {
        setLinkCheck(projectPath, relativePath, { status: 'missing' })
        if (!useFilesStore.getState().byProject[projectPath]) ensureFiles(projectPath)
        return
      }
      setLinkCheck(projectPath, relativePath, { status: 'failed' })
      scheduleLinkListRefresh(projectPath, relativePath)
    } catch (error) {
      if ((linkCheckGens.get(projectPath) ?? 0) !== gen) return
      const code = errorCode(error)
      if (code === 'invalid_params') {
        setLinkCheck(projectPath, relativePath, { status: 'missing' })
        if (!useFilesStore.getState().byProject[projectPath]) ensureFiles(projectPath)
        return
      }
      if (code === 'unknown_method') {
        unsupportedStatHosts.add(hostId)
        const resolved = await probeViaListFolder(projectPath, relativePath, gen, platform)
        if (!resolved && (linkCheckGens.get(projectPath) ?? 0) === gen) {
          setLinkCheck(projectPath, relativePath, { status: 'failed' })
          scheduleLinkListRefresh(projectPath, relativePath)
        }
        return
      }
      setLinkCheck(projectPath, relativePath, { status: 'failed' })
      scheduleLinkListRefresh(projectPath, relativePath)
    }
  })().finally(() => {
    if (inFlightLinkProbes.get(probeKey) === run) {
      inFlightLinkProbes.delete(probeKey)
    }
  })
  inFlightLinkProbes.set(probeKey, run)
  return run
}

/**
 * Verifies an unresolved local Markdown link target on demand within the project root (falling
 * back to parent folder listing on older remote hosts and bounded index refreshes) so newly
 * created or unindexed project files become clickable without misclassifying missing paths.
 */
export function ensureLinkChecked(
  projectPath: string,
  relativePath: string,
  platform?: Platform,
): void {
  if (!projectPath || !relativePath) return
  const probeKey = `${projectPath}\0${relativePath}`
  const existing = lookupReplyPathCheck(
    useFilesStore.getState().linkChecks[projectPath],
    relativePath,
    platform,
  )
  if (!existing && !inFlightLinkProbes.has(probeKey)) {
    void probeLinkTarget(projectPath, relativePath, platform)
    return
  }
  if (existing?.status === 'failed') {
    scheduleLinkListRefresh(projectPath, relativePath)
  }
}

// A view that goes and comes back at once, as on switching sessions, keeps the host's watch, and
// an unwatch never overtakes the watch after it.
const UNWATCH_DELAY_MS = 1000
const unwatching = new Map<string, ReturnType<typeof setTimeout>>()

const hostWatches = new KeepTrying()

function watchOnHost(projectPath: string): void {
  // A host from before `files.watch` refreshes on focus and git status alone.
  void hostWatches.start(projectPath, () => host('files.watch', { projectPath }), {
    again: timedOut,
  })
}

/**
 * Keeps the project's list current while a view shows it: read now if it is unknown, stale, or
 * resuming after the host watch was not active, then again after each change on disk. Returns the
 * call that stops watching.
 */
export function watchFiles(projectPath: string): () => void {
  const count = watchers.get(projectPath) ?? 0
  watchers.set(projectPath, count + 1)
  let startedHostWatch = false
  if (count === 0) {
    const pending = unwatching.get(projectPath)
    if (pending === undefined) {
      watchOnHost(projectPath)
      startedHostWatch = true
    } else {
      clearTimeout(pending)
    }
    unwatching.delete(projectPath)
  }
  const current = useFilesStore.getState().byProject[projectPath]
  if (!current || current.error !== null) void loadFiles(projectPath)
  else if (startedHostWatch || isListMarked(projectPath)) refreshFiles(projectPath)
  return () => {
    const count = (watchers.get(projectPath) ?? 1) - 1
    if (count > 0) {
      watchers.set(projectPath, count)
      return
    }
    watchers.delete(projectPath)
    unwatching.set(
      projectPath,
      setTimeout(() => {
        unwatching.delete(projectPath)
        hostWatches.stop(projectPath)
        void host('files.unwatch', { projectPath }).catch(() => {})
      }, UNWATCH_DELAY_MS),
    )
  }
}

/** Notes that a view shows the project's list, so one that waits to be read again is read now. */
export function showFileList(projectPath: string): () => void {
  const stop = noteListShown(projectPath)
  // Once the other effects of this render ran, as watching it may have read it.
  queueMicrotask(() => {
    if (isListShown(projectPath) && isListMarked(projectPath)) {
      void loadFiles(projectPath, { queue: true })
    }
  })
  return stop
}

/** Tries folders that could not be listed again without the pause, as when others joined them. */
export function retryFileLists(projectPaths: readonly string[]): void {
  endListingPauses((projectPath) => projectPaths.includes(projectPath))
}

/**
 * Watches again after a host restarts, or a new connection to another host opens: this computer's
 * projects for null, that host's for its id. Also refreshes each watched root for changes missed
 * while disconnected.
 */
export function rewatchFiles(hostId: string | null = null): void {
  unsupportedStatHosts.delete(hostId)
  endListingPauses((projectPath) => hostOfPath(projectPath) === hostId)
  forgetOutsideFiles(hostId)
  invalidateAllMedia()
  invalidateFilePreviewCache()
  const refreshed = new Set<string>()
  for (const projectPath of watchers.keys()) {
    if (hostOfPath(projectPath) === hostId) {
      watchOnHost(projectPath)
      refreshFiles(projectPath, 'background')
      if (!useFilesStore.getState().byProject[projectPath] && !inFlight.has(projectPath)) {
        void loadFiles(projectPath)
      }
      refreshed.add(projectPath)
    }
  }
  for (const projectPath of activeSessions.keys()) {
    if (!refreshed.has(projectPath) && hostOfPath(projectPath) === hostId) {
      refreshFiles(projectPath, 'background')
      if (!useFilesStore.getState().byProject[projectPath] && !inFlight.has(projectPath)) {
        void loadFiles(projectPath)
      }
      refreshed.add(projectPath)
    }
  }
  for (const projectPath of Object.keys(useFilesStore.getState().byProject)) {
    if (!refreshed.has(projectPath) && hostOfPath(projectPath) === hostId) {
      markList(projectPath)
      invalidateLinkChecks(projectPath)
    }
  }
  for (const projectPath of Object.keys(useFilesStore.getState().linkChecks)) {
    if (!refreshed.has(projectPath) && hostOfPath(projectPath) === hostId) {
      invalidateLinkChecks(projectPath)
    }
  }
}

/**
 * Refreshes every currently watched or session-active project root on window focus. Of their
 * lists only those a view shows are read again; the others wait until they are needed.
 */
export function refreshWatchedFiles(): void {
  noteBusy()
  invalidateAllMedia({ minIntervalMs: FOCUS_MEDIA_INVALIDATE_COOLDOWN_MS })
  invalidateFilePreviewCache()
  const targets = new Set<string>([...watchers.keys(), ...activeSessions.keys()])
  for (const projectPath of targets) {
    refreshFiles(projectPath, isListShown(projectPath) ? 'background' : 'later')
  }
}

function fresh(path: string, line: number | null, content: FileContent | null): OpenFile {
  return {
    path,
    line,
    jump: line === null ? 0 : 1,
    content,
    error: null,
    missing: false,
    dirty: false,
    changedOnDisk: false,
    diskVersion: null,
    diskKind: null,
    kept: null,
    saving: false,
    saveError: null,
    resets: 0,
  }
}

export { forgetFilePanel, notePanel }

/** The side panel in view, when the target view works in `projectPath`. */
function panelIn(projectPath: string, fromPanel = false): string | null {
  const state = useViewStore.getState()
  const projects = useProjectsStore.getState().projects
  if (state.main.kind === 'bot') {
    const panel = shownPanel(state, projects)
    if (!panel) return null
    if (panelProjects.get(panel) === projectPath) return panel
    const summary = useSessionsStore.getState().byId[panel]
    return summary && sessionFolder(summary) === projectPath ? panel : null
  }
  if (state.main.kind === 'task') {
    const panel = taskPanel(state.main.taskId)
    return panelProjects.get(panel) === projectPath ? panel : null
  }
  if (fromPanel) {
    // Interactions inside the side panel (such as the file tree or Git pane) target the displayed
    // side panel, which in split view may belong to an unfocused pane kept open beside the focus.
    const displayed = shownPanel(state, projects)
    if (displayed) {
      if (panelProjects.get(displayed) === projectPath) return displayed
      const owner = allPanes(state.layout).find(
        (candidate) => panelOf(candidate.view, state.projectPath, projects) === displayed,
      )
      if (owner && paneProjectPath(owner.view, state.projectPath, projects) === projectPath) {
        return displayed
      }
    }
  }
  const view = focusedPane(state.layout).view
  const panel = panelOf(view, state.projectPath, projects)
  if (!panel) return null
  if (
    paneProjectPath(view, state.projectPath, projects) === projectPath ||
    panelProjects.get(panel) === projectPath
  ) {
    return panel
  }
  if (view.kind === 'session') {
    const summary = useSessionsStore.getState().byId[view.sessionId]
    if (summary && sessionFolder(summary) === projectPath) return panel
  }
  return null
}

const filesOf = (projectPath: string): OpenFile[] =>
  useFilesStore.getState().open[projectPath] ?? NO_FILES
const NO_FILES: OpenFile[] = []

const findFile = (projectPath: string, path: string): OpenFile | undefined =>
  filesOf(projectPath).find((file) => file.path === path)

function setFiles(projectPath: string, files: OpenFile[]): void {
  useFilesStore.setState((s) => {
    const open = { ...s.open }
    if (files.length > 0) open[projectPath] = files
    else delete open[projectPath]
    return { open }
  })
}

export const diffKey = (projectPath: string, id: string): string => `${projectPath}\0${id}`

/** A diff tab's id within its panel: optional repo root, the commit or span, then the file. */
export const diffId = (
  target: Pick<DiffTarget, 'path' | 'ref' | 'baseRef' | 'repoPath' | 'toWorkingTree'>,
): string => {
  const span =
    target.toWorkingTree && target.ref
      ? `${target.ref}..wt`
      : target.baseRef
        ? `${target.baseRef}..${target.ref ?? ''}`
        : (target.ref ?? '')
  return target.repoPath ? `${target.repoPath}\0${span}:${target.path}` : `${span}:${target.path}`
}

/** Forgets what a closed tab read, unless another panel of the project still has the tab. */
function release(
  panel: string,
  projectPath: string,
  tab: DocTab,
  options: { allowDirty?: boolean } = {},
): void {
  if (tab.kind === 'artifact' || tab.kind === 'plugin' || tab.kind === 'side') return
  if (heldElsewhere(projectPath, docKey(tab), panel)) {
    if (tab.kind === 'file' && hasUnsavedEdits(findFile(projectPath, tab.id))) {
      pinFileAcrossPanels(projectPath, tab.id)
    }
    return
  }
  if (tab.kind === 'file') {
    if (!options.allowDirty && hasUnsavedEdits(findFile(projectPath, tab.id))) return
    clearFileReadGen(projectPath, tab.id)
    dropBuffer(projectPath, tab.id)
    setFiles(
      projectPath,
      filesOf(projectPath).filter((file) => file.path !== tab.id),
    )
  } else {
    const key = diffKey(projectPath, tab.id)
    diffReadGens.delete(key)
    useFilesStore.setState((s) => {
      const diffs = { ...s.diffs }
      delete diffs[key]
      return { diffs }
    })
  }
}

/** Takes a file or diff tab off the panel's row, with what it read. */
export function closeFileDoc(panel: string, projectPath: string, tab: DocTab): void {
  closeDoc(panel, docKey(tab))
  release(panel, projectPath, tab, { allowDirty: true })
}

function hasFileTabInPanel(panel: string, path: string): boolean {
  return (
    useViewStore
      .getState()
      .sideDocs[panel]?.some((tab) => tab.kind === 'file' && tab.id === path) ?? false
  )
}

function samePendingClose(a: PendingClose, b: PendingClose): boolean {
  return a.projectPath === b.projectPath && a.panel === b.panel && a.path === b.path
}

function canPromptClose(item: PendingClose): boolean {
  return (
    hasFileTabInPanel(item.panel, item.path) &&
    Boolean(findFile(item.projectPath, item.path)?.dirty) &&
    !heldElsewhere(item.projectPath, `file:${item.path}`, item.panel)
  )
}

function closeOneFileTab(panel: string, projectPath: string, path: string): boolean {
  const closed = closeFileTabInView(panel, `file:${path}`)
  if (!closed) return false
  release(panel, projectPath, closed, { allowDirty: true })
  return true
}

/**
 * Closes a single file tab safely: auto-saves non-conflicted dirty edits first, re-checks the
 * buffer identity and unsaved state before releasing, and asks when closing the last dirty tab.
 */
export function requestCloseFileTab(panel: string, projectPath: string, path: string): void {
  const open = findFile(projectPath, path)
  if ((open?.dirty || open?.saving) && !open.changedOnDisk && !open.agent) {
    const askedBuffer = getBuffer(projectPath, path)
    void autoSaveFile(projectPath, path).then(() => {
      if (!hasFileTabInPanel(panel, path)) return
      if (askedBuffer && getBuffer(projectPath, path) !== askedBuffer) return
      if (!asksBeforeClose(panel, projectPath, path)) closeFileTab(panel, projectPath, path)
    })
    return
  }
  if (!asksBeforeClose(panel, projectPath, path)) closeFileTab(panel, projectPath, path)
}

/** Closes an open file tab inside the panel's unified Files workspace. */
export function closeFileTab(panel: string, projectPath: string, path: string): void {
  closeOneFileTab(panel, projectPath, path)
}

/** Closes several file tabs inside the panel's unified Files workspace. */
export function closeFileTabs(panel: string, projectPath: string, paths: readonly string[]): void {
  for (const path of paths) closeFileTab(panel, projectPath, path)
}

/**
 * Closes a batch of file tabs in `panel` (e.g. Close Others / Close to the Right): closes clean
 * and elsewhere-held tabs immediately, auto-saves non-conflicted dirty tabs before closing them,
 * and focuses + queues confirmation for any conflicted or save-failed tabs that remain dirty.
 */
export async function closeFileTabsBatch(
  panel: string,
  projectPath: string,
  paths: readonly string[],
): Promise<BatchCloseResult> {
  const uniquePaths = [...new Set(paths)]
  if (uniquePaths.length === 0) {
    return { closed: [], blocked: [], focused: null, prompted: null }
  }

  const immediate: string[] = []
  const pendingSave: string[] = []
  const conflicted: string[] = []
  // A buffer follows its file through moves, so while saves run a path may come to name another file.
  const asked = new Map(uniquePaths.map((path) => [path, getBuffer(projectPath, path)]))
  const stillAsked = (path: string): boolean =>
    hasFileTabInPanel(panel, path) && getBuffer(projectPath, path) === asked.get(path)

  for (const path of uniquePaths) {
    if (!hasFileTabInPanel(panel, path)) continue
    const open = findFile(projectPath, path)
    if (!open || open.agent || (!open.dirty && !open.saving)) {
      immediate.push(path)
      continue
    }
    if (open.dirty && open.changedOnDisk && !open.saving) {
      if (heldElsewhere(projectPath, `file:${path}`, panel)) immediate.push(path)
      else conflicted.push(path)
      continue
    }
    pendingSave.push(path)
  }

  const closed: string[] = []
  for (const path of immediate) {
    if (closeOneFileTab(panel, projectPath, path)) closed.push(path)
  }

  const blockedByPath = new Map<string, BatchCloseBlockedTab>()

  if (pendingSave.length > 0) {
    await Promise.all(
      pendingSave.map(async (path) => {
        await autoSaveFile(projectPath, path)
        if (!stillAsked(path)) return
        const latest = findFile(projectPath, path)
        if (!hasUnsavedEdits(latest) || heldElsewhere(projectPath, `file:${path}`, panel)) {
          if (closeOneFileTab(panel, projectPath, path)) closed.push(path)
          return
        }
        blockedByPath.set(path, {
          path,
          reason: latest.changedOnDisk ? 'conflict' : 'save-failed',
          error: latest.saveError,
        })
      }),
    )
  }

  for (const path of conflicted) {
    if (!stillAsked(path)) continue
    const latest = findFile(projectPath, path)
    if (!latest?.dirty) continue
    if (heldElsewhere(projectPath, `file:${path}`, panel)) {
      if (closeOneFileTab(panel, projectPath, path)) closed.push(path)
      continue
    }
    blockedByPath.set(path, {
      path,
      reason: latest.changedOnDisk ? 'conflict' : 'save-failed',
      error: latest.saveError,
    })
  }

  const blocked: BatchCloseBlockedTab[] = []
  for (const path of uniquePaths) {
    const item = blockedByPath.get(path)
    if (item && stillAsked(path)) blocked.push(item)
  }

  if (blocked.length === 0) {
    return { closed, blocked, focused: null, prompted: null }
  }

  const entries: PendingClose[] = blocked.map((item) => ({
    projectPath,
    panel,
    path: item.path,
  }))
  const current = useFilesStore.getState()
  if (current.pending) {
    const existing = [current.pending, ...current.pendingQueue]
    const additions = entries.filter(
      (entry) => !existing.some((other) => samePendingClose(other, entry)),
    )
    if (additions.length > 0) {
      pendingGen += 1
      useFilesStore.setState({ pendingQueue: [...current.pendingQueue, ...additions] })
    }
    return { closed, blocked, focused: null, prompted: null }
  }

  const [first, ...rest] = entries
  pendingGen += 1
  useFilesStore.setState({ pending: first!, pendingQueue: rest })
  selectFileTab(panel, `file:${first!.path}`)
  return { closed, blocked, focused: first!.path, prompted: first!.path }
}

/**
 * Opens a file inside the panel's unified Files workspace, scrolled to `line` if given: its
 * existing tab, the Files preview slot for a `preview` open, or a new tab. When `options.root`
 * names another folder of a multi-folder project, the tab stays in this panel while reads/writes
 * target `root`.
 */
export function openFile(
  projectPath: string,
  path: string,
  line: number | null = null,
  options: OpenDocOptions & {
    agent?: OpenFile['agent']
    root?: string
    granted?: boolean
    sessionId?: string
  } = {},
): void {
  const { root } = options
  if (openInSessionPanel({ kind: 'file', projectPath, path, line, ...(root && { root }) })) return
  const resolved = !options.agent ? resolveRootFileRef(projectPath, path, root) : null
  const resolvedPath = resolved ? resolved.path : path
  const externalRoot = resolved?.root
  const botId = activeBotPageId(useViewStore.getState().main)
  if (botId) {
    openFileOnBotPage(
      botId,
      projectPath,
      resolvedPath,
      line,
      externalRoot ? { ...options, root: externalRoot } : options,
      panelProjects,
    )
    return
  }
  const panel = panelIn(projectPath, options.fromPanel === true)
  if (!panel) return
  notePanel(panel, projectPath)
  const { agent, sessionId, preview, fromPanel } = options
  const id = resolved ? resolved.tabId : path
  // A file with unsaved edits (including disk conflicts) is pinned in every panel that opens it.
  const effectivePreview = preview === true && !hasUnsavedEdits(findFile(projectPath, id))
  if (effectivePreview) {
    pinUnsavedPreviewTab(panel, id, (tabId) => hasUnsavedEdits(findFile(projectPath, tabId)))
  }
  const place: OpenDocOptions = {
    ...(preview !== undefined && { preview: effectivePreview }),
    ...(fromPanel !== undefined && { fromPanel }),
  }
  const replaced = openFileTab(
    panel,
    {
      kind: 'file',
      id,
      ...(externalRoot && { root: externalRoot, filePath: resolvedPath }),
      ...(agent && { agent }),
    },
    place,
  )
  if (replaced) release(panel, projectPath, replaced)
  if (findFile(projectPath, id)) {
    update(projectPath, id, (file) => ({
      line,
      jump: line === null ? file.jump : file.jump + 1,
      ...(externalRoot && !file.root && { root: externalRoot, relativePath: resolvedPath }),
      ...(sessionId && { sessionId }),
    }))
  } else {
    setFiles(projectPath, [
      ...filesOf(projectPath),
      {
        ...fresh(id, line, null),
        ...(externalRoot && { root: externalRoot, relativePath: resolvedPath }),
        ...(sessionId && { sessionId }),
        ...(agent && { agent }),
      },
    ])
  }
  void readOpenFile(projectPath, id, false, fromPanel === true)
}

let folderRevealSeq = 0

/**
 * 打开侧边栏文件面板并在文件树中展开定位到目标文件夹，不创建文件编辑标签页。
 */
export function revealFolder(
  projectPath: string,
  path: string,
  options: { fromPanel?: boolean; root?: string; sessionId?: string } = {},
): void {
  const botId = activeBotPageId(useViewStore.getState().main)
  if (botId) {
    revealFolderOnBotPage(botId, projectPath, path, options, panelProjects)
    return
  }
  const panel = panelIn(projectPath, options.fromPanel === true)
  if (!panel) return
  const normalized = path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  // An added folder itself has no path of its own.
  if (!normalized && !options.root) return
  notePanel(panel, projectPath)
  openSingleTab(panel, 'files', { fromPanel: options.fromPanel === true })
  const root = options.root ?? projectPath
  const seq = ++folderRevealSeq
  useFilesStore.setState((s) => ({
    revealedFolder: {
      ...s.revealedFolder,
      [panel]: { root, path: normalized, seq },
    },
  }))
}

/** Reads the file a tab shows, as when the tab is selected or comes back after a restart. */
export function showOpenFile(projectPath: string, tab: Extract<DocTab, { kind: 'file' }>): void {
  const file = findFile(projectPath, tab.id)
  if (!file) {
    const resolved = !tab.agent
      ? resolveRootFileRef(projectPath, tab.filePath ?? tab.id, tab.root)
      : null
    setFiles(projectPath, [
      ...filesOf(projectPath),
      {
        ...fresh(tab.id, null, null),
        ...(resolved?.root && { root: resolved.root, relativePath: resolved.path }),
        ...(tab.agent && { agent: tab.agent }),
      },
    ])
  } else if (!file.content && !file.error) {
    // Its first read is on its way.
    return
  }
  void readOpenFile(projectPath, tab.id)
}

const WINDOWS_ROOT_PATH = /^(?:[a-z]:(?:[\\/]|$)|\\\\)/i

type ResolvedClipboardHost = { ok: true; hostId: string | null } | { ok: false }

function normalizeClipboardHostId(hostId: unknown): ResolvedClipboardHost {
  if (hostId === null) return { ok: true, hostId: null }
  if (typeof hostId !== 'string') return { ok: false }
  const trimmed = hostId.trim()
  return trimmed.length > 0 ? { ok: true, hostId: trimmed } : { ok: false }
}

/** Resolves the host owning `projectPath` for file clipboard scoping. */
export function resolveClipboardHost(
  projectPath: string,
  explicitHostId?: string | null,
): ResolvedClipboardHost {
  const fromPath = hostOfPath(projectPath)
  if (fromPath !== null) {
    if (explicitHostId !== undefined) {
      const explicit = normalizeClipboardHostId(explicitHostId)
      if (!explicit.ok || explicit.hostId !== fromPath) return { ok: false }
    }
    return { ok: true, hostId: fromPath }
  }
  if (explicitHostId !== undefined) return normalizeClipboardHostId(explicitHostId)
  const fromBotWorkspace = botWorkspaceHost(projectPath)
  if (fromBotWorkspace !== null) return { ok: true, hostId: fromBotWorkspace }
  if (isWebClient()) {
    const webHost = useWebHostStore.getState?.().host
    if (!webHost) return { ok: true, hostId: null }
    return normalizeClipboardHostId(webHost.id)
  }
  return { ok: true, hostId: null }
}

/**
 * Whether `clipboard` belongs to the same host and project as `projectPath`. Cross-host entries
 * never match even when their host-native paths collide.
 */
export function clipboardMatchesProject(
  clipboard: FileClipboard | null,
  projectPath: string,
  hostId?: string | null,
): clipboard is FileClipboard {
  if (!clipboard) return false
  const source = normalizeClipboardHostId(clipboard.hostId)
  if (!source.ok) return false
  const sourcePathHost = hostOfPath(clipboard.projectPath)
  if (sourcePathHost !== null && sourcePathHost !== source.hostId) return false
  const target = resolveClipboardHost(projectPath, hostId)
  if (!target.ok) return false
  if (source.hostId !== target.hostId) return false
  return sameRepoPath(hostPath(clipboard.projectPath), hostPath(projectPath))
}

function inferPlatformFromPath(projectPath: string): Platform | undefined {
  return WINDOWS_ROOT_PATH.test(hostPath(projectPath)) ? 'win32' : undefined
}

function runtimePlatform(): Platform | undefined {
  if (typeof window === 'undefined') return undefined
  const api = (window as { kettu?: { platform?: Platform; hostPlatform?: () => Platform } }).kettu
  return api?.hostPlatform?.() ?? api?.platform
}

export function resolveFileTargetPlatform(
  projectPath: string,
  explicitHostId?: string | null,
): Platform | undefined {
  const routedHostId = hostOfPath(projectPath) ?? botWorkspaceHost(projectPath)
  const webHost = useWebHostStore.getState?.().host ?? null
  const web = isWebClient()
  const localPlatform = runtimePlatform()

  if (routedHostId !== null) {
    if (webHost && webHost.id === routedHostId && webHost.platform) {
      return webHost.platform
    }
    return (
      hostPlatformById(useHostPlatformsStore.getState(), routedHostId) ??
      inferPlatformFromPath(projectPath)
    )
  }

  if (explicitHostId !== undefined) {
    const normalized = normalizeClipboardHostId(explicitHostId)
    if (normalized.ok && normalized.hostId !== null) {
      if (webHost && webHost.id === normalized.hostId) {
        return (
          webHost.platform ??
          inferPlatformFromPath(projectPath) ??
          (web ? localPlatform : undefined)
        )
      }
      return (
        hostPlatformById(useHostPlatformsStore.getState(), normalized.hostId) ??
        inferPlatformFromPath(projectPath)
      )
    }
  }

  if (web) {
    return webHost?.platform ?? inferPlatformFromPath(projectPath) ?? localPlatform
  }

  return inferPlatformFromPath(projectPath) ?? localPlatform
}

export interface FilePathSyncOptions {
  hostId?: string | null
  platform?: Platform
}

function movedFileTab(
  ownerProject: string,
  targetProject: string,
  tab: Extract<DocTab, { kind: 'file' }>,
  moved: (path: string) => string,
): Extract<DocTab, { kind: 'file' }> {
  if (tab.agent) return tab
  const resolved = resolveRootFileRef(ownerProject, tab.filePath ?? tab.id, tab.root)
  const itemRoot = resolved.root ?? resolved.projectPath
  if (!sameRepoPath(itemRoot, targetProject)) return tab
  const nextRel = moved(resolved.path)
  if (nextRel === resolved.path) return tab
  const nextId = resolved.root ? rootFileTabId(ownerProject, resolved.root, nextRel) : nextRel
  return {
    ...tab,
    id: nextId,
    ...(resolved.root ? { root: resolved.root, filePath: nextRel } : {}),
  }
}

function movedOpenFileTarget(
  ownerProject: string,
  targetProject: string,
  file: OpenFile,
  moved: (path: string) => string,
): { nextPath: string; nextRel: string } | null {
  if (file.agent) return null
  const resolved = resolveRootFileRef(ownerProject, file.relativePath ?? file.path, file.root)
  const itemRoot = resolved.root ?? resolved.projectPath
  if (!sameRepoPath(itemRoot, targetProject)) return null
  const nextRel = moved(resolved.path)
  if (nextRel === resolved.path) return null
  const nextPath = resolved.root ? rootFileTabId(ownerProject, resolved.root, nextRel) : nextRel
  return { nextPath, nextRel }
}

function isFileTabRemoved(
  ownerProject: string,
  targetProject: string,
  tab: Extract<DocTab, { kind: 'file' }>,
  gone: (path: string) => boolean,
): boolean {
  if (tab.agent) return false
  const resolved = resolveRootFileRef(ownerProject, tab.filePath ?? tab.id, tab.root)
  const itemRoot = resolved.root ?? resolved.projectPath
  return sameRepoPath(itemRoot, targetProject) && gone(resolved.path)
}

function isOpenFileRemoved(
  ownerProject: string,
  targetProject: string,
  file: OpenFile,
  gone: (path: string) => boolean,
): boolean {
  if (file.agent) return false
  const resolved = resolveRootFileRef(ownerProject, file.relativePath ?? file.path, file.root)
  const itemRoot = resolved.root ?? resolved.projectPath
  return sameRepoPath(itemRoot, targetProject) && gone(resolved.path)
}

function remapPendingClose(
  item: PendingClose,
  targetProject: string,
  moved: (path: string) => string,
): PendingClose {
  const resolved = resolveRootFileRef(item.projectPath, item.path)
  const itemRoot = resolved.root ?? resolved.projectPath
  if (!sameRepoPath(itemRoot, targetProject)) return item
  const nextRel = moved(resolved.path)
  if (nextRel === resolved.path) return item
  const nextPath = resolved.root ? rootFileTabId(item.projectPath, resolved.root, nextRel) : nextRel
  return { ...item, path: nextPath }
}

function isPendingCloseRemoved(
  item: PendingClose,
  targetProject: string,
  gone: (path: string) => boolean,
): boolean {
  const resolved = resolveRootFileRef(item.projectPath, item.path)
  const itemRoot = resolved.root ?? resolved.projectPath
  return sameRepoPath(itemRoot, targetProject) && gone(resolved.path)
}

/**
 * The tabs, clipboard entries, pending reviews, and inline comment drafts of files that moved
 * follow them, with their edits, undo history and place: each move takes a file or a folder from
 * `from` to `to`, and what was in a folder with it.
 */
export function followMoves(
  projectPath: string,
  moves: readonly { from: string; to: string }[],
  options: FilePathSyncOptions = {},
): void {
  if (moves.length === 0) return
  const platform = options.platform ?? resolveFileTargetPlatform(projectPath, options.hostId)
  const moved = (path: string) => remapMovedRelativePath(path, moves, platform)

  const clipboard = useFilesStore.getState().clipboard
  if (clipboardMatchesProject(clipboard, projectPath, options.hostId)) {
    const nextPaths = syncClipboardPathsForMoves(clipboard.paths, moves, platform)
    if (!samePaths(clipboard.paths, nextPaths)) {
      useFilesStore.setState({
        clipboard: nextPaths.length > 0 ? { ...clipboard, paths: nextPaths } : null,
      })
    }
  }

  followFileReviewMoves(projectPath, moves, { platform, resolvePanelProject })

  for (const [panel, owner] of panelProjectMap()) {
    changeDocs(panel, (tab) =>
      tab.kind === 'file' ? movedFileTab(owner, projectPath, tab, moved) : tab,
    )
  }

  for (const [owner, files] of Object.entries(useFilesStore.getState().open)) {
    const targets = files.map((file) => movedOpenFileTarget(owner, projectPath, file, moved))
    if (!targets.some(Boolean)) continue
    const movedBuffers: Array<{ nextPath: string; buffer: Buffer }> = []
    const movedSaves: Array<{ nextPath: string; entry: InFlightSave }> = []
    const movedCopySaves: Array<{ nextPath: string; entry: InFlightCopySave }> = []
    for (let i = 0; i < files.length; i++) {
      const target = targets[i]
      if (!target) continue
      const file = files[i]!
      const oldKey = bufferKey(owner, file.path)
      const activeSave = inFlightSaves.get(oldKey)
      if (activeSave) {
        inFlightSaves.delete(oldKey)
        movedSaves.push({ nextPath: target.nextPath, entry: activeSave })
      }
      const activeCopySave = inFlightCopySaves.get(oldKey)
      if (activeCopySave) {
        inFlightCopySaves.delete(oldKey)
        movedCopySaves.push({ nextPath: target.nextPath, entry: activeCopySave })
      }
      clearFileReadGen(owner, file.path)
      bumpFileReadGen(owner, target.nextPath)
      const buffer = getBuffer(owner, file.path)
      if (!buffer) continue
      // The same buffer, which its editor state's listener writes to, under its new path.
      dropBuffer(owner, file.path)
      movedBuffers.push({ nextPath: target.nextPath, buffer })
    }
    for (const { nextPath, buffer } of movedBuffers) {
      buffer.path = nextPath
      putBuffer(owner, buffer)
    }
    for (const { nextPath, entry } of movedSaves) {
      entry.path = nextPath
      inFlightSaves.set(bufferKey(owner, nextPath), entry)
    }
    for (const { nextPath, entry } of movedCopySaves) {
      entry.path = nextPath
      inFlightCopySaves.set(bufferKey(owner, nextPath), entry)
    }
    setFiles(
      owner,
      files.map((file, i) => {
        const target = targets[i]
        if (!target) return file
        const nextKey = bufferKey(owner, target.nextPath)
        const hasActiveSave = inFlightSaves.has(nextKey) || inFlightCopySaves.has(nextKey)
        return {
          ...file,
          path: target.nextPath,
          ...(file.root && { relativePath: target.nextRel }),
          saving: file.saving && hasActiveSave,
          content: file.content && { ...file.content, path: target.nextRel },
        }
      }),
    )
  }

  const { pending, pendingQueue } = useFilesStore.getState()
  const nextPending = pending ? remapPendingClose(pending, projectPath, moved) : pending
  const nextQueue = pendingQueue.map((item) => remapPendingClose(item, projectPath, moved))
  const queueChanged = nextQueue.some((item, index) => item !== pendingQueue[index])
  if (nextPending !== pending || queueChanged) {
    useFilesStore.setState({
      pending: nextPending,
      ...(queueChanged && { pendingQueue: nextQueue }),
    })
  }
}

/** The open files at or under `paths` that hold unsaved edits. */
export function unsavedUnder(projectPath: string, paths: readonly string[]): string[] {
  const platform = resolveFileTargetPlatform(projectPath)
  return filesOf(projectPath)
    .filter(
      (file) => file.dirty && paths.some((path) => isRelativePathWithin(file.path, path, platform)),
    )
    .map((file) => file.path)
}

/**
 * Closes the tabs of files that were deleted, or were in a deleted folder, edits and all, and
 * clears matching clipboard entries, pending reviews, and inline comment drafts.
 */
export function closeRemoved(
  projectPath: string,
  paths: readonly string[],
  options: FilePathSyncOptions = {},
): void {
  if (paths.length === 0) return
  const platform = options.platform ?? resolveFileTargetPlatform(projectPath, options.hostId)
  const gone = (path: string) =>
    paths.some((removed) => isRelativePathWithin(path, removed, platform))

  const clipboard = useFilesStore.getState().clipboard
  if (clipboardMatchesProject(clipboard, projectPath, options.hostId)) {
    const remaining = pruneClipboardPathsForRemoval(clipboard.paths, paths, platform)
    if (!samePaths(clipboard.paths, remaining)) {
      useFilesStore.setState({
        clipboard: remaining.length > 0 ? { ...clipboard, paths: remaining } : null,
      })
    }
  }

  pruneRemovedFileReviews(projectPath, paths, { platform, resolvePanelProject })

  const { sideDocs } = useViewStore.getState()
  for (const [panel, owner] of panelProjectMap()) {
    for (const tab of sideDocs[panel] ?? []) {
      if (tab.kind === 'file' && isFileTabRemoved(owner, projectPath, tab, gone)) {
        closeFileTabInView(panel, docKey(tab))
      }
    }
  }

  for (const [owner, files] of Object.entries(useFilesStore.getState().open)) {
    let anyRemoved = false
    for (const file of files) {
      if (isOpenFileRemoved(owner, projectPath, file, gone)) {
        anyRemoved = true
        clearFileReadGen(owner, file.path)
        dropBuffer(owner, file.path)
      }
    }
    if (anyRemoved) {
      setFiles(
        owner,
        files.filter((file) => !isOpenFileRemoved(owner, projectPath, file, gone)),
      )
    }
  }

  const { pending, pendingQueue } = useFilesStore.getState()
  const removePending = pending !== null && isPendingCloseRemoved(pending, projectPath, gone)
  const nextQueue = removePending
    ? []
    : pendingQueue.filter((item) => !isPendingCloseRemoved(item, projectPath, gone))
  if (removePending || nextQueue.length !== pendingQueue.length) {
    pendingGen += 1
    useFilesStore.setState({
      ...(removePending && { pending: null }),
      pendingQueue: nextQueue,
    })
  }
}

let pendingGen = 0

/**
 * Whether closing the panel's tab of the file asks first: it has unsaved edits that no other
 * panel's tab would keep. Asks "Save changes?" when it does.
 */
export function asksBeforeClose(panel: string, projectPath: string, path: string): boolean {
  if (!hasUnsavedEdits(findFile(projectPath, path))) return false
  if (heldElsewhere(projectPath, `file:${path}`, panel)) {
    pinFileAcrossPanels(projectPath, path)
    return false
  }
  pendingGen += 1
  useFilesStore.setState({ pending: { projectPath, panel, path }, pendingQueue: [] })
  return true
}

/** The answer to "Save changes?"; the tab to close, unless it is cancelled or the save fails. */
export async function answerPending(
  answer: 'cancel' | 'discard' | 'save',
): Promise<PendingClose | null> {
  const { pending: change, pendingQueue } = useFilesStore.getState()
  const gen = ++pendingGen
  useFilesStore.setState({ pending: null, pendingQueue: [] })
  if (!change || answer === 'cancel') return null
  if (answer === 'save' && !(await saveFile(change.projectPath, change.path))) {
    if (pendingGen === gen && hasFileTabInPanel(change.panel, change.path)) {
      selectFileTab(change.panel, `file:${change.path}`)
    }
    return null
  }
  if (pendingGen === gen && pendingQueue.length > 0) {
    const nextIndex = pendingQueue.findIndex(
      (item) => !samePendingClose(item, change) && canPromptClose(item),
    )
    if (nextIndex >= 0) {
      const next = pendingQueue[nextIndex]!
      useFilesStore.setState({
        pending: next,
        pendingQueue: pendingQueue.slice(nextIndex + 1),
      })
      selectFileTab(next.panel, `file:${next.path}`)
    }
  }
  return change
}

/** Changes the open file `path` if it is still open. */
function update(
  projectPath: string,
  path: string,
  change: Partial<OpenFile> | ((file: OpenFile) => Partial<OpenFile>),
): void {
  const files = filesOf(projectPath)
  const index = files.findIndex((file) => file.path === path)
  if (index < 0) return
  const now = files[index]!
  setFiles(
    projectPath,
    files.with(index, { ...now, ...(typeof change === 'function' ? change(now) : change) }),
  )
}

/** The editor's word on whether its text differs from the file it started from. */
export function setDirty(projectPath: string, path: string, dirty: boolean): void {
  if (findFile(projectPath, path)?.dirty === dirty) return
  update(projectPath, path, {
    dirty,
    saveError: null,
    // Undoing back to clean drops any prior conflict or overwrite permission.
    ...(!dirty && {
      changedOnDisk: false,
      diskVersion: null,
      diskKind: null,
      kept: null,
    }),
  })
  // A file with unsaved edits is never the preview tab, which the next click would replace.
  if (dirty) pinFileAcrossPanels(projectPath, path)
}

/** Shows a Markdown file rendered instead of its source, from the top. */
export function showMarkdownRendered(projectPath: string, path: string): void {
  useFilesStore.setState({ markdownSource: false })
  update(projectPath, path, { line: null })
}

/** A media URL without its token: the file's name and the time it was granted at. */
export const mediaVersion = (url: string): string => mediaUrlVersion(url)

/** A read of the media file shown, unchanged since: only its grant's token differs. */
function sameMedia(shown: FileContent | null, read: FileContent): boolean {
  return shown?.kind === 'media' && read.kind === 'media' && sameMediaGrant(shown.grant, read.grant)
}

export const isSvgFile = (path: string) => /\.svg$/i.test(path)

const readsSource = (path: string) => isSvgFile(path) && useFilesStore.getState().svgSource

/** Extracts the disk version token from any readable, binary, or oversize file result. */
function diskVersionOf(content: FileContent): string | null {
  if (content.kind === 'text') return content.version
  if (
    (content.kind === 'binary' || content.kind === 'too-large') &&
    'version' in content &&
    typeof content.version === 'string' &&
    content.version.length > 0
  ) {
    return content.version
  }
  return null
}

function unverifiableConflictMessage(diskKind: OpenFile['diskKind']): string {
  if (diskKind === 'directory') return i18n.t('files:preview.changedOnDiskDirectory')
  if (diskKind === 'binary') return i18n.t('files:preview.changedOnDiskBinaryUnverifiable')
  if (diskKind === 'too-large') return i18n.t('files:preview.changedOnDiskTooLargeUnverifiable')
  return i18n.t('files:preview.changedOnDiskUnverifiable')
}

// SHA-256 of empty bytes, matching a freshly created file from `files.create`.
const EMPTY_FILE_VERSION = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const MAX_SAVE_COPY_ATTEMPTS = 100

function copyPathFor(relativePath: string, n: number, platform?: Platform): string | null {
  const slash = relativePath.lastIndexOf('/')
  const folder = slash < 0 ? '' : relativePath.slice(0, slash)
  const name = slash < 0 ? relativePath : relativePath.slice(slash + 1)
  const copy = copyFileName(name, n, false, platform)
  if (copy === null) return null
  return folder === '' ? copy : `${folder}/${copy}`
}

/**
 * Reads an open file again, keeping what is shown until the new text arrives. Unsaved edits are
 * never replaced: a different file on disk only says so. An unchanged media file keeps its URL,
 * so a clip goes on playing, unless `renew` asks for the fresh grant.
 */
async function readOpenFile(
  projectPath: string,
  path: string,
  renew = false,
  /** The user opened it in the pane, so a link to a folder outside the project says where it leads. */
  opened = false,
): Promise<boolean> {
  const file = findFile(projectPath, path)
  if (!file) return false
  const key = bufferKey(projectPath, path)
  const gen = bumpFileReadGen(projectPath, path)
  if (renew) pendingMediaRenew.add(key)
  const { agent } = file
  const targetProject = file.root ?? projectPath
  const targetPath = file.relativePath ?? path
  const asText = !agent && readsSource(targetPath)
  try {
    const content = agent
      ? await host('files.readAgentFile', { sessionId: agent.sessionId, path: targetPath })
      : await host('files.read', {
          projectPath: targetProject,
          path: targetPath,
          ...(asText && { asText }),
          ...(file.sessionId && { sessionId: file.sessionId }),
        })
    if (!isCurrentFileReadGen(projectPath, path, gen)) return false
    const shouldRenew = renew || pendingMediaRenew.has(key)
    pendingMediaRenew.delete(key)
    let applied = false
    update(projectPath, path, (now) => {
      // The choice of an SVG's picture or source changed meanwhile, and its own read follows.
      if (!now.agent && readsSource(targetPath) !== asText) return {}
      applied = true
      const buffer = getBuffer(projectPath, path)
      if (!shouldRenew && sameMedia(now.content, content)) return { error: null, missing: false }
      // An SVG's picture has no text to set the edits against; they wait for its source.
      if (!now.dirty || !buffer || content.kind === 'media') {
        return {
          content,
          error: null,
          missing: false,
          ...(content.kind !== 'media' && {
            changedOnDisk: false,
            diskVersion: null,
            diskKind: null,
            kept: null,
            saveError: null,
          }),
        }
      }
      // Back from the picture, the source shows, and the bar says if it changed.
      const shown =
        now.content?.kind === 'media'
          ? { content, error: null, missing: false }
          : { error: null, missing: false }
      const version = diskVersionOf(content)
      if (version === buffer.version) {
        return {
          ...shown,
          changedOnDisk: false,
          diskVersion: null,
          diskKind: null,
          kept: null,
          saveError: null,
        }
      }
      if (version !== null && version === now.kept) {
        return {
          ...shown,
          changedOnDisk: false,
          diskVersion: null,
          diskKind: null,
          saveError: null,
        }
      }
      const unverifiableChange =
        version === null
          ? {
              ...(now.saveError !== null &&
                now.diskKind !== content.kind &&
                now.saveError === unverifiableConflictMessage(now.diskKind) && {
                  saveError: unverifiableConflictMessage(content.kind),
                }),
            }
          : { saveError: null }
      return {
        ...shown,
        changedOnDisk: true,
        diskVersion: version,
        diskKind: content.kind,
        kept: null,
        ...unverifiableChange,
        error: null,
      }
    })
    return applied
  } catch (error) {
    if (!isCurrentFileReadGen(projectPath, path, gen)) return false
    if (!agent && isDirectoryReadError(error)) {
      const current = findFile(projectPath, path)
      if (!current) return false
      // Preserve unsaved edits when a file is replaced by a same-name folder on disk.
      if (current.dirty || current.saving) {
        update(projectPath, path, (now) => ({
          error: null,
          missing: false,
          changedOnDisk: true,
          diskVersion: null,
          diskKind: 'directory',
          kept: null,
          ...(now.saveError !== null &&
            now.diskKind !== 'directory' &&
            now.saveError === unverifiableConflictMessage(now.diskKind) && {
              saveError: unverifiableConflictMessage('directory'),
            }),
        }))
        return true
      }
      // Close the tab and reveal the folder in the tree when a clean or newly opened path is a directory.
      for (const panel of panelsOf(projectPath)) {
        closeFileTab(panel, projectPath, path)
      }
      revealFolder(projectPath, targetPath, file.root ? { root: file.root } : undefined)
      return false
    }
    update(projectPath, path, {
      error: errorMessage(error),
      missing: errorCode(error) === 'not_found',
    })
    if (opened && !agent && isOutsideProjectError(error)) {
      const explained = await explainFolderLink(projectPath, targetProject, targetPath)
      const now = findFile(projectPath, path)
      // A folder is no file to keep a tab for.
      if (explained && now && !now.dirty && !now.content) {
        for (const panel of panelsOf(projectPath)) closeFileTab(panel, projectPath, path)
      }
    }
    return false
  }
}

/** Reads an open file again after a read failed. */
export function readAgain(projectPath: string, path: string): void {
  void readOpenFile(projectPath, path)
}

/** Shows every SVG as its source, or as its picture, until changed; open ones are read again. */
export function showSvgSource(source: boolean): void {
  useFilesStore.setState({ svgSource: source })
  for (const [projectPath, files] of Object.entries(useFilesStore.getState().open)) {
    for (const file of files) {
      if (isSvgFile(file.relativePath ?? file.path)) void readOpenFile(projectPath, file.path)
    }
  }
}

/** Reads an open media file again for a fresh grant, since main may have dropped its own. */
export function renewOpenFile(projectPath: string, path: string): void {
  void readOpenFile(projectPath, path, true)
}

const MAX_SAVE_MOVE_RETRIES = 3

function saveOnce(projectPath: string, path: string): InFlightSave {
  const key = bufferKey(projectPath, path)
  const existing = inFlightSaves.get(key)
  if (existing) return existing
  const file = findFile(projectPath, path)
  const buffer = getBuffer(projectPath, path)
  if (!file || !file.dirty || file.agent) return { path, promise: Promise.resolve(true) }
  if (!buffer) return { path, promise: Promise.resolve(false) }
  update(projectPath, path, { saving: true, saveError: null })
  const entry: InFlightSave = { path, promise: Promise.resolve(false) }
  entry.promise = (async (): Promise<boolean> => {
    let moveRetries = 0
    let conflictRetried = false
    try {
      for (;;) {
        const attemptedPath = entry.path
        const currentFile = findFile(projectPath, attemptedPath)
        if (!currentFile || !currentFile.dirty || currentFile.agent) {
          if (currentFile?.saving) update(projectPath, attemptedPath, { saving: false })
          return true
        }
        if (getBuffer(projectPath, attemptedPath) !== buffer) return false
        const targetProject = currentFile.root ?? projectPath
        const targetPath = currentFile.relativePath ?? attemptedPath
        const state = buffer.state
        const doc = state.doc
        const text = buffer.serialize ? buffer.serialize(state) : state.sliceDoc()
        const expectedVersion = currentFile.kept ?? buffer.version
        const usedKept = currentFile.kept !== null && currentFile.kept !== buffer.version
        try {
          const written = await host('files.write', {
            projectPath: targetProject,
            path: targetPath,
            text,
            version: expectedVersion,
          })
          invalidateMediaForProject(targetProject)
          invalidateFilePreviewCache({ projectPath: targetProject })
          const latestPath = entry.path
          const latestFile = findFile(projectPath, latestPath)
          // Discard state updates if the tab was closed or reverted while writing.
          if (getBuffer(projectPath, latestPath) !== buffer || !latestFile) return false
          const latestTargetPath = latestFile.relativePath ?? latestPath
          bumpFileReadGen(projectPath, latestPath)
          buffer.version = written.version
          buffer.base = doc
          buffer.markSaved?.(state)
          // Saved while an SVG's picture shows: the picture is read again, at its new version.
          const picture = latestFile.content?.kind === 'media'
          update(projectPath, latestPath, {
            saving: false,
            // Typing during the save left more to save.
            dirty: buffer.isDirty ? buffer.isDirty(buffer.state, doc) : !buffer.state.doc.eq(doc),
            error: null,
            missing: false,
            changedOnDisk: false,
            diskVersion: null,
            diskKind: null,
            kept: null,
            saveError: null,
            ...(!picture && {
              content: {
                kind: 'text',
                path: latestTargetPath,
                size: written.size,
                text,
                version: written.version,
                editable: true,
                ...(latestFile.content?.kind === 'text' &&
                  latestFile.content.encoding && { encoding: latestFile.content.encoding }),
              },
            }),
          })
          if (picture) void readOpenFile(projectPath, latestPath)
          return true
        } catch (error) {
          const latestPath = entry.path
          const latestFile = findFile(projectPath, latestPath)
          if (getBuffer(projectPath, latestPath) !== buffer || !latestFile) return false
          // If the file or a parent folder moved while writing and the old path vanished, retry
          // against the remapped path instead of stranding the tab in saving state.
          if (
            errorCode(error) === 'not_found' &&
            latestPath !== attemptedPath &&
            latestFile.dirty &&
            !latestFile.agent &&
            !latestFile.changedOnDisk &&
            moveRetries < MAX_SAVE_MOVE_RETRIES
          ) {
            moveRetries++
            continue
          }
          if (!latestFile.agent && isDirectoryReadError(error)) {
            update(projectPath, latestPath, {
              saving: false,
              error: null,
              missing: false,
              changedOnDisk: true,
              diskVersion: null,
              diskKind: 'directory',
              kept: null,
              saveError: unverifiableConflictMessage('directory'),
            })
            return false
          }
          if (errorCode(error) === 'conflict') {
            update(projectPath, latestPath, { saving: false, kept: null })
            const refreshed = await readOpenFile(projectPath, latestPath)
            const afterReadPath = entry.path
            const afterReadFile = findFile(projectPath, afterReadPath)
            if (getBuffer(projectPath, afterReadPath) !== buffer || !afterReadFile) return false
            // Retry once against the editor's baseline when an outdated "Keep mine" token caused
            // the conflict and the refresh confirms disk matches buffer.version.
            if (
              usedKept &&
              refreshed &&
              afterReadPath === latestPath &&
              !conflictRetried &&
              afterReadFile.dirty &&
              !afterReadFile.agent &&
              !afterReadFile.changedOnDisk &&
              !afterReadFile.error &&
              !afterReadFile.missing &&
              afterReadFile.kept === null
            ) {
              conflictRetried = true
              update(projectPath, afterReadPath, { saving: true, saveError: null })
              continue
            }
            // The file may have changed back meanwhile; surface an explanation when the host
            // returned no verifiable disk version (legacy host) or the conflict bar did not stay up.
            update(projectPath, afterReadPath, (now) =>
              now.changedOnDisk
                ? now.diskVersion === null
                  ? { saveError: unverifiableConflictMessage(now.diskKind) }
                  : {}
                : { saveError: errorMessage(error) },
            )
            return false
          }
          update(projectPath, latestPath, { saving: false, saveError: errorMessage(error) })
          return false
        }
      }
    } finally {
      const finalKey = bufferKey(projectPath, entry.path)
      if (inFlightSaves.get(finalKey) === entry) inFlightSaves.delete(finalKey)
    }
  })()
  inFlightSaves.set(key, entry)
  return entry
}

/** Saves an open file's edits; false when they are still unsaved. */
export async function saveFile(projectPath: string, path: string): Promise<boolean> {
  let currentPath = path
  for (;;) {
    const active = inFlightSaves.get(bufferKey(projectPath, currentPath))
    if (active) {
      const ok = await active.promise
      currentPath = active.path
      if (!ok) return false
      const after = findFile(projectPath, currentPath)
      if (!after || !after.dirty || after.agent) return true
      if (after.changedOnDisk) return false
      continue
    }
    const file = findFile(projectPath, currentPath)
    if (!file || !file.dirty || file.agent) return true
    if (file.saving || !getBuffer(projectPath, currentPath)) return false
    const started = saveOnce(projectPath, currentPath)
    const ok = await started.promise
    currentPath = started.path
    if (!ok) return false
    const after = findFile(projectPath, currentPath)
    if (!after || !after.dirty || after.agent) return true
    if (after.changedOnDisk) return false
  }
}

/**
 * Auto-saves an open file when leaving the editor, switching tabs, or leaving the window. Skips
 * files with an unresolved disk conflict so external edits are never silently overwritten, and
 * awaits any in-flight save before reporting whether the current document is confirmed saved.
 */
export async function autoSaveFile(projectPath: string, path: string): Promise<boolean> {
  let currentPath = path
  for (;;) {
    const active = inFlightSaves.get(bufferKey(projectPath, currentPath))
    if (active) {
      const ok = await active.promise
      currentPath = active.path
      if (!ok) return false
      continue
    }
    const file = findFile(projectPath, currentPath)
    if (!file || !file.dirty || file.agent) return true
    if (file.changedOnDisk || file.saving || !getBuffer(projectPath, currentPath)) return false
    const started = saveOnce(projectPath, currentPath)
    const ok = await started.promise
    currentPath = started.path
    if (!ok) return false
    const after = findFile(projectPath, currentPath)
    if (!after || !after.dirty || after.agent) return true
    if (after.changedOnDisk) return false
  }
}

/** Drops an open file's edits and shows the file as it is on disk. */
export function discardEdits(projectPath: string, path: string): void {
  const file = findFile(projectPath, path)
  if (!file) return
  const key = bufferKey(projectPath, path)
  bumpFileReadGen(projectPath, path)
  inFlightSaves.delete(key)
  inFlightCopySaves.delete(key)
  dropBuffer(projectPath, path)
  update(projectPath, path, {
    ...fresh(path, null, file.content),
    jump: file.jump,
    resets: file.resets + 1,
  })
  void readOpenFile(projectPath, path)
}

/**
 * Keeps the edits over the change on disk: the next save overwrites that version.
 * Returns false and preserves the conflict notice when the host did not report a verifiable
 * version for the disk file (such as an older remote host reading a binary or oversized file).
 */
export function keepEdits(projectPath: string, path: string): boolean {
  const file = findFile(projectPath, path)
  if (!file || !file.changedOnDisk) return false
  if (file.diskVersion === null) {
    update(projectPath, path, {
      changedOnDisk: true,
      kept: null,
      saveError: unverifiableConflictMessage(file.diskKind),
    })
    return false
  }
  update(projectPath, path, {
    changedOnDisk: false,
    diskVersion: null,
    diskKind: null,
    kept: file.diskVersion,
    saveError: null,
  })
  return true
}

/**
 * Saves an open file's unsaved text into a new sibling file (`name copy.ext`, `name copy 2.ext`,
 * ...) without modifying the conflicted original, then opens the saved copy.
 */
export async function saveEditsAsCopy(projectPath: string, path: string): Promise<string | null> {
  const file = findFile(projectPath, path)
  const buffer = getBuffer(projectPath, path)
  if (!file || !buffer || file.agent || file.saving) return null
  const targetProject = file.root ?? projectPath
  const targetPath = file.relativePath ?? path
  const text = buffer.serialize ? buffer.serialize(buffer.state) : buffer.state.sliceDoc()
  const entry: InFlightCopySave = { path }
  inFlightCopySaves.set(bufferKey(projectPath, path), entry)
  update(projectPath, path, { saving: true, saveError: null })
  try {
    const targetPlatform = resolveFileTargetPlatform(targetProject)
    let created: string | null = null
    for (let n = 1; n <= MAX_SAVE_COPY_ATTEMPTS; n++) {
      const candidate = copyPathFor(targetPath, n, targetPlatform)
      if (candidate === null) {
        throw new Error(i18n.t('files:preview.saveCopyTooLong'))
      }
      try {
        await host('files.create', {
          projectPath: targetProject,
          path: candidate,
          kind: 'file',
        })
        created = candidate
        break
      } catch (error) {
        if (errorCode(error) === 'conflict') continue
        throw error
      }
    }
    if (created === null) {
      throw new Error(i18n.t('files:preview.saveCopyTooMany'))
    }
    // A failed write leaves the new file: by then it may hold another writer's text, or this one's
    // when only the answer was lost, and a delete cannot check for that.
    await host('files.write', {
      projectPath: targetProject,
      path: created,
      text,
      version: EMPTY_FILE_VERSION,
    })
    invalidateMediaForProject(targetProject)
    invalidateFilePreviewCache({ projectPath: targetProject })
    void loadFiles(targetProject, { queue: true })
    const latestPath = entry.path
    if (getBuffer(projectPath, latestPath) === buffer && findFile(projectPath, latestPath)) {
      update(projectPath, latestPath, { saving: false, saveError: null })
    }
    openFile(projectPath, created, null, {
      ...(file.root && { root: file.root }),
      ...(file.sessionId && { sessionId: file.sessionId }),
      fromPanel: true,
    })
    return created
  } catch (error) {
    const latestPath = entry.path
    if (getBuffer(projectPath, latestPath) === buffer && findFile(projectPath, latestPath)) {
      update(projectPath, latestPath, { saving: false, saveError: errorMessage(error) })
    }
    return null
  } finally {
    const finalKey = bufferKey(projectPath, entry.path)
    if (inFlightCopySaves.get(finalKey) === entry) inFlightCopySaves.delete(finalKey)
  }
}

/** The files with unsaved edits, for asking before the app quits. */
export function unsavedFiles(): { projectPath: string; path: string }[] {
  return Object.entries(useFilesStore.getState().open).flatMap(([projectPath, files]) =>
    files.filter((file) => file.dirty).map((file) => ({ projectPath, path: file.path })),
  )
}

/** Saves every file with unsaved edits; false when any is still unsaved. */
export async function saveAll(): Promise<boolean> {
  const results = await Promise.all(unsavedFiles().map((f) => saveFile(f.projectPath, f.path)))
  return results.every(Boolean)
}

/**
 * Reads what the shown tab has again and lists the files, after a change on disk or on focus: now
 * for the user, in the background, or later, when something needs the list.
 */
export function refreshFiles(
  projectPath: string,
  list: 'now' | 'background' | 'later' = 'now',
): void {
  useFilesStore.setState((s) => ({
    refreshTick: { ...s.refreshTick, [projectPath]: (s.refreshTick[projectPath] ?? 0) + 1 },
  }))
  invalidateLinkChecks(projectPath, { keepExisting: true, recheckExisting: true })
  const view = useViewStore.getState()
  const shown = new Map<string, { owner: string; tab: DocTab }>()
  for (const panel of panelsOf(projectPath)) {
    const tab = shownDoc(view, panel)
    if (tab) shown.set(`${projectPath}\0${docKey(tab)}`, { owner: projectPath, tab })
    const fileTab = shownFileTab(view, panel)
    if (fileTab)
      shown.set(`${projectPath}\0${docKey(fileTab)}`, { owner: projectPath, tab: fileTab })
  }
  // Also refresh file and diff tabs opened from this root inside another panel of a multi-folder project.
  for (const [panel, owner] of panelProjects) {
    if (owner === projectPath) continue
    const tab = shownDoc(view, panel)
    if (
      (tab?.kind === 'file' && tab.root === projectPath) ||
      (tab?.kind === 'diff' && tab.repoPath === projectPath)
    ) {
      shown.set(`${owner}\0${docKey(tab)}`, { owner, tab })
    }
    const fileTab = shownFileTab(view, panel)
    if (fileTab?.root === projectPath) {
      shown.set(`${owner}\0${docKey(fileTab)}`, { owner, tab: fileTab })
    }
  }
  for (const { owner, tab } of shown.values()) {
    // The working tree's side of a diff changes with the files.
    if (tab.kind === 'diff' && (tab.ref === null || tab.toWorkingTree)) void readDiff(owner, tab)
    else if (tab.kind === 'file') void readOpenFile(owner, tab.id)
  }
  if (!useFilesStore.getState().byProject[projectPath] && !inFlight.has(projectPath)) return
  if (list === 'later') markList(projectPath)
  else void loadFiles(projectPath, { queue: true, background: list === 'background' })
}

async function readDiff(projectPath: string, target: DiffTarget): Promise<void> {
  const key = diffKey(projectPath, diffId(target))
  const gen = ++nextDiffReadGen
  diffReadGens.set(key, gen)
  const settle = (change: Partial<DiffView>): void => {
    if (diffReadGens.get(key) !== gen) return
    useFilesStore.setState((s) =>
      s.diffs[key] ? { diffs: { ...s.diffs, [key]: { ...s.diffs[key], ...change } } } : {},
    )
  }
  try {
    const { path, oldPath, ref, baseRef, repoPath, toWorkingTree } = target
    settle({
      result: await host('git.fileDiff', {
        projectPath: repoPath ?? projectPath,
        path,
        oldPath,
        ref,
        ...(baseRef ? { baseRef } : {}),
        ...(toWorkingTree ? { toWorkingTree: true } : {}),
      }),
      error: null,
    })
  } catch (error) {
    settle({ error: errorMessage(error) })
  }
}

/** Reads the change a diff tab shows, keeping what it read before until the new one arrives. */
export function showOpenDiff(projectPath: string, target: DiffTarget): void {
  const key = diffKey(projectPath, diffId(target))
  if (!useFilesStore.getState().diffs[key]) {
    useFilesStore.setState((s) => ({ diffs: { ...s.diffs, [key]: { result: null, error: null } } }))
  }
  void readDiff(projectPath, target)
}

/** Reloads an open diff tab and resolves once the updated diff is stored. */
export function reloadOpenDiff(projectPath: string, target: DiffTarget): Promise<void> {
  const key = diffKey(projectPath, diffId(target))
  if (!useFilesStore.getState().diffs[key]) {
    useFilesStore.setState((s) => ({ diffs: { ...s.diffs, [key]: { result: null, error: null } } }))
  }
  return readDiff(projectPath, target)
}

/**
 * Shows a file's change in a diff tab of the side panel in view: the tab it has, or for a
 * `preview` open the preview tab's place, else a new tab.
 */
export function openDiff(projectPath: string, target: DiffTarget, options?: OpenDocOptions): void {
  const {
    path,
    oldPath,
    ref,
    baseRef,
    prUrl,
    prBase,
    prHead,
    projectFile,
    repoPath,
    toWorkingTree,
  } = target
  const tab: Extract<DocTab, { kind: 'diff' }> = {
    kind: 'diff',
    id: diffId(target),
    path,
    oldPath,
    ref,
    ...(toWorkingTree ? { toWorkingTree: true } : {}),
    ...(baseRef && { baseRef }),
    ...(prUrl && { prUrl }),
    ...(prBase && { prBase }),
    ...(prHead && { prHead }),
    projectFile,
    ...(repoPath && { repoPath }),
    preview: options?.preview ?? false,
  }
  const botId = activeBotPageId(useViewStore.getState().main)
  if (botId) {
    const routed = openDiffOnBotPage(botId, projectPath, tab)
    if (routed.kind !== 'work-session') return
    notePanel(routed.sessionId, routed.projectPath)
    const replaced = openDoc(routed.sessionId, tab, options)
    if (replaced) release(routed.sessionId, routed.projectPath, replaced)
    showOpenDiff(routed.projectPath, target)
    return
  }
  const panel = panelIn(projectPath, options?.fromPanel === true)
  if (!panel) return
  notePanel(panel, projectPath)
  const replaced = openDoc(panel, tab, options)
  if (replaced) release(panel, projectPath, replaced)
  showOpenDiff(projectPath, target)
}

// A burst of changes refreshes once. Only a list a view shows is read again; the others wait
// until one shows them.
const REFRESH_DELAY_MS = 300
// The host already waits for a burst on disk to settle.
const CHANGED_DELAY_MS = 50
const timers = new Map<string, { id: ReturnType<typeof setTimeout>; lists: boolean }>()

/** Refreshes the project after `delay`; without `lists`, the list itself waits until needed. */
function refreshSoon(projectPath: string, delay: number, lists = true): void {
  if (!isTrackedRoot(projectPath)) {
    if (useFilesStore.getState().byProject[projectPath] || inFlight.has(projectPath)) {
      markList(projectPath)
    }
    invalidateLinkChecks(projectPath, { keepExisting: true, recheckExisting: true })
    return
  }
  const pending = timers.get(projectPath)
  clearTimeout(pending?.id)
  const reads = lists || pending?.lists === true
  const id = setTimeout(() => {
    timers.delete(projectPath)
    refreshFiles(projectPath, reads ? 'background' : 'later')
  }, delay)
  timers.set(projectPath, { id, lists: reads })
}

/**
 * Something in the project changed on disk, but not which file. While a session works there its
 * own tools say more, so the media they show waits for the end of the turn.
 */
function projectMediaChanged(projectPath: string): void {
  const working = Object.values(useSessionsStore.getState().byId).some(
    (summary) =>
      isActivelyRunning(summary) &&
      (summary.projectPath === projectPath || sessionFolder(summary) === projectPath),
  )
  if (working) markProjectMediaStale(projectPath)
  else invalidateMediaForProject(projectPath)
}

/**
 * A session's turn ended: the lists of the folders it `worked` in and of those a view shows are
 * read again, the others once they are needed, and the media its tools may have changed is checked
 * once. `followed` when its thread is loaded here, which has noted those tools; otherwise the turn
 * may have written anything.
 */
export function sessionTurnEnded(
  sessionId: string,
  folders: Iterable<string>,
  followed: boolean,
  worked: ReadonlySet<string> | null = null,
): void {
  const paths = [...folders]
  if (!followed) markSessionMediaStale(sessionId, paths)
  for (const projectPath of paths) {
    notifyProjectMediaListeners(projectPath)
    invalidateFilePreviewCache({ projectPath })
    const lists = !worked || worked.has(projectPath) || isListShown(projectPath)
    refreshSoon(projectPath, CHANGED_DELAY_MS, lists)
  }
  recheckStaleMedia()
}

/** The host saw the project's folder change on disk, in a repository or not. */
export function filesChanged(projectPath: string): void {
  projectMediaChanged(projectPath)
  invalidateFilePreviewCache({ projectPath })
  refreshSoon(projectPath, CHANGED_DELAY_MS)
}

/** Refreshes `repoPath` and any cached or watched ancestor folder containing that nested repository. */
function notifyGitPathChanged(repoPath: string, lists: boolean): void {
  const targets = new Set<string>([repoPath])
  for (const watched of watchers.keys()) {
    if (isPathWithinRepo(repoPath, watched)) targets.add(watched)
  }
  for (const active of activeSessions.keys()) {
    if (isPathWithinRepo(repoPath, active)) targets.add(active)
  }
  for (const cached of Object.keys(useFilesStore.getState().byProject)) {
    if (isPathWithinRepo(repoPath, cached)) targets.add(cached)
  }
  for (const loading of inFlight.keys()) {
    if (isPathWithinRepo(repoPath, loading)) targets.add(loading)
  }
  for (const target of targets) {
    projectMediaChanged(target)
    invalidateFilePreviewCache({ projectPath: target })
    refreshSoon(target, REFRESH_DELAY_MS, lists)
  }
}

// A working-tree git status change means files on disk may have changed after an agent's or
// user's edit; metadata-only refreshes (timestamps, upstream fetch counts, stale errors) are
// ignored so idle repositories do not re-scan large remote file trees. Line counts alone name no
// new file, but hide one untracked file that took the place of another, so the list is marked.
useGitStore.subscribe((state, previous) => {
  for (const [projectPath, status] of Object.entries(state.status)) {
    const before = previous.status[projectPath]
    if (shouldRefreshFilesForGitStatus(before, status)) {
      notifyGitPathChanged(projectPath, !onlyLineCountsChanged(before, status))
    }
  }
})

// Main asks before quitting with unsaved files, so it hears of every change to them.
let reported = ''
useFilesStore.subscribe(() => {
  const files = unsavedFiles()
  const key = JSON.stringify(files)
  if (key === reported) return
  reported = key
  window.kettu.app?.setUnsaved(files)
})
