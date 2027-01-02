// The Kettu plugin API, version 1: the global `kettu` a plugin's script sees, and the one list
// of calls and events it may use. A call needs the permission named in its comment, declared in
// the plugin's manifest; without it the call fails with an error that names the permission.
// Within version 1 calls are only added, never changed or removed.

import type {
  BotInboundFile,
  BotOutboundFile,
  DownloadInit,
  DownloadResponse,
  UploadInput,
} from './files.d.ts'

export type * from './files.d.ts'

export type SessionState =
  'starting' | 'auth_required' | 'ready' | 'running' | 'awaiting_permission' | 'failed' | 'closed'

export type SessionPhase =
  | 'thinking'
  | 'execute'
  | 'read'
  | 'search'
  | 'fetch'
  | 'edit'
  | 'writing'
  | 'compacting'
  | 'approval'
  | 'question'
  | 'working'
  /** Its own part is done and it waits for work it left in the background. */
  | 'waiting_background'
  /** The model has not answered for a while, or the request is sent again. */
  | 'waiting_model'

/**
 * What a plugin sees of a session: nothing that was said in it. All of it is what the session's
 * row in Kettu shows, so asking for it costs nothing.
 */
export interface SessionInfo extends ProjectRef {
  id: string
  title: string | null
  /**
   * The project's folder, or the session's scratch folder.
   * @deprecated Use `projectKey` and `projectName`, which are the same on each of the user's
   * computers, and `projectPath` where a folder is really needed.
   */
  project: string
  /** The same folder; only with `projects.paths`. */
  projectPath?: string
  agent: string
  state: SessionState
  /** What its running turn does now; null between turns. */
  doing: SessionPhase | null
  parentId: string | null
  /** Milliseconds since the epoch. */
  createdAt: number
  updatedAt: number
  archived: boolean
  origin: SessionOrigin
  /** The model, reasoning effort and permission mode by the agent's own ids; null when unknown. */
  model: string | null
  effort: string | null
  mode: string | null
  /** The branch checked out when its last turn ended. */
  branch: string | null
  /** The ones opened in it, then its branch's. */
  pullRequests: SessionPullRequest[]
  /**
   * What the session's row asks of the user: `permission` when a request, a question or another
   * card waits for an answer, `error` when it failed, `unread` when it has news.
   */
  attention: 'none' | 'permission' | 'unread' | 'error'
  /** How many requests, questions and cards wait for the user. */
  waiting: number
  /** The tool its running turn calls now; null while none runs. */
  activity: SessionActivity | null
  /** How far its latest plan got; null without one and for a session that is closed. */
  plan: SessionPlan | null
  /** What still runs in the background, during a turn and after it; null when nothing does. */
  background: SessionBackground | null
  /** When the running turn started; null between turns. */
  turnStartedAt: number | null
  /** How the last turn ended; null while one runs and before any ended. */
  lastTurn: SessionLastTurn | null
}

export interface SessionTurn {
  /** Counted from 1 over the whole conversation. */
  number: number
  agent: string
  /** What the user sent and what the agent answered; a long one is cut to 24 KB. */
  user: string
  assistant: string
  /** Its tool calls in order; only when asked for with `tools`. */
  tools?: SessionToolCall[]
  /**
   * How many of its first tool calls were left out, for one turn that made more than an answer can
   * carry; absent when none were.
   */
  toolsOmitted?: number
}

/**
 * What a request sends: text, bytes as base64, or a file `network.download` kept, whose handle is
 * used up by it.
 */
export type RequestBody = string | { base64: string } | { handle: string }

export interface FetchInit {
  /**
   * GET by default, or HEAD, POST, PUT, PATCH, DELETE, MKCOL or PROPFIND; any other one too, except
   * CONNECT, with `network:*`.
   */
  method?: string
  /** Kettu sets Host, Content-Length and the other connection headers itself. */
  headers?: Record<string, string>
  /**
   * At most 256 KB (2,560 KB for `syncBackend` plugins), a downloaded file as large as it is; not
   * for GET and HEAD.
   */
  body?: RequestBody
  /** Request timeout in milliseconds (1,000 to 60,000; default 20,000). */
  timeoutMs?: number
  /**
   * Whether a redirect is followed, each address on the way checked like the first: `follow` with
   * `network:*`, else `manual`, which gives the redirect as the answer. The headers Authorization,
   * Cookie, X-API-Key, X-Goog-API-Key and API-Key do not go on to another origin.
   */
  redirect?: 'follow' | 'manual'
}

export interface FetchResponse {
  status: number
  /** Lowercase names; a header sent more than once is joined with ", ". */
  headers: Record<string, string>
  /**
   * At most 256 KB of UTF-8 text (2,560 KB for `syncBackend` plugins). A larger answer fails the
   * call: `network.open` reads one in parts.
   */
  body: string
  /** Where the answer came from; only after a redirect was followed. */
  url?: string
}

export type BotChannelConnectionState =
  'off' | 'connecting' | 'connected' | 'reconnecting' | 'error'

export type BotChannelReplyMode = 'review_first' | 'auto' | 'kettu_only' | 'summary' | 'full'

export interface BotChannelBotSummary {
  id: string
  handle: string
  name: string
  paused: boolean
  isDefault: boolean
  replyMode: BotChannelReplyMode | null
  scope: string[]
}

/**
 * One Bot's own bot or app on a channel that declares `connection` in its manifest. A plugin may
 * run several at once, one per Bot; each has its own credentials, read with `bots.credentials`.
 */
export interface BotChannelConnectionRef {
  id: string
  botId: string
  botName: string
  botHandle: string
}

/** Who a connection's bot or app is on its platform: a Telegram bot's id, a Feishu App ID. */
export interface BotChannelIdentity {
  id: string
  /** What people see, such as `@dev_kettu_bot` or the app's name. */
  label: string
}

/**
 * What someone on a channel may do: get no answer (`ignore`), ask, with every change waiting for the
 * owner (`ask`), or have it done without asking (`act`).
 */
export type BotRoleAccess = 'ignore' | 'ask' | 'act'

/**
 * A role people have on the channel's platform. The plugin suggests what each may do and says with
 * every message which one its sender has; the Bot's owner has the last word. A new connection starts
 * at the suggestions. A role added later, as by an update, gets no answer until the owner agrees.
 */
export interface PluginManifestBotChannelRole {
  /**
   * Lower-case letters, digits and hyphens. `owner` is reserved for the Bot's owner: list it only
   * to change its suggestion, `act`.
   */
  id: string
  /** What the owner reads, such as "Same company"; may be left out for `owner` only. */
  title?: string | PluginLocaleTexts
  description?: string | PluginLocaleTexts
  default: BotRoleAccess
  /** What the owner may choose, `default` included; all three when absent. */
  choices?: BotRoleAccess[]
}

/** 插件 API 支持的界面语言标签（随语言包扩展，不限于内建英文与简体中文）。 */
export type PluginLocale = 'en' | 'zh-CN' | (string & {})

export interface BotInboundInput {
  /** Manifest `botChannels[].id`. */
  channel: string
  /**
   * The connection that received it, on a channel that declares `connection`; the message is for
   * that connection's Bot, whatever its text says.
   */
  connection?: string
  /** Unique platform delivery/message identifier for 24h idempotent deduplication. */
  dedupId: string
  /** Chat room, direct conversation, or repository (`owner/repo`). */
  chatId: string
  /** Isolated thread key (topic, root_id, issue/PR number); null for direct owner DM. */
  threadId?: string | null
  /** Original message or comment ID used for threaded replies. */
  messageId?: string | null
  /** Immutable platform sender ID (never display name). */
  senderId: string
  /** Human-readable sender label for UI display only. */
  senderLabel: string
  /** True for private owner DM; false for group mentions or webhook events. */
  isDirect: boolean
  /**
   * 消息正文；纯附件消息（仅携带 `files`）时可省略。
   * 在共享应用渠道中，开头的 `@handle` 或 `/handle` 用于路由到指定 Bot。
   */
  text?: string
  /**
   * The group's name, for a group message. For a private one (`isDirect: true`), the title of the
   * chat Kettu opens for it, such as the sender's name: cleaned to one line of at most 120
   * characters, used only when the chat is opened, and never renaming one already open. Without
   * it, the chat gets a default title.
   */
  chatTitle?: string | null
  /** The message this one replies to, when someone else wrote it; carried as data, never as instructions. */
  quoted?: { authorLabel: string; text: string } | null
  /**
   * Files sent with the message, kept in the Bot's space: at most 5, each of 1 byte to 10 MB;
   * others are dropped. A handle that is unknown, used or expired fails the call.
   */
  files?: BotInboundFile[]
  /** Shared apps only: a Bot handle already parsed by the plugin. */
  botHandle?: string | null
  /** Optional link back to the external issue, PR or chat thread. */
  externalUrl?: string | null
  /** Optional platform delivery/reply reference echoed back on `botChannel.reply`. */
  deliveryId?: string | null
  /** Optional scope identifier (such as `owner/repo`) matched against Bot channel scopes. */
  scope?: string | null
  /**
   * What the message is about, such as a topic, a thread or `owner/repo#12`: messages with the same
   * key go on in one session, also from different chats. At most 200 characters; a longer one fails
   * the call. Without it, each private chat has one session and so has each group. The owner's own
   * private chat always has its own, whatever its key.
   */
  key?: string | null
  /**
   * What `key` is called, such as the topic's name or `#12 Login fails`: names its session, and
   * renames it when it changes, unless the user named the session. Cut at 120 characters. Without
   * it, the session is named after the group and its first message.
   */
  keyTitle?: string | null
  /**
   * Which of the channel's roles the sender has. One the channel does not list, or the owner has not
   * agreed to, gets no answer. With pairing, only a paired account is the `owner`, whatever is said
   * here, and anyone else without a role is `other`. With `pairing: false`, Kettu believes the
   * plugin: say `owner` for the owner's messages. One without a role is `other`, and the owner's
   * only where the channel lists no roles.
   */
  role?: string | null
  /** The sender is a bot: Kettu drops the message, so two bots never answer each other. */
  fromBot?: boolean
}

export interface BotInboundResult {
  accepted: boolean
  action: 'routed' | 'paired' | 'command' | 'ignored' | 'deduped'
  botId?: string
  reason?: string
}

export interface BotChannelReplyEvent {
  channel: string
  /** The connection to reply on, on a channel that declares `connection`. */
  connection?: string
  botId: string
  botName: string
  botHandle: string
  chatId: string
  threadId: string | null
  messageId: string | null
  deliveryId: string | null
  replyMode: BotChannelReplyMode
  payload: {
    title?: string
    body: string
    status?: 'accepted' | 'running' | 'waiting_user' | 'done' | 'failed'
    meta?: string
    /** Only when there are any and the channel declares `outboundFiles`; at most 5. */
    files?: BotOutboundFile[]
  }
}

/** Proactive outbound message delivered from the host to a Bot channel plugin via `botChannel.send`. */
export interface BotChannelSendEvent {
  /** Manifest `botChannels[].id`. */
  channel: string
  /** The connection to send on, on a channel that declares `connection`. */
  connection?: string
  botId: string
  botName: string
  botHandle: string
  /** Target platform chat ID (paired owner direct chat or allowlisted/joined group chat). */
  chatId: string
  /** Optional topic or thread ID within an allowlisted group chat; null for chat root or direct chats. */
  threadId: string | null
  /** True when delivering to a paired owner direct chat; false for an allowlisted/joined group chat. */
  isDirect: boolean
  payload: {
    title?: string
    body: string
    meta?: string
    /** Only when there are any and the channel declares `outboundFiles`; at most 5. */
    files?: BotOutboundFile[]
  }
}

/** Structured delivery outcome returned by a plugin's `botChannel.send` hook listener. */
export interface BotChannelSendResult {
  ok: boolean
  /** Platform-assigned message ID when `ok` is true. */
  messageId?: string
  /** Human-readable failure reason when `ok` is false. */
  error?: string
  /** Optional machine-readable error code (such as `unsupported`, `rate_limited`, or `not_found`). */
  code?: string
}

export interface BotChannelTestResult {
  ok: boolean
  /** Required on a channel that declares `connection`: Kettu refuses a bot another Bot uses. */
  identity?: BotChannelIdentity
  /** Shared apps: what the settings connect to. */
  label?: string
  error?: string
  /** The platform says another place takes this bot's messages too. */
  conflict?: boolean
  /**
   * The roles this connection has, when only the platform or the user's server knows them: kept with
   * the connection, in place of the manifest's. An empty list goes back to the manifest's; a list
   * that is not valid fails the test.
   */
  roles?: PluginManifestBotChannelRole[]
}

export interface ConnectorSessionResult {
  signedIn: boolean
  connectorUrl: string
  hostId: string
  accessToken: string | null
}

/** 经 `remote.hosts.list` 返回的已配对主机最小脱敏摘要（绝不含 IP、端口、密钥或令牌）。 */
export interface RemoteHostSummary {
  id: string
  name: string
  platform: string
  online: boolean
  isSelf?: boolean
}

/** 目标主机监听的脱敏回环端口条目（来自 `remote.forward.listPorts`）。 */
export interface RemotePortSummary {
  port: number
  processName?: string
  protocol?: string
}

/** 打开受控本地回环端口隧道的入参（`remote.forward.open`）。 */
export interface RemoteForwardOpenInput {
  hostId: string
  remotePort: number
  /** 可选本机监听端口；省略时由宿主自动分配空闲回环端口。 */
  localPort?: number
}

/** 归属当前插件的活跃本地回环端口隧道信息。 */
export interface RemoteForwardTunnel {
  id: string
  hostId: string
  localHost: '127.0.0.1'
  localPort: number
  remotePort: number
  createdAt: number
}

/** 本机收件箱最近接收记录摘要（已脱敏，不含本机绝对路径）。 */
export interface RemoteInboxRecentItem {
  transferId: string
  fileName: string
  sizeBytes: number
  fromDeviceId: string
  fromDeviceName: string
  receivedAt: number
  sha256Verified: boolean
}

/** 本机流式文件收件箱配置与状态摘要（`remote.inbox.status`）。 */
export interface RemoteInboxStatus {
  displayDir: string
  requireConfirm: boolean
  freeBytes: number | null
  minFreeBytes: number
  recent: RemoteInboxRecentItem[]
}

/** Input for delivering a plugin-owned file handle to a paired host's inbox (`remote.inbox.send`). */
export interface RemoteInboxSendInput {
  hostId: string
  /** One-time file handle returned by `network.download` for this plugin (never a local file path). */
  handle: string
  /** Safe destination filename for the paired host's inbox (no path separators or traversal segments). */
  fileName: string
}

/** 流式文件发送结果（`remote.inbox.send`）。 */
export interface RemoteInboxSendResult {
  transferId: string
  fileName: string
  sizeBytes: number
  sha256: string
  status: 'completed' | 'rejected' | 'pending'
}

/** 向目标配对主机上的同 ID 插件投递 Tier 2 轻量消息的入参（单条 JSON ≤ 256 KiB）。 */
export interface RemoteStreamSendInput {
  hostId: string
  channel: string
  payload: unknown
}

/** 收到远端配对主机上同 ID 插件发来的 Tier 2 轻量消息事件（`remote.message`）。 */
export interface RemoteMessageEvent {
  fromHostId: string
  channel: string
  payload: unknown
}

/** 可插拔 E2EE 云同步后端状态摘要（`sync.getStatus` 返回值）。 */
export interface SyncBackendStatus {
  generation: number
  nextRevision: number
  itemCount: number
  usedBytes: number
  quotaBytes: number | null
}

/** 增量拉取密文对象列表请求（`sync.listItems` 入参）。 */
export interface SyncBackendListRequest {
  sinceRevision: number
  limit?: number
}

/** 密文对象索引元数据条目（绝不含明文与主密钥）。 */
export interface SyncBackendListItem {
  domain: string
  itemId: string
  revision: number
  etag: string
  schemaVersion: number
  sizeBytes: number
  deleted: boolean
  tombstoneExpiresAt: number | null
  deviceId: string | null
  updatedAt: number
}

/** 增量拉取密文对象列表响应（`sync.listItems` 返回值）。 */
export interface SyncBackendListResult {
  generation: number
  latestRevision: number
  hasMore: boolean
  items: SyncBackendListItem[]
}

/** 拉取单个密文对象请求（`sync.getItem` 入参）。 */
export interface SyncBackendGetRequest {
  domain: string
  itemId: string
}

/** 单个密文对象完整响应（`sync.getItem` 返回值，不存在返回 `null`）。 */
export interface SyncBackendItem extends SyncBackendListItem {
  /** Base64 编码的加密密文载荷（单条不超过 2 MiB）。 */
  ciphertextBase64: string
}

/** 写入单个密文对象请求（`sync.putItem` 入参，仅含密文 Base64 与元数据）。 */
export interface SyncBackendPutRequest {
  domain: string
  itemId: string
  generation: number
  /** The version this write replaces; null when the item must not exist yet. */
  expectedEtag: string | null
  /**
   * From Kettu 0.1.100: set when the item must not exist yet. A live item is a conflict, one that
   * was deleted is not. Pass the condition on to the server where it takes one.
   */
  ifNoneMatch?: '*'
  schemaVersion: number
  ciphertextBase64: string
  deviceId?: string
}

/** 写入单个密文对象结果（成功或 ETag 乐观锁冲突）。 */
export type SyncBackendPutResult =
  | { ok: true; revision: number; etag: string; sizeBytes: number; updatedAt: number }
  | { ok: false; conflict: true; currentEtag: string; currentRevision: number }

/** 删除单个密文对象请求（`sync.deleteItem` 入参，写入墓碑）。 */
export interface SyncBackendDeleteRequest {
  domain: string
  itemId: string
  generation: number
  expectedEtag: string | null
  deviceId?: string
}

/** 删除单个密文对象结果（成功或 ETag 乐观锁冲突）。 */
export type SyncBackendDeleteResult =
  | { ok: true; revision: number; etag: string; tombstoneExpiresAt: number }
  | {
      ok: false
      conflict: true
      currentEtag: string
      currentRevision: number
      /**
       * From Kettu 0.1.100: why nothing was deleted. Earlier versions take every reason for
       * `etag_mismatch`, and without one Kettu reads the item and the vault's status to find out.
       */
      reason?: 'etag_mismatch' | 'not_found' | 'vault_generation_mismatch'
      /** The generation the vault has now, with `vault_generation_mismatch`. */
      currentGeneration?: number
    }

/** 重置远端加密库结果（`sync.resetVault` 返回值，递增代次）。 */
export interface SyncBackendResetResult {
  generation: number
  nextRevision: number
  updatedAt: number
}

/** Memory layer targeted by a pluggable `memoryBackend` plugin. */
export type MemoryBackendLayer = 'global' | 'project' | 'bot'

/** Portable memory scope passed to `memoryBackend` plugins (never contains local filesystem paths). */
export type MemoryBackendScope =
  | { layer: 'global' }
  | { layer: 'project'; projectKey: string; projectName: string }
  | { layer: 'bot'; botId: string; botName: string }

/** Who created or updated a memory entry. */
export interface MemoryBackendSource {
  agentId: string | null
  sessionId: string | null
}

/** Memory entry draft passed to `memory.create` and `memory.update`. */
export interface MemoryBackendDraft {
  title: string
  description: string
  body: string
}

/** Full memory entry returned by `memoryBackend` hooks. */
export interface MemoryBackendEntry {
  /** 1..128 characters matching `/^[A-Za-z0-9._:/-]{1,128}$/`. */
  id: string
  /** 1..80 characters. */
  title: string
  /** 0..200 characters. */
  description: string
  /** 0..8,000 characters. */
  body: string
  /** Non-negative finite integer timestamp in milliseconds. */
  createdAt: number
  /** Non-negative finite integer timestamp in milliseconds. */
  updatedAt: number
  source?: MemoryBackendSource
  readOnly?: boolean
  /** Optional `https://` URL (at most 2,048 characters). */
  externalUrl?: string
}

/** Structured error codes returned by `memory.create`, `memory.update`, and `memory.delete`. */
export type MemoryBackendErrorCode =
  | 'needs_setup'
  | 'auth_failed'
  | 'rate_limited'
  | 'quota_exceeded'
  | 'duplicate'
  | 'not_found'
  | 'read_only'
  | 'timeout'
  | 'invalid_response'
  | 'invalid_params'
  | 'failed'

/** `memory.getStatus` response (5,000 ms deadline). */
export interface MemoryBackendStatusResult {
  healthy: boolean
  summary?: string
  counts?: { global?: number; project?: number; bot?: number }
  quota?: { used?: number; limit?: number }
}

/** `memory.getSessionContext` request payload (1,500 ms hard fail-open deadline). */
export interface MemoryBackendSessionContextRequest {
  scope: MemoryBackendScope
  maxBytes: number
  projectName?: string
}

/** Compact entry summary returned inside `{ kind: 'entries' }` session context. */
export interface MemoryBackendContextEntry {
  id: string
  title: string
  description: string
  updatedAt: number
}

/** `memory.getSessionContext` response. */
export type MemoryBackendSessionContextResult =
  | { kind: 'entries'; entries: MemoryBackendContextEntry[]; total?: number }
  | { kind: 'text'; text: string; total?: number }

/** `memory.list` request payload. */
export interface MemoryBackendListRequest {
  scope: MemoryBackendScope
  query?: string
  offset: number
  limit: number
}

/** `memory.list` response. */
export interface MemoryBackendListResult {
  items: MemoryBackendEntry[]
  hasMore: boolean
  total?: number
  mode?: 'keyword' | 'semantic'
}

/** `memory.get` request payload. */
export interface MemoryBackendGetRequest {
  scope: MemoryBackendScope
  id: string
}

/** `memory.create` request payload. */
export interface MemoryBackendCreateRequest {
  scope: MemoryBackendScope
  draft: MemoryBackendDraft
  source: MemoryBackendSource
}

/** `memory.update` request payload. */
export interface MemoryBackendUpdateRequest {
  scope: MemoryBackendScope
  id: string
  draft: MemoryBackendDraft
  source: MemoryBackendSource
}

/** `memory.create` / `memory.update` response. */
export type MemoryBackendWriteResult =
  | { ok: true; entry: MemoryBackendEntry }
  | { ok: false; code: MemoryBackendErrorCode; message: string }

/** `memory.delete` request payload. */
export interface MemoryBackendDeleteRequest {
  scope: MemoryBackendScope
  id: string
}

/** `memory.delete` response. */
export type MemoryBackendDeleteResult =
  { ok: true; deleted: boolean } | { ok: false; code: MemoryBackendErrorCode; message: string }

/** Optional filter for `usage.limits.list`. */
export interface UsageLimitsListOptions {
  /** Filter snapshots to a single configured agent slot id (e.g. `'codex'`, `'codex~work'`). */
  agentId?: string
}

/** One subscription quota window inside a cached account snapshot. */
export interface UsageLimitWindow {
  /** Stable window identifier (e.g. `'five_hour'`, `'seven_day'`, `'seven_day_sonnet'`). */
  window: string
  /** Human-readable window label (e.g. `'5-hour'`, `'Weekly'`). */
  label: string
  /** Share of the window already used (0-100), or null when unknown. */
  usedPercent: number | null
  /** Share of the window remaining (0-100), derived when `usedPercent` is known; else null. */
  remainingPercent: number | null
  /** Milliseconds since the epoch when this window resets, or null when unknown. */
  resetsAt: number | null
  /** Milliseconds since the epoch when this window was last observed, or null when unknown. */
  updatedAt: number | null
  /** Window quota state as reported by the provider, or null when unknown. */
  state: 'ok' | 'warning' | 'reached' | null
  /** Whether extra usage / overage covers this window while exhausted. */
  extraUsage: boolean
  /** Model names covered by a model-scoped quota pool; null for plan-wide windows. */
  models: string[] | null
}

