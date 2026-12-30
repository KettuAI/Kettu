// Universal Import Contract (schemaVersion: 1) and host RPC types for external tool migration.
// Shared across agent-host, desktop main/daemon, renderer, and Unified Import Bot (#6809).
// Uses only ES2025 standard APIs (zero Node.js or DOM globals).

import { normalizeBotAvatar, slugifyBotHandle, type BotAvatar, type BotGrant } from './bots'

export const MIGRATION_SCHEMA_VERSION = 1 as const

export const MIGRATION_SOURCE_IDS = ['orca', 't3', 'paseo'] as const
export type MigrationSourceId = (typeof MIGRATION_SOURCE_IDS)[number]

export const MIGRATION_BOT_ORIGINS = ['orca', 't3', 'paseo', 'kettu-zip', 'folder'] as const
export type MigrationBotOrigin = (typeof MIGRATION_BOT_ORIGINS)[number]

export const MIGRATION_BOT_ROLE_SOURCES = ['ROLE.md', 'SOUL.md', 'none'] as const
export type MigrationBotRoleSource = (typeof MIGRATION_BOT_ROLE_SOURCES)[number]

export const MIGRATION_SOURCE_LABELS: Readonly<Record<MigrationSourceId, string>> = {
  orca: 'Orca',
  t3: 'T3 Code',
  paseo: 'Paseo',
}

export const MIGRATION_IMPORT_TIERS = ['A', 'B', 'C'] as const
export type MigrationImportTier = (typeof MIGRATION_IMPORT_TIERS)[number]

export const SKIPPED_ITEM_CATEGORIES = [
  'credential',
  'secret-memory',
  'auth-home',
  'symlink-escape',
  'unsupported',
] as const
export type SkippedItemCategory = (typeof SKIPPED_ITEM_CATEGORIES)[number]

/**
 * The oldest `kettu-migrate.mjs` this version of Kettu runs, so that nobody can serve one back that
 * a later release fixed. Raise it when a fix in the helper matters for safety.
 */
export const MIGRATOR_MIN_VERSION = '0.1.0'

/**
 * Where the helper's releases are, laid out as GitHub's: `latest/download/<file>` and
 * `download/v<version>/<file>`. What is served has to be signed, so no source has to be trusted.
 */
export const MIGRATOR_GITHUB_URL = 'https://github.com/KettuAI/migrate/releases'
export const MIGRATOR_MIRROR_URL = 'https://download.kettu.sh/migrate'
export const MIGRATOR_MANIFEST_FILENAME = 'manifest.json'
export const MIGRATOR_SIGNATURE_FILENAME = 'manifest.json.sig'
export const MIGRATOR_BUNDLE_FILENAME = 'kettu-migrate.mjs'
export const MIGRATOR_MAX_BUNDLE_BYTES = 2 * 1024 * 1024
export const MIGRATOR_MAX_MANIFEST_BYTES = 64 * 1024
export const MIGRATION_MAX_PROJECTS = 2_000
export const MIGRATION_MAX_SESSIONS = 10_000
export const MIGRATION_MAX_BOTS = 200
export const MIGRATION_MAX_BOT_ID_CHARS = 256
export const MIGRATION_MAX_BOT_NAME_CHARS = 128
export const MIGRATION_MAX_BOT_HANDLE_CHARS = 128
export const MIGRATION_MAX_BOT_SKILL_REFS = 200
export const MIGRATION_MAX_BOT_SKILL_REF_CHARS = 256
export const MIGRATION_MAX_WORKSPACE_FILES = 200
export const MIGRATION_MAX_BOT_MEMORIES = 500
export const MIGRATION_MAX_BOT_ROUTINES = 200
export const MIGRATION_MAX_REPO_INIT_SCRIPTS = 500
export const MIGRATION_MAX_SKIPPED = 5_000
export const MIGRATION_MAX_WARNINGS = 2_000
export const MIGRATION_MAX_TRANSCRIPT_TURNS = 500
export const MIGRATION_MAX_TEXT_CHARS = 200_000

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
/** It becomes part of the bundle's address. */
const MIGRATOR_VERSION_RE = /^\d+\.\d+\.\d+$/

export interface MigratorBundleInfo {
  filename: typeof MIGRATOR_BUNDLE_FILENAME
  sizeBytes: number
  sha256: string
}

/** Release manifest published by `KettuAI/migrate` alongside `kettu-migrate.mjs`. */
export interface MigratorReleaseManifest {
  schemaVersion: typeof MIGRATION_SCHEMA_VERSION
  version: string
  minNodeVersion: string
  generatedAt: string
  sources: MigrationSourceId[]
  bundle: MigratorBundleInfo
}

export interface DetectedSource {
  source: MigrationSourceId
  label: string
  detected: boolean
  inspectedPaths: string[]
  foundPaths: string[]
  summaryHint?: string
}

