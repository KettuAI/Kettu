// Swarm 渲染层纯逻辑与推导助手：跨 Worker 溯源、消息筛选、富文本切片、成员分组、协作图布局与安全指令构造。
// 不依赖 React 或 DOM，供组件与单元测试直接复用。

import type { SessionSummary } from '@shared/agent-host'
import type {
  SwarmBadgeSummary,
  SwarmMember,
  SwarmMemberInfo,
  SwarmPost,
  SwarmSnapshot,
} from '@shared/swarm'
import type { SlashCommand, ThreadEntry, ThreadState } from '@shared/thread'

/** 协作子视图标识。 */
export type SwarmSubTab = 'board' | 'members' | 'graph'

/** Coordinator 拓扑安全操作类型（严格通过预填主会话草稿触发原生工具，绝不写盘）。 */
export type SwarmCoordinatorAction = 'switch-model' | 'kill'

/** 轻量 replica 视图接口，便于纯函数脱耦 store 实现。 */
export interface SwarmReplicaLike {
  state?: Pick<ThreadState, 'session'> | null
}

/**
 * 向上追溯当前会话所属的根 Coordinator 会话 ID。
 * 优先级：
 * 1. 当前会话自身持有 `swarm` 快照或轻量摘要 → 返回自身 ID；
 * 2. 当前会话的 `subagent.swarmMember.coordinatorSessionId` → 返回该 Coordinator ID；
 * 3. 沿 `summary.parentId` 逐层向上查找（防环最多 12 层），命中持有 `swarm` 的祖先即返回。
 */
export function resolveSwarmCoordinatorSessionId(
  sessionId: string | null | undefined,
  sessionsById: Readonly<Record<string, SessionSummary | undefined>>,
  replicas: Readonly<Record<string, SwarmReplicaLike | undefined>>,
): string | null {
  if (!sessionId) return null

  const ownReplica = replicas[sessionId]?.state?.session
  const ownSummary = sessionsById[sessionId]
  if (ownReplica?.swarm || ownSummary?.swarm) return sessionId

  const directCoord = ownReplica?.subagent?.swarmMember?.coordinatorSessionId
  if (directCoord) return directCoord

  const visited = new Set<string>([sessionId])
  let cursor = ownSummary?.parentId ?? ownReplica?.parentId ?? null
  for (let depth = 0; depth < 12 && cursor; depth++) {
    if (visited.has(cursor)) break
    visited.add(cursor)
    const ancestorReplica = replicas[cursor]?.state?.session
    const ancestorSummary = sessionsById[cursor]
    if (ancestorReplica?.swarm || ancestorSummary?.swarm) return cursor
    const ancestorCoord = ancestorReplica?.subagent?.swarmMember?.coordinatorSessionId
    if (ancestorCoord) return ancestorCoord
    cursor = ancestorSummary?.parentId ?? ancestorReplica?.parentId ?? null
  }
  return null
}

/**
 * 提取指定会话可见的轻量 Swarm 摘要（主会话直接读取 `summary.swarm`，Worker 子会话追溯至根 Coordinator）。
 */
export function resolveSwarmBadgeSummary(
  sessionId: string | null | undefined,
  sessionsById: Readonly<Record<string, SessionSummary | undefined>>,
  replicas: Readonly<Record<string, SwarmReplicaLike | undefined>>,
): SwarmBadgeSummary | null {
  const coordId = resolveSwarmCoordinatorSessionId(sessionId, sessionsById, replicas)
  if (!coordId) return null
  return sessionsById[coordId]?.swarm ?? null
}

/**
 * 解析某个 Swarm 成员对应的 Kettu 会话 ID，用于在点击成员行或胶囊时切入会话。
 */
export function resolveMemberSessionId(
  member: Pick<SwarmMember, 'name' | 'role' | 'sessionId' | 'conversationId'>,
  coordinatorSessionId: string,
  sessionsById: Readonly<Record<string, SessionSummary | undefined>>,
): string | null {
  if (member.role === 'coordinator') return coordinatorSessionId
  if (member.sessionId && sessionsById[member.sessionId]) return member.sessionId
  if (member.conversationId) {
    for (const summary of Object.values(sessionsById)) {
      if (!summary) continue
      if (summary.acpSessionId && summary.acpSessionId === member.conversationId) {
        return summary.id
      }
    }
  }
  // 兜底：在同父会话的子代理中按名称匹配。
  const normalizedName = member.name.trim().toLowerCase()
  for (const summary of Object.values(sessionsById)) {
    if (!summary || summary.origin !== 'subagent') continue
    if (summary.parentId !== coordinatorSessionId) continue
    const title = summary.title?.trim().toLowerCase()
    if (title === normalizedName || title === `@${normalizedName}`) {
      return summary.id
    }
  }
  return null
}