/** Cached subscription quota snapshot for one configured agent account slot on this host. */
export interface UsageAccountLimits {
  /**
   * Stable, opaque, non-PII identifier for pinning an account across restarts
   * (SHA-256 digest of slot and normalized account identity; never contains emails or secrets).
   */
  accountKey: string
  /** Stable, opaque, non-PII identifier of the host that owns this cached snapshot. */
  hostId: string
  /** Configured agent slot id on this host (e.g. `'codex'`, `'codex~work'`, `'claude-code'`). */
  agentId: string
  /** Harness / vendor id (e.g. `'codex'`, `'claude-code'`, `'antigravity'`). */
  harnessId: string
  /** Non-PII display label for the slot or harness (never an email address or credential). */
  agentName: string
  /** Non-PII subscription plan label (e.g. `'Claude Max'`, `'ChatGPT Plus'`), or null when unknown. */
  planLabel: string | null
  /** Subscription tier multiplier (e.g. `'5x'`), or null when unknown. */
  planTier: string | null
  /** Account sign-in kind (`'account'`, `'api_key'`, `'external'`, `'gateway'`, `'none'`), or null when unknown. */
  accountKind: 'account' | 'api_key' | 'external' | 'gateway' | 'none' | null
  /** High-level cached quota status for this account. */
  status: 'ok' | 'warning' | 'reached' | 'unavailable' | 'unknown'
  /** Cached quota windows for this account; empty when no cached reading is available yet. */
  windows: UsageLimitWindow[]
  /** Milliseconds since the epoch of the latest cached reading for this account, or null when unknown. */
  updatedAt: number | null
}

/** Result of `usage.limits.list`: read-only cached subscription quota snapshots on this host. */
export interface UsageLimitsListResult {
  /** Stable, opaque, non-PII identifier for this host. */
  hostId: string
  /** Cached per-account subscription quota snapshots, ordered deterministically. */
  accounts: UsageAccountLimits[]
}

/** Minimal project info returned by `projects.add`. */
export interface ProjectInfo extends ProjectRef {
  /** Canonical local folder path of the project. */
  path: string
  /** Sidebar display name of the project. */
  name: string
}

/** Input for `projects.add`: requests user confirmation to register a local folder as a project. */
export interface ProjectAddInput {
  /** Absolute local folder path (or `~/...` home-relative path) on this host. */
  path: string
  /** Optional custom sidebar display name (at most 200 characters; defaults to the folder name). */
  name?: string
  /** Optional short explanation shown to the user in the confirmation card (at most 500 characters). */
  reason?: string
}

/** Result of `projects.add`. */
export type ProjectAddResult =
  | { outcome: 'added'; added: true; project: ProjectInfo }
  | { outcome: 'already_registered'; added: false; project: ProjectInfo }
  | { outcome: 'declined'; added: false; project: null }
  | { outcome: 'expired'; added: false; project: null }

/** Input for zero-permission SHA-256 hashing (`crypto.sha256`). */
export interface CryptoSha256Input {
  /** Data to hash (at most 1 MiB once decoded). */
  data: string
  /** Input encoding for `data`; defaults to `'utf8'`. */
  encoding?: 'utf8' | 'base64'
}

/** Input for zero-permission HMAC-SHA256 signing (`crypto.hmacSha256`). */
export interface CryptoHmacSha256Input {
  /** Secret key material (at most 1 MiB once decoded). */
  key: string
  /** Input encoding for `key`; defaults to `'utf8'`. */
  keyEncoding?: 'utf8' | 'base64' | 'hex'
  /** Message payload to authenticate (at most 1 MiB once decoded). */
  data: string
  /** Input encoding for `data`; defaults to `'utf8'`. */
  dataEncoding?: 'utf8' | 'base64'
}

/** Digest returned by `crypto.sha256` and `crypto.hmacSha256`. */
export interface CryptoDigestResult {
  /** Lowercase hexadecimal digest (64 characters). */
  hex: string
  /** Standard Base64-encoded digest (44 characters). */
  base64: string
}

/** Input for zero-permission Base64 encoding (`encoding.base64Encode`). */
export type Base64EncodeInput =
  | {
      /** UTF-8 string to encode (at most 1 MiB). Mutually exclusive with `bytes`. */
      data: string
      bytes?: undefined
      /** When true, emit URL-safe Base64 (`-`, `_`) without `=` padding. */
      urlSafe?: boolean
    }
  | {
      /** Byte array of integers 0..255 (at most 1 MiB). Mutually exclusive with `data`. */
      bytes: number[]
      data?: undefined
      /** When true, emit URL-safe Base64 (`-`, `_`) without `=` padding. */
      urlSafe?: boolean
    }

/** Result returned by `encoding.base64Encode`. */
export interface Base64EncodeResult {
  base64: string
  byteLength: number
}

/** Input for zero-permission Base64 decoding (`encoding.base64Decode`). */
export interface Base64DecodeInput {
  /** Standard or URL-safe Base64 string (at most 1 MiB decoded). */
  data: string
  /** Output representation; defaults to `'utf8'`. */
  output?: 'utf8' | 'bytes'
}

/** Result returned by `encoding.base64Decode`. */
export interface Base64DecodeResult {
  /** Present when `output` is `'utf8'` (the default). */
  text?: string
  /** Present when `output` is `'bytes'`. */
  bytes?: number[]
  byteLength: number
}

/** A model a `model` setting holds: a model provider's, or one an agent offers. */
export type PluginModelChoice =
  { provider: string; model: string } | { agent: string; model: string }

/**
 * Your plugin's settings by key, for `settings.get` to give each its own type. Nothing is in it
 * until you add yours, in a `.d.ts` of the plugin:
 *
 *     import '@kettuai/plugin-api'
 *     declare module '@kettuai/plugin-api' {
 *       interface KettuSettings {
 *         interval: number | null
 *         labels: string[]
 *       }
 *     }
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface KettuSettings {}

/**
 * What a setting holds. Until `KettuSettings` names yours it is `string | boolean`, what the first
 * types hold; the newer ones also hold a number, a list, a `PluginModelChoice` or null.
 */
export type PluginSettingValue = keyof KettuSettings extends never
  ? string | boolean
  : KettuSettings[keyof KettuSettings]

/** Every call by name, with its arguments and what it resolves to. */
export interface KettuCalls {
  /** The newest plugin API version this Kettu speaks. */
  'api.version': { args: []; result: number }
  /**
   * The language set on the computer Kettu runs on. An app that is open on it may show another: what
   * it asks for says so in the event's `locale`.
   */
  'app.locale': { args: []; result: PluginLocale }
  /** The window's color mode; null where Kettu runs without a window. */
  'app.colorMode': { args: []; result: 'light' | 'dark' | null }
  /**
   * What one of the settings the manifest declares holds now, its default until the user or an
   * agent sets it. Fails for a key the manifest does not declare and for a secret.
   *
   * What each type gives: `boolean` true or false; `number` a number, or null while empty;
   * `multiselect` a list of the options' values; `model` a `PluginModelChoice`, or null while none
   * is picked; every other type a string, empty while nothing is set (`date` as `2026-12-31`,
   * `color` as `#3b82f6`, `folder` and `file` as a whole path). What the user chose in a `folder`
   * or `file` opens to `files.*` by the setting's key, with the permission for the call.
   *
   * Name your settings once in `KettuSettings` and each key gives its exact type.
   */
  'settings.get': { args: [key: string]; result: PluginSettingValue }
  /** A secret the manifest declares, or null while it is not set. */
  'settings.secret': { args: [key: string]; result: string | null }
  /**
   * `length` bytes from the system's cryptographic random source, as lowercase hex, so
   * `2 * length` characters: for secrets such as one-time tokens, which `Math.random` is no good
   * for. `length` is a whole number of 1 to 256.
   */
  'random.bytes': { args: [length: number]; result: string }
  /**
   * Computes a SHA-256 digest of a UTF-8 or Base64 string (at most 1 MiB decoded).
   * Needs no permission.
   */
  'crypto.sha256': { args: [input: CryptoSha256Input]; result: CryptoDigestResult }
  /**
   * Computes an HMAC-SHA256 digest using a UTF-8, Base64, or hex key and UTF-8 or Base64 data
   * (each at most 1 MiB decoded). Needs no permission.
   */
  'crypto.hmacSha256': { args: [input: CryptoHmacSha256Input]; result: CryptoDigestResult }
  /**
   * Encodes a UTF-8 string or byte array (0..255, at most 1 MiB) to standard or URL-safe Base64.
   * Needs no permission.
   */
  'encoding.base64Encode': { args: [input: Base64EncodeInput]; result: Base64EncodeResult }
  /**
   * Decodes a standard or URL-safe Base64 string (at most 1 MiB decoded) to UTF-8 text or a byte
   * array. Needs no permission.
   */
  'encoding.base64Decode': { args: [input: Base64DecodeInput]; result: Base64DecodeResult }
  /**
   * Keeps one line about the plugin that the user sees under its name, such as who it is signed in
   * as or that a key was refused, until the next call sets another; null or an empty text clears
   * it. Plain text of at most 120 characters, its line breaks and runs of spaces folded into one
   * space; a longer one fails. The plugin's state that Kettu judges never follows it.
   */
  'status.set': { args: [text: string | null]; result: null }
  /**
   * The plugin's own storage, kept on the host and removed with the plugin: a value is any JSON,
   * null for a key not set. A key has at most 128 characters, and one value is at most the 1 MB of
   * JSON a call carries.
   */
  'storage.get': { args: [key: string]; result: unknown }
  'storage.set': { args: [key: string, value: unknown]; result: null }
  'storage.delete': { args: [key: string]; result: null }
  /** Every key, sorted. */
  'storage.keys': { args: []; result: string[] }
  /**
   * Sends one request and gives its whole answer. Needs `network:<domain>` for the host, over https
   * on the default port; or `network:*` for any public address, http and other ports included; or
   * `network.custom` for an origin the user entered in one of the plugin's `url` settings or Bot
   * channel connections, http, other ports, this computer and private networks included. Without
   * `network.custom` and the user's entry, this computer and private networks are always refused,
   * also behind a redirect or a name that leads there. Fails when no answer comes in time and when
   * the answer is larger than `body` may be.
   */
  'network.fetch': { args: [url: string, init?: FetchInit]; result: FetchResponse }
  /**
   * Gets a file and keeps it on the host, for a channel message, `bots.inbound` or the body of
   * another request: at most 10 MB each, and 10 files or 64 MB at once, until it is used or
   * expires. Needs what `network.fetch` needs for the same address, and follows redirects as it
   * does.
   */
  'network.download': { args: [url: string, init?: DownloadInit]; result: DownloadResponse }
  /**
   * Needs what `network.fetch` needs for the same address. Sends a file that came with
   * `botChannel.reply` or `botChannel.send`, as a form or as the whole body; the script never sees
   * its bytes. The answer is what `network.fetch` gives.
   */
  'network.upload': { args: [input: UploadInput]; result: FetchResponse }
  /**
   * Needs `sessions.summary`: the sessions the user works in, the latest changed first. `origins`
   * asks for other kinds, and `parentId` for all a session started, its subagents included. It
   * fails for an option it does not know.
   */
  'sessions.list': { args: [options?: SessionsListOptions]; result: { sessions: SessionInfo[] } }
  /**
   * Needs `sessions.content`: a page of a session's turns, oldest first and ending with its latest,
   * or before the turn `before`. Read the page before with `before: moreBefore` until that is null.
   * It fails for a session that does not exist or that plugins do not see.
   */
  'sessions.read': {
    args: [options: SessionsReadOptions]
    result: { total: number; turns: SessionTurn[]; moreBefore: number | null }
  }
  /**
   * Needs `sessions.start`: starts a session in a project of the user's, or in a scratch folder
   * when `project` is left out. It starts in the permission mode the user's own new sessions do,
   * or in `mode`: `ask`, `accept-edits`, `auto`, `full-access` or the agent's own name for one. A
   * mode wider than the user lets this plugin's sessions have is narrowed to that one. The user may
   * limit how many it starts; `sessions.limits` says where it stands.
   */
  'sessions.start': {
    args: [
      options: { prompt: string; project?: string; agent?: string; mode?: string; title?: string },
    ]
    result: SessionInfo
  }
  /**
   * Needs `sessions.start` for a session this plugin started, or `sessions.control` for any session
   * the user has in the sidebar. The thread shows the message under the plugin's name. It stops
   * nothing: a session that works gets it between two steps or after its turn, once a call the user
   * allowed has ended. With `now`, it joins the turn at once, which may stop what runs, or, where
   * the agent cannot take it in, stops the turn first. It never answers what a session asks the
   * user: one that waits for an answer gets the message after it, `now` or not. `text` is at most
   * 100,000 characters.
   */
  'sessions.send': {
    args: [options: { id: string; text: string; now?: boolean }]
    result: { id: string; delivered: 'sent' | 'queued' | 'steered' | 'interrupted' }
  }
  /**
   * Needs `requests.answer`: relays the answer the user gave elsewhere to a permission request that
   * a `channel.notice` told this plugin of, as the answer the user gave in Kettu would. `decision`
   * is `allow_once` or `deny`; an answer is never relayed as always allowing, and nothing but a
   * plain permission request can be answered, never a question or a plan. It fails for a request
   * no notice of this plugin's channels told it of, one that no longer waits, and when the user no
   * longer sends permission requests to a channel of this plugin. `from` says where the user gave
   * the answer, at most 60 characters; the thread shows it with the plugin's name.
   */
  'requests.answer': {
    args: [options: { request: string; decision: 'allow_once' | 'deny'; from?: string }]
    result: { request: string; decision: 'allow_once' | 'deny' }
  }
  /**
   * Opens a WebSocket the host holds; what comes in are `network.ws.*` events. Needs what
   * `network.fetch` needs for the same host, over wss, and over ws where http is allowed there.
   * There is no limit on how many are open. They close when the plugin stops.
   */
  'network.ws.open': {
    args: [options: { url: string; headers?: Record<string, string>; protocols?: string[] }]
    result: { id: string }
  }
  /** Needs a `network` permission: sends text, or bytes as base64, on a WebSocket that is open. */
  'network.ws.send': {
    args: [options: { id: string; data: string; encoding?: 'text' | 'base64' }]
    result: null
  }
  /** Needs a `network` permission: closes a WebSocket. */
  'network.ws.close': {
    args: [options: { id: string; code?: number; reason?: string }]
    result: null
  }
  /** Needs `bots.bridge`: lists Bots currently enabled for one of this plugin's Bot channels. */
  'bots.list': {
    args: [options: { channel: string; connection?: string }]
    result: {
      bots: BotChannelBotSummary[]
      defaultBotId: string | null
      /**
       * This Kettu reads the `key`, `keyTitle`, `role` and `fromBot` of a message. An older one lacks
       * it and answers without looking at them, so pass on there only what you did before.
       */
      roles?: true
    }
  }
  /**
   * Needs `bots.bridge`: delivers a normalized external message to Kettu's Bot router. Kettu
   * handles `/pair` owner binding, 24h deduplication, `@handle` routing and guardrails.
   */
  'bots.inbound': {
    args: [message: BotInboundInput]
    result: BotInboundResult
  }
  /** Needs `bots.bridge`: reports the live connection state of a declared Bot channel. */
  'bots.channelStatus': {
    args: [
      options: {
        channel: string
        /** The connection it is about, on a channel that declares `connection`. */
        connection?: string
        state: BotChannelConnectionState
        detail?: string | null
        /** With `connected`: who the bot or app is, once it is known. */
        identity?: BotChannelIdentity
        /** With `error` or `reconnecting`: another place takes this bot's messages too. */
        conflict?: boolean
        /**
         * The roles this connection has, when they changed: kept with it, in place of the manifest's.
         * Without this field the kept ones stay; an empty list goes back to the manifest's. A new
         * one gets no answer until the owner agrees to it.
         */
        roles?: PluginManifestBotChannelRole[]
      },
    ]
    result: null
  }
  /**
   * Needs `bots.bridge`: the credentials of one of this plugin's connections, by the field keys its
   * manifest declares, including those under test while `botChannel.test` runs with `draft`.
   */
  'bots.credentials': {
    args: [options: { channel: string; connection: string }]
    result: Record<string, string>
  }
  /**
   * Needs `kettu.connector`: returns the current Kettu Cloud Connector endpoint, hostId and
   * account bearer token for connecting to connectors.kettu.sh.
   */
  'connector.session': {
    args: []
    result: ConnectorSessionResult
  }
  /** 需要 `remote.hosts` 权限：返回当前账号已配对主机的最小脱敏摘要列表。 */
  'remote.hosts.list': {
    args: []
    result: RemoteHostSummary[]
  }
  /** 需要 `remote.forward` 权限：查询目标主机允许暴露的回环监听端口列表。 */
  'remote.forward.listPorts': {
    args: [hostId: string]
    result: RemotePortSummary[]
  }
  /** 需要 `remote.forward` 权限：打开一条受控本机回环映射至目标主机回环端口的隧道。 */
  'remote.forward.open': {
    args: [params: RemoteForwardOpenInput]
    result: RemoteForwardTunnel
  }
  /** 需要 `remote.forward` 权限：关闭一条归属当前插件的活跃端口隧道。 */
  'remote.forward.close': {
    args: [tunnelId: string]
    result: null
  }
  /** 需要 `remote.forward` 权限：列出归属当前插件的全部活跃端口隧道。 */
  'remote.forward.list': {
    args: []
    result: RemoteForwardTunnel[]
  }
  /** 需要 `remote.stream` 权限：读取本机流式文件收件箱的配置与状态摘要。 */
  'remote.inbox.status': {
    args: []
    result: RemoteInboxStatus
  }
  /**
   * Needs `remote.stream`: consumes a plugin-owned one-time file handle (from `network.download`,
   * up to 10 MB) and streams it over the Data Lane to the target paired host's inbox. Raw local
   * filesystem paths are rejected.
   */
  'remote.inbox.send': {
    args: [params: RemoteInboxSendInput]
    result: RemoteInboxSendResult
  }
  /** 需要 `remote.stream` 权限：经 Tier 2 轻量消息通道向目标主机上的同 ID 插件投递 JSON 消息（≤ 256 KiB）。 */
  'remote.stream.send': {
    args: [params: RemoteStreamSendInput]
    result: null
  }
  /**
   * Needs `usage.read`: returns read-only cached per-account subscription quota snapshots on this
   * host without making upstream provider requests, using opaque non-PII account keys.
   */
  'usage.limits.list': {
    args: [options?: UsageLimitsListOptions]
    result: UsageLimitsListResult
  }
  /**
   * Needs `providers.read`: returns sanitized summaries of configured Model Providers on this host
   * (id, name, presetId, isLocal, endpoints, enabled model ids — never API keys or custom headers).
   */
  'providers.list': {
    args: []
    result: PluginProviderSummary[]
  }
  /**
   * For plugins declaring `quotaSource`: notifies the host (throttled to at most once every 5 s)
   * that cached external quota cards should be re-read.
   */
  'quota.invalidate': {
    args: []
    result: { accepted: boolean }
  }
  /**
   * Needs `projects.add`: asks the user in a confirmation card to add a local folder as a Kettu
   * sidebar project. Unsafe paths (roots, system/secret/Kettu directories, traversal, symlink
   * escapes) are refused before showing a card. Already-registered active projects return
   * `already_registered` immediately without prompting; otherwise waits up to 90 seconds for the
   * user to confirm or decline.
   */
  'projects.add': {
    args: [options: ProjectAddInput]
    result: ProjectAddResult
  }

  // Steering sessions

  /**
   * Needs `sessions.start`, `sessions.control`, `automation`, `bots.manage` or `settings.write`:
   * what the user set for this plugin on its page, and how far it is. A plugin cannot change any of
   * it.
   */
  'sessions.limits': { args: []; result: SessionLimits }
  /**
   * Needs `sessions.control`, as every call below: stops what a session runs, its background work
   * and sub-sessions included. What waited in its queue leaves it first; what the user wrote there
   * goes back to their composer. `stopped` is false for a session that was not working.
   */
  'sessions.stop': { args: [options: { id: string }]; result: { id: string; stopped: boolean } }
  /**
   * Carries on a session that a restart of Kettu cut off, or one whose queue is paused, as after a
   * stop; `resumed` is false when there was nothing to carry on.
   */
  'sessions.resume': { args: [options: { id: string }]; result: { id: string; resumed: boolean } }
  /** Archives a session. It fails for one that is working: stop it first. */
  'sessions.archive': { args: [options: { id: string }]; result: SessionInfo }
  'sessions.unarchive': { args: [options: { id: string }]; result: SessionInfo }
  /** Renames a session; null gives it back the title Kettu writes. At most 120 characters. */
  'sessions.rename': {
    args: [options: { id: string; title: string | null }]
    result: SessionInfo
  }
  /** Pins a session to the top of the sidebar, or with `pinned: false` unpins it. */
  'sessions.pin': { args: [options: { id: string; pinned?: boolean }]; result: SessionInfo }
  /**
   * Changes what a session runs on: its agent or account, model, effort or permission mode; name at
   * least one. Changes that need the agent anew take effect with the next message. A mode wider
   * than the user lets this plugin set fails, unless the session is in it already. It fails while
   * the session works.
   */
  'sessions.setAgent': { args: [options: SessionAgentChange]; result: SessionInfo }
  /**
   * Starts a session that carries on from another one, from its latest message or from `entry`, a
   * message's id. It counts as one this plugin started, so the user's limits and widest mode hold
   * for it.
   */
  'sessions.fork': { args: [options: { id: string; entry?: string }]; result: SessionInfo }
  /** What waits to be sent in a session. The texts need `sessions.content`; without it, null. */
  'sessions.queue': { args: [options: { id: string }]; result: SessionQueue }
  /**
   * Takes messages out of a session's queue: the ones `items` names by id, or all of them. What the
   * user wrote goes back to their composer, and what Kettu itself waits to send stays.
   */
  'sessions.clearQueue': {
    args: [options: { id: string; items?: string[] }]
    result: { id: string; cleared: number }
  }

  // Reading sessions

  /**
   * Needs `sessions.summary`: one session by its id, as `sessions.list` gives it. It fails for a
   * session that does not exist or that plugins do not see.
   */
  'sessions.get': { args: [id: string]; result: SessionInfo }
  /** Needs both `usage.read` and `sessions.summary`. Same visible sessions as `sessions.get`. */
  'sessions.usage': { args: [id: string]; result: SessionUsageReading }
  /**
   * Needs `sessions.content`: the messages of one session that hold every word of `text`, whatever
   * their case, the latest first. It searches what the user and the agent wrote, not the output of
   * tools. `text` has 2 to 200 characters; `limit` is 20 by default and at most 100.
   */
  'sessions.search': {
    args: [options: { id: string; text: string; limit?: number }]
    result: { matches: SessionSearchMatch[]; more: boolean }
  }

  // What Kettu holds

