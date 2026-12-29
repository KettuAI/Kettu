// Kimi Code native Goal protocol adapter:
// - Parses ACP tool calls (CreateGoal / GetGoal / UpdateGoal / SetGoalBudget) and custom goal updates.
// - Reads and appends durable goal records in Kimi Code's `agents/main/wire.jsonl`.
// - Bridges Kimi Code autonomous goal continuation turns into Kettu's `agentTurn` lifecycle.

import type * as acp from '@agentclientprotocol/sdk/unstable'
import { createHash } from 'node:crypto'
import { appendFile, open, readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { harnessOf, type AgentId } from '@shared/agents'
import {
  cloneSessionGoal,
  computeGoalBudget,
  isSessionGoalActor,
  isSessionGoalStatus,
  parseGoalCriteria,
  type SessionGoal,
  type SessionGoalActor,
  type SessionGoalBudget,
  type SessionGoalCriterion,
  type SessionGoalStatus,
} from '@shared/session-goal'
import type { SessionTarget } from '../connection'
import { getEnv, type Env } from '../find-command'
import type { MapperEffect } from '../session-updates'

const WORKDIR_KEY_PREFIX = 'wd_'
const MAX_WORKDIR_SLUG_LENGTH = 40
const WORKDIR_HASH_LENGTH = 12
const ACTIVE_WIRE_POLL_MS = 2_000
const POST_PROMPT_SYNC_DELAY_MS = 350

type KimiGoalToolName = 'CreateGoal' | 'GetGoal' | 'UpdateGoal' | 'SetGoalBudget'

interface TrackedToolCall {
  tool: KimiGoalToolName
  rawInput: unknown
}

export interface KimiWireGoalSnapshot {
  goal: SessionGoal | null
  wirePath: string
  turnActive: boolean
}

export interface KimiGoalNotification {
  kind: 'clear' | 'update'
  goal?: SessionGoal
  patch?: {
    goalId?: string | null
    objective?: string
    completionCriterion?: string | null
    status?: SessionGoalStatus
    reason?: string | null
    turnsUsed?: number
    tokensUsed?: number
    wallClockMs?: number
    wallClockResumedAt?: number | null
    budgetLimits?: {
      tokenBudget?: number | null
      turnBudget?: number | null
      wallClockBudgetMs?: number | null
    }
    actor?: SessionGoalActor | null
    updatedAt?: number
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function nonNegNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function slugifyWorkDirName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_WORKDIR_SLUG_LENGTH)
    .replace(/^-+|-+$/g, '')
  return slug === '' || slug === '.' || slug === '..' ? 'workspace' : slug
}

/** Encodes a workspace directory into Kimi Code's `wd_<slug>_<sha256_12>` session folder key. */
export function encodeKimiWorkDirKey(workDir: string): string {
  const normalized = workDir.replace(/\\/g, '/').replace(/\/+$/, '')
  const base = normalized.split('/').pop() ?? normalized
  const slug = slugifyWorkDirName(base)
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, WORKDIR_HASH_LENGTH)
  return `${WORKDIR_KEY_PREFIX}${slug}_${hash}`
}

/** Resolves candidate Kimi Code home directories (`KIMI_CODE_HOME` or `~/.kimi-code` + legacy `~/.kimi`). */
export function resolveKimiHomes(params: {
  env?: Env
  home?: string
  platform?: Platform
  configDir?: string | null
}): string[] {
  const p = params.platform === 'win32' ? path.win32 : path.posix
  const out: string[] = []
  const add = (dir: string | null | undefined): void => {
    const clean = dir?.trim()
    if (!clean || out.includes(clean)) return
    out.push(clean)
  }
  add(params.configDir)
  const envHome = params.env
    ? getEnv(params.env, 'KIMI_CODE_HOME', params.platform ?? (process.platform as Platform))
    : undefined
  add(envHome)
  if (params.home) {
    add(p.join(params.home, '.kimi-code'))
    if (!envHome?.trim()) add(p.join(params.home, '.kimi'))
  }
  return out
}

