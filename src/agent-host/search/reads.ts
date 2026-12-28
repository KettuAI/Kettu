// What a thread worker answers about the search index: the sessions that hold the words of a
// search, and the text around them. The writer reads its own index; a reader opens the file
// read-only when it first needs it and opens it again if the writer made it anew.

import { statSync } from 'node:fs'
import { countMatchSpans, foldBulk } from '@shared/search-fold'
import type { ThreadDb } from '../threads/db'
import type { Indexer } from './indexer'
import {
  isIndexDamaged,
  type BuildProgress,
  type Candidate,
  type IndexLog,
  SearchIndex,
  type SessionMatch,
  type Snippet,
  type SnippetPick,
} from './index'

export interface SearchAnswer {
  candidates: Candidate[]
  /** The index is still being built, so the answer may be partial. */
  indexing: BuildProgress | null
}

export interface FindAnswer {
  matches: SessionMatch[]
  /** There are more matches than were kept, the oldest being left out. */
  capped: boolean
  indexing: BuildProgress | null
}

export class IndexReads {
  private opened: { index: SearchIndex; id: string } | null = null
  private suspended = false

  constructor(
    private readonly file: string,
    private readonly db: ThreadDb,
    private readonly log: IndexLog,
    /** The indexer of this worker when it is the writer, which owns the index. */
    private readonly indexer: Indexer | null,
  ) {}

  find(words: readonly string[]): SearchAnswer {
    const index = this.index()
    if (!index) return { candidates: [], indexing: this.unbuilt() }
    try {
      return { candidates: index.find(words), indexing: index.build() }
    } catch (error) {
      this.failed(error)
      return { candidates: [], indexing: this.unbuilt() }
    }
  }

  findIn(
    sessionId: string,
    words: readonly string[],
    limit: number,
    messagesOnly = false,
  ): FindAnswer {
    const index = this.index()
    if (!index) return { matches: [], capped: false, indexing: this.unbuilt() }
    try {
      // The index holds tool calls, thoughts and cards as the agent's too; the thread tells them apart.
      const among = messagesOnly ? this.db.writtenAt(sessionId) : undefined
      const found = index.findIn(sessionId, words, limit, among)
      if (found.matches.length === 0 && words.length > 0 && index.mark(sessionId) === null) {
        return { ...this.findInThreadDb(sessionId, words, limit, among), indexing: index.build() }
      }
      return { ...found, indexing: index.build() }
    } catch (error) {
      this.failed(error)
      return { matches: [], capped: false, indexing: this.unbuilt() }
    }
  }

  /**
   * Direct single-session scan fallback over `threads.db` when a session is excluded from
   * `search-*.db` (such as an archived `bot_work` session opened for read-only inspection).
   */
  private findInThreadDb(
    sessionId: string,
    words: readonly string[],
    limit: number,
    among?: ReadonlySet<number>,
  ): { matches: SessionMatch[]; capped: boolean } {
    if (words.length === 0 || limit <= 0) return { matches: [], capped: false }
    const state = this.db.threadState(sessionId)
    if (!state || state.nextPos <= 0) return { matches: [], capped: false }
    const WINDOW = 200
    const collected: SessionMatch[] = []
    let capped = false
    for (let to = state.nextPos; to > 0; to -= WINDOW) {
      const from = Math.max(0, to - WINDOW)
      const batch = this.db.messagesIn(sessionId, from, to)
      for (let i = batch.length - 1; i >= 0; i--) {
        const item = batch[i]!
        if (among && !among.has(item.pos)) continue
        const folded = foldBulk(item.text)
        let allMatched = true
        for (const word of words) {
          if (!folded.includes(word)) {
            allMatched = false
            break
          }
        }
        if (!allMatched) continue
        if (collected.length >= limit) {
          capped = true
          break
        }
        collected.push({
          pos: item.pos,
          entryId: item.entryId,
          role: item.role === 'user' ? 'user' : 'agent',
          occurrences: Math.max(1, countMatchSpans(folded, words)),
        })
      }
      if (capped) break
    }
    collected.reverse()
    return { matches: collected, capped }
  }

  snippets(words: readonly string[], picks: readonly SnippetPick[]): Snippet[] {
    const index = this.index()
    if (!index || words.length === 0) return []
    try {
      return index.snippets(words, picks)
    } catch (error) {
      this.failed(error)
      return []
    }
  }

  close(): void {
    this.opened?.index.close()
    this.opened = null
  }

  /** Shrinks page cache on an already-open search handle without opening the file on demand. */
  shrinkMemory(): void {
    if (this.indexer) {
      this.indexer.current()?.shrinkMemory()
      return
    }
    this.opened?.index.shrinkMemory()
  }

  /** Releases the read-only handle and refuses to reopen until `resume()` is called. */
  suspend(): void {
    this.suspended = true
    this.close()
  }

  /** Allows opening the search index again after a rebuild finishes. */
  resume(): void {
    this.suspended = false
  }

  /** Nothing is indexed yet, because the file is not there or not readable: all is still to do. */
  private unbuilt(): BuildProgress | null {
    const total = this.db.threadCount()
    return total > 0 ? { done: 0, total } : null
  }

  private failed(error: unknown): void {
    if (isIndexDamaged(error)) this.close()
    else throw error
  }

  private index(): SearchIndex | null {
    if (this.suspended) return null
    if (this.indexer) return this.indexer.current()
    let id: string
    try {
      const stat = statSync(this.file)
      id = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`
    } catch {
      this.close()
      return null
    }
    if (this.opened?.id === id) return this.opened.index
    this.close()
    const index = SearchIndex.openReader(this.file, this.log)
    if (index) this.opened = { index, id }
    return index
  }
}