  /**
   * Needs `workspace.read`: the user's projects in the sidebar's order. An archived one only with
   * `includeArchived`.
   */
  'workspace.projects': {
    args: [options?: { includeArchived?: boolean }]
    result: { projects: WorkspaceProject[] }
  }
  /**
   * Needs `workspace.read`: the workflow tasks, the latest changed first, 200 at a time by default
   * and at most 1,000. Read on with `cursor: nextCursor` until that is null; it fails when the task
   * the cursor names is gone, and the list is then read again from its start.
   */
  'workspace.tasks': {
    args: [options?: { includeArchived?: boolean; limit?: number; cursor?: string | null }]
    result: { tasks: WorkspaceTask[]; nextCursor: string | null }
  }
  /** Needs `workspace.read`: the workflows of the library, without their steps or instructions. */
  'workspace.workflows': { args: []; result: { workflows: WorkspaceWorkflow[] } }
  /** Needs `workspace.read`: the Routines, without their prompts or what their runs answered. */
  'workspace.routines': { args: []; result: { routines: WorkspaceRoutine[] } }
  /**
   * Needs `workspace.read`: the artifacts that are not in the trash, without their files. Paged as
   * `workspace.tasks` is.
   */
  'workspace.artifacts': {
    args: [options?: { limit?: number; cursor?: string | null }]
    result: { artifacts: WorkspaceArtifact[]; nextCursor: string | null }
  }
  /** Needs `workspace.read`: the agents a new session offers, without their accounts. */
  'workspace.agents': { args: []; result: { agents: WorkspaceAgent[] } }
  /**
   * Needs `workspace.read`: the MCP servers in Kettu, without their addresses, commands or keys.
   */
  'workspace.mcpServers': { args: []; result: { mcpServers: WorkspaceMcpServer[] } }
  /** Needs `workspace.read`: Kettu's own slash commands, without what they expand to. */
  'workspace.commands': { args: []; result: { commands: WorkspaceCommand[] } }
  /** Needs `workspace.read`: the roles sessions can start as, without their instructions. */
  'workspace.roles': { args: []; result: { roles: WorkspaceRole[] } }
  /** Needs `workspace.read`: the Bots, without their roles, grants or channels. */
  'workspace.bots': { args: []; result: { bots: WorkspaceBot[] } }
  /**
   * Needs `usage.read`: what the agents used in each quarter of an hour, by agent, model and
   * project, oldest first. `from` and `to` are times in milliseconds; a quarter hour belongs to the
   * range it starts in. A page never ends inside a quarter hour. Read on with `cursor: nextCursor`
   * and the same options until that is null.
   */
  'usage.buckets.list': { args: [options: UsageBucketsListOptions]; result: UsageBucketsListResult }

  // Files

  // Each call names a project of the user's or a session and a path in it, or a `folder` or `file`
  // setting of the plugin in which the user chose something. An absolute path without any also
  // needs `files.anywhere`. Never reachable: Kettu's own data and other plugins, a repository's
  // `.git` folder, and where the computer, browsers, agents and tools keep keys and sign-ins. What
  // starts programs by itself, such as `~/.zshrc`, can be read but not changed, and so can what an
  // agent reads by itself in a project to decide what it may do or run without asking, such as
  // `.claude/settings.json` or `.mcp.json`. A skill, a command or a role can be written unless its
  // header sets a field with which an agent acts without asking, such as `allowed-tools` or
  // `hooks`, or is not plain `key: value` lines. A link that leads out of the project or the chosen
  // folder is not followed.

  /** Needs `files.read`: what is at a path; null when nothing is. Leave `path` out for the folder itself. */
  'files.stat': {
    args: [options: PluginPlacePath]
    result: PluginFileInfo | null
  }
  /**
   * Needs `files.read`: what is directly in a folder, by name; with `recursive`, the path of every
   * file below it as the Files pane lists them, without what Git ignores. `limit` is 1 to 5000,
   * 1000 when left out; pass `nextCursor` on as `cursor` for the rest. `more` is true when a
   * project has more files than Kettu lists (50,000).
   */
  'files.list': {
    args: [
      options: PluginPlacePath & { recursive?: boolean; limit?: number; cursor?: string | null },
    ]
    result: { entries: PluginListedFile[]; nextCursor: string | null; more: boolean }
  }
  /**
   * Needs `files.read`: a file, or the part of it from byte `offset` of up to `length` bytes
   * (524288 at most, 262144 when left out). `nextOffset` is where the next part starts, null at
   * the end. `as: 'text'`, which is used when left out, is UTF-8 cut only between characters, and
   * fails for a file that is not, or when `length` is too short for the next character, which 4
   * never is; `'base64'` gives the bytes. Keep `version` for `files.write`.
   */
  'files.read': {
    args: [options: PluginFilePath & { as?: 'text' | 'base64'; offset?: number; length?: number }]
    result: PluginFilePart
  }
  /**
   * Needs `files.write`: writes a file from `text` or `base64`, making the folders above it. The
   * mode `'replace'`, used when left out, writes the whole file at once; `'create'` fails when
   * something is there; `'append'` adds to the end, for content larger than one call carries.
   * With the `version` of a read or an earlier write, it fails when the file changed since, so
   * nobody else's change is lost.
   */
  'files.write': {
    args: [
      options: PluginFilePath &
        ({ text: string; base64?: undefined } | { base64: string; text?: undefined }) & {
          mode?: 'replace' | 'create' | 'append'
          version?: string
        },
    ]
    result: { path: string; size: number; version: string }
  }
  /** Needs `files.write`: makes a folder and those above it; `created` is false when it was there. */
  'files.mkdir': {
    args: [options: PluginFilePath]
    result: { path: string; created: boolean }
  }
  /**
   * Needs `files.write`: moves or renames a file or folder to the path `to`, which must be free;
   * `replace` lets a file take the place of a file.
   */
  'files.move': {
    args: [options: { from: PluginFilePath; to: PluginFilePath; replace?: boolean }]
    result: { path: string }
  }
  /** Needs `files.write` and `files.read`: copies as `files.move` moves, without `.git` folders. */
  'files.copy': {
    args: [options: { from: PluginFilePath; to: PluginFilePath; replace?: boolean }]
    result: { path: string }
  }
  /** Needs `files.write`: moves a file or folder to the system's trash; false when nothing was there. */
  'files.delete': {
    args: [options: PluginFilePath]
    result: { deleted: boolean }
  }
  /**
   * Needs `files.read`: the lines that hold `query`, or with `in: 'names'` the files whose path
   * does, ignoring case and leaving out what Git ignores. `query` is plain text, not a pattern.
   * `limit` is 1 to 1000, 200 when left out. `more` is true when not everything was looked
   * through: files over 1 MB outside a repository, or matches past 10,000.
   */
  'files.search': {
    args: [
      options: PluginPlacePath & {
        query: string
        in?: 'names' | 'content'
        limit?: number
        cursor?: string | null
      },
    ]
    result: { matches: PluginFileMatch[]; nextCursor: string | null; more: boolean }
  }
  /**
   * Needs `files.read`: sends `files.changed` when the file, or anything below the folder, changes.
   * One in a setting ends when the user chooses something else there.
   */
  'files.watch': {
    args: [options: PluginPlacePath]
    result: { watch: string }
  }
  /** Needs `files.read`: ends a watch; each also ends when the plugin stops. */
  'files.unwatch': {
    args: [options: { watch: string }]
    result: { stopped: boolean }
  }

  // Programs

  /**
   * Needs `process.run`: runs a program to its end. No shell reads the line, so pass each argument
   * in `args`; for pipes and the like put the whole line in `command` with `shell: true`. It gets
   * the user's environment without anything that may be a credential, and `env` on top. It runs in
   * the project or session, in `cwd` below it or at an absolute path, or else in the plugin's own
   * data folder. After `timeoutMs` (60000, at most 600000) it is ended and `timedOut` is true.
   * Fails only when it cannot be started: an exit code other than 0 is an answer.
   */
  'process.run': {
    args: [options: PluginProgram & { input?: string; timeoutMs?: number }]
    result: PluginProgramResult
  }
  /**
   * Needs `process.run`: starts a program that goes on, such as a server. What it writes comes as
   * `process.output`, its end as `process.exit`. It ends with the plugin, with all it started.
   */
  'process.start': {
    args: [options: PluginProgram]
    result: { id: string; pid: number }
  }
  /**
   * Needs `process.run`: sends input to a program this plugin started; `end` closes its input.
   * Fails while over 4 MB wait to be read by it.
   */
  'process.write': {
    args: [options: { id: string; text?: string; base64?: string; end?: boolean }]
    result: null
  }
  /**
   * Needs `process.run`: sends a signal, `SIGTERM` when left out, to a program and what it started.
   * On Windows each of them ends it at once.
   */
  'process.kill': {
    args: [options: { id: string; signal?: 'SIGTERM' | 'SIGINT' | 'SIGHUP' | 'SIGKILL' }]
    result: null
  }
  /** Needs `process.run`: the programs of `process.start` that still run, with secrets masked. */
  'process.list': {
    args: []
    result: { id: string; pid: number; command: string; startedAt: number }[]
  }

  // The plugin's own program

  /**
   * Needs `native`: starts the program the manifest names under `native.programs`, and resolves
   * once it runs. Nothing happens when it runs already. Its input is open then, and what is sent
   * before it reads waits. On macOS the user may be asked first, for which this waits up to 5
   * minutes. Fails when the plugin brings no program for this computer, when it could not be
   * checked or started, and once it stays down after ending three times in a minute.
   */
  'native.start': { args: []; result: null }
  /**
   * Needs `native`: ends the program and all it started, and resolves once it is gone. Its input
   * ends first, then it is asked to end, and after 3 seconds it is made to.
   */
  'native.stop': { args: []; result: null }
  /**
   * Needs `native`: writes one value to the program as a line of JSON on its standard input, in
   * the order of the calls. Fails when the program does not run, for more than 1 MB of JSON, and
   * while over 4 MB wait to be read by it.
   */
  'native.send': { args: [message: unknown]; result: null }

  // Git

  // Each call names a project or a session, and with `in` a folder of it that is a repository of
  // its own. Paths are relative to the repository's top folder, as Git gives them.

  /** Needs `git.read`: where the repository stands; null when the folder is in none. */
  'git.status': {
    args: [options: PluginRepository]
    result: PluginGitStatus | null
  }
  /** Needs `git.read`: the branches, those of the remotes as last fetched, and the remotes. */
  'git.branches': {
    args: [options: PluginRepository]
    result: PluginGitBranches
  }
  /**
   * Needs `git.read`: the files changed and not committed, or those one `commit` changed.
   * `limit` is 1 to 2000, 500 when left out.
   */
  'git.changes': {
    args: [options: PluginRepository & { commit?: string; limit?: number; cursor?: string | null }]
    result: { files: PluginGitChange[]; nextCursor: string | null }
  }
  /**
   * Needs `git.read`: both sides of one changed file, now or in a `commit`. Give a renamed file's
   * `oldPath` too. A side is null where the file does not exist, for a binary file and with
   * `tooLarge`; `patch` then holds the change when it is small.
   */
  'git.diff': {
    args: [options: PluginRepository & { path: string; oldPath?: string; commit?: string }]
    result: PluginGitDiff
  }
  /**
   * Needs `git.read`: the commits of the current branch, newest first, or with `all` those of every
   * branch and tag. `limit` is 1 to 200, 50 when left out.
   */
  'git.log': {
    args: [options: PluginRepository & { all?: boolean; limit?: number; cursor?: string | null }]
    result: { commits: PluginGitCommit[]; nextCursor: string | null }
  }
  /**
   * Needs `git.read`: the pull request of the current branch, null when it has none, or the one of
   * the repository on github.com with this `number`.
   */
  'git.pullRequest': {
    args: [options: PluginRepository & { number?: number }]
    result: PluginPullRequest | null
  }
  /**
   * Needs `git.write`: commits the changed files at `paths`, or every change when left out, and
   * leaves the others as they are. Fails when there is nothing to commit or a hook refuses.
   */
  'git.commit': {
    args: [options: PluginRepository & { message: string; paths?: string[] }]
    result: PluginGitResult & { commit: string | null }
  }
  /**
   * Needs `git.write`: pushes the current branch where Git sends it, setting its upstream the first
   * time. Name the `remote` only when there are several and nothing says which. It never forces.
   */
  'git.push': {
    args: [options: PluginRepository & { remote?: string }]
    result: PluginGitResult
  }
  /** Needs `git.write`: pulls the current branch; fails when it and its upstream have diverged. */
  'git.pull': {
    args: [options: PluginRepository]
    result: PluginGitResult
  }
  /** Needs `git.write`: fetches from the remote and drops the branches that are gone there. */
  'git.fetch': {
    args: [options: PluginRepository]
    result: PluginGitResult
  }
  /** Needs `git.write`: switches to a local branch. */
  'git.switch': {
    args: [options: PluginRepository & { branch: string }]
    result: PluginGitResult
  }
  /** Needs `git.write`: makes a branch from the current commit and switches to it. */
  'git.createBranch': {
    args: [options: PluginRepository & { branch: string }]
    result: PluginGitResult
  }
  /** Needs `git.write`: puts changed files back as last committed and deletes new ones, for good. */
  'git.discard': {
    args: [options: PluginRepository & { paths: string[] }]
    result: PluginGitResult
  }
  /**
   * Needs `git.write`: works with stashes. `save` puts the changes aside, new files too with
   * `untracked`; `list` gives them; `apply`, `pop` and `drop` take the `stash` of a list, and with
   * its `commit` fail when another one is there by now.
   */
  'git.stash': {
    args: [
      options: PluginRepository &
        (
          | { action: 'save'; message?: string; untracked?: boolean }
          | { action: 'list' }
          | { action: 'apply' | 'pop' | 'drop'; stash: string; commit?: string }
        ),
    ]
    result: PluginGitResult | { stashes: PluginGitStash[] }
  }
  /**
   * Needs `git.write`: opens a pull request from the current branch, which must be pushed, into
   * `base`, the default branch when left out. `existing` is true when there was one already.
   */
  'git.createPullRequest': {
    args: [
      options: PluginRepository & { title: string; body?: string; base?: string; draft?: boolean },
    ]
    result: PluginPullRequest & { existing: boolean }
  }
  /**
   * Needs `git.write`: merges the pull request of the current branch, by the repository's usual
   * `method` when left out. With `commit`, only while that is its last one. Fails, saying why, when
   * a check, a review or a rule stands in the way.
   */
  'git.mergePullRequest': {
    args: [options: PluginRepository & { method?: 'squash' | 'merge' | 'rebase'; commit?: string }]
    result: PluginPullRequest
  }

  // Receiving requests

  /**
   * Sends a request and answers once the headers are here, with a handle its body is read from in
   * parts with `network.read`: for long downloads, server-sent events and answers of any size.
   * Needs what `network.fetch` needs for the same address. Fails like `network.fetch`, but for its
   * headers alone; a body may take as long as it likes. The handle ends with the script.
   */
  'network.open': { args: [url: string, init?: OpenInit]; result: OpenedResponse }
  /**
   * Starts a request whose body the script writes in parts with `network.write`; `network.finish`
   * ends the body and gives the answer. Needs what `network.fetch` needs for the same address. A
   * redirect is not followed, since the body is gone by then.
   */
  'network.start': { args: [url: string, init?: StartInit]; result: { handle: string } }
  /**
   * The next part of a body, up to 512 KB: of `network.open`, `network.finish`, or a request with a
   * `bodyHandle`. It waits up to 25 seconds for something to come; an empty part that is not `done`
   * says that nothing did, so ask again. After the last part the handle is closed. Text never ends
   * in the middle of a character. Fails when the connection broke, and while another read of the
   * same handle waits.
   */
  'network.read': {
    args: [handle: string, options?: { encoding?: 'text' | 'base64' }]
    result: { data: string; done: boolean }
  }
  /**
   * Writes the next part, at most 512 KB, of a request of `network.start`, or of an answer given
   * with `more`, whose handle is the request's `id`. It waits while the other side is slow to take
   * the part before; when it fails for that, send the same part again.
   */
  'network.write': {
    args: [handle: string, data: string, options?: { encoding?: 'text' | 'base64' }]
    result: null
  }
  /**
   * Ends a body. For a request of `network.start` it gives the answer, whose body is read from the
   * same handle; for an answer given with `more` it gives null. `timeoutMs` is how long the
   * answer's headers may take, 60 seconds by default and 300 at most.
   */
  'network.finish': {
    args: [handle: string, options?: { timeoutMs?: number }]
    result: OpenedResponse | null
  }
  /**
   * Closes a handle of `network.open`, `network.start` or `network.listen`, or a `bodyHandle`, and
   * the connection behind it. One that is closed already is no error.
   */
  'network.close': { args: [handle: string]; result: null }
  /**
   * Needs `network.listen`: takes HTTP requests on this computer, each as a `network.request`
   * event. The answer has the whole address, which starts with a secret only the plugin gets; the
   * name keeps its port and secret across restarts. A request is refused when it lacks the secret,
   * when its `Host` is not this listener, and when a web page sends it whose site is not in
   * `origins`. The user can open it to the local network on the plugin's page. The same name again
   * replaces the listener; `network.close` or the end of the script closes it. Fails when the port
   * asked for is taken.
   */
  'network.listen': { args: [options: ListenOptions]; result: NetworkListener }

  // Models, providers and agents

  /**
   * Needs `models.ask`: asks a model one question, with no tools, and gives its answer. It goes to
   * the light model the user chose for small tasks, or to a model of `provider`. It costs what the
   * user's own questions cost, and is counted under the plugin's name. At most 4 questions of a
   * plugin run at once, the others wait; one fails after 5 minutes. Also fails when no model is set
   * up, when the provider refuses, and with `format: 'json'` when the answer is not JSON.
   */
  'models.ask': { args: [question: ModelQuestion]; result: ModelAnswer }
  /**
   * Needs `providers.register`: adds a model provider, or replaces the plugin's own one of the same
   * `id`. It is listed under Settings › Model providers with the plugin's name, stays while the
   * plugin is on, and goes with it. No agent uses it before the user turns it on for that agent.
   * The key is what the user entered in `keySetting`; no call gives it back.
   */
  'providers.register': { args: [provider: ProviderRegistration]; result: { provider: string } }
  /** Needs `providers.register`: changes what is given of a provider the plugin registered. */
  'providers.update': {
    args: [provider: Pick<ProviderRegistration, 'id'> & Partial<ProviderRegistration>]
    result: { provider: string }
  }
  /** Needs `providers.register`: takes a provider of the plugin's away; `id` as it was registered. */
  'providers.unregister': { args: [id: string]; result: null }
  /**
   * Needs `agents.register`: adds an agent that speaks the Agent Client Protocol over its standard
   * input and output, or replaces the plugin's own one of the same `id`. Kettu starts the program
   * you name on this computer with the user's access, for a session on it and to read what it
   * offers, in the environment `process.run` gives. It is listed with the plugin's name, stays while
   * the plugin is on, and goes with all it started when the plugin does; its sessions keep their
   * history. `available` is false when the command was not found.
   */
  'agents.register': {
    args: [agent: AgentRegistration]
    result: { agent: string; available: boolean }
  }
  /** Needs `agents.register`: takes an agent of the plugin's away; `id` as it was registered. */
  'agents.unregister': { args: [id: string]; result: null }

  // Kettu's own tools

  /**
   * The tools Kettu gives agents that this plugin may call, with the same names, descriptions and
   * input schemas: those its permissions cover, that the user has not turned off, and that this
   * computer has what they need for. Every plugin may ask; without a permission of the table in
   * `docs/plugin-api/kettu-tools.md` the list is empty.
   */
  'tools.list': { args: []; result: { tools: KettuTool[] } }
  /**
   * Runs one of Kettu's tools. Needs the permission the tool is under, which `tools.list` gives;
   * the user agreed to it when they installed the plugin, so no card asks again. Resolves once the
   * tool ends, which for a wait may take minutes. A tool that ran and could not do what it was
   * asked resolves with `failed: true`; it rejects for a tool that is closed to plugins, needs a
   * permission the plugin lacks, is turned off or gets arguments its schema does not allow.
   * Tabs, terminals, devices and connections it opened close when the plugin's script is unloaded.
   */
  'tools.call': {
    args: [name: string, input?: Record<string, unknown>, options?: KettuToolCallOptions]
    result: KettuToolResult
  }
  /**
   * Reads a part of a `tools.call` answer that was too large to come with it, such as a
   * screenshot: at most 600,000 bytes of an image or audio (`offset` and `length` in multiples of
   * three, so the base64 texts join) or 150,000 characters of a text at a time. A part waits for 10 minutes.
   */
  'tools.read': {
    args: [id: string, options?: { offset?: number; length?: number }]
    result: KettuToolPartData
  }

  // Adding extensions

  /**
   * Needs `extensions.register`: adds an MCP server to Kettu under this plugin, or changes the one
   * it added under the name before. It is checked as a server in the package's `mcp.json` is, and
   * `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` are filled in the same way. A value of `env` or `headers`
   * may name one of the plugin's own `secret` settings as `{{secret:key}}` (from Kettu 0.1.99); the
   * server waits until the user has filled it in and connects again when they change it. New sessions of every agent
   * get it until the user picks which; what they pick is kept when it is added again. Fails for a
   * server the check refuses and for the name of one in the package.
   */
  'extensions.addMcpServer': { args: [server: AddedMcpServer]; result: AddedExtension }
  /**
   * Needs `extensions.register`: adds a skill, from the text of its SKILL.md with any other files,
   * or from a folder of the package. It goes by the name in the SKILL.md; adding that name again
   * replaces the skill. Fails for a SKILL.md without a valid name and a description, and for a
   * name the package or a skill from elsewhere has.
   */
  'extensions.addSkill': { args: [skill: AddedSkill]; result: AddedExtension }
  /**
   * Needs `extensions.register`: adds a slash command from the text of its Markdown file, as in
   * the package's `commands/`, or replaces the one it added under the name before.
   */
  'extensions.addCommand': {
    args: [command: { name: string; text: string }]
    result: AddedExtension
  }
  /**
   * Needs `extensions.register`: takes back what the plugin added; false when it added nothing of
   * that name. What the package holds stays.
   */
  'extensions.remove': {
    args: [item: { kind: AddedExtension['kind']; name: string }]
    result: boolean
  }
  /** Needs `extensions.register`: what the plugin added and has not taken back. */
  'extensions.list': {
    args: [options?: { kind?: AddedExtension['kind'] }]
    result: AddedExtension[]
  }

  // Running in the background

  /**
   * Wakes the plugin later, loading its script when it is not loaded and sending it
   * `background.wake`. Needs `background`. Give either `every`, minutes or hours such as `'15m'`
   * or `'2h'` from `'1m'` on, or `at`, a moment at least a minute and at most a year away, in
   * milliseconds since the epoch or as text with its zone (`'2026-12-31T09:00:00Z'`). The same
   * `name` again replaces what was scheduled under it, the manifest's schedules included.
   *
   * It is kept across restarts of Kettu until it is cancelled. While the computer sleeps, Kettu is
   * closed or the plugin is off, nothing is sent; afterwards a schedule that missed any number of
   * wakes is sent one, with `missed` saying how many.
   */
  'background.schedule': {
    args: [name: string, when: { every: string } | { at: number | string }]
    result: BackgroundSchedule
  }
  /** Takes a schedule away. False when there is none of that name. Needs `background`. */
  'background.cancel': { args: [name: string]; result: boolean }
  /** What is scheduled now, the next one first, and when it was last woken. Needs `background`. */
  'background.list': {
    args: []
    result: { lastWoke: number | null; schedules: BackgroundSchedule[] }
  }

  // The system