/** Finds `<kimiHome>/sessions/<workspaceKey>/<acpSessionId>/agents/main/wire.jsonl` when present. */
export async function findKimiWireFile(params: {
  acpSessionId: string
  cwd?: string | null
  env?: Env
  home?: string
  platform?: Platform
  configDir?: string | null
}): Promise<string | null> {
  const sessionId = params.acpSessionId.trim()
  if (!sessionId || sessionId.includes('/') || sessionId.includes('\\') || sessionId === '..') {
    return null
  }
  const homes = resolveKimiHomes(params)
  const preferredKey = params.cwd?.trim() ? encodeKimiWorkDirKey(params.cwd.trim()) : null
  for (const kimiHome of homes) {
    const sessionsRoot = path.join(kimiHome, 'sessions')
    if (preferredKey) {
      const direct = path.join(
        sessionsRoot,
        preferredKey,
        sessionId,
        'agents',
        'main',
        'wire.jsonl',
      )
      try {
        if ((await stat(direct)).isFile()) return direct
      } catch {
        // Fall through to scanning workspace folders under sessionsRoot.
      }
    }
    let workspaces
    try {
      workspaces = await readdir(sessionsRoot, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ws of workspaces) {
      if (!ws.isDirectory() && !ws.isSymbolicLink()) continue
      if (ws.name === preferredKey) continue
      const candidate = path.join(sessionsRoot, ws.name, sessionId, 'agents', 'main', 'wire.jsonl')
      try {
        if ((await stat(candidate)).isFile()) return candidate
      } catch {
        continue
      }
    }
  }
  return null
}

function readBudgetLimits(raw: unknown): {
  tokenBudget?: number | null
  turnBudget?: number | null
  wallClockBudgetMs?: number | null
} | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const tokenBudget = nonNegNum(rec.tokenBudget)
  const turnBudget = nonNegNum(rec.turnBudget)
  const wallClockBudgetMs = nonNegNum(rec.wallClockBudgetMs)
  return {
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    ...(turnBudget !== undefined ? { turnBudget } : {}),
    ...(wallClockBudgetMs !== undefined ? { wallClockBudgetMs } : {}),
  }
}

interface WireGoalAccumulator {
  goalId: string | null
  objective: string
  completionCriterion: string | null
  criteria: SessionGoalCriterion[]
  status: SessionGoalStatus
  turnsUsed: number
  tokensUsed: number
  wallClockMs: number
  wallClockResumedAt: number | null
  budgetLimits: {
    tokenBudget?: number | null
    turnBudget?: number | null
    wallClockBudgetMs?: number | null
  }
  terminalReason: string | null
  actor: SessionGoalActor | null
  updatedAt?: number
}

function finalizeGoal(acc: WireGoalAccumulator): SessionGoal {
  const budget = computeGoalBudget(acc.budgetLimits, {
    tokensUsed: acc.tokensUsed,
    turnsUsed: acc.turnsUsed,
    wallClockMs: acc.wallClockMs,
  })
  return {
    goalId: acc.goalId,
    objective: acc.objective,
    completionCriterion: acc.completionCriterion,
    ...(acc.criteria.length > 0 ? { criteria: acc.criteria } : {}),
    status: acc.status,
    turnsUsed: acc.turnsUsed,
    tokensUsed: acc.tokensUsed,
    wallClockMs: acc.wallClockMs,
    ...(acc.status === 'active' && acc.wallClockResumedAt !== null
      ? { wallClockResumedAt: acc.wallClockResumedAt }
      : {}),
    budget,
    terminalReason: acc.terminalReason,
    actor: acc.actor,
    ...(acc.updatedAt !== undefined ? { updatedAt: acc.updatedAt } : {}),
  }
}

