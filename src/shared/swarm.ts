// Harness 无关的 Swarm 多代理协同数据模型与纯推导助手。
// 仅依赖标准 TypeScript/ES 能力，供 agent-host、桌面端、Web 及移动端共享。

/** 默认共享消息板频道名称。 */
export const DEFAULT_SWARM_CHANNEL = 'general'

/** Swarm 成员语义角色。 */
export type SwarmMemberRole = 'coordinator' | 'worker' | 'verifier' | 'monitor'

/** 非协调者成员（子代理 Worker）语义角色。 */
export type SwarmWorkerRole = Exclude<SwarmMemberRole, 'coordinator'>

/** Swarm 成员当前运行态。 */
export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed'

/** Swarm 成员工作区隔离模式。 */
export type SwarmWorkspaceMode = 'inherit' | 'share' | 'branch'

/** 共享消息板帖子语义类型。 */
export type SwarmPostKind = 'brief' | 'done' | 'stall' | 'normal'

/** Swarm 整体运行状态。 */
export type SwarmStatus = 'active' | 'idle' | 'done'

/** Swarm 快照数据来源：磁盘只读观测或 ACP 工具调用无盘降级。 */
export type SwarmSource = 'disk' | 'acp_fallback'

/** Swarm 单个成员的结构化状态。 */
export interface SwarmMember {
  /** 成员在消息板上的唯一名称（如 `coordinator`、`auditor`、`worker-1`）。 */
  name: string
  /** 底层 Harness 的原始会话 ID（例如 Antigravity 的 `conversation_id`）。 */
  conversationId: string
  /** 映射到 Kettu 内部的会话 ID（当该子代理已被 Kettu 发现并登记时存在）。 */
  sessionId?: string
  /** 成员角色。 */
  role: SwarmMemberRole
  /** 当前运行态。 */
  state: SwarmMemberState
  /** 是否因配额或限流暂停。 */
  quotaPaused?: boolean
  /** 当前绑定或生效的模型名称，未知时为 null。 */
  model: string | null
  /** 工作区隔离模式。 */
  workspaceMode: SwarmWorkspaceMode
  /** 订阅或活跃的频道列表。 */
  channels: string[]
  /** 已读到的最大帖子序号。 */
  lastReadSeq: number
  /** 该成员发出的最大帖子序号（未发帖时为 0）。 */
  lastPostSeq: number
  /** 成员当前负责事项的简短摘要。 */
  summary?: string
}

/** 共享消息板上的单条帖子。 */
export interface SwarmPost {
  /** 严格递增的帖子序号（从 1 开始）。 */
  seq: number
  /** 发帖成员名称。 */
  agent: string
  /** 帖子原始 Markdown 正文。 */
  text: string
  /** 帖子时间戳字符串（保留底层格式或 ISO 字符串）。 */
  time: string
  /** 语义分类：`brief` 任务简报、`done` 完成汇报、`stall` 阻塞告警、`normal` 普通讨论。 */
  kind: SwarmPostKind
  /** 所属频道名称，缺省归入 `general`。 */
  channel: string
  /** 从正文中提取的 `@mention` 目标列表（去掉引导 `@`，保留 `all`、`name`、`#channel`，去重保序）。 */
  mentions: string[]
  /** 从正文中提取的 `#seq` 帖子引用序号列表（正整数，去重保序）。 */
  refs: number[]
}

/** Swarm 概览中的单个工作流分组。 */
export interface SwarmWorkstream {
  /** 工作流唯一标识。 */
  id: string
  /** 工作流标题。 */
  title: string
  /** 可选阶段目标说明。 */
  goal?: string
  /** 归属该工作流的成员名称列表。 */
  members: string[]
  /** 已完成成员数。 */
  doneCount: number
  /** 成员总数。 */
  totalCount: number
  /** 工作流整体进度状态。 */
  status: 'pending' | 'active' | 'done'
}