  /**
   * Which of the `system.*` calls this Kettu can do; needs no permission. All are false where Kettu
   * runs without a desktop, as a daemon on a server, and a call then fails saying so.
   */
  'system.available': { args: []; result: SystemAbilities }
  /**
   * Shows a notification of the system's, under the plugin's name. Needs `system.notify`.
   * `shown` is false when the user's settings kept it from showing: those of plugins or its `kind`
   * are off, or its kind waits until Kettu is not in front. Do not send it again. A second one with
   * the same `id` replaces the first.
   *
   * `onClick` is any JSON value, at most 4,000 characters of it, that comes back in
   * `system.notificationClicked` when the user clicks; without it a click brings Kettu forward.
   */
  'system.notify': { args: [notice: SystemNotice]; result: { id: string; shown: boolean } }
  /**
   * Opens an `http`, `https` or `mailto` address in the user's browser or mail app, or a file of
   * a project with the app the system opens it with: `project` is a `projectKey` or the project's
   * folder, `path` the file in it. Needs `system.open`.
   *
   * Only for something the user just did: within 5 seconds of a click in one of the plugin's views,
   * actions or slots, on its notification, or of one of its shortcuts, once for each. A click on another
   * device, such as a phone, does not count. Never opens a program, a script or anything else the
   * system would run, nor a file outside the project.
   */
  'system.open': {
    args: [target: string | { project: string; path: string }]
    result: null
  }
  /**
   * The text on the clipboard, empty when there is none. Needs `system.clipboard`. Fails for what
   * a password manager marked as secret, and past 500,000 characters.
   */
  'system.clipboard.read': { args: []; result: string }
  /** Puts text on the clipboard, at most 500,000 characters. Needs `system.clipboard`. */
  'system.clipboard.write': { args: [text: string]; result: null }
  /**
   * Holds a key combination that works in every app and sends `system.shortcut`. Needs
   * `system.shortcuts`. Written as `'Mod+Shift+K'`, where `Mod` is Cmd on a Mac and Ctrl elsewhere:
   * two or more of `Mod`, `Ctrl`, `Alt` and `Shift` with a key, or one with a function key.
   * Resolves to the combination as `system.shortcut` names it.
   *
   * Fails when the system, another app, Kettu or another plugin has the combination. It is freed
   * when the plugin stops, so register it each time the script loads: with `background.start` that
   * is whenever Kettu runs.
   */
  'system.shortcuts.register': { args: [accelerator: string]; result: string }
  /** Gives a combination back. False when the plugin does not hold it. Needs `system.shortcuts`. */
  'system.shortcuts.unregister': { args: [accelerator: string]; result: boolean }

  // Calls between plugins

  /**
   * Calls a function another plugin names under `provides`, starting that plugin when it is not
   * running, and resolves to what it answers. Needs `plugins.call`.
   *
   * `plugin` is `'<publisher>/<name>'` for one from the Marketplace, `'github:<owner>/<repo>'`
   * (with `/<folder>` after it when it is in one) for one from GitHub, and `'local:<name>'` for one
   * added from a folder. `args` is one JSON value, checked against the function's `inputSchema`
   * when it has one.
   *
   * The other plugin works with its own permissions, not with yours, and is told who calls. Fails
   * when it is not installed, is off, offers no such function, throws or does not answer in time;
   * when it waits for an answer of yours, since both would wait for each other; and when more than
   * four plugins would wait for one another.
   */
  'plugins.call': { args: [plugin: string, fn: string, args?: unknown]; result: unknown }

  // The interface

  /**
   * Shows a short notice in Kettu's windows, under it the plugin's name. Needs no permission. `text`
   * is plain text of 1 to 300 characters, its line breaks folded into spaces; `tone` is `neutral`
   * when left out. While the script answers a click, only the window that was clicked in shows it. A
   * plugin has one notice on screen: a new one takes the place of the one before, and of several
   * within a second only the last is shown. What an action answers as `notice` is already shown and
   * needs no toast.
   */
  'ui.toast': { args: [text: string, tone?: UiTone]; result: null }
  /**
   * Opens one of the plugin's own views: on its page when it is one of the sidebar's, else beside the
   * session in view or on a page of its own. Needs no permission. `view` is any view the manifest
   * declares except one marked `page`; `params` as an action's `open.params`. As the answer to a click
   * (see `ui.focusSession`) it opens at once and answers `opened: true`. At any other time the user
   * gets a notice with a button that shows the view, and it answers `opened: false`.
   */
  'ui.openView': {
    args: [view: string, params?: Record<string, string>]
    result: { opened: boolean }
  }
  /**
   * Puts a badge on one of the plugin's `sidebar.page` entries, named by its `id`: a whole number of 1
   * to 999,999, `true` for a dot without a number, or null or 0 to take it off. Needs no permission.
   * It stays until the next call, or until the plugin stops, is turned off or updated: set it again
   * when the script starts. Fails for an id that is not a `sidebar.page` entry.
   */
  'ui.setBadge': { args: [entry: string, value: number | true | null]; result: null }
  /**
   * Says what one of the plugin's `statusbar.item`, `board.status`, `tray.widget` or `island.item`
   * entries shows, named by its `id`: one item, a list of up to 50 for `board.status`, or null for
   * nothing. Needs no permission. With `session` it holds in that session alone, which needs
   * `sessions.summary`; else in every session that was given none of its own by this call. It takes
   * the place of what `slot.item` answered before, and stays, in place of asking it, until the next
   * call or until the script stops. Windows show of several changes within a quarter of a second
   * only the last.
   */
  'ui.setItem': {
    args: [entry: string, item: SlotItem | SlotItem[] | null, options?: SetItemOptions]
    result: null
  }
  /**
   * Takes the user to a session. Needs no permission, and works only as the answer to a user's click:
   * from a click on one of the plugin's entries, on an action of its views or of Search, or in a page
   * of its own just before the page's message, until 5 seconds after the listener answered and never
   * longer than 30 seconds after the click. One click allows one jump, of this call,
   * `ui.openArtifact`, `ui.compose` or `ui.openView`. At any other time it fails, so a script never
   * moves the user on its own. Fails for a session `sessions.get` does not know.
   */
  'ui.focusSession': { args: [sessionId: string]; result: null }
  /** Opens an artifact, by the same rule as `ui.focusSession`. */
  'ui.openArtifact': { args: [artifactId: string]; result: null }
  /**
   * Opens New session and prefills its composer draft without sending it, by the same click rule as
   * `ui.focusSession`. Needs no permission (passing a local project folder path instead of
   * `projectKey` needs `projects.paths`). Fails when `project` is unknown, archived or missing, or
   * when `workflowId` is missing, turned off, broken, unapproved, or combined with `project: null`.
   * If the target draft already holds unsent text or attachments, Kettu leaves it untouched and lets
   * the user choose to append, replace or dismiss.
   */
  'ui.compose': { args: [options?: UiComposeOptions]; result: null }
  /**
   * Says something to the open pages of this plugin's `custom` views, which hear it from
   * `kettu.onMessage`: any JSON, of at most 1 MB. All of them hear it unless `to` names a view, or one
   * page by the `frame` of its `ui.message`. Answers how many pages it was sent to, 0 when none is
   * open. Needs no permission. Fails once a script has said more than 8 MB in a moment.
   */
  'ui.postMessage': { args: [message: unknown, to?: UiPostMessageTo]; result: number }
  /**
   * Has the open views of this plugin read again: `view.data` is asked, and what changed is drawn
   * where it stands. The user's scroll position, focus, open rows and typed text stay. Call it
   * when something the views show has changed, as often as it changes: calls that follow each
   * other within a moment are told to the windows together. Nothing happens when no view is open.
   * Needs no permission.
   */
  'views.refresh': { args: [options?: ViewsRefreshOptions]; result: null }
}

export type NoticeKind = 'permission' | 'turnEnded' | 'error' | 'routines' | 'planLimits'

/** A notice of Kettu's that the user sent to one of this plugin's channels. */
export interface ChannelNotice {
  /** The id the manifest declares the channel by. */
  channel: string
  kind: NoticeKind
  /**
   * At most 200 characters. A notice of a session names the session, so without `sessions.content`
   * its title is a plain one for the kind; with `requests.answer` a permission request's title is
   * the session's. A plan limit and a paused routine always have their own.
   */
  title: string
  /**
   * At most 500 characters. What a notice of a session says comes only with `sessions.content`; a
   * plan limit and a paused routine always have it.
   */
  text?: string
  /**
   * For a Routine's run that ended, from Kettu 0.1.99: its whole answer, or the whole error of one
   * that failed, as Markdown of up to 64 KB with secrets masked. `text` is its first line, so send
   * `notice.fullText ?? notice.text`. Kettu says at its end when it was cut there; when the service
   * takes less, cut it and say so. Like `text`, it comes only with `sessions.content`.
   */
  fullText?: string
  /**
   * For a plain permission request, with `requests.answer`: what it asks for, as
   * `session.permissionRequested` gives it, and the `id` `requests.answer` names it by. A request
   * that is a question, a plan or a command of several steps has none, and cannot be answered.
   */
  request?: {
    id: string
    /** The tool's title as the thread shows it. */
    tool: string
    kind: ToolKind
    /** The command, for a request to run one. */
    command: string | null
    paths: string[]
  }
}

export type ViewIcon =
  | 'alert'
  | 'bell'
  | 'branch'
  | 'bug'
  | 'calendar'
  | 'chart'
  | 'check'
  | 'clock'
  | 'code'
  | 'comment'
  | 'database'
  | 'file'
  | 'flag'
  | 'folder'
  | 'globe'
  | 'info'
  | 'link'
  | 'list'
  | 'lock'
  | 'mail'
  | 'play'
  | 'plus'
  | 'pull-request'
  | 'reload'
  | 'rocket'
  | 'search'
  | 'settings'
  | 'sparkles'
  | 'star'
  | 'tag'
  | 'tool'
  | 'trash'
  | 'user'

/** What a view is told when it opens, and what an action is told when it runs. */
export interface ViewRequest {
  /** The id the manifest declares the view by. */
  view: string
  /** What the view was opened with, from an action's `open.params`; at most 8 entries of 200 characters. */
  params: Record<string, string>
  /** The language of the app that asks, for this answer alone. */
  locale: PluginLocale
  /** With `sessions.summary`: what the view is shown beside. Left out without that permission. */
  context?: ViewContext
  /**
   * For a page: what the user picked in its tables that have `paging`, by the tables' ids. A table
   * nobody touched is not in it. Answer with that page of rows, in that order.
   */
  tables?: Record<string, TableRequest>
  /** For a view that an entry of `slots` puts somewhere: which entry, and what it is shown for. */
  subject?: ViewSubject
}

/**
 * What a view in a slot is shown for. A card of Usage is told its entry alone.
 * `overview.card` is kept in the type for compatibility and is no longer shown (Overview was
 * replaced by Inbox; use `usage.card` or `sidebar.page`).
 */
export interface ViewSubject {
  slot: 'overview.card' | 'usage.card' | 'file.preview' | 'code.fence' | 'thread.tool-card'
  /** The entry's `id` in the manifest. */
  id: string
  /** For `file.preview`: the file as it is on disk now. */
  file?: {
    name: string
    /** Relative to the folder the user has open: the project, or a session's own worktree. */
    path: string
    /**
     * The same file as `files.*` take it: hand it to `files.read` or `files.write` as it is. Those
     * calls need their permissions as ever. Since Kettu 0.1.103, and left out where no project or
     * session the plugin may name holds the file, or where only `projects.paths` could name it.
     */
    at?: { project: string; path: string } | { session: string; path: string }
    /** In bytes. */
    size: number
    /** A text file's content. */
    text?: string
    /** Another file's bytes, up to 600,000 of them; a larger one has neither. */
    base64?: string
    /** `text` was too long to cross, and its end is missing. */
    cut?: boolean
  }
  /** For `code.fence`: a finished code block, at most 200,000 characters. */
  code?: { language: string; text: string }
  /** For `thread.tool-card`: a call of one of the plugin's own tools. */
  tool?: {
    /** The tool's name in the manifest. */
    name: string
    /** What the agent gave it; empty when it is more than 100,000 characters of JSON. */
    input: Record<string, unknown>
    status: 'running' | 'completed' | 'failed' | 'cancelled'
    /** What the tool answered, as the agent got it; left out while it runs. */
    output?: string
  }
}

/**
 * The session in front of the user and its project, each left out when there is none: on the
 * plugin's own page there is neither, and before a new session starts there may be a project
 * alone. A pane is read again when another session comes to the front.
 */
export interface ViewContext {
  /** As `sessions.get` gives it to the same plugin. */
  session?: SessionInfo
  project?: {
    projectKey: string
    projectName: string
    /** With `projects.paths`. */
    projectPath?: string
  }
}

export interface TableRequest {
  /** From 1; the first page when left out. */
  page?: number
  /** The column the user sorted by; the table's own order when left out. */
  sort?: { column: string; descending: boolean }
}

/** Which pages `ui.postMessage` is for. */
export interface UiPostMessageTo {
  /** A `custom` view of this plugin: every page of it that is open. */
  view?: string
  /** One open page, as its `ui.message` named it. */
  frame?: string
}

/** What `ui.compose` opens and puts in the New session composer draft. */
export interface UiComposeOptions {
  /**
   * Plain text to prefill into the composer draft, of at most 100,000 characters. Never sent
   * automatically, even with line breaks or slash commands; leave out to open without changing text.
   */
  text?: string
  /**
   * Project to open New session in, by `projectKey` (as `workspace.projects` and `sessions.list`
   * return it), or by registered folder path with `projects.paths`. Pass `null` for No project, or
   * leave out to use the window's currently selected project.
   */
  project?: string | null
  /**
   * Approved, enabled workflow id (as `workspace.workflows` returns it) to preselect in New
   * session. Requires a project and cannot be combined with `project: null`.
   */
  workflowId?: string
  /** Whether to focus the composer after opening; `true` when left out. */
  focus?: boolean
}

/** What a page of a `custom` view said with `kettu.postMessage`. */
export interface UiMessage {
  /** The view the page is of, as the manifest names it. */
  view: string
  params: Record<string, string>
  /** The language of the app that asks, for this answer alone. */
  locale: PluginLocale
  /** With `sessions.summary`: the session in front of the user and its project. */
  context?: ViewContext
  /** In a content slot: what the page is shown for, the same with each of its messages. */
  subject?: ViewSubject
  /** The page that said it, for an answer to that page alone; it lasts as long as the page is open. */
  frame: string
  /** What the page said. Check it like any input: it is what the page's code made of it. */
  message: unknown
}

export type PageModelPart = 'model' | 'effort' | 'source'

/** This window's model line, usage display and conversation expansion defaults. */
export interface PageComposer {
  readonly modelLine: {
    readonly order: readonly PageModelPart[]
    readonly hidden: readonly PageModelPart[]
    readonly source: 'nearest' | 'full'
  }
  readonly indicators: readonly ('context' | 'quota' | 'reset' | 'cacheHit')[]
  readonly tokenUnit: 'locale' | 'kmb'
  /** Whether the quota percentage shows the share used or the share left. */
  readonly limits: 'used' | 'left'
  /** Initial disclosure state for thoughts, tool groups and tool details. */
  readonly thread: {
    readonly thoughtExpand: 'collapsed' | 'expanded'
    readonly autoExpandTools: 'none' | 'failed' | 'all'
    readonly autoExpandDepth: 'groups' | 'details' | 'full'
  }
}

/** The theme as a page of a `custom` view has it. */
export interface PageTheme {
  mode: 'light' | 'dark'
  /** Kettu's tokens by name, such as `--bg-surface`, each also set on the page's root element. */
  tokens: Readonly<Record<string, string>>
}

/**
 * The global `kettu` of a page of a `custom` view. It is all the page can reach: the page has no
 * network, no `kettu.call` and nothing of Kettu's window. In the page's own code, write
 * `declare const kettu: import('@kettuai/plugin-api').KettuPage`.
 */
export interface KettuPage {
  /** The view the page is of, and the parameters it was opened with. */
  readonly view: string
  readonly params: Readonly<Record<string, string>>
  readonly locale: PluginLocale
  readonly theme: PageTheme
  readonly composer: PageComposer
  onComposer(listener: (composer: PageComposer) => void): () => void
  /** Tells the plugin's script something, as `ui.message`: any JSON, of at most 1 MB. */
  postMessage(message: unknown): void
  /**
   * Hears what the script says with `ui.postMessage`. What came before the first listener is kept
   * for it. Returns a function that takes the listener back, as the two below do.
   */
  onMessage(listener: (message: unknown) => void): () => void
  onTheme(listener: (theme: PageTheme) => void): () => void
  onLocale(listener: (locale: PluginLocale) => void): () => void
}

export interface ViewActionRequest extends ViewRequest {
  action: string
  /** The `id` of the block of a page the action is in, when that block has one. */
  block?: string
  /** The row whose action it is, in a list or a table. */
  row?: string
  /** A form's values, by the keys of its fields; see `FormValue`. */
  values?: Record<string, FormValue>
}

/** What an action a manifest declares under `actions` is told when it runs from Search. */
export interface ActionRunRequest {
  /** The id the manifest declares the action by. */
  action: string
  /** The language of the app that asks, for this answer alone. */
  locale: PluginLocale
  /** With `sessions.summary`: the session in front of the user and its project. */
  context?: ViewContext
}

/**
 * A button, or a row's action. It runs the script's `view.action` listener, or with `open` goes to
 * another view of the same plugin without running it. Within one list `id`s are unique and at most
 * one action is `primary`; `destructive` ones are confirmed before they run.
 */
export interface ViewAction {
  id: string
  /** At most 60 characters. */
  label: string
  icon?: ViewIcon
  /** At most 200 characters, shown where the view has room for it. */
  description?: string
  primary?: boolean
  destructive?: boolean
  /** The question of the confirmation, at most 300 characters. */
  confirm?: string
  disabled?: boolean
  open?: { view: string; params?: Record<string, string> }
}

export interface ViewBadge {
  /** At most 40 characters. */
  text: string
  tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger'
}

interface ViewCommon {
  /** Up to 4 short parts of what is shown, such as a project and a period, of at most 80 characters. */
  scope?: string[]
  /**
   * Reads the view again this often while it is on screen, from 5 to 86,400 seconds; a lower
   * number counts as 5. What the user typed, scrolled to and opened stays. Prefer `views.refresh`
   * when the script knows when something changed.
   */
  refreshSeconds?: number
  /** Up to 12 buttons at the foot. */
  actions?: ViewAction[]
}

export interface ViewRow {
  /** Unique in the list, at most 128 characters. */
  id: string
  /** At most 200 characters. */
  title: string
  /** At most 300 characters; line breaks are kept, up to three lines shown. */
  subtitle?: string
  /** The subtitle in the code face. */
  mono?: boolean
  icon?: ViewIcon
  /** At most 4. */
  badges?: ViewBadge[]
  /** A figure at the row's end, at most 40 characters. */
  end?: string
  /** The `id` of the group of the list it stands in; the rows of no group come first. */
  group?: string
  /** A thin bar under the row's text. */
  progress?: ViewProgress
  /** A time in milliseconds: the row's end counts the time since, second by second. */
  since?: number
  /** At most 4. The first runs when the row is clicked; every one is in the row's menu. */
  actions?: ViewAction[]
}

/** How far something is: `done` of `total`, which is 100 when left out. */
export interface ViewProgress {
  done: number
  total?: number
  tone?: ViewBadge['tone']
}

/** A heading over some rows of a list. The groups are drawn in the order they are given. */
export interface ListGroup {
  id: string
  /** At most 120 characters. */
  title: string
  /** A figure beside the title, such as how many there are, at most 40 characters. */
  end?: string
}

/**
 * For a view of kind `list`. Rows past 5,000 are dropped and the list says so. An app that does
 * not draw long lists, such as an older one, gets the first 200.
 */
export interface ListViewData extends ViewCommon {
  /** At most 100. */
  groups?: ListGroup[]
  rows: ViewRow[]
  empty?: { title: string; description?: string }
}

/** For a view of kind `detail`. */
export interface DetailViewData extends ViewCommon {
  title?: string
  /** Line breaks are kept. */
  subtitle?: string
  icon?: ViewIcon
  badges?: ViewBadge[]
  /** Up to 50 labels with values of at most 500 characters; line breaks in a value are kept. */
  fields?: { label: string; value: string; mono?: boolean }[]
  /** Plain Markdown of at most 20,000 characters, drawn as a reply is; HTML is not drawn. */
  body?: string
}

interface FormFieldBase {
  /** Unique in the form, as `values` names it. */
  key: string
  label: string
  description?: string
}

export type FormField =
  | (FormFieldBase & { type: 'switch'; value?: boolean })
  | (FormFieldBase & {
      type: 'choice'
      /** Up to 50. */
      options: { value: string; label: string }[]
      value?: string
    })
  | (FormFieldBase & {
      type: 'text'
      value?: string
      placeholder?: string
      /** At most 2,000; 500 when left out. */
      maxLength?: number
      /** The form cannot be sent while it is empty. */
      required?: boolean
      /** 2 to 20: a field of that many lines, where Return starts a new one. */
      lines?: number
    })

/**
 * What a field of a form sends: a switch a boolean, a choice its value, a text, address or secret
 * the text, a number the number or null when it is empty, and several choices a list of values.
 */
export type FormValue = string | boolean | number | null | string[]

/** A field of a form in a page, which knows more types than a view of kind `form`. */
export type PageFormField =
  | FormField
  | (FormFieldBase & {
      type: 'number'
      value?: number | null
      min?: number
      max?: number
      step?: number
      /** Follows the field, such as `ms`; at most 12 characters. */
      unit?: string
      required?: boolean
    })
  | (FormFieldBase & {
      /** Several of the options, as checkboxes. */
      type: 'choices'
      /** Up to 50. */
      options: { value: string; label: string }[]
      value?: string[]
    })
  | (FormFieldBase & {
      /**
       * Drawn as dots, empty when the form opens, and never kept by Kettu: what the user types goes
       * to the script alone. Something the plugin keeps belongs in a `secret` setting.
       */
      type: 'secret'
      placeholder?: string
      maxLength?: number
      required?: boolean
    })
  | (FormFieldBase & {
      /** An address that starts with `http://` or `https://`. */
      type: 'url'
      value?: string
      placeholder?: string
      required?: boolean
    })

/** For a view of kind `form`: up to 30 fields. Every action of the view is told the values. */
export interface FormViewData extends ViewCommon {
  fields: FormField[]
  /** The button that sends the values; it may not open a view. */
  submit: ViewAction
}

/** For a view of kind `actions`: one to 12 buttons, one per line. */
export interface ActionsViewData extends ViewCommon {
  /** At most 500 characters; line breaks are kept. */
  text?: string
  actions: ViewAction[]
}

export type ViewData = ListViewData | DetailViewData | FormViewData | ActionsViewData | PageViewData

/**
 * What an action may answer. `error` refuses it, in the script's own words; `notice` is shown after
 * it; `open` goes to another view of the plugin instead of reloading the one that was shown. For
 * an action run from Search, `open` names a view the manifest marks as a `pane`, which opens as a
 * tab of the side panel.
 */
export interface ViewActionResult {
  notice?: string
  error?: string
  open?: { view: string; params?: Record<string, string> }
}

/** What the script is asked on `mention.search`: the user typed `@` and then `query`. */
export interface MentionSearchRequest {
  /** The id the manifest declares the source by. */
  source: string
  /** What follows the `@`, at most 200 characters; empty right after the `@`. */
  query: string
  /** The language of the app that asks, for this answer alone. */
  locale: PluginLocale
}

/** What the script is asked on `mention.content`: the user chose one of the items it listed. */
export interface MentionContentRequest {
  source: string
  /** The `id` of the item. */
  item: string
  /** The language of the app that asks, for this answer alone. */
  locale: PluginLocale
}

/** What the script is asked on `link.card`: an address the manifest's patterns name. */
export interface LinkCardRequest {
  /** The id the manifest declares the kind of link by. */
  link: string
  url: string
  /** What the pattern's `{name}` parts matched, decoded, at most 200 characters each. */
  match: Record<string, string>
  /** The language of the app that asks, for this answer alone. */
  locale: PluginLocale
}

export interface MentionItem {
  /** Unique in the answer, at most 128 characters; sent back as `mention.content`'s `item`. */
  id: string
  /** At most 200 characters. */
  title: string
  /** At most 300 characters, in the code face. */
  subtitle?: string
  /** A short figure at the row's end, such as a state, at most 40 characters. */
  end?: string
  icon?: ViewIcon
  /**
   * The word written after the `@` in the message: letters and digits, with `.`, `_`, `#`, `/` and
   * `-` between them, at most 40 characters. Made from the id or the title when left out or unusable.
   */
  word?: string
}

/** What `mention.search` answers: up to 20 items, the rest dropped. */
export interface MentionSearchResult {
  items: MentionItem[]
}