/** Replays durable goal records from Kimi Code `wire.jsonl` lines into the latest `SessionGoal`. */
export function foldKimiWireLines(lines: Iterable<string>): {
  goal: SessionGoal | null
  turnActive: boolean
} {
  let state: WireGoalAccumulator | null = null
  let openTurns = 0
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let rec: Record<string, unknown> | null
    try {
      rec = asRecord(JSON.parse(trimmed))
    } catch {
      continue
    }
    if (!rec || typeof rec.type !== 'string') continue
    const time = nonNegNum(rec.time)
    switch (rec.type) {
      case 'turn.prompt':
        openTurns += 1
        break
      case 'turn.ended':
        openTurns = Math.max(0, openTurns - 1)
        break
      case 'goal.create': {
        const objective = nonEmptyString(rec.objective)
        if (!objective) break
        const completionCriterion = nonEmptyString(rec.completionCriterion)
        const status: SessionGoalStatus = isSessionGoalStatus(rec.status) ? rec.status : 'active'
        const wallClockResumedAt =
          status === 'active' ? (nonNegNum(rec.wallClockResumedAt) ?? time ?? null) : null
        state = {
          goalId: nonEmptyString(rec.goalId),
          objective,
          completionCriterion,
          criteria: parseGoalCriteria(completionCriterion),
          status,
          turnsUsed: 0,
          tokensUsed: 0,
          wallClockMs: 0,
          wallClockResumedAt,
          budgetLimits: readBudgetLimits(rec.budgetLimits) ?? {},
          terminalReason: null,
          actor: isSessionGoalActor(rec.actor) ? rec.actor : null,
          ...(time !== undefined ? { updatedAt: time } : {}),
        }
        break
      }
      case 'goal.update': {
        if (!state) break
        const objective = nonEmptyString(rec.objective)
        if (objective !== null) state.objective = objective
        const completionCriterion = nonEmptyString(rec.completionCriterion)
        if (completionCriterion !== null) {
          state.completionCriterion = completionCriterion
          state.criteria = parseGoalCriteria(completionCriterion)
        }
        const turnsUsed = nonNegNum(rec.turnsUsed)
        if (turnsUsed !== undefined) state.turnsUsed = turnsUsed
        const tokensUsed = nonNegNum(rec.tokensUsed)
        if (tokensUsed !== undefined) state.tokensUsed = tokensUsed
        const wallClockMs = nonNegNum(rec.wallClockMs)
        if (wallClockMs !== undefined) state.wallClockMs = wallClockMs
        const budgetLimits = readBudgetLimits(rec.budgetLimits)
        if (budgetLimits) state.budgetLimits = { ...state.budgetLimits, ...budgetLimits }
        if (isSessionGoalActor(rec.actor)) state.actor = rec.actor
        if (isSessionGoalStatus(rec.status)) {
          state.status = rec.status
          state.terminalReason = rec.status === 'active' ? null : nonEmptyString(rec.reason)
          state.wallClockResumedAt =
            rec.status === 'active' ? (nonNegNum(rec.wallClockResumedAt) ?? time ?? null) : null
        } else if (state.status === 'active') {
          const resumed = nonNegNum(rec.wallClockResumedAt)
          if (resumed !== undefined) state.wallClockResumedAt = resumed
        }
        if (time !== undefined) state.updatedAt = time
        break
      }
      case 'goal.account_usage': {
        if (!state) break
        const tokensUsed = nonNegNum(rec.tokensUsed)
        if (tokensUsed !== undefined) state.tokensUsed = tokensUsed
        const wallClockMs = nonNegNum(rec.wallClockMs)
        if (wallClockMs !== undefined) state.wallClockMs = wallClockMs
        if (time !== undefined) state.updatedAt = time
        break
      }
      case 'goal.continuation': {
        if (!state) break
        const turnsUsed = nonNegNum(rec.turnsUsed)
        if (turnsUsed !== undefined) state.turnsUsed = turnsUsed
        if (time !== undefined) state.updatedAt = time
        break
      }
      case 'goal.clear':
      case 'forked':
        state = null
        break
      default:
        break
    }
  }
  return { goal: state ? finalizeGoal(state) : null, turnActive: openTurns > 0 }
}

/** Reads Kimi Code's `wire.jsonl` and returns its folded goal snapshot. */
export async function readKimiWireGoal(wirePath: string): Promise<KimiWireGoalSnapshot | null> {
  let raw: string
  try {
    raw = await readFile(wirePath, 'utf8')
  } catch {
    return null
  }
  const { goal, turnActive } = foldKimiWireLines(raw.split('\n'))
  return { goal, wirePath, turnActive }
}

/**
 * Appends one durable JSONL record (e.g. `goal.update` or `goal.clear`) to Kimi Code's `wire.jsonl`.
 * Callers must only write while the session is closed or inactive so Kimi adopts it cleanly on resume.
 */
export async function appendKimiWireGoalRecord(
  wirePath: string,
  record: Record<string, unknown>,
): Promise<void> {
  let prefix = ''
  try {
    const info = await stat(wirePath)
    if (info.size > 0) {
      const handle = await open(wirePath, 'r')
      try {
        const tail = Buffer.alloc(1)
        const { bytesRead } = await handle.read(tail, 0, 1, info.size - 1)
        if (bytesRead === 1 && tail[0] !== 0x0a) prefix = '\n'
      } finally {
        await handle.close()
      }
    }
  } catch {
    // Let appendFile report any access error if the file does not exist.
  }
  await appendFile(wirePath, `${prefix}${JSON.stringify(record)}\n`, 'utf8')
}

/** Identifies Kimi Code native goal tool calls from ACP `tool_call` / `tool_call_update` payloads. */
export function identifyKimiGoalTool(
  title: string | null | undefined,
  rawInput: unknown,
): KimiGoalToolName | null {
  const cleanTitle = title?.trim() ?? ''
  if (
    cleanTitle === 'CreateGoal' ||
    cleanTitle === 'Creating a goal' ||
    /^CreateGoal\b/i.test(cleanTitle)
  ) {
    return 'CreateGoal'
  }
  if (
    cleanTitle === 'GetGoal' ||
    cleanTitle === 'Reading the current goal' ||
    /^GetGoal\b/i.test(cleanTitle)
  ) {
    return 'GetGoal'
  }
  if (
    cleanTitle === 'UpdateGoal' ||
    cleanTitle.startsWith('Setting goal status') ||
    /^UpdateGoal\b/i.test(cleanTitle)
  ) {
    return 'UpdateGoal'
  }
  if (
    cleanTitle === 'SetGoalBudget' ||
    cleanTitle.startsWith('Setting goal budget') ||
    /^SetGoalBudget\b/i.test(cleanTitle)
  ) {
    return 'SetGoalBudget'
  }
  const input = asRecord(rawInput)
  if (input && typeof input.objective === 'string' && 'completionCriterion' in input) {
    return 'CreateGoal'
  }
  return null
}

