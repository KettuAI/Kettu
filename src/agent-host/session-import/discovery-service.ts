// Dual-channel Session Import 2.0 discovery & ephemeral preview engine:
// - Primary channel: bounded parallel read-only disk scanning across 18 harnesses and all
//   registered + auto-discovered isolated config directories (zero agent process spawns).
// - Supplementary channel: protocol `listSessions` for remote/ACP harnesses without local disk
//   stores, or already-running agents, merged and deduplicated by canonical
//   `(harnessId, canonicalConfigDir, nativeSessionId)`.
// - Strictly read-only external Git worktree attribution and strictly ephemeral on-demand preview
//   (preview text is never persisted to disk/SQLite or written to logs).

import { stat } from 'node:fs/promises'
import path from 'node:path'
import { harnessOf, type AgentId, type HarnessId } from '@shared/agents'
import { writeLog } from '@shared/log/process-log'
import type { Platform } from '@shared/platform'
import {
  DEFAULT_DISCOVER_LIMIT,
  MAX_DISCOVER_LIMIT,
  parseResumeQuery,
  sessionImportDedupeKey,
  type DiscoveredImportProject,
  type DiscoveredImportSession,
  type DiscoverImportableParams,
  type DiscoverImportableResult,
  type DiscoveryWarning,
  type ImportableTitle,
  type PreviewImportableParams,
  type SessionImportPreview,
  type SessionImportTier,
  type UnregisteredConfigDir,
} from '@shared/session-import'
import type { HostSettings } from '@shared/settings'
import type { AgentConnection, AgentInit, ListedSession } from '../connection'
import { withHiddenSession } from '../agent-manager/hidden-activity'
import type { Env } from '../find-command'
import { limiter, mapLimit } from '../map-limit'
import { claudeEntrypoint } from '../claude/entrypoint'
import { HostError } from '../errors'
import { findHolder, readLastRequest } from '../outside-sessions'
import { normalizeLocalPath, pathKey, samePath } from '../paths'
import { currentSessionImportBatch, type DiscoveryTargetSnapshot } from './batch-cache'
import { toIsoTimestamp } from './bounded-io'
import {
  canonicalizeConfigDir,
  discoverConfigTargetsForHarness,
  DISK_DISCOVERY_HARNESSES,
  primaryConfigDirFor,
  suggestAgentNameForConfigDir,
  supportsDiskDiscovery,
  type DiscoveredConfigTarget,
} from './config-dirs'
import type { DiskReplicaTurn, DiskSessionRecord } from './reader-types'
import { diskReaderFor } from './readers-registry'
import {
  attributeDirectory,
  createWorktreeAttributor,
  type WorktreeAttribution,
} from './worktree-attribution'

const TARGET_SCAN_CONCURRENCY = 4
const CACHE_LIMIT = 4_000
const PROTOCOL_MAX_PAGES = 10
const TITLE_READ_CONCURRENCY = 4

export interface DiscoveryAgentInfo {
  id: AgentId
  harnessId: HarnessId
  disabled: boolean
  configDir: string | null
  protocolListSessions: boolean
  protocolListAllSessions: boolean
  protocolLoadSession: boolean
  protocolResumeSession: boolean
}

export interface DiscoveryRuntime {
  init: AgentInit
  connection: AgentConnection
  beginHiddenSession?(): () => void
}

export interface ImportedLookupMatch {
  sessionId: string
  projectPath: string
}

/** Where an external session comes from: with its native id, what tells two sessions apart. */
export interface ImportSource {
  configDir: string | null
  /** Canonical key of `configDir`; empty for a harness that has no config directory. */
  canonicalConfigDir: string
  /** The registered agent whose own directory this is, or null for an unregistered one. */
  agentId: AgentId | null
}

export interface DiscoveryServiceDeps {
  platform: Platform
  home: string
  env(): Promise<Env>
  settings(): Pick<HostSettings, 'agents' | 'addedAgents'>
  now?: () => number
  ownPids?: () => ReadonlySet<number>
  /** Lists all known registered Kettu Agents (default + added). */
  listAgents(): DiscoveryAgentInfo[]
  /** Returns an already-running runtime without spawning a cold process. */
  runningRuntime(agentId: AgentId): DiscoveryRuntime | null
  /** Ensures a runtime is started (used only for protocol-only harnesses without local disk stores). */
  ensureRuntime?(agentId: AgentId): Promise<DiscoveryRuntime>
  /** Checks whether a folder is currently registered in Kettu Projects. */
  isProjectRegistered(folderPath: string): boolean
  /** Checks whether a session is already imported into Kettu (native, resumable, or replica). */
  findImported(lookup: {
    harnessId: HarnessId
    agentId: AgentId | null
    canonicalConfigDir: string
    nativeSessionId: string
    remoteSessionId?: string | null
  }): ImportedLookupMatch | null
}

/** Internal host-only cache entry (holds lightweight metadata + sourceFile hint, never conversation bodies). */
export interface CachedDiscoveryEntry {
  session: DiscoveredImportSession
  sourceFile?: string
  /** Key of the conversation the session is a version of. */
  versionGroup?: string
}

function chooseTier(
  record: DiskSessionRecord,
  agent: DiscoveryAgentInfo | null,
  unregistered: boolean,
  cwdExists: boolean,
): { tier: SessionImportTier; historyInOriginalTool: boolean } {
  if (unregistered) {
    return { tier: 'replica', historyInOriginalTool: false }
  }
  if (!cwdExists && record.cwd !== null) {
    return { tier: 'replica', historyInOriginalTool: false }
  }
  if (record.preferredTier === 'resumable') {
    return {
      tier: 'resumable',
      historyInOriginalTool: record.historyInOriginalTool ?? true,
    }
  }
  if (record.preferredTier === 'replica') {
    return { tier: 'replica', historyInOriginalTool: false }
  }
  if (agent && !agent.protocolLoadSession && agent.protocolResumeSession) {
    return {
      tier: 'resumable',
      historyInOriginalTool: record.historyInOriginalTool ?? true,
    }
  }
  return { tier: 'native', historyInOriginalTool: false }
}

function matchesQuery(
  session: DiscoveredImportSession,
  rawQuery: string,
  parsedResume: ReturnType<typeof parseResumeQuery>,
): boolean {
  if (parsedResume) {
    if (parsedResume.harnessHint && session.harnessId !== parsedResume.harnessHint) {
      return false
    }
    const target = parsedResume.sessionId.toLowerCase()
    return (
      session.acpSessionId.toLowerCase().includes(target) ||
      (session.remoteSessionId?.toLowerCase().includes(target) ?? false)
    )
  }
  const words = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const haystack = [
    session.title ?? '',
    session.firstPrompt ?? '',
    session.cwd ?? '',
    session.attributedProjectPath ?? '',
    session.worktreePath ?? '',
    session.worktreeBranch ?? '',
    session.acpSessionId,
    session.remoteSessionId ?? '',
    session.model ?? '',
    session.harnessId,
  ]
    .join('\n')
    .toLowerCase()
  return words.every((word) => haystack.includes(word))
}