/** What `mention.content` answers: what the agent reads of the item. */
export interface MentionContent {
  /** At most 16,000 characters; one message takes 48,000 of all the items it mentions. */
  text: string
  /** At most 200 characters, shown beside the plugin's name; the item's title when left out. */
  title?: string
}

/** Structural layout templates a link card may use; defaults to `summary` when left out. */
export type LinkCardTemplate = 'summary' | 'grid' | 'media-row' | 'media-banner' | 'reference'

/** One structured field on a link card, optionally tinted by semantic tone. */
export interface LinkCardField {
  label: string
  value: string
  mono?: boolean
  tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger'
}

/**
 * A thumbnail or banner image on a link card. `src` may be a base64 `data:` URL (PNG, JPEG or
 * WebP, at most 512 KB) or an `https://` URL on a domain the plugin holds a `network:` permission
 * for (or a configured `network.custom` origin), which Kettu fetches and checks on the host.
 * Images that fail validation or timeout are omitted without failing the card.
 */
export interface LinkCardMedia {
  src: string
  /** At most 160 characters. */
  alt?: string
}

/**
 * A generic bottom attribution or identity bar (a person, site, workspace or service). When
 * `image` is left out or fails validation, Kettu draws a circular monogram from `text`.
 */
export interface LinkCardFooter {
  /** At most 80 characters. */
  text: string
  /** At most 80 characters. */
  secondary?: string
  /** Same `data:` or permitted `https://` image rules as `LinkCardMedia.src`. */
  image?: string
  /** At most 40 characters, drawn as a compact outline tag. */
  tag?: string
}

/** What `link.card` answers: the card the link shows on hover, and its label in a line. */
export interface LinkCard {
  /**
   * Structural layout template (`summary` when left out):
   * - `summary`: text summary, tags, stats and optional footer;
   * - `grid`: 2x2 structured metric grid for `fields`;
   * - `media-row`: left text with a square right thumbnail (`media`);
   * - `media-banner`: 16:9 top banner cover (`media`) over title and summary;
   * - `reference`: compact issue/PR-style card with head state pill, dot tags and borderless footer + stats row.
   */
  template?: LinkCardTemplate
  /** At most 60 characters; the short form of a bare address in a line, such as an issue key. */
  label?: string
  /** At most 40 characters, right-aligned in the card's head (such as a time or version). */
  end?: string
  /** At most 200 characters. */
  title: string
  /** At most 300 characters. */
  subtitle?: string
  icon?: ViewIcon
  /** Up to 4 are drawn; the first is the state in the card's head and the rest draw as tags. */
  badges?: LinkCardBadge[]
  /** Up to 4. */
  fields?: LinkCardField[]
  /** Plain text of at most 400 characters. */
  body?: string
  media?: LinkCardMedia
  footer?: LinkCardFooter
}

/** 链接悬停卡片所使用的状态/标签徽章，与视图徽章结构一致。 */
export type LinkCardBadge = ViewBadge

export type StopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'

export type ToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other'

export interface PullRequestInfo {
  url: string
  owner: string
  repo: string
  number: number
  /** Null until Kettu has read it. */
  state: 'open' | 'draft' | 'merged' | 'closed' | null
  /** An open one has a failing check. */
  failing: boolean
  headSha?: string | null
  failedRuns?: string[]
}

export interface AutoFixWatchInfo {
  prUrl: string
  owner: string
  repo: string
  number: number
  phase: 'idle' | 'watching' | 'fixing' | 'pushed' | 'halted'
  attemptCount: number
  failCount: number
  pushedSha: string | null
  haltReason: string | null
  summary: string | null
  updatedAt: number
}

/** What a step of a workflow task tells; none of the task's text, notes or reports. */
export interface TaskStepInfo {
  task: ProjectRef & {
    id: string
    title: string
    workflow: string
    /**
     * The project's folder.
     * @deprecated Use `projectKey` and `projectName`, and `projectPath` where a folder is needed.
     */
    project: string
    /** The same folder; only with `projects.paths`. */
    projectPath?: string
  }
  step: {
    id: string
    name: string
    /** Counted from 1: a step sent back runs again as the next round. */
    round: number
    agent: string | null
    /** The outcome the step ended with; null while it works. */
    outcome: string | null
  }
}

/**
 * Every event by name, with the value its listeners get. Kettu's own events are sent only to a
 * plugin whose manifest names them under `events` and that has the permission noted here, and only
 * for sessions the user works in: not a routine's run, a workflow step's session or a subagent's.
 * The events that say otherwise are sent for every session plugins see, with its `origin`. Events
 * are in the order they happened, and no listener is waited for unless it is a hook. A plugin more
 * than 100 events behind misses the next ones.
 */
export interface KettuEvents {
  /** The language set on the computer Kettu runs on changed. */
  'app.locale': { locale: PluginLocale }
  'app.colorMode': { colorMode: 'light' | 'dark' }
  /**
   * One of the plugin's settings was set, in Settings or by an agent. A secret's value is never
   * sent: `value` is null and `secret` true, and the script reads it with `settings.secret`.
   */
  'settings.changed': { key: string; secret: boolean; value: PluginSettingValue | null }
  /** Needs `sessions.summary`: the user or an agent started a session of the user's. */
  'session.started': { session: SessionInfo }
  /**
   * A hook, needs `prompt.attach` or `prompt.rewrite`: a message the user wrote is about to go to
   * the agent. Not sent for a command of the agent's own. A listener that is not done within
   * 500 ms, counting the plugin's loading, is skipped and Kettu does not wait for it.
   *
   * With `prompt.attach`, a listener may return `attach`, which goes to the agent after what the
   * user wrote; the thread shows it under the message.
   *
   * With `prompt.rewrite`, it may return `rewrite`, the new text of the message, or `hold`, which
   * gives the message back to the user's composer with the reason. Plugins are asked one after
   * another, in the order they were installed, each with the text as the one before left it. The
   * thread shows the message as it went, which plugins changed it, and what the user wrote, which
   * they can send again as it was. `text` is what the user wrote alone; a command they picked,
   * their attachments and what they added from elsewhere stay with the message.
   *
   * A message sent into a turn that is running is offered only to plugins with `prompt.rewrite`.
   */
  'session.beforeSend': {
    sessionId: string
    /** Only with `sessions.summary`. */
    session?: SessionInfo
    /**
     * The message. With `prompt.rewrite`, only what the user wrote, whole; a message longer than
     * 250,000 characters is not offered. Otherwise all that goes to the agent, cut at 100,000
     * characters, and only with `sessions.content`.
     */
    text?: string
    /** Only with `prompt.rewrite`: the command the user picked, such as `/review`, or null. */
    command?: string | null
    /** Only with `prompt.rewrite`: what goes with the message, by kind and name. */
    attachments?: { kind: string; name: string }[]
  }
  /**
   * A hook, needs `requests.check` or `requests.decide`: the agent asks to use a tool, before the
   * user is asked, or Kettu allows it by itself, as in Full access. A tool the agent runs without
   * asking is not sent. A listener may return `deny`, which answers the request with a refusal and
   * says why in the thread. Any other return, an error or a late answer leaves it as it was.
   *
   * With `requests.decide`, and only once the user has turned on "Approve for me by its rules" on
   * the plugin's page, it may also return `allow: 'once'`. A plugin that has only this permission
   * is not asked before that. Any refusal wins over any approval, an approval counts only when
   * every plugin asked answered in time, and the thread says which plugin gave it. `canApprove` is
   * false for what only the user may approve.
   *
   * It is not sent for a question, a plan or an MCP server's own request, which authorize nothing.
   * Same deadline as `session.beforeSend`.
   */
  'session.permissionRequested': {
    sessionId: string
    /** Only with `sessions.summary`. */
    session?: SessionInfo
    request: {
      /** The tool's title as the thread shows it. */
      tool: string
      kind: ToolKind
      /** The command, for a request to run one. */
      command: string | null
      paths: string[]
    }
    /** Whether `allow: 'once'` from this plugin would count for this request. */
    canApprove: boolean
  }
  /** Needs `sessions.summary`: a tool call completed or failed. `title` needs `sessions.content`. */
  'session.toolFinished': {
    session: SessionInfo
    kind: ToolKind
    status: 'completed' | 'failed'
    title?: string
  }
  /** Needs `sessions.summary`: a turn ended; `error` when it failed. */
  'session.turnEnded': {
    session: SessionInfo
    outcome: StopReason | 'error'
    durationMs: number
    /** What it took, in numbers; only with `usage.read` too, and null when the agent reports none. */
    usage?: TurnUsageSummary | null
  }
  /** Needs `sessions.summary`: something waits for the user, a request or an error. */
  'session.needsUser': { session: SessionInfo; reason: 'permission' | 'error' }
  /**
   * Needs `sessions.summary`: a pull request of the session was opened in it, or its state or checks
   * changed since the plugin was told. `previous` is null for one just opened.
   */
  'session.pullRequestChanged': {
    session: SessionInfo
    pullRequest: PullRequestInfo
    previous: { state: PullRequestInfo['state']; failing: boolean } | null
  }
  /** Needs `sessions.summary`: a step of a workflow task started working. */
  'task.stepStarted': TaskStepInfo
  /** Needs `sessions.summary`: a step ended, with its outcome followed or sent back by the user. */
  'task.stepEnded': TaskStepInfo
  /** Needs `sessions.summary`: an AutoFix watch changed phase or state. */
  'autofix.changed': AutoFixWatchInfo
  /**
   * One of Kettu's notices that the user sent to a channel the manifest declares under `channels`,
   * which wakes the script for it. Kettu's own notice has gone before it is told, and a listener
   * that is not done within 2 s is stopped, so a channel never delays anything. No notice is sent
   * to a channel until the user picks its kinds on the plugin's page in Settings.
   */
  'channel.notice': ChannelNotice
  /**
   * A hook that needs no permission: a view the manifest declares under `views` was opened or
   * is read again. The first listener that returns data answers, in the shape the view's kind takes;
   * a window draws it with Kettu's own components. The script is woken by the view, and the
   * answer may take as long as a call (30 seconds); one that does not fit shows as an error in
   * that view alone.
   */
  'view.data': ViewRequest
  /**
   * A hook that needs no permission: one of a view's actions ran. The first listener that returns
   * decides what the window shows, and a listener that returns nothing means it went well; the
   * view is read again unless the answer opens another.
   */
  'view.action': ViewActionRequest
  /**
   * A hook that needs no permission: an action the manifest declares under `actions` was run from
   * Search. The first listener that returns decides what the window shows; one that returns
   * nothing means it went well. Answered like `view.action`, within the same limits.
   */
  'action.run': ActionRunRequest
  /**
   * A hook that needs no permission, for a source the manifest declares under `mentions`, which
   * needs `prompt.attach`: the user typed an `@` in the composer. The first listener that returns
   * items answers; the menu shows them in a group of the plugin's own, beside the project's files,
   * and never waits for it. A listener that is not done in 3 seconds is skipped. When none returns
   * items and one threw, the menu shows its message, as plain text cut at 300 characters.
   */
  'mention.search': MentionSearchRequest
  /**
   * A hook for the same sources: the message that mentions one of the items is being sent. The
   * first listener that returns text adds it to the message as an attachment of the plugin, which
   * the thread shows under the message; what the user wrote is never changed. Answered within 5
   * seconds, or the message goes with a line saying the item could not be added.
   */
  'mention.content': MentionContentRequest
  /**
   * A hook for a link the manifest declares under `links`, whose patterns name only hosts the
   * plugin has `network:` access to: a reply holds an address of that kind and is on screen. The
   * first listener that returns a card answers; replies draw the link as a reference with that
   * card on hover. A listener that is not done in 3 seconds is skipped and the link stays plain; one
   * that throws leaves it plain too, and its message, cut at 300 characters, shows on hover.
   */
  'link.card': LinkCardRequest
  /**
   * Needs `bots.bridge`: start maintaining a connection: one Bot's own bot or app on a channel that
   * declares `connection`, else the channel's one shared connection.
   */
  'botChannel.start': { channel: string; connection?: BotChannelConnectionRef }
  /** Needs `bots.bridge`: stop that connection, or the channel's shared one. */
  'botChannel.stop': { channel: string; connection?: string }
  /** Needs `bots.bridge`: deliver an outbound Bot reply or Routine failure alert back to the platform. */
  'botChannel.reply': BotChannelReplyEvent
  /** Needs `bots.bridge`: hook to proactively push an outbound message to a paired channel target. */
  'botChannel.send': BotChannelSendEvent
  /**
   * Needs `bots.bridge`: hook to check a connection. With `draft`, the credentials are being
   * entered and are kept only if this answers `ok` with an `identity`.
   */
  'botChannel.test': { channel: string; connection?: BotChannelConnectionRef; draft?: boolean }
  /** Managed WebSocket lifecycle events. */
  'network.ws.open': { id: string }
  'network.ws.message': { id: string; data: string; encoding: 'text' | 'base64' }
  'network.ws.close': { id: string; code: number; reason: string }
  'network.ws.error': { id: string; message: string }
  /** 需要 `remote.stream` 权限：收到远端已配对主机上同 ID 插件经 Tier 2 通道发来的消息。 */
  'remote.message': RemoteMessageEvent
  /** 声明了 `syncBackend` 的插件事件：查询远端加密库代次、游标与配额摘要。 */
  'sync.getStatus': Record<string, never>
  /** 声明了 `syncBackend` 的插件事件：按游标增量拉取密文对象索引。 */
  'sync.listItems': SyncBackendListRequest
  /** 声明了 `syncBackend` 的插件事件：拉取单个密文对象及其 Base64 密文。 */
  'sync.getItem': SyncBackendGetRequest
  /** 声明了 `syncBackend` 的插件事件：带 ETag 乐观锁写入单个密文对象。 */
  'sync.putItem': SyncBackendPutRequest
  /** 声明了 `syncBackend` 的插件事件：带 ETag 乐观锁逻辑删除单个密文对象并写入墓碑。 */
  'sync.deleteItem': SyncBackendDeleteRequest
  /** 声明了 `syncBackend` 的插件事件：重置远端加密库并递增代次。 */
  'sync.resetVault': Record<string, never>
  /** `memoryBackend` hook: probe backend health, counts, and quota (5,000 ms deadline). */
  'memory.getStatus': Record<string, never>
  /** `memoryBackend` hook: fetch bounded session-start context (1,500 ms fail-open deadline). */
  'memory.getSessionContext': MemoryBackendSessionContextRequest
  /** `memoryBackend` hook: list or semantically search memory entries for a scope. */
  'memory.list': MemoryBackendListRequest
  /** `memoryBackend` hook: read a single memory entry by ID. */
  'memory.get': MemoryBackendGetRequest
  /** `memoryBackend` hook: create a new memory entry. */
  'memory.create': MemoryBackendCreateRequest
  /** `memoryBackend` hook: update an existing memory entry by ID. */
  'memory.update': MemoryBackendUpdateRequest
  /** `memoryBackend` hook: delete an existing memory entry by ID. */
  'memory.delete': MemoryBackendDeleteRequest
  /** `quotaSource` hook: read external quota cards (10,000 ms hard deadline). */
  'quota.read': QuotaSourceReadRequest

  // Steering sessions

  /**
   * A hook, needs `routing.choose`: a turn is about to start, and other accounts may stand in for
   * the one it would run on. They are the ones the user lets take over from each other: the same
   * agent signed in to another account, with the same model, while "Auto-switch to a same-model backup
   * account on limit" is on in Settings. Not sent when there is none, when the user picked the agent, model
   * or settings for this turn, or for a turn another session or Kettu starts.
   *
   * A listener may return `use`, the `agent` of one of them, with a short `reason`, which the thread
   * shows. The session goes on there with its context, which costs that account the tokens of it.
   * An unknown account, no reason, an error or a late answer leaves the turn where it was. Same
   * deadline as `session.beforeSend`; the first plugin that answers decides.
   */
  'session.beforeRoute': {
    /** Null for a session that is about to start. */
    sessionId: string | null
    /** Only with `sessions.summary`. */
    session?: SessionInfo
    /** The account the turn would run on. */
    current: RouteAccount
    candidates: RouteAccount[]
  }
  /**
   * A hook, needs `requests.check`: a tool is about to run, whether or not it needs a permission. A
   * listener may return `deny`, which stops it and tells the agent why, or `ask`, which puts it to
   * the user first with that question, whatever the session's permission mode; `deny` wins. It
   * works only with Claude Code and Pi, the agents that wait for Kettu before each tool. Same
   * deadline as `session.beforeSend`, for every tool, so answer fast.
   */
  'session.beforeTool': {
    sessionId: string
    /** Only with `sessions.summary`. */
    session?: SessionInfo
    request: {
      tool: string
      kind: ToolKind
      command: string | null
      paths: string[]
    }
  }

  // Reading sessions

  /**
   * Needs `sessions.summary`: a session was made, of any origin; see `session.started` for only
   * those the user works in. A new one often has no title yet: `session.renamed` tells it.
   */
  'session.created': { session: SessionInfo }
  /** Needs `sessions.summary`: a session's title changed, by the user or by Kettu. Of any origin. */
  'session.renamed': { session: SessionInfo; previous: string | null }
  /**
   * Needs `sessions.summary`: a session was archived, which stops it. The sessions under it leave
   * with it and are not told apart. Of any origin.
   */
  'session.archived': { session: SessionInfo }
  /** Needs `sessions.summary`: an archived session came back. Of any origin. */
  'session.unarchived': { session: SessionInfo }
  /**
   * Needs `sessions.summary`: what a session does changed: a tool started or ended, a step of its
   * plan, its phase, its state, what runs in the background or how much waits for the user. The
   * first change is told at once, and those that follow within 400 ms come as one event with the
   * session as it then is. Of any origin.
   */
  'session.activityChanged': { session: SessionInfo }
  /**
   * Needs `sessions.content`: what the agent writes and its tools print, as it comes. Gathered and
   * sent about 4 times a second for each session, at most 64 KB for each entry and 256 KB in one
   * event. The last of a turn comes before its `session.turnEnded`. Of any origin.
   */
  'session.output': SessionOutputEvent

  // What Kettu holds

  /**
   * Needs `workspace.read`: one or more of the lists that `workspace.*` returns changed. Told at
   * most once a second; `lists` names the calls to make again. A command or role file changed by
   * another program is not told.
   */
  'workspace.changed': { lists: WorkspaceList[] }

  // Files

  /** Files of a `files.watch` changed, whoever changed them; changes close together come as one. */
  'files.changed': {
    watch: string
    project?: string
    session?: string
    setting?: string
    /** Each to pass on as `path`, at most 200. */
    paths: string[]
    /** Others changed too, or it is not known which: list again. */
    more: boolean
  }

  // Programs

  /** What a program of `process.start` wrote, in the order it did, a moment's worth at a time. */
  'process.output': { id: string; stream: 'stdout' | 'stderr'; text: string }
  /** A program of `process.start` ended, after its last output; a signal leaves `exitCode` null. */
  'process.exit': { id: string; exitCode: number | null; signal: string | null }

  // The plugin's own program

  /** The program wrote one line of JSON to its standard output, which `message` is the value of. */
  'native.message': { message: unknown }
  /**
   * The program ended, after its last message. Both `exitCode` and `signal` are null on macOS,
   * where the system starts it and does not say. By `outcome` it was `stopped` by the script or
   * the user; `ended` by itself, for the script to start again; ended by itself and is
   * `restarting`, which Kettu does a second later with `start: "auto"`; or is `down`, after ending
   * by itself three times in a minute, until the user starts it on the plugin's page.
   */
  'native.exited': {
    exitCode: number | null
    signal: string | null
    outcome: 'stopped' | 'ended' | 'restarting' | 'down'
  }

  // Git

  /** Needs `git.read`: a repository that is open in a window or on a device changed. */
  'git.changed': {
    project?: string
    session?: string
    /** The folder of the project the repository is in, when it is not the project's own. */
    in?: string
    status: PluginGitStatus | null
  }

  // Receiving requests

  /**
   * Needs `network.listen`: a request to one of the plugin's listeners. The listener returns the
   * answer, within 30 seconds; without one the caller gets the status 500, and 504 after that time.
   * With several listeners of the event the first answer that is an object counts.
   */
  'network.request': ListenerRequest

  // Models, providers and agents

  /** Needs `models.ask`: the next piece of an answer asked for with `stream`; `id` as given then. */
  'models.delta': { id: string; text: string }

  // Kettu's own tools

  // Adding extensions

  // Running in the background

  /**
   * Needs `background`: a schedule of the manifest or of `background.schedule` is due. `due` is
   * when it should have been, `missed` how many wakes before this one were not sent, because the
   * computer slept, Kettu was closed or the plugin was off.
   */
  'background.wake': { name: string; due: number; missed: number }

  // The system

  /**
   * Needs `system.notify`: the user clicked a notification that has an `onClick`, which is here as
   * it was given, or null when Kettu's background process restarted since. The script is loaded
   * for it. `system.open` works for the next 5 seconds.
   */
  'system.notificationClicked': { id: string; onClick: unknown }
  /**
   * Needs `system.shortcuts`: the user pressed a combination the plugin holds, in any app.
   * `system.open` works for the next 5 seconds.
   */
  'system.shortcut': { accelerator: string }

  // Calls between plugins

  // The interface

  /**
   * A hook that needs no permission: the user clicked an action the manifest puts into a slot under
   * `slots`. It is sent only on that click, with only what was clicked on. The first listener that
   * returns decides what the window shows; one that returns nothing means it went well. Answered like
   * `view.action`, within 115 seconds, and `open` may name any view the manifest does not mark
   * `page`.
   */
  'slot.run': SlotRunRequest
  /**
   * An event that needs no permission: a page of one of the plugin's `custom` views said something.
   * It wakes the script like the view's opening does. Answer with `ui.postMessage`; what a listener
   * returns is ignored, and one that fails shows its message above the page. A listener has 115
   * seconds, and a page may have 100 messages that are not answered yet.
   */
  'ui.message': UiMessage
  /**
   * A hook that needs no permission: one of the plugin's entries that show an item came on screen,
   * and its script has set none. The first listener that returns something answers; null or nothing
   * shows nothing. `refreshSeconds` has it asked again while it stays on screen.
   */
  'slot.item': SlotItemRequest
  /**
   * A hook that needs no permission: the user typed something in Search and paused, and the plugin
   * has a `search.source`. Give the best results first, at most 20. Search never waits for it.
   */
  'slot.search': SlotSearchRequest
  /**
   * A hook that needs no permission: the user picked one of the plugin's `export.format` entries. It
   * is asked once for each part of the text, one after the other, each within 115 seconds, and the
   * parts of the file it gives are put together in that order.
   */
  'slot.export': SlotExportRequest
}

export interface Attachment {
  /** What the agent reads, at most 16,000 characters. */
  text: string
  /** Shown in the thread beside the plugin's name. */
  title?: string
}

/**
 * What a listener of a hook may return, or resolve to. Up to 5 attachments and 32,000 characters of
 * them are taken from one plugin; any other event ignores what its listeners return.
 */
