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
  let allKilled = uniqueMembers.length > 0
  for (const name of uniqueMembers) {
    if (doneSet.has(name)) doneCount++
    const member = memberByName.get(name)
    if (member?.state === 'working') anyWorking = true
    if ((member?.lastPostSeq ?? 0) > 0) anyPosted = true
    if (member?.state !== 'killed') allKilled = false
  }
  const totalCount = uniqueMembers.length
  const effectiveDoneCount = allKilled ? totalCount : doneCount
  const status: SwarmWorkstream['status'] =
    totalCount > 0 && (effectiveDoneCount >= totalCount || allKilled)
      ? 'done'
      : anyWorking || doneCount > 0 || anyPosted
        ? 'active'
        : 'pending'
  return {
    id,
    title,
    ...(goal ? { goal } : {}),
    members: uniqueMembers,
    doneCount: effectiveDoneCount,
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
  const completedStreamMembers = new Set<string>()
  for (const stream of streams) {
    for (const name of stream.members) {
      trackedNames.add(name)
      if (stream.status === 'done') completedStreamMembers.add(name)
    }
  }
  if (trackedNames.size === 0) {
    for (const worker of effectiveWorkers) trackedNames.add(worker.name)
  }
  let doneCount = 0
  for (const name of trackedNames) {
    if (doneSet.has(name) || completedStreamMembers.has(name)) doneCount++
  }

  return {
    ...(goal ? { goal } : {}),
    doneCount,
    totalCount: trackedNames.size,
    streams,
  }
}

/** True when at least one worker exists and every worker has been permanently killed. */
function allSwarmWorkersKilled(members: readonly SwarmMember[]): boolean {
  const workers = members.filter((m) => m.role !== 'coordinator')
  return workers.length > 0 && workers.every((m) => m.state === 'killed')
}

export function deriveSwarmStatus(
  members: readonly SwarmMember[],
  overview: SwarmOverview,
  postCount = 0,
): SwarmStatus {
  // Once every worker has been killed, subsequent normal conversation on the coordinator must
  // not resurrect the ended swarm as active.
  if (allSwarmWorkersKilled(members)) return 'done'
  if (members.some((m) => m.state === 'working')) return 'active'
  if (overview.totalCount > 0 && overview.doneCount >= overview.totalCount) return 'done'
  if (overview.streams.length > 0 && overview.streams.every((stream) => stream.status === 'done')) {
    return 'done'
  }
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
  const endedByKill = allSwarmWorkersKilled(snapshot.members)
  let activeCount = 0
  let totalCount = 0
  for (const member of snapshot.members) {
    if (member.state === 'killed') continue
    totalCount++
    if (member.state === 'working' && !(endedByKill && member.role === 'coordinator')) {
      activeCount++
    }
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

/* ==================== Member Palette, Lanes & Board Derivation ==================== */

/** Semantic palette key for a Swarm member mark across lanes, board, and sidebar. */
export type SwarmMemberColorKey = 'blue' | 'purple' | 'green' | 'cyan' | 'pink'

/** Join-order color cycle for non-coordinator members (coordinator is fixed blue). */
export const SWARM_WORKER_COLOR_KEYS: readonly SwarmMemberColorKey[] = [
  'purple',
  'green',
  'cyan',
  'pink',
]

/** Pending approval request owned by a Swarm member's Kettu session. */
export interface SwarmPendingApproval {
  memberName: string
  sessionId: string
  entryId: string
  requestId: string | null
  title: string
  ask?: string
  requestedAt: number
  approveOptionId?: string | null
  rejectOptionId?: string | null
}

/** Block status on the Swarm member lanes timeline. */
export type SwarmLaneTaskStatus = 'done' | 'running' | 'waiting' | 'failed'

/** Member lane descriptor with deterministic color key. */
export interface SwarmLaneAgent {
  id: string
  name: string
  role: SwarmMemberRole
  model?: string
  colorKey: SwarmMemberColorKey
}

/** Single work stretch block derived for a member's lane. */
export interface SwarmLaneTask {
  id: string
  agentId: string
  title: string
  status: SwarmLaneTaskStatus
  start: number
  end?: number
  handoffTo?: string | string[]
  ask?: string
  summary?: string[]
  postSeq?: number
  approval?: SwarmPendingApproval
}

/** Complete derived lanes model shared by the Swarm panel and top-bar counts. */
export interface SwarmLanesResult {
  agents: SwarmLaneAgent[]
  tasks: SwarmLaneTask[]
  workingCount: number
  needsYouCount: number
  startedAt: number
  latestActivityAt: number
  now: number
}

/** Board message kind matching CollaborationStream. */
export type SwarmBoardMessageKind = 'ask' | 'reply' | 'handoff' | 'share' | 'question' | 'spawn'

/** Derived board message entry for CollaborationStream. */
export interface SwarmBoardMessage {
  id: string
  seq: number
  channel: string
  from: string
  to: string | string[]
  /** Resolved member names targeted when `@#channel` mentions expand to subscribed members. */
  audience?: string[]
  kind: SwarmBoardMessageKind
  text: string
  at?: string
  replyTo?: string
}

const MINUTE_MS = 60_000
export const SWARM_PANEL_SPAN_MS = 12 * MINUTE_MS
export const SWARM_MAX_MIN_SPAN_MS = 10 * MINUTE_MS
export const SWARM_MAX_MAX_SPAN_MS = 120 * MINUTE_MS
const UNPROMPTED_FALLBACK_MS = MINUTE_MS
const HANDOFF_CLOCK_SLACK_MS = 1_000
const MAX_TOOLTIP_SUMMARY_LINES = 3

const TZ_STEP_MS = 15 * MINUTE_MS
const MIN_TZ_OFFSET_MS = -12 * 60 * MINUTE_MS
const MAX_TZ_OFFSET_MS = 14 * 60 * MINUTE_MS
const TZ_CLOCK_JITTER_MS = MINUTE_MS
const TZ_MAX_ANCHOR_GAP_MS = 14 * MINUTE_MS

const NAIVE_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/
const EXPLICIT_ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))$/

/**
 * Assigns each member a stable color key keyed by lowercased member name:
 * coordinator is fixed blue; other members cycle purple -> green -> cyan -> pink in join order.
 */
