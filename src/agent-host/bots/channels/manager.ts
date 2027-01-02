// Plugin-driven external channels for Kettu Bots. Every platform (Telegram, Feishu/Lark, GitHub,
// self-hosted bridges) is supplied by an installed plugin declaring `botChannels` with the
// `bots.bridge` permission. A chat channel gives each Bot its own bot or app: one connection per Bot
// and channel, its credentials in the home computer's key store, its own pairing codes and owners,
// and a message is for the Bot whose connection received it. A shared app (GitHub) keeps one
// connection for every Bot and routes by `@handle`, scope or default Bot. The manager also owns 24h
// deduplication, plugin start/stop, outbound replies and alerts.

import { randomBytes, randomInt } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_BOT_CHANNEL_CONFIG,
  isBotPrivate,
  normalizeBotChannelConfig,
  type Bot,
  type BotChat,
  type BotChannelConfig,
  type BotChannelConnectionState,
  type BotChannelConnectionView,
  type BotChannelGroupState,
  type BotChannelGroupView,
  type BotChannelIdentity,
  type BotChannelOwner,
  type BotChannelView,
  type BotGrantLevel,
  type BotPairingCode,
  type BotRequest,
} from '@shared/bots'
import type { PluginDeadline, PluginHookReply } from '@shared/plugin-host'
import {
  botChannelKey,
  botChannelMode,
  botChannelTrigger,
  customUrlOrigin,
  PLUGIN_BOT_CHANNEL_EVENTS,
  type BotChannelReplyMode,
  type PluginBotChannelConnectionDecl,
} from '@shared/plugin-bot-channels'
import {
  BOT_OTHER_ROLE,
  BOT_OWNER_ROLE,
  botChannelRoles,
  type BotRoleAccess,
  type BotRoleChoices,
  type PluginBotChannelRole,
} from '@shared/bot-channel-roles'
import { pluginText, settingTitle, type PluginSetting } from '@shared/plugins'
import { BOT_VIEW_CHANNEL_GROUPS, type BotPageCursor } from '@shared/bot-paging'
import { cutText } from '@shared/whole-text'
import { ownThread, sendBlock } from './send-block'
import { t } from '../../i18n'
import { replyQuoteId } from '../channel-chats'
import type { OutboundFiles } from '../../plugin-runtime/outbound-files'
import type { InstalledBotChannel } from '../../plugins/service'
import { writeFileAtomic, type LogFn } from '../../storage'
import {
  accessOfRole,
  channelSender,
  inboundMarks,
  reportedRoles,
  storedRoles,
  withRoles,
  type ChannelSender,
} from './roles'
import {
  isRecord,
  parseAsk,
  parseInboundFiles,
  parseInboundText,
  parseQuotedMessage,
  privateChatTitle,
  shortString,
  withoutFiles,
  type ChannelCommandPlace,
  type InboundFields,
} from './inbound-fields'
import {
  auditedFiles,
  ChannelOutbox,
  parseAuditedFiles,
  type ChannelMessageFiles,
} from './outbound'
import {
  ChannelPlaces,
  groupPage,
  NO_CHANNEL_LISTS,
  shownGroups,
  type ChannelLists,
} from './places'
import {
  parseChannelCommand,
  parseExternalHandleMention,
  type ChannelInboundMessage,
  type ChannelOutboundAuditEntry,
  type ChannelOutboundPayload,
  type ChannelPairedTarget,
  type ChannelReplyPayload,
  type ChannelReplyTarget,
  type ChannelSendErrorCode,
  type ChannelSendResult,
} from './types'

export const PAIRING_TTL_MS = 5 * 60_000
/** Wrong codes a pairing code takes before it stops working. */
export const PAIRING_TRIES = 5
const DEDUP_TTL_MS = 24 * 60 * 60_000
/** Character caps for proactive outbound `botChannel.send` messages. */
export const BOT_CHANNEL_SEND_MAX_BODY_CHARS = 4_000
export const BOT_CHANNEL_SEND_MAX_TITLE_CHARS = 200
export const BOT_CHANNEL_SEND_MAX_META_CHARS = 200
/** Anti-abuse sliding-window rate limits for proactive outbound sends. */
export const BOT_CHANNEL_SEND_TARGET_WINDOW_MS = 60_000
export const BOT_CHANNEL_SEND_TARGET_MAX = 5
export const BOT_CHANNEL_SEND_BOT_WINDOW_MS = 10 * 60_000
export const BOT_CHANNEL_SEND_BOT_MAX = 20
/** Maximum number of proactive outbound audit entries retained on disk and in memory. */
export const BOT_CHANNEL_OUTBOUND_AUDIT_LIMIT = 100
const AUDIT_PREVIEW_CHARS = 160
const MAX_CREDENTIAL_CHARS = 4096
/** 路由回调返回这些确定性策略原因时按规则忽略并落盘去重，避免平台重推反复触发。 */
const POLICY_IGNORED_ROUTE_REASONS: ReadonlySet<string> = new Set([
  'direct_not_supported',
  'private',
  'paused',
  'not_allowed',
])
/** 单条出站回执失败摘要的最大保留字符数。 */
const MAX_REPLY_ERROR_CHARS = 260
const VALID_STATES = new Set<BotChannelConnectionState>([
  'off',
  'connecting',
  'connected',
  'reconnecting',
  'error',
])

interface RuntimeState {
  state: BotChannelConnectionState
  detail: string | null
  connectedAt: number | null
  conflict: boolean
}

interface PairingState extends BotPairingCode {
  wrong: number
}

/** A group a Bot's own bot was mentioned in, and the mention that waits while the owner is asked. */
export interface StoredGroup {
  title: string
  state: BotChannelGroupState
  /** When it was joined, declined or asked about. */
  at: number
  lastAt: number | null
  /** The mention that asked, which joining takes; set while asking only. */
  ask: InboundFields | null
}

/** One Bot's own bot or app on a chat channel, as kept on disk; its credentials are in the key store. */
export interface StoredConnection {
  id: string
  botId: string
  channelKey: string
  identity: BotChannelIdentity | null
  /** Owners of a channel whose ids are per bot or app; a `platform` channel keeps them shared. */
  owners: BotChannelOwner[]
  /** Groups it was mentioned in, by the platform's chat id. */
  groups: Record<string, StoredGroup>
  /** Roles the running plugin reported for it, in place of the channel's. */
  roles?: PluginBotChannelRole[]
  createdAt: number
  updatedAt: number
}

/** Who a private chat is with. */
export interface DmPeer {
  chatId: string
  id: string
  label: string
  /** When it last wrote; absent when recorded before that was kept. */
  at?: number
}

/** The latest private chat with an owner, and who each private chat of the connection is with. */
export interface OwnerDmChat {
  channelKey: string
  chatId: string
  peers?: DmPeer[]
}

interface PersistedChannelStore {
  version: 3
  /** Shared-app channels' configuration, and the pre-connection configuration of chat channels. */
  configs: Record<string, BotChannelConfig>
  connections: Record<string, StoredConnection>
  /** Owners of `platform` channels by channel key: one account id on every bot of the platform. */
  platformOwners: Record<string, BotChannelOwner[]>
  /** Chat channels whose shared credential was handed to a Bot, and to which. */
  migrated: Record<string, { at: number; botId: string | null }>
  dedup: Record<string, number>
  /** Owner private chats, by connection id or a shared channel's key, so alerts reach the owner. */
  ownerDmChats: Record<string, OwnerDmChat>
  /** Bounded secret-free audit log of proactive outbound push attempts. */
  outboundAudit?: ChannelOutboundAuditEntry[]
}

/** The key store as the channels see it: each connection's credentials, by connection id. */
export interface BotChannelCredentials {
  /** Whether the key store has been read, so a missing credential means it is not set. */
  loaded(): boolean
  get(connectionId: string): Readonly<Record<string, string>> | null
  /** Keeps a connection's credentials, or clears them with null; settles once the store holds it. */
  set(connectionId: string, values: Readonly<Record<string, string>> | null): Promise<void>
}

/** What an older plugin version kept in its own settings, before each Bot had its own bot. */
export interface LegacyChannelSettings {
  /** The values for these fields, or null while the key store has not been read. */
  read(pluginId: string, fields: readonly PluginSetting[]): Record<string, string> | null
  /** Clears the secrets among them once they moved to a Bot. */
  clear(pluginId: string, fields: readonly PluginSetting[]): Promise<void>
}

export type BotChannelErrorCode =
  'not_installed' | 'needs_update' | 'invalid' | 'duplicate' | 'test_failed' | 'unavailable'

export class BotChannelError extends Error {
  constructor(
    readonly code: BotChannelErrorCode,
    message: string,
  ) {
    super(message)
  }
}

export interface BotChannelPluginTransport {
  /** Lists all enabled plugin-declared Bot channels. */
  installedChannels(): InstalledBotChannel[]
  /** Activates a plugin (if needed) and delivers a fire-and-forget event. */
  deliver(pluginId: string, trigger: string, event: string, payload: unknown): Promise<void>
  /** Activates a plugin (if needed) and invokes a hook returning listener answers. */
  hook(pluginId: string, trigger: string, event: string, payload: unknown): Promise<unknown[]>
  /**
   * Activates a plugin (if needed) and invokes a hook returning both listener answers and captured
   * listener error messages (used by `botChannel.send` to separate unsupported plugins from errors).
   */
  hookReply?(
    pluginId: string,
    trigger: string,
    event: string,
    payload: unknown,
    deadline?: PluginDeadline,
  ): Promise<PluginHookReply>
  /** Lends a plugin the files of a message while it sends it; without it, no channel takes files. */
  lendFiles?: OutboundFiles['lend']
}

export interface BotChannelManagerDeps {
  userDataPath: string
  locale: () => string
  bots: () => readonly Bot[]
  botById: (botId: string) => Bot | undefined
  plugins: BotChannelPluginTransport
  credentials: BotChannelCredentials
  /** Where groups and private chats are saved one by one; the file has them all when absent. */
  lists?: ChannelLists
  legacy?: LegacyChannelSettings
  /**
   * Turns a channel on for a Bot, for the Bot a shared credential moved to. It must not resync the
   * channels, since it is called while they sync.
   */
  enableChannel?: (botId: string, channelKey: string) => Promise<void>
  /** Handles a paired owner's message: into the chat its conversation holds, or a shared app's thread. */
  onAuthorizedMessage: (
    message: ChannelInboundMessage,
  ) => Promise<{ accepted: boolean; reply?: string; reason?: string; permanent?: boolean }>
  /** Returns a concise live status string for `/status`. */
  /** `toOwner` where the owner alone reads the answer. */
  onStatusCommand: (botId: string, toOwner: boolean) => string
  /** Stops the running turn of the chat a `/stop` came from. */
  onStopCommand: (botId: string, where: ChannelCommandPlace) => Promise<string>
  /** A group started or stopped asking the owner to let it in, which the Bot's needs-you count shows. */
  onGroupsChanged?: (botId: string) => void
  onChannelsChanged: (channels: BotChannelView[]) => void
  log: LogFn
  now?: () => number
}

interface TestResult {
  ok: boolean
  identity: BotChannelIdentity | null
  roles?: PluginBotChannelRole[]
  label?: string
  error?: string
  conflict?: boolean
}

/** 安全提取任意抛出对象的可读错误文本，避免非 Error 异常打出 undefined。 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

/** 构造出站回执诊断上下文，便于从日志快速定位通道、Bot、会话与投递标识。 */
function formatReplyContext(
  target: ChannelReplyTarget,
  payload: ChannelReplyPayload,
  connectionId: string | null,
  replyMode?: BotChannelReplyMode,
): string {
  const parts = [
    `channel=${target.channelKey}`,
    `bot=${target.botId}`,
    `chat=${target.chatId}`,
    ...(connectionId ? [`connection=${connectionId}`] : []),
    ...(target.threadId ? [`thread=${target.threadId}`] : []),
    ...(target.messageId ? [`message=${target.messageId}`] : []),
    ...(target.deliveryId ? [`delivery=${target.deliveryId}`] : []),
    ...(payload.status ? [`status=${payload.status}`] : []),
    ...(replyMode ? [`replyMode=${replyMode}`] : []),
  ]
  return parts.join(' ')
}

function defaultShortLabel(decl: InstalledBotChannel): string {
  if (decl.channel.shortLabel) return decl.channel.shortLabel
  const clean = decl.channel.id.replace(/[^a-z0-9]/gi, '').toUpperCase()
  return clean.slice(0, 4) || 'CH'
}

function defaultHowToAsk(decl: InstalledBotChannel): string {
  return decl.channel.howToAsk ?? '@{{handle}} ...'
}

function defaultReplyMode(decl: InstalledBotChannel): BotChannelReplyMode {
  return decl.channel.capabilities?.replyModes?.[0] ?? 'summary'
}

/** Whether a Bot is on a shared app, where the default Bot needs no binding. */
function botOnSharedChannel(bot: Bot, channelKey: string, defaultBotId: string | null): boolean {
  const binding = bot.channels?.[channelKey]
  if (binding) return binding.enabled
  return defaultBotId === bot.id
}

/** Whether a Bot takes traffic from a shared app; a paused one still answers that it is paused. */
function botAllowsSharedChannel(
  bot: Bot,
  channelKey: string,
  defaultBotId: string | null,
): boolean {
  // A shared app is never a private chat with the Bot's own bot, so a private Bot takes nothing.
  return !isBotPrivate(bot) && botOnSharedChannel(bot, channelKey, defaultBotId)
}

function parseIdentity(raw: unknown): BotChannelIdentity | null {
  if (!isRecord(raw)) return null
  const id = shortString(raw.id, 200)
  const label = shortString(raw.label, 120)
  return id && label ? { id, label } : null
}

function parseOwners(raw: unknown): BotChannelOwner[] {
  if (!Array.isArray(raw)) return []
  const out: BotChannelOwner[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = shortString(item.id, 200)
    if (!id || out.some((owner) => owner.id === id)) continue
    out.push({
      id,
      label: shortString(item.label, 120) ?? id,
      pairedAt:
        typeof item.pairedAt === 'number' && Number.isFinite(item.pairedAt) ? item.pairedAt : 0,
    })
  }
  return out
}

function parseStringList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.filter((item): item is string => typeof item === 'string' && !!item))]
    .map((item) => item.slice(0, 200))
    .slice(0, max)
}

function parseDmPeer(raw: unknown): DmPeer | null {
  if (!isRecord(raw)) return null
  const chatId = shortString(raw.chatId, 200)
  const id = shortString(raw.id, 200)
  const label = shortString(raw.label, 120)
  if (!chatId || !id || !label) return null
  return { chatId, id, label, ...(typeof raw.at === 'number' ? { at: raw.at } : {}) }
}

function parseDmPeers(raw: unknown): DmPeer[] {
  return Array.isArray(raw) ? raw.flatMap((item) => parseDmPeer(item) ?? []) : []
}

const GROUP_STATES = new Set<BotChannelGroupState>(['joined', 'declined', 'asking'])

function parseGroup(raw: unknown, chatId: string): StoredGroup | null {
  if (!isRecord(raw) || !chatId || chatId.length > 200) return null
  const state = raw.state as BotChannelGroupState
  if (!GROUP_STATES.has(state)) return null
  const ask = state === 'asking' ? parseAsk(raw.ask) : null
  // An ask whose mention is lost has nothing to take: the next mention asks again.
  if (state === 'asking' && !ask) return null
  return {
    title: shortString(raw.title, 200) ?? chatId,
    state,
    at: typeof raw.at === 'number' ? raw.at : 0,
    lastAt: typeof raw.lastAt === 'number' ? raw.lastAt : null,
    ask,
  }
}

function parseGroups(
  raw: unknown,
  legacyAllowed: unknown,
  at: number,
): Record<string, StoredGroup> {
  const out: Record<string, StoredGroup> = {}
  if (isRecord(raw)) {
    for (const [chatId, item] of Object.entries(raw)) {
      const group = parseGroup(item, chatId)
      if (group) out[chatId] = group
    }
    return out
  }
  // Before groups were asked about one by one, an allowlist named the groups a bot took.
  for (const chatId of parseStringList(legacyAllowed, Infinity)) {
    out[chatId] = { title: chatId, state: 'joined', at, lastAt: null, ask: null }
  }
  return out
}