function parseBudgetObject(
  raw: unknown,
  used: { tokensUsed: number; turnsUsed: number; wallClockMs: number },
): SessionGoalBudget {
  const rec = asRecord(raw)
  return computeGoalBudget(
    {
      tokenBudget: nonNegNum(rec?.tokenBudget) ?? null,
      turnBudget: nonNegNum(rec?.turnBudget) ?? null,
      wallClockBudgetMs: nonNegNum(rec?.wallClockBudgetMs) ?? null,
    },
    used,
  )
}

function parseCriteriaField(
  rawCriteria: unknown,
  completionCriterion: string | null,
): SessionGoalCriterion[] {
  if (Array.isArray(rawCriteria)) {
    const out: SessionGoalCriterion[] = []
    for (const item of rawCriteria) {
      if (typeof item === 'string' && item.trim()) {
        out.push({ text: item.trim() })
      } else {
        const rec = asRecord(item)
        const text = nonEmptyString(rec?.text ?? rec?.content ?? rec?.label)
        if (!text) continue
        const completed =
          typeof rec?.completed === 'boolean'
            ? rec.completed
            : typeof rec?.done === 'boolean'
              ? rec.done
              : undefined
        out.push(completed !== undefined ? { text, completed } : { text })
      }
    }
    if (out.length > 0) return out
  }
  return parseGoalCriteria(completionCriterion)
}

/** Parses Kimi Code's `{ goal: ... | null }` tool JSON or direct goal object into `SessionGoal | null`. */
export function parseKimiGoalPayload(
  raw: unknown,
  now: number,
  prev?: SessionGoal | null,
): { matched: true; goal: SessionGoal | null } | { matched: false } {
  let value: unknown = raw
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed.startsWith('{')) return { matched: false }
    try {
      value = JSON.parse(trimmed)
    } catch {
      return { matched: false }
    }
  }
  const rec = asRecord(value)
  if (!rec) return { matched: false }
  if ('goal' in rec) {
    if (rec.goal === null) return { matched: true, goal: null }
    const inner = asRecord(rec.goal)
    if (!inner) return { matched: false }
    const parsed = parseGoalRecord(inner, now, prev)
    return parsed ? { matched: true, goal: parsed } : { matched: false }
  }
  const parsed = parseGoalRecord(rec, now, prev)
  return parsed ? { matched: true, goal: parsed } : { matched: false }
}

function parseGoalRecord(
  rec: Record<string, unknown>,
  now: number,
  prev?: SessionGoal | null,
): SessionGoal | null {
  const objective = nonEmptyString(rec.objective)
  if (!objective || !isSessionGoalStatus(rec.status)) return null
  const turnsUsed = nonNegNum(rec.turnsUsed) ?? prev?.turnsUsed ?? 0
  const tokensUsed = nonNegNum(rec.tokensUsed) ?? prev?.tokensUsed ?? 0
  const wallClockMs = nonNegNum(rec.wallClockMs) ?? prev?.wallClockMs ?? 0
  const completionCriterion = nonEmptyString(rec.completionCriterion)
  const criteria = parseCriteriaField(rec.criteria, completionCriterion)
  const budget = parseBudgetObject(rec.budget ?? rec.budgetLimits, {
    tokensUsed,
    turnsUsed,
    wallClockMs,
  })
  const status = rec.status
  const wallClockResumedAt =
    status === 'active'
      ? (nonNegNum(rec.wallClockResumedAt) ??
        (prev?.status === 'active' ? prev.wallClockResumedAt : null) ??
        now)
      : null
  return {
    goalId: nonEmptyString(rec.goalId) ?? prev?.goalId ?? null,
    objective,
    completionCriterion,
    ...(criteria.length > 0 ? { criteria } : {}),
    status,
    turnsUsed,
    tokensUsed,
    wallClockMs,
    ...(wallClockResumedAt !== null ? { wallClockResumedAt } : {}),
    budget,
    terminalReason:
      status === 'active' ? null : (nonEmptyString(rec.terminalReason ?? rec.reason) ?? null),
    actor: isSessionGoalActor(rec.actor) ? rec.actor : (prev?.actor ?? null),
    updatedAt: nonNegNum(rec.time ?? rec.updatedAt) ?? now,
  }
}