/** Swarm 顶部进度概览。 */
export interface SwarmOverview {
  /** 可选总体目标描述。 */
  goal?: string
  /** 已完成任务成员数。 */
  doneCount: number
  /** 纳入进度的任务成员总数。 */
  totalCount: number
  /** 工作流分组列表。 */
  streams: SwarmWorkstream[]
}

/** 挂载在根 Coordinator `SessionView.swarm` 上的完整 Swarm 快照。 */
export interface SwarmSnapshot {
  /** Swarm 唯一标识（通常等于 Coordinator 会话 ID）。 */
  swarmId: string
  /** Swarm 标题。 */
  title: string
  /** 整体状态。 */
  status: SwarmStatus
  /** 创建时间字符串，未知时为 null。 */
  createdAt: string | null
  /** 快照数据来源。 */
  source: SwarmSource
  /** 成员列表（协调者优先，其余按出现顺序）。 */
  members: SwarmMember[]
  /** 共享消息板帖子列表（按 `seq` 升序）。 */
  posts: SwarmPost[]
  /** 消息板中出现或订阅的所有频道（去重保序）。 */
  channels: string[]
  /** 进度概览。 */
  overview: SwarmOverview
}

/** 挂载在 `SessionSummary.swarm` 上的轻量徽标与 Live Dock 摘要。 */
export interface SwarmBadgeSummary {
  /** Swarm 标题。 */
  title: string
  /** 当前处于 `working` 状态的成员数。 */
  activeCount: number
  /** 当前未移除（非 `killed`）的成员总数。 */
  totalCount: number
  /** 共享消息板总帖子数。 */
  postCount: number
  /** 根会话与全部后代子会话聚合的待用户审批/提问数量。 */
  waitingApprovalCount: number
  /** 最新一条帖子的精简预览。 */
  latestPost?: {
    seq: number
    agent: string
    preview: string
  }
}

/** 挂载在 Worker 子代理 `SubagentInfo.swarmMember` 上的 Swarm 归属元数据。 */
export interface SwarmMemberInfo {
  /** 所属根 Coordinator 的 Kettu 会话 ID（供前端跨 Worker 常驻跟随读取根快照）。 */
  coordinatorSessionId: string
  /** 成员在消息板上的名称。 */
  name: string
  /** 成员语义角色（不含 `coordinator`）。 */
  role: SwarmWorkerRole
  /** 当前绑定或生效的模型名称，未知时为 null。 */
  model: string | null
  /** 工作区隔离模式。 */
  workspaceMode: SwarmWorkspaceMode
  /** 是否已被 Coordinator 移除。 */
  killed: boolean
  /** 是否允许用户在 Kettu 中直接向该 Worker 发起私信（未移除时为 true）。 */
  directPromptable: boolean
}

/** 显式概览文件（如 `plan.json` / `overview.json` / `pane.json`）的可选输入形态。 */
export interface SwarmExplicitOverview {
  /** 字符串目标或 `plan.json` 中的 `{ title, line }` 目标对象。 */
  goal?: string | { title?: string; line?: string } | null
  /** 成员名称 -> 一句话职责描述映射。 */
  tasks?: Record<string, string> | null
  /** 显式工作流定义（兼容 `plan.json` 的 `threads` 字段）。 */
  threads?: ReadonlyArray<{
    id?: string
    title?: string
    goal?: string
    tasks?: readonly string[]
    members?: readonly string[]
  }> | null
  /** 显式工作流定义（兼容 `overview.json` 的 `streams` 字段）。 */
  streams?: ReadonlyArray<{
    id?: string
    title?: string
    goal?: string
    members?: readonly string[]
    tasks?: readonly string[]
  }> | null
}

const PREVIEW_MAX_CHARS = 120

