// Google Antigravity（agy）Swarm 只读观测、无盘降级与 CLI 死文案剥离引擎。
//
// 安全铁律：本模块严格只读，绝不向 `~/.gemini/...` 写入或修改任何文件。
// 优先通过 fs.watch + 防抖 + 轮询兜底读取 `<geminiDir>/<appDataDir>/brain/<coordinatorId>/.system_generated/swarm/`；
// 当磁盘目录不存在（远端执行、历史回放或测试场景）时，根据观测到的 ACP 工具调用合成 `source: 'acp_fallback'` 快照。

import type { FSWatcher } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import {
  DEFAULT_SWARM_CHANNEL,
  deriveSwarmOverview,
  deriveSwarmStatus,
  inferSwarmMemberRole,
  inferSwarmNaiveOffsetFromCreatedAt,
  inferSwarmNaiveTimezoneOffsetMs,
  inferSwarmPostKind,
  normalizeSwarmWorkspaceMode,
  parseNaiveSwarmTimestampAsUtc,
  parseSwarmMentions,
  parseSwarmRefs,
  swarmPostMentionsMember,
  type SwarmExplicitOverview,
  type SwarmMember,
  type SwarmMemberRole,
  type SwarmMemberState,
  type SwarmPost,
  type SwarmSnapshot,
  type SwarmWorkspaceMode,
} from '@shared/swarm'
import {
  agyGeminiDir,
  DEFAULT_AGY_APP_DATA_DIR,
  isSafeAgyAppDataDir,
  isSafeAgySessionId,
} from './agy-store'
import { watchUntilGone } from '../watch-until-gone'

/** 默认文件系统变更防抖窗口（毫秒）。 */
export const DEFAULT_SWARM_DEBOUNCE_MS = 200
/** 默认轮询兜底间隔（毫秒）。 */
export const DEFAULT_SWARM_POLL_MS = 1_000
/** A file that stays broken is then taken as it is. */
const MAX_TORN_READS = 5

const SWARM_TOOL_NAMES: ReadonlySet<string> = new Set([
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
])

const OPTIONAL_OVERVIEW_FILES = ['plan.json', 'overview.json', 'pane.json'] as const
const SUMMARY_MAX_CHARS = 100

/** 外部提供的成员运行态回调结果（通常结合 Kettu 正在运行的 prompt 与 SQLite/AgySubagents 状态）。 */
export interface AgySwarmMemberRuntime {
  running: boolean
  /** True when Kettu currently has a direct `session/prompt` in flight for this member. */
  directPrompting?: boolean
  killed?: boolean
  quotaPaused?: boolean
}

/** 磁盘单次读取的配置选项。 */
export interface ReadAgySwarmOptions {
  home?: string
  appDataDir?: string
  sessionIdFor?: (conversationId: string) => string | null
  memberRuntimeState?: (
    conversationId: string,
    coordinatorSessionId: string,
  ) => AgySwarmMemberRuntime | null
}

/** `AgySwarm` 引擎与 `AcpConnection` 之间的宿主回调接口。 */
export interface AgySwarmHost {
  home?: string
  appDataDirOf?: (coordinatorSessionId: string) => string | undefined
  rootOf?: (sessionId: string) => string
  sessionIdFor?: (conversationId: string) => string | null
  memberRuntimeState?: (
    conversationId: string,
    coordinatorSessionId: string,
  ) => AgySwarmMemberRuntime | null
  onSnapshot: (coordinatorSessionId: string, snapshot: SwarmSnapshot) => void
  /** Invoked when a non-coordinator member's disk state transitions from waiting to working. */
  onMemberDiskWake?: (coordinatorSessionId: string, conversationIds: readonly string[]) => void
  log?: (level: 'info' | 'warn', message: string) => void
  debounceMs?: number
  pollMs?: number
}

interface FallbackMemberRecord {
  name: string
  conversationId: string
  model: string | null
  workspaceMode: SwarmWorkspaceMode
  state: SwarmMemberState
  summary?: string
}

interface FallbackState {
  title: string
  createdAt: string | null
  members: Map<string, FallbackMemberRecord>
  posts: SwarmPost[]
  seenPostKeys: Set<string>
  nextSeq: number
  dirty: boolean
}

interface SessionSwarmTracker {
  coordinatorId: string
  /** 是否观测到 swarm 工具调用或已发现磁盘目录。 */
  active: boolean
  /** Coordinator 或任一子成员当前是否处于活跃 prompt 中。 */
  prompting: boolean
  /** 一旦从磁盘成功读出过快照，就始终以磁盘为权威源，避免回退为降级快照。 */
  hasDiskSnapshot: boolean
  watchedDir: string | null
  watcher: FSWatcher | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  pollTimer: ReturnType<typeof setTimeout> | null
  /** The disk read in progress. */
  currentRead: Promise<void> | null
  /** The read that starts right after `currentRead`, shared by every `refresh()` made meanwhile. */
  nextRead: Promise<void> | null
  rereadRequested: boolean
  /** Reads in a row that found members.json half written. */
  tornReads: number
  lastSignature: string | null
  lastSnapshot: SwarmSnapshot | null
  lastDiskStatesById: Map<string, SwarmMemberState>
  lastDiskStatesByName: Map<string, SwarmMemberState>
  fallback: FallbackState
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : null
}

function nonNegInt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value)
  }
  return 0
}

function oneLineSummary(value: string): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  const chars = [...collapsed]
  if (chars.length <= SUMMARY_MAX_CHARS) return collapsed
  return `${chars.slice(0, SUMMARY_MAX_CHARS).join('').trimEnd()}…`
}

function toolNameOf(update: acp.ToolCallUpdate): string | null {
  const name = (update as { name?: unknown }).name
  if (typeof name === 'string') return name
  return update.title?.startsWith('Run ') ? update.title.slice('Run '.length) : null
}

function toolInputOf(update: acp.ToolCallUpdate): Record<string, unknown> | null {
  return asRecord(update.rawInput) ?? asRecord((update as { args?: unknown }).args)
}

/**
 * 定位指定 Coordinator 会话的只读 `.system_generated/swarm` 目录。
 * 复用 `agy-store.ts` 的路径安全校验；ID 或目录不合法时返回 null。
 */
export function agySwarmDir(
  coordinatorSessionId: string,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): string | null {
  if (!isSafeAgySessionId(coordinatorSessionId) || !isSafeAgyAppDataDir(appDataDir)) return null
  return path.join(
    agyGeminiDir(home),
    appDataDir,
    'brain',
    coordinatorSessionId,
    '.system_generated',
    'swarm',
  )
}

async function readOptionalJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(file, 'utf8')
    return asRecord(JSON.parse(raw))
  } catch {
    return null
  }
}

