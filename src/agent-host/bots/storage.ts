// Local persistence for Bots: each Bot gets its own folder (bot.json, ROLE.md, avatar and
// empty isolated workspace); its chats, requests and webhook calls live in the Bots' database.

import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { isValidBaseRef, normalizeWorktreeBaseBranch } from '@shared/branch-name'
import {
  AVATAR_PACK_MAX_IMAGE_BYTES,
  AVATAR_PACK_STATES,
  type AvatarPackImageMime,
  type AvatarPackState,
} from '@shared/avatar-packs'
import { AVATAR_RIG_MAX_BYTES, rewriteAvatarRigAssets, type AvatarRig } from '@shared/avatar-rig'
import {
  BOT_AVATAR_MAX_BYTES,
  BOT_AVATAR_MIME_TYPES,
  BOT_DESCRIPTION_CHARS,
  BOT_HANDOFF_TITLE_CHARS,
  BOT_MAX_AUTHORIZED_ROOTS,
  BOT_MOVE_MAX_BYTES,
  BOT_NAME_CHARS,
  BOT_ROLE_CHARS,
  BOT_SPACE_ADD_MAX_BYTES,
  BOT_SPACE_FOLDERS,
  BOT_WORKSPACE_READ_MAX_BYTES,
  DEFAULT_BOT_LIMITS,
  authorizedHostsFromLegacy,
  botHandoffTitle,
  checkBotExtraFolderSafety,
  inferBotFolderPlatform,
  isBotAuthorizedHost,
  normalizeBotAvatar,
  isBotFolderAccess,
  isBotGrantLevel,
  upgradeBotGrantLevel,
  isBotHandle,
  isBotLimits,
  isBotSyncMode,
  isBotTargetRef,
  isBotWorkVisibility,
  isDefaultBotCollab,
  migrateLegacyBotTargetMode,
  normalizeAuthorizedHosts,
  normalizeBotChannels,
  normalizeBotGrantHolds,
  settleBotGrantHolds,
  holdRaisedLevel,
  sameBotGrantRef,
  normalizeBotCollab,
  normalizeBotCreatedBy,
  normalizeBotLimits,
  normalizeBotNotify,
  normalizeBotRelocation,
  normalizeBotWebhookDeliveries,
  normalizeBotWebhooks,
  normalizeIgnoredRemoteSessionIds,
  BOT_PAUSED_CALLS_KEPT,
  BOT_TERMINAL_STATUSES,
  type BotPausedCall,
  type BotSshGrantLevel,
  type BotWebhookDelivery,
  botChats,
  botDefaultChat,
  normalizeBotChats,
  parseBotChat,
  type Bot,
  type BotChat,
  type BotAuthorizedHost,
  type BotAvatarMimeType,
  type BotGrant,
  type BotChannelsConfig,
  type BotGrantHold,
  type BotGrantLevel,
  type BotWorkOrigin,
  type BotWebhook,
  type BotHandoffView,
  type BotMemoryProposal,
  type BotMoveFile,
  type BotRequest,
  type BotSpaceList,
  type BotTemporaryGrant,
  type BotWorkspaceEntry,
  type BotWorkspaceFileContent,
  type BotWorkspaceList,
  type DeviceBotWorkspaceFileContent,
} from '@shared/bots'
import { isRequestCause } from '@shared/bot-webhook-answers'
import { botChatCursor, botPageOf } from '@shared/bot-paging'
import type { MediaFile, MediaGrant } from '@shared/media'
import {
  grantLevelOfScope,
  grantsFromAuthorizedHosts,
  normalizeBotGrants,
} from '@shared/bot-grants'
import { isAgentId } from '@shared/agents'
import { parseBotDelivery } from '@shared/bot-delivery'
import { isBotChannelReplyLength, type BotChannelReplyLength } from '@shared/plugin-bot-channels'
import { isWorkflowPermissionMode } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import { isPermissionScope, isRoutineReportPolicy } from '@shared/routines'
import { cutText } from '@shared/whole-text'
import { invalidParams, notFound } from '../errors'
import { isAbsolutePath, isInside, samePath } from '../paths'
import { writeFileAtomic, type LogFn } from '../storage'
import { UnreadableEntries } from '../unreadable'
import { BotRecords, localBotRecords, type BotListEntry } from './bot-records'
import type { BotRecordStore } from './records/calls'
import { readHandoffLedger, type HandoffLedger } from './handoff-ledger'
import { RequestStore } from './request-store'
import { parseHeldReplyFiles, type HeldReplyFile } from './reply-files'
import { parseChannelWaiting, type ChannelWaitingMessage } from './channel-waiting'
import { parseWebhookSessionsState, type WebhookSessionsState } from './webhook-sessions'

/** Bot ID validation pattern preventing path traversal. */
export const BOT_ID_RE = /^bot-[a-z0-9]{6,24}$/

const AVATAR_EXT: Record<BotAvatarMimeType, string> = {
  'image/webp': 'webp',
  'image/png': 'png',
  'image/jpeg': 'jpg',
}

const PACK_AVATAR_EXT: Record<AvatarPackImageMime, string> = {
  'image/webp': 'webp',
  'image/png': 'png',
  'image/svg+xml': 'svg',
}

const MIME_BY_EXT: Record<string, BotAvatarMimeType | 'image/svg+xml' | 'application/json'> = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
}

/** Bot limits schema 版本：v2 起四项防跑飞限额默认全为 null（无限制），按需开启。 */
const BOT_LIMITS_VERSION = 2

/**
 * Marks a bot.json whose SSH, channel and webhook levels are known to be the user's own. One
 * without it may hold levels an update raised, so they wait for the user; an earlier version that
 * saves the file drops the mark together with the holds, and they are asked about again.
 */
const BOT_GRANTS_VERSION = 1

function hasGrantsVersion(raw: unknown): boolean {
  const version = (raw as { grantsVersion?: unknown }).grantsVersion
  return typeof version === 'number' && version >= BOT_GRANTS_VERSION
}

/** 计算 ROLE.md 文本的 SHA-256 十六进制摘要，用于精确识别外部编辑与写前冲突。 */
export function hashRoleMarkdown(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** ROLE.md 磁盘文件元数据指纹（仅依赖单次 stat，用于低开销新鲜度探测）。 */
export interface BotRoleStat {
  exists: boolean
  mtimeMs: number | null
  mtimeNs: bigint | null
  ctimeNs: bigint | null
  size: bigint | null
  ino: bigint | null
}

/** ROLE.md 内存缓存快照，结合文件 stat 指纹与内容 SHA-256 哈希防止静默覆盖外部编辑。 */
export interface BotRoleSnapshot extends BotRoleStat {
  markdown: string
  /** 磁盘原始文本内容的 SHA-256 十六进制摘要（文件不存在时为空串的 SHA-256）。 */
  hash: string
  /** 上次从磁盘校验/读取该快照的墙钟时间戳（ms），用于规避粗粒度时钟同时间片写入。 */
  checkedAt: number
}

const MISSING_ROLE_STAT: BotRoleStat = {
  exists: false,
  mtimeMs: null,
  mtimeNs: null,
  ctimeNs: null,
  size: null,
  ino: null,
}

/** 写入 ROLE.md 前检出磁盘内容已被外部修改时抛出的冲突异常，附带最新磁盘快照。 */
export class BotRoleConflictError extends Error {
  constructor(
    readonly botId: string,
    readonly expectedHash: string,
    readonly disk: BotRoleSnapshot,
  ) {
    super(
      'ROLE.md was modified externally since it was last loaded. Reload the latest ROLE.md before saving.',
    )
    this.name = 'BotRoleConflictError'
  }
}

/** Single Bot record persisted on disk. */
export interface StoredBot {
  bot: Bot
  roleMarkdown: string
  roleSnapshot: BotRoleSnapshot
  /** Saved before chats existed: its earlier topics are still to become chats. */
  legacyTopics?: true
  /** 旧版强制设限时期写入的 bot.json，加载后需迁移为默认无限制并回写标记。 */
  legacyLimits?: true
  /** Saved before levels were marked as confirmed: written back with what waits for the user. */
  legacyGrants?: true
}

/** Settled outcome of a nested child hand-off, kept until its parent finishes. */
export interface BotChildHandoffOutcome {
  id: string
  botId: string
  title: string
  status: 'completed' | 'failed'
  summary: string | null
}

/** Lifecycle phase of an active @Bot handoff tracked across main turns and dispatched work. */
export type BotHandoffPhase = 'awaiting_main' | 'waiting_requests' | 'awaiting_summary'

/** Persisted tracking record for an in-flight @Bot handoff awaiting its final outcome. */
export interface BotHandoffRecord {
  id: string
  botId: string
  sourceSessionId: string
  /** Bot work request whose session handed this job off, when handed from a work session. */
  sourceRequestId?: string
  /** Parent main-chat hand-off whose turn handed this job off, when handed from main chat. */
  parentHandoffId?: string
  entryId: string
  prompt: string
  phase: BotHandoffPhase
  /** Ordered BotRequest IDs dispatched by the Bot on behalf of this handoff. */
  requestIds: string[]
  /** Settled nested child hand-offs spawned during this hand-off's main turns. */
  childHandoffs?: BotChildHandoffOutcome[]
  /** Highest level work for this hand-off may run at: no wider than the session that handed it. */
  callerLevel?: BotGrantLevel
  /** The Bot that handed it; null when one of the user's own sessions did. */
  fromBotId: string | null
  title: string
  /** Every Bot the work passed through, `botId` last; none may be handed it again. */
  chain: string[]
  /** Who the work began with: the user in person, the user's own Routine, or someone outside. */
  origin: BotWorkOrigin
  /**
   * The work request the hand-off runs as, in a session of its own, when an agent handed it over
   * through the tools; absent when the Bot's main chat answers it, as for the user's `@handle`.
   */
  requestId?: string
  createdAt: number
  updatedAt: number
}

/** Which turn of a Bot's main conversation answers which hand-off, in the order they run. */
export type BotMainTurnSlot =
  | { kind: 'handoff_initial'; handoffId: string }
  | { kind: 'handoff_summary'; handoffId: string }
  | { kind: 'other' }

/** A group chat's reply kept for the owner to send, with where it goes once sent. */
export interface BotStoredChannelReply {
  id: string
  /** The Bot chat it waits in, its session and its card there. */
  chatId: string
  sessionId: string
  entryId: string
  channelKey: string
  chatTitle: string
  /** Where on the platform it goes: the chat, its forum topic, and the message it quotes. */
  platformChatId: string
  topicId: string | null
  messageId: string | null
  deliveryId: string | null
  length: BotChannelReplyLength
  body: string
  createdAt: number
  /** The work whose result it is, for a shared app's thread that has no chat of its own. */
  requestId?: string
  /** The files that go with it once the owner sends it. */
  files?: HeldReplyFile[]
}

/** A server allowed just once in one session, until that session's work ends. */
export interface BotTemporarySshGrant {
  serverId: string
  level: BotSshGrantLevel
  /** Asked for in a turn that someone else's text set off; without it such turns cannot use it. */
  outside?: true
}

/** Pre-seeded handoff brief carried into a sibling chat created with `open_bot_chat`. */
export interface BotSiblingBrief {
  sourceTitle?: string
  brief: string
}

/** What the coordinator holds between turns, kept so a restart loses none of it. */
export interface BotRuntimeState {
  /** Finished request IDs not yet reported to each Bot's main conversation. */
  pendingReports: Record<string, string[]>
  unattendedRounds: Record<string, number>
  unattendedLimitNoticed: string[]
  /** Group replies kept for the owner, by Bot. */
  channelReplies: Record<string, BotStoredChannelReply[]>
  /** Chat sessions other than the main one with a turn started and not yet ended. */
  chatTurnArmed: string[]
  /** Chat sessions whose channel was told this turn that it waits for the owner. */
  chatWaitNoticed: string[]
  /** One-time grants keyed by `${botId}::${sessionId}`. */
  temporaryGrants: Record<string, BotTemporaryGrant[]>
  mainTurnQueues: Record<string, BotMainTurnSlot[]>
  mainTurnArmed: string[]
  /** Bot memories outside sessions proposed, per Bot, until the user answers them. */
  memoryProposals: Record<string, BotMemoryProposal[]>
  /** The latest calls of each Bot's webhook entries, the newest first. */
  webhookDeliveries: Record<string, BotWebhookDelivery[]>
  /** The sessions each Bot's webhook calls go on in by their key, and the calls waiting for them. */
  webhookSessions: Record<string, WebhookSessionsState>
  /** Messages of shared apps whose work is busy with an earlier one, by Bot, in order. */
  channelWaiting: Record<string, ChannelWaitingMessage[]>
  /** What came from a channel or a webhook while each Bot was paused, the newest first. */
  pausedCalls: Record<string, BotPausedCall[]>
  /** SSH servers allowed just once, keyed by `${botId}::${sessionId}`. */
  temporarySshGrants: Record<string, BotTemporarySshGrant[]>
  /** Pre-seeded handoff briefs for sibling chats created with `start_turn: false`, keyed by sessionId. */
  siblingBriefs: Record<string, BotSiblingBrief>
  /** Sibling chat session IDs currently running their auto-started opening turn (`start_turn: true`). */
  siblingOpeningTurns: string[]
  /** Requests whose worktree is cleaned up once nothing holds it any more. */
  heldCleanups: string[]
}

export function emptyBotRuntimeState(): BotRuntimeState {
  return {
    pendingReports: {},
    unattendedRounds: {},
    unattendedLimitNoticed: [],
    channelReplies: {},
    chatTurnArmed: [],
    chatWaitNoticed: [],
    temporaryGrants: {},
    mainTurnQueues: {},
    mainTurnArmed: [],
    memoryProposals: {},
    webhookDeliveries: {},
    webhookSessions: {},
    channelWaiting: {},
    pausedCalls: {},
    temporarySshGrants: {},
    siblingBriefs: {},
    siblingOpeningTurns: [],
    heldCleanups: [],
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

function botKeyed<T>(value: unknown, parse: (item: unknown) => T | null): Record<string, T> {
  const out: Record<string, T> = {}
  if (!isRecord(value)) return out
  for (const [key, item] of Object.entries(value)) {
    if (!BOT_ID_RE.test(key.split('::')[0] ?? '')) continue
    const parsed = parse(item)
    if (parsed !== null) out[key] = parsed
  }
  return out
}

function parseSlot(raw: unknown): BotMainTurnSlot | null {
  if (!isRecord(raw)) return null
  if (raw.kind === 'other') return { kind: 'other' }
  if (
    (raw.kind === 'handoff_initial' || raw.kind === 'handoff_summary') &&
    typeof raw.handoffId === 'string'
  ) {
    return { kind: raw.kind, handoffId: raw.handoffId }
  }
  return null
}

function parseChannelReply(raw: unknown): BotStoredChannelReply | null {
  if (!isRecord(raw)) return null
  const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null)
  const id = text(raw.id)
  const chatId = text(raw.chatId)
  const sessionId = text(raw.sessionId)
  const entryId = text(raw.entryId)
  const channelKey = text(raw.channelKey)
  const platformChatId = text(raw.platformChatId)
  if (!id || !chatId || !sessionId || !entryId || !channelKey || !platformChatId) return null
  if (typeof raw.body !== 'string') return null
  const files = parseHeldReplyFiles(raw.files)
  return {
    id,
    chatId,
    sessionId,
    entryId,
    channelKey,
    chatTitle: typeof raw.chatTitle === 'string' ? raw.chatTitle : '',
    platformChatId,
    topicId: text(raw.topicId),
    messageId: text(raw.messageId),
    deliveryId: text(raw.deliveryId),
    length: isBotChannelReplyLength(raw.length) ? raw.length : 'summary',
    body: raw.body,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    ...(text(raw.requestId) ? { requestId: text(raw.requestId)! } : {}),
    ...(files.length > 0 ? { files } : {}),
  }
}

function parsePausedCall(raw: unknown): BotPausedCall | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.at !== 'number') return null
  if (raw.source !== 'channel' && raw.source !== 'webhook') return null
  return {
    id: raw.id,
    at: raw.at,
    source: raw.source,
    ...(typeof raw.channelKey === 'string' && raw.channelKey ? { channelKey: raw.channelKey } : {}),
    title: typeof raw.title === 'string' ? cutText(raw.title, 200) : '',
    chatTitle: typeof raw.chatTitle === 'string' ? cutText(raw.chatTitle, 200) : null,
    text: typeof raw.text === 'string' ? cutText(raw.text, 500) : '',
  }
}