const MENTION_RE = /(?<![A-Za-z0-9._%+-])@(#?[A-Za-z0-9][A-Za-z0-9_-]{0,63})(?![A-Za-z0-9_-]|\/)/g
const REF_RE = /(?<![A-Za-z0-9_&#/@])#([1-9]\d{0,6})(?![A-Za-z0-9_])/g
const DONE_TAG_RE = /\[done\]/i
const STALL_TAG_RE = /\[stall(?:ed)?\]/i
const SHARD_NAME_RE = /^(.+)-([1-9]\d*)$/

/**
 * 剥离 Markdown 围栏代码块与行内代码，保留换行与占位空格，
 * 防止代码块里的示例代码、路径或邮箱误触发 `@mention`、`#seq` 或 `[done]` 判定。
 */
function stripMarkdownCode(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let fence: { char: '`' | '~'; length: number } | null = null

  for (const line of lines) {
    if (fence === null) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (open) {
        const marker = open[1]!
        const info = open[2] ?? ''
        // CommonMark 规范：反引号围栏的 info 字符串不能再包含反引号。
        if (!(marker[0] === '`' && info.includes('`'))) {
          fence = { char: marker[0] as '`' | '~', length: marker.length }
          out.push('')
          continue
        }
      }
      out.push(stripInlineCode(line))
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
        fence = null
      }
      out.push('')
    }
  }
  return out.join('\n')
}

/** 剥离单行中的 CommonMark 行内代码段（支持任意长度连续反引号），用空格占位保持词边界。 */
function stripInlineCode(line: string): string {
  if (!line.includes('`')) return line
  let result = ''
  let i = 0
  while (i < line.length) {
    if (line[i] !== '`') {
      result += line[i]
      i++
      continue
    }
    let ticks = 1
    while (i + ticks < line.length && line[i + ticks] === '`') ticks++
    const close = findClosingTicks(line, i + ticks, ticks)
    if (close === -1) {
      result += line.slice(i, i + ticks)
      i += ticks
    } else {
      result += ' '
      i = close + ticks
    }
  }
  return result
}

function findClosingTicks(line: string, from: number, count: number): number {
  let i = from
  while (i < line.length) {
    if (line[i] !== '`') {
      i++
      continue
    }
    let len = 1
    while (i + len < line.length && line[i + len] === '`') len++
    if (len === count) return i
    i += len
  }
  return -1
}

/** 规范化工作区模式，非法或缺失值回落为 `'inherit'`。 */
export function normalizeSwarmWorkspaceMode(value: unknown): SwarmWorkspaceMode {
  if (typeof value !== 'string') return 'inherit'
  const normalized = value.trim().toLowerCase()
  if (normalized === 'share' || normalized === 'branch') return normalized
  return 'inherit'
}

/** 根据成员名称与可选显式角色字段推导统一的 Swarm 成员角色。 */
export function inferSwarmMemberRole(name: string, explicitRole?: string | null): SwarmMemberRole {
  const rawRole = typeof explicitRole === 'string' ? explicitRole.trim().toLowerCase() : ''
  if (rawRole === 'coordinator') return 'coordinator'
  if (rawRole === 'verifier') return 'verifier'
  if (rawRole === 'monitor') return 'monitor'

  const normalized = name.trim().toLowerCase()
  if (normalized === 'coordinator' || /^coordinator(?:[-_]\d+)?$/.test(normalized)) {
    return 'coordinator'
  }
  if (normalized === 'verifier' || /(?:^|[-_])verifier(?:[-_]\d+)?$/.test(normalized)) {
    return 'verifier'
  }
  if (
    normalized === 'monitor' ||
    /^monitor(?:[-_].+)$/.test(normalized) ||
    /(?:^|[-_])monitor(?:[-_]\d+)?$/.test(normalized)
  ) {
    return 'monitor'
  }
  return 'worker'
}

/** 推导非协调者（子代理）的语义角色，确保不会返回 `'coordinator'`。 */
export function inferSwarmWorkerRole(name: string, explicitRole?: string | null): SwarmWorkerRole {
  const role = inferSwarmMemberRole(name, explicitRole)
  return role === 'coordinator' ? 'worker' : role
}

/**
 * 解析帖子正文中的 `@mention` 列表（忽略围栏代码块、行内代码、邮箱及 `@scope/pkg` 误判）。
 * 返回去掉引导 `@` 后的目标标识，保留 `all`、`name`、`#channel`，按首次出现顺序去重。
 */
export function parseSwarmMentions(text: string): string[] {
  if (!text.includes('@')) return []
  const cleaned = stripMarkdownCode(text)
  const seen = new Set<string>()
  const out: string[] = []
  MENTION_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = MENTION_RE.exec(cleaned)) !== null) {
    const target = match[1]!.toLowerCase()
    if (seen.has(target)) continue
    seen.add(target)
    out.push(target)
  }
  return out
}