/** Parses non-standard ACP `session/update` notifications carrying `goal.update` / `goal.clear`. */
export function parseKimiGoalNotification(
  rawUpdate: unknown,
  now = Date.now(),
): KimiGoalNotification | null {
  const rec = asRecord(rawUpdate)
  if (!rec) return null
  const kind =
    typeof rec.sessionUpdate === 'string'
      ? rec.sessionUpdate
      : typeof rec.type === 'string'
        ? rec.type
        : null
  if (kind === 'goal.clear' || kind === 'goal_clear') {
    return { kind: 'clear' }
  }
  if (
    kind !== 'goal.update' &&
    kind !== 'goal_update' &&
    kind !== 'goal.create' &&
    kind !== 'goal_create'
  ) {
    return null
  }
  const full = parseKimiGoalPayload(rec.snapshot ?? rec.goal ?? rec, now)
  if (full.matched) {
    return full.goal === null ? { kind: 'clear' } : { kind: 'update', goal: full.goal }
  }
  const status = isSessionGoalStatus(rec.status) ? rec.status : undefined
  const objective = nonEmptyString(rec.objective) ?? undefined
  const completionCriterion =
    'completionCriterion' in rec ? nonEmptyString(rec.completionCriterion) : undefined
  const reason = nonEmptyString(rec.reason ?? rec.terminalReason)
  const turnsUsed = nonNegNum(rec.turnsUsed)
  const tokensUsed = nonNegNum(rec.tokensUsed)
  const wallClockMs = nonNegNum(rec.wallClockMs)
  const wallClockResumedAt = nonNegNum(rec.wallClockResumedAt)
  const budgetLimits = readBudgetLimits(rec.budgetLimits ?? rec.budget) ?? undefined
  const actor = isSessionGoalActor(rec.actor) ? rec.actor : undefined
  const updatedAt = nonNegNum(rec.time ?? rec.updatedAt) ?? now
  if (
    status === undefined &&
    objective === undefined &&
    turnsUsed === undefined &&
    tokensUsed === undefined &&
    wallClockMs === undefined &&
    budgetLimits === undefined
  ) {
    return null
  }
  return {
    kind: 'update',
    patch: {
      ...(nonEmptyString(rec.goalId) ? { goalId: nonEmptyString(rec.goalId) } : {}),
      ...(objective !== undefined ? { objective } : {}),
      ...(completionCriterion !== undefined ? { completionCriterion } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(reason !== null ? { reason } : {}),
      ...(turnsUsed !== undefined ? { turnsUsed } : {}),
      ...(tokensUsed !== undefined ? { tokensUsed } : {}),
      ...(wallClockMs !== undefined ? { wallClockMs } : {}),
      ...(wallClockResumedAt !== undefined ? { wallClockResumedAt } : {}),
      ...(budgetLimits !== undefined ? { budgetLimits } : {}),
      ...(actor !== undefined ? { actor } : {}),
      updatedAt,
    },
  }
}

function applyBudgetToolInput(
  prev: SessionGoal,
  rawInput: unknown,
  now: number,
): SessionGoal | null {
  const input = asRecord(rawInput)
  if (!input) return null
  const value = typeof input.value === 'number' && Number.isFinite(input.value) ? input.value : null
  const unit = typeof input.unit === 'string' ? input.unit : null
  if (value === null || value <= 0 || !unit) return null
  const limits = {
    tokenBudget: prev.budget.tokenBudget,
    turnBudget: prev.budget.turnBudget,
    wallClockBudgetMs: prev.budget.wallClockBudgetMs,
  }
  if (unit === 'turns') limits.turnBudget = Math.max(1, Math.round(value))
  else if (unit === 'tokens') limits.tokenBudget = Math.max(1, Math.round(value))
  else if (unit === 'milliseconds') limits.wallClockBudgetMs = Math.round(value)
  else if (unit === 'seconds') limits.wallClockBudgetMs = Math.round(value * 1_000)
  else if (unit === 'minutes') limits.wallClockBudgetMs = Math.round(value * 60_000)
  else if (unit === 'hours') limits.wallClockBudgetMs = Math.round(value * 3_600_000)
  else return null
  return {
    ...cloneSessionGoal(prev),
    budget: computeGoalBudget(limits, {
      tokensUsed: prev.tokensUsed,
      turnsUsed: prev.turnsUsed,
      wallClockMs: prev.wallClockMs,
    }),
    updatedAt: now,
  }
}

function extractTextFromUpdate(update: acp.ToolCall | acp.ToolCallUpdate): string | null {
  if (typeof update.rawOutput === 'string' && update.rawOutput.trim()) return update.rawOutput
  const content = update.content
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const item of content) {
    if (item.type === 'content' && item.content.type === 'text' && item.content.text) {
      parts.push(item.content.text)
    }
  }
  return parts.length > 0 ? parts.join('\n') : null
}