function parseTemporarySshGrant(raw: unknown): BotTemporarySshGrant | null {
  if (!isRecord(raw) || typeof raw.serverId !== 'string' || !raw.serverId) return null
  if (raw.level !== 'read' && raw.level !== 'exec') return null
  return {
    serverId: raw.serverId,
    level: raw.level,
    ...(raw.outside === true ? { outside: true as const } : {}),
  }
}

function parseTemporaryGrant(raw: unknown): BotTemporaryGrant | null {
  if (!isRecord(raw)) return null
  if (raw.projectMode !== 'all_projects' && raw.projectMode !== 'selected_projects') return null
  return {
    hostId: typeof raw.hostId === 'string' ? raw.hostId : null,
    projectMode: raw.projectMode,
    projectPaths: stringList(raw.projectPaths),
    ...(Array.isArray(raw.folderPaths) && raw.folderPaths.length > 0
      ? { folderPaths: stringList(raw.folderPaths) }
      : {}),
    ...(isBotGrantLevel(raw.level) ? { level: raw.level } : {}),
  }
}

function parseRuntime(raw: unknown): BotRuntimeState {
  const state = emptyBotRuntimeState()
  if (!isRecord(raw)) return state
  const list =
    <T>(parse: (item: unknown) => T | null) =>
    (value: unknown): T[] | null =>
      Array.isArray(value) ? value.map(parse).filter((item): item is T => item !== null) : null
  state.pendingReports = botKeyed(raw.pendingReports, (v) =>
    Array.isArray(v) ? stringList(v) : null,
  )
  state.unattendedRounds = botKeyed(raw.unattendedRounds, (v) =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null,
  )
  state.unattendedLimitNoticed = stringList(raw.unattendedLimitNoticed)
  state.channelReplies = botKeyed(raw.channelReplies, list(parseChannelReply))
  state.chatTurnArmed = stringList(raw.chatTurnArmed)
  state.chatWaitNoticed = stringList(raw.chatWaitNoticed)
  state.temporaryGrants = botKeyed(raw.temporaryGrants, list(parseTemporaryGrant))
  state.mainTurnQueues = botKeyed(raw.mainTurnQueues, list(parseSlot))
  state.mainTurnArmed = stringList(raw.mainTurnArmed)
  state.memoryProposals = botKeyed(raw.memoryProposals, list(parseMemoryProposal))
  state.webhookDeliveries = botKeyed(raw.webhookDeliveries, (v) => {
    const kept = normalizeBotWebhookDeliveries(v)
    return kept.length > 0 ? kept : null
  })
  state.webhookSessions = botKeyed(raw.webhookSessions, parseWebhookSessionsState)
  state.channelWaiting = botKeyed(raw.channelWaiting, list(parseChannelWaiting))
  state.pausedCalls = botKeyed(raw.pausedCalls, (v) => {
    const kept = list(parsePausedCall)(v)?.slice(0, BOT_PAUSED_CALLS_KEPT) ?? []
    return kept.length > 0 ? kept : null
  })
  state.temporarySshGrants = botKeyed(raw.temporarySshGrants, list(parseTemporarySshGrant))
  if (isRecord(raw.siblingBriefs)) {
    for (const [sessionId, item] of Object.entries(raw.siblingBriefs)) {
      if (!sessionId || !isRecord(item) || typeof item.brief !== 'string' || !item.brief.trim()) {
        continue
      }
      state.siblingBriefs[sessionId] = {
        brief: item.brief.slice(0, 12_000),
        ...(typeof item.sourceTitle === 'string' && item.sourceTitle.trim()
          ? { sourceTitle: cutText(item.sourceTitle.trim(), 120) }
          : {}),
      }
    }
  }
  state.siblingOpeningTurns = stringList(raw.siblingOpeningTurns)
  state.heldCleanups = stringList(raw.heldCleanups)
  return state
}

function parseMemoryProposal(raw: unknown): BotMemoryProposal | null {
  if (!isRecord(raw)) return null
  if (typeof raw.sessionId !== 'string' || typeof raw.entryId !== 'string') return null
  if (typeof raw.title !== 'string') return null
  return {
    sessionId: raw.sessionId,
    entryId: raw.entryId,
    title: raw.title,
    description: typeof raw.description === 'string' ? raw.description : '',
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
  }
}

/** On-disk active handoffs envelope, with the latest hand-offs that ended. */
interface HandoffsEnvelope {
  version: 1
  handoffs: BotHandoffRecord[]
  /** Absent from files written before hand-offs were kept once they ended. */
  history?: BotHandoffView[]
  /** Settled nested child hand-offs keyed by parent work request ID until that request finishes. */
  requestChildHandoffs?: Record<string, BotChildHandoffOutcome[]>
}

/** How many ended hand-offs are kept, the newest. */
export const MAX_HANDOFF_HISTORY = 300

/** Maximum length of a hand-off result summary carried in reports and nested outcomes. */
export const BOT_HANDOFF_RESULT_CHARS = 20_000

/** Bot 临时目录默认最大体积配额（256 MiB）。 */
export const DEFAULT_TEMP_MAX_BYTES = 256 * 1024 * 1024
/** Bot 临时目录默认热文件保护窗口（10 分钟），避免淘汰正在写入的临时产物。 */
export const DEFAULT_TEMP_HOT_PROTECT_MS = 10 * 60 * 1000

/** Bot 临时目录清理的可选体积配额与热保护参数。 */
export interface SweepTempOptions {
  /** 允许保留的最大总字节数，默认 256 MiB。 */
  maxBytes?: number
  /** 近期活跃文件/目录保护窗口（毫秒），默认 10 分钟。 */
  hotProtectMs?: number
}

/** The most chats bot.json has when it is left for an older version, which is what those keep. */
const OLDER_CHATS = 500
/** Chats in bot.json while the host runs, the default one besides. */
const RECENT_CHATS = 10
/** Preview caps applied only when persisting settled/non-retryable terminal records to disk. */
export const STORED_TERMINAL_PROMPT_CHARS = 1024
export const STORED_TERMINAL_SUMMARY_CHARS = 1024
export const STORED_TERMINAL_ERROR_CHARS = 1024
export const STORED_TERMINAL_ASKED_CHARS = 512