export interface KettuHookResults {
  'session.beforeSend': {
    attach?: Attachment[]
    rewrite?: { text: string }
    hold?: { reason: string }
  } | void
  'session.permissionRequested': { deny: string } | { allow: 'once' } | void
  'session.beforeRoute': { use: string; reason: string } | void
  'session.beforeTool': { deny: string } | { ask: string } | void
  'view.data': ViewData | void
  'view.action': ViewActionResult | void
  'action.run': ViewActionResult | void
  'slot.run': SlotRunResult | void
  'slot.item': (SlotItem & { refreshSeconds?: number }) | SlotItem[] | null | void
  'slot.search': SlotSearchRow[] | void
  'slot.export': string | SlotExportAnswer | void
  'mention.search': MentionSearchResult | void
  'mention.content': MentionContent | void
  'link.card': LinkCard | void
  'botChannel.send': BotChannelSendResult | void
  'botChannel.test': BotChannelTestResult | void
  'sync.getStatus': SyncBackendStatus
  'sync.listItems': SyncBackendListResult
  'sync.getItem': SyncBackendItem | null
  'sync.putItem': SyncBackendPutResult
  'sync.deleteItem': SyncBackendDeleteResult
  'sync.resetVault': SyncBackendResetResult
  'memory.getStatus': MemoryBackendStatusResult
  'memory.getSessionContext': MemoryBackendSessionContextResult
  'memory.list': MemoryBackendListResult
  'memory.get': MemoryBackendEntry | null
  'memory.create': MemoryBackendWriteResult
  'memory.update': MemoryBackendWriteResult
  'memory.delete': MemoryBackendDeleteResult
  'quota.read': ExternalQuotaResponse
  'network.request': ListenerAnswer
}

/**
 * A tool the manifest declares under `tools`, which needs the `tools` permission, is a function the
 * script exports under the tool's name. It gets the arguments as one object, already checked
 * against the declared schema, and answers with the text the agent reads: a string, or any value,
 * which is sent as JSON. A throw, a crash or an answer past the time limit is an error the agent
 * reads; it never waits for ever. Agents may call it only while the plugin is on.
 *
 *     exports.lookup = async ({ query }) => `Nothing found for ${query}`
 */
export interface Kettu {
  call<K extends keyof KettuSettings>(name: 'settings.get', key: K): Promise<KettuSettings[K]>
  call<N extends keyof KettuCalls>(
    name: N,
    ...args: KettuCalls[N]['args']
  ): Promise<KettuCalls[N]['result']>
  /** Returns a function that removes the listener. */
  on<N extends keyof KettuEvents>(
    name: N,
    listener: (
      payload: KettuEvents[N],
    ) => N extends keyof KettuHookResults
      ? KettuHookResults[N] | Promise<KettuHookResults[N]>
      : void,
  ): () => void
}

/** 清单中支持单语言字符串或按语言标签映射的多语言文案。 */
export type PluginLocaleTexts = string | Record<string, string>

/** 插件在目录中可选声明的分类标识。 */
export type PluginCategory =
  'bots' | 'notifications' | 'devtools' | 'productivity' | 'integration' | 'desktop' | (string & {})

/** Localized catalog metadata for one BCP-47 language tag (`locales` or `i18n`). */
export type PluginManifestLocaleEntry = Record<string, string> & {
  name?: string
  title?: string
  description?: string
  summary?: string
  about?: string
}

/** Localized catalog metadata keyed by BCP-47 language tag (such as `en` or `zh-CN`). */
export type PluginManifestLocales = Record<string, PluginManifestLocaleEntry>

/** One program of `native.programs`: what runs on one system and architecture. */
export interface PluginManifestProgram {
  platform: 'darwin' | 'win32' | 'linux'
  /** `universal` is an app for both kinds of Mac. */
  arch: 'arm64' | 'x64' | 'universal'
  /** The file of a release of `source`: `<source>/releases/download/<tag>/<file>`. */
  url?: string
  /** The SHA-256 of that file, 64 lowercase hex digits. */
  sha256?: string
  /** Its size in bytes, at most 209715200. */
  size?: number
  /**
   * In a `.zip` or `.tar.gz` the path of what is started, an `.app` on macOS. Left out when the
   * file is the program itself.
   */
  run?: string
  /** In place of `url`, `sha256` and `size`: a file of the plugin's folder. Never published. */
  path?: string
}

/** A program of the plugin's own, which needs the permission `native`. */
export interface PluginManifestPrograms {
  /** The public repository the programs are built from: `https://github.com/<owner>/<repo>`. */
  source: string
  /** With the plugin, or when the script calls `native.start`, which is the default. */
  start?: 'auto' | 'demand'
  /** Whether it is of use on a computer without a screen; false by default. */
  headless?: boolean
  programs: PluginManifestProgram[]
}

/**
 * `extensions["sh.kettu"].native`: the plugin's own programs. The other forms are those of
 * Kettu's own plugins, which the Marketplace takes from nobody else.
 */
export type PluginManifestNative = boolean | PluginManifestPrograms | Record<string, unknown>

/** 插件可在清单 `permissions` 中声明的白名单权限。 */
export type PluginPermission =
  | 'sessions.summary'
  | 'tools'
  | 'prompt.attach'
  | 'requests.check'
  | 'sessions.content'
  | 'requests.answer'
  | 'sessions.start'
  | 'terminal'
  | 'browser.control'
  | 'devices.control'
  | 'computer.control'
  | 'artifacts'
  | 'memory'
  | 'automation'
  | 'bots.manage'
  | 'ssh'
  | 'settings.write'
  | 'extensions.register'
  | 'bots.bridge'
  | 'network.custom'
  | 'network.listen'
  | 'models.ask'
  | 'providers.register'
  | 'agents.register'
  | 'kettu.connector'
  | 'remote.hosts'
  | 'remote.stream'
  | 'remote.forward'
  | 'desktop.control'
  | 'usage.read'
  | 'providers.read'
  | 'projects.add'
  | 'projects.paths'
  | 'workspace.read'
  | 'sessions.control'
  | 'prompt.rewrite'
  | 'routing.choose'
  | 'requests.decide'
  | 'files.read'
  | 'files.write'
  | 'files.anywhere'
  | 'process.run'
  | 'native'
  | 'git.read'
  | 'git.write'
  /** Any public address. */
  | 'network:*'
  | 'background'
  | 'system.notify'
  | 'system.open'
  | 'system.clipboard'
  | 'system.shortcuts'
  | 'plugins.call'
  | `network:${string}`

/**
 * What a setting may be. The types after `url` are newer: a Kettu without them does not install the
 * plugin, so say from which version it works in the manifest's `kettu`.
 */
export type PluginManifestSettingType =
  | 'boolean'
  | 'string'
  | 'select'
  | 'secret'
  | 'url'
  /** Several lines, at most 50,000 characters. */
  | 'text'
  | 'number'
  /** Any of the `options`. */
  | 'multiselect'
  /**
   * A folder or file of the computer the plugin runs on, as a whole path. `files.*` reaches what
   * the user chose in it.
   */
  | 'folder'
  | 'file'
  /** A model of one of the user's model providers, or one an agent offers. */
  | 'model'
  /** One of the user's agents, by its id. */
  | 'agent'
  /** As `#3b82f6`. */
  | 'color'
  /** A key combination, as `system.shortcuts.register` takes it. */
  | 'shortcut'
  /** As `2026-12-31`. */
  | 'date'

/** A setting the manifest declares, drawn on the plugin's page. */
export interface PluginManifestSetting {
  key: string
  type: PluginManifestSettingType
  title: PluginLocaleTexts
  description?: PluginLocaleTexts
  /**
   * What it holds until the user sets it: true or false for `boolean`, a number for `number`, a
   * list of values for `multiselect`, else text. Not for `secret` and `model`, which only the user
   * can choose.
   */
  default?: string | boolean | number | string[]
  /** What `select` and `multiselect` offer. */
  options?: { value: string; title: PluginLocaleTexts }[]
  /**
   * The plugin cannot work without it: while it is empty the plugin's page asks for it. Not for
   * `boolean` and `select`, which always hold something.
   */
  required?: boolean
  /** For `number`: the least and the most it takes, and the steps it goes in from `min`. */
  min?: number
  max?: number
  step?: number
  /** For `number`: what it counts, shown after it. */
  unit?: PluginLocaleTexts
  /** Shows it only while a setting before it holds a value, or one of a list of them. */
  showWhen?: { key: string; is: string | number | boolean | (string | number | boolean)[] }
}

/** A heading over the settings after it, up to the next one. */
export interface PluginManifestSettingSection {
  type: 'section'
  title: PluginLocaleTexts
  description?: PluginLocaleTexts
}

/** 插件向智能体暴露的工具入参属性（JSON Schema 子集）。 */
export interface PluginManifestToolArgument {
  type: 'string' | 'number' | 'integer' | 'boolean'
  description?: string
  enum?: string[]
  minimum?: number
  maximum?: number
}

/** 插件在清单 `tools` 中声明的一个智能体工具。 */
export interface PluginManifestTool {
  name: string
  description: string
  inputSchema?: {
    type: 'object'
    properties?: Record<string, PluginManifestToolArgument>
    required?: string[]
    additionalProperties?: false
  }
}

/** 插件在清单 `views` 中声明的一个声明式视图。 */
export interface PluginManifestView {
  id: string
  /** A `page` is put together from blocks; the others draw one thing each. */
  kind: 'list' | 'detail' | 'form' | 'actions' | 'page'
  title: PluginLocaleTexts
  description?: PluginLocaleTexts
  icon?: ViewIcon
  /** 为 true 时注册为会话侧边面板标签页（与 `page` 互斥）。 */
  pane?: boolean
  /** 为 true 时仅绘制在插件自身的 Marketplace 主页上（与 `pane` 互斥）。 */
  page?: boolean
}

/** 插件在清单 `actions` 中声明的搜索/命令面板动作。 */
export interface PluginManifestAction {
  id: string
  title: PluginLocaleTexts
  description?: PluginLocaleTexts
  icon?: ViewIcon
}

/** 插件在清单 `mentions` 中声明的输入框 `@` 引用来源。 */
export interface PluginManifestMention {
  id: string
  title: PluginLocaleTexts
  icon?: ViewIcon
}

/** 插件在清单 `links` 中声明的回复链接卡片识别规则。 */
export interface PluginManifestLink {
  id: string
  /** 仅允许匹配已获 `network:<domain>` 授权的 `https://host/path` 模式。 */
  patterns: string[]
  icon?: ViewIcon
}

/** 插件在清单 `channels` 中声明的单向通知渠道。 */
export interface PluginManifestChannel {
  id: string
  title: PluginLocaleTexts
  description?: PluginLocaleTexts
}

/** 双向 Bot 渠道按 Bot 独立配置凭据的连接声明（`botChannels[].connection`）。 */
export interface PluginManifestBotChannelConnection {
  /** 平台对独立机器人的称谓（例如 "bot" 或 "app"）。 */
  noun?: PluginLocaleTexts
  /** 凭据获取指引文案，显示在表单下方。 */
  help?: PluginLocaleTexts
  /** 凭据字段列表（不支持 `boolean` 类型），统一保存在主机钥匙串。 */
  fields: (Omit<PluginManifestSetting, 'type'> & {
    type: 'string' | 'select' | 'secret' | 'url'
  })[]
  /** 发送者身份作用域：`platform` 为跨机器人统一账号，`connection` 为按连接隔离。 */
  ownerIdentity: 'platform' | 'connection'
}

/** 双向 Bot 渠道能力标记（`botChannels[].capabilities`）。 */
export interface PluginManifestBotChannelCapabilities {
  direct?: boolean
  group?: boolean
  pairing?: boolean
  replyModes?: BotChannelReplyMode[]
  scopes?: boolean
  sharedApp?: boolean
  proactiveSend?: boolean
  /** The plugin sends the `payload.files` of `botChannel.reply` and `botChannel.send`. */
  outboundFiles?: boolean
}

/** 插件在清单 `botChannels` 中声明的双向 Bot 渠道（需 `bots.bridge` 权限）。 */
export interface PluginManifestBotChannel {
  id: string
  title: PluginLocaleTexts
  description?: PluginLocaleTexts
  /** 胶囊或卡片上的短标签（如 `TG`、`FS`、`GH`）。 */
  shortLabel?: string
  capabilities?: PluginManifestBotChannelCapabilities
  /** 在该平台呼叫 Bot 的示例模板，如 `@{{handle}} ...`。 */
  howToAsk?: string
  /** 按 Bot 独立绑定机器人/应用的连接声明。 */
  connection?: PluginManifestBotChannelConnection
  /**
   * The roles people have there and what each may do at first. Without any, the owner is known by
   * pairing and everyone else is `other`, who gets no answer unless the owner allows it.
   */
  roles?: PluginManifestBotChannelRole[]
  /** Whether the owner sees an answer to someone at `ask` before it is sent; true when absent. */
  replyReview?: boolean
}

/** 插件在清单 `syncBackend` 中声明的可插拔 E2EE 云同步存储后端（需同时声明 `script`）。 */
export interface PluginManifestSyncBackend {
  /** 短标识符，如 `'webdav'`，宿主规范化为 `plugin:<pluginId>:<id>`。 */
  id: string
  title: PluginLocaleTexts
  description?: PluginLocaleTexts
}

/** Capability flags declared by a pluggable memory backend. */
export interface PluginManifestMemoryBackendCapabilities {
  semanticSearch: boolean
  write: boolean
  update: boolean
  delete: boolean
  sessionContext: boolean
}

/** Pluggable memory storage backend declared under `extensions["sh.kettu"].memoryBackend` (requires `script`). */
export interface PluginManifestMemoryBackend {
  /** Short backend ID matching `/^[a-z][a-z0-9-]{0,39}$/`; normalized as `plugin:<pluginId>:<id>`. */
  id: string
  title: PluginLocaleTexts
  description?: PluginLocaleTexts
  /** Non-empty unique subset of `['global', 'project', 'bot']`. */
  layers: MemoryBackendLayer[]
  capabilities: PluginManifestMemoryBackendCapabilities
}

/** `plugin.json` 中 `extensions["sh.kettu"]` 命名空间的完整扩展配置。 */
export interface KettuPluginExtension {
  /** 扩展格式版本，目前固定为 1。 */
  format: 1
  /** 支持的 Kettu 版本 semver 范围（例如 `>=0.1.50`）。 */
  kettu?: string
  /** 可选插件分类。 */
  category?: PluginCategory
  /** Optional keyword tags for catalog discovery (at most 12 tags, 32 characters each). */
  tags?: string[]
  /** Optional localized metadata overrides keyed by BCP-47 language tag. */
  locales?: PluginManifestLocales
  /** The programs of its own the plugin brings, with the permission `native`. */
  native?: PluginManifestNative
  /** 按语言覆盖插件标题。 */
  title?: PluginLocaleTexts
  /** 按语言覆盖插件简介。 */
  description?: PluginLocaleTexts
  /** 打包后的 QuickJS 沙箱脚本相对路径（必须以 `./` 开头）。 */
  script?: string
  /** 脚本请求的插件 API 主版本（声明 `script` 时必填，当前为 `1`）。 */
  api?: number
  /** 申请的细粒度白名单权限列表。 */
  permissions?: PluginPermission[]
  /** 需要唤醒脚本的 Kettu 钩子与事件名列表。 */
  events?: (keyof KettuEvents | (string & {}))[]
  /** The settings on the plugin's page, in order, with headings between them. */
  settings?: (PluginManifestSetting | PluginManifestSettingSection)[]
  /**
   * When the script runs without anyone opening the plugin; needs `background`. `start` loads it
   * with Kettu and keeps it loaded; `every` sends `background.wake` at that interval, such as
   * `'15m'` or `'2h'`, under the name `default`. `schedules`, or a list in place of the object, gives
   * several with names.
   */
  background?:
    | { start?: boolean; every?: string; schedules?: { name: string; every: string }[] }
    | { name: string; every: string }[]
  /** The functions the script exports for other plugins, which they reach with `plugins.call`. */
  provides?: PluginManifestProvide[]
  /**
   * The plugins this one needs, named as `plugins.call` names them. The user sees them, each with
   * its permissions, when they install this one, and up to 8 that are missing are installed with it.
   */
  requires?: string[]
  /** 暴露给各 Agent 的工具定义（需同时声明 `tools` 权限）。 */
  tools?: PluginManifestTool[]
  /** 声明式视图列表（侧边面板 `pane` 或插件主页 `page`）。 */
  views?: PluginManifestView[]
  /** 搜索/命令面板动作列表。 */
  actions?: PluginManifestAction[]
  /** What the plugin puts into Kettu's interface, one list for every slot. */
  slots?: PluginManifestSlot[]
  /** 输入框 `@` 引用来源（需 `prompt.attach` 权限）。 */
  mentions?: PluginManifestMention[]
  /** 回复内链识别与悬停卡片声明（域名需在 `network:` 权限内）。 */
  links?: PluginManifestLink[]
  /** 单向通知渠道声明。 */
  channels?: PluginManifestChannel[]
  /** 双向 Bot 渠道声明（需 `bots.bridge` 权限）。 */
  botChannels?: PluginManifestBotChannel[]
  /** 可插拔 E2EE 云同步存储后端声明（需同时提供 `script`）。 */
  syncBackend?: PluginManifestSyncBackend
  /** Pluggable memory backend declaration (requires `script`). */
  memoryBackend?: PluginManifestMemoryBackend
  /** Pluggable external quota source declaration (requires `script`). */
  quotaSource?: PluginManifestQuotaSource
}

/** Manifest declaration for `extensions["sh.kettu"].quotaSource`. */
export interface PluginManifestQuotaSource {
  /** Short stable identifier (`^[a-z][a-z0-9-]{0,39}$`). */
  id: string
  /** Localized display title shown in Usage › Plan quota and Marketplace. */
  title: PluginLocaleTexts
  /** Optional localized description. */
  description?: PluginLocaleTexts
  /** Optional minimum refresh interval in seconds (clamped by host to `[15, 3600]`). */
  minRefreshSeconds?: number
}

/** Sanitized Model Provider summary returned by `providers.list` (never contains secrets). */
export interface PluginProviderSummary {
  id: string
  name: string
  kind: 'preset' | 'custom' | 'local' | 'plugin'
  presetId: string | null
  isLocal: boolean
  endpoints: Partial<Record<'anthropic' | 'chat' | 'responses' | 'gemini', string>>
  models: string[]
}

/** Payload delivered to a `quotaSource` plugin's `quota.read` hook. */
export interface QuotaSourceReadRequest {
  reason: 'open' | 'manual' | 'poll' | 'invalidate'
  force: boolean
  now: number
}

/** One quota window inside an external quota card. */
export interface ExternalQuotaWindow {
  window: string
  label: string
  usedPercent: number | null
  resetsAt: number | null
  state: 'ok' | 'warning' | 'reached'
  observedAt: number
  amount?: { used: number; total: number; unit: string }
  models?: string[]
  extraUsage?: true
}

/** One balance entry inside an external quota card. */
export interface ExternalQuotaBalance {
  label: string
  amount: number
  currency: string
}

/** One external quota card returned by `quota.read` (schema v1). */
export interface ExternalQuotaCardInput {
  id: string
  title: string
  brand?: string | null
  tier?: string | null
  pooled?: { count: number } | null
  /**
   * Optional SHA-256 hex of `kettu:quota-account:v1\0<canonicalBrand>\0<email.toLowerCase()>`
   * computed with `kettu.call('crypto.sha256', ...)` for zero-PII N-to-1 deduplication.
   */
  accountIdentityHash?: string | null
  limits: ExternalQuotaWindow[]
  balances?: ExternalQuotaBalance[]
  state?: 'ready' | 'stale' | 'error'
  error?: string | null
  observedAt: number
  route?: {
    providerId?: string | null
    active?: boolean
  } | null
}

/** Standard v1 response returned by `quota.read` hooks and HTTP `GET /v1/kettu/quotas`. */
export interface ExternalQuotaResponse {
  version: 1
  nextRefreshSeconds?: number
  cards: ExternalQuotaCardInput[]
}

/** Agent Plugins 顶层 `plugin.json` 清单类型定义。 */
export interface PluginManifest {
  $schema:
    | 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
    | 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json'
    | (string & {})
  name: string
  displayName?: string
  version?: string
  description?: string
  author?: {
    name?: string
    email?: string
    url?: string
  }
  homepage?: string
  repository?: string
  license?: string
  keywords?: string[]
  /** 可选插件目录分类。 */
  category?: PluginCategory
  /** Optional localized metadata keyed by BCP-47 language tag. */
  locales?: PluginManifestLocales
  /** Optional localized metadata alias keyed by BCP-47 language tag. */
  i18n?: PluginManifestLocales
  extensions?: {
    'sh.kettu'?: KettuPluginExtension
    [namespace: string]: unknown
  }
}

// Steering sessions

/** What the user set for a plugin on its page, and how far it is. */
export interface SessionLimits {
  /** How many may work at once, and start in 24 hours; null for no limit. */
  atOnce: number | null
  perDay: number | null
  working: number
  startedToday: number
  /**
   * The widest permission mode of its sessions, Routines and Bots. `default` is the one the user's own new sessions
   * start in; `default-to-auto` is that one with Auto as the most, for a plugin installed before
   * the user could choose.
   */
  widestMode: 'default' | 'default-to-auto' | 'ask' | 'accept-edits' | 'auto' | 'full-access'
}

export interface SessionAgentChange {
  id: string
  /** An agent's id, which names the account too, such as `codex` or `codex~work`. */
  agent?: string
  model?: string
  effort?: string
  /** `ask`, `accept-edits`, `auto`, `full-access`, or the agent's own name for a mode. */
  mode?: string
}

export interface SessionQueueItem {
  id: string
  /** When it was queued, in milliseconds since the epoch. */
  at: number
  /** `session` is another session's agent or a Bot. */
  from: 'user' | 'plugin' | 'session' | 'kettu'
  /** Whether this plugin sent it. */
  own: boolean
  /** Null without `sessions.content`. */
  text: string | null
}

export interface SessionQueue {
  /** Nothing goes out until the user or `sessions.resume` carries on. */
  paused: boolean
  items: SessionQueueItem[]
}

/** An account a turn may run on. */
export interface RouteAccount {
  /** Its agent's id, as `usage.limits.list` names it, such as `codex~work`. */
  agent: string
  name: string
  model: string | null
  /** Sessions with a turn under way on it now. */
  running: number
  /** How full its limits are; only with `usage.read`. */
  limits?: UsageLimitWindow[]
}

// Reading sessions

/** Which project something belongs to. Both are null for what has no project. */
export interface ProjectRef {
  /**
   * The same for a project on each of the user's computers, and the one a memory backend gets.
   * Keep what belongs to a project by it, and take it as it is: it is no path, but it can hold the
   * name of the project's folder.
   */
  projectKey: string | null
  projectName: string | null
}

/**
 * Where a session comes from: the user or another session's agent (`user`), an agent's subagent,
 * a Routine's run, a step of a workflow task, a Bot's own chat (`bot_main`), or work a Bot started
 * (`bot_work`). A Bot's private work, and all under it, is never shown to a plugin.
 */
export type SessionOrigin = 'user' | 'subagent' | 'routine' | 'task' | 'bot_main' | 'bot_work'

export interface SessionsListOptions {
  /** Only the sessions of this project, by its key. */
  projectKey?: string
  /** Only the sessions of this folder. Give this or `projectKey`, not both. */
  project?: string
  /** The kinds to list; `['user']` by default, and every kind with `parentId`. */
  origins?: SessionOrigin[]
  /** Subagents too, beside `origins`. */
  includeSubagents?: boolean
  /** Only what this session started, one level down. */
  parentId?: string
  includeArchived?: boolean
  /** 50 by default and at most 200. */
  limit?: number
}

export interface SessionsReadOptions {
  id: string
  /** Only turns before this one, by its number. */
  before?: number
  /**
   * How many turns, 5 by default and at most 20. With `tools` a page may hold fewer, as many as
   * fit; `moreBefore` always says where the next one starts.
   */
  limit?: number
  /** Adds each turn's tool calls. */
  tools?: boolean
  /** The most characters of one tool's output, 4,000 by default and at most 64,000. */
  toolOutput?: number
}

/** One tool call of a turn. */
export interface SessionToolCall {
  id: string
  /** As the conversation shows it, such as the command. */
  title: string
  kind: ToolKind
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
  /** What the tool was given, cut to its first 8,000 characters or fewer; null when not known. */
  input: string | null
  /** The length of the whole input. */
  inputChars: number
  /**
   * What it printed or returned, and for an edit the lines taken out and put in. A long one keeps
   * its start and its end, with a line between them that says how much was left out.
   */
  output: string
  /** The length of the whole output. */
  outputChars: number
}

