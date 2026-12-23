// Renderer Zustand store for Kettu Bots: the Bots of this computer and of every host it connects
// to, each kept with its home host, their work ledger, target host snapshots, the plugin Bot
// channels of this computer and of the hosts Bots live on, custom avatar cache, and bots.* RPC
// wrappers.

import type { WorktreeInspection } from '@shared/git'
import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import { applyPackAvatarAcrossHosts } from '@shared/avatar-packs'
import {
  authorizedHostsFromGrants,
  grantLevelOfScope,
  grantsFromAuthorizedHosts,
} from '@shared/bot-grants'
import {
  botChats,
  isBotDefaultChat,
  botWorkVisibility,
  channelModeOf,
  effectiveAuthorizedHosts,
  isBotAvatarPalette,
  type BotAvatarPalette,
  isBotLimits,
  isBotWorkReadOnly,
  normalizeBotAvatar,
  normalizeBotLimits,
  resolveShownBotChatSession,
  type BotAvatar,
  type BotAvatarMimeType,
  type BotChannelBindingPatch,
  type BotChannelConfig,
  type BotChannelView,
  type BotChanges,
  type BotChatStart,
  type BotCheckFolderResult,
  type BotDraft,
  type BotGrant,
  type BotGrantRef,
  type BotMemoryProposal,
  type BotSpaceList,
  type BotWorkspaceEntry,
  type BotGrantLevel,
  type BotHostTarget,
  type BotList,
  type BotPairingCode,
  type BotRequest,
  type BotStatus,
  type BotView,
  type BotWebhookInput,
  type BotWorkVisibility,
  type BotWorkspaceFileContent,
  type BotWorkspaceList,
} from '@shared/bots'
import { sortBotsByPriority } from '@shared/bot-sidebar-dedupe'
import type { BotDeliveryAction } from '@shared/bot-delivery'
import {
  botHasMoreChats,
  compareBotCursors,
  mergeBotChatPages,
  type BotPageCursor,
} from '@shared/bot-paging'
import type { OverviewLoadResult } from '@shared/home-inbox'
import {
  botEmptyPromptStashScopeKey,
  planBotPromptStashReconciliation,
  type BotPromptStashSnapshot,
  type StashedPrompt,
} from '@shared/prompt-stash'
import { isPermissionScope } from '@shared/routines'
import type { UserContent } from '@shared/thread'
import {
  botHost,
  botKey,
  botRequestHost,
  errorMessage,
  forgetBotHost,
  fromHost,
  hasBotOnHost,
  host,
  hostAt,
  hostOfBotKey,
  learnBotHost,
  learnBotRequestHost,
  relinkBotWork,
} from '@renderer/lib/host'
import { avatarPackHostKey, useAvatarPacksStore } from './avatar-packs'
import { loadBotGroups } from './bot-groups'
import { botChatsBefore, keepShownBotChat, shownBotChatAfter } from './bot-chat-views'
import {
  migratePromptStashScope,
  removeStashedPromptsByScope,
  removeStashedPromptsForBot,
} from './prompt-stash'
import { useSessionsStore } from './sessions'

/**
 * Grace window (ms) during which a previously connected external channel keeps its
 * sidebar presence while transiently reconnecting (covers e.g. Telegram 20s long-poll
 * recovery and WebSocket backoff retries without flickering the Bot subtitle).
 */
export const BOT_CHANNEL_RECONNECT_GRACE_MS = 30_000

/** Per-channel stability record used by the sidebar to absorb transient reconnects. */
export type BotChannelGraceEntry =
  { status: 'connected' } | { status: 'reconnecting'; graceUntil: number }

export type BotChannelGraceMap = Readonly<Record<string, BotChannelGraceEntry>>

/**
 * Reconciles sidebar reconnect-grace state against the latest channel snapshots.
 *
 * - `connected` channels are tracked as connected.
 * - Enabled, configured channels transitioning from `connected` into `reconnecting`
 *   or `connecting` enter a single fixed grace window (`now + graceMs`) that is not
 *   extended by subsequent retry transitions (`reconnecting` <-> `connecting`).
 * - Channels reporting `off` or `error`, disabled/unconfigured channels, removed
 *   channels, and expired grace windows are dropped immediately.
 * - Channels never observed as `connected` do not receive a grace window.
 */
export function reconcileBotChannelGrace(
  prev: BotChannelGraceMap,
  channels: readonly BotChannelView[],
  now: number,
  graceMs = BOT_CHANNEL_RECONNECT_GRACE_MS,
): BotChannelGraceMap {
  const next: Record<string, BotChannelGraceEntry> = {}
  let changed = false

  for (const ch of graceItems(channels)) {
    const key = ch.key
    const existing = prev[key]

    if (ch.state === 'connected') {
      if (existing?.status === 'connected') {
        next[key] = existing
      } else {
        next[key] = { status: 'connected' }
        changed = true
      }
      continue
    }

    const isTransientReconnect =
      ch.eligible && (ch.state === 'reconnecting' || ch.state === 'connecting')

    if (isTransientReconnect && existing) {
      if (existing.status === 'connected') {
        if (graceMs > 0) {
          next[key] = { status: 'reconnecting', graceUntil: now + graceMs }
        }
        changed = true
        continue
      }
      if (now < existing.graceUntil) {
        next[key] = existing
        continue
      }
    }

    if (existing !== undefined) {
      changed = true
    }
  }

  if (!changed && Object.keys(next).length === Object.keys(prev).length) {
    return prev
  }
  return next
}

/** The grace key of a Bot's own connection on a channel; a shared channel uses its own key. */
export function botChannelGraceKey(channelKey: string, botId: string): string {
  return `${channelKey}#${botId}`
}

/** What can be connected: each shared channel, and each Bot's own connection on the others. */
function graceItems(
  channels: readonly BotChannelView[],
): { key: string; state: BotChannelView['state']; eligible: boolean }[] {
  return channels.flatMap((ch) =>
    channelModeOf(ch) === 'connections'
      ? (ch.connections ?? []).map((conn) => ({
          key: botChannelGraceKey(ch.channelKey, conn.botId),
          state: conn.state,
          eligible: conn.active,
        }))
      : [
          {
            key: ch.channelKey,
            state: ch.state,
            eligible: ch.config.enabled && ch.missingRequiredSettings.length === 0,
          },
        ],
  )
}

/** Returns the earliest active grace deadline (ms), or null when no channel is in grace. */
export function nextBotChannelGraceExpiry(grace: BotChannelGraceMap): number | null {
  let earliest: number | null = null
  for (const entry of Object.values(grace)) {
    if (entry.status !== 'reconnecting') continue
    if (earliest === null || entry.graceUntil < earliest) {
      earliest = entry.graceUntil
    }
  }
  return earliest
}

/** 空对话（尚未发出首条消息）的手动起始配置，与草稿同步跨卸载保留，发送或移除后清理。 */
export interface BotEmptyComposerStart {
  agentId: BotView['agentId']
  model: string | null
  effort: string | null
  mode: string | null
}

/** 生成空对话起始配置缓存键，与 `BotEmptyComposer` 的 `chatKey` 保持一致。 */
export function botEmptyStartKey(botId: string, chatId: string): string {
  return `${botId}:${chatId}`
}

/** 判断起始配置是否与 Bot 当前默认配置完全一致（无任何手动覆写）。 */
export function isDefaultBotEmptyStart(
  bot: Pick<BotView, 'agentId' | 'model' | 'effort'>,
  start: BotEmptyComposerStart,
): boolean {
  return (
    start.agentId === bot.agentId &&
    start.model === bot.model &&
    start.effort === bot.effort &&
    start.mode === null
  )
}

/** 合并草稿态缓存与 Bot 默认配置：存在手动覆写时优先使用缓存，否则动态跟随 Bot 默认值。 */
export function resolveBotEmptyStart(
  bot: Pick<BotView, 'agentId' | 'model' | 'effort'>,
  saved: BotEmptyComposerStart | null | undefined,
): BotEmptyComposerStart {
  return (
    saved ?? {
      agentId: bot.agentId,
      model: bot.model,
      effort: bot.effort,
      mode: null,
    }
  )
}

/** 按 Bot 最新对话快照清理已发出首条消息、已归档或已删除的空对话起始配置缓存。 */
function pruneBotEmptyStarts(
  emptyStart: Record<string, BotEmptyComposerStart>,
  bot: BotView,
): { emptyStart: Record<string, BotEmptyComposerStart>; changed: boolean } {
  const prefix = `${bot.id}:`
  const chats = botChats(bot)
  const keepKeys = new Set<string>()
  for (const chat of chats) {
    const started = chat.sessionId !== null || (chat.kind === 'main' && bot.mainSessionId !== null)
    if (!started && !chat.archived) keepKeys.add(botEmptyStartKey(bot.id, chat.id))
  }
  if (botHasMoreChats(bot, 'open')) {
    // A chat the view leaves out may still wait for its first message.
    const known = new Set([...chats.map((chat) => chat.id), ...(bot.chatPage?.removed ?? [])])
    for (const key of Object.keys(emptyStart)) {
      if (key.startsWith(prefix) && !known.has(key.slice(prefix.length))) keepKeys.add(key)
    }
  }
  let changed = false
  const next: Record<string, BotEmptyComposerStart> = {}
  for (const [key, value] of Object.entries(emptyStart)) {
    if (key.startsWith(prefix) && !keepKeys.has(key)) {
      changed = true
      continue
    }
    next[key] = value
  }
  return changed ? { emptyStart: next, changed: true } : { emptyStart, changed: false }
}

/** 清理指定 Bot 下的全部空对话起始配置缓存。 */
function dropBotEmptyStarts(
  emptyStart: Record<string, BotEmptyComposerStart>,
  botId: string,
): { emptyStart: Record<string, BotEmptyComposerStart>; changed: boolean } {
  const prefix = `${botId}:`
  let changed = false
  const next: Record<string, BotEmptyComposerStart> = {}
  for (const [key, value] of Object.entries(emptyStart)) {
    if (key.startsWith(prefix)) {
      changed = true
      continue
    }
    next[key] = value
  }
  return changed ? { emptyStart: next, changed: true } : { emptyStart, changed: false }
}

function releaseStashedAttachments(entries: readonly StashedPrompt[]): void {
  const attachments = entries.flatMap((entry) => entry.attachments)
  if (attachments.length === 0) return
  // Lazy-load composer attachments so importing `stores/bots` in Node unit tests does not pull in
  // `@renderer/lib/platform`.
  void import('@renderer/features/session/composer/attachments')
    .then(({ releaseUnusedSavedAttachments }) => releaseUnusedSavedAttachments(attachments))
    .catch(() => {})
}

