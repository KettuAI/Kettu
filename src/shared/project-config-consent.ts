// Shared types and pure aggregation/sorting helpers for per-folder project config consent records
// (project MCP servers and harness project settings/hooks) and per-session skipped-config notices.

import type { HarnessId } from './agents'

/** Aggregate authorization status of a folder's recorded project config decisions. */
export type ProjectConfigConsentStatus = 'allowed' | 'skipped' | 'mixed'

/** One folder's project config authorization summary shown in Settings › Project config. */
export interface ProjectConfigConsentRow {
  /** Canonical folder key as persisted in project-mcp / project-hooks (used for allow/reset RPCs). */
  folder: string
  /** Display folder path (original casing when matched to a known project). */
  path: string
  /** Project display name when matched to a known project, otherwise folder basename. */
  name: string
  /** Aggregate authorization status across MCP servers and harness project settings/hooks. */
  status: ProjectConfigConsentStatus
  /** True when the folder has `all` (always allow future servers/settings) on any layer. */
  all: boolean
  /** Count of explicitly allowed decisions recorded for this folder. */
  allowedCount: number
  /** Count of explicitly skipped decisions recorded for this folder. */
  skippedCount: number
  /** Harnesses with recorded project settings/hooks decisions for this folder. */
  harnesses: HarnessId[]
  /** Whether MCP server decisions exist for this folder. */
  hasMcp: boolean
}

/**
 * Ephemeral session-level indicator that this session's project config (project settings/skills,
 * hooks, or MCP servers) was previously skipped and is currently not loaded.
 * Absent or null for normal projects (no skipped config).
 */
export interface ProjectConfigSkippedView {
  /** Canonical folder key for this session's project. */
  folder: string
  /** Whether harness project settings/skills (OpenCode/Kilo/Codex/Qwen) or Claude hooks were skipped. */
  settings: boolean
  /** Count of project MCP servers skipped for this session. */
  mcpCount: number
  /** True when the skipped settings are only instruction files such as `AGENTS.md`. */
  instructions?: boolean
  /** True when what was declined is the harness's trust in the folder. */
  folderTrust?: boolean
  /** Up to a few relative config/skill files skipped, for tooltip context. */
  files?: string[]
}

/** Result of one-click allowing and reloading skipped project config from a session banner. */
export interface AllowProjectConfigResult {
  /** True when the session reloaded (or was already detached so the next turn loads the config). */
  reloaded: boolean
  /** True when the session was busy mid-turn so reload is queued as soon as the turn finishes. */
  pending?: boolean
}

/** Result of trusting a session's folder in Gemini CLI's `trustedFolders.json`. */
export interface TrustGeminiFolderResult {
  /** Resolved folder path written to Gemini CLI's `trustedFolders.json`. */
  folder: string
  /** True when the session reloaded (or was already detached so the next turn loads as trusted). */
  reloaded: boolean
  /** True when the session was busy mid-turn so reload is queued as soon as the turn finishes. */
  pending?: boolean
  /** True when the requested permission mode option was applied after trusting and reloading. */
  modeApplied?: boolean
}

/**
 * Whether an error from Gemini CLI's ACP `set_mode` / `set_config_option` failed because the
 * current folder is not in Gemini CLI's trusted folders list.
 */
export function isGeminiUntrustedFolderError(message: string | null | undefined): boolean {
  if (!message) return false
  return (
    /cannot enable privileged approval modes in an untrusted folder/i.test(message) ||
    (/privileged approval/i.test(message) && /untrusted folder/i.test(message))
  )
}

/** Minimal read-only shape of a folder's MCP consent entry, decoupled from storage internals. */
export interface ProjectMcpFolderConsentInput {
  all?: true
  servers: Readonly<Record<string, boolean>>
  earlier?: Readonly<Record<string, boolean>>
  named?: { readonly use: readonly string[]; readonly skip: readonly string[] }
}

/** Minimal read-only shape of a harness's project settings/hooks consent entry. */
export type ProjectHooksConsentInput =
  | { readonly decision: 'use' | 'skip'; readonly digest: string }
  | { readonly decision: 'all' | 'skip' }

export interface FolderConsentSummary {
  status: ProjectConfigConsentStatus
  all: boolean
  allowedCount: number
  skippedCount: number
  harnesses: HarnessId[]
  hasMcp: boolean
}

const KNOWN_HARNESSES: ReadonlySet<string> = new Set<HarnessId>([
  'claude-code',
  'codex',
  'opencode',
  'gemini',
  'kilo',
  'pi',
  'qwen',
  'copilot',
  'cline',
  'cursor',
  'grok',
  'antigravity',
  'codebuddy',
  'hermes',
  'kiro',
  'deveco',
])