/**
 * 解析帖子正文中的 `#seq` 帖子引用（忽略代码块、URL 锚点、HTML 实体、`@#channel` 及十六进制颜色值）。
 * 返回正整数序号列表，按首次出现顺序去重。
 */
export function parseSwarmRefs(text: string): number[] {
  if (!text.includes('#')) return []
  const cleaned = stripMarkdownCode(text)
  const seen = new Set<number>()
  const out: number[] = []
  REF_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = REF_RE.exec(cleaned)) !== null) {
    const seq = Number.parseInt(match[1]!, 10)
    if (!Number.isSafeInteger(seq) || seq <= 0 || seen.has(seq)) continue
    seen.add(seq)
    out.push(seq)
  }
  return out
}

/**
 * 判定帖子语义类型：优先采信显式的非 `normal` 类型（如 `brief`），
 * 其余按正文（忽略代码块）中出现的 `[done]` / `[stall]` 标记归类。
 */
export function inferSwarmPostKind(text: string, explicitKind?: string | null): SwarmPostKind {
  const normalized = typeof explicitKind === 'string' ? explicitKind.trim().toLowerCase() : ''
  if (normalized === 'brief' || normalized === 'done' || normalized === 'stall') {
    return normalized
  }
  const cleaned = stripMarkdownCode(text)
  const doneMatch = DONE_TAG_RE.exec(cleaned)
  const stallMatch = STALL_TAG_RE.exec(cleaned)
  if (doneMatch && stallMatch) {
    return doneMatch.index <= stallMatch.index ? 'done' : 'stall'
  }
  if (doneMatch) return 'done'
  if (stallMatch) return 'stall'
  return 'normal'
}

/** 格式化显式概览文件中的目标文案。 */
function formatExplicitGoal(goal: SwarmExplicitOverview['goal']): string | undefined {
  if (!goal) return undefined
  if (typeof goal === 'string') {
    const trimmed = goal.trim()
    return trimmed !== '' ? trimmed : undefined
  }
  const title = typeof goal.title === 'string' ? goal.title.trim() : ''
  const line = typeof goal.line === 'string' ? goal.line.trim() : ''
  if (title && line) return `${title} — ${line}`
  return title || line || undefined
}

/** 依据帖子流判定各成员最新语义状态是否已达成 `[done]`。 */
function buildDoneMemberSet(
  members: readonly SwarmMember[],
  posts: readonly SwarmPost[],
): Set<string> {
  const memberByName = new Map(members.map((m) => [m.name, m]))
  const latestSignal = new Map<string, SwarmPostKind>()
  const sorted = [...posts].sort((a, b) => a.seq - b.seq)
  for (const post of sorted) {
    if (post.kind === 'done' || post.kind === 'stall') {
      latestSignal.set(post.agent, post.kind)
    }
  }
  const done = new Set<string>()
  for (const [name, kind] of latestSignal) {
    if (kind !== 'done') continue
    const member = memberByName.get(name)
    // 若成员被再次唤醒且当前正在运行，则暂不视为最终完成。
    if (member && member.state === 'working') continue
    done.add(name)
  }
  return done
}