function botPromptStashSnapshot(bot: BotView): BotPromptStashSnapshot {
  return {
    id: bot.id,
    mainSessionId: bot.mainSessionId,
    chats: botChats(bot),
  }
}

function reconcileBotPromptStash(previous: BotView, next: BotView): void {
  const plan = planBotPromptStashReconciliation(
    { ...botPromptStashSnapshot(previous), chats: botChatsBefore(previous, next) ?? [] },
    botPromptStashSnapshot(next),
  )
  for (const { fromScope, toScope } of plan.migrations) {
    const { evicted } = migratePromptStashScope(fromScope, toScope)
    if (evicted.length > 0) releaseStashedAttachments(evicted)
  }
  for (const scope of plan.removeScopes) {
    const { removed } = removeStashedPromptsByScope(scope)
    if (removed.length > 0) releaseStashedAttachments(removed)
  }
}

function cleanupDeletedBotPromptStash(botId: string, bot?: BotView): void {
  const sessionIds = bot
    ? [bot.mainSessionId, ...botChats(bot).map((chat) => chat.sessionId)]
    : undefined
  const { removed } = removeStashedPromptsForBot(botId, sessionIds)
  if (removed.length > 0) releaseStashedAttachments(removed)
}

interface BotsStore {
  /** Every host's Bots, this computer's and those of the hosts it connects to. */
  byId: Record<string, BotView>
  /** The host each Bot lives on, null being this computer. */
  homes: Record<string, string | null>
  requestsById: Record<string, BotRequest>
  /** Where the requests not loaded yet go on, for each Bot that has some. */
  olderRequests: Record<string, BotPageCursor>
  /** How often each host's list came, by host key; each one starts what was paged in over. */
  listSeq: Record<string, number>
  channels: BotChannelView[]
  /** The channels of the other hosts Bots live on, by host id; this computer's are `channels`. */
  remoteChannels: Record<string, BotChannelView[]>
  channelGrace: BotChannelGraceMap
  targets: BotHostTarget[]
  /** The home host `targets` was fetched from, null being this computer. */
  targetsHome: string | null
  /** Cached custom image avatar data URLs keyed by `${botId}:${file}`. */
  avatars: Record<string, string>
  /** First main-chat prompt currently being sent for a Bot whose main session has not opened yet. */
  pendingMain: Record<string, { content: UserContent[]; startedAt: number }>
  /** First prompt being sent into another chat whose session has not opened yet, by chat ID. */
  pendingChat: Record<string, { content: UserContent[]; startedAt: number }>
  /** 空对话（尚未创建 session）中用户手动切换的模型/智能体/思考强度/权限模式，按 `${botId}:${chatId}` 缓存。 */
  emptyStart: Record<string, BotEmptyComposerStart>
  /** The chat each Bot's page shows, by Bot ID; the main chat when absent. */
  chatShown: Record<string, string>
  /** This computer's read, as the rest of the window waits for it. */
  loaded: boolean
  error: string | null
  /** Last load error per remote host id (cleared on list receipt or host close). */
  remoteErrors: Record<string, string>

  /** Reads the Bots of the host named, null being this computer. */
  load(hostId?: string | null): Promise<OverviewLoadResult>
  /** Reads the computers a Bot can work on, as the home host named sees them. */
  refreshTargets(home?: string | null, options?: { force?: boolean }): Promise<BotHostTarget[]>
  /** Updates cached target display names in place when the matching home host's names change. */
  syncTargetNames(home: string | null, names: ReadonlyMap<string | null, string>): void
  checkFolder(
    hostId: string | null,
    path: string,
    home?: string | null,
  ): Promise<BotCheckFolderResult>
  refreshChannels(): Promise<BotChannelView[]>
  /** Creates the Bot on the host named, null being this computer. */
  create(draft: BotDraft, hostId?: string | null): Promise<BotView>
  update(botId: string, changes: BotChanges): Promise<BotView>
  remove(botId: string): Promise<void>
  /** Saves a zip of the Bot's definition, chats, memory and space; false when the user cancelled. */
  exportBot(botId: string): Promise<boolean>
  dismissIdle(botIds: readonly string[]): Promise<void>
  setPaused(botId: string, paused: boolean): Promise<BotView>
  resetMain(botId: string): Promise<BotView>
  /** Shows one of a Bot's chats on its page. */
  showChat(botId: string, chatId: string): void
  /** 持久化空对话的手动起始模型/权限模式覆写。 */
  setEmptyStart(chatKey: string, start: BotEmptyComposerStart): void
  /** 清理单个空对话的手动起始配置覆写。 */
  clearEmptyStart(chatKey: string): void
  /** Opens a new chat (or the empty one already open) and shows it. */
  newChat(botId: string): Promise<string>
  /** Sends into a chat other than the main one; its first message can pick its agent. */
  sendChat(
    botId: string,
    chatId: string,
    text: string,
    options?: { content?: UserContent[]; start?: BotChatStart; preparedId?: string },
  ): Promise<{ sessionId: string; bot: BotView }>
  archiveChat(botId: string, chatId: string): Promise<BotView>
  restoreChat(botId: string, chatId: string): Promise<BotView>
  deleteChat(botId: string, chatId: string): Promise<BotView>
  renameChat(botId: string, chatId: string, title: string): Promise<BotView>
  setDefaultChat(botId: string, chatId: string): Promise<BotView>
  setChatLevel(botId: string, chatId: string, level: BotGrantLevel): Promise<BotView>
  sendMain(
    botId: string,
    text: string,
    options?: {
      content?: UserContent[]
      sourceSessionId?: string
      sourceHostId?: string | null
      start?: BotChatStart
      preparedId?: string
    },
  ): Promise<{ sessionId: string; bot: BotView }>
  dispatch(params: {
    botId: string
    targetHostId: string | null
    projectPath: string
    title: string
    prompt: string
    agentId?: BotView['agentId']
    model?: string | null
    worktree?: boolean
  }): Promise<BotRequest>
  retryPending(requestId: string): Promise<BotRequest>
  cancelRequest(requestId: string): Promise<BotRequest>
  moveToFront(requestId: string): Promise<BotRequest>
  /** Answers a delivery card: hold or carry on, or discard, push and open a PR, or merge. */
  deliveryAction(
    requestId: string,
    action: BotDeliveryAction,
    expected?: WorktreeInspection,
  ): Promise<BotRequest>
  moveRequest(requestId: string, hostId: string | null): Promise<BotRequest>
  moveHome(botId: string, hostId: string): Promise<void>
  archiveDone(botId: string): Promise<number>
  /** Dismisses specific finished or approval-timed-out requests from the Tasks panel. */
  archiveRequests(botId: string, requestIds: readonly string[]): Promise<BotRequest[]>
  /** 停止残余工作会话、清理未交付工作树并将任务彻底移出当前任务面板。 */
  cleanupRequests(botId: string, requestIds: readonly string[]): Promise<BotRequest[]>
  /** Restores previously dismissed requests back to the Tasks panel (e.g. via Undo). */
  unarchiveRequests(botId: string, requestIds: readonly string[]): Promise<BotRequest[]>
  /** Permanently deletes finished work records and their linked work sessions. */
  deleteRequests(
    botId: string,
    requestIds: readonly string[],
  ): Promise<{ deletedRequestIds: string[]; deletedSessionIds: string[] }>
  detachSession(sessionId: string): Promise<boolean>
  copyAsMySession(sessionId: string, botId?: string | null): Promise<SessionSummary>
  configureChannel(channelKey: string, config: Partial<BotChannelConfig>): Promise<BotChannelView>
  /** Lets an authorization an update raised take effect, once the user confirmed it. */
  confirmGrant(botId: string, grant: BotGrantRef): Promise<BotView>
  bindChannel(botId: string, channelKey: string, binding: BotChannelBindingPatch): Promise<BotView>
  /** Sends a group reply kept for the owner, with their own copy when given, or keeps it in Kettu. */
  answerChannelReply(
    botId: string,
    replyId: string,
    action: 'send' | 'keep',
    text?: string,
  ): Promise<BotView>
  /** Lets a group that asked into a Bot's own bot, or keeps it out. */
  answerChannelGroup(
    botId: string,
    channelKey: string,
    chatId: string,
    join: boolean,
  ): Promise<void>
  /** Takes a group off a Bot's own bot; a later mention there asks again. */
  removeChannelGroup(botId: string, channelKey: string, chatId: string): Promise<void>
  /** Tests a Bot's own connection on a channel, on the Bot's home host. */
  testChannel(
    channelKey: string,
    botId?: string,
  ): Promise<{ ok: boolean; label?: string; error?: string; conflict?: boolean }>
  /** Makes a pairing code for a Bot's own connection, on the Bot's home host. */
  startPairing(channelKey: string, botId?: string): Promise<BotPairingCode>
  connectChannel(
    botId: string,
    channelKey: string,
    credentials: Record<string, string>,
  ): Promise<BotView>
  disconnectChannel(botId: string, channelKey: string): Promise<BotView>
  unbindChannelOwner(botId: string, channelKey: string, ownerId: string): Promise<void>
  /** Adds a webhook entry; its secret comes back only here. */
  createWebhook(
    botId: string,
    webhook: BotWebhookInput,
  ): Promise<{ webhookId: string; url: string; secret: string }>
  updateWebhook(
    botId: string,
    webhookId: string,
    changes: Partial<BotWebhookInput>,
  ): Promise<BotView>
  /** Makes a new secret for a webhook entry, which comes back only here. */
  rotateWebhook(botId: string, webhookId: string): Promise<{ url: string; secret: string }>
  removeWebhook(botId: string, webhookId: string): Promise<BotView>
  uploadAvatar(
    botId: string,
    mimeType: BotAvatarMimeType,
    dataBase64: string,
    crop?: { x: number; y: number; scale: number },
  ): Promise<BotView>
  applyPackAvatar(
    botId: string,
    packId: string,
    avatarId: string,
    palette?: BotAvatarPalette,
    options?: { sourceHostId?: string | null },
  ): Promise<BotView>
  ensureAvatarLoaded(botId: string, fileKey: string): Promise<void>
  handoff(params: {
    botId: string
    sessionId: string
    text: string
    content?: UserContent[]
    contextSummary?: string
  }): Promise<{ botSessionId: string; entryId: string }>
  listWorkspace(botId: string, path?: string): Promise<BotWorkspaceList>
  readWorkspaceFile(botId: string, path: string): Promise<BotWorkspaceFileContent>
  cleanWorkspace(botId: string, path?: string): Promise<{ removed: number }>
  revealWorkspace(botId: string, path?: string): Promise<{ ok: boolean }>
  listSpace(botId: string): Promise<BotSpaceList>
  addToSpace(botId: string, file: File): Promise<BotWorkspaceEntry>
  /** When each host last sent its Bots' state, by host id ('' for this computer). */
  syncedAt: Record<string, number>
  /** Hosts whose full `bots.list` snapshot has been received at least once ('' for this computer). */
  loadedHosts: Record<string, true>
  /** Hosts with a `bots.list` load currently in flight ('' for this computer). */
  loadingHosts: Record<string, true>
  /** Bot memories outside sessions proposed, by Bot, once read or pushed by its host. */
  memoryProposals: Record<string, BotMemoryProposal[]>
  loadMemoryProposals(botId: string): Promise<void>
  answerMemoryProposal(
    botId: string,
    proposal: BotMemoryProposal,
    decision: 'remember' | 'skip',
  ): Promise<void>
  receiveMemoryProposals(
    botId: string,
    proposals: BotMemoryProposal[],
    hostId?: string | null,
  ): void