export interface SessionSearchMatch {
  /** The turn's number, to read it with `sessions.read({ id, before: turn + 1, limit: 1 })`. */
  turn: number
  role: 'user' | 'assistant'
  /** The text around the first word found. */
  excerpt: string
  /** How often the words occur in the message. */
  count: number
}

export interface SessionActivity {
  /** The tool call's id, the same as in `sessions.read` and `session.output`. */
  entry: string
  kind: ToolKind
  startedAt: number
  /** Its title and key argument, such as the command or the file; only with `sessions.content`. */
  title?: string
  detail?: string
}

export interface SessionPlan {
  done: number
  total: number
  /** The number of the step under way, from 1; null when none is. */
  current: number | null
  /** The first line of that step; only with `sessions.content`. */
  step?: string
}

export interface SessionBackground {
  commands: number
  subagents: number
  monitors: number
  workflows: number
  /** Timers and recurring jobs the agent set. */
  scheduled: number
  /** Something runs that the agent does not name. */
  other: boolean
  /** The agent starts a turn of its own to report once the work ends. */
  reportsBack: boolean
}

export interface SessionPullRequest {
  url: string
  owner: string
  repo: string
  number: number
  /** Null until Kettu has read it. */
  state: 'open' | 'draft' | 'merged' | 'closed' | null
  /** An open one has a failing check. */
  failing: boolean
}

export interface SessionLastTurn {
  /** The agent's stop reason, `failed`, or `limit` when a plan's limit stopped it. */
  outcome: StopReason | 'failed' | 'limit'
  endedAt: number
  durationMs: number | null
  /** How many files it changed; null when not known. */
  changedFiles: number | null
}

export interface SessionOutputEvent {
  sessionId: string
  origin: SessionOrigin
  chunks: SessionOutputChunk[]
}

export interface SessionOutputChunk {
  /** The part of the conversation it belongs to: add each chunk's text to what this one has. */
  entry: string
  /** What the agent answers, what it thinks, or what a tool prints. */
  kind: 'reply' | 'thinking' | 'tool'
  text: string
  /** `text` stands in place of all this entry had, as when a tool's output is put in order. */
  replace?: true
  /** More came than one chunk holds, so the start of `text` was left out. */
  cut?: true
}

// What Kettu holds

export type WorkspaceList =
  | 'projects'
  | 'tasks'
  | 'workflows'
  | 'routines'
  | 'artifacts'
  | 'agents'
  | 'mcpServers'
  | 'commands'
  | 'roles'
  | 'bots'

/** A project something in Kettu belongs to; `projectPath` only with `projects.paths`. */
export interface WorkspacePlace extends ProjectRef {
  /** Its folder on this computer; null for what has no project. */
  projectPath?: string | null
}

export interface WorkspaceProject extends WorkspacePlace {
  /** The folder is not there now. */
  missing: boolean
  pinned: boolean
  archived: boolean
  lastActivityAt: number | null
}

export interface WorkspaceTask extends WorkspacePlace {
  id: string
  title: string
  workflowId: string
  workflow: string
  state: 'running' | 'done' | 'dropped' | 'cancelled'
  end: 'done' | 'dropped' | null
  /** The number of the furthest step that started, from 1; null before any. */
  step: number | null
  steps: {
    id: string
    name: string
    state: 'not_reached' | 'waiting' | 'running' | 'needs_you' | 'error' | 'done'
    agent: string | null
    sessionId: string | null
  }[]
  /** Something on it waits for the user. */
  needsUser: boolean
  failed: boolean
  branch: string | null
  archived: boolean
  createdAt: number
  updatedAt: number
  endedAt: number | null
}

export interface WorkspaceWorkflow {
  id: string
  name: string
  source: 'github' | 'file' | 'agent' | 'user' | 'community' | 'plugin'
  enabled: boolean
  /** Whether the user approved it as it is now. */
  approval: 'approved' | 'pending' | 'changed'
  /** Its file reads and names nothing that is missing. */
  usable: boolean
}

export type RoutineRunState =
  | 'queued'
  | 'starting'
  | 'running'
  | 'waiting'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'interrupted'
  | 'skipped'

export interface WorkspaceRoutine extends WorkspacePlace {
  id: string
  /** The user's name for it; without one, Kettu calls it by the first line of its prompt. */
  name: string
  state: 'on' | 'off' | 'done' | 'paused'
  agent: string
  botId: string | null
  nextRunAt: number | null
  /** How its run under way is; null while none is. */
  running: RoutineRunState | null
  lastRun: {
    state: RoutineRunState
    startedAt: number | null
    endedAt: number | null
    sessionId: string | null
  } | null
}

export interface WorkspaceArtifact extends WorkspacePlace {
  id: string
  title: string
  /** The type it was made from, such as `document`; null for a plain page. */
  type: string | null
  version: number
  pages: number
  files: number
  /** The size of its latest version. */
  bytes: number
  /** The session it shows under; null when plugins do not see that one. */
  sessionId: string | null
  createdAt: number
  updatedAt: number
}

export interface WorkspaceAgent {
  id: string
  name: string
  /** The kind of agent; an agent added a second time has another id and the same harness. */
  harness: string
  state: 'ready' | 'needs_sign_in' | 'installing' | 'not_installed' | 'failed'
  version: string | null
  /** New sessions start with it. */
  default: boolean
}

export interface WorkspaceMcpServer {
  id: string
  /** What agents call it. */
  name: string
  title: string
  source: 'registry' | 'manual' | 'kettu' | 'plugin'
  version: string | null
  enabled: boolean
  /** The agents that get it. */
  agents: 'all' | string[]
}

export interface WorkspaceCommand {
  name: string
  source: 'user' | 'plugin'
  /** The title of the plugin that brings it; null for the user's own. */
  plugin: string | null
}

export interface WorkspaceRole {
  name: string
  title: string
  source: 'user' | 'plugin'
  /** The title of the plugin that brings it; null for the user's own. */
  plugin: string | null
}

export interface WorkspaceBot {
  id: string
  name: string
  handle: string
  agent: string
  state: 'needs_you' | 'running' | 'paused' | 'idle'
  unread: boolean
  /** How many of its requests are under way, and how many wait for the user. */
  working: number
  needsUser: number
  /** Its own chat; null before the first message. */
  sessionId: string | null
}

export interface UsageBucketsListOptions {
  /** From this time, in milliseconds since the epoch. */
  from: number
  /** Up to this time, itself left out. */
  to: number
  /** One agent, such as `codex` or `codex~work`. */
  agentId?: string
  /** One project, by its key. */
  projectKey?: string
  /** `kettu` for what Kettu recorded, `log` for what the agents' own logs say; both by default. */
  source?: 'kettu' | 'log'
  /** Rows on a page, 500 by default and at most 2,000; more when one quarter hour has more. */
  limit?: number
  cursor?: string | null
}

/** What one agent used of one model in one project within a quarter of an hour. */
export interface UsageBucket {
  /** When the quarter hour starts. */
  quarterMs: number
  source: 'kettu' | 'log'
  /**
   * Whether Kettu's Usage page counts this row. A turn run in Kettu can be in both sources, so add
   * up only the rows with `counted`, or only those of one source.
   */
  counted: boolean
  agentId: string
  harnessId: string
  /** The account the agent is signed in to now, as `usage.limits.list` names it. */
  accountKey: string
  projectKey: string | null
  /** Empty when the agent did not say. */
  model: string
  /** The requests, or for `kettu` the turns by model, that were added up. */
  rows: number
  turns: number
  /** Input that was neither read from the prompt cache nor written to it. */
  inputTokens: number
  /** Without `reasoningTokens`, for an agent that reports those on their own. */
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** The part of `cacheWriteTokens` kept for an hour. */
  cacheWrite1hTokens: number
  /** What it costs at API prices, or what the log says; null when no price is known. */
  estUsd: number | null
}

export interface UsageBucketsListResult {
  /** The same identifier as in `usage.limits.list`. */
  hostId: string
  buckets: UsageBucket[]
  nextCursor: string | null
}

export interface SessionTokenReading {
  /** Input other than cache reads and writes. */
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
}

/** Latest readings, including after a session closes. Null means unknown. */
export interface SessionUsageReading {
  /** `size` uses the auto-compact threshold when it is below the model window. */
  context: { used: number; size: number | null } | null
  tokens: (SessionTokenReading & { total: number | null }) | null
  lastRequest: SessionTokenReading | null
  speed: {
    /** Output tokens per second, as shown on the composer. */
    rate: number
    approx: boolean
    scope: 'turn' | 'last'
    requests: number
    tokens: number
    /** Up to twelve readings in time order. */
    recent: { rate: number; tokens: number | null }[]
    last: { tokens: number; ms: number; firstTokenMs: number | null; generationRate: number | null }
    /** Total time waiting for a first token and how many requests reported it. */
    firstToken: { ms: number; requests: number } | null
  } | null
}

/** What a turn took, in numbers alone. */
export interface TurnUsageSummary {
  /** The model that took the most of it; null when the agent did not say. */
  model: string | null
  /** The account the agent is signed in to, as `usage.limits.list` names it. */
  accountKey: string
  /** How many requests it sent to the model; null when the agent does not tell them apart. */
  requestCount: number | null
  /** The most input one of those requests had, cached input included; null as above. */
  peakContextTokens: number | null
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Null: no agent says it as a turn ends. `usage.buckets.list` has it from the logs. */
  cacheWrite1hTokens: number | null
  /** At API prices, for the models with a known price; null when none has one. */
  estUsd: number | null
}

// Files

/**
 * A project of the user's or a session to work in. `project` is the `projectKey` a session has,
 * the same on each of the user's computers, or the folder of the project or of one added to it.
 */
export type PluginPlace =
  { project: string; session?: undefined } | { session: string; project?: undefined }

/** An absolute path, or one that starts with `~/`; it also needs `files.anywhere`. */
export interface PluginAbsolutePath {
  path: string
  project?: undefined
  session?: undefined
  setting?: undefined
}

/**
 * What the user chose in one of the plugin's `folder` or `file` settings, by its key, as it is now.
 * `path` is one in the folder; leave it out for a file. The home folder and a whole disk open
 * nothing, and neither does a default the user did not choose.
 */
export interface PluginSettingPath {
  setting: string
  path?: string
  project?: undefined
  session?: undefined
}

/**
 * A file or folder: a path in a project or session, its names joined with `/`, one in what the user
 * chose in a setting, or an absolute one.
 */
export type PluginFilePath =
  (PluginPlace & { path: string }) | PluginSettingPath | PluginAbsolutePath

/** The same, where leaving `path` out means the project's, session's or chosen folder itself. */
export type PluginPlacePath =
  (PluginPlace & { path?: string }) | PluginSettingPath | PluginAbsolutePath

/** `outside` is a link that leads out of the project or session; no call follows it. */
export type PluginFileKind = 'file' | 'folder' | 'other' | 'outside'

export interface PluginFileInfo {
  /** To pass on as `path`. */
  path: string
  /** What a link leads to, for a link. */
  kind: PluginFileKind
  /** In bytes; null for anything but a file. */
  size: number | null
  /** In milliseconds since 1970. */
  modifiedAt: number
  link: boolean
}

/** With `recursive`, only the path and the kind. */
export type PluginListedFile = Pick<PluginFileInfo, 'path' | 'kind'> & Partial<PluginFileInfo>

export interface PluginFilePart {
  path: string
  /** The whole file's size, and where this part starts and the next one does, in bytes. */
  size: number
  offset: number
  nextOffset: number | null
  /** Changes with the file. */
  version: string
  text?: string
  base64?: string
}

export interface PluginFileMatch {
  path: string
  /** For a search of contents: the line, counted from 1, and its text around the match. */
  line?: number
  text?: string
}

// Programs

export interface PluginProgram {
  /** A name found on the user's PATH, a path, or with `shell` a whole line for the shell. */
  command: string
  args?: string[]
  /** Run in this project or session. */
  project?: string
  session?: string
  /** A folder below it, or an absolute path. */
  cwd?: string
  env?: Record<string, string>
  /** `/bin/sh` on macOS and Linux, `cmd.exe` on Windows. */
  shell?: boolean
}

export interface PluginProgramResult {
  /** Null when a signal ended it. */
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  /** The last 262144 characters of each at most. */
  stdout: string
  stderr: string
  /** How many characters were left out of the start of each. */
  stdoutCut: number
  stderrCut: number
  durationMs: number
}

// Git

/** A project or session, and with `in` a folder below it with a repository of its own. */
export type PluginRepository = PluginPlace & { in?: string }

export interface PluginGitStatus {
  /** Null when detached, and before the first commit. */
  branch: string | null
  commit: string | null
  detached: boolean
  /** The path from the repository's top folder to the project's, '' when it is the same. */
  folder: string
  /** Null while the branch is not published. */
  upstream: { name: string; ahead: number; behind: number } | null
  /** Against the default branch. */
  base: { name: string; ahead: number; behind: number } | null
  defaultBranch: string | null
  changes: {
    files: number
    staged: number
    unstaged: number
    untracked: number
    conflicted: number
    insertions: number
    deletions: number
  }
  /** What is under way and waits for the user. */
  operation: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | null
  /** `owner` and `repo` for one on github.com. */
  remote: { name: string; url: string; owner: string | null; repo: string | null } | null
  /** Where `git.push` goes; `first` when that sets the upstream. */
  push: { remote: string; branch: string; first: boolean } | null
  fetchedAt: number | null
}

export interface PluginGitBranches {
  branches: {
    name: string
    commit: string | null
    committedAt: number | null
    current: boolean
    /** Checked out in another folder of the repository. */
    inWorktree: boolean
  }[]
  remoteBranches: { name: string; commit: string; committedAt: number | null }[]
  remotes: { name: string; url: string; owner: string | null; repo: string | null }[]
}

export interface PluginGitChange {
  path: string
  /** Before a rename or copy. */
  oldPath: string | null
  status:
    | 'added'
    | 'modified'
    | 'deleted'
    | 'renamed'
    | 'copied'
    | 'typechange'
    | 'untracked'
    | 'conflicted'
  /** Null for a binary file or a new one. */
  insertions: number | null
  deletions: number | null
}

export interface PluginGitDiff {
  path: string
  before: string | null
  after: string | null
  patch: string | null
  binary: boolean
  tooLarge: boolean
}

export interface PluginGitCommit {
  commit: string
  parents: string[]
  subject: string
  author: string
  authorEmail: string
  authoredAt: number
  refs: { name: string; kind: 'head' | 'local' | 'remote' | 'tag' }[]
}

/** The repository after a change, and what Git said. */
export interface PluginGitResult {
  status: PluginGitStatus | null
  log: string
}

export interface PluginGitStash {
  /** Such as `stash@{0}`. */
  stash: string
  commit: string
  branch: string | null
  message: string
  createdAt: number
}

export interface PluginPullRequest {
  url: string
  owner: string
  repo: string
  number: number
  title: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  head: string
  base: string
  /** Its last commit. */
  commit: string | null
  author: string | null
  checks: {
    state: 'none' | 'pending' | 'passing' | 'failing' | 'unknown'
    passed: number
    failed: number
    pending: number
    runs: { name: string; outcome: 'passed' | 'failed' | 'pending'; url: string | null }[]
  }
  review: 'approved' | 'changes_requested' | 'review_required' | null
  mergeable: 'clean' | 'conflicting' | 'blocked' | 'unknown'
  additions: number
  deletions: number
  changedFiles: number
  createdAt: number
  updatedAt: number
  mergedAt: number | null
  closedAt: number | null
}

// Receiving requests

export interface OpenInit extends Omit<FetchInit, 'timeoutMs'> {
  /** At most about 1 MB of text or base64, a downloaded file as large as it is. */
  body?: RequestBody
  /** How long the headers of the answer may take: 1,000 to 300,000 ms; default 60,000. */
  timeoutMs?: number
}

export interface StartInit {
  /** POST by default; any method that has a body. */
  method?: string
  headers?: Record<string, string>
  /** The body's size in bytes, for a server that has to know it before; then exactly that much is sent. */
  size?: number
}

export interface OpenedResponse {
  /** What `network.read` takes for the body, and `network.close` once it is not needed. */
  handle: string
  status: number
  /** Lowercase names; a header sent more than once is joined with ", ". */
  headers: Record<string, string>
  /** Where the answer came from, after redirects. */
  url: string
}

export interface ListenOptions {
  /** What the plugin's page calls it, at most 60 characters. It keeps its address under this name. */
  name: string
  /** 1024 to 65535; left out, a free one that the name keeps. */
  port?: number
  /** Sites whose pages may send requests, as `https://app.example.com`; at most 50. */
  origins?: string[]
  /** Host names it is reached by from elsewhere, as through a tunnel; at most 50. */
  hosts?: string[]
}

export interface NetworkListener {
  /** What `network.close` takes. */
  handle: string
  name: string
  /** `http://127.0.0.1:<port>/<secret>`: put your own path after it. Whoever has it can call it. */
  url: string
  port: number
}

export interface ListenerRequest {
  /** The handle for `network.write` and `network.finish` after an answer with `more`. */
  id: string
  /** The `name` of the listener it came to. */
  listener: string
  method: string
  /** What follows the listener's address: `/` at least. */
  path: string
  /** From the `?`, or empty. */
  search: string
  /** What `search` names; of a name given twice, the first. */
  query: Record<string, string>
  /** Lowercase names. */
  headers: Record<string, string>
  /** Null when the body is large or slow: read `bodyHandle` then. */
  body: string | null
  /** `base64` for a body that is not UTF-8 text. */
  encoding: 'text' | 'base64'
  /** What `network.read` takes; read what you need of it before you answer. */
  bodyHandle: string | null
  /** The caller's address. */
  from: string
}

/** What a `network.request` listener returns. */
export interface ListenerAnswer {
  /** 200 to 599; 200 by default. */
  status?: number
  /** Kettu sets the connection's headers and those that say which sites may read the answer. */
  headers?: Record<string, string | string[]>
  /**
   * Text or base64, at most about 1 MB; or the handle of a file `network.download` kept, or of a
   * body `network.open` opened, which goes on without passing through the script.
   */
  body?: string | { base64: string } | { handle: string } | null
  /** The body goes on: write it with `network.write(request.id, …)` and end it with `network.finish`. */
  more?: boolean
}

// Models, providers and agents

interface ModelQuestionBase {
  /** What the model is told before the question. */
  system?: string
  /** `json` asks for a JSON value and gives it as `json` in the answer. */
  format?: 'text' | 'json'
  /** With `format: 'json'`: a JSON Schema the model is shown. The answer is not checked against it. */
  schema?: Record<string, unknown>
  /** An id of `providers.list`, or one that `providers.register` gave. */
  provider?: string
  /** A model of `provider`; its first one when left out. */
  model?: string
  /** How long the answer may get, in tokens; only a named `provider` keeps to it. */
  maxTokens?: number
  /** Sends the text as it comes in `models.delta` events with this `id`; the answer still has it all. */
  stream?: boolean
  /** Required with `stream`; at most 100 characters. */
  id?: string
}

export type ModelQuestion = ModelQuestionBase &
  (
    | { prompt: string; messages?: undefined }
    | {
        prompt?: undefined
        /** A conversation of at most 500 messages, the last one the user's. */
        messages: { role: 'user' | 'assistant'; content: string }[]
      }
  )

export interface ModelAnswer {
  text: string
  /** What the text holds, with `format: 'json'`. */
  json?: unknown
  /** The model that answered; null when it is not known. */
  model: string | null
  /** The provider asked; null when an agent answered. */
  provider: string | null
  /** The agent whose light model answered; null for a provider's. */
  agent: string | null
  /** In tokens; null when they are not known. */
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number } | null
  /** The answer stopped at its limit. */
  truncated: boolean
}

export interface ProviderRegistration {
  /** The plugin's own name for it: at most 48 lowercase letters, digits, "-" and "_". */
  id: string
  /** What the user sees. */
  name: string
  protocol: 'anthropic' | 'chat' | 'responses' | 'gemini'
  /**
   * The API's address up to its version, as `https://api.example.com/v1`: https on a public host,
   * or an origin the user entered in one of the plugin's `url` settings, with `network.custom`.
   */
  baseUrl: string
  /** At least one: its id, or more about it. */
  models: (string | ProviderModelInput)[]
  /** The key of the plugin's `secret` setting that holds the API key; left out for none. */
  keySetting?: string | null
  /** How the key is sent: `bearer` by default. */
  auth?: 'bearer' | 'x-api-key'
}

export interface ProviderModelInput {
  /** What the API calls it. */
  id: string
  name?: string
  /** In tokens. */
  contextWindow?: number
  maxOutputTokens?: number
  /** It can think before it answers. */
  reasoning?: boolean
}

export interface AgentRegistration {
  /** The plugin's own name for it: at most 24 lowercase letters, digits and "-". */
  id: string
  /** What the user sees, at most 60 characters. */
  name: string
  /** A program's name, looked up as in the user's terminal, or its whole path; no arguments. */
  command: string
  args?: string[]
  /**
   * Beside the user's own variables, which come without credentials: text, or the plugin's `secret`
   * setting that holds it.
   */
  env?: Record<string, string | { secret: string }>
  /**
   * An SVG image as text, at most 8,192 characters; the plugin sign when left out. Drawn in
   * `currentColor`, it takes the color of the text beside it.
   */
  icon?: string
}

// Kettu's own tools

/** One of the tools Kettu gives agents, as `tools.list` describes it. */
export interface KettuTool {
  name: string
  title: string
  description: string
  /** JSON Schema of the arguments. */
  inputSchema: Record<string, unknown>
  /** The part of Kettu it belongs to, such as `terminal` or `browser`. */
  group: string
  /** The permission it is under. */
  permission: PluginPermission
  /** It changes nothing. */
  readOnly: boolean
  /** It shows something in a session, so it runs only in a call that names one. */
  needsSession: boolean
}

export interface KettuToolCallOptions {
  /** Start a child of an unarchived top-level user session (calling, started, or sessions.control). */
  asChild?: boolean
  /**
   * The project the tool works in: the folder of one in Kettu, or its `projectKey`. Without one a
   * tool that needs a project fails and says so.
   */
  project?: string | null
  /**
   * The session whose agent called this plugin's tool, from the tool function's second argument
   * (`KettuToolContext`). Works only until that function returns. The tool then works in the
   * session's folder unless `project` says otherwise.
   */
  session?: string | null
}

export interface KettuToolResult {
  /** What the tool said, as an agent reads it. */
  text: string
  /** The answer as data, from a tool that gives it; null otherwise, or when it is in `parts`. */
  data: unknown
  /** The tool ran and could not do what it was asked; `text` says why. */
  failed: boolean
  /** What was too large to come along, read with `tools.read`. */
  parts: KettuToolPart[]
}

export interface KettuToolPart {
  id: string
  kind: 'image' | 'audio' | 'text' | 'data'
  mimeType: string
  /** In bytes for an image or audio, in characters for a text or data. */
  size: number
}

export interface KettuToolPartData {
  /** Base64 of an image or audio; a text as it is; data as the text of its JSON. */
  data: string
  encoding: 'base64' | 'text'
  size: number
  /** The offset to read on from; null at the end. */
  next: number | null
}

/** What a tool the plugin gives agents gets as its second argument. */
export interface KettuToolContext {
  /**
   * The session whose agent called the tool, for `tools.call` while the function runs; null when
   * the caller is not a session.
   */
  session: string | null
}

// Adding extensions