/** 计算单个工作流分组的进度状态。 */
function buildWorkstream(
  id: string,
  title: string,
  memberNames: readonly string[],
  memberByName: ReadonlyMap<string, SwarmMember>,
  doneSet: ReadonlySet<string>,
  goal?: string,
): SwarmWorkstream {
  const uniqueMembers: string[] = []
  const seen = new Set<string>()
  for (const raw of memberNames) {
    const name = raw.trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    uniqueMembers.push(name)
  }
  let doneCount = 0
  let anyWorking = false
  let anyPosted = false
  for (const name of uniqueMembers) {
    if (doneSet.has(name)) doneCount++
    const member = memberByName.get(name)
    if (member?.state === 'working') anyWorking = true
    if ((member?.lastPostSeq ?? 0) > 0) anyPosted = true
  }
  const totalCount = uniqueMembers.length
  const status: SwarmWorkstream['status'] =
    totalCount > 0 && doneCount >= totalCount
      ? 'done'
      : anyWorking || doneCount > 0 || anyPosted
        ? 'active'
        : 'pending'
  return {
    id,
    title,
    ...(goal ? { goal } : {}),
    members: uniqueMembers,
    doneCount,
    totalCount,
    status,
  }
}

/**
 * 从成员列表与消息板帖子自动推导 `SwarmOverview`（`doneCount` / `totalCount` / `streams`）。
 * 若提供了来自 `plan.json` / `overview.json` / `pane.json` 的显式概览定义，优先采信其中的目标与工作流分组。
 */
export function deriveSwarmOverview(
  members: readonly SwarmMember[],
  posts: readonly SwarmPost[],
  explicit?: SwarmExplicitOverview | null,
): SwarmOverview {
  const memberByName = new Map(members.map((m) => [m.name, m]))
  const doneSet = buildDoneMemberSet(members, posts)
  const workers = members.filter((m) => m.role !== 'coordinator')
  // 计入总进度的执行成员：未移除成员，以及已完成 `[done]` 后被移除的成员。
  const countedWorkers = workers.filter((m) => m.state !== 'killed' || doneSet.has(m.name))
  const effectiveWorkers = countedWorkers.length > 0 ? countedWorkers : workers

  const goal = formatExplicitGoal(explicit?.goal)
  const rawGroups = explicit?.streams?.length
    ? explicit.streams
    : explicit?.threads?.length
      ? explicit.threads
      : null

  const streams: SwarmWorkstream[] = []
  if (rawGroups && rawGroups.length > 0) {
    const covered = new Set<string>()
    rawGroups.forEach((group, index) => {
      const groupMembers = [...(group.members ?? group.tasks ?? [])].filter(
        (name): name is string => typeof name === 'string' && name.trim() !== '',
      )
      for (const name of groupMembers) covered.add(name)
      const id =
        typeof group.id === 'string' && group.id.trim() !== ''
          ? group.id.trim()
          : `stream-${index + 1}`
      const title =
        typeof group.title === 'string' && group.title.trim() !== '' ? group.title.trim() : id
      const streamGoal =
        typeof group.goal === 'string' && group.goal.trim() !== '' ? group.goal.trim() : undefined
      streams.push(buildWorkstream(id, title, groupMembers, memberByName, doneSet, streamGoal))
    })
    // 将未列在显式工作流中的额外非协调者成员补充归入兜底分组，避免进度漏计。
    const extras = effectiveWorkers.filter((m) => !covered.has(m.name)).map((m) => m.name)
    if (extras.length > 0) {
      streams.push(buildWorkstream('other', 'Other', extras, memberByName, doneSet))
    }
  } else {
    // 无显式概览文件时，自动按分片前缀（`<base>-1` / `<base>-2`）归并工作流，独立成员单独成组。
    const groups = new Map<string, { title: string; members: string[] }>()
    const shardBuckets = new Map<string, string[]>()
    for (const worker of effectiveWorkers) {
      const match = SHARD_NAME_RE.exec(worker.name)
      if (!match) continue
      const base = match[1]!
      const list = shardBuckets.get(base) ?? []
      list.push(worker.name)
      shardBuckets.set(base, list)
    }
    for (const worker of effectiveWorkers) {
      const match = SHARD_NAME_RE.exec(worker.name)
      const base = match && (shardBuckets.get(match[1]!)?.length ?? 0) > 1 ? match[1]! : null
      const key = base ?? worker.name
      const taskTitle = explicit?.tasks?.[worker.name]?.trim()
      const existing = groups.get(key)
      if (existing) {
        existing.members.push(worker.name)
      } else {
        groups.set(key, {
          title: base ?? taskTitle ?? worker.summary?.trim() ?? worker.name,
          members: [worker.name],
        })
      }
    }
    for (const [id, group] of groups) {
      streams.push(buildWorkstream(id, group.title, group.members, memberByName, doneSet))
    }
  }

  // 顶层完成数与总数按所有纳入统计的唯一工作流成员汇总（无工作流时退回 effectiveWorkers）。
  const trackedNames = new Set<string>()
  for (const stream of streams) {
    for (const name of stream.members) trackedNames.add(name)
  }
  if (trackedNames.size === 0) {
    for (const worker of effectiveWorkers) trackedNames.add(worker.name)
  }
  let doneCount = 0
  for (const name of trackedNames) {
    if (doneSet.has(name)) doneCount++
  }

  return {
    ...(goal ? { goal } : {}),
    doneCount,
    totalCount: trackedNames.size,
    streams,
  }
}

