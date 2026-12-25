// The canvas documents being worked on: each canvas artifact a client shows has one here, the
// latest version's `canvas.json` with the operations clients sent since. Operations apply in the
// order they arrive, the last one winning per property, and go to every client showing the
// artifact; a user's become a version once the canvas has been quiet a while, or when the last
// client closes it. Everything for one artifact runs in turn, so a version and an operation never
// interleave.

import { append } from '@shared/append'
import {
  applyCanvasOps,
  CANVAS_FILE,
  CANVAS_LIMITS,
  CanvasError,
  parseCanvasDoc,
  stringifyCanvasDoc,
  type CanvasDoc,
  type CanvasOp,
} from '@shared/canvas-doc'
import {
  CANVAS_BLANK_PAGE,
  CANVAS_SPLIT_NOTE,
  type CanvasEvent,
  type CanvasSaved,
  type CanvasState,
  type CanvasUnsaved,
} from '@shared/artifact-canvas'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import { splitLegacyCanvas } from '@shared/canvas-legacy'
import { HostError } from '../errors'
import { t, tEnglish } from '../i18n'
import type { LogFn } from '../storage'
import type { ArtifactErrorCode, ArtifactStore, FoundVersion } from './store'

/** How long a canvas stays quiet before the user's operations become a version. */
export const CANVAS_QUIET_MS = 1_200
/** Maximum reload-and-merge retries when `store.write` hits a concurrent version conflict. */
const MAX_SAVE_CONFLICT_RETRIES = 3
/** Initial and upper-bound backoff delays for retrying failed canvas saves. */
const SAVE_RETRY_BASE_MS = 2_000
const SAVE_RETRY_MAX_MS = 60_000

interface Live {
  /** The version `base` was read from. */
  version: number
  /** The document as that version holds it. */
  base: CanvasDoc
  /** The user's operations since, not yet in a version, in the order they applied. */
  pending: CanvasOp[]
  doc: CanvasDoc
  seq: number
  timer: ReturnType<typeof setTimeout> | null
  /** Consecutive transient save failures, used to compute exponential retry backoff. */
  saveFailures: number
  /** Why the last save of the pending operations failed; null once they are in a version. */
  unsaved: CanvasUnsaved | null
  /** True once the last viewer closed while pending changes awaited a retry. */
  closeAfterSave: boolean
  /** The client that closed it last, told when the save that follows fails. */
  closedBy: string | null
  /** Settling handle of an in-flight DB write so an outgoing flush awaits it without duplicating. */
  inFlightWrite: Promise<void> | null
}

/** A dirty live canvas detached from the active account during an account change. */
export interface DetachedCanvas {
  id: string
  accountId: string | null
  live: Live
}

/** An outgoing canvas whose save failed transiently, kept isolated under its owning account. */
interface RetainedCanvas {
  id: string
  accountId: string | null
  live: Live
  timer: ReturnType<typeof setTimeout> | null
  inFlightFlush: Promise<void> | null
}

function retainedKey(accountId: string | null, id: string): string {
  return accountId === null ? `0\0${id}` : `1\0${accountId}\0${id}`
}

export interface LiveCanvasDeps {
  log: LogFn
  /** The ports showing the artifact. */
  ports(id: string): Iterable<string>
  send(ports: Iterable<string>, event: CanvasEvent): void
  quietMs?: number
  retryMs?: number
}

function artifactErrorReason(error: unknown): ArtifactErrorCode | null {
  if (!(error instanceof HostError) || error.name !== 'ArtifactError') return null
  const reason = (error as { reason?: unknown }).reason
  return reason === 'not_found' || reason === 'deleted' || reason === 'conflict' ? reason : null
}

function canvasHostError(error: CanvasError, message = error.message): HostError {
  return error.code === 'too_large'
    ? new HostError('invalid_params', message, {
        reason: 'too_large',
        limit: CANVAS_LIMITS.chars,
      })
    : new HostError('invalid_params', message)
}

/** The artifact is gone for good, so there is nothing left to save the operations to. */
function isGoneSaveError(error: unknown): boolean {
  return artifactErrorReason(error) === 'not_found'
}

/** Why a save failed. Only `retrying` is tried again by itself; the others wait for the user. */
function unsavedReason(error: unknown): CanvasUnsaved {
  if (artifactErrorReason(error) === 'deleted') return 'refused'
  if (!(error instanceof HostError) || error.code !== 'invalid_params') return 'retrying'
  const reason = (error.data as { reason?: unknown } | undefined)?.reason
  return reason === 'too_large' ? 'too_large' : 'refused'
}

/**
 * A write, or a read of the latest version, refused because the user's operations before it are not
 * in a version yet; `latest` is that version, for a read.
 */
export class CanvasUnsavedError extends HostError {
  /** The message in English, for agents; `message` is in the user's language. */
  readonly english: string