interface SessionGoalTrack {
  cwd: string | null
  wirePath: string | null
  goal: SessionGoal | null
  tools: Map<string, TrackedToolCall>
  inAutonomousTurn: boolean
  pollTimer: ReturnType<typeof setInterval> | null
  syncTimer: ReturnType<typeof setTimeout> | null
  syncing: boolean
  /** Monotonic state generation; bumped on every authoritative goal publish or cwd reset. */
  syncGeneration: number
  /** Pending refresh source requested while `syncing` is true so concurrent refreshes run next. */
  pendingSyncSource: 'wire' | 'event' | null
  syncPromise: Promise<void> | null
}

export interface KimiGoalTrackerDeps {
  env?: Env
  home?: string
  platform?: Platform
  now?: () => number
  targetOf: (sessionId: string) => SessionTarget | undefined
  /** Optional overrides for deterministic wire discovery and reads in tests. */
  findWireFile?: typeof findKimiWireFile
  readWireGoal?: typeof readKimiWireGoal
}

/**
 * Tracks Kimi Code native goals across ACP tool calls, optional direct `goal.update` notifications,
 * and Kimi's durable `wire.jsonl`, and bridges autonomous continuation turns into `agentTurn`.
 */
export class KimiGoalTracker {
  private readonly sessions = new Map<string, SessionGoalTrack>()
  private readonly now: () => number
  private readonly findWireFile: typeof findKimiWireFile
  private readonly readWireGoal: typeof readKimiWireGoal

  constructor(private readonly deps: KimiGoalTrackerDeps) {
    this.now = deps.now ?? Date.now
    this.findWireFile = deps.findWireFile ?? findKimiWireFile
    this.readWireGoal = deps.readWireGoal ?? readKimiWireGoal
  }

  private trackOf(sessionId: string): SessionGoalTrack {
    let track = this.sessions.get(sessionId)
    if (!track) {
      track = {
        cwd: null,
        wirePath: null,
        goal: null,
        tools: new Map(),
        inAutonomousTurn: false,
        pollTimer: null,
        syncTimer: null,
        syncing: false,
        syncGeneration: 0,
        pendingSyncSource: null,
        syncPromise: null,
      }
      this.sessions.set(sessionId, track)
    }
    return track
  }

  onSessionOpened(sessionId: string, cwd: string): void {
    const track = this.trackOf(sessionId)
    if (track.cwd !== cwd) {
      track.cwd = cwd
      track.wirePath = null
      track.syncGeneration += 1
    }
    void this.syncFromWire(sessionId, 'wire')
  }

  onPromptEnd(sessionId: string): void {
    const track = this.sessions.get(sessionId)
    if (!track) return
    void this.syncFromWire(sessionId, 'wire')
    if (track.syncTimer) clearTimeout(track.syncTimer)
    track.syncTimer = setTimeout(() => {
      track.syncTimer = null
      void this.syncFromWire(sessionId, 'wire')
    }, POST_PROMPT_SYNC_DELAY_MS)
    track.syncTimer.unref?.()
  }

