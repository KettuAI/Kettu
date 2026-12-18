// The canvas documents being worked on: each canvas artifact a client shows has one here, the
// latest version's `canvas.json` with the operations clients sent since. Operations apply in the
// order they arrive, the last one winning per property, and go to every client showing the
// artifact; a user's become a version once the canvas has been quiet a while, or when the last
// client closes it. Everything for one artifact runs in turn, so a version and an operation never
// interleave.

import {
  applyCanvasOps,
  CANVAS_FILE,
  CanvasError,
  parseCanvasDoc,
  stringifyCanvasDoc,
  type CanvasDoc,
  type CanvasOp,
} from '@shared/canvas-doc'
import { CANVAS_SPLIT_NOTE, type CanvasEvent, type CanvasState } from '@shared/artifact-canvas'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import { splitLegacyCanvas } from '@shared/canvas-legacy'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { LogFn } from '../storage'
import type { ArtifactErrorCode, ArtifactStore, FoundVersion } from './store'

/** How long a canvas stays quiet before the user's operations become a version. */
export const CANVAS_QUIET_MS = 30_000
/** Maximum reload-and-merge retries when `store.write` hits a concurrent version conflict. */
const MAX_SAVE_CONFLICT_RETRIES = 3
/** Initial and upper-bound backoff delays for retrying failed canvas saves. */
const SAVE_RETRY_BASE_MS = 2_000
const SAVE_RETRY_MAX_MS = 60_000

/** The file of a page the user drew, until an agent writes it. */
const BLANK_PAGE =
  '<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width">\n</head>\n<body></body>\n</html>\n'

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
  /** True once the last viewer closed while pending changes awaited a retry. */
  closeAfterSave: boolean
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

function isTerminalSaveError(error: unknown): boolean {
  const reason = artifactErrorReason(error)
  return reason === 'not_found' || reason === 'deleted'
}

function isRetryableConflict(error: unknown): boolean {
  if (artifactErrorReason(error) !== 'conflict') return false
  const held = (error as { state?: { held?: unknown[] } | null }).state?.held
  return !Array.isArray(held) || held.length === 0
}

export class LiveCanvases {
  private readonly live = new Map<string, Live>()
  private readonly queue = new Map<string, Promise<unknown>>()
  /** Monotonically incremented on `dropAll()` so in-flight work from an older account exits. */
  private generation = 0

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
        throw new HostError(
          'invalid_params',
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
    options: { writable?: boolean } = {},
  ): Promise<Live | null> {
    if (this.stale(gen)) return null
    const found = await this.store.get(id)
    if (this.stale(gen)) return null
    if (options.writable) this.store.refuseDeleted(found)
    const current = this.live.get(id)
    if (current && current.version === found.artifact.head) return current
    return this.loadFrom(id, found, current, gen)
  }