  receiveBotList(list: BotList, hostId?: string | null): void
  receiveBot(bot: BotView, hostId?: string | null): void
  receiveRemoved(botId: string, hostId?: string | null): void
  receiveRequest(request: BotRequest, hostId?: string | null): void
  /** Requests of a Bot asked for by a page, whose `end` moves, or by what names them. */
  receiveOlderRequests(
    botId: string,
    requests: readonly BotRequest[],
    end?: { from: BotPageCursor; before: BotPageCursor | null },
  ): void
  receiveRequestsRemoved(botId: string, requestIds: readonly string[], hostId?: string | null): void
  receiveChannels(channels: BotChannelView[], hostId?: string | null): void
  clearUnreadLocal(botId: string): void
}

const loadingAvatars = new Set<string>()
const loadingHostCounts = new Map<string, number>()
let channelGraceTimer: ReturnType<typeof setTimeout> | null = null

function clearChannelGraceTimer(): void {
  if (channelGraceTimer !== null) {
    clearTimeout(channelGraceTimer)
    channelGraceTimer = null
  }
}

function scheduleChannelGraceExpiry(grace: BotChannelGraceMap, now: number): void {
  clearChannelGraceTimer()
  const earliest = nextBotChannelGraceExpiry(grace)
  if (earliest === null) return
  const delay = Math.max(0, earliest - now)
  channelGraceTimer = setTimeout(() => {
    channelGraceTimer = null
    const state = useBotsStore.getState()
    const currentNow = Date.now()
    const nextGrace = reconcileBotChannelGrace(state.channelGrace, state.channels, currentNow)
    scheduleChannelGraceExpiry(nextGrace, currentNow)
    if (nextGrace !== state.channelGrace) {
      useBotsStore.setState({ channelGrace: nextGrace })
    }
  }, delay)
}

function applyChannelsUpdate(
  set: (partial: (state: BotsStore) => Partial<BotsStore>) => void,
  deriveChannels: (state: BotsStore) => BotChannelView[],
  extra?: Partial<BotsStore>,
): void {
  const now = Date.now()
  let nextGrace: BotChannelGraceMap = {}
  set((state) => {
    const channels = deriveChannels(state)
    nextGrace = reconcileBotChannelGrace(state.channelGrace, channels, now)
    return {
      ...extra,
      channels,
      channelGrace: nextGrace,
    }
  })
  scheduleChannelGraceExpiry(nextGrace, now)
}

/** Whether this window connects to the host; the window's hosts store answers once it is up. */
let connectsTo: (hostId: string) => boolean = () => true

/** Tells the store which hosts this window connects to, to name where a request runs. */
export function followBotHosts(test: (hostId: string) => boolean): void {
  connectsTo = test
}

/**
 * A request as this window sees it: its home host names the computer it runs on by that host's own
 * terms, null being the home host itself, and this computer by its id.
 */
function seenFrom(home: string | null, request: BotRequest): BotRequest {
  if (home === null) return request
  const target = request.targetHostId
  if (target === null) return { ...request, targetHostId: home }
  return connectsTo(target) ? request : { ...request, targetHostId: null }
}

/** Points the work another host sent here at that host's Bot, once its requests are known. */
function relinkSentWork(hostId: string | null): void {
  if (hostId === null) return
  const sessions = useSessionsStore.getState()
  sessions.upsertMany(relinkBotWork(Object.values(sessions.byId)), { hydrated: true })
}

/** Ensures a `BotView` and its same-host Bot ID references carry `hostId`'s renderer scope. */
function scopeBotView(hostId: string | null, bot: BotView): BotView {
  const scopedId = botKey(hostId, bot.id)
  let nextCollab = bot.collab
  if (bot.collab && Array.isArray(bot.collab.exceptions)) {
    const mapped = bot.collab.exceptions.map((id) => botKey(hostId, id))
    if (mapped.some((id, i) => id !== bot.collab!.exceptions![i])) {
      nextCollab = { ...bot.collab, exceptions: mapped }
    }
  }
  let nextHandoffs = bot.handoffs
  if (Array.isArray(bot.handoffs)) {
    let changed = false
    const mapped = bot.handoffs.map((h) => {
      const fromBotId = typeof h.fromBotId === 'string' ? botKey(hostId, h.fromBotId) : h.fromBotId
      const toBotId = botKey(hostId, h.toBotId)
      if (fromBotId === h.fromBotId && toBotId === h.toBotId) return h
      changed = true
      return { ...h, fromBotId, toBotId }
    })
    if (changed) nextHandoffs = mapped
  }
  if (scopedId === bot.id && nextCollab === bot.collab && nextHandoffs === bot.handoffs) {
    return bot
  }
  return {
    ...bot,
    id: scopedId,
    ...(nextCollab !== undefined ? { collab: nextCollab } : {}),
    ...(nextHandoffs !== undefined ? { handoffs: nextHandoffs } : {}),
  }
}

/** Ensures a `BotRequest`'s `botId` and `handoffChain` carry `hostId`'s renderer scope. */
function scopeBotRequest(hostId: string | null, request: BotRequest): BotRequest {
  const scopedBotId = botKey(hostId, request.botId)
  let nextChain = request.handoffChain
  if (Array.isArray(request.handoffChain)) {
    const mapped = request.handoffChain.map((id) => botKey(hostId, id))
    if (mapped.some((id, i) => id !== request.handoffChain![i])) {
      nextChain = mapped
    }
  }
  if (scopedBotId === request.botId && nextChain === request.handoffChain) return request
  return {
    ...request,
    botId: scopedBotId,
    ...(nextChain !== undefined ? { handoffChain: nextChain } : {}),
  }
}

/** Ensures channel `defaultBotId` and connection `botId`s carry `hostId`'s renderer scope. */
function scopeBotChannels(
  hostId: string | null,
  channels: readonly BotChannelView[],
): BotChannelView[] {
  let changed = false
  const mapped = channels.map((channel) => {
    const defaultBotId = channel.config.defaultBotId
    const nextDefault =
      typeof defaultBotId === 'string' && defaultBotId.length > 0
        ? botKey(hostId, defaultBotId)
        : defaultBotId
    let connsChanged = false
    const nextConns = channel.connections?.map((conn) => {
      const nextBotId = botKey(hostId, conn.botId)
      if (nextBotId === conn.botId) return conn
      connsChanged = true
      return { ...conn, botId: nextBotId }
    })
    if (nextDefault === defaultBotId && !connsChanged) return channel
    changed = true
    return {
      ...channel,
      config:
        nextDefault === defaultBotId
          ? channel.config
          : { ...channel.config, defaultBotId: nextDefault },
      ...(nextConns !== undefined ? { connections: nextConns } : {}),
    }
  })
  return changed ? mapped : [...channels]
}

/** Whether `scopedBotId` is owned by `hostId` (local or learned/indexed on that remote host). */
function ownsBotOnHost(
  scopedBotId: string,
  hostId: string | null,
  homes: Readonly<Record<string, string | null>>,
): boolean {
  if (hostId === null) {
    return hostOfBotKey(scopedBotId) === null && botHost(scopedBotId) === null
  }
  return hasBotOnHost(scopedBotId, hostId) || homes[scopedBotId] === hostId
}

/** Resolves a Bot's home host from `homes` first so known local Bots never fall through. */
function botHomeHost(homes: Readonly<Record<string, string | null>>, botId: string): string | null {
  return botId in homes ? (homes[botId] ?? null) : botHost(botId)
}

/** Resolves a work request's home host from store state, falling back to `botRequestHost`. */
function requestHomeHost(
  state: Pick<BotsStore, 'requestsById' | 'homes'>,
  requestId: string,
): string | null {
  const existing = state.requestsById[requestId]
  if (existing) return botHomeHost(state.homes, existing.botId)
  return botRequestHost(requestId)
}

const FALLBACK_BOT_AVATAR: BotAvatar = { kind: 'preset', preset: 'fox', palette: 'fox' }

