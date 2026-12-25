// Shared protocol types, deduplication keys, and helpers for Session Import 2.0.
// Used by the agent host, desktop main/daemon, and clients without Node.js or DOM globals.

import type { AgentId, HarnessId } from './agents'
import type { Platform } from './platform'
import type { PromptCache } from './thread'

export const SESSION_IMPORT_TIERS = ['native', 'resumable', 'replica'] as const
export type SessionImportTier = (typeof SESSION_IMPORT_TIERS)[number]

export type SessionDiscoveryChannel = 'disk' | 'protocol' | 'merged'

export const DEFAULT_IMPORT_BATCH_CONCURRENCY = 4
export const MAX_IMPORT_BATCH_CONCURRENCY = 8
export const MAX_IMPORT_BATCH_ITEMS = 200
export const MAX_IMPORT_REPLICA_TURNS = 500
export const MAX_IMPORT_REPLICA_TEXT_CHARS = 200_000
export const DEFAULT_DISCOVER_LIMIT = 100
export const MAX_DISCOVER_LIMIT = 500
/** Few, since a caller that no longer wants titles stops by not asking for more. */
export const MAX_IMPORT_TITLES = 8

export function isSessionImportTier(value: unknown): value is SessionImportTier {
  return value === 'native' || value === 'resumable' || value === 'replica'
}

/** Persisted and wire metadata describing how a session was imported into Kettu. */
export interface SessionImportInfo {
  tier: SessionImportTier
  /** Original harness that produced the session (preserved on Tier B and Tier C switch-agent). */
  sourceHarness?: HarnessId
  /** Original native session ID (preserved on fork, Tier B remote ID, or Tier C replica). */
  sourceSessionId?: string
  /** True for a copy made of the source session, which leaves the source itself to be imported. */
  forked?: true
  /** Canonical config dir key of the source session; absent means the harness's default one. */
  sourceConfigDir?: string
  /**
   * True for Tier B resumable placeholders (for example ZCode via `--resume`) where earlier
   * transcript history stays in the original tool and sending a new message resumes in place.
   */
  historyInOriginalTool?: true
  /**
   * True when the session works in an external Git worktree that Kettu discovered on disk rather
   * than creating. Kettu never includes external worktrees in automatic cleanup or deletion.
   */
  externalWorktree?: true
}

/**
 * Platform-aware path normalization for canonical config-dir keys in cross-source deduplication.
 * Handles Windows drive letters, UNC paths, extended-length prefixes, mixed separators, and
 * trailing slashes without requiring Node's `path` module.
 */
