// Agent-host orchestration service for external tool migration (#3451).
// Coordinates fast directory detection, on-demand verified migrator execution, offline bundle
// inspection, preview deduplication, and idempotent writes into Projects, Sessions, Bots,
// Memory, Routines, and ProjectScripts — without ever mutating external tool directories or
// executing repo init scripts.

import { append } from '@shared/append'
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { HARNESS_IDS, isHarnessId, type AgentId, type HarnessId } from '@shared/agents'
import {
  normalizeBotAvatar,
  slugifyBotHandle,
  type BotDraft,
  type BotGrant,
  type BotMoveFile,
  type BotView,
} from '@shared/bots'
import {
  MEMORY_BODY_CHARS,
  MEMORY_DESCRIPTION_CHARS,
  MEMORY_TITLE_CHARS,
  type MemoryDraft,
  type MemoryScope,
  type MemorySource,
} from '@shared/memory'
import {
  MIGRATION_SOURCE_LABELS,
  validateMigrationPlanV1,
  type MigrationApplyOptions,
  type MigrationApplyParams,
  type MigrationApplyPhase,
  type MigrationApplyResult,
  type MigrationCacheStatus,
  type MigrationDetectResult,
  type MigrationInspectOfflineParams,
  type MigrationPlanPreview,
  type MigrationPlanV1,
  type MigrationPreviewSummary,
  type MigrationProgressEvent,
  type MigrationScanParams,
  type MigrationSourceId,
  type MigrationWarning,
  type MigratedBot,
  type MigratedBotMemory,
  type MigratedSession,
  type SkippedItem,
} from '@shared/migration-contract'
import type { Platform } from '@shared/platform'
import {
  createProjectScriptId,
  validateProjectScript,
  type ProjectScript,
} from '@shared/project-scripts'
import type { RoutineDraft, RoutineView } from '@shared/routines'
import { opensInAnyFolder, type SessionImportTier } from '@shared/session-import'
import type { Project, SessionSummary } from '@shared/agent-host'
import { configLocations } from '../agent-details'
import { notFound } from '../errors'
import { getEnv } from '../find-command'
import { t } from '../i18n'
import { cut, hasEntryHeader, normalizeBody, oneLine, parseEntry } from '../memory/entry-file'
import { MemoryError } from '../memory/errors'
import { canonicalPath, pathKey } from '../paths'
import { canonicalizeConfigDir, primaryConfigDirFor } from '../session-import/config-dirs'
import { withSessionImportBatch } from '../session-import/batch-cache'
import type { DiskReplicaTurn } from '../session-import/reader-types'
import type { TitledImportParams } from '../sessions/imports'
import { detectExternalWorkbenches } from './detect'
import { MigratorRunner } from './migrator-runner'
import {
  extractBotWorkspaceFilesFromTarget,
  inspectOfflineMigrationTarget,
  type OfflineBotSource,
} from './offline-import'
import { normalizeMigrationPath } from './paths'
import { sanitizeMigrationPlanSecrets, scanMigrationTextForSecrets } from './secret-scan'

/** How long a chosen package may wait in a dialog before it has to be chosen again. */
export const OFFLINE_HANDLE_TTL_MS = 30 * 60_000
const MAX_OFFLINE_HANDLES = 32
const APPLY_PROGRESS_INTERVAL_MS = 120

export interface MigrationServiceAgentInfo {
  id: AgentId
  harnessId: HarnessId
  disabled: boolean
  configDir: string | null
}

/**
 * Coalesces bursts of `projects.changed` notifications (such as bulk migration imports) into a
 * single final callback carrying the latest snapshot once the outermost batch finishes.
 */
export interface ProjectChangeBatcher {
  wrap<Args extends unknown[]>(listener: (...args: Args) => void): (...args: Args) => void
  run<T>(fn: () => Promise<T>): Promise<T>
}

export function createProjectChangeBatcher(): ProjectChangeBatcher {
  let depth = 0
  let pending: (() => void) | null = null
  return {
    wrap(listener) {
      return (...args) => {
        if (depth > 0) {
          pending = () => listener(...args)
          return
        }
        listener(...args)
      }
    },
    async run(fn) {
      depth += 1
      try {
        return await fn()
      } finally {
        depth -= 1
        if (depth === 0 && pending !== null) {
          const flush = pending
          pending = null
          flush()
        }
      }
    },
  }
}