function isBotStatus(value: unknown): value is BotStatus {
  return value === 'needs_you' || value === 'running' || value === 'paused' || value === 'idle'
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function resolveAvatar(raw: unknown): BotAvatar {
  const normalized = normalizeBotAvatar(raw)
  if (normalized) return normalized
  if (typeof raw === 'object' && raw !== null) {
    const palette = (raw as Record<string, unknown>).palette
    if (isBotAvatarPalette(palette)) return { kind: 'preset', preset: 'fox', palette }
  }
  return FALLBACK_BOT_AVATAR
}

function resolveLegacyGrants(raw: BotView): BotGrant[] {
  const fallbackLevel: BotGrantLevel =
    raw.ownerPermissionMode === 'full-access'
      ? 'full'
      : isPermissionScope(raw.scope)
        ? grantLevelOfScope(raw.scope.level)
        : 'read'
  const hosts = effectiveAuthorizedHosts({
    authorizedHosts: Array.isArray(raw.authorizedHosts) ? raw.authorizedHosts : undefined,
    targetMode: raw.targetMode,
    targets: Array.isArray(raw.targets) ? raw.targets : undefined,
  })
  return grantsFromAuthorizedHosts(hosts, fallbackLevel)
}

export { resolveShownBotChatSession }

/** The session of the chat a Bot's page shows: the picked one while open, else the first open chat. */
export function shownBotChatSession(botId: string): string | null {
  const state = useBotsStore.getState()
  return resolveShownBotChatSession(state.byId[botId], state.chatShown)
}

/** Stable signature of Bot IDs whose project work sessions default to shown in the project sidebar. */
export function shownProjectBotIdsKey(
  byId: Readonly<Record<string, Pick<BotView, 'showWorkInProjects'>>>,
): string {
  let ids: string[] | null = null
  for (const id in byId) {
    if (!Object.hasOwn(byId, id)) continue
    if (byId[id]?.showWorkInProjects === true) {
      ids ??= []
      ids.push(id)
    }
  }
  if (!ids) return ''
  ids.sort()
  return ids.join('\0')
}

/** Parses `shownProjectBotIdsKey` back into a set, returning undefined when no Bot defaults to shown. */
export function parseShownProjectBotIds(key: string): ReadonlySet<string> | undefined {
  return key ? new Set(key.split('\0')) : undefined
}

/** Non-reactive helper for stores/callbacks: true only for `bot_private` Bot work sessions. */
export function isSummaryBotWorkReadOnly(
  summary: Pick<SessionSummary, 'origin' | 'bot'> | null | undefined,
  botsById: Readonly<Record<string, Pick<BotView, 'showWorkInProjects'>>> = useBotsStore.getState()
    .byId,
): boolean {
  if (!summary || summary.origin !== 'bot_work') return false
  const botId = summary.bot?.botId
  return isBotWorkReadOnly(summary, botId ? botsById[botId] : undefined)
}

/** Reactive effective visibility (`bot_private` | `project`) for a Bot work session, else null. */
export function useBotWorkVisibility(
  summary: Pick<SessionSummary, 'origin' | 'bot'> | null | undefined,
): BotWorkVisibility | null {
  const botId = summary?.origin === 'bot_work' ? (summary.bot?.botId ?? null) : null
  const showWorkInProjects = useBotsStore((s) =>
    botId ? s.byId[botId]?.showWorkInProjects : undefined,
  )
  if (!summary || summary.origin !== 'bot_work') return null
  return botWorkVisibility(
    summary,
    showWorkInProjects === undefined ? undefined : { showWorkInProjects },
  )
}

/** Reactive read-only check: `bot_private` Bot work sessions are watch-only; `project` ones are collaborative. */
export function useBotWorkReadOnly(
  summary: Pick<SessionSummary, 'origin' | 'bot'> | null | undefined,
): boolean {
  return useBotWorkVisibility(summary) === 'bot_private'
}

/** Reactive read-only check by sessionId for surface panes and terminal/browser controls. */
export function useSessionBotWorkReadOnly(sessionId: string | null | undefined): boolean {
  const summary = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  return useBotWorkReadOnly(summary)
}

export function normalizeBotView(raw: BotView): BotView {
  const avatarNormalized = normalizeBotAvatar(raw.avatar)
  const avatarChanged =
    avatarNormalized === null ||
    (raw.avatar?.kind === 'preset' &&
      avatarNormalized.kind === 'preset' &&
      avatarNormalized.preset !== raw.avatar.preset)
  const needsGrants = !Array.isArray(raw.grants)
  const needsLimits = !isBotLimits(raw.limits)
  const needsDescription = typeof raw.description !== 'string'
  const needsRole = typeof raw.roleMarkdown !== 'string'
  const needsName = typeof raw.name !== 'string'
  const needsHandle = typeof raw.handle !== 'string'
  const needsMain =
    raw.mainSessionId !== null &&
    (typeof raw.mainSessionId !== 'string' || raw.mainSessionId.length === 0)
  const needsHosts = !Array.isArray(raw.authorizedHosts)
  const needsTargets = !Array.isArray(raw.targets)
  const needsScope = !isPermissionScope(raw.scope)
  const needsStatus = !isBotStatus(raw.status)
  const needsCounts =
    typeof raw.paused !== 'boolean' ||
    typeof raw.unread !== 'boolean' ||
    !Number.isFinite(raw.activeCount) ||
    !Number.isFinite(raw.needsYouCount) ||
    !Number.isFinite(raw.pendingHostCount) ||
    !Number.isFinite(raw.todayCount) ||
    !Number.isFinite(raw.memoryCount) ||
    !Number.isFinite(raw.createdAt) ||
    !Number.isFinite(raw.updatedAt) ||
    (raw.lastActivityAt !== null && !Number.isFinite(raw.lastActivityAt))

  if (
    !avatarChanged &&
    !needsGrants &&
    !needsLimits &&
    !needsDescription &&
    !needsRole &&
    !needsName &&
    !needsHandle &&
    !needsMain &&
    !needsHosts &&
    !needsTargets &&
    !needsScope &&
    !needsStatus &&
    !needsCounts
  ) {
    return raw
  }

  const grants = needsGrants ? resolveLegacyGrants(raw) : raw.grants
  const paused = raw.paused === true
  return {
    ...raw,
    name: needsName ? '' : raw.name,
    handle: needsHandle ? 'bot' : raw.handle,
    description: needsDescription ? '' : raw.description,
    roleMarkdown: needsRole ? '' : raw.roleMarkdown,
    avatar: avatarChanged ? resolveAvatar(raw.avatar) : raw.avatar,
    grants,
    authorizedHosts: needsHosts ? authorizedHostsFromGrants(grants) : raw.authorizedHosts,
    targets: needsTargets ? [] : raw.targets,
    scope: needsScope ? { level: 'read', web: true } : raw.scope,
    limits: needsLimits ? normalizeBotLimits(raw.limits) : raw.limits,
    paused,
    unread: raw.unread === true,
    status: needsStatus ? (paused ? 'paused' : 'idle') : raw.status,
    mainSessionId: needsMain ? null : raw.mainSessionId,
    activeCount: finiteNumber(raw.activeCount, 0),
    needsYouCount: finiteNumber(raw.needsYouCount, 0),
    pendingHostCount: finiteNumber(raw.pendingHostCount, 0),
    todayCount: finiteNumber(raw.todayCount, 0),
    memoryCount: finiteNumber(raw.memoryCount, 0),
    createdAt: finiteNumber(raw.createdAt, 0),
    updatedAt: finiteNumber(raw.updatedAt, 0),
    lastActivityAt:
      typeof raw.lastActivityAt === 'number' && Number.isFinite(raw.lastActivityAt)
        ? raw.lastActivityAt
        : null,
  }
}

let targetsSeq = 0

export const useBotsStore = create<BotsStore>()((set, get) => ({
  byId: {},
  homes: {},
  requestsById: {},
  olderRequests: {},
  listSeq: {},
  syncedAt: {},
  loadedHosts: {},
  loadingHosts: {},
  memoryProposals: {},
  channels: [],
  remoteChannels: {},
  channelGrace: {},
  targets: [],
  targetsHome: null,
  avatars: {},
  pendingMain: {},
  pendingChat: {},
  emptyStart: {},
  chatShown: {},
  loaded: false,
  error: null,
  remoteErrors: {},

  async load(hostId = null) {
    const hostKey = hostId ?? ''
    const nextCount = (loadingHostCounts.get(hostKey) ?? 0) + 1
    loadingHostCounts.set(hostKey, nextCount)
    if (nextCount === 1) {
      set((state) =>
        hostKey in state.loadingHosts
          ? state
          : { loadingHosts: { ...state.loadingHosts, [hostKey]: true } },
      )
    }
    try {
      const list = await hostAt(hostId, 'bots.list', undefined)
      get().receiveBotList(list, hostId)
      // The list never waits for its groups: the remembered ones show until these come.
      void loadBotGroups(hostId)
      return { ok: true }
    } catch (error) {
      const message = errorMessage(error)
      if (hostId === null) {
        set({ error: message, loaded: true })
      } else {
        set((state) => ({
          remoteErrors: { ...state.remoteErrors, [hostId]: message },
        }))
      }
      return { ok: false, error: message }
    } finally {
      const remaining = (loadingHostCounts.get(hostKey) ?? 1) - 1
      if (remaining <= 0) {
        loadingHostCounts.delete(hostKey)
        set((state) => {
          if (!(hostKey in state.loadingHosts)) return state
          const loadingHosts = { ...state.loadingHosts }
          delete loadingHosts[hostKey]
          return { loadingHosts }
        })
      } else {
        loadingHostCounts.set(hostKey, remaining)
      }
    }
  },

  receiveBotList(list, hostId = null) {
    const rawBots = Array.isArray(list?.bots) ? list.bots : []
    const rawRequests = Array.isArray(list?.requests) ? list.requests : []
    const { byId: prevById, chatShown: prevShown } = get()
    const bots: BotView[] = []
    for (const raw of rawBots) {
      const embedded = hostOfBotKey(raw.id)
      if (embedded !== null && embedded !== hostId) continue
      const scoped = scopeBotView(hostId, raw)
      if (!learnBotHost(scoped.id, hostId)) continue
      const bot = normalizeBotView(scoped)
      bots.push(keepShownBotChat(prevById[bot.id], bot, prevShown[bot.id]))
    }
    const ids = new Set(bots.map((bot) => bot.id))
    const requests = rawRequests
      .filter((req) => {
        const embedded = hostOfBotKey(req.botId)
        return embedded === null || embedded === hostId
      })
      .map((req) => scopeBotRequest(hostId, req))
      .filter((req) => ids.has(req.botId))
      .map((req) => seenFrom(hostId, req))
    for (const req of requests) learnBotRequestHost(req.id, hostId)
    const droppedIds: string[] = []
    set((state) => {
      const byId: Record<string, BotView> = {}
      const homes: Record<string, string | null> = {}
      for (const [id, bot] of Object.entries(state.byId)) {
        if ((state.homes[id] ?? null) === hostId) {
          if (!ids.has(id)) droppedIds.push(id)
          continue
        }
        byId[id] = bot
        homes[id] = state.homes[id] ?? null
      }
      for (const bot of bots) {
        byId[bot.id] = bot
        homes[bot.id] = hostId
      }
      const requestsById: Record<string, BotRequest> = {}
      for (const [id, req] of Object.entries(state.requestsById)) {
        if ((state.homes[req.botId] ?? null) !== hostId) requestsById[id] = req
      }
      for (const req of requests) requestsById[req.id] = req
      const olderRequests: Record<string, BotPageCursor> = {}
      for (const [id, cursor] of Object.entries(state.olderRequests)) {
        if ((state.homes[id] ?? null) !== hostId) olderRequests[id] = cursor
      }
      for (const [id, cursor] of Object.entries(list?.olderRequests ?? {})) {
        if (ids.has(botKey(hostId, id))) olderRequests[botKey(hostId, id)] = cursor
      }
      let emptyStart = state.emptyStart
      let emptyStartChanged = false
      for (const id of droppedIds) {
        const dropped = dropBotEmptyStarts(emptyStart, id)
        if (dropped.changed) {
          emptyStart = dropped.emptyStart
          emptyStartChanged = true
        }
      }
      for (const bot of bots) {
        const pruned = pruneBotEmptyStarts(emptyStart, bot)
        if (pruned.changed) {
          emptyStart = pruned.emptyStart
          emptyStartChanged = true
        }
      }
      let chatShown = state.chatShown
      let chatShownChanged = false
      for (const id of droppedIds) {
        if (id in chatShown) {
          if (!chatShownChanged) {
            chatShown = { ...chatShown }
            chatShownChanged = true
          }
          delete chatShown[id]
        }
      }
      for (const bot of bots) {
        const prevShownId = chatShown[bot.id]
        if (prevShownId === undefined) continue
        const fallbackId = shownBotChatAfter(bot, prevShownId)
        if (fallbackId !== prevShownId) {
          if (!chatShownChanged) {
            chatShown = { ...chatShown }
            chatShownChanged = true
          }
          if (fallbackId !== undefined) chatShown[bot.id] = fallbackId
          else delete chatShown[bot.id]
        }
      }
      const hostKey = hostId ?? ''
      const syncedAt = { ...state.syncedAt, [hostKey]: Date.now() }
      const listSeq = { ...state.listSeq, [hostKey]: (state.listSeq[hostKey] ?? 0) + 1 }
      const loadedHosts =
        hostKey in state.loadedHosts
          ? state.loadedHosts
          : { ...state.loadedHosts, [hostKey]: true as const }
      if (hostId === null) {
        return {
          byId,
          homes,
          requestsById,
          olderRequests,
          listSeq,
          syncedAt,
          ...(loadedHosts !== state.loadedHosts ? { loadedHosts } : {}),
          ...(emptyStartChanged ? { emptyStart } : {}),
          ...(chatShownChanged ? { chatShown } : {}),
          loaded: true,
          error: null,
        }
      }
      const hasRemoteError = hostId in state.remoteErrors
      const remoteErrors = hasRemoteError ? { ...state.remoteErrors } : state.remoteErrors
      if (hasRemoteError) delete remoteErrors[hostId]
      return {
        byId,
        homes,
        requestsById,
        olderRequests,
        listSeq,
        syncedAt,
        ...(loadedHosts !== state.loadedHosts ? { loadedHosts } : {}),
        ...(hasRemoteError ? { remoteErrors } : {}),
        ...(emptyStartChanged ? { emptyStart } : {}),
        ...(chatShownChanged ? { chatShown } : {}),
      }
    })
    for (const id of droppedIds) {
      forgetBotHost(id, hostId)
      cleanupDeletedBotPromptStash(id, prevById[id])
    }
    for (const bot of bots) {
      const previous = prevById[bot.id]
      if (previous) reconcileBotPromptStash(previous, bot)
    }
    const nextChannels = scopeBotChannels(
      hostId,
      Array.isArray(list?.channels) ? list.channels : [],
    )
    if (hostId === null) applyChannelsUpdate(set, () => nextChannels)
    else set((state) => ({ remoteChannels: { ...state.remoteChannels, [hostId]: nextChannels } }))
    relinkSentWork(hostId)
  },

  async refreshTargets(home = null, options) {
    const seq = ++targetsSeq
    try {
      const res = await hostAt(
        home,
        'bots.listTargets',
        options?.force ? { force: true } : undefined,
      )
      // Lazy-load `./hosts` so importing `stores/bots` in Node unit tests does not pull in
      // `@renderer/lib/platform` (which reads `window.kettu.platform` at module load).
      const { resolveHostLabel } = await import('./hosts')
      const targets = res.targets.map((target) => ({
        ...target,
        name: resolveHostLabel(target.hostId, target.name, { homeHostId: home }),
      }))
      if (seq === targetsSeq) set({ targets, targetsHome: home })
      return targets
    } catch {
      return get().targets
    }
  },

  syncTargetNames(home, names) {
    set((state) => {
      if (state.targetsHome !== home || state.targets.length === 0) return state
      let changed = false
      const next = state.targets.map((target) => {
        const updated = names.get(target.hostId)?.trim()
        if (!updated || updated === target.name) return target
        changed = true
        return { ...target, name: updated }
      })
      return changed ? { targets: next } : state
    })
  },

  async checkFolder(hostId, path, home = null) {
    return hostAt(home, 'bots.checkFolder', { hostId, path })
  },

  async refreshChannels() {
    try {
      const channels = await host('bots.channelsList', undefined)
      applyChannelsUpdate(set, () => channels)
      return channels
    } catch {
      return get().channels
    }
  },

  async create(draft, hostId = null) {
    const bot = scopeBotView(hostId, await hostAt(hostId, 'bots.create', draft))
    get().receiveBot(bot, hostId)
    return bot
  },

  async update(botId, changes) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(home, await hostAt(home, 'bots.update', { botId, changes }))
    get().receiveBot(bot, home)
    return bot
  },

  async remove(botId) {
    const home = get().homes[botId] ?? botHost(botId)
    // The work sessions it opened in projects stay there as the user's own.
    await hostAt(home, 'bots.delete', { botId, keepSessions: true })
    get().receiveRemoved(botId, home)
  },

  async exportBot(botId) {
    const home = get().homes[botId] ?? botHost(botId)
    const { fileName, bytes } = await hostAt(home, 'bots.export', { botId })
    const saved = await window.kettu.dialogs.exportBot(fileName, bytes)
    return saved !== false
  },

  async dismissIdle(botIds) {
    if (botIds.length === 0) return
    const now = Date.now()
    const { homes } = get()
    const byHost = new Map<string | null, string[]>()
    for (const botId of botIds) {
      const home = homes[botId] ?? botHost(botId)
      const list = byHost.get(home)
      if (list) list.push(botId)
      else byHost.set(home, [botId])
    }
    set((state) => {
      const byId = { ...state.byId }
      for (const botId of botIds) {
        const existing = byId[botId]
        if (existing) byId[botId] = { ...existing, idleDismissedAt: now }
      }
      return { byId }
    })
    await Promise.all(
      [...byHost.entries()].map(([home, ids]) =>
        hostAt(home, 'bots.dismissIdle', { botIds: ids }).catch(() => undefined),
      ),
    )
  },

  async setPaused(botId, paused) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(home, await hostAt(home, 'bots.setPaused', { botId, paused }))
    get().receiveBot(bot, home)
    return bot
  },

  async resetMain(botId) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(home, await hostAt(home, 'bots.resetMain', { botId }))
    const mainChat = botChats(bot)[0]
    if (mainChat) get().clearEmptyStart(botEmptyStartKey(botId, mainChat.id))
    get().receiveBot(bot, home)
    return bot
  },

  showChat(botId, chatId) {
    set((state) =>
      state.chatShown[botId] === chatId
        ? state
        : { chatShown: { ...state.chatShown, [botId]: chatId } },
    )
  },

  setEmptyStart(chatKey, start) {
    set((state) => {
      const prev = state.emptyStart[chatKey]
      if (
        prev &&
        prev.agentId === start.agentId &&
        prev.model === start.model &&
        prev.effort === start.effort &&
        prev.mode === start.mode
      ) {
        return state
      }
      return { emptyStart: { ...state.emptyStart, [chatKey]: start } }
    })
  },

  clearEmptyStart(chatKey) {
    set((state) => {
      if (!(chatKey in state.emptyStart)) return state
      const emptyStart = { ...state.emptyStart }
      delete emptyStart[chatKey]
      return { emptyStart }
    })
  },

  async newChat(botId) {
    const home = get().homes[botId] ?? botHost(botId)
    const res = await hostAt(home, 'bots.newChat', { botId })
    const bot = scopeBotView(home, res.bot)
    get().receiveBot(bot, home)
    get().showChat(botId, res.chatId)
    return res.chatId
  },

  async sendChat(botId, chatId, text, options) {
    const bot = get().byId[botId]
    const home = get().homes[botId] ?? botHost(botId)
    const chat = bot ? botChats(bot).find((item) => item.id === chatId) : undefined
    if (bot && chat?.kind === 'main' && isBotDefaultChat(bot, chat)) {
      return get().sendMain(botId, text, {
        ...(options?.content ? { content: options.content } : {}),
        ...(options?.start ? { start: options.start } : {}),
        ...(options?.preparedId ? { preparedId: options.preparedId } : {}),
      })
    }
    const startingFirst = !chat?.sessionId
    if (startingFirst) {
      const content: UserContent[] =
        options?.content && options.content.length > 0
          ? options.content
          : text.trim()
            ? [{ type: 'text', text }]
            : []
      if (content.length > 0) {
        set((state) => ({
          pendingChat: { ...state.pendingChat, [chatId]: { content, startedAt: Date.now() } },
        }))
      }
    }
    try {
      const res = await hostAt(home, 'bots.sendChat', {
        botId,
        chatId,
        text,
        ...(options?.content ? { content: options.content } : {}),
        ...(options?.start ? { start: options.start } : {}),
        ...(options?.preparedId ? { preparedId: options.preparedId } : {}),
      })
      const scopedBot = scopeBotView(home, res.bot)
      get().receiveBot(scopedBot, home)
      return { ...res, bot: scopedBot }
    } finally {
      if (chatId in get().pendingChat) {
        set((state) => {
          const pendingChat = { ...state.pendingChat }
          delete pendingChat[chatId]
          return { pendingChat }
        })
      }
    }
  },

  async archiveChat(botId, chatId) {
    const prevBot = get().byId[botId]
    const prevChat = prevBot ? botChats(prevBot).find((item) => item.id === chatId) : undefined
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(home, await hostAt(home, 'bots.archiveChat', { botId, chatId }))
    get().receiveBot(bot, home)
    const nextChats = botChats(bot)
    if (prevChat && prevChat.sessionId === null && !nextChats.some((item) => item.id === chatId)) {
      const hasOpenEmptyMain = nextChats.some(
        (item) => !item.archived && item.kind === 'main' && item.sessionId === null,
      )
      if (prevChat.kind !== 'main' || !hasOpenEmptyMain) {
        const { removed } = removeStashedPromptsByScope(
          botEmptyPromptStashScopeKey(botId, prevChat),
        )
        if (removed.length > 0) releaseStashedAttachments(removed)
      }
    }
    if (get().chatShown[botId] === chatId) {
      const open = nextChats.filter((item) => !item.archived)
      get().showChat(botId, (open[0] ?? nextChats[0])!.id)
    }
    return bot
  },

  async restoreChat(botId, chatId) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(home, await hostAt(home, 'bots.restoreChat', { botId, chatId }))
    get().receiveBot(bot, home)
    get().showChat(botId, chatId)
    return bot
  },

  async deleteChat(botId, chatId) {
    const prevBot = get().byId[botId]
    const prevChat = prevBot ? botChats(prevBot).find((item) => item.id === chatId) : undefined
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(home, await hostAt(home, 'bots.deleteChat', { botId, chatId }))
    get().receiveBot(bot, home)
    const nextChats = botChats(bot)
    if (prevChat && !nextChats.some((item) => item.id === chatId)) {
      if (prevChat.sessionId !== null) {
        const stillReferenced =
          bot.mainSessionId === prevChat.sessionId ||
          nextChats.some((item) => item.sessionId === prevChat.sessionId)
        if (!stillReferenced) {
          const { removed } = removeStashedPromptsByScope(prevChat.sessionId)
          if (removed.length > 0) releaseStashedAttachments(removed)
        }
      } else {
        const hasOpenEmptyMain = nextChats.some(
          (item) => !item.archived && item.kind === 'main' && item.sessionId === null,
        )
        if (prevChat.kind !== 'main' || !hasOpenEmptyMain) {
          const { removed } = removeStashedPromptsByScope(
            botEmptyPromptStashScopeKey(botId, prevChat),
          )
          if (removed.length > 0) releaseStashedAttachments(removed)
        }
      }
    }
    if (get().chatShown[botId] === chatId) {
      const open = nextChats.filter((item) => !item.archived)
      get().showChat(botId, (open[0] ?? nextChats[0])!.id)
    }
    return bot
  },

  async renameChat(botId, chatId, title) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(home, await hostAt(home, 'bots.renameChat', { botId, chatId, title }))
    get().receiveBot(bot, home)
    return bot
  },

  async setDefaultChat(botId, chatId) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(home, await hostAt(home, 'bots.setDefaultChat', { botId, chatId }))
    get().receiveBot(bot, home)
    return bot
  },

  async setChatLevel(botId, chatId, level) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(
      home,
      await hostAt(home, 'bots.setChatLevel', { botId, chatId, level }),
    )
    get().receiveBot(bot, home)
    return bot
  },

  async sendMain(botId, text, options) {
    const existing = get().byId[botId]
    const home = get().homes[botId] ?? botHost(botId)
    const startingFirst = !existing?.mainSessionId
    if (startingFirst) {
      const content: UserContent[] =
        options?.content && options.content.length > 0
          ? options.content
          : text.trim()
            ? [{ type: 'text', text }]
            : []
      if (content.length > 0) {
        set((state) => ({
          pendingMain: {
            ...state.pendingMain,
            [botId]: { content, startedAt: Date.now() },
          },
        }))
      }
    }
    try {
      // The main chat's first message picks its agent through the chat call.
      const mainChat = options?.start && existing ? botChats(existing)[0] : undefined
      const res =
        mainChat && options?.start
          ? await hostAt(home, 'bots.sendChat', {
              botId,
              chatId: mainChat.id,
              text,
              ...(options.content ? { content: options.content } : {}),
              start: options.start,
              ...(options.preparedId ? { preparedId: options.preparedId } : {}),
            })
          : await hostAt(home, 'bots.sendMain', {
              botId,
              text,
              ...(options?.content ? { content: options.content } : {}),
              ...(options?.sourceSessionId ? { sourceSessionId: options.sourceSessionId } : {}),
              ...(options?.sourceHostId !== undefined
                ? { sourceHostId: options.sourceHostId }
                : {}),
              ...(options?.preparedId ? { preparedId: options.preparedId } : {}),
            })
      const scopedBot = scopeBotView(home, res.bot)
      get().receiveBot(scopedBot, home)
      return { ...res, bot: scopedBot }
    } finally {
      if (startingFirst && botId in get().pendingMain) {
        set((state) => {
          if (!(botId in state.pendingMain)) return state
          const pendingMain = { ...state.pendingMain }
          delete pendingMain[botId]
          return { pendingMain }
        })
      }
    }
  },

  async dispatch(params) {
    const home = botHomeHost(get().homes, params.botId)
    const req = scopeBotRequest(home, await hostAt(home, 'bots.dispatch', params))
    get().receiveRequest(req, home)
    return req
  },

  async retryPending(requestId) {
    const home = requestHomeHost(get(), requestId)
    const req = scopeBotRequest(home, await hostAt(home, 'bots.retryPending', { requestId }))
    get().receiveRequest(req, home)
    return req
  },

  async cancelRequest(requestId) {
    const home = requestHomeHost(get(), requestId)
    const req = scopeBotRequest(home, await hostAt(home, 'bots.cancelRequest', { requestId }))
    get().receiveRequest(req, home)
    return req
  },

  async moveToFront(requestId) {
    const home = requestHomeHost(get(), requestId)
    const req = scopeBotRequest(home, await hostAt(home, 'bots.moveToFront', { requestId }))
    get().receiveRequest(req, home)
    return req
  },

  async deliveryAction(requestId, action, expected) {
    const home = requestHomeHost(get(), requestId)
    const params = { requestId, action, ...(expected ? { expected } : {}) }
    const req = scopeBotRequest(home, await hostAt(home, 'bots.deliveryAction', params))
    get().receiveRequest(req, home)
    return req
  },

  async moveRequest(requestId, hostId) {
    const home = requestHomeHost(get(), requestId)
    const req = scopeBotRequest(home, await hostAt(home, 'bots.moveRequest', { requestId, hostId }))
    get().receiveRequest(req, home)
    return req
  },

  async moveHome(botId, hostId) {
    const home = get().homes[botId] ?? botHost(botId)
    await hostAt(home, 'bots.moveHome', { botId, hostId })
    await get().load(home)
  },

  async archiveDone(botId) {
    const home = get().homes[botId] ?? botHost(botId)
    const res = await hostAt(home, 'bots.archiveDone', { botId })
    await get().load(home)
    return res.archived
  },

  async archiveRequests(botId, requestIds) {
    if (requestIds.length === 0) return []
    const home = get().homes[botId] ?? botHost(botId)
    const res = await hostAt(home, 'bots.archiveRequests', { requestIds: [...requestIds] })
    const scoped = res.requests.map((req) => scopeBotRequest(home, req))
    if (scoped.length > 0) {
      set((state) => {
        const requestsById = { ...state.requestsById }
        for (const req of scoped) {
          if (!ownsBotOnHost(req.botId, home, state.homes)) continue
          const seen = seenFrom(home, req)
          requestsById[seen.id] = seen
        }
        return {
          requestsById,
          syncedAt: { ...state.syncedAt, [home ?? '']: Date.now() },
        }
      })
    }
    return scoped
  },

  async cleanupRequests(botId, requestIds) {
    if (requestIds.length === 0) return []
    const home = get().homes[botId] ?? botHost(botId)
    const res = await hostAt(home, 'bots.cleanupRequests', { requestIds: [...requestIds] })
    const scoped = res.requests.map((req) => scopeBotRequest(home, req))
    if (scoped.length > 0) {
      set((state) => {
        const requestsById = { ...state.requestsById }
        for (const req of scoped) {
          if (!ownsBotOnHost(req.botId, home, state.homes)) continue
          const seen = seenFrom(home, req)
          requestsById[seen.id] = seen
        }
        return {
          requestsById,
          syncedAt: { ...state.syncedAt, [home ?? '']: Date.now() },
        }
      })
    }
    return scoped
  },

  async unarchiveRequests(botId, requestIds) {
    if (requestIds.length === 0) return []
    const home = get().homes[botId] ?? botHost(botId)
    const res = await hostAt(home, 'bots.unarchiveRequests', { requestIds: [...requestIds] })
    const scoped = res.requests.map((req) => scopeBotRequest(home, req))
    if (scoped.length > 0) {
      set((state) => {
        const requestsById = { ...state.requestsById }
        for (const req of scoped) {
          if (!ownsBotOnHost(req.botId, home, state.homes)) continue
          const seen = seenFrom(home, req)
          requestsById[seen.id] = seen
        }
        return {
          requestsById,
          syncedAt: { ...state.syncedAt, [home ?? '']: Date.now() },
        }
      })
    }
    return scoped
  },

  async deleteRequests(botId, requestIds) {
    if (requestIds.length === 0) return { deletedRequestIds: [], deletedSessionIds: [] }
    const home = get().homes[botId] ?? botHost(botId)
    const res = await hostAt(home, 'bots.deleteRequests', { requestIds: [...requestIds] })
    if (res.deletedRequestIds.length > 0) {
      set((state) => {
        const requestsById = { ...state.requestsById }
        for (const id of res.deletedRequestIds) delete requestsById[id]
        return {
          requestsById,
          syncedAt: { ...state.syncedAt, [home ?? '']: Date.now() },
        }
      })
    }
    return res
  },

  async detachSession(sessionId) {
    const res = await host('bots.detachSession', { sessionId })
    await get().load()
    return res.ok
  },

  async copyAsMySession(sessionId, botId) {
    const homeHost = botId ? (get().homes[botId] ?? botHost(botId)) : null
    const res = await hostAt(homeHost, 'bots.copyAsMySession', { sessionId })
    const targetHost = homeHost === null ? res.hostId : res.hostId === null ? homeHost : res.hostId
    const copied =
      targetHost !== null
        ? (fromHost(
            targetHost,
            'sessions.copyBotWork',
            structuredClone(res.session),
          ) as SessionSummary)
        : res.session
    useSessionsStore.getState().upsert(copied)
    await get().load(homeHost)
    return copied
  },

  async configureChannel(channelKey, config) {
    const updated = await host('bots.channelConfigure', { channelKey, config })
    applyChannelsUpdate(set, (state) => {
      const exists = state.channels.some((c) => c.channelKey === updated.channelKey)
      return exists
        ? state.channels.map((c) => (c.channelKey === updated.channelKey ? updated : c))
        : [...state.channels, updated]
    })
    return updated
  },

  async bindChannel(botId, channelKey, binding) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(
      home,
      await hostAt(home, 'bots.channelBind', { botId, channelKey, binding }),
    )
    get().receiveBot(bot, home)
    return bot
  },

  async confirmGrant(botId, grant) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(home, await hostAt(home, 'bots.grantConfirm', { botId, grant }))
    get().receiveBot(bot, home)
    return bot
  },

  async answerChannelReply(botId, replyId, action, text) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(
      home,
      await hostAt(home, 'bots.channelReplyAnswer', {
        botId,
        replyId,
        action,
        ...(text !== undefined ? { text } : {}),
      }),
    )
    get().receiveBot(bot, home)
    return bot
  },

  async answerChannelGroup(botId, channelKey, chatId, join) {
    const home = get().homes[botId] ?? botHost(botId)
    await hostAt(home, 'bots.channelGroupAnswer', { botId, channelKey, chatId, join })
  },

  async removeChannelGroup(botId, channelKey, chatId) {
    const home = get().homes[botId] ?? botHost(botId)
    await hostAt(home, 'bots.channelGroupRemove', { botId, channelKey, chatId })
  },

  async testChannel(channelKey, botId) {
    if (!botId) return host('bots.channelTest', { channelKey })
    const home = get().homes[botId] ?? botHost(botId)
    return hostAt(home, 'bots.channelTest', { channelKey, botId })
  },

  async startPairing(channelKey, botId) {
    if (!botId) return host('bots.channelPairStart', { channelKey })
    const home = get().homes[botId] ?? botHost(botId)
    return hostAt(home, 'bots.channelPairStart', { channelKey, botId })
  },

  async connectChannel(botId, channelKey, credentials) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(
      home,
      await hostAt(home, 'bots.channelConnect', { botId, channelKey, credentials }),
    )
    get().receiveBot(bot, home)
    return bot
  },

  async disconnectChannel(botId, channelKey) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(
      home,
      await hostAt(home, 'bots.channelDisconnect', { botId, channelKey }),
    )
    get().receiveBot(bot, home)
    return bot
  },

  async unbindChannelOwner(botId, channelKey, ownerId) {
    const home = get().homes[botId] ?? botHost(botId)
    await hostAt(home, 'bots.channelOwnerUnbind', { botId, channelKey, ownerId })
  },

  async createWebhook(botId, webhook) {
    const home = get().homes[botId] ?? botHost(botId)
    const res = await hostAt(home, 'bots.webhookCreate', { botId, webhook })
    get().receiveBot(scopeBotView(home, res.bot), home)
    return { webhookId: res.webhookId, url: res.url, secret: res.secret }
  },

  async updateWebhook(botId, webhookId, changes) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(
      home,
      await hostAt(home, 'bots.webhookUpdate', { botId, webhookId, changes }),
    )
    get().receiveBot(bot, home)
    return bot
  },

  async rotateWebhook(botId, webhookId) {
    const home = get().homes[botId] ?? botHost(botId)
    const res = await hostAt(home, 'bots.webhookRotate', { botId, webhookId })
    get().receiveBot(scopeBotView(home, res.bot), home)
    return { url: res.url, secret: res.secret }
  },

  async removeWebhook(botId, webhookId) {
    const home = get().homes[botId] ?? botHost(botId)
    const bot = scopeBotView(home, await hostAt(home, 'bots.webhookRemove', { botId, webhookId }))
    get().receiveBot(bot, home)
    return bot
  },

  async uploadAvatar(botId, mimeType, dataBase64, crop) {
    const home = get().homes[botId] ?? botHost(botId)
    if (home !== null && !hasBotOnHost(botId, home)) learnBotHost(botId, home)
    const bot = scopeBotView(
      home,
      await hostAt(home, 'bots.uploadAvatar', { botId, mimeType, dataBase64, crop }),
    )
    get().receiveBot(bot, home)
    if (bot.avatar.kind === 'image') {
      const cacheKey = `${bot.id}:${bot.avatar.file}`
      const dataUrl = dataBase64.startsWith('data:')
        ? dataBase64
        : `data:${mimeType};base64,${dataBase64}`
      set((state) => ({ avatars: { ...state.avatars, [cacheKey]: dataUrl } }))
    }
    return bot
  },

  async applyPackAvatar(botId, packId, avatarId, palette, options) {
    const home = get().homes[botId] ?? botHost(botId)
    if (home !== null && !hasBotOnHost(botId, home)) learnBotHost(botId, home)
    const rawBot = await applyPackAvatarAcrossHosts(
      {
        botId,
        targetHostId: home,
        packId,
        avatarId,
        ...(palette ? { palette } : {}),
        ...(options?.sourceHostId !== undefined ? { sourceHostId: options.sourceHostId } : {}),
      },
      {
        applyOnHost: (targetHostId, params) => hostAt(targetHostId, 'bots.applyPackAvatar', params),
        readBundleFromHost: async (sourceHostId, targetPackId, targetAvatarId) => {
          const res = await hostAt(sourceHostId, 'avatarPacks.readAvatar', {
            packId: targetPackId,
            avatarId: targetAvatarId,
          })
          return res?.bundle ?? null
        },
        listPacksOnHost: async (sourceHostId) => {
          const store = useAvatarPacksStore.getState()
          const cached = store.packsByHost[avatarPackHostKey(sourceHostId)]
          return cached ?? (await store.refresh(sourceHostId))
        },
        readAssetDataUrlOnHost: async (sourceHostId, targetPackId, assetPath) => {
          const res = await hostAt(sourceHostId, 'avatarPacks.asset', {
            packId: targetPackId,
            path: assetPath,
          })
          return res?.dataUrl ?? null
        },
      },
    )
    const bot = scopeBotView(home, rawBot)
    // Clear stale cached avatar data URLs for this Bot before updating its record so freshly
    // copied state images and rig JSON load cleanly even when filenames match.
    const prefix = `${bot.id}:`
    set((state) => {
      const nextAvatars: Record<string, string> = {}
      for (const [k, v] of Object.entries(state.avatars)) {
        if (!k.startsWith(prefix)) nextAvatars[k] = v
      }
      return { avatars: nextAvatars }
    })
    get().receiveBot(bot, home)
    return bot
  },

  async ensureAvatarLoaded(botId, fileKey) {
    const cacheKey = `${botId}:${fileKey}`
    if (get().avatars[cacheKey] || loadingAvatars.has(cacheKey)) return
    loadingAvatars.add(cacheKey)
    try {
      const home = get().homes[botId] ?? botHost(botId)
      const res = await hostAt(home, 'bots.readAvatar', { botId, file: fileKey })
      if (res?.dataUrl) {
        set((state) => ({ avatars: { ...state.avatars, [cacheKey]: res.dataUrl } }))
      }
    } catch {
      // Ignore missing avatar file; BotAvatar falls back to monogram/initial.
    } finally {
      loadingAvatars.delete(cacheKey)
    }
  },

  async handoff(params) {
    const home = get().homes[params.botId] ?? botHost(params.botId)
    return hostAt(home, 'bots.handoff', params)
  },

  async listWorkspace(botId, path) {
    const home = get().homes[botId] ?? botHost(botId)
    return hostAt(home, 'bots.workspaceList', { botId, ...(path ? { path } : {}) })
  },

  async readWorkspaceFile(botId, path) {
    const home = get().homes[botId] ?? botHost(botId)
    return hostAt(home, 'bots.workspaceRead', { botId, path })
  },

  async cleanWorkspace(botId, path) {
    const home = get().homes[botId] ?? botHost(botId)
    return hostAt(home, 'bots.workspaceClean', { botId, ...(path ? { path } : {}) })
  },

  async revealWorkspace(botId, path) {
    const home = get().homes[botId] ?? botHost(botId)
    return hostAt(home, 'bots.workspaceReveal', { botId, ...(path ? { path } : {}) })
  },

  async listSpace(botId) {
    const home = get().homes[botId] ?? botHost(botId)
    return hostAt(home, 'bots.spaceList', { botId })
  },

  async addToSpace(botId, file) {
    const home = get().homes[botId] ?? botHost(botId)
    return hostAt(home, 'bots.spaceAdd', {
      botId,
      name: file.name,
      bytes: await file.arrayBuffer(),
    })
  },

  async loadMemoryProposals(botId) {
    const home = get().homes[botId] ?? botHost(botId)
    const proposals = await hostAt(home, 'bots.memoryProposals', { botId })
    set((state) => ({ memoryProposals: { ...state.memoryProposals, [botId]: proposals } }))
  },

  async answerMemoryProposal(botId, proposal, decision) {
    const home = get().homes[botId] ?? botHost(botId)
    try {
      await hostAt(home, 'bots.answerMemoryProposal', {
        botId,
        sessionId: proposal.sessionId,
        entryId: proposal.entryId,
        decision,
      })
    } finally {
      await get()
        .loadMemoryProposals(botId)
        .catch(() => {})
    }
  },

  receiveMemoryProposals(botId, proposals, hostId = botHost(botId)) {
    const embedded = hostOfBotKey(botId)
    if (embedded !== null && embedded !== hostId) return
    const scopedId = botKey(hostId, botId)
    if (!ownsBotOnHost(scopedId, hostId, get().homes)) return
    set((state) => ({ memoryProposals: { ...state.memoryProposals, [scopedId]: proposals } }))
  },

  receiveBot(rawBot, hostId = botHost(rawBot.id)) {
    const embedded = hostOfBotKey(rawBot.id)
    if (embedded !== null && embedded !== hostId) return
    const sent = normalizeBotView(scopeBotView(hostId, rawBot))
    if (!learnBotHost(sent.id, hostId)) return
    const previous = get().byId[sent.id]
    const bot = mergeBotChatPages(previous, sent)
    set((state) => {
      const existing = state.byId[bot.id]
      const sameBot = existing !== undefined && sameBotValue(existing, bot)
      const sameHome = state.homes[bot.id] === hostId
      const clearPending = bot.mainSessionId !== null && bot.id in state.pendingMain
      const pruned = pruneBotEmptyStarts(state.emptyStart, bot)
      const prevShownId = state.chatShown[bot.id]
      const nextShownId =
        prevShownId === undefined ? undefined : shownBotChatAfter(bot, prevShownId)
      const updateShown = nextShownId !== undefined && nextShownId !== prevShownId
      if (sameBot && sameHome && !clearPending && !pruned.changed && !updateShown) return state
      const pendingMain = clearPending ? { ...state.pendingMain } : state.pendingMain
      if (clearPending) delete pendingMain[bot.id]
      return {
        ...(sameBot ? {} : { byId: { ...state.byId, [bot.id]: bot } }),
        ...(sameHome ? {} : { homes: { ...state.homes, [bot.id]: hostId } }),
        ...(clearPending ? { pendingMain } : {}),
        ...(pruned.changed ? { emptyStart: pruned.emptyStart } : {}),
        ...(nextShownId !== undefined && nextShownId !== prevShownId
          ? { chatShown: { ...state.chatShown, [bot.id]: nextShownId } }
          : {}),
      }
    })
    if (previous) reconcileBotPromptStash(previous, bot)
  },

  receiveRemoved(botId, hostId = null) {
    const embedded = hostOfBotKey(botId)
    if (embedded !== null && embedded !== hostId) return
    const scopedId = botKey(hostId, botId)
    // A host removes only its own.
    if (!ownsBotOnHost(scopedId, hostId, get().homes)) return
    const removedBot = get().byId[scopedId]
    forgetBotHost(scopedId, hostId)
    set((state) => {
      const byId = { ...state.byId }
      delete byId[scopedId]
      const homes = { ...state.homes }
      delete homes[scopedId]
      const pendingMain = { ...state.pendingMain }
      delete pendingMain[scopedId]
      const memoryProposals =
        scopedId in state.memoryProposals ? { ...state.memoryProposals } : state.memoryProposals
      if (scopedId in state.memoryProposals) delete memoryProposals[scopedId]
      const dropped = dropBotEmptyStarts(state.emptyStart, scopedId)
      const hasShown = scopedId in state.chatShown
      const chatShown = hasShown ? { ...state.chatShown } : state.chatShown
      if (hasShown) delete chatShown[scopedId]
      const requestsById = Object.fromEntries(
        Object.entries(state.requestsById).filter(([, req]) => req.botId !== scopedId),
      )
      return {
        byId,
        homes,
        pendingMain,
        requestsById,
        ...(memoryProposals !== state.memoryProposals ? { memoryProposals } : {}),
        ...(dropped.changed ? { emptyStart: dropped.emptyStart } : {}),
        ...(hasShown ? { chatShown } : {}),
      }
    })
    cleanupDeletedBotPromptStash(scopedId, removedBot)
  },

  receiveRequest(rawRequest, hostId) {
    const embedded = hostOfBotKey(rawRequest.botId)
    const resolvedHost =
      hostId !== undefined
        ? hostId
        : embedded !== null
          ? embedded
          : rawRequest.id in get().requestsById
            ? requestHomeHost(get(), rawRequest.id)
            : (botRequestHost(rawRequest.id) ?? botHost(rawRequest.botId))
    if (embedded !== null && embedded !== resolvedHost) return
    const request = scopeBotRequest(resolvedHost, rawRequest)
    if (!ownsBotOnHost(request.botId, resolvedHost, get().homes)) return
    learnBotRequestHost(request.id, resolvedHost)
    const seen = seenFrom(resolvedHost, request)
    set((state) => ({
      requestsById: { ...state.requestsById, [seen.id]: seen },
      syncedAt: { ...state.syncedAt, [resolvedHost ?? '']: Date.now() },
    }))
    relinkSentWork(resolvedHost)
  },

  receiveOlderRequests(botId, requests, end) {
    const home = botHomeHost(get().homes, botId)
    const seen = requests.map((request) => seenFrom(home, scopeBotRequest(home, request)))
    for (const request of seen) learnBotRequestHost(request.id, home)
    set((state) => {
      if (!(botId in state.byId)) return state
      const requestsById = { ...state.requestsById }
      for (const request of seen) {
        const known = requestsById[request.id]
        if (!known || known.updatedAt <= request.updatedAt) requestsById[request.id] = request
      }
      const from = state.olderRequests[botId]
      if (!end || !from || compareBotCursors(from, end.from) !== 0) return { requestsById }
      const olderRequests = { ...state.olderRequests }
      if (end.before) olderRequests[botId] = end.before
      else delete olderRequests[botId]
      return { requestsById, olderRequests }
    })
    relinkSentWork(home)
  },

  receiveRequestsRemoved(botId, requestIds, hostId = botHost(botId)) {
    if (requestIds.length === 0) return
    const embedded = hostOfBotKey(botId)
    if (embedded !== null && embedded !== hostId) return
    const scopedId = botKey(hostId, botId)
    if (!ownsBotOnHost(scopedId, hostId, get().homes)) return
    set((state) => {
      let changed = false
      const requestsById = { ...state.requestsById }
      for (const id of requestIds) {
        if (id in requestsById && requestsById[id]?.botId === scopedId) {
          delete requestsById[id]
          changed = true
        }
      }
      if (!changed) return state
      return {
        requestsById,
        syncedAt: { ...state.syncedAt, [hostId ?? '']: Date.now() },
      }
    })
  },

  receiveChannels(channels, hostId = null) {
    const scoped = scopeBotChannels(hostId, channels)
    if (hostId === null) applyChannelsUpdate(set, () => scoped)
    else set((state) => ({ remoteChannels: { ...state.remoteChannels, [hostId]: scoped } }))
  },

  clearUnreadLocal(botId) {
    set((state) => {
      const existing = state.byId[botId]
      if (!existing || !existing.unread) return state
      return {
        byId: {
          ...state.byId,
          [botId]: { ...existing, unread: false },
        },
      }
    })
  },
}))

