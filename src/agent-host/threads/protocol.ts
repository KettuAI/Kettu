// Messages between the thread store in the host and the thread worker that owns the database.

import type { OutlineTitle } from '@shared/agent-host'
import type { ArtifactState } from '@shared/artifacts'
import type { ArtifactCall } from '../artifacts/model'
import type { RuntimeCall } from '../artifacts/runtime/calls'
import type { HostMessage } from '../i18n'
import type { RoutineCall } from '../routines/calls'
import type { TaskCall } from '../workflow/model'
import type { AutoFixCall } from '../autofix/calls'
import type { BotRecordCall } from '../bots/records/calls'
import type { ThreadEntry } from '@shared/thread'
import type {
  ImageMode,
  PageWindowOptions,
  PositionedEntry,
  StoredSession,
  ThreadHead,
  ThreadWrite,
} from './model'
import type { StoredOrigin } from './origins'
import type { EntryStorageFormat } from './entry-codec'

/** Serializable storage options forwarded from host to thread workers. */
export interface ThreadWorkerStorageOptions {
  /** Entry encoding format for new writes. Defaults to `'zstd'`, which 0.1.112 and later read. */
  entryFormat?: EntryStorageFormat
  /** Write newly persisted blobs to `<stateDir>/blobs` + `blob_refs`. Defaults to `true`. */
  externalBlobs?: boolean
  /** Override external blob directory (defaults to `<dirname(file)>/blobs`). */
  blobsDir?: string | null
}

/**
 * What the worker is started with: the database, and the folder of the artifacts' HTML. A
 * `reader` only reads the pages, outlines and bytes of threads, beside the worker that writes.
 */
export interface ThreadWorkerData {
  file: string
  contentDir: string | null
  reader?: boolean
  /** Optional storage format settings, for tests that write the older format. */
  storage?: ThreadWorkerStorageOptions
  /** Defer initial search index reconcile until `setSearchExcluded` delivers the exclusion set. */
  deferSearchIndex?: boolean
  /** Initial session IDs excluded from the search index (e.g. archived `bot_work` sessions). */
  excludedSearchSessions?: string[]
  /**
   * Set on the writer while `kettu-core` keeps the search index: it opens none until
   * `openSearchIndex`, and answers each write with its `WriteMarks`.
   */
  searchInCore?: boolean
  /** When true on the writer, coordinate search reader release with the host before rebuilds. */
  coordinateSearchReader?: boolean
  /** When true on a reader, start with the search index handle suspended until resumed. */
  suspendSearchReader?: boolean
}

/**
 * How the database opened: as it was, new, recovered from corruption (the old file moved aside),
 * left alone because a newer app wrote it, or not at all.
 */
export type ThreadDbStatus = 'ok' | 'created' | 'recovered' | 'newer' | 'unavailable'

/**
 * `corrupt`: the file was damaged and is replaced by an empty one, so every thread is gone.
 * `conflict`: a write does not fit what is stored and changed nothing; write the thread whole.
 * For an artifact, it is not in the state the call assumed, which the error's data gives.
 * `unavailable`: the database is not open, or the store has closed.
 * `not_found`, `deleted`: no such artifact or version in reach, or the artifact is in Recently
 * deleted.
 * `invalid`, `too_large`: a write of an artifact's data that does not apply, or would not fit.
 * `full`: the disk has no room for the write, which changed nothing.
 */
export type ThreadErrorCode =
  | 'corrupt'
  | 'conflict'
  | 'unavailable'
  | 'not_found'
  | 'deleted'
  | 'invalid'
  | 'too_large'
  | 'full'