export function assignSwarmMemberColors(
  members: readonly Pick<SwarmMember, 'name' | 'role'>[],
): Record<string, SwarmMemberColorKey> {
  const colors: Record<string, SwarmMemberColorKey> = {}
  let workerIndex = 0
  for (const member of members) {
    const key = member.name.trim().toLowerCase()
    if (!key || key in colors) continue
    if (member.role === 'coordinator') {
      colors[key] = 'blue'
    } else {
      colors[key] = SWARM_WORKER_COLOR_KEYS[workerIndex % SWARM_WORKER_COLOR_KEYS.length]!
      workerIndex++
    }
  }
  return colors
}

/** Looks up a member's color key from an assignment map, falling back to purple. */
export function swarmMemberColorOf(
  colors: Readonly<Record<string, SwarmMemberColorKey>>,
  name: string,
): SwarmMemberColorKey {
  return colors[name.trim().toLowerCase()] ?? 'purple'
}

function buildValidatedUtcMs(
  yearStr: string,
  monthStr: string,
  dayStr: string,
  hourStr: string,
  minuteStr: string,
  secondStr: string | undefined,
  fracStr: string | undefined,
): number | null {
  const year = Number.parseInt(yearStr, 10)
  const month = Number.parseInt(monthStr, 10)
  const day = Number.parseInt(dayStr, 10)
  const hour = Number.parseInt(hourStr, 10)
  const minute = Number.parseInt(minuteStr, 10)
  const second = secondStr ? Number.parseInt(secondStr, 10) : 0
  const ms = fracStr ? Number.parseInt(fracStr.slice(0, 3).padEnd(3, '0'), 10) : 0
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null
  }
  const epoch = Date.UTC(year, month - 1, day, hour, minute, second, ms)
  if (!Number.isFinite(epoch)) return null
  const check = new Date(epoch)
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null
  }
  return epoch
}

/**
 * Detects a timezone-naive datetime string (`YYYY-MM-DD[ T]HH:MM(:SS(.sss)?)?` with no trailing
 * `Z` or `+/-HH:MM`) and interprets its wall-clock fields as UTC epoch milliseconds.
 * Returns null for explicit-timezone strings, short `HH:MM` clocks, or invalid dates.
 */
export function parseNaiveSwarmTimestampAsUtc(raw: string | null | undefined): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const match = NAIVE_DATETIME_RE.exec(trimmed)
  if (!match) return null
  return buildValidatedUtcMs(
    match[1]!,
    match[2]!,
    match[3]!,
    match[4]!,
    match[5]!,
    match[6],
    match[7],
  )
}

/**
 * Parses an ISO-8601 datetime string carrying an explicit `Z` or `+/-HH:MM` timezone suffix
 * into UTC epoch milliseconds. Returns null for timezone-naive strings or invalid dates.
 */
export function parseExplicitUtcTimestamp(raw: string | null | undefined): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const match = EXPLICIT_ISO_DATETIME_RE.exec(trimmed)
  if (!match) return null
  const baseUtc = buildValidatedUtcMs(
    match[1]!,
    match[2]!,
    match[3]!,
    match[4]!,
    match[5]!,
    match[6],
    match[7],
  )
  if (baseUtc === null) return null
  if (match[8]) return baseUtc
  const sign = match[9] === '-' ? -1 : 1
  const tzHours = Number.parseInt(match[10]!, 10)
  const tzMinutes = Number.parseInt(match[11]!, 10)
  if (tzHours > 23 || tzMinutes > 59) return null
  const tzOffsetMs = sign * (tzHours * 60 + tzMinutes) * MINUTE_MS
  return baseUtc - tzOffsetMs
}

/**
 * Infers the writer's timezone offset (a multiple of 15 minutes in [-12h, +14h]) by comparing
 * a timezone-naive post timestamp (parsed as UTC) against an explicit UTC anchor:
 * - `relation === 'after'`: sample occurs at or shortly after `anchorMs` (e.g. `created_at`),
 *   accepting residuals in [-60s, +14m].
 * - `relation === 'before'`: sample occurs at or shortly before `anchorMs` (e.g. file `mtime`),
 *   accepting residuals in [-14m, +60s].
 */
export function inferSwarmNaiveTimezoneOffsetMs(
  sampleNaiveUtcMs: number,
  anchorMs: number,
  relation: 'after' | 'before',
): number | null {
  if (!Number.isFinite(sampleNaiveUtcMs) || !Number.isFinite(anchorMs)) return null
  const rawDiff = sampleNaiveUtcMs - anchorMs
  const rawOffset =
    relation === 'after'
      ? Math.floor((rawDiff + TZ_CLOCK_JITTER_MS) / TZ_STEP_MS) * TZ_STEP_MS
      : Math.ceil((rawDiff - TZ_CLOCK_JITTER_MS) / TZ_STEP_MS) * TZ_STEP_MS
  const offset = rawOffset === 0 ? 0 : rawOffset
  if (offset < MIN_TZ_OFFSET_MS || offset > MAX_TZ_OFFSET_MS) return null
  const residual = sampleNaiveUtcMs - offset - anchorMs
  if (relation === 'after') {
    return residual >= -TZ_CLOCK_JITTER_MS && residual <= TZ_MAX_ANCHOR_GAP_MS ? offset : null
  }
  return residual >= -TZ_MAX_ANCHOR_GAP_MS && residual <= TZ_CLOCK_JITTER_MS ? offset : null
}

/**
 * Infers a writer timezone offset for timezone-naive board post timestamps using an explicit
 * UTC/offset `createdAt` anchor and the earliest naive post (by `seq`).
 */
export function inferSwarmNaiveOffsetFromCreatedAt(
  createdAt: string | null | undefined,
  posts: readonly Pick<SwarmPost, 'seq' | 'time'>[],
): number | null {
  const anchorMs = parseExplicitUtcTimestamp(createdAt)
  if (anchorMs === null) return null
  let earliestSeq = Number.POSITIVE_INFINITY
  let earliestNaiveMs: number | null = null
  for (const post of posts) {
    const naiveMs = parseNaiveSwarmTimestampAsUtc(post.time)
    if (naiveMs === null) continue
    if (post.seq < earliestSeq) {
      earliestSeq = post.seq
      earliestNaiveMs = naiveMs
    }
  }
  if (earliestNaiveMs === null) return null
  return inferSwarmNaiveTimezoneOffsetMs(earliestNaiveMs, anchorMs, 'after')
}

