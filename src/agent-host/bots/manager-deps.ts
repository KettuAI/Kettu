// What the Bot manager is given, and the parameters of what it starts.

import type { WorktreeInspection } from '@shared/git'
import type { Stats } from 'node:fs'
import type {
  AgentOptions,
  AgentStatus,
  HostEvent,
  Project,
  SessionSummary,
} from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import type {
  Bot,
  BotGrantAsk,
  BotGrantLevel,
  BotRemoteAnswer,
  BotRemoteCall,
  BotRequestSource,
  BotRequestStatus,
  BotSessionRef,
  BotWorkPermissionAnswer,
  BotWorkSessionState,
  BotWorkVisibility,
} from '@shared/bots'
import type { BotToolFields, BotToolItem } from '@shared/bot-tools'
import type { ModeRank } from '@shared/permission-modes'
import type { ComputerApp, ComputerSetupStep } from '@shared/computer-use'
import type { MediaFile, MediaGrant } from '@shared/media'
import type { Platform } from '@shared/platform'
import type { RoutineReportPolicy } from '@shared/routines'
import type { AutoArchiveSummaryPayload } from '@shared/session-auto-archive'
import type { HostSettings } from '@shared/settings'
import type { ChannelRoutineResult } from '@shared/from-channel'
import type {
  BotDeliveryEntry,
  BotHandoffDispatchRef,
  BotNoticeEntry,
  BotReceiptJob,
  BotTargetAccessEntry,
  BotChannelReplyEntry,
  BotWorkRequestEntry,
  FromChannel,
  FromDevice,
  FromSession,
  SlashCommand,
  ThreadState,
  ToolEntry,
  UserContent,
} from '@shared/thread'
import type { RenderedTurn } from '../carried-context'
import type { Exec } from '../git/exec'
import type { WorkRaiseStep } from '../sessions/bot-levels'
import type { BotWorkActivitySnapshot } from '../sessions/thread-activity'
import type { BotWorkPermissionSnapshot } from '../sessions/deps'
import type { LeavingBotChats, MovedBotChats } from '../sessions/moved-bot-chats'
import type { ToolDelivery } from '../session-tools/types'
import type { LogFn } from '../storage'
import type {
  BotChannelCredentials,
  BotChannelPluginTransport,
  LegacyChannelSettings,
} from './channels/manager'
import type { TurnOrigin } from '../turn-origin'
import type { ChatTurn } from './channel-chats'
import type { BotWorkChange } from './delivery'
import type { ExternalAccounts } from '../external/accounts'
import type { BotRecordStore } from './records/calls'