function sortSessionsNewestFirst(a: DiscoveredImportSession, b: DiscoveredImportSession): number {
  const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0
  const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0
  if (tb !== ta) return tb - ta
  return a.acpSessionId.localeCompare(b.acpSessionId)
}

/** Marks the versions of each conversation, before any filter can leave out the newest one. */
function markVersions(entries: Iterable<CachedDiscoveryEntry>): void {
  const groups = new Map<string, DiscoveredImportSession[]>()
  for (const { session, versionGroup } of entries) {
    if (versionGroup === undefined) continue
    const group = groups.get(versionGroup)
    if (group) group.push(session)
    else groups.set(versionGroup, [session])
  }
  for (const [versionGroup, sessions] of groups) {
    if (sessions.length < 2) continue
    sessions.sort(sortSessionsNewestFirst).forEach((session, index) => {
      session.versionGroup = versionGroup
      if (index > 0) session.earlierVersion = true
    })
  }
}

export class SessionImportDiscoveryService {
  /** Bounded host-side metadata cache keyed by canonical dedupeKey (never persisted, never holds bodies). */
  private readonly cache = new Map<string, CachedDiscoveryEntry>()
  /** Bounded set of internal/subagent dedupeKeys seen on disk, excluded from native hot-resume. */
  private readonly knownInternal = new Set<string>()
  private readonly now: () => number
  /** Titles read after a listing, by dedupeKey, so that later listings have them at once. */
  private readonly titles = new Map<string, ImportableTitle>()
  /** Shared by all callers, since the files are on the same disk. */
  private readonly titleReads = limiter(TITLE_READ_CONCURRENCY)

  constructor(private readonly deps: DiscoveryServiceDeps) {
    this.now = deps.now ?? Date.now
  }

  /** Looks up cached lightweight metadata by canonical dedupe key, or by `(agentId|harnessId, sessionId)`. */
  getCached(lookup: {
    harnessId: HarnessId
    canonicalConfigDir?: string | null
    nativeSessionId: string
  }): CachedDiscoveryEntry | null {
    if (lookup.canonicalConfigDir !== undefined) {
      const key = sessionImportDedupeKey(
        lookup.harnessId,
        lookup.canonicalConfigDir,
        lookup.nativeSessionId,
        this.deps.platform,
      )
      const direct = this.cache.get(key)
      if (direct) return direct
    }
    for (const entry of this.cache.values()) {
      if (entry.session.harnessId !== lookup.harnessId) continue
      if (
        entry.session.acpSessionId === lookup.nativeSessionId ||
        entry.session.remoteSessionId === lookup.nativeSessionId
      ) {
        if (
          lookup.canonicalConfigDir &&
          entry.session.canonicalConfigDir !== lookup.canonicalConfigDir
        ) {
          continue
        }
        return entry
      }
    }
    return null
  }

  private rememberInternalIds(
    harnessId: HarnessId,
    canonicalConfigDir: string,
    userSessions: readonly DiskSessionRecord[],
    internalSessionIds?: readonly string[],
  ): void {
    for (const raw of userSessions) {
      const key = sessionImportDedupeKey(
        harnessId,
        canonicalConfigDir,
        raw.nativeSessionId,
        this.deps.platform,
      )
      this.knownInternal.delete(key)
    }
    if (!internalSessionIds?.length) return
    const limit = CACHE_LIMIT * 2
    for (const id of internalSessionIds) {
      const key = sessionImportDedupeKey(harnessId, canonicalConfigDir, id, this.deps.platform)
      this.knownInternal.delete(key)
      this.knownInternal.add(key)
      if (this.knownInternal.size > limit) {
        const oldest = this.knownInternal.values().next().value
        if (oldest !== undefined) this.knownInternal.delete(oldest)
      }
    }
  }

  /** True when the last disk scan confirmed this session is an internal/subagent rollout. */
  isKnownInternal(input: {
    harnessId: HarnessId
    canonicalConfigDir: string
    nativeSessionId: string
  }): boolean {
    const batch = currentSessionImportBatch()
    if (batch) {
      const scanKey = `${input.harnessId}\0${input.canonicalConfigDir}`
      const snapshot = batch.resolvedDiskScans.get(scanKey)
      if (snapshot?.internalIds.has(input.nativeSessionId)) return true
    }
    const key = sessionImportDedupeKey(
      input.harnessId,
      input.canonicalConfigDir,
      input.nativeSessionId,
      this.deps.platform,
    )
    return this.knownInternal.has(key)
  }