export interface MigratedProject {
  id: string
  source: MigrationSourceId
  name: string
  path: string
  worktreePaths: string[]
  defaultBranch?: string
}

export interface MigratedTranscriptTurn {
  role: 'user' | 'assistant'
  text: string
  timestamp?: string
}

export interface MigratedSession {
  /** Cross-source deduplication key: (harnessId, canonicalConfigDir, nativeSessionId) or source fallback. */
  dedupeKey: string
  source: MigrationSourceId
  harnessId: string
  canonicalConfigDir: string | null
  nativeSessionId: string | null
  title: string
  /** True execution working directory (preserved for native resume). */
  cwd: string
  /** Attributed main repository root or folder path. */
  projectRoot: string
  /** True when `cwd` is an external worktree that Kettu must never auto-clean. */
  externalWorktree: boolean
  branch?: string
  tier: MigrationImportTier
  model?: string
  createdAt?: string
  updatedAt?: string
  turnCount?: number
  /** Optional text turns for Tier C seed replica (never includes secrets). */
  transcript?: MigratedTranscriptTurn[]
}

export interface MigratedBotMemory {
  filename: string
  content: string
}

export interface MigratedBotRoutine {
  name: string
  schedule: string
  prompt?: string
  /** Always false on import to prevent duplicate cron runs across tools. */
  enabled: false
}

export interface MigratedBot {
  id: string
  source: MigrationSourceId
  name: string
  handle: string
  description?: string
  roleMarkdown: string
  memories: MigratedBotMemory[]
  skillRefs: string[]
  routines: MigratedBotRoutine[]
  sourcePath: string
  /** Fine-grained Bot origin for display (`orca`, `kettu-zip`, `folder`, etc.). */
  origin?: MigrationBotOrigin
  /** Source file that populated `roleMarkdown`. */
  roleSource?: MigrationBotRoleSource
  /** Validated preset or monogram avatar carried from a Kettu `.zip` export or `bot.json`. */
  avatar?: BotAvatar
  /** Count of safe, non-credential files under `space/` eligible for import. */
  workspaceFileCount?: number
  /** Count of safe Markdown files under `space/`. */
  workspaceMarkdownCount?: number
  /** Byte size of the inspected `.zip` archive when imported from a package. */
  archiveSizeBytes?: number
  /** True when `.zip` path-traversal and symlink checks ran on this archive. */
  zipChecked?: boolean
  /** Number of entries rejected for path traversal or symlink escape inside an archive/folder. */
  zipTraversalRejectedCount?: number
}

export interface MigratedRepoInitScript {
  source: MigrationSourceId
  projectPath: string
  filename: string
  filePath: string
  preview: string
  /** Always false by default; enabling only saves config and never executes during migration. */
  defaultSelected: false
}

export interface SkippedItem {
  source: MigrationSourceId
  category: SkippedItemCategory
  label: string
  reason: string
  path?: string
}

export interface MigrationWarning {
  source: MigrationSourceId
  code: string
  /** What the message is about; without one, the message says it itself. */
  label?: string
  message: string
  path?: string
}

/** Universal Import Contract v1 emitted by `KettuAI/migrate` and offline migration folders. */
export interface MigrationPlanV1 {
  schemaVersion: typeof MIGRATION_SCHEMA_VERSION
  migratorVersion: string
  generatedAt: string
  sources: DetectedSource[]
  projects: MigratedProject[]
  sessions: MigratedSession[]
  bots: MigratedBot[]
  repoInitScripts: MigratedRepoInitScript[]
  skipped: SkippedItem[]
  warnings: MigrationWarning[]
}

/** Status of the on-demand cached `kettu-migrate.mjs` script on this host. */
export interface MigrationCacheStatus {
  cached: boolean
  version: string | null
  sizeBytes: number
  sha256: string | null
  verified: boolean
  updatedAt: string | null
}

/** Result of fast millisecond-level workbench directory detection + cache inspection. */
export interface MigrationDetectResult {
  sources: DetectedSource[]
  cache: MigrationCacheStatus
  /**
   * Whether this host's version can migrate from another tool. Hosts that leave it out or say no
   * are of a version from before the helper was published.
   */
  canMigrate?: boolean
}

export type MigrationProgressStage =
  'downloading' | 'verifying' | 'scanning' | 'applying' | 'done' | 'error' | 'cancelled'

export type MigrationApplyPhase = 'projects' | 'sessions' | 'bots' | 'scripts' | 'cleanup'

export interface MigrationProgressEvent {
  scanId: string
  stage: MigrationProgressStage
  source: MigrationSourceId | 'offline'
  percent: number
  version?: string
  sizeBytes?: number
  sha256Prefix?: string
  message?: string
  /** Current apply phase and item counters while `stage === 'applying'`. */
  phase?: MigrationApplyPhase
  processed?: number
  total?: number
  succeeded?: number
  skipped?: number
  failed?: number
}