/** `torn` when the file is there but does not parse, as while its writer is still at it. */
async function readMembersJson(
  file: string,
): Promise<{ json: Record<string, unknown> | null; torn: boolean }> {
  const text = await readOptionalText(file)
  if (text === null) return { json: null, torn: false }
  try {
    return { json: asRecord(JSON.parse(text)), torn: false }
  } catch {
    return { json: null, torn: true }
  }
}

async function readOptionalText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return null
  }
}

async function readOptionalMtimeMs(file: string): Promise<number | null> {
  try {
    const info = await stat(file)
    return Number.isFinite(info.mtimeMs) ? info.mtimeMs : null
  } catch {
    return null
  }
}

/**
 * Normalizes timezone-naive datetime strings in `board.jsonl` posts into canonical UTC ISO-8601
 * strings so remote and cross-timezone clients share exact epochs.
 * Calibration order:
 * 1. Explicit UTC/offset `created_at` from `swarm.json` paired with the earliest naive post.
 * 2. `stat(board.jsonl).mtimeMs` paired with the latest naive post.
 * 3. Host local timezone fallback when neither anchor resolves a valid offset.
 * Timestamps already carrying `Z` / `+/-HH:MM` or short `HH:MM` clocks are left untouched.
 */
async function normalizeNaiveBoardPostTimes(
  posts: SwarmPost[],
  createdAt: string | null,
  boardFile: string,
): Promise<void> {
  let latestNaiveMs: number | null = null
  for (let i = posts.length - 1; i >= 0; i--) {
    const naiveMs = parseNaiveSwarmTimestampAsUtc(posts[i]!.time)
    if (naiveMs !== null) {
      latestNaiveMs = naiveMs
      break
    }
  }
  if (latestNaiveMs === null) return

  let offsetMs = inferSwarmNaiveOffsetFromCreatedAt(createdAt, posts)
  if (offsetMs === null) {
    const mtimeMs = await readOptionalMtimeMs(boardFile)
    if (mtimeMs !== null) {
      offsetMs = inferSwarmNaiveTimezoneOffsetMs(latestNaiveMs, mtimeMs, 'before')
    }
  }

  for (const post of posts) {
    const naiveUtcMs = parseNaiveSwarmTimestampAsUtc(post.time)
    if (naiveUtcMs === null) continue
    if (offsetMs !== null) {
      post.time = new Date(naiveUtcMs - offsetMs).toISOString()
    } else {
      const localMs = Date.parse(post.time.trim().replace(' ', 'T'))
      if (Number.isFinite(localMs)) {
        post.time = new Date(localMs).toISOString()
      }
    }
  }
}

/** 逐行容错解析 `board.jsonl`：跳过空行、半写行与损坏 JSON，永不抛错。 */
export function parseAgySwarmBoardJsonl(content: string): SwarmPost[] {
  const bySeq = new Map<number, SwarmPost>()
  const lines = content.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      // 半写行或截断尾行静默跳过，待下一次事件重读。
      continue
    }
    const row = asRecord(parsed)
    if (!row) continue
    const seq =
      typeof row.seq === 'number' && Number.isSafeInteger(row.seq) && row.seq > 0 ? row.seq : 0
    const agent = nonEmptyString(row.agent)
    if (seq <= 0 || !agent) continue
    const text = typeof row.text === 'string' ? row.text : ''
    const time = typeof row.time === 'string' ? row.time : ''
    const channel = nonEmptyString(row.channel) ?? DEFAULT_SWARM_CHANNEL
    const kind = inferSwarmPostKind(text, typeof row.kind === 'string' ? row.kind : null)
    bySeq.set(seq, {
      seq,
      agent,
      text,
      time,
      kind,
      channel,
      mentions: parseSwarmMentions(text),
      refs: parseSwarmRefs(text),
    })
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

function parseExplicitOverview(raw: Record<string, unknown> | null): SwarmExplicitOverview | null {
  if (!raw) return null
  const goalField = raw.goal
  let goal: SwarmExplicitOverview['goal']
  if (typeof goalField === 'string') {
    goal = goalField
  } else {
    const goalObj = asRecord(goalField)
    if (goalObj) {
      goal = {
        ...(typeof goalObj.title === 'string' ? { title: goalObj.title } : {}),
        ...(typeof goalObj.line === 'string' ? { line: goalObj.line } : {}),
      }
    }
  }
  const tasksRaw = asRecord(raw.tasks)
  let tasks: Record<string, string> | undefined
  if (tasksRaw) {
    const entries = Object.entries(tasksRaw).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== '',
    )
    if (entries.length > 0) tasks = Object.fromEntries(entries)
  }
  const parseGroupList = (value: unknown) => {
    if (!Array.isArray(value)) return undefined
    const out: Array<{
      id?: string
      title?: string
      goal?: string
      members?: string[]
      tasks?: string[]
    }> = []
    for (const item of value) {
      const rec = asRecord(item)
      if (!rec) continue
      const members = Array.isArray(rec.members)
        ? rec.members.filter((m): m is string => typeof m === 'string')
        : undefined
      const groupTasks = Array.isArray(rec.tasks)
        ? rec.tasks.filter((m): m is string => typeof m === 'string')
        : undefined
      out.push({
        ...(typeof rec.id === 'string' ? { id: rec.id } : {}),
        ...(typeof rec.title === 'string' ? { title: rec.title } : {}),
        ...(typeof rec.goal === 'string' ? { goal: rec.goal } : {}),
        ...(members ? { members } : {}),
        ...(groupTasks ? { tasks: groupTasks } : {}),
      })
    }
    return out.length > 0 ? out : undefined
  }
  const threads = parseGroupList(raw.threads)
  const streams = parseGroupList(raw.streams)
  if (!goal && !tasks && !threads && !streams) return null
  return {
    ...(goal !== undefined ? { goal } : {}),
    ...(tasks ? { tasks } : {}),
    ...(threads ? { threads } : {}),
    ...(streams ? { streams } : {}),
  }
}

function isWaitingOnBoard(
  raw: Record<string, unknown>,
  memberName: string,
  memberChannels: ReadonlySet<string>,
  posts: readonly SwarmPost[],
): boolean {
  const wakeMode = (nonEmptyString(raw.wake_mode) ?? '').toLowerCase()
  if (wakeMode === 'working') return false
  const waitSince = nonNegInt(raw.wait_since)
  const latestBoardSeq = posts.length > 0 ? posts[posts.length - 1]!.seq : 0
  if (waitSince <= 0 || latestBoardSeq <= 0) return false
  for (let i = posts.length - 1; i >= 0; i--) {
    const post = posts[i]!
    if (post.seq <= waitSince) break
    if (swarmPostMentionsMember(post, memberName, memberChannels)) return false
  }
  return true
}