/**
 * Combines a folder's recorded project-MCP and project-hooks/settings decisions into one summary.
 * Returns null when the folder holds no actual decisions (e.g. an empty `{ servers: {} }` stub).
 */
export function summarizeFolderConsent(
  mcp: ProjectMcpFolderConsentInput | undefined,
  hooks: Readonly<Record<string, ProjectHooksConsentInput>> | undefined,
): FolderConsentSummary | null {
  let allowedCount = 0
  let skippedCount = 0
  let all = false
  let hasMcp = false

  if (mcp) {
    if (mcp.all === true) {
      all = true
      hasMcp = true
    }
    const tallyMap = (map: Readonly<Record<string, boolean>> | undefined): void => {
      if (!map) return
      for (const allowed of Object.values(map)) {
        hasMcp = true
        if (allowed) allowedCount++
        else skippedCount++
      }
    }
    tallyMap(mcp.servers)
    tallyMap(mcp.earlier)
    if (mcp.named) {
      if (mcp.named.use.length > 0) {
        hasMcp = true
        allowedCount += mcp.named.use.length
      }
      if (mcp.named.skip.length > 0) {
        hasMcp = true
        skippedCount += mcp.named.skip.length
      }
    }
  }

  const harnesses: HarnessId[] = []
  if (hooks) {
    for (const [harness, entry] of Object.entries(hooks)) {
      if (KNOWN_HARNESSES.has(harness)) harnesses.push(harness as HarnessId)
      if (entry.decision === 'all') {
        all = true
        allowedCount++
      } else if (entry.decision === 'use') {
        allowedCount++
      } else if (entry.decision === 'skip') {
        skippedCount++
      }
    }
  }
  harnesses.sort()

  const hasAllowed = all || allowedCount > 0
  const hasSkipped = skippedCount > 0
  if (!hasAllowed && !hasSkipped) return null

  const status: ProjectConfigConsentStatus =
    hasSkipped && hasAllowed ? 'mixed' : hasSkipped ? 'skipped' : 'allowed'

  return {
    status,
    all,
    allowedCount,
    skippedCount,
    harnesses,
    hasMcp,
  }
}

const STATUS_RANK: Readonly<Record<ProjectConfigConsentStatus, number>> = {
  skipped: 0,
  mixed: 1,
  allowed: 2,
}

/** Sorts skipped and partially skipped folders ahead of allowed ones, then by name and path. */
export function sortProjectConfigConsents(
  rows: readonly ProjectConfigConsentRow[],
): ProjectConfigConsentRow[] {
  return [...rows].sort((a, b) => {
    const rank = STATUS_RANK[a.status] - STATUS_RANK[b.status]
    if (rank !== 0) return rank
    const byName = a.name.localeCompare(b.name)
    if (byName !== 0) return byName
    return a.path.localeCompare(b.path)
  })
}

/** Structural equality for `SessionView.projectConfigSkipped` to avoid redundant session patches. */
export function sameProjectConfigSkipped(
  a: ProjectConfigSkippedView | null | undefined,
  b: ProjectConfigSkippedView | null | undefined,
): boolean {
  const left = a ?? null
  const right = b ?? null
  if (left === right) return true
  if (!left || !right) return false
  if (
    left.folder !== right.folder ||
    left.settings !== right.settings ||
    (left.instructions ?? false) !== (right.instructions ?? false) ||
    (left.folderTrust ?? false) !== (right.folderTrust ?? false) ||
    left.mcpCount !== right.mcpCount
  ) {
    return false
  }
  const lf = left.files ?? []
  const rf = right.files ?? []
  if (lf.length !== rf.length) return false
  return lf.every((file, i) => file === rf[i])
}

/** Categorizes which kind of project config was skipped for selecting accurate concise banner copy. */
export function projectConfigSkippedMessageKind(
  skipped: Pick<ProjectConfigSkippedView, 'settings' | 'mcpCount' | 'instructions' | 'folderTrust'>,
): 'both' | 'settings' | 'mcp' | 'instructions' | 'instructionsMcp' | 'folderTrust' {
  if (skipped.folderTrust) return 'folderTrust'
  if (skipped.instructions) return skipped.mcpCount > 0 ? 'instructionsMcp' : 'instructions'
  if (skipped.settings && skipped.mcpCount > 0) return 'both'
  if (skipped.mcpCount > 0) return 'mcp'
  return 'settings'
}