/** Returns Bots sorted by priority: needs_you > running > idle > paused, then recency. */
export function sortedBots(byId: Record<string, BotView>): BotView[] {
  return sortBotsByPriority(Object.values(byId))
}

/**
 * Finds a Bot by its lowercase handle. When synced Bots share a handle across hosts, prefers the
 * Bot on `preferredHostId` (when given), then this computer's Bot, before falling back to any match.
 */
export function botByHandle(
  byId: Record<string, BotView>,
  handle: string,
  options?: { homes?: Readonly<Record<string, string | null>>; preferredHostId?: string | null },
): BotView | null {
  const lower = handle.toLowerCase()
  const matches = Object.values(byId).filter((bot) => bot.handle === lower)
  if (matches.length <= 1) return matches[0] ?? null
  const homes = options?.homes
  if (homes && options?.preferredHostId !== undefined) {
    const preferred = matches.find((bot) => (homes[bot.id] ?? null) === options.preferredHostId)
    if (preferred) return preferred
  }
  if (homes) {
    const local = matches.find((bot) => (homes[bot.id] ?? null) === null)
    if (local) return local
  }
  return matches[0] ?? null
}

function sameBotValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!sameBotValue(a[i], b[i])) return false
    }
    return true
  }
  if (Array.isArray(b)) return false
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  let countA = 0
  for (const key in recA) {
    if (!Object.hasOwn(recA, key) || recA[key] === undefined) continue
    countA++
    if (!sameBotValue(recA[key], recB[key])) return false
  }
  let countB = 0
  for (const key in recB) {
    if (!Object.hasOwn(recB, key) || recB[key] === undefined) continue
    countB++
  }
  return countA === countB
}

