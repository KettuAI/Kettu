// Common interfaces for strictly read-only per-harness disk session readers.

import type { HarnessId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { PromptCache } from '@shared/thread'
import type { PreviewTurn, SessionImportTier } from '@shared/session-import'
import type { Env } from '../find-command'

/** Lightweight session metadata scanned directly from disk without loading full conversation bodies. */
export interface DiskSessionRecord {
  nativeSessionId: string
  /** Distinct remote resume ID when the CLI requires `--resume <remoteId>` (e.g. ZCode `zcodeSid`). */
  remoteSessionId?: string | null
  title: string | null
  /** No title yet, but `readTitle` may find one further into `sourceFile`. */
  titlePending?: true
  firstPrompt: string | null
  createdAtMs: number | null
  updatedAtMs: number | null
  model: string | null
  messageCount: number | null
  cwd: string | null
  cache?: PromptCache | null
  held?: boolean
  /** Default recommended import tier for this session when target agent matches. */
  preferredTier: SessionImportTier
  /** True when earlier history is stored only inside the original tool (Tier B placeholder). */
  historyInOriginalTool?: boolean
  /** Its compressed history inflates to more than Kettu reads, so it can only be listed. */
  tooLarge?: true
  /** Shared by the records that are versions of one conversation. */
  versionGroup?: string
  /** Internal host-only source file path hint for faster on-demand preview/replica reads. */
  sourceFile?: string
}

/** Ephemeral on-demand preview payload extracted strictly when the user inspects a candidate row. */
export interface DiskPreviewData {
  title: string | null
  firstPrompt: string | null
  latestReply: string | null
  recentTurns: PreviewTurn[]
  turnCount: number | null
  messageCount: number | null
  model: string | null
  createdAtMs: number | null
  updatedAtMs: number | null
  cwd?: string | null
  remoteSessionId?: string | null
}

/** One user/assistant turn extracted strictly read-only for Tier C transcript replica seeding. */
export interface DiskReplicaTurn {
  role: 'user' | 'assistant'
  text: string
  at?: number
  /** Set on the first turn only: the session has older ones that the reader left out. */
  olderOmitted?: true
}

export interface DiskReaderContext {
  configDir: string
  env: Env
  home: string
  platform: Platform
  now: () => number
  ownPids?: () => ReadonlySet<number>
  signal?: AbortSignal
}

export interface DiskListResult {
  sessions: DiskSessionRecord[]
  warnings?: string[]
  /** How many histories could not be read, and so are not among `sessions`. */
  unreadable?: number
  /** Session IDs confirmed on disk as internal/subagent sessions excluded from user import lists. */
  internalSessionIds?: readonly string[]
}

export interface DiskSessionReader {
  readonly harnessId: HarnessId
  list(ctx: DiskReaderContext): Promise<DiskListResult>
  preview?(
    ctx: DiskReaderContext,
    nativeSessionId: string,
    hintFile?: string,
  ): Promise<DiskPreviewData | null>
  /** Reads on for the title of a session listed with `titlePending`. */
  readTitle?(file: string): Promise<{ title: string; firstPrompt: string } | null>
  extractTurns?(
    ctx: DiskReaderContext,
    nativeSessionId: string,
    hintFile?: string,
  ): Promise<DiskReplicaTurn[]>
}