/** 帖子过滤条件。 */
export interface SwarmPostFilter {
  /** 频道过滤：`'all'` 表示全部频道，其余按精确频道名过滤。 */
  channel: string
  /** 成员过滤：为空表示不过滤；非空时保留发帖者或 `@mention` 包含该成员的帖子。 */
  member: string | null
  /** 关键词搜索：不区分大小写匹配正文、发帖者、频道或 `#seq`。 */
  search: string
}

/** 按频道、成员与关键词过滤共享消息板帖子，保持原有 `seq` 升序。 */
export function filterSwarmPosts(
  posts: readonly SwarmPost[],
  filter: SwarmPostFilter,
): SwarmPost[] {
  const memberNeedle = filter.member?.trim().toLowerCase() || null
  const query = filter.search.trim().toLowerCase()
  return posts.filter((post) => {
    if (filter.channel !== 'all' && post.channel !== filter.channel) return false
    if (memberNeedle) {
      const authorHit = post.agent.toLowerCase() === memberNeedle
      const mentionHit = post.mentions.some((m) => m.toLowerCase() === memberNeedle)
      if (!authorHit && !mentionHit) return false
    }
    if (query) {
      const seqToken = `#${post.seq}`
      const hit =
        post.text.toLowerCase().includes(query) ||
        post.agent.toLowerCase().includes(query) ||
        post.channel.toLowerCase().includes(query) ||
        seqToken.includes(query)
      if (!hit) return false
    }
    return true
  })
}

/**
 * 计算首条未读帖子序号，用于在动态流中绘制「新消息」分界线。
 * 仅当 `lastReadSeq > 0` 且可见列表中既存在已读帖也存在未读帖时返回首条未读帖的 `seq`，避免全量帖子误画分界线。
 */
export function findFirstUnreadSeq(
  posts: readonly SwarmPost[],
  lastReadSeq: number | null | undefined,
): number | null {
  if (!lastReadSeq || lastReadSeq <= 0 || posts.length === 0) return null
  let sawRead = false
  for (const post of posts) {
    if (post.seq <= lastReadSeq) {
      sawRead = true
    } else if (sawRead) {
      return post.seq
    }
  }
  return null
}

/** 成员名册分组结果。 */
export interface SwarmMemberGroups {
  coordinator: SwarmMember[]
  working: SwarmMember[]
  standby: SwarmMember[]
  killed: SwarmMember[]
}

/** 按搜索词过滤并将 Swarm 成员归入四组：协调者 / 活跃中 / 待命中 / 已移除。 */
export function groupSwarmMembers(
  members: readonly SwarmMember[],
  search: string,
): SwarmMemberGroups {
  const query = search.trim().toLowerCase()
  const groups: SwarmMemberGroups = {
    coordinator: [],
    working: [],
    standby: [],
    killed: [],
  }
  for (const member of members) {
    if (query) {
      const hay = [
        member.name,
        member.role,
        member.model ?? '',
        member.workspaceMode,
        member.summary ?? '',
        ...member.channels,
      ]
        .join(' ')
        .toLowerCase()
      if (!hay.includes(query)) continue
    }
    if (member.state === 'killed') {
      groups.killed.push(member)
    } else if (member.role === 'coordinator') {
      groups.coordinator.push(member)
    } else if (member.state === 'working') {
      groups.working.push(member)
    } else {
      groups.standby.push(member)
    }
  }
  return groups
}

/** 帖子富文本块：普通段落块或围栏代码块。 */
export type SwarmPostBlock =
  | { type: 'prose'; tokens: SwarmInlineToken[] }
  | { type: 'code'; language: string; content: string }