/**
 * Parses a Swarm timestamp (ISO-8601, `YYYY-MM-DD HH:MM:SS`, or local `HH:MM[:SS]`) into epoch ms.
 * When `naiveOffsetMs` is provided, timezone-naive datetimes are converted to UTC using that offset.
 * Returns null when the input cannot be parsed.
 */
export function parseSwarmTimestamp(
  raw: string | null | undefined,
  referenceMs: number,
  naiveOffsetMs?: number | null,
): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  const shortTime = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed)
  if (shortTime) {
    const hh = Number.parseInt(shortTime[1]!, 10)
    const mm = Number.parseInt(shortTime[2]!, 10)
    const ss = shortTime[3] ? Number.parseInt(shortTime[3], 10) : 0
    if (hh > 23 || mm > 59 || ss > 59) return null
    const ref = new Date(referenceMs)
    const candidate = new Date(
      ref.getFullYear(),
      ref.getMonth(),
      ref.getDate(),
      hh,
      mm,
      ss,
    ).getTime()
    // If HH:MM falls far ahead of referenceMs, treat it as previous day.
    return candidate - referenceMs > 12 * 60 * MINUTE_MS
      ? candidate - 24 * 60 * MINUTE_MS
      : candidate
  }

  if (typeof naiveOffsetMs === 'number' && Number.isFinite(naiveOffsetMs)) {
    const naiveUtcMs = parseNaiveSwarmTimestampAsUtc(trimmed)
    if (naiveUtcMs !== null) {
      return naiveUtcMs - naiveOffsetMs
    }
  }

  const explicitUtcMs = parseExplicitUtcTimestamp(trimmed)
  if (explicitUtcMs !== null) return explicitUtcMs

  let parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed) && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(trimmed)) {
    parsed = Date.parse(trimmed.replace(' ', 'T'))
  }
  return Number.isFinite(parsed) ? parsed : null
}