export interface MigrationScanParams {
  scanId: string
  source: MigrationSourceId
  /** Optional custom directory override when the user picked a folder manually. */
  sourceDir?: string
}

export interface MigrationCancelScanParams {
  scanId: string
}

export interface MigrationCancelApplyParams {
  applyId: string
}

export interface MigrationInspectOfflineParams {
  scanId: string
  /** Path to a standard migration folder (`kettu-migration.json`), Bot `.zip`, or `ROLE.md`/`SOUL.md` folder. */
  targetPath: string
}

export interface MigrationPreviewSummary {
  /** Projects in the plan, each counted once however often the plan names it. */
  projectsTotal: number
  projectsNew: number
  /** Those of the total Kettu already has. */
  projectsAlreadyAdded: number
  /** Further entries for a project already counted; missing from a host older than this count. */
  projectsRepeated?: number
  projectNames: string[]
  externalWorktreesCount: number
  sessionsTotal: number
  sessionsNew: number
  sessionsAlreadyImported: number
  sessionsNativeCount: number
  sessionsReplicaCount: number
  botsTotal: number
  botNames: string[]
  botMemoriesCount: number
  botSkillRefsCount: number
  botPausedRoutinesCount: number
  repoInitScriptsCount: number
  repoInitScriptFilenames: string[]
  repoInitScriptPreviews: string[]
  skippedCount: number
  skippedItems: SkippedItem[]
}

export interface MigrationPlanPreview {
  plan: MigrationPlanV1
  migrator: {
    version: string
    sizeBytes: number
    sha256: string
    verified: boolean
  } | null
  sourceKind: MigrationSourceId | 'offline'
  sourceLabel: string
  summary: MigrationPreviewSummary
  /**
   * Names the offline package on the host for one `migration.apply`, which restores its `space/`
   * files; present only when it has some. Short-lived and gone when the host restarts.
   */
  offlineHandle?: string
}

/** Per-Bot user choices supplied by the Unified Import Bot dialog (#6809). */
export interface MigrationBotImportOverride {
  botId: string
  name?: string
  handle?: string
  avatar?: BotAvatar
  /** Explicit project grants approved by the user; defaults to none (`[]`). */
  grants?: BotGrant[]
}

export interface MigrationApplyOptions {
  importProjects: boolean
  importSessions: boolean
  importBots: boolean
  /** Strictly opt-in (defaults to false). Enabling only saves config and never executes commands. */
  importRepoInitScripts: boolean
  /** Automatically clear the local on-demand migrator cache after finishing (default: true). */
  clearCacheAfter?: boolean
  /** Optional per-Bot identity and explicit project-access selections from Import Bot (#6809). */
  botOverrides?: MigrationBotImportOverride[]
}

export interface MigrationApplyParams {
  /** Optional caller-supplied ID used to correlate `migration.progress` and `migration.cancelApply`. */
  applyId?: string
  plan: MigrationPlanV1
  /** The preview's `offlineHandle`; the host reads no path the plan itself names. */
  offlineHandle?: string
  options: MigrationApplyOptions
}

export interface MigrationApplyResult {
  projectsAdded: number
  /** Projects Kettu already had. */
  projectsSkipped: number
  /** Entries for a project the plan had already named; an older host counts them as skipped. */
  projectsRepeated?: number
  /** Projects that could not be added; missing from a host older than this count. */
  projectsFailed?: number
  sessionsImported: number
  sessionsNativeImported: number
  sessionsReplicaImported: number
  sessionsSkipped: number
  sessionsFailed: number
  botsCreated: number
  botMemoriesImported: number
  botRoutinesCreatedPaused: number
  repoInitScriptsSaved: number
  skippedItems: SkippedItem[]
  /** Everything that was not imported and why, what `errors` names included. */
  warnings: MigrationWarning[]
  cacheCleared: boolean
  errors: string[]
  /** IDs of standalone Bots created during this apply run. */
  createdBotIds?: string[]
  /** True when the remaining queue was cancelled mid-apply; earlier items stay imported. */
  cancelled?: boolean
}

// ---- Bot identity & plan classification helpers

export function isMigrationBotOrigin(value: unknown): value is MigrationBotOrigin {
  return typeof value === 'string' && (MIGRATION_BOT_ORIGINS as readonly string[]).includes(value)
}

export function isMigrationBotRoleSource(value: unknown): value is MigrationBotRoleSource {
  return (
    typeof value === 'string' && (MIGRATION_BOT_ROLE_SOURCES as readonly string[]).includes(value)
  )
}