/** 段落内的行内富文本令牌（零 HTML 拼接，安全渲染）。 */
export type SwarmInlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'mention'; target: string; raw: string }
  | { type: 'ref'; seq: number; raw: string }
  | { type: 'tag'; kind: 'done' | 'stall'; raw: string }

const INLINE_TOKEN_RE =
  /(`[^`\n]+`)|(\[done\]|\[stall(?:ed)?\])|(?<![A-Za-z0-9._%+-])@(#?[A-Za-z0-9][A-Za-z0-9_-]{0,63})(?![A-Za-z0-9_-]|\/)|(?<![A-Za-z0-9_&#/@])#([1-9]\d{0,6})(?![A-Za-z0-9_])/gi

/** Fragment URL prefixes used by the Swarm Markdown remark plugin to pass tokens safely through rehype. */
export const SWARM_MENTION_HREF_PREFIX = '#swarm-mention:'
export const SWARM_REF_HREF_PREFIX = '#swarm-ref:'
export const SWARM_TAG_HREF_PREFIX = '#swarm-tag:'

/** Parsed Swarm inline token target carried in a sanitized fragment href. */
export type SwarmLinkTarget =
  | { type: 'mention'; target: string }
  | { type: 'ref'; seq: number }
  | { type: 'tag'; kind: 'done' | 'stall' }

const SWARM_SEQ_RE = /^[1-9]\d{0,6}$/
const GITHUB_BARE_REF_HREF_RE = /^#github-ref:([1-9]\d{0,6})$/
const SWARM_PROSE_TOKEN_RE =
  /(\[done\]|\[stall(?:ed)?\])|(?<![A-Za-z0-9._%+-])@(#?[A-Za-z0-9][A-Za-z0-9_-]{0,63})(?![A-Za-z0-9_-]|\/)|(?<![A-Za-z0-9_&#/@])#([1-9]\d{0,6})(?![A-Za-z0-9_])/gi
const SWARM_REMARK_SKIP_TYPES = new Set([
  'link',
  'linkReference',
  'inlineCode',
  'code',
  'html',
  'definition',
])

interface SwarmMdNode {
  type: string
  value?: string
  url?: string
  children?: SwarmMdNode[]
}

/** Parses a Swarm fragment href created by `swarmPostTokens`, or returns null for normal links. */
export function parseSwarmLinkHref(href: string): SwarmLinkTarget | null {
  if (href.startsWith(SWARM_MENTION_HREF_PREFIX)) {
    try {
      const target = decodeURIComponent(href.slice(SWARM_MENTION_HREF_PREFIX.length))
      return target ? { type: 'mention', target } : null
    } catch {
      return null
    }
  }
  if (href.startsWith(SWARM_REF_HREF_PREFIX)) {
    const raw = href.slice(SWARM_REF_HREF_PREFIX.length)
    if (!SWARM_SEQ_RE.test(raw)) return null
    const seq = Number.parseInt(raw, 10)
    return Number.isSafeInteger(seq) && seq > 0 ? { type: 'ref', seq } : null
  }
  if (href.startsWith(SWARM_TAG_HREF_PREFIX)) {
    const kind = href.slice(SWARM_TAG_HREF_PREFIX.length)
    return kind === 'done' || kind === 'stall' ? { type: 'tag', kind } : null
  }
  return null
}

function splitSwarmProseText(text: string): SwarmMdNode[] | null {
  SWARM_PROSE_TOKEN_RE.lastIndex = 0
  let match = SWARM_PROSE_TOKEN_RE.exec(text)
  if (!match) return null

  const nodes: SwarmMdNode[] = []
  let cursor = 0
  while (match !== null) {
    if (match.index > cursor) {
      nodes.push({ type: 'text', value: text.slice(cursor, match.index) })
    }
    if (match[1]) {
      const kind = match[1].toLowerCase().startsWith('[done') ? 'done' : 'stall'
      nodes.push({
        type: 'link',
        url: `${SWARM_TAG_HREF_PREFIX}${kind}`,
        children: [{ type: 'text', value: match[1] }],
      })
    } else if (match[2]) {
      nodes.push({
        type: 'link',
        url: `${SWARM_MENTION_HREF_PREFIX}${encodeURIComponent(match[2].toLowerCase())}`,
        children: [{ type: 'text', value: match[0] }],
      })
    } else if (match[3]) {
      nodes.push({
        type: 'link',
        url: `${SWARM_REF_HREF_PREFIX}${match[3]}`,
        children: [{ type: 'text', value: match[0] }],
      })
    }
    cursor = match.index + match[0].length
    match = SWARM_PROSE_TOKEN_RE.exec(text)
  }
  if (cursor < text.length) {
    nodes.push({ type: 'text', value: text.slice(cursor) })
  }
  return nodes
}

/**
 * Remark plugin that turns Swarm `@mention`, `#seq`, and `[done]`/`[stall]` tokens in Markdown
 * prose into sanitized fragment links while skipping code spans, fenced blocks, and normal links.
 */
