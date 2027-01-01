// The artifacts of every project, as the host serves them: the store the interface and the
// artifacts service call, the watches that count viewers, and the purge of Recently deleted.
// The records and files belong to the thread worker; this side only reads the files.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isStrictDeclaration } from '@shared/artifact-capabilities'
import type {
  CommentAnchor,
  CommentAuthor,
  CommentBatch,
  CommentThread,
  SentThreadScope,
} from '@shared/artifact-comments'
import { ARTIFACT_ENTRY, DISK_FILE_BYTES, isHtmlPath } from '@shared/artifact-files'
import { CANVAS_FILE, CANVAS_LIMITS, parseCanvasDoc } from '@shared/canvas-doc'
import { DOCUMENT_ENTRY, findDocumentAnchor } from '@shared/artifact-document-anchors'
import { findAnchor, startTagAt } from '@shared/artifact-source'
import {
  ARTIFACT_KEEP_DELETED_MS,
  CONTENT_MISSING,
  type ArtifactDoing,
  type ArtifactFocus,
  type ArtifactPiece,
  type ArtifactSession,
  type ArtifactWriting,
  type ArtifactWritingPlace,
  type ArtifactState,
  type VersionSummary,
} from '@shared/artifacts'
import type { ArtifactTypeInfo } from '@shared/artifact-types'
import type { CanvasEvent } from '@shared/artifact-canvas'
import type { ArtifactBrief } from '@shared/host-control'
import { withParamValues, type ParamValue } from '@shared/artifact-params'
import { compareVersions, type ArtifactChanges } from '@shared/artifact-changes'
import { DIAGRAM_FILE } from '@shared/diagram/format'
import { HostError } from '../errors'
import { t, tEnglish } from '../i18n'
import type { LogFn } from '../storage'
import { ThreadStoreError, type ThreadStore } from '../threads/store'
import { contentPath, versionKey } from './content'
import { editElement, EditError, type ElementChange } from './element-edit'
import { newArtifactId, ulid } from './ids'
import { CommentBatchTracker } from './comment-batches'
import { LiveCanvases, type DetachedCanvas } from './live-canvas'
import { ViewerEdits } from './viewer-edits'
import { currentNodeAnchors } from './node-anchors'
import { countPages } from './pages'
import type {
  ArtifactCallName,
  ArtifactCalls,
  ArtifactRecord,
  FileChange,
  StoredFile,
  StoredSummary,
  VersionRecord,
} from './model'
import type { Declaration, RuntimeCallName, RuntimeCalls } from './runtime/calls'

const FIRST_PURGE_MS = 60_000
const PURGE_EVERY_MS = 24 * 60 * 60 * 1000
/** Comparisons kept; versions never change, so each pair is worked out once while it is here. */
const KEPT_CHANGES = 200

export type ArtifactErrorCode = 'not_found' | 'deleted' | 'conflict'

/**
 * A call the store refused. `not_found`: no such artifact or version within reach. `deleted`: it
 * is in Recently deleted. `conflict`: it is not in the state the call assumed, such as a
 * `baseVersion` that is not the latest; `state` says what it is. On the port the first is
 * `not_found` and the others `conflict`, with the state as data.
 */
export class ArtifactError extends HostError {
  constructor(
    readonly reason: ArtifactErrorCode,
    message: string,
    readonly state: ArtifactState | null,
    /** The message in English, for agents and pages; `message` is in the user's language. */
    readonly english: string = message,
  ) {
    super(reason === 'not_found' ? 'not_found' : 'conflict', message, state ?? undefined)
    this.name = 'ArtifactError'
  }
}

export interface ArtifactActivity {
  id: string
  viewers: number
  sessions: ArtifactSession[]
  /** The canvas page each port shows, where it said. */
  pages: ReadonlyMap<string, string | null>
}

export interface ArtifactStoreDeps {
  threads: ThreadStore | null
  contentDir: string
  log: LogFn
  /** The list changed: an artifact came or went, was renamed or has a new version. */
  changed(): void
  /** A new version, for the ports watching the artifact. */
  version(portIds: Iterable<string>, id: string, version: number): void
  /** A new version of an artifact, whoever made it and whether or not anyone watches it. */
  versioned?(id: string, version: number): void
  activity(portIds: Iterable<string>, activity: ArtifactActivity): void
  /** Its comments changed, for the ports watching the artifact. */
  comments?(portIds: Iterable<string>, id: string): void
  /** A comment batch started, finished, or stopped, broadcast so off-screen viewers can react. */
  commentBatch?(id: string, batch: CommentBatch): void
  /** Cancels a running session turn when the user clicks Stop on a running comment batch. */
  cancelSession?(sessionId: string): Promise<void>
  /** Removes any queued prompt bound to `batchId` from `sessionId` when stopping a queued batch. */
  removeQueuedCommentBatch?(sessionId: string, batchId: string): boolean
  /** Whether a session currently has a running turn (used for restart reconciliation & queueing). */
  isSessionRunning?(sessionId: string): boolean
  /** Whether a session currently has queued messages waiting for a next turn. */
  hasQueuedMessages?(sessionId: string): boolean
  /** Exact comment batch ids owned by the session's currently running turn. */
  runningCommentBatchIds?(sessionId: string): ReadonlySet<string>
  /** Exact comment batch ids waiting in the session's prompt queue (including when paused). */
  queuedCommentBatchIds?(sessionId: string): ReadonlySet<string>
  /** Whether the session's prompt queue is currently paused. */
  isQueuePaused?(sessionId: string): boolean
  /** Whether a `sessions.queue` request with `requestId` was already delivered to `sessionId`. */
  wasRequestDelivered?(sessionId: string, requestId: string): Promise<boolean>
  /** The owner's seen version of it moved, for every port, since every device lists it. */
  seen?(id: string, version: number): void
  /**
   * Where agents write it now moved, for every port, so a card in a thread follows it without
   * watching the artifact; null once none writes it.
   */
  writing?(id: string, writing: ArtifactWritingPlace | null): void
  /** The daily purge ran: what is kept about artifacts elsewhere can forget those gone. */
  purged?(): Promise<void>
  /** The last port watching the artifact stopped. */
  unwatched?(id: string): void
  /** A canvas being worked on changed, for the ports watching the artifact. */
  canvas?(portIds: Iterable<string>, event: CanvasEvent): void
  /** Asks a window on the port to save the edits its viewers hold, in no version yet. */
  saveEdits?(portId: string, request: { id: string; client: string; ask: number }): void
  /** How long the windows asked to save are waited for. */
  editsWaitMs?: number
  /** How long a canvas stays quiet before the user's changes on it become a version. */
  canvasQuietMs?: number
  /** Initial retry backoff delay for failed live canvas saves. */
  canvasRetryMs?: number
  /** Initial active Kettu account id for ownership and isolation; null when signed out. */
  initialAccountId?: string | null
  /** Fired when the active Kettu account changes, after local watches and caches are cleared. */
  accountChanged?(): void
  now?: () => number
  purgeEveryMs?: number
}

/**
 * Where a call reaches. A session's is its project, or its scratch folder: the artifacts there,
 * outside Recently deleted, are all that exist for it. Without one, the call is the user's and
 * reaches every artifact.
 */
export interface Reach {
  project?: string
}

/**
 * The session whose running turn makes a call, which then counts as using the artifact until the
 * turn ends. `current` says, once the call has done its work, whether that same turn still runs:
 * one that ended meanwhile already cleared what it used.
 */
