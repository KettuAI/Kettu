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
  type BotChannelConfig,
  type BotChannelConnectionState,
  type BotChannelConnectionView,
  type BotChannelGroupState,
  type BotChannelGroupView,
  type BotChannelIdentity,
  type BotChannelOwner,
  type BotChannelView,
  type BotPairingCode,
  type BotRequest,
} from '@shared/bots'
import {
  botChannelKey,
  botChannelMode,
  botChannelTrigger,
  customUrlOrigin,
  PLUGIN_BOT_CHANNEL_EVENTS,
  type BotChannelReplyMode,
  type PluginBotChannelConnectionDecl,
} from '@shared/plugin-bot-channels'
import { pluginText, settingTitle, type PluginSetting } from '@shared/plugins'
import { t } from '../../i18n'
import { replyQuoteId } from '../channel-chats'
import type { InstalledBotChannel } from '../../plugins/service'
import { writeFileAtomic, type LogFn } from '../../storage'
import {
  CHANNEL_INBOUND_FILE_MAX_BYTES,
  CHANNEL_INBOUND_MAX_FILES,
  parseChannelCommand,
  parseExternalHandleMention,
  type ChannelInboundFile,
  type ChannelInboundMessage,
  type ChannelQuotedMessage,
  type ChannelReplyPayload,
  type ChannelReplyTarget,
} from './types'