  onNotification(sessionId: string, notification: KimiGoalNotification): void {
    const track = this.trackOf(sessionId)
    const target = this.deps.targetOf(sessionId)
    if (notification.kind === 'clear') {
      this.publishGoal(sessionId, track, null, 'event', target)
      return
    }
    if (notification.goal) {
      this.publishGoal(sessionId, track, notification.goal, 'event', target)
      return
    }
    const patch = notification.patch
    if (!patch || !track.goal) return
    const nextStatus = patch.status ?? track.goal.status
    const nextTurns = patch.turnsUsed ?? track.goal.turnsUsed
    const nextTokens = patch.tokensUsed ?? track.goal.tokensUsed
    const nextWall = patch.wallClockMs ?? track.goal.wallClockMs
    const completionCriterion =
      patch.completionCriterion !== undefined
        ? patch.completionCriterion
        : track.goal.completionCriterion
    const criteria =
      patch.completionCriterion !== undefined
        ? parseGoalCriteria(completionCriterion)
        : (track.goal.criteria ?? [])
    const limits = {
      tokenBudget: patch.budgetLimits?.tokenBudget ?? track.goal.budget.tokenBudget,
      turnBudget: patch.budgetLimits?.turnBudget ?? track.goal.budget.turnBudget,
      wallClockBudgetMs:
        patch.budgetLimits?.wallClockBudgetMs ?? track.goal.budget.wallClockBudgetMs,
    }
    const next: SessionGoal = {
      ...cloneSessionGoal(track.goal),
      ...(patch.goalId !== undefined ? { goalId: patch.goalId } : {}),
      ...(patch.objective !== undefined ? { objective: patch.objective } : {}),
      completionCriterion,
      ...(criteria.length > 0 ? { criteria } : {}),
      status: nextStatus,
      turnsUsed: nextTurns,
      tokensUsed: nextTokens,
      wallClockMs: nextWall,
      wallClockResumedAt:
        nextStatus === 'active'
          ? (patch.wallClockResumedAt ?? track.goal.wallClockResumedAt ?? this.now())
          : null,
      budget: computeGoalBudget(limits, {
        tokensUsed: nextTokens,
        turnsUsed: nextTurns,
        wallClockMs: nextWall,
      }),
      terminalReason:
        nextStatus === 'active'
          ? null
          : patch.reason !== undefined
            ? patch.reason
            : track.goal.terminalReason,
      actor: patch.actor !== undefined ? patch.actor : track.goal.actor,
      updatedAt: patch.updatedAt ?? this.now(),
    }
    this.publishGoal(sessionId, track, next, 'event', target)
  }

  onUpdate(
    sessionId: string,
    update: acp.SessionUpdate,
    target: SessionTarget,
    replaying: boolean,
    prompting: boolean,
  ): void {
    const track = this.trackOf(sessionId)

    // Bridge autonomous goal continuation turns streamed outside an active `session/prompt`.
    if (!replaying && !prompting && track.goal?.status === 'active') {
      if (
        !track.inAutonomousTurn &&
        (update.sessionUpdate === 'agent_message_chunk' ||
          update.sessionUpdate === 'agent_thought_chunk' ||
          update.sessionUpdate === 'tool_call')
      ) {
        track.inAutonomousTurn = true
        this.emitEffects(target, [{ kind: 'agentTurn', phase: 'started' }])
      } else if (track.inAutonomousTurn && update.sessionUpdate === 'usage_update') {
        track.inAutonomousTurn = false
        this.emitEffects(target, [
          {
            kind: 'agentTurn',
            phase: 'ended',
            result: { stopReason: 'end_turn', tokens: null, models: [] },
          },
        ])
        void this.syncFromWire(sessionId, 'wire')
      }
    }

    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return

    const identified = identifyKimiGoalTool(update.title, update.rawInput)
    const existing = track.tools.get(update.toolCallId)
    const tool = identified ?? existing?.tool ?? null
    if (!tool) return

    const rawInput = update.rawInput !== undefined ? update.rawInput : existing?.rawInput
    track.tools.set(update.toolCallId, { tool, rawInput })

    if (update.status !== 'completed') {
      if (update.status === 'failed') track.tools.delete(update.toolCallId)
      return
    }
    track.tools.delete(update.toolCallId)

    const outputRaw = update.rawOutput ?? extractTextFromUpdate(update)
    const now = this.now()
    if (tool === 'CreateGoal' || tool === 'GetGoal') {
      const parsed = parseKimiGoalPayload(outputRaw, now, track.goal)
      if (parsed.matched) {
        this.publishGoal(sessionId, track, parsed.goal, replaying ? 'wire' : 'tool', target)
      }
      if (!replaying) void this.syncFromWire(sessionId, 'wire')
      return
    }

    if (tool === 'UpdateGoal') {
      const status = asRecord(rawInput)?.status
      if (isSessionGoalStatus(status) && track.goal) {
        const next: SessionGoal = {
          ...cloneSessionGoal(track.goal),
          status,
          wallClockResumedAt: status === 'active' ? now : null,
          terminalReason: status === 'active' ? null : track.goal.terminalReason,
          actor: 'model',
          updatedAt: now,
        }
        this.publishGoal(sessionId, track, next, replaying ? 'wire' : 'tool', target)
      }
      if (!replaying) void this.syncFromWire(sessionId, 'wire')
      return
    }

    if (tool === 'SetGoalBudget') {
      if (track.goal) {
        const updated = applyBudgetToolInput(track.goal, rawInput, now)
        if (updated) {
          this.publishGoal(sessionId, track, updated, replaying ? 'wire' : 'tool', target)
        }
      }
      if (!replaying) void this.syncFromWire(sessionId, 'wire')
    }
  }