  private async loadFrom(
    id: string,
    found: FoundVersion,
    current: Live | undefined,
    gen: number,
  ): Promise<Live | null> {
    const doc = await this.docOf(found)
    if (this.stale(gen)) return null
    if (!doc) {
      if (current) this.drop(id)
      return null
    }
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
    const live: Live = {
      version: found.artifact.head,
      base: doc,
      pending,
      doc: next,
      seq: (current?.seq ?? 0) + 1,
      timer: current?.timer ?? null,
      saveFailures: current?.saveFailures ?? 0,
      closeAfterSave: current?.closeAfterSave ?? false,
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
    return this.serial(id, async () => {
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const live = await this.load(id, gen)
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      if (live) {
        live.closeAfterSave = false
        return { version: live.version, seq: live.seq, doc: live.doc, legacy: false }
      }
      const found = await this.store.get(id)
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
  private async split(id: string, gen: number): Promise<Live> {
    if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
    const found = await this.store.get(id)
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
    const changes = [
      ...[...split.files].map(([path, text]) => ({ path, data: Buffer.from(text, 'utf8') })),
      { path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(split.doc), 'utf8') },
      { path: ARTIFACT_ENTRY, data: null },
    ]
    const { version } = await this.store.write({
      id,
      baseVersion: found.artifact.head,
      changes,
      pages: split.doc.pages.length,
      author: null,
      note: CANVAS_SPLIT_NOTE,
    })
    if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
    this.deps.log('info', `Split ${id} into the canvas format as version ${version}`)
    const live = await this.load(id, gen)
    if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
    if (!live) throw new HostError('internal', `${id} has no canvas document after its split`)
    this.deps.send(this.deps.ports(id), { id, seq: live.seq, doc: live.doc, version: live.version })
    return live
  }

  /**
   * Converts an old canvas into the canvas format as a new version, once, when a client opens it;
   * `from` is the version it was converted from, null when it already was a canvas document.
   */
  convert(id: string): Promise<{ version: number; from: number | null }> {
    const gen = this.generation
    return this.serial(id, async () => {
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const live = await this.load(id, gen)
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      if (live) return { version: live.version, from: null }
      const from = (await this.store.get(id)).artifact.head
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const split = await this.split(id, gen)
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
    return this.serial(id, async () => {
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const loaded = await this.load(id, gen, { writable: true })
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const live = loaded ?? (await this.split(id, gen))
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const pages = touchedPages(live.doc, ops)
      this.store.refuseHeld(
        id,
        live.version,
        (piece) => piece.kind === 'frame' && pages.has(piece.id),
      )
      let doc: CanvasDoc
      try {
        doc = applyCanvasOps(live.doc, ops)
      } catch (error) {
        if (error instanceof CanvasError) throw new HostError('invalid_params', error.message)
        throw error
      }
      live.doc = doc
      live.pending.push(...ops)
      live.seq++
      live.saveFailures = 0
      live.closeAfterSave = false
      this.deps.send(this.deps.ports(id), { id, seq: live.seq, ops: [...ops], client, clientSeq })
      this.schedule(id, live, gen)
      return { seq: live.seq }
    })
  }

  private schedule(id: string, live: Live, gen: number, delayMs?: number): void {
    if (this.stale(gen)) return
    if (live.timer) clearTimeout(live.timer)
    live.timer = setTimeout(
      () => void this.flushForGeneration(id, gen),
      delayMs ?? this.deps.quietMs ?? CANVAS_QUIET_MS,
    )
    live.timer.unref?.()
  }

  private flushForGeneration(id: string, gen: number): Promise<void> {
    if (this.stale(gen)) return Promise.resolve()
    return this.serial(id, async () => {
      if (this.stale(gen)) return
      const flushed = await this.flushNow(id, gen)
      if (this.stale(gen)) return
      if (flushed && this.live.get(id)?.closeAfterSave) this.drop(id)
    })
  }

  /** Writes the user's pending operations as a version now. */
  flush(id: string): Promise<void> {
    return this.flushForGeneration(id, this.generation)
  }

  private async savePending(id: string, gen: number, prefetched?: FoundVersion): Promise<void> {
    if (this.stale(gen)) return
    let live = this.live.get(id)
    if (!live || live.pending.length === 0) return
    if (live.timer) clearTimeout(live.timer)
    live.timer = null

    let nextFound: FoundVersion | undefined = prefetched
    let didReload = false
    for (let attempt = 0; attempt <= MAX_SAVE_CONFLICT_RETRIES; attempt++) {
      if (this.stale(gen)) return
      const found = nextFound ?? (await this.store.get(id))
      nextFound = undefined
      if (this.stale(gen)) return
      this.store.refuseDeleted(found)
      if (live.version !== found.artifact.head) {
        const reloaded = await this.loadFrom(id, found, live, gen)
        if (this.stale(gen)) return
        if (!reloaded) return
        live = reloaded
        didReload = true
        if (reloaded.pending.length === 0) {
          live.saveFailures = 0
          this.deps.send(this.deps.ports(id), {
            id,
            seq: live.seq,
            doc: live.doc,
            version: live.version,
          })
          return
        }
      }
      // A page the user drew has no file yet: it starts as an empty page, for an agent to fill.
      const has = new Set(found.files.map((f) => f.path))
      const blank = [...new Set(live.doc.pages.map((p) => p.file))].filter((file) => !has.has(file))
      try {
        const { version } = await this.store.write({
          id,
          baseVersion: live.version,
          changes: [
            { path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(live.doc), 'utf8') },
            ...blank.map((path) => ({ path, data: Buffer.from(BLANK_PAGE, 'utf8') })),
          ],
          pages: live.doc.pages.length,
          author: null,
          note: null,
        })
        if (this.stale(gen)) return
        live.version = version
        live.base = live.doc
        live.pending = []
        live.saveFailures = 0
        if (didReload) {
          this.deps.send(this.deps.ports(id), {
            id,
            seq: live.seq,
            doc: live.doc,
            version: live.version,
          })
        }
        return
      } catch (error) {
        if (this.stale(gen)) return
        if (isRetryableConflict(error) && attempt < MAX_SAVE_CONFLICT_RETRIES) {
          continue
        }
        throw error
      }
    }
  }

  private async flushNow(id: string, gen: number): Promise<boolean> {
    if (this.stale(gen)) return false
    const live = this.live.get(id)
    if (!live || live.pending.length === 0) return true
    try {
      await this.savePending(id, gen)
      return !this.stale(gen)
    } catch (error) {
      if (this.stale(gen)) return false
      this.deps.log(
        'warn',
        `The canvas changes of ${id} were not saved: ${(error as Error).message}`,
      )
      if (isTerminalSaveError(error)) {
        this.drop(id)
        return false
      }
      const current = this.live.get(id)
      if (current && current.pending.length > 0) {
        current.saveFailures += 1
        this.schedule(id, current, gen, this.retryDelayMs(current.saveFailures))
      }
      return false
    }
  }

  /**
   * Runs a soft delete inside the artifact's serial queue after flushing any pending canvas
   * operations, so client edits cannot interleave with or be lost by tombstoning.
   */
  beforeDelete<T>(id: string, project: string | undefined, work: () => Promise<T>): Promise<T> {
    const gen = this.generation
    return this.serial(id, async () => {
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      const live = this.live.get(id)
      if (live && live.pending.length > 0) {
        const found = await this.store.get(id, project !== undefined ? { project } : {})
        if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
        if (found.artifact.deletedAt === null) {
          try {
            await this.savePending(id, gen, found)
          } catch (error) {
            this.deps.log(
              'warn',
              `The canvas changes of ${id} were not saved before delete: ${(error as Error).message}`,
            )
            if (!this.stale(gen)) {
              const current = this.live.get(id)
              if (current && current.pending.length > 0 && !isTerminalSaveError(error)) {
                current.saveFailures += 1
                this.schedule(id, current, gen, this.retryDelayMs(current.saveFailures))
              }
            }
            throw error
          }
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

  /** Drops any in-memory live canvas state for an erased artifact without writing. */
  discard(id: string): Promise<void> {
    const gen = this.generation
    return this.serial(id, async () => {
      if (this.stale(gen)) return
      this.drop(id)
    })
  }

  /**
   * An agent's write that carries canvas operations: the user's pending ones become their own
   * version first, so each version names its author, then the agent's apply to the latest
   * document, which `write` gets to put in its version beside its files.
   */
  agentWrite<T>(
    id: string,
    ops: readonly CanvasOp[],
    write: (canvas: { data: Buffer; pages: number } | null) => Promise<T>,
  ): Promise<T> {
    const gen = this.generation
    return this.serial(id, async () => {
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      await this.flushNow(id, gen)
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      if (ops.length === 0) return write(null)
      const found = await this.store.get(id)
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      let doc = await this.docOf(found)
      if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      if (!doc) {
        await this.split(id, gen)
        doc = (await this.load(id, gen))?.doc ?? null
        if (this.stale(gen)) throw new HostError('conflict', 'Live canvas state was reset')
      }
      if (!doc) throw new HostError('invalid_params', `${id} is not a canvas`)
      let next: CanvasDoc
      try {
        next = applyCanvasOps(doc, ops)
      } catch (error) {
        if (error instanceof CanvasError) throw new HostError('invalid_params', error.message)
        throw error
      }
      return write({
        data: Buffer.from(stringifyCanvasDoc(next), 'utf8'),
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
    void this.serial(id, async () => {
      if (this.stale(gen)) return
      const before = this.live.get(id)?.version
      if (before === undefined) return
      const live = await this.load(id, gen).catch(() => null)
      if (this.stale(gen) || !live || live.version === before) return
      this.deps.send(this.deps.ports(id), {
        id,
        seq: live.seq,
        doc: live.doc,
        version: live.version,
      })
    })
  }

  /** The last client stopped showing the artifact: its pending operations are saved. */
  closed(id: string): void {
    const gen = this.generation
    void this.serial(id, async () => {
      if (this.stale(gen)) return
      const live = this.live.get(id)
      if (!live) return
      live.closeAfterSave = true
      if (await this.flushNow(id, gen)) {
        if (!this.stale(gen)) this.drop(id)
      }
    })
  }

  private drop(id: string): void {
    const live = this.live.get(id)
    if (live?.timer) clearTimeout(live.timer)
    this.live.delete(id)
  }

  /** Saves every pending change, as the host stops. */
  async flushAll(): Promise<void> {
    await Promise.all([...this.live.keys()].map((id) => this.flush(id)))
  }

  /** Drops every live canvas from memory without writing (e.g. after switching accounts). */
  dropAll(): void {
    this.generation += 1
    for (const id of [...this.live.keys()]) this.drop(id)
  }
}

/** The frames the operations change or remove, those on a removed canvas sheet included. */
function touchedPages(doc: CanvasDoc, ops: readonly CanvasOp[]): Set<string> {
  const pages = new Set<string>()
  for (const op of ops) {
    if (op.op === 'add') continue
    pages.add(op.id)
    if (op.op === 'remove') {
      for (const page of doc.pages) if (page.canvas === op.id) pages.add(page.id)
    }
  }
  return pages
}