export interface SessionTurn {
  session: string
  current(): boolean
}

/** The turn of a session that reads an artifact, which then counts as reading it. */
export interface Reading {
  reader?: SessionTurn
  /** The file it read, for its pointer. */
  focus?: ArtifactFocus
}

export interface Editing {
  editor?: SessionTurn
  /** What it changed, for its pointer. */
  focus?: ArtifactFocus
  doing?: ArtifactDoing
}

/** A version as the store reads it: the artifact, the version and its files. */
export interface FoundVersion {
  artifact: ArtifactRecord
  version: VersionRecord
  files: StoredFile[]
  /** The version's type and format; null for a plain artifact. */
  type: ArtifactTypeInfo | null
}

/** A file of a version as main and the remote host serve it: where its bytes lie on disk. */
export interface ContentFile {
  path: string
  file: string
  size: number
}

export function versionSummary(record: VersionRecord): VersionSummary {
  const { version, createdAt, author, note, size, batchId } = record
  return { version, createdAt, author, note, size, ...(batchId ? { batchId } : {}) }
}

/** How often a streaming write's place and text reach the viewers at most. */
const WRITING_EVERY_MS = 80

export class ArtifactStore {
  /** The watches of each artifact, counted per port, since one window can show it twice. */
  private readonly watches = new Map<string, Map<string, number>>()
  /** The sessions using each artifact, in the order they started, and whether each edits it. */
  private readonly users = new Map<
    string,
    Map<
      string,
      {
        editing: boolean
        last: { doing: ArtifactDoing; focus: ArtifactFocus } | null
        held: ArtifactPiece[]
        writing: ArtifactWriting | null
      }
    >
  >()
  /** The artifacts whose writers' places are sent at the next tick, while their text streams. */
  private readonly soon = new Map<string, ReturnType<typeof setTimeout>>()
  /** The writing place each artifact's ports last heard of, so only a move is sent. */
  private readonly writingSent = new Map<string, string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  /** The canvas page each port shows each artifact at. */
  private readonly views = new Map<string, Map<string, string | null>>()
  /** The canvas documents clients are working on, with their changes not yet in a version. */
  readonly canvases: LiveCanvases
  /** The edits open viewers hold, not yet in a version. */
  readonly edits: ViewerEdits
  /** Tracks comment batches and infers which comment thread an agent is working on. */
  readonly commentBatchesTracker: CommentBatchTracker
  private readonly compared = new Map<string, Promise<ArtifactChanges | null>>()
  /** Highest version notified per artifact so delayed post-write work never sends older versions. */
  private readonly notifiedVersion = new Map<string, number>()
  private currentAccountId: string | null
  /** Monotonically incremented on every account switch so stale writes skip notifications. */
  private accountEpoch = 0
  /** Serialized chain of pending outgoing account-change canvas flushes. */
  private accountTransition: Promise<void> | null = null

  constructor(private readonly deps: ArtifactStoreDeps) {
    this.currentAccountId = deps.initialAccountId ?? null
    this.canvases = new LiveCanvases(this, {
      log: deps.log,
      ports: (id) => this.watchers(id),
      send: (ports, event) => deps.canvas?.(ports, event),
      ...(deps.canvasQuietMs !== undefined ? { quietMs: deps.canvasQuietMs } : {}),
      ...(deps.canvasRetryMs !== undefined ? { retryMs: deps.canvasRetryMs } : {}),
    })
    this.edits = new ViewerEdits({
      ask: (portId, request) => deps.saveEdits?.(portId, request),
      now: () => this.now(),
      ...(deps.editsWaitMs !== undefined ? { waitMs: deps.editsWaitMs } : {}),
    })
    this.commentBatchesTracker = new CommentBatchTracker({
      call: (name, params) => this.call(name, params),
      get: (id) => this.get(id),
      bytes: (found, file) => this.bytes(found, file),
      threads: (id) => this.threads(id),
      account: () => this.currentAccountId,
      now: () => this.now(),
      commented: (id) => this.commented(id),
      sendActivity: (id) => this.sendActivity(id),
      batchUpdated: (id, batch) => deps.commentBatch?.(id, batch),
      cancelSession: deps.cancelSession,
      removeQueuedCommentBatch: deps.removeQueuedCommentBatch,
      isSessionRunning: deps.isSessionRunning,
      hasQueuedMessages: deps.hasQueuedMessages,
      runningCommentBatchIds: deps.runningCommentBatchIds,
      queuedCommentBatchIds: deps.queuedCommentBatchIds,
      isQueuePaused: deps.isQueuePaused,
      wasRequestDelivered: deps.wasRequestDelivered,
    })
  }

  /** The Kettu account id currently scoping artifact visibility and ownership, or null. */
  account(): string | null {
    return this.currentAccountId
  }

  /** Waits until any in-flight outgoing account-change canvas flushes have settled. */
  async waitForAccountReady(): Promise<void> {
    while (true) {
      const pending = this.accountTransition
      if (!pending) return
      await pending
      if (this.accountTransition === pending) return
    }
  }

  /**
   * Switches the active Kettu account id. Immediately scopes all subsequent calls to the new
   * account, detaches and flushes dirty live canvases under the outgoing account's ownership
   * before subsequent reads or writes proceed, clears in-memory diff/watch/writer state from the
   * previous account, and notifies clients so lists and open views update without restarting.
   */
  setAccount(accountId: string | null): Promise<void> {
    if (accountId === this.currentAccountId) return this.accountTransition ?? Promise.resolve()
    const previousAccountId = this.currentAccountId
    this.currentAccountId = accountId
    this.accountEpoch += 1
    this.compared.clear()
    this.notifiedVersion.clear()
    for (const timer of this.soon.values()) clearTimeout(timer)
    this.soon.clear()
    this.users.clear()
    this.commentBatchesTracker.clear()
    const activeWriting = [...this.writingSent.keys()]
    this.writingSent.clear()
    const watched = [...this.watches.keys()]
    this.watches.clear()
    this.views.clear()
    const detached: DetachedCanvas[] = this.canvases.detachForAccountChange(previousAccountId)
    for (const id of activeWriting) this.deps.writing?.(id, null)
    for (const id of watched) this.deps.unwatched?.(id)
    this.deps.changed()
    this.deps.accountChanged?.()
    if (
      this.accountTransition === null &&
      detached.length === 0 &&
      !this.canvases.hasRetainedFor(accountId)
    ) {
      return Promise.resolve()
    }
    const previous = this.accountTransition ?? Promise.resolve()
    const transition = previous.then(async () => {
      if (detached.length > 0) await this.canvases.flushDetached(detached)
      await this.canvases.flushRetainedForAccount(accountId)
    })
    const settled = transition.then(
      () => undefined,
      () => undefined,
    )
    this.accountTransition = settled
    void settled.then(() => {
      if (this.accountTransition === settled) this.accountTransition = null
    })
    return settled
  }

  /** Flushes any pending account-change writes and every dirty live canvas. */
  async flush(): Promise<void> {
    await this.waitForAccountReady()
    await this.canvases.flushAll()
  }

  /**
   * Backfills reliable Kettu account ownership onto unowned artifacts (e.g. from legacy Kettu
   * publish records or when an unowned local artifact is published to Kettu). Never overwrites
   * existing ownership.
   */
  async claimOwners(owners: readonly { id: string; accountId: string }[]): Promise<number> {
    if (owners.length === 0 || !this.deps.threads) return 0
    const { changed } = await this.call('claimOwners', { owners: [...owners] })
    if (changed > 0) this.deps.changed()
    return changed
  }