export function swarmPostTokens() {
  const visit = (node: SwarmMdNode): void => {
    if (!node.children || SWARM_REMARK_SKIP_TYPES.has(node.type)) return
    node.children = node.children.flatMap((child) => {
      if (child.type === 'link' && typeof child.url === 'string') {
        const bareRef = GITHUB_BARE_REF_HREF_RE.exec(child.url)
        const only = child.children?.length === 1 ? child.children[0] : undefined
        if (bareRef && only?.type === 'text' && only.value === `#${bareRef[1]}`) {
          return [{ ...child, url: `${SWARM_REF_HREF_PREFIX}${bareRef[1]}` }]
        }
        return [child]
      }
      if (child.type === 'text' && child.value) {
        return splitSwarmProseText(child.value) ?? [child]
      }
      visit(child)
      return [child]
    })
  }
  return visit
}

function tokenizeInline(text: string): SwarmInlineToken[] {
  const tokens: SwarmInlineToken[] = []
  INLINE_TOKEN_RE.lastIndex = 0
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      tokens.push({ type: 'text', text: text.slice(cursor, match.index) })
    }
    if (match[1]) {
      tokens.push({ type: 'code', text: match[1].slice(1, -1) })
    } else if (match[2]) {
      const kind = match[2].toLowerCase().startsWith('[done') ? 'done' : 'stall'
      tokens.push({ type: 'tag', kind, raw: match[2] })
    } else if (match[3]) {
      tokens.push({ type: 'mention', target: match[3].toLowerCase(), raw: match[0] })
    } else if (match[4]) {
      const seq = Number.parseInt(match[4], 10)
      if (Number.isSafeInteger(seq) && seq > 0) {
        tokens.push({ type: 'ref', seq, raw: match[0] })
      } else {
        tokens.push({ type: 'text', text: match[0] })
      }
    }
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) {
    tokens.push({ type: 'text', text: text.slice(cursor) })
  }
  return tokens
}

/**
 * 将共享消息板帖子正文切分为段落块与围栏代码块，并提取行内 `@mention`、`#seq`、`[done]`/`[stall]` 与行内代码。
 */
export function parsePostRichBlocks(text: string): SwarmPostBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: SwarmPostBlock[] = []
  let proseBuf: string[] = []
  let codeBuf: string[] = []
  let fence: { char: '`' | '~'; length: number; language: string } | null = null

  const flushProse = () => {
    if (proseBuf.length === 0) return
    const joined = proseBuf.join('\n').trim()
    proseBuf = []
    if (!joined) return
    blocks.push({ type: 'prose', tokens: tokenizeInline(joined) })
  }

  for (const line of lines) {
    if (fence === null) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (open) {
        const marker = open[1]!
        const info = (open[2] ?? '').trim()
        if (!(marker[0] === '`' && info.includes('`'))) {
          flushProse()
          fence = {
            char: marker[0] as '`' | '~',
            length: marker.length,
            language: info.split(/\s+/)[0] ?? '',
          }
          codeBuf = []
          continue
        }
      }
      proseBuf.push(line)
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
        blocks.push({ type: 'code', language: fence.language, content: codeBuf.join('\n') })
        fence = null
        codeBuf = []
        continue
      }
      codeBuf.push(line)
    }
  }

  if (fence !== null && codeBuf.length > 0) {
    blocks.push({ type: 'code', language: fence.language, content: codeBuf.join('\n') })
  }
  flushProse()
  return blocks
}