/** Cleans inline Markdown formatting and `[done]`/`[stall]` tags from a single line of text. */
function cleanMarkdownLine(rawLine: string): string {
  let line = rawLine.trim()
  if (!line) return ''
  // Ignore fenced code delimiters.
  if (/^(?:`{3,}|~{3,})/.test(line)) return ''
  // Strip heading, blockquote, and list markers.
  line = line.replace(/^(?:>\s*)+/, '')
  line = line.replace(/^#{1,6}\s+/, '')
  line = line.replace(/^(?:[-*+]|\d+[.)])\s+/, '')
  // Strip [done] / [stall] / [stalled] tags and any separator immediately following them.
  line = line.replace(/\[(?:done|stall(?:ed)?)\]/gi, ' ')
  // Replace Markdown links and images with their label text.
  line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  line = line.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  // Unwrap inline code spans and emphasis markers.
  line = line.replace(/`+([^`]+)`+/g, '$1')
  line = line.replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
  line = line.replace(/(?<!\w)(\*|_)(?!\s)(.+?)(?<!\s)\1(?!\w)/g, '$2')
  line = line.replace(/\s+/g, ' ').trim()
  // Clean leading punctuation left after removing a leading tag such as "[done]: ..." or "[done] - ...".
  line = line.replace(/^[:\-—–·]+\s*/, '').trim()
  return line
}

/**
 * Extracts a block's title from a post or summary: the first non-empty line stripped of Markdown
 * syntax and `[done]` / `[stall]` tags.
 */
export function stripSwarmPostTitle(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  for (const raw of lines) {
    const cleaned = cleanMarkdownLine(raw)
    if (cleaned) return cleaned
  }
  return ''
}

/** Extracts up to three concise summary lines after the title line for a block's tooltip. */
function extractSwarmPostSummary(text: string): string[] | undefined {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  let skippedTitle = false
  const out: string[] = []
  for (const raw of lines) {
    const cleaned = cleanMarkdownLine(raw)
    if (!cleaned) continue
    if (!skippedTitle) {
      skippedTitle = true
      continue
    }
    out.push(cleaned)
    if (out.length >= MAX_TOOLTIP_SUMMARY_LINES) break
  }
  return out.length > 0 ? out : undefined
}

interface TimedPost {
  post: SwarmPost
  agentKey: string
  ts: number
}

/** Normalizes a Swarm channel identifier (trimmed, lowercased, without leading `#`). */
export function normalizeSwarmChannel(raw: string): string {
  return raw.trim().toLowerCase().replace(/^#+/, '')
}

/**
 * Returns true when `post.mentions` targets `memberName` directly, via `@all`, or via any
 * subscribed `@#channel` mention (never matching the post's own author).
 */
export function swarmPostMentionsMember(
  post: Pick<SwarmPost, 'agent' | 'mentions'>,
  memberName: string,
  memberChannels: Iterable<string>,
): boolean {
  const selfKey = memberName.trim().toLowerCase()
  if (!selfKey || post.agent.trim().toLowerCase() === selfKey) return false
  let channelKeys: Set<string> | null = null
  for (const rawMention of post.mentions) {
    const mention = rawMention.trim().toLowerCase()
    if (!mention) continue
    if (mention === 'all' || mention === selfKey) return true
    if (mention.startsWith('#')) {
      const channel = normalizeSwarmChannel(mention)
      if (!channel) continue
      if (channelKeys === null) {
        channelKeys = new Set<string>()
        for (const ch of memberChannels) {
          const normalized = normalizeSwarmChannel(ch)
          if (normalized) channelKeys.add(normalized)
        }
      }
      if (channelKeys.has(channel)) return true
    }
  }
  return false
}

/**
 * Resolves valid prior post references for `post`, ignoring self-references (`seq === post.seq`),
 * future post-number collisions (`seq > post.seq`), and unknown sequence numbers.
 */
function resolvePriorRefPosts(
  post: Pick<SwarmPost, 'seq' | 'refs'>,
  postBySeq: ReadonlyMap<number, SwarmPost>,
): SwarmPost[] {
  const out: SwarmPost[] = []
  const seen = new Set<number>()
  for (const seq of post.refs) {
    if (seq >= post.seq || seen.has(seq)) continue
    const refPost = postBySeq.get(seq)
    if (!refPost) continue
    seen.add(seq)
    out.push(refPost)
  }
  return out
}

interface SwarmMentionIndex {
  canonicalNameByKey: ReadonlyMap<string, string>
  canonicalChannelByKey: ReadonlyMap<string, string>
  subscribersByChannel: ReadonlyMap<string, readonly string[]>
}

interface ResolvedSwarmPostMentionTargets {
  broadcast: boolean
  hasChannelMention: boolean
  displayTargets: string[]
  memberTargets: string[]
}

function buildSwarmMentionIndex(
  members: readonly Pick<SwarmMember, 'name' | 'channels'>[],
  snapshotChannels: readonly string[] = [],
  channelEligibleKeys?: ReadonlySet<string>,
): SwarmMentionIndex {
  const canonicalNameByKey = new Map<string, string>()
  const canonicalChannelByKey = new Map<string, string>()
  const subscribersByChannel = new Map<string, string[]>()

  const registerChannel = (raw: string): string => {
    const trimmed = raw.trim().replace(/^#+/, '')
    const key = trimmed.toLowerCase()
    if (key && !canonicalChannelByKey.has(key)) {
      canonicalChannelByKey.set(key, trimmed)
    }
    return key
  }

  for (const ch of snapshotChannels) registerChannel(ch)

  for (const member of members) {
    const memberKey = member.name.trim().toLowerCase()
    if (!memberKey) continue
    if (!canonicalNameByKey.has(memberKey)) {
      canonicalNameByKey.set(memberKey, member.name)
    }
    const eligible = channelEligibleKeys ? channelEligibleKeys.has(memberKey) : true
    const seenMemberChannels = new Set<string>()
    for (const ch of member.channels) {
      const chKey = registerChannel(ch)
      if (!chKey || !eligible || seenMemberChannels.has(chKey)) continue
      seenMemberChannels.add(chKey)
      let list = subscribersByChannel.get(chKey)
      if (!list) {
        list = []
        subscribersByChannel.set(chKey, list)
      }
      list.push(canonicalNameByKey.get(memberKey)!)
    }
  }

  return { canonicalNameByKey, canonicalChannelByKey, subscribersByChannel }
}

function resolveSwarmPostMentionTargets(
  post: Pick<SwarmPost, 'agent' | 'mentions'>,
  index: SwarmMentionIndex,
): ResolvedSwarmPostMentionTargets {
  const rawFromKey = post.agent.trim().toLowerCase()
  const fromKey = rawFromKey === 'user' ? 'you' : rawFromKey
  const displayTargets: string[] = []
  const seenDisplay = new Set<string>()
  const memberTargets: string[] = []
  const seenMembers = new Set<string>()
  let broadcast = false
  let hasChannelMention = false

  const addDisplay = (label: string) => {
    const key = label.toLowerCase()
    if (!key || seenDisplay.has(key)) return
    seenDisplay.add(key)
    displayTargets.push(label)
  }

  const addMember = (name: string) => {
    const key = name.trim().toLowerCase()
    if (!key || key === fromKey || seenMembers.has(key)) return
    seenMembers.add(key)
    memberTargets.push(name)
  }

  for (const rawMention of post.mentions) {
    const mKey = rawMention.trim().toLowerCase()
    if (!mKey) continue
    if (mKey === 'all') {
      broadcast = true
      break
    }
    if (mKey.startsWith('#')) {
      const chKey = normalizeSwarmChannel(mKey)
      if (!chKey) continue
      hasChannelMention = true
      const canonicalCh = index.canonicalChannelByKey.get(chKey) ?? chKey
      addDisplay(`#${canonicalCh}`)
      for (const subscriber of index.subscribersByChannel.get(chKey) ?? []) {
        addMember(subscriber)
      }
      continue
    }
    const resolved =
      mKey === 'you' || mKey === 'user'
        ? 'you'
        : (index.canonicalNameByKey.get(mKey) ?? rawMention.trim())
    if (resolved.toLowerCase() === fromKey) continue
    addDisplay(resolved)
    addMember(resolved)
  }

  return { broadcast, hasChannelMention, displayTargets, memberTargets }
}

function postTargetsMember(
  post: SwarmPost,
  memberKey: string,
  memberChannels: readonly string[],
  postBySeq: ReadonlyMap<number, SwarmPost>,
): boolean {
  if (post.agent.trim().toLowerCase() === memberKey) return false
  if (swarmPostMentionsMember(post, memberKey, memberChannels)) return true
  for (const refPost of resolvePriorRefPosts(post, postBySeq)) {
    if (refPost.agent.trim().toLowerCase() === memberKey) return true
  }
  return false
}

/**
 * Returns true when a derived board message involves `memberId` as sender, direct recipient,
 * `@#channel` subscriber (`audience`), or `@all` broadcast target.
 */
export function swarmBoardMessageInvolvesMember(
  message: Pick<SwarmBoardMessage, 'from' | 'to' | 'audience'>,
  memberId: string,
): boolean {
  if (message.from === memberId) return true
  const to = Array.isArray(message.to) ? message.to : [message.to]
  if (to.includes(memberId)) return true
  if (message.audience?.includes(memberId)) return true
  return to.includes('all') && message.from !== memberId
}

/**
 * Counts active working members and pending approval ("needs you") members with the exact same
 * semantics used by the lanes header and the top-bar chip.
 * Members currently blocked on a pending approval count under `needsYouCount`, not `workingCount`.
 * A member's `state: 'waiting'` (idle on the board) never counts as `needsYouCount`.
 */
export function countSwarmActivity(
  snapshot: SwarmSnapshot | null,
  pendingApprovals: readonly SwarmPendingApproval[],
  badge?: SwarmBadgeSummary | null,
): { workingCount: number; needsYouCount: number } {
  if (!snapshot) {
    const needsYouCount = Math.max(pendingApprovals.length, badge?.waitingApprovalCount ?? 0)
    const rawActive = badge?.activeCount ?? 0
    return {
      workingCount: Math.max(0, rawActive - needsYouCount),
      needsYouCount,
    }
  }

  const approvalMembers = new Set<string>()
  for (const approval of pendingApprovals) {
    const key = approval.memberName.trim().toLowerCase()
    if (key) approvalMembers.add(key)
  }

  const endedByKill = allSwarmWorkersKilled(snapshot.members)
  let workingCount = 0
  let matchedApprovals = 0
  for (const member of snapshot.members) {
    const key = member.name.trim().toLowerCase()
    if (approvalMembers.has(key)) {
      matchedApprovals++
      continue
    }
    if (member.state === 'working' && !(endedByKill && member.role === 'coordinator')) {
      workingCount++
    }
  }
  // Include any pending approval whose member is not yet listed in snapshot.members.
  const unmatchedApprovals = Math.max(0, approvalMembers.size - matchedApprovals)
  return {
    workingCount,
    needsYouCount: matchedApprovals + unmatchedApprovals,
  }
}

/**
 * Computes the lanes time window span:
 * - Side panel: fixed 12 minutes;
 * - Maximized: covers the runtime from `startedAt` to `now`, clamped to 10 minutes .. 2 hours.
 */
export function computeSwarmTimelineSpan(
  lanes: Pick<SwarmLanesResult, 'startedAt' | 'now'>,
  maximized: boolean,
): number {
  if (!maximized) return SWARM_PANEL_SPAN_MS
  const runtime = Math.max(0, lanes.now - lanes.startedAt)
  const rounded = Math.ceil(runtime / MINUTE_MS) * MINUTE_MS
  return Math.max(SWARM_MAX_MIN_SPAN_MS, Math.min(SWARM_MAX_MAX_SPAN_MS, rounded))
}

/**
 * Derives the Swarm member lanes timeline (agents, work blocks, handoff curves, and counts)
 * purely from `SwarmSnapshot`, per-member pending approval requests, and `now`.
 */
export function deriveSwarmLanes(
  snapshot: SwarmSnapshot,
  pendingApprovals: readonly SwarmPendingApproval[],
  now: number,
  options?: { memberTurnStartedAt?: Readonly<Record<string, number>> },
): SwarmLanesResult {
  const sortedPosts = [...snapshot.posts].sort((a, b) => a.seq - b.seq)
  const postBySeq = new Map<number, SwarmPost>(sortedPosts.map((p) => [p.seq, p]))
  const createdAtMs = parseSwarmTimestamp(snapshot.createdAt, now)
  const naiveOffsetMs = inferSwarmNaiveOffsetFromCreatedAt(snapshot.createdAt, sortedPosts)

  const timedPosts: TimedPost[] = []
  let prevParsedTs: number | null = createdAtMs
  for (const post of sortedPosts) {
    const parsed = parseSwarmTimestamp(post.time, now, naiveOffsetMs)
    const ts = parsed ?? prevParsedTs ?? now - UNPROMPTED_FALLBACK_MS
    prevParsedTs = ts
    timedPosts.push({
      post,
      agentKey: post.agent.trim().toLowerCase(),
      ts,
    })
  }

  const approvalsByMember = new Map<string, SwarmPendingApproval[]>()
  for (const approval of pendingApprovals) {
    const key = approval.memberName.trim().toLowerCase()
    if (!key) continue
    const list = approvalsByMember.get(key) ?? []
    list.push(approval)
    approvalsByMember.set(key, list)
  }
  for (const list of approvalsByMember.values()) {
    list.sort((a, b) => a.requestedAt - b.requestedAt)
  }

  const speakers = new Set(timedPosts.map((tp) => tp.agentKey))
  const visibleMembers: SwarmMember[] = []
  const seenKeys = new Set<string>()
  for (const member of snapshot.members) {
    const key = member.name.trim().toLowerCase()
    if (!key || seenKeys.has(key)) continue
    if (member.state === 'killed' && !speakers.has(key) && !approvalsByMember.has(key)) {
      continue
    }
    seenKeys.add(key)
    visibleMembers.push(member)
  }
  // Ensure any member with a pending approval who is not yet in snapshot.members still gets a lane.
  for (const [key, list] of approvalsByMember) {
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    const first = list[0]!
    visibleMembers.push({
      name: first.memberName,
      conversationId: '',
      sessionId: first.sessionId,
      role: inferSwarmMemberRole(first.memberName),
      state: 'working',
      model: null,
      workspaceMode: 'inherit',
      channels: [DEFAULT_SWARM_CHANNEL],
      lastReadSeq: 0,
      lastPostSeq: 0,
    })
  }

  const colorMap = assignSwarmMemberColors(visibleMembers)
  const agents: SwarmLaneAgent[] = visibleMembers.map((member) => ({
    id: member.name,
    name: member.name,
    role: member.role,
    ...(member.model ? { model: member.model } : {}),
    colorKey: swarmMemberColorOf(colorMap, member.name),
  }))
  const canonicalNameByKey = new Map(agents.map((a) => [a.id.toLowerCase(), a.id]))
  const mentionIndex = buildSwarmMentionIndex(visibleMembers, snapshot.channels)

  interface InternalTask extends SwarmLaneTask {
    agentKey: string
    endPost?: TimedPost
  }

  const tasks: InternalTask[] = []
  let workingCount = 0
  let needsYouCount = 0

  for (const member of visibleMembers) {
    const memberKey = member.name.trim().toLowerCase()
    const ownPosts = timedPosts.filter((tp) => tp.agentKey === memberKey)
    const turnStartedAt = options?.memberTurnStartedAt?.[memberKey]

    let prevOwnSeq = 0
    let prevOwnTs: number | null = null
    let lastBlockEnd: number | null = null
    let openStall: { tp: TimedPost; task: InternalTask } | null = null

    const findTrigger = (afterSeq: number, beforeSeq: number | null): TimedPost | undefined => {
      for (const tp of timedPosts) {
        if (tp.post.seq <= afterSeq) continue
        if (beforeSeq !== null && tp.post.seq >= beforeSeq) break
        if (postTargetsMember(tp.post, memberKey, member.channels, postBySeq)) return tp
      }
      return undefined
    }

    for (const tp of ownPosts) {
      const { post, ts } = tp
      if (openStall) {
        const interveningTrigger = findTrigger(openStall.tp.post.seq, post.seq)
        if (
          post.kind !== 'stall' &&
          interveningTrigger &&
          interveningTrigger.ts > openStall.tp.ts &&
          interveningTrigger.ts < ts
        ) {
          // Unblocked by a message before posting again: close stall at the trigger, then draw done.
          openStall.task.end = interveningTrigger.ts
          lastBlockEnd = interveningTrigger.ts
          openStall = null
        } else {
          // Stalled until this member posts again.
          const stallEnd = Math.max(openStall.task.start, ts)
          openStall.task.end = stallEnd
          lastBlockEnd = stallEnd
          if (post.kind !== 'stall') {
            openStall.task.endPost = tp
            openStall = null
            prevOwnSeq = post.seq
            prevOwnTs = ts
            continue
          }
          openStall = null
        }
      }

      if (post.kind === 'stall') {
        const start = lastBlockEnd !== null ? Math.max(lastBlockEnd, ts) : ts
        const stallTask: InternalTask = {
          id: `stall-${post.seq}`,
          agentId: member.name,
          agentKey: memberKey,
          title: stripSwarmPostTitle(post.text) || member.name,
          status: 'failed',
          start,
          summary: extractSwarmPostSummary(post.text),
          postSeq: post.seq,
        }
        tasks.push(stallTask)
        openStall = { tp, task: stallTask }
        prevOwnSeq = post.seq
        prevOwnTs = ts
        continue
      }

      const trigger = findTrigger(prevOwnSeq, post.seq)
      let rawStart: number
      if (trigger) {
        rawStart = trigger.ts
      } else if (prevOwnTs !== null) {
        rawStart = Math.max(prevOwnTs, ts - UNPROMPTED_FALLBACK_MS)
      } else {
        rawStart = ts - UNPROMPTED_FALLBACK_MS
      }
      let start = lastBlockEnd !== null ? Math.max(lastBlockEnd, rawStart) : rawStart
      if (start > ts) start = ts
      const end = Math.max(start, ts)

      tasks.push({
        id: `p-${post.seq}`,
        agentId: member.name,
        agentKey: memberKey,
        title: stripSwarmPostTitle(post.text) || member.name,
        status: 'done',
        start,
        end,
        summary: extractSwarmPostSummary(post.text),
        postSeq: post.seq,
        endPost: tp,
      })

      lastBlockEnd = end
      prevOwnSeq = post.seq
      prevOwnTs = ts
    }

    const memberApprovals = approvalsByMember.get(memberKey)
    const activeApproval = memberApprovals?.[0]

    if (activeApproval) {
      const requestedAt = Number.isFinite(activeApproval.requestedAt)
        ? activeApproval.requestedAt
        : now - UNPROMPTED_FALLBACK_MS
      if (openStall) {
        const stallEnd = Math.max(openStall.task.start, Math.min(now, requestedAt))
        openStall.task.end = stallEnd
        lastBlockEnd = stallEnd
      }
      const rawStart = lastBlockEnd !== null ? Math.max(lastBlockEnd, requestedAt) : requestedAt
      const start = Math.min(now, rawStart)
      tasks.push({
        id: `ask-${activeApproval.sessionId}-${activeApproval.entryId}`,
        agentId: member.name,
        agentKey: memberKey,
        title: activeApproval.title || member.name,
        status: 'waiting',
        start,
        ...(activeApproval.ask ? { ask: activeApproval.ask } : {}),
        approval: activeApproval,
      })
      needsYouCount++
    } else if (
      member.state === 'working' &&
      !(allSwarmWorkersKilled(snapshot.members) && member.role === 'coordinator')
    ) {
      const trigger = findTrigger(prevOwnSeq, null)
      if (openStall) {
        const resumeAt = trigger
          ? Math.max(openStall.task.start, trigger.ts)
          : turnStartedAt && turnStartedAt > openStall.task.start
            ? Math.min(now, turnStartedAt)
            : openStall.task.start
        openStall.task.end = resumeAt
        lastBlockEnd = resumeAt
      }
      let rawStart: number
      if (trigger) {
        rawStart = trigger.ts
      } else if (prevOwnTs !== null) {
        rawStart = turnStartedAt && turnStartedAt > prevOwnTs ? turnStartedAt : prevOwnTs
      } else {
        rawStart = turnStartedAt ?? createdAtMs ?? now - UNPROMPTED_FALLBACK_MS
      }
      const start = Math.min(
        now,
        lastBlockEnd !== null ? Math.max(lastBlockEnd, rawStart) : rawStart,
      )
      const cleanedSummary = member.summary ? stripSwarmPostTitle(member.summary) : ''
      tasks.push({
        id: `run-${member.name}`,
        agentId: member.name,
        agentKey: memberKey,
        title: cleanedSummary || member.name,
        status: 'running',
        start,
      })
      workingCount++
    }
    // Note: if openStall is still non-null here, the member posted [stall] and hasn't posted again
    // (nor resumed / asked approval), so the red Stalled block stays open until now.
  }

  // Group tasks per agent sorted by start time for handoff curve resolution.
  const tasksByAgent = new Map<string, InternalTask[]>()
  for (const task of tasks) {
    const list = tasksByAgent.get(task.agentKey) ?? []
    list.push(task)
    tasksByAgent.set(task.agentKey, list)
  }
  for (const list of tasksByAgent.values()) {
    list.sort((a, b) => a.start - b.start || (a.postSeq ?? Infinity) - (b.postSeq ?? Infinity))
  }

  // Handoff curves: a completed block whose ending post @-mentions or #seq-references another
  // member connects to that member's next block.
  for (const task of tasks) {
    if (task.status !== 'done' || !task.endPost) continue
    const endPost = task.endPost
    const targetKeys: string[] = []
    const seenTargets = new Set<string>()
    const addTarget = (rawKey: string) => {
      const key = rawKey.trim().toLowerCase()
      if (!key || key === task.agentKey || seenTargets.has(key)) return
      if (!canonicalNameByKey.has(key)) return
      seenTargets.add(key)
      targetKeys.push(key)
    }

    const resolvedMentions = resolveSwarmPostMentionTargets(endPost.post, mentionIndex)
    if (resolvedMentions.broadcast) {
      for (const key of canonicalNameByKey.keys()) addTarget(key)
    } else {
      for (const target of resolvedMentions.memberTargets) addTarget(target)
    }
    for (const refPost of resolvePriorRefPosts(endPost.post, postBySeq)) {
      addTarget(refPost.agent)
    }

    const handoffIds: string[] = []
    for (const targetKey of targetKeys) {
      const candidateTasks = tasksByAgent.get(targetKey)
      if (!candidateTasks) continue
      const next = candidateTasks.find((candidate) => {
        if (candidate.postSeq !== undefined && candidate.postSeq <= endPost.post.seq) return false
        return candidate.start >= endPost.ts - HANDOFF_CLOCK_SLACK_MS
      })
      if (next && !handoffIds.includes(next.id)) {
        handoffIds.push(next.id)
      }
    }
    if (handoffIds.length === 1) {
      task.handoffTo = handoffIds[0]
    } else if (handoffIds.length > 1) {
      task.handoffTo = handoffIds
    }
  }

  let startedAt = createdAtMs ?? Number.POSITIVE_INFINITY
  let latestActivityAt = createdAtMs ?? 0
  for (const tp of timedPosts) {
    if (tp.ts < startedAt) startedAt = tp.ts
    if (tp.ts > latestActivityAt) latestActivityAt = tp.ts
  }
  for (const task of tasks) {
    if (task.start < startedAt) startedAt = task.start
    const endTs = task.end ?? now
    if (endTs > latestActivityAt) latestActivityAt = endTs
  }
  if (!Number.isFinite(startedAt)) {
    startedAt = now - SWARM_PANEL_SPAN_MS
  }
  if (latestActivityAt <= 0) {
    latestActivityAt = now
  }

  const publicTasks: SwarmLaneTask[] = tasks.map((internal) => {
    const out: SwarmLaneTask = {
      id: internal.id,
      agentId: internal.agentId,
      title: internal.title,
      status: internal.status,
      start: internal.start,
      ...(internal.end !== undefined ? { end: internal.end } : {}),
      ...(internal.handoffTo !== undefined ? { handoffTo: internal.handoffTo } : {}),
      ...(internal.ask !== undefined ? { ask: internal.ask } : {}),
      ...(internal.summary !== undefined ? { summary: internal.summary } : {}),
      ...(internal.postSeq !== undefined ? { postSeq: internal.postSeq } : {}),
      ...(internal.approval !== undefined ? { approval: internal.approval } : {}),
    }
    return out
  })

  return {
    agents,
    tasks: publicTasks,
    workingCount,
    needsYouCount,
    startedAt,
    latestActivityAt,
    now,
  }
}

/**
 * Formats a Swarm post timestamp compactly as `HH:MM` (or returns an already-short string).
 * When `naiveOffsetMs` is provided, timezone-naive datetimes are calibrated to UTC before
 * converting to the viewer's local clock.
 */
function formatBoardClock(raw: string, naiveOffsetMs?: number | null): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(trimmed)) return trimmed.slice(0, 5)

  let parsed: number | null = null
  if (typeof naiveOffsetMs === 'number' && Number.isFinite(naiveOffsetMs)) {
    const naiveUtcMs = parseNaiveSwarmTimestampAsUtc(trimmed)
    if (naiveUtcMs !== null) {
      parsed = naiveUtcMs - naiveOffsetMs
    }
  }
  if (parsed === null) {
    parsed = parseExplicitUtcTimestamp(trimmed)
  }
  if (parsed === null) {
    let fallback = Date.parse(trimmed)
    if (!Number.isFinite(fallback) && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(trimmed)) {
      fallback = Date.parse(trimmed.replace(' ', 'T'))
    }
    if (!Number.isFinite(fallback)) return trimmed
    parsed = fallback
  }
  const date = new Date(parsed)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/**
 * Derives `CollaborationStream` messages from `SwarmSnapshot.posts`.
 * A question addressed to `you` carries `kind: 'question'` (showing the amber "Needs you" badge)
 * ONLY while the sender has an unanswered pending approval request; once settled, it becomes a
 * regular `'ask'` message.
 */
export function deriveSwarmBoardMessages(
  snapshot: SwarmSnapshot,
  pendingApprovals: readonly SwarmPendingApproval[],
): SwarmBoardMessage[] {
  const sortedPosts = [...snapshot.posts].sort((a, b) => a.seq - b.seq)
  const naiveOffsetMs = inferSwarmNaiveOffsetFromCreatedAt(snapshot.createdAt, sortedPosts)
  const postBySeq = new Map(sortedPosts.map((p) => [p.seq, p]))
  const speakers = new Set(sortedPosts.map((p) => p.agent.trim().toLowerCase()))
  const pendingMembers = new Set(
    pendingApprovals.map((a) => a.memberName.trim().toLowerCase()).filter(Boolean),
  )
  const channelEligibleKeys = new Set<string>()
  for (const member of snapshot.members) {
    const key = member.name.trim().toLowerCase()
    if (!key) continue
    if (member.state !== 'killed' || speakers.has(key) || pendingMembers.has(key)) {
      channelEligibleKeys.add(key)
    }
  }
  const mentionIndex = buildSwarmMentionIndex(
    snapshot.members,
    snapshot.channels,
    channelEligibleKeys,
  )
  const coordinatorName = snapshot.members.find((m) => m.role === 'coordinator')?.name ?? null

  const resolveName = (raw: string): string => {
    const key = raw.trim().toLowerCase()
    if (key === 'you' || key === 'user') return 'you'
    if (key === 'all') return 'all'
    return mentionIndex.canonicalNameByKey.get(key) ?? raw.trim()
  }

  return sortedPosts.map((post) => {
    const from = resolveName(post.agent)
    const fromKey = from.toLowerCase()

    const resolvedMentions = resolveSwarmPostMentionTargets(post, mentionIndex)
    const firstValidRefPost = resolvePriorRefPosts(post, postBySeq)[0]
    const refAuthor = firstValidRefPost ? resolveName(firstValidRefPost.agent) : null

    let to: string | string[]
    if (resolvedMentions.broadcast) {
      to = 'all'
    } else if (resolvedMentions.displayTargets.length === 1) {
      to = resolvedMentions.displayTargets[0]!
    } else if (resolvedMentions.displayTargets.length > 1) {
      to = resolvedMentions.displayTargets
    } else if (refAuthor && refAuthor.toLowerCase() !== fromKey) {
      to = refAuthor
    } else if (coordinatorName && fromKey !== coordinatorName.toLowerCase() && fromKey !== 'you') {
      to = coordinatorName
    } else {
      to = 'all'
    }

    const audience =
      !resolvedMentions.broadcast &&
      resolvedMentions.hasChannelMention &&
      resolvedMentions.memberTargets.length > 0
        ? resolvedMentions.memberTargets
        : undefined

    const toArray = Array.isArray(to) ? to : [to]
    const addressedToYou = toArray.includes('you')

    let kind: SwarmBoardMessageKind
    if (addressedToYou) {
      kind = pendingMembers.has(fromKey) ? 'question' : 'ask'
    } else if (post.kind === 'brief') {
      kind = 'handoff'
    } else if (post.kind === 'done') {
      kind = 'share'
    } else if (post.kind === 'stall') {
      kind = 'ask'
    } else if (firstValidRefPost !== undefined) {
      kind = 'reply'
    } else if (post.text.trim().endsWith('?')) {
      kind = 'ask'
    } else {
      kind = 'reply'
    }

    const at = formatBoardClock(post.time, naiveOffsetMs)
    return {
      id: String(post.seq),
      seq: post.seq,
      channel: post.channel,
      from,
      to,
      ...(audience ? { audience } : {}),
      kind,
      text: post.text,
      ...(at ? { at } : {}),
      ...(firstValidRefPost !== undefined ? { replyTo: String(firstValidRefPost.seq) } : {}),
    }
  })
}

/**
 * Returns the filterable member tab ids available on the Swarm board: every visible lane agent,
 * plus `'you'` when any message is authored by or addressed to `'you'`.
 */
export function deriveSwarmFilterableFocusIds(
  agents: readonly Pick<SwarmLaneAgent, 'id'>[],
  messages: readonly Pick<SwarmBoardMessage, 'from' | 'to' | 'audience'>[],
): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const agent of agents) {
    if (!agent.id || seen.has(agent.id)) continue
    seen.add(agent.id)
    ids.push(agent.id)
  }
  const hasYou = messages.some(
    (m) =>
      m.from === 'you' ||
      (Array.isArray(m.to) ? m.to.includes('you') : m.to === 'you') ||
      (m.audience?.includes('you') ?? false),
  )
  if (hasYou && !seen.has('you')) {
    ids.push('you')
  }
  return ids
}

/**
 * Validates the focused Swarm member against currently filterable board tabs, resetting to `null`
 * ("Everyone") when the focused member's tab has disappeared.
 */
export function resolveSwarmFocus(
  focus: string | null,
  agents: readonly Pick<SwarmLaneAgent, 'id'>[],
  messages: readonly Pick<SwarmBoardMessage, 'from' | 'to' | 'audience'>[],
): string | null {
  if (!focus) return null
  return deriveSwarmFilterableFocusIds(agents, messages).includes(focus) ? focus : null
}

/** Visibility state for the two stacked sections in the unified Swarm pane. */
export interface SwarmPaneVisibility {
  lanesOpen: boolean
  boardOpen: boolean
}

export const DEFAULT_SWARM_PANE_VISIBILITY: SwarmPaneVisibility = {
  lanesOpen: true,
  boardOpen: false,
}

/** Resolves effective visibility flags for a Swarm pane using defaults when unset. */
export function resolveSwarmPaneVisibility(
  lanesOpen: boolean | undefined,
  boardOpen: boolean | undefined,
): SwarmPaneVisibility {
  return {
    lanesOpen: lanesOpen ?? DEFAULT_SWARM_PANE_VISIBILITY.lanesOpen,
    boardOpen: boardOpen ?? DEFAULT_SWARM_PANE_VISIBILITY.boardOpen,
  }
}

/** Toggles the member lanes section while preserving the message board state. */
export function toggleSwarmLanesVisibility(current: SwarmPaneVisibility): SwarmPaneVisibility {
  return { ...current, lanesOpen: !current.lanesOpen }
}

/** Toggles the shared message board section while preserving the member lanes state. */
export function toggleSwarmBoardVisibility(current: SwarmPaneVisibility): SwarmPaneVisibility {
  return { ...current, boardOpen: !current.boardOpen }
}

/** Ensures the member lanes section is expanded when revealing a pending approval from the thread. */
export function revealSwarmApprovalVisibility(current: SwarmPaneVisibility): SwarmPaneVisibility {
  return current.lanesOpen ? current : { ...current, lanesOpen: true }
}

/** Ensures the shared message board is expanded when jumping to messages from a lane tooltip. */
export function revealSwarmMessagesVisibility(current: SwarmPaneVisibility): SwarmPaneVisibility {
  return current.boardOpen ? current : { ...current, boardOpen: true }
}

export interface SwarmLanesCollapsedSummary {
  memberCount: number
  workingCount: number
  needsYouCount: number
  status: 'needs' | 'running' | 'done'
}

/** Summarizes member count and active state for the compact single-line collapsed lanes bar. */
export function deriveSwarmLanesCollapsedSummary(
  lanes: Pick<SwarmLanesResult, 'agents' | 'workingCount' | 'needsYouCount'>,
): SwarmLanesCollapsedSummary {
  const memberCount = lanes.agents.length
  const workingCount = Math.max(0, lanes.workingCount)
  const needsYouCount = Math.max(0, lanes.needsYouCount)
  const status: SwarmLanesCollapsedSummary['status'] =
    needsYouCount > 0 ? 'needs' : workingCount > 0 ? 'running' : 'done'
  return { memberCount, workingCount, needsYouCount, status }
}