/** True when a migration plan represents a standalone Bot package/folder rather than a full workbench dump. */
export function isBotOnlyMigrationPlan(plan: MigrationPlanV1): boolean {
  if (plan.migratorVersion === 'offline-zip' || plan.migratorVersion === 'offline-folder') {
    return true
  }
  return (
    plan.bots.length > 0 &&
    plan.projects.length === 0 &&
    plan.sessions.length === 0 &&
    plan.repoInitScripts.length === 0
  )
}

/**
 * Proposes a non-colliding standalone Bot name and handle when importing alongside existing Bots.
 * Never overwrites an existing Bot: name collisions propose `<Name> 2`, `<Name> 3`, etc.
 */
export function proposeStandaloneBotIdentity(
  rawName: string,
  rawHandle: string,
  existingBots: readonly { name: string; handle: string }[],
): { name: string; handle: string; collided: boolean; existingName: string | null } {
  const baseName = rawName.trim().slice(0, 60) || 'Imported Bot'
  const usedNames = new Map(existingBots.map((b) => [b.name.trim().toLowerCase(), b.name]))
  const usedHandles = new Set(existingBots.map((b) => b.handle.trim().toLowerCase()))

  const existingName = usedNames.get(baseName.toLowerCase()) ?? null
  let name = baseName
  let collided = false
  if (existingName !== null) {
    collided = true
    let n = 2
    while (n < 10_000) {
      const suffix = ` ${n}`
      const candidate = `${baseName.slice(0, Math.max(1, 60 - suffix.length))}${suffix}`
      if (!usedNames.has(candidate.toLowerCase())) {
        name = candidate
        break
      }
      n += 1
    }
  }

  const baseHandle = slugifyBotHandle(rawHandle || baseName)
  let handle = baseHandle
  let hSuffix = 2
  while (usedHandles.has(handle)) {
    const suffix = `-${hSuffix}`
    handle = `${baseHandle.slice(0, Math.max(1, 32 - suffix.length))}${suffix}`
    hSuffix += 1
  }

  return { name, handle, collided, existingName }
}

// ---- Runtime guards & validators

export function isMigrationSourceId(value: unknown): value is MigrationSourceId {
  return value === 'orca' || value === 't3' || value === 'paseo'
}

export function isMigrationImportTier(value: unknown): value is MigrationImportTier {
  return value === 'A' || value === 'B' || value === 'C'
}

export function isSkippedItemCategory(value: unknown): value is SkippedItemCategory {
  return (
    value === 'credential' ||
    value === 'secret-memory' ||
    value === 'auth-home' ||
    value === 'symlink-escape' ||
    value === 'unsupported'
  )
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value.toLowerCase())
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null
  return value.length <= maxChars ? value : value.slice(0, maxChars)
}