/** 协作图节点数据。 */
export interface SwarmGraphNode {
  id: string
  name: string
  role: SwarmMember['role']
  state: SwarmMember['state']
  quotaPaused: boolean
  model: string | null
  workspaceMode: SwarmMember['workspaceMode']
  x: number
  y: number
  highlighted: boolean
  dimmed: boolean
}

/** 协作图有向边数据。 */
export interface SwarmGraphEdge {
  key: string
  from: string
  to: string
  count: number
  fromX: number
  fromY: number
  toX: number
  toY: number
  controlX: number
  controlY: number
  isLatest: boolean
  dimmed: boolean
}

/** 协作图构建输出。 */
export interface SwarmGraphData {
  width: number
  height: number
  nodes: SwarmGraphNode[]
  edges: SwarmGraphEdge[]
  currentPost: SwarmPost | null
  maxSeq: number
  effectiveSeq: number
}

const GRAPH_WIDTH = 440
const GRAPH_HEIGHT = 300

/**
 * 基于 `SwarmSnapshot` 与时间轴序号 `upToSeq` 构建 `@mention` 有向协作拓扑图。
 * 协调者固定居中于顶部，其余成员呈弧形均匀排布；有向边自动按双向对称微弯避免重叠。
 */
export function buildSwarmGraph(
  snapshot: SwarmSnapshot,
  upToSeq: number,
  focusNode: string | null,
): SwarmGraphData {
  const postsSorted = [...snapshot.posts].sort((a, b) => a.seq - b.seq)
  const maxSeq = postsSorted.at(-1)?.seq ?? 0
  const effectiveSeq = maxSeq > 0 ? Math.min(Math.max(1, upToSeq), maxSeq) : 0
  const upToPosts = effectiveSeq > 0 ? postsSorted.filter((p) => p.seq <= effectiveSeq) : []
  const currentPost = upToPosts.at(-1) ?? null

  // 纳入节点：全部未移除成员，以及在帖子中真实参与过发言的已移除成员。
  const speakers = new Set(postsSorted.map((p) => p.agent.toLowerCase()))
  const visibleMembers = snapshot.members.filter(
    (m) => m.state !== 'killed' || speakers.has(m.name.toLowerCase()),
  )
  const coordinator = visibleMembers.find((m) => m.role === 'coordinator') ?? null
  const others = visibleMembers.filter((m) => m !== coordinator)

  // 计算节点坐标
  const coords = new Map<string, { x: number; y: number }>()
  if (coordinator) {
    coords.set(coordinator.name.toLowerCase(), { x: GRAPH_WIDTH / 2, y: 50 })
  }
  const count = others.length
  if (count === 1) {
    coords.set(others[0]!.name.toLowerCase(), { x: GRAPH_WIDTH / 2, y: 210 })
  } else if (count === 2) {
    coords.set(others[0]!.name.toLowerCase(), { x: 112, y: 196 })
    coords.set(others[1]!.name.toLowerCase(), { x: GRAPH_WIDTH - 112, y: 196 })
  } else if (count > 2) {
    const cx = GRAPH_WIDTH / 2
    const cy = coordinator ? 168 : GRAPH_HEIGHT / 2
    const rx = 152
    const ry = coordinator ? 92 : 104
    const startAngle = coordinator ? Math.PI * 0.92 : -Math.PI / 2
    const span = coordinator ? Math.PI * 1.16 : Math.PI * 2
    others.forEach((member, idx) => {
      const t = coordinator ? (count === 1 ? 0.5 : idx / (count - 1)) : idx / count
      const angle = startAngle - t * span
      coords.set(member.name.toLowerCase(), {
        x: Math.round(cx + Math.cos(angle) * rx),
        y: Math.round(cy + Math.sin(angle) * ry),
      })
    })
  }

  // 统计有向边频次（排除 `@all` 与 `#channel` 广播以聚焦成员间点对点协作）。
  const edgeCounts = new Map<string, { from: string; to: string; count: number }>()
  for (const post of upToPosts) {
    const from = post.agent.toLowerCase()
    if (!coords.has(from)) continue
    for (const mention of post.mentions) {
      const to = mention.toLowerCase()
      if (to === 'all' || to.startsWith('#') || to === from || !coords.has(to)) continue
      const key = `${from}->${to}`
      const prev = edgeCounts.get(key)
      if (prev) prev.count += 1
      else edgeCounts.set(key, { from, to, count: 1 })
    }
  }

  const focusKey = focusNode?.toLowerCase() ?? null
  const currentActor = currentPost?.agent.toLowerCase() ?? null
  const currentMentions = new Set((currentPost?.mentions ?? []).map((m) => m.toLowerCase()))

  const edges: SwarmGraphEdge[] = []
  for (const [key, item] of edgeCounts) {
    const a = coords.get(item.from)!
    const b = coords.get(item.to)!
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len = Math.hypot(dx, dy) || 1
    const nx = -dy / len
    const ny = dx / len
    const curve = edgeCounts.has(`${item.to}->${item.from}`) ? 24 : 16
    const controlX = Math.round((a.x + b.x) / 2 + nx * curve)
    const controlY = Math.round((a.y + b.y) / 2 + ny * curve)
    const isLatest = currentActor === item.from && currentMentions.has(item.to)
    const dimmed = focusKey !== null && focusKey !== item.from && focusKey !== item.to
    edges.push({
      key,
      from: item.from,
      to: item.to,
      count: item.count,
      fromX: a.x,
      fromY: a.y,
      toX: b.x,
      toY: b.y,
      controlX,
      controlY,
      isLatest,
      dimmed,
    })
  }

  const connectedToFocus = new Set<string>()
  if (focusKey) {
    connectedToFocus.add(focusKey)
    for (const edge of edges) {
      if (edge.from === focusKey) connectedToFocus.add(edge.to)
      if (edge.to === focusKey) connectedToFocus.add(edge.from)
    }
  }

  const nodes: SwarmGraphNode[] = visibleMembers
    .map((member) => {
      const id = member.name.toLowerCase()
      const pt = coords.get(id)
      if (!pt) return null
      const highlighted = focusKey === id || currentActor === id || currentMentions.has(id)
      const dimmed = focusKey !== null && !connectedToFocus.has(id)
      return {
        id,
        name: member.name,
        role: member.role,
        state: member.state,
        quotaPaused: member.quotaPaused === true,
        model: member.model,
        workspaceMode: member.workspaceMode,
        x: pt.x,
        y: pt.y,
        highlighted,
        dimmed,
      }
    })
    .filter((n): n is SwarmGraphNode => n !== null)

  return {
    width: GRAPH_WIDTH,
    height: GRAPH_HEIGHT,
    nodes,
    edges,
    currentPost,
    maxSeq,
    effectiveSeq,
  }
}