/** 依据成员运行态与概览进度推导 Swarm 整体状态。 */
export function deriveSwarmStatus(
  members: readonly SwarmMember[],
  overview: SwarmOverview,
  postCount = 0,
): SwarmStatus {
  if (members.some((m) => m.state === 'working')) return 'active'
  if (overview.totalCount > 0 && overview.doneCount >= overview.totalCount) return 'done'
  const workers = members.filter((m) => m.role !== 'coordinator')
  if (workers.length > 0 && workers.every((m) => m.state === 'killed')) return 'done'
  if (members.length === 0 && postCount === 0) return 'idle'
  return 'idle'
}

/** 将帖子正文折叠为适合侧边栏徽标与 Live Dock 展示的单行预览。 */
function formatPostPreview(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  const chars = [...collapsed]
  if (chars.length <= PREVIEW_MAX_CHARS) return collapsed
  return `${chars.slice(0, PREVIEW_MAX_CHARS).join('').trimEnd()}…`
}

/** 从完整 `SwarmSnapshot` 推导 `SessionSummary.swarm` 轻量摘要。 */
export function deriveSwarmBadgeSummary(
  snapshot: SwarmSnapshot,
  waitingApprovalCount = 0,
): SwarmBadgeSummary {
  let activeCount = 0
  let totalCount = 0
  for (const member of snapshot.members) {
    if (member.state === 'killed') continue
    totalCount++
    if (member.state === 'working') activeCount++
  }
  const latest =
    snapshot.posts.length > 0
      ? snapshot.posts.reduce((best, post) => (post.seq >= best.seq ? post : best))
      : undefined
  return {
    title: snapshot.title,
    activeCount,
    totalCount,
    postCount: snapshot.posts.length,
    waitingApprovalCount:
      Number.isFinite(waitingApprovalCount) && waitingApprovalCount > 0
        ? Math.floor(waitingApprovalCount)
        : 0,
    ...(latest
      ? {
          latestPost: {
            seq: latest.seq,
            agent: latest.agent,
            preview: formatPostPreview(latest.text),
          },
        }
      : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMemberRole(value: unknown): value is SwarmMemberRole {
  return (
    value === 'coordinator' || value === 'worker' || value === 'verifier' || value === 'monitor'
  )
}

function isWorkerRole(value: unknown): value is SwarmWorkerRole {
  return value === 'worker' || value === 'verifier' || value === 'monitor'
}

function isMemberState(value: unknown): value is SwarmMemberState {
  return value === 'working' || value === 'waiting' || value === 'stopped' || value === 'killed'
}

function isWorkspaceMode(value: unknown): value is SwarmWorkspaceMode {
  return value === 'inherit' || value === 'share' || value === 'branch'
}

function isPostKind(value: unknown): value is SwarmPostKind {
  return value === 'brief' || value === 'done' || value === 'stall' || value === 'normal'
}

/** 校验持久化或线上传输的 `SwarmMemberInfo` 结构合法性。 */
export function isSwarmMemberInfo(value: unknown): value is SwarmMemberInfo {
  if (!isRecord(value)) return false
  return (
    typeof value.coordinatorSessionId === 'string' &&
    value.coordinatorSessionId !== '' &&
    typeof value.name === 'string' &&
    value.name !== '' &&
    isWorkerRole(value.role) &&
    (value.model === null || typeof value.model === 'string') &&
    isWorkspaceMode(value.workspaceMode) &&
    typeof value.killed === 'boolean' &&
    typeof value.directPromptable === 'boolean'
  )
}

function isSwarmMember(value: unknown): value is SwarmMember {
  if (!isRecord(value)) return false
  return (
    typeof value.name === 'string' &&
    value.name !== '' &&
    typeof value.conversationId === 'string' &&
    (value.sessionId === undefined || typeof value.sessionId === 'string') &&
    isMemberRole(value.role) &&
    isMemberState(value.state) &&
    (value.quotaPaused === undefined || typeof value.quotaPaused === 'boolean') &&
    (value.model === null || typeof value.model === 'string') &&
    isWorkspaceMode(value.workspaceMode) &&
    Array.isArray(value.channels) &&
    value.channels.every((c) => typeof c === 'string') &&
    typeof value.lastReadSeq === 'number' &&
    Number.isFinite(value.lastReadSeq) &&
    typeof value.lastPostSeq === 'number' &&
    Number.isFinite(value.lastPostSeq) &&
    (value.summary === undefined || typeof value.summary === 'string')
  )
}

function isSwarmPost(value: unknown): value is SwarmPost {
  if (!isRecord(value)) return false
  return (
    typeof value.seq === 'number' &&
    Number.isSafeInteger(value.seq) &&
    value.seq > 0 &&
    typeof value.agent === 'string' &&
    typeof value.text === 'string' &&
    typeof value.time === 'string' &&
    isPostKind(value.kind) &&
    typeof value.channel === 'string' &&
    Array.isArray(value.mentions) &&
    value.mentions.every((m) => typeof m === 'string') &&
    Array.isArray(value.refs) &&
    value.refs.every((r) => typeof r === 'number' && Number.isSafeInteger(r) && r > 0)
  )
}

function isSwarmWorkstream(value: unknown): value is SwarmWorkstream {
  if (!isRecord(value)) return false
  return (
    typeof value.id === 'string' &&
    typeof value.title === 'string' &&
    (value.goal === undefined || typeof value.goal === 'string') &&
    Array.isArray(value.members) &&
    value.members.every((m) => typeof m === 'string') &&
    typeof value.doneCount === 'number' &&
    Number.isFinite(value.doneCount) &&
    typeof value.totalCount === 'number' &&
    Number.isFinite(value.totalCount) &&
    (value.status === 'pending' || value.status === 'active' || value.status === 'done')
  )
}

/** 校验持久化或快照恢复中的 `SwarmSnapshot` 结构合法性，损坏时由调用方安全忽略。 */
export function isSwarmSnapshot(value: unknown): value is SwarmSnapshot {
  if (!isRecord(value)) return false
  const overview = value.overview
  return (
    typeof value.swarmId === 'string' &&
    value.swarmId !== '' &&
    typeof value.title === 'string' &&
    (value.status === 'active' || value.status === 'idle' || value.status === 'done') &&
    (value.createdAt === null || typeof value.createdAt === 'string') &&
    (value.source === 'disk' || value.source === 'acp_fallback') &&
    Array.isArray(value.members) &&
    value.members.every(isSwarmMember) &&
    Array.isArray(value.posts) &&
    value.posts.every(isSwarmPost) &&
    Array.isArray(value.channels) &&
    value.channels.every((c) => typeof c === 'string') &&
    isRecord(overview) &&
    (overview.goal === undefined || typeof overview.goal === 'string') &&
    typeof overview.doneCount === 'number' &&
    Number.isFinite(overview.doneCount) &&
    typeof overview.totalCount === 'number' &&
    Number.isFinite(overview.totalCount) &&
    Array.isArray(overview.streams) &&
    overview.streams.every(isSwarmWorkstream)
  )
}