function clipStoredText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${cutText(text, maxChars - 1)}…`
}

/**
 * Compacts terminal records for the `bots-requests.json` left for older versions, without mutating
 * in-memory objects. Active, queued, waiting, pinned, and retryable records (`failed`, `expired`, and
 * unarchived `cancelled` without `supersededBy`) preserve their full `prompt` so retry/resume
 * never loses user prompt content.
 */
function compactRequestForStorage(request: BotRequest, pinned: boolean): BotRequest {
  if (pinned || !BOT_TERMINAL_STATUSES.has(request.status)) return request
  const nonRetryable =
    request.status === 'delivered' ||
    Boolean(request.supersededBy) ||
    (request.status === 'cancelled' && request.archivedAt !== null)
  const prompt = nonRetryable
    ? clipStoredText(request.prompt, STORED_TERMINAL_PROMPT_CHARS)
    : request.prompt
  const summary =
    request.summary !== null ? clipStoredText(request.summary, STORED_TERMINAL_SUMMARY_CHARS) : null
  const error =
    request.error !== null ? clipStoredText(request.error, STORED_TERMINAL_ERROR_CHARS) : null
  const asked =
    nonRetryable && typeof request.source.asked === 'string'
      ? clipStoredText(request.source.asked, STORED_TERMINAL_ASKED_CHARS)
      : request.source.asked
  if (
    prompt === request.prompt &&
    summary === request.summary &&
    error === request.error &&
    asked === request.source.asked
  ) {
    return request
  }
  return {
    ...request,
    prompt,
    summary,
    error,
    source: asked === request.source.asked ? request.source : { ...request.source, asked },
  }
}
/** How deep the workspace size walk goes, against runaway nesting or link loops. */
const MAX_WORKSPACE_WALK_DEPTH = 32
/** 工作区体积单次扫描允许检查的最大文件系统条目数（目录 + 文件），避免巨型目录拖垮 agent-host。 */
export const MAX_WORKSPACE_WALK_ENTRIES = 10_000
/** 工作区体积单次扫描的时间预算（毫秒），超时后提前收口返回已统计体积。 */
export const MAX_WORKSPACE_WALK_MS = 200
/** 单目录内并发执行 lstat 的批次上限，控制 libuv 线程池压力。 */
const WORKSPACE_WALK_CONCURRENCY = 6
/** 每处理固定数量条目后让出一次事件循环，避免长目录遍历饿死其他主机 RPC。 */
const WORKSPACE_WALK_YIELD_EVERY = 128
/** 工作区总字节内存缓存有效期（毫秒），过期前复用缓存避免切页反复全盘扫描。 */
export const WORKSPACE_BYTES_CACHE_TTL_MS = 30_000

/** 工作区体积扫描的可选安全限流与预算参数。 */
export interface WorkspaceBytesScanOptions {
  maxDepth?: number
  maxEntries?: number
  maxDurationMs?: number
  concurrency?: number
  yieldEvery?: number
  /** 可注入时间源（毫秒），便于确定性单元测试。 */
  now?: () => number
}

/** 工作区体积扫描结果。 */
export interface WorkspaceBytesScanResult {
  totalBytes: number
  visitedEntries: number
  truncated: boolean
}

/** Optional media grant/description hooks used by `readWorkspaceFile`. */
export interface ReadWorkspaceFileOptions {
  /** True when the caller is a paired remote device (describes media without granting on main). */
  forDevice?: boolean
  media?: (real: string, info: Stats) => Promise<MediaGrant | null>
  describeMedia?: (real: string, info: Stats) => Promise<Omit<MediaFile, 'path'> | null>
}

/** BotStorage 可选运行时调优参数。 */
export interface BotStorageOptions {
  workspaceBytesCacheTtlMs?: number
  workspaceScanOptions?: WorkspaceBytesScanOptions
  now?: () => number
  /** The Bots' database; one in this process when absent. */
  records?: BotRecordStore
}
/** Leading bytes checked for a NUL to tell a binary file, as git does. */
const WORKSPACE_BINARY_PROBE_BYTES = 8_000
/** Extensions taken as binary without decoding the file. */
const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.tiff',
  '.avif',
  '.heic',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.dmg',
  '.pkg',
  '.wasm',
  '.mp3',
  '.wav',
  '.ogg',
  '.flac',
  '.m4a',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.webm',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.docx',
  '.xlsx',
  '.pptx',
  '.pyc',
  '.class',
  '.o',
  '.a',
])

/** Splits a workspace-relative path, rejecting absolute paths, NUL and any `..` segment. */
function splitWorkspaceRelPath(relPath: string | undefined, platform: Platform): string[] {
  if (relPath === undefined || relPath === '') return []
  if (relPath.includes('\0')) throw invalidParams('path contains a NUL character')
  if (isAbsolutePath(relPath, platform) || relPath.startsWith('/') || relPath.startsWith('\\')) {
    throw invalidParams('path must be relative to Bot workspace')
  }
  const rawSegments = relPath.split(/[\\/]+/)
  const segments: string[] = []
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') throw invalidParams('path must not contain ".."')
    segments.push(seg)
  }
  return segments
}

function withinWorkspaceRoot(candidate: string, rootReal: string, platform: Platform): boolean {
  return samePath(candidate, rootReal, platform) || isInside(candidate, rootReal, platform)
}

/** Segments as a forward-slash path; "" for the root. */
function toPosixRelPath(segments: readonly string[]): string {
  return segments.join('/')
}

/** A directory's entries inside a workspace, links out of it left out, folders first. */
async function listWorkspaceDir(
  targetReal: string,
  relPosix: string,
  rootReal: string,
  platform: Platform,
): Promise<BotWorkspaceEntry[]> {
  const dirents = await readdir(targetReal, { withFileTypes: true })
  const entries: BotWorkspaceEntry[] = []
  for (const dirent of dirents) {
    const fullPath = path.join(targetReal, dirent.name)
    const entryRelPath = relPosix ? `${relPosix}/${dirent.name}` : dirent.name
    let resolvedPath = fullPath
    if (dirent.isSymbolicLink()) {
      try {
        resolvedPath = await realpath(fullPath)
      } catch {
        continue
      }
      // Links out of the workspace would show what lies outside it.
      if (!withinWorkspaceRoot(resolvedPath, rootReal, platform)) continue
    }
    let info
    try {
      info = await stat(resolvedPath)
    } catch {
      continue
    }
    if (info.isDirectory()) {
      const itemCount = await countDirectWorkspaceItems(resolvedPath, rootReal, platform)
      entries.push({
        name: dirent.name,
        path: entryRelPath,
        kind: 'folder',
        size: 0,
        itemCount,
        updatedAt: Math.round(info.mtimeMs),
      })
    } else if (info.isFile()) {
      entries.push({
        name: dirent.name,
        path: entryRelPath,
        kind: 'file',
        size: info.size,
        updatedAt: Math.round(info.mtimeMs),
      })
    }
  }
  return entries.sort(compareWorkspaceEntries)
}

/** Bot inbox 文件名最大长度。 */
const SPACE_FILE_NAME_MAX_CHARS = 200
/** 视为已包含有效文件扩展名的格式（至少含 1 个 ASCII 字母，避免将版本号 `.2` 或尾随 `.` 误判为后缀）。 */
const VALID_FILE_EXTENSION_RE = /^\.[a-z0-9]*[a-z][a-z0-9]{0,15}$/i
/** 前导 BOM / XML 声明 / 注释 / DOCTYPE 之后以 `<svg` 开头的矢量图识别正则。 */
const SVG_MAGIC_RE =
  /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?(?:(?:<!--[\s\S]*?-->|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>)\s*)*<svg[\s/>]/i
/** PDF 文件头 `%PDF-` 允许出现在前 1 KiB 内。 */
const PDF_MAGIC_PROBE_BYTES = 1024
/** SVG 魔数检测读取的最大前缀字节数。 */
const SVG_MAGIC_PROBE_BYTES = 4096

/** 常见 MIME 类型对应的小写文件扩展名映射表。 */
const SPACE_EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/x-ms-bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/tiff': '.tiff',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/webm': '.weba',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/gzip': '.gz',
  'application/x-gzip': '.gz',
  'application/json': '.json',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/x-markdown': '.md',
  'text/csv': '.csv',
  'text/html': '.html',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.ms-excel': '.xls',
}

/** 规范化 MIME 类型（去除 `; charset=...` 等参数并转小写），通用二进制占位类型视为未知。 */
function normalizeSpaceMimeType(mimeType: string | null | undefined): string | null {
  if (typeof mimeType !== 'string') return null
  const base = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!base || base === 'application/octet-stream') return null
  return base
}

/** 按文件头魔数嗅探常见媒体与文档的小写扩展名，用于无 MIME 或通用二进制流兜底。 */
export function sniffSpaceFileExtension(bytes: Uint8Array): string | null {
  if (bytes.byteLength === 0) return null
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 32))
  const ascii = (start: number, end: number) =>
    head.length >= end ? head.toString('latin1', start, end) : ''

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (head.length >= 8 && head[0] === 0x89 && ascii(1, 8) === 'PNG\r\n\x1a\n') return '.png'
  // JPEG: FF D8 FF
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return '.jpg'
  // GIF: GIF87a / GIF89a
  if (head.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return '.gif'
  // RIFF 容器：WebP / WAV
  if (head.length >= 12 && ascii(0, 4) === 'RIFF') {
    const format = ascii(8, 12)
    if (format === 'WEBP') return '.webp'
    if (format === 'WAVE') return '.wav'
  }
  // BMP：14 字节文件头 + 4 字节保留字全为 0，避免误判普通以 "BM" 开头的纯文本。
  if (
    head.length >= 14 &&
    head[0] === 0x42 &&
    head[1] === 0x4d &&
    head[6] === 0 &&
    head[7] === 0 &&
    head[8] === 0 &&
    head[9] === 0
  ) {
    return '.bmp'
  }
  // ICO: 00 00 01 00
  if (
    head.length >= 6 &&
    head[0] === 0x00 &&
    head[1] === 0x00 &&
    head[2] === 0x01 &&
    head[3] === 0x00
  ) {
    return '.ico'
  }
  // ISO BMFF 图片品牌：AVIF / HEIC
  if (head.length >= 12 && ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12)
    if (brand === 'avif' || brand === 'avis') return '.avif'
    if (
      brand === 'heic' ||
      brand === 'heix' ||
      brand === 'hevc' ||
      brand === 'mif1' ||
      brand === 'msf1'
    ) {
      return '.heic'
    }
  }
  // OGG / FLAC
  if (head.length >= 4 && ascii(0, 4) === 'OggS') return '.ogg'
  if (head.length >= 4 && ascii(0, 4) === 'fLaC') return '.flac'
  // MP3（ID3 标签或 MPEG Audio 帧同步头）与 ADTS AAC
  if (head.length >= 4 && ascii(0, 3) === 'ID3') return '.mp3'
  if (head.length >= 3 && head[0] === 0xff) {
    if ((head[1]! & 0xf6) === 0xf0) return '.aac'
    const isMpegAudio =
      (head[1]! & 0xe0) === 0xe0 &&
      ((head[1]! >> 3) & 3) !== 1 &&
      ((head[1]! >> 1) & 3) !== 0 &&
      head[2]! >> 4 !== 15
    if (isMpegAudio) return '.mp3'
  }
  // PDF：允许前导字节，在前 1 KiB 中查找 `%PDF-` 标记。
  const pdfProbe = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    Math.min(bytes.byteLength, PDF_MAGIC_PROBE_BYTES),
  )
  if (pdfProbe.includes('%PDF-', 0, 'latin1')) return '.pdf'
  // SVG：排除含 NUL 的二进制内容后按 UTF-8 检查根 `<svg` 标记。
  const svgProbe = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    Math.min(bytes.byteLength, SVG_MAGIC_PROBE_BYTES),
  )
  if (!svgProbe.includes(0) && SVG_MAGIC_RE.test(svgProbe.toString('utf8'))) return '.svg'
  return null
}

/** 优先按显式 MIME 类型、其次按内容魔数推断应补齐的小写文件扩展名。 */
function inferSpaceFileExtension(
  mimeType: string | null | undefined,
  bytes: Uint8Array,
): string | null {
  const normalizedMime = normalizeSpaceMimeType(mimeType)
  if (normalizedMime) {
    const mapped = SPACE_EXT_BY_MIME[normalizedMime]
    if (mapped) return mapped
  }
  return sniffSpaceFileExtension(bytes)
}

/** A dropped file's name as the inbox keeps it: its base name, without separators or controls. */
function spaceFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? ''
  const clean = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f:*?"<>|]/g, '_')
    .trim()
    .slice(0, SPACE_FILE_NAME_MAX_CHARS)
  if (!clean || clean === '.' || clean === '..' || clean.startsWith('.')) {
    throw invalidParams('Invalid file name')
  }
  return clean
}

/**
 * 归一化存入 Bot inbox 的文件名：
 * - 先执行原有路径剥离、控制字符清洗与非法名拦截；
 * - 若文件名已有有效扩展名，保持原样不重复追加；
 * - 若缺少扩展名，依据 `mimeType` 或文件头魔数补齐小写扩展名，并保证总长度不超上限。
 */
export function resolveSpaceFileName(
  name: string,
  bytes: Uint8Array,
  mimeType?: string | null,
): string {
  const clean = spaceFileName(name)
  if (VALID_FILE_EXTENSION_RE.test(path.extname(clean))) return clean
  const inferred = inferSpaceFileExtension(mimeType, bytes)
  if (!inferred) return clean
  const trimmedStem = clean.replace(/\.+$/, '').trim()
  const maxStemChars = Math.max(1, SPACE_FILE_NAME_MAX_CHARS - inferred.length)
  const stem = trimmedStem.slice(0, maxStemChars).trim()
  if (!stem || stem === '.' || stem === '..' || stem.startsWith('.')) {
    throw invalidParams('Invalid file name')
  }
  return `${stem}${inferred}`
}

function spaceEntry(name: string, size: number, mtimeMs: number): BotWorkspaceEntry {
  return {
    name,
    path: `${BOT_SPACE_FOLDERS.inbox}/${name}`,
    kind: 'file',
    size,
    updatedAt: Math.round(mtimeMs),
  }
}

function compareWorkspaceEntries(a: BotWorkspaceEntry, b: BotWorkspaceEntry): number {
  if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
  return (
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  )
}

/**
 * 统计工作区普通文件总字节数（BFS + 受限并发 lstat + 事件循环让出 + 条目/时间预算保护）；
 * 绝不跟随任何符号链接。
 */
export async function scanWorkspaceBytes(
  dir: string,
  options?: WorkspaceBytesScanOptions,
): Promise<WorkspaceBytesScanResult> {
  const maxDepth = Math.max(0, options?.maxDepth ?? MAX_WORKSPACE_WALK_DEPTH)
  const maxEntries = Math.max(0, options?.maxEntries ?? MAX_WORKSPACE_WALK_ENTRIES)
  const maxDurationMs = Math.max(0, options?.maxDurationMs ?? MAX_WORKSPACE_WALK_MS)
  const concurrency = Math.max(1, options?.concurrency ?? WORKSPACE_WALK_CONCURRENCY)
  const yieldEvery = Math.max(1, options?.yieldEvery ?? WORKSPACE_WALK_YIELD_EVERY)
  const now = options?.now ?? (() => Date.now())
  const startedAt = now()
  const isTimedOut = () => now() - startedAt >= maxDurationMs
  const yieldEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

  let totalBytes = 0
  let visitedEntries = 0
  let truncated = false
  let opsSinceYield = 0
  const queue: { dir: string; depth: number }[] = [{ dir, depth: 0 }]
  let head = 0

  while (head < queue.length) {
    if (visitedEntries >= maxEntries || isTimedOut()) {
      truncated = true
      break
    }
    const current = queue[head++]!
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }

    const files: string[] = []
    let nonFileOps = 0
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (visitedEntries >= maxEntries || isTimedOut()) {
        truncated = true
        break
      }
      visitedEntries++
      const full = path.join(current.dir, entry.name)
      if (entry.isDirectory()) {
        nonFileOps++
        if (current.depth < maxDepth) {
          queue.push({ dir: full, depth: current.depth + 1 })
        }
      } else if (entry.isFile()) {
        files.push(full)
      }
    }

    for (let i = 0; i < files.length; i += concurrency) {
      if (isTimedOut()) {
        truncated = true
        break
      }
      const batch = files.slice(i, i + concurrency)
      const sizes = await Promise.all(
        batch.map(async (filePath) => {
          try {
            const info = await lstat(filePath)
            return info.isFile() ? info.size : 0
          } catch {
            // 扫描期间文件可能被并发删除或不可读，安全忽略。
            return 0
          }
        }),
      )
      for (const size of sizes) totalBytes += size
      opsSinceYield += batch.length
      if (opsSinceYield >= yieldEvery) {
        opsSinceYield = 0
        await yieldEventLoop()
      }
    }

    if (truncated) break
    opsSinceYield += nonFileOps
    if (opsSinceYield >= yieldEvery) {
      opsSinceYield = 0
      await yieldEventLoop()
    }
  }

  return { totalBytes, visitedEntries, truncated }
}

/** 采集工作区根目录及三块顶层空间目录的轻量 stat 指纹，用于低开销探测外部增删变更。 */
async function workspaceTopLevelFingerprint(rootReal: string): Promise<string> {
  const targets = [
    rootReal,
    path.join(rootReal, BOT_SPACE_FOLDERS.notes),
    path.join(rootReal, BOT_SPACE_FOLDERS.inbox),
    path.join(rootReal, BOT_SPACE_FOLDERS.temp),
  ]
  const stats = await Promise.all(
    targets.map(async (target) => {
      try {
        const info = await stat(target, { bigint: true })
        return `${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`
      } catch {
        return 'missing'
      }
    }),
  )
  return stats.join('|')
}

/** 临时目录中单个顶层条目的扫描快照，用于配额统计与 LRU 淘汰。 */
interface TempEntryStats {
  name: string
  fullPath: string
  isSymbolicLink: boolean
  bytes: number
  /** 条目有效活跃时间：普通文件/软链接取自身 mtime，目录取目录及内部所有子项的最新 mtime。 */
  effectiveMtimeMs: number
}

/** 递归统计临时子目录的真实普通文件字节数与最新活跃时间；绝不跟随任何符号链接。 */
async function inspectTempDir(
  dir: string,
  dirMtimeMs: number,
  depth = 0,
): Promise<{ bytes: number; latestMtimeMs: number }> {
  let bytes = 0
  let latestMtimeMs = dirMtimeMs
  if (depth > MAX_WORKSPACE_WALK_DEPTH) return { bytes, latestMtimeMs }
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return { bytes, latestMtimeMs }
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const info = await lstat(full).catch(() => null)
    if (!info) continue
    // 绝不跟随符号链接计算外部目标大小或进入外部目录。
    if (info.isSymbolicLink()) continue
    if (info.mtimeMs > latestMtimeMs) latestMtimeMs = info.mtimeMs
    if (info.isDirectory()) {
      const sub = await inspectTempDir(full, info.mtimeMs, depth + 1)
      bytes += sub.bytes
      if (sub.latestMtimeMs > latestMtimeMs) latestMtimeMs = sub.latestMtimeMs
    } else if (info.isFile()) {
      bytes += info.size
    }
  }
  return { bytes, latestMtimeMs }
}

/** 安全移除单个临时条目：软链接仅删除链接本身，并发被删或权限异常时安全降级不抛错。 */
async function removeTempEntry(
  fullPath: string,
  isSymbolicLink: boolean,
): Promise<'removed' | 'missing' | 'failed'> {
  try {
    await rm(fullPath, { recursive: !isSymbolicLink, force: true })
    return 'removed'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    return 'failed'
  }
}

/** A folder's direct children, links that leave the workspace not counted. */
async function countDirectWorkspaceItems(
  dir: string,
  rootReal: string,
  platform: Platform,
): Promise<number> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  let count = 0
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) {
      count++
      continue
    }
    try {
      const targetReal = await realpath(path.join(dir, entry.name))
      if (withinWorkspaceRoot(targetReal, rootReal, platform)) count++
    } catch {
      // Dangling link.
    }
  }
  return count
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * Grants for a Bot saved before grants existed: each selected project, every project of a whole
 * computer and each extra folder at the old scope (read-only extra folders stay read-only).
 */
function isSafeFolder(path: string): boolean {
  return checkBotExtraFolderSafety(path, inferBotFolderPlatform(path)).ok
}

/** Drops folder grants a hand-edited file points at a dangerous path. */
function safeGrants(grants: BotGrant[]): BotGrant[] {
  return grants.filter((grant) => grant.kind !== 'folder' || isSafeFolder(grant.path))
}

function legacyGrants(o: Record<string, unknown>): BotGrant[] {
  const scope = isPermissionScope(o.scope) ? o.scope : { level: 'edit' as const, web: true }
  let hosts: BotAuthorizedHost[]
  if (Array.isArray(o.authorizedHosts)) {
    hosts = normalizeAuthorizedHosts(o.authorizedHosts.filter(isBotAuthorizedHost)).map((host) => {
      if (!host.extraFolders || host.extraFolders.length === 0) return host
      return { ...host, extraFolders: host.extraFolders.filter((f) => isSafeFolder(f.path)) }
    })
  } else {
    const targets = Array.isArray(o.targets) ? o.targets.filter(isBotTargetRef) : []
    const mode = migrateLegacyBotTargetMode(o.targetMode, targets)
    hosts = authorizedHostsFromLegacy(mode, targets).authorizedHosts
  }
  return grantsFromAuthorizedHosts(hosts, grantLevelOfScope(scope.level))
}

/** Adds a hold for each webhook entry stored at a level that loading it raises. */
function withRaisedWebhooks(holds: BotGrantHold[], o: Record<string, unknown>): BotGrantHold[] {
  if (!Array.isArray(o.webhooks)) return holds
  return (o.webhooks as unknown[]).reduce<BotGrantHold[]>((list, raw) => {
    if (typeof raw !== 'object' || raw === null) return list
    const { id, maxLevel } = raw as Record<string, unknown>
    if (typeof id !== 'string' || !isBotGrantLevel(maxLevel)) return list
    const ref = { kind: 'webhook' as const, webhookId: id }
    if (list.some((hold) => sameBotGrantRef(hold, ref))) return list
    return holdRaisedLevel(list, ref, maxLevel)
  }, holds)
}

/**
 * What waits for the user in a stored Bot. Without the mark, every SSH grant and every entry above
 * read does: a level still as it was before is kept as `was`, while `exec` and `full` may be the
 * user's own or raised, which the file does not tell.
 */
function grantHoldsOf(
  o: Record<string, unknown>,
  bot: { grants: BotGrant[]; channels: BotChannelsConfig; webhooks: BotWebhook[] },
): BotGrantHold[] {
  if (hasGrantsVersion(o)) return withRaisedWebhooks(normalizeBotGrantHolds(o.grantHolds), o)
  const was = (level: unknown): { was?: BotGrantLevel } =>
    level === 'read' || level === 'write' || level === 'commands' ? { was: level } : {}
  const items = (value: unknown): Record<string, unknown>[] =>
    Array.isArray(value)
      ? value.filter((item) => typeof item === 'object' && item !== null && !Array.isArray(item))
      : []
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : null)
  const storedChannels = (o.channels ?? {}) as Record<string, { maxLevel?: unknown }>
  return [
    ...bot.grants.flatMap((grant): BotGrantHold[] => {
      if (grant.kind !== 'ssh') return []
      const stored = items(o.grants).findLast(
        (item) => item.kind === 'ssh' && text(item.serverId) === grant.serverId,
      )
      return [{ kind: 'ssh', serverId: grant.serverId, ...was(stored?.level) }]
    }),
    ...Object.entries(bot.channels).flatMap(([channelKey, binding]): BotGrantHold[] =>
      (binding.maxLevel ?? 'read') === 'read'
        ? []
        : [{ kind: 'channel', channelKey, ...was(storedChannels[channelKey]?.maxLevel) }],
    ),
    ...bot.webhooks.flatMap((hook): BotGrantHold[] => {
      if (hook.maxLevel === 'read') return []
      const stored = items(o.webhooks).find((item) => item.id === hook.id)
      return [{ kind: 'webhook', webhookId: hook.id, ...was(stored?.maxLevel) }]
    }),
  ]
}

function parseBotJson(raw: unknown): Bot | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (
    typeof o.id !== 'string' ||
    !BOT_ID_RE.test(o.id) ||
    typeof o.name !== 'string' ||
    o.name.length === 0 ||
    o.name.length > BOT_NAME_CHARS ||
    !isBotHandle(o.handle) ||
    !isAgentId(o.agentId)
  ) {
    return null
  }
  const description =
    typeof o.description === 'string' ? cutText(o.description, BOT_DESCRIPTION_CHARS) : ''
  const avatar = normalizeBotAvatar(o.avatar) ?? {
    kind: 'preset' as const,
    preset: 'fox' as const,
    palette: 'fox' as const,
  }
  const grants = safeGrants(
    normalizeBotGrants(Array.isArray(o.grants) ? o.grants : legacyGrants(o)),
  )
  // 旧版未标记 limitsVersion: 2 的 bot.json 采用当时强制默认上限，升级后统一迁移为无限制。
  const limits =
    o.limitsVersion === BOT_LIMITS_VERSION
      ? isBotLimits(o.limits)
        ? o.limits
        : normalizeBotLimits(
            typeof o.limits === 'object' && o.limits !== null && !Array.isArray(o.limits)
              ? (o.limits as Partial<Bot['limits']>)
              : undefined,
          )
      : normalizeBotLimits(DEFAULT_BOT_LIMITS)
  const channels = normalizeBotChannels(o.channels)
  const webhooks = normalizeBotWebhooks(o.webhooks)
  const grantHolds = grantHoldsOf(o, { grants, channels, webhooks })
  const createdAt =
    typeof o.createdAt === 'number' && Number.isFinite(o.createdAt) ? o.createdAt : 0
  const updatedAt =
    typeof o.updatedAt === 'number' && Number.isFinite(o.updatedAt) ? o.updatedAt : createdAt
  const createdBy = normalizeBotCreatedBy(o.createdBy, createdAt)
  const lastWorkAt = isTime(o.lastWorkAt) ? o.lastWorkAt : undefined
  const idleDismissedAt = isTime(o.idleDismissedAt) ? o.idleDismissedAt : undefined
  const roleChangedAt = isTime(o.roleChangedAt) ? o.roleChangedAt : undefined
  const homeClaimedAt = isTime(o.homeClaimedAt) ? o.homeClaimedAt : undefined
  const syncMode = isBotSyncMode(o.syncMode) ? o.syncMode : undefined
  const rawRelocatedTo = normalizeBotRelocation(o.relocatedTo)
  const relocatedTo =
    syncMode === 'replica' && !rawRelocatedTo?.leaving ? undefined : rawRelocatedTo
  const notify = normalizeBotNotify(o.notify)
  const collab = normalizeBotCollab(o.collab)
  const mainSessionId =
    typeof o.mainSessionId === 'string' && o.mainSessionId.length > 0 ? o.mainSessionId : null
  const defaultChatId =
    typeof o.defaultChatId === 'string' && o.defaultChatId.length > 0 ? o.defaultChatId : undefined
  const chats = normalizeBotChats(o.chats, { mainSessionId, defaultChatId, createdAt })
  const resolvedDefault = botDefaultChat({ chats, mainSessionId, defaultChatId, createdAt })
  return settleBotGrantHolds({
    id: o.id,
    name: o.name,
    handle: o.handle,
    description,
    ...(o.descriptionCleared === true ? { descriptionCleared: true } : {}),
    avatar,
    agentId: o.agentId,
    model: typeof o.model === 'string' && o.model.length > 0 ? o.model : null,
    effort: typeof o.effort === 'string' && o.effort.length > 0 ? o.effort : null,
    grants,
    ...(grantHolds.length > 0 ? { grantHolds } : {}),
    limits,
    ...(Object.keys(channels).length > 0 ? { channels } : {}),
    ...(webhooks.length > 0 ? { webhooks } : {}),
    paused: syncMode === 'replica' && rawRelocatedTo ? false : o.paused === true,
    mainSessionId: resolvedDefault?.sessionId ?? mainSessionId,
    ...(defaultChatId ? { defaultChatId } : {}),
    chats,
    ...(isBotGrantLevel(o.chatLevel) ? { chatLevel: upgradeBotGrantLevel(o.chatLevel) } : {}),
    // Kept only once a switch is off, so a Bot with every one on stores none.
    ...(Object.values(notify).includes(false) ? { notify } : {}),
    // Kept only once it differs from a new Bot's, so a Bot saved before it loads unchanged.
    ...(isDefaultBotCollab(collab) ? {} : { collab }),
    // Kept only when explicitly turned on so new and legacy Bots default to `bot_private`.
    ...(o.showWorkInProjects === true ? { showWorkInProjects: true } : {}),
    // Kept only when non-default (`replica`), so absent defaults to `single_host`.
    ...(syncMode === 'replica' ? { syncMode } : {}),
    ...(homeClaimedAt !== undefined ? { homeClaimedAt } : {}),
    ...(relocatedTo ? { relocatedTo } : {}),
    ...(roleChangedAt !== undefined ? { roleChangedAt } : {}),
    ...(o.unread === true ? { unread: true } : {}),
    ...(createdBy ? { createdBy } : {}),
    ...(lastWorkAt !== undefined ? { lastWorkAt } : {}),
    ...(idleDismissedAt !== undefined ? { idleDismissedAt } : {}),
    createdAt,
    updatedAt,
  })
}

const chatEntries = (bot: Bot): BotListEntry<BotChat>[] =>
  botChats(bot).map((chat) => ({ id: chat.id, at: chat.updatedAt, value: chat }))

/**
 * What bot.json holds with the chats of the database put to its own. A chat both have is the
 * file's unless that is older: a version from before the database changes it only there.
 */
function withSavedChats(raw: unknown, saved: readonly BotChat[]): unknown {
  if (!isRecord(raw) || saved.length === 0) return raw
  const inFile = new Map<string, BotChat>()
  for (const item of Array.isArray(raw.chats) ? raw.chats : []) {
    const chat = parseBotChat(item)
    if (chat && !inFile.has(chat.id)) inFile.set(chat.id, chat)
  }
  const chats = saved.map((chat) => {
    const other = inFile.get(chat.id)
    inFile.delete(chat.id)
    return other && other.updatedAt >= chat.updatedAt ? other : chat
  })
  return { ...raw, chats: [...chats, ...inFile.values()] }
}

const LEGACY_BOT_KEYS = [
  'authorizedHosts',
  'unassignedTargetPolicy',
  'legacyExpandAllPending',
  'targetMode',
  'targets',
  'scope',
  'ownerPermissionMode',
] as const

/**
 * A Bot as written to bot.json, without the fields grants replaced, its main chat in step. Of its
 * chats it has the default one, the `recent` newest and those `unsaved` in the database.
 */
function storedBot(
  bot: Bot,
  recent: number,
  unsaved: ReadonlySet<string>,
): Bot & { limitsVersion: number; grantsVersion: number } {
  const copy = movedBot(bot) as Bot & {
    limitsVersion: number
    grantsVersion: number
  } & Partial<Record<(typeof LEGACY_BOT_KEYS)[number], unknown>>
  for (const key of LEGACY_BOT_KEYS) delete copy[key]
  const chats = botChats(bot)
  const def = botDefaultChat({ ...bot, chats })
  const newest = new Set(botPageOf(chats, botChatCursor, null, recent).items)
  copy.chats = chats.filter(
    (chat) => chat.id === def?.id || newest.has(chat) || unsaved.has(chat.id),
  )
  copy.mainSessionId = def?.sessionId ?? null
  if (def && def.sessionId !== null) copy.defaultChatId = def.id
  else if (bot.defaultChatId) copy.defaultChatId = bot.defaultChatId
  else delete copy.defaultChatId
  return copy
}

function parseErrorCause(raw: unknown): Pick<BotRequest, 'errorCause'> {
  if (typeof raw !== 'object' || raw === null) return {}
  const { cause, error } = raw as Record<string, unknown>
  if (!isRequestCause(cause)) return {}
  return typeof error === 'string' ? { errorCause: { cause, error } } : {}
}

function parseRequest(raw: unknown): BotRequest | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (
    typeof o.id !== 'string' ||
    typeof o.botId !== 'string' ||
    !BOT_ID_RE.test(o.botId) ||
    typeof o.title !== 'string' ||
    typeof o.prompt !== 'string' ||
    typeof o.projectPath !== 'string' ||
    typeof o.projectName !== 'string' ||
    !isAgentId(o.agentId) ||
    typeof o.status !== 'string'
  ) {
    return null
  }
  let source: BotRequest['source'] =
    typeof o.source === 'object' && o.source !== null && !Array.isArray(o.source)
      ? (o.source as BotRequest['source'])
      : { kind: 'main' as const }
  if (
    'reportPolicy' in source &&
    source.reportPolicy !== undefined &&
    !isRoutineReportPolicy(source.reportPolicy)
  ) {
    const rest = { ...source }
    delete rest.reportPolicy
    source = rest
  }
  const platform =
    o.targetPlatform === 'darwin' || o.targetPlatform === 'win32' || o.targetPlatform === 'linux'
      ? o.targetPlatform
      : 'darwin'
  const scope = isPermissionScope(o.scope) ? o.scope : { level: 'edit' as const, web: true }
  const delivery = parseBotDelivery(o.delivery)
  const ignoredRemoteSessionIds = normalizeIgnoredRemoteSessionIds(o.ignoredRemoteSessionIds)
  return {
    id: o.id,
    botId: o.botId,
    title: o.title,
    prompt: o.prompt,
    source,
    targetHostId: typeof o.targetHostId === 'string' ? o.targetHostId : null,
    targetHostName: typeof o.targetHostName === 'string' ? o.targetHostName : 'This computer',
    targetPlatform: platform,
    projectPath: o.projectPath,
    projectName: o.projectName,
    ...(o.extraFolder === true ? { extraFolder: true } : {}),
    ...(isBotFolderAccess(o.folderAccess) ? { folderAccess: o.folderAccess } : {}),
    ...(Array.isArray(o.authorizedRoots) &&
    o.authorizedRoots.length > 0 &&
    o.authorizedRoots.length <= BOT_MAX_AUTHORIZED_ROOTS &&
    o.authorizedRoots.every((item) => typeof item === 'string' && item.trim() !== '')
      ? { authorizedRoots: o.authorizedRoots.map((item) => item.trim()) }
      : {}),
    ...(o.workspace === true ? { workspace: true as const } : {}),
    ...(typeof o.parentRequestId === 'string' && o.parentRequestId.length > 0
      ? { parentRequestId: o.parentRequestId }
      : {}),
    ...(o.handedOff === true ? { handedOff: true as const } : {}),
    ...(o.fromChannel === true ? { fromChannel: true as const } : {}),
    ...(o.askedByOthers === true ? { askedByOthers: true as const } : {}),
    ...(Array.isArray(o.handoffChain) && o.handoffChain.length > 0
      ? { handoffChain: parseChain(o.handoffChain, null, o.botId) }
      : {}),
    ...(o.handoffOrigin === 'routine' || o.handoffOrigin === 'outside'
      ? { handoffOrigin: o.handoffOrigin }
      : {}),
    agentId: o.agentId,
    model: typeof o.model === 'string' ? o.model : null,
    ...(typeof o.effort === 'string' && o.effort.length > 0 ? { effort: o.effort } : {}),
    scope,
    ...(isWorkflowPermissionMode(o.permissionMode) ? { permissionMode: o.permissionMode } : {}),
    ...(isBotGrantLevel(o.level) ? { level: o.level } : {}),
    ...(o.once === true ? { once: true as const } : {}),
    ...(typeof o.requestedMode === 'string' && o.requestedMode.length > 0
      ? { requestedMode: o.requestedMode }
      : {}),
    ...(typeof o.serviceTier === 'string' && o.serviceTier.length > 0
      ? { serviceTier: o.serviceTier }
      : {}),
    ...(typeof o.role === 'string' && o.role.length > 0 ? { role: o.role } : {}),
    ...(isBotWorkVisibility(o.visibility) ? { visibility: o.visibility } : {}),
    worktree: o.worktree === true && o.inPlace !== true,
    ...(Array.isArray(o.repositories) &&
    o.repositories.length > 0 &&
    o.repositories.every((item) => typeof item === 'string' && item.trim() !== '')
      ? { repositories: o.repositories.map((item) => item.trim()) }
      : {}),
    ...(typeof o.baseBranch === 'string' && isValidBaseRef(o.baseBranch.trim())
      ? { baseBranch: o.baseBranch.trim() }
      : {}),
    ...(typeof o.worktreeBase === 'string' && normalizeWorktreeBaseBranch(o.worktreeBase) !== null
      ? { worktreeBase: normalizeWorktreeBaseBranch(o.worktreeBase) }
      : {}),
    ...(isTime(o.remoteResumedAt) ? { remoteResumedAt: o.remoteResumedAt } : {}),
    branch: typeof o.branch === 'string' ? o.branch : null,
    sessionId: typeof o.sessionId === 'string' ? o.sessionId : null,
    ...(ignoredRemoteSessionIds ? { ignoredRemoteSessionIds } : {}),
    status: o.status as BotRequest['status'],
    summary: typeof o.summary === 'string' ? o.summary : null,
    error: typeof o.error === 'string' ? o.error : null,
    ...parseErrorCause(o.errorCause),
    ...(typeof o.failureSeen === 'boolean' ? { failureSeen: o.failureSeen } : {}),
    dedupKey: typeof o.dedupKey === 'string' ? o.dedupKey : null,
    createdAt: typeof o.createdAt === 'number' ? o.createdAt : 0,
    updatedAt: typeof o.updatedAt === 'number' ? o.updatedAt : 0,
    startedAt: typeof o.startedAt === 'number' ? o.startedAt : null,
    endedAt: typeof o.endedAt === 'number' ? o.endedAt : null,
    ...(typeof o.workedMs === 'number' && Number.isFinite(o.workedMs) && o.workedMs > 0
      ? { workedMs: o.workedMs }
      : {}),
    ...(isTime(o.waitingSince) ? { waitingSince: o.waitingSince } : {}),
    ...(isTime(o.waitingUserSince) ? { waitingUserSince: o.waitingUserSince } : {}),
    ...(isTime(o.askedAt) ? { askedAt: o.askedAt } : {}),
    ...(isTime(o.releasedAt) ? { releasedAt: o.releasedAt } : {}),
    ...(isTime(o.cutAt) ? { cutAt: o.cutAt } : {}),
    ...(isTime(o.reconnectedAt) ? { reconnectedAt: o.reconnectedAt } : {}),
    ...(typeof o.interruptions === 'number' &&
    Number.isInteger(o.interruptions) &&
    o.interruptions > 0
      ? { interruptions: o.interruptions }
      : {}),
    archivedAt: typeof o.archivedAt === 'number' ? o.archivedAt : null,
    ...(typeof o.taskId === 'string' && o.taskId.length > 0 ? { taskId: o.taskId } : {}),
    ...(typeof o.attempt === 'number' && Number.isInteger(o.attempt) && o.attempt > 1
      ? { attempt: o.attempt }
      : {}),
    ...(typeof o.supersededBy === 'string' && o.supersededBy.length > 0
      ? { supersededBy: o.supersededBy }
      : {}),
    ...(typeof o.waitsFor === 'string' && o.waitsFor.length > 0 ? { waitsFor: o.waitsFor } : {}),
    ...(o.waitsForWriter === true && typeof o.waitsFor === 'string' && o.waitsFor.length > 0
      ? { waitsForWriter: true as const }
      : {}),
    ...(isTime(o.queuedSince) ? { queuedSince: o.queuedSince } : {}),
    ...(typeof o.queueAt === 'number' && Number.isFinite(o.queueAt) ? { queueAt: o.queueAt } : {}),
    ...(o.inPlace === true ? { inPlace: true as const } : {}),
    ...(o.currentBranch === true ? { currentBranch: true as const } : {}),
    ...(typeof o.cardSessionId === 'string' ? { cardSessionId: o.cardSessionId } : {}),
    ...(delivery ? { delivery } : {}),
  }
}

/** A Bot as it goes to another computer, marked so that its limits and only its real holds stay. */
export function movedBot(bot: Bot): Bot & { limitsVersion: number; grantsVersion: number } {
  return { ...bot, limitsVersion: BOT_LIMITS_VERSION, grantsVersion: BOT_GRANTS_VERSION }
}

/** A stored Bot definition read from untrusted input, or null when it is not one. */
export function parseMovedBot(raw: unknown): Bot | null {
  return parseBotJson(raw)
}

/** A stored work request read from untrusted input, or null when it is not one. */
export function parseMovedRequest(raw: unknown): BotRequest | null {
  return parseRequest(raw)
}

/** Whether a path from another computer stays inside the folder it is written to. */
export function isSafeMovePath(relPath: string): boolean {
  if (relPath.length === 0 || relPath.length > 1024) return false
  if (relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')) return false
  return relPath
    .split('/')
    .every((part) => part.length > 0 && part !== '.' && part !== '..' && !/^[a-z]:$/i.test(part))
}

/**
 * Reads every regular file under `root` for a move or an export, skipping links; refuses once the
 * files pass `budget.left` bytes, which it lowers, naming `limit` as the most they may take.
 */
export async function collectMoveFiles(
  root: string,
  budget: { left: number },
  limit = BOT_MOVE_MAX_BYTES,
): Promise<BotMoveFile[]> {
  const files: BotMoveFile[] = []
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full, rel)
      else if (entry.isFile()) {
        const bytes = await readFile(full)
        budget.left -= bytes.byteLength
        if (budget.left < 0) {
          throw new Error(`The Bot's files are larger than ${Math.round(limit / 1024 / 1024)} MB.`)
        }
        files.push({ path: rel, data: bytes.toString('base64') })
      }
    }
  }
  await walk(root, '')
  return files
}