function resolveMemberState(
  raw: Record<string, unknown>,
  role: SwarmMemberRole,
  memberName: string,
  memberChannels: ReadonlySet<string>,
  posts: readonly SwarmPost[],
  runtime: AgySwarmMemberRuntime | null,
): { state: SwarmMemberState; diskState: SwarmMemberState; quotaPaused: boolean } {
  const phase = (nonEmptyString(raw.phase) ?? '').toUpperCase()
  const desired = (nonEmptyString(raw.desired_state) ?? '').toUpperCase()
  const rawState = (nonEmptyString(raw.state) ?? '').toUpperCase()
  const wakeMode = (nonEmptyString(raw.wake_mode) ?? '').toLowerCase()
  const killed =
    raw.killed === true ||
    runtime?.killed === true ||
    phase === 'KILLED' ||
    desired === 'KILLED' ||
    rawState === 'KILLED'
  const quotaPaused =
    raw.quota_paused === true ||
    raw.quotaPaused === true ||
    runtime?.quotaPaused === true ||
    /QUOTA|RATE[_-]?LIMIT/.test(phase) ||
    /QUOTA|RATE[_-]?LIMIT/.test(desired)

  if (killed) return { state: 'killed', diskState: 'killed', quotaPaused: false }

  const stoppedOnDisk =
    phase === 'STOPPED' ||
    phase === 'EXITED' ||
    phase === 'OFFLINE' ||
    desired === 'STOPPED' ||
    desired === 'OFFLINE' ||
    rawState === 'STOPPED'

  const waitingOnDisk =
    quotaPaused ||
    phase === 'WAITING' ||
    phase === 'IDLE' ||
    phase === 'PARKED' ||
    phase === 'SLEEPING' ||
    phase === 'PAUSED' ||
    rawState === 'WAITING' ||
    rawState === 'IDLE'

  const waitingOnBoard = isWaitingOnBoard(raw, memberName, memberChannels, posts)
  const workingOnDisk =
    !stoppedOnDisk &&
    !waitingOnDisk &&
    !waitingOnBoard &&
    (wakeMode === 'working' || phase === 'RUNNING' || desired === 'RUNNING' || phase === 'WORKING')

  const diskState: SwarmMemberState = stoppedOnDisk
    ? 'stopped'
    : waitingOnDisk || waitingOnBoard
      ? 'waiting'
      : workingOnDisk
        ? 'working'
        : 'waiting'

  if (runtime?.directPrompting === true) {
    return { state: 'working', diskState, quotaPaused }
  }

  // For Swarm workers (non-coordinators), explicit disk waiting/stopped status or an unanswered
  // `swarm_wait` cursor (`wait_since`) overrides stale SQLite RUNNING status, unless `wake_mode`
  // explicitly marks the worker as `working`.
  if (role !== 'coordinator') {
    if (stoppedOnDisk) return { state: 'stopped', diskState, quotaPaused }
    if (waitingOnDisk || waitingOnBoard) {
      return { state: 'waiting', diskState, quotaPaused }
    }
  }

  if (runtime !== null) {
    if (runtime.running) return { state: 'working', diskState, quotaPaused }
    if (stoppedOnDisk) return { state: 'stopped', diskState, quotaPaused }
    return { state: 'waiting', diskState, quotaPaused }
  }

  return { state: diskState, diskState, quotaPaused }
}

interface DiskSwarmReadResult {
  snapshot: SwarmSnapshot
  diskStatesById: Map<string, SwarmMemberState>
  diskStatesByName: Map<string, SwarmMemberState>
  membersTorn: boolean
}