const EMPTY_BOT_REQUESTS: BotRequest[] = []
const requestsByBotCache = new WeakMap<Record<string, BotRequest>, Map<string, BotRequest[]>>()

function groupedRequestsByBot(requestsById: Record<string, BotRequest>): Map<string, BotRequest[]> {
  let grouped = requestsByBotCache.get(requestsById)
  if (grouped) return grouped
  grouped = new Map<string, BotRequest[]>()
  for (const key in requestsById) {
    const req = requestsById[key]
    if (!req) continue
    let list = grouped.get(req.botId)
    if (!list) {
      list = []
      grouped.set(req.botId, list)
    }
    list.push(req)
  }
  for (const list of grouped.values()) {
    if (list.length > 1) list.sort((a, b) => b.createdAt - a.createdAt)
  }
  requestsByBotCache.set(requestsById, grouped)
  return grouped
}

/** Lists requests belonging to one Bot, newest first. */
export function requestsOfBot(
  requestsById: Record<string, BotRequest>,
  botId: string,
): BotRequest[] {
  return groupedRequestsByBot(requestsById).get(botId) ?? EMPTY_BOT_REQUESTS
}

/** Whether a given Bot accepts traffic from an installed plugin Bot channel. */
export function isBotBoundToChannel(bot: BotView, channel: BotChannelView): boolean {
  const binding = bot.channels?.[channel.channelKey]
  if (binding) return binding.enabled
  return channel.config.defaultBotId === bot.id
}