/** Writes files another computer sent under `root`, refusing any path that leaves it. */
export async function writeMoveFiles(root: string, files: readonly BotMoveFile[]): Promise<void> {
  for (const file of files) {
    if (!isSafeMovePath(file.path)) throw invalidParams(`Unsafe path in moved files: ${file.path}`)
  }
  await mkdir(root, { recursive: true })
  for (const file of files) {
    const target = path.join(root, ...file.path.split('/'))
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, Buffer.from(file.data, 'base64'))
  }
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function parseChildHandoffOutcome(raw: unknown): BotChildHandoffOutcome | null {
  if (!isRecord(raw)) return null
  if (
    typeof raw.id !== 'string' ||
    raw.id.length === 0 ||
    typeof raw.botId !== 'string' ||
    !BOT_ID_RE.test(raw.botId) ||
    typeof raw.title !== 'string' ||
    (raw.status !== 'completed' && raw.status !== 'failed')
  ) {
    return null
  }
  const summary =
    typeof raw.summary === 'string' && raw.summary.length > 0
      ? cutText(raw.summary, BOT_HANDOFF_RESULT_CHARS)
      : null
  return {
    id: raw.id,
    botId: raw.botId,
    title: cutText(raw.title, BOT_HANDOFF_TITLE_CHARS),
    status: raw.status,
    summary,
  }
}