function readNonEmptyString(value: unknown, maxChars: number): string | null {
  const s = readString(value, maxChars)
  if (s === null) return null
  const trimmed = s.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readStringArray(value: unknown, maxItems: number, maxChars: number): string[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null
  const out: string[] = []
  for (const item of value) {
    const s = readString(item, maxChars)
    if (s === null) return null
    out.push(s)
  }
  return out
}

export type ManifestValidationResult =
  { ok: true; manifest: MigratorReleaseManifest } | { ok: false; error: string }

/** Strictly validates a `manifest.json` fetched from `KettuAI/migrate` releases. */
export function validateMigratorManifest(raw: unknown): ManifestValidationResult {
  if (!isRecord(raw)) return { ok: false, error: 'Migrator manifest must be a JSON object' }
  if (raw.schemaVersion !== MIGRATION_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Unsupported migrator manifest schemaVersion: ${String(raw.schemaVersion)}`,
    }
  }
  const version = readNonEmptyString(raw.version, 64)
  if (!version || !MIGRATOR_VERSION_RE.test(version)) {
    return { ok: false, error: 'Migrator manifest is missing a valid version' }
  }
  const minNodeVersion = readNonEmptyString(raw.minNodeVersion, 32)
  if (!minNodeVersion) {
    return { ok: false, error: 'Migrator manifest is missing a valid minNodeVersion' }
  }
  const generatedAt = readNonEmptyString(raw.generatedAt, 64)
  if (!generatedAt) return { ok: false, error: 'Migrator manifest is missing generatedAt' }
  if (!Array.isArray(raw.sources) || raw.sources.length === 0 || raw.sources.length > 20) {
    return { ok: false, error: 'Migrator manifest sources must be a non-empty list' }
  }
  // A newer helper may know tools this version of Kettu does not offer yet.
  const sources = MIGRATION_SOURCE_IDS.filter((id) => (raw.sources as unknown[]).includes(id))
  if (!isRecord(raw.bundle)) {
    return { ok: false, error: 'Migrator manifest is missing bundle metadata' }
  }
  if (raw.bundle.filename !== MIGRATOR_BUNDLE_FILENAME) {
    return {
      ok: false,
      error: `Unexpected migrator bundle filename: ${String(raw.bundle.filename)}`,
    }
  }
  const sizeBytes = raw.bundle.sizeBytes
  if (
    typeof sizeBytes !== 'number' ||
    !Number.isInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes > MIGRATOR_MAX_BUNDLE_BYTES
  ) {
    return { ok: false, error: 'Migrator bundle sizeBytes is out of allowed bounds' }
  }
  const rawSha = raw.bundle.sha256
  if (!isSha256Hex(rawSha)) {
    return { ok: false, error: 'Migrator manifest bundle.sha256 must be a 64-char hex SHA-256' }
  }
  return {
    ok: true,
    manifest: {
      schemaVersion: MIGRATION_SCHEMA_VERSION,
      version,
      minNodeVersion,
      generatedAt,
      sources,
      bundle: {
        filename: MIGRATOR_BUNDLE_FILENAME,
        sizeBytes,
        sha256: rawSha.toLowerCase(),
      },
    },
  }
}

export type PlanValidationResult =
  { ok: true; plan: MigrationPlanV1 } | { ok: false; error: string }

/**
 * Strictly validates a Universal Import Contract `MigrationPlanV1` payload from either the
 * on-demand `kettu-migrate.mjs` child process or an offline `kettu-migration.json` folder.
 * Always enforces `routines[].enabled = false` and `repoInitScripts[].defaultSelected = false`.
 */
export function validateMigrationPlanV1(raw: unknown): PlanValidationResult {
  if (!isRecord(raw)) return { ok: false, error: 'Migration plan must be a JSON object' }
  if (raw.schemaVersion !== MIGRATION_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Unsupported migration schemaVersion: ${String(raw.schemaVersion)} (expected 1)`,
    }
  }
  const migratorVersion = readNonEmptyString(raw.migratorVersion, 64)
  if (!migratorVersion) {
    return { ok: false, error: 'Migration plan is missing migratorVersion' }
  }
  const generatedAt = readNonEmptyString(raw.generatedAt, 64)
  if (!generatedAt) {
    return { ok: false, error: 'Migration plan is missing generatedAt' }
  }

  // sources
  if (!Array.isArray(raw.sources) || raw.sources.length > 20) {
    return { ok: false, error: 'Migration plan sources must be an array' }
  }
  const sources: DetectedSource[] = []
  for (let i = 0; i < raw.sources.length; i++) {
    const entry = raw.sources[i]
    if (!isRecord(entry) || !isMigrationSourceId(entry.source)) {
      return { ok: false, error: `sources[${i}] has an invalid source id` }
    }
    const label = readNonEmptyString(entry.label, 80) ?? MIGRATION_SOURCE_LABELS[entry.source]
    if (typeof entry.detected !== 'boolean') {
      return { ok: false, error: `sources[${i}].detected must be a boolean` }
    }
    const inspectedPaths = readStringArray(entry.inspectedPaths, 50, 4096)
    const foundPaths = readStringArray(entry.foundPaths, 50, 4096)
    if (!inspectedPaths || !foundPaths) {
      return { ok: false, error: `sources[${i}] paths must be string arrays` }
    }
    const summaryHint =
      entry.summaryHint === undefined
        ? undefined
        : (readString(entry.summaryHint, 500) ?? undefined)
    sources.push({
      source: entry.source,
      label,
      detected: entry.detected,
      inspectedPaths,
      foundPaths,
      ...(summaryHint !== undefined ? { summaryHint } : {}),
    })
  }

  // projects
  if (!Array.isArray(raw.projects) || raw.projects.length > MIGRATION_MAX_PROJECTS) {
    return { ok: false, error: 'Migration plan projects must be a bounded array' }
  }
  const projects: MigratedProject[] = []
  for (let i = 0; i < raw.projects.length; i++) {
    const entry = raw.projects[i]
    if (!isRecord(entry) || !isMigrationSourceId(entry.source)) {
      return { ok: false, error: `projects[${i}] is invalid` }
    }
    const id = readNonEmptyString(entry.id, 256)
    const name = readNonEmptyString(entry.name, 256)
    const projectPath = readNonEmptyString(entry.path, 4096)
    const worktreePaths = readStringArray(entry.worktreePaths ?? [], 500, 4096)
    if (!id || !name || !projectPath || !worktreePaths) {
      return { ok: false, error: `projects[${i}] is missing required fields` }
    }
    const defaultBranch =
      entry.defaultBranch === undefined
        ? undefined
        : (readNonEmptyString(entry.defaultBranch, 256) ?? undefined)
    projects.push({
      id,
      source: entry.source,
      name,
      path: projectPath,
      worktreePaths,
      ...(defaultBranch !== undefined ? { defaultBranch } : {}),
    })
  }

  // sessions
  if (!Array.isArray(raw.sessions) || raw.sessions.length > MIGRATION_MAX_SESSIONS) {
    return { ok: false, error: 'Migration plan sessions must be a bounded array' }
  }
  const sessions: MigratedSession[] = []
  for (let i = 0; i < raw.sessions.length; i++) {
    const entry = raw.sessions[i]
    if (!isRecord(entry) || !isMigrationSourceId(entry.source)) {
      return { ok: false, error: `sessions[${i}] is invalid` }
    }
    const dedupeKey = readNonEmptyString(entry.dedupeKey, 1024)
    const harnessId = readNonEmptyString(entry.harnessId, 64)
    const title = readString(entry.title ?? '', 512)
    const cwd = readNonEmptyString(entry.cwd, 4096)
    const projectRoot = readNonEmptyString(entry.projectRoot, 4096)
    if (!dedupeKey || !harnessId || title === null || !cwd || !projectRoot) {
      return { ok: false, error: `sessions[${i}] is missing required fields` }
    }
    if (!isMigrationImportTier(entry.tier)) {
      return { ok: false, error: `sessions[${i}].tier must be A, B, or C` }
    }
    if (typeof entry.externalWorktree !== 'boolean') {
      return { ok: false, error: `sessions[${i}].externalWorktree must be a boolean` }
    }
    const canonicalConfigDir =
      entry.canonicalConfigDir === null || entry.canonicalConfigDir === undefined
        ? null
        : readString(entry.canonicalConfigDir, 4096)
    if (canonicalConfigDir === undefined) {
      return { ok: false, error: `sessions[${i}].canonicalConfigDir must be string or null` }
    }
    const nativeSessionId =
      entry.nativeSessionId === null || entry.nativeSessionId === undefined
        ? null
        : readString(entry.nativeSessionId, 512)
    if (nativeSessionId === undefined) {
      return { ok: false, error: `sessions[${i}].nativeSessionId must be string or null` }
    }
    let transcript: MigratedTranscriptTurn[] | undefined
    if (entry.transcript !== undefined) {
      if (!Array.isArray(entry.transcript)) {
        return { ok: false, error: `sessions[${i}].transcript must be an array` }
      }
      transcript = []
      let totalChars = 0
      const slice = entry.transcript.slice(0, MIGRATION_MAX_TRANSCRIPT_TURNS)
      for (const rawTurn of slice) {
        if (!isRecord(rawTurn)) continue
        if (rawTurn.role !== 'user' && rawTurn.role !== 'assistant') continue
        const text = readString(rawTurn.text, 40_000)
        if (text === null) continue
        if (totalChars + text.length > MIGRATION_MAX_TEXT_CHARS) break
        totalChars += text.length
        const timestamp =
          rawTurn.timestamp === undefined
            ? undefined
            : (readNonEmptyString(rawTurn.timestamp, 64) ?? undefined)
        transcript.push({
          role: rawTurn.role,
          text,
          ...(timestamp !== undefined ? { timestamp } : {}),
        })
      }
    }
    const branch =
      entry.branch === undefined ? undefined : (readNonEmptyString(entry.branch, 256) ?? undefined)
    const model =
      entry.model === undefined ? undefined : (readNonEmptyString(entry.model, 256) ?? undefined)
    const createdAt =
      entry.createdAt === undefined
        ? undefined
        : (readNonEmptyString(entry.createdAt, 64) ?? undefined)
    const updatedAt =
      entry.updatedAt === undefined
        ? undefined
        : (readNonEmptyString(entry.updatedAt, 64) ?? undefined)
    const turnCount =
      typeof entry.turnCount === 'number' &&
      Number.isInteger(entry.turnCount) &&
      entry.turnCount >= 0
        ? entry.turnCount
        : undefined
    sessions.push({
      dedupeKey,
      source: entry.source,
      harnessId,
      canonicalConfigDir,
      nativeSessionId,
      title,
      cwd,
      projectRoot,
      externalWorktree: entry.externalWorktree,
      tier: entry.tier,
      ...(branch !== undefined ? { branch } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(turnCount !== undefined ? { turnCount } : {}),
      ...(transcript !== undefined ? { transcript } : {}),
    })
  }

  // bots
  if (!Array.isArray(raw.bots) || raw.bots.length > MIGRATION_MAX_BOTS) {
    return { ok: false, error: 'Migration plan bots must be a bounded array' }
  }
  const bots: MigratedBot[] = []
  for (let i = 0; i < raw.bots.length; i++) {
    const entry = raw.bots[i]
    if (!isRecord(entry) || !isMigrationSourceId(entry.source)) {
      return { ok: false, error: `bots[${i}] is invalid` }
    }
    const id = readNonEmptyString(entry.id, MIGRATION_MAX_BOT_ID_CHARS)
    const name = readNonEmptyString(entry.name, MIGRATION_MAX_BOT_NAME_CHARS)
    const handle = readNonEmptyString(entry.handle, MIGRATION_MAX_BOT_HANDLE_CHARS)
    const roleMarkdown = readString(entry.roleMarkdown ?? '', MIGRATION_MAX_TEXT_CHARS)
    const sourcePath = readNonEmptyString(entry.sourcePath, 4096)
    const skillRefs = readStringArray(
      entry.skillRefs ?? [],
      MIGRATION_MAX_BOT_SKILL_REFS,
      MIGRATION_MAX_BOT_SKILL_REF_CHARS,
    )
    if (!id || !name || !handle || roleMarkdown === null || !sourcePath || !skillRefs) {
      return { ok: false, error: `bots[${i}] is missing required fields` }
    }
    const rawMemories = entry.memories ?? []
    if (!Array.isArray(rawMemories) || rawMemories.length > MIGRATION_MAX_BOT_MEMORIES) {
      return { ok: false, error: `bots[${i}].memories must be a bounded array` }
    }
    const memories: MigratedBotMemory[] = []
    for (const rawMem of rawMemories) {
      if (!isRecord(rawMem)) return { ok: false, error: `bots[${i}].memories contains non-object` }
      const filename = readNonEmptyString(rawMem.filename, 256)
      const content = readString(rawMem.content, MIGRATION_MAX_TEXT_CHARS)
      if (!filename || content === null) {
        return { ok: false, error: `bots[${i}].memories item is invalid` }
      }
      memories.push({ filename, content })
    }
    const rawRoutines = entry.routines ?? []
    if (!Array.isArray(rawRoutines) || rawRoutines.length > MIGRATION_MAX_BOT_ROUTINES) {
      return { ok: false, error: `bots[${i}].routines must be a bounded array` }
    }
    const routines: MigratedBotRoutine[] = []
    for (const rawRoutine of rawRoutines) {
      if (!isRecord(rawRoutine)) {
        return { ok: false, error: `bots[${i}].routines contains non-object` }
      }
      const rName = readNonEmptyString(rawRoutine.name, 200)
      const schedule = readNonEmptyString(rawRoutine.schedule, 128)
      if (!rName || !schedule) {
        return { ok: false, error: `bots[${i}].routines item is missing name or schedule` }
      }
      const prompt =
        rawRoutine.prompt === undefined
          ? undefined
          : (readString(rawRoutine.prompt, 50_000) ?? undefined)
      // Safety invariant: migrated routines are ALWAYS paused (`enabled: false`), regardless of source.
      routines.push({
        name: rName,
        schedule,
        ...(prompt !== undefined ? { prompt } : {}),
        enabled: false,
      })
    }
    const description =
      entry.description === undefined
        ? undefined
        : (readString(entry.description, 500) ?? undefined)
    const origin = isMigrationBotOrigin(entry.origin) ? entry.origin : undefined
    const roleSource = isMigrationBotRoleSource(entry.roleSource) ? entry.roleSource : undefined
    const normalizedAvatar = entry.avatar !== undefined ? normalizeBotAvatar(entry.avatar) : null
    // Only carry self-contained preset/monogram avatars through JSON plans (never arbitrary image filenames).
    const avatar =
      normalizedAvatar &&
      (normalizedAvatar.kind === 'preset' || normalizedAvatar.kind === 'monogram')
        ? normalizedAvatar
        : undefined
    const workspaceFileCount =
      typeof entry.workspaceFileCount === 'number' &&
      Number.isInteger(entry.workspaceFileCount) &&
      entry.workspaceFileCount >= 0 &&
      entry.workspaceFileCount <= 10_000
        ? entry.workspaceFileCount
        : undefined
    const workspaceMarkdownCount =
      typeof entry.workspaceMarkdownCount === 'number' &&
      Number.isInteger(entry.workspaceMarkdownCount) &&
      entry.workspaceMarkdownCount >= 0 &&
      entry.workspaceMarkdownCount <= 10_000
        ? entry.workspaceMarkdownCount
        : undefined
    const archiveSizeBytes =
      typeof entry.archiveSizeBytes === 'number' &&
      Number.isInteger(entry.archiveSizeBytes) &&
      entry.archiveSizeBytes >= 0 &&
      entry.archiveSizeBytes <= 100 * 1024 * 1024
        ? entry.archiveSizeBytes
        : undefined
    const zipChecked = typeof entry.zipChecked === 'boolean' ? entry.zipChecked : undefined
    const zipTraversalRejectedCount =
      typeof entry.zipTraversalRejectedCount === 'number' &&
      Number.isInteger(entry.zipTraversalRejectedCount) &&
      entry.zipTraversalRejectedCount >= 0 &&
      entry.zipTraversalRejectedCount <= MIGRATION_MAX_SKIPPED
        ? entry.zipTraversalRejectedCount
        : undefined
    bots.push({
      id,
      source: entry.source,
      name,
      handle,
      ...(description !== undefined ? { description } : {}),
      roleMarkdown,
      memories,
      skillRefs,
      routines,
      sourcePath,
      ...(origin !== undefined ? { origin } : {}),
      ...(roleSource !== undefined ? { roleSource } : {}),
      ...(avatar !== undefined ? { avatar } : {}),
      ...(workspaceFileCount !== undefined ? { workspaceFileCount } : {}),
      ...(workspaceMarkdownCount !== undefined ? { workspaceMarkdownCount } : {}),
      ...(archiveSizeBytes !== undefined ? { archiveSizeBytes } : {}),
      ...(zipChecked !== undefined ? { zipChecked } : {}),
      ...(zipTraversalRejectedCount !== undefined ? { zipTraversalRejectedCount } : {}),
    })
  }

  // repoInitScripts
  if (
    !Array.isArray(raw.repoInitScripts) ||
    raw.repoInitScripts.length > MIGRATION_MAX_REPO_INIT_SCRIPTS
  ) {
    return { ok: false, error: 'Migration plan repoInitScripts must be a bounded array' }
  }
  const repoInitScripts: MigratedRepoInitScript[] = []
  for (let i = 0; i < raw.repoInitScripts.length; i++) {
    const entry = raw.repoInitScripts[i]
    if (!isRecord(entry) || !isMigrationSourceId(entry.source)) {
      return { ok: false, error: `repoInitScripts[${i}] is invalid` }
    }
    const projectPath = readNonEmptyString(entry.projectPath, 4096)
    const filename = readNonEmptyString(entry.filename, 256)
    const filePath = readNonEmptyString(entry.filePath, 4096)
    const preview = readString(entry.preview ?? '', 4096)
    if (!projectPath || !filename || !filePath || preview === null) {
      return { ok: false, error: `repoInitScripts[${i}] is missing required fields` }
    }
    // Safety invariant: repo init scripts are ALWAYS opt-in (`defaultSelected: false`).
    repoInitScripts.push({
      source: entry.source,
      projectPath,
      filename,
      filePath,
      preview,
      defaultSelected: false,
    })
  }

  // skipped
  if (!Array.isArray(raw.skipped) || raw.skipped.length > MIGRATION_MAX_SKIPPED) {
    return { ok: false, error: 'Migration plan skipped must be a bounded array' }
  }
  const skipped: SkippedItem[] = []
  for (let i = 0; i < raw.skipped.length; i++) {
    const entry = raw.skipped[i]
    if (
      !isRecord(entry) ||
      !isMigrationSourceId(entry.source) ||
      !isSkippedItemCategory(entry.category)
    ) {
      return { ok: false, error: `skipped[${i}] is invalid` }
    }
    const label = readNonEmptyString(entry.label, 512)
    const reason = readNonEmptyString(entry.reason, 1024)
    if (!label || !reason) {
      return { ok: false, error: `skipped[${i}] is missing label or reason` }
    }
    const itemPath =
      entry.path === undefined ? undefined : (readString(entry.path, 4096) ?? undefined)
    skipped.push({
      source: entry.source,
      category: entry.category,
      label,
      reason,
      ...(itemPath !== undefined ? { path: itemPath } : {}),
    })
  }

  // warnings
  if (!Array.isArray(raw.warnings) || raw.warnings.length > MIGRATION_MAX_WARNINGS) {
    return { ok: false, error: 'Migration plan warnings must be a bounded array' }
  }
  const warnings: MigrationWarning[] = []
  for (let i = 0; i < raw.warnings.length; i++) {
    const entry = raw.warnings[i]
    if (!isRecord(entry) || !isMigrationSourceId(entry.source)) {
      return { ok: false, error: `warnings[${i}] is invalid` }
    }
    const code = readNonEmptyString(entry.code, 128)
    const message = readNonEmptyString(entry.message, 2048)
    if (!code || !message) {
      return { ok: false, error: `warnings[${i}] is missing code or message` }
    }
    const warnLabel = readNonEmptyString(entry.label, 512)
    const warnPath =
      entry.path === undefined ? undefined : (readString(entry.path, 4096) ?? undefined)
    warnings.push({
      source: entry.source,
      code,
      ...(warnLabel ? { label: warnLabel } : {}),
      message,
      ...(warnPath !== undefined ? { path: warnPath } : {}),
    })
  }

  return {
    ok: true,
    plan: {
      schemaVersion: MIGRATION_SCHEMA_VERSION,
      migratorVersion,
      generatedAt,
      sources,
      projects,
      sessions,
      bots,
      repoInitScripts,
      skipped,
      warnings,
    },
  }
}