export function canonicalConfigDirKey(
  configDir: string | null | undefined,
  platform: Platform = 'darwin',
): string {
  if (!configDir) return ''
  let value = configDir.trim()
  if (!value) return ''
  if (platform === 'win32') {
    if (/^\\\\\?\\UNC\\/i.test(value)) {
      value = `\\\\${value.slice(8)}`
    } else if (value.startsWith('\\\\?\\')) {
      value = value.slice(4)
    }
    value = value.replace(/\//g, '\\')
    const unc = value.startsWith('\\\\')
    if (unc) {
      const rest = value.slice(2).replace(/\\+/g, '\\').replace(/\\+$/, '')
      return `\\\\${rest}`.toLowerCase()
    }
    value = value.replace(/\\+/g, '\\')
    // Keep drive root trailing backslash (e.g. `c:\`), strip trailing backslash elsewhere.
    if (!/^[A-Za-z]:\\$/.test(value)) {
      value = value.replace(/\\+$/, '')
    }
    return value.toLowerCase()
  }
  value = value.replace(/\/+/g, '/')
  if (value.length > 1) value = value.replace(/\/+$/, '')
  return value
}

/**
 * Canonical cross-source deduplication key: `(harnessId, canonicalConfigDir, nativeSessionId)`.
 */
export function sessionImportDedupeKey(
  harnessId: HarnessId,
  canonicalConfigDir: string | null | undefined,
  nativeSessionId: string,
  platform: Platform = 'darwin',
): string {
  const dirKey = canonicalConfigDirKey(canonicalConfigDir, platform)
  return `${harnessId}\0${dirKey}\0${nativeSessionId.trim()}`
}

/** Parsed result when a user pastes a CLI resume command directly into unified import search. */
export interface ParsedResumeQuery {
  harnessHint: HarnessId | null
  sessionId: string
}

const RESUME_COMMAND_PATTERNS: readonly { harness: HarnessId | null; re: RegExp }[] = [
  {
    harness: 'claude-code',
    re: /^(?:claude(?:\.exe)?)\s+(?:--resume|-r)\s+["']?([^\s"']+)["']?/i,
  },
  {
    harness: 'codex',
    re: /^(?:codex(?:\.exe)?)\s+(?:resume|--resume)\s+["']?([^\s"']+)["']?/i,
  },
  {
    harness: 'zcode',
    re: /^(?:zcode(?:\.exe)?)\s+(?:--resume|-r|resume)\s+["']?([^\s"']+)["']?/i,
  },
  {
    harness: 'opencode',
    re: /^(?:opencode(?:\.exe)?)\s+(?:--session|-s)\s+["']?([^\s"']+)["']?/i,
  },
  {
    harness: 'pi',
    re: /^(?:pi(?:\.exe)?)\s+(?:--session|-s)\s+["']?([^\s"']+)["']?/i,
  },
  {
    harness: 'gemini',
    re: /^(?:gemini(?:\.exe)?)\s+(?:--resume|-r)\s+["']?([^\s"']+)["']?/i,
  },
  {
    harness: 'copilot',
    re: /^(?:copilot(?:\.exe)?|gh\s+copilot)\s+(?:--resume|-r)\s+["']?([^\s"']+)["']?/i,
  },
  {
    harness: 'cline',
    re: /^(?:cline(?:\.exe)?)\s+(?:--resume|-r|task)\s+["']?([^\s"']+)["']?/i,
  },
  {
    harness: 'cursor',
    re: /^(?:cursor-agent(?:\.exe)?|agent)\s+(?:--resume|-r)\s+["']?([^\s"']+)["']?/i,
  },
]

/** Extracts a harness hint and native session ID from a pasted CLI resume command, or null. */
export function parseResumeQuery(query: string): ParsedResumeQuery | null {
  const trimmed = query.trim()
  if (!trimmed) return null
  for (const { harness, re } of RESUME_COMMAND_PATTERNS) {
    const match = re.exec(trimmed)
    if (match?.[1]) return { harnessHint: harness, sessionId: match[1] }
  }
  return null
}

/** One discovered session candidate returned by `sessions.discoverImportable`. */
export interface DiscoveredImportSession {
  dedupeKey: string
  harnessId: HarnessId
  /** Matching registered Kettu Agent ID, or null when the config dir is not yet registered. */
  agentId: AgentId | null
  acpSessionId: string
  /** Remote resume ID when distinct from `acpSessionId` (e.g. ZCode `zcodeSid`). */
  remoteSessionId?: string | null
  title: string | null
  /** No title was found in what a listing reads; `sessions.importableTitles` reads on for it. */
  titlePending?: true
  firstPrompt: string | null
  createdAt: string | null
  updatedAt: string | null
  model: string | null
  messageCount: number | null
  /** True execution working directory recorded by the CLI (may be an external Git worktree). */
  cwd: string | null
  /** Whether `cwd` currently exists on disk (false when folder/worktree was moved or deleted). */
  cwdExists: boolean
  /** Main repository root when `cwd` is an external Git worktree; otherwise equal to `cwd`. */
  attributedProjectPath: string | null
  /** Root directory of the external Git worktree when `externalWorktree` is true. */
  worktreePath: string | null
  /** Git branch name read read-only from `.git` when known. */
  worktreeBranch: string | null
  /** True when `cwd` resides in an external linked Git worktree. */
  externalWorktree: boolean
  /** Discovered config directory for this session, or null for default/protocol-only sources. */
  configDir: string | null
  /** Canonical normalized config directory key used for deduplication. */
  canonicalConfigDir: string
  /** True when `configDir` is an isolated CLI config dir not yet registered as a Kettu Agent. */
  unregisteredConfigDir: boolean
  /** True when Kettu can safely register `configDir` as an independent Agent without copying credentials. */
  canRegisterConfigDir: boolean
  /** Suggested display name if the user chooses to register `configDir` as an independent Agent. */
  suggestedAgentName?: string
  /** Recommended import tier for this candidate. */
  tier: SessionImportTier
  /** True for Tier B placeholders whose earlier history lives in the original tool. */
  historyInOriginalTool: boolean
  channel: SessionDiscoveryChannel
  /** Prompt cache state from the last request (e.g. Claude Code hot cache). */
  cache?: PromptCache | null
  /** True when an external process (such as a terminal) still holds this session open. */
  held?: boolean
  /** Its compressed history inflates to more than Kettu reads: it is listed, but not imported. */
  tooLarge?: true
  /** True when already imported into Kettu (native, resumable, or replica). */
  imported: boolean
  importedSessionId?: string | null
  importedProjectPath?: string | null
  /**
   * Shared by the sessions that are versions of one conversation, as rewinding or forking leaves
   * them; absent for one without other versions, and from hosts that do not tell.
   */
  versionGroup?: string
  /** True when the host has a newer version, even one this result left out. */
  earlierVersion?: true
}

/** Aggregated project entry across discovered sessions, for project-grouped views and batch migration. */
export interface DiscoveredImportProject {
  /** Main project directory (attributed repo root for worktrees, or session cwd). */
  path: string
  /** Whether this project directory is already registered in Kettu Projects. */
  registered: boolean
  /** Whether this project directory currently exists on disk. */
  exists: boolean
  /** Number of discovered sessions attributed to this project. */
  sessionCount: number
  /** Number of sessions not yet imported into Kettu. */
  importableCount: number
  /** Latest session update timestamp (ms since epoch), or null if unknown. */
  latestUpdatedAt: number | null
  /** External Git worktree paths grouped under this main project. */
  worktrees: { path: string; branch: string | null; sessionCount: number }[]
  /** Harnesses with discovered sessions under this project. */
  harnesses: HarnessId[]
}

/** An isolated CLI config directory discovered on disk that is not yet registered as a Kettu Agent. */
export interface UnregisteredConfigDir {
  harnessId: HarnessId
  configDir: string
  canonicalConfigDir: string
  suggestedName: string
  canRegister: boolean
  sessionCount: number
}

export interface DiscoveryWarning {
  harnessId: HarnessId
  agentId?: AgentId | null
  message: string
}

/** Harnesses that open a session in any folder; the others find it only from its own. */
const OPENS_IN_ANY_FOLDER: readonly HarnessId[] = ['antigravity', 'codex']

export function opensInAnyFolder(harnessId: HarnessId): boolean {
  return OPENS_IN_ANY_FOLDER.includes(harnessId)
}

/**
 * The tier a session is imported with into No project, whose scratch folder is never the one the
 * session had: a harness that would not find it there gets a copy of its history instead.
 */
export function noProjectImportTier(
  session: Pick<
    DiscoveredImportSession,
    'harnessId' | 'tier' | 'cwd' | 'channel' | 'historyInOriginalTool'
  >,
): SessionImportTier {
  const copyable = session.channel !== 'protocol' && !session.historyInOriginalTool
  return copyable && session.cwd !== null && !opensInAnyFolder(session.harnessId)
    ? 'replica'
    : session.tier
}

export interface DiscoverImportableParams {
  /** Scope to a single project (matching direct cwd and external worktrees attributed to it). */
  projectPath?: string | null
  /** Restrict discovery to specific registered Kettu agent IDs. */
  agentIds?: AgentId[]
  /** Restrict discovery to specific harness IDs. */
  harnessIds?: HarnessId[]
  /** Include sessions from unregistered isolated config directories (default: true). */
  includeUnregistered?: boolean
  /** Supplement disk results with protocol `listSessions` where applicable (default: true). */
  includeProtocol?: boolean
  /** Unified search query (title, first prompt, path, branch, session ID, or resume command). */
  query?: string
  /** Exclude sessions with zero recorded messages (default: false). */
  hideEmpty?: boolean
  /** Exclude sessions already imported into Kettu (default: false). */
  hideImported?: boolean
  /** Include only sessions updated at or after this epoch millisecond timestamp. */
  updatedAfter?: number
  /** Page size (default 100, max 500). */
  limit?: number
  /** Pagination cursor returned by a previous call. */
  cursor?: string
}

/** Histories of one harness that could not be read, and so are not listed. */
export interface UnreadableHistories {
  harnessId: HarnessId
  count: number
}

export interface DiscoverImportableResult {
  sessions: DiscoveredImportSession[]
  projects: DiscoveredImportProject[]
  unregisteredConfigDirs: UnregisteredConfigDir[]
  warnings: DiscoveryWarning[]
  /** Counted in every folder scanned, since an unreadable history does not tell its own. */
  unreadable?: UnreadableHistories[]
  total: number
  nextCursor: string | null
}

/** Sessions of an earlier listing whose titles to read on for, at most `MAX_IMPORT_TITLES`. */
export interface ImportableTitlesParams {
  dedupeKeys: string[]
}

export interface ImportableTitle {
  dedupeKey: string
  title: string
  firstPrompt: string | null
}

/** The titles found; a session without one is left out. */
export interface ImportableTitlesResult {
  titles: ImportableTitle[]
}

/** Ephemeral on-demand preview request (never persisted or logged). */
export interface PreviewImportableParams {
  harnessId: HarnessId
  nativeSessionId: string
  agentId?: AgentId | null
  configDir?: string | null
  cwd?: string | null
}

export interface PreviewTurn {
  role: 'user' | 'assistant'
  text: string
  at: string | null
}

/** Ephemeral on-demand preview response (never stored in SQLite/disk or written to logs). */
export interface SessionImportPreview {
  dedupeKey: string
  harnessId: HarnessId
  agentId: AgentId | null
  nativeSessionId: string
  title: string | null
  firstPrompt: string | null
  latestReply: string | null
  recentTurns: PreviewTurn[]
  turnCount: number | null
  messageCount: number | null
  createdAt: string | null
  updatedAt: string | null
  model: string | null
  cwd: string | null
  cwdExists: boolean
  attributedProjectPath: string | null
  worktreePath: string | null
  worktreeBranch: string | null
  externalWorktree: boolean
  configDir: string | null
  unregisteredConfigDir: boolean
  canRegisterConfigDir: boolean
  suggestedAgentName?: string
  tier: SessionImportTier
  historyInOriginalTool: boolean
  remoteSessionId: string | null
  cache: PromptCache | null
  held: boolean
  imported: boolean
  importedSessionId: string | null
  importedProjectPath: string | null
}

/** One conversation turn supplied for a Tier C transcript replica bundle import. */
export interface ImportReplicaTurn {
  role: 'user' | 'assistant'
  text: string
  at?: number
}

/** Standard bundle payload for Tier C replica imports when native transcripts are absent. */
export interface ImportReplicaPayload {
  title?: string | null
  model?: string | null
  createdAt?: number
  updatedAt?: number
  turns: ImportReplicaTurn[]
}

/** Parameters for `sessions.import` (backwards-compatible with v1 `{ agentId, projectPath, acpSessionId, fork? }`). */
export interface SessionImportParams {
  agentId: AgentId
  /** Null: No project, in a scratch folder, as is a session that names no folder without one. */
  projectPath?: string | null
  acpSessionId: string
  fork?: boolean
  /** Explicit import tier override; when omitted the host chooses the best supported tier. */
  tier?: SessionImportTier
  /** Caller-supplied replacement directory when the original cwd or worktree is missing. */
  overrideCwd?: string
  /** Original harness ID when importing a Tier C replica or switching agents. */
  sourceHarnessId?: HarnessId
  /** Source CLI config directory when importing from an isolated or unregistered profile. */
  configDir?: string | null
  /** Target registered Agent ID for Tier C "Continue with another Agent..." handoff. */
  continueWithAgentId?: AgentId
  /** Automatically register the session's attributed main project directory (default: true). */
  autoAddProject?: boolean
  /** Remote session ID (for example ZCode `zcodeSid`) for Tier B resumable placeholders. */
  remoteSessionId?: string
  /** Optional pre-parsed transcript turns for Tier C replica / standard bundle import. */
  replica?: ImportReplicaPayload
  /** Preserves external worktree protection (`externalWorktree: true`) even outside linked Git trees. */
  externalWorktree?: boolean
}

export interface SessionImportBatchItem {
  /** Optional caller correlation identifier echoed back on the per-item result. */
  clientKey?: string
  harnessId?: HarnessId
  agentId?: AgentId
  acpSessionId: string
  projectPath?: string | null
  overrideCwd?: string
  configDir?: string | null
  fork?: boolean
  tier?: SessionImportTier
  continueWithAgentId?: AgentId
  autoAddProject?: boolean
  remoteSessionId?: string
  replica?: ImportReplicaPayload
}

export interface SessionImportBatchParams {
  items: SessionImportBatchItem[]
  /** Bounded worker concurrency (default: 4, max: 8). */
  concurrency?: number
  /** Default `autoAddProject` applied to items that do not override it (default: false). */
  autoAddProject?: boolean
}

export type SessionImportItemErrorCode =
  | 'cwd_missing'
  | 'held_outside'
  | 'unregistered_config_dir'
  | 'not_found'
  | 'busy'
  | 'agent_unavailable'
  | 'invalid_params'
  | 'internal'

export interface SessionImportBatchItemResult<TSummary = unknown> {
  index: number
  clientKey?: string
  acpSessionId: string
  ok: boolean
  session?: TSummary
  tier?: SessionImportTier
  error?: {
    code: SessionImportItemErrorCode
    message: string
    /** True when the caller can retry this item by supplying `overrideCwd`. */
    needsOverrideCwd?: boolean
    /** Original missing working directory path when `needsOverrideCwd` is true. */
    missingCwd?: string
  }
}

export interface SessionImportBatchResult<TSummary = unknown> {
  results: SessionImportBatchItemResult<TSummary>[]
  importedCount: number
  failedCount: number
  addedProjects: string[]
}

export interface RegisterImportConfigDirParams {
  harnessId: HarnessId
  configDir: string
  name?: string
}

export interface RegisterImportConfigDirResult {
  agentId: AgentId
  name: string
  configDir: string
  alreadyRegistered: boolean
}