async function readAgySwarmFromDiskWithStates(
  coordinatorSessionId: string,
  options: ReadAgySwarmOptions = {},
): Promise<DiskSwarmReadResult | null> {
  const dir = agySwarmDir(
    coordinatorSessionId,
    options.home ?? os.homedir(),
    options.appDataDir ?? DEFAULT_AGY_APP_DATA_DIR,
  )
  if (!dir) return null

  const boardFile = path.join(dir, 'board.jsonl')
  const [swarmJson, membersRead, boardText] = await Promise.all([
    readOptionalJson(path.join(dir, 'swarm.json')),
    readMembersJson(path.join(dir, 'members.json')),
    readOptionalText(boardFile),
  ])
  const membersJson = membersRead.json
  if (!swarmJson && !membersJson && boardText === null) return null

  // 依次尝试读取可选概览文件（plan.json / overview.json / pane.json），容错静默跳过损坏文件。
  let explicitOverview: SwarmExplicitOverview | null = null
  for (const name of OPTIONAL_OVERVIEW_FILES) {
    const parsed = parseExplicitOverview(await readOptionalJson(path.join(dir, name)))
    if (parsed) {
      explicitOverview = parsed
      break
    }
  }

  const createdAt = nonEmptyString(swarmJson?.created_at) ?? null
  const posts = boardText !== null ? parseAgySwarmBoardJsonl(boardText) : []
  await normalizeNaiveBoardPostTimes(posts, createdAt, boardFile)
  const latestBoardSeq = posts.length > 0 ? posts[posts.length - 1]!.seq : 0

  const lastPostByAgent = new Map<string, SwarmPost>()
  const briefForMember = new Map<string, string>()
  const channelsByAgent = new Map<string, Set<string>>()
  const allChannels = new Set<string>()
  for (const post of posts) {
    allChannels.add(post.channel)
    lastPostByAgent.set(post.agent, post)
    let agentChannels = channelsByAgent.get(post.agent)
    if (!agentChannels) {
      agentChannels = new Set<string>()
      channelsByAgent.set(post.agent, agentChannels)
    }
    agentChannels.add(post.channel)
    if (post.kind === 'brief') {
      for (const mention of post.mentions) {
        if (!mention.startsWith('#') && mention !== 'all' && !briefForMember.has(mention)) {
          briefForMember.set(mention, oneLineSummary(post.text))
        }
      }
    }
  }

  const members: SwarmMember[] = []
  const seenNames = new Set<string>()
  const diskStatesById = new Map<string, SwarmMemberState>()
  const diskStatesByName = new Map<string, SwarmMemberState>()
  const rawMembersMap = asRecord(membersJson?.members)
  if (rawMembersMap) {
    for (const [name, value] of Object.entries(rawMembersMap)) {
      const raw = asRecord(value)
      if (!raw || name.trim() === '') continue
      seenNames.add(name)
      const role = inferSwarmMemberRole(name, typeof raw.role === 'string' ? raw.role : null)
      const conversationId =
        nonEmptyString(raw.conversation_id) ?? (role === 'coordinator' ? coordinatorSessionId : '')
      const sessionId = conversationId ? (options.sessionIdFor?.(conversationId) ?? null) : null
      const memberChannels = new Set<string>()
      if (Array.isArray(raw.channels)) {
        for (const ch of raw.channels) {
          const valid = nonEmptyString(ch)
          if (valid) {
            memberChannels.add(valid)
            allChannels.add(valid)
          }
        }
      }
      for (const ch of channelsByAgent.get(name) ?? []) {
        memberChannels.add(ch)
      }
      if (memberChannels.size === 0) memberChannels.add(DEFAULT_SWARM_CHANNEL)

      const runtime = conversationId
        ? (options.memberRuntimeState?.(conversationId, coordinatorSessionId) ?? null)
        : null
      const { state, diskState, quotaPaused } = resolveMemberState(
        raw,
        role,
        name,
        memberChannels,
        posts,
        runtime,
      )
      if (role !== 'coordinator') {
        diskStatesByName.set(name, diskState)
        if (conversationId) diskStatesById.set(conversationId, diskState)
      }
      const model =
        nonEmptyString(raw.applied_model) ??
        nonEmptyString(raw.model) ??
        nonEmptyString(raw.desired_model) ??
        null
      const workspaceMode = normalizeSwarmWorkspaceMode(raw.workspace_mode)

      const latestPost = lastPostByAgent.get(name)
      const summary =
        nonEmptyString(explicitOverview?.tasks?.[name]) ??
        nonEmptyString(raw.summary) ??
        nonEmptyString(raw.task) ??
        (latestPost ? oneLineSummary(latestPost.text) : briefForMember.get(name))

      members.push({
        name,
        conversationId,
        ...(sessionId ? { sessionId } : {}),
        role,
        state,
        ...(quotaPaused ? { quotaPaused: true } : {}),
        model,
        workspaceMode,
        channels: [...memberChannels],
        lastReadSeq: nonNegInt(raw.last_read_seq),
        lastPostSeq: latestPost?.seq ?? 0,
        ...(summary ? { summary } : {}),
      })
    }
  }

  // 若消息板出现成员名单里未列出的发帖人（如写入时差），补入基础成员以免视图缺人。
  for (const post of posts) {
    if (seenNames.has(post.agent)) continue
    seenNames.add(post.agent)
    const role = inferSwarmMemberRole(post.agent)
    const conversationId = role === 'coordinator' ? coordinatorSessionId : ''
    const sessionId = conversationId ? (options.sessionIdFor?.(conversationId) ?? null) : null
    members.push({
      name: post.agent,
      conversationId,
      ...(sessionId ? { sessionId } : {}),
      role,
      state: 'waiting',
      model: null,
      workspaceMode: 'inherit',
      channels: [...(channelsByAgent.get(post.agent) ?? [DEFAULT_SWARM_CHANNEL])],
      lastReadSeq: latestBoardSeq,
      lastPostSeq: lastPostByAgent.get(post.agent)?.seq ?? 0,
      summary: oneLineSummary(post.text),
    })
  }

  // 协调者排在首位，其余成员保持既有声明顺序。
  members.sort((a, b) => {
    if (a.role === 'coordinator' && b.role !== 'coordinator') return -1
    if (a.role !== 'coordinator' && b.role === 'coordinator') return 1
    return 0
  })

  if (allChannels.size === 0) allChannels.add(DEFAULT_SWARM_CHANNEL)
  const channels = [...allChannels]
  const overview = deriveSwarmOverview(members, posts, explicitOverview)
  const status = deriveSwarmStatus(members, overview, posts.length)

  const goalTitle =
    explicitOverview?.goal && typeof explicitOverview.goal === 'object'
      ? nonEmptyString(explicitOverview.goal.title)
      : null
  const title = nonEmptyString(membersJson?.title) ?? goalTitle ?? 'Swarm'
  const swarmId = nonEmptyString(swarmJson?.swarm_id) ?? coordinatorSessionId

  return {
    snapshot: {
      swarmId,
      title,
      status,
      createdAt,
      source: 'disk',
      members,
      posts,
      channels,
      overview,
    },
    diskStatesById,
    diskStatesByName,
    membersTorn: membersRead.torn,
  }
}

/**
 * 一次性只读读取磁盘 `.system_generated/swarm/` 目录并组装统一的 `SwarmSnapshot`。
 * 当目录或核心状态文件全部缺失时返回 null。
 */
export async function readAgySwarmFromDisk(
  coordinatorSessionId: string,
  options: ReadAgySwarmOptions = {},
): Promise<SwarmSnapshot | null> {
  const result = await readAgySwarmFromDiskWithStates(coordinatorSessionId, options)
  return result?.snapshot ?? null
}

/** 展开 `swarm(action="add")` 的目标成员名列表（支持 `tasks` 与 `n` 分片）。 */
export function expandSwarmAddNames(input: Record<string, unknown>): Array<{
  name: string
  task?: string
}> {
  const baseName = nonEmptyString(input.name)
  if (!baseName) return []
  if (Array.isArray(input.tasks)) {
    const tasks = input.tasks
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item !== '')
    if (tasks.length > 0) {
      return tasks.map((task, idx) => ({ name: `${baseName}-${idx + 1}`, task }))
    }
  }
  const rawN = input.n
  if (typeof rawN === 'number' && Number.isSafeInteger(rawN) && rawN > 1) {
    return Array.from({ length: rawN }, (_, idx) => ({ name: `${baseName}-${idx + 1}` }))
  }
  return [{ name: baseName }]
}

/** Antigravity Swarm 生命周期管理器：按根 Coordinator 会话管理只读 watcher、轮询兜底与无盘降级。 */
export class AgySwarm {
  private readonly trackers = new Map<string, SessionSwarmTracker>()
  private readonly debounceMs: number
  private readonly pollMs: number
  private stopped = false

  constructor(private readonly host: AgySwarmHost) {
    this.debounceMs = host.debounceMs ?? DEFAULT_SWARM_DEBOUNCE_MS
    this.pollMs = host.pollMs ?? DEFAULT_SWARM_POLL_MS
  }

  /** 返回指定根会话最近一次产出的 Swarm 快照。 */
  snapshotOf(coordinatorSessionId: string): SwarmSnapshot | null {
    return this.trackers.get(coordinatorSessionId)?.lastSnapshot ?? null
  }

