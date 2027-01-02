// 计算侧边栏 Bot 卡片的展示内容：实时状态行、空闲摘要（最新回复/职责）、活跃时间、未读对话与模型短名。

import type { SessionSummary } from '@shared/agent-host'
import { orderBotChats, type BotChatOrder } from '@shared/bot-chat-order'
import { botDeliveryWaits } from '@shared/bot-delivery'
import {
  resolveBotWorkingHost,
  type BotLiveSidebarState,
  type BotSidebarWorkingHost,
} from '@shared/bot-sidebar-state'
import {
  BOT_DESCRIPTION_CHARS,
  botDefaultChat,
  groupBotAttempts,
  isBotPrivate,
  isUnseenBotFailure,
  type BotChat,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import { plainLine } from '@shared/plain-line'
import { isMultiVendorAgent, type AgentId, type ConfigOption } from '@shared/thread'
import { decodeProviderModelChoice, encodeProviderModelChoice } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import {
  resolveProviderModelName,
  splitChoiceName,
  splitQualifier,
} from '@renderer/features/session/composer/model-list'
import { folderStatusCounts } from './folder-status'
import type { Background, RowStatus } from './row-status'

/** 跨主机任务正在执行或等待的目标电脑信息。 */
export type BotLineHost = BotSidebarWorkingHost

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
  /** An external Bot whose account cannot be talked to now. */
  | { kind: 'external'; state: 'signed_out' | 'unreachable' }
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

const hostOf = (request: BotRequest): BotLineHost => ({
  hostId: request.targetHostId,
  name: request.targetHostName,
  platform: request.targetPlatform,
})

/** 从 ROLE.md 中提取首句作为 Bot 职责摘要（纯函数，无浏览器环境依赖）。 */
function roleSummaryOf(role: string): string {
  const text = plainLine(
    role
      .trim()
      .split('\n', 1)[0]!
      .replace(/^#+\s*/, ''),
  )
  const end = text.search(/[。．.!?！？]/)
  const first = end === -1 ? text : text.slice(0, end + 1)
  return first.slice(0, BOT_DESCRIPTION_CHARS)
}

/** 将多行文本规整为紧凑的单行摘要。 */
function cleanOneLine(text: string | null | undefined): string {
  if (!text) return ''
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * A reply's summary comes from the host as plain text, where a star or underscore is one the reply
 * wrote. Only one with a backtick, from before the host took them all away, still holds Markdown.
 */
function previewOf(summary: string | null | undefined): string {
  return summary?.includes('`') ? plainLine(summary) : cleanOneLine(summary)
}

/** 判断两个毫秒时间戳是否处于同一本地自然日，与 BotManager / botTaskLists 的「今日失败」边界一致。 */
function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a)
  const db = new Date(b)
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  )
}

/**
 * 按优先级返回 Bot 当前最需要被感知的动态状态：
 * 等你 > 暂停 > 在做 > 等电脑上线 > 今日失败 > 审批超时 > 刚完成未读 > 空闲。
 */