function parseOutboundAudit(raw: unknown): ChannelOutboundAuditEntry[] {
  if (!Array.isArray(raw)) return []
  const out: ChannelOutboundAuditEntry[] = []
  for (const item of raw.slice(-BOT_CHANNEL_OUTBOUND_AUDIT_LIMIT)) {
    if (!isRecord(item)) continue
    const id = shortString(item.id, 80)
    const botId = shortString(item.botId, 128)
    const channelKey = shortString(item.channelKey, 300)
    const chatId = shortString(item.chatId, 200)
    if (!id || !botId || !channelKey || !chatId) continue
    const at = typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0
    const bodyPreview =
      typeof item.bodyPreview === 'string' ? cutText(item.bodyPreview, AUDIT_PREVIEW_CHARS) : ''
    const bodyChars =
      typeof item.bodyChars === 'number' && Number.isFinite(item.bodyChars) && item.bodyChars >= 0
        ? item.bodyChars
        : bodyPreview.length
    const titlePreview = shortString(item.titlePreview, AUDIT_PREVIEW_CHARS)
    const error = shortString(item.error, MAX_REPLY_ERROR_CHARS)
    const code = shortString(item.code, 64) as ChannelSendErrorCode | null
    out.push({
      id,
      at,
      botId,
      channelKey,
      chatId,
      threadId: shortString(item.threadId, 200),
      isDirect: typeof item.isDirect === 'boolean' ? item.isDirect : null,
      callerSessionId: shortString(item.callerSessionId, 200),
      ...(titlePreview ? { titlePreview } : {}),
      bodyPreview,
      bodyChars,
      ...(isRecord(item.files) ? { files: parseAuditedFiles(item.files) } : {}),
      ok: item.ok === true,
      messageId: shortString(item.messageId, 200),
      ...(code ? { code } : {}),
      ...(error ? { error } : {}),
    })
  }
  return out
}

function newOutboundAuditId(): string {
  return `push_${randomBytes(8).toString('base64url')}`
}

function hasControlChars(value: string): boolean {
  return /[\r\n\0]/.test(value)
}

function parsePluginMessageId(value: unknown): string | null {
  if (typeof value === 'string') return shortString(value, 200)
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  return null
}

function parseConnection(id: string, raw: unknown): StoredConnection | null {
  if (!isRecord(raw)) return null
  const botId = shortString(raw.botId, 128)
  const channelKey = shortString(raw.channelKey, 300)
  if (!botId || !channelKey) return null
  const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : 0
  return {
    id,
    botId,
    channelKey,
    identity: parseIdentity(raw.identity),
    owners: parseOwners(raw.owners),
    ...withRoles(storedRoles(raw.roles)),
    groups: parseGroups(raw.groups, raw.allowedChatIds, createdAt),
    createdAt,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  }
}

function groupView([chatId, group]: [string, StoredGroup]): BotChannelGroupView {
  return {
    chatId,
    title: group.title,
    state: group.state,
    at: group.at,
    lastAt: group.lastAt,
    ask: group.ask
      ? { senderLabel: group.ask.senderLabel, text: group.ask.text, at: group.at }
      : null,
  }
}

function upsertOwner(
  owners: readonly BotChannelOwner[],
  owner: BotChannelOwner,
): BotChannelOwner[] {
  return [...owners.filter((item) => item.id !== owner.id), owner]
}

export function newConnectionId(local = false): string {
  return `bcc_${local ? 'git_' : ''}${randomBytes(12).toString('base64url')}`
}

/** The values of a connection's declared fields that are set, without anything else. */
function declaredValues(
  fields: readonly PluginSetting[],
  values: Readonly<Record<string, string>> | null,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const field of fields) {
    const value = values?.[field.key]
    if (typeof value === 'string' && value !== '') out[field.key] = value
  }
  return out
}

export class BotChannelManager {
  private readonly metaFile: string
  private readonly places: ChannelPlaces
  private loaded = false
  private readonly configs = new Map<string, BotChannelConfig>()
  private readonly connections = new Map<string, StoredConnection>()
  private readonly platformOwners = new Map<string, BotChannelOwner[]>()
  private readonly migrated = new Map<string, { at: number; botId: string | null }>()
  /** Runtime state by a shared channel's key or a connection's id. */
  private readonly runtimeStates = new Map<string, RuntimeState>()
  private readonly runningKeys = new Set<string>()
  private readonly runningConnections = new Set<string>()
  /** Pairing codes by a connection's id or a shared channel's key. */
  private readonly pairingCodes = new Map<string, PairingState>()
  /** Credentials being tested before they are kept, by the connection id the plugin is told. */
  private readonly drafts = new Map<
    string,
    { pluginId: string; channelKey: string; botId: string; values: Record<string, string> }
  >()
  private readonly dedup = new Map<string, number>()
  /** 正在异步路由或执行命令中的入站去重键，用于在未落盘前拦截同一消息的并发重推。 */
  private readonly inFlightDedup = new Set<string>()
  /** 最近一次出站回执失败摘要（按连接 ID 或共享通道键索引），成功投递后清空。 */
  private readonly lastReplyErrors = new Map<string, string>()
  private readonly ownerDmChats = new Map<string, OwnerDmChat>()
  /** Bounded secret-free audit log of proactive outbound push attempts. */
  private readonly outboundAudit: ChannelOutboundAuditEntry[] = []
  /** Sliding-window timestamps for proactive sends, keyed by `${botId}\0${channelKey}\0${chatId}`. */
  private readonly proactiveTargetHistory = new Map<string, { at: number; token: string }[]>()
  /** Sliding-window timestamps for proactive sends, keyed by `botId`. */
  private readonly proactiveBotHistory = new Map<string, { at: number; token: string }[]>()
  /** Monotonic token bumped for each connect() call to detect concurrent disconnect/supersede. */
  private nextConnectToken = 0
  /** Active in-flight connect() token by `${botId}\0${channelKey}`; cleared on disconnect/remove/end. */
  private readonly activeConnects = new Map<string, { token: number; id: string }>()
  /** Token of the latest connect() that wrote credentials for a connection id. */
  private readonly credentialWriteTokens = new Map<string, number>()
  private readonly now: () => number
  private readonly outbox: ChannelOutbox
  private disposed = false
  private syncChain: Promise<void> = Promise.resolve()
  /** The one write loop, so writes never race on the temp file and dispose can wait for it. */
  private persistLoop: Promise<void> | null = null
  /** Whether newer state waits to be written, so bursts of changes take one write. */
  private persistPending = false

  constructor(private readonly deps: BotChannelManagerDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.outbox = new ChannelOutbox(deps.plugins, deps.log)
    this.metaFile = path.join(deps.userDataPath, 'state', 'bots-channels.json')
    this.places = new ChannelPlaces(deps.lists ?? NO_CHANNEL_LISTS, parseGroup, parseDmPeer)
  }

  async load(options?: { deferSync?: boolean }): Promise<void> {
    try {
      const text = await readFile(this.metaFile, 'utf8')
      // Version 2 predates per-Bot connections: it held the shared configs alone.
      const parsed = JSON.parse(text) as Partial<Omit<PersistedChannelStore, 'version'>> & {
        version?: unknown
      }
      if ((parsed.version === 2 || parsed.version === 3) && isRecord(parsed.configs)) {
        for (const [key, raw] of Object.entries(parsed.configs)) {
          this.configs.set(key, normalizeBotChannelConfig(raw))
        }
      }
      if (parsed.version === 3) {
        if (isRecord(parsed.connections)) {
          for (const [id, raw] of Object.entries(parsed.connections)) {
            const conn = parseConnection(id, raw)
            if (conn) this.connections.set(id, conn)
          }
        }
        if (isRecord(parsed.platformOwners)) {
          for (const [key, raw] of Object.entries(parsed.platformOwners)) {
            const owners = parseOwners(raw)
            if (owners.length > 0) this.platformOwners.set(key, owners)
          }
        }
        if (isRecord(parsed.migrated)) {
          for (const [key, raw] of Object.entries(parsed.migrated)) {
            if (!isRecord(raw)) continue
            this.migrated.set(key, {
              at: typeof raw.at === 'number' ? raw.at : 0,
              botId: typeof raw.botId === 'string' ? raw.botId : null,
            })
          }
        }
      }
      const cutoff = this.now() - DEDUP_TTL_MS
      if (isRecord(parsed.dedup)) {
        for (const [k, ts] of Object.entries(parsed.dedup)) {
          if (typeof ts === 'number' && ts >= cutoff) this.dedup.set(k, ts)
        }
      }
      if (isRecord(parsed.ownerDmChats)) {
        for (const [key, entry] of Object.entries(parsed.ownerDmChats)) {
          if (
            isRecord(entry) &&
            typeof entry.channelKey === 'string' &&
            typeof entry.chatId === 'string'
          ) {
            const peers = parseDmPeers(entry.peers)
            this.ownerDmChats.set(key, {
              channelKey: entry.channelKey,
              chatId: entry.chatId,
              ...(peers.length > 0 ? { peers } : {}),
            })
          }
        }
      }
      if (parsed.outboundAudit !== undefined) {
        this.outboundAudit.splice(
          0,
          this.outboundAudit.length,
          ...parseOutboundAudit(parsed.outboundAudit),
        )
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.deps.log('warn', `Could not read bot channel config: ${(error as Error).message}`)
      }
    }
    await this.places.restore(this.connections, this.ownerDmChats)
    await this.places.save(this.connections, this.ownerDmChats)
    this.loaded = true
    if (!options?.deferSync) await this.syncAll()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.activeConnects.clear()
    await this.syncChain.catch(() => {})
    const installed = new Map(
      this.deps.plugins.installedChannels().map((item) => [item.channelKey, item]),
    )
    for (const key of [...this.runningKeys]) {
      this.runningKeys.delete(key)
      const item = installed.get(key)
      if (item) await this.deliverStop(item, null)
    }
    for (const id of [...this.runningConnections]) {
      this.runningConnections.delete(id)
      const conn = this.connections.get(id)
      const item = conn ? installed.get(conn.channelKey) : undefined
      if (item) await this.deliverStop(item, id)
    }
    if (this.persistLoop) await this.persistLoop
    if (this.loaded && this.connections.size > 0) await this.writeStateFile(true)
  }

  /** Lists all installed Bot channel plugins together with their connections and live status. */
  listChannels(): BotChannelView[] {
    return this.deps.plugins.installedChannels().map((item) => this.buildView(item))
  }

  /** The origins a plugin's connections and credentials under test name in their address fields. */
  connectionOrigins(pluginId: string): string[] {
    const origins = new Set<string>()
    const add = (channelKey: string, values: Readonly<Record<string, string>> | null) => {
      const item = this.findInstalled(channelKey)
      if (!item || item.pluginId !== pluginId) return
      for (const field of item.channel.connection?.fields ?? []) {
        if (field.type !== 'url') continue
        const origin = customUrlOrigin(values?.[field.key] ?? '')
        if (origin) origins.add(origin)
      }
    }
    for (const conn of this.connections.values()) {
      add(conn.channelKey, this.deps.credentials.get(conn.id))
    }
    for (const draft of this.drafts.values()) add(draft.channelKey, draft.values)
    return [...origins]
  }

  /** Updates a shared app's host-level config, then reconciles runtime. */
  async configureChannel(
    channelKey: string,
    patch: Partial<BotChannelConfig>,
  ): Promise<BotChannelView> {
    const installed = this.findInstalled(channelKey)
    if (!installed) throw new Error(`Bot channel "${channelKey}" is not installed or enabled.`)
    if (botChannelMode(installed.channel) !== 'shared') {
      throw new BotChannelError('invalid', t('bot.channel.ownBotOnly'))
    }
    const prev = this.configOf(channelKey)
    const next = normalizeBotChannelConfig({
      ...prev,
      ...patch,
      ownerIds: patch.ownerIds ?? prev.ownerIds,
      allowedChatIds: patch.allowedChatIds ?? prev.allowedChatIds,
    })
    if (next.defaultBotId && !this.deps.botById(next.defaultBotId)) {
      next.defaultBotId = null
    }
    this.configs.set(channelKey, next)
    await this.persist()
    await this.syncAll()
    this.emitChanged()
    return this.buildView(installed)
  }

  /**
   * Makes a 5-minute 6-digit `/pair <code>` code: for a Bot's own connection when `botId` is given,
   * else for a shared app. A new code replaces the one before.
   */
  startPairing(channelKey: string, botId?: string | null): BotPairingCode {
    const installed = this.findInstalled(channelKey)
    if (!installed) throw new Error(`Bot channel "${channelKey}" is not installed or enabled.`)
    const mode = botChannelMode(installed.channel)
    let key = channelKey
    if (mode === 'connections') {
      const conn = botId ? this.connectionOf(botId, channelKey) : null
      if (!conn) throw new BotChannelError('invalid', t('bot.channel.connectFirst'))
      key = conn.id
    } else if (mode === 'legacy') {
      throw new BotChannelError('needs_update', t('bot.channel.needsUpdate'))
    }
    const pair: PairingState = {
      code: String(randomInt(100_000, 1_000_000)),
      expiresAt: this.now() + PAIRING_TTL_MS,
      wrong: 0,
    }
    this.pairingCodes.set(key, pair)
    this.emitChanged()
    return { code: pair.code, expiresAt: pair.expiresAt }
  }

  /**
   * Asks the plugin to check a channel: a Bot's own connection with its kept credentials when
   * `botId` is given, else a shared app's settings.
   */
  async testChannel(
    channelKey: string,
    botId?: string | null,
  ): Promise<{ ok: boolean; label?: string; error?: string; conflict?: boolean }> {
    const installed = this.findInstalled(channelKey)
    if (!installed) {
      return { ok: false, error: 'Channel plugin is not installed or enabled.' }
    }
    const mode = botChannelMode(installed.channel)
    if (mode === 'legacy') return { ok: false, error: t('bot.channel.needsUpdate') }
    if (mode === 'connections') {
      const conn = botId ? this.connectionOf(botId, channelKey) : null
      if (!conn) return { ok: false, error: t('bot.channel.connectFirst') }
      const result = await this.runTest(installed, conn.id, conn.botId, false)
      if (result.ok && result.identity) {
        const current = this.connections.get(conn.id)
        if (current && (current.identity?.label !== result.identity.label || result.roles)) {
          const { identity } = result
          this.connections.set(conn.id, { ...current, identity, ...withRoles(result.roles) })
          await this.persist()
        }
        const state = this.runtimeStates.get(conn.id)?.state
        if (state === 'error' || state === 'off' || this.runtimeStates.get(conn.id)?.conflict) {
          if (this.runningConnections.has(conn.id)) await this.stopConnection(installed, conn.id)
          await this.syncAll()
        }
      }
      this.emitChanged()
      return {
        ok: result.ok,
        ...(result.identity ? { label: result.identity.label } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.conflict ? { conflict: true } : {}),
      }
    }
    if (installed.missingRequiredSettings.length > 0) {
      return {
        ok: false,
        error: `Missing required plugin settings: ${installed.missingRequiredSettings.join(', ')}`,
      }
    }
    const result = await this.runTest(installed, null, null, false)
    // If a channel previously stalled in an error state (e.g. before the user enabled a proxy)
    // and a manual test now succeeds, restart the channel so polling/WS and `/pair` resume.
    if (result.ok) {
      const state = this.runtimeStates.get(channelKey)?.state
      if (state === 'error' || state === 'off') await this.restartSharedChannel(channelKey)
    }
    return {
      ok: result.ok,
      ...(result.label ? { label: result.label } : {}),
      ...(result.error ? { error: result.error } : {}),
    }
  }