/**
 * 构造发送给 Coordinator 主会话的安全控制指令草稿（换模型 / 移除成员）。
 * 严禁 Kettu 直接改写磁盘文件或静默删除 worktree，由用户审阅后提交 Coordinator 执行原生 `swarm` 工具。
 */
export function buildCoordinatorActionDraft(
  action: SwarmCoordinatorAction,
  memberName: string,
  currentModel: string | null,
  locale: string,
): string {
  const isZh = locale.toLowerCase().startsWith('zh')
  if (action === 'switch-model') {
    if (isZh) {
      return currentModel
        ? `请将 Swarm 成员 @${memberName}（当前模型：${currentModel}）切换到更合适的可用模型，并在切换后继续未完成的工作。`
        : `请将 Swarm 成员 @${memberName} 切换到合适的可用模型，并在切换后继续未完成的工作。`
    }
    return currentModel
      ? `Please switch Swarm member @${memberName} (currently on ${currentModel}) to another available model and resume any unfinished work.`
      : `Please switch Swarm member @${memberName} to another available model and resume any unfinished work.`
  }
  if (isZh) {
    return `请先确认 Swarm 成员 @${memberName} 的改动已合入或不再需要，再调用原生 swarm(action="kill") 移除 @${memberName} 并清理其工作区。`
  }
  return `Please verify @${memberName}'s work is landed or no longer needed, then remove @${memberName} via swarm(action="kill") and clean up its workspace.`
}

const SWARM_BOARD_CMD_RE = /^\s*\/swarm\s+board\s*$/i

/** 判断用户输入是否为本地拦截命令 `/swarm board`（忽略前后空白与大小写）。 */
export function isSwarmBoardCommand(text: string): boolean {
  return SWARM_BOARD_CMD_RE.test(text)
}