export interface MigrationServiceDeps {
  platform: Platform
  homeDir: string
  env: () => NodeJS.ProcessEnv
  runner: MigratorRunner
  listProjects: () => Project[]
  addProject: (folderPath: string) => Promise<Project>
  updateProjectScripts: (projectPath: string, scripts: ProjectScript[]) => Promise<Project>
  /** Batches `projects.changed` broadcasts across a bulk apply into one final notification. */
  batchProjectChanges?: <T>(fn: () => Promise<T>) => Promise<T>
  listAgents: () => MigrationServiceAgentInfo[]
  defaultAgentId: () => AgentId | null
  findImportedSession: (lookup: {
    harnessId: HarnessId
    agentId: AgentId | null
    canonicalConfigDir: string
    nativeSessionId: string
    remoteSessionId?: string | null
  }) => { sessionId: string; projectPath: string } | null
  importSession: (params: TitledImportParams) => Promise<SessionSummary>
  /** Reads a session's turns, read-only, from the files its harness keeps in `configDir`. */
  readSessionTurns?: (source: {
    harnessId: HarnessId
    configDir: string | null
    nativeSessionId: string
  }) => Promise<DiskReplicaTurn[]>
  listBots: () => Promise<BotView[]>
  createBot: (draft: BotDraft) => Promise<BotView>
  writeBotWorkspaceFiles?: (botId: string, files: readonly BotMoveFile[]) => Promise<void>
  saveBotMemory: (
    scope: MemoryScope,
    id: string | null,
    draft: MemoryDraft,
    by: MemorySource,
    /** When a new entry counts as written; entries are listed by it, the latest first. */
    at?: number,
  ) => Promise<unknown>
  createRoutine: (draft: RoutineDraft) => Promise<RoutineView>
  onProgress?: (event: MigrationProgressEvent) => void
  dirExists?: (folderPath: string) => Promise<boolean>
  now?: () => number
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function dirExists(folderPath: string): Promise<boolean> {
  try {
    return (await stat(folderPath)).isDirectory()
  } catch {
    return false
  }
}

/** Normalizes an external harness string from `MigrationPlanV1` to a known Kettu `HarnessId` or null. */
function resolveHarnessId(raw: string): HarnessId | null {
  const normalized = raw.trim().toLowerCase()
  if (isHarnessId(normalized)) return normalized
  if (normalized === 'claude' || normalized === 'claude_code') return 'claude-code'
  if (normalized === 'codex-cli' || normalized === 'openai-codex') return 'codex'
  if (normalized === 'gemini-cli') return 'gemini'
  if (normalized === 'github-copilot') return 'copilot'
  if (normalized === 'cursor-agent') return 'cursor'
  return null
}

function mapTier(tier: MigratedSession['tier']): SessionImportTier {
  if (tier === 'A') return 'native'
  if (tier === 'B') return 'resumable'
  return 'replica'
}

/**
 * How a session comes in. One whose folder is gone would not be found by most harnesses from
 * anywhere else, so it comes as a copy of its history.
 */
function importTierOf(
  session: MigratedSession,
  target: SessionTarget,
  cwdExists: boolean,
): SessionImportTier {
  if (target.forceReplica) return 'replica'
  if (!cwdExists && !(target.knownHarness && opensInAnyFolder(target.knownHarness)))
    return 'replica'
  return mapTier(session.tier)
}

/** Checks whether a 5-field cron expression looks structurally valid before passing to RoutinesManager. */
function isFiveFieldCron(expr: string): boolean {
  const parts = expr.trim().split(/\s+/)
  return parts.length === 5 && parts.every((part) => /^[\d*,/-]+$/.test(part))
}

function buildRoleWithSkills(bot: MigratedBot): string {
  const base = bot.roleMarkdown.trim()
  if (bot.skillRefs.length === 0) return base
  const existingLower = base.toLowerCase()
  const missing = bot.skillRefs.filter((ref) => !existingLower.includes(ref.toLowerCase()))
  if (missing.length === 0) return base
  const section = `## Imported Skill Hints\n\n${missing.map((ref) => `- ${ref}`).join('\n')}`
  return base ? `${base}\n\n${section}\n` : `${section}\n`
}

// A part ends at a line break in its second half, or else at the limit, so that none is only
// a few lines, such as a heading before one very long fact. Line breaks there are not counted.
const MEMORY_PART = new RegExp(
  `[^]{${MEMORY_BODY_CHARS / 2},${MEMORY_BODY_CHARS}}(?:\\n+|$)|[^]{1,${MEMORY_BODY_CHARS}}`,
  'gu',
)
/** A part that is one heading and nothing under it. */
const LONE_HEADING = /^#{1,6}[ \t][^\n]{0,200}$/
/** Headings and the instruction line of an Orca `MEMORY.md` say nothing about what a file holds. */
const NOT_A_DESCRIPTION = /^(#|One line per fact, newest first\.)/

/** The first line that says something about what a file or a part of it holds. */
function firstFact(text: string): string | undefined {
  return text
    .split(/\r?\n/)
    .map(oneLine)
    .find((line) => line && !NOT_A_DESCRIPTION.test(line))
}

function memoryDraftFromFile(filename: string, content: string): MemoryDraft {
  const base = path.basename(filename, path.extname(filename)) || 'Memory'
  if (hasEntryHeader(content)) {
    const { title, description, body } = parseEntry(base, content).entry
    return {
      title: cut(title, MEMORY_TITLE_CHARS),
      description: cut(description, MEMORY_DESCRIPTION_CHARS),
      body: cut(body, MEMORY_BODY_CHARS),
    }
  }
  const headingMatch = /^#\s+(.+)$/m.exec(content)
  const title = oneLine(headingMatch?.[1] ?? '') || oneLine(base) || 'Memory'
  const firstLine = firstFact(content) ?? `Imported from ${filename}`
  return {
    title,
    description: cut(oneLine(firstLine), MEMORY_DESCRIPTION_CHARS),
    // Cut for a file that is too long and has no part to keep, only headings and white space.
    body: cut(content.trim(), MEMORY_BODY_CHARS),
  }
}

/** Titles for one Bot's entries: a name, cut to fit, and numbered until no other entry has it. */
function titleGiver(): (name: string, numbered: boolean) => string {
  const taken = new Set<string>()
  // Where the numbering of a name goes on, so that many parts do not each count from 1.
  const last = new Map<string, number>()
  return (name, numbered) => {
    const key = `${numbered} ${name.toLowerCase()}`
    for (let n = last.get(key) ?? 1; ; n++) {
      const suffix = numbered || n > 1 ? ` (${n})` : ''
      const title = `${cut(name, MEMORY_TITLE_CHARS - suffix.length)}${suffix}`
      if (taken.has(title.toLowerCase())) continue
      taken.add(title.toLowerCase())
      last.set(key, n)
      return title
    }
  }
}

/** The entries a Bot's memory file becomes: one, or its parts in order when too long for one. */
function memoryDraftsFromFile(
  file: MigratedBotMemory,
  freeTitle: ReturnType<typeof titleGiver>,
): MemoryDraft[] {
  const whole = memoryDraftFromFile(file.filename, file.content)
  // Cut once here, so that numbering works on a short text however long the heading is.
  const name = cut(whole.title, MEMORY_TITLE_CHARS)
  // A file with Kettu's header is an entry already.
  const source = hasEntryHeader(file.content) ? '' : normalizeBody(file.content)
  const parts = Array.from(source.matchAll(MEMORY_PART))
    .filter(({ 0: part, index }) => {
      const text = part.trim()
      // A split within a line can leave a part that only looks like a heading.
      const startsLine = index === 0 || source[index - 1] === '\n'
      return text !== '' && !(startsLine && LONE_HEADING.test(text))
    })
    .map(([part]) => part)
  if (parts.length === 0) return [{ ...whole, title: freeTitle(name, false) }]
  const numbered = parts.length > 1
  return parts.map((body, index) => {
    const description = index
      ? cut(oneLine(firstFact(body) ?? name), MEMORY_DESCRIPTION_CHARS)
      : whole.description
    return { title: freeTitle(name, numbered), description, body }
  })
}

/** Whether a Bot has `space/` files that only the package it was read from can give back. */
function needsOfflinePackage(bot: MigratedBot): boolean {
  return (
    (bot.origin === 'kettu-zip' || bot.origin === 'folder') && (bot.workspaceFileCount ?? 0) > 0
  )
}

/** Takes back the workspace files a plan claims for Bots the host read no package of. */
function withoutUnreadWorkspaces(
  plan: MigrationPlanV1,
  source: OfflineBotSource | null,
): MigrationPlanV1 {
  const unread = plan.bots.filter((bot) => needsOfflinePackage(bot) && bot.id !== source?.botId)
  if (unread.length === 0) return plan
  return {
    ...plan,
    bots: plan.bots.map((bot) =>
      unread.includes(bot) ? { ...bot, workspaceFileCount: 0, workspaceMarkdownCount: 0 } : bot,
    ),
    warnings: [
      ...plan.warnings,
      ...unread.map((bot) => ({
        source: bot.source,
        code: 'bot_workspace_unavailable',
        label: bot.name,
        message: t('migration.workspaceNotInPackage'),
      })),
    ],
  }
}

interface OfflineHandle extends OfflineBotSource {
  expiresAt: number
}

interface SessionTarget {
  agentId: AgentId | null
  sourceHarness: HarnessId | null
  /** The source harness when Kettu knows it, and not just the harness standing in for it. */
  knownHarness: HarnessId | null
  forceReplica: boolean
  /** The agent whose own folder the session is in, disabled ones included; null when none is. */
  ownerId: AgentId | null
  /** The canonical key of the session's folder, which an import keeps and a later run looks up. */
  sourceDir: string
  /** The folder to import from; null for the agent's own default one, which the import resolves. */
  configDir: string | null
  /** The harness has agents, but none of them uses the session's folder. */
  isolated: boolean
  /** The ID kept with the imported session, which a later run finds it by. */
  importId: string
}

type SessionTargetResolver = (session: MigratedSession) => Promise<SessionTarget>

export class MigrationService {
  private readonly offlineHandles = new Map<string, OfflineHandle>()
  private readonly activeApplies = new Map<string, AbortController>()

  constructor(private readonly deps: MigrationServiceDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private rememberOfflineSource(source: OfflineBotSource): string {
    const now = this.now()
    for (const [handle, kept] of this.offlineHandles) {
      if (kept.expiresAt <= now || this.offlineHandles.size >= MAX_OFFLINE_HANDLES) {
        this.offlineHandles.delete(handle)
      }
    }
    const handle = randomUUID()
    this.offlineHandles.set(handle, { ...source, expiresAt: now + OFFLINE_HANDLE_TTL_MS })
    return handle
  }

  /** Takes the package out, so that no second apply can use it; null when it is not there. */
  private takeOfflineSource(handle: string | undefined): OfflineHandle | null {
    const kept = handle === undefined ? undefined : this.offlineHandles.get(handle)
    if (handle === undefined || !kept) return null
    this.offlineHandles.delete(handle)
    return kept.expiresAt > this.now() ? kept : null
  }

  /** Millisecond-level directory existence check + cache status. Zero SQLite or child processes. */
  async detect(): Promise<MigrationDetectResult> {
    const [sources, cache] = await Promise.all([
      detectExternalWorkbenches({
        homeDir: this.deps.homeDir,
        platform: this.deps.platform,
        env: this.deps.env(),
      }),
      this.deps.runner.getCacheStatus(),
    ])
    return { sources, cache, canMigrate: this.deps.runner.canMigrate() }
  }

  cacheStatus(): Promise<MigrationCacheStatus> {
    return this.deps.runner.getCacheStatus()
  }

  async clearCache(): Promise<{ cleared: boolean }> {
    const cleared = await this.deps.runner.clearCache()
    return { cleared }
  }

  cancelScan(scanId: string): { cancelled: boolean } {
    return { cancelled: this.deps.runner.cancelScan(scanId) }
  }

  cancelApply(applyId: string): { cancelled: boolean } {
    const controller = this.activeApplies.get(applyId)
    if (!controller) return { cancelled: false }
    controller.abort()
    return { cancelled: true }
  }

  dispose(): void {
    for (const controller of this.activeApplies.values()) controller.abort()
    this.activeApplies.clear()
    this.deps.runner.dispose()
  }

  /**
   * Downloads (on demand), SHA-256 verifies, and runs `kettu-migrate.mjs` in an isolated read-only
   * child process, returning a deduplicated review preview.
   */
  async scan(params: MigrationScanParams): Promise<MigrationPlanPreview> {
    const result = await this.deps.runner.scan({
      scanId: params.scanId,
      source: params.source,
      ...(params.sourceDir ? { sourceDir: params.sourceDir } : {}),
      onProgress: (event) => this.deps.onProgress?.(event),
    })

    const plan = withoutUnreadWorkspaces(result.plan, null)
    const summary = await this.buildSummary(plan)
    return {
      plan,
      migrator: {
        version: result.manifest.version,
        sizeBytes: result.manifest.bundle.sizeBytes,
        sha256: result.manifest.bundle.sha256,
        verified: true,
      },
      sourceKind: params.source,
      sourceLabel: MIGRATION_SOURCE_LABELS[params.source],
      summary,
    }
  }

  /** Inspects an offline standard migration folder, Bot `.zip`, or `ROLE.md`/`SOUL.md` folder. */
  async inspectOffline(params: MigrationInspectOfflineParams): Promise<MigrationPlanPreview> {
    this.deps.onProgress?.({
      scanId: params.scanId,
      source: 'offline',
      stage: 'scanning',
      percent: 50,
    })
    try {
      const inspected = await inspectOfflineMigrationTarget(params.targetPath)
      const source = inspected.botSource
      const plan = withoutUnreadWorkspaces(inspected.plan, source)
      const summary = await this.buildSummary(plan)
      const offlineHandle =
        source && plan.bots.some(needsOfflinePackage) ? this.rememberOfflineSource(source) : null
      this.deps.onProgress?.({
        scanId: params.scanId,
        source: 'offline',
        stage: 'done',
        percent: 100,
      })
      return {
        plan,
        migrator: null,
        sourceKind: 'offline',
        sourceLabel: inspected.sourceLabel,
        summary,
        ...(offlineHandle ? { offlineHandle } : {}),
      }
    } catch (error) {
      this.deps.onProgress?.({
        scanId: params.scanId,
        source: 'offline',
        stage: 'error',
        percent: 0,
        message: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  /**
   * Matches sessions to agents by the folder each works in, reading the agents and resolving every
   * folder once for a whole plan. A session whose folder no agent uses only ever becomes a
   * replica: resuming it natively would open it under another account.
   */
  private sessionTargets(): SessionTargetResolver {
    const { homeDir, platform } = this.deps
    const env = this.deps.env()
    const allAgents = this.deps.listAgents()
    const agents = allAgents.filter((a) => !a.disabled)
    const preferredDefault = this.deps.defaultAgentId()
    const fallback = agents.find((a) => a.id === preferredDefault) ?? agents[0] ?? null

    const canonical = new Map<string, Promise<string>>()
    const canonicalKey = (named: string, harnessId?: HarnessId): Promise<string> => {
      // ZCode's folder is written with and without its trailing `.zcode`.
      const dir =
        harnessId === 'zcode'
          ? primaryConfigDirFor(harnessId, env, homeDir, platform, named)
          : named
      const known = canonical.get(dir)
      if (known) return known
      const key = canonicalizeConfigDir(dir, homeDir, platform)
      canonical.set(dir, key)
      return key
    }

    /** Named as a harness's folder is by default; only a key, since nothing reads it. */
    const unknownHarnessDir = (raw: string): string => {
      const p = platform === 'win32' ? path.win32 : path.posix
      const name = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')
      return p.join(homeDir, `.${name}`)
    }

    interface HarnessFolders {
      /** The folder the harness keeps its sessions in unless told otherwise. */
      primary: string
      defaults: Set<string>
      agents: { id: AgentId; disabled: boolean; keys: Set<string> }[]
    }
    const byHarness = new Map<HarnessId, Promise<HarnessFolders>>()
    const readFolders = async (harnessId: HarnessId): Promise<HarnessFolders> => {
      // A harness may keep its sessions beside its settings folder, so both name its default.
      const settingsFolder = configLocations(
        harnessId,
        (name) => getEnv(env, name, platform),
        homeDir,
        platform,
      ).find((location) => location.id === 'folder')?.candidates[0]
      const primary = await canonicalKey(primaryConfigDirFor(harnessId, env, homeDir, platform))
      const defaults = new Set([
        primary,
        ...(settingsFolder ? [await canonicalKey(settingsFolder, harnessId)] : []),
      ])
      const matching = await Promise.all(
        allAgents
          .filter((a) => a.harnessId === harnessId)
          .map(async (a) => {
            const key = a.configDir ? await canonicalKey(a.configDir, harnessId) : null
            return {
              id: a.id,
              disabled: a.disabled,
              keys: key === null || defaults.has(key) ? defaults : new Set([key]),
            }
          }),
      )
      return { primary, defaults, agents: matching }
    }
    const foldersOf = (harnessId: HarnessId): Promise<HarnessFolders> => {
      const known = byHarness.get(harnessId)
      if (known) return known
      const folders = readFolders(harnessId)
      byHarness.set(harnessId, folders)
      return folders
    }

    return async (session) => {
      const knownHarness = resolveHarnessId(session.harnessId)
      const named = session.canonicalConfigDir?.trim()
        ? await canonicalKey(session.canonicalConfigDir, knownHarness ?? undefined)
        : null
      const nativeId = session.nativeSessionId?.trim() || null
      if (!knownHarness) {
        // Without a folder of its own the import would keep that of today's default agent, and its
        // own ID could be one the stand-in harness uses too. Neither would find it again.
        const sourceDir = named ?? (await canonicalKey(unknownHarnessDir(session.harnessId)))
        return {
          agentId: fallback?.id ?? null,
          sourceHarness: fallback?.harnessId ?? null,
          knownHarness,
          forceReplica: true,
          ownerId: null,
          sourceDir,
          configDir: sourceDir,
          isolated: false,
          importId: session.dedupeKey,
        }
      }

      const folders = await foldersOf(knownHarness)
      const inDefault = named === null || folders.defaults.has(named)
      const owners = folders.agents.filter((agent) =>
        inDefault ? agent.keys === folders.defaults : agent.keys.has(named),
      )
      const enabled = folders.agents.filter((agent) => !agent.disabled)
      const exact = owners.find((agent) => !agent.disabled)
      const sourceDir = inDefault ? folders.primary : named
      return {
        agentId: exact?.id ?? enabled[0]?.id ?? fallback?.id ?? null,
        sourceHarness: knownHarness,
        knownHarness,
        forceReplica: !exact || nativeId === null,
        ownerId: exact?.id ?? owners[0]?.id ?? null,
        sourceDir,
        configDir: exact && inDefault ? null : sourceDir,
        isolated: !exact && enabled.length > 0,
        importId: nativeId ?? session.dedupeKey,
      }
    }
  }

  private isSessionAlreadyImported(target: SessionTarget): boolean {
    // The harness stored for an unknown one is the default agent's of that run, which may have
    // changed since; the key names the session whichever it was.
    const harnesses = target.knownHarness ? [target.knownHarness] : HARNESS_IDS
    return harnesses.some(
      (harnessId) =>
        this.deps.findImportedSession({
          harnessId,
          agentId: target.ownerId,
          canonicalConfigDir: target.sourceDir,
          nativeSessionId: target.importId,
        }) !== null,
    )
  }

  /**
   * Tells what becomes of each project of a plan, called once for each in order. The preview and
   * the import both ask this, so they agree. Folders are the same when their real paths are,
   * whichever link, case or trailing separator the plan names them by.
   */
  private async projectStandings(): Promise<
    (projectPath: string) => Promise<'new' | 'existing' | 'repeated'>
  > {
    const { platform } = this.deps
    const keyOf = async (folder: string): Promise<string> =>
      pathKey(await canonicalPath(normalizeMigrationPath(folder, platform)), platform)
    const existing = new Set<string>()
    for (const project of this.deps.listProjects()) existing.add(await keyOf(project.path))
    const seen = new Set<string>()
    return async (projectPath) => {
      const key = await keyOf(projectPath)
      if (seen.has(key)) return 'repeated'
      seen.add(key)
      return existing.has(key) ? 'existing' : 'new'
    }
  }

  /** Computes deduplicated review summary counts against current Kettu projects and sessions. */
  async buildSummary(plan: MigrationPlanV1): Promise<MigrationPreviewSummary> {
    const standingOf = await this.projectStandings()
    const checkDir = this.deps.dirExists ?? dirExists
    const projectNames: string[] = []
    let projectsAlreadyAdded = 0
    let projectsRepeated = 0
    const worktreeSet = new Set<string>()
    for (const project of plan.projects) {
      const projectPath = normalizeMigrationPath(project.path, this.deps.platform)
      const standing = await standingOf(projectPath)
      if (standing === 'repeated') projectsRepeated += 1
      else projectNames.push(project.name)
      if (standing === 'existing') projectsAlreadyAdded += 1
      for (const wt of project.worktreePaths) {
        worktreeSet.add(pathKey(normalizeMigrationPath(wt, this.deps.platform), this.deps.platform))
      }
    }
    for (const session of plan.sessions) {
      if (session.externalWorktree) {
        worktreeSet.add(
          pathKey(normalizeMigrationPath(session.cwd, this.deps.platform), this.deps.platform),
        )
      }
    }

    let sessionsAlreadyImported = 0
    let sessionsNativeCount = 0
    let sessionsReplicaCount = 0
    const targetOf = this.sessionTargets()
    for (const session of plan.sessions) {
      const target = await targetOf(session)
      if (this.isSessionAlreadyImported(target)) {
        sessionsAlreadyImported += 1
        continue
      }
      const sessionCwd = normalizeMigrationPath(session.cwd, this.deps.platform)
      const effectiveTier = importTierOf(session, target, await checkDir(sessionCwd))
      if (effectiveTier === 'replica') sessionsReplicaCount += 1
      else sessionsNativeCount += 1
    }

    const botMemoriesCount = plan.bots.reduce((sum, bot) => sum + bot.memories.length, 0)
    const botSkillRefsCount = plan.bots.reduce((sum, bot) => sum + bot.skillRefs.length, 0)
    const botPausedRoutinesCount = plan.bots.reduce((sum, bot) => sum + bot.routines.length, 0)

    return {
      projectsTotal: projectNames.length,
      projectsNew: projectNames.length - projectsAlreadyAdded,
      projectsAlreadyAdded,
      projectsRepeated,
      projectNames,
      externalWorktreesCount: worktreeSet.size,
      sessionsTotal: plan.sessions.length,
      sessionsNew: Math.max(0, plan.sessions.length - sessionsAlreadyImported),
      sessionsAlreadyImported,
      sessionsNativeCount,
      sessionsReplicaCount,
      botsTotal: plan.bots.length,
      botNames: plan.bots.map((b) => b.name),
      botMemoriesCount,
      botSkillRefsCount,
      botPausedRoutinesCount,
      repoInitScriptsCount: plan.repoInitScripts.length,
      repoInitScriptFilenames: Array.from(new Set(plan.repoInitScripts.map((s) => s.filename))),
      repoInitScriptPreviews: plan.repoInitScripts
        .map((s) => s.preview.trim())
        .filter((p) => p.length > 0),
      skippedCount: plan.skipped.length,
      skippedItems: plan.skipped,
    }
  }

  /**
   * Idempotently writes user-approved migration categories into Kettu.
   * Never mutates source directories, never executes repo init scripts, always marks external
   * worktrees with `externalWorktree: true`, creates standalone Bots with zero silent project
   * access and paused routines, and clears the migrator cache automatically on completion.
   */
  async apply(params: MigrationApplyParams): Promise<MigrationApplyResult> {
    const validated = validateMigrationPlanV1(params.plan)
    if (!validated.ok) {
      throw new Error(`Invalid migration plan: ${validated.error}`)
    }
    const plan = sanitizeMigrationPlanSecrets(validated.plan)
    const { options } = params
    const applyId = params.applyId
    const controller = applyId ? new AbortController() : null
    if (applyId && controller) this.activeApplies.set(applyId, controller)
    const applyContext = { applyId, signal: controller?.signal }

    try {
      // Refused before anything is written, so the user can choose the package again and retry.
      const chosenIds = options.botOverrides?.length
        ? new Set(options.botOverrides.map((entry) => entry.botId))
        : null
      const waiting = options.importBots
        ? plan.bots.filter((bot) => needsOfflinePackage(bot) && (chosenIds?.has(bot.id) ?? true))
        : []
      if (waiting.length === 0) return await this.applyPlan(plan, options, null, applyContext)
      const source = this.takeOfflineSource(params.offlineHandle)
      if (!source || waiting.some((bot) => bot.id !== source.botId)) {
        throw notFound(t('migration.packageGone'))
      }
      let restored = false
      try {
        return await this.applyPlan(
          plan,
          options,
          {
            path: source.path,
            onRestored: () => {
              restored = true
            },
          },
          applyContext,
        )
      } finally {
        // The Bot was not made, so the same choice may be tried again.
        if (!restored) this.offlineHandles.set(params.offlineHandle!, source)
      }
    } finally {
      if (applyId && this.activeApplies.get(applyId) === controller) {
        this.activeApplies.delete(applyId)
      }
    }
  }

  private async applyPlan(
    plan: MigrationPlanV1,
    options: MigrationApplyOptions,
    offlinePackage: { path: string; onRestored: () => void } | null,
    context: { applyId?: string; signal?: AbortSignal },
  ): Promise<MigrationApplyResult> {
    const run = async (): Promise<MigrationApplyResult> => {
      return withSessionImportBatch(
        () => this.applyPlanInner(plan, options, offlinePackage, context),
        { signal: context.signal },
      )
    }
    return this.deps.batchProjectChanges ? this.deps.batchProjectChanges(run) : run()
  }

  private async applyPlanInner(
    plan: MigrationPlanV1,
    options: MigrationApplyOptions,
    offlinePackage: { path: string; onRestored: () => void } | null,
    context: { applyId?: string; signal?: AbortSignal },
  ): Promise<MigrationApplyResult> {
    const { applyId, signal } = context
    let projectsAdded = 0
    let projectsSkipped = 0
    let projectsRepeated = 0
    let projectsFailed = 0
    let sessionsImported = 0
    let sessionsNativeImported = 0
    let sessionsReplicaImported = 0
    let sessionsSkipped = 0
    let sessionsFailed = 0
    let botsCreated = 0
    let botsFailed = 0
    let botMemoriesImported = 0
    let botRoutinesCreatedPaused = 0
    let repoInitScriptsSaved = 0
    let scriptsSkipped = 0
    let scriptsFailed = 0
    let cancelled = false
    const createdBotIds: string[] = []
    const skippedItems: SkippedItem[] = [...plan.skipped]
    const warnings = [...plan.warnings]
    const errors: string[] = []
    const fail = (warning: MigrationWarning & { label: string }): void => {
      warnings.push(warning)
      errors.push(`"${warning.label}": ${warning.message}`)
    }

    const onlyOverrideIds =
      options.botOverrides && options.botOverrides.length > 0
        ? new Set(options.botOverrides.map((entry) => entry.botId))
        : null
    const selectedBots = options.importBots
      ? onlyOverrideIds
        ? plan.bots.filter((bot) => onlyOverrideIds.has(bot.id))
        : plan.bots
      : []

    const totalItems =
      (options.importProjects ? plan.projects.length : 0) +
      (options.importSessions ? plan.sessions.length : 0) +
      selectedBots.length +
      (options.importRepoInitScripts ? plan.repoInitScripts.length : 0)

    const progressSource: MigrationSourceId | 'offline' =
      plan.sources.find((s) => s.detected)?.source ??
      plan.projects[0]?.source ??
      plan.sessions[0]?.source ??
      plan.bots[0]?.source ??
      plan.repoInitScripts[0]?.source ??
      'offline'

    let processed = 0
    let currentPhase: MigrationApplyPhase =
      options.importProjects && plan.projects.length > 0
        ? 'projects'
        : options.importSessions && plan.sessions.length > 0
          ? 'sessions'
          : selectedBots.length > 0
            ? 'bots'
            : options.importRepoInitScripts && plan.repoInitScripts.length > 0
              ? 'scripts'
              : 'cleanup'
    let lastProgressAt = 0

    const emitApplyProgress = (
      phase: MigrationApplyPhase,
      stage: 'applying' | 'done' | 'cancelled' = 'applying',
      force = false,
    ): void => {
      if (!applyId || !this.deps.onProgress) return
      const now = this.now()
      const phaseChanged = phase !== currentPhase
      currentPhase = phase
      if (
        !force &&
        !phaseChanged &&
        stage === 'applying' &&
        processed < totalItems &&
        now - lastProgressAt < APPLY_PROGRESS_INTERVAL_MS
      ) {
        return
      }
      lastProgressAt = now
      const succeeded = projectsAdded + sessionsImported + botsCreated + repoInitScriptsSaved
      const skipped = projectsSkipped + projectsRepeated + sessionsSkipped + scriptsSkipped
      const failed = projectsFailed + sessionsFailed + botsFailed + scriptsFailed
      const percent =
        stage === 'done'
          ? 100
          : totalItems > 0
            ? Math.min(99, Math.round((processed / totalItems) * 100))
            : 50
      this.deps.onProgress({
        scanId: applyId,
        source: progressSource,
        stage,
        phase,
        percent,
        processed,
        total: totalItems,
        succeeded,
        skipped,
        failed,
      })
    }

    emitApplyProgress(currentPhase, 'applying', true)

    // 1. Projects (deduplicated by real path, against Kettu's own and within the plan)
    const checkDir = this.deps.dirExists ?? dirExists
    if (options.importProjects && !cancelled) {
      if (plan.projects.length > 0) emitApplyProgress('projects', 'applying', true)
      const standingOf = await this.projectStandings()
      for (const project of plan.projects) {
        if (signal?.aborted) {
          cancelled = true
          break
        }
        const projectPath = normalizeMigrationPath(project.path, this.deps.platform)
        const standing = await standingOf(projectPath)
        if (standing !== 'new') {
          if (standing === 'existing') projectsSkipped += 1
          else projectsRepeated += 1
          processed += 1
          emitApplyProgress('projects')
          continue
        }
        if (!(await checkDir(projectPath))) {
          warnings.push({
            source: project.source,
            code: 'project_dir_missing',
            label: project.name,
            message: t('migration.folderMissing', { path: projectPath }),
            path: projectPath,
          })
          projectsFailed += 1
          processed += 1
          emitApplyProgress('projects')
          continue
        }
        try {
          await this.deps.addProject(projectPath)
          projectsAdded += 1
        } catch (error) {
          projectsFailed += 1
          fail({
            source: project.source,
            code: 'project_add_failed',
            label: project.name,
            message: errorText(error),
            path: projectPath,
          })
        }
        processed += 1
        emitApplyProgress('projects')
      }
    }

    // 2. Sessions (reuses Session Import 2.0 deduplication, Tier A/B/C & externalWorktree: true)
    if (options.importSessions && !cancelled) {
      if (plan.sessions.length > 0) emitApplyProgress('sessions', 'applying', true)
      const seenBatchKeys = new Set<string>()
      const targetOf = this.sessionTargets()
      for (const session of plan.sessions) {
        if (signal?.aborted) {
          cancelled = true
          break
        }
        const batchDedupeKey = session.dedupeKey
        const target = await targetOf(session)
        if (signal?.aborted) {
          cancelled = true
          break
        }
        if (seenBatchKeys.has(batchDedupeKey) || this.isSessionAlreadyImported(target)) {
          sessionsSkipped += 1
          processed += 1
          emitApplyProgress('sessions')
          continue
        }
        seenBatchKeys.add(batchDedupeKey)

        const label = session.title || session.dedupeKey
        const failSession = (message: string): void => {
          sessionsFailed += 1
          fail({
            source: session.source,
            code: 'session_import_failed',
            label,
            message,
            path: session.cwd,
          })
        }

        if (!target.agentId) {
          failSession(t('migration.noAgent'))
          processed += 1
          emitApplyProgress('sessions')
          continue
        }

        let turns: DiskReplicaTurn[] = (session.transcript ?? []).map((turn) => {
          const parsedTs = turn.timestamp ? Date.parse(turn.timestamp) : NaN
          return {
            role: turn.role,
            text: turn.text,
            ...(Number.isFinite(parsedTs) ? { at: parsedTs } : {}),
          }
        })

        const createdMs = session.createdAt ? Date.parse(session.createdAt) : NaN
        const updatedMs = session.updatedAt ? Date.parse(session.updatedAt) : NaN

        const sessionCwd = normalizeMigrationPath(session.cwd, this.deps.platform)
        const sessionProjectRoot = normalizeMigrationPath(session.projectRoot, this.deps.platform)
        const cwdExists = await checkDir(sessionCwd)
        const rootExists = await checkDir(sessionProjectRoot)
        // Its history is worth keeping also when its project was deleted or moved: it goes into
        // the repository around the folder, or else into No project.
        const noProject = !cwdExists && !rootExists
        const effectiveTier = importTierOf(session, target, cwdExists)

        // Only sessions with no native history come with a transcript; the others' is on disk.
        if (effectiveTier === 'replica' && turns.length === 0) {
          const nativeSessionId = session.nativeSessionId?.trim()
          const stored =
            nativeSessionId && target.knownHarness
              ? await this.deps
                  .readSessionTurns?.({
                    harnessId: target.knownHarness,
                    configDir: target.configDir,
                    nativeSessionId,
                  })
                  .catch(() => [])
              : undefined
          turns = (stored ?? []).filter((turn) => !scanMigrationTextForSecrets(turn.text))
          if (stored?.[0]?.olderOmitted && turns[0]) {
            turns = [{ ...turns[0], olderOmitted: true }, ...turns.slice(1)]
          }
          if (turns.length === 0) {
            // An empty copy would only keep a later run from bringing the real session.
            failSession(
              target.isolated
                ? t('migration.isolatedHistoryMissing', { path: target.sourceDir })
                : t('migration.historyMissing'),
            )
            processed += 1
            emitApplyProgress('sessions')
            continue
          }
        }

        if (signal?.aborted) {
          cancelled = true
          break
        }

        const importParams: TitledImportParams = {
          agentId: target.agentId,
          acpSessionId: target.importId,
          ...(noProject
            ? { projectPath: null }
            : {
                projectPath: rootExists ? sessionProjectRoot : sessionCwd,
                overrideCwd: cwdExists ? sessionCwd : sessionProjectRoot,
              }),
          ...(target.sourceHarness ? { sourceHarnessId: target.sourceHarness } : {}),
          ...(target.configDir !== null ? { configDir: target.configDir } : {}),
          tier: effectiveTier,
          ...(session.title ? { title: session.title } : {}),
          autoAddProject: options.importProjects && !noProject,
          ...(session.externalWorktree && cwdExists ? { externalWorktree: true } : {}),
          ...(effectiveTier === 'replica'
            ? {
                replica: {
                  title: session.title || null,
                  model: session.model ?? null,
                  ...(Number.isFinite(createdMs) ? { createdAt: createdMs } : {}),
                  ...(Number.isFinite(updatedMs) ? { updatedAt: updatedMs } : {}),
                  turns,
                },
              }
            : {}),
        }

        try {
          await this.deps.importSession(importParams)
          sessionsImported += 1
          if (effectiveTier === 'replica') sessionsReplicaImported += 1
          else sessionsNativeImported += 1
        } catch (error) {
          if (signal?.aborted) {
            cancelled = true
            break
          }
          // If native/resumable failed (e.g. session not listed in upstream CLI) and we have
          // transcript turns, fall back cleanly to Tier C replica so history isn't lost.
          if (effectiveTier !== 'replica' && turns.length > 0) {
            try {
              await this.deps.importSession({
                ...importParams,
                tier: 'replica',
                replica: {
                  title: session.title || null,
                  model: session.model ?? null,
                  ...(Number.isFinite(createdMs) ? { createdAt: createdMs } : {}),
                  ...(Number.isFinite(updatedMs) ? { updatedAt: updatedMs } : {}),
                  turns,
                },
              })
              sessionsImported += 1
              sessionsReplicaImported += 1
              processed += 1
              emitApplyProgress('sessions')
              continue
            } catch (fallbackError) {
              if (signal?.aborted) {
                cancelled = true
                break
              }
              failSession(errorText(fallbackError))
              processed += 1
              emitApplyProgress('sessions')
              continue
            }
          }
          failSession(errorText(error))
        }
        processed += 1
        emitApplyProgress('sessions')
      }
    }

    // 3. Bots (always standalone new Bots, zero silent project grants, paused routines)
    if (options.importBots && selectedBots.length > 0 && !cancelled) {
      emitApplyProgress('bots', 'applying', true)
      const enabledAgents = this.deps.listAgents().filter((a) => !a.disabled)
      const preferred = this.deps.defaultAgentId()
      const botAgentId =
        (preferred ? enabledAgents.find((a) => a.id === preferred)?.id : undefined) ??
        enabledAgents[0]?.id ??
        null

      if (!botAgentId) {
        for (const bot of selectedBots) {
          if (signal?.aborted) {
            cancelled = true
            break
          }
          botsFailed += 1
          fail({
            source: bot.source,
            code: 'bot_import_failed',
            label: bot.name,
            message: t('migration.noAgent'),
          })
          processed += 1
          emitApplyProgress('bots')
        }
      } else {
        const existingBots = await this.deps.listBots()
        const usedHandles = new Set(existingBots.map((b) => b.handle.toLowerCase()))
        const overridesByBotId = new Map(
          (options.botOverrides ?? []).map((entry) => [entry.botId, entry]),
        )

        for (const bot of selectedBots) {
          if (signal?.aborted) {
            cancelled = true
            break
          }
          const override = overridesByBotId.get(bot.id)
          const requestedHandle = override?.handle?.trim() || bot.handle || bot.name
          const baseHandle = slugifyBotHandle(requestedHandle)
          let handle = baseHandle
          let suffix = 2
          while (usedHandles.has(handle)) {
            const candidate = `${baseHandle.slice(0, Math.max(1, 32 - String(suffix).length - 1))}-${suffix}`
            handle = candidate
            suffix += 1
          }
          usedHandles.add(handle)

          const rawName = (override?.name ?? bot.name).trim()
          const chosenName = rawName.slice(0, 60) || handle
          const candidateAvatar = override?.avatar ?? bot.avatar
          const normalizedAvatar = candidateAvatar ? normalizeBotAvatar(candidateAvatar) : null
          const safeAvatar =
            normalizedAvatar &&
            (normalizedAvatar.kind === 'preset' || normalizedAvatar.kind === 'monogram')
              ? normalizedAvatar
              : undefined

          // Security invariant: NEVER silently inherit project access on migrated Bots.
          // Only explicit user-approved project grants from Import Bot overrides are applied.
          const explicitGrants: BotGrant[] = (override?.grants ?? []).filter(
            (g): g is Extract<BotGrant, { kind: 'project' }> => g.kind === 'project',
          )

          const originLabel =
            bot.origin === 'kettu-zip'
              ? 'Kettu export'
              : bot.origin === 'folder'
                ? 'local folder'
                : MIGRATION_SOURCE_LABELS[bot.source]
          const roleMarkdown = buildRoleWithSkills(bot)
          try {
            // Read first, so a package that is gone by now leaves no half-imported Bot.
            const workspace =
              offlinePackage && needsOfflinePackage(bot)
                ? await extractBotWorkspaceFilesFromTarget(offlinePackage.path, chosenName).catch(
                    (error: unknown) => {
                      this.deps.log?.('warn', `Could not read a Bot package: ${String(error)}`)
                      throw notFound(t('migration.packageGone'))
                    },
                  )
                : null
            const created = await this.deps.createBot({
              name: chosenName,
              handle,
              description: bot.description?.trim() || `Migrated from ${originLabel}`,
              ...(safeAvatar ? { avatar: safeAvatar } : {}),
              agentId: botAgentId,
              grants: explicitGrants,
              roleMarkdown,
            })
            botsCreated += 1
            createdBotIds.push(created.id)
            if (workspace) {
              offlinePackage?.onRestored()
              const seen = new Set(
                skippedItems.map((item) =>
                  item.path && item.label.includes('/space/')
                    ? `${item.category}\0space\0${item.path}`
                    : `${item.category}\0${item.label}\0${item.path ?? ''}`,
                ),
              )
              const fresh = workspace.skipped.filter((item) => {
                const key =
                  item.path && item.label.includes('/space/')
                    ? `${item.category}\0space\0${item.path}`
                    : `${item.category}\0${item.label}\0${item.path ?? ''}`
                if (seen.has(key)) return false
                seen.add(key)
                return true
              })
              append(skippedItems, fresh)
            }

            if (workspace && workspace.files.length > 0) {
              try {
                await this.deps.writeBotWorkspaceFiles?.(created.id, workspace.files)
              } catch (spaceError) {
                warnings.push({
                  source: bot.source,
                  code: 'bot_workspace_partial',
                  label: chosenName,
                  message: t('migration.workspaceNotRestored', { reason: errorText(spaceError) }),
                })
              }
            }

            // Import clean Bot memories (defense-in-depth secret scan per whole file). All entries
            // are prepared first, so that a full memory can say what it leaves out.
            const freeTitle = titleGiver()
            const entries: { filename: string; draft: MemoryDraft }[] = []
            for (const mem of bot.memories) {
              const secret = scanMigrationTextForSecrets(mem.content)
              if (secret) {
                skippedItems.push({
                  source: bot.source,
                  category: 'secret-memory',
                  label: `${bot.name}/${mem.filename}`,
                  reason: `Skipped memory containing suspected secret (${secret})`,
                  path: mem.filename,
                })
                continue
              }
              if (!mem.content.trim()) continue
              for (const draft of memoryDraftsFromFile(mem, freeTitle)) {
                entries.push({ filename: mem.filename, draft })
              }
            }
            // Written in order, so that a full memory keeps the first ones, and each dated before
            // the last, so that they are listed in that order.
            const writtenAt = this.now()
            for (const [index, { filename, draft }] of entries.entries()) {
              try {
                await this.deps.saveBotMemory(
                  { layer: 'bot', botId: created.id },
                  null,
                  draft,
                  { agentId: botAgentId, sessionId: null },
                  writtenAt - index,
                )
                botMemoriesImported += 1
              } catch (memError) {
                const full = memError instanceof MemoryError && memError.code === 'full'
                const left = { count: entries.length - index, title: draft.title }
                warnings.push({
                  source: bot.source,
                  code: full ? 'bot_memory_full' : 'bot_memory_skipped',
                  label: `${bot.name}/${filename}`,
                  message: full
                    ? t('migration.memoryFull', left)
                    : `${draft.title}: ${errorText(memError)}`,
                })
                if (full) break
              }
            }

            // Create migrated Bot routines strictly PAUSED (`enabled: false`).
            for (const routine of bot.routines) {
              if (!isFiveFieldCron(routine.schedule)) {
                warnings.push({
                  source: bot.source,
                  code: 'routine_schedule_unsupported',
                  label: `${bot.name}/${routine.name}`,
                  message: t('migration.scheduleUnsupported', { schedule: routine.schedule }),
                })
                continue
              }
              try {
                await this.deps.createRoutine({
                  name: routine.name,
                  prompt: routine.prompt?.trim() || routine.name,
                  agentId: botAgentId,
                  projectPath: null,
                  botId: created.id,
                  inheritBotAgent: true,
                  options: [],
                  trigger: {
                    kind: 'schedule',
                    schedule: { kind: 'cron', expression: routine.schedule.trim() },
                  },
                  scope: { level: 'read', web: false },
                  timeLimitMinutes: 30,
                  keptRunSessions: 25,
                  enabled: false,
                })
                botRoutinesCreatedPaused += 1
              } catch (routineError) {
                warnings.push({
                  source: bot.source,
                  code: 'routine_import_failed',
                  label: `${bot.name}/${routine.name}`,
                  message: errorText(routineError),
                })
              }
            }
          } catch (botError) {
            botsFailed += 1
            fail({
              source: bot.source,
              code: 'bot_import_failed',
              label: bot.name,
              message: errorText(botError),
            })
          }
          processed += 1
          emitApplyProgress('bots')
        }
      }
    }

    // 4. Repo init scripts — strictly opt-in; ONLY saves config, NEVER executes any command!
    if (options.importRepoInitScripts && plan.repoInitScripts.length > 0 && !cancelled) {
      emitApplyProgress('scripts', 'applying', true)
      const projectsByKey = new Map<string, Project>()
      for (const existing of this.deps.listProjects()) {
        projectsByKey.set(pathKey(existing.path, this.deps.platform), existing)
        projectsByKey.set(pathKey(await canonicalPath(existing.path), this.deps.platform), existing)
      }
      for (const script of plan.repoInitScripts) {
        if (signal?.aborted) {
          cancelled = true
          break
        }
        const scriptProjectPath = normalizeMigrationPath(script.projectPath, this.deps.platform)
        const rawKey = pathKey(scriptProjectPath, this.deps.platform)
        const realKey = pathKey(await canonicalPath(scriptProjectPath), this.deps.platform)
        const project = projectsByKey.get(rawKey) ?? projectsByKey.get(realKey)
        if (!project) {
          warnings.push({
            source: script.source,
            code: 'init_script_project_unregistered',
            label: script.filename,
            message: t('migration.scriptProjectMissing', { path: script.projectPath }),
            path: script.filePath,
          })
          scriptsFailed += 1
          processed += 1
          emitApplyProgress('scripts')
          continue
        }
        const command = script.preview.trim()
        if (!command) {
          scriptsSkipped += 1
          processed += 1
          emitApplyProgress('scripts')
          continue
        }
        const existingScripts = project.scripts ?? []
        const scriptName = `Init (${script.filename})`.slice(0, 80)
        if (
          existingScripts.some(
            (existing) => existing.name === scriptName && existing.command === command,
          )
        ) {
          scriptsSkipped += 1
          processed += 1
          emitApplyProgress('scripts')
          continue
        }
        const candidate: ProjectScript = {
          id: createProjectScriptId(),
          name: scriptName,
          command,
          icon: 'wrench',
        }
        const check = validateProjectScript(candidate)
        if (!check.ok) {
          warnings.push({
            source: script.source,
            code: 'init_script_invalid',
            label: script.filename,
            message: t('migration.scriptInvalid', { reason: check.reason }),
            path: script.filePath,
          })
          scriptsFailed += 1
          processed += 1
          emitApplyProgress('scripts')
          continue
        }
        try {
          const updated = await this.deps.updateProjectScripts(project.path, [
            ...existingScripts,
            check.script,
          ])
          projectsByKey.set(rawKey, updated)
          projectsByKey.set(realKey, updated)
          repoInitScriptsSaved += 1
        } catch (scriptError) {
          scriptsFailed += 1
          warnings.push({
            source: script.source,
            code: 'init_script_save_failed',
            label: script.filename,
            message: errorText(scriptError),
            path: script.filePath,
          })
        }
        processed += 1
        emitApplyProgress('scripts')
      }
    }

    // 5. Automatic cache cleanup after finishing migration (kept on cancel so retry is instant).
    let cacheCleared = false
    if (!cancelled && options.clearCacheAfter !== false) {
      emitApplyProgress('cleanup', 'applying', true)
      cacheCleared = await this.deps.runner.clearCache().catch(() => false)
    }

    emitApplyProgress(cancelled ? currentPhase : 'cleanup', cancelled ? 'cancelled' : 'done', true)

    this.deps.log?.(
      'info',
      `External migration ${cancelled ? 'cancelled' : 'applied'}: +${projectsAdded} projects, +${sessionsImported} sessions, +${botsCreated} bots, +${repoInitScriptsSaved} init scripts, cacheCleared=${String(cacheCleared)}`,
    )

    return {
      projectsAdded,
      projectsSkipped,
      projectsRepeated,
      projectsFailed,
      sessionsImported,
      sessionsNativeImported,
      sessionsReplicaImported,
      sessionsSkipped,
      sessionsFailed,
      botsCreated,
      botMemoriesImported,
      botRoutinesCreatedPaused,
      repoInitScriptsSaved,
      skippedItems,
      warnings,
      cacheCleared,
      errors,
      ...(createdBotIds.length > 0 ? { createdBotIds } : {}),
      ...(cancelled ? { cancelled: true } : {}),
    }
  }
}