function parseChildHandoffOutcomes(raw: unknown): BotChildHandoffOutcome[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: BotChildHandoffOutcome[] = []
  for (const item of raw) {
    const parsed = parseChildHandoffOutcome(item)
    if (!parsed || seen.has(parsed.id)) continue
    seen.add(parsed.id)
    out.push(parsed)
  }
  return out
}

function parseHandoff(raw: unknown): BotHandoffRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (
    typeof o.id !== 'string' ||
    o.id.length === 0 ||
    typeof o.botId !== 'string' ||
    !BOT_ID_RE.test(o.botId) ||
    typeof o.sourceSessionId !== 'string' ||
    o.sourceSessionId.length === 0 ||
    typeof o.entryId !== 'string' ||
    o.entryId.length === 0 ||
    (o.phase !== 'awaiting_main' &&
      o.phase !== 'waiting_requests' &&
      o.phase !== 'awaiting_summary')
  ) {
    return null
  }
  const seen = new Set<string>()
  const requestIds: string[] = []
  if (Array.isArray(o.requestIds)) {
    for (const item of o.requestIds) {
      if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
        seen.add(item)
        requestIds.push(item)
      }
    }
  }
  const childHandoffs = parseChildHandoffOutcomes(o.childHandoffs)
  const createdAt =
    typeof o.createdAt === 'number' && Number.isFinite(o.createdAt) ? o.createdAt : 0
  const updatedAt =
    typeof o.updatedAt === 'number' && Number.isFinite(o.updatedAt) ? o.updatedAt : createdAt
  const prompt = typeof o.prompt === 'string' ? o.prompt : ''
  const fromBotId =
    typeof o.fromBotId === 'string' && BOT_ID_RE.test(o.fromBotId) ? o.fromBotId : null
  return {
    id: o.id,
    botId: o.botId,
    sourceSessionId: o.sourceSessionId,
    ...(typeof o.sourceRequestId === 'string' && o.sourceRequestId.length > 0
      ? { sourceRequestId: o.sourceRequestId }
      : {}),
    ...(typeof o.parentHandoffId === 'string' && o.parentHandoffId.length > 0
      ? { parentHandoffId: o.parentHandoffId }
      : {}),
    entryId: o.entryId,
    prompt,
    phase: o.phase,
    requestIds,
    ...(childHandoffs.length > 0 ? { childHandoffs } : {}),
    // A hand-off saved before levels existed stays read-only rather than reaching the grant.
    callerLevel: isBotGrantLevel(o.callerLevel) ? o.callerLevel : 'read',
    fromBotId,
    title: botHandoffTitle(typeof o.title === 'string' ? o.title : null, prompt),
    chain: parseChain(o.chain, fromBotId, o.botId),
    origin: o.origin === 'routine' || o.origin === 'outside' ? o.origin : 'owner',
    ...(typeof o.requestId === 'string' && o.requestId.length > 0
      ? { requestId: o.requestId }
      : {}),
    createdAt,
    updatedAt,
  }
}