  /**
   * Returns the latest disk-derived state for a non-coordinator Swarm member (without circular
   * runtime feedback), or null when no disk snapshot has been read yet.
   */
  diskMemberStateOf(
    coordinatorSessionId: string,
    conversationId: string,
    memberName?: string,
  ): SwarmMemberState | null {
    const tracker = this.trackers.get(coordinatorSessionId)
    if (!tracker || !tracker.hasDiskSnapshot) return null
    if (conversationId) {
      const byId = tracker.lastDiskStatesById.get(conversationId)
      if (byId) return byId
    }
    if (memberName) {
      const byName = tracker.lastDiskStatesByName.get(memberName)
      if (byName) return byName
    }
    return null
  }

  /** Returns the latest disk-derived member states keyed by conversationId, or null when not disk-backed. */
  diskMemberStatesOf(coordinatorSessionId: string): ReadonlyMap<string, SwarmMemberState> | null {
    const tracker = this.trackers.get(coordinatorSessionId)
    if (!tracker || !tracker.hasDiskSnapshot) return null
    return tracker.lastDiskStatesById
  }

  /** 主动探测会话磁盘是否已有 `.system_generated/swarm/`（用于 loadSession / resumeSession）。 */
  async refresh(sessionId: string): Promise<SwarmSnapshot | null> {
    if (this.stopped) return null
    const coordinatorId = this.host.rootOf?.(sessionId) ?? sessionId
    const tracker = this.trackerOf(coordinatorId)
    await this.readFresh(tracker)
    return tracker.lastSnapshot
  }

  /** 标记根会话开始一轮 prompt：若已跟踪 Swarm 则确保轮询兜底激活。 */
  onPromptStart(sessionId: string): void {
    if (this.stopped) return
    const coordinatorId = this.host.rootOf?.(sessionId) ?? sessionId
    const tracker = this.trackers.get(coordinatorId)
    if (!tracker) return
    tracker.prompting = true
    if (tracker.active) {
      this.ensurePolling(tracker)
    }
  }

  /** 标记 prompt 结束：执行一次尾帧刷新，并在空闲时自动停掉多余轮询。 */
  onPromptEnd(sessionId: string): void {
    if (this.stopped) return
    const coordinatorId = this.host.rootOf?.(sessionId) ?? sessionId
    const tracker = this.trackers.get(coordinatorId)
    if (!tracker) return
    tracker.prompting = false
    if (tracker.active) {
      this.scheduleRead(tracker, 0)
    }
  }

  /** 观察 ACP `tool_call` / `tool_call_update`：驱动无盘降级并按需激活磁盘 watcher。 */
  noted(sessionId: string, update: acp.SessionUpdate, replaying: boolean): void {
    if (this.stopped) return
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    const name = toolNameOf(update)
    if (name === null || !SWARM_TOOL_NAMES.has(name)) return

    const coordinatorId = this.host.rootOf?.(sessionId) ?? sessionId
    const tracker = this.trackerOf(coordinatorId)
    tracker.active = true
    this.applyFallbackUpdate(tracker, sessionId, name, update)

    if (replaying) {
      // 回放期间延后到 loadSession 结束后的 refresh 统一读盘；若无盘，也先合并降级状态。
      return
    }
    this.scheduleRead(tracker, this.debounceMs)
    this.ensurePolling(tracker)
  }

  /** 释放单个会话对应的 watcher 与全部定时器。 */
  forget(sessionId: string): void {
    const tracker = this.trackers.get(sessionId)
    if (!tracker) return
    this.disposeTracker(tracker)
    this.trackers.delete(sessionId)
  }

  /** 关闭连接时释放全部 watcher 与定时器，杜绝文件句柄与内存泄漏。 */
  stop(): void {
    this.stopped = true
    for (const tracker of this.trackers.values()) {
      this.disposeTracker(tracker)
    }
    this.trackers.clear()
  }

  private trackerOf(coordinatorId: string): SessionSwarmTracker {
    let tracker = this.trackers.get(coordinatorId)
    if (!tracker) {
      tracker = {
        coordinatorId,
        active: false,
        prompting: false,
        hasDiskSnapshot: false,
        watchedDir: null,
        watcher: null,
        debounceTimer: null,
        pollTimer: null,
        currentRead: null,
        nextRead: null,
        rereadRequested: false,
        tornReads: 0,
        lastSignature: null,
        lastSnapshot: null,
        lastDiskStatesById: new Map(),
        lastDiskStatesByName: new Map(),
        fallback: {
          title: 'Swarm',
          createdAt: null,
          members: new Map(),
          posts: [],
          seenPostKeys: new Set(),
          nextSeq: 1,
          dirty: false,
        },
      }
      this.trackers.set(coordinatorId, tracker)
    }
    return tracker
  }

  private disposeTracker(tracker: SessionSwarmTracker): void {
    if (tracker.debounceTimer) {
      clearTimeout(tracker.debounceTimer)
      tracker.debounceTimer = null
    }
    if (tracker.pollTimer) {
      clearTimeout(tracker.pollTimer)
      tracker.pollTimer = null
    }
    if (tracker.watcher) {
      try {
        tracker.watcher.close()
      } catch {
        // 忽略关闭 watcher 时的平台异常。
      }
      tracker.watcher = null
      tracker.watchedDir = null
    }
  }

  private scheduleRead(tracker: SessionSwarmTracker, delayMs: number): void {
    if (this.stopped) return
    if (tracker.currentRead || tracker.nextRead) {
      tracker.rereadRequested = true
      return
    }
    if (tracker.debounceTimer) {
      clearTimeout(tracker.debounceTimer)
      tracker.debounceTimer = null
    }
    tracker.debounceTimer = setTimeout(
      () => {
        tracker.debounceTimer = null
        void this.readAndEmit(tracker)
      },
      Math.max(0, delayMs),
    )
    tracker.debounceTimer.unref?.()
  }

  private ensurePolling(tracker: SessionSwarmTracker): void {
    if (this.stopped || tracker.pollTimer) return
    if (!this.shouldKeepPolling(tracker)) return
    tracker.pollTimer = setTimeout(() => {
      tracker.pollTimer = null
      void this.readAndEmit(tracker).finally(() => {
        if (
          this.trackers.get(tracker.coordinatorId) === tracker &&
          this.shouldKeepPolling(tracker)
        ) {
          this.ensurePolling(tracker)
        }
      })
    }, this.pollMs)
    tracker.pollTimer.unref?.()
  }

  private shouldKeepPolling(tracker: SessionSwarmTracker): boolean {
    if (this.stopped || !tracker.active) return false
    if (tracker.prompting) return true
    if (tracker.watcher === null && tracker.hasDiskSnapshot) return true
    if (tracker.lastSnapshot?.members.some((m) => m.state === 'working')) return true
    return false
  }