  async syncFromWire(sessionId: string, source: 'wire' | 'event' = 'wire'): Promise<void> {
    const track = this.sessions.get(sessionId)
    if (!track) return
    if (track.syncing) {
      track.pendingSyncSource =
        track.pendingSyncSource === 'event' || source === 'event' ? 'event' : 'wire'
      return track.syncPromise ?? undefined
    }
    const run = this.drainWireSync(sessionId, track, source)
    track.syncPromise = run
    try {
      await run
    } finally {
      if (track.syncPromise === run) track.syncPromise = null
    }
  }

  private async drainWireSync(
    sessionId: string,
    track: SessionGoalTrack,
    initialSource: 'wire' | 'event',
  ): Promise<void> {
    let nextSource: 'wire' | 'event' | null = initialSource
    track.syncing = true
    try {
      while (nextSource !== null) {
        const currentSource = nextSource
        nextSource = null
        const generation = track.syncGeneration
        const cwdAtStart = track.cwd
        const wirePath =
          track.wirePath ??
          (await this.findWireFile({
            acpSessionId: sessionId,
            cwd: cwdAtStart,
            env: this.deps.env,
            home: this.deps.home,
            platform: this.deps.platform,
          }))
        if (this.sessions.get(sessionId) !== track) return
        if (wirePath && track.cwd === cwdAtStart) track.wirePath = wirePath
        if (wirePath && track.syncGeneration === generation) {
          const snapshot = await this.readWireGoal(wirePath)
          if (this.sessions.get(sessionId) !== track) return
          if (snapshot && track.syncGeneration === generation) {
            const target = this.deps.targetOf(sessionId)
            if (
              track.inAutonomousTurn &&
              !snapshot.turnActive &&
              snapshot.goal?.status !== 'active'
            ) {
              track.inAutonomousTurn = false
              if (target) {
                this.emitEffects(target, [
                  {
                    kind: 'agentTurn',
                    phase: 'ended',
                    result: {
                      stopReason: snapshot.goal?.status === 'paused' ? 'cancelled' : 'end_turn',
                      tokens: null,
                      models: [],
                    },
                  },
                ])
              }
            }
            this.publishGoal(sessionId, track, snapshot.goal, currentSource, target)
          }
        }
        if (this.sessions.get(sessionId) !== track) return
        if (track.pendingSyncSource !== null) {
          nextSource = track.pendingSyncSource
          track.pendingSyncSource = null
        }
      }
    } finally {
      track.syncing = false
    }
  }

  private publishGoal(
    sessionId: string,
    track: SessionGoalTrack,
    goal: SessionGoal | null,
    source: 'tool' | 'event' | 'wire',
    target?: SessionTarget,
  ): void {
    track.syncGeneration += 1
    track.goal = goal ? cloneSessionGoal(goal) : null
    this.syncPolling(sessionId, track)
    if (!target) return
    this.emitEffects(target, [{ kind: 'goal', goal: track.goal, source }])
  }

  private syncPolling(sessionId: string, track: SessionGoalTrack): void {
    const shouldPoll = track.goal?.status === 'active'
    if (shouldPoll && !track.pollTimer) {
      track.pollTimer = setInterval(() => {
        void this.syncFromWire(sessionId, 'wire')
      }, ACTIVE_WIRE_POLL_MS)
      track.pollTimer.unref?.()
    } else if (!shouldPoll && track.pollTimer) {
      clearInterval(track.pollTimer)
      track.pollTimer = null
    }
  }

  private emitEffects(target: SessionTarget, effects: MapperEffect[]): void {
    if (effects.length === 0) return
    target.apply({ patches: [], effects })
  }

  forget(sessionId: string): void {
    const track = this.sessions.get(sessionId)
    if (!track) return
    if (track.pollTimer) clearInterval(track.pollTimer)
    if (track.syncTimer) clearTimeout(track.syncTimer)
    this.sessions.delete(sessionId)
  }

  stop(): void {
    for (const id of [...this.sessions.keys()]) this.forget(id)
  }
}

export function createKimiGoalTracker(
  hooks: { agentId?: AgentId; env?: Env; home?: string; platform?: Platform },
  targetOf: (sessionId: string) => SessionTarget | undefined,
  closed: Promise<void>,
): KimiGoalTracker | null {
  if (hooks.agentId === undefined || harnessOf(hooks.agentId) !== 'kimi') return null
  const tracker = new KimiGoalTracker({
    env: hooks.env,
    home: hooks.home,
    platform: hooks.platform,
    targetOf,
  })
  void closed.then(() => tracker.stop())
  return tracker
}

export function tryDeliverKimiGoalUpdate(
  tracker: KimiGoalTracker | null,
  sessionId: string | null,
  rawUpdate: unknown,
): boolean {
  if (!tracker || !sessionId) return false
  const note = parseKimiGoalNotification(rawUpdate)
  if (!note) return false
  tracker.onNotification(sessionId, note)
  return true
}