  async claimOwner(id: string, accountId: string): Promise<boolean> {
    return (await this.claimOwners([{ id, accountId }])) > 0
  }

  /** Opaque ids of artifacts owned by another Kettu account and hidden from the current account. */
  hiddenIds(): Promise<string[]> {
    return this.call('hiddenIds', { accountId: this.currentAccountId })
  }

  /** Every artifact in storage with its owner, for main's sharing reconcile. */
  briefs(): Promise<ArtifactBrief[]> {
    return this.call('briefs', {})
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private async callRaw<K extends ArtifactCallName>(
    name: K,
    params: ArtifactCalls[K]['params'],
  ): Promise<ArtifactCalls[K]['result']> {
    const { threads } = this.deps
    if (!threads) throw new HostError('internal', t('artifacts.needDatabase'))
    return this.refused(() => threads.artifact(name, params))
  }

  private async call<K extends ArtifactCallName>(
    name: K,
    params: ArtifactCalls[K]['params'],
  ): Promise<ArtifactCalls[K]['result']> {
    await this.waitForAccountReady()
    return this.callRaw(name, params)
  }

  /**
   * Reads a version, the latest by default, under an explicit account id without waiting on `accountTransition`.
   * Used by `LiveCanvases` after awaiting readiness or while flushing an outgoing account.
   */
  getForAccount(
    id: string,
    accountId: string | null,
    { project, version }: Reach & { version?: number } = {},
  ): Promise<FoundVersion> {
    return this.callRaw('get', {
      id,
      version: version ?? null,
      project: project ?? null,
      accountId,
    })
  }

  /**
   * Writes a new version under an explicit account id without waiting on `accountTransition`.
   * Emits version notifications only when appropriate for the active account.
   */
  async writeForAccount(
    accountId: string | null,
    input: {
      id: string
      baseVersion: number
      changes: FileChange[]
      pages: number
      author: string | null
      note: string | null
    },
    options: { notify: 'if-active' | 'if-visible'; ownerAccountId?: string | null },
  ): Promise<{ version: number }> {
    checkCanvasFileSize(input.changes)
    const epoch = this.accountEpoch
    const { version } = await this.callRaw('write', {
      ...input,
      project: null,
      accountId,
      at: this.now(),
    })
    if (options.notify === 'if-active') {
      if (this.accountEpoch === epoch) this.versioned(input.id, version)
    } else if (
      options.ownerAccountId === null ||
      this.currentAccountId === options.ownerAccountId
    ) {
      this.versioned(input.id, version)
    }
    return { version }
  }

  /**
   * A call on the page runtime's tables beside the artifacts: a version's declaration, the data
   * and the consents. Fails as the artifact calls do, and `invalid` or `too_large` as the
   * ThreadStoreError of a write of data that does not apply or fit.
   */
  async runtime<K extends RuntimeCallName>(
    name: K,
    params: RuntimeCalls[K]['params'],
  ): Promise<RuntimeCalls[K]['result']> {
    const { threads } = this.deps
    if (!threads) throw new HostError('internal', t('artifacts.needDatabase'))
    const accountId = this.currentAccountId
    await this.waitForAccountReady()
    const scoped =
      params === undefined
        ? ({ accountId } as RuntimeCalls[K]['params'])
        : ({ ...params, accountId } as RuntimeCalls[K]['params'])
    return this.refused(() => threads.runtime(name, scoped))
  }

  private async refused<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (
        error instanceof ThreadStoreError &&
        (error.code === 'not_found' || error.code === 'deleted' || error.code === 'conflict')
      ) {
        throw new ArtifactError(error.code, error.message, error.data ?? null, error.english)
      }
      throw error
    }
  }

  /**
   * The purge, which keeps the database busy and nobody waits for, once the app has long opened
   * and every 24 hours, until `stop`.
   */
  start(): void {
    if (this.timer) return
    void this.commentBatchesTracker.reconcile()
    this.timer = setTimeout(() => {
      void this.purge()
      this.timer = setInterval(() => void this.purge(), this.deps.purgeEveryMs ?? PURGE_EVERY_MS)
      this.timer.unref?.()
    }, FIRST_PURGE_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** Removes what has been in Recently deleted for 30 days, and the files no version names. */
  async purge(): Promise<void> {
    if (!this.deps.threads) return
    try {
      const before = this.now() - ARTIFACT_KEEP_DELETED_MS
      const { artifacts, files } = await this.call('purge', { before })
      if (artifacts > 0 || files > 0) {
        this.deps.log('info', `Purged ${artifacts} artifacts and ${files} content files`)
      }
      if (artifacts > 0) this.deps.changed()
      await this.deps.purged?.()
    } catch (error) {
      this.deps.log('warn', `The artifact purge failed: ${(error as Error).message}`)
    }
  }

  // Reading.

  /** Newest first. Recently deleted is the user's alone, by when each artifact went. */
  async list(reach: { project: string } | { deleted?: boolean } = {}): Promise<StoredSummary[]> {
    const listed = await this.call(
      'list',
      'project' in reach
        ? { project: reach.project, accountId: this.currentAccountId }
        : { project: null, deleted: reach.deleted ?? false, accountId: this.currentAccountId },
    )
    return listed.map((artifact) => {
      const writing = this.writingPlace(artifact.id)
      return { ...artifact, editing: this.editing(artifact.id), ...(writing ? { writing } : {}) }
    })
  }

  /** The artifact and one of its versions, the latest by default, with the version's files. */
  get(id: string, { version, project }: Reach & { version?: number } = {}): Promise<FoundVersion> {
    return this.call('get', {
      id,
      version: version ?? null,
      project: project ?? null,
      accountId: this.currentAccountId,
    })
  }

  /** As `get`, which counts as the reader's reading it. */
  async read(
    id: string,
    reach: Reach & { version?: number } & Reading = {},
  ): Promise<FoundVersion> {
    const { reader, focus, ...rest } = reach
    const found = await this.get(id, rest)
    this.used(id, reader, false, focus ? { doing: 'read', focus } : undefined)
    return found
  }

  /** The bytes of a file of a version. */
  async bytes(found: FoundVersion, file: StoredFile): Promise<Buffer> {
    try {
      return await readFile(contentPath(this.deps.contentDir, file.hash))
    } catch (error) {
      const message = `${file.path} of ${found.artifact.id} version ${found.version.version} cannot be read: ${(error as Error).message}`
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HostError('internal', message, { reason: CONTENT_MISSING })
      }
      throw new Error(message, { cause: error })
    }
  }

  /** The text of the version's entry page, which the viewer and the page count read. */
  async entryText(found: FoundVersion): Promise<string> {
    const entry = found.files.find((file) => file.path === ARTIFACT_ENTRY)
    if (!entry) throw new Error(`${found.artifact.id} has no ${ARTIFACT_ENTRY}`)
    return (await this.bytes(found, entry)).toString('utf8')
  }

  /** Newest first. */
  async versions(id: string, { project, reader }: Reach & Reading = {}): Promise<VersionRecord[]> {
    const records = await this.call('versions', {
      id,
      project: project ?? null,
      accountId: this.currentAccountId,
    })
    this.used(id, reader, false)
    return records
  }

  /**
   * What changed from version `from` to `to` of the artifact, any two of its versions, as every
   * client works it out: null when nothing did.
   */
  changes(
    id: string,
    from: number,
    to: number,
    { project }: Reach = {},
  ): Promise<ArtifactChanges | null> {
    // A session reaches only its project's artifacts, and each account sees only its own.
    const key = `${this.currentAccountId ?? ''}\0${project ?? ''}\0${id}\0${from}\0${to}`
    const known = this.compared.get(key)
    if (known) return known
    const reach = project ? { project } : {}
    const run = Promise.all([
      this.get(id, { ...reach, version: from }),
      this.get(id, { ...reach, version: to }),
    ]).then(([before, after]) => {
      const found = new Map([
        [from, before],
        [to, after],
      ])
      const version = (of: FoundVersion) => ({
        version: of.version.version,
        files: of.files,
        type: of.type?.name ?? null,
      })
      return compareVersions(version(before), version(after), async (n, path) => {
        const of = found.get(n)!
        const file = of.files.find((f) => f.path === path)
        if (!file) throw new Error(`${id} version ${n} has no ${path}`)
        return (await this.bytes(of, file)).toString('utf8')
      })
    })
    this.compared.set(key, run)
    if (this.compared.size > KEPT_CHANGES) this.compared.delete(this.compared.keys().next().value!)
    // A failed comparison, such as of a version not there yet, is tried again next time.
    run.catch(() => this.compared.delete(key))
    return run
  }

  /** Whether the latest version declares capabilities that require a strict offline policy. */
  async isStrict(id: string): Promise<boolean> {
    const latest = await this.runtime('declaration', { id, project: null, version: null })
    return isStrictDeclaration(latest.capabilities)
  }

  /**
   * The files of a version, the latest by default, for main and the remote host to serve; with the
   * artifact's title, the key its thumbnail is kept under, and whether its pages load from their
   * own origin alone, as the latest version's declaration says.
   */
  async content(
    id: string,
    version?: number,
  ): Promise<{
    version: number
    title: string
    key: string
    strict: boolean
    files: ContentFile[]
    type: ArtifactTypeInfo | null
    ownerAccountId: string | null
  }> {
    const [found, latest] = await Promise.all([
      this.get(id, version === undefined ? {} : { version }),
      this.runtime('declaration', { id, project: null, version: null }),
    ])
    const key = versionKey(found.files)
    return {
      version: found.version.version,
      title: found.artifact.title,
      type: found.type,
      ownerAccountId: found.artifact.ownerAccountId,
      // A typed version's thumbnail is its viewer's, which a new format's viewer draws anew.
      key: found.type
        ? createHash('sha256')
            .update(`${key}\0${found.type.name}\0${found.type.format}`, 'utf8')
            .digest('hex')
        : key,
      strict: isStrictDeclaration(latest.capabilities),
      files: found.files.map((file) => ({
        path: file.path,
        file: contentPath(this.deps.contentDir, file.hash),
        size: file.size,
      })),
    }
  }

  // Writing.

  /** A new artifact in the session's project, at version 1, written by that session. */
  async create(
    input: {
      project: string
      sessionId: string
      title: string
      files: { path: string; data: Uint8Array }[]
      pages: number
      note: string | null
      declaration?: Declaration
      type?: ArtifactTypeInfo | null
    } & Editing,
  ): Promise<{ id: string; version: number }> {
    const { editor, ...rest } = input
    checkCanvasFileSize(input.files, input.type)
    const at = this.now()
    const id = newArtifactId(at)
    const { version } = await this.call('create', {
      ...rest,
      id,
      at,
      ownerAccountId: this.currentAccountId,
    })
    // A new artifact is all its turn's.
    this.used(id, editor, true, undefined, [{ kind: 'whole' }])
    this.deps.changed()
    return { id, version }
  }

  /**
   * A new version from `baseVersion`, which must be the latest: its files with `changes` made, the
   * others as they were. `author` null is the user, whose window `client` names where it is known.
   */
  async write(
    input: {
      id: string
      baseVersion: number
      changes: FileChange[]
      pages: number
      author: string | null
      note: string | null
      declaration?: Declaration
      type?: ArtifactTypeInfo | null
      unchecked?: string[]
      client?: string
    } & Reach &
      Editing,
  ): Promise<{ version: number }> {
    const { project, editor, focus, doing, client, ...rest } = input
    checkCanvasFileSize(input.changes, input.type)
    const accountId = this.currentAccountId
    const epoch = this.accountEpoch
    const batchId =
      input.author !== null
        ? this.commentBatchesTracker.runningBatchId(input.id, input.author)
        : null
    const { version } = await this.call('write', {
      ...rest,
      ...(batchId !== null ? { batchId } : {}),
      project: project ?? null,
      accountId,
      at: this.now(),
    })
    if (this.accountEpoch !== epoch) return { version }
    const pieces = editor ? await this.written(input.id, version) : []
    if (this.accountEpoch !== epoch) return { version }
    this.used(
      input.id,
      editor,
      true,
      focus ? { doing: doing ?? 'write', focus } : undefined,
      pieces,
    )
    if (client !== undefined) this.edits.landed(input.id, client)
    this.versioned(input.id, version)
    return { version }
  }

  /** An earlier version again as the newest, from `baseVersion`, which must be the latest. */
  async restore(
    input: {
      id: string
      version: number
      baseVersion: number
      author: string | null
      note?: string | null
    } & Reach &
      Editing,
  ): Promise<{ version: number }> {
    const { project, note, editor, ...rest } = input
    const accountId = this.currentAccountId
    const epoch = this.accountEpoch
    const { version } = await this.canvases.restoring(rest, project, (baseVersion) => {
      if (this.accountEpoch !== epoch) {
        throw new HostError('conflict', 'Live canvas state was reset')
      }
      return this.callRaw('restore', {
        ...rest,
        baseVersion,
        project: project ?? null,
        accountId,
        note: note ?? null,
        at: this.now(),
      })
    })
    if (this.accountEpoch !== epoch) return { version }
    const pieces = editor ? await this.written(input.id, version) : []
    if (this.accountEpoch !== epoch) return { version }
    this.used(input.id, editor, true, undefined, pieces)
    this.versioned(input.id, version)
    return { version }
  }

  private versioned(id: string, version: number): void {
    this.deps.changed()
    const highest = this.notifiedVersion.get(id) ?? 0
    if (version <= highest) return
    this.notifiedVersion.set(id, version)
    const ports = this.watches.get(id)
    if (ports) this.deps.version(ports.keys(), id, version)
    this.canvases.versioned(id)
    this.deps.versioned?.(id, version)
  }

  /**
   * The owner has `version` open in a viewer, on any of their devices. Returns the version now
   * recorded as seen, which only moves forward and never past the latest.
   */
  async see(id: string, version: number): Promise<number | null> {
    const { seen, changed } = await this.call('see', {
      id,
      version,
      accountId: this.currentAccountId,
    })
    if (changed && seen !== null) this.deps.seen?.(id, seen)
    return seen
  }

  /** Changes the title, which is not versioned. */
  async rename(
    id: string,
    title: string,
    { project, editor }: Reach & Editing = {},
  ): Promise<void> {
    await this.call('rename', {
      id,
      title,
      project: project ?? null,
      accountId: this.currentAccountId,
    })
    this.used(id, editor, true)
    this.deps.changed()
  }

  /** Moves the artifact to Recently deleted, until `purgeAt`. */
  async delete(
    id: string,
    { project }: Reach = {},
  ): Promise<{ deletedAt: number; purgeAt: number }> {
    const accountId = this.currentAccountId
    const epoch = this.accountEpoch
    const { deletedAt, changed } = await this.canvases.beforeDelete(id, project, () => {
      if (this.accountEpoch !== epoch) {
        throw new HostError('conflict', 'Live canvas state was reset')
      }
      return this.callRaw('delete', {
        id,
        project: project ?? null,
        accountId,
        at: this.now(),
      })
    })
    if (changed && this.accountEpoch === epoch) this.deps.changed()
    return { deletedAt, purgeAt: deletedAt + ARTIFACT_KEEP_DELETED_MS }
  }

  /** Brings the artifact back from Recently deleted; the user's alone. */
  async undelete(id: string): Promise<void> {
    const { changed } = await this.call('undelete', { id, accountId: this.currentAccountId })
    if (!changed) return
    this.deps.changed()
    this.canvases.undeleted(id)
  }

  /** Removes an artifact in Recently deleted for good; the user's alone. */
  async erase(id: string): Promise<void> {
    await this.call('erase', { id, accountId: this.currentAccountId })
    this.notifiedVersion.delete(id)
    await this.canvases.discard(id)
    this.deps.changed()
  }

  /** Refuses a write to an artifact that is in Recently deleted. */
  refuseDeleted(found: FoundVersion): void {
    if (found.artifact.deletedAt === null) return
    throw new ArtifactError(
      'deleted',
      t('artifacts.deleted', { id: found.artifact.id }),
      { version: found.artifact.head, deleted: true },
      tEnglish('artifacts.deleted', { id: found.artifact.id }),
    )
  }

  // Comments.

  /**
   * The artifact's threads, oldest first, each anchored in its latest version: an element a new
   * version moved is found again by its tag, text and page, a document's block by its element and
   * words, and one no longer there, or in a frame its canvas no longer lists, is marked so until a
   * later version has it again.
   */
  async threads(id: string, { project }: Reach = {}): Promise<CommentThread[]> {
    const kept = await this.call('threads', {
      id,
      project: project ?? null,
      accountId: this.currentAccountId,
    })
    const stale = kept.filter((t) => t.anchor.offset !== null)
    const onNodes = kept.some((t) => t.anchor.nodes)
    if (stale.length === 0 && !onNodes) return kept
    const found = await this.get(id, project ? { project } : {}).catch(() => null)
    if (!found) return kept
    const head = found.version.version
    if (onNodes) {
      const file = found.files.find((f) => f.path === DIAGRAM_FILE)
      const text = file ? (await this.bytes(found, file)).toString('utf8') : null
      return currentNodeAnchors(kept, text, head)
    }
    const threads = kept
    const texts = new Map<string, string | null>()
    // A frame removed from a canvas leaves its file in the version, so the file alone cannot tell.
    const sheet = found.type ? undefined : found.files.find((f) => f.path === CANVAS_FILE)
    let frames: Set<string> | null = null
    if (sheet && stale.some((t) => t.anchor.version !== head)) {
      try {
        const doc = parseCanvasDoc((await this.bytes(found, sheet)).toString('utf8'))
        frames = new Set(doc.pages.map((page) => page.file))
      } catch {
        // A canvas that does not read leaves the files to tell.
      }
    }
    const textOf = async (path: string): Promise<string | null> => {
      if (!texts.has(path)) {
        const file =
          frames && !frames.has(path) ? undefined : found.files.find((f) => f.path === path)
        texts.set(path, file ? (await this.bytes(found, file)).toString('utf8') : null)
      }
      return texts.get(path)!
    }
    const moved: { threadId: string; anchor: CommentAnchor }[] = []
    for (const thread of stale) {
      const { anchor } = thread
      if (anchor.version === head) continue
      const text = await textOf(anchor.path)
      // Whole-page HTML anchors (`body` / `html`) stay valid as long as their file still exists.
      if (
        text !== null &&
        anchor.path !== DOCUMENT_ENTRY &&
        (anchor.tag === 'body' || anchor.tag === 'html')
      ) {
        const next: CommentAnchor = { ...anchor, version: head, missing: false }
        moved.push({ threadId: thread.id, anchor: next })
        thread.anchor = next
        continue
      }
      const old = { offset: anchor.offset!, tag: anchor.tag ?? '', text: anchor.text }
      const offset =
        text === null
          ? null
          : anchor.path === DOCUMENT_ENTRY
            ? findDocumentAnchor(text, old)
            : findAnchor(text, { ...old, page: anchor.page?.number ?? null })
      // Without text to match, an element whose tag is still where it was stays.
      const kept =
        offset === null &&
        text !== null &&
        anchor.path !== DOCUMENT_ENTRY &&
        anchor.text === '' &&
        startTagAt(text, old.offset)?.name === anchor.tag
      const next: CommentAnchor =
        offset !== null
          ? { ...anchor, version: head, offset, missing: false }
          : kept
            ? { ...anchor, version: head, missing: false }
            : { ...anchor, version: head, missing: true }
      moved.push({ threadId: thread.id, anchor: next })
      thread.anchor = next
    }
    if (moved.length > 0) {
      await this.call('reanchor', {
        id,
        anchors: moved,
        accountId: this.currentAccountId,
      }).catch(() => {})
    }
    return threads
  }

  private commented(id: string): void {
    const ports = this.watches.get(id)
    if (ports) this.deps.comments?.(ports.keys(), id)
  }

  /** A new thread on the artifact, by the user or, with a session, their agent. */
  async addThread(
    id: string,
    input: { anchor: CommentAnchor; author: CommentAuthor; body: string },
    { project }: Reach = {},
  ): Promise<CommentThread> {
    const at = this.now()
    const thread = await this.call('addThread', {
      id,
      project: project ?? null,
      accountId: this.currentAccountId,
      threadId: `thr_${ulid(at)}`,
      ...input,
      at,
    })
    this.commented(id)
    return thread
  }

  async reply(
    id: string,
    threadId: string,
    input: { author: CommentAuthor; body: string },
    { project }: Reach = {},
  ): Promise<CommentThread> {
    const thread = await this.call('reply', {
      id,
      project: project ?? null,
      accountId: this.currentAccountId,
      threadId,
      ...input,
      at: this.now(),
    })
    if (input.author.session !== null) {
      const use = this.users.get(id)?.get(input.author.session)
      this.commentBatchesTracker.onAgentReply(
        id,
        input.author.session,
        threadId,
        use?.writing ?? null,
        use?.last?.focus ?? null,
      )
    }
    this.commented(id)
    return thread
  }

  /** Marks a thread as changed by an agent (via MCP `resolve_comment`), awaiting user review. */
  async markThreadChanged(
    id: string,
    threadId: string,
    sessionId: string,
    { project }: Reach = {},
  ): Promise<CommentThread> {
    const thread = await this.call('markThreadChanged', {
      id,
      project: project ?? null,
      accountId: this.currentAccountId,
      threadId,
      sessionId,
      at: this.now(),
    })
    const use = this.users.get(id)?.get(sessionId)
    this.commentBatchesTracker.onAgentMarkedChanged(
      id,
      sessionId,
      threadId,
      use?.writing ?? null,
      use?.last?.focus ?? null,
    )
    this.commented(id)
    return thread
  }

  /** Edits an unsent user comment message in place. */
  async editComment(
    id: string,
    threadId: string,
    commentN: number,
    body: string,
    { project }: Reach = {},
  ): Promise<CommentThread> {
    const updated = await this.call('editComment', {
      id,
      project: project ?? null,
      accountId: this.currentAccountId,
      threadId,
      commentN,
      body,
    })
    this.commented(id)
    return updated
  }

  /** Lists all comment batches for an artifact, newest first. */
  commentBatches(id: string): Promise<CommentBatch[]> {
    return this.commentBatchesTracker.list(id)
  }

  /** Starts (or queues behind a running batch) a comment batch handed to a session. */
  startCommentBatch(input: {
    id: string
    threadIds: string[]
    sessionId: string
    sentComments?: SentThreadScope[]
    note?: string | null
    batchId?: string
    requestId?: string
  }): Promise<CommentBatch> {
    return this.commentBatchesTracker.start(input)
  }

  /** Stops a running or queued comment batch and returns unreached comments to unsent drafts. */
  stopCommentBatch(id: string, batchId: string): Promise<CommentBatch> {
    return this.commentBatchesTracker.stop(id, batchId)
  }

  /** Whether `batchId` was already explicitly stopped, so late-arriving queue RPCs drop it. */
  isCommentBatchStopped(batchId: string): boolean {
    return this.commentBatchesTracker.isStopped(batchId)
  }

  /** Reconciles an ambiguous batch send (`mayHaveArrived`) against live session queue/turn state. */
  reconcileCommentBatch(
    id: string,
    batchId: string,
    requestId?: string,
  ): Promise<CommentBatch | null> {
    return this.commentBatchesTracker.reconcileBatch(id, batchId, requestId)
  }

  /** Dismisses a finished comment batch's review banner so reload does not re-show it. */
  dismissCommentBatch(id: string, batchId: string): Promise<void> {
    return this.commentBatchesTracker.dismiss(id, batchId)
  }

  /** Notifies the tracker that a session opened or steered a turn carrying `batchId`. */
  onCommentBatchTurnStarted(sessionId: string, batchId: string): void {
    void this.commentBatchesTracker.onBatchTurnStarted(sessionId, batchId)
  }

  /** Notifies the tracker that a session turn carrying `batchIds` ended. */
  onCommentBatchTurnEnded(sessionId: string, batchIds: readonly string[]): void {
    void this.commentBatchesTracker.onTurnEnded(sessionId, batchIds)
  }

  /** Notifies the tracker that a queued prompt carrying `batchId` was removed from the queue. */
  onCommentBatchDropped(sessionId: string, batchId: string): void {
    void this.commentBatchesTracker.onBatchDropped(sessionId, batchId)
  }

  /** Notifies the tracker that a session's queue pause state changed. */
  onCommentBatchQueueChanged(sessionId: string): void {
    void this.commentBatchesTracker.onQueueChanged(sessionId)
  }

  async resolve(
    id: string,
    threadId: string,
    resolved: boolean,
    { project }: Reach = {},
  ): Promise<CommentThread> {
    const thread = await this.call('resolve', {
      id,
      project: project ?? null,
      accountId: this.currentAccountId,
      threadId,
      resolved,
      at: this.now(),
    })
    this.commented(id)
    return thread
  }

  /** Permanently deletes one comment thread and notifies every watcher of the artifact. */
  async deleteThread(id: string, threadId: string, { project }: Reach = {}): Promise<void> {
    await this.call('deleteThread', {
      id,
      project: project ?? null,
      accountId: this.currentAccountId,
      threadId,
    })
    this.commented(id)
  }

  /**
   * Permanently deletes one unsent user comment and notifies every watcher of the artifact.
   * Returns the updated thread, or null when removing the last comment also deleted the thread.
   */
  async deleteComment(
    id: string,
    threadId: string,
    commentN: number,
    { project }: Reach = {},
  ): Promise<CommentThread | null> {
    const updated = await this.call('deleteComment', {
      id,
      project: project ?? null,
      accountId: this.currentAccountId,
      threadId,
      commentN,
    })
    this.commented(id)
    return updated
  }

  /** Pins a thread to another place, where it is found again from now on. */
  async repin(id: string, threadId: string, anchor: CommentAnchor): Promise<CommentThread> {
    const threads = await this.call('threads', {
      id,
      project: null,
      accountId: this.currentAccountId,
    })
    const thread = threads.find((one) => one.id === threadId)
    if (!thread) {
      throw new HostError('not_found', t('artifacts.noThread', { id, thread: threadId }))
    }
    const placed: CommentAnchor = { ...anchor, missing: false }
    await this.call('reanchor', {
      id,
      anchors: [{ threadId, anchor: placed }],
      accountId: this.currentAccountId,
    })
    this.commented(id)
    return { ...thread, anchor: placed }
  }

  /** The user sent the threads to the session; they wait no more until the user writes again. */
  async markSent(
    id: string,
    threadIds: string[],
    sessionId: string,
    sentComments?: SentThreadScope[],
  ): Promise<void> {
    await this.call('markSent', {
      id,
      threadIds,
      sessionId,
      at: this.now(),
      ...(sentComments !== undefined ? { sentComments } : {}),
      accountId: this.currentAccountId,
    })
    this.commented(id)
  }

  /**
   * The user's direct edit of one element as a new version from `baseVersion`, which must be the
   * latest: only that element's start tag's style, or its text, changes in its file.
   */
  async editElement(input: {
    id: string
    baseVersion: number
    path: string
    offset: number
    change: ElementChange
    client?: string
  }): Promise<{ version: number }> {
    const found = await this.get(input.id)
    this.refuseDeleted(found)
    // The latest version's file: the write lands there unless the file changed since the base.
    const file = found.files.find((f) => f.path === input.path)
    if (!file || !isHtmlPath(file.path)) {
      throw new HostError(
        'not_found',
        t('artifacts.noHtmlFile', { id: input.id, path: input.path }),
      )
    }
    this.refuseHeldFile(found, input.path)
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        await this.bytes(found, file),
      )
    } catch {
      throw new HostError('invalid_params', t('artifacts.notUtf8', { path: input.path }))
    }
    let edited: string
    try {
      edited = editElement(text, input.offset, input.change)
    } catch (error) {
      if (error instanceof EditError) throw new HostError('invalid_params', error.message)
      throw error
    }
    const data = Buffer.from(edited, 'utf8')
    if (data.length > DISK_FILE_BYTES) {
      throw new HostError('invalid_params', t('artifacts.fileTooLarge'))
    }
    return this.write({
      id: input.id,
      baseVersion: input.baseVersion,
      changes: [{ path: input.path, data }],
      pages: input.path === ARTIFACT_ENTRY ? countPages(edited) : found.version.pages,
      author: null,
      note: null,
      client: input.client,
    })
  }

  /** Refuses an edit of a page's file that a frame an agent's running turn wrote holds. */
  private refuseHeldFile(found: FoundVersion, path: string): void {
    this.refuseHeld(
      found.artifact.id,
      found.artifact.head,
      (piece) => piece.kind === 'frame' && piece.file === path,
    )
  }

  /** New values for a page's declared parameters, written into the page as the user's version. */
  async setParams(input: {
    id: string
    baseVersion: number
    path: string
    values: Record<string, ParamValue>
    client?: string
  }): Promise<{ version: number }> {
    const found = await this.get(input.id)
    this.refuseDeleted(found)
    const file = found.files.find((f) => f.path === input.path)
    if (!file || !isHtmlPath(file.path)) {
      throw new HostError(
        'not_found',
        t('artifacts.noHtmlFile', { id: input.id, path: input.path }),
      )
    }
    this.refuseHeldFile(found, input.path)
    let edited: string
    try {
      edited = withParamValues((await this.bytes(found, file)).toString('utf8'), input.values)
    } catch (error) {
      throw new HostError('invalid_params', (error as Error).message)
    }
    return this.write({
      id: input.id,
      baseVersion: input.baseVersion,
      changes: [{ path: input.path, data: Buffer.from(edited, 'utf8') }],
      pages: found.version.pages,
      author: null,
      note: null,
      client: input.client,
    })
  }

  // Presence.

  /** The sessions using the artifact, in the order they started. */
  private using(id: string): ArtifactSession[] {
    const sessions = this.users.get(id)
    return sessions
      ? [...sessions].map(([sessionId, use]) => {
          const activeThreadId = this.commentBatchesTracker.activeThreadId(id, sessionId)
          const activeBatchId = this.commentBatchesTracker.activeBatchId(id, sessionId)
          return {
            sessionId,
            editing: use.editing,
            ...(use.last ? { doing: use.last.doing, focus: use.last.focus } : {}),
            held: use.held,
            ...(use.writing ? { writing: use.writing } : {}),
            ...(activeThreadId !== null ? { activeThreadId } : {}),
            ...(activeBatchId !== null ? { activeBatchId } : {}),
          }
        })
      : []
  }

  private editing(id: string): string[] {
    return this.using(id)
      .filter((session) => session.editing)
      .map((session) => session.sessionId)
  }

  /**
   * Counts the session's use once the call has done its work: it joins as reading, or as editing
   * where it stands. Called before a change is announced, so lists include the editor.
   */
  private used(
    id: string,
    turn: SessionTurn | undefined,
    editing: boolean,
    last?: { doing: ArtifactDoing; focus: ArtifactFocus },
    pieces: readonly ArtifactPiece[] = [],
  ): void {
    if (!turn?.current()) return
    let sessions = this.users.get(id)
    if (!sessions) {
      sessions = new Map()
      this.users.set(id, sessions)
    }
    const was = sessions.get(turn.session)
    const held = withPieces(was?.held ?? [], pieces)
    // A write that landed leaves its place, faded, until the turn ends.
    const writing =
      editing && was?.writing?.live ? { ...was.writing, live: false } : (was?.writing ?? null)
    // A session that read and then wrote is editing; one that only read stays reading.
    const now = {
      editing: (was?.editing ?? false) || editing,
      last: last ?? was?.last ?? null,
      held,
      writing,
    }
    if (
      was &&
      was.editing === now.editing &&
      was.last === now.last &&
      was.held === held &&
      was.writing === writing
    ) {
      return
    }
    sessions.set(turn.session, now)
    if (last?.focus) {
      this.commentBatchesTracker.onWriteSignal(id, turn.session, now.writing, last.focus)
    }
    this.sendActivity(id)
  }

  /**
   * Where a session's running turn is writing the artifact now, which counts it as editing; null
   * takes the place of that call away, as when it failed. Sent at the next tick, so a streaming
   * text reaches the viewers a few times a second however fast it arrives.
   */
  setWriting(id: string, turn: SessionTurn, call: string, writing: ArtifactWriting | null): void {
    if (!turn.current()) return
    let sessions = this.users.get(id)
    const was = sessions?.get(turn.session)
    if (writing === null) {
      if (!was?.writing || was.writing.call !== call) return
      sessions!.set(turn.session, { ...was, writing: null })
    } else {
      // A late read of a call that already landed does not bring its live place back.
      if (was?.writing?.call === call && !was.writing.live) return
      if (!sessions) {
        sessions = new Map()
        this.users.set(id, sessions)
      }
      sessions.set(turn.session, {
        editing: true,
        last: was?.last ?? null,
        held: was?.held ?? [],
        writing,
      })
      this.commentBatchesTracker.onWriteSignal(id, turn.session, writing, was?.last?.focus ?? null)
      if (!was?.editing) this.deps.changed()
    }
    if (this.soon.has(id)) return
    const timer = setTimeout(() => {
      this.soon.delete(id)
      this.sendActivity(id)
    }, WRITING_EVERY_MS)
    timer.unref?.()
    this.soon.set(id, timer)
  }

  /** The place a session's call is writing, while it is live. */
  liveWriting(id: string, sessionId: string): ArtifactWriting | null {
    const writing = this.users.get(id)?.get(sessionId)?.writing
    return writing?.live ? writing : null
  }

  /** The pieces a session's write of `version` wrote, by what changed from the version before. */
  private async written(id: string, version: number): Promise<ArtifactPiece[]> {
    if (version < 2) return [{ kind: 'whole' }]
    try {
      const changes = await this.changes(id, version - 1, version)
      if (!changes) return []
      switch (changes.kind) {
        case 'frames':
          return changes.frames.map(({ id: frame, file }) => ({ kind: 'frame', id: frame, file }))
        case 'sections':
          return changes.sections.map(({ slug }) => ({ kind: 'section', slug: slug ?? '' }))
        case 'slides':
          return changes.slides.map(({ number }) => ({ kind: 'slide', number }))
        case 'nodes':
          return changes.nodes.map(({ page, id: node }) => ({ kind: 'node', page, id: node }))
        case 'ranges':
          // A workbook's cells move with the edits around them, so it is held whole.
          return [{ kind: 'whole' }]
        case 'files': {
          // A canvas's or a typed artifact's other files are no piece of the user's to edit; a web
          // page is one piece.
          const found = await this.get(id, { version })
          const canvas = found.files.some((f) => f.path === CANVAS_FILE)
          return canvas || found.type ? [] : [{ kind: 'whole' }]
        }
      }
    } catch (error) {
      // What cannot be compared is held whole, so the user's edit cannot cross the agent's.
      this.deps.log(
        'warn',
        `Could not tell what ${id} version ${version} changed: ${String(error)}`,
      )
      return [{ kind: 'whole' }]
    }
  }

  /** The pieces of the artifact that agents' running turns wrote, by session. */
  held(id: string): { sessionId: string; pieces: ArtifactPiece[] }[] {
    return [...(this.users.get(id) ?? [])]
      .filter(([, use]) => use.held.length > 0)
      .map(([sessionId, use]) => ({ sessionId, pieces: use.held }))
  }

  /**
   * Refuses a direct edit of the user's that changes a piece an agent's running turn wrote, as
   * `holds` tells of each held piece; comments are never held.
   */
  refuseHeld(id: string, version: number, holds: (piece: ArtifactPiece) => boolean): void {
    const held = this.held(id)
      .map(({ sessionId, pieces }) => ({
        sessionId,
        pieces: pieces.filter((piece) => piece.kind === 'whole' || holds(piece)),
      }))
      .filter(({ pieces }) => pieces.length > 0)
    if (held.length === 0) return
    throw new ArtifactError(
      'conflict',
      t('artifacts.held'),
      { version, deleted: false, held },
      tEnglish('artifacts.held'),
    )
  }

  /**
   * Refuses deleting a canvas frame while an agent's live call is still streaming or writing to it
   * before its version has landed in `held`.
   */
  refuseWritingFrames(id: string, version: number, frames: ReadonlySet<string>): void {
    if (frames.size === 0) return
    const held: { sessionId: string; pieces: ArtifactPiece[] }[] = []
    for (const [sessionId, use] of this.users.get(id) ?? []) {
      const place = use.writing?.live ? use.writing.place : null
      if (place?.kind === 'frame' && frames.has(place.id)) {
        held.push({
          sessionId,
          pieces: [{ kind: 'frame', id: place.id, file: use.writing?.path ?? '' }],
        })
      }
    }
    if (held.length === 0) return
    throw new ArtifactError(
      'conflict',
      t('artifacts.held'),
      { version, deleted: false, held },
      tEnglish('artifacts.held'),
    )
  }

  /**
   * Refuses editing or deleting a diagram node while an agent's live call is still streaming or
   * writing to it before its version has landed in `held`.
   */
  refuseWritingNodes(
    id: string,
    version: number,
    touches: (page: string, nodeId: string) => boolean,
  ): void {
    const held: { sessionId: string; pieces: ArtifactPiece[] }[] = []
    for (const [sessionId, use] of this.users.get(id) ?? []) {
      const place = use.writing?.live ? use.writing.place : null
      if (place?.kind === 'node' && touches(place.page, place.id)) {
        held.push({
          sessionId,
          pieces: [{ kind: 'node', page: place.page, id: place.id }],
        })
      }
    }
    if (held.length === 0) return
    throw new ArtifactError(
      'conflict',
      t('artifacts.held'),
      { version, deleted: false, held },
      tEnglish('artifacts.held'),
    )
  }

  /** The session's turn ended, or the session went: it uses nothing now. */
  stopUsing(sessionId: string, endedBatchIds?: readonly string[]): void {
    let edited = false
    for (const [id, sessions] of [...this.users]) {
      const use = sessions.get(sessionId)
      if (use === undefined) continue
      edited ||= use.editing
      sessions.delete(sessionId)
      if (sessions.size === 0) this.users.delete(id)
      this.sendActivity(id)
    }
    // The page's cards show who edits from the list, which no new version refreshes now.
    if (edited) this.deps.changed()
    // When exact turn-ended batch ids are wired via `onCommentBatchTurnEnded`, only settle from
    // `stopUsing` when explicitly passed `endedBatchIds` or when unbound (legacy tests / detach).
    if (endedBatchIds !== undefined || !this.deps.runningCommentBatchIds) {
      void this.commentBatchesTracker.onTurnEnded(sessionId, endedBatchIds)
    }
  }

  /** Where agents write the artifact now: a live call's place first, else the last one placed. */
  private writingPlace(id: string): ArtifactWritingPlace | null {
    const writes = [...(this.users.get(id)?.values() ?? [])].flatMap((use) =>
      use.writing?.place ? [use.writing] : [],
    )
    const writing = writes.find((w) => w.live) ?? writes[0]
    return writing?.place ? { place: writing.place, name: writing.name ?? null } : null
  }

  private sendWriting(id: string): void {
    const writing = this.writingPlace(id)
    const key = writing ? JSON.stringify(writing) : ''
    if ((this.writingSent.get(id) ?? '') === key) return
    if (key) this.writingSent.set(id, key)
    else this.writingSent.delete(id)
    this.deps.writing?.(id, writing)
  }

  private sendActivity(id: string): void {
    this.sendWriting(id)
    const ports = this.watches.get(id)
    if (!ports) return
    let viewers = 0
    for (const count of ports.values()) viewers += count
    this.deps.activity(ports.keys(), {
      id,
      viewers,
      sessions: this.using(id),
      pages: this.views.get(id) ?? new Map(),
    })
  }

  /** The canvas page a port shows the artifact at. */
  view(id: string, portId: string, page: string | null): void {
    if (!this.watches.get(id)?.has(portId)) return
    let pages = this.views.get(id)
    if (!pages) {
      pages = new Map()
      this.views.set(id, pages)
    }
    if (pages.get(portId) === page) return
    pages.set(portId, page)
    this.sendActivity(id)
  }

  /** The canvas pages the user shows the artifact at, for an agent that reads it. */
  viewedPages(id: string): string[] {
    return [
      ...new Set([...(this.views.get(id)?.values() ?? [])].filter((p): p is string => p !== null)),
    ]
  }

  /** Throws `not_found` unless the user reaches the artifact, as a viewer of it must. */
  async reaches(id: string): Promise<void> {
    await this.call('get', { id, version: null, project: null, accountId: this.currentAccountId })
  }

  /** Counts a viewer of the artifact, which brings the port its new versions. */
  async watch(id: string, portId: string): Promise<void> {
    const accountId = this.currentAccountId
    const epoch = this.accountEpoch
    // Counted before the check, so a port that closes meanwhile takes its watch with it.
    let ports = this.watches.get(id)
    if (!ports) {
      ports = new Map()
      this.watches.set(id, ports)
    }
    ports.set(portId, (ports.get(portId) ?? 0) + 1)
    try {
      await this.call('get', {
        id,
        version: null,
        project: null,
        accountId,
      })
    } catch (error) {
      if (this.accountEpoch === epoch) this.drop(id, portId)
      throw error
    }
    if (this.accountEpoch !== epoch) return
    this.sendActivity(id)
  }

  unwatch(id: string, portId: string): void {
    if (this.drop(id, portId)) this.sendActivity(id)
  }

  /** The ports watching the artifact now. */
  watchers(id: string): string[] {
    return [...(this.watches.get(id)?.keys() ?? [])]
  }

  /** Removes one watch of the port; false when it had none. */
  private drop(id: string, portId: string): boolean {
    const ports = this.watches.get(id)
    const count = ports?.get(portId)
    if (!ports || !count) return false
    if (count > 1) ports.set(portId, count - 1)
    else {
      ports.delete(portId)
      this.views.get(id)?.delete(portId)
    }
    if (ports.size === 0) this.unwatched(id, portId)
    return true
  }

  portClosed(portId: string): void {
    this.edits.portClosed(portId)
    for (const [id, ports] of [...this.watches]) {
      if (!ports.delete(portId)) continue
      this.views.get(id)?.delete(portId)
      if (ports.size === 0) this.unwatched(id, null)
      else this.sendActivity(id)
    }
  }

  private unwatched(id: string, portId: string | null): void {
    this.watches.delete(id)
    this.views.delete(id)
    this.canvases.closed(id, portId)
    this.deps.unwatched?.(id)
  }
}