  /**
   * Connects a Bot's own bot or app: checks the credentials with the plugin, refuses a bot another
   * Bot already uses, keeps them in the key store and (re)starts the connection. Credentials left
   * out keep what is kept. Resolves to the connection's id.
   */
  async connect(
    botId: string,
    channelKey: string,
    rawValues: Readonly<Record<string, unknown>>,
  ): Promise<string> {
    if (this.disposed) {
      throw new BotChannelError('unavailable', 'Bot channel manager is stopped.')
    }
    const installed = this.findInstalled(channelKey)
    if (!installed) throw new BotChannelError('not_installed', t('bot.channel.notInstalled'))
    const mode = botChannelMode(installed.channel)
    if (mode === 'legacy') throw new BotChannelError('needs_update', t('bot.channel.needsUpdate'))
    const spec = installed.channel.connection
    if (mode !== 'connections' || !spec) {
      throw new BotChannelError('invalid', t('bot.channel.sharedApp'))
    }
    if (!this.deps.credentials.loaded()) {
      throw new BotChannelError('unavailable', t('bot.channel.keysNotRead'))
    }
    if (!this.deps.botById(botId)) {
      throw new BotChannelError('unavailable', `Bot "${botId}" was not found.`)
    }
    const existing = this.connectionOf(botId, channelKey)
    const kept = existing ? this.deps.credentials.get(existing.id) : null
    const values = this.checkValues(spec, rawValues, kept)

    const id = existing?.id ?? newConnectionId(installed.localSecrets)
    const pairKey = this.pairKey(botId, channelKey)
    const token = ++this.nextConnectToken
    this.activeConnects.set(pairKey, { token, id })

    const isStillCurrent = (): boolean => this.activeConnects.get(pairKey)?.token === token

    const validateActiveState = (): {
      installed: InstalledBotChannel
      spec: PluginBotChannelConnectionDecl
      latest: StoredConnection | null
    } => {
      if (this.disposed) {
        throw new BotChannelError('unavailable', 'Bot channel manager is stopped.')
      }
      if (!this.deps.botById(botId)) {
        throw new BotChannelError(
          'unavailable',
          'Bot was removed before channel connect completed.',
        )
      }
      if (!isStillCurrent()) {
        throw new BotChannelError(
          'unavailable',
          'Channel connection was cancelled or superseded before completing.',
        )
      }
      const currentInstalled = this.findInstalled(channelKey)
      if (!currentInstalled) {
        throw new BotChannelError('not_installed', t('bot.channel.notInstalled'))
      }
      const currentMode = botChannelMode(currentInstalled.channel)
      if (currentMode === 'legacy') {
        throw new BotChannelError('needs_update', t('bot.channel.needsUpdate'))
      }
      const currentSpec = currentInstalled.channel.connection
      if (currentMode !== 'connections' || !currentSpec) {
        throw new BotChannelError('invalid', t('bot.channel.sharedApp'))
      }
      const latest = this.connections.get(id) ?? null
      if (existing) {
        // Concurrent disconnect() or removeBot() removed this connection while connect() awaited.
        if (!latest || latest.botId !== botId || latest.channelKey !== channelKey) {
          throw new BotChannelError(
            'unavailable',
            'Channel connection was disconnected before completing.',
          )
        }
      } else if (this.connectionOf(botId, channelKey)) {
        // Another connection for this Bot/channel was created while connect() awaited.
        throw new BotChannelError(
          'unavailable',
          'Channel connection was superseded before completing.',
        )
      }
      return { installed: currentInstalled, spec: currentSpec, latest }
    }

    const cleanupWrittenCredentials = async (): Promise<void> => {
      const stillExists = this.connections.has(id)
      const isLastCredentialWriter = this.credentialWriteTokens.get(id) === token
      if (isLastCredentialWriter) this.credentialWriteTokens.delete(id)
      if (!existing || !stillExists) {
        // Either a brand-new connection id (never inserted) or an existing connection removed by a
        // concurrent disconnect()/removeBot(). Clear the freshly written credentials.
        await this.deps.credentials.set(id, null).catch((error: unknown) => {
          this.deps.log(
            'warn',
            `Could not clean up aborted channel credentials (${id}): ${errorMessage(error)}`,
          )
        })
        return
      }
      // `existing` is still live. Restore `kept` only if we were the last credential writer and no
      // newer connect() owns this (botId, channelKey) pair.
      const active = this.activeConnects.get(pairKey)
      const supersededByNewerConnect = active !== undefined && active.token !== token
      if (isLastCredentialWriter && !supersededByNewerConnect) {
        const restoreValue = this.deps.botById(botId) ? kept : null
        await this.deps.credentials.set(id, restoreValue).catch((error: unknown) => {
          this.deps.log(
            'warn',
            `Could not restore channel credentials after aborted connect (${id}): ${errorMessage(error)}`,
          )
        })
      }
    }

    try {
      // The plugin reads the credentials under test by a draft id, so a running connection is untouched.
      const draftId = newConnectionId()
      this.drafts.set(draftId, { pluginId: installed.pluginId, channelKey, botId, values })
      let result: TestResult
      try {
        result = await this.runTest(installed, draftId, botId, true)
      } finally {
        this.drafts.delete(draftId)
      }
      if (!result.ok) {
        throw new BotChannelError('test_failed', result.error ?? t('bot.channel.testFailed'))
      }
      const identity = result.identity
      if (!identity) throw new BotChannelError('test_failed', t('bot.channel.noIdentity'))

      // Re-check lifecycle state before touching the key store so an already cancelled/superseded
      // connect() aborts cleanly without writing credentials.
      validateActiveState()

      const takenBeforeSet = this.ownerOfIdentity(channelKey, identity.id, botId)
      if (takenBeforeSet) {
        const name = this.deps.botById(takenBeforeSet.botId)?.name ?? takenBeforeSet.botId
        throw new BotChannelError('duplicate', t('bot.channel.duplicate', { name }))
      }

      this.credentialWriteTokens.set(id, token)
      try {
        await this.deps.credentials.set(id, values)
      } catch (error) {
        if (this.credentialWriteTokens.get(id) === token) this.credentialWriteTokens.delete(id)
        throw new BotChannelError('unavailable', (error as Error).message)
      }

      // Re-read the latest connection and lifecycle state after credentials.set() settles.
      let state: {
        installed: InstalledBotChannel
        spec: PluginBotChannelConnectionDecl
        latest: StoredConnection | null
      }
      try {
        state = validateActiveState()
        const takenAfterSet = this.ownerOfIdentity(channelKey, identity.id, botId)
        if (takenAfterSet) {
          const name = this.deps.botById(takenAfterSet.botId)?.name ?? takenAfterSet.botId
          throw new BotChannelError('duplicate', t('bot.channel.duplicate', { name }))
        }
      } catch (error) {
        await cleanupWrittenCredentials()
        throw error
      }

      const at = this.now()
      let conn: StoredConnection
      if (state.latest) {
        conn = { ...state.latest, identity, ...withRoles(result.roles), updatedAt: at }
        // Another app sees other ids, so its owners have to pair again.
        const prevIdentity = state.latest.identity ?? existing?.identity ?? null
        if (prevIdentity && prevIdentity.id !== identity.id) {
          if (state.spec.ownerIdentity === 'connection') conn.owners = []
          this.ownerDmChats.delete(id)
        }
      } else {
        conn = {
          id,
          botId,
          channelKey,
          identity,
          owners: [],
          ...withRoles(result.roles),
          groups: {},
          createdAt: at,
          updatedAt: at,
        }
      }
      this.connections.set(id, conn)
      await this.persist()
      if (!isStillCurrent() || this.disposed || !this.connections.has(id)) {
        throw new BotChannelError(
          'unavailable',
          'Channel connection was disconnected or superseded before completing.',
        )
      }
      if (this.runningConnections.has(id)) await this.stopConnection(state.installed, id)
      if (!isStillCurrent() || this.disposed || !this.connections.has(id)) {
        throw new BotChannelError(
          'unavailable',
          'Channel connection was disconnected or superseded before completing.',
        )
      }
      await this.syncAll()
      if (!isStillCurrent() || this.disposed || !this.connections.has(id)) {
        throw new BotChannelError(
          'unavailable',
          'Channel connection was disconnected or superseded before completing.',
        )
      }
      return id
    } finally {
      if (this.activeConnects.get(pairKey)?.token === token) {
        this.activeConnects.delete(pairKey)
      }
      if (this.credentialWriteTokens.get(id) === token) {
        this.credentialWriteTokens.delete(id)
      }
    }
  }

  /** Stops a Bot's own connection and forgets it with its credentials and its own owners. */
  async disconnect(botId: string, channelKey: string): Promise<void> {
    this.activeConnects.delete(this.pairKey(botId, channelKey))
    const conn = this.connectionOf(botId, channelKey)
    if (!conn) return
    const installed = this.findInstalled(channelKey)
    const wasRunning = this.runningConnections.has(conn.id)
    this.forgetConnection(conn.id)
    if (installed && wasRunning) {
      await this.deliverStop(installed, conn.id)
    }
    await this.deps.credentials.set(conn.id, null)
    await this.persist()
    this.emitChanged()
  }

  /** Removes an owner from a Bot's connection; a `platform` owner is removed from every bot. */
  async unbindOwner(botId: string, channelKey: string, ownerId: string): Promise<void> {
    const conn = this.connectionOf(botId, channelKey)
    if (!conn) throw new BotChannelError('invalid', t('bot.channel.connectFirst'))
    const updated: StoredConnection = {
      ...conn,
      owners: conn.owners.filter((owner) => owner.id !== ownerId),
      updatedAt: this.now(),
    }
    this.connections.set(conn.id, updated)
    const shared = this.platformOwners.get(channelKey)
    if (shared) {
      const left = shared.filter((owner) => owner.id !== ownerId)
      if (left.length > 0) this.platformOwners.set(channelKey, left)
      else this.platformOwners.delete(channelKey)
    }
    const spec = this.findInstalled(channelKey)?.channel.connection
    if (spec) {
      for (const item of this.connections.values()) {
        // Recorded peers stay, so pairing again does not reopen the chats of those still unpaired.
        if (
          item.channelKey === channelKey &&
          this.ownersOf(item, spec).length === 0 &&
          !this.ownerDmChats.get(item.id)?.peers
        ) {
          this.ownerDmChats.delete(item.id)
        }
      }
    }
    await this.persist()
    this.emitChanged()
  }

  /** Restarts a shared channel if its config and Bots qualify it to run. */
  private async restartSharedChannel(channelKey: string): Promise<void> {
    if (this.disposed) return
    const installed = this.findInstalled(channelKey)
    if (!installed) return
    if (this.runningKeys.has(channelKey)) {
      this.runningKeys.delete(channelKey)
      await this.deliverStop(installed, null)
    }
    await this.syncAll()
  }

  /** Restarts every channel that should be running (e.g. after proxy settings change). */
  async restartRunningChannels(): Promise<void> {
    if (this.disposed) return
    const installed = new Map(
      this.deps.plugins.installedChannels().map((item) => [item.channelKey, item]),
    )
    for (const key of [...this.runningKeys]) {
      const item = installed.get(key)
      this.runningKeys.delete(key)
      if (item) await this.deliverStop(item, null)
    }
    for (const id of [...this.runningConnections]) {
      const conn = this.connections.get(id)
      const item = conn ? installed.get(conn.channelKey) : undefined
      if (item) await this.stopConnection(item, id)
      else this.runningConnections.delete(id)
    }
    await this.syncAll()
  }

  /** Reconciles running channels and connections against plugins, configs and Bots, one at a time. */
  syncAll(): Promise<void> {
    const run = this.syncChain.then(() => this.syncOnce())
    this.syncChain = run.catch((error: unknown) => {
      this.deps.log('warn', `Could not sync bot channels: ${(error as Error).message}`)
    })
    return this.syncChain
  }

  private async syncOnce(): Promise<void> {
    if (this.disposed) return
    const installedList = this.deps.plugins.installedChannels()
    const installedMap = new Map(installedList.map((item) => [item.channelKey, item]))
    const bots = this.deps.bots()

    for (const key of [...this.runningKeys]) {
      if (!installedMap.has(key)) {
        this.runningKeys.delete(key)
        this.runtimeStates.delete(key)
      }
    }

    for (const item of installedList) {
      const mode = botChannelMode(item.channel)
      if (mode === 'connections') await this.migrateSharedCredential(item)
      const key = item.channelKey
      const cfg = this.configOf(key)
      if (cfg.defaultBotId && !bots.some((b) => b.id === cfg.defaultBotId)) {
        this.configs.set(key, { ...cfg, defaultBotId: null })
      }
      const shouldRun =
        mode === 'shared' &&
        cfg.enabled &&
        item.missingRequiredSettings.length === 0 &&
        bots.some((b) => botAllowsSharedChannel(b, key, cfg.defaultBotId))

      if (shouldRun && !this.runningKeys.has(key)) {
        this.runningKeys.add(key)
        this.runtimeStates.set(key, this.runtime('connecting'))
        try {
          await this.deps.plugins.deliver(
            item.pluginId,
            botChannelTrigger(item.channel.id),
            PLUGIN_BOT_CHANNEL_EVENTS.start,
            { channel: item.channel.id },
          )
        } catch (error) {
          this.runningKeys.delete(key)
          this.runtimeStates.set(key, this.runtime('error', (error as Error).message))
        }
      } else if (!shouldRun && this.runningKeys.has(key)) {
        this.runningKeys.delete(key)
        this.runtimeStates.set(key, this.runtime('off'))
        await this.deliverStop(item, null)
      } else if (!shouldRun) {
        const cur = this.runtimeStates.get(key)
        if (cur && cur.state !== 'off') this.runtimeStates.set(key, this.runtime('off'))
      }
    }

    for (const conn of [...this.connections.values()]) {
      if (!this.connections.has(conn.id)) continue
      const item = installedMap.get(conn.channelKey)
      if (!item || botChannelMode(item.channel) !== 'connections') {
        if (this.runningConnections.has(conn.id)) {
          this.runningConnections.delete(conn.id)
          if (item) await this.deliverStop(item, conn.id)
        }
        this.runtimeStates.delete(conn.id)
        continue
      }
      const want = this.connectionShouldRun(conn, item)
      if (want && !this.runningConnections.has(conn.id)) {
        await this.startConnection(item, conn)
      } else if (!want && this.runningConnections.has(conn.id)) {
        await this.stopConnection(item, conn.id)
      }
    }

    this.emitChanged()
  }