export type ThreadRequest =
  | {
      id: number
      op: 'page'
      sessionId: string
      before: number | null
      from: number | null
      images?: ImageMode
      digest?: boolean
    }
  | {
      id: number
      op: 'pageWindow'
      sessionId: string
      before: number
      options: PageWindowOptions
      images?: ImageMode
      digest?: boolean
    }
  | {
      id: number
      op: 'tail'
      sessionId: string
      from: number
      images?: ImageMode
      digest?: boolean
    }
  | { id: number; op: 'entry'; sessionId: string; entryId: string; images?: ImageMode }
  | { id: number; op: 'head'; sessionId: string }
  | { id: number; op: 'latestTurnReply'; sessionId: string }
  | { id: number; op: 'titleEntries'; sessionId: string }
  | { id: number; op: 'byKind'; sessionId: string; kind: ThreadEntry['kind'] }
  | {
      id: number
      op: 'history'
      sessionId: string
      before: number | null
      limit: number
      cutAt: string | null
    }
  | { id: number; op: 'load'; sessionId: string }
  | { id: number; op: 'window'; sessionId: string; linkless: boolean }
  | { id: number; op: 'write'; sessionId: string; change: ThreadWrite }
  | { id: number; op: 'remove'; sessionIds: string[] }
  | { id: number; op: 'sentRefs'; after: string | null }
  | { id: number; op: 'blob'; sessionId: string; hash: string }
  | { id: number; op: 'mentions'; sessionId: string; text: string }
  | { id: number; op: 'outline'; sessionId: string }
  | { id: number; op: 'usages'; sessionIds: string[] }
  | { id: number; op: 'search'; words: string[] }
  | {
      id: number
      op: 'find'
      sessionId: string
      words: string[]
      limit: number
      /** Only what the user and the agent wrote, without tool calls, thoughts and cards. */
      messagesOnly?: boolean
    }
  | { id: number; op: 'snippets'; words: string[]; picks: { sessionId: string; pos: number }[] }
  | { id: number; op: 'outputs'; sessionId: string; accountId?: string | null }
  | { id: number; op: 'setOutlineTitles'; sessionId: string; titles: OutlineTitle[] }
  | { id: number; op: 'origins'; sessionId: string }
  | { id: number; op: 'putOrigin'; sessionId: string; origin: StoredOrigin }
  | { id: number; op: 'artifact'; call: ArtifactCall }
  | { id: number; op: 'runtime'; call: RuntimeCall }
  | { id: number; op: 'routine'; call: RoutineCall }
  | { id: number; op: 'task'; call: TaskCall }
  | { id: number; op: 'autofix'; call: AutoFixCall }
  // The Bots' own database, answered whether or not the threads' opened.
  | { id: number; op: 'bots'; call: BotRecordCall }
  | { id: number; op: 'closeSearchReader'; suspend?: boolean }
  | { id: number; op: 'resumeSearchReader' }
  | { id: number; op: 'searchReaderAck'; token: number }
  // The program that kept the search index failed: this worker keeps one from now on.
  | { id: number; op: 'openSearchIndex'; excludedSessionIds?: string[] }
  | { id: number; op: 'setSearchExcluded'; sessionIds: string[] }
  | { id: number; op: 'excludeSearchSessions'; sessionIds: string[] }
  | { id: number; op: 'includeSearchSessions'; sessionIds: string[] }
  | { id: number; op: 'rebuildSearchIndex'; excludedSessionIds?: string[] }
  | { id: number; op: 'shrinkMemory' }
  | { id: number; op: 'close' }

/** 大线程 `load` 响应的分片原始 UTF-8 JSON 数组载荷，经 Transferable 零拷贝回传后在宿主侧逐片解析。 */
export interface EncodedThreadLoad {
  costCleared?: boolean
  sessionId: string
  head: ThreadHead
  session: StoredSession
  /** 每片均为合法 JSON 数组 `[PositionedEntry, ...]` 的独立 UTF-8 字节缓冲，避免单块巨型字符串导致 V8 OOM。 */
  entryChunks: Uint8Array[]
  entryCount: number
  setAside: PositionedEntry[]
  /** For a window read: where it starts, and the entries before that left out. */
  window?: { from: number; left: [string, number][] }
}

export type ThreadReply =
  | { type: 'ready'; status: ThreadDbStatus }
  // The database was damaged and replaced by an empty one, which a reader must open again.
  | { type: 'recovered' }
  // The writer is about to recreate or finished recreating the search index; suspend or resume readers.
  | { type: 'searchReader'; action: 'suspend' | 'resume'; token: number }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'result'; id: number; value: unknown; encoding?: 'thread-load' }
  | {
      type: 'error'
      id: number
      message: string
      code: ThreadErrorCode | null
      data?: ArtifactState
      // What the user reads for it, which the host words in their language.
      text?: HostMessage
    }