export const PAIRING_TTL_MS = 5 * 60_000
/** Wrong codes a pairing code takes before it stops working. */
export const PAIRING_TRIES = 5
const DEDUP_TTL_MS = 24 * 60 * 60_000
/** The most groups one connection keeps; the oldest declined or asking ones go first. */
export const MAX_CHANNEL_GROUPS = 200
const MAX_CREDENTIAL_CHARS = 4096
/** 路由回调返回这些确定性策略原因时按规则忽略并落盘去重，避免平台重推反复触发。 */
const POLICY_IGNORED_ROUTE_REASONS: ReadonlySet<string> = new Set([
  'direct_not_supported',
  'private',
  'paused',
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
  createdAt: number
  updatedAt: number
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
  ownerDmChats: Record<string, { channelKey: string; chatId: string }>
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
}

export interface BotChannelManagerDeps {
  userDataPath: string
  locale: () => string
  bots: () => readonly Bot[]
  botById: (botId: string) => Bot | undefined
  plugins: BotChannelPluginTransport
  credentials: BotChannelCredentials
  legacy?: LegacyChannelSettings
  /**
   * Turns a channel on for a Bot, for the Bot a shared credential moved to. It must not resync the
   * channels, since it is called while they sync.
   */
  enableChannel?: (botId: string, channelKey: string) => Promise<void>
  /** Handles a paired owner's message: into the chat its conversation holds, or a shared app's thread. */
  onAuthorizedMessage: (
    message: ChannelInboundMessage,
  ) => Promise<{ accepted: boolean; reply?: string; reason?: string }>
  /** Returns a concise live status string for `/status`. */
  onStatusCommand: (botId: string) => string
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
  label?: string
  error?: string
  conflict?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function shortString(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null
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

function parseQuotedMessage(raw: unknown): ChannelQuotedMessage | null {
  if (!isRecord(raw)) return null
  const authorLabel = shortString(raw.authorLabel, 120)
  const text = typeof raw.text === 'string' ? raw.text.trim().slice(0, 4000) : ''
  return authorLabel && text ? { authorLabel, text } : null
}

/** A message to keep without the files sent with it. */
function withoutFiles(m: InboundFields): InboundFields {
  const rest = { ...m }
  delete rest.files
  return rest
}

/** A file's bytes as a plugin sent them in base64; null when it is not base64 or too large. */
function base64File(raw: unknown): Uint8Array | null {
  // Base64 of the largest file allowed, and nothing that is not base64.
  if (typeof raw !== 'string' || raw.length > Math.ceil(CHANNEL_INBOUND_FILE_MAX_BYTES / 3) * 4) {
    return null
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) return null
  return new Uint8Array(Buffer.from(raw, 'base64'))
}

/**
 * The files a plugin sent with a message: as base64, or as the bytes the plugin API took for the
 * handles of what the plugin downloaded. Ones that cannot be read or are too large are dropped,
 * and at most a few are taken.
 */
function parseInboundFiles(raw: unknown): ChannelInboundFile[] {
  if (!Array.isArray(raw)) return []
  const files: ChannelInboundFile[] = []
  for (const item of raw) {
    if (files.length >= CHANNEL_INBOUND_MAX_FILES) break
    if (!isRecord(item)) continue
    const name = shortString(item.name, 200)
    const bytes = item.bytes instanceof Uint8Array ? item.bytes : base64File(item.base64)
    if (!name || !bytes) continue
    if (bytes.byteLength === 0 || bytes.byteLength > CHANNEL_INBOUND_FILE_MAX_BYTES) continue
    const mimeType = shortString(item.mimeType, 128)
    files.push(mimeType ? { name, bytes, mimeType } : { name, bytes })
  }
  return files
}

/** A group mention kept while the owner is asked; null when it cannot be read. */
function parseAsk(raw: unknown): InboundFields | null {
  if (!isRecord(raw)) return null
  const dedupId = shortString(raw.dedupId, 200)
  const chatId = shortString(raw.chatId, 200)
  const senderId = shortString(raw.senderId, 200)
  const senderLabel = shortString(raw.senderLabel, 120)
  if (!dedupId || !chatId || !senderId || !senderLabel || typeof raw.text !== 'string') return null
  return {
    dedupId,
    chatId,
    senderId,
    senderLabel,
    text: raw.text.slice(0, 16_000),
    isDirect: false,
    threadId: shortString(raw.threadId, 200),
    messageId: shortString(raw.messageId, 200),
    deliveryId: shortString(raw.deliveryId, 200),
    externalUrl: shortString(raw.externalUrl, 500),
    scope: shortString(raw.scope, 200),
    chatTitle: shortString(raw.chatTitle, 200),
    quoted: parseQuotedMessage(raw.quoted),
  }
}

const GROUP_STATES = new Set<BotChannelGroupState>(['joined', 'declined', 'asking'])

function parseGroups(
  raw: unknown,
  legacyAllowed: unknown,
  at: number,
): Record<string, StoredGroup> {
  const out: Record<string, StoredGroup> = {}
  if (isRecord(raw)) {
    for (const [chatId, item] of Object.entries(raw).slice(0, MAX_CHANNEL_GROUPS)) {
      if (!isRecord(item) || !chatId || chatId.length > 200) continue
      const state = item.state as BotChannelGroupState
      if (!GROUP_STATES.has(state)) continue
      const ask = state === 'asking' ? parseAsk(item.ask) : null
      // An ask whose mention is lost has nothing to take: the next mention asks again.
      if (state === 'asking' && !ask) continue
      out[chatId] = {
        title: shortString(item.title, 200) ?? chatId,
        state,
        at: typeof item.at === 'number' ? item.at : 0,
        lastAt: typeof item.lastAt === 'number' ? item.lastAt : null,
        ask,
      }
    }
    return out
  }
  // Before groups were asked about one by one, an allowlist named the groups a bot took.
  for (const chatId of parseStringList(legacyAllowed, MAX_CHANNEL_GROUPS)) {
    out[chatId] = { title: chatId, state: 'joined', at, lastAt: null, ask: null }
  }
  return out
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
    groups: parseGroups(raw.groups, raw.allowedChatIds, createdAt),
    createdAt,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  }
}

/** Keeps at most `MAX_CHANNEL_GROUPS`, dropping declined, then asking, then joined, oldest first. */
function capGroups(groups: Record<string, StoredGroup>): Record<string, StoredGroup> {
  const entries = Object.entries(groups)
  if (entries.length <= MAX_CHANNEL_GROUPS) return groups
  const order: Record<BotChannelGroupState, number> = { declined: 0, asking: 1, joined: 2 }
  const keep = entries
    .sort(([, a], [, b]) => order[b.state] - order[a.state] || b.at - a.at)
    .slice(0, MAX_CHANNEL_GROUPS)
  return Object.fromEntries(keep)
}

function upsertOwner(
  owners: readonly BotChannelOwner[],
  owner: BotChannelOwner,
): BotChannelOwner[] {
  return [...owners.filter((item) => item.id !== owner.id), owner]
}

export function newConnectionId(): string {
  return `bcc_${randomBytes(12).toString('base64url')}`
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
  private readonly ownerDmChats = new Map<string, { channelKey: string; chatId: string }>()
  private readonly now: () => number
  private disposed = false
  private syncChain: Promise<void> = Promise.resolve()
  /** The one write loop, so writes never race on the temp file and dispose can wait for it. */
  private persistLoop: Promise<void> | null = null
  /** Whether newer state waits to be written, so bursts of changes take one write. */
  private persistPending = false

  constructor(private readonly deps: BotChannelManagerDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.metaFile = path.join(deps.userDataPath, 'state', 'bots-channels.json')
  }

  async load(): Promise<void> {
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
            this.ownerDmChats.set(key, { channelKey: entry.channelKey, chatId: entry.chatId })
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.deps.log('warn', `Could not read bot channel config: ${(error as Error).message}`)
      }
    }
    await this.syncAll()
  }

  async dispose(): Promise<void> {
    this.disposed = true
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
        if (current && current.identity?.label !== result.identity.label) {
          this.connections.set(conn.id, { ...current, identity: result.identity })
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
    const existing = this.connectionOf(botId, channelKey)
    const kept = existing ? this.deps.credentials.get(existing.id) : null
    const values = this.checkValues(spec, rawValues, kept)

    const id = existing?.id ?? newConnectionId()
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
    const taken = this.ownerOfIdentity(channelKey, identity.id, botId)
    if (taken) {
      const name = this.deps.botById(taken.botId)?.name ?? taken.botId
      throw new BotChannelError('duplicate', t('bot.channel.duplicate', { name }))
    }
    try {
      await this.deps.credentials.set(id, values)
    } catch (error) {
      throw new BotChannelError('unavailable', (error as Error).message)
    }
    const at = this.now()
    let conn: StoredConnection
    if (existing) {
      conn = { ...existing, identity, updatedAt: at }
      // Another app sees other ids, so its owners have to pair again.
      if (existing.identity && existing.identity.id !== identity.id) {
        if (spec.ownerIdentity === 'connection') conn.owners = []
        this.ownerDmChats.delete(id)
      }
    } else {
      conn = {
        id,
        botId,
        channelKey,
        identity,
        owners: [],
        groups: {},
        createdAt: at,
        updatedAt: at,
      }
    }
    this.connections.set(id, conn)
    await this.persist()
    if (this.runningConnections.has(id)) await this.stopConnection(installed, id)
    await this.syncAll()
    return id
  }

  /** Stops a Bot's own connection and forgets it with its credentials and its own owners. */
  async disconnect(botId: string, channelKey: string): Promise<void> {
    const conn = this.connectionOf(botId, channelKey)
    if (!conn) return
    const installed = this.findInstalled(channelKey)
    if (installed && this.runningConnections.has(conn.id)) {
      await this.stopConnection(installed, conn.id)
    }
    await this.deps.credentials.set(conn.id, null)
    this.forgetConnection(conn.id)
    await this.persist()
    this.emitChanged()
  }

  /** Removes an owner from a Bot's connection; a `platform` owner is removed from every bot. */
  async unbindOwner(botId: string, channelKey: string, ownerId: string): Promise<void> {
    const conn = this.connectionOf(botId, channelKey)
    if (!conn) throw new BotChannelError('invalid', t('bot.channel.connectFirst'))
    this.connections.set(conn.id, {
      ...conn,
      owners: conn.owners.filter((owner) => owner.id !== ownerId),
      updatedAt: this.now(),
    })
    const shared = this.platformOwners.get(channelKey)
    if (shared) {
      const left = shared.filter((owner) => owner.id !== ownerId)
      if (left.length > 0) this.platformOwners.set(channelKey, left)
      else this.platformOwners.delete(channelKey)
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
    if (!spec || this.migrated.has(key)) return
    if (!this.deps.credentials.loaded()) return
    const legacyValues = this.deps.legacy ? this.deps.legacy.read(item.pluginId, spec.fields) : {}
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
      await this.deps.legacy?.clear(item.pluginId, spec.fields).catch((error: unknown) => {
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
      if (item && this.runningConnections.has(conn.id)) await this.stopConnection(item, conn.id)
      await this.deps.credentials.set(conn.id, null).catch((error: unknown) => {
        this.deps.log('warn', `Could not clear a channel credential: ${(error as Error).message}`)
      })
      this.forgetConnection(conn.id)
      changed = true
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

  /** Delivers an outbound reply back to the originating channel plugin. */
  async sendReply(target: ChannelReplyTarget, payload: ChannelReplyPayload): Promise<boolean> {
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
      await this.deps.plugins.deliver(
        installed.pluginId,
        botChannelTrigger(installed.channel.id),
        PLUGIN_BOT_CHANNEL_EVENTS.reply,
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
        dm = this.ownerDmChats.get(conn.id)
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
      return { bots, defaultBotId: null }
    }
    const bots = this.deps
      .bots()
      .filter((b) => botAllowsSharedChannel(b, key, cfg.defaultBotId))
      .map(summary)
    return { bots, defaultBotId: cfg.defaultBotId }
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
    const text = typeof rawMessage.text === 'string' ? rawMessage.text.slice(0, 16_000) : ''
    const isDirect = rawMessage.isDirect === true
    const threadId = shortString(rawMessage.threadId, 200)
    const messageId = shortString(rawMessage.messageId, 200)
    const deliveryId = shortString(rawMessage.deliveryId, 200)
    const externalUrl = shortString(rawMessage.externalUrl, 500)
    const scope = shortString(rawMessage.scope, 200)
    const chatTitle = isDirect ? null : shortString(rawMessage.chatTitle, 200)
    const quoted = parseQuotedMessage(rawMessage.quoted)
    const files = parseInboundFiles(rawMessage.files)
    const fields = {
      ...(files.length > 0 ? { files } : {}),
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
        this.ownerDmChats.set(conn.id, { channelKey: key, chatId: m.chatId })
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

      if (!m.isDirect && isBotPrivate(bot)) {
        // A private Bot takes only private chats: a group, joined or new, hears so and asks nothing.
        commitDedup()
        await this.sendInboundReply(
          reply,
          t('bot.channel.reply.privateOnly', { name: bot.name }),
          'failed',
          'policy-notice',
          meta,
        )
        return {
          accepted: false,
          action: 'ignored',
          botId: bot.id,
          reason: 'Bot only takes private chats',
        }
      }

      if (usesPairing && !this.isConnectionOwner(conn, spec, m.senderId)) {
        commitDedup()
        await this.sendInboundReply(
          reply,
          t(m.isDirect ? 'bot.channel.reply.notPaired' : 'bot.channel.reply.onlyOwner'),
          'failed',
          'policy-notice',
          meta,
        )
        return {
          accepted: false,
          action: 'ignored',
          botId: bot.id,
          reason: 'Sender is not a paired owner',
        }
      }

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
      } else {
        this.ownerDmChats.set(conn.id, { channelKey: key, chatId: m.chatId })
        void this.persist()
      }
      return this.deliver(installed, bot, conn.id, cmd, m, reply, commitDedup)
    })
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
    if (!body && !m.files?.length) {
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
      groups: capGroups(groups),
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
    await this.deliver(
      installed,
      bot,
      conn.id,
      parseChannelCommand(ask.text),
      ask,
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
      if (usesPairing && !cfg.ownerIds.includes(m.senderId)) {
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
      if (!cleanedText && !m.files?.length) {
        commitDedup()
        return { accepted: false, action: 'ignored', reason: 'Empty message body' }
      }
      if (m.isDirect) {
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
    const meta = { botId: bot.id, channelKey, chatId: m.chatId, dedupId: m.dedupId }
    if (cmd?.kind === 'status') {
      const statusText = this.deps.onStatusCommand(bot.id)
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
      ...(m.chatTitle ? { chatTitle: m.chatTitle } : {}),
      ...(m.quoted ? { quoted: m.quoted } : {}),
      ...(m.files?.length ? { files: m.files } : {}),
    }
    let res: { accepted: boolean; reply?: string; reason?: string }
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
    if (res.accepted || policyIgnored) {
      commitDedup?.()
    } else {
      this.deps.log(
        'warn',
        `Inbound channel delivery was not accepted; skipping 24h dedup to allow retry (channel=${installed.channelKey} bot=${bot.id} chat=${m.chatId} dedupId=${m.dedupId}${res.reason ? ` reason=${res.reason}` : ''})`,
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

  private forgetConnection(id: string): void {
    this.connections.delete(id)
    this.runningConnections.delete(id)
    this.runtimeStates.delete(id)
    this.pairingCodes.delete(id)
    this.ownerDmChats.delete(id)
    this.lastReplyErrors.delete(id)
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
      groups: Object.entries(conn.groups).map(([chatId, group]): BotChannelGroupView => ({
        chatId,
        title: group.title,
        state: group.state,
        at: group.at,
        lastAt: group.lastAt,
        ask: group.ask
          ? { senderLabel: group.ask.senderLabel, text: group.ask.text, at: group.at }
          : null,
      })),
    }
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

  private async writeStateFile(): Promise<void> {
    try {
      await mkdir(path.dirname(this.metaFile), { recursive: true })
      const payload: PersistedChannelStore = {
        version: 3,
        configs: Object.fromEntries(this.configs.entries()),
        connections: Object.fromEntries(this.connections.entries()),
        platformOwners: Object.fromEntries(this.platformOwners.entries()),
        migrated: Object.fromEntries(this.migrated.entries()),
        dedup: Object.fromEntries(this.dedup.entries()),
        ownerDmChats: Object.fromEntries(this.ownerDmChats.entries()),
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

/** Where a `/stop` came from: the chat on a Bot's own connection, or a shared app's thread. */
export interface ChannelCommandPlace {
  channelKey: string
  chatId: string
  threadId: string | null
  isDirect: boolean
}

export interface InboundFields {
  dedupId: string
  chatId: string
  senderId: string
  senderLabel: string
  text: string
  isDirect: boolean
  threadId: string | null
  messageId: string | null
  deliveryId: string | null
  externalUrl: string | null
  scope: string | null
  chatTitle: string | null
  quoted: ChannelQuotedMessage | null
  /** Files sent with it; never kept with a mention waiting for the owner. */
  files?: ChannelInboundFile[]
}