export function botRowLine(
  bot: BotView,
  requests: readonly BotRequest[],
  now: number = Date.now(),
  live?: BotLiveSidebarState,
  home: string | null = null,
): BotLine {
  const finishedAt = (r: BotRequest) => r.endedAt ?? r.updatedAt
  const isWaitingDelivery = (r: BotRequest) =>
    r.status === 'delivered' && botDeliveryWaits(r.delivery)

  const { rows } = groupBotAttempts(requests)
  const activeRows = rows.filter((r) => r.archivedAt === null && !r.supersededBy)
  const newest = (list: BotRequest[]) => list.sort((a, b) => b.updatedAt - a.updatedAt)[0]

  const waiting = newest(
    activeRows.filter((r) => r.status === 'waiting_user' || isWaitingDelivery(r)),
  )
  if (waiting || bot.needsYouCount > 0 || (live && live.liveWaitingCount > 0)) {
    return {
      kind: 'needs',
      title: waiting?.waitingTitle ?? waiting?.title ?? live?.waitingWorkflowTitle ?? null,
    }
  }

  const working = activeRows.filter((r) => r.status === 'running' || r.status === 'received')
  if (bot.paused) return { kind: 'paused', finishing: working.length }
  const account = bot.externalState?.state
  if (account && account !== 'ready') return { kind: 'external', state: account }
  const queued = activeRows.filter((r) => r.status === 'queued')
  if (working.length > 0 || queued.length > 0 || bot.status === 'running' || live?.isLiveWorking) {
    // 仅当全部进行中的任务都跨机落在同一台非所属电脑上时才附带电脑名。
    const workingHost = resolveBotWorkingHost(working, home)
    const workingCount = Math.max(working.length, live?.liveWorkingCount ?? 0)
    return {
      kind: 'working',
      title:
        working.length === 1 && queued.length === 0
          ? working[0]!.title
          : working.length === 0 && queued.length === 0
            ? (live?.singleWorkflowTitle ?? null)
            : null,
      working: workingCount,
      queued: queued.length,
      host: workingHost,
    }
  }

  const waitingHost = newest(activeRows.filter((r) => r.status === 'waiting_host'))
  if (waitingHost) return { kind: 'waiting-host', host: hostOf(waitingHost) }

  const latestDeliveredAt = rows.reduce(
    (max, r) => (r.status === 'delivered' && !r.supersededBy ? Math.max(max, finishedAt(r)) : max),
    -Infinity,
  )
  const isTodayFailed = (r: BotRequest) =>
    isUnseenBotFailure(r) && sameLocalDay(finishedAt(r), now) && finishedAt(r) >= latestDeliveredAt
  const failed = newest(activeRows.filter(isTodayFailed))
  if (failed) return { kind: 'failed', title: failed.title }

  const timedOut = newest(activeRows.filter((r) => r.status === 'approval_timeout'))
  if (timedOut) return { kind: 'failed', title: timedOut.waitingTitle ?? timedOut.title }

  if (bot.unread) {
    const done = activeRows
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

/** Returns the Bot's concise plain-text role summary from description or ROLE.md first sentence. */
export function botRoleSummary(bot: Pick<BotView, 'description' | 'roleMarkdown'>): string {
  return plainLine(bot.description) || roleSummaryOf(bot.roleMarkdown)
}

/**
 * 计算 Bot 空闲态的高可读摘要：
 * 1. 最新对话的回复摘要 (`lastTurn.summary`)
 * 2. 最近一条已完成任务的摘要或标题
 * 3. Bot 的职责简介 (`description` / `roleMarkdown` 首句)
 * 4. 私密标记或空态兜底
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
    const text = previewOf(summary?.lastTurn?.summary)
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
  const deliveredText = plainLine(delivered?.summary ?? '') || cleanOneLine(delivered?.title)
  if (deliveredText) return { kind: 'preview', text: deliveredText }

  const roleText = botRoleSummary(bot)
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
  order?: BotChatOrder,
): BotChat[] {
  const atOf = (chat: BotChat) => {
    const summary = chat.sessionId ? sessionsById[chat.sessionId] : undefined
    return Math.max(chat.updatedAt, summary?.lastTurn?.endedAt ?? summary?.updatedAt ?? 0)
  }
  return orderBotChats(openChats, botDefaultChat(bot)?.id ?? null, order, atOf)
}

/**
 * The agent and model of the Bot's main chat. Another one can be picked in the chat, which leaves
 * the Bot's own, for new chats, as they are. These show only while the main chat has no session.
 */
export function botShownAgent(
  bot: BotView,
  sessionsById: Readonly<Record<string, SessionSummary>>,
): Pick<BotView, 'agentId' | 'model'> {
  const session = sessionsById[botDefaultChat(bot)?.sessionId ?? '']
  if (!session || session.archivedAt != null) return { agentId: bot.agentId, model: bot.model }
  const { agentId, provider } = session
  const model = provider
    ? encodeProviderModelChoice(provider.providerId, provider.model)
    : session.model
  return { agentId, model: model ?? (agentId === bot.agentId ? bot.model : null) }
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
  providers: readonly ModelProvider[] = [],
): string {
  const raw = model?.trim()
  if (!raw) return agentDisplayName
  const decoded = decodeProviderModelChoice(raw)
  if (decoded) {
    const provider = providers.find((p) => p.id === decoded.providerId)
    const entry = provider?.models.find((m) => m.id === decoded.modelId)
    const resolved = resolveProviderModelName(decoded.modelId, entry?.name)
    return splitQualifier(resolved)[0].trim() || resolved || agentDisplayName
  }
  const matched = choices.find((c) => c.value === raw || c.modelId === raw)
  const withoutProvider = matched
    ? splitQualifier(splitChoiceName(matched)[1])[0].trim()
    : isMultiVendorAgent(agentId) && raw.includes('/')
      ? raw.slice(raw.lastIndexOf('/') + 1)
      : raw
  const prefix = AGENT_PREFIX[agentId]
  const stripped = prefix ? withoutProvider.replace(prefix, '').trim() : withoutProvider
  return stripped || withoutProvider || agentDisplayName
}

/**
 * 聚合 Bot 卡片顶栏状态标：
 * 等待审批/失败/运行聚合 Bot 及其工作树，但未读严格以 `unreadState`（Bot 自身 + 开放对话）
 * 为唯一事实源，彻底避免隐藏的 `bot_work` 幽灵未读锁死蓝点。`background` 为本行代表的对话与工作仍在后台进行的部分。
 */
export function botStatus(
  bot: BotView,
  tree: Parameters<typeof folderStatusCounts>[0],
  unreadState: Pick<BotUnreadState, 'hasUnread'>,
  away: boolean,
  live?: BotLiveSidebarState,
  background: Background | null = null,
): RowStatus {
  const counts = folderStatusCounts(tree, { away })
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
  // Work left behind by a turn shows as such, unless something else runs too.
  const onlyPending =
    live !== undefined && live.liveWorkingCount > 0 && live.liveForegroundCount === 0
  const running =
    !bot.paused &&
    ((counts?.running ?? 0) > 0 ||
      (!onlyPending && (bot.status === 'running' || Boolean(live?.isLiveWorking))))
  return {
    waiting: Math.max(counts?.waiting ?? 0, bot.needsYouCount, live?.liveWaitingCount ?? 0),
    // Older hosts do not say, so there the work sessions still open do.
    failed: !running && (bot.workFailed ?? (counts?.failed ?? 0) > 0),
    // Paused Bot avatars show their own paused state; the primary slot does not show running.
    running,
    interrupted: !running && (counts?.interrupted ?? 0) > 0,
    background: running || bot.paused ? null : background,
    starting: (counts?.starting ?? 0) > 0,
    unread: unreadState.hasUnread,
  }
}