  private async ensureWatcher(tracker: SessionSwarmTracker): Promise<void> {
    if (this.stopped) return
    const appDataDir = this.host.appDataDirOf?.(tracker.coordinatorId) ?? DEFAULT_AGY_APP_DATA_DIR
    const dir = agySwarmDir(tracker.coordinatorId, this.host.home ?? os.homedir(), appDataDir)
    if (!dir) return
    if (tracker.watcher && tracker.watchedDir === dir) return
    try {
      const info = await stat(dir)
      if (!info.isDirectory()) return
    } catch {
      return
    }
    if (this.stopped || this.trackers.get(tracker.coordinatorId) !== tracker) return
    if (tracker.watcher) {
      try {
        tracker.watcher.close()
      } catch {
        // 忽略旧句柄关闭异常。
      }
      tracker.watcher = null
      tracker.watchedDir = null
    }
    try {
      const watcher = watchUntilGone(dir, { persistent: false }, () => {
        this.scheduleRead(tracker, this.debounceMs)
      })
      watcher.on('error', () => {
        if (tracker.watcher === watcher) {
          try {
            watcher.close()
          } catch {
            // 忽略错误后关闭异常。
          }
          tracker.watcher = null
          tracker.watchedDir = null
          if (this.shouldKeepPolling(tracker)) this.ensurePolling(tracker)
        }
      })
      tracker.watcher = watcher
      tracker.watchedDir = dir
    } catch (error) {
      this.host.log?.('warn', `无法监听 agy swarm 目录 ${dir}: ${(error as Error).message}`)
    }
  }

  private isLive(tracker: SessionSwarmTracker): boolean {
    return !this.stopped && this.trackers.get(tracker.coordinatorId) === tracker
  }

  /** A read for the watcher or the poll: one that is in progress takes it along as a reread. */
  private async readAndEmit(tracker: SessionSwarmTracker): Promise<void> {
    if (tracker.currentRead || tracker.nextRead) {
      tracker.rereadRequested = true
      return
    }
    await this.startRead(tracker)
  }

  /**
   * A read that starts after this call. The one in progress may have read the files before they
   * changed, so callers that come during it share the read that follows it.
   */
  private readFresh(tracker: SessionSwarmTracker): Promise<void> {
    if (tracker.nextRead) return tracker.nextRead
    if (!tracker.currentRead) return this.startRead(tracker)
    const start = (): Promise<void> => {
      tracker.nextRead = null
      return this.startRead(tracker)
    }
    tracker.nextRead = tracker.currentRead.then(start, start)
    return tracker.nextRead
  }

  private startRead(tracker: SessionSwarmTracker): Promise<void> {
    tracker.rereadRequested = false
    const read = this.readOnce(tracker).finally(() => {
      tracker.currentRead = null
      // The next read covers any reread asked for so far.
      if (!this.isLive(tracker) || tracker.nextRead) return
      if (tracker.rereadRequested) {
        tracker.rereadRequested = false
        this.scheduleRead(tracker, this.debounceMs)
      } else {
        this.ensurePolling(tracker)
      }
    })
    tracker.currentRead = read
    return read
  }

  private async readOnce(tracker: SessionSwarmTracker): Promise<void> {
    if (!this.isLive(tracker)) return
    const appDataDir = this.host.appDataDirOf?.(tracker.coordinatorId) ?? DEFAULT_AGY_APP_DATA_DIR
    const diskResult = await readAgySwarmFromDiskWithStates(tracker.coordinatorId, {
      home: this.host.home,
      appDataDir,
      sessionIdFor: this.host.sessionIdFor,
      memberRuntimeState: this.host.memberRuntimeState,
    })
    if (!this.isLive(tracker)) return

    if (diskResult?.membersTorn && tracker.hasDiskSnapshot && tracker.tornReads < MAX_TORN_READS) {
      // Taking it as a swarm without members would empty the list and lose a member's wake.
      tracker.tornReads += 1
      tracker.rereadRequested = true
      return
    }
    tracker.tornReads = 0

    if (diskResult) {
      const hadDiskSnapshot = tracker.hasDiskSnapshot
      const prevDiskStatesById = tracker.lastDiskStatesById
      tracker.active = true
      tracker.hasDiskSnapshot = true
      tracker.lastDiskStatesById = diskResult.diskStatesById
      tracker.lastDiskStatesByName = diskResult.diskStatesByName
      await this.ensureWatcher(tracker)
      if (!this.isLive(tracker)) return
      this.emitIfChanged(tracker, diskResult.snapshot)
      if (hadDiskSnapshot) {
        const wokenIds: string[] = []
        for (const [convId, nextDiskState] of diskResult.diskStatesById) {
          if (nextDiskState === 'working' && prevDiskStatesById.get(convId) === 'waiting') {
            wokenIds.push(convId)
          }
        }
        if (wokenIds.length > 0) {
          this.host.onMemberDiskWake?.(tracker.coordinatorId, wokenIds)
        }
      }
    } else if (!tracker.hasDiskSnapshot && tracker.fallback.dirty) {
      const fallbackSnapshot = this.buildFallbackSnapshot(tracker)
      if (fallbackSnapshot) {
        this.emitIfChanged(tracker, fallbackSnapshot)
      }
    }
  }

  private emitIfChanged(tracker: SessionSwarmTracker, snapshot: SwarmSnapshot): void {
    const sig = JSON.stringify(snapshot)
    if (sig === tracker.lastSignature) return
    tracker.lastSignature = sig
    tracker.lastSnapshot = snapshot
    this.host.onSnapshot(tracker.coordinatorId, snapshot)
  }

  private ensureFallbackCoordinator(tracker: SessionSwarmTracker): FallbackMemberRecord {
    const existing = tracker.fallback.members.get('coordinator')
    if (existing) return existing
    const record: FallbackMemberRecord = {
      name: 'coordinator',
      conversationId: tracker.coordinatorId,
      model: null,
      workspaceMode: 'inherit',
      state: tracker.prompting ? 'working' : 'waiting',
    }
    tracker.fallback.members.set('coordinator', record)
    return record
  }