/**
 * A hand-off's chain as stored, ending with the Bot it went to; one saved before chains were kept
 * holds the Bot that handed it, when known, and the Bot it went to.
 */
function parseChain(raw: unknown, fromBotId: string | null, botId: string): string[] {
  const chain: string[] = []
  if (Array.isArray(raw)) {
    for (const id of raw) {
      if (typeof id === 'string' && BOT_ID_RE.test(id) && !chain.includes(id)) chain.push(id)
    }
  }
  if (chain.length === 0 && fromBotId) chain.push(fromBotId)
  const at = chain.indexOf(botId)
  if (at >= 0) chain.splice(at, 1)
  chain.push(botId)
  return chain
}

function parseHandoffView(raw: unknown): BotHandoffView | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (
    typeof o.id !== 'string' ||
    o.id.length === 0 ||
    typeof o.toBotId !== 'string' ||
    !BOT_ID_RE.test(o.toBotId) ||
    typeof o.fromSessionId !== 'string' ||
    typeof o.title !== 'string' ||
    (o.status !== 'running' && o.status !== 'completed' && o.status !== 'failed') ||
    typeof o.createdAt !== 'number' ||
    !Number.isFinite(o.createdAt)
  ) {
    return null
  }
  const fromBotId =
    typeof o.fromBotId === 'string' && BOT_ID_RE.test(o.fromBotId) ? o.fromBotId : null
  return {
    id: o.id,
    fromBotId,
    toBotId: o.toBotId,
    fromSessionId: o.fromSessionId,
    title: cutText(o.title, BOT_HANDOFF_TITLE_CHARS),
    chain: parseChain(o.chain, fromBotId, o.toBotId),
    // A hand-off kept only once it ended never stays running.
    status: o.status === 'running' ? 'failed' : o.status,
    createdAt: o.createdAt,
    endedAt: typeof o.endedAt === 'number' && Number.isFinite(o.endedAt) ? o.endedAt : null,
  }
}

/** 工作区总字节内存缓存项。 */
interface WorkspaceBytesCacheEntry {
  rootReal: string
  fingerprint: string
  totalBytes: number
  updatedAt: number
  truncated: boolean
}

/** 进行中的工作区体积扫描去重记录。 */
interface WorkspaceBytesInFlightEntry {
  rootReal: string
  fingerprint: string
  generation: number
  promise: Promise<number>
}

/** File-backed storage for Bot configs, ROLE.md files, avatars, and dispatch ledger. */
export class BotStorage {
  readonly botsRoot: string
  readonly requestsFile: string
  readonly handoffsFile: string
  readonly runtimeFile: string
  private readonly workspaceBytesCacheTtlMs: number
  private readonly workspaceScanOptions?: WorkspaceBytesScanOptions
  private readonly now: () => number
  private readonly workspaceBytesCache = new Map<string, WorkspaceBytesCacheEntry>()
  private readonly workspaceBytesInFlight = new Map<string, WorkspaceBytesInFlightEntry>()
  private readonly workspaceBytesGeneration = new Map<string, number>()
  readonly records: BotRecords
  readonly requests: RequestStore
  /** What did not read of the requests and of the hand-offs. */
  readonly unreadable: readonly [UnreadableEntries, UnreadableEntries]
  private handoffsStuck = false

  constructor(
    userDataPath: string,
    private readonly log: LogFn,
    options?: BotStorageOptions,
  ) {
    this.botsRoot = path.join(userDataPath, 'bots')
    this.requestsFile = path.join(userDataPath, 'state', 'bots-requests.json')
    this.handoffsFile = path.join(userDataPath, 'state', 'bots-handoffs.json')
    this.runtimeFile = path.join(userDataPath, 'state', 'bots-runtime.json')
    this.workspaceBytesCacheTtlMs = Math.max(
      0,
      options?.workspaceBytesCacheTtlMs ?? WORKSPACE_BYTES_CACHE_TTL_MS,
    )
    this.workspaceScanOptions = options?.workspaceScanOptions
    this.now = options?.now ?? (() => Date.now())
    this.records = new BotRecords(
      options?.records ?? localBotRecords(userDataPath, log),
      log,
      parseRequest,
      this.now,
    )
    const requests = new UnreadableEntries(this.requestsFile, 'botRequests', log, this.now)
    const handoffs = new UnreadableEntries(this.handoffsFile, 'botHandoffs', log, this.now)
    this.unreadable = [requests, handoffs]
    this.requests = new RequestStore(this.requestsFile, this.records, log, requests, parseRequest)
  }

  /** 失效指定 Bot 的工作区体积缓存并单调递增代际，防止在途旧扫描结果回写污染缓存。 */
  invalidateWorkspaceBytesCache(botId: string): void {
    this.workspaceBytesCache.delete(botId)
    this.workspaceBytesInFlight.delete(botId)
    this.workspaceBytesGeneration.set(botId, (this.workspaceBytesGeneration.get(botId) ?? 0) + 1)
  }

  /** 读取工作区总字节数：命中未过期缓存直接返回，否则合并并发扫描并在安全预算内刷新缓存。 */
  private async readWorkspaceBytes(botId: string, rootReal: string): Promise<number> {
    const now = this.now()
    const fingerprint = await workspaceTopLevelFingerprint(rootReal)
    const cached = this.workspaceBytesCache.get(botId)
    if (
      cached &&
      cached.rootReal === rootReal &&
      cached.fingerprint === fingerprint &&
      now - cached.updatedAt < this.workspaceBytesCacheTtlMs
    ) {
      return cached.totalBytes
    }

    const existing = this.workspaceBytesInFlight.get(botId)
    if (existing && existing.rootReal === rootReal && existing.fingerprint === fingerprint) {
      return existing.promise
    }

    const generation = this.workspaceBytesGeneration.get(botId) ?? 0
    const promise = scanWorkspaceBytes(rootReal, {
      ...this.workspaceScanOptions,
      now: this.workspaceScanOptions?.now ?? this.now,
    })
      .then((result) => {
        if ((this.workspaceBytesGeneration.get(botId) ?? 0) === generation) {
          this.workspaceBytesCache.set(botId, {
            rootReal,
            fingerprint,
            totalBytes: result.totalBytes,
            updatedAt: this.now(),
            truncated: result.truncated,
          })
        }
        return result.totalBytes
      })
      .finally(() => {
        const active = this.workspaceBytesInFlight.get(botId)
        if (active?.promise === promise) {
          this.workspaceBytesInFlight.delete(botId)
        }
      })

    this.workspaceBytesInFlight.set(botId, { rootReal, fingerprint, generation, promise })
    return promise
  }

  /** Directory holding a single Bot's files. */
  botDir(botId: string): string {
    if (!BOT_ID_RE.test(botId)) throw new Error(`Invalid botId: ${botId}`)
    return path.join(this.botsRoot, botId)
  }

  /** Bot 角色文档 ROLE.md 的磁盘绝对路径。 */
  roleFilePath(botId: string): string {
    return path.join(this.botDir(botId), 'ROLE.md')
  }

  /** 读取 ROLE.md 的磁盘 stat 元数据指纹；文件不存在时返回 exists=false。 */
  async statRole(botId: string): Promise<BotRoleStat> {
    try {
      const info = await stat(this.roleFilePath(botId), { bigint: true })
      return {
        exists: true,
        mtimeMs: Number(info.mtimeNs) / 1_000_000,
        mtimeNs: info.mtimeNs,
        ctimeNs: info.ctimeNs,
        size: info.size,
        ino: info.ino,
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...MISSING_ROLE_STAT }
      throw error
    }
  }

  /** 从磁盘读取 ROLE.md 最新内容、stat 指纹与 SHA-256 哈希快照。 */
  async readRole(botId: string): Promise<BotRoleSnapshot> {
    // 先 stat 再 readFile：即便期间发生并发修改，旧 stat 也只会触发下次重读，绝不会漏检新内容。
    const fileStat = await this.statRole(botId)
    const checkedAt = Date.now()
    if (!fileStat.exists) {
      return {
        ...MISSING_ROLE_STAT,
        markdown: '',
        hash: hashRoleMarkdown(''),
        checkedAt,
      }
    }
    const rawText = await readText(this.roleFilePath(botId))
    if (rawText === null) {
      return {
        ...MISSING_ROLE_STAT,
        markdown: '',
        hash: hashRoleMarkdown(''),
        checkedAt,
      }
    }
    return {
      ...fileStat,
      markdown: rawText.slice(0, BOT_ROLE_CHARS),
      hash: hashRoleMarkdown(rawText),
      checkedAt,
    }
  }

  /** Physically isolated empty workspace directory for the Bot's main conversation. */
  workspaceDir(botId: string): string {
    return path.join(this.botDir(botId), 'workspace')
  }

  /** Ensures the Bot's isolated workspace exists, with a folder for each part of its space. */
  async ensureWorkspace(botId: string): Promise<string> {
    const dir = this.workspaceDir(botId)
    await mkdir(dir, { recursive: true })
    await Promise.all(
      Object.values(BOT_SPACE_FOLDERS).map((folder) =>
        mkdir(path.join(dir, folder), { recursive: true }).catch(() => {}),
      ),
    )
    return dir
  }

