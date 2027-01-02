// The search index kept by `kettu-core` (native/core), in a file of its own beside today's. It reads
// the thread database itself: the store tells it which positions of a thread were written, and the
// program reads in by itself what it was never told of. The answers are those of `IndexReads`, which
// the thread workers give once the program has failed.

import type { CoreMessage, CoreProgram, CoreService } from '../core/program'
import type { LogFn } from '../storage'
import type { ThreadWrite, WriteMarks } from '../threads/model'
import type { Snippet, SnippetPick } from './index'
import { isDeferredEntry } from './messages'
import type { FindAnswer, SearchAnswer } from './reads'

export const CORE_INDEX_FILE = 'search-core.db'

/** How long the first look at all threads waits, so the window comes up first. */
const START_DELAY_MS = 3_000
/** How long writes are kept until they are told at once; a question takes them along. */
const TELL_AFTER_MS = 5_000

type Reply = CoreMessage &
  (
    | { type: 'result'; id: number; value?: unknown }
    | { type: 'error'; id: number; message: string }
    | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  )

export interface CoreSearchOptions {
  /** The index, and the thread database. */
  file: string
  threads: string
  /** The sessions left out; the program waits for `setExcluded` when they are not known yet. */
  excluded: readonly string[] | null
  log: LogFn
  /** The program failed: what it did is for the thread workers now. */
  failed: () => void
  startDelayMs?: number
}

/** A write as the index sees it: the positions whose text is settled, and those that still run. */
export interface IndexedWrite {
  settled: number[]
  running: number[]
  cut: number | null
  replace: boolean
}

/** What the index has to know of a write, taken before the host changes its entries further. */
export function indexedWrite(change: ThreadWrite): IndexedWrite {
  const settled: number[] = []
  const running: number[] = []
  for (const { pos, entry } of change.entries)
    (isDeferredEntry(entry) ? running : settled).push(pos)
  const replace = change.replace === true
  return { settled, running, cut: replace ? 0 : (change.cut ?? null), replace }
}

export class CoreSearch {
  private service: CoreService | null
  private asked = 0
  private readonly waiting = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >()
  /**
   * Threads with entries that still run, which the index leaves out: their positions, and the mark
   * up to which the index holds all but them.
   */
  private readonly running = new Map<string, { from: number | null; positions: Set<number> }>()
  /** Writes not told yet. */
  private changes: object[] = []
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    program: CoreProgram,
    private readonly options: CoreSearchOptions,
  ) {
    const { file, threads, excluded, startDelayMs } = options
    this.service = program.open(
      'search',
      {
        file,
        threads,
        dotless: 'I'.toLocaleLowerCase() !== 'i',
        ...(excluded ? { excluded } : {}),
        delay: startDelayMs ?? START_DELAY_MS,
      },
      {
        message: (message) => this.receive(message as Reply),
        failed: () => {
          this.service = null
          this.release()
          options.failed()
        },
      },
    )
  }

  /** False when the program could not be asked from the start; `failed` is not called then. */
  get isOpen(): boolean {
    return this.service !== null
  }

  /** Tells of a write that was committed, in the order of the thread's writes. */
  written(sessionId: string, write: IndexedWrite, { before, after }: WriteMarks): void {
    const { settled, cut, replace } = write
    const known = this.running.get(sessionId)
    let from = known ? known.from : before
    const positions = new Set(replace ? [] : known?.positions)
    if (replace) from = null
    for (const pos of positions) if (cut !== null && pos >= cut) positions.delete(pos)
    for (const pos of settled) positions.delete(pos)
    for (const pos of write.running) positions.add(pos)
    const open = positions.size > 0
    const told = !open || settled.length > 0 || cut !== null
    if (told) {
      this.changes.push({
        session: sessionId,
        ...(cut === null ? {} : { cut }),
        at: settled,
        from,
        to: after,
        open,
      })
      this.timer ??= setTimeout(() => this.tellChanges(), TELL_AFTER_MS).unref()
      // What comes next adds to this, as the program remembers it for a thread it knew nothing of.
      from ??= after - 1
    }
    if (open) this.running.set(sessionId, { from, positions })
    else this.running.delete(sessionId)
  }

  removed(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) this.running.delete(sessionId)
    this.tell('removed', { sessions: sessionIds })
  }

  /** The thread database was replaced, or its writer started again and may have left a write untold. */
  recovered(): void {
    this.running.clear()
    this.tell('recovered', {})
  }

  setExcluded(sessionIds: readonly string[]): void {
    this.tell('excluded', { sessions: sessionIds })
  }

  exclude(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) this.running.delete(sessionId)
    this.tell('exclude', { sessions: sessionIds })
  }

  include(sessionIds: readonly string[]): void {
    this.tell('include', { sessions: sessionIds })
  }

  shrinkMemory(): void {
    this.tell('shrink', {})
  }

  /** Null, as for the next two, when the program failed and the workers have to answer. */
  search(words: readonly string[]): Promise<SearchAnswer | null> {
    return this.ask('search', { words })
  }

  find(
    sessionId: string,
    words: readonly string[],
    limit: number,
    messagesOnly: boolean,
  ): Promise<FindAnswer | null> {
    return this.ask('find', { session: sessionId, words, limit, written: messagesOnly })
  }

  snippets(words: readonly string[], picks: readonly SnippetPick[]): Promise<Snippet[] | null> {
    return this.ask('snippets', { words, picks })
  }

  /** Makes the index again from the threads; false when that is for the workers. */
  async rebuild(excluded: readonly string[] | undefined): Promise<boolean> {
    this.running.clear() // What they wait for is read in with the rest.
    return (await this.ask('rebuild', excluded ? { excluded } : {})) !== null
  }

  /** Applies what was told and closes the index. */
  async close(): Promise<void> {
    this.tellChanges()
    const { service } = this
    this.service = null
    this.release()
    await service?.close()
  }

  private tellChanges(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const { changes } = this
    if (changes.length === 0) return
    this.changes = []
    this.service?.send({ op: 'written', changes })
  }

  private tell(op: string, body: object): void {
    this.tellChanges()
    this.service?.send({ op, ...body })
  }

  private ask<T>(op: string, body: object): Promise<T | null> {
    const { service } = this
    if (!service) return Promise.resolve(null)
    this.tellChanges()
    return new Promise((resolve, reject) => {
      const id = ++this.asked
      this.waiting.set(id, { resolve: resolve as (value: unknown) => void, reject })
      service.send({ op, id, ...body })
    })
  }

  private release(): void {
    const waiting = [...this.waiting.values()]
    this.waiting.clear()
    for (const { resolve } of waiting) resolve(null)
  }

  private receive(reply: Reply): void {
    if (reply.type === 'log') {
      this.options.log(reply.level, `Thread database: ${reply.message}`)
      return
    }
    const waiting = this.waiting.get(reply.id)
    this.waiting.delete(reply.id)
    if (reply.type === 'error') waiting?.reject(new Error(reply.message))
    else waiting?.resolve(reply.value ?? {})
  }
}
