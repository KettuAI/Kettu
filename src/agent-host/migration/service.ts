// Agent-host orchestration service for external tool migration (#3451).
// Coordinates fast directory detection, on-demand verified migrator execution, offline bundle
// inspection, preview deduplication, and idempotent writes into Projects, Sessions, Bots,
// Memory, Routines, and ProjectScripts — without ever mutating external tool directories or
// executing repo init scripts.

import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { isHarnessId, type AgentId, type HarnessId } from '@shared/agents'
import {
  normalizeBotAvatar,
  slugifyBotHandle,
  type BotDraft,
  type BotGrant,
  type BotMoveFile,
  type BotView,
} from '@shared/bots'
import type { MemoryDraft, MemoryScope, MemorySource } from '@shared/memory'
import {
  MIGRATION_SOURCE_LABELS,
  validateMigrationPlanV1,
  type MigrationApplyParams,
  type MigrationApplyResult,
  type MigrationCacheStatus,
  type MigrationDetectResult,
  type MigrationInspectOfflineParams,
  type MigrationPlanPreview,
  type MigrationPlanV1,
  type MigrationPreviewSummary,
  type MigrationProgressEvent,
  type MigrationScanParams,
  type MigratedBot,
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
import {
  canonicalConfigDirKey,
  type ImportReplicaTurn,
  type SessionImportParams,
  type SessionImportTier,
} from '@shared/session-import'
import type { Project, SessionSummary } from '@shared/agent-host'
import { pathKey } from '../paths'
import { detectExternalWorkbenches } from './detect'
import { MigratorRunner } from './migrator-runner'
import { extractBotWorkspaceFilesFromTarget, inspectOfflineMigrationTarget } from './offline-import'
import { sanitizeMigrationPlanSecrets, scanMigrationTextForSecrets } from './secret-scan'

export interface MigrationServiceAgentInfo {
  id: AgentId
  harnessId: HarnessId
  disabled: boolean
  configDir: string | null
}

export interface MigrationServiceDeps {
  platform: Platform
  homeDir: string
  env: () => NodeJS.ProcessEnv
  runner: MigratorRunner
  listProjects: () => Project[]
  addProject: (folderPath: string) => Promise<Project>
  updateProjectScripts: (projectPath: string, scripts: ProjectScript[]) => Promise<Project>
  listAgents: () => MigrationServiceAgentInfo[]
  defaultAgentId: () => AgentId | null
  findImportedSession: (lookup: {
    harnessId: HarnessId
    agentId: AgentId | null
    canonicalConfigDir: string
    nativeSessionId: string
    remoteSessionId?: string | null
  }) => { sessionId: string; projectPath: string } | null
  importSession: (params: SessionImportParams) => Promise<SessionSummary>
  listBots: () => Promise<BotView[]>
  createBot: (draft: BotDraft) => Promise<BotView>
  writeBotWorkspaceFiles?: (botId: string, files: readonly BotMoveFile[]) => Promise<void>
  saveBotMemory: (
    scope: MemoryScope,
    id: string | null,
    draft: MemoryDraft,
    by: MemorySource,
  ) => Promise<unknown>
  createRoutine: (draft: RoutineDraft) => Promise<RoutineView>
  onProgress?: (event: MigrationProgressEvent) => void
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

async function dirExists(folderPath: string): Promise<boolean> {
  try {
    return (await stat(folderPath)).isDirectory()
  } catch {
    return false
  }
}

async function canonicalPath(folderPath: string): Promise<string> {
  try {
    return await realpath(folderPath)
  } catch {
    return folderPath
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

function memoryDraftFromFile(filename: string, content: string): MemoryDraft {
  const base = path.basename(filename, path.extname(filename)) || 'Memory'
  const headingMatch = /^#\s+(.+)$/m.exec(content)
  const title = (headingMatch?.[1]?.trim() || base).slice(0, 120)
  const firstLine =
    content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith('#')) ?? `Imported from ${filename}`
  return {
    title,
    description: firstLine.slice(0, 200),
    body: content.trim().slice(0, 8_000),
  }
}

export class MigrationService {
  constructor(private readonly deps: MigrationServiceDeps) {}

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
    return { sources, cache }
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

  dispose(): void {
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

    const summary = await this.buildSummary(result.plan)
    return {
      plan: result.plan,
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
      const summary = await this.buildSummary(inspected.plan)
      this.deps.onProgress?.({
        scanId: params.scanId,
        source: 'offline',
        stage: 'done',
        percent: 100,
      })
      return {
        plan: inspected.plan,
        migrator: null,
        sourceKind: 'offline',
        sourceLabel: inspected.sourceLabel,
        summary,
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

  private resolveTargetAgentForSession(session: MigratedSession): {
    agentId: AgentId | null
    sourceHarness: HarnessId | null
    forceReplica: boolean
  } {
    const agents = this.deps.listAgents().filter((a) => !a.disabled)
    const sourceHarness = resolveHarnessId(session.harnessId)
    if (sourceHarness) {
      const targetConfigKey = canonicalConfigDirKey(session.canonicalConfigDir, this.deps.platform)
      const matching = agents.filter((a) => a.harnessId === sourceHarness)
      if (matching.length > 0) {
        const exact =
          matching.find(
            (a) => canonicalConfigDirKey(a.configDir, this.deps.platform) === targetConfigKey,
          ) ?? matching[0]!
        return {
          agentId: exact.id,
          sourceHarness,
          forceReplica: !session.nativeSessionId,
        }
      }
    }
    const preferredDefault = this.deps.defaultAgentId()
    const fallback =
      (preferredDefault ? agents.find((a) => a.id === preferredDefault) : undefined) ??
      agents[0] ??
      null
    return {
      agentId: fallback?.id ?? null,
      sourceHarness: sourceHarness ?? (fallback ? fallback.harnessId : null),
      forceReplica: true,
    }
  }

  private isSessionAlreadyImported(session: MigratedSession): boolean {
    const sourceHarness = resolveHarnessId(session.harnessId)
    if (!sourceHarness) return false
    const nativeId = session.nativeSessionId?.trim() || session.dedupeKey
    const dirKey = canonicalConfigDirKey(session.canonicalConfigDir, this.deps.platform)
    const owner = this.deps
      .listAgents()
      .find(
        (a) =>
          a.harnessId === sourceHarness &&
          dirKey !== '' &&
          canonicalConfigDirKey(a.configDir, this.deps.platform) === dirKey,
      )
    const found = this.deps.findImportedSession({
      harnessId: sourceHarness,
      agentId: owner?.id ?? null,
      canonicalConfigDir: session.canonicalConfigDir ?? '',
      nativeSessionId: nativeId,
    })
    return found !== null
  }

  /** Computes deduplicated review summary counts against current Kettu projects and sessions. */
  async buildSummary(plan: MigrationPlanV1): Promise<MigrationPreviewSummary> {
    // Deduplicate against existing Kettu projects (comparing both raw & realpath keys).
    const existingProjectKeys = new Set<string>()
    for (const p of this.deps.listProjects()) {
      existingProjectKeys.add(pathKey(p.path, this.deps.platform))
      existingProjectKeys.add(pathKey(await canonicalPath(p.path), this.deps.platform))
    }

    let projectsAlreadyAdded = 0
    const worktreeSet = new Set<string>()
    for (const project of plan.projects) {
      const rawKey = pathKey(project.path, this.deps.platform)
      const realKey = pathKey(await canonicalPath(project.path), this.deps.platform)
      if (existingProjectKeys.has(rawKey) || existingProjectKeys.has(realKey)) {
        projectsAlreadyAdded += 1
      }
      for (const wt of project.worktreePaths) {
        worktreeSet.add(pathKey(wt, this.deps.platform))
      }
    }
    for (const session of plan.sessions) {
      if (session.externalWorktree) {
        worktreeSet.add(pathKey(session.cwd, this.deps.platform))
      }
    }

    let sessionsAlreadyImported = 0
    let sessionsNativeCount = 0
    let sessionsReplicaCount = 0
    for (const session of plan.sessions) {
      if (this.isSessionAlreadyImported(session)) {
        sessionsAlreadyImported += 1
        continue
      }
      const target = this.resolveTargetAgentForSession(session)
      const effectiveTier = target.forceReplica ? 'replica' : mapTier(session.tier)
      if (effectiveTier === 'replica') sessionsReplicaCount += 1
      else sessionsNativeCount += 1
    }

    const botMemoriesCount = plan.bots.reduce((sum, bot) => sum + bot.memories.length, 0)
    const botSkillRefsCount = plan.bots.reduce((sum, bot) => sum + bot.skillRefs.length, 0)
    const botPausedRoutinesCount = plan.bots.reduce((sum, bot) => sum + bot.routines.length, 0)

    return {
      projectsTotal: plan.projects.length,
      projectsNew: Math.max(0, plan.projects.length - projectsAlreadyAdded),
      projectsAlreadyAdded,
      projectNames: plan.projects.map((p) => p.name),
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
    const options = params.options

    let projectsAdded = 0
    let projectsSkipped = 0
    let sessionsImported = 0
    let sessionsNativeImported = 0
    let sessionsReplicaImported = 0
    let sessionsSkipped = 0
    let sessionsFailed = 0
    let botsCreated = 0
    let botMemoriesImported = 0
    let botRoutinesCreatedPaused = 0
    let repoInitScriptsSaved = 0
    const createdBotIds: string[] = []
    const skippedItems: SkippedItem[] = [...plan.skipped]
    const warnings = [...plan.warnings]
    const errors: string[] = []

    // 1. Projects (deduplicated against existing Kettu projects, honoring symlink realpaths)
    const registeredKeys = new Set<string>()
    for (const existing of this.deps.listProjects()) {
      registeredKeys.add(pathKey(existing.path, this.deps.platform))
      registeredKeys.add(pathKey(await canonicalPath(existing.path), this.deps.platform))
    }
    if (options.importProjects) {
      for (const project of plan.projects) {
        const rawKey = pathKey(project.path, this.deps.platform)
        const realKey = pathKey(await canonicalPath(project.path), this.deps.platform)
        if (registeredKeys.has(rawKey) || registeredKeys.has(realKey)) {
          projectsSkipped += 1
          continue
        }
        if (!(await dirExists(project.path))) {
          warnings.push({
            source: project.source,
            code: 'project_dir_missing',
            message: `Skipped missing project directory: ${project.path}`,
            path: project.path,
          })
          projectsSkipped += 1
          continue
        }
        try {
          const added = await this.deps.addProject(project.path)
          registeredKeys.add(pathKey(added.path, this.deps.platform))
          registeredKeys.add(rawKey)
          registeredKeys.add(realKey)
          projectsAdded += 1
        } catch (error) {
          errors.push(
            `Project "${project.name}": ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }

    // 2. Sessions (reuses Session Import 2.0 deduplication, Tier A/B/C & externalWorktree: true)
    if (options.importSessions) {
      const seenBatchKeys = new Set<string>()
      for (const session of plan.sessions) {
        const batchDedupeKey = session.dedupeKey
        if (seenBatchKeys.has(batchDedupeKey) || this.isSessionAlreadyImported(session)) {
          sessionsSkipped += 1
          continue
        }
        seenBatchKeys.add(batchDedupeKey)

        const target = this.resolveTargetAgentForSession(session)
        if (!target.agentId) {
          sessionsFailed += 1
          errors.push(
            `Session "${session.title || session.dedupeKey}": no enabled Kettu agent available`,
          )
          continue
        }

        const effectiveTier: SessionImportTier = target.forceReplica
          ? 'replica'
          : mapTier(session.tier)

        const turns: ImportReplicaTurn[] = (session.transcript ?? []).map((turn) => {
          const parsedTs = turn.timestamp ? Date.parse(turn.timestamp) : NaN
          return {
            role: turn.role,
            text: turn.text,
            ...(Number.isFinite(parsedTs) ? { at: parsedTs } : {}),
          }
        })

        const createdMs = session.createdAt ? Date.parse(session.createdAt) : NaN
        const updatedMs = session.updatedAt ? Date.parse(session.updatedAt) : NaN

        const cwdExists = await dirExists(session.cwd)
        const rootExists = await dirExists(session.projectRoot)
        if (!cwdExists && !rootExists) {
          warnings.push({
            source: session.source,
            code: 'session_cwd_missing',
            message: `Skipped session "${session.title || session.dedupeKey}" because directory is missing: ${session.cwd}`,
            path: session.cwd,
          })
          sessionsFailed += 1
          continue
        }

        const importParams: SessionImportParams = {
          agentId: target.agentId,
          acpSessionId: session.nativeSessionId?.trim() || session.dedupeKey,
          projectPath: rootExists ? session.projectRoot : session.cwd,
          overrideCwd: cwdExists ? session.cwd : session.projectRoot,
          ...(target.sourceHarness ? { sourceHarnessId: target.sourceHarness } : {}),
          ...(session.canonicalConfigDir ? { configDir: session.canonicalConfigDir } : {}),
          tier: effectiveTier,
          autoAddProject: options.importProjects,
          ...(session.externalWorktree ? { externalWorktree: true } : {}),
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
              continue
            } catch (fallbackError) {
              errors.push(
                `Session "${session.title || session.dedupeKey}": ${
                  fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
                }`,
              )
              sessionsFailed += 1
              continue
            }
          }
          errors.push(
            `Session "${session.title || session.dedupeKey}": ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
          sessionsFailed += 1
        }
      }
    }

    // 3. Bots (always standalone new Bots, zero silent project grants, paused routines)
    if (options.importBots && plan.bots.length > 0) {
      const enabledAgents = this.deps.listAgents().filter((a) => !a.disabled)
      const preferred = this.deps.defaultAgentId()
      const botAgentId =
        (preferred ? enabledAgents.find((a) => a.id === preferred)?.id : undefined) ??
        enabledAgents[0]?.id ??
        null

      if (!botAgentId) {
        errors.push('Skipped Bot import: no enabled Kettu agent is available')
      } else {
        const existingBots = await this.deps.listBots()
        const usedHandles = new Set(existingBots.map((b) => b.handle.toLowerCase()))
        const overridesByBotId = new Map(
          (options.botOverrides ?? []).map((entry) => [entry.botId, entry]),
        )
        const onlyOverrideIds =
          options.botOverrides && options.botOverrides.length > 0
            ? new Set(options.botOverrides.map((entry) => entry.botId))
            : null

        for (const bot of plan.bots) {
          if (onlyOverrideIds && !onlyOverrideIds.has(bot.id)) continue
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

            // Restore safe non-credential `space/` files for offline Bot `.zip` or folder imports.
            if (
              this.deps.writeBotWorkspaceFiles &&
              (bot.origin === 'kettu-zip' || bot.origin === 'folder') &&
              (bot.workspaceFileCount ?? 0) > 0
            ) {
              try {
                const extracted = await extractBotWorkspaceFilesFromTarget(
                  bot.sourcePath,
                  chosenName,
                )
                for (const s of extracted.skipped) skippedItems.push(s)
                if (extracted.files.length > 0) {
                  await this.deps.writeBotWorkspaceFiles(created.id, extracted.files)
                }
              } catch (spaceError) {
                warnings.push({
                  source: bot.source,
                  code: 'bot_workspace_partial',
                  message: `Could not restore workspace files for ${chosenName}: ${
                    spaceError instanceof Error ? spaceError.message : String(spaceError)
                  }`,
                })
              }
            }

            // Import clean Bot memories (defense-in-depth secret scan per entry).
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
              try {
                await this.deps.saveBotMemory(
                  { layer: 'bot', botId: created.id },
                  null,
                  memoryDraftFromFile(mem.filename, mem.content),
                  { agentId: botAgentId, sessionId: null },
                )
                botMemoriesImported += 1
              } catch (memError) {
                warnings.push({
                  source: bot.source,
                  code: 'bot_memory_skipped',
                  message: `Could not import memory ${mem.filename} for ${bot.name}: ${
                    memError instanceof Error ? memError.message : String(memError)
                  }`,
                })
              }
            }

            // Create migrated Bot routines strictly PAUSED (`enabled: false`).
            for (const routine of bot.routines) {
              if (!isFiveFieldCron(routine.schedule)) {
                warnings.push({
                  source: bot.source,
                  code: 'routine_schedule_unsupported',
                  message: `Skipped routine "${routine.name}" with unsupported cron expression: ${routine.schedule}`,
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
                  message: `Could not import routine "${routine.name}": ${
                    routineError instanceof Error ? routineError.message : String(routineError)
                  }`,
                })
              }
            }
          } catch (botError) {
            errors.push(
              `Bot "${bot.name}": ${botError instanceof Error ? botError.message : String(botError)}`,
            )
          }
        }
      }
    }

    // 4. Repo init scripts — strictly opt-in; ONLY saves config, NEVER executes any command!
    if (options.importRepoInitScripts && plan.repoInitScripts.length > 0) {
      const projectsByKey = new Map<string, Project>()
      for (const existing of this.deps.listProjects()) {
        projectsByKey.set(pathKey(existing.path, this.deps.platform), existing)
        projectsByKey.set(pathKey(await canonicalPath(existing.path), this.deps.platform), existing)
      }
      for (const script of plan.repoInitScripts) {
        const rawKey = pathKey(script.projectPath, this.deps.platform)
        const realKey = pathKey(await canonicalPath(script.projectPath), this.deps.platform)
        const project = projectsByKey.get(rawKey) ?? projectsByKey.get(realKey)
        if (!project) {
          warnings.push({
            source: script.source,
            code: 'init_script_project_unregistered',
            message: `Skipped init script "${script.filename}" because project is not added in Kettu`,
            path: script.filePath,
          })
          continue
        }
        const command = script.preview.trim()
        if (!command) continue
        const existingScripts = project.scripts ?? []
        const scriptName = `Init (${script.filename})`.slice(0, 80)
        if (
          existingScripts.some(
            (existing) => existing.name === scriptName && existing.command === command,
          )
        ) {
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
            message: `Skipped init script "${script.filename}": ${check.reason}`,
            path: script.filePath,
          })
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
          warnings.push({
            source: script.source,
            code: 'init_script_save_failed',
            message: `Could not save init script "${script.filename}": ${
              scriptError instanceof Error ? scriptError.message : String(scriptError)
            }`,
            path: script.filePath,
          })
        }
      }
    }

    // 5. Automatic cache cleanup after finishing migration (unless explicitly opted out).
    let cacheCleared = false
    if (options.clearCacheAfter !== false) {
      cacheCleared = await this.deps.runner.clearCache().catch(() => false)
    }

    this.deps.log?.(
      'info',
      `External migration applied: +${projectsAdded} projects, +${sessionsImported} sessions, +${botsCreated} bots, +${repoInitScriptsSaved} init scripts, cacheCleared=${String(cacheCleared)}`,
    )

    return {
      projectsAdded,
      projectsSkipped,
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
    }
  }
}