  constructor(id: string, unsaved: CanvasUnsaved, latest?: number) {
    const retrying = unsaved === 'retrying'
    const key =
      latest === undefined
        ? (`artifacts.canvasUnsaved${retrying ? '' : 'Refused'}` as const)
        : (`artifacts.canvasUnsavedRead${retrying ? '' : 'Refused'}` as const)
    const params = { id, version: latest ?? 0 }
    super('conflict', t(key, params), { reason: 'canvas_unsaved' })
    this.name = 'CanvasUnsavedError'
    this.english = tEnglish(key, params)
  }
}

function isRetryableConflict(error: unknown): boolean {
  if (artifactErrorReason(error) !== 'conflict') return false
  const held = (error as { state?: { held?: unknown[] } | null }).state?.held
  return !Array.isArray(held) || held.length === 0
}

export class LiveCanvases {
  private readonly live = new Map<string, Live>()
  /** Failed outgoing canvases retained strictly under their owning account for safe retry/restore. */
  private readonly retained = new Map<string, RetainedCanvas>()
  private readonly queue = new Map<string, Promise<unknown>>()
  /** Monotonically incremented on account switches and `dropAll()` so stale active work exits. */
  private generation = 0
  /** Monotonically incremented only on `dropAll()` so detached/retained retries stop on teardown. */
  private dropGeneration = 0

  constructor(
    private readonly store: ArtifactStore,
    private readonly deps: LiveCanvasDeps,
  ) {}

  private stale(gen: number): boolean {
    return gen !== this.generation
  }

  private retryDelayMs(failures: number): number {
    const base = this.deps.retryMs ?? SAVE_RETRY_BASE_MS
    const max = Math.max(base, SAVE_RETRY_MAX_MS)
    return Math.min(base * 2 ** Math.min(Math.max(0, failures - 1), 5), max)
  }

  /** Operations not saved, with no save of them under way. */
  private waitsForUser(live: Live): boolean {
    return live.pending.length > 0 && live.timer === null
  }

  /** The whole document again, for the clients showing it. */
  private sendDoc(id: string, live: Live): void {
    this.deps.send(this.deps.ports(id), {
      id,
      seq: live.seq,
      doc: live.doc,
      version: live.version,
      unsaved: live.unsaved,
    })
  }

  private setUnsaved(id: string, live: Live, unsaved: CanvasUnsaved | null): void {
    if (live.unsaved === unsaved) return
    live.unsaved = unsaved
    if (this.live.get(id) !== live) return
    // The save as the last client closes the canvas has nobody showing it to tell but that client.
    const ports = [...this.deps.ports(id)]
    const to = ports.length > 0 || live.closedBy === null ? ports : [live.closedBy]
    this.deps.send(to, { id, seq: live.seq, unsaved })
  }