  private applyFallbackUpdate(
    tracker: SessionSwarmTracker,
    sessionId: string,
    toolName: string,
    update: acp.ToolCallUpdate,
  ): void {
    const input = toolInputOf(update)
    const fb = tracker.fallback
    if (!fb.createdAt) fb.createdAt = new Date().toISOString()

    if (toolName === 'swarm') {
      const action = nonEmptyString(input?.action)?.toLowerCase()
      if (!action) return
      this.ensureFallbackCoordinator(tracker)

      if (action === 'title') {
        const title = nonEmptyString(input?.title)
        if (title) {
          fb.title = title
          fb.dirty = true
        }
        return
      }

      if (action === 'add' && input) {
        const expanded = expandSwarmAddNames(input)
        const brief = nonEmptyString(input.brief)
        const model = nonEmptyString(input.model)
        const workspaceMode = normalizeSwarmWorkspaceMode(input.workspace)
        for (const item of expanded) {
          const prev = fb.members.get(item.name)
          const summary = item.task
            ? oneLineSummary(item.task)
            : brief
              ? oneLineSummary(brief)
              : prev?.summary
          fb.members.set(item.name, {
            name: item.name,
            conversationId: prev?.conversationId ?? '',
            model: model ?? prev?.model ?? null,
            workspaceMode,
            state: prev?.state === 'killed' ? 'killed' : 'working',
            ...(summary ? { summary } : {}),
          })
          const postKey = `add:${update.toolCallId}:${item.name}`
          if (brief && !fb.seenPostKeys.has(postKey)) {
            fb.seenPostKeys.add(postKey)
            const body = item.task
              ? `@${item.name} ${item.task}\n${brief}`
              : `@${item.name} ${brief}`
            fb.posts.push({
              seq: fb.nextSeq++,
              agent: 'coordinator',
              text: body,
              time: new Date().toISOString(),
              kind: 'brief',
              channel: DEFAULT_SWARM_CHANNEL,
              mentions: parseSwarmMentions(body),
              refs: parseSwarmRefs(body),
            })
          }
        }
        if (expanded.length > 0) fb.dirty = true
        return
      }

      if (action === 'model') {
        const targetName = nonEmptyString(input?.name) ?? 'coordinator'
        const model = nonEmptyString(input?.model)
        if (model) {
          const existing = fb.members.get(targetName)
          if (existing) {
            existing.model = model
          } else {
            fb.members.set(targetName, {
              name: targetName,
              conversationId: targetName === 'coordinator' ? tracker.coordinatorId : '',
              model,
              workspaceMode: 'inherit',
              state: 'waiting',
            })
          }
          fb.dirty = true
        }
        return
      }

      if (action === 'kill') {
        const targetName = nonEmptyString(input?.name)
        if (targetName) {
          const existing = fb.members.get(targetName)
          if (existing) {
            existing.state = 'killed'
          } else {
            fb.members.set(targetName, {
              name: targetName,
              conversationId: '',
              model: null,
              workspaceMode: 'inherit',
              state: 'killed',
            })
          }
          fb.dirty = true
        }
        return
      }

      if (action === 'status') {
        fb.dirty = true
      }
      return
    }

    if (toolName === 'post_message') {
      const text =
        nonEmptyString(input?.text) ?? nonEmptyString(input?.message) ?? nonEmptyString(input?.body)
      if (!text) return
      const postKey = `post:${update.toolCallId}`
      if (fb.seenPostKeys.has(postKey)) return
      fb.seenPostKeys.add(postKey)
      this.ensureFallbackCoordinator(tracker)

      const channel = nonEmptyString(input?.channel) ?? DEFAULT_SWARM_CHANNEL
      let agent = nonEmptyString(input?.agent) ?? nonEmptyString(input?.sender)
      if (!agent) {
        if (sessionId === tracker.coordinatorId) {
          agent = 'coordinator'
        } else {
          for (const member of fb.members.values()) {
            if (member.conversationId && member.conversationId === sessionId) {
              agent = member.name
              break
            }
          }
          agent ??= 'worker'
        }
      }
      if (!fb.members.has(agent)) {
        fb.members.set(agent, {
          name: agent,
          conversationId: sessionId === tracker.coordinatorId ? tracker.coordinatorId : sessionId,
          model: null,
          workspaceMode: 'inherit',
          state: 'waiting',
        })
      }
      const kind = inferSwarmPostKind(text, typeof input?.kind === 'string' ? input.kind : null)
      fb.posts.push({
        seq: fb.nextSeq++,
        agent,
        text,
        time: new Date().toISOString(),
        kind,
        channel,
        mentions: parseSwarmMentions(text),
        refs: parseSwarmRefs(text),
      })
      fb.dirty = true
      return
    }

    if (toolName === 'read_board') {
      this.ensureFallbackCoordinator(tracker)
      fb.dirty = true
      return
    }

    if (toolName === 'swarm_wait') {
      if (update.status === 'completed' && sessionId !== tracker.coordinatorId) {
        for (const member of fb.members.values()) {
          if (
            member.conversationId &&
            member.conversationId === sessionId &&
            member.state !== 'killed'
          ) {
            member.state = 'waiting'
            fb.dirty = true
            break
          }
        }
      }
    }
  }

  private buildFallbackSnapshot(tracker: SessionSwarmTracker): SwarmSnapshot | null {
    const fb = tracker.fallback
    if (fb.members.size === 0 && fb.posts.length === 0) return null
    const posts = [...fb.posts].sort((a, b) => a.seq - b.seq)
    const latestSeq = posts.length > 0 ? posts[posts.length - 1]!.seq : 0
    const lastPostByAgent = new Map<string, number>()
    const channelsByAgent = new Map<string, Set<string>>()
    const allChannels = new Set<string>()
    for (const post of posts) {
      allChannels.add(post.channel)
      lastPostByAgent.set(post.agent, Math.max(lastPostByAgent.get(post.agent) ?? 0, post.seq))
      let set = channelsByAgent.get(post.agent)
      if (!set) {
        set = new Set<string>()
        channelsByAgent.set(post.agent, set)
      }
      set.add(post.channel)
    }
    if (allChannels.size === 0) allChannels.add(DEFAULT_SWARM_CHANNEL)

    const members: SwarmMember[] = []
    for (const rec of fb.members.values()) {
      const role = inferSwarmMemberRole(rec.name)
      const convId = rec.conversationId || (role === 'coordinator' ? tracker.coordinatorId : '')
      const sessionId = convId ? (this.host.sessionIdFor?.(convId) ?? null) : null
      const runtime = convId
        ? (this.host.memberRuntimeState?.(convId, tracker.coordinatorId) ?? null)
        : null
      let state: SwarmMemberState = rec.state
      if (state !== 'killed') {
        if (runtime?.killed) state = 'killed'
        else if (runtime) state = runtime.running ? 'working' : 'waiting'
        else if (role === 'coordinator') state = tracker.prompting ? 'working' : 'waiting'
      }
      const memberChannels = [...(channelsByAgent.get(rec.name) ?? [DEFAULT_SWARM_CHANNEL])]
      members.push({
        name: rec.name,
        conversationId: convId,
        ...(sessionId ? { sessionId } : {}),
        role,
        state,
        ...(runtime?.quotaPaused ? { quotaPaused: true } : {}),
        model: rec.model,
        workspaceMode: rec.workspaceMode,
        channels: memberChannels,
        lastReadSeq: latestSeq,
        lastPostSeq: lastPostByAgent.get(rec.name) ?? 0,
        ...(rec.summary ? { summary: rec.summary } : {}),
      })
    }
    members.sort((a, b) => {
      if (a.role === 'coordinator' && b.role !== 'coordinator') return -1
      if (a.role !== 'coordinator' && b.role === 'coordinator') return 1
      return 0
    })
    const overview = deriveSwarmOverview(members, posts)
    const status = deriveSwarmStatus(members, overview, posts.length)
    return {
      swarmId: tracker.coordinatorId,
      title: fb.title,
      status,
      createdAt: fb.createdAt,
      source: 'acp_fallback',
      members,
      posts,
      channels: [...allChannels],
      overview,
    }
  }
}