  private rememberEntry(entry: CachedDiscoveryEntry): void {
    const key = entry.session.dedupeKey
    this.cache.delete(key)
    this.cache.set(key, entry)
    if (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
  }

  /** Reads on for the titles of listed sessions; only files a listing found are ever read. */
  async readTitles(dedupeKeys: readonly string[]): Promise<ImportableTitle[]> {
    const found = await Promise.all(
      dedupeKeys.map(async (key): Promise<ImportableTitle | null> => {
        const entry = this.cache.get(key)
        if (!entry) return null
        await this.fillTitle(entry)
        const { title, firstPrompt } = entry.session
        return title === null ? null : { dedupeKey: key, title, firstPrompt }
      }),
    )
    return found.filter((item) => item !== null)
  }

  private async fillTitle({ session, sourceFile }: CachedDiscoveryEntry): Promise<void> {
    if (!session.titlePending || !sourceFile) return
    const key = session.dedupeKey
    let known = this.titles.get(key)
    if (!known) {
      const reader = diskReaderFor(session.harnessId)
      const read = await this.titleReads(async () => reader?.readTitle?.(sourceFile) ?? null)
      if (!read) return
      known = { dedupeKey: key, ...read }
      this.titles.set(key, known)
      if (this.titles.size > CACHE_LIMIT) {
        const oldest = this.titles.keys().next().value
        if (oldest !== undefined) this.titles.delete(oldest)
      }
    }
    session.title = known.title
    session.firstPrompt = known.firstPrompt
    delete session.titlePending
  }

  /**
   * Lists sessions for a single registered Agent (used by `agents.listSessions` for 100%
   * backwards-compatibility plus disk-primary discovery and unlocked `allFolders`).
   */
  async listForAgent(input: {
    agentId: AgentId
    projectPath: string
    allFolders: boolean
    cursor: string | null
    pageSize?: number
  }): Promise<{
    sessions: DiscoveredImportSession[]
    nextCursor: string | null
    usedDisk: boolean
  }> {
    const harnessId = harnessOf(input.agentId)
    const reader = diskReaderFor(harnessId)
    if (!reader) {
      return { sessions: [], nextCursor: null, usedDisk: false }
    }

    const env = await this.deps.env()
    const agentInfo = this.deps.listAgents().find((a) => a.id === input.agentId) ?? null
    const chosenDir = agentInfo?.configDir ?? null
    const configDir = primaryConfigDirFor(
      harnessId,
      env,
      this.deps.home,
      this.deps.platform,
      chosenDir,
    )
    const canonicalConfigDir = await canonicalizeConfigDir(
      configDir,
      this.deps.home,
      this.deps.platform,
    )
    const target: DiscoveredConfigTarget = {
      harnessId,
      configDir,
      canonicalConfigDir,
      isDefault: chosenDir === null,
      agentId: input.agentId,
      unregistered: false,
      canRegister: false,
      suggestedName: suggestAgentNameForConfigDir(harnessId, configDir, this.deps.platform),
    }

    const attribute = createWorktreeAttributor(this.deps.platform)
    const listResult = await reader.list({
      configDir,
      env,
      home: this.deps.home,
      platform: this.deps.platform,
      now: this.now,
      ownPids: this.deps.ownPids,
    })
    this.rememberInternalIds(
      target.harnessId,
      target.canonicalConfigDir,
      listResult.sessions,
      listResult.internalSessionIds,
    )

    const byKey = new Map<string, CachedDiscoveryEntry>()
    for (const raw of listResult.sessions) {
      const built = await this.buildDiscoveredSession(raw, target, agentInfo, attribute)
      this.mergeIntoMap(byKey, built)
    }

    // Supplement with protocol `listSessions` ONLY when the agent is already running so we never
    // spawn a cold process just to list local sessions.
    const running = this.deps.runningRuntime(input.agentId)
    if (running && running.init.capabilities.listSessions) {
      const protoSessions = await this.collectProtocolSessions(
        running,
        input.allFolders && running.init.capabilities.listAllSessions === true
          ? null
          : input.projectPath,
      ).catch(() => [])
      for (const proto of protoSessions) {
        const built = await this.buildFromProtocolSession(
          proto,
          input.agentId,
          harnessId,
          configDir,
          canonicalConfigDir,
          agentInfo,
          attribute,
        )
        this.mergeIntoMap(byKey, built)
      }
    }

    const allSessions: DiscoveredImportSession[] = []
    for (const entry of byKey.values()) {
      this.rememberEntry(entry)
      const s = entry.session
      if (!input.allFolders) {
        const matchesDirect =
          s.cwd !== null && samePath(s.cwd, input.projectPath, this.deps.platform)
        const matchesAttributed =
          s.attributedProjectPath !== null &&
          samePath(s.attributedProjectPath, input.projectPath, this.deps.platform)
        if (!matchesDirect && !matchesAttributed) continue
      }
      allSessions.push(s)
    }

    allSessions.sort(sortSessionsNewestFirst)
    const pageSize = Math.max(
      1,
      Math.min(input.pageSize ?? DEFAULT_DISCOVER_LIMIT, MAX_DISCOVER_LIMIT),
    )
    const offset = input.cursor ? Math.max(0, Number.parseInt(input.cursor, 10) || 0) : 0
    const slice = allSessions.slice(offset, offset + pageSize)
    const nextCursor = offset + pageSize < allSessions.length ? String(offset + pageSize) : null
    return { sessions: slice, nextCursor, usedDisk: true }
  }

  /**
   * Unified dual-channel discovery across harnesses, config directories, and optional protocol
   * fallback. Never spawns cold processes for disk-backed harnesses.
   */
  async discover(params: DiscoverImportableParams = {}): Promise<DiscoverImportableResult> {
    const env = await this.deps.env()
    const settings = this.deps.settings()
    const allAgents = this.deps.listAgents()
    const agentById = new Map<AgentId, DiscoveryAgentInfo>(allAgents.map((a) => [a.id, a]))
    const includeUnregistered = params.includeUnregistered !== false
    const includeProtocol = params.includeProtocol !== false
    const filterAgentIds = params.agentIds ? new Set<AgentId>(params.agentIds) : null
    const filterHarnessIds = params.harnessIds ? new Set<HarnessId>(params.harnessIds) : null
    const projectFilter = params.projectPath
      ? normalizeLocalPath(params.projectPath, this.deps.platform)
      : null

    // Determine which harnesses to scan on disk.
    const diskHarnesses = new Set<HarnessId>()
    if (filterHarnessIds) {
      for (const h of filterHarnessIds) {
        if (supportsDiskDiscovery(h)) diskHarnesses.add(h)
      }
    } else if (filterAgentIds) {
      for (const id of filterAgentIds) {
        const h = harnessOf(id)
        if (supportsDiskDiscovery(h)) diskHarnesses.add(h)
      }
    } else {
      for (const h of DISK_DISCOVERY_HARNESSES) diskHarnesses.add(h)
    }

    // Collect all disk config-directory targets across selected harnesses.
    const targets: DiscoveredConfigTarget[] = []
    for (const harnessId of diskHarnesses) {
      const discovered = await discoverConfigTargetsForHarness({
        harnessId,
        env,
        home: this.deps.home,
        platform: this.deps.platform,
        settings,
        includeUnregistered: includeUnregistered && filterAgentIds === null,
      })
      for (const t of discovered) {
        if (filterAgentIds && (!t.agentId || !filterAgentIds.has(t.agentId))) continue
        targets.push(t)
      }
    }

    const attribute = createWorktreeAttributor(this.deps.platform)
    const warnings: DiscoveryWarning[] = []
    const byKey = new Map<string, CachedDiscoveryEntry>()
    const unregisteredCounts = new Map<string, UnregisteredConfigDir>()
    const unreadable = new Map<HarnessId, number>()

    // 1. Primary channel: bounded parallel disk scans (no agent spawns).
    await mapLimit(targets, TARGET_SCAN_CONCURRENCY, async (target) => {
      const reader = diskReaderFor(target.harnessId)
      if (!reader) return
      let result
      try {
        result = await reader.list({
          configDir: target.configDir,
          env,
          home: this.deps.home,
          platform: this.deps.platform,
          now: this.now,
          ownPids: this.deps.ownPids,
        })
      } catch (error) {
        warnings.push({
          harnessId: target.harnessId,
          agentId: target.agentId,
          message: error instanceof Error ? error.message : String(error),
        })
        return
      }
      for (const w of result.warnings ?? []) {
        warnings.push({ harnessId: target.harnessId, agentId: target.agentId, message: w })
      }
      this.rememberInternalIds(
        target.harnessId,
        target.canonicalConfigDir,
        result.sessions,
        result.internalSessionIds,
      )
      if (result.unreadable) {
        const known = unreadable.get(target.harnessId) ?? 0
        unreadable.set(target.harnessId, known + result.unreadable)
      }
      if (target.unregistered && result.sessions.length > 0) {
        const existingDir = unregisteredCounts.get(target.canonicalConfigDir)
        if (existingDir) {
          existingDir.sessionCount += result.sessions.length
        } else {
          unregisteredCounts.set(target.canonicalConfigDir, {
            harnessId: target.harnessId,
            configDir: target.configDir,
            canonicalConfigDir: target.canonicalConfigDir,
            suggestedName: target.suggestedName,
            canRegister: target.canRegister,
            sessionCount: result.sessions.length,
          })
        }
      }
      const agentInfo = target.agentId ? (agentById.get(target.agentId) ?? null) : null
      for (const raw of result.sessions) {
        try {
          const built = await this.buildDiscoveredSession(raw, target, agentInfo, attribute)
          this.mergeIntoMap(byKey, built)
        } catch {
          writeLog('warn', 'session-import', 'Skipped unreadable session during discovery', {
            harnessId: target.harnessId,
          })
        }
      }
    })

    // 2. Supplementary channel: protocol `listSessions` for already-running agents or
    // explicitly requested / protocol-only harnesses without local disk stores.
    if (includeProtocol) {
      const protocolAgents = allAgents.filter((agent) => {
        if (agent.disabled) return false
        if (filterAgentIds && !filterAgentIds.has(agent.id)) return false
        if (filterHarnessIds && !filterHarnessIds.has(agent.harnessId)) return false
        const running = this.deps.runningRuntime(agent.id)
        if (running && running.init.capabilities.listSessions) return true
        // Only start/query a cold agent if it has no local disk reader AND declares protocol listSessions.
        if (!supportsDiskDiscovery(agent.harnessId) && agent.protocolListSessions) return true
        return false
      })

      await mapLimit(protocolAgents, TARGET_SCAN_CONCURRENCY, async (agent) => {
        let runtime = this.deps.runningRuntime(agent.id)
        if (!runtime && !supportsDiskDiscovery(agent.harnessId) && this.deps.ensureRuntime) {
          try {
            runtime = await this.deps.ensureRuntime(agent.id)
          } catch (error) {
            warnings.push({
              harnessId: agent.harnessId,
              agentId: agent.id,
              message: error instanceof Error ? error.message : String(error),
            })
            return
          }
        }
        if (!runtime || !runtime.init.capabilities.listSessions) return
        const canListAll = runtime.init.capabilities.listAllSessions === true
        const listCwd = projectFilter ?? (canListAll ? null : null)
        if (listCwd === null && !canListAll) return

        const configDir = agent.configDir
          ? agent.configDir
          : supportsDiskDiscovery(agent.harnessId)
            ? primaryConfigDirFor(agent.harnessId, env, this.deps.home, this.deps.platform, null)
            : null
        const canonicalConfigDir = configDir
          ? await canonicalizeConfigDir(configDir, this.deps.home, this.deps.platform)
          : ''

        try {
          const protoSessions = await this.collectProtocolSessions(runtime, listCwd)
          for (const proto of protoSessions) {
            try {
              const built = await this.buildFromProtocolSession(
                proto,
                agent.id,
                agent.harnessId,
                configDir,
                canonicalConfigDir,
                agent,
                attribute,
              )
              this.mergeIntoMap(byKey, built)
            } catch {
              writeLog(
                'warn',
                'session-import',
                'Skipped unreadable protocol session during discovery',
                { harnessId: agent.harnessId },
              )
            }
          }
        } catch (error) {
          warnings.push({
            harnessId: agent.harnessId,
            agentId: agent.id,
            message: error instanceof Error ? error.message : String(error),
          })
        }
      })
    }

    markVersions(byKey.values())

    // Cache every discovered item for O(1) preview & batch import without re-paginating.
    for (const entry of byKey.values()) this.rememberEntry(entry)

    // Filter sessions.
    const parsedResume = params.query ? parseResumeQuery(params.query) : null
    const matched: DiscoveredImportSession[] = []
    for (const entry of byKey.values()) {
      const s = entry.session
      if (projectFilter) {
        const directMatch = s.cwd !== null && samePath(s.cwd, projectFilter, this.deps.platform)
        const attrMatch =
          s.attributedProjectPath !== null &&
          samePath(s.attributedProjectPath, projectFilter, this.deps.platform)
        if (!directMatch && !attrMatch) continue
      }
      if (params.hideEmpty && s.messageCount !== null && s.messageCount <= 0) continue
      if (params.hideImported && s.imported) continue
      if (params.updatedAfter !== undefined) {
        const updatedMs = s.updatedAt ? Date.parse(s.updatedAt) : NaN
        if (!Number.isFinite(updatedMs) || updatedMs < params.updatedAfter) continue
      }
      if (params.query && !matchesQuery(s, params.query, parsedResume)) continue
      matched.push(s)
    }

    matched.sort(sortSessionsNewestFirst)

    // Build project summary across all matched sessions (grouped by attributed main repository root).
    const projects = await this.buildProjectSummaries(matched)

    const limit = Math.max(1, Math.min(params.limit ?? DEFAULT_DISCOVER_LIMIT, MAX_DISCOVER_LIMIT))
    const offset = params.cursor ? Math.max(0, Number.parseInt(params.cursor, 10) || 0) : 0
    const page = matched.slice(offset, offset + limit)
    const nextCursor = offset + limit < matched.length ? String(offset + limit) : null

    return {
      sessions: page,
      projects,
      unregisteredConfigDirs: [...unregisteredCounts.values()].sort(
        (a, b) => b.sessionCount - a.sessionCount,
      ),
      warnings,
      ...(unreadable.size > 0
        ? { unreadable: [...unreadable].map(([harnessId, count]) => ({ harnessId, count })) }
        : {}),
      total: matched.length,
      nextCursor,
    }
  }

  /**
   * The isolated directory discovery found at `configDir` that may become an agent of its own, or
   * null. A directory the caller names is only compared with what discovery finds by itself.
   */
  async findRegistrable(
    harnessId: HarnessId,
    configDir: string,
  ): Promise<DiscoveredConfigTarget | null> {
    const { home, platform } = this.deps
    const key = await canonicalizeConfigDir(configDir, home, platform)
    const targets = await this.discoverTargets(harnessId)
    return targets.find((t) => t.canonicalConfigDir === key && t.canRegister) ?? null
  }

  private async discoverTargets(harnessId: HarnessId): Promise<DiscoveredConfigTarget[]> {
    return discoverConfigTargetsForHarness({
      harnessId,
      env: await this.deps.env(),
      home: this.deps.home,
      platform: this.deps.platform,
      settings: this.deps.settings(),
      includeUnregistered: true,
    })
  }

  /**
   * Whether the host already reads the directory of `source` for this harness: an agent's own,
   * which may not exist yet, or one discovery finds. Anything else must not reach a disk reader.
   */
  private async isKnownSource(harnessId: HarnessId, source: ImportSource): Promise<boolean> {
    if (source.agentId !== null) return true
    const { home, platform } = this.deps
    const key = source.canonicalConfigDir
    for (const agent of this.deps.listAgents()) {
      if (agent.harnessId !== harnessId || !agent.configDir) continue
      if ((await canonicalizeConfigDir(agent.configDir, home, platform)) === key) return true
    }
    const targets = await this.discoverTargets(harnessId)
    return targets.some((t) => t.canonicalConfigDir === key)
  }

  /**
   * Ephemeral on-demand preview for a single candidate session.
   * Strictly read-only: NEVER writes to SQLite/disk and NEVER logs preview text.
   */
  async preview(params: PreviewImportableParams): Promise<SessionImportPreview | null> {
    const env = await this.deps.env()
    const settings = this.deps.settings()
    const allAgents = this.deps.listAgents()
    const agentInfo = params.agentId
      ? (allAgents.find((a) => a.id === params.agentId) ?? null)
      : null

    const named = params.configDir?.trim()
      ? await this.resolveSource({ harnessId: params.harnessId, configDir: params.configDir })
      : null
    if (
      named &&
      supportsDiskDiscovery(params.harnessId) &&
      !(await this.isKnownSource(params.harnessId, named))
    ) {
      return null
    }
    let configDir = named?.configDir || agentInfo?.configDir || null
    if (!configDir && supportsDiskDiscovery(params.harnessId)) {
      configDir = primaryConfigDirFor(
        params.harnessId,
        env,
        this.deps.home,
        this.deps.platform,
        null,
      )
    }
    const canonicalConfigDir = configDir
      ? await canonicalizeConfigDir(configDir, this.deps.home, this.deps.platform)
      : ''

    // Resolve registered vs unregistered status for this configDir.
    const targets = supportsDiskDiscovery(params.harnessId)
      ? await discoverConfigTargetsForHarness({
          harnessId: params.harnessId,
          env,
          home: this.deps.home,
          platform: this.deps.platform,
          settings,
          ...(configDir ? { extraConfigDirs: [configDir] } : {}),
          includeUnregistered: true,
        })
      : []
    const matchedTarget =
      targets.find((t) => t.canonicalConfigDir === canonicalConfigDir) ??
      (params.agentId ? targets.find((t) => t.agentId === params.agentId) : undefined) ??
      null

    const effectiveConfigDir = matchedTarget?.configDir ?? configDir
    const effectiveCanonical = matchedTarget?.canonicalConfigDir ?? canonicalConfigDir
    const cached = this.getCached({
      harnessId: params.harnessId,
      canonicalConfigDir: effectiveCanonical,
      nativeSessionId: params.nativeSessionId,
    })

    const reader = diskReaderFor(params.harnessId)
    const diskPreview =
      reader?.preview && effectiveConfigDir
        ? await reader
            .preview(
              {
                configDir: effectiveConfigDir,
                env,
                home: this.deps.home,
                platform: this.deps.platform,
                now: this.now,
                ownPids: this.deps.ownPids,
              },
              params.nativeSessionId,
              cached?.sourceFile,
            )
            .catch(() => null)
        : null

    if (!diskPreview && !cached) return null

    const effectiveCwd = diskPreview?.cwd ?? cached?.session.cwd ?? params.cwd ?? null
    const attr: WorktreeAttribution | null = effectiveCwd
      ? await attributeDirectory(effectiveCwd, this.deps.platform)
      : null

    let cache = cached?.session.cache ?? null
    let held = cached?.session.held ?? false
    if (params.harnessId === 'claude-code' && effectiveConfigDir) {
      const ownEntrypoint = claudeEntrypoint(env, this.deps.platform)
      const [lastReq, holder] = await Promise.all([
        cached?.sourceFile
          ? readLastRequest(cached.sourceFile).catch(() => null)
          : Promise.resolve(null),
        findHolder(
          path.join(effectiveConfigDir, 'sessions'),
          params.nativeSessionId,
          undefined,
          this.deps.ownPids?.(),
          ownEntrypoint,
        ).catch(() => null),
      ])
      if (lastReq) cache = { lastRequestAt: lastReq.at, ttl: lastReq.ttl }
      held = holder !== null
    }

    const effectiveAgentId =
      matchedTarget?.agentId ?? agentInfo?.id ?? cached?.session.agentId ?? null
    const unregistered =
      matchedTarget?.unregistered ?? cached?.session.unregisteredConfigDir ?? false
    const canRegister = matchedTarget?.canRegister ?? cached?.session.canRegisterConfigDir ?? false
    const remoteSessionId = diskPreview?.remoteSessionId ?? cached?.session.remoteSessionId ?? null
    const importedMatch = this.deps.findImported({
      harnessId: params.harnessId,
      agentId: matchedTarget ? matchedTarget.agentId : effectiveAgentId,
      canonicalConfigDir: effectiveCanonical,
      nativeSessionId: params.nativeSessionId,
      remoteSessionId,
    })

    const resolvedAgentInfo = effectiveAgentId
      ? (allAgents.find((a) => a.id === effectiveAgentId) ?? null)
      : null
    const preferredTier: SessionImportTier =
      params.harnessId === 'zcode' ? 'resumable' : (cached?.session.tier ?? 'native')
    const tierInfo = chooseTier(
      {
        nativeSessionId: params.nativeSessionId,
        remoteSessionId,
        title: diskPreview?.title ?? cached?.session.title ?? null,
        firstPrompt: diskPreview?.firstPrompt ?? cached?.session.firstPrompt ?? null,
        createdAtMs: diskPreview?.createdAtMs ?? null,
        updatedAtMs: diskPreview?.updatedAtMs ?? null,
        model: diskPreview?.model ?? cached?.session.model ?? null,
        messageCount: diskPreview?.messageCount ?? cached?.session.messageCount ?? null,
        cwd: effectiveCwd,
        preferredTier,
        historyInOriginalTool:
          params.harnessId === 'zcode'
            ? (diskPreview?.recentTurns.length ?? 0) === 0
            : cached?.session.historyInOriginalTool,
      },
      resolvedAgentInfo,
      unregistered,
      attr ? attr.cwdExists : true,
    )

    const dedupeKey = sessionImportDedupeKey(
      params.harnessId,
      effectiveCanonical,
      params.nativeSessionId,
      this.deps.platform,
    )

    return {
      dedupeKey,
      harnessId: params.harnessId,
      agentId: effectiveAgentId,
      nativeSessionId: params.nativeSessionId,
      title: diskPreview?.title ?? cached?.session.title ?? null,
      firstPrompt: diskPreview?.firstPrompt ?? cached?.session.firstPrompt ?? null,
      latestReply: diskPreview?.latestReply ?? null,
      recentTurns: diskPreview?.recentTurns ?? [],
      turnCount: diskPreview?.turnCount ?? null,
      messageCount: diskPreview?.messageCount ?? cached?.session.messageCount ?? null,
      createdAt: toIsoTimestamp(diskPreview?.createdAtMs) ?? cached?.session.createdAt ?? null,
      updatedAt: toIsoTimestamp(diskPreview?.updatedAtMs) ?? cached?.session.updatedAt ?? null,
      model: diskPreview?.model ?? cached?.session.model ?? null,
      cwd: effectiveCwd,
      cwdExists: attr ? attr.cwdExists : false,
      attributedProjectPath: attr ? attr.attributedProjectPath : effectiveCwd,
      worktreePath: attr?.worktreePath ?? null,
      worktreeBranch: attr?.branch ?? null,
      externalWorktree: attr?.externalWorktree ?? false,
      configDir: effectiveConfigDir,
      unregisteredConfigDir: unregistered,
      canRegisterConfigDir: canRegister,
      ...(unregistered && matchedTarget?.suggestedName
        ? { suggestedAgentName: matchedTarget.suggestedName }
        : {}),
      tier: tierInfo.tier,
      historyInOriginalTool: tierInfo.historyInOriginalTool,
      remoteSessionId,
      cache,
      held,
      imported: importedMatch !== null,
      importedSessionId: importedMatch?.sessionId ?? null,
      importedProjectPath: importedMatch?.projectPath ?? null,
    }
  }

  /**
   * Resolves the config directory a session lives in and the agent that owns it. Without a
   * `configDir`, it is the directory of `agentId`, or the harness's default one.
   */
  async resolveSource(input: {
    harnessId: HarnessId
    agentId?: AgentId | null
    configDir?: string | null
  }): Promise<ImportSource> {
    const { harnessId } = input
    const { home, platform } = this.deps
    const env = await this.deps.env()
    const { agents, addedAgents } = this.deps.settings()
    const onDisk = supportsDiskDiscovery(harnessId)
    const dirOf = (agentId: AgentId): string | null => {
      if (!onDisk) return this.deps.listAgents().find((a) => a.id === agentId)?.configDir ?? null
      const chosen =
        agentId === harnessId
          ? agents[harnessId]?.configDir
          : addedAgents.find((a) => a.id === agentId)?.configDir
      return primaryConfigDirFor(harnessId, env, home, platform, chosen ?? null)
    }
    const ownAgentId =
      input.agentId && harnessOf(input.agentId) === harnessId ? input.agentId : harnessId
    const requested = input.configDir?.trim() || null
    const p = platform === 'win32' ? path.win32 : path.posix
    const configDir =
      requested && harnessId === 'zcode' && p.basename(requested) === '.zcode'
        ? p.dirname(requested)
        : (requested ?? dirOf(ownAgentId))
    if (!configDir) return { configDir: null, canonicalConfigDir: '', agentId: ownAgentId }

    const canonicalConfigDir = await canonicalizeConfigDir(configDir, home, platform)
    const registered: AgentId[] = [
      harnessId,
      ...addedAgents.filter((a) => harnessOf(a.id) === harnessId).map((a) => a.id),
    ]
    for (const agentId of registered) {
      const dir = dirOf(agentId)
      if (dir && (await canonicalizeConfigDir(dir, home, platform)) === canonicalConfigDir) {
        return { configDir, canonicalConfigDir, agentId }
      }
    }
    return { configDir, canonicalConfigDir, agentId: null }
  }

  /** Resolves one candidate session on disk (cache first, then targeted disk scan; never re-paginates protocol). */
  async resolveCandidate(input: {
    harnessId: HarnessId
    agentId?: AgentId | null
    configDir?: string | null
    nativeSessionId: string
  }): Promise<CachedDiscoveryEntry | null> {
    const source = await this.resolveSource(input)
    const { configDir, canonicalConfigDir } = source
    const batch = currentSessionImportBatch()
    const scanKey = `${input.harnessId}\0${canonicalConfigDir}`

    // Inside a bulk import batch, reuse the single scan snapshot per (harness, configDir) so
    // cache misses and large directories (> CACHE_LIMIT) never trigger O(N*M) disk rescans.
    if (batch) {
      const existingScan = batch.diskScans.get(scanKey)
      if (existingScan) {
        const snapshot = await existingScan
        const hit = snapshot?.byId.get(input.nativeSessionId) ?? null
        if (hit) await this.fillTitle(hit)
        return hit
      }
    }

    const cached = this.getCached({
      harnessId: input.harnessId,
      canonicalConfigDir,
      nativeSessionId: input.nativeSessionId,
    })
    if (cached) {
      await this.fillTitle(cached)
      return cached
    }

    const reader = diskReaderFor(input.harnessId)
    if (!reader || !configDir) return null
    if (!(await this.isKnownSource(input.harnessId, source))) return null

    const scanTarget = async (): Promise<DiscoveryTargetSnapshot | null> => {
      const env = await this.deps.env()
      const settings = this.deps.settings()
      const allAgents = this.deps.listAgents()
      const targets = await discoverConfigTargetsForHarness({
        harnessId: input.harnessId,
        env,
        home: this.deps.home,
        platform: this.deps.platform,
        settings,
        extraConfigDirs: [configDir],
        includeUnregistered: true,
      })
      const target = targets.find((t) => t.canonicalConfigDir === canonicalConfigDir) ?? targets[0]
      if (!target) return null

      const result = await reader
        .list({
          configDir: target.configDir,
          env,
          home: this.deps.home,
          platform: this.deps.platform,
          now: this.now,
          ownPids: this.deps.ownPids,
        })
        .catch(() => ({ sessions: [] as DiskSessionRecord[], internalSessionIds: undefined }))

      this.rememberInternalIds(
        target.harnessId,
        target.canonicalConfigDir,
        result.sessions,
        result.internalSessionIds,
      )

      const attribute = createWorktreeAttributor(this.deps.platform)
      const byId = new Map<string, CachedDiscoveryEntry>()
      const agentInfo = target.agentId
        ? (allAgents.find((a) => a.id === target.agentId) ?? null)
        : null
      for (const raw of result.sessions) {
        let built: CachedDiscoveryEntry
        try {
          built = await this.buildDiscoveredSession(raw, target, agentInfo, attribute)
        } catch {
          writeLog('warn', 'session-import', 'Skipped unreadable session during candidate lookup', {
            harnessId: target.harnessId,
          })
          continue
        }
        this.rememberEntry(built)
        byId.set(built.session.acpSessionId, built)
        if (built.session.remoteSessionId) byId.set(built.session.remoteSessionId, built)
      }
      return {
        byId,
        internalIds: new Set(result.internalSessionIds ?? []),
      }
    }

    if (batch) {
      const scanPromise = scanTarget().then(
        (snapshot) => {
          batch.resolvedDiskScans.set(scanKey, snapshot)
          return snapshot
        },
        (error) => {
          batch.diskScans.delete(scanKey)
          throw error
        },
      )
      batch.diskScans.set(scanKey, scanPromise)
      const snapshot = await scanPromise
      const hit = snapshot?.byId.get(input.nativeSessionId) ?? null
      if (hit) await this.fillTitle(hit)
      return hit
    }

    const snapshot = await scanTarget()
    const matched = snapshot?.byId.get(input.nativeSessionId) ?? null
    if (matched) await this.fillTitle(matched)
    return matched
  }

  /** Extracts read-only transcript turns for Tier C replica seeding. */
  async extractTurns(input: {
    harnessId: HarnessId
    configDir?: string | null
    nativeSessionId: string
    sourceFile?: string
  }): Promise<DiskReplicaTurn[]> {
    const reader = diskReaderFor(input.harnessId)
    if (!reader?.extractTurns) return []
    const env = await this.deps.env()
    const source = await this.resolveSource(input)
    if (!source.configDir) return []
    if (!(await this.isKnownSource(input.harnessId, source))) {
      throw new HostError(
        'restricted',
        `Not a configuration directory of ${input.harnessId} on this host: ${source.configDir}`,
      )
    }
    const { configDir } = source
    return reader
      .extractTurns(
        {
          configDir,
          env,
          home: this.deps.home,
          platform: this.deps.platform,
          now: this.now,
          ownPids: this.deps.ownPids,
        },
        input.nativeSessionId,
        input.sourceFile,
      )
      .catch((error: unknown) => {
        if (error instanceof HostError) throw error
        return []
      })
  }

  private async collectProtocolSessions(
    runtime: DiscoveryRuntime,
    cwd: string | null,
  ): Promise<ListedSession[]> {
    return withHiddenSession(runtime, async () => {
      const out: ListedSession[] = []
      const seenCursors = new Set<string | null>()
      let cursor: string | null = null
      for (let step = 0; step < PROTOCOL_MAX_PAGES; step++) {
        if (seenCursors.has(cursor)) break
        seenCursors.add(cursor)
        const page = await runtime.connection.listSessions(cwd, cursor)
        for (const item of page.sessions) {
          const normalizedCwd = item.cwd
            ? normalizeLocalPath(item.cwd, this.deps.platform)
            : item.cwd
          out.push(normalizedCwd === item.cwd ? item : { ...item, cwd: normalizedCwd })
        }
        if (!page.nextCursor) break
        cursor = page.nextCursor
      }
      return out
    })
  }

  private async buildDiscoveredSession(
    raw: DiskSessionRecord,
    target: DiscoveredConfigTarget,
    agentInfo: DiscoveryAgentInfo | null,
    attribute: (cwd: string) => Promise<WorktreeAttribution>,
  ): Promise<CachedDiscoveryEntry> {
    const attr = raw.cwd ? await attribute(raw.cwd) : null
    const cwdExists = attr ? attr.cwdExists : false
    const attributedProjectPath = attr ? attr.attributedProjectPath : raw.cwd
    const tierInfo = chooseTier(raw, agentInfo, target.unregistered, cwdExists)
    const dedupeKey = sessionImportDedupeKey(
      target.harnessId,
      target.canonicalConfigDir,
      raw.nativeSessionId,
      this.deps.platform,
    )
    const importedMatch = this.deps.findImported({
      harnessId: target.harnessId,
      agentId: target.agentId,
      canonicalConfigDir: target.canonicalConfigDir,
      nativeSessionId: raw.nativeSessionId,
      remoteSessionId: raw.remoteSessionId,
    })
    const read = raw.titlePending ? this.titles.get(dedupeKey) : undefined

    const session: DiscoveredImportSession = {
      dedupeKey,
      harnessId: target.harnessId,
      agentId: target.agentId,
      acpSessionId: raw.nativeSessionId,
      ...(raw.remoteSessionId ? { remoteSessionId: raw.remoteSessionId } : {}),
      title: read?.title ?? raw.title,
      ...(raw.titlePending && !read ? { titlePending: true as const } : {}),
      firstPrompt: read?.firstPrompt ?? raw.firstPrompt,
      createdAt: toIsoTimestamp(raw.createdAtMs),
      updatedAt: toIsoTimestamp(raw.updatedAtMs),
      model: raw.model,
      messageCount: raw.messageCount,
      cwd: raw.cwd,
      cwdExists,
      attributedProjectPath,
      worktreePath: attr?.worktreePath ?? null,
      worktreeBranch: attr?.branch ?? null,
      externalWorktree: attr?.externalWorktree ?? false,
      configDir: target.configDir,
      canonicalConfigDir: target.canonicalConfigDir,
      unregisteredConfigDir: target.unregistered,
      canRegisterConfigDir: target.canRegister,
      ...(target.unregistered ? { suggestedAgentName: target.suggestedName } : {}),
      tier: tierInfo.tier,
      historyInOriginalTool: tierInfo.historyInOriginalTool,
      channel: 'disk',
      ...(raw.cache !== undefined ? { cache: raw.cache } : {}),
      ...(raw.held !== undefined ? { held: raw.held } : {}),
      ...(raw.tooLarge ? { tooLarge: true as const } : {}),
      imported: importedMatch !== null,
      ...(importedMatch
        ? {
            importedSessionId: importedMatch.sessionId,
            importedProjectPath: importedMatch.projectPath,
          }
        : {}),
    }

    return {
      session,
      ...(raw.sourceFile ? { sourceFile: raw.sourceFile } : {}),
      ...(raw.versionGroup
        ? {
            versionGroup: sessionImportDedupeKey(
              target.harnessId,
              target.canonicalConfigDir,
              raw.versionGroup,
              this.deps.platform,
            ),
          }
        : {}),
    }
  }

  private async buildFromProtocolSession(
    item: ListedSession,
    agentId: AgentId,
    harnessId: HarnessId,
    configDir: string | null,
    canonicalConfigDir: string,
    agentInfo: DiscoveryAgentInfo | null,
    attribute: (cwd: string) => Promise<WorktreeAttribution>,
  ): Promise<CachedDiscoveryEntry> {
    const cwd = item.cwd ? normalizeLocalPath(item.cwd, this.deps.platform) : null
    const attr = cwd ? await attribute(cwd) : null
    const cwdExists = attr ? attr.cwdExists : false
    const dedupeKey = sessionImportDedupeKey(
      harnessId,
      canonicalConfigDir,
      item.sessionId,
      this.deps.platform,
    )
    const importedMatch = this.deps.findImported({
      harnessId,
      agentId,
      canonicalConfigDir,
      nativeSessionId: item.sessionId,
    })
    const tier: SessionImportTier =
      agentInfo && !agentInfo.protocolLoadSession && agentInfo.protocolResumeSession
        ? 'resumable'
        : 'native'

    return {
      session: {
        dedupeKey,
        harnessId,
        agentId,
        acpSessionId: item.sessionId,
        title: item.title,
        firstPrompt: null,
        createdAt: null,
        updatedAt: item.updatedAt,
        model: null,
        messageCount: null,
        cwd,
        cwdExists,
        attributedProjectPath: attr ? attr.attributedProjectPath : cwd,
        worktreePath: attr?.worktreePath ?? null,
        worktreeBranch: attr?.branch ?? null,
        externalWorktree: attr?.externalWorktree ?? false,
        configDir,
        canonicalConfigDir,
        unregisteredConfigDir: false,
        canRegisterConfigDir: false,
        tier,
        historyInOriginalTool: tier === 'resumable',
        channel: 'protocol',
        imported: importedMatch !== null,
        ...(importedMatch
          ? {
              importedSessionId: importedMatch.sessionId,
              importedProjectPath: importedMatch.projectPath,
            }
          : {}),
      },
    }
  }

  /** Merges two candidates sharing the same canonical `(harnessId, canonicalConfigDir, nativeSessionId)`. */
  private mergeIntoMap(
    map: Map<string, CachedDiscoveryEntry>,
    incoming: CachedDiscoveryEntry,
  ): void {
    const key = incoming.session.dedupeKey
    const existing = map.get(key)
    if (!existing) {
      map.set(key, incoming)
      return
    }
    const a = existing.session
    const b = incoming.session
    const channel = a.channel !== b.channel ? ('merged' as const) : a.channel
    const updatedA = a.updatedAt ? Date.parse(a.updatedAt) : 0
    const updatedB = b.updatedAt ? Date.parse(b.updatedAt) : 0
    const merged: DiscoveredImportSession = {
      ...a,
      channel,
      agentId: a.agentId ?? b.agentId,
      remoteSessionId: a.remoteSessionId ?? b.remoteSessionId,
      title: a.title ?? b.title,
      firstPrompt: a.firstPrompt ?? b.firstPrompt,
      createdAt: a.createdAt ?? b.createdAt,
      updatedAt: updatedB > updatedA ? b.updatedAt : a.updatedAt,
      model: a.model ?? b.model,
      messageCount:
        a.messageCount !== null && b.messageCount !== null
          ? Math.max(a.messageCount, b.messageCount)
          : (a.messageCount ?? b.messageCount),
      cwd: a.cwd ?? b.cwd,
      cwdExists: a.cwdExists || b.cwdExists,
      attributedProjectPath: a.attributedProjectPath ?? b.attributedProjectPath,
      worktreePath: a.worktreePath ?? b.worktreePath,
      worktreeBranch: a.worktreeBranch ?? b.worktreeBranch,
      externalWorktree: a.externalWorktree || b.externalWorktree,
      cache: a.cache ?? b.cache,
      held: a.held ?? b.held,
      imported: a.imported || b.imported,
      importedSessionId: a.importedSessionId ?? b.importedSessionId,
      importedProjectPath: a.importedProjectPath ?? b.importedProjectPath,
    }
    if (merged.title === null && (a.titlePending || b.titlePending)) merged.titlePending = true
    else delete merged.titlePending
    map.set(key, {
      session: merged,
      sourceFile: existing.sourceFile ?? incoming.sourceFile,
      versionGroup: existing.versionGroup ?? incoming.versionGroup,
    })
  }

  private async buildProjectSummaries(
    sessions: readonly DiscoveredImportSession[],
  ): Promise<DiscoveredImportProject[]> {
    const byProject = new Map<
      string,
      {
        path: string
        sessionCount: number
        importableCount: number
        latestUpdatedAt: number | null
        worktrees: Map<string, { path: string; branch: string | null; sessionCount: number }>
        harnesses: Set<HarnessId>
      }
    >()

    for (const s of sessions) {
      const projectPath = s.attributedProjectPath ?? s.cwd
      if (!projectPath) continue
      const pKey = pathKey(projectPath, this.deps.platform)
      let bucket = byProject.get(pKey)
      if (!bucket) {
        bucket = {
          path: projectPath,
          sessionCount: 0,
          importableCount: 0,
          latestUpdatedAt: null,
          worktrees: new Map(),
          harnesses: new Set(),
        }
        byProject.set(pKey, bucket)
      }
      bucket.sessionCount++
      if (!s.imported) bucket.importableCount++
      bucket.harnesses.add(s.harnessId)
      const ms = s.updatedAt ? Date.parse(s.updatedAt) : NaN
      if (Number.isFinite(ms)) {
        bucket.latestUpdatedAt =
          bucket.latestUpdatedAt === null ? ms : Math.max(bucket.latestUpdatedAt, ms)
      }
      if (s.externalWorktree && s.worktreePath) {
        const wtKey = pathKey(s.worktreePath, this.deps.platform)
        const existingWt = bucket.worktrees.get(wtKey)
        if (existingWt) {
          existingWt.sessionCount++
          if (!existingWt.branch && s.worktreeBranch) existingWt.branch = s.worktreeBranch
        } else {
          bucket.worktrees.set(wtKey, {
            path: s.worktreePath,
            branch: s.worktreeBranch,
            sessionCount: 1,
          })
        }
      }
    }

    const entries = [...byProject.values()]
    const results = await mapLimit(entries, 8, async (bucket): Promise<DiscoveredImportProject> => {
      let exists: boolean
      try {
        exists = (await stat(bucket.path)).isDirectory()
      } catch {
        exists = false
      }
      return {
        path: bucket.path,
        registered: this.deps.isProjectRegistered(bucket.path),
        exists,
        sessionCount: bucket.sessionCount,
        importableCount: bucket.importableCount,
        latestUpdatedAt: bucket.latestUpdatedAt,
        worktrees: [...bucket.worktrees.values()],
        harnesses: [...bucket.harnesses],
      }
    })

    return results.sort((a, b) => (b.latestUpdatedAt ?? 0) - (a.latestUpdatedAt ?? 0))
  }
}