/**
 * Counts historical sessions owned by a Bot for the delete confirmation dialog:
 * all work sessions (local + remote requests) plus all non-empty main conversations
 * (both current and previously archived via resetMain).
 */
export function countBotHistoricalSessions(
  botId: string,
  sessionsById: Record<string, SessionSummary>,
  requestsById: Record<string, BotRequest>,
): number {
  const localWorkIds = new Set<string>()
  let mainCount = 0
  for (const s of Object.values(sessionsById)) {
    if (s.bot?.botId !== botId) continue
    if (s.origin === 'bot_work') localWorkIds.add(s.id)
    else if (s.origin === 'bot_main' && s.empty !== true) mainCount++
  }
  let extraRequestCount = 0
  for (const req of Object.values(requestsById)) {
    if (req.botId !== botId || !req.sessionId) continue
    if (req.targetHostId === null && localWorkIds.has(req.sessionId)) continue
    extraRequestCount++
  }
  return localWorkIds.size + extraRequestCount + mainCount
}

/** A connection to another host opened: its Bots are read again. */
export function botsHostOpened(hostId: string): void {
  void useBotsStore.getState().load(hostId)
}

/**
 * The connection to another host ended: its Bots stay as last read while this computer still knows
 * the host, and leave the list once it does not.
 */