  /**
   * Hands the credential an older plugin version shared between every Bot to one Bot, once: the
   * channel's default Bot, else the only Bot with the channel on. Paired owners carry over: every
   * owner of a `platform` channel, and to that Bot's connection for a `connection` channel.
   */
  private async migrateSharedCredential(item: InstalledBotChannel): Promise<void> {
    const key = item.channelKey
    const spec = item.channel.connection
    if (!spec || this.migrated.has(key) || !this.deps.credentials.loaded()) return
    const legacy = item.localSecrets ? undefined : this.deps.legacy
    const legacyValues = legacy ? legacy.read(item.pluginId, spec.fields) : {}
    if (legacyValues === null) return
    const cfg = this.configs.get(key)
    const bots = this.deps.bots()
    const target =
      (cfg?.defaultBotId ? bots.find((bot) => bot.id === cfg.defaultBotId) : undefined) ??
      (() => {
        const on = bots.filter((bot) => bot.channels?.[key]?.enabled === true)
        return on.length === 1 ? on[0] : undefined
      })()
    const values = declaredValues(spec.fields, legacyValues)
    const complete =
      Object.keys(values).length > 0 &&
      spec.fields.every((field) => !field.required || values[field.key])
    const at = this.now()
    const legacyOwners: BotChannelOwner[] = (cfg?.ownerIds ?? []).map((id) => ({
      id,
      label: id,
      pairedAt: at,
    }))
    let movedTo: string | null = null
    if (target && complete && !this.connectionOf(target.id, key)) {
      const id = newConnectionId()
      try {
        await this.deps.credentials.set(id, values)
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not move the ${key} credential to a Bot: ${(error as Error).message}`,
        )
        return
      }
      if (this.disposed || this.connectionOf(target.id, key) || !this.deps.botById(target.id)) {
        await this.deps.credentials.set(id, null).catch(() => {})
        return
      }
      this.activeConnects.delete(this.pairKey(target.id, key))
      this.connections.set(id, {
        id,
        botId: target.id,
        channelKey: key,
        identity: null,
        owners: spec.ownerIdentity === 'connection' ? legacyOwners : [],
        groups: parseGroups(undefined, cfg?.allowedChatIds ?? [], at),
        createdAt: at,
        updatedAt: at,
      })
      const dm = this.ownerDmChats.get(key)
      if (dm) this.ownerDmChats.set(id, dm)
      if (target.channels?.[key]?.enabled !== true) {
        await this.deps.enableChannel?.(target.id, key)
      }
      await legacy?.clear(item.pluginId, spec.fields).catch((error: unknown) => {
        this.deps.log(
          'warn',
          `Could not clear the shared ${key} credential: ${(error as Error).message}`,
        )
      })
      movedTo = target.id
    }
    if (spec.ownerIdentity === 'platform' && legacyOwners.length > 0) {
      let owners = this.platformOwners.get(key) ?? []
      for (const owner of legacyOwners) {
        if (!owners.some((item) => item.id === owner.id)) owners = [...owners, owner]
      }
      this.platformOwners.set(key, owners)
    }
    this.ownerDmChats.delete(key)
    this.migrated.set(key, { at, botId: movedTo })
    this.deps.log(
      'info',
      movedTo
        ? `Moved the shared ${key} credential to Bot ${movedTo}`
        : `No Bot took the shared ${key} credential`,
    )
    await this.persist()
  }

  /** Stops and forgets a deleted Bot's connections, credentials and default-Bot references. */
  async removeBot(botId: string): Promise<void> {
    this.invalidateBotConnects(botId)
    let changed = false
    for (const [key, cfg] of this.configs.entries()) {
      if (cfg.defaultBotId === botId) {
        this.configs.set(key, { ...cfg, defaultBotId: null })
        changed = true
      }
    }
    for (const conn of [...this.connections.values()]) {
      if (conn.botId !== botId) continue
      const item = this.findInstalled(conn.channelKey)
      const wasRunning = this.runningConnections.has(conn.id)
      this.forgetConnection(conn.id)
      if (item && wasRunning) await this.deliverStop(item, conn.id)
      await this.deps.credentials.set(conn.id, null).catch((error: unknown) => {
        this.deps.log('warn', `Could not clear a channel credential: ${(error as Error).message}`)
      })
      changed = true
    }
    this.proactiveBotHistory.delete(botId)
    for (const key of [...this.proactiveTargetHistory.keys()]) {
      if (key.startsWith(`${botId}\0`)) this.proactiveTargetHistory.delete(key)
    }
    if (changed) await this.persist()
    await this.syncAll()
  }

  /** 返回指定通道（或某 Bot 专属连接）最近一次出站回执失败的诊断摘要。 */
  lastReplyError(channelKey: string, botId?: string | null): string | null {
    if (botId) {
      const conn = this.connectionOf(botId, channelKey)
      if (conn) {
        const connErr = this.lastReplyErrors.get(conn.id)
        if (connErr) return connErr
      }
    }
    return this.lastReplyErrors.get(channelKey) ?? null
  }

  /** 记录出站回执失败摘要与可诊断告警日志。 */
  private recordReplyFailure(runtimeKey: string, context: string, reason: string): void {
    const clean = reason.trim().slice(0, MAX_REPLY_ERROR_CHARS) || 'unknown error'
    this.lastReplyErrors.set(runtimeKey, clean)
    this.deps.log('warn', `Outbound channel reply failed (${context}): ${clean}`)
  }

  /** Whether a channel's plugin sends the files of a message. */
  takesFiles(channelKey: string): boolean {
    const installed = this.findInstalled(channelKey)
    return installed !== undefined && this.outbox.takesFiles(installed)
  }

  /** Delivers an outbound reply, with its files, back to the originating channel plugin. */
  async sendReply(
    target: ChannelReplyTarget,
    payload: ChannelReplyPayload,
    files?: ChannelMessageFiles,
  ): Promise<boolean> {
    const installed = this.findInstalled(target.channelKey)
    if (!installed) {
      this.recordReplyFailure(
        target.channelKey,
        formatReplyContext(target, payload, null),
        'channel plugin is not installed or enabled',
      )
      return false
    }
    const mode = botChannelMode(installed.channel)
    if (mode === 'legacy') {
      this.recordReplyFailure(
        target.channelKey,
        formatReplyContext(target, payload, null),
        'legacy channel plugin requires update',
      )
      return false
    }
    let connection: string | null = null
    let runtimeKey = target.channelKey
    if (mode === 'connections') {
      const conn = this.connectionOf(target.botId, target.channelKey)
      if (!conn) {
        this.recordReplyFailure(
          target.channelKey,
          formatReplyContext(target, payload, null),
          `no connection of Bot ${target.botId} on ${target.channelKey}`,
        )
        return false
      }
      connection = conn.id
      runtimeKey = conn.id
    }
    const bot = this.deps.botById(target.botId)
    // Kettu already cut the text to length; the plugin is told which, as plugins have been.
    const replyMode =
      target.replyMode ??
      bot?.channels?.[target.channelKey]?.replyLength ??
      defaultReplyMode(installed)
    const context = formatReplyContext(target, payload, connection, replyMode)
    try {
      await this.outbox.reply(
        installed,
        {
          channel: installed.channel.id,
          ...(connection ? { connection } : {}),
          botId: target.botId,
          botName: bot?.name ?? 'Bot',
          botHandle: bot?.handle ?? 'bot',
          chatId: target.chatId,
          threadId: target.threadId ?? null,
          messageId: target.messageId ?? null,
          deliveryId: target.deliveryId ?? null,
          replyMode,
          payload,
        },
        files,
      )
      this.lastReplyErrors.delete(runtimeKey)
      return true
    } catch (error) {
      this.recordReplyFailure(runtimeKey, context, errorMessage(error))
      return false
    }
  }

  /** Notifies the originating external channel that an operation awaits approval in Kettu. */
  async notifyWaitingApproval(req: BotRequest): Promise<void> {
    const src = req.source
    if (src.kind !== 'channel' || !src.channelKey || !src.chatId) return
    const sent = await this.sendReply(
      {
        botId: req.botId,
        channelKey: src.channelKey,
        chatId: src.chatId,
        threadId: src.threadId ?? null,
        messageId: src.messageId ?? null,
        deliveryId: src.deliveryId ?? null,
      },
      {
        title: `Waiting for approval · ${req.projectName}`,
        body:
          'An action requires your approval in Kettu (Desktop or Mobile). ' +
          'Open Kettu to review and confirm.',
        status: 'waiting_user',
      },
    )
    if (!sent) {
      const reason = this.lastReplyError(src.channelKey, req.botId)
      this.deps.log(
        'warn',
        `Waiting-approval notice was not delivered for request ${req.id} (bot=${req.botId} channel=${src.channelKey} chat=${src.chatId})${reason ? `: ${reason}` : ''}`,
      )
    }
  }

  /** Sends a proactive alert to the owner's private chat with one of the Bot's channels. */
  async notifyOwnerAlert(botId: string, title: string, body: string): Promise<boolean> {
    const bot = this.deps.botById(botId)
    if (!bot || bot.paused) return false
    let attempted = 0
    for (const item of this.deps.plugins.installedChannels()) {
      const mode = botChannelMode(item.channel)
      let dm: { channelKey: string; chatId: string } | undefined
      if (mode === 'connections') {
        const conn = this.connectionOf(botId, item.channelKey)
        if (!conn || !this.runningConnections.has(conn.id)) continue
        dm = this.ownerDmOf(item, conn)
      } else if (mode === 'shared') {
        const cfg = this.configOf(item.channelKey)
        if (!cfg.enabled || !botAllowsSharedChannel(bot, item.channelKey, cfg.defaultBotId))
          continue
        dm = this.ownerDmChats.get(item.channelKey)
      }
      if (!dm) continue
      attempted++
      const ok = await this.sendReply(
        { botId, channelKey: item.channelKey, chatId: dm.chatId },
        { title, body, status: 'failed' },
      )
      if (ok) return true
    }
    if (attempted > 0) {
      this.deps.log(
        'warn',
        `Owner alert "${title}" for Bot ${botId} could not be delivered on any active channel (${attempted} attempted)`,
      )
    }
    return false
  }

  /**
   * Lists verified paired owner direct chats and allowlisted/joined group chats for `botId`.
   * Excludes legacy channels, unapproved (`asking` / `declined`) groups, and groups on private Bots.
   */
  listPairedTargets(botId: string, knownChats: readonly BotChat[] = []): ChannelPairedTarget[] {
    const bot = this.deps.botById(botId)
    if (!bot) return []
    const targets: ChannelPairedTarget[] = []
    const openChannelChats = knownChats.filter(
      (chat) => chat.kind === 'channel' && !chat.archived && chat.channel !== undefined,
    )
    for (const item of this.deps.plugins.installedChannels()) {
      const mode = botChannelMode(item.channel)
      if (mode === 'legacy') continue
      const channelKey = item.channelKey
      const channelTitle = pluginText(item.channel.title, item.pluginTitle, this.deps.locale())
      const channelShortLabel = defaultShortLabel(item)
      const caps = item.channel.capabilities ?? {}
      const usesPairing = caps.pairing !== false
      const proactiveSend = typeof caps.proactiveSend === 'boolean' ? caps.proactiveSend : null

      if (mode === 'connections') {
        const spec = item.channel.connection!
        const conn = this.connectionOf(botId, channelKey)
        if (!conn) continue
        const owners = this.ownersOf(conn, spec)
        if (usesPairing && owners.length === 0) continue
        const active = this.runningConnections.has(conn.id)
        const sendAs = conn.identity?.label ?? null
        const seen = new Set<string>()

        if (caps.direct !== false) {
          const dm = this.ownerDmOf(item, conn)
          if (dm && dm.channelKey === channelKey) {
            seen.add(dm.chatId)
            const matched = openChannelChats.find(
              (chat) =>
                chat.channel!.channelKey === channelKey && chat.channel!.chatId === dm.chatId,
            )
            targets.push({
              botId,
              channelKey,
              channelId: item.channel.id,
              channelTitle,
              channelShortLabel,
              connectionId: conn.id,
              sendAs,
              chatId: dm.chatId,
              threadId: null,
              ...this.dmPeerOf(conn.id, dm.chatId, owners, matched),
              isDirect: true,
              active,
              proactiveSend,
            })
          }
          for (const chat of openChannelChats) {
            const info = chat.channel!
            if (
              info.channelKey !== channelKey ||
              info.direct !== true ||
              (info.connectionId && info.connectionId !== conn.id) ||
              seen.has(info.chatId) ||
              this.isUnpairedDm(item, conn, info.chatId)
            ) {
              continue
            }
            seen.add(info.chatId)
            targets.push({
              botId,
              channelKey,
              channelId: item.channel.id,
              channelTitle,
              channelShortLabel,
              connectionId: conn.id,
              sendAs,
              chatId: info.chatId,
              threadId: null,
              ...this.dmPeerOf(conn.id, info.chatId, owners, chat),
              isDirect: true,
              active,
              proactiveSend,
            })
          }
        }

        if (!isBotPrivate(bot) && caps.group !== false) {
          for (const [chatId, group] of Object.entries(conn.groups)) {
            if (group.state !== 'joined' || seen.has(chatId)) continue
            seen.add(chatId)
            const matched = openChannelChats.find(
              (chat) => chat.channel!.channelKey === channelKey && chat.channel!.chatId === chatId,
            )
            targets.push({
              botId,
              channelKey,
              channelId: item.channel.id,
              channelTitle,
              channelShortLabel,
              connectionId: conn.id,
              sendAs,
              chatId,
              threadId: ownThread(item, chatId, openChannelChats),
              chatTitle: group.title || matched?.channel?.chatTitle || chatId,
              isDirect: false,
              active,
              proactiveSend,
            })
          }
        }
        continue
      }

      const cfg = this.configOf(channelKey)
      if (!cfg.enabled || !botAllowsSharedChannel(bot, channelKey, cfg.defaultBotId)) continue
      if (usesPairing && cfg.ownerIds.length === 0) continue
      const active = this.runningKeys.has(channelKey)
      const seen = new Set<string>()

      if (caps.direct === true) {
        const dm = this.ownerDmChats.get(channelKey)
        if (dm && dm.channelKey === channelKey) {
          seen.add(dm.chatId)
          targets.push({
            botId,
            channelKey,
            channelId: item.channel.id,
            channelTitle,
            channelShortLabel,
            connectionId: null,
            sendAs: null,
            chatId: dm.chatId,
            threadId: null,
            chatTitle: null,
            isDirect: true,
            active,
            proactiveSend,
          })
        }
      }

      if (caps.group === true && cfg.allowGroupMention) {
        for (const chatId of cfg.allowedChatIds) {
          if (!chatId || seen.has(chatId)) continue
          seen.add(chatId)
          targets.push({
            botId,
            channelKey,
            channelId: item.channel.id,
            channelTitle,
            channelShortLabel,
            connectionId: null,
            sendAs: null,
            chatId,
            threadId: null,
            chatTitle: chatId,
            isDirect: false,
            active,
            proactiveSend,
          })
        }
      }
    }
    return targets.map((target) => ({
      ...target,
      ...sendBlock(this.findInstalled(target.channelKey), target),
    }))
  }

  /** Returns recent secret-free proactive outbound audit records, optionally filtered by `botId`. */
  recentOutboundAudit(botId?: string): ChannelOutboundAuditEntry[] {
    const list = botId
      ? this.outboundAudit.filter((entry) => entry.botId === botId)
      : this.outboundAudit
    return list.map((entry) => ({ ...entry }))
  }

  /**
   * Proactively pushes an outbound message to a verified paired/allowlisted target via the
   * Tier 2 `botChannel.send` hook, enforcing allowlist, anti-abuse rate limits, unsupported-plugin
   * fallback, and mandatory audit logging.
   */
  async sendProactive(params: {
    botId: string
    channelKey: string
    chatId: string
    threadId?: string | null
    payload: ChannelOutboundPayload
    files?: ChannelMessageFiles
    callerSessionId?: string | null
    knownChats?: readonly BotChat[]
  }): Promise<ChannelSendResult> {
    const rawChannelKey = typeof params.channelKey === 'string' ? params.channelKey.trim() : ''
    const rawChatId = typeof params.chatId === 'string' ? params.chatId.trim() : ''
    const rawThreadId =
      params.threadId === undefined || params.threadId === null
        ? null
        : typeof params.threadId === 'string'
          ? params.threadId.trim() || null
          : ''
    const rawBody = typeof params.payload?.body === 'string' ? params.payload.body.trim() : ''
    const rawTitle =
      params.payload?.title === undefined
        ? undefined
        : typeof params.payload.title === 'string'
          ? params.payload.title.trim() || undefined
          : null
    const rawMeta =
      params.payload?.meta === undefined
        ? undefined
        : typeof params.payload.meta === 'string'
          ? params.payload.meta.trim() || undefined
          : null
    const callerSessionId = shortString(params.callerSessionId, 200)

    const auditAndFail = (
      code: ChannelSendErrorCode,
      error: string,
      opts?: {
        target?: ChannelPairedTarget
        unsupported?: boolean
        retryAfterSeconds?: number
        isDirect?: boolean | null
        threadId?: string | null
      },
    ): ChannelSendResult => {
      const auditId = this.recordOutboundAudit({
        botId: params.botId || 'unknown',
        channelKey: rawChannelKey || 'unknown',
        chatId: rawChatId || 'unknown',
        threadId: opts?.threadId ?? rawThreadId,
        isDirect: opts?.isDirect ?? opts?.target?.isDirect ?? null,
        callerSessionId,
        title: typeof rawTitle === 'string' ? rawTitle : undefined,
        body: rawBody,
        files: params.files,
        ok: false,
        messageId: null,
        code,
        error,
      })
      return {
        ok: false,
        messageId: null,
        code,
        error,
        ...(opts?.unsupported ? { unsupported: true } : {}),
        ...(opts?.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: opts.retryAfterSeconds }
          : {}),
        ...(opts?.target ? { target: opts.target } : {}),
        auditId,
      }
    }

    if (!rawChannelKey || rawChannelKey.length > 300 || hasControlChars(rawChannelKey)) {
      return auditAndFail('invalid', 'channelKey must be a valid plugin channel key.')
    }
    if (!rawChatId || rawChatId.length > 200 || hasControlChars(rawChatId)) {
      return auditAndFail('invalid', 'chatId must be a non-empty target chat identifier.')
    }
    if (
      rawThreadId !== null &&
      (rawThreadId === '' || rawThreadId.length > 200 || hasControlChars(rawThreadId))
    ) {
      return auditAndFail('invalid', 'threadId must be a non-empty string up to 200 characters.')
    }
    if (!rawBody) {
      return auditAndFail('invalid', 'body must be a non-empty message string.')
    }
    if (rawBody.length > BOT_CHANNEL_SEND_MAX_BODY_CHARS) {
      return auditAndFail(
        'invalid',
        `body must be at most ${BOT_CHANNEL_SEND_MAX_BODY_CHARS} characters.`,
      )
    }
    if (
      rawTitle === null ||
      (rawTitle !== undefined && rawTitle.length > BOT_CHANNEL_SEND_MAX_TITLE_CHARS)
    ) {
      return auditAndFail(
        'invalid',
        `title must be a string of at most ${BOT_CHANNEL_SEND_MAX_TITLE_CHARS} characters.`,
      )
    }
    if (
      rawMeta === null ||
      (rawMeta !== undefined && rawMeta.length > BOT_CHANNEL_SEND_MAX_META_CHARS)
    ) {
      return auditAndFail(
        'invalid',
        `meta must be a string of at most ${BOT_CHANNEL_SEND_MAX_META_CHARS} characters.`,
      )
    }
    if (this.disposed) {
      return auditAndFail('not_connected', 'Bot channel manager is stopped.')
    }

    const bot = this.deps.botById(params.botId)
    if (!bot) {
      return auditAndFail('invalid', `Bot "${params.botId}" was not found.`)
    }
    if (bot.paused) {
      return auditAndFail(
        'paused',
        `Bot "${bot.name}" (@${bot.handle}) is paused and cannot send proactive channel messages.`,
      )
    }

    const installed = this.findInstalled(rawChannelKey)
    if (!installed) {
      return auditAndFail(
        'not_installed',
        `Bot channel "${rawChannelKey}" is not installed or enabled.`,
      )
    }
    const mode = botChannelMode(installed.channel)
    if (mode === 'legacy') {
      return auditAndFail('needs_update', t('bot.channel.needsUpdate'))
    }

    const resolved = this.verifyProactiveTarget(
      bot,
      installed,
      rawChatId,
      rawThreadId,
      params.knownChats ?? [],
    )
    if (!resolved.ok) {
      return auditAndFail(resolved.code, resolved.error, { isDirect: resolved.isDirect ?? null })
    }
    const { target, runtimeKey, connectionId } = resolved

    if (installed.channel.capabilities?.proactiveSend === false) {
      return auditAndFail(
        'unsupported',
        `Channel "${target.channelTitle}" does not support proactive outbound messaging (botChannel.send).`,
        { target, unsupported: true, threadId: target.threadId },
      )
    }

    const rate = this.reserveProactiveRateSlot(bot.id, target.channelKey, target.chatId)
    if (!rate.ok) {
      return auditAndFail('rate_limited', rate.error, {
        target,
        retryAfterSeconds: rate.retryAfterSeconds,
        threadId: target.threadId,
      })
    }

    const cleanPayload: ChannelOutboundPayload = {
      ...(rawTitle ? { title: rawTitle } : {}),
      body: rawBody,
      ...(rawMeta ? { meta: rawMeta } : {}),
    }
    const eventPayload = {
      channel: installed.channel.id,
      ...(connectionId ? { connection: connectionId } : {}),
      botId: bot.id,
      botName: bot.name,
      botHandle: bot.handle,
      chatId: target.chatId,
      threadId: target.threadId,
      isDirect: target.isDirect,
      payload: cleanPayload,
    }

    let reply: PluginHookReply
    try {
      reply = await this.outbox.send(installed, eventPayload, params.files)
    } catch (error) {
      const msg = errorMessage(error).slice(0, MAX_REPLY_ERROR_CHARS)
      this.lastReplyErrors.set(runtimeKey, msg)
      return auditAndFail('plugin_error', msg, { target, threadId: target.threadId })
    }

    const answer = reply.answers.find(isRecord)
    if (!answer) {
      if (reply.errors.length > 0) {
        const msg = reply.errors[0]!.trim().slice(0, MAX_REPLY_ERROR_CHARS) || 'Plugin hook failed.'
        this.lastReplyErrors.set(runtimeKey, msg)
        return auditAndFail('plugin_error', msg, { target, threadId: target.threadId })
      }
      // Existing channel plugins that do not register a `botChannel.send` listener return no record.
      rate.release()
      return auditAndFail(
        'unsupported',
        `Channel "${target.channelTitle}" does not implement proactive outbound messaging (botChannel.send) yet.`,
        { target, unsupported: true, threadId: target.threadId },
      )
    }

    if (answer.ok === true) {
      const messageId = parsePluginMessageId(answer.messageId)
      this.lastReplyErrors.delete(runtimeKey)
      const auditId = this.recordOutboundAudit({
        botId: bot.id,
        channelKey: target.channelKey,
        chatId: target.chatId,
        threadId: target.threadId,
        isDirect: target.isDirect,
        callerSessionId,
        title: rawTitle,
        body: rawBody,
        files: params.files,
        ok: true,
        messageId,
      })
      return { ok: true, messageId, target, auditId }
    }

    if (answer.ok === false) {
      const pluginCode = shortString(answer.code, 64)
      const msg =
        shortString(answer.error, MAX_REPLY_ERROR_CHARS) ??
        `Channel "${target.channelTitle}" failed to deliver the message.`
      if (pluginCode === 'unsupported') {
        rate.release()
        return auditAndFail('unsupported', msg, {
          target,
          unsupported: true,
          threadId: target.threadId,
        })
      }
      this.lastReplyErrors.set(runtimeKey, msg)
      return auditAndFail('delivery_failed', msg, { target, threadId: target.threadId })
    }

    const msg = 'Channel plugin returned an invalid botChannel.send result (missing boolean ok).'
    this.lastReplyErrors.set(runtimeKey, msg)
    return auditAndFail('plugin_error', msg, { target, threadId: target.threadId })
  }

  /**
   * Authoritatively verifies that `(bot, installed, chatId)` is a paired owner direct chat or an
   * allowlisted/joined group chat for proactive delivery, deriving `isDirect` from host state.
   */
  private verifyProactiveTarget(
    bot: Bot,
    installed: InstalledBotChannel,
    chatId: string,
    requestedThreadId: string | null,
    knownChats: readonly BotChat[],
  ):
    | { ok: true; target: ChannelPairedTarget; runtimeKey: string; connectionId: string | null }
    | { ok: false; code: ChannelSendErrorCode; error: string; isDirect?: boolean } {
    const channelKey = installed.channelKey
    const mode = botChannelMode(installed.channel)
    const caps = installed.channel.capabilities ?? {}
    const usesPairing = caps.pairing !== false
    const channelTitle = pluginText(
      installed.channel.title,
      installed.pluginTitle,
      this.deps.locale(),
    )
    const channelShortLabel = defaultShortLabel(installed)
    const proactiveSend = typeof caps.proactiveSend === 'boolean' ? caps.proactiveSend : null
    const openChannelChats = knownChats.filter(
      (chat) => chat.kind === 'channel' && !chat.archived && chat.channel !== undefined,
    )

    if (mode === 'connections') {
      const spec = installed.channel.connection!
      const conn = this.connectionOf(bot.id, channelKey)
      if (!conn || !this.runningConnections.has(conn.id)) {
        return {
          ok: false,
          code: 'not_connected',
          error: `Bot "${bot.name}" does not have an active connection on "${channelTitle}".`,
        }
      }
      const owners = this.ownersOf(conn, spec)
      if (usesPairing && owners.length === 0) {
        return {
          ok: false,
          code: 'not_paired',
          error: `No owner is paired on "${channelTitle}" for Bot "${bot.name}". Pair with /pair first.`,
        }
      }
      if (this.isUnpairedDm(installed, conn, chatId)) {
        return {
          ok: false,
          code: 'not_paired',
          error: `The owner of private chat "${chatId}" on "${channelTitle}" is no longer paired with Bot "${bot.name}".`,
          isDirect: true,
        }
      }
      const dm = this.ownerDmOf(installed, conn)
      const matchedDirectChat = openChannelChats.find(
        (chat) =>
          chat.channel!.channelKey === channelKey &&
          chat.channel!.chatId === chatId &&
          chat.channel!.direct === true &&
          (!chat.channel!.connectionId || chat.channel!.connectionId === conn.id),
      )
      const isPairedDm =
        caps.direct !== false &&
        ((dm !== undefined && dm.channelKey === channelKey && dm.chatId === chatId) ||
          matchedDirectChat !== undefined)

      if (isPairedDm) {
        if (requestedThreadId !== null) {
          return {
            ok: false,
            code: 'invalid',
            error: 'threadId cannot be specified when sending to a direct owner chat.',
            isDirect: true,
          }
        }
        return {
          ok: true,
          runtimeKey: conn.id,
          connectionId: conn.id,
          target: {
            botId: bot.id,
            channelKey,
            channelId: installed.channel.id,
            channelTitle,
            channelShortLabel,
            connectionId: conn.id,
            sendAs: conn.identity?.label ?? null,
            chatId,
            threadId: null,
            ...this.dmPeerOf(conn.id, chatId, owners, matchedDirectChat),
            isDirect: true,
            active: true,
            proactiveSend,
          },
        }
      }

      const group = conn.groups[chatId]
      if (isBotPrivate(bot)) {
        return {
          ok: false,
          code: 'private_bot',
          error: `Private Bot "${bot.name}" can only send proactive messages to paired private chats.`,
          isDirect: false,
        }
      }
      if (caps.group === false || !group || group.state !== 'joined') {
        return {
          ok: false,
          code: 'target_not_allowed',
          error: `Target chat "${chatId}" on "${channelTitle}" is not a paired owner DM or an approved/joined group for Bot "${bot.name}".`,
          isDirect: false,
        }
      }
      const matchedGroupChat = openChannelChats.find(
        (chat) => chat.channel!.channelKey === channelKey && chat.channel!.chatId === chatId,
      )
      return {
        ok: true,
        runtimeKey: conn.id,
        connectionId: conn.id,
        target: {
          botId: bot.id,
          channelKey,
          channelId: installed.channel.id,
          channelTitle,
          channelShortLabel,
          connectionId: conn.id,
          sendAs: conn.identity?.label ?? null,
          chatId,
          threadId: requestedThreadId ?? ownThread(installed, chatId, openChannelChats),
          chatTitle: group.title || matchedGroupChat?.channel?.chatTitle || chatId,
          isDirect: false,
          active: true,
          proactiveSend,
        },
      }
    }

    if (isBotPrivate(bot)) {
      return {
        ok: false,
        code: 'private_bot',
        error: `Private Bot "${bot.name}" cannot use shared channel "${channelTitle}".`,
      }
    }
    const cfg = this.configOf(channelKey)
    if (
      !cfg.enabled ||
      !this.runningKeys.has(channelKey) ||
      !botAllowsSharedChannel(bot, channelKey, cfg.defaultBotId)
    ) {
      return {
        ok: false,
        code: 'not_connected',
        error: `Shared channel "${channelTitle}" is not active for Bot "${bot.name}".`,
      }
    }
    if (usesPairing && cfg.ownerIds.length === 0) {
      return {
        ok: false,
        code: 'not_paired',
        error: `No owner is paired on shared channel "${channelTitle}". Pair with /pair first.`,
      }
    }
    const dm = this.ownerDmChats.get(channelKey)
    if (caps.direct === true && dm && dm.channelKey === channelKey && dm.chatId === chatId) {
      if (requestedThreadId !== null) {
        return {
          ok: false,
          code: 'invalid',
          error: 'threadId cannot be specified when sending to a direct owner chat.',
          isDirect: true,
        }
      }
      return {
        ok: true,
        runtimeKey: channelKey,
        connectionId: null,
        target: {
          botId: bot.id,
          channelKey,
          channelId: installed.channel.id,
          channelTitle,
          channelShortLabel,
          connectionId: null,
          sendAs: null,
          chatId,
          threadId: null,
          chatTitle: null,
          isDirect: true,
          active: true,
          proactiveSend,
        },
      }
    }
    if (caps.group === true && cfg.allowGroupMention && cfg.allowedChatIds.includes(chatId)) {
      return {
        ok: true,
        runtimeKey: channelKey,
        connectionId: null,
        target: {
          botId: bot.id,
          channelKey,
          channelId: installed.channel.id,
          channelTitle,
          channelShortLabel,
          connectionId: null,
          sendAs: null,
          chatId,
          threadId: requestedThreadId,
          chatTitle: chatId,
          isDirect: false,
          active: true,
          proactiveSend,
        },
      }
    }
    return {
      ok: false,
      code: 'target_not_allowed',
      error: `Target chat "${chatId}" on "${channelTitle}" is not a paired owner DM or allowlisted chat.`,
    }
  }

  /**
   * Checks and synchronously reserves both per-target and per-Bot sliding-window rate-limit slots.
   * Callers invoke `release()` only when the plugin reports `unsupported` (nothing went on the wire).
   */
  private reserveProactiveRateSlot(
    botId: string,
    channelKey: string,
    chatId: string,
  ): { ok: true; release: () => void } | { ok: false; error: string; retryAfterSeconds: number } {
    const now = this.now()
    const targetKey = `${botId}\0${channelKey}\0${chatId}`
    const targetCutoff = now - BOT_CHANNEL_SEND_TARGET_WINDOW_MS
    const targetList = (this.proactiveTargetHistory.get(targetKey) ?? []).filter(
      (item) => item.at > targetCutoff,
    )
    if (targetList.length >= BOT_CHANNEL_SEND_TARGET_MAX) {
      this.proactiveTargetHistory.set(targetKey, targetList)
      const oldest = targetList[0]!.at
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + BOT_CHANNEL_SEND_TARGET_WINDOW_MS - now) / 1000),
      )
      return {
        ok: false,
        retryAfterSeconds,
        error:
          `Rate limit exceeded for target chat "${chatId}" (max ${BOT_CHANNEL_SEND_TARGET_MAX} proactive sends per ` +
          `${Math.round(BOT_CHANNEL_SEND_TARGET_WINDOW_MS / 1000)}s). Try again in ${retryAfterSeconds}s.`,
      }
    }

    const botCutoff = now - BOT_CHANNEL_SEND_BOT_WINDOW_MS
    const botList = (this.proactiveBotHistory.get(botId) ?? []).filter(
      (item) => item.at > botCutoff,
    )
    if (botList.length >= BOT_CHANNEL_SEND_BOT_MAX) {
      this.proactiveBotHistory.set(botId, botList)
      const oldest = botList[0]!.at
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + BOT_CHANNEL_SEND_BOT_WINDOW_MS - now) / 1000),
      )
      return {
        ok: false,
        retryAfterSeconds,
        error:
          `Rate limit exceeded for Bot "${botId}" (max ${BOT_CHANNEL_SEND_BOT_MAX} proactive sends per ` +
          `${Math.round(BOT_CHANNEL_SEND_BOT_WINDOW_MS / 60_000)} minutes). Try again in ${retryAfterSeconds}s.`,
      }
    }

    const token = newOutboundAuditId()
    targetList.push({ at: now, token })
    botList.push({ at: now, token })
    this.proactiveTargetHistory.set(targetKey, targetList)
    this.proactiveBotHistory.set(botId, botList)
    return {
      ok: true,
      release: () => {
        const curTarget = this.proactiveTargetHistory.get(targetKey)
        if (curTarget) {
          const next = curTarget.filter((item) => item.token !== token)
          if (next.length > 0) this.proactiveTargetHistory.set(targetKey, next)
          else this.proactiveTargetHistory.delete(targetKey)
        }
        const curBot = this.proactiveBotHistory.get(botId)
        if (curBot) {
          const next = curBot.filter((item) => item.token !== token)
          if (next.length > 0) this.proactiveBotHistory.set(botId, next)
          else this.proactiveBotHistory.delete(botId)
        }
      },
    }
  }

  private recordOutboundAudit(input: {
    botId: string
    channelKey: string
    chatId: string
    threadId: string | null
    isDirect: boolean | null
    callerSessionId: string | null
    title?: string
    body: string
    files?: ChannelMessageFiles
    ok: boolean
    messageId: string | null
    code?: ChannelSendErrorCode
    error?: string
  }): string {
    const id = newOutboundAuditId()
    const bodyPreview = cutText(input.body.replace(/\s+/g, ' '), AUDIT_PREVIEW_CHARS)
    const titlePreview = input.title
      ? cutText(input.title.replace(/\s+/g, ' '), AUDIT_PREVIEW_CHARS)
      : undefined
    const entry: ChannelOutboundAuditEntry = {
      id,
      at: this.now(),
      botId: input.botId,
      channelKey: input.channelKey,
      chatId: input.chatId,
      threadId: input.threadId,
      isDirect: input.isDirect,
      callerSessionId: input.callerSessionId,
      ...(titlePreview ? { titlePreview } : {}),
      bodyPreview,
      bodyChars: input.body.length,
      ...(input.files ? { files: auditedFiles(input.files) } : {}),
      ok: input.ok,
      messageId: input.messageId,
      ...(input.code ? { code: input.code } : {}),
      ...(input.error ? { error: input.error.slice(0, MAX_REPLY_ERROR_CHARS) } : {}),
    }
    this.outboundAudit.push(entry)
    if (this.outboundAudit.length > BOT_CHANNEL_OUTBOUND_AUDIT_LIMIT) {
      this.outboundAudit.splice(0, this.outboundAudit.length - BOT_CHANNEL_OUTBOUND_AUDIT_LIMIT)
    }
    void this.persist()
    const ctx = [
      `audit=${id}`,
      `bot=${entry.botId}`,
      `channel=${entry.channelKey}`,
      `chat=${entry.chatId}`,
      ...(entry.threadId ? [`thread=${entry.threadId}`] : []),
      ...(entry.isDirect !== null ? [`direct=${entry.isDirect}`] : []),
      ...(entry.callerSessionId ? [`caller=${entry.callerSessionId}`] : []),
      ...(entry.messageId ? [`messageId=${entry.messageId}`] : []),
      `chars=${entry.bodyChars}`,
      ...(entry.files ? [`files=${entry.files.sent.length}/${entry.files.asked}`] : []),
    ].join(' ')
    if (entry.ok) {
      this.deps.log('info', `Proactive bot channel message sent (${ctx})`)
    } else {
      this.deps.log(
        'warn',
        `Proactive bot channel message rejected/failed (${ctx} code=${entry.code ?? 'failed'}): ${entry.error ?? 'unknown error'}`,
      )
    }
    return id
  }

  // ---------------------------------------------------------------------------
  // Plugin API bridge handlers (`bots.list`, `bots.channelStatus`, `bots.inbound`, `bots.credentials`)
  // ---------------------------------------------------------------------------

  handlePluginList(
    pluginId: string,
    rawOptions: unknown,
  ): {
    bots: {
      id: string
      handle: string
      name: string
      paused: boolean
      isDefault: boolean
      replyMode: BotChannelReplyMode | null
      scope: string[]
    }[]
    defaultBotId: string | null
    /** This Kettu reads a message's `key`, `role` and `fromBot`. */
    roles: true
  } {
    const channelId = this.requireChannelId(pluginId, rawOptions)
    const key = botChannelKey(pluginId, channelId)
    const installed = this.findInstalled(key)!
    const cfg = this.configOf(key)
    const summary = (b: Bot) => {
      const binding = b.channels?.[key]
      return {
        id: b.id,
        handle: b.handle,
        name: b.name,
        paused: b.paused,
        isDefault: cfg.defaultBotId === b.id,
        replyMode: binding?.replyMode ?? null,
        scope: binding?.scope ?? [],
      }
    }
    if (botChannelMode(installed.channel) === 'connections') {
      const only = isRecord(rawOptions) ? shortString(rawOptions.connection, 100) : null
      const bots = [...this.connections.values()]
        .filter((conn) => conn.channelKey === key && (!only || conn.id === only))
        .flatMap((conn) => {
          const bot = this.deps.botById(conn.botId)
          return bot ? [summary(bot)] : []
        })
      return { bots, defaultBotId: null, roles: true }
    }
    const bots = this.deps
      .bots()
      .filter((b) => botAllowsSharedChannel(b, key, cfg.defaultBotId))
      .map(summary)
    return { bots, defaultBotId: cfg.defaultBotId, roles: true }
  }

  handlePluginStatus(pluginId: string, rawOptions: unknown): null {
    const channelId = this.requireChannelId(pluginId, rawOptions)
    const o = rawOptions as Record<string, unknown>
    const state = o.state as BotChannelConnectionState
    if (!VALID_STATES.has(state)) {
      throw new Error('state must be off, connecting, connected, reconnecting or error')
    }
    const detail =
      o.detail === undefined || o.detail === null
        ? null
        : typeof o.detail === 'string'
          ? o.detail.slice(0, 260)
          : null
    const key = botChannelKey(pluginId, channelId)
    let runtimeKey = key
    if (o.connection !== undefined) {
      const conn = typeof o.connection === 'string' ? this.connections.get(o.connection) : undefined
      // A connection stopped or removed a moment ago may still report; that is not an error.
      if (!conn || conn.channelKey !== key || !this.runningConnections.has(conn.id)) return null
      runtimeKey = conn.id
      const identity = parseIdentity(o.identity)
      if (
        identity &&
        (conn.identity?.id !== identity.id || conn.identity.label !== identity.label)
      ) {
        this.connections.set(conn.id, { ...conn, identity, updatedAt: this.now() })
        void this.persist()
      }
      const roles = reportedRoles(o.roles)
      const latest = this.connections.get(conn.id)
      if (roles && latest && JSON.stringify(roles) !== JSON.stringify(latest.roles)) {
        this.connections.set(conn.id, { ...latest, roles, updatedAt: this.now() })
        void this.persist()
      }
    }
    const prev = this.runtimeStates.get(runtimeKey)
    this.runtimeStates.set(runtimeKey, {
      state,
      detail,
      connectedAt:
        state === 'connected' ? (prev?.connectedAt ?? this.now()) : (prev?.connectedAt ?? null),
      conflict: state === 'connected' ? false : o.conflict === true,
    })
    this.emitChanged()
    return null
  }

  /** A connection's credentials, for the plugin whose channel it is on; credentials under test too. */
  handlePluginCredentials(pluginId: string, rawOptions: unknown): Record<string, string> {
    const channelId = this.requireChannelId(pluginId, rawOptions)
    const key = botChannelKey(pluginId, channelId)
    const installed = this.findInstalled(key)!
    const fields = installed.channel.connection?.fields ?? []
    const id = isRecord(rawOptions) ? rawOptions.connection : undefined
    if (typeof id !== 'string') throw new Error('options.connection must be a connection id')
    const draft = this.drafts.get(id)
    if (draft) {
      if (draft.channelKey !== key) throw new Error('Unknown connection')
      return declaredValues(fields, draft.values)
    }
    const conn = this.connections.get(id)
    if (!conn || conn.channelKey !== key) throw new Error('Unknown connection')
    return declaredValues(fields, this.deps.credentials.get(conn.id))
  }

  async handlePluginInbound(
    pluginId: string,
    rawMessage: unknown,
  ): Promise<{
    accepted: boolean
    action: 'routed' | 'paired' | 'command' | 'ignored' | 'deduped'
    botId?: string
    reason?: string
  }> {
    if (!isRecord(rawMessage)) throw new Error('Inbound message must be an object')
    const channelId = this.requireChannelId(pluginId, rawMessage)
    const key = botChannelKey(pluginId, channelId)
    const installed = this.findInstalled(key)
    if (!installed) {
      return { accepted: false, action: 'ignored', reason: 'Channel is not active' }
    }
    const mode = botChannelMode(installed.channel)
    if (mode === 'legacy') {
      return { accepted: false, action: 'ignored', reason: 'The plugin must be updated' }
    }

    const dedupId = this.requireString(rawMessage, 'dedupId', 200)
    const chatId = this.requireString(rawMessage, 'chatId', 200)
    const senderId = this.requireString(rawMessage, 'senderId', 200)
    const senderLabel = this.requireString(rawMessage, 'senderLabel', 120)
    const { text, truncated: textTruncated } = parseInboundText(rawMessage.text)
    const isDirect = rawMessage.isDirect === true
    const threadId = shortString(rawMessage.threadId, 200)
    const messageId = shortString(rawMessage.messageId, 200)
    const deliveryId = shortString(rawMessage.deliveryId, 200)
    const externalUrl = shortString(rawMessage.externalUrl, 500)
    const scope = shortString(rawMessage.scope, 200)
    const chatTitle = isDirect
      ? privateChatTitle(rawMessage.chatTitle)
      : shortString(rawMessage.chatTitle, 200)
    const quoted = parseQuotedMessage(rawMessage.quoted)
    const { files, dropped: droppedFiles } = parseInboundFiles(rawMessage.files)
    // Two Bots in one group would answer each other without end.
    const own = [...this.connections.values()].some(
      (conn) => conn.channelKey === key && conn.identity?.id === senderId,
    )
    if (rawMessage.fromBot === true || own) {
      return { accepted: false, action: 'ignored', reason: 'Bots are not answered' }
    }
    const fields: InboundFields = {
      ...inboundMarks(rawMessage),
      ...(files.length > 0 ? { files } : {}),
      ...(textTruncated ? { textTruncated: true } : {}),
      ...(droppedFiles > 0 ? { droppedFiles } : {}),
      dedupId,
      chatId,
      senderId,
      senderLabel,
      text,
      isDirect,
      threadId,
      messageId,
      deliveryId,
      externalUrl,
      scope,
      chatTitle,
      quoted,
    }
    if (mode === 'connections') {
      return this.inboundOnConnection(installed, rawMessage.connection, fields)
    }
    return this.inboundOnSharedApp(installed, rawMessage.botHandle, fields)
  }

  /**
   * 使用进程内 `inFlightDedup` 防并发重推；持久 24h 去重仅由回调内部在确定性完成或成功路由后提交，
   * 避免在路由/唤醒失败时提前落盘而导致重试被静默吞掉。
   */
  private async withInboundDedup(
    dedupKey: string,
    run: (commitDedup: () => void) => Promise<InboundResult>,
  ): Promise<InboundResult> {
    if (this.isDuplicate(dedupKey) || this.inFlightDedup.has(dedupKey)) {
      return { accepted: false, action: 'deduped', reason: 'Duplicate delivery' }
    }
    this.inFlightDedup.add(dedupKey)
    let committed = false
    const commitDedup = () => {
      if (committed) return
      committed = true
      this.markDedup(dedupKey)
    }
    try {
      return await run(commitDedup)
    } finally {
      this.inFlightDedup.delete(dedupKey)
    }
  }

  /** 发送入站流程中的即时回执（配对、拒绝提示、命令结果、受理 ack），失败时补充语义告警日志。 */
  private async sendInboundReply(
    reply: ReplyFn,
    body: string,
    status: ChannelReplyPayload['status'],
    kind: string,
    meta: { botId: string; channelKey: string; chatId: string; dedupId: string },
    title?: string,
  ): Promise<boolean> {
    const sent = await reply(body, status, title)
    if (!sent) {
      const reason = this.lastReplyError(meta.channelKey, meta.botId)
      this.deps.log(
        'warn',
        `Inbound ${kind} reply was not delivered (channel=${meta.channelKey} bot=${meta.botId} chat=${meta.chatId} dedupId=${meta.dedupId} status=${status ?? 'none'})${reason ? `: ${reason}` : ''}`,
      )
    }
    return sent
  }

  private async inboundOnConnection(
    installed: InstalledBotChannel,
    rawConnection: unknown,
    m: InboundFields,
  ): Promise<InboundResult> {
    const key = installed.channelKey
    const spec = installed.channel.connection!
    const conn = typeof rawConnection === 'string' ? this.connections.get(rawConnection) : undefined
    if (!conn || conn.channelKey !== key) {
      return { accepted: false, action: 'ignored', reason: 'Unknown connection' }
    }
    const bot = this.deps.botById(conn.botId)
    if (!bot || !this.runningConnections.has(conn.id)) {
      return { accepted: false, action: 'ignored', reason: 'Connection is not running' }
    }
    const dedupKey = `${conn.id}:${m.dedupId}`
    return this.withInboundDedup(dedupKey, async (commitDedup) => {
      const reply = this.replyOn(bot.id, key, m)
      const meta = { botId: bot.id, channelKey: key, chatId: m.chatId, dedupId: m.dedupId }

      const usesPairing = installed.channel.capabilities?.pairing !== false
      const cmd = parseChannelCommand(m.text)
      if (usesPairing && cmd?.kind === 'pair') {
        if (!m.isDirect) {
          commitDedup()
          await this.sendInboundReply(
            reply,
            t('bot.channel.reply.pairInPrivate'),
            'failed',
            'pair-notice',
            meta,
          )
          return {
            accepted: false,
            action: 'command',
            botId: bot.id,
            reason: 'Pairing only in a private chat',
          }
        }
        const check = this.checkPairing(conn.id, cmd.code)
        if (check !== 'ok') {
          commitDedup()
          await this.sendInboundReply(
            reply,
            t(`bot.channel.reply.pair_${check}`),
            'failed',
            'pair-notice',
            meta,
          )
          return {
            accepted: false,
            action: 'command',
            botId: bot.id,
            reason: 'Invalid pairing code',
          }
        }
        const owner: BotChannelOwner = {
          id: m.senderId,
          label: m.senderLabel,
          pairedAt: this.now(),
        }
        if (spec.ownerIdentity === 'platform') {
          this.platformOwners.set(key, upsertOwner(this.platformOwners.get(key) ?? [], owner))
        } else {
          this.connections.set(conn.id, {
            ...conn,
            owners: upsertOwner(conn.owners, owner),
            updatedAt: this.now(),
          })
        }
        this.recordOwnerDm(conn.id, key, m)
        commitDedup()
        await this.persist()
        this.emitChanged()
        await this.sendInboundReply(
          reply,
          t('bot.channel.reply.paired', { name: bot.name }),
          'done',
          'pair-ack',
          meta,
        )
        return { accepted: true, action: 'paired', botId: bot.id }
      }

      const roles = botChannelRoles(installed.channel, conn.roles)
      const sender = this.senderOf(installed, bot, conn, m)
      const unknown = { accepted: false, action: 'ignored' as const, botId: bot.id }
      if (sender.access === 'ignore') {
        if (!roles.some((item) => item.id === sender.role)) {
          this.warnUnknownRole(key, bot.id, sender.role, roles)
        }
        commitDedup()
        // Whoever just set the Bot up and has yet to pair hears how; nobody else gets an answer.
        if (usesPairing && m.isDirect && this.ownersOf(conn, spec).length === 0) {
          await this.sendInboundReply(
            reply,
            t('bot.channel.reply.notPaired'),
            'failed',
            'policy-notice',
            meta,
          )
        }
        return { ...unknown, reason: 'The sender gets no answer' }
      }
      if (isBotPrivate(bot) && !(m.isDirect && sender.role === BOT_OWNER_ROLE)) {
        // A private Bot takes only its owner's private chat: a group hears so and asks nothing.
        commitDedup()
        if (!m.isDirect) {
          await this.sendInboundReply(
            reply,
            t('bot.channel.reply.privateOnly', { name: bot.name }),
            'failed',
            'policy-notice',
            meta,
          )
        }
        return { ...unknown, reason: 'Bot only takes private chats' }
      }
      m = { ...m, role: sender.role, access: sender.access }

      if (!m.isDirect && bot.paused) {
        // A paused Bot asks the owner about no new group; a group it is in hears that it is paused.
        if (conn.groups[m.chatId]?.state !== 'joined') {
          commitDedup()
          return { accepted: false, action: 'ignored', botId: bot.id, reason: 'Bot is paused' }
        }
      } else if (!m.isDirect) {
        const held = await this.admitGroup(conn.id, bot, m, reply)
        if (held) {
          commitDedup()
          return held
        }
      } else if (sender.role === BOT_OWNER_ROLE) {
        this.recordOwnerDm(conn.id, key, m)
        void this.persist()
      }
      return this.deliver(installed, bot, conn.id, cmd, m, reply, commitDedup)
    })
  }

  /** Logs when an inbound message is ignored because its role is absent from the channel's declared roles. */
  private warnUnknownRole(
    channelKey: string,
    botId: string | null,
    role: string,
    roles: readonly PluginBotChannelRole[],
  ): void {
    this.deps.log(
      'warn',
      `Inbound channel message ignored due to unrecognized role (channel=${channelKey}${botId ? ` bot=${botId}` : ''} role=${role} declared=${roles.map((item) => item.id).join(',')})`,
    )
  }

  /** Who sent `m` to `bot`, and what the owner lets them do there. */
  private senderOf(
    installed: InstalledBotChannel,
    bot: Bot,
    conn: StoredConnection | null,
    m: Pick<InboundFields, 'chatId' | 'senderId' | 'role'>,
    paired = conn !== null &&
      this.isConnectionOwner(conn, installed.channel.connection!, m.senderId),
  ): ChannelSender {
    return channelSender({
      bot,
      channelKey: installed.channelKey,
      chatId: m.chatId,
      roles: botChannelRoles(installed.channel, conn?.roles),
      pairing: installed.channel.capabilities?.pairing !== false,
      paired,
      claimed: m.role,
    })
  }

  /**
   * Who sent a message that waited and what they may do now; null once its connection, its group or
   * the shared app no longer takes messages for `bot`.
   */
  senderNow(bot: Bot, message: ChannelInboundMessage): ChannelSender | null {
    const { channelKey, connectionId, chatId, senderId } = message
    const installed = this.findInstalled(channelKey)
    if (!installed) return null
    if (connectionId === null) {
      const cfg = this.configOf(channelKey)
      if (!cfg.enabled || !botAllowsSharedChannel(bot, channelKey, cfg.defaultBotId)) return null
      return this.senderOf(installed, bot, null, message, cfg.ownerIds.includes(senderId))
    }
    const conn = this.connections.get(connectionId)
    if (!conn || bot.channels?.[channelKey]?.enabled !== true) return null
    if (!message.isDirect && conn.groups[chatId]?.state !== 'joined') return null
    return this.senderOf(installed, bot, conn, message)
  }

  /** A command, else the message for the Bot. */
  private async deliver(
    installed: InstalledBotChannel,
    bot: Bot,
    connectionId: string | null,
    cmd: ReturnType<typeof parseChannelCommand>,
    m: InboundFields,
    reply: ReplyFn,
    commitDedup?: () => void,
  ): Promise<InboundResult> {
    const command = await this.runCommand(bot, installed.channelKey, cmd, m, reply, commitDedup)
    if (command) return command
    const body = m.text.trim()
    if (!body && !m.files?.length && !m.droppedFiles) {
      commitDedup?.()
      return { accepted: false, action: 'ignored', reason: 'Empty message body' }
    }
    return this.route(installed, bot, connectionId, { ...m, text: body }, reply, commitDedup)
  }

  /**
   * Lets a group's mention through once the owner let the group in. The first mention in a group not
   * on the list asks the owner in Kettu and tells the group so once; until the owner answers, the
   * latest mention waits to be taken, and in a declined group mentions are ignored.
   */
  private async admitGroup(
    connectionId: string,
    bot: Bot,
    m: InboundFields,
    reply: ReplyFn,
  ): Promise<InboundResult | null> {
    const conn = this.connections.get(connectionId)
    if (!conn) return { accepted: false, action: 'ignored', reason: 'Unknown connection' }
    const group = conn.groups[m.chatId]
    const now = this.now()
    const title = m.chatTitle ?? group?.title ?? m.chatId
    if (group?.state === 'joined') {
      this.setGroup(connectionId, m.chatId, { ...group, title, lastAt: now })
      void this.persist()
      this.emitChanged()
      return null
    }
    if (group?.state === 'declined') {
      return {
        accepted: false,
        action: 'ignored',
        botId: bot.id,
        reason: 'The owner declined this group',
      }
    }
    const held: InboundResult = {
      accepted: false,
      action: 'ignored',
      botId: bot.id,
      reason: 'Waiting for the owner to let this group in',
    }
    if (group?.state === 'asking') {
      this.setGroup(connectionId, m.chatId, { ...group, title, lastAt: now, ask: withoutFiles(m) })
      await this.persist()
      this.emitChanged()
      return held
    }
    this.setGroup(connectionId, m.chatId, {
      title,
      state: 'asking',
      at: now,
      lastAt: now,
      ask: withoutFiles(m),
    })
    await this.persist()
    this.emitChanged()
    this.deps.onGroupsChanged?.(bot.id)
    await this.sendInboundReply(
      reply,
      t('bot.channel.reply.groupAsking'),
      'waiting_user',
      'group-ask-notice',
      {
        botId: bot.id,
        channelKey: conn.channelKey,
        chatId: m.chatId,
        dedupId: m.dedupId,
      },
    )
    return held
  }

  private setGroup(connectionId: string, chatId: string, group: StoredGroup | null): void {
    const conn = this.connections.get(connectionId)
    if (!conn) return
    const groups = { ...conn.groups }
    if (group) groups[chatId] = group
    else delete groups[chatId]
    this.connections.set(connectionId, {
      ...conn,
      groups,
      updatedAt: this.now(),
    })
  }

  /** What people see a Bot's own bot or app as on a channel, such as `@dev_kettu_bot`. */
  connectionLabel(botId: string, channelKey: string): string | null {
    return this.connectionOf(botId, channelKey)?.identity?.label ?? null
  }

  /** How many groups wait for the owner to let them in to one of a Bot's connections. */
  askingGroups(botId: string): number {
    let count = 0
    for (const conn of this.connections.values()) {
      if (conn.botId !== botId) continue
      for (const group of Object.values(conn.groups)) if (group.state === 'asking') count++
    }
    return count
  }

  /**
   * Answers a group that asked to be let in: joining takes the mention that asked, as if it came
   * now; declining keeps later mentions there from asking again.
   */
  async answerGroup(
    botId: string,
    channelKey: string,
    chatId: string,
    join: boolean,
  ): Promise<void> {
    const installed = this.findInstalled(channelKey)
    const conn = this.connectionOf(botId, channelKey)
    if (!installed || !conn) throw new BotChannelError('invalid', t('bot.channel.connectFirst'))
    const group = conn.groups[chatId]
    if (!group) throw new BotChannelError('invalid', t('bot.channel.groupGone'))
    const ask = group.state === 'asking' ? group.ask : null
    this.setGroup(conn.id, chatId, {
      ...group,
      state: join ? 'joined' : 'declined',
      at: this.now(),
      ask: null,
    })
    await this.persist()
    this.emitChanged()
    this.deps.onGroupsChanged?.(botId)
    if (!join || !ask) return
    const bot = this.deps.botById(botId)
    if (!bot || isBotPrivate(bot) || !this.runningConnections.has(conn.id)) return
    const roles = botChannelRoles(installed.channel, conn.roles)
    const { role, access } = this.senderOf(installed, bot, conn, ask)
    if (access === 'ignore') {
      if (!roles.some((item) => item.id === role)) {
        this.warnUnknownRole(channelKey, bot.id, role, roles)
      }
      return
    }
    await this.deliver(
      installed,
      bot,
      conn.id,
      parseChannelCommand(ask.text),
      { ...ask, role, access },
      this.replyOn(bot.id, channelKey, ask),
    )
  }

  /** Takes a group off a connection's list; a later mention there asks the owner again. */
  async removeGroup(botId: string, channelKey: string, chatId: string): Promise<void> {
    const conn = this.connectionOf(botId, channelKey)
    if (!conn) throw new BotChannelError('invalid', t('bot.channel.connectFirst'))
    if (!conn.groups[chatId]) return
    this.setGroup(conn.id, chatId, null)
    await this.persist()
    this.emitChanged()
    this.deps.onGroupsChanged?.(botId)
  }

  /**
   * A reply to the message `m` on the channel, in its forum topic: quoting it in a group, and in a
   * private chat only when it was itself a reply. An acknowledgement names the message it reacts to.
   */
  private replyOn(botId: string, channelKey: string, m: InboundFields): ReplyFn {
    const quote = replyQuoteId(m, { direct: m.isDirect, latestMessageId: m.messageId })
    return (body, status, title) =>
      this.sendReply(
        {
          botId,
          channelKey,
          chatId: m.chatId,
          threadId: m.threadId,
          messageId: status === 'accepted' ? m.messageId : quote,
          deliveryId: m.deliveryId,
        },
        { ...(title ? { title } : {}), body, status },
      )
  }

  private async inboundOnSharedApp(
    installed: InstalledBotChannel,
    rawHandle: unknown,
    m: InboundFields,
  ): Promise<InboundResult> {
    const key = installed.channelKey
    const cfg = this.configOf(key)
    if (!cfg.enabled) {
      return { accepted: false, action: 'ignored', reason: 'Channel is turned off' }
    }
    const dedupKey = `${key}:${m.dedupId}`
    return this.withInboundDedup(dedupKey, async (commitDedup) => {
      const explicitHandle =
        typeof rawHandle === 'string' && rawHandle.trim() ? rawHandle.trim().toLowerCase() : null
      const replyAs =
        (botId: string) => (body: string, status: ChannelReplyPayload['status'], title?: string) =>
          this.sendReply(
            {
              botId,
              channelKey: key,
              chatId: m.chatId,
              threadId: m.threadId,
              messageId: m.messageId,
              deliveryId: m.deliveryId,
            },
            { ...(title ? { title } : {}), body, status },
          )
      const fallbackBotId = cfg.defaultBotId ?? this.deps.bots()[0]?.id ?? 'kettu'
      const metaFor = (botId: string) => ({
        botId,
        channelKey: key,
        chatId: m.chatId,
        dedupId: m.dedupId,
      })

      const usesPairing = installed.channel.capabilities?.pairing !== false
      const cmd = parseChannelCommand(m.text)
      if (usesPairing && cmd?.kind === 'pair') {
        const check = this.checkPairing(key, cmd.code)
        if (check !== 'ok') {
          commitDedup()
          await this.sendInboundReply(
            replyAs(fallbackBotId),
            t(`bot.channel.reply.pair_${check}`),
            'failed',
            'pair-notice',
            metaFor(fallbackBotId),
          )
          return { accepted: false, action: 'command', reason: 'Invalid pairing code' }
        }
        const owners = cfg.ownerIds.includes(m.senderId)
          ? cfg.ownerIds
          : [...cfg.ownerIds, m.senderId]
        this.configs.set(key, { ...cfg, ownerIds: owners })
        if (m.isDirect) this.ownerDmChats.set(key, { channelKey: key, chatId: m.chatId })
        commitDedup()
        await this.persist()
        this.emitChanged()
        await this.sendInboundReply(
          replyAs(fallbackBotId),
          t('bot.channel.reply.pairedShared'),
          'done',
          'pair-ack',
          metaFor(fallbackBotId),
        )
        return { accepted: true, action: 'paired' }
      }
      const paired = cfg.ownerIds.includes(m.senderId)
      const sharedRoles = botChannelRoles(installed.channel)
      const answered = this.deps
        .bots()
        .filter((b) => botAllowsSharedChannel(b, key, cfg.defaultBotId))
        .some((b) => this.senderOf(installed, b, null, m, paired).access !== 'ignore')
      if (usesPairing && !paired && !answered) {
        const role = m.role && m.role !== BOT_OWNER_ROLE ? m.role : BOT_OTHER_ROLE
        if (!sharedRoles.some((item) => item.id === role)) {
          this.warnUnknownRole(key, null, role, sharedRoles)
        }
        commitDedup()
        if (m.isDirect) {
          await this.sendInboundReply(
            replyAs(fallbackBotId),
            t('bot.channel.reply.notPaired'),
            'failed',
            'policy-notice',
            metaFor(fallbackBotId),
          )
        }
        return { accepted: false, action: 'ignored', reason: 'Sender is not a paired owner' }
      }
      if (!m.isDirect && installed.channel.capabilities?.group) {
        if (!cfg.allowGroupMention) {
          commitDedup()
          return { accepted: false, action: 'ignored', reason: 'Group mentions are disabled' }
        }
        if (cfg.allowedChatIds.length > 0 && !cfg.allowedChatIds.includes(m.chatId)) {
          commitDedup()
          return { accepted: false, action: 'ignored', reason: 'Chat is not in allowlist' }
        }
      }

      // Explicit handle > leading @handle|/handle > scope match > default Bot > single enabled Bot.
      const eligible = this.deps
        .bots()
        .filter((b) => botAllowsSharedChannel(b, key, cfg.defaultBotId))
      const named = this.namedPrivateBot(key, cfg.defaultBotId, explicitHandle, eligible, m.text)
      if (named) {
        commitDedup()
        await this.sendInboundReply(
          replyAs(named.id),
          t('bot.channel.reply.privateOnly', { name: named.name }),
          'failed',
          'policy-notice',
          metaFor(named.id),
        )
        return {
          accepted: false,
          action: 'ignored',
          botId: named.id,
          reason: 'Bot only takes private chats',
        }
      }
      if (eligible.length === 0) {
        commitDedup()
        return {
          accepted: false,
          action: 'ignored',
          reason: 'No active Bots bound to this channel',
        }
      }
      let cleanedText = m.text.trim()
      let targetBot: Bot | undefined
      if (explicitHandle) targetBot = eligible.find((b) => b.handle === explicitHandle)
      if (!targetBot) {
        const parsed = parseExternalHandleMention(cleanedText)
        if (parsed) {
          const matched = eligible.find((b) => b.handle === parsed.handle)
          if (matched) {
            targetBot = matched
            cleanedText = parsed.body
          }
        }
      }
      if (!targetBot && m.scope) {
        const lowerScope = m.scope.toLowerCase()
        targetBot = eligible.find((b) =>
          (b.channels?.[key]?.scope ?? []).some((item) => item.toLowerCase() === lowerScope),
        )
      }
      if (!targetBot && cfg.defaultBotId)
        targetBot = eligible.find((b) => b.id === cfg.defaultBotId)
      if (!targetBot && eligible.length === 1) targetBot = eligible[0]
      if (!targetBot) {
        commitDedup()
        if (m.isDirect) {
          const handles = eligible.map((b) => `@${b.handle} (${b.name})`).join(', ')
          await this.sendInboundReply(
            replyAs(eligible[0]!.id),
            t('bot.channel.reply.whichBot', { handles }),
            'failed',
            'policy-notice',
            metaFor(eligible[0]!.id),
          )
        }
        return { accepted: false, action: 'ignored', reason: 'No matching or default Bot' }
      }
      const { role, access } = this.senderOf(installed, targetBot, null, m, paired)
      if (access === 'ignore') {
        if (!sharedRoles.some((item) => item.id === role)) {
          this.warnUnknownRole(key, targetBot.id, role, sharedRoles)
        }
        commitDedup()
        const reason = 'The sender gets no answer'
        return { accepted: false, action: 'ignored', botId: targetBot.id, reason }
      }
      m = { ...m, role, access }
      const reply = replyAs(targetBot.id)
      const command = await this.runCommand(
        targetBot,
        key,
        cmd ?? parseChannelCommand(cleanedText),
        m,
        reply,
        commitDedup,
      )
      if (command) return command
      if (!cleanedText && !m.files?.length && !m.droppedFiles) {
        commitDedup()
        return { accepted: false, action: 'ignored', reason: 'Empty message body' }
      }
      if (m.isDirect && role === BOT_OWNER_ROLE) {
        this.ownerDmChats.set(key, { channelKey: key, chatId: m.chatId })
        void this.persist()
      }
      return this.route(installed, targetBot, null, { ...m, text: cleanedText }, reply, commitDedup)
    })
  }

  /**
   * A private Bot on a shared app that a message names by handle, as routing would take the name;
   * scope and default routing pass it over as if it were not on the app.
   */
  private namedPrivateBot(
    channelKey: string,
    defaultBotId: string | null,
    explicitHandle: string | null,
    eligible: readonly Bot[],
    text: string,
  ): Bot | undefined {
    const closed = (handle: string | null | undefined) =>
      handle
        ? this.deps
            .bots()
            .find(
              (b) =>
                b.handle === handle &&
                isBotPrivate(b) &&
                botOnSharedChannel(b, channelKey, defaultBotId),
            )
        : undefined
    if (explicitHandle) {
      if (eligible.some((b) => b.handle === explicitHandle)) return undefined
      const byHandle = closed(explicitHandle)
      if (byHandle) return byHandle
    }
    const leading = parseExternalHandleMention(text.trim())?.handle
    if (eligible.some((b) => b.handle === leading)) return undefined
    return closed(leading)
  }

  /** `/status`, `/stop` and the retired `/new`; null when the text is no command. */
  private async runCommand(
    bot: Bot,
    channelKey: string,
    cmd: ReturnType<typeof parseChannelCommand>,
    m: InboundFields,
    reply: ReplyFn,
    commitDedup?: () => void,
  ): Promise<InboundResult | null> {
    // What runs, and stopping it, is for those the owner lets act.
    if (m.role !== BOT_OWNER_ROLE && m.access !== 'act') return null
    const meta = { botId: bot.id, channelKey, chatId: m.chatId, dedupId: m.dedupId }
    if (cmd?.kind === 'status') {
      const toOwner = m.isDirect && m.role === BOT_OWNER_ROLE
      const statusText = this.deps.onStatusCommand(bot.id, toOwner)
      commitDedup?.()
      await this.sendInboundReply(
        reply,
        statusText,
        'done',
        'command',
        meta,
        t('bot.channel.reply.statusTitle', { name: bot.name }),
      )
      return { accepted: true, action: 'command', botId: bot.id }
    }
    if (cmd?.kind === 'stop') {
      const stopText = await this.deps.onStopCommand(bot.id, {
        channelKey,
        chatId: m.chatId,
        threadId: m.threadId,
        isDirect: m.isDirect,
        direct: m.isDirect && m.role === BOT_OWNER_ROLE,
        ...(m.key ? { key: m.key } : {}),
      })
      commitDedup?.()
      await this.sendInboundReply(reply, stopText, 'done', 'command', meta)
      return { accepted: true, action: 'command', botId: bot.id }
    }
    if (cmd?.kind === 'new') {
      commitDedup?.()
      await this.sendInboundReply(reply, t('bot.channel.reply.newGone'), 'done', 'command', meta)
      return { accepted: false, action: 'command', botId: bot.id }
    }
    return null
  }

  private async route(
    installed: InstalledBotChannel,
    bot: Bot,
    connectionId: string | null,
    m: InboundFields,
    reply: ReplyFn,
    commitDedup?: () => void,
  ): Promise<InboundResult> {
    const inbound: ChannelInboundMessage = {
      botId: bot.id,
      channelKey: installed.channelKey,
      connectionId,
      channelTitle: pluginText(installed.channel.title, installed.pluginTitle, this.deps.locale()),
      channelShortLabel: defaultShortLabel(installed),
      capabilities: installed.channel.capabilities ?? {},
      dedupId: m.dedupId,
      chatId: m.chatId,
      threadId: m.threadId,
      messageId: m.messageId,
      deliveryId: m.deliveryId,
      senderId: m.senderId,
      senderLabel: m.senderLabel,
      isDirect: m.isDirect,
      text: m.text,
      externalUrl: m.externalUrl,
      scope: m.scope,
      ...(m.key ? { key: m.key } : {}),
      ...(m.keyTitle ? { keyTitle: m.keyTitle } : {}),
      role: m.role ?? BOT_OWNER_ROLE,
      access: m.access ?? 'ask',
      ...(m.chatTitle ? { chatTitle: m.chatTitle } : {}),
      ...(m.quoted ? { quoted: m.quoted } : {}),
      ...(m.files?.length ? { files: m.files } : {}),
      ...(m.textTruncated ? { textTruncated: true } : {}),
      ...(m.droppedFiles ? { droppedFiles: m.droppedFiles } : {}),
    }
    let res: { accepted: boolean; reply?: string; reason?: string; permanent?: boolean }
    try {
      res = await this.deps.onAuthorizedMessage(inbound)
    } catch (error) {
      this.deps.log(
        'warn',
        `Inbound channel routing failed without persisting dedup (channel=${installed.channelKey} bot=${bot.id} chat=${m.chatId} dedupId=${m.dedupId}): ${errorMessage(error)}`,
      )
      throw error
    }
    const policyIgnored =
      !res.accepted && res.reason !== undefined && POLICY_IGNORED_ROUTE_REASONS.has(res.reason)
    if (res.accepted || policyIgnored || res.permanent) commitDedup?.()
    if (!res.accepted && !policyIgnored) {
      this.deps.log(
        'warn',
        `Inbound channel delivery was not accepted; ${res.permanent ? 'permanent error; committed 24h dedup' : 'skipping 24h dedup to allow retry'} (channel=${installed.channelKey} bot=${bot.id} chat=${m.chatId} dedupId=${m.dedupId}${res.reason ? ` reason=${res.reason}` : ''})`,
      )
    }
    if (res.reply) {
      await this.sendInboundReply(
        reply,
        res.reply,
        res.accepted ? 'accepted' : 'failed',
        res.accepted ? 'ack' : 'failure-notice',
        {
          botId: bot.id,
          channelKey: installed.channelKey,
          chatId: m.chatId,
          dedupId: m.dedupId,
        },
      )
    }
    return {
      accepted: res.accepted,
      action: 'routed',
      botId: bot.id,
      ...(res.reason ? { reason: res.reason } : {}),
    }
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private findInstalled(channelKey: string): InstalledBotChannel | undefined {
    return this.deps.plugins.installedChannels().find((item) => item.channelKey === channelKey)
  }

  private connectionOf(botId: string, channelKey: string): StoredConnection | null {
    for (const conn of this.connections.values()) {
      if (conn.botId === botId && conn.channelKey === channelKey) return conn
    }
    return null
  }

  /** Another Bot's connection that already uses this platform identity, if any. */
  private ownerOfIdentity(
    channelKey: string,
    identityId: string,
    botId: string,
  ): StoredConnection | null {
    for (const conn of this.connections.values()) {
      if (
        conn.channelKey === channelKey &&
        conn.botId !== botId &&
        conn.identity?.id === identityId
      ) {
        return conn
      }
    }
    return null
  }

  private isConnectionOwner(
    conn: StoredConnection,
    spec: PluginBotChannelConnectionDecl,
    senderId: string,
  ): boolean {
    if (conn.owners.some((owner) => owner.id === senderId)) return true
    return (
      spec.ownerIdentity === 'platform' &&
      (this.platformOwners.get(conn.channelKey) ?? []).some((owner) => owner.id === senderId)
    )
  }

  private recordOwnerDm(connectionId: string, channelKey: string, m: InboundFields): void {
    const known = this.ownerDmChats.get(connectionId)?.peers ?? []
    const peer: DmPeer = {
      chatId: m.chatId,
      id: m.senderId,
      label: m.senderLabel,
      at: this.now(),
    }
    this.ownerDmChats.set(connectionId, {
      channelKey,
      chatId: m.chatId,
      peers: [...known.filter((item) => item.chatId !== m.chatId), peer],
    })
  }

  /** Whether a private chat is known to be with someone who is not a paired owner any more. */
  private isUnpairedDm(item: InstalledBotChannel, conn: StoredConnection, chatId: string): boolean {
    if (item.channel.capabilities?.pairing === false) return false
    const peer = this.ownerDmChats.get(conn.id)?.peers?.find((entry) => entry.chatId === chatId)
    return peer !== undefined && !this.isConnectionOwner(conn, item.channel.connection!, peer.id)
  }

  /** The latest private chat with someone who is still a paired owner. */
  private ownerDmOf(item: InstalledBotChannel, conn: StoredConnection): OwnerDmChat | undefined {
    const dm = this.ownerDmChats.get(conn.id)
    if (!dm || !this.isUnpairedDm(item, conn, dm.chatId)) return dm
    const peer = dm.peers?.findLast((entry) => !this.isUnpairedDm(item, conn, entry.chatId))
    return peer && { channelKey: dm.channelKey, chatId: peer.chatId }
  }

  /**
   * Who a private chat is with. A chat recorded before peers were kept is named after the owner
   * only when there is just one, so it never carries another person's name.
   */
  private dmPeerOf(
    connectionId: string,
    chatId: string,
    owners: readonly BotChannelOwner[],
    chat: BotChat | undefined,
  ): Pick<ChannelPairedTarget, 'chatTitle' | 'peerId'> {
    const peer = this.ownerDmChats.get(connectionId)?.peers?.find((item) => item.chatId === chatId)
    if (peer) {
      const owner = owners.find((item) => item.id === peer.id)
      return { chatTitle: owner?.label ?? peer.label, peerId: peer.id }
    }
    const only = owners.length === 1 ? owners[0]!.label : null
    return { chatTitle: only ?? chat?.channel?.chatTitle ?? null }
  }

  private ownersOf(
    conn: StoredConnection,
    spec: PluginBotChannelConnectionDecl,
  ): BotChannelOwner[] {
    if (spec.ownerIdentity !== 'platform') return conn.owners
    let owners = conn.owners
    for (const owner of this.platformOwners.get(conn.channelKey) ?? []) {
      if (!owners.some((item) => item.id === owner.id)) owners = [...owners, owner]
    }
    return owners
  }

  private credentialsComplete(conn: StoredConnection, item: InstalledBotChannel): boolean {
    const fields = item.channel.connection?.fields ?? []
    const values = this.deps.credentials.get(conn.id)
    if (!values) return false
    return fields.every((field) => !field.required || (values[field.key] ?? '') !== '')
  }

  private connectionShouldRun(conn: StoredConnection, item: InstalledBotChannel): boolean {
    const bot = this.deps.botById(conn.botId)
    // A paused Bot's connection keeps running so a message there hears that it is paused, and a
    // private Bot's so its owners' private chats still reach it.
    if (!bot) return false
    if (bot.channels?.[conn.channelKey]?.enabled !== true) return false
    return this.credentialsComplete(conn, item)
  }

  private connectionRef(conn: Pick<StoredConnection, 'id' | 'botId'>) {
    const bot = this.deps.botById(conn.botId)
    return {
      id: conn.id,
      botId: conn.botId,
      botName: bot?.name ?? 'Bot',
      botHandle: bot?.handle ?? 'bot',
    }
  }

  private async startConnection(item: InstalledBotChannel, conn: StoredConnection): Promise<void> {
    this.runningConnections.add(conn.id)
    this.runtimeStates.set(conn.id, this.runtime('connecting'))
    try {
      await this.deps.plugins.deliver(
        item.pluginId,
        botChannelTrigger(item.channel.id),
        PLUGIN_BOT_CHANNEL_EVENTS.start,
        { channel: item.channel.id, connection: this.connectionRef(conn) },
      )
    } catch (error) {
      this.runningConnections.delete(conn.id)
      this.runtimeStates.set(conn.id, this.runtime('error', (error as Error).message))
    }
  }

  private async stopConnection(item: InstalledBotChannel, id: string): Promise<void> {
    this.runningConnections.delete(id)
    this.runtimeStates.set(id, this.runtime('off'))
    await this.deliverStop(item, id)
  }

  private async deliverStop(item: InstalledBotChannel, connection: string | null): Promise<void> {
    await this.deps.plugins
      .deliver(
        item.pluginId,
        botChannelTrigger(item.channel.id),
        PLUGIN_BOT_CHANNEL_EVENTS.stop,
        connection ? { channel: item.channel.id, connection } : { channel: item.channel.id },
      )
      .catch(() => {})
  }

  private pairKey(botId: string, channelKey: string): string {
    return `${botId}\0${channelKey}`
  }

  private invalidateBotConnects(botId: string): void {
    const prefix = `${botId}\0`
    for (const key of [...this.activeConnects.keys()]) {
      if (key.startsWith(prefix)) this.activeConnects.delete(key)
    }
  }

  private forgetConnection(id: string): void {
    this.connections.delete(id)
    this.runningConnections.delete(id)
    this.runtimeStates.delete(id)
    this.pairingCodes.delete(id)
    this.ownerDmChats.delete(id)
    this.lastReplyErrors.delete(id)
    this.credentialWriteTokens.delete(id)
  }

  private async runTest(
    item: InstalledBotChannel,
    connectionId: string | null,
    botId: string | null,
    draft: boolean,
  ): Promise<TestResult> {
    const payload =
      connectionId && botId
        ? {
            channel: item.channel.id,
            connection: this.connectionRef({ id: connectionId, botId }),
            draft,
          }
        : { channel: item.channel.id }
    try {
      const answers = await this.deps.plugins.hook(
        item.pluginId,
        botChannelTrigger(item.channel.id),
        PLUGIN_BOT_CHANNEL_EVENTS.test,
        payload,
      )
      const first = answers.find(isRecord)
      if (!first) return { ok: false, identity: null, error: t('bot.channel.noTestResult') }
      return {
        ok: first.ok === true,
        identity: parseIdentity(first.identity),
        ...withRoles(reportedRoles(first.roles)),
        ...(typeof first.label === 'string' ? { label: first.label } : {}),
        ...(typeof first.error === 'string' ? { error: first.error.slice(0, 300) } : {}),
        ...(first.conflict === true ? { conflict: true } : {}),
      }
    } catch (error) {
      return {
        ok: false,
        identity: null,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** The credentials to keep: each declared field from the input, else what is kept, checked. */
  private checkValues(
    spec: PluginBotChannelConnectionDecl,
    raw: Readonly<Record<string, unknown>>,
    kept: Readonly<Record<string, string>> | null,
  ): Record<string, string> {
    const out: Record<string, string> = {}
    for (const field of spec.fields) {
      const name = settingTitle(field, this.deps.locale())
      const given = raw[field.key]
      let value: string | undefined
      if (given === undefined || given === null || given === '') {
        value = kept?.[field.key]
        if (value === undefined && field.type === 'select' && typeof field.default === 'string') {
          value = field.default
        }
      } else if (typeof given === 'string') {
        value = given.trim()
      } else {
        throw new BotChannelError('invalid', t('bot.channel.badField', { field: name }))
      }
      if (value === undefined || value === '') {
        if (field.required) {
          throw new BotChannelError('invalid', t('bot.channel.missingField', { field: name }))
        }
        continue
      }
      if (value.length > MAX_CREDENTIAL_CHARS || /[\r\n\0]/.test(value)) {
        throw new BotChannelError('invalid', t('bot.channel.badField', { field: name }))
      }
      if (field.type === 'url' && !customUrlOrigin(value)) {
        throw new BotChannelError('invalid', t('bot.channel.badField', { field: name }))
      }
      if (field.type === 'select' && !(field.options ?? []).some((o) => o.value === value)) {
        throw new BotChannelError('invalid', t('bot.channel.badField', { field: name }))
      }
      out[field.key] = value
    }
    return out
  }

  /** Checks a `/pair` code against the one made for `key`: a code goes after one use or 5 misses. */
  private checkPairing(key: string, code: string): 'ok' | 'none' | 'wrong' | 'voided' {
    const pair = this.freshPairing(key)
    if (!pair) return 'none'
    if (pair.code === code) {
      this.pairingCodes.delete(key)
      return 'ok'
    }
    pair.wrong += 1
    if (pair.wrong >= PAIRING_TRIES) {
      this.pairingCodes.delete(key)
      this.emitChanged()
      return 'voided'
    }
    return 'wrong'
  }

  private configOf(channelKey: string): BotChannelConfig {
    return (
      this.configs.get(channelKey) ?? {
        ...DEFAULT_BOT_CHANNEL_CONFIG,
        ownerIds: [],
        allowedChatIds: [],
      }
    )
  }

  private freshPairing(key: string): PairingState | null {
    const pair = this.pairingCodes.get(key)
    if (!pair) return null
    if (pair.expiresAt <= this.now()) {
      this.pairingCodes.delete(key)
      return null
    }
    return pair
  }

  private publicPairing(key: string): BotPairingCode | null {
    const pair = this.freshPairing(key)
    return pair ? { code: pair.code, expiresAt: pair.expiresAt } : null
  }

  private runtime(state: BotChannelConnectionState, detail: string | null = null): RuntimeState {
    return { state, detail, connectedAt: null, conflict: false }
  }

  private connectionView(
    conn: StoredConnection,
    item: InstalledBotChannel,
  ): BotChannelConnectionView {
    const spec = item.channel.connection!
    const values = this.deps.credentials.get(conn.id)
    const fields: Record<string, string> = {}
    const set: string[] = []
    for (const field of spec.fields) {
      const value = values?.[field.key]
      if (typeof value !== 'string' || value === '') continue
      set.push(field.key)
      if (field.type !== 'secret') fields[field.key] = value
    }
    const rt = this.runtimeStates.get(conn.id)
    return {
      id: conn.id,
      botId: conn.botId,
      identity: conn.identity,
      fields,
      set,
      active: this.connectionShouldRun(conn, item),
      state: rt?.state ?? 'off',
      detail: rt?.detail ?? null,
      conflict: rt?.conflict === true,
      connectedAt: rt?.connectedAt ?? null,
      owners: this.ownersOf(conn, spec),
      pairingCode: this.publicPairing(conn.id),
      groups: shownGroups(conn.groups, BOT_VIEW_CHANNEL_GROUPS).map(groupView),
      ...(conn.roles ? { roles: conn.roles } : {}),
    }
  }

  /** Who can be on a channel: as a Bot's own connection reported, else as its plugin declares. */
  rolesOf(channelKey: string, botId?: string | null): PluginBotChannelRole[] {
    const item = this.findInstalled(channelKey)
    if (!item) return []
    const conn = botId ? this.connectionOf(botId, channelKey) : null
    return botChannelRoles(item.channel, conn?.roles)
  }

  private accessNow(bot: Bot, channelKey: string, chatId: string, role: string): BotRoleAccess {
    const pairing = this.findInstalled(channelKey)?.channel.capabilities?.pairing !== false
    const roles = this.rolesOf(channelKey, bot.id)
    return accessOfRole({ bot, channelKey, chatId, roles, pairing, role })
  }

  /** How far someone with `role` may go in a chat of a channel now; read once it is gone. */
  roleLevel(bot: Bot, channelKey: string, chatId: string, role: string): BotGrantLevel {
    return this.accessNow(bot, channelKey, chatId, role) === 'act' ? 'full' : 'read'
  }

  /** What everyone may do on an entry from before roles, kept as the owner makes a first choice. */
  accessBeforeRoles(bot: Bot, channelKey: string): BotRoleChoices {
    const others = this.rolesOf(channelKey, bot.id).filter((role) => role.id !== BOT_OWNER_ROLE)
    const now = others.map((role) => [role.id, this.accessNow(bot, channelKey, '', role.id)])
    return Object.fromEntries(now)
  }

  /** A page of the groups of a Bot's own connection to a channel, the last mentioned first. */
  groupsPage(
    botId: string,
    channelKey: string,
    before: BotPageCursor | null,
    limit: number,
  ): { groups: BotChannelGroupView[]; before: BotPageCursor | null } {
    const conn = [...this.connections.values()].find(
      (item) => item.botId === botId && item.channelKey === channelKey,
    )
    const page = groupPage(conn?.groups ?? {}, before, limit)
    return { groups: page.groups.map(groupView), before: page.before }
  }

  private buildView(item: InstalledBotChannel): BotChannelView {
    const rt = this.runtimeStates.get(item.channelKey)
    const mode = botChannelMode(item.channel)
    const spec = item.channel.connection
    return {
      channelKey: item.channelKey,
      pluginId: item.pluginId,
      pluginName: item.pluginName,
      pluginTitle: item.pluginTitle,
      pluginIcon: item.pluginIcon,
      channelId: item.channel.id,
      title: item.channel.title,
      description: item.channel.description,
      shortLabel: defaultShortLabel(item),
      capabilities: item.channel.capabilities ?? {},
      howToAsk: defaultHowToAsk(item),
      missingRequiredSettings: item.missingRequiredSettings,
      config: this.configOf(item.channelKey),
      state: rt?.state ?? 'off',
      detail: rt?.detail ?? null,
      connectedAt: rt?.connectedAt ?? null,
      pairingCode: mode === 'connections' ? null : this.publicPairing(item.channelKey),
      mode,
      connection: spec
        ? {
            ...(spec.noun ? { noun: spec.noun } : {}),
            ...(spec.help ? { help: spec.help } : {}),
            fields: spec.fields,
            ownerIdentity: spec.ownerIdentity,
          }
        : null,
      connections:
        mode === 'connections'
          ? [...this.connections.values()]
              .filter((conn) => conn.channelKey === item.channelKey)
              .map((conn) => this.connectionView(conn, item))
          : [],
      roles: botChannelRoles(item.channel),
      replyReview: item.channel.replyReview !== false,
    }
  }

  private requireChannelId(pluginId: string, raw: unknown): string {
    if (!isRecord(raw) || typeof raw.channel !== 'string' || !raw.channel.trim()) {
      throw new Error('options.channel must be a declared botChannel id')
    }
    const channelId = raw.channel.trim()
    const key = botChannelKey(pluginId, channelId)
    if (!this.findInstalled(key)) {
      throw new Error(`Plugin does not declare an active botChannel "${channelId}"`)
    }
    return channelId
  }

  private requireString(o: Record<string, unknown>, field: string, max: number): string {
    const val = o[field]
    if (typeof val !== 'string' || !val.trim()) {
      throw new Error(`${field} must be a non-empty string`)
    }
    return val.trim().slice(0, max)
  }

  private isDuplicate(dedupKey: string): boolean {
    const ts = this.dedup.get(dedupKey)
    if (ts === undefined) return false
    if (this.now() - ts > DEDUP_TTL_MS) {
      this.dedup.delete(dedupKey)
      return false
    }
    return true
  }

  private markDedup(dedupKey: string): void {
    this.dedup.set(dedupKey, this.now())
    if (this.dedup.size > 2000) {
      const cutoff = this.now() - DEDUP_TTL_MS
      for (const [k, ts] of this.dedup.entries()) {
        if (ts < cutoff) this.dedup.delete(k)
      }
    }
    void this.persist()
  }

  private emitChanged(): void {
    this.deps.onChannelsChanged(this.listChannels())
  }

  private persist(): Promise<void> {
    if (this.disposed) return this.persistLoop ?? Promise.resolve()
    this.persistPending = true
    if (!this.persistLoop) {
      this.persistLoop = (async () => {
        try {
          while (this.persistPending) {
            this.persistPending = false
            await this.writeStateFile()
          }
        } finally {
          this.persistLoop = null
        }
      })()
    }
    return this.persistLoop
  }

  private async writeStateFile(forOlder = false): Promise<void> {
    try {
      await mkdir(path.dirname(this.metaFile), { recursive: true })
      const held = await this.places.save(this.connections, this.ownerDmChats, forOlder)
      const payload: PersistedChannelStore = {
        version: 3,
        configs: Object.fromEntries(this.configs.entries()),
        connections: held.connections,
        platformOwners: Object.fromEntries(this.platformOwners.entries()),
        migrated: Object.fromEntries(this.migrated.entries()),
        dedup: Object.fromEntries(this.dedup.entries()),
        ownerDmChats: held.dms,
        ...(this.outboundAudit.length > 0 ? { outboundAudit: this.outboundAudit } : {}),
      }
      await writeFileAtomic(this.metaFile, JSON.stringify(payload, null, 2))
    } catch (error) {
      this.deps.log('warn', `Could not save bot channel config: ${(error as Error).message}`)
    }
  }
}

type ReplyFn = (
  body: string,
  status: ChannelReplyPayload['status'],
  title?: string,
) => Promise<boolean>

type InboundResult = {
  accepted: boolean
  action: 'routed' | 'paired' | 'command' | 'ignored' | 'deduped'
  botId?: string
  reason?: string
}