  /** Where a Bot saves the files it hands back with a job: a folder of its notes for that job. */
  handoffFilesDir(botId: string, handoffId: string): string {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(handoffId)) throw new Error(`Invalid hand-off: ${handoffId}`)
    return path.join(this.workspaceDir(botId), BOT_SPACE_FOLDERS.notes, 'handoffs', handoffId)
  }

  /**
   * The files a Bot saved for a job it was handed, at the top of that job's folder: plain files
   * only, never a link, at most `max`, by name.
   */
  async listHandoffFiles(
    botId: string,
    handoffId: string,
    platform: Platform,
    max: number,
  ): Promise<{ name: string; path: string; bytes: number; absolute: string }[]> {
    const dir = this.handoffFilesDir(botId, handoffId)
    let rootReal: string
    let dirReal: string
    try {
      rootReal = await realpath(this.workspaceDir(botId))
      dirReal = await realpath(dir)
    } catch {
      return []
    }
    // A folder replaced by a link out of the space hands nothing back.
    if (!isInside(dirReal, rootReal, platform)) return []
    let names: string[]
    try {
      names = (await readdir(dirReal)).filter((name) => !name.startsWith('.')).sort()
    } catch {
      return []
    }
    const rel = `${BOT_SPACE_FOLDERS.notes}/handoffs/${handoffId}`
    const files: { name: string; path: string; bytes: number; absolute: string }[] = []
    for (const name of names) {
      if (files.length >= max) break
      const absolute = path.join(dirReal, name)
      const info = await lstat(absolute).catch(() => null)
      if (!info?.isFile()) continue
      files.push({ name, path: `${rel}/${name}`, bytes: info.size, absolute })
    }
    return files
  }

  /** The three parts of a Bot's space, each with its top-level entries. */
  async listSpace(botId: string, platform: Platform): Promise<BotSpaceList> {
    const rootReal = await realpath(await this.ensureWorkspace(botId))
    const part = async (folder: string): Promise<BotWorkspaceEntry[]> => {
      const target = path.join(rootReal, folder)
      let real: string
      try {
        real = await realpath(target)
      } catch {
        return []
      }
      // A part replaced by a link out of the space lists nothing.
      if (!withinWorkspaceRoot(real, rootReal, platform)) return []
      return listWorkspaceDir(real, folder, rootReal, platform)
    }
    const folders = new Set(Object.values(BOT_SPACE_FOLDERS))
    const [root, notes, inbox, temp, totalBytes] = await Promise.all([
      listWorkspaceDir(rootReal, '', rootReal, platform),
      part(BOT_SPACE_FOLDERS.notes),
      part(BOT_SPACE_FOLDERS.inbox),
      part(BOT_SPACE_FOLDERS.temp),
      this.readWorkspaceBytes(botId, rootReal),
    ])
    const loose = root.filter((entry) => !folders.has(entry.name) && !entry.name.startsWith('.'))
    return {
      botId,
      displayPath: rootReal,
      totalBytes,
      notes: [...notes, ...loose].sort(compareWorkspaceEntries),
      inbox,
      temp,
    }
  }

  /**
   * Saves a file the user handed the Bot into its inbox, under a name of its own when one is
   * taken; the same name with the same size is the same file and is not saved twice.
   */
  async addToSpace(
    botId: string,
    name: string,
    bytes: Uint8Array,
    platform: Platform,
    mimeType?: string | null,
  ): Promise<BotWorkspaceEntry> {
    const clean = resolveSpaceFileName(name, bytes, mimeType)
    if (bytes.byteLength > BOT_SPACE_ADD_MAX_BYTES) {
      throw invalidParams('File is too large for the Bot space')
    }
    const rootReal = await realpath(await this.ensureWorkspace(botId))
    const inboxReal = await realpath(path.join(rootReal, BOT_SPACE_FOLDERS.inbox))
    if (!withinWorkspaceRoot(inboxReal, rootReal, platform)) {
      throw invalidParams('Path escapes Bot workspace via symlink')
    }
    const ext = path.extname(clean)
    const stem = clean.slice(0, clean.length - ext.length)
    for (let n = 1; n < 100; n++) {
      const candidate = n === 1 ? clean : `${stem} (${n})${ext}`
      const target = path.join(inboxReal, candidate)
      const existing = await lstat(target).catch(() => null)
      if (existing) {
        if (existing.isFile() && existing.size === bytes.byteLength) {
          return spaceEntry(candidate, existing.size, existing.mtimeMs)
        }
        continue
      }
      try {
        await writeFile(target, bytes, { flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw error
      }
      this.invalidateWorkspaceBytesCache(botId)
      return spaceEntry(candidate, bytes.byteLength, Date.now())
    }
    throw new Error('Too many files of the same name in the Bot space')
  }

  /**
   * 清理 Bot 临时目录（workspace/tmp）：
   * 1. 先按 `keepMs` 移除已过期顶层条目；
   * 2. 若剩余总字节数超过 `maxBytes`（默认 256 MiB），跳过热保护窗口内的条目并按有效 mtime 从旧到新 LRU 淘汰。
   * 返回本次实际移除的顶层条目数量。
   */
  async sweepTemp(
    botId: string,
    now: number,
    keepMs: number,
    platform: Platform,
    options?: SweepTempOptions,
  ): Promise<number> {
    const rootReal = await realpath(await this.ensureWorkspace(botId))
    const tempPath = path.join(rootReal, BOT_SPACE_FOLDERS.temp)
    const tempInfo = await lstat(tempPath).catch(() => null)
    // 绝不跟随被替换为符号链接的 tmp 目录，防止越界删除外部数据。
    if (!tempInfo || tempInfo.isSymbolicLink() || !tempInfo.isDirectory()) return 0
    const tempReal = await realpath(tempPath)
    if (!withinWorkspaceRoot(tempReal, rootReal, platform)) return 0

    const maxBytes =
      options?.maxBytes === undefined || Number.isNaN(options.maxBytes)
        ? DEFAULT_TEMP_MAX_BYTES
        : Math.max(0, options.maxBytes)
    const hotProtectMs =
      options?.hotProtectMs === undefined || !Number.isFinite(options.hotProtectMs)
        ? DEFAULT_TEMP_HOT_PROTECT_MS
        : Math.max(0, options.hotProtectMs)

    const items = await readdir(tempReal, { withFileTypes: true }).catch(() => [])
    let removed = 0
    let totalBytes = 0
    const remaining: TempEntryStats[] = []

    // 阶段 1：保留原有按 keepMs 清理过期条目的行为，并统计剩余条目的体积与有效活跃时间。
    for (const item of items) {
      const fullPath = path.join(tempReal, item.name)
      const info = await lstat(fullPath).catch(() => null)
      if (!info) continue
      const isSymbolicLink = info.isSymbolicLink()
      if (now - info.mtimeMs >= keepMs) {
        const outcome = await removeTempEntry(fullPath, isSymbolicLink)
        if (outcome === 'removed') removed++
        continue
      }

      let bytes = 0
      let effectiveMtimeMs = info.mtimeMs
      if (!isSymbolicLink) {
        if (info.isDirectory()) {
          const stats = await inspectTempDir(fullPath, info.mtimeMs)
          bytes = stats.bytes
          effectiveMtimeMs = stats.latestMtimeMs
        } else if (info.isFile()) {
          bytes = info.size
        }
      }
      totalBytes += bytes
      remaining.push({
        name: item.name,
        fullPath,
        isSymbolicLink,
        bytes,
        effectiveMtimeMs,
      })
    }

    // 阶段 2：剩余体积超配额时，仅对非热条目按有效活跃时间从旧到新执行 LRU 淘汰。
    if (totalBytes > maxBytes) {
      const candidates = remaining
        .filter((entry) => now - entry.effectiveMtimeMs >= hotProtectMs)
        .sort(
          (a, b) =>
            a.effectiveMtimeMs - b.effectiveMtimeMs ||
            (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
        )
      for (const entry of candidates) {
        if (totalBytes <= maxBytes) break
        const outcome = await removeTempEntry(entry.fullPath, entry.isSymbolicLink)
        if (outcome === 'removed') {
          removed++
          totalBytes -= entry.bytes
        } else if (outcome === 'missing') {
          totalBytes -= entry.bytes
        }
      }
    }

    if (removed > 0) this.invalidateWorkspaceBytesCache(botId)
    return removed
  }

  /**
   * Resolves a workspace-relative path to its real path: checked lexically first, then again after
   * `realpath`, so no link leads out of the workspace.
   */
  private async resolveExistingWorkspaceTarget(
    botId: string,
    relPath: string | undefined,
    platform: Platform,
  ): Promise<{ rootReal: string; targetReal: string; relPosix: string }> {
    const rootDir = await this.ensureWorkspace(botId)
    const rootReal = await realpath(rootDir)
    const segments = splitWorkspaceRelPath(relPath, platform)
    if (segments.length === 0) {
      return { rootReal, targetReal: rootReal, relPosix: '' }
    }
    const candidate = path.resolve(rootReal, ...segments)
    if (!withinWorkspaceRoot(candidate, rootReal, platform)) {
      throw invalidParams('Path escapes Bot workspace')
    }
    let targetReal: string
    try {
      targetReal = await realpath(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw notFound(`Workspace path not found: ${toPosixRelPath(segments)}`)
      }
      throw error
    }
    if (!withinWorkspaceRoot(targetReal, rootReal, platform)) {
      throw invalidParams('Path escapes Bot workspace via symlink')
    }
    return { rootReal, targetReal, relPosix: toPosixRelPath(segments) }
  }

  /** Lists one folder of the Bot's workspace, with the size of the whole workspace. */
  async listWorkspace(
    botId: string,
    relPath: string | undefined,
    platform: Platform,
  ): Promise<BotWorkspaceList> {
    const { rootReal, targetReal, relPosix } = await this.resolveExistingWorkspaceTarget(
      botId,
      relPath,
      platform,
    )
    const targetStat = await stat(targetReal)
    if (!targetStat.isDirectory()) {
      throw invalidParams('Workspace path is not a directory')
    }
    const [entries, totalBytes] = await Promise.all([
      listWorkspaceDir(targetReal, relPosix, rootReal, platform),
      this.readWorkspaceBytes(botId, rootReal),
    ])
    return {
      botId,
      displayPath: rootReal,
      currentPath: relPosix,
      totalBytes,
      entries,
    }
  }

  /**
   * Reads one file of the workspace for preview: returns a media/document grant (or descriptor for
   * a paired device) when recognized, reports binary files, or decodes up to 512 KB of UTF-8 text.
   */
  async readWorkspaceFile(
    botId: string,
    relPath: string,
    platform: Platform,
    options?: ReadWorkspaceFileOptions,
  ): Promise<BotWorkspaceFileContent | DeviceBotWorkspaceFileContent> {
    const { rootReal, targetReal, relPosix } = await this.resolveExistingWorkspaceTarget(
      botId,
      relPath,
      platform,
    )
    if (!relPosix) throw invalidParams('path must refer to a file')
    const info = await stat(targetReal)
    if (!info.isFile()) throw invalidParams('Workspace path is not a file')

    if (options?.forDevice && options.describeMedia) {
      const mediaFile = await options.describeMedia(targetReal, info)
      if (mediaFile) {
        return {
          path: relPosix,
          content: '',
          truncated: false,
          size: info.size,
          binary: true,
          workspacePath: rootReal,
          mediaFile,
        }
      }
    } else if (!options?.forDevice && options?.media) {
      const media = await options.media(targetReal, info)
      if (media) {
        return {
          path: relPosix,
          content: '',
          truncated: false,
          size: info.size,
          binary: true,
          workspacePath: rootReal,
          media,
        }
      }
    }

    const ext = path.extname(targetReal).toLowerCase()
    if (BINARY_EXTENSIONS.has(ext)) {
      return {
        path: relPosix,
        content: '',
        truncated: false,
        size: info.size,
        binary: true,
        workspacePath: rootReal,
      }
    }

    const handle = await open(targetReal, 'r')
    try {
      const readLimit = BOT_WORKSPACE_READ_MAX_BYTES + 1
      const buffer = Buffer.allocUnsafe(Math.min(info.size, readLimit))
      let totalRead = 0
      while (totalRead < buffer.length) {
        const { bytesRead } = await handle.read(
          buffer,
          totalRead,
          buffer.length - totalRead,
          totalRead,
        )
        if (bytesRead === 0) break
        totalRead += bytesRead
      }
      const sample = buffer.subarray(0, totalRead)
      const probeLen = Math.min(sample.length, WORKSPACE_BINARY_PROBE_BYTES)
      for (let i = 0; i < probeLen; i++) {
        if (sample[i] === 0) {
          return {
            path: relPosix,
            content: '',
            truncated: false,
            size: info.size,
            binary: true,
            workspacePath: rootReal,
          }
        }
      }
      const truncated =
        totalRead > BOT_WORKSPACE_READ_MAX_BYTES || info.size > BOT_WORKSPACE_READ_MAX_BYTES
      const slice = truncated ? sample.subarray(0, BOT_WORKSPACE_READ_MAX_BYTES) : sample
      const content = new TextDecoder('utf-8', { fatal: false }).decode(slice)
      return {
        path: relPosix,
        content,
        truncated,
        size: info.size,
        binary: false,
        workspacePath: rootReal,
      }
    } finally {
      await handle.close()
    }
  }

  /**
   * Deletes `relPath` in the workspace, a link itself rather than what it points to, or without
   * `relPath` empties `workspace/` while keeping the folder.
   */
  async cleanWorkspace(
    botId: string,
    relPath: string | undefined,
    platform: Platform,
  ): Promise<{ removed: number }> {
    const rootDir = await this.ensureWorkspace(botId)
    const rootReal = await realpath(rootDir)
    const segments = splitWorkspaceRelPath(relPath, platform)

    if (segments.length === 0) {
      const items = await readdir(rootReal, { withFileTypes: true })
      let removed = 0
      for (const item of items) {
        const full = path.join(rootReal, item.name)
        await rm(full, { recursive: !item.isSymbolicLink(), force: true })
        removed++
      }
      if (removed > 0) this.invalidateWorkspaceBytesCache(botId)
      return { removed }
    }

    const candidate = path.resolve(rootReal, ...segments)
    if (!isInside(candidate, rootReal, platform)) {
      throw invalidParams('Path escapes Bot workspace')
    }
    // A linked parent folder must not lead the delete out of the workspace.
    let parentReal: string
    try {
      parentReal = await realpath(path.dirname(candidate))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw notFound(`Workspace path not found: ${toPosixRelPath(segments)}`)
      }
      throw error
    }
    if (!withinWorkspaceRoot(parentReal, rootReal, platform)) {
      throw invalidParams('Path escapes Bot workspace via symlink')
    }
    const safeTarget = path.join(parentReal, path.basename(candidate))
    let linkInfo
    try {
      linkInfo = await lstat(safeTarget)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw notFound(`Workspace path not found: ${toPosixRelPath(segments)}`)
      }
      throw error
    }
    if (linkInfo.isSymbolicLink()) {
      await rm(safeTarget, { force: true })
      this.invalidateWorkspaceBytesCache(botId)
      return { removed: 1 }
    }
    const targetReal = await realpath(safeTarget)
    if (!isInside(targetReal, rootReal, platform)) {
      throw invalidParams('Path escapes Bot workspace via symlink')
    }
    await rm(targetReal, { recursive: true, force: true })
    this.invalidateWorkspaceBytesCache(botId)
    return { removed: 1 }
  }

  /** The checked absolute path `bots.workspaceReveal` opens, and whether it is a folder. */
  async resolveWorkspaceRevealTarget(
    botId: string,
    relPath: string | undefined,
    platform: Platform,
  ): Promise<{ absolutePath: string; isDirectory: boolean }> {
    const { targetReal } = await this.resolveExistingWorkspaceTarget(botId, relPath, platform)
    const info = await stat(targetReal)
    return { absolutePath: targetReal, isDirectory: info.isDirectory() }
  }

  /** Loads all persisted Bots and their ROLE.md files from disk. */
  async loadAllBots(): Promise<StoredBot[]> {
    let entries: string[]
    try {
      entries = await readdir(this.botsRoot)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const result: StoredBot[] = []
    const savedChats = await this.records.readLists('chat', parseBotChat)
    for (const entry of entries) {
      if (!BOT_ID_RE.test(entry)) continue
      const dir = path.join(this.botsRoot, entry)
      const jsonText = await readText(path.join(dir, 'bot.json'))
      if (!jsonText) continue
      try {
        const raw = withSavedChats(JSON.parse(jsonText), savedChats.get(entry) ?? [])
        const parsed = parseBotJson(raw)
        if (!parsed) {
          this.log('warn', `Skipping malformed bot config in ${entry}`)
          continue
        }
        const roleSnapshot = await this.readRole(entry)
        await this.records.saveList('chat', entry, chatEntries(parsed))
        result.push({
          bot: parsed,
          roleMarkdown: roleSnapshot.markdown,
          roleSnapshot,
          ...(Array.isArray((raw as { chats?: unknown }).chats)
            ? {}
            : { legacyTopics: true as const }),
          ...((raw as { limitsVersion?: unknown }).limitsVersion === BOT_LIMITS_VERSION
            ? {}
            : { legacyLimits: true as const }),
          ...(hasGrantsVersion(raw) ? {} : { legacyGrants: true as const }),
        })
      } catch (error) {
        this.log('warn', `Could not read bot ${entry}: ${(error as Error).message}`)
      }
    }
    return result.sort((a, b) => a.bot.createdAt - b.bot.createdAt)
  }

  /** 仅原子写入 bot.json 并确保隔离工作区存在，绝不重写或触碰 ROLE.md。 */
  async saveBotConfig(bot: Bot, recentChats = RECENT_CHATS): Promise<void> {
    const dir = this.botDir(bot.id)
    await mkdir(this.workspaceDir(bot.id), { recursive: true })
    // The database first, so a chat is never in neither.
    const unsaved = await this.records.saveList('chat', bot.id, chatEntries(bot))
    await writeFileAtomic(
      path.join(dir, 'bot.json'),
      `${JSON.stringify(storedBot(bot, recentChats, unsaved), null, 2)}\n`,
    )
  }

  /**
   * 原子写入 ROLE.md 并返回最新磁盘快照；当提供 expectedHash 时先校验磁盘真实内容哈希，
   * 若与预期不符则拒绝覆盖、记警告并抛出 BotRoleConflictError。
   */
  async saveRole(
    botId: string,
    roleMarkdown: string,
    options?: { expectedHash?: string },
  ): Promise<BotRoleSnapshot> {
    const dir = this.botDir(botId)
    await mkdir(dir, { recursive: true })
    const normalized = roleMarkdown.slice(0, BOT_ROLE_CHARS)
    if (options?.expectedHash !== undefined) {
      const disk = await this.readRole(botId)
      if (disk.hash !== options.expectedHash) {
        this.log(
          'warn',
          `Refused to overwrite externally modified ROLE.md for Bot ${botId} ` +
            `(expected=${options.expectedHash.slice(0, 12)}, disk=${disk.hash.slice(0, 12)})`,
        )
        throw new BotRoleConflictError(botId, options.expectedHash, disk)
      }
    }
    await writeFileAtomic(this.roleFilePath(botId), normalized)
    const fileStat = await this.statRole(botId)
    return {
      ...fileStat,
      markdown: normalized,
      hash: hashRoleMarkdown(normalized),
      checkedAt: Date.now(),
    }
  }

  /** Removes a Bot's directory on disk (session retention is handled by BotManager). */
  async deleteBotDir(botId: string): Promise<void> {
    this.invalidateWorkspaceBytesCache(botId)
    await rm(this.botDir(botId), { recursive: true, force: true })
    await this.records.removeBot(botId)
  }

  /** Saves an uploaded custom avatar after validating MIME type and <= 64 KB limit. */
  async saveAvatar(
    botId: string,
    mimeType: BotAvatarMimeType,
    dataBase64: string,
  ): Promise<string> {
    if (!(BOT_AVATAR_MIME_TYPES as readonly string[]).includes(mimeType)) {
      throw new Error('Unsupported avatar image format')
    }
    const clean = dataBase64.replace(/^data:[^;]+;base64,/, '')
    const bytes = Buffer.from(clean, 'base64')
    if (bytes.byteLength === 0 || bytes.byteLength > BOT_AVATAR_MAX_BYTES) {
      throw new Error(`Avatar image must be between 1 byte and ${BOT_AVATAR_MAX_BYTES} bytes`)
    }
    const dir = this.botDir(botId)
    await mkdir(dir, { recursive: true })
    const fileName = `avatar.${AVATAR_EXT[mimeType]}`
    const target = path.join(dir, fileName)
    await writeFile(target, bytes)
    // Remove stale avatar files left behind under other extensions.
    for (const ext of Object.values(AVATAR_EXT)) {
      const other = `avatar.${ext}`
      if (other !== fileName) {
        await rm(path.join(dir, other), { force: true }).catch(() => {})
      }
    }
    return fileName
  }

  /**
   * Copies 1–5 expression state assets from an installed avatar pack into the Bot folder so
   * removing the pack later or migrating the Bot never breaks its avatar.
   */
  async savePackAvatarFiles(
    botId: string,
    files: Partial<Record<AvatarPackState, { mime: AvatarPackImageMime; bytes: Uint8Array }>>,
    rigBundle?: {
      rig: AvatarRig
      assetFiles?: Record<string, { mime: AvatarPackImageMime; bytes: Uint8Array }>
    },
  ): Promise<{
    file: string
    stateFiles: Partial<Record<AvatarPackState, string>>
    rigFile?: string
    rigAssets?: string[]
  }> {
    if (!files.idle || files.idle.bytes.byteLength === 0) {
      throw new Error('Avatar pack character is missing an idle image')
    }
    const dir = this.botDir(botId)
    await mkdir(dir, { recursive: true })
    const written = new Set<string>()
    const stateFiles: Partial<Record<AvatarPackState, string>> = {}
    for (const st of AVATAR_PACK_STATES) {
      const entry = files[st]
      if (!entry) continue
      if (entry.bytes.byteLength === 0 || entry.bytes.byteLength > AVATAR_PACK_MAX_IMAGE_BYTES) {
        throw new Error(
          `Avatar state image ${st} exceeds the ${AVATAR_PACK_MAX_IMAGE_BYTES} byte limit`,
        )
      }
      const ext = PACK_AVATAR_EXT[entry.mime]
      if (!ext) throw new Error(`Unsupported avatar image format: ${entry.mime}`)
      const fileName = `avatar-${st}.${ext}`
      await writeFile(path.join(dir, fileName), entry.bytes)
      written.add(fileName)
      stateFiles[st] = fileName
    }
    let rigFile: string | undefined
    const rigAssets: string[] = []
    if (rigBundle?.rig) {
      const assetMap: Record<string, string> = {}
      let idx = 0
      for (const [rel, entry] of Object.entries(rigBundle.assetFiles ?? {})) {
        if (entry.bytes.byteLength === 0 || entry.bytes.byteLength > AVATAR_PACK_MAX_IMAGE_BYTES) {
          throw new Error(`Avatar rig sprite ${rel} exceeds the byte limit`)
        }
        const ext = PACK_AVATAR_EXT[entry.mime]
        if (!ext) throw new Error(`Unsupported avatar rig sprite format: ${entry.mime}`)
        const localName = `avatar-rig-${idx++}.${ext}`
        await writeFile(path.join(dir, localName), entry.bytes)
        written.add(localName)
        assetMap[rel] = localName
        rigAssets.push(localName)
      }
      const rewritten = rewriteAvatarRigAssets(rigBundle.rig, assetMap)
      const rigJson = Buffer.from(JSON.stringify(rewritten), 'utf8')
      if (rigJson.byteLength <= AVATAR_RIG_MAX_BYTES) {
        rigFile = 'avatar-rig.json'
        await writeFile(path.join(dir, rigFile), rigJson)
        written.add(rigFile)
      }
    }
    const existing = await readdir(dir).catch(() => [])
    for (const name of existing) {
      if ((name.startsWith('avatar.') || name.startsWith('avatar-')) && !written.has(name)) {
        await rm(path.join(dir, name), { force: true }).catch(() => {})
      }
    }
    return {
      file: stateFiles.idle!,
      stateFiles,
      ...(rigFile ? { rigFile } : {}),
      ...(rigAssets.length > 0 ? { rigAssets } : {}),
    }
  }

  /** Reads a local custom or copied pack avatar image as a data URL for renderer display. */
  async readAvatarDataUrl(botId: string, fileName: string): Promise<string | null> {
    if (!/^[a-z0-9._-]+$/i.test(fileName)) return null
    const ext = path.extname(fileName).toLowerCase()
    const mime = MIME_BY_EXT[ext]
    if (!mime) return null
    try {
      const bytes = await readFile(path.join(this.botDir(botId), fileName))
      if (bytes.byteLength === 0 || bytes.byteLength > AVATAR_PACK_MAX_IMAGE_BYTES) return null
      return `data:${mime};base64,${bytes.toString('base64')}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  /** The open and recent requests, as `requests.load` gives them with where older ones go on. */
  async loadRequests(): Promise<BotRequest[]> {
    return (await this.requests.load()).requests
  }

  saveRequests(requests: readonly BotRequest[], removed?: readonly string[]): Promise<boolean> {
    return this.requests.save(requests, removed)
  }

  /**
   * Leaves what a version from before the database can go on with: each Bot's file with its newest
   * chats, and the newest requests.
   */
  async leaveForOlder(
    bots: readonly Bot[],
    requests: readonly BotRequest[],
    pinned: ReadonlySet<string>,
  ): Promise<void> {
    try {
      await this.requests.leaveForOlder(requests, pinned, compactRequestForStorage)
      await Promise.all(
        bots
          .filter((bot) => botChats(bot).length > RECENT_CHATS)
          .map((bot) => this.saveBotConfig(bot, OLDER_CHATS)),
      )
    } catch (error) {
      this.log('warn', `Could not leave the Bots' files for older versions: ${String(error)}`)
    }
  }

  async close(): Promise<void> {
    await this.records.close()
  }

  /** Loads in-flight @Bot handoffs persisted across host restarts. */
  async loadHandoffs(): Promise<BotHandoffRecord[]> {
    return (await this.loadHandoffLedger()).handoffs
  }

  /** Loads in-flight hand-offs and the latest ones that ended, the newest of those first. */
  async loadHandoffLedger(): Promise<HandoffLedger> {
    const [, unreadable] = this.unreadable
    await unreadable.load()
    const text = await readText(this.handoffsFile)
    const { ledger, left, whole } = readHandoffLedger(text, unreadable, {
      handoff: parseHandoff,
      view: parseHandoffView,
      outcome: parseChildHandoffOutcome,
    })
    ledger.history = ledger.history
      .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt))
      .slice(0, MAX_HANDOFF_HISTORY)
    try {
      if (!whole) await unreadable.lose()
      const { changed, finish } = await unreadable.settle(left)
      if (!changed) return ledger
      const { handoffs, history, requestChildHandoffs } = ledger
      const written = this.saveHandoffs(handoffs, history, requestChildHandoffs)
      await written.then(finish, (error: unknown) =>
        this.log('warn', `Could not write the bot handoffs ledger: ${String(error)}`),
      )
    } catch (error) {
      this.handoffsStuck = true
      this.log(
        'error',
        `Could not keep ${this.handoffsFile}, so it is not written: ${String(error)}`,
      )
    }
    return ledger
  }

  /** Atomically persists in-flight @Bot handoffs ordered by creation time, and those that ended. */
  async saveHandoffs(
    handoffs: readonly BotHandoffRecord[],
    history: readonly BotHandoffView[] = [],
    requestChildHandoffs?: Record<string, BotChildHandoffOutcome[]>,
  ): Promise<void> {
    if (this.handoffsStuck) return
    const ordered = [...handoffs].sort((a, b) => a.createdAt - b.createdAt)
    const ended = [...history]
      .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt))
      .slice(0, MAX_HANDOFF_HISTORY)
    const hasChildOutcomes =
      requestChildHandoffs !== undefined && Object.keys(requestChildHandoffs).length > 0
    const payload: HandoffsEnvelope = {
      version: 1,
      handoffs: ordered,
      history: ended,
      ...(hasChildOutcomes ? { requestChildHandoffs } : {}),
    }
    await writeFileAtomic(this.handoffsFile, `${JSON.stringify(payload)}\n`)
  }

  /** Loads what the coordinator held between turns before the host stopped. */
  async loadRuntime(): Promise<BotRuntimeState> {
    const text = await readText(this.runtimeFile)
    if (!text) return emptyBotRuntimeState()
    try {
      return parseRuntime(JSON.parse(text))
    } catch (error) {
      this.log('warn', `Could not read bot runtime state: ${(error as Error).message}`)
      return emptyBotRuntimeState()
    }
  }

  async saveRuntime(state: BotRuntimeState): Promise<void> {
    await writeFileAtomic(
      this.runtimeFile,
      `${JSON.stringify({ version: 1, ...state }, null, 2)}\n`,
    )
  }
}