export function botsHostClosed(hostId: string): void {
  if (connectsTo(hostId)) return
  useBotsStore.setState((state) => {
    const gone = new Set(Object.keys(state.homes).filter((id) => state.homes[id] === hostId))
    const hasChannels = hostId in state.remoteChannels
    const hasSynced = hostId in state.syncedAt
    const hasLoaded = hostId in state.loadedHosts
    const hasRemoteError = hostId in state.remoteErrors
    if (gone.size === 0 && !hasChannels && !hasSynced && !hasLoaded && !hasRemoteError) return state
    const byId = { ...state.byId }
    const homes = { ...state.homes }
    const pendingMain = { ...state.pendingMain }
    const memoryProposals = { ...state.memoryProposals }
    let emptyStart = state.emptyStart
    let emptyStartChanged = false
    for (const id of gone) {
      delete byId[id]
      delete homes[id]
      delete pendingMain[id]
      delete memoryProposals[id]
      const dropped = dropBotEmptyStarts(emptyStart, id)
      if (dropped.changed) {
        emptyStart = dropped.emptyStart
        emptyStartChanged = true
      }
    }
    const requestsById = Object.fromEntries(
      Object.entries(state.requestsById).filter(([, req]) => !gone.has(req.botId)),
    )
    const remoteChannels = hasChannels ? { ...state.remoteChannels } : state.remoteChannels
    if (hasChannels) delete remoteChannels[hostId]
    const syncedAt = hasSynced ? { ...state.syncedAt } : state.syncedAt
    if (hasSynced) delete syncedAt[hostId]
    const loadedHosts = hasLoaded ? { ...state.loadedHosts } : state.loadedHosts
    if (hasLoaded) delete loadedHosts[hostId]
    const remoteErrors = hasRemoteError ? { ...state.remoteErrors } : state.remoteErrors
    if (hasRemoteError) delete remoteErrors[hostId]
    return {
      byId,
      homes,
      pendingMain,
      memoryProposals,
      requestsById,
      ...(hasChannels ? { remoteChannels } : {}),
      ...(hasSynced ? { syncedAt } : {}),
      ...(hasLoaded ? { loadedHosts } : {}),
      ...(hasRemoteError ? { remoteErrors } : {}),
      ...(emptyStartChanged ? { emptyStart } : {}),
    }
  })
}

/** The Bots living on `hostId`, null being this computer. */
export function botsOn(
  byId: Record<string, BotView>,
  homes: Record<string, string | null>,
  hostId: string | null,
): BotView[] {
  return Object.values(byId).filter((bot) => (homes[bot.id] ?? null) === hostId)
}
