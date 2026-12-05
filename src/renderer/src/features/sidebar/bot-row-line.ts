// 计算侧边栏 Bot 卡片的展示内容：实时状态行、空闲摘要（最新回复/职责）、活跃时间、未读对话与模型短名。

import type { SessionSummary } from '@shared/agent-host'
import {
  BOT_DESCRIPTION_CHARS,
  botDefaultChat,
  groupBotAttempts,
  isBotPrivate,
  type BotChat,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import type { AgentId, ConfigOption } from '@shared/thread'
import { splitQualifier } from '@renderer/features/session/composer/model-list'
import { collapsedFolderStatus } from './folder-status'
import type { RowStatus } from './row-status'

/** Bot 侧边栏卡片的缩放密度档位：紧凑 S(30px)、舒适 M(38px)、详览 L(44px)。 */
export type BotSidebarDensity = 'compact' | 'comfortable' | 'detailed'

/** 校验并读取持久化的 Bot 侧边栏密度，无效值默认回退到舒适档。 */
export function readBotSidebarDensity(value: unknown): BotSidebarDensity {
  return value === 'compact' || value === 'detailed' ? value : 'comfortable'
}

/** 跨主机任务正在执行或等待的目标电脑信息。 */
export interface BotLineHost {
  name: string
  platform: Platform
}

export type BotLine =
  | { kind: 'needs'; title: string | null }
  | { kind: 'failed'; title: string }
  | {
      kind: 'working'
      /** 仅有一项正在执行且无排队时，展示具体任务标题。 */
      title: string | null
      working: number
      queued: number
      host: BotLineHost | null
    }
  | { kind: 'waiting-host'; host: BotLineHost }
  | { kind: 'done'; title: string }
  /** 已暂停：不再接收新活，待当前进行中的收尾。 */
  | { kind: 'paused'; finishing: number }
  | { kind: 'idle' }

/** 空闲态展示的高可读摘要，告别单调的「Idle」。 */
export type BotIdleSummary =
  | { kind: 'preview'; text: string }
  | { kind: 'role'; text: string }
  | { kind: 'private' }
  | { kind: 'empty'; handle: string }

/** 侧边栏 Bot 的精确未读聚合结果（以 Bot 自身未读与未归档对话会话为唯一事实源）。 */
export interface BotUnreadState {
  /** 卡片是否应展示蓝色未读圆点（当前正在查看该 Bot 时自动抑制，防止残留）。 */
  hasUnread: boolean
  /** 仍有未读消息的开放对话 ID 集合（用于展开列表与对话条精确标点）。 */
  unreadChatIds: Set<string>
  /** 最新收到未读消息的对话 ID，点击卡片时优先直达。 */
  latestUnreadChatId: string | null
}

/** 宽侧栏渐进展示的授权范围统计。 */
export type BotScopeSummary =
  | { kind: 'projects'; count: number }
  | { kind: 'hosts'; count: number }
  | { kind: 'servers'; count: number }
  | { kind: 'workspace' }

const hostOf = (request: BotRequest): BotLineHost => ({
  name: request.targetHostName,
  platform: request.targetPlatform,
})

/** 从 ROLE.md 中提取首句作为 Bot 职责摘要（纯函数，无浏览器环境依赖）。 */
function roleSummaryOf(role: string): string {
  const text = role.trim().replace(/^#+\s*/, '')
  const end = text.search(/[。．.!?！？\n]/)
  const first = (end === -1 ? text : text.slice(0, end + (text[end] === '\n' ? 0 : 1))).trim()
  return first.slice(0, BOT_DESCRIPTION_CHARS)
}

/** 将多行文本规整为紧凑的单行摘要。 */
function cleanOneLine(text: string | null | undefined): string {
  if (!text) return ''
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * 按优先级返回 Bot 当前最需要被感知的动态状态：
 * 等你 > 失败 > 暂停 > 在做 > 等电脑上线 > 刚完成未读 > 空闲。
 */
export function botRowLine(bot: BotView, requests: readonly BotRequest[]): BotLine {
  const open = requests.filter((r) => r.archivedAt === null)
  const { rows } = groupBotAttempts(open)
  const newest = (list: BotRequest[]) => list.sort((a, b) => b.updatedAt - a.updatedAt)[0]

  // 主机已将主对话提问计入 `needsYouCount`，与任务审批一起判定。
  const workAsking = open.filter((r) => r.status === 'waiting_user' || r.status === 'failed')
  const waiting = newest(rows.filter((r) => r.status === 'waiting_user'))
  if (waiting || bot.needsYouCount > workAsking.length) {
    return { kind: 'needs', title: waiting?.waitingTitle ?? waiting?.title ?? null }
  }
  const failed = newest(rows.filter((r) => r.status === 'failed'))
  if (failed) return { kind: 'failed', title: failed.title }

  const working = rows.filter((r) => r.status === 'running' || r.status === 'received')
  if (bot.paused) return { kind: 'paused', finishing: working.length }
  const queued = rows.filter((r) => r.status === 'queued')
  if (working.length > 0 || queued.length > 0 || bot.status === 'running') {
    // 仅当全部进行中的任务都落在同一台远端主机上时才附带电脑名。
    const away = working.length > 0 && working.every((r) => r.targetHostId !== null)
    const sameHost = away && working.every((r) => r.targetHostId === working[0]!.targetHostId)
    return {
      kind: 'working',
      title: working.length === 1 && queued.length === 0 ? working[0]!.title : null,
      working: working.length,
      queued: queued.length,
      host: sameHost ? hostOf(working[0]!) : null,
    }
  }

  const waitingHost = newest(rows.filter((r) => r.status === 'waiting_host'))
  if (waitingHost) return { kind: 'waiting-host', host: hostOf(waitingHost) }

  if (bot.unread) {
    const done = rows
      .filter((r) => r.status === 'delivered')
      .sort((a, b) => (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt))[0]
    if (done) return { kind: 'done', title: done.title }
  }
  return { kind: 'idle' }
}

/**
 * 推导 Bot 及其各开放对话的未读状态：
 * 不再依赖隐藏的 `bot_work` 会话未读，避免点击 Bot 后蓝点无法熄灭。
 */
export function botUnreadState(
  bot: Pick<BotView, 'unread'>,
  openChats: readonly BotChat[],
  sessionsById: Record<string, SessionSummary>,
  viewing: boolean,
): BotUnreadState {
  const unreadChatIds = new Set<string>()
  let latestUnreadChatId: string | null = null
  let latestAt = -1

  for (const chat of openChats) {
    if (!chat.sessionId) continue
    const summary = sessionsById[chat.sessionId]
    if (summary?.attention !== 'unread') continue
    unreadChatIds.add(chat.id)
    const at = Math.max(chat.updatedAt, summary.lastTurn?.endedAt ?? summary.updatedAt ?? 0)
    if (at >= latestAt) {
      latestAt = at
      latestUnreadChatId = chat.id
    }
  }

  return {
    hasUnread: !viewing && (bot.unread || unreadChatIds.size > 0),
    unreadChatIds,
    latestUnreadChatId,
  }
}

/**
 * 计算 Bot 空闲态的高可读摘要：
 * 1. 最新对话的回复摘要 (`lastTurn.summary`)
 * 2. 最近一条已完成任务的摘要或标题
 * 3. Bot 的职责简介 (`description` / `roleMarkdown` 首句)
 * 4. 私密标记或 `@handle` 兜底
 */
export function botIdleSummary(
  bot: Pick<BotView, 'handle' | 'description' | 'roleMarkdown' | 'collab'>,
  openChats: readonly BotChat[],
  sessionsById: Record<string, SessionSummary>,
  requests: readonly BotRequest[],
): BotIdleSummary {
  let latestPreview = ''
  let latestPreviewAt = -1
  for (const chat of openChats) {
    if (!chat.sessionId) continue
    const summary = sessionsById[chat.sessionId]
    const text = cleanOneLine(summary?.lastTurn?.summary)
    if (!text) continue
    const at = Math.max(summary?.lastTurn?.endedAt ?? 0, summary?.updatedAt ?? 0, chat.updatedAt)
    if (at >= latestPreviewAt) {
      latestPreviewAt = at
      latestPreview = text
    }
  }
  if (latestPreview) return { kind: 'preview', text: latestPreview }

  const delivered = requests
    .filter((r) => r.archivedAt === null && r.status === 'delivered')
    .sort((a, b) => (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt))[0]
  const deliveredText = cleanOneLine(delivered?.summary) || cleanOneLine(delivered?.title)
  if (deliveredText) return { kind: 'preview', text: deliveredText }

  const roleText = cleanOneLine(bot.description) || cleanOneLine(roleSummaryOf(bot.roleMarkdown))
  if (roleText) return { kind: 'role', text: roleText }

  if (isBotPrivate(bot)) return { kind: 'private' }
  return { kind: 'empty', handle: bot.handle }
}

/** 计算 Bot 最近一次有意义的活动时间（毫秒），用于卡片右上角相对时间展示。 */
export function botLastActivityAt(
  bot: Pick<BotView, 'lastActivityAt' | 'lastWorkAt' | 'updatedAt' | 'createdAt'>,
  openChats: readonly BotChat[],
  sessionsById: Record<string, SessionSummary>,
  requests: readonly BotRequest[],
): number | null {
  let latest = Math.max(bot.lastActivityAt ?? 0, bot.lastWorkAt ?? 0)
  for (const chat of openChats) {
    const summary = chat.sessionId ? sessionsById[chat.sessionId] : undefined
    const at = Math.max(
      summary?.lastTurn?.endedAt ?? 0,
      summary?.updatedAt ?? 0,
      chat.sessionId ? chat.updatedAt : 0,
    )
    if (at > latest) latest = at
  }
  for (const req of requests) {
    if (req.archivedAt !== null) continue
    const at = req.endedAt ?? req.updatedAt
    if (at > latest) latest = at
  }
  if (latest > 0) return latest
  return bot.createdAt > 0 ? bot.createdAt : null
}

/** 对未归档对话排序：默认对话置顶，其余按最新活动时间降序。 */
export function sortBotSidebarChats(
  bot: BotView,
  openChats: readonly BotChat[],
  sessionsById: Record<string, SessionSummary>,
): BotChat[] {
  const defaultChat = botDefaultChat(bot)
  const defaultId = defaultChat?.id ?? null
  const atOf = (chat: BotChat) => {
    const summary = chat.sessionId ? sessionsById[chat.sessionId] : undefined
    return Math.max(chat.updatedAt, summary?.lastTurn?.endedAt ?? summary?.updatedAt ?? 0)
  }
  return [...openChats].sort((a, b) => {
    if (a.id === defaultId && b.id !== defaultId) return -1
    if (b.id === defaultId && a.id !== defaultId) return 1
    return atOf(b) - atOf(a)
  })
}

const AGENT_PREFIX: Partial<Record<AgentId, RegExp>> = {
  'claude-code': /^claude[\s-]+/i,
  codex: /^(?:openai|codex)[\s-/]+/i,
  gemini: /^gemini[\s-]+/i,
  antigravity: /^google[\s-]+/i,
}

/**
 * 格式化第三行元信息中的紧凑模型短名：
 * 左侧已有 Agent 品牌图标，因此去除与 Agent 重复的品牌前缀，尽量在窄侧栏内完整可读。
 */
export function formatBotModelShort(
  agentId: AgentId,
  model: string | null,
  agentDisplayName: string,
  choices: NonNullable<ConfigOption['choices']> = [],
): string {
  const raw = model?.trim()
  if (!raw) return agentDisplayName
  const matched = choices.find((c) => c.value === raw || c.modelId === raw)
  const label = matched ? splitQualifier(matched.name)[0].trim() : raw
  const withoutProvider = label.includes('/') ? label.slice(label.lastIndexOf('/') + 1) : label
  const prefix = AGENT_PREFIX[agentId]
  const stripped = prefix ? withoutProvider.replace(prefix, '').trim() : withoutProvider
  return stripped || withoutProvider || agentDisplayName
}

/** 汇总 Bot 授权范围，用于宽侧栏渐进展示（避免拥挤，仅在宽度充裕时显现）。 */
export function botScopeSummary(bot: Pick<BotView, 'grants'>): BotScopeSummary {
  const hosts = bot.grants.filter((g) => g.kind === 'computer').length
  if (hosts > 0) return { kind: 'hosts', count: hosts }
  const projects = bot.grants.filter((g) => g.kind === 'project' || g.kind === 'folder').length
  if (projects > 0) return { kind: 'projects', count: projects }
  const servers = bot.grants.filter((g) => g.kind === 'ssh').length
  if (servers > 0) return { kind: 'servers', count: servers }
  return { kind: 'workspace' }
}

/**
 * 聚合 Bot 卡片顶栏状态标：
 * 等待审批/失败/运行聚合 Bot 及其工作树，但未读严格以 `unreadState`（Bot 自身 + 开放对话）
 * 为唯一事实源，彻底避免隐藏的 `bot_work` 幽灵未读锁死蓝点。
 */
export function botStatus(
  bot: BotView,
  tree: Parameters<typeof collapsedFolderStatus>[0],
  unreadState: Pick<BotUnreadState, 'hasUnread'>,
  away: boolean,
): RowStatus {
  const work = collapsedFolderStatus(tree, { collapsed: true, away })?.row
  if (away) {
    return {
      waiting: 0,
      failed: false,
      running: false,
      interrupted: false,
      background: null,
      starting: false,
      unread: false,
    }
  }
  return {
    waiting: Math.max(work?.waiting ?? 0, bot.needsYouCount),
    failed: work?.failed ?? false,
    // 已暂停的 Bot 头像自显暂停态，主状态不再显示运行中。
    running: !bot.paused && ((work?.running ?? false) || bot.status === 'running'),
    interrupted: work?.interrupted ?? false,
    background: null,
    starting: work?.starting ?? false,
    unread: unreadState.hasUnread,
  }
}