  /** Runs `work` after everything already queued for the artifact. */
  private serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const before = this.queue.get(id) ?? Promise.resolve()
    const run = before.then(work, work)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.queue.set(id, tail)
    void tail.then(() => {
      if (this.queue.get(id) === tail) this.queue.delete(id)
    })
    return run
  }

  private async docOf(found: FoundVersion): Promise<CanvasDoc | null> {
    const file = found.files.find((f) => f.path === CANVAS_FILE)
    if (!file) return null
    try {
      return parseCanvasDoc((await this.store.bytes(found, file)).toString('utf8'))
    } catch (error) {
      if (error instanceof CanvasError) {
        throw canvasHostError(
          error,
          t('artifacts.canvasInvalid', {
            file: CANVAS_FILE,
            id: found.artifact.id,
            reason: error.message,
          }),
        )
      }
      throw error
    }
  }

  /** The live document, read from the latest version when there is none or it is behind. */
  private async load(
    id: string,
    gen: number,
    accountId: string | null,
    options: { writable?: boolean } = {},
  ): Promise<Live | null> {
    if (this.stale(gen)) return null
    const key = retainedKey(accountId, id)
    const retained = this.retained.get(key)
    if (retained?.inFlightFlush) {
      await retained.inFlightFlush.catch(() => undefined)
      if (this.stale(gen)) return null
    }
    let found: FoundVersion
    try {
      found = await this.store.getForAccount(id, accountId)
    } catch (error) {
      if (!this.stale(gen) && isGoneSaveError(error)) this.dropRetained(key)
      throw error
    }
    if (this.stale(gen)) return null
    if (options.writable) this.store.refuseDeleted(found)
    if (!this.live.has(id) && found.artifact.deletedAt === null && this.retained.has(key)) {
      const restored = this.takeRetainedIntoLive(id, key)
      if (restored && restored.pending.length > 0) {
        restored.unsaved ??= 'retrying'
        this.schedule(id, restored, gen, accountId, this.retryDelayMs(restored.saveFailures))
      }
    }
    const current = this.live.get(id)
    if (current && current.version === found.artifact.head) return current
    return this.loadFrom(id, found, current, gen)
  }

  private async mergeInto(
    found: FoundVersion,
    current: Live | undefined,
    gen?: number,
  ): Promise<Live | null> {
    const doc = await this.docOf(found)
    if (gen !== undefined && this.stale(gen)) return null
    if (!doc) return null
    // A version came from elsewhere: the user's pending operations go on top of it again.
    const pending: CanvasOp[] = []
    let next = doc
    if (current && current.pending.length > 0) {
      for (const op of current.pending) {
        try {
          next = applyCanvasOps(next, [op])
          pending.push(op)
        } catch {
          // An operation the new version made impossible is dropped.
        }
      }
    }
    if (current) {
      current.version = found.artifact.head
      current.base = doc
      current.pending = pending
      current.doc = next
      current.seq += 1
      if (pending.length === 0) {
        current.unsaved = null
        if (current.timer) clearTimeout(current.timer)
        current.timer = null
      }
      return current
    }
    return {
      version: found.artifact.head,
      base: doc,
      pending,
      doc: next,
      seq: 1,
      timer: null,
      saveFailures: 0,
      unsaved: null,
      closeAfterSave: false,
      closedBy: null,
      inFlightWrite: null,
    }
  }

  private async loadFrom(
    id: string,
    found: FoundVersion,
    current: Live | undefined,
    gen: number,
  ): Promise<Live | null> {
    const live = await this.mergeInto(found, current, gen)
    if (this.stale(gen)) return null
    if (!live) {
      if (current) this.drop(id)
      return null
    }
    this.live.set(id, live)
    return live
  }

  /**
   * What a client showing the canvas starts from. An old canvas, still one `index.html`, reports
   * `legacy` and no document until a change splits it.
   */
  state(id: string): Promise<CanvasState> {
    const gen = this.generation
    const accountId = this.store.account()
    return this.serial(id, async () => {
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      await this.store.waitForAccountReady()
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const live = await this.load(id, gen, accountId)
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      if (live) {
        live.closeAfterSave = false
        // Opening it tries once more what does not retry by itself.
        if (this.waitsForUser(live)) this.schedule(id, live, gen, accountId, this.retryDelayMs(1))
        return {
          version: live.version,
          seq: live.seq,
          doc: live.doc,
          legacy: false,
          unsaved: live.unsaved,
        }
      }
      const found = await this.store.getForAccount(id, accountId)
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      return {
        version: found.artifact.head,
        seq: 0,
        doc: null,
        legacy: found.files.some((f) => f.path === ARTIFACT_ENTRY) && found.version.pages >= 2,
      }
    })
  }

  /** Splits an old canvas into the canvas format as a new version, before its first change. */
  private async split(id: string, gen: number, accountId: string | null): Promise<Live> {
    if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
    const found = await this.store.getForAccount(id, accountId)
    if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
    const entry = found.files.find((f) => f.path === ARTIFACT_ENTRY)
    const split = entry
      ? splitLegacyCanvas(
          (await this.store.bytes(found, entry)).toString('utf8'),
          new Set(found.files.map((f) => f.path)),
        )
      : null
    if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
    if (!split) throw new HostError('invalid_params', `${id} is not a canvas`)
    let canvasJson: string
    try {
      canvasJson = stringifyCanvasDoc(parseCanvasDoc(stringifyCanvasDoc(split.doc)))
    } catch (error) {
      if (error instanceof CanvasError) throw canvasHostError(error)
      throw error
    }
    const changes = [
      ...[...split.files].map(([path, text]) => ({ path, data: Buffer.from(text, 'utf8') })),
      { path: CANVAS_FILE, data: Buffer.from(canvasJson, 'utf8') },
      { path: ARTIFACT_ENTRY, data: null },
    ]
    const { version } = await this.store.writeForAccount(
      accountId,
      {
        id,
        baseVersion: found.artifact.head,
        changes,
        pages: split.doc.pages.length,
        author: null,
        note: CANVAS_SPLIT_NOTE,
      },
      { notify: 'if-active' },
    )
    if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
    this.deps.log('info', `Split ${id} into the canvas format as version ${version}`)
    const live = await this.load(id, gen, accountId)
    if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
    if (!live) throw new HostError('internal', `${id} has no canvas document after its split`)
    this.sendDoc(id, live)
    return live
  }

  /**
   * Converts an old canvas into the canvas format as a new version, once, when a client opens it;
   * `from` is the version it was converted from, null when it already was a canvas document.
   */
  convert(id: string): Promise<{ version: number; from: number | null }> {
    const gen = this.generation
    const accountId = this.store.account()
    return this.serial(id, async () => {
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      await this.store.waitForAccountReady()
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const live = await this.load(id, gen, accountId)
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      if (live) return { version: live.version, from: null }
      const from = (await this.store.getForAccount(id, accountId)).artifact.head
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const split = await this.split(id, gen, accountId)
      return { version: split.version, from }
    })
  }

  /**
   * Applies a client's operations as the user's: they show at once to every client, and become a
   * version once the canvas has been quiet. Returns the sequence number they took.
   */
  apply(
    id: string,
    ops: readonly CanvasOp[],
    client: string,
    clientSeq: number,
  ): Promise<{ seq: number }> {
    const gen = this.generation
    const accountId = this.store.account()
    return this.serial(id, async () => {
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      await this.store.waitForAccountReady()
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const loaded = await this.load(id, gen, accountId, { writable: true })
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const live = loaded ?? (await this.split(id, gen, accountId))
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      // Frame positions live in canvas.json apart from the frames' HTML files, so a frame an agent
      // is writing can still be moved or tidied, but cannot be removed or retargeted until its turn ends.
      const removed = removedPages(live.doc, ops)
      this.store.refuseHeld(
        id,
        live.version,
        (piece) => piece.kind === 'frame' && removed.has(piece.id),
      )
      this.store.refuseWritingFrames(id, live.version, removed)
      let doc: CanvasDoc
      try {
        doc = applyCanvasOps(live.doc, ops)
      } catch (error) {
        if (error instanceof CanvasError) throw canvasHostError(error)
        throw error
      }
      live.doc = doc
      append(live.pending, ops)
      live.seq++
      live.saveFailures = 0
      live.closeAfterSave = false
      this.deps.send(this.deps.ports(id), { id, seq: live.seq, ops: [...ops], client, clientSeq })
      this.schedule(id, live, gen, accountId)
      return { seq: live.seq }
    })
  }

  private schedule(
    id: string,
    live: Live,
    gen: number,
    accountId: string | null,
    delayMs?: number,
  ): void {
    if (this.stale(gen)) return
    if (live.timer) clearTimeout(live.timer)
    live.timer = setTimeout(
      () => void this.flushForGeneration(id, gen, accountId),
      delayMs ?? this.deps.quietMs ?? CANVAS_QUIET_MS,
    )
    live.timer.unref?.()
  }

  private flushForGeneration(id: string, gen: number, accountId: string | null): Promise<void> {
    if (this.stale(gen)) return Promise.resolve()
    return this.serial(id, async () => {
      if (this.stale(gen)) return
      await this.store.waitForAccountReady()
      if (this.stale(gen)) return
      const flushed = await this.flushNow(id, gen, accountId)
      if (this.stale(gen)) return
      if (flushed && this.live.get(id)?.closeAfterSave) this.drop(id)
    })
  }

  /** Writes the user's pending operations as a version now. */
  flush(id: string): Promise<void> {
    return this.flushForGeneration(id, this.generation, this.store.account())
  }

  /**
   * As `flush`, for a client that then reads the latest version, as an export does: the version
   * that holds every operation sent before the call. Makes no version when none is pending.
   */
  save(id: string): Promise<CanvasSaved> {
    const gen = this.generation
    const accountId = this.store.account()
    return this.serial(id, async () => {
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      await this.store.waitForAccountReady()
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const flushed = await this.flushNow(id, gen, accountId)
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const unsaved = flushed ? null : this.unsavedOf(id, accountId)
      if (flushed && this.live.get(id)?.closeAfterSave) this.drop(id)
      const { artifact } = await this.store.getForAccount(id, accountId)
      return { saved: unsaved === null, version: artifact.head, unsaved }
    })
  }

  /**
   * Saves the user's pending operations before an agent reads the latest version, or refuses the
   * read. `reach` checks that the agent may read the artifact, before anything is written.
   */
  async beforeRead(id: string, reach: () => Promise<FoundVersion>): Promise<void> {
    const pending = this.unsavedOf(id, this.store.account()) !== null
    if (!pending && !this.queue.has(id)) return
    if ((await reach()).artifact.deletedAt !== null) return
    const { version, unsaved } = await this.save(id)
    if (unsaved) throw new CanvasUnsavedError(id, unsaved, version)
  }

  /** Why operations of the user's are still not in a version, after an attempt to save them. */
  private unsavedOf(id: string, accountId: string | null): CanvasUnsaved | null {
    const live = this.live.get(id) ?? this.retained.get(retainedKey(accountId, id))?.live
    if (!live || live.pending.length === 0) return null
    return live.unsaved ?? 'retrying'
  }

  /** Writes the user's pending operations as a version, or refuses the write that was to follow. */
  private async flushOrRefuse(id: string, gen: number, accountId: string | null): Promise<void> {
    const flushed = await this.flushNow(id, gen, accountId)
    if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
    const unsaved = flushed ? null : this.unsavedOf(id, accountId)
    if (unsaved) throw new CanvasUnsavedError(id, unsaved)
  }

  private async saveLive(
    id: string,
    accountId: string | null,
    live: Live,
    options: { gen?: number; prefetched?: FoundVersion; active: boolean },
  ): Promise<boolean> {
    const isStale = (): boolean => options.gen !== undefined && this.stale(options.gen)
    if (isStale()) return false
    if (live.pending.length === 0) return true
    if (live.timer) clearTimeout(live.timer)
    live.timer = null

    let nextFound: FoundVersion | undefined = options.prefetched
    let didReload = false
    for (let attempt = 0; attempt <= MAX_SAVE_CONFLICT_RETRIES; attempt++) {
      if (isStale()) return false
      const found = nextFound ?? (await this.store.getForAccount(id, accountId))
      nextFound = undefined
      if (isStale()) return false
      this.store.refuseDeleted(found)
      if (live.version !== found.artifact.head) {
        const merged = await this.mergeInto(found, live, options.gen)
        if (isStale()) return false
        if (!merged) {
          if (options.active) this.drop(id)
          else live.pending = []
          return true
        }
        didReload = true
        if (live.pending.length === 0) {
          live.saveFailures = 0
          if (options.active) this.sendDoc(id, live)
          return true
        }
      }
      // A page the user drew has no file yet: it starts as an empty page, for an agent to fill.
      const has = new Set(found.files.map((f) => f.path))
      const blank = [...new Set(live.doc.pages.map((p) => p.file))].filter((file) => !has.has(file))
      let canvasJson: string
      let baseJson: string
      try {
        canvasJson = stringifyCanvasDoc(live.doc)
        baseJson = stringifyCanvasDoc(live.base)
      } catch (error) {
        if (error instanceof CanvasError) throw canvasHostError(error)
        throw error
      }
      const savedSeq = live.seq
      if (blank.length === 0 && canvasJson === baseJson) {
        live.pending = []
        live.saveFailures = 0
        this.setUnsaved(id, live, null)
        if (options.active) {
          this.deps.send(this.deps.ports(id), {
            id,
            seq: live.seq,
            doc: live.doc,
            version: live.version,
            unsaved: live.unsaved,
            savedSeq,
            savedVersion: null,
          })
        }
        return true
      }
      const tracked = this.store
        .writeForAccount(
          accountId,
          {
            id,
            baseVersion: live.version,
            changes: [
              { path: CANVAS_FILE, data: Buffer.from(canvasJson, 'utf8') },
              ...blank.map((path) => ({ path, data: Buffer.from(CANVAS_BLANK_PAGE, 'utf8') })),
            ],
            pages: live.doc.pages.length,
            author: null,
            note: null,
          },
          options.active
            ? { notify: 'if-active' }
            : { notify: 'if-visible', ownerAccountId: found.artifact.ownerAccountId },
        )
        .then(({ version }) => {
          // Clear pending even if an account change started mid-write so the detached flush sees
          // that these operations already landed and does not write a duplicate version.
          live.version = version
          live.base = live.doc
          live.pending = []
          live.saveFailures = 0
          this.setUnsaved(id, live, null)
          return version
        })
      const settle = tracked.then(
        () => undefined,
        () => undefined,
      )
      live.inFlightWrite = settle
      try {
        const savedVersion = await tracked
        if (isStale()) return false
        if (options.active) {
          this.deps.send(this.deps.ports(id), {
            id,
            seq: live.seq,
            version: savedVersion,
            unsaved: live.unsaved,
            savedSeq,
            savedVersion,
            ...(didReload ? { doc: live.doc } : {}),
          })
        }
        return true
      } catch (error) {
        if (isStale()) return false
        if (isRetryableConflict(error) && attempt < MAX_SAVE_CONFLICT_RETRIES) {
          continue
        }
        throw error
      } finally {
        if (live.inFlightWrite === settle) live.inFlightWrite = null
      }
    }
    return false
  }

  private async flushNow(id: string, gen: number, accountId: string | null): Promise<boolean> {
    if (this.stale(gen)) return false
    const live = this.live.get(id)
    if (!live) {
      const key = retainedKey(accountId, id)
      const retained = this.retained.get(key)
      if (!retained) return true
      return this.flushRetained(key, retained, true)
    }
    if (live.pending.length === 0) return true
    try {
      return await this.saveLive(id, accountId, live, { gen, active: true })
    } catch (error) {
      if (this.stale(gen)) return false
      this.deps.log(
        'warn',
        `The canvas changes of ${id} were not saved: ${(error as Error).message}`,
      )
      this.saveFailed(id, gen, accountId, error)
      return false
    }
  }

  /**
   * Keeps the pending operations of a save that failed, closed canvas or not, and tells the clients
   * showing it; tried again only when trying again can help.
   */
  private saveFailed(id: string, gen: number, accountId: string | null, error: unknown): void {
    if (isGoneSaveError(error)) {
      this.drop(id)
      return
    }
    const live = this.live.get(id)
    if (!live || live.pending.length === 0) return
    const unsaved = unsavedReason(error)
    live.saveFailures += 1
    if (unsaved === 'retrying') {
      this.schedule(id, live, gen, accountId, this.retryDelayMs(live.saveFailures))
    }
    this.setUnsaved(id, live, unsaved)
  }

  /**
   * Runs a soft delete inside the artifact's serial queue after flushing any pending canvas
   * operations, so client edits cannot interleave with or be lost by tombstoning.
   */
  beforeDelete<T>(id: string, project: string | undefined, work: () => Promise<T>): Promise<T> {
    const gen = this.generation
    const accountId = this.store.account()
    return this.serial(id, async () => {
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      await this.store.waitForAccountReady()
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const key = retainedKey(accountId, id)
      const retained = this.retained.get(key)
      if (retained?.inFlightFlush) {
        await retained.inFlightFlush.catch(() => undefined)
        if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      }
      const hasLivePending = (this.live.get(id)?.pending.length ?? 0) > 0
      const hasRetained = this.retained.has(key)
      if (hasLivePending || hasRetained) {
        const found = await this.store.getForAccount(
          id,
          accountId,
          project !== undefined ? { project } : {},
        )
        if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
        if (found.artifact.deletedAt === null) {
          if (!this.live.has(id) && this.retained.has(key)) this.takeRetainedIntoLive(id, key)
          const live = this.live.get(id)
          if (live && live.pending.length > 0) {
            try {
              await this.saveLive(id, accountId, live, { gen, prefetched: found, active: true })
            } catch (error) {
              this.deps.log(
                'warn',
                `The canvas changes of ${id} were not saved before delete: ${(error as Error).message}`,
              )
              if (!this.stale(gen)) this.saveFailed(id, gen, accountId, error)
              throw error
            }
          }
        } else {
          this.dropRetained(key)
        }
      }
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const result = await work()
      if (!this.stale(gen)) {
        const after = this.live.get(id)
        if (after && after.pending.length === 0) this.drop(id)
      }
      return result
    })
  }

  /**
   * Runs a restore inside the artifact's serial queue. The user's pending operations stay on top of
   * the restored version when they all apply to it; else they become their own version first, so
   * the restore never drops them, and `work` gets the base that version moved to.
   */
  restoring<T>(
    input: { id: string; version: number; baseVersion: number; author: string | null },
    project: string | undefined,
    work: (baseVersion: number) => Promise<T>,
  ): Promise<T> {
    const { id, version, baseVersion, author } = input
    const gen = this.generation
    const accountId = this.store.account()
    return this.serial(id, async () => {
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      await this.store.waitForAccountReady()
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const unsaved = this.unsavedOf(id, accountId)
      if (!unsaved) return work(baseVersion)
      const reach = { version, ...(project !== undefined ? { project } : {}) }
      const target = await this.store.getForAccount(id, accountId, reach)
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const live = this.live.get(id) ?? this.retained.get(retainedKey(accountId, id))?.live ?? null
      // An agent also waits for a save that failed, as its other writes do.
      const waits = author !== null && live?.unsaved != null
      if (!waits && live && (await this.takesAll(target, live.pending))) return work(baseVersion)
      const before = live?.version
      await this.flushOrRefuse(id, gen, accountId)
      return work(before === baseVersion && live ? live.version : baseVersion)
    })
  }

  private async takesAll(target: FoundVersion, ops: readonly CanvasOp[]): Promise<boolean> {
    try {
      let doc = await this.docOf(target)
      if (!doc) return false
      for (const op of ops) {
        // A change to an object the version does not have is skipped, not refused.
        if ((op.op === 'set' || op.op === 'order') && !hasObject(doc, op.id)) return false
        doc = applyCanvasOps(doc, [op])
      }
      return true
    } catch {
      return false
    }
  }

  /** The artifact is back from Recently deleted: what could not be saved meanwhile is tried again. */
  undeleted(id: string): void {
    const live = this.live.get(id)
    if (live && this.waitsForUser(live)) {
      this.schedule(id, live, this.generation, this.store.account(), this.retryDelayMs(1))
    }
  }

  /** Drops any in-memory live or retained canvas state for an erased artifact without writing. */
  discard(id: string): Promise<void> {
    const gen = this.generation
    const accountId = this.store.account()
    return this.serial(id, async () => {
      if (this.stale(gen)) return
      await this.store.waitForAccountReady()
      if (this.stale(gen)) return
      this.drop(id)
      this.dropRetained(retainedKey(accountId, id))
    })
  }

  /**
   * An agent's write that carries canvas operations: the user's pending ones become their own
   * version first, so each version names its author, then the agent's apply to the latest
   * document, which `write` gets to put in its version beside its files. Refused while the user's
   * cannot be saved: a version made without them would be based on what the user no longer sees.
   */
  agentWrite<T>(
    id: string,
    ops: readonly CanvasOp[],
    write: (canvas: { data: Buffer; pages: number } | null) => Promise<T>,
  ): Promise<T> {
    const gen = this.generation
    const accountId = this.store.account()
    return this.serial(id, async () => {
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      await this.store.waitForAccountReady()
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      await this.flushOrRefuse(id, gen, accountId)
      if (ops.length === 0) return write(null)
      const found = await this.store.getForAccount(id, accountId)
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      let doc = await this.docOf(found)
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      if (!doc) {
        await this.split(id, gen, accountId)
        doc = (await this.load(id, gen, accountId))?.doc ?? null
        if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      }
      if (!doc) throw new HostError('invalid_params', `${id} is not a canvas`)
      let next: CanvasDoc
      let json: string
      try {
        next = applyCanvasOps(doc, ops)
        json = stringifyCanvasDoc(next)
      } catch (error) {
        if (error instanceof CanvasError) throw canvasHostError(error)
        throw error
      }
      return write({
        data: Buffer.from(json, 'utf8'),
        pages: next.pages.length,
      })
    })
  }

  /**
   * A new version reached the artifact: unless it is the one this module just saved, clients
   * showing the canvas get the document again, with the user's pending operations still on top.
   */
  versioned(id: string): void {
    if (!this.live.has(id)) return
    const gen = this.generation
    const accountId = this.store.account()
    void this.serial(id, async () => {
      if (this.stale(gen)) return
      await this.store.waitForAccountReady()
      if (this.stale(gen)) return
      const before = this.live.get(id)?.version
      if (before === undefined) return
      const live = await this.load(id, gen, accountId).catch(() => null)
      if (this.stale(gen) || !live || live.version === before) return
      this.sendDoc(id, live)
      // What the version before could not take may fit this one.
      if (this.waitsForUser(live)) this.schedule(id, live, gen, accountId, this.retryDelayMs(1))
    })
  }

  /** The last client stopped showing the artifact: its pending operations are saved. */
  closed(id: string, port: string | null = null): void {
    const gen = this.generation
    const accountId = this.store.account()
    void this.serial(id, async () => {
      if (this.stale(gen)) return
      await this.store.waitForAccountReady()
      if (this.stale(gen)) return
      const live = this.live.get(id)
      if (!live) return
      live.closeAfterSave = true
      live.closedBy = port
      if (await this.flushNow(id, gen, accountId)) {
        if (!this.stale(gen)) this.drop(id)
      }
    })
  }

  private drop(id: string): void {
    const live = this.live.get(id)
    if (live?.timer) clearTimeout(live.timer)
    this.live.delete(id)
  }

  private dropRetained(key: string): void {
    const entry = this.retained.get(key)
    if (entry?.timer) clearTimeout(entry.timer)
    this.retained.delete(key)
  }

  private takeRetainedIntoLive(id: string, key: string): Live | null {
    const entry = this.retained.get(key)
    if (!entry) return null
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    this.retained.delete(key)
    this.live.set(id, entry.live)
    return entry.live
  }

  /**
   * Synchronously invalidates active operations for the outgoing account, cancels timers, clears
   * live state, and returns any canvases with pending operations or an in-flight write so they
   * can be flushed under `accountId` ownership.
   */
  detachForAccountChange(accountId: string | null): DetachedCanvas[] {
    this.generation += 1
    const detached: DetachedCanvas[] = []
    for (const [id, live] of [...this.live.entries()]) {
      if (live.timer) clearTimeout(live.timer)
      live.timer = null
      this.live.delete(id)
      if (live.pending.length > 0 || live.inFlightWrite !== null) {
        detached.push({ id, accountId, live })
      }
    }
    return detached
  }

  /** Flushes detached canvases under their outgoing account's ownership; retains transient failures. */
  async flushDetached(entries: readonly DetachedCanvas[]): Promise<void> {
    const dropGen = this.dropGeneration
    await Promise.all(
      entries.map(async ({ id, accountId, live }) => {
        if (this.dropGeneration !== dropGen) return
        if (live.inFlightWrite) {
          await live.inFlightWrite.catch(() => undefined)
        }
        if (this.dropGeneration !== dropGen || live.pending.length === 0) return
        try {
          await this.saveLive(id, accountId, live, { active: false })
        } catch (error) {
          if (this.dropGeneration !== dropGen) return
          this.deps.log(
            'warn',
            `The canvas changes of ${id} were not saved before account change: ${(error as Error).message}`,
          )
          if (isGoneSaveError(error)) return
          if (live.pending.length > 0) {
            this.retainFailed(id, accountId, live, dropGen, unsavedReason(error))
          }
        }
      }),
    )
  }

  private retainFailed(
    id: string,
    accountId: string | null,
    live: Live,
    dropGen: number,
    unsaved: CanvasUnsaved,
  ): void {
    if (this.dropGeneration !== dropGen || live.pending.length === 0) return
    const key = retainedKey(accountId, id)
    this.dropRetained(key)
    live.saveFailures += 1
    live.unsaved = unsaved
    const entry: RetainedCanvas = {
      id,
      accountId,
      live,
      timer: null,
      inFlightFlush: null,
    }
    this.retained.set(key, entry)
    if (unsaved === 'retrying') this.scheduleRetained(key, entry, dropGen)
  }

  private scheduleRetained(key: string, entry: RetainedCanvas, dropGen: number): void {
    if (this.dropGeneration !== dropGen || this.retained.get(key) !== entry) return
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(
      () => void this.flushRetained(key, entry, false, dropGen),
      this.retryDelayMs(entry.live.saveFailures),
    )
    entry.timer.unref?.()
  }

  private async flushRetained(
    key: string,
    entry: RetainedCanvas,
    retryAfterInFlight = false,
    dropGen: number = this.dropGeneration,
  ): Promise<boolean> {
    if (this.dropGeneration !== dropGen) return false
    if (this.retained.get(key) !== entry) return true
    if (entry.inFlightFlush) {
      await entry.inFlightFlush
      if (
        !retryAfterInFlight ||
        this.dropGeneration !== dropGen ||
        this.retained.get(key) !== entry
      ) {
        return this.retained.get(key) !== entry
      }
      if (entry.inFlightFlush) {
        await entry.inFlightFlush
        return this.retained.get(key) !== entry
      }
    }
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    const run = (async () => {
      if (this.dropGeneration !== dropGen || this.retained.get(key) !== entry) return
      if (entry.live.pending.length === 0) {
        this.retained.delete(key)
        return
      }
      try {
        await this.saveLive(entry.id, entry.accountId, entry.live, { active: false })
        if (this.retained.get(key) === entry && entry.live.pending.length === 0) {
          this.retained.delete(key)
        }
      } catch (error) {
        if (this.dropGeneration !== dropGen || this.retained.get(key) !== entry) return
        this.deps.log(
          'warn',
          `The canvas changes of ${entry.id} were not saved: ${(error as Error).message}`,
        )
        if (!isGoneSaveError(error) && entry.live.pending.length > 0) {
          entry.live.saveFailures += 1
          entry.live.unsaved = unsavedReason(error)
          if (entry.live.unsaved === 'retrying') this.scheduleRetained(key, entry, dropGen)
        } else {
          this.retained.delete(key)
        }
      }
    })()
    entry.inFlightFlush = run
    try {
      await run
    } finally {
      if (entry.inFlightFlush === run) entry.inFlightFlush = null
    }
    return this.retained.get(key) !== entry
  }

  /** Whether any failed outgoing canvas edits are retained under `accountId`. */
  hasRetainedFor(accountId: string | null): boolean {
    for (const entry of this.retained.values()) {
      if (entry.accountId === accountId) return true
    }
    return false
  }

  /** Retries any failed outgoing canvases retained under `accountId`. */
  async flushRetainedForAccount(accountId: string | null): Promise<void> {
    const matching = [...this.retained.entries()].filter(
      ([, entry]) => entry.accountId === accountId,
    )
    await Promise.all(matching.map(([key, entry]) => this.flushRetained(key, entry, true)))
  }

  /** Saves every pending change (active and retained), as the host stops. */
  async flushAll(): Promise<void> {
    await this.store.waitForAccountReady()
    await Promise.all([
      ...[...this.live.keys()].map((id) => this.flush(id)),
      ...[...this.retained.entries()].map(([key, entry]) => this.flushRetained(key, entry, true)),
    ])
  }

  /** Drops every live and retained canvas from memory without writing. */
  dropAll(): void {
    this.generation += 1
    this.dropGeneration += 1
    for (const id of [...this.live.keys()]) this.drop(id)
    for (const key of [...this.retained.keys()]) this.dropRetained(key)
  }
}

function hasObject(doc: CanvasDoc, id: string): boolean {
  return [...doc.canvases, ...doc.pages, ...doc.notes].some((object) => object.id === id)
}

/**
 * The frames removed (including every frame on a removed sheet) or whose backing HTML file is
 * replaced by `ops`. Moving, resizing, renaming or reordering a frame touches only canvas.json and
 * is allowed while an agent writes the frame's file.
 */
function removedPages(doc: CanvasDoc, ops: readonly CanvasOp[]): Set<string> {
  const pages = new Set<string>()
  for (const op of ops) {
    if (op.op === 'remove') {
      pages.add(op.id)
      for (const page of doc.pages) if (page.canvas === op.id) pages.add(page.id)
    } else if (op.op === 'set' && op.key === 'file') {
      pages.add(op.id)
    }
  }
  return pages
}