function checkCanvasFileSize(
  files: readonly { path: string; data: Uint8Array | null }[],
  type?: ArtifactTypeInfo | null,
): void {
  if (type) return
  for (const file of files) {
    if (file.path !== CANVAS_FILE || !file.data) continue
    // Every UTF-16 code unit encodes to at least one UTF-8 byte, so smaller buffers always fit.
    if (file.data.byteLength <= CANVAS_LIMITS.chars) continue
    const decoded = Buffer.from(
      file.data.buffer,
      file.data.byteOffset,
      file.data.byteLength,
    ).toString('utf8')
    if (decoded.length > CANVAS_LIMITS.chars) {
      throw new HostError('invalid_params', 'the canvas document is too large', {
        reason: 'too_large',
        limit: CANVAS_LIMITS.chars,
      })
    }
  }
}

function pieceKey(piece: ArtifactPiece): string {
  switch (piece.kind) {
    case 'frame':
      return `frame:${piece.id}`
    case 'section':
      return `section:${piece.slug}`
    case 'slide':
      return `slide:${piece.number}`
    case 'node':
      return `node:${piece.page}/${piece.id}`
    case 'whole':
      return 'whole'
  }
}

/** `held` with `added` joined to it; `held` itself when it already had them all. */
function withPieces(held: ArtifactPiece[], added: readonly ArtifactPiece[]): ArtifactPiece[] {
  const keys = new Set(held.map(pieceKey))
  const fresh = added.filter((piece) => {
    const key = pieceKey(piece)
    if (keys.has(key)) return false
    keys.add(key)
    return true
  })
  return fresh.length === 0 ? held : [...held, ...fresh]
}
