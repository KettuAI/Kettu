// Messages between the usage manager in the host and the usage worker that owns the database
// and reads the agents' logs.

import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import type { ClockRequest, ScanProgress } from '@shared/usage'
import type { BucketQuery, DbSummaryFilter, SourceMap, UsageDbStatus } from './db'
import type { UsageRow } from './model'

/**
 * What the watcher noticed in an agent's log folders since the scan before, which the next scan
 * asks the disk about instead of walking them.
 */
export interface LogChanges {
  /** The files and folders it named. */
  paths: readonly string[]
  /** It follows every folder, so whatever was added, moved or removed is among them. */
  followed: boolean
}

export interface ScanRequest {
  agents: AgentId[]
  // Each agent's own environment, which carries the configuration folder picked for it.
  envs: Partial<Record<AgentId, Record<string, string | undefined>>>
  /** Optional extra user-configured local log paths per agent. */
  extraPaths?: Partial<Record<AgentId, readonly string[]>>
  /** Optional sibling-claimed paths excluded from default-instance auto-discovery. */
  excludePaths?: Partial<Record<AgentId, readonly string[]>>
  /** Log folders of the harness that shares an agent's log format (Pi and Oh My Pi). */
  peerPaths?: Partial<Record<AgentId, readonly string[]>>
  /** Every log folder of the harnesses that share a log format, which decide who owns a file. */
  peerFolders?: { pi: readonly string[]; omp: readonly string[] }
  /** Agents whose saved file cursors should be ignored on this scan (e.g. after ownership transfer). */
  ignoreCursors?: readonly AgentId[]
  /** The agents whose log folders need no walk. */
  changed?: Partial<Record<AgentId, LogChanges>>
  home: string
  platform: Platform
}

/**
 * How one agent's part of a scan went; `found` is false when its logs are not there, or null when
 * scanning failed before it could tell.
 */
export interface ScanResult {
  agentId: AgentId
  found: boolean | null
  error: string | null
}

export type UsageRequest =
  | { id: number; op: 'write'; rows: UsageRow[] }
  | {
      id: number
      op: 'summary'
      dayStarts: number[]
      from: number
      to: number
      sources: SourceMap
      clock?: ClockRequest
      filter?: DbSummaryFilter
    }
  | { id: number; op: 'projects' }
  | { id: number; op: 'buckets'; query: BucketQuery }
  | { id: number; op: 'totals'; from: number; to: number; sources: SourceMap }
  | { id: number; op: 'sessionTurnUsage'; sessionId: string; turnEntryIds?: string[] }
  | { id: number; op: 'subagentTurnUsage'; agentId: AgentId; acpSessionId: string }
  | { id: number; op: 'stats' }
  | ({ id: number; op: 'scan' } & ScanRequest)
  | { id: number; op: 'cancel' }
  | { id: number; op: 'removeLogs'; agentId: AgentId; includeAdded?: boolean }
  | { id: number; op: 'clearRecord' }
  | { id: number; op: 'shrinkMemory' }
  | { id: number; op: 'close' }

export type UsageReply =
  | { type: 'ready'; status: UsageDbStatus }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  /** The scan's progress, at most every 200 ms; null once it ends. */
  | { type: 'progress'; progress: ScanProgress | null }
  /** Rows were added or changed, at most every 200 ms. */
  | { type: 'changed' }
  | { type: 'result'; id: number; value: unknown }
  | { type: 'error'; id: number; message: string }