/** 判断一条斜杠命令是否属于「多代理协作」置顶分组。 */
export function isMultiAgentSlashCommand(command: Pick<SlashCommand, 'name'>): boolean {
  const name = command.name.trim().toLowerCase()
  return name === 'swarm' || name === 'swarm board'
}

/**
 * 重排斜杠命令列表：将 `/swarm board`（若存在）与 `/swarm` 置顶至「多代理协作」分组，
 * 其余命令严格保持原有顺序。
 */
export function prioritizeSlashCommands(commands: readonly SlashCommand[]): SlashCommand[] {
  const multiAgent: SlashCommand[] = []
  const others: SlashCommand[] = []
  for (const command of commands) {
    if (isMultiAgentSlashCommand(command)) multiAgent.push(command)
    else others.push(command)
  }
  if (multiAgent.length === 0) return [...commands]
  multiAgent.sort((a, b) => {
    const score = (name: string) => (name.toLowerCase() === 'swarm board' ? 0 : 1)
    return score(a.name) - score(b.name)
  })
  return [...multiAgent, ...others]
}

const SWARM_TOOL_TITLE_RE = /^(?:Run\s+)?(swarm|post_message|read_board|swarm_wait)\b/i

/** 判断一条线程工具调用是否为 Swarm 协议工具。 */
export function isSwarmToolEntry(entry: Pick<ThreadEntry, 'kind'> & { title?: string }): boolean {
  return (
    entry.kind === 'tool' &&
    typeof entry.title === 'string' &&
    SWARM_TOOL_TITLE_RE.test(entry.title)
  )
}

/**
 * 在主会话线程中定位唯一一张 Swarm 收据卡的挂载锚点（首个建团回复的 agent entry ID，或触发建团后的首个回复）。
 * 返回 `null` 时由调用方回退挂载到线程底部，保证每场 Swarm 最多只展示一张克制的收据卡。
 */
export function findSwarmReceiptAnchor(
  order: readonly string[],
  byId: Readonly<Record<string, ThreadEntry | undefined>>,
): string | null {
  let sawSwarmTrigger = false
  let firstAgentAfterTrigger: string | null = null
  for (const id of order) {
    const entry = byId[id]
    if (!entry) continue
    if (!sawSwarmTrigger) {
      if (isSwarmToolEntry(entry)) {
        sawSwarmTrigger = true
      } else if (
        entry.kind === 'user' &&
        entry.content.some((part) => part.type === 'text' && /^\s*\/swarm(?:\s|$)/i.test(part.text))
      ) {
        sawSwarmTrigger = true
      }
      continue
    }
    if (entry.kind === 'agent' && entry.markdown.trim() !== '') {
      firstAgentAfterTrigger = id
      break
    }
  }
  return firstAgentAfterTrigger
}

/** Worker 子会话底栏渲染模式：`direct` 轻量私信、`killed` 已移除只读、`readonly` 回退普通子代理栏。 */
export type SwarmWorkerBarMode = 'direct' | 'killed' | 'readonly'

/**
 * 判定子代理会话底栏模式：
 * - 普通子代理（`swarmMember == null`）始终返回 `'readonly'`，100% 保留既有只读 `SubagentBar`；
 * - 已被 Coordinator 移除的 Swarm 成员返回 `'killed'`（只读提示 + 返回主会话）；
 * - 未移除、支持 ACP 直连且会话未归档/未离线时返回 `'direct'`（轻量私信输入栏）。
 */
export function resolveSwarmWorkerBarMode(input: {
  swarmMember: SwarmMemberInfo | null | undefined
  archived: boolean
  away: boolean
}): SwarmWorkerBarMode {
  const member = input.swarmMember
  if (!member) return 'readonly'
  if (member.killed) return 'killed'
  if (member.directPromptable && !input.archived && !input.away) return 'direct'
  return 'readonly'
}

/**
 * 格式化帖子时间为紧凑显示（保留 `HH:MM`，支持 ISO 字符串或原始短时间）。
 */
export function formatSwarmPostTime(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  // 已经是短时间格式（如 `11:42` 或 `刚刚`）则直接返回。
  if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(trimmed)) return trimmed.slice(0, 5)
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed)) return trimmed
  const date = new Date(parsed)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}