// ---------- CLI 死文案与 sidecar:// Swarm 链接剥离 ----------

/** 匹配 `Run /swarm board (default shortcut alt+s) to open the live board.` 及其常见变体（兼容中文标点紧跟无空格场景）。 */
const DEAD_CLI_HINT_RE =
  /(?<![A-Za-z0-9_])[ \t]*(?:[*_]{1,2})?(?:(?:Run|Use|Type|Open)\s+`?\/swarm\s+board`?(?:\s*\([^)\n]*\))?\s*(?:to\s+(?:open|view|watch|see|inspect|launch)\s+the\s+(?:live\s+)?(?:swarm\s+)?board)?|Press\s+`?alt\+s`?\s+to\s+(?:open|view|watch|see|inspect|launch)\s+the\s+(?:live\s+)?(?:swarm\s+)?board)[.。!]?(?:[*_]{1,2})?/gi

/** 匹配无法在 Kettu 打开的 `sidecar://` Swarm Board Markdown 链接。 */
const SIDECAR_SWARM_MD_LINK_RE =
  /\[[^\]\n]*\]\(\s*sidecar:\/\/[^)\s\n]*(?:swarm|board)[^)\s\n]*\s*\)|\[[^\]\n]*(?:swarm|board)[^\]\n]*\]\(\s*sidecar:\/\/[^)\s\n]+\s*\)/gi

/** 匹配裸露的 `sidecar://` Swarm/Board URL。 */
const SIDECAR_SWARM_RAW_URL_RE = /sidecar:\/\/[^\s)>\]]*(?:swarm|board)[^\s)>\]]*/gi

/** 快速预检正则：避免对绝大多数不含死文案的回复执行逐行扫描。 */
const DEAD_HINT_FAST_CHECK_RE = /\/swarm\s+board|alt\+s|sidecar:\/\//i

/** 剥离单个非代码块文本行中的死文案与 `sidecar://` 链接，返回 `{ line, dropLine, stripped }`。 */
function stripDeadHintFromLine(rawLine: string): {
  line: string
  dropLine: boolean
  stripped: boolean
} {
  if (!DEAD_HINT_FAST_CHECK_RE.test(rawLine)) {
    return { line: rawLine, dropLine: false, stripped: false }
  }
  let line = rawLine
  let stripped = false

  const afterMdLink = line.replace(SIDECAR_SWARM_MD_LINK_RE, () => {
    stripped = true
    return ''
  })
  line = afterMdLink

  const afterRawUrl = line.replace(SIDECAR_SWARM_RAW_URL_RE, () => {
    stripped = true
    return ''
  })
  line = afterRawUrl

  const afterCliHint = line.replace(DEAD_CLI_HINT_RE, () => {
    stripped = true
    return ''
  })
  line = afterCliHint

  if (!stripped) return { line: rawLine, dropLine: false, stripped: false }

  // 清理剥离后残留的多余空格与行尾装饰性标点/引用前缀。
  const cleaned = line
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.;:!?，。；：！？])/g, '$1')
    .trimEnd()

  // 若整行剥离后仅剩引用符、列表符、星号、括号或纯“打开看板/详见”空壳前缀，则整行移除。
  const bare = cleaned
    .replace(/^\s*(?:>\s*|[-*+]\s*)+/, '')
    .replace(/^[*_`~()[\]:：—–\-\s]+|[*_`~()[\]:：—–\-\s]+$/g, '')
    .trim()
  if (
    bare === '' ||
    /^(?:(?:open|view|see|watch|live)\s*(?:the\s+)?(?:live\s+)?(?:swarm\s+)?board(?:\s+at|\s+in)?|see|view|open|details?|详见|参见|查看|打开|打开看板|查看看板)$/i.test(
      bare,
    )
  ) {
    return { line: '', dropLine: true, stripped: true }
  }
  return { line: cleaned, dropLine: false, stripped: true }
}

/**
 * 精准剥离 Antigravity Coordinator 回复中的 CLI 死文案（如 `Run /swarm board (default shortcut alt+s) to open the live board.`
 * 及其轻微变体）与无法在 Kettu 打开的 `sidecar://` swarm board 链接。
 *
 * 严格跳过 CommonMark 围栏代码块（```` ``` ```` 与 `~~~`），绝不误删正常正文或示例代码。
 */
export function stripAgySwarmDeadHint(text: string): { text: string; stripped: boolean } {
  if (!DEAD_HINT_FAST_CHECK_RE.test(text)) {
    return { text, stripped: false }
  }
  const hasCrlf = text.includes('\r\n')
  const eol = hasCrlf ? '\r\n' : '\n'
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let fence: { char: '`' | '~'; length: number } | null = null
  let stripped = false

  for (const line of lines) {
    if (fence === null) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (open) {
        const marker = open[1]!
        const info = open[2] ?? ''
        if (!(marker[0] === '`' && info.includes('`'))) {
          fence = { char: marker[0] as '`' | '~', length: marker.length }
          out.push(line)
          continue
        }
      }
      const res = stripDeadHintFromLine(line)
      if (res.stripped) stripped = true
      if (!res.dropLine) out.push(res.line)
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
        fence = null
      }
      out.push(line)
    }
  }

  if (!stripped) return { text, stripped: false }

  // 合并因删除整行死文案而产生的多余尾随空行与连续超过 2 行的空行。
  while (out.length > 0 && out[out.length - 1]!.trim() === '') {
    out.pop()
  }
  while (out.length > 0 && out[0]!.trim() === '') {
    out.shift()
  }
  const collapsed: string[] = []
  let emptyRun = 0
  for (const line of out) {
    if (line.trim() === '') {
      emptyRun++
      if (emptyRun <= 1) collapsed.push('')
    } else {
      emptyRun = 0
      collapsed.push(line)
    }
  }
  return { text: collapsed.join(eol), stripped: true }
}