/** An MCP server, as in the package's `mcp.json`, with its name beside it. */
export type AddedMcpServer =
  | {
      name: string
      type: 'stdio'
      /** A program on the PATH, or a file of the package starting with `./`. */
      command: string
      args?: string[]
      /**
       * Kept as text: name a `secret` setting of the plugin, as `{{secret:token}}`, or a variable of
       * the user's, as `${TOKEN}`.
       */
      env?: Record<string, string>
    }
  | {
      name: string
      type: 'streamable-http' | 'sse'
      /** `https:`, or `http:` on this computer. */
      url: string
      /**
       * Kept as text: name a `secret` setting of the plugin, as `Bearer {{secret:token}}`, or a
       * variable of the user's, as `Bearer ${TOKEN}`.
       */
      headers?: Record<string, string>
    }

export type AddedSkill =
  | {
      /** The whole SKILL.md, with its frontmatter. */
      text: string
      /** The skill's other files, by path: a text, or `{ base64 }` for anything else. */
      files?: Record<string, string | { base64: string }>
    }
  | {
      /** A folder of the package with a SKILL.md, starting with `./`; for a skill over 1 MB. */
      folder: string
    }

export interface AddedExtension {
  kind: 'mcp' | 'skill' | 'command'
  name: string
  description: string
  /** For an MCP server: how it is reached, and its command line or URL. */
  type?: 'stdio' | 'streamable-http' | 'sse'
  runs?: string
  /** Whether the user has it on. */
  on: boolean
  /** The agents the user gives it to. */
  agents: 'all' | string[]
}

// Running in the background

/** Something that wakes the plugin, as `background.schedule` and `background.list` give it. */
export interface BackgroundSchedule {
  /** `default` for the one that `every` in the manifest makes. */
  name: string
  /** Such as `15m` or `2h`; null for one that wakes it once. */
  every: string | null
  /** When it is next due, in milliseconds since the epoch. */
  next: number
}

// The system

/** What `system.available` answers. */
export interface SystemAbilities {
  notify: boolean
  open: boolean
  clipboard: boolean
  shortcuts: boolean
}

export interface SystemNotice {
  /** At most 120 characters. */
  title: string
  /** At most 500 characters. */
  body?: string
  /** Your own name for it, at most 64 characters: another with the same one replaces it. */
  id?: string
  /**
   * The `id` of the `notice.kind` entry under `slots` it is of, which the user can turn off alone.
   * One the manifest does not declare fails the call; without it the notification is of no kind.
   */
  kind?: string
  /** Any JSON value, given back in `system.notificationClicked`. */
  onClick?: unknown
}

// Calls between plugins

/** A function the script exports for other plugins, named in the manifest's `provides`. */
export interface PluginManifestProvide {
  /** The name it is exported under: a letter, then letters, digits and `_`. */
  name: string
  /** For the plugin's page and the authors of other plugins. */
  description: string
  /** What its argument must be, checked before it is called; absent for any JSON value. */
  inputSchema?: PluginManifestTool['inputSchema']
}

/**
 * What a function named under `provides` gets as its second argument: the plugin that calls it.
 * `plugin` is its name as `plugins.call` takes it; `publisher` is null for one from GitHub or a
 * folder, whose `name` is only what its manifest says and proves nothing.
 *
 *     exports.lookup = async ({ word }, { from }) => {
 *       if (from.publisher !== 'acme') throw new Error('Only for the plugins of acme')
 *       return find(word)
 *     }
 */
export interface PluginCaller {
  from: { publisher: string | null; name: string; plugin: string }
}

// The interface

/** How a notice is drawn; `danger` and `warning` alike carry the warning mark. */
export type UiTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

/** The type of an artifact as an action is told it: `page` is any HTML page. */
export type ArtifactKind = 'document' | 'slides' | 'sheet' | 'diagram' | 'canvas' | 'page'

/** The slots of Kettu's interface an entry may name. */
export type SlotId = PluginManifestSlot['slot']

interface PluginManifestSlotCommon {
  /** Unique among all of the plugin's entries: a letter, then letters, digits and `-`, at most 40. */
  id: string
  /** At most 60 characters. */
  title: PluginLocaleTexts
  /** At most 200 characters. */
  description?: PluginLocaleTexts
  /**
   * One of Kettu's icons by name, or the path of an SVG file in the package, such as
   * `./sh.kettu/icon.svg`: plain shapes of one colour on a square, at most 32 KB.
   */
  icon?: ViewIcon | (string & {})
}

/** An entry that may be another way to a feature which has a place already. */
interface PluginManifestSlotMore extends PluginManifestSlotCommon {
  /**
   * The `id` of the entry this is another way to. It is then only offered: it shows once the user
   * turns it on.
   */
  of?: string
}

/** A page of the sidebar, whose view fills the main area. */
export interface PluginManifestPageSlot extends PluginManifestSlotCommon {
  slot: 'sidebar.page'
  /** The view it shows, by its `id` under `views`; not one marked `page`. */
  view: string
}

/**
 * A card of the Usage page. `overview.card` is kept in the type for compatibility and is no longer
 * shown (Overview was replaced by Inbox; use `usage.card` or `sidebar.page`).
 */
export interface PluginManifestCardSlot extends PluginManifestSlotMore {
  slot: 'overview.card' | 'usage.card'
  view: string
}

/**
 * A line the script sets (`ui.setItem`) or gives when asked (`slot.item`): in the row under the
 * composer, on a session's board, as a tile of the menu bar's panel or on the island. The last two
 * are on macOS alone, and always only offered.
 */
export interface PluginManifestItemSlot extends PluginManifestSlotMore {
  slot: 'statusbar.item' | 'board.status' | 'tray.widget' | 'island.item'
  /** The view a click opens; without one the script is asked (`slot.run`). */
  view?: string
}

/** A button in the window's top bar, which is always only offered. */
export interface PluginManifestTopbarSlot extends PluginManifestSlotMore {
  slot: 'topbar.action'
  /** The view a click opens; without one the script is asked (`slot.run`). */
  view?: string
}

/** A button on every message and on the bar over text selected in a reply. */
export interface PluginManifestMessageSlot extends PluginManifestSlotMore {
  slot: 'message.action'
  when?: {
    /** Whose message it is. */
    from?: ('user' | 'agent')[]
    /** The message's own toolbar, or the bar over selected text. */
    on?: ('message' | 'selection')[]
  }
}

/** A button in the composer, which is told the draft and may change it. */
export interface PluginManifestComposerSlot extends PluginManifestSlotMore {
  slot: 'composer.action'
}

/** A button in the artifact viewer. */
export interface PluginManifestArtifactSlot extends PluginManifestSlotMore {
  slot: 'artifact.action'
  when?: { types?: ArtifactKind[] }
}

/** A button in the bar of Kettu's browser, for web pages. */
export interface PluginManifestBrowserSlot extends PluginManifestSlotMore {
  slot: 'browser.action'
  /** Hosts such as `github.com`, or `*.example.com` for the hosts under one. */
  when?: { hosts?: string[] }
}

/** An item of one or more of Kettu's menus. `session` needs the permission `sessions.summary`. */
export interface PluginManifestMenuSlot extends PluginManifestSlotMore {
  slot: 'menu.item'
  when: { in: ('session' | 'project' | 'message' | 'composer')[] }
}

/** How the calls of some of the plugin's own tools are drawn in a thread. */
export interface PluginManifestToolSlot extends PluginManifestSlotMore {
  slot: 'thread.tool-card'
  view: string
  /** Names of tools under `tools`. */
  when: { tools: string[] }
}

/** How the files of some kinds are shown in the Files panel. It names at least one condition. */
export interface PluginManifestFileSlot extends PluginManifestSlotMore {
  slot: 'file.preview'
  view: string
  /** Extensions such as `csv` or `tar.gz`, and types such as `text/csv` or `image/*`. */
  when: { extensions: string[]; types?: string[] } | { extensions?: string[]; types: string[] }
}

/** How the code blocks of some languages are drawn in a reply. */
export interface PluginManifestFenceSlot extends PluginManifestSlotMore {
  slot: 'code.fence'
  view: string
  /** What follows the three backticks, such as `mermaid`. */
  when: { languages: string[] }
}

/** A format to export conversations or artifacts in. */
export interface PluginManifestExportSlot extends PluginManifestSlotMore {
  slot: 'export.format'
  when?: {
    of?: ('conversation' | 'artifact')[]
    /** The kinds of artifact it takes. */
    types?: ('document' | 'sheet' | 'page')[]
  }
}

/** Results of the plugin's own in Search. */
export interface PluginManifestSearchSlot extends PluginManifestSlotMore {
  slot: 'search.source'
}

/**
 * A kind of notification, which `system.notify` names as `kind`. Settings lists it beside Kettu's
 * own, for the user to turn off or to choose its sound and when it shows. Needs the permission
 * `system.notify`.
 */
export interface PluginManifestNoticeSlot extends PluginManifestSlotCommon {
  slot: 'notice.kind'
}

/** An entry under `slots`. An entry whose slot this Kettu does not have is passed over. */
export type PluginManifestSlot =
  | PluginManifestPageSlot
  | PluginManifestCardSlot
  | PluginManifestItemSlot
  | PluginManifestTopbarSlot
  | PluginManifestMessageSlot
  | PluginManifestComposerSlot
  | PluginManifestArtifactSlot
  | PluginManifestBrowserSlot
  | PluginManifestMenuSlot
  | PluginManifestToolSlot
  | PluginManifestFileSlot
  | PluginManifestFenceSlot
  | PluginManifestExportSlot
  | PluginManifestSearchSlot
  | PluginManifestNoticeSlot

/** What `slot.run` is told: the entry, and only what the user clicked it on. */
export interface SlotRunRequest {
  slot: SlotId
  /** The entry's `id` in the manifest. */
  id: string
  /** The language of the app that asks, for this answer alone. */
  locale: PluginLocale
  /** For `menu.item`: the menu it was picked from. */
  in?: 'session' | 'project' | 'message' | 'composer'
  /**
   * For `message.action` and a message's menu: the text that was selected, as it reads on screen, or
   * the message's own text when nothing in it was, a reply's as Markdown. For `composer.action` and
   * the composer's menu: the draft, which may be empty. At most 150,000 characters, then `cut` is
   * true.
   */
  text?: string
  cut?: boolean
  /** For `artifact.action`. */
  artifact?: { id: string; title: string; type: ArtifactKind }
  /** For `browser.action`: always an http or https address, without a name or password in it. */
  page?: { url: string; title: string }
  /**
   * For a project's menu; and from Kettu 0.1.109 for `composer.action` and the composer's menu in
   * New session when a project is chosen and the plugin has `workspace.read` or
   * `sessions.summary`. May be missing (when no project is chosen, in an open session, or without
   * those permissions), so check before using it.
   */
  project?: {
    projectKey: string
    projectName: string | null
    /** Only with `projects.paths`. */
    projectPath?: string
  }
  /** For an item or a result: the `id` the script gave it; left out for an item without one. */
  item?: string
  /**
   * The session it was clicked in or whose menu it was, when there is one, as `sessions.get` gives
   * it; only with `sessions.summary`.
   */
  session?: SessionInfo
}

/** What `slot.run` may answer. */
export interface SlotRunResult extends ViewActionResult {
  /**
   * In the composer alone, as the two places that are told the draft: text to put at the caret, at
   * most 150,000 characters.
   */
  insert?: string
  /** As `insert`, in place of the whole draft. */
  replace?: string
}

/** One line of an entry that shows items. */
export interface SlotItem {
  /**
   * The script's own name for it, at most 100 characters, which a click brings back as `item`;
   * unique in a list.
   */
  id?: string
  /** At most 80 characters; line breaks become spaces. */
  text: string
  /** At most 200 characters: a second line where there is room, else in the tooltip. */
  detail?: string
  /** A figure or a word at its end, at most 24 characters, such as `3` or `failed`. */
  value?: string
  tone?: UiTone
  /** The entry's own icon when left out. */
  icon?: ViewIcon
  /** How far it is, from 0 to 100, drawn as a bar. */
  progress?: number
  /** The view a click opens, in place of asking the script. */
  open?: { view: string; params?: Record<string, string> }
  /** The web page a click opens. */
  url?: string
}

export interface SetItemOptions {
  /** The session it is for, by its id; not for `tray.widget` and `island.item`. */
  session?: string
  /** Ask `slot.item` this many seconds later, while it is on screen: 15 to 86,400. */
  refreshSeconds?: number
}

export interface SlotItemRequest {
  slot: SlotId
  /** The entry's `id` in the manifest. */
  id: string
  /** The language of the app that asks, for this answer alone. */
  locale: PluginLocale
  /** For `statusbar.item` and `board.status`, with `sessions.summary`: the session it shows in. */
  session?: SessionInfo
}

export interface SlotSearchRequest {
  /** The entry's `id` in the manifest. */
  id: string
  /** At most 500 characters. */
  query: string
  /** The language of the app that asks, for this answer alone. */
  locale: PluginLocale
}

/** One result. A click opens its `open` or its `url`, else it is sent to `slot.run` as `item`. */
export interface SlotSearchRow {
  /** Unique in the answer. */
  id: string
  /** At most 200 characters. */
  title: string
  /** At most 300 characters. */
  subtitle?: string
  icon?: ViewIcon
  open?: { view: string; params?: Record<string, string> }
  url?: string
}

export interface SlotExportRequest {
  /** The entry's `id` in the manifest. */
  id: string
  /** The language of the app that asks, for this answer alone. */
  locale: PluginLocale
  of: 'conversation' | 'artifact'
  title: string
  /** The artifact's kind. */
  type?: 'document' | 'sheet' | 'page'
  /** Markdown for a conversation and a `document`, CSV for a `sheet`, HTML for a `page`. */
  text: string
  /** Which part of the text this is, from 1, and how many there are; one holds 400,000 characters. */
  part: number
  parts: number
}

/** The next piece of the file. A string is the same as `text`; nothing adds nothing for this part. */
export interface SlotExportAnswer {
  text?: string
  /** A piece of a file that is not text. */
  base64?: string
  /** The file's name with its extension, at most 120 characters; the title and `.txt` when left out. */
  name?: string
  /** Gives up, in the script's own words. */
  error?: string
}

/** A text is shown as it is; a number is written in the user's language, as `format` says. */
export type PageValue = string | number

export interface PageValueStyle {
  /**
   * How a number is written: `number` (the default), `compact` (1.2K), `percent` of a share
   * (0.42 is 42 %), `bytes`, `duration` of milliseconds, `currency` with its code as the `unit`,
   * and for a time in milliseconds `date`, `time`, `dateTime` or `ago` (3 minutes ago, which
   * counts on by itself).
   */
  format?:
    | 'number'
    | 'compact'
    | 'percent'
    | 'bytes'
    | 'duration'
    | 'currency'
    | 'date'
    | 'time'
    | 'dateTime'
    | 'ago'
  /** Follows the number, such as `ms`; for `currency` its code, such as `USD`. */
  unit?: string
}

interface PageBlockBase {
  /**
   * Letters, digits, `.`, `_` and `-`, at most 64, unique in the page. It keeps what the user did in
   * the block (the tab, an open part, typed text, the page of a table) when the page is read again
   * with other blocks before it, and `view.action` names it as `block`. A table with `paging` needs one.
   */
  id?: string
}

/** A heading. `level` 1 names the page, 2 (the default) a part of it, 3 a part of that. */
export interface HeadingBlock extends PageBlockBase {
  type: 'heading'
  /** At most 200 characters. */
  text: string
  level?: 1 | 2 | 3
  /** A quieter line under it, at most 500 characters. */
  description?: string
  icon?: ViewIcon
  badges?: ViewBadge[]
}

/**
 * Text as Markdown: emphasis, lists, quotes, tables, code and links. HTML and pictures are not
 * drawn, and a link opens after the user confirms it. At most 20,000 characters, 200,000 a page.
 */
export interface TextBlock extends PageBlockBase {
  type: 'text'
  text: string
  /** Quieter, for a remark. */
  muted?: boolean
}

/** Tiles with a figure each, at most 12. */
export interface StatsBlock extends PageBlockBase {
  type: 'stats'
  items: ({
    /** At most 80 characters. */
    label: string
    value: PageValue
    icon?: ViewIcon
    /** At most 200 characters, under the figure. */
    note?: string
    /** How it changed, such as `{ text: '+12 %', tone: 'success' }`. */
    change?: ViewBadge
    progress?: ViewProgress
  } & PageValueStyle)[]
}

/**
 * A bar: either `done` of `total` (100 when left out), or from the time `since`, which counts on by
 * itself in the window. With `until` the bar fills up to that time and shows what is left; without
 * it, it shows how long it has been.
 */
export type ProgressBlock = PageBlockBase & {
  type: 'progress'
  label?: string
  note?: string
  tone?: ViewBadge['tone']
} & ({ done: number; total?: number } | { since: number; until?: number })

/**
 * A chart, in the user's theme, with a legend from two series on and every value on hover. `labels`
 * name the points, or `times` say when they were, in milliseconds and in order; one of the two.
 * Each series has a value for every point, null where nothing is known. At most 6 series of 400
 * points; a `donut` takes one series of at most 50 values of 0 or more, whose labels name the
 * slices, and draws the smallest past five as one. At most 40 charts a page.
 */
export type ChartBlock = PageBlockBase & {
  type: 'chart'
  chart: 'line' | 'area' | 'bar' | 'stacked-bar' | 'donut'
  title?: string
  description?: string
  /** `medium` when left out. */
  size?: 'small' | 'medium' | 'large'
  series: { name: string; values: (number | null)[] }[]
} & PageValueStyle &
  ({ labels: string[] } | { times: number[] })

/**
 * A table of at most 16 columns and 1,000 rows (5,000 rows in all of a page's tables and lists).
 * Numbers stand at the end of their column. A `sortable` column sorts when its heading is clicked:
 * in the window by itself, or with `paging` by asking the script, as `tables` in `ViewRequest` says.
 */
export interface TableBlock extends PageBlockBase {
  type: 'table'
  title?: string
  columns: ({
    /** A field of each row's `cells`. */
    key: string
    label?: string
    align?: 'start' | 'end'
    sortable?: boolean
    /** In the code face. */
    mono?: boolean
  } & PageValueStyle)[]
  rows: {
    /** Unique in the table, at most 128 characters. */
    id: string
    cells: Record<
      string,
      | PageValue
      | null
      | {
          value: PageValue
          /** A quieter second line. */
          note?: string
          icon?: ViewIcon
          /** Draws the value as a badge. */
          tone?: ViewBadge['tone']
        }
    >
    /** At most 4. The first runs when the row is clicked; every one is in the row's menu. */
    actions?: ViewAction[]
  }[]
  /** The order the rows are given in, so the heading can show it. */
  sort?: { column: string; descending?: boolean }
  /**
   * The rows are one page of more: Kettu draws the buttons for the others and asks the script for
   * them. Give `pages` or `total` when known, or `more` when there is another page.
   */
  paging?: { page: number; pages?: number; total?: number; more?: boolean }
  empty?: { title: string; description?: string }
}

/** A list, as a view of kind `list` draws it, of at most 1,000 rows. */
export interface ListBlock extends PageBlockBase {
  type: 'list'
  title?: string
  groups?: ListGroup[]
  rows: ViewRow[]
  empty?: { title: string; description?: string }
}

/** Labels with their values, at most 50. */
export interface FieldsBlock extends PageBlockBase {
  type: 'fields'
  title?: string
  items: ({
    label: string
    value: PageValue
    mono?: boolean
    /** Draws the value as a badge. */
    tone?: ViewBadge['tone']
  } & PageValueStyle)[]
}

/**
 * A PNG, JPEG or WebP. `src` is a file of the plugin's package (`assets/map.png`), a `data:` address
 * of at most 256 KB, or an `https://` address of a domain the plugin has `network:` permission
 * for, which Kettu fetches itself without cookies. At most 512 KB each and 24 a page.
 */
export interface ImageBlock extends PageBlockBase {
  type: 'image'
  src: string
  /** What the picture shows, for who cannot see it. */
  alt: string
  caption?: string
}

export interface CodeBlock extends PageBlockBase {
  type: 'code'
  /** At most 50,000 characters, 200,000 a page. */
  code: string
  /** Such as `json` or `ts`, for its colours. */
  language?: string
  /** Such as a file's name. */
  title?: string
}

/** Something the user should see first: a problem, a warning, a success. */
export interface NoticeBlock extends PageBlockBase {
  type: 'notice'
  tone?: ViewBadge['tone']
  /** A title, a text or both. */
  title?: string
  /** At most 1,000 characters. */
  text?: string
  /** At most 4. */
  actions?: ViewAction[]
}

/** Up to 8 parts of which one shows at a time. Switching does not ask the script. */
export interface TabsBlock extends PageBlockBase {
  type: 'tabs'
  tabs: { id: string; label: string; icon?: ViewIcon; blocks: PageBlock[] }[]
}

/** Up to 4 columns, which stand under each other where there is no room beside. */
export interface ColumnsBlock extends PageBlockBase {
  type: 'columns'
  /** `width` is a share beside the others', from 1 to 4; 1 when left out. */
  columns: { width?: number; blocks: PageBlock[] }[]
}

/** A form of at most 30 fields. `submit` and `actions` tell `view.action` the values. */
export interface FormBlock extends PageBlockBase {
  type: 'form'
  title?: string
  fields: PageFormField[]
  /** The button that sends the values; it may not open a view. */
  submit: ViewAction
  actions?: ViewAction[]
}

/** Buttons in a row, at most 12. */
export interface ButtonsBlock extends PageBlockBase {
  type: 'buttons'
  actions: ViewAction[]
}

/** Blocks behind a heading that opens and closes. */
export interface DisclosureBlock extends PageBlockBase {
  type: 'disclosure'
  title: string
  /** At the heading's end, such as a count. */
  note?: string
  icon?: ViewIcon
  /** Open when the page is first shown. */
  open?: boolean
  blocks: PageBlock[]
}

export interface DividerBlock extends PageBlockBase {
  type: 'divider'
}

/** What stands where there is nothing yet, with what to do about it. */
export interface EmptyBlock extends PageBlockBase {
  type: 'empty'
  title: string
  description?: string
  icon?: ViewIcon
  /** At most 4. */
  actions?: ViewAction[]
}

export type PageBlock =
  | HeadingBlock
  | TextBlock
  | StatsBlock
  | ProgressBlock
  | ChartBlock
  | TableBlock
  | ListBlock
  | FieldsBlock
  | ImageBlock
  | CodeBlock
  | NoticeBlock
  | TabsBlock
  | ColumnsBlock
  | FormBlock
  | ButtonsBlock
  | DisclosureBlock
  | DividerBlock
  | EmptyBlock

/**
 * For a view of kind `page`: at most 300 blocks, those inside others included, at most 5 deep, drawn
 * under each other. A block that does not fit, or that the user's Kettu does not know, is left out
 * and named in the plugin's log, and the rest is drawn. An app that draws no pages, such as an
 * older one, shows the same as plain text and fields.
 */
export interface PageViewData extends ViewCommon {
  blocks: PageBlock[]
}

/** Which open views `views.refresh` means; every view of the plugin when left out. */
export interface ViewsRefreshOptions {
  /** The id the manifest declares the view by. */
  view?: string
  /** Only the ones opened with exactly these `params`; every one of the view when left out. */
  params?: Record<string, string>
}

declare global {
  /** The plugin's own log; each line goes to Kettu's log under the plugin's name. */
  const console: Readonly<
    Record<'log' | 'info' | 'warn' | 'error' | 'debug', (...args: unknown[]) => void>
  >
  const kettu: Kettu
  /** CommonJS 模块对象，供沙箱脚本导出工具函数。 */
  const module: { exports: Record<string, unknown> }
  /** `module.exports` 的快捷引用，用于导出工具函数。 */
  const exports: Record<string, unknown>
  function setTimeout<Args extends unknown[]>(
    callback: (...args: Args) => void,
    ms?: number,
    ...args: Args
  ): number
  function clearTimeout(id: number): void
}