/** Narrow interface over local SessionManager for clean unit testing. */
export interface BotSessionBridge {
  /**
   * Creates one of a Bot's chats in its own folder, on `bot`'s agent, model and effort, at
   * `level` (read-write + commands when absent).
   */
  createMainSession(params: {
    bot: Bot
    workspaceDir: string
    workspaceScoped: boolean
    /** Bot chat id (`BotChat.id`) so initial `<kettu-bot-context>` resolves before `chat.sessionId` binds. */
    chatId?: string
    title: string
    level?: BotGrantLevel
    /** 是否允许个人对话继承目标智能体的全局默认权限模式（`settings.startModes[agentId]`）。 */
    inheritAgentMode?: boolean
    /** 对话首条消息显式选定的原生权限模式。 */
    mode?: string | null
    /** Optional speed tier / fast mode override selected before the chat's first turn. */
    serviceTier?: string | null
    /** A group chat: someone else's text reaches it, so its memory writes wait for the owner. */
    outside?: true
    /** 是否允许该个人对话在首轮结束后按全局设置自动生成/同步短标题。 */
    autoTitle?: boolean
    /** Holds the newly opened chat until its caller finishes submitting the first prompt. */
    holdOpening?: true
    /** Port initiating the send, used to adopt a matching ready or in-flight Bot prepared session. */
    portId?: string
    /** Explicit prepared session id returned by `bots.prepareChat`. */
    preparedId?: string
  }): Promise<{ sessionId: string }>
  /** Pre-warms a Bot blank-chat session in the Bot's workspace before its first message. */
  prepareMainSession?(
    params: {
      bot: Bot
      workspaceDir: string
      workspaceScoped: boolean
      /** Bot chat id (`BotChat.id`) so pre-warmed chats freeze the right main/sibling context. */
      chatId?: string
      level?: BotGrantLevel
      inheritAgentMode?: boolean
      mode?: string | null
      serviceTier?: string | null
      outside?: true
      autoTitle?: boolean
      replace?: boolean
    },
    portId: string,
  ): Promise<SessionSummary>
  /** Discards an un-adopted prepared Bot chat session on a specific port. */
  discardPreparedBotSession?(botId: string, portId: string, preparedId?: string): Promise<void>
  /** Drops every un-adopted prepared session belonging to `botId` across all ports. */
  dropPreparedForBot?(botId: string): Promise<void>
  /** Lists agent slash commands and skills available in a Bot workspace before its first turn. */
  listCommands?(params: {
    agentId: AgentId
    projectPath: string
    model?: string | null
    bot: BotSessionRef
  }): Promise<SlashCommand[]>
  /** Acquires a ref-counted hold on a live Bot chat until its opening/next prompt submits. */
  holdOpening?(sessionId: string): boolean
  /** Releases a ref-counted hold acquired via `createMainSession({ holdOpening: true })` or `holdOpening`. */
  releaseOpeningHold?(sessionId: string): void
  /** Every local `bot_main` session of a Bot, archived ones included, for moving topics into chats. */
  botMainSessions?(botId: string): {
    id: string
    title: string
    archivedAt: number | null
    createdAt: number
    updatedAt: number
    nonEmpty: boolean
  }[]
  /** Whether a chat's session is open, archived or gone. */
  /** `unreadable`: not in the session list, but perhaps one of its entries that did not read. */
  chatSessionState?(
    sessionId: string,
    botId: string,
  ): 'active' | 'archived' | 'missing' | 'unreadable'
  /** Brings an archived chat session back as a chat, never as a user's own session. */
  restoreBotChat?(sessionId: string): Promise<void>
  /** Puts a chat session at another level: what it answers itself and the agent's mode. */
  setBotChatLevel?(sessionId: string, level: BotGrantLevel): Promise<void>
  /** Lowers a live group chat that goes further than its channel lets it now. */
  capBotChat?(sessionId: string): Promise<void>
  /**
   * Lowers a local work session before its work goes on; false when its agent cannot be. With
   * `raise`, takes one through a raise of its work instead: `start` before it changes, then `done`
   * with the new level, `covered` when its order needs none, or `undo` with the old one. Until then
   * it runs no message above its level.
   */
  lowerBotWork?(sessionId: string, level: BotGrantLevel, raise?: WorkRaiseStep): Promise<boolean>
  /** Whether a worktree could be made from the folder, so a dispatch gives work its own. */
  hasRepository?(projectPath: string): Promise<boolean>
  /** A session's title, null when it is gone. */
  sessionTitle?(sessionId: string): string | null
  /** 同步重命名本地会话标题。 */
  renameSession?(sessionId: string, title: string | null): void
  /** Gives an open session its agent, so that it takes in what its conversation gained. */
  attach?(sessionId: string): Promise<void>
  /** The session the agent knows by `id`; null when there is none. */
  sessionOfAgent?(agentId: AgentId, id: string): string | null
  /** Creates a local Bot work session (optionally in a git worktree). */
  createWorkSession(params: {
    projectPath: string
    agentId: AgentId
    model: string | null
    effort?: string | null
    prompt: string
    title: string
    /** Level the session runs at: the lower of its grant and its entry's ceiling. */
    level: BotGrantLevel
    mode?: string | null
    options?: Record<string, string | boolean>
    /** Optional explicit role reference to apply to the Bot work session. */
    role?: string | null
    worktree: boolean
    /** Asks to work on the project's current branch; the project's own setting decides. */
    currentBranch?: true
    /** Optional explicit sub-repository paths or names selected for a multi-repo worktree. */
    repositories?: string[]
    /** Optional explicit base branch/ref for the new worktree. */
    baseBranch?: string
    /** Set false for Bot-only extra folders so they are never added to the sidebar project list. */
    registerProject?: boolean
    bot: BotSessionRef
    /** Authoritative origin attribution for the work session's opening prompt. */
    from?: FromSession
  }): Promise<{
    sessionId: string
    branch: string | null
    worktree?: boolean
    currentBranch?: boolean
    baseBranch?: string | null
  }>
  /** Work was asked for in `sessionId`, whose desktop app its session opens pages in. */
  workAsked?(requestId: string, sessionId: string): void
  /** Notes that `sessionId`'s active turn handed reporting work out. */
  noteWorkDelegated?(sessionId: string): void
  /** A Bot's own skills and servers, or its switch, changed: its open sessions take the new set. */
  botToolsChanged?(): void
  /** Sends user or Kettu system content to a local session. */
  sendMessage(
    sessionId: string,
    content: UserContent[],
    options?: {
      kettu?: true
      from?: FromSession
      channel?: FromChannel
      language?: string
      portId?: string
      device?: FromDevice
    },
  ): Promise<void>
  /** Sends an inter-session prompt via the tool channel (supports steering/interrupting with `now`). */
  sendFromTool?(
    sessionId: string,
    text: string,
    from: FromSession | undefined,
    now: boolean,
  ): Promise<ToolDelivery>
  /** Reads the latest assistant reply text from a local session. */
  readLatestReply(sessionId: string): Promise<string | null>
  /** What started a chat session's latest turn and its reply, read before the next turn starts. */
  chatTurn?(sessionId: string): ChatTurn | null
  /** The thread of an open session as it stands; null for one that is closed. */
  openThread?(sessionId: string): ThreadState | null
  /** The agent of a session and its name, for what the session hands to a Bot. */
  sessionAgent?(sessionId: string): AgentId | null
  sessionAgentName?(sessionId: string): string | null
  /** Whether the agent gave nothing in a local session's latest ended turn. */
  endedEmpty?(sessionId: string): Promise<boolean>
  /**
   * The level a message from outside runs at in a session now; `own` in a turn of the owner's in a
   * chat other people write in, and null where nothing tells.
   */
  turnLevel?(sessionId: string): BotGrantLevel | 'own' | null
  /** Who set off the session's turn, or what a plugin does right now. */
  turnOrigin?(sessionId: string): TurnOrigin
  /** The role of whoever that turn answers, also where its thread no longer tells. */
  turnRole?(sessionId: string): string | undefined
  /** Adds a channel chat's reply line or waiting card to its thread. */
  addChannelReplyEntry?(
    sessionId: string,
    draft: Omit<BotChannelReplyEntry, 'id' | 'after' | 'kind'>,
  ): Promise<string | null>
  /** What Routines sent to the session's chat since the last message that came from it. */
  routineResults?(sessionId: string): Promise<ChannelRoutineResult[]>
  /** The Bot chat a session was opened for, known before the chat names the session. */
  botChatIdOf?(sessionId: string): string | null
  /** The folder a session works in; null once it is gone. */
  folderOf?(sessionId: string): string | null
  /** Settles a channel chat's reply card. */
  updateChannelReplyEntry?(
    sessionId: string,
    entryId: string,
    changes: Partial<
      Pick<BotChannelReplyEntry, 'state' | 'body' | 'files' | 'by' | 'at' | 'edited' | 'error'>
    >,
  ): Promise<void>
  /** Archives a local session. */
  archiveSession(
    sessionId: string,
    options?: { summary?: AutoArchiveSummaryPayload },
  ): Promise<void>
  /** Resolves open auto-generated `report`/`failed` inbox cards owned by local `bot_work` sessions. */
  resolveWorkAutoInbox?(
    sessionIds: readonly string[],
    options?: { label: string; outcome: string },
  ): void
  /** Permanently deletes a local session (only when deleting a Bot without keeping sessions). */
  deleteSession(sessionId: string): Promise<void>
  /** Cancels a currently running turn on a local session if supported. */
  cancelSession?(sessionId: string): Promise<void>
  /** Cancels any planned plan-limit continuation on a local session. */
  cancelContinue?(sessionId: string): Promise<void> | void
  /** Stops a local session's turn with the sessions it started and its subagents. */
  stopSession?(sessionId: string): Promise<void>
  /**
   * Delivers a report that wakes a local session, within the sessions' report limits.
   * Returns false when the report was dropped (e.g. session archived or at its report limit).
   */
  deliverReport?(sessionId: string, text: string, from: FromSession): Promise<boolean | void>
  /** Shows a report in a session's thread without waking its agent, as when reports are paused. */
  showReport?(sessionId: string, text: string, from: FromSession): Promise<void>
  /**
   * Removes already-queued completion reports from `stoppedSessionIds` (scoped to `hostId`, or
   * local reports when null) waiting in `sessionId`'s inter-session channel or composer queue.
   */
  dropPendingReports?(
    sessionId: string,
    stoppedSessionIds: readonly string[],
    hostId?: string | null,
  ): number
  /** Marks a Bot main session so its next turn injects refreshed Bot context without altering thread display. */
  markBotContextDirty?(sessionId: string): void
  /** How far a session goes without asking, for the ceiling of work it hands to a Bot. */
  starterRank?(sessionId: string): ModeRank | null
  /**
   * Effective handoff caller permission level for verified top-level native/unranked user
   * sessions whose `starterRank()` intentionally returns `null` (for example native Pi with
   * `agents.pi.permissionModes !== true`). Returns `null` for all other sessions (fail-closed).
   */
  nativeCallerLevel?(sessionId: string): BotGrantLevel | null
  /** How far the user lets a plugin's sessions with the agent go, for a job it hands to a Bot. */
  pluginCeiling?(pluginId: string, agentId: AgentId): Promise<ModeRank>
  /** Bot ownership metadata for a local session, if it belongs to a Bot. */
  botRefOf?(sessionId: string): BotSessionRef | null
  /** Applies updated Bot `model` / `effort` settings to an already-live idle main session. */
  syncBotModelOptions?(
    sessionId: string,
    changes: { model?: string | null; effort?: string | null },
  ): Promise<void>
  /** Appends a visible notice entry into a local session thread without starting its agent. */
  addNotice?(
    sessionId: string,
    notice: {
      severity: 'info' | 'warning' | 'error'
      title: string
      description?: string
      cause?: 'reports_paused'
    },
  ): void | Promise<void>
  /** Adds Kettu's line for something the user did to the Bot, such as pausing it, to a chat. */
  addBotEvent?(
    sessionId: string,
    event: { botId: string; botName: string; event: 'paused' | 'resumed'; at: number },
  ): void | Promise<void>
  /** Re-evaluates idle-release timers for a local session after Bot work state changes. */
  refreshRelease?(sessionId: string): void
  /** Permanently deletes all local work and main sessions owned by a Bot; returns deleted IDs. */
  deleteBotSessions?(botId: string): Promise<string[]>
  /** Permanently deletes a single local `bot_work` session without affecting user sessions. */
  deleteBotWorkSession?(sessionId: string): Promise<void>
  /** Whether a local work session or its child work is still running. */
  isWorkSessionActive?(sessionId: string): boolean
  /** Whether a local work session or any descendant currently has running background/scheduled work or waiting cards. */
  hasRunningWork?(sessionId: string): boolean
  /** Why a session still needs the files of the Bot's space, which is at `folders`; null for none. */
  spaceHold?(botId: string, folders: readonly string[]): string | null
  /**
   * Lets go of a deleted Bot's local sessions: removes its chats and its work in `spaceDir`, and
   * turns its work sessions in projects into the user's own; returns the removed ids.
   */
  releaseBotSessions?(botId: string, spaceDir: string): Promise<string[]>
  /** A Bot's non-empty chats, oldest first, as turns, for an export. */
  botChatTurns?(
    botId: string,
  ): Promise<{ title: string; createdAt: number; turns: RenderedTurn[] }[]>
  /** 当本机 Bot 重命名或修改 handle 时，同步更新关联会话中的 `botName` / `botHandle` 快照。 */
  syncBotIdentity?(botId: string, identity: { botName: string; botHandle: string }): void
  /**
   * Keeps local `bot_main` sessions archived and read-only and updates local `bot_work` sessions'
   * `homeHostId` after a Bot moves to another home computer. Returns the chats without a message,
   * which are removed.
   */
  rebindBotSessionsHome?(
    botId: string,
    hostId: string,
    leaving: LeavingBotChats,
  ): Promise<string[] | void>
  /** The chats and work kept here for Bots that moved away, given back when one returns. */
  movedChats?(): Pick<MovedBotChats, 'list' | 'giveBack' | 'workAway' | 'takeWorkBack'>
  /** Detaches a single Bot work session and promotes it into a regular user project session. */
  detachSession?(sessionId: string): Promise<boolean> | boolean
  /** Whether the session came through a channel, itself or through the sessions that started it. */
  cameThroughChannel?(sessionId: string): boolean
  /** Stops a local Bot work session if active and creates a separate user-owned copy in the same project. */
  copyBotWorkSession?(sessionId: string): Promise<SessionSummary>
  /** Inserts an escalated work-session request card into a Bot's main chat thread. */
  addBotWorkRequestEntry?(
    mainSessionId: string,
    entry: Omit<BotWorkRequestEntry, 'id' | 'after'>,
  ): Promise<string | null>
  /** Settles an escalated work-session request card in a Bot's main chat thread. */
  settleBotWorkRequestEntry?(
    mainSessionId: string,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): boolean
  /** Mirrors a pending local `bot_work` Computer Use app approval card into the Bot's main chat. */
  mirrorComputerAppToBotMain?(
    mainSessionId: string,
    requestId: number,
    app: ComputerApp,
    workSessionId: string,
    workSessionTitle: string,
  ): Promise<string | null>
  /** Mirrors a pending local `bot_work` Computer Use setup card into the Bot's main chat. */
  mirrorComputerSetupToBotMain?(
    mainSessionId: string,
    requestId: number,
    steps: ComputerSetupStep[],
    workSessionId: string,
    workSessionTitle: string,
  ): Promise<string | null>
  /** Answers a pending permission request on a local Bot work session. */
  respondWorkPermission?(
    workSessionId: string,
    requestId: string,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']>>
  /** Lists currently pending permission snapshots on a local Bot work session. */
  pendingWorkPermissions?(workSessionId: string): BotWorkPermissionSnapshot[]
  /** Counts work sessions currently owned by the given Bot. */
  countBotWorkSessions(botId: string): number
  /** Counts non-empty main conversations (current and archived) owned by the given Bot. */
  countBotMainSessions?(botId: string): number
  /** Returns whether a local Bot main session already holds conversation content. */
  isBotMainNonEmpty?(sessionId: string): boolean
  /**
   * Returns whether `sessionId` currently exists as an active (non-archived) `bot_main`
   * session owned by `botId`.
   */
  hasActiveMainSession?(sessionId: string, botId: string): boolean
  /** Returns whether a local session currently has an active turn. */
  isSessionRunning(sessionId: string): boolean
  /** Whether the user marked a local session unread and has not opened it since. */
  isMarkedUnread?(sessionId: string): boolean
  /** Inspects live turn activity for a local `bot_work` session for stall/inactivity guardrails. */
  workActivity?(sessionId: string): BotWorkActivitySnapshot | null
  /** 返回本地会话当前阻止释放或工作树自动清理的持有原因（如 background/scheduled）；无持有时返回 null。 */
  sessionHoldReason?(sessionId: string): string | null
  /** A local work session's state as the Bot sees it; null when it is gone. */
  workState?(sessionId: string): BotWorkSessionState | null
  /**
   * What became of a shared app's message in a local session: `cut` while the app's end left it
   * unfinished there, `taken` when the session is past it, null when it never got there.
   */
  messageState?(sessionId: string, id: string): 'cut' | 'taken' | null
  /** Whether the agent of a local session answered before the app last ended with it at work. */
  gotFurther?(sessionId: string): boolean
  /** Resolves once the messages the local sessions took are saved. */
  messagesKept?(): Promise<void>
  /** Returns whether a local session is currently awaiting user approval on a card. */
  isSessionWaiting?(sessionId: string): boolean
  /** Returns whether a local Bot chat is waiting on its own cards (excluding escalated work requests). */
  isChatDirectlyWaiting?(sessionId: string): boolean
  /** Returns whether any client port currently shows this local session in front. */
  isSessionInFront?(sessionId: string): boolean
  /** Notifies SessionManager when the set of client ports showing a Bot main session changes. */
  shownChanged?(sessionId: string): void
  /** Marks a local session as read (clears unread attention). */
  markRead?(sessionId: string): void
  /** The user opened this chat, which ends their own unread mark on it. */
  opened?(sessionId: string): void
  /** The user wrote in this chat, which ends their own unread mark on it. */
  messaged?(sessionId: string): void
  /**
   * Counts all listed active sessions on this local Home Host (excluding prepared, routine,
   * and task sessions) whose status is starting, running, or awaiting_permission.
   */
  countWorkingSessions?(): number
  /** Puts a job a chat handed out on that chat's receipt card. */
  upsertReceiptJob(sessionId: string, botId: string, job: BotReceiptJob): void
  /**
   * Updates a request's notice or delivery card in a chat, reviving a closed chat; adds one that is
   * not there yet when `adds`.
   */
  upsertRequestCard?(
    sessionId: string,
    draft: Omit<BotNoticeEntry, 'id' | 'after'> | Omit<BotDeliveryEntry, 'id' | 'after'>,
    adds: boolean,
  ): Promise<void>
  /** The grant cards still waiting in a Bot's live sessions. */
  pendingTargetAsks?(botId: string): BotGrantAsk[]
  /** The change a local work session made in its worktree; null without a worktree. */
  botWorkChange?(sessionId: string): Promise<BotWorkChange | null>
  /**
   * Whether a local session owns an active worktree ('active'), previously owned a removed one
   * ('removed'), ran without a worktree ('none'), or does not exist.
   */
  worktreeState?(sessionId: string): 'active' | 'removed' | 'none' | null
  /** Read-only check for whether a local work session's worktree is cleanly merged. */
  isBotWorktreeMerged?(sessionId: string): Promise<boolean>
  /** Non-destructively marks a local worktree gone when already deleted externally and settled. */
  recheckExternallyRemovedBotWorktree?(
    sessionId: string,
    options?: { workEndedAt?: number; beforeInspect?: () => Promise<void> },
  ): Promise<'gone' | 'kept'>
  /** Removes a local work session's worktree once merged, or when the user discarded it. */
  removeBotWorktree?(
    sessionId: string,
    why: 'merged' | 'discarded',
    options?: {
      stillWanted?: () => boolean
      workEndedAt?: number
      explain?: boolean
      /** Called when the worktree could not be looked at, which says nothing of what it holds. */
      onUnread?: () => void
      expected?: WorktreeInspection
    },
  ): Promise<'removed' | 'merged_kept' | 'kept' | 'gone'>
  /** Appends an @Bot handoff row inside a regular session or Bot main chat. */
  addHandoffEntry(
    sessionId: string,
    params: {
      botId: string
      botName: string
      botHandle: string
      botSessionId: string | null
      prompt: string
      title?: string
      fromBot?: true
    },
  ): string | null
  /** Updates an @Bot handoff row inside a regular session once progress or final outcome changes. */
  updateHandoffEntry(
    sessionId: string,
    entryId: string,
    changes: {
      status: 'sent' | 'completed' | 'failed'
      summary: string | null
      endedAt?: number
      dispatches?: BotHandoffDispatchRef[]
    },
  ): void | Promise<void>
}

/** Where webhook entries' secrets are kept, their addresses, and how their results are posted. */
export interface BotWebhookDeps {
  /** An entry's secret from the key store; null without one. */
  secret(entryId: string): string | null
  /** Keeps or, with null, clears an entry's secret; settles once the key store holds it. */
  setSecret(entryId: string, secret: string | null): Promise<void>
  /** What an entry's address starts with; null when neither official account nor capable own relay is active. */
  baseUrl(): string | null
  /** Which relay carries webhooks (`official` or `own-relay`), or null when unavailable. */
  source?(): 'official' | 'own-relay' | null
  /** Optional reason webhooks are unavailable (e.g. own relay lacks `webhooks` support). */
  unavailable?(): 'own_relay_upgrade_required' | null
  /** The set of entries changed, so the connector registers it again. */
  changed(): void
  /** Posts a result to a callback address. */
  fetch: typeof fetch
  /** Waits before further tries of a callback; tests shorten them. */
  retryMs?: readonly number[]
}

export interface BotManagerDeps {
  /** The accounts external Bots stand for; without them there are no such Bots. */
  external?: ExternalAccounts
  /** Whether no work may start now, as while a project's folder is changed; it then queues. */
  runsHeld?(): boolean
  userDataPath: string
  /** The Bots' database in the thread worker; one in this process when absent. */
  records?: BotRecordStore
  platform: Platform
  /** Runs git, to check the repositories in a Bot's temporary folder; they all stay without it. */
  git?: Exec
  /** Optional home directory override for extra-folder safety checks (defaults to os.homedir()). */
  homeDir?: string
  /** Optional stable host id for cross-host handoff attribution. */
  hostId?(): string
  hostName(): string
  locale?(): string
  settings(): HostSettings
  projects(): readonly Project[]
  /** Optional scanned project list (ensures local multi-repo discovery before list_targets/dispatch). */
  projectsScanned?(): Promise<readonly Project[]>
  /** Registers an existing local directory as a sidebar project after explicit user confirmation. */
  addProject?(folderPath: string): Promise<Project>
  /** Unregisters a local sidebar project by primary path without deleting files or session history. */
  removeProject?(projectPath: string): Promise<boolean>
  agents(): readonly AgentStatus[]
  agentOptions?(agentId: AgentId): AgentOptions | null
  /** 触发无人值守配额保护前按需刷新本地 Agent 最新套餐额度，避免官方提前重置后仍被旧缓存误拦。 */
  refreshAgentLimits?(agentId: AgentId): Promise<void>
  /** True when the agent's official/native source is disabled so plan quota checks do not block it. */
  isOfficialDisabled?(agentId: AgentId): boolean
  /** True when `agentId` currently binds the given third-party model provider id. */
  hasProviderBinding?(agentId: AgentId, providerId: string): boolean
  sessions: BotSessionBridge
  /** What some Bot's sessions may use over SSH may have changed. */
  sshAccessChanged?(): void
  channelPlugins?: BotChannelPluginTransport
  /** Each Bot channel connection's credentials in the home computer's key store. */
  channelCredentials?: BotChannelCredentials
  /** What older channel plugin versions kept in their own settings, to hand to one Bot. */
  legacyChannelSettings?: LegacyChannelSettings
  remote?(call: BotRemoteCall): Promise<BotRemoteAnswer>
  /** Notifies the host process when local Bots start or stop needing remote host/session events. */
  onRemoteEventsNeeded?(needed: boolean): void
  memoryCount?(botId: string): Promise<number>
  memoryIndex?(botId: string, sessionId?: string): Promise<string>
  /** Whether global/project memory is enabled (omitted defaults to true). */
  globalMemoryEnabled?(): boolean
  /** Fetches a project's remote, so a change merged there is seen as merged here. */
  fetchProject?(projectPath: string): Promise<void>
  /** Opens a folder or reveals a file in the file manager; absent without a GUI, as in the daemon. */
  revealPath?(targetPath: string, isDirectory: boolean): Promise<boolean>
  /** A grant on the media scheme for a workspace file, or null when it is no media or document. */
  media?(real: string, info: Stats): Promise<MediaGrant | null>
  /** The same workspace file described as media or a document for a paired device, granting nothing. */
  describeMedia?(real: string, info: Stats): Promise<Omit<MediaFile, 'path'> | null>
  emit(event: HostEvent): void
  log: LogFn
  now?(): number
  /** Configurable debounce window for tests (default 1500ms). */
  reportDebounceMs?: number
  /** Length of a minute for the work time limit; tests shorten it. */
  minuteMs?: number
  /** Quiet window (ms) after a final reply or report_delivery before sending a non-destructive stall notice; <= 0 disables notices. */
  workStallNoticeMs?: number
  /** How long work waits for an offline computer before it expires; tests shorten it. */
  waitHostMs?: number
  /** Interval (ms) between background reconciliations of `waiting_host` requests; tests shorten it. */
  waitingHostReconcileMs?: number
  /** How long work waits in line before it expires; tests shorten it. */
  queueExpireMs?: number
  /** How long work waits for the user's answer before it gives its slot up; tests shorten it. */
  approvalReleaseMs?: number
  /** How long a card of work that gave its slot up stays open; tests shorten it. */
  approvalExpireMs?: number
  /** Maximum wait for remote target discovery while building a Bot main-session preamble; tests shorten it. */
  preambleRemoteTimeoutMs?: number
  /** 启动恢复阶段本机自动续跑中断 bot_work 的最大并发数（默认 2，可供测试按需注入）。 */
  startupAutoResumeConcurrency?: number
  /** The folder of a Bot's own memory layer, which moves with it. */
  memoryDir?(botId: string): string
  /** Turns off the Routines that name a deleted or moved Bot; they stay until the user picks another. */
  disableRoutines?(botId: string): Promise<void>
  /** A Bot was given these: those switched off come on, for the Bots that have them alone. */
  toolsGiven?(items: readonly BotToolItem[]): Promise<void>
  /** A Bot let go of these: those nobody else has leave the computer. */
  releaseTools?(items: readonly BotToolItem[], others: readonly BotToolFields[]): Promise<void>
  /** Resolves a Routine's current completion report policy, or null when it does not exist. */
  routineReportPolicy?(routineId: string): RoutineReportPolicy | null
  /** Notifies RoutinesManager when a routine's child work settled without waking a summary turn. */
  onRoutineChildWorkSettled?(sessionId: string): void
  /** Shows a system notification about a Bot's work, opening its main conversation. */
  notify?(params: { botId: string; mainSessionId: string; title: string; body: string }): void
  /** Whether this Bot's Inbox sender is muted (suppresses unread dot). */
  isBotMuted?(botId: string): boolean
  webhooks?: BotWebhookDeps
}

export interface DispatchParams {
  botId: string
  targetHostId: string | null
  projectPath: string
  title: string
  prompt: string
  agentId?: AgentId
  model?: string | null
  effort?: string | null
  mode?: string
  serviceTier?: string
  /** Optional explicit role reference to apply to the dispatched Bot work session. */
  role?: string | null
  /** A lower level than the grant and entry allow, asked for by the caller. */
  level?: BotGrantLevel
  /** Level the user allowed for this one target from a "Just this once" card. */
  once?: BotGrantLevel
  worktree?: boolean
  /** The Bot asked for no worktree; followed only where the project lets Bots do that. */
  currentBranch?: true
  /** Optional explicit sub-repository paths or names selected for a multi-repo worktree. */
  repositories?: string[]
  /** Optional explicit base branch/ref for the new worktree. */
  baseBranch?: string
  /** Placement/visibility override for this work session (`bot_private` or `project`). */
  visibility?: BotWorkVisibility
  dedupKey?: string | null
  source?: BotRequestSource
  /** Runs in the Bot's own folder on its home computer instead of a granted target. */
  workspace?: true
  /**
   * The Bot work session in the Bot's own folder this work comes from: it runs no wider than that
   * session and its outcome goes back to it instead of the main chat.
   */
  parentSessionId?: string
  /** An earlier request of this Bot that this work redoes; its task's latest attempt becomes superseded. */
  retryOf?: string
  /** Earlier work of this Bot that must be done before this work starts. */
  after?: string
  /** Wake the chat only when the work fails, expires or needs an answer. */
  report?: false
}

export interface BotHandoffParams {
  botId: string
  sessionId: string
  text: string
  content?: UserContent[]
  contextSummary?: string
  title?: string
  /** Optional permission mode to narrow the handed-off session (never widens beyond caller/target ceilings). */
  mode?: string
  /** The user's own @handle, which goes to the main chat; an agent's hand-off is a job of its own. */
  byUser?: boolean
  /** The owner said yes to the card of an agent's hand-off. */
  allowedByOwner?: true
  /** The owner said yes for good to this Bot's jobs for an external Bot. */
  allowedAlways?: true
}

export interface BotHandoffStarted {
  /** The session the job runs in, or null while it waits in the Bot's queue. */
  botSessionId: string | null
  entryId: string
  handoffId?: string
  requestId?: string
  status?: BotRequestStatus
}

/** 显式返工重新武装任务后的幂等回滚句柄。 */
export interface BotReworkRearmHandle {
  /** 当后续返工消息投递失败时调用，若任务未被其他合法路径推进则完整恢复原状态。 */
  rollback(): Promise<void>
}

/** Payload constructed by BotManager to open a Just-In-Time target authorization card. */
export type BotTargetAccessCardDraft = Pick<
  BotTargetAccessEntry,
  | 'botId'
  | 'botName'
  | 'botHandle'
  | 'hostId'
  | 'hostName'
  | 'platform'
  | 'online'
  | 'alreadyAuthorizedHost'
  | 'requestedProjectPath'
  | 'requestedProjectName'
  | 'requestedFolder'
  | 'registerProjectOnly'
  | 'unregisterProjectOnly'
  | 'existingFolderGrantLevel'
  | 'availableProjects'
  | 'existingProjects'
  | 'reason'
  | 'level'
  | 'handoff'
>
