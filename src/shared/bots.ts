// Shared domain contracts for Kettu Bots: coordinator definitions, origami/monogram/image
// avatars, cross-computer targets, plugin-provided external channels, Routines,
// 6-step dispatch ledger, confirmation cards and starter templates.

import { harnessOf, isAgentId, isFullAccessMode, type AgentId } from './agents'
import {
  BOT_CHANNEL_KEY_CHARS,
  BOT_OWNER_ROLE,
  parseChatRoleChoices,
  parseRoleChoices,
  type BotRolePatch,
  type BotRoleSettings,
  type BotAskedIn,
  type BotTurnAccess,
  type PluginBotChannelRole,
} from './bot-channel-roles'
import type { BotPendingResume, BotRepeatable } from './bot-resume'
import type { BotDelivery, BotDeliveryGoesOn } from './bot-delivery'
import type { AutoArchiveSummaryPayload } from './session-auto-archive'
import type { BotHandoffAsk } from './bot-handoff-ask'
import type {
  RemoteAgentHandoffFollowUpParams,
  RemoteAgentHandoffParams,
  RemoteAgentHandoffSettledEvent,
} from './bot-remote-handoff'
import {
  BOT_WEBHOOK_CAUSES,
  BOT_WEBHOOK_HTTP_STATUS,
  type BotRequestCause,
  type BotWebhookAnswerStatus,
  type BotWebhookBurst,
  type BotWebhookCause,
} from './bot-webhook-answers'
import type { BotMoveAvatarFile, BotMoveVerification } from './bot-move'
import type { BotChatPage, BotPageCursor } from './bot-paging'
import type { BotRelocationInfo } from './bot-relocation'
import type { BotWorker } from './bot-worker'
import {
  parseExternalChatRef,
  type ExternalBotAccount,
  type ExternalBotState,
  type ExternalChatRef,
} from './external-bots'
import type { WorktreeInspection } from './git'
import type { HostTargetProject } from './host-dispatch'
import { hostReachable, type HostReach } from './host-reach'
import type { MediaFile, MediaGrant } from './media'
import {
  botModeAllowedByCeiling,
  isRankedHarness,
  modeOptionIdFor,
  normalizeModeAlias,
  resolveWorkflowStepPermission,
  type WorkflowPermissionMode,
} from './permission-modes'
import type { Platform } from './platform'
import {
  isBotChannelReplyLength,
  isBotChannelReplySend,
  parseBotChannelKey,
  type BotChannelMode,
  type BotChannelOwnerIdentity,
  type BotChannelReplyLength,
  type BotChannelReplySend,
  type PluginBotChannelCapabilities,
} from './plugin-bot-channels'
import type { PluginSetting, PluginTexts } from './plugins'
import {
  askingModeForScope,
  isTimeLimit,
  type PermissionScope,
  type RoutineRequestSource,
  type TimeLimitMinutes,
} from './routines'
import type {
  ConfigOption,
  FormValues,
  FromSession,
  QuestionAnswer,
  SessionInterrupted,
  StopReason,
} from './thread'

export { normalizeBotRelocation, type BotRelocationInfo } from './bot-relocation'
export type { BotCardFields } from './bot-card-fields'
import type { BotToolFields, BotToolsEdit, BotToolSet } from './bot-tools'
import type { BotTemplateFields } from './bot-templates'
import { cutText } from './whole-text'

/** The twelve flat origami animals a preset avatar draws (never an agent vendor's logo). */
export const BOT_AVATAR_PRESETS = [
  'whale',
  'fox',
  'elephant',
  'penguin',
  'rabbit',
  'bear',
  'owl',
  'lion',
  'turtle',
  'snail',
  'bat',
  'lamb',
] as const
export type BotAvatarPreset = (typeof BOT_AVATAR_PRESETS)[number]

/** Preset ids from before the animals, still sent by older hosts and apps: the closest animal. */
const LEGACY_BOT_AVATAR_PRESETS: Readonly<Record<string, BotAvatarPreset>> = {
  architect: 'fox',
  sentinel: 'penguin',
  scribe: 'bear',
  courier: 'rabbit',
  compass: 'lion',
  anvil: 'elephant',
  spark: 'whale',
}

/** Eight curated avatar theme palettes mapped to --bot-avatar-* tokens in tokens.css. */
export const BOT_AVATAR_PALETTES = [
  'fox',
  'slate',
  'sage',
  'indigo',
  'amber',
  'rose',
  'cyan',
  'plum',
] as const
export type BotAvatarPalette = (typeof BOT_AVATAR_PALETTES)[number]

/** Expression states supported by Bot avatar packs (aligns with built-in origami figure states). */
export const BOT_AVATAR_STATES = ['idle', 'working', 'needs', 'paused', 'done'] as const
export type BotAvatarExpressionState = (typeof BOT_AVATAR_STATES)[number]

/** Rendering mode for a character inside an installed Bot avatar pack. */
export type BotAvatarPackMode = 'tinted' | 'fullBleed'

/** Bot avatar descriptor: flagship origami preset, monogram tile, uploaded image, or installed pack copy. */
export type BotAvatar =
  | { kind: 'preset'; preset: BotAvatarPreset; palette: BotAvatarPalette }
  | { kind: 'monogram'; text: string; palette: BotAvatarPalette }
  | {
      kind: 'image'
      /** File name relative to the Bot directory, e.g. avatar.webp. */
      file: string
      crop?: { x: number; y: number; scale: number }
    }
  | {
      kind: 'pack'
      packId: string
      avatarId: string
      mode: BotAvatarPackMode
      palette?: BotAvatarPalette
      /** Idle primary image file copied inside the Bot folder (fallback for older clients & pack removal). */
      file: string
      /** Optional per-state image files copied inside the Bot folder. */
      stateFiles?: Partial<Record<BotAvatarExpressionState, string>>
      /** Optional self-contained declarative motion rig JSON copied inside the Bot folder. */
      rigFile?: string
      /** Optional sprite image files copied inside the Bot folder for `rigFile` layers. */
      rigAssets?: string[]
    }

/** Bot status ordered by visual priority: needs_you > running > paused > idle. */
export type BotStatus = 'needs_you' | 'running' | 'paused' | 'idle'

/** Live connection state of a plugin-provided Bot channel. */
export type BotChannelConnectionState =
  'off' | 'connecting' | 'connected' | 'reconnecting' | 'error'

/** A project an entry's group chats change through work sessions. */
export interface BotChannelProject {
  hostId: string | null
  path: string
  name: string
}

/** Per-Bot lightweight binding to an installed plugin Bot channel (`plugin:<pluginId>:<channelId>`). */
export interface BotChannelBinding extends BotRoleSettings {
  enabled: boolean
  /**
   * How an answer to someone whose changes wait for the owner goes back; the channel's default when
   * absent. The owner, and whoever may act without asking, is answered at once, unless answers are
   * kept in Kettu.
   */
  replyMode?: BotChannelReplySend
  /** How much of a reply goes back; a summary for groups when absent. */
  replyLength?: BotChannelReplyLength
  /** Optional routing scopes matched by the channel (e.g. `owner/repo` on GitHub). */
  scope?: string[]
  /** The owner's own level here, as clients from before roles set it: `access.owner` when that is set. */
  maxLevel?: BotGrantLevel
  /** The agent, model and effort a new chat of this entry starts on; absent: the Bot's. */
  start?: BotChatStart
  /** Where a group chat of this entry changes code; absent: the Bot's own folder. */
  project?: BotChannelProject
}

/** A change to an entry: the fields given replace the kept ones; null clears its agent or project. */
export type BotChannelBindingPatch = Omit<
  Partial<BotChannelBinding>,
  'start' | 'project' | keyof BotRoleSettings
> &
  BotRolePatch & {
    start?: BotChatStart | null
    project?: BotChannelProject | null
  }

/** Per-Bot channel bindings keyed by `plugin:<pluginId>:<channelId>` (zero plaintext secrets). */
export type BotChannelsConfig = Record<string, BotChannelBinding>

/** Host-level configuration of a shared-app channel (GitHub), persisted once across all Bots. */
export interface BotChannelConfig {
  enabled: boolean
  /** Default Bot receiving messages that omit an explicit `@handle` or `/handle`. */
  defaultBotId: string | null
  /** Authorized owner sender IDs paired via 6-digit `/pair <code>` (shared across all Bots). */
  ownerIds: string[]
  /** Whether group/topic mentions are accepted (always isolated from main chat). */
  allowGroupMention: boolean
  /** Optional allowlist of group/room chat IDs; empty allows any group where an owner mentions a Bot. */
  allowedChatIds: string[]
}

export const DEFAULT_BOT_CHANNEL_CONFIG: Readonly<BotChannelConfig> = {
  enabled: false,
  defaultBotId: null,
  ownerIds: [],
  allowGroupMention: false,
  allowedChatIds: [],
}

/** Active 6-digit owner pairing code generated for a channel on the Home Host. */
export interface BotPairingCode {
  code: string
  expiresAt: number
}

/** An account paired as a Bot channel's owner: only its messages count as the user's own. */
export interface BotChannelOwner {
  /** The platform's sender id, which never changes. */
  id: string
  /** Shown only; never used to decide who may ask. */
  label: string
  pairedAt: number
}

/** Whether a group the Bot's own bot was mentioned in takes work: joined, declined, or asking the owner. */
export type BotChannelGroupState = 'joined' | 'declined' | 'asking'

/** A group a Bot's own bot was mentioned in, as clients see it. */
export interface BotChannelGroupView {
  /** The platform's chat id. */
  chatId: string
  /** The group's name, or its id until the plugin names it. */
  title: string
  state: BotChannelGroupState
  /** When it was joined, declined or asked about. */
  at: number
  /** The owner's latest mention there. */
  lastAt: number | null
  /** The mention waiting for the owner's answer, while asking. */
  ask: { senderLabel: string; text: string; at: number } | null
}

/** Who a Bot's own bot or app is on its platform, from the plugin's test. */
export interface BotChannelIdentity {
  /** The platform's id for it: a Telegram bot's numeric id, a Feishu App ID. */
  id: string
  /** What people see, such as `@dev_kettu_bot` or the app's name. */
  label: string
}

/** One Bot's own connection to a chat channel, as clients see it. */
export interface BotChannelConnectionView {
  id: string
  botId: string
  identity: BotChannelIdentity | null
  /** The credentials that are not secrets (an App ID, an address), for display. */
  fields: Record<string, string>
  /** Keys of the credentials that are set; never their values. */
  set: string[]
  /** Whether it should run: the channel is on for its Bot and its credentials are set. */
  active: boolean
  state: BotChannelConnectionState
  detail: string | null
  /** The platform reported that this bot's messages are also taken somewhere else. */
  conflict: boolean
  connectedAt: number | null
  /** Accounts that count as the user here; for a `platform` identity, shared by the channel. */
  owners: BotChannelOwner[]
  pairingCode: BotPairingCode | null
  /** Groups it was mentioned in; absent from hosts that predate group admission. */
  groups?: BotChannelGroupView[]
  /** Roles the running plugin reported for it, in place of the channel's. */
  roles?: PluginBotChannelRole[]
}

/** What a chat channel asks of each Bot's own bot or app. */
export interface BotChannelConnectionSpec {
  noun?: PluginTexts
  help?: PluginTexts
  fields: PluginSetting[]
  ownerIdentity: BotChannelOwnerIdentity
}

/** Live snapshot of an installed Bot channel plugin broadcast to desktop and mobile clients. */
export interface BotChannelView {
  /** Global channel key: `plugin:<pluginId>:<channelId>`. */
  channelKey: string
  pluginId: string
  pluginName: string
  pluginTitle: string
  pluginIcon: string | null
  channelId: string
  title: PluginTexts
  description?: PluginTexts
  /** Short badge text shown on Bot headers and dispatch cards (e.g. TG, FS, GH). */
  shortLabel: string
  capabilities: PluginBotChannelCapabilities
  /** Template illustrating how to address a Bot on this channel, e.g. `@{{handle}} ...`. */
  howToAsk: string
  /** Required plugin settings not yet configured in the plugin's settings page. */
  missingRequiredSettings: string[]
  config: BotChannelConfig
  state: BotChannelConnectionState
  detail: string | null
  connectedAt: number | null
  pairingCode: BotPairingCode | null
  /** Absent from hosts that predate per-Bot connections, which ran every channel shared. */
  mode?: BotChannelMode
  connection?: BotChannelConnectionSpec | null
  /** Each Bot's own connection on a `connections` channel. */
  connections?: BotChannelConnectionView[]
  /** Who can be on the channel, the owner first; absent from hosts that predate roles. */
  roles?: PluginBotChannelRole[]
  /** Whether answers to those whose changes wait are shown to the owner first, unless they choose. */
  replyReview?: boolean
}

/** How a channel runs; a host that predates per-Bot connections ran every channel shared. */
export function channelModeOf(channel: Pick<BotChannelView, 'mode'>): BotChannelMode {
  return channel.mode ?? 'shared'
}

/** A Bot's own connection on a channel, if it has one. */
export function botChannelConnection(
  channel: Pick<BotChannelView, 'connections'>,
  botId: string,
): BotChannelConnectionView | null {
  return channel.connections?.find((item) => item.botId === botId) ?? null
}

/** Target authorization mode controlling which computers and projects a Bot may dispatch to. */
export const BOT_TARGET_MODES = ['local', 'selected', 'all'] as const
export type BotTargetMode = (typeof BOT_TARGET_MODES)[number]

/** Safe default for newly created Bots: local Home Host registered projects only. */
export const DEFAULT_BOT_TARGET_MODE: BotTargetMode = 'local'

/** Per-computer project authorization granularity for explicit Bot host allowlists. */
export const BOT_HOST_PROJECT_MODES = ['all_projects', 'selected_projects'] as const
export type BotHostProjectMode = (typeof BOT_HOST_PROJECT_MODES)[number]

/** Access level granted for an extra non-project folder authorized to a Bot. */
export const BOT_FOLDER_ACCESS_LEVELS = ['read', 'write'] as const
export type BotFolderAccess = (typeof BOT_FOLDER_ACCESS_LEVELS)[number]

/** Safe default for newly added extra folders: read-only. */
export const DEFAULT_BOT_FOLDER_ACCESS: BotFolderAccess = 'read'

/** Single authorized registered project entry under a Bot's authorized computer record. */
export interface BotAuthorizedProject {
  path: string
  name?: string
}

/** Single extra non-project folder authorized under a Bot's computer record (never added to the sidebar). */
export interface BotAuthorizedFolder {
  path: string
  name?: string
  /** Access level for this extra folder: 'read' (default) or 'write' (read & write). */
  access: BotFolderAccess
}

/** Machine-readable reason code when an extra Bot folder path fails safety or existence checks. */
export type BotExtraFolderDenyCode =
  | 'invalid_path'
  | 'not_absolute'
  | 'root_directory'
  | 'system_directory'
  | 'home_directory'
  | 'secret_directory'
  | 'kettu_data_directory'
  | 'not_found'
  | 'not_directory'
  | 'host_offline'
  | 'host_not_found'
  | 'check_failed'

/** Result returned by `bots.checkFolder` when validating a local or remote extra folder path. */
export type BotCheckFolderResult =
  | { ok: true; path: string; name: string }
  | { ok: false; code: BotExtraFolderDenyCode; reason: string }

/** Explicit authorization entry for one computer (hostId === null refers to the local Home Host). */
export interface BotAuthorizedHost {
  hostId: string | null
  hostName?: string
  projectMode: BotHostProjectMode
  /** Registered projects allowed when projectMode === 'selected_projects'; empty for 'all_projects'. */
  projects: BotAuthorizedProject[]
  /** Extra non-project folders on this computer (stored on the Bot only, never added to sidebar projects). */
  extraFolders?: BotAuthorizedFolder[]
}

/** Policy applied when a Bot requests or attempts to dispatch to an unauthorized computer or project. */
export const BOT_UNASSIGNED_TARGET_POLICIES = ['ask', 'deny'] as const
export type BotUnassignedTargetPolicy = (typeof BOT_UNASSIGNED_TARGET_POLICIES)[number]

/** Default policy for unauthorized targets: prompt the user with a Just-In-Time authorization card. */
export const DEFAULT_BOT_UNASSIGNED_TARGET_POLICY: BotUnassignedTargetPolicy = 'ask'

/** Minimal non-sensitive index entry for an unassigned paired computer (projects/agents/load hidden). */
export interface BotUnassignedHostIndex {
  hostId: string | null
  name: string
  platform: Platform
  online: boolean
}

/** Ephemeral in-memory session-scoped target grant created by "Allow once" on an authorization card. */
export interface BotTemporaryGrant {
  hostId: string | null
  projectMode: BotHostProjectMode
  projectPaths: string[]
  /** Plain folders, not registered projects, allowed just this once. */
  folderPaths?: string[]
  /** Level the user allowed; absent means read-only. */
  level?: BotGrantLevel
}

/** User decision submitted to settle a Just-In-Time Bot target authorization card. */
export type BotTargetAccessDecision = 'allow_once' | 'allow_permanent' | 'decline'

/** Final settled outcome recorded on a BotTargetAccessEntry thread card. */
export type BotTargetAccessOutcome =
  | {
      decision: 'allow_once' | 'allow_permanent'
      projectMode: BotHostProjectMode
      projectPaths: string[]
      level?: BotGrantLevel
      /** True when the user explicitly promoted an unregistered local folder to a sidebar project. */
      promotedProject?: true
      /** True when the user explicitly confirmed unregistering one or more local sidebar projects. */
      unregisteredProjects?: true
    }
  | { decision: 'decline' | 'expired' | 'ended' }

import {
  BOT_GRANT_LEVELS,
  BOT_SSH_GRANT_LEVELS,
  isBotGrant,
  isBotGrantLevel,
  isBotSshGrantLevel,
  type BotGrantLevel,
  type BotSshGrantLevel,
} from './bot-grant-schema'

export {
  BOT_GRANT_LEVELS,
  BOT_SSH_GRANT_LEVELS,
  isBotGrant,
  isBotGrantLevel,
  isBotSshGrantLevel,
  type BotGrantLevel,
  type BotSshGrantLevel,
}

/**
 * The two ways a project, folder or computer is granted: Read (look, search, answer; change
 * nothing) or Write (edit, run commands, push), which is stored as `full`.
 */
export type BotAccess = 'read' | 'write'

/** The access a stored level shows as: anything above read is Write. */
export function botAccessOfLevel(level: BotGrantLevel): BotAccess {
  return level === 'read' ? 'read' : 'write'
}

/** The level an access is stored at. */
export function botLevelOfAccess(access: BotAccess): BotGrantLevel {
  return access === 'read' ? 'read' : 'full'
}

/** A stored level moved onto Read or Write: edit and commands, from before, become full. */
export function upgradeBotGrantLevel(level: BotGrantLevel): BotGrantLevel {
  return botLevelOfAccess(botAccessOfLevel(level))
}

export const BOT_MAX_GRANTS = 200

/**
 * One resource a Bot may touch. A computer grant covers every project on it, including ones
 * added later; hostId null is the Bot's home computer. An `mcp_tool` grant persistently allows
 * one concrete MCP tool (`server` + exact `tool` name, never a blanket router wildcard).
 */
export type BotGrant =
  | {
      kind: 'project' | 'folder'
      hostId: string | null
      hostName?: string
      path: string
      name?: string
      level: BotGrantLevel
    }
  | { kind: 'computer'; hostId: string | null; hostName?: string; level: BotGrantLevel }
  | { kind: 'ssh'; serverId: string; name?: string; level: BotSshGrantLevel }
  | { kind: 'mcp_tool'; server: string; tool: string; grantedAt?: number }

/** One authorization an update raised: an SSH server, or how far a channel or webhook entry goes. */
export type BotGrantRef =
  | { kind: 'ssh'; serverId: string }
  | { kind: 'channel'; channelKey: string }
  | { kind: 'webhook'; webhookId: string }

/**
 * An authorization on hold until the user confirms its level once: the server is not used and the
 * entry only reads. `was` is the level before the update, absent when the stored data no longer
 * tells. Kept beside the grants, whose own shape earlier versions check strictly.
 */
export type BotGrantHold = BotGrantRef & { was?: BotGrantLevel }

export function sameBotGrantRef(a: BotGrantRef, b: BotGrantRef): boolean {
  if (a.kind === 'ssh') return b.kind === 'ssh' && a.serverId === b.serverId
  if (a.kind === 'channel') return b.kind === 'channel' && a.channelKey === b.channelKey
  return b.kind === 'webhook' && a.webhookId === b.webhookId
}

/** The hold on one of a Bot's authorizations, if it waits for the user. */
export function botGrantHold(
  bot: Pick<Bot, 'grantHolds'>,
  ref: BotGrantRef,
): BotGrantHold | undefined {
  return bot.grantHolds?.find((hold) => sameBotGrantRef(hold, ref))
}

/** The Bot's grants in effect: without the SSH servers on hold. */
export function activeBotGrants(bot: Pick<Bot, 'grants' | 'grantHolds'>): BotGrant[] {
  if (!bot.grantHolds?.length) return bot.grants
  return bot.grants.filter(
    (grant) =>
      grant.kind !== 'ssh' || !botGrantHold(bot, { kind: 'ssh', serverId: grant.serverId }),
  )
}

/** The level a turn runs at: the agent's asking mode, or Full access. */
export function levelOfTurnAccess(access: BotTurnAccess): BotGrantLevel {
  return access === 'act' ? 'full' : 'read'
}

/** The owner's own level on a channel; read while the entry is on hold. */
export function botChannelCeiling(
  bot: Pick<Bot, 'channels' | 'grantHolds'>,
  channelKey: string,
): BotGrantLevel {
  if (botGrantHold(bot, { kind: 'channel', channelKey })) return 'read'
  return bot.channels?.[channelKey]?.maxLevel ?? 'read'
}

/** The highest level a webhook entry's work runs at; read while it is on hold. */
export function botWebhookCeiling(
  bot: Pick<Bot, 'grantHolds'>,
  hook: Pick<BotWebhook, 'id' | 'maxLevel'>,
): BotGrantLevel {
  return botGrantHold(bot, { kind: 'webhook', webhookId: hook.id }) ? 'read' : hook.maxLevel
}

/**
 * The holds once an entry is saved at `level`: one that storing it raises to full waits for the
 * user like the levels an update raised, since they never chose full access for it.
 */
export function holdRaisedLevel(
  holds: readonly BotGrantHold[] | undefined,
  ref: BotGrantRef,
  level: BotGrantLevel,
): BotGrantHold[] {
  if (upgradeBotGrantLevel(level) === level) return [...(holds ?? [])]
  return [...(holds ?? []).filter((hold) => !sameBotGrantRef(hold, ref)), { ...ref, was: level }]
}

/** The Bot without holds on what was removed or lowered to read, so adding it again starts anew. */
export function settleBotGrantHolds(bot: Bot): Bot {
  if (!bot.grantHolds) return bot
  const holds = bot.grantHolds.filter((hold) => {
    if (hold.kind === 'ssh') {
      return bot.grants.some((grant) => grant.kind === 'ssh' && grant.serverId === hold.serverId)
    }
    const level =
      hold.kind === 'channel'
        ? bot.channels?.[hold.channelKey]?.maxLevel
        : bot.webhooks?.find((hook) => hook.id === hold.webhookId)?.maxLevel
    return level !== undefined && level !== 'read'
  })
  if (holds.length === bot.grantHolds.length) return bot
  const next: Bot = { ...bot, grantHolds: holds }
  if (holds.length === 0) delete next.grantHolds
  return next
}

/** Holds read from untrusted input: malformed ones dropped, one per authorization. */
export function normalizeBotGrantHolds(raw: unknown): BotGrantHold[] {
  if (!Array.isArray(raw)) return []
  const out: BotGrantHold[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const o = item as Record<string, unknown>
    let ref: BotGrantRef
    if (o.kind === 'ssh' && typeof o.serverId === 'string') {
      ref = { kind: 'ssh', serverId: o.serverId }
    } else if (o.kind === 'channel' && typeof o.channelKey === 'string') {
      ref = { kind: 'channel', channelKey: o.channelKey }
    } else if (o.kind === 'webhook' && typeof o.webhookId === 'string') {
      ref = { kind: 'webhook', webhookId: o.webhookId }
    } else continue
    if (out.some((hold) => sameBotGrantRef(hold, ref))) continue
    out.push({ ...ref, ...(isBotGrantLevel(o.was) ? { was: o.was } : {}) })
  }
  return out
}

/** A Bot grant referencing a computer, registered project, or extra folder. */
export type BotPlaceGrant = Extract<BotGrant, { kind: 'project' | 'folder' | 'computer' }>

/** A Bot grant persistently allowing one concrete MCP tool (`server` + exact `tool`). */
export type BotMcpToolGrant = Extract<BotGrant, { kind: 'mcp_tool' }>

/** Whether `grant` targets a computer, registered project, or folder (as opposed to SSH or MCP tool). */
export function isBotPlaceGrant(grant: BotGrant): grant is BotPlaceGrant {
  return grant.kind === 'project' || grant.kind === 'folder' || grant.kind === 'computer'
}

/** How a webhook entry verifies incoming calls. */
export const BOT_WEBHOOK_AUTH_MODES = ['signature', 'token', 'none'] as const
export type BotWebhookAuthMode = (typeof BOT_WEBHOOK_AUTH_MODES)[number]

/** Valid HTTP header name for a custom static-token header (RFC 9110 token subset). */
export const BOT_WEBHOOK_AUTH_HEADER_RE = /^[A-Za-z0-9-]+$/
export const BOT_WEBHOOK_AUTH_HEADER_CHARS = 64

export function isBotWebhookAuthMode(value: unknown): value is BotWebhookAuthMode {
  return typeof value === 'string' && (BOT_WEBHOOK_AUTH_MODES as readonly string[]).includes(value)
}

/** Lower-cased valid custom auth header name, or null when empty or invalid. */
export function cleanBotWebhookAuthHeader(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase()
  if (!text || text.length > BOT_WEBHOOK_AUTH_HEADER_CHARS) return null
  if (!BOT_WEBHOOK_AUTH_HEADER_RE.test(text)) return null
  return text
}

/**
 * A webhook entry: an address whose every call opens a work session in the Bot's own folder, the
 * instruction as its prompt and the request's parameters/body as data. The secret stays in the
 * home computer's key store, never here.
 */
export interface BotWebhook {
  /** The entry id in the address, made at random by the home computer. */
  id: string
  name: string
  /** What to do when it fires, as the session's prompt. */
  instruction: string
  /** What its calls may do: `full` acts without asking, `read` asks the owner before each change. */
  maxLevel: BotGrantLevel
  /** Where the result is posted once the work ends; null for none. */
  callbackUrl: string | null
  /** Off: every call is turned down until it is on again. */
  enabled: boolean
  /** How incoming calls are authenticated; absent stored entries default to `signature`. */
  authMode: BotWebhookAuthMode
  /** Optional custom HTTP header name checked in `token` mode (lower-cased). */
  authHeader?: string
  /** The granted project a call's work runs in; absent: the Bot's own folder. */
  project?: BotChannelProject
  /** The agent, model and effort its new sessions start on; absent: the Bot's. */
  start?: BotChatStart
  /** The most calls it takes in a minute, which the owner set; absent: any number. */
  callsPerMinute?: number
  /** Minutes a key's session may be idle before its next call opens a new one, set in 0.1.97. */
  sessionIdleMinutes?: number
  createdAt: number
  /** When the secret was last made, at creation or a rotation. */
  secretAt: number
}

/** What the owner sets on a webhook entry; the rest is Kettu's. */
export interface BotWebhookInput {
  name: string
  instruction: string
  maxLevel?: BotWebhook['maxLevel']
  callbackUrl?: string | null
  enabled?: boolean
  authMode?: BotWebhookAuthMode
  /** Custom HTTP header name for `token` mode; null clears it. */
  authHeader?: string | null
  /** null clears it, so calls work in the Bot's own folder. */
  project?: BotChannelProject | null
  /** null goes back to the Bot's agent. */
  start?: BotChatStart | null
  /** null takes any number of calls. */
  callsPerMinute?: number | null
  /** Set by apps of 0.1.97, one of `BOT_WEBHOOK_IDLE_MINUTES`; null takes it off. */
  sessionIdleMinutes?: number | null
}

/** The longest `sessionKey` a webhook call may carry in its body. */
export const BOT_WEBHOOK_SESSION_KEY_CHARS = 128
/** The largest limit of calls a minute an owner can set. */
export const BOT_WEBHOOK_CALLS_PER_MINUTE_MAX = 10_000

/** The idle times a webhook could be given in 0.1.97, in minutes. */
export const BOT_WEBHOOK_IDLE_MINUTES: readonly number[] = [30, 60, 240, 1_440, 10_080]

export function isBotWebhookIdleMinutes(value: unknown): value is number {
  return typeof value === 'number' && BOT_WEBHOOK_IDLE_MINUTES.includes(value)
}

export function isBotWebhookCallsPerMinute(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= BOT_WEBHOOK_CALLS_PER_MINUTE_MAX
  )
}

function isWebhookCause(value: unknown): value is BotWebhookCause {
  return typeof value === 'string' && (BOT_WEBHOOK_CAUSES as readonly string[]).includes(value)
}

/** One call a webhook entry received, as its page lists it. */
export interface BotWebhookDelivery {
  /** The connector's id of the call. */
  id: string
  webhookId: string
  at: number
  status: BotWebhookAnswerStatus
  /** Why it was turned down, or never run although it was accepted. */
  cause?: BotWebhookCause
  /**
   * Which computer to update and to what, with the cause `host_outdated`; otherwise the caller's
   * text of why it was turned down, kept only by calls logged before `cause`.
   */
  reason?: string
  /** What an accepted call did: started work, joined open work, or repeated one already taken. */
  outcome?: 'opened' | 'joined' | 'repeat'
  /** The work it started or joined. */
  requestId?: string
  /** How its turn ended, kept since the work goes on with the next call of its key. */
  result?: 'done' | 'failed' | 'stopped'
  /** Whether the work's result reached the callback address. */
  callback?: 'sent' | 'failed'
}

const BOT_WEBHOOK_REASON_CHARS = 500

function isWebhookAnswerStatus(value: unknown): value is BotWebhookAnswerStatus {
  return typeof value === 'string' && Object.hasOwn(BOT_WEBHOOK_HTTP_STATUS, value)
}

/** Webhook calls read from untrusted input: malformed ones dropped, the newest first. */
export function normalizeBotWebhookDeliveries(raw: unknown): BotWebhookDelivery[] {
  if (!Array.isArray(raw)) return []
  const out: BotWebhookDelivery[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const o = item as Record<string, unknown>
    if (typeof o.id !== 'string' || !o.id || o.id.length > 80) continue
    if (typeof o.webhookId !== 'string' || !BOT_WEBHOOK_ID_RE.test(o.webhookId)) continue
    if (typeof o.at !== 'number' || !Number.isFinite(o.at) || o.at < 0) continue
    if (!isWebhookAnswerStatus(o.status)) continue
    const key = `${o.webhookId}\n${o.id}`
    if (seen.has(key)) continue
    seen.add(key)
    const reason = typeof o.reason === 'string' ? o.reason.trim() : ''
    out.push({
      id: o.id,
      webhookId: o.webhookId,
      at: o.at,
      status: o.status,
      ...(isWebhookCause(o.cause) ? { cause: o.cause } : {}),
      ...(reason ? { reason: reason.slice(0, BOT_WEBHOOK_REASON_CHARS) } : {}),
      ...(o.outcome === 'opened' || o.outcome === 'joined' || o.outcome === 'repeat'
        ? { outcome: o.outcome }
        : {}),
      ...(typeof o.requestId === 'string' && o.requestId && o.requestId.length <= 80
        ? { requestId: o.requestId }
        : {}),
      ...(o.result === 'done' || o.result === 'failed' || o.result === 'stopped'
        ? { result: o.result }
        : {}),
      ...(o.callback === 'sent' || o.callback === 'failed' ? { callback: o.callback } : {}),
    })
  }
  return out.sort((a, b) => b.at - a.at)
}

export const BOT_WEBHOOK_ID_RE = /^[A-Za-z0-9_-]{16,64}$/
export const BOT_WEBHOOK_NAME_CHARS = 60
export const BOT_WEBHOOK_INSTRUCTION_CHARS = 1_000
export const BOT_WEBHOOK_URL_CHARS = 2_048

/** An http(s) callback address without credentials in it, or null when it is not one. */
export function cleanBotWebhookUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > BOT_WEBHOOK_URL_CHARS) return null
  const url = URL.parse(text)
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null
  if (url.username || url.password) return null
  return url.toString()
}

function isWebhookLevel(value: unknown): value is BotWebhook['maxLevel'] {
  return isBotGrantLevel(value)
}

/** Webhook entries read from untrusted input: malformed ones dropped, one per id. */
export function normalizeBotWebhooks(raw: unknown): BotWebhook[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: BotWebhook[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const o = item as Record<string, unknown>
    if (typeof o.id !== 'string' || !BOT_WEBHOOK_ID_RE.test(o.id) || seen.has(o.id)) continue
    const name = typeof o.name === 'string' ? o.name.trim().slice(0, BOT_WEBHOOK_NAME_CHARS) : ''
    const instruction =
      typeof o.instruction === 'string'
        ? o.instruction.trim().slice(0, BOT_WEBHOOK_INSTRUCTION_CHARS)
        : ''
    if (!name || !instruction) continue
    const createdAt =
      typeof o.createdAt === 'number' && Number.isFinite(o.createdAt) ? o.createdAt : 0
    const project = parseBotChannelProject(o.project)
    const start = parseBotChatStart(o.start)
    const authHeader = cleanBotWebhookAuthHeader(o.authHeader)
    seen.add(o.id)
    out.push({
      id: o.id,
      name,
      instruction,
      maxLevel: isWebhookLevel(o.maxLevel) ? upgradeBotGrantLevel(o.maxLevel) : 'read',
      callbackUrl: cleanBotWebhookUrl(o.callbackUrl),
      // Entries saved before the switch were always on.
      enabled: o.enabled !== false,
      // Entries saved before authMode always enforced HMAC signatures.
      authMode: isBotWebhookAuthMode(o.authMode) ? o.authMode : 'signature',
      ...(authHeader ? { authHeader } : {}),
      ...(project ? { project } : {}),
      ...(start ? { start } : {}),
      ...(isBotWebhookCallsPerMinute(o.callsPerMinute) ? { callsPerMinute: o.callsPerMinute } : {}),
      ...(isBotWebhookIdleMinutes(o.sessionIdleMinutes)
        ? { sessionIdleMinutes: o.sessionIdleMinutes }
        : {}),
      createdAt,
      secretAt:
        typeof o.secretAt === 'number' && Number.isFinite(o.secretAt) ? o.secretAt : createdAt,
    })
  }
  return out
}

/** Single managed project target; hostId === null refers to the local Home Host. */
export interface BotTargetRef {
  hostId: string | null
  projectPath: string
  projectName?: string
}

/** 单个 Bot 可选的防跑飞运行限额；各项为 null 表示无限制。 */
export interface BotLimits {
  /** 该 Bot 最多同时运行的工作会话数；null 表示无限制。 */
  maxConcurrent: number | null
  /** 该 Bot 每日最多派发的无人值守工作会话数；null 表示无限制。 */
  maxDaily: number | null
  /** 触发类工作会话的单次运行时长上限（分钟）；null 表示无限制。 */
  timeLimitMinutes: TimeLimitMinutes | null
  /** 无人值守来回唤醒次数上限；null 表示无限制。 */
  maxUnattendedRounds: number | null
  /** Optional inactivity/stall timeout in minutes for running work sessions; null or omitted disables it. */
  inactivityLimitMinutes?: number | null
}

/** Host-wide Bot configuration persisted in SettingsFile.bots. */
export interface BotGlobalSettings {
  /** Maximum concurrent Bot work sessions across this host; null means unlimited. */
  maxConcurrent: number | null
  /** Whether agents in regular sessions may call handoff_to_bot. */
  allowAgentHandoff: boolean
  /**
   * Whether archived `bot_work` sessions are excluded from the derived full-text search index.
   * Omitted defaults to true.
   */
  excludeArchivedWorkFromSearch?: boolean
}

export const DEFAULT_BOT_LIMITS: Readonly<BotLimits> = {
  maxConcurrent: null,
  maxDaily: null,
  timeLimitMinutes: null,
  maxUnattendedRounds: null,
}

/** Which of a Bot's moments show a notification: waiting for the user, done, or not done. */
export interface BotNotify {
  waiting: boolean
  done: boolean
  failed: boolean
}

export const DEFAULT_BOT_NOTIFY: Readonly<BotNotify> = { waiting: true, done: true, failed: true }

/** A Bot's notification switches, each on unless stored as off. */
export function normalizeBotNotify(raw: unknown): BotNotify {
  const o =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
  return { waiting: o.waiting !== false, done: o.done !== false, failed: o.failed !== false }
}

/** Whether other Bots may hand a Bot work, and whether it is private to the user. */
export interface BotCollab {
  /** Other Bots may hand it work the user started, in person or in their own Routine. */
  acceptHandoffs: boolean
  /** Hidden from other Bots, and takes only private chats: no groups, comments or webhooks. */
  private: boolean
  /** Bots that may still hand a private Bot work, only when the user asked them in person. */
  exceptions: string[]
}

export const DEFAULT_BOT_COLLAB: Readonly<BotCollab> = {
  acceptHandoffs: true,
  private: false,
  exceptions: [],
}

/** The most Bots a private Bot lists as exceptions. */
export const BOT_MAX_PRIVATE_EXCEPTIONS = 50

/** A Bot's collaboration switches, as stored or sent; anything unreadable is the default. */
export function normalizeBotCollab(raw: unknown): BotCollab {
  const o =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
  const exceptions = Array.isArray(o.exceptions)
    ? [
        ...new Set(
          o.exceptions.filter(
            (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200,
          ),
        ),
      ].slice(0, BOT_MAX_PRIVATE_EXCEPTIONS)
    : []
  return { acceptHandoffs: o.acceptHandoffs !== false, private: o.private === true, exceptions }
}

/** Whether a Bot's collaboration switches are all as a new Bot has them, so none is stored. */
export function isDefaultBotCollab(collab: BotCollab): boolean {
  return collab.acceptHandoffs && !collab.private && collab.exceptions.length === 0
}

/** Whether a Bot is private: hidden from other Bots and taking only its own bots' private chats. */
export function isBotPrivate(bot: { collab?: Partial<BotCollab> | null }): boolean {
  return bot.collab?.private === true
}

/**
 * How a Bot syncs across paired computers under E2EE config sync:
 * - `'single_host'` (default): One canonical Bot instance lives on its Home Host and can manage
 *   multiple paired computers via grants. Config sync backs up persona & memory without cloning
 *   a second independent local Bot on other computers.
 * - `'replica'`: Persona template mode that instantiates an independent local copy on each synced
 *   computer.
 */
export const BOT_SYNC_MODES = ['single_host', 'replica'] as const
export type BotSyncMode = (typeof BOT_SYNC_MODES)[number]

/** Default cross-device sync mode for Bots: single canonical Home Host instance. */
export const DEFAULT_BOT_SYNC_MODE: BotSyncMode = 'single_host'

export function isBotSyncMode(value: unknown): value is BotSyncMode {
  return value === 'single_host' || value === 'replica'
}

/** Effective sync mode for a Bot; absent defaults to `'single_host'`. */
export function botSyncMode(bot: Pick<Bot, 'syncMode'> | null | undefined): BotSyncMode {
  return bot?.syncMode === 'replica' ? 'replica' : DEFAULT_BOT_SYNC_MODE
}

/**
 * True when a local Bot has no conversations, grants, external channels, webhooks, or recorded
 * work yet (characteristic of a blank clone created by older persona sync).
 */
export function isBlankBotClone(
  bot: Pick<Bot, 'mainSessionId' | 'chats' | 'grants' | 'channels' | 'webhooks' | 'lastWorkAt'>,
  hasRequests = false,
): boolean {
  if (hasRequests) return false
  if (bot.mainSessionId) return false
  if (bot.lastWorkAt !== undefined) return false
  if (bot.grants.length > 0) return false
  if (bot.webhooks && bot.webhooks.length > 0) return false
  if (bot.channels && Object.values(bot.channels).some((entry) => entry?.enabled)) return false
  if (bot.chats && bot.chats.some((chat) => Boolean(chat.sessionId))) return false
  return true
}

/** Placement/visibility state of a Bot work session: private to the Bot, or visible & collaborative in its Project. */
export type BotWorkVisibility = 'bot_private' | 'project'

export function isBotWorkVisibility(value: unknown): value is BotWorkVisibility {
  return value === 'bot_private' || value === 'project'
}

/** Whether a Bot's project work sessions default to appearing in their projects; defaults to false (`bot_private`) when absent. */
export function botShowsWorkInProjects(
  bot: Pick<Bot, 'showWorkInProjects'> | null | undefined,
): boolean {
  return bot?.showWorkInProjects === true
}

/** Default visibility for a Bot's new project work sessions. */
export function botDefaultWorkVisibility(
  bot: Pick<Bot, 'showWorkInProjects'> | null | undefined,
): BotWorkVisibility {
  return botShowsWorkInProjects(bot) ? 'project' : 'bot_private'
}

/**
 * Resolves the effective visibility of a `bot_work` session: explicit `session.bot.visibility`
 * wins, falling back to the owning Bot's default (`showWorkInProjects === true ? 'project' : 'bot_private'`).
 */
export function botWorkVisibility(
  session:
    | { origin?: string; bot?: { role?: string; visibility?: BotWorkVisibility } | null }
    | null
    | undefined,
  bot?: Pick<Bot, 'showWorkInProjects'> | null,
): BotWorkVisibility {
  const explicit = session?.bot?.visibility
  if (explicit === 'project' || explicit === 'bot_private') return explicit
  return botDefaultWorkVisibility(bot)
}

/** Whether a `bot_work` session is currently surfaced in the outer Project UI (sidebar/overview/search) and collaborative. */
export function isBotWorkProjectVisible(
  session:
    | { origin?: string; bot?: { role?: string; visibility?: BotWorkVisibility } | null }
    | null
    | undefined,
  bot?: Pick<Bot, 'showWorkInProjects'> | null,
): boolean {
  return isBotWorkSession(session) && botWorkVisibility(session, bot) === 'project'
}

/**
 * Whether a `bot_work` session is read-only for the user: true for `bot_private` work sessions,
 * false for `project` visibility work sessions where the user can collaborate directly.
 */
export function isBotWorkReadOnly(
  session:
    | { origin?: string; bot?: { role?: string; visibility?: BotWorkVisibility } | null }
    | null
    | undefined,
  bot?: Pick<Bot, 'showWorkInProjects'> | null,
): boolean {
  return isBotWorkSession(session) && botWorkVisibility(session, bot) !== 'project'
}

/** Where the work a Bot holds began: the user in person, the user's own Routine, or outside. */
export type BotWorkOrigin = 'owner' | 'routine' | 'outside'

/** How a job handed to a Bot stands. */
export type BotHandoffStatus = 'running' | 'completed' | 'failed'

/** One job handed to a Bot, as its Tasks and the Collaboration tab list it. */
export interface BotHandoffView {
  id: string
  /** The Bot that handed it; null when one of the user's own sessions did. */
  fromBotId: string | null
  toBotId: string
  /** The chat or session it was handed from, where its result goes back. */
  fromSessionId: string
  title: string
  /** Every Bot the work passed through, the one it was handed to last. */
  chain: string[]
  status: BotHandoffStatus
  createdAt: number
  endedAt: number | null
  /** The chat of an external Bot the job was sent in. */
  chatId?: string
}

/** The most characters of a hand-off's title. */
export const BOT_HANDOFF_TITLE_CHARS = 80

/** A hand-off's title: the one given, or else the first line of what was asked. */
export function botHandoffTitle(title: string | null | undefined, text: string): string {
  const given = title?.replace(/\s+/g, ' ').trim()
  if (given) return cutText(given, BOT_HANDOFF_TITLE_CHARS)
  const line =
    text
      .split('\n')
      .map((part) => part.trim())
      .find(Boolean) ?? ''
  return line.length > BOT_HANDOFF_TITLE_CHARS
    ? `${cutText(line, BOT_HANDOFF_TITLE_CHARS - 1)}…`
    : line
}

export const DEFAULT_BOT_GLOBAL_SETTINGS: Readonly<BotGlobalSettings> = {
  maxConcurrent: null,
  allowAgentHandoff: true,
}

export const BOT_NAME_CHARS = 60
export const BOT_HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
export const BOT_DESCRIPTION_CHARS = 240
export const BOT_ROLE_CHARS = 20_000
export const BOT_MAX_TARGETS = 100
export const BOT_MAX_EXTRA_FOLDERS = 50
export const BOT_MAX_AUTHORIZED_HOSTS = 50
export const BOT_MAX_CONCURRENT_MIN = 1
export const BOT_MAX_CONCURRENT_MAX = 20
export const BOT_MAX_DAILY_MIN = 1
export const BOT_MAX_DAILY_MAX = 500
export const BOT_MAX_ROUNDS_MIN = 1
export const BOT_MAX_ROUNDS_MAX = 50
export const BOT_INACTIVITY_LIMIT_MIN = 1
export const BOT_INACTIVITY_LIMIT_MAX = 240
export const BOT_GLOBAL_CONCURRENT_MIN = 1
export const BOT_GLOBAL_CONCURRENT_MAX = 50
/** Whether archived `bot_work` sessions are excluded from full-text search indexing (default true). */
export function shouldExcludeArchivedBotWorkFromSearch(
  bots?: Pick<BotGlobalSettings, 'excludeArchivedWorkFromSearch'> | null,
): boolean {
  return bots?.excludeArchivedWorkFromSearch !== false
}
export const BOT_IDLE_DAYS = 30
export const BOT_IDLE_MS = BOT_IDLE_DAYS * 24 * 60 * 60 * 1000
export const BOT_AVATAR_MAX_BYTES = 64 * 1024
export const BOT_AVATAR_MIME_TYPES = ['image/webp', 'image/png', 'image/jpeg'] as const
export type BotAvatarMimeType = (typeof BOT_AVATAR_MIME_TYPES)[number]

/**
 * Provenance record of how a Bot was created. Informational record only; who created a Bot
 * confers no authority over it.
 */
export interface BotCreatedBy {
  kind: 'user' | 'bot' | 'session'
  /** Creation timestamp (ms). */
  at: number
  /** Proposing Bot id when created from a Bot main chat. */
  botId?: string
  /** Proposing Bot display name snapshot kept even if the creator Bot is later deleted. */
  botName?: string
  /** Originating session id when created from a Bot or regular session. */
  sessionId?: string
  /** Originating session title snapshot when created from a regular user session. */
  sessionTitle?: string
  /** Short excerpt of the user request that asked for this Bot. */
  request?: string
}

/** Snapshot of who proposed creating a Bot, attached to a create confirmation card. */
export interface BotProposerInfo {
  /** Proposing Bot id when proposed by a Bot (absent for regular user sessions). */
  botId?: string
  /** Proposing Bot display name snapshot. */
  botName?: string
  /** Proposing Bot avatar snapshot. */
  avatar?: BotAvatar
  /** Indices in `bot.grants` that the proposing Bot does not itself hold at that level. */
  widerGrantIndices?: number[]
  /** Provenance record to save on the Bot once created (directly or via Edit first). */
  createdBy?: BotCreatedBy
}

/**
 * A Bot conversation: its main chat, one the user opened, or one a channel conversation (a bound
 * private chat or a group) holds. Every chat is its own `bot_main` session with its own context;
 * the Bot's persona, memory, folder, grants and task list are shared.
 */
export type BotChatKind = 'main' | 'user' | 'channel'

/** Where a channel chat lives on its platform, so replies go back there. */
export interface BotChatChannel {
  /** Plugin Bot channel key (`plugin:<pluginId>:<channelId>`). */
  channelKey: string
  /** The Bot's own connection on that channel, when it has one. */
  connectionId?: string
  /** The platform's chat id. */
  chatId: string
  /** The forum topic a group chat runs in, when the group has topics. */
  topicId?: string | null
  /** The group's name on the platform; never set for a private chat, whose name is only its title. */
  chatTitle?: string | null
  /** The owner's private chat with the Bot's own bot, rather than a group. */
  direct?: true
  /** A private chat with someone other than the owner, whose words count as a group's do. */
  person?: true
  /** What the plugin says these messages are about: those with the same key share the chat. */
  key?: string
  /** What the plugin calls `key`, such as a topic's name. */
  keyTitle?: string
}

export interface BotChat {
  id: string
  kind: BotChatKind
  /**
   * The chat's session, null until its first message. For the main chat this mirrors
   * `Bot.mainSessionId`, which stays the field older clients read.
   */
  sessionId: string | null
  /** Set from the first message; empty until then. */
  title: string
  /** True when the user renamed this chat; blocks auto-title and task naming. */
  titleManuallySet?: true
  /** True while `title` is still only an opening placeholder (first message or Bot name). */
  titlePlaceholder?: true
  archived: boolean
  createdAt: number
  updatedAt: number
  /** The level this chat runs at; absent uses the Bot's `chatLevel`. */
  level?: BotGrantLevel
  channel?: BotChatChannel
  /** The conversation it is at the service, for an external Bot. */
  external?: ExternalChatRef
}

export const BOT_CHAT_TITLE_CHARS = 120
/** What a chat's first message picks for its session instead of the Bot's defaults. */
export interface BotChatStart {
  agentId?: AgentId
  model?: string | null
  effort?: string | null
  /** Optional speed tier / fast mode override for the chat's initial session. */
  serviceTier?: string | null
  /** 对话首条消息显式选定的 Agent 原生权限模式。 */
  mode?: string | null
}

export const DEFAULT_BOT_CHAT_LEVEL: BotGrantLevel = 'commands'

export function isBotChatKind(value: unknown): value is BotChatKind {
  return value === 'main' || value === 'user' || value === 'channel'
}

/** 判断某段对话是否具备成为默认对话的资格（仅未归档的个人对话，不含外部渠道私聊/群聊）。 */
export function isBotDefaultCandidate(
  chat: Pick<BotChat, 'kind' | 'archived'> | null | undefined,
): boolean {
  return Boolean(chat && !chat.archived && (chat.kind === 'main' || chat.kind === 'user'))
}

/** 选出当前负责接收 @mention 与外部回报的默认对话（仅限未归档个人对话），无则返回 null。 */
export function botDefaultChat(
  bot: Pick<Bot, 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'>,
): BotChat | null {
  const chats = bot.chats ?? []
  const openPersonal = chats.filter((chat) => isBotDefaultCandidate(chat))
  if (openPersonal.length === 0) {
    if (chats.some((chat) => !chat.archived)) return null
    return {
      id: unusedMainChatId(chats),
      kind: 'main',
      sessionId: bot.mainSessionId,
      title: '',
      archived: false,
      createdAt: bot.createdAt,
      updatedAt: bot.createdAt,
    }
  }
  if (bot.defaultChatId) {
    const picked = openPersonal.find((chat) => chat.id === bot.defaultChatId)
    if (picked) return picked
  }
  if (bot.mainSessionId) {
    const byMainSession = openPersonal.find((chat) => chat.sessionId === bot.mainSessionId)
    if (byMainSession) return byMainSession
  }
  const legacyMain = openPersonal.find((chat) => chat.kind === 'main')
  if (legacyMain) return legacyMain
  const sorted = [...openPersonal].sort((a, b) => b.updatedAt - a.updatedAt)
  return sorted[0] ?? null
}

/** 判断某段对话是否为 Bot 当前默认对话。 */
export function isBotDefaultChat(
  bot: Pick<Bot, 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'>,
  chat: Pick<BotChat, 'id'> | null | undefined,
): boolean {
  if (!chat) return false
  const current = botDefaultChat(bot)
  return current !== null && current.id === chat.id
}

function unusedMainChatId(chats: readonly Pick<BotChat, 'id'>[]): string {
  const ids = new Set(chats.map((chat) => chat.id))
  if (!ids.has('main')) return 'main'
  let index = ids.size
  while (ids.has(`main-${index}`)) index++
  return `main-${index}`
}

/**
 * 返回 Bot 的所有对话列表：所有对话平权，当前默认对话排在首位；
 * 仅在没有任何未归档对话时提供一个空白默认槽位，确保始终可开启新对话。
 */
export function botChats(
  bot: Pick<Bot, 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'>,
): BotChat[] {
  const raw = bot.chats ?? []
  if (raw.length === 0) {
    return [
      {
        id: 'main',
        kind: 'main',
        sessionId: bot.mainSessionId,
        title: '',
        archived: false,
        createdAt: bot.createdAt,
        updatedAt: bot.createdAt,
      },
    ]
  }
  const list = [...raw]
  const hasOpen = list.some((chat) => !chat.archived)
  if (!hasOpen) {
    return [
      {
        id: unusedMainChatId(list),
        kind: 'main',
        sessionId: bot.mainSessionId,
        title: '',
        archived: false,
        createdAt: bot.createdAt,
        updatedAt: bot.createdAt,
      },
      ...list,
    ]
  }
  // 兼容旧数据：若 mainSessionId 存在但未出现在任何未归档对话中，优先对齐到未归档 main 或补齐首项。
  if (
    bot.mainSessionId &&
    !list.some((chat) => !chat.archived && chat.sessionId === bot.mainSessionId)
  ) {
    const legacyMain = list.findIndex((chat) => !chat.archived && chat.kind === 'main')
    if (legacyMain >= 0) {
      list[legacyMain] = { ...list[legacyMain]!, sessionId: bot.mainSessionId }
    } else {
      list.unshift({
        id: unusedMainChatId(list),
        kind: 'main',
        sessionId: bot.mainSessionId,
        title: '',
        archived: false,
        createdAt: bot.createdAt,
        updatedAt: bot.createdAt,
      })
    }
  }
  const def = botDefaultChat({ ...bot, chats: list })
  if (!def) return list
  const at = list.findIndex((chat) => chat.id === def.id)
  if (at <= 0) return list
  const [head] = list.splice(at, 1)
  return [head!, ...list]
}

/** The chats of a long list by their session; a list is replaced when it changes, never edited. */
const chatsBySession = new WeakMap<readonly BotChat[], Map<string, BotChat>>()

function storedChatOfSession(
  chats: readonly BotChat[] | undefined,
  sessionId: string,
): BotChat | undefined {
  if (!chats || chats.length < 64) return chats?.find((chat) => chat.sessionId === sessionId)
  let index = chatsBySession.get(chats)
  if (!index) {
    index = new Map()
    for (const chat of chats) {
      if (chat.sessionId && !index.has(chat.sessionId)) index.set(chat.sessionId, chat)
    }
    chatsBySession.set(chats, index)
  }
  return index.get(sessionId)
}

/** The chat whose session is `sessionId`, archived ones included. */
export function botChatOfSession(
  bot: Pick<Bot, 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'>,
  sessionId: string | null | undefined,
): BotChat | null {
  if (!sessionId) return null
  const stored = storedChatOfSession(bot.chats, sessionId)
  if (stored) return { ...stored }
  // A default chat the list does not have, or has without its session yet.
  if (sessionId !== bot.mainSessionId) return null
  return botChats(bot).find((chat) => chat.sessionId === sessionId) ?? null
}

/**
 * The originating chat of a request for historical source labels and search (archived chats
 * included). Only falls back to `botRequestChatSession` when the originating chat record is absent.
 */
export function botRequestSourceChat(
  bot: Pick<BotView, 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt' | 'chatPage'>,
  request: Pick<BotRequest, 'source'>,
): BotChat | null {
  if (request.source.kind === 'handoff') return null
  if (request.source.kind === 'main' && request.source.sessionId) {
    const origin = botChatOfSession(bot, request.source.sessionId)
    if (origin) return origin
  }
  const fallbackSessionId = botRequestChatSession(bot, request)
  return botChatOfSession(bot, fallbackSessionId)
}

/** Resolves the session ID of the chat shown on `bot`'s page, matching `BotWorkbench`. */
export function resolveShownBotChatSession(
  bot: Pick<Bot, 'id' | 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'> | undefined,
  chatShown: Readonly<Record<string, string>> | undefined,
): string | null {
  if (!bot) return null
  const openChats = botChats(bot).filter((item) => !item.archived)
  const shownId = chatShown?.[bot.id]
  if (shownId) {
    const matched = openChats.find((item) => item.id === shownId)
    if (matched) return matched.sessionId
  }
  return (openChats[0] ? openChats[0].sessionId : bot.mainSessionId) ?? null
}

/**
 * The chat session a request reports back to, asks in and delivers to: the open chat that handed
 * it out, or else the main chat (work from elsewhere, and work of a chat since archived). A chat
 * a view leaves out counts as open: a view carries the chats of all work still going on.
 * Cross-session handoff work answers the calling session through its handoff rather than any chat
 * of the target Bot, and a webhook's work stays on the webhook's page and in the Bot's work, so
 * both return `null`.
 */
export function botRequestChatSession(
  bot: Pick<BotView, 'chats' | 'mainSessionId' | 'createdAt' | 'chatPage'>,
  request: Pick<BotRequest, 'source'>,
): string | null {
  if (request.source.kind === 'handoff' || request.source.kind === 'webhook') return null
  const from = request.source.kind === 'main' ? request.source.sessionId : undefined
  const chat = botChatOfSession(bot, from)
  if (!chat && from && bot.chatPage?.open.before) return from
  return chat && !chat.archived ? chat.sessionId : bot.mainSessionId
}

/**
 * Whether a chat holds a group, or a private chat with someone other than the owner: each message
 * there runs at the access its sender has, in a turn of its own.
 */
export function isBotOutsideChat(
  chat: Pick<BotChat, 'kind' | 'channel'> | null | undefined,
): boolean {
  return chat?.kind === 'channel' && chat.channel?.direct !== true
}

const LEVEL_RANK: Record<BotGrantLevel, number> = { read: 0, write: 1, commands: 2, full: 3 }

/**
 * The highest level the owner may set for a chat. What others say in it runs at their own access,
 * turn by turn, so only an entry on hold keeps its chats to reading.
 */
export function botChatCeiling(
  bot: Pick<Bot, 'channels' | 'grantHolds'>,
  chat: Pick<BotChat, 'kind' | 'channel'> | null | undefined,
): BotGrantLevel {
  if (!isBotOutsideChat(chat)) return 'full'
  const { channelKey } = chat!.channel!
  return botGrantHold(bot, { kind: 'channel', channelKey }) ? 'read' : 'full'
}

/** The level a chat runs at, never above its ceiling. */
export function botChatLevel(
  bot: Pick<Bot, 'chatLevel' | 'channels' | 'grantHolds'>,
  chat: Pick<BotChat, 'level' | 'kind' | 'channel'> | null | undefined,
): BotGrantLevel {
  const ceiling = botChatCeiling(bot, chat)
  const level =
    chat?.level ??
    (isBotOutsideChat(chat) ? botChannelCeiling(bot, chat!.channel!.channelKey) : bot.chatLevel) ??
    DEFAULT_BOT_CHAT_LEVEL
  return LEVEL_RANK[level] <= LEVEL_RANK[ceiling] ? level : ceiling
}

/** Harnesses whose every tool call Kettu answers inside a Bot's level; others ask the user. */
export const BOT_GATED_HARNESSES: ReadonlySet<string> = new Set(['claude-code', 'codex', 'pi'])

/**
 * 判断该 Bot 对话是否默认继承目标智能体的全局默认权限模式（`settings.startModes[agentId]`）：
 * 仅当为个人对话（非外部渠道、非外部群聊），且对话自身与 Bot 均未显式固定权限级别时才继承。
 */
export function shouldBotChatInheritAgentStartMode(
  bot: Pick<Bot, 'chatLevel'>,
  chat: Pick<BotChat, 'kind' | 'level' | 'channel'> | null | undefined,
): boolean {
  if (chat?.kind === 'channel' || isBotOutsideChat(chat)) return false
  return chat?.level === undefined && bot.chatLevel === undefined
}

function botWorkflowPermissionOfLevel(level: BotGrantLevel): WorkflowPermissionMode {
  if (level === 'full') return 'full-access'
  if (level === 'commands') return 'auto'
  if (level === 'write') return 'accept-edits'
  return 'ask'
}

function botScopeLevelOfGrant(level: BotGrantLevel): PermissionScope['level'] {
  if (level === 'read') return 'read'
  if (level === 'write') return 'edit'
  return 'commands'
}

/**
 * 解析未启动 Bot 对话输入框中应展示的原生权限模式值，使其与后端 `createBotMainSession` 的实际启动模式完全一致，
 * 避免首条消息发出后权限胶囊发生跳变：
 * 1. 用户在空输入框手动选择的 `explicitMode`（受外部群聊上限约束）优先级最高；
 * 2. 个人对话且未显式固定 `chat.level` / `bot.chatLevel` 时，继承「设置 › 智能体」中的 `agentStartMode`
 *    （若为分级 Harness 的满权限模式但当前宿主禁用了完全访问选项，则与后端一致安全收口为最高非满权限模式）；
 * 3. 其余场景按 `botChatLevel(bot, chat)` 与后端 `configureBotLevel` / `botChatLevelPlan` 对齐映射；
 * 4. 均未命中时回退至 `fallbackValue`。
 */
export function resolveBotEmptyPermissionMode(params: {
  agentId: AgentId
  bot: Pick<Bot, 'chatLevel' | 'channels'>
  chat: Pick<BotChat, 'kind' | 'level' | 'channel'> | null | undefined
  choices: readonly { value: string }[]
  explicitMode?: string | null
  agentStartMode?: string | null
  fallbackValue: string
}): string {
  const { agentId, bot, chat, choices, explicitMode, agentStartMode, fallbackValue } = params
  const harness = harnessOf(agentId)
  const ranked = isRankedHarness(harness)
  const outside = isBotOutsideChat(chat)
  const ceiling = botChatCeiling(bot, chat)
  const hasChoice = (value: string): boolean => choices.some((choice) => choice.value === value)
  const findChoice = (pred: (value: string) => boolean): string | null =>
    choices.find((choice) => pred(choice.value))?.value ?? null

  const syntheticModeConfig: ConfigOption[] = [
    {
      id: modeOptionIdFor(agentId) ?? 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: fallbackValue,
      choices: choices.map((choice) => ({ value: choice.value, name: choice.value })),
    },
  ]
  const offersFullAccess = choices.some((choice) => isFullAccessMode(choice.value))

  // 1. 用户在空输入框手动选择的原生权限模式（外部群聊仍受入口上限约束）。
  const trimmedExplicit = typeof explicitMode === 'string' ? explicitMode.trim() : ''
  if (trimmedExplicit.length > 0) {
    const normalizedExplicit = ranked
      ? normalizeModeAlias(harness, trimmedExplicit)
      : trimmedExplicit
    if (
      hasChoice(normalizedExplicit) &&
      (!outside || botModeAllowedByCeiling(agentId, normalizedExplicit, ceiling))
    ) {
      return normalizedExplicit
    }
  }

  // 2. 个人对话未固定 Bot/对话级别时，继承目标智能体的全局默认权限模式。
  if (shouldBotChatInheritAgentStartMode(bot, chat)) {
    const trimmedStart = typeof agentStartMode === 'string' ? agentStartMode.trim() : ''
    if (trimmedStart.length > 0) {
      const normalizedStart = ranked ? normalizeModeAlias(harness, trimmedStart) : trimmedStart
      if (hasChoice(normalizedStart)) {
        return normalizedStart
      }
      if (ranked && isFullAccessMode(normalizedStart) && !offersFullAccess) {
        const clamped = resolveWorkflowStepPermission({
          policy: { source: 'explicit', level: 'full-access' },
          targetAgentId: agentId,
          targetConfig: syntheticModeConfig,
          allowFullAccess: false,
        }).mode?.value
        if (clamped && hasChoice(clamped)) return clamped
      }
    }
  }

  // 3. 回退到 Bot 对话级别，与后端 configureBotLevel / botChatLevelPlan 完全对齐。
  const level = botChatLevel(bot, chat)
  if (level === 'full') {
    const full = findChoice((value) => isFullAccessMode(value))
    if (full) return full
    if (ranked) {
      const clamped = resolveWorkflowStepPermission({
        policy: { source: 'explicit', level: 'full-access' },
        targetAgentId: agentId,
        targetConfig: syntheticModeConfig,
        allowFullAccess: false,
      }).mode?.value
      if (clamped && hasChoice(clamped)) return clamped
    }
  } else if (BOT_GATED_HARNESSES.has(harness)) {
    const asking = askingModeForScope(agentId, botScopeLevelOfGrant(level))
    if (asking && hasChoice(asking)) return asking
  } else if (ranked) {
    const mapped = resolveWorkflowStepPermission({
      policy: { source: 'explicit', level: botWorkflowPermissionOfLevel(level) },
      targetAgentId: agentId,
      targetConfig: syntheticModeConfig,
      allowFullAccess: offersFullAccess,
    }).mode?.value
    if (mapped && hasChoice(mapped)) return mapped
  } else {
    const asking = askingModeForScope(agentId, botScopeLevelOfGrant(level))
    if (asking && hasChoice(asking)) return asking
    const fallbackMapped =
      level === 'commands'
        ? findChoice(
            (v) => v === 'auto' || v === 'agent' || v === 'workspace-write' || v === 'build',
          )
        : level === 'write'
          ? findChoice(
              (v) =>
                v === 'accept-edits' ||
                v === 'acceptEdits' ||
                v === 'workspace-write' ||
                v === 'edit' ||
                v === 'build',
            )
          : findChoice((v) => v === 'default' || v === 'read-only' || v === 'ask' || v === 'plan')
    if (fallbackMapped) return fallbackMapped
  }

  return fallbackValue
}

/**
 * The open chat a channel conversation holds: the one of the plugin's key when it gave one, else the
 * platform chat's own. A Bot has one connection per channel, so the channel and either of them name
 * it, across a bot reconnected under a new connection.
 */
export function botChannelChat(
  bot: Pick<Bot, 'chats' | 'mainSessionId' | 'createdAt'>,
  where: { channelKey: string; chatId: string; key?: string | null; direct?: boolean },
): BotChat | null {
  const { channelKey, chatId, key, direct } = where
  let found: BotChat | null = null
  for (const chat of bot.chats ?? []) {
    const { kind, archived, channel } = chat
    if (kind !== 'channel' || archived || channel?.channelKey !== channelKey) continue
    // The owner's own private chat is never one that someone else wrote in before.
    if (direct !== undefined && (channel.direct === true) !== direct) continue
    const same = key ? channel.key === key : channel.key === undefined && channel.chatId === chatId
    if (same && (!found || chat.updatedAt > found.updatedAt)) found = chat
  }
  return found
}

function cleanChatText(value: unknown, max: number): string {
  return typeof value === 'string' ? cutText(value.trim(), max) : ''
}

function parseBotChatChannel(raw: unknown): BotChatChannel | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const channelKey = cleanChatText(o.channelKey, 200)
  const chatId = cleanChatText(o.chatId, 200)
  if (!channelKey || !chatId) return null
  const connectionId = cleanChatText(o.connectionId, 200)
  const topicId = cleanChatText(o.topicId, 200)
  const chatTitle = cleanChatText(o.chatTitle, BOT_CHAT_TITLE_CHARS)
  const key = cleanChatText(o.key, BOT_CHANNEL_KEY_CHARS)
  const keyTitle = key ? cleanChatText(o.keyTitle, BOT_CHAT_TITLE_CHARS) : ''
  return {
    channelKey,
    chatId,
    ...(connectionId ? { connectionId } : {}),
    ...(topicId ? { topicId } : {}),
    ...(chatTitle ? { chatTitle } : {}),
    ...(o.direct === true ? { direct: true as const } : {}),
    ...(o.person === true && o.direct !== true ? { person: true as const } : {}),
    ...(key ? { key } : {}),
    ...(keyTitle ? { keyTitle } : {}),
  }
}

/** One stored chat, checked; null when it cannot be read. */
export function parseBotChat(raw: unknown): BotChat | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (typeof o.id !== 'string' || o.id.length === 0 || o.id.length > 64) return null
  if (!isBotChatKind(o.kind)) return null
  const time = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
  const channel = o.kind === 'channel' ? parseBotChatChannel(o.channel) : null
  if (o.kind === 'channel' && !channel) return null
  const external = parseExternalChatRef(o.external)
  const createdAt = time(o.createdAt)
  const title = cleanChatText(o.title, BOT_CHAT_TITLE_CHARS)
  return {
    id: o.id,
    kind: o.kind,
    sessionId: typeof o.sessionId === 'string' && o.sessionId.length > 0 ? o.sessionId : null,
    title,
    ...(o.titleManuallySet === true ? { titleManuallySet: true as const } : {}),
    ...(title && o.titlePlaceholder === true && o.titleManuallySet !== true
      ? { titlePlaceholder: true as const }
      : {}),
    archived: o.archived === true,
    createdAt,
    updatedAt: Math.max(createdAt, time(o.updatedAt)),
    ...(isBotGrantLevel(o.level) ? { level: o.level } : {}),
    ...(channel ? { channel } : {}),
    ...(external ? { external } : {}),
  }
}

/**
 * 规范化持久化的对话列表：去重损坏/重复的对话与会话 ID，支持所有对话（含历史 main）归档与动态默认。
 * 仅在没有未归档对话或存在悬空 mainSessionId 时补齐空白默认槽位。
 */
export function normalizeBotChats(
  raw: unknown,
  bot: Pick<Bot, 'mainSessionId' | 'defaultChatId' | 'createdAt'>,
): BotChat[] {
  const parsed = Array.isArray(raw) ? raw.map(parseBotChat) : []
  const seenIds = new Set<string>()
  const seenSessions = new Set<string>()
  const valid: BotChat[] = []
  let hasMain = false
  for (const chat of parsed) {
    if (!chat || seenIds.has(chat.id)) continue
    if (chat.kind === 'main') {
      if (hasMain) continue
      hasMain = true
      // 归档默认对话时会转为 kind:'user'，因此磁盘上出现 archived:true 的 main 属于旧脏数据，按活跃 main 恢复。
      const synced: BotChat = {
        ...chat,
        archived: false,
        sessionId:
          bot.defaultChatId && bot.defaultChatId !== chat.id
            ? chat.sessionId
            : (bot.mainSessionId ?? chat.sessionId),
      }
      if (synced.sessionId) {
        if (seenSessions.has(synced.sessionId)) continue
        seenSessions.add(synced.sessionId)
      }
      seenIds.add(synced.id)
      valid.push(synced)
      continue
    }
    if (chat.sessionId) {
      if (
        chat.sessionId === bot.mainSessionId &&
        !bot.defaultChatId &&
        !valid.some((c) => c.id === chat.id)
      ) {
        // 允许 user 对话作为默认对话持有 mainSessionId（仅防重复）
      }
      if (seenSessions.has(chat.sessionId)) continue
      seenSessions.add(chat.sessionId)
    }
    seenIds.add(chat.id)
    valid.push(chat)
  }
  return botChats({
    chats: valid,
    mainSessionId: bot.mainSessionId,
    defaultChatId: bot.defaultChatId,
    createdAt: bot.createdAt,
  })
}

/** Bot configuration persisted in <userData>/bots/<botId>/bot.json. */
export interface Bot extends BotToolFields, BotTemplateFields {
  id: string
  name: string
  /** Unique lowercase handle used for @mentions and external channel routing. */
  handle: string
  description: string
  /** The description was emptied on purpose, so a new role does not fill it. */
  descriptionCleared?: true
  avatar: BotAvatar
  /** Harness / Agent driving the Bot's isolated main conversation. */
  agentId: AgentId
  /** The account at another service whose assistant answers instead of an agent. */
  external?: ExternalBotAccount
  model: string | null
  effort: string | null
  /** What the Bot may touch: projects, folders, whole computers and SSH servers, each at a level. */
  grants: BotGrant[]
  /** Authorizations an update raised, each waiting for the user to confirm it once. */
  grantHolds?: BotGrantHold[]
  limits: BotLimits
  /** External channels attached to this Bot (Telegram, Feishu, GitHub). */
  channels?: BotChannelsConfig
  /** Webhook entries; their secrets stay in the key store. */
  webhooks?: BotWebhook[]
  paused: boolean
  /** 当前默认对话的 session ID（自动镜像 defaultChatId 对应对话）；未发消息时为 null。 */
  mainSessionId: string | null
  /** 当前默认接收 @mention 与外部回报的对话 ID；缺省时由 botDefaultChat 自动推算。 */
  defaultChatId?: string | null
  /**
   * Bot 的全部对话列表，当前默认对话排在首位。
   */
  chats?: BotChat[]
  /** The level new chats start at; absent lets personal chats follow each agent's global default permission mode (or `DEFAULT_BOT_CHAT_LEVEL` when unset). */
  chatLevel?: BotGrantLevel
  /** Which notifications it shows; absent means all of them. */
  notify?: BotNotify
  /** Hand-offs from other Bots and privacy; absent means the defaults. */
  collab?: BotCollab
  /** Whether project work sessions appear under their projects in the sidebar; defaults to true when absent. */
  showWorkInProjects?: boolean
  /** Cross-device config sync mode; absent defaults to `'single_host'`. */
  syncMode?: BotSyncMode
  /** Monotonic timestamp (ms) set when this host explicitly took over or moved in this Bot. */
  homeClaimedAt?: number
  /** Present when another computer explicitly took over this single-host Bot while this host was away. */
  relocatedTo?: BotRelocationInfo
  /** When ROLE.md was last changed; absent on a Bot saved before it was recorded. */
  roleChangedAt?: number
  /** Persisted unread flag set when background work completes while this Bot is not viewed. */
  unread?: boolean
  /** Provenance record of which Bot or session created this Bot, when, and at which request. */
  createdBy?: BotCreatedBy
  /** Persisted timestamp (ms) of the last work received or performed by this Bot. */
  lastWorkAt?: number
  /**
   * Timestamp (ms) when the user dismissed an idle-Bot reminder for this Bot. Kept so it is not
   * flagged again until it performs new work and goes idle for 30 days again.
   */
  idleDismissedAt?: number
  createdAt: number
  updatedAt: number
}

/** Full Bot view sent to clients, combining bot.json, ROLE.md and live aggregate counts. */
export interface BotView extends Bot {
  /** For an external Bot, how its account does. */
  externalState?: ExternalBotState
  roleMarkdown: string
  /** ROLE.md 磁盘内容的 SHA-256 十六进制哈希，供客户端与工具写回时进行冲突保护。 */
  roleHash?: string
  /** Computers and projects derived from `grants` for clients that still read the host list. */
  authorizedHosts: BotAuthorizedHost[]
  /** Always 'ask': a missing grant shows a card. */
  unassignedTargetPolicy: BotUnassignedTargetPolicy
  targetMode: BotTargetMode
  targets: BotTargetRef[]
  /** Highest project-level grant as a scope, for clients that still show one. */
  scope: PermissionScope
  /** 'full-access' when any project, folder or computer grant is at full access. */
  ownerPermissionMode?: WorkflowPermissionMode | null
  status: BotStatus
  /** Whether this Bot has unseen completed work (main reply or dispatched task) since last opened. */
  unread: boolean
  /** Whether some of its work failed and the user has not seen that; absent from older hosts. */
  workFailed?: boolean
  /** Unarchived requests currently active or waiting for user approval. */
  activeCount: number
  /** Requests requiring user approval or attention after failure. */
  needsYouCount: number
  /** Local pending dispatches waiting for an offline target host to reconnect. */
  pendingHostCount: number
  /** Dispatches initiated today on the local calendar day. */
  todayCount: number
  /** Number of entries in this Bot's dedicated memory layer. */
  memoryCount: number
  lastActivityAt: number | null
  /**
   * What a webhook entry's address starts with, its id following; null when neither an account
   * (official connectors) nor a webhook-capable self-hosted relay is active.
   */
  webhookBaseUrl?: string | null
  /** Which relay carries this Bot's webhooks (`official` or `own-relay`); absent from older hosts. */
  webhookSource?: 'official' | 'own-relay' | null
  /** Set when a self-hosted relay is active without official cloud but does not advertise `webhooks`. */
  webhookUnavailable?: 'own_relay_upgrade_required' | null
  /** What `chats` leaves out; absent from hosts that send every chat. */
  chatPage?: BotChatPage
  /** The latest calls of its webhook entries, the newest first; absent from older hosts. */
  webhookDeliveries?: BotWebhookDelivery[]
  /** Its webhooks without a limit that got many calls in one minute within the last day. */
  webhookBursts?: BotWebhookBurst[]
  /** Group replies kept for the owner to send; absent from hosts that predate them. */
  channelReplies?: BotChannelReplyWait[]
  /**
   * Jobs handed along a chain this Bot is on, still running or ended in the last week, the
   * newest first; absent from hosts that predate them.
   */
  handoffs?: BotHandoffView[]
  /** Cards in its sessions asking for something it has no grant for; absent from older hosts. */
  grantAsks?: BotGrantAsk[]
  /** What came from a channel or a webhook while it was paused, the newest first. */
  pausedCalls?: BotPausedCall[]
}

/** How long a call turned away while a Bot was paused stays listed. */
export const BOT_PAUSED_CALL_KEEP_MS = 24 * 60 * 60_000

/** The most calls turned away while paused that a Bot keeps. */
export const BOT_PAUSED_CALLS_KEPT = 20

/** A message on a channel or a webhook call a paused Bot turned away, telling the caller so. */
export interface BotPausedCall {
  id: string
  at: number
  source: 'channel' | 'webhook'
  /** The channel it came on; absent for a webhook. */
  channelKey?: string
  /** The channel's or the webhook entry's name. */
  title: string
  /** The group it came from; null for a private chat or a webhook. */
  chatTitle: string | null
  /** What was asked, cut short; empty for a webhook. */
  text: string
}

/** A card in one of a Bot's sessions that asks for a project or computer it has no grant for. */
export interface BotGrantAsk {
  sessionId: string
  entryId: string
  /** The project asked for; null for a whole computer. */
  projectName: string | null
  /** The computer asked for (null for the Bot's home host); absent for SSH asks or older hosts. */
  hostId?: string | null
  hostName: string
  level: BotGrantLevel
  /** When the card stops waiting. */
  expiresAt: number
  /** True when this card asks to register an unregistered local folder as a sidebar project. */
  registerProjectOnly?: true
  /** True when this card asks to unregister one or more registered local sidebar projects. */
  unregisterProjectOnly?: true
  /** Number of projects proposed for unregistration when `unregisterProjectOnly` is true. */
  unregisterProjectCount?: number
  /** Existing exact same-path permanent folder grant level when migrating to a project grant. */
  existingFolderGrantLevel?: BotGrantLevel
  /** An ask to hand work to another Bot instead, `hostName` being its handle. */
  handoff?: BotHandoffAsk
  /** An ask for an SSH server instead, `hostName` being its endpoint. */
  ssh?: { alias: string; level: BotSshGrantLevel }
}

/** The most characters of a reply Kettu sends back to a chat channel. */
export const BOT_CHANNEL_REPLY_CHARS = 20_000

/** A group chat's reply kept for the owner to send, listed under Needs you in the Bot's tasks. */
export interface BotChannelReplyWait {
  id: string
  /** The Bot chat it waits in, its session and its card there. */
  chatId: string
  sessionId: string
  entryId: string
  channelKey: string
  /** The group's name. */
  chatTitle: string
  createdAt: number
}

/** Payload for creating a new Bot. */
export interface BotDraft extends BotToolFields, BotTemplateFields {
  name: string
  handle?: string
  description?: string
  avatar?: BotAvatar
  agentId: AgentId
  model?: string | null
  effort?: string | null
  grants?: BotGrant[]
  /** @deprecated Converted to grants at the scope level when `grants` is absent. */
  authorizedHosts?: BotAuthorizedHost[]
  unassignedTargetPolicy?: BotUnassignedTargetPolicy
  targetMode?: BotTargetMode
  targets?: BotTargetRef[]
  scope?: PermissionScope
  ownerPermissionMode?: WorkflowPermissionMode | null
  limits?: Partial<BotLimits>
  channels?: BotChannelsConfig
  roleMarkdown?: string
  createdBy?: BotCreatedBy
  /** The level new chats start at. */
  chatLevel?: BotGrantLevel
  /** Whether project work sessions appear under their projects in the sidebar; defaults to true. */
  showWorkInProjects?: boolean
  /** Cross-device config sync mode; defaults to `'single_host'`. */
  syncMode?: BotSyncMode
}

/** Partial update payload for an existing Bot. */
export interface BotChanges {
  /** What it carries of its own, changed item by item. */
  toolsEdit?: BotToolsEdit
  /** Whether it also takes what is installed on the computer for all sessions. */
  installedTools?: boolean
  name?: string
  handle?: string
  description?: string
  avatar?: BotAvatar
  agentId?: AgentId
  model?: string | null
  effort?: string | null
  grants?: BotGrant[]
  /** @deprecated Converted to grants at the scope level when `grants` is absent. */
  authorizedHosts?: BotAuthorizedHost[]
  unassignedTargetPolicy?: BotUnassignedTargetPolicy
  targetMode?: BotTargetMode
  targets?: BotTargetRef[]
  scope?: PermissionScope
  ownerPermissionMode?: WorkflowPermissionMode | null
  limits?: Partial<BotLimits>
  channels?: BotChannelsConfig
  roleMarkdown?: string
  /** 写入 ROLE.md 时的预期基准内容 SHA-256 哈希；与磁盘现状不一致时拒绝覆盖。 */
  expectedRoleHash?: string
  paused?: boolean
  /** The level new chats start at; chats already open keep theirs. Null clears any Bot-specific pin so personal chats follow each agent's global default permission mode. */
  chatLevel?: BotGrantLevel | null
  /** The switches given replace the kept ones. */
  notify?: Partial<BotNotify>
  /** The collaboration switches given replace the kept ones. */
  collab?: Partial<BotCollab>
  /** Whether project work sessions appear under their projects in the sidebar; true restores the default. */
  showWorkInProjects?: boolean
  /** Cross-device config sync mode (`'single_host'` or `'replica'`). */
  syncMode?: BotSyncMode
}

/** Lifecycle status of a single Bot dispatch / offline pending request. */
export type BotRequestStatus =
  | 'received'
  | 'queued'
  | 'waiting_host'
  | 'running'
  | 'waiting_user'
  /** Paused by `stop_session(cascade: false)`: idle and resumable via follow-up or mode switch. */
  | 'paused'
  /** Waited too long for the user's answer: its slot was given up, its card is still open. */
  | 'approval_timeout'
  | 'delivered'
  | 'failed'
  | 'cancelled'
  | 'expired'

/** Whether a local Bot work session's owning request is still active, ended, or not known yet. */
export type BotWorkRequestState = 'active' | 'terminal' | 'unknown'

/** How long work may wait for the user's answer before it gives its slot up. */
export const BOT_APPROVAL_RELEASE_MS = 30 * 60_000

/** How long the card of work that gave its slot up stays open before the work expires. */
export const BOT_APPROVAL_EXPIRE_MS = 24 * 60 * 60_000

/** How long an item in the temporary part of a Bot's space stays after the last change in it. */
export const BOT_SPACE_TEMP_KEEP_MS = 7 * 24 * 60 * 60_000

/** How long a request waits in line before it expires without its turn. */
export const BOT_QUEUE_EXPIRE_MS = 24 * 60 * 60_000

export const BOT_WORKING_STATUSES: ReadonlySet<BotRequestStatus> = new Set([
  'received',
  'queued',
  'running',
  'waiting_user',
])

export const BOT_TERMINAL_STATUSES: ReadonlySet<BotRequestStatus> = new Set([
  'delivered',
  'failed',
  'cancelled',
  'expired',
])

/**
 * Whether work counts toward its Bot's daily limit and today's count: work that ended without
 * ever starting, such as work cancelled while it waited in line, does not.
 */
export function countsTowardBotDailyLimit(
  request: Pick<BotRequest, 'startedAt' | 'status'>,
): boolean {
  return request.startedAt !== null || !BOT_TERMINAL_STATUSES.has(request.status)
}

/** Whether work is paused after a plan usage limit with automatic continuation scheduled. */
export function isBotRequestWaitingLimit(
  request: Pick<BotRequest, 'status' | 'continuesAt'>,
): boolean {
  return (
    request.status === 'running' &&
    typeof request.continuesAt === 'number' &&
    Number.isFinite(request.continuesAt)
  )
}

/**
 * Whether work holds one of its Bot's concurrent slots: it runs, or waits for the user's answer
 * without having given its slot up yet (work that did is `approval_timeout` or queued again).
 * Work paused waiting for a plan usage limit to reset gives up its slot until it continues.
 */
export function holdsBotSlot(request: Pick<BotRequest, 'status' | 'continuesAt'>): boolean {
  return (
    (request.status === 'running' && !isBotRequestWaitingLimit(request)) ||
    request.status === 'waiting_user'
  )
}

/** All possible request origins for Bot dispatches and isolated external threads. */
export type BotRequestSourceKind =
  'main' | 'mention' | 'handoff' | 'channel' | 'routine' | 'webhook'

/** Trigger provenance attached to a BotRequest for routing, UI badges and reply delivery. */
export interface BotRequestSource extends RoutineRequestSource {
  kind: BotRequestSourceKind
  /** Originating normal session and host when triggered via @Bot mention or handoff. */
  sessionId?: string
  hostId?: string | null
  /** Plugin Bot channel key (`plugin:<pluginId>:<channelId>`) when kind === 'channel'. */
  channelKey?: string
  /** Display title of the originating channel plugin for UI badges. */
  channelTitle?: string
  /** Short badge label (e.g. TG, FS, GH, WS) supplied by the channel plugin. */
  channelShortLabel?: string
  /** Platform delivery/callback reference echoed back to the plugin on reply. */
  deliveryId?: string | null
  /** External chat, room, or repository identifier. */
  chatId?: string
  /** The platform's thread the reply goes back to (topic, root_id, issue/PR number); null for DM. */
  threadId?: string | null
  /** What the plugin says the work is about: messages with the same key go on in its session. */
  key?: string
  /** External message or comment ID used for reply threading. */
  messageId?: string | null
  /** The ID the channel gave the shared app's message it works on, so none is taken twice. */
  inboundId?: string
  /** Human-readable sender or thread label (display only; never used for auth). */
  senderLabel?: string | null
  /** The webhook entry a call came to when kind === 'webhook'. */
  webhookId?: string
  /** The caller's `X-Kettu-Key`: later calls with the same key join this work while it is open. */
  webhookKey?: string | null
  /** The hand-off a job handed in through the tools serves, when kind === 'handoff'. */
  handoffId?: string
  /** What someone outside asked, or a webhook's instruction, for the notice in the main chat. */
  asked?: string
  /** What whoever asked from outside may do; its reports are answered at the same access. */
  access?: BotTurnAccess
  /** The role whoever asked has on their channel. */
  role?: string
  /** Where they asked in a chat of the Bot's, whose answer goes back there. */
  askedIn?: BotAskedIn
  /** Optional external link (e.g. issue, PR, or chat thread URL). */
  externalUrl?: string | null
  /** Timestamp when the final summary was posted back to the external channel. */
  repliedAt?: number | null
}

/** Maximum number of authorized root paths enforced on a single remote Bot dispatch. */
export const BOT_MAX_AUTHORIZED_ROOTS = 32

/** Maximum number of excluded prior remote session IDs retained on a single Bot request. */
export const BOT_MAX_IGNORED_REMOTE_SESSIONS = 64

const BOT_IGNORED_REMOTE_SESSION_ID_MAX_CHARS = 256

/**
 * Normalizes excluded prior remote session IDs from storage or runtime input: trims entries,
 * drops non-strings, blanks, and oversized values, deduplicates keeping the latest occurrence
 * order, and caps at `BOT_MAX_IGNORED_REMOTE_SESSIONS` (retaining the newest entries). Returns
 * `undefined` when empty so requests with no ignored sessions omit the field.
 */
export function normalizeIgnoredRemoteSessionIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const kept: string[] = []
  const seen = new Set<string>()
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const item = raw[i]
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.length > BOT_IGNORED_REMOTE_SESSION_ID_MAX_CHARS || seen.has(trimmed)) {
      continue
    }
    seen.add(trimmed)
    kept.push(trimmed)
    if (kept.length >= BOT_MAX_IGNORED_REMOTE_SESSIONS) break
  }
  if (kept.length === 0) return undefined
  kept.reverse()
  return kept
}

/** Appends a replaced remote session ID to a request's excluded list, deduplicated and bounded. */
export function appendIgnoredRemoteSessionId(
  existing: readonly string[] | undefined,
  sessionId: string,
): string[] | undefined {
  const clean = sessionId.trim()
  if (!clean || clean.length > BOT_IGNORED_REMOTE_SESSION_ID_MAX_CHARS) {
    return normalizeIgnoredRemoteSessionIds(existing)
  }
  return normalizeIgnoredRemoteSessionIds([...(existing ?? []), clean])
}

/** Single work dispatch / offline pending item recorded in the Home Host ledger. */
export interface BotRequest {
  id: string
  /** The Bot's skills and servers the target computer does not have, so the work went without. */
  missingTools?: string[]
  botId: string
  title: string
  prompt: string
  source: BotRequestSource
  /** Target computer ID; null means the local Home Host. */
  targetHostId: string | null
  targetHostName: string
  targetPlatform: Platform
  projectPath: string
  projectName: string
  /** True when dispatched to a Bot-only extra folder rather than a registered sidebar project. */
  extraFolder?: boolean
  /** Access level of the extra folder when `extraFolder` is true. */
  folderAccess?: BotFolderAccess
  /**
   * Authorized remote grant roots whose realpath must contain `projectPath` on the target host
   * when dispatching to a remote subdirectory of a granted project or folder.
   */
  authorizedRoots?: string[]
  /** True when the work runs in the Bot's own folder on its home computer, not in a project. */
  workspace?: true
  /** The work in the Bot's own folder that started this work; its outcome goes back there. */
  parentRequestId?: string
  /** True when this work was dispatched to fulfill a handoff. */
  handedOff?: true
  /** The session that asked for it came through a channel then, which nothing may tell later. */
  fromChannel?: true
  /** Someone who may only ask wrote into this work on another computer. */
  askedByOthers?: true
  /** The hand-off's chain when this work serves one: Bots already on it cannot be handed it. */
  handoffChain?: string[]
  /** Set when the handed work began with the user's own Routine or outside, not in person. */
  handoffOrigin?: Exclude<BotWorkOrigin, 'owner'>
  agentId: AgentId
  model: string | null
  /** Reasoning effort the work session starts with; absent to keep the agent's own. */
  effort?: string | null
  scope: PermissionScope
  /** Effective permission tier granted for owner-initiated dispatches (null for scope-gated). */
  permissionMode?: WorkflowPermissionMode | null
  /** Level the work session runs at: the lower of its grant and its entry's ceiling. */
  level?: BotGrantLevel
  /** True when the user allowed this target just this once from a card. */
  once?: true
  /** Optional explicit permission mode passed from `start_session(mode: ...)` after clamping. */
  requestedMode?: string | null
  /** Optional speed tier forwarded from `start_session(service_tier: ...)`. */
  serviceTier?: string | null
  /** Optional explicit role reference forwarded from `start_session(role: ...)`. */
  role?: string | null
  /** Placement/visibility of this work session (`bot_private` or `project`); absent inherits Bot default. */
  visibility?: BotWorkVisibility
  worktree: boolean
  /** Optional explicit sub-repository paths or names selected for a multi-repo worktree. */
  repositories?: string[]
  /** Optional explicit base branch/ref requested via `start_session(baseBranch: ...)`. */
  baseBranch?: string
  /** The last time the user sent the session on over there, by that computer's clock, seen here. */
  remoteResumedAt?: number
  /** Source base branch the created worktree was actually cut from (e.g. `dev`), persisted for delivery. */
  worktreeBase?: string | null
  branch: string | null
  /** Real session ID created on the target host once dispatched. */
  sessionId: string | null
  /**
   * Previously bound remote session IDs replaced by an explicit retry/restart so startup and
   * waiting-host reconciliation never re-adopt an abandoned remote attempt after a restart.
   */
  ignoredRemoteSessionIds?: string[]
  status: BotRequestStatus
  /** Latest outcome summary or completion snippet. */
  summary: string | null
  error: string | null
  /** Why `error`, which names a computer, came about: those outside are told only this. */
  errorCause?: { cause: BotRequestCause; error: string }
  /** Whether the user has seen that it failed; absent while it has not, and from older hosts. */
  failureSeen?: boolean
  /** Idempotency deduplication key (e.g. external channel delivery or issue key). */
  dedupKey: string | null
  createdAt: number
  updatedAt: number
  startedAt: number | null
  endedAt: number | null
  archivedAt: number | null
  /** Time the work session spent working, for the time limit; waits for the user or a computer do not count. */
  workedMs?: number
  /** When it started waiting for its computer to come online; it expires a day later. */
  waitingSince?: number
  /** When it last started waiting for the user's answer; it gives its slot up 30 minutes later. */
  waitingUserSince?: number
  /** When the card it waits on was raised; the work expires a day later if nobody answers. */
  askedAt?: number
  /** When it gave its slot up waiting for an answer; set until it carries on. */
  releasedAt?: number
  /** When its computer went away while it worked, until that is settled on reconnect. */
  cutAt?: number
  /** When its work session plans to continue after a plan usage limit resets; set while waiting. */
  continuesAt?: number
  /** When its computer came back after `cutAt`; a failure soon after still counts as the cut. */
  reconnectedAt?: number
  /** How many times in a row its computer cut it off before it got any further. */
  interruptions?: number
  /** Kettu's prompt to go on, sent to its session on another computer, until that is answered. */
  resume?: BotPendingResume
  /** The first attempt's request id when this redoes earlier work (a retry or another review round). */
  taskId?: string
  /** Which attempt of its task this is, from 2; absent for a first attempt. */
  attempt?: number
  /** The later attempt that replaced this one; only the latest attempt counts as the result. */
  supersededBy?: string
  /**
   * Earlier work it waits for, while queued: it takes no slot until that work is done, and fails
   * if that work ends without being done. Cleared once the wait is over.
   */
  waitsFor?: string
  /**
   * Set when `waitsFor` is the work changing files in the same folder that has no worktree: it
   * goes once that work ends, done or not.
   */
  waitsForWriter?: true
  /** When it last joined the line; it expires a day later without its turn. */
  queuedSince?: number
  /** Its place in line when the user moved it to the front; absent means when it came in. */
  queueAt?: number
  /** Set when it changes files in its folder itself, without a worktree of its own. */
  inPlace?: true
  /** Set when the Bot asked to work on a Git project's current branch and the project lets it. */
  currentBranch?: true
  /** Concise label of the pending escalated request waiting on the user (for sidebar subtitle). */
  waitingTitle?: string | null
  /** Entry id of the escalated `bot_work_request` card, while waiting. */
  escalatedEntryId?: string | null
  /** The chat session that card is in: the chat the work came from, or else the main chat. */
  escalatedSessionId?: string | null
  /** The chat session its notice and delivery cards are in, whichever chat is the main one later. */
  cardSessionId?: string
  /** How its code change is delivered, once its work session checked it and reported. */
  delivery?: BotDelivery
}

/**
 * Whether a Bot work request has ended and may be permanently deleted along with its work
 * session(s). Queued, running, waiting, approval-pending, or actively delivering requests stay
 * protected.
 */
export function canDeleteBotRequest(request: Pick<BotRequest, 'status' | 'delivery'>): boolean {
  if (!BOT_TERMINAL_STATUSES.has(request.status)) return false
  if (request.delivery?.steps?.some((step) => step.state === 'running')) return false
  return true
}

/**
 * Whether a user may manually delete an archived session from Settings > Archived sessions.
 * Non-Bot-work sessions follow regular deletion rules; Bot work sessions require both archived
 * state and finished execution (no active turn, pending sub-work, pending permissions, or active
 * Bot request).
 */
export function canUserDeleteBotWorkSession(
  session: {
    origin?: string
    bot?: { role?: string } | null
    status?: string
    archivedAt?: number | null
    workPending?: boolean
    permissionCount?: number
  },
  linkedRequest?: Pick<BotRequest, 'status' | 'delivery'> | null,
): boolean {
  if (!isBotWorkSession(session)) return true
  if (!session.archivedAt) return false
  if (
    isWorkingSessionStatus(session.status) ||
    session.workPending === true ||
    (session.permissionCount ?? 0) > 0
  ) {
    return false
  }
  if (linkedRequest && !canDeleteBotRequest(linkedRequest)) return false
  return true
}

/** Whether a session is a Bot-owned work session (read-only to the user). */
export function isBotWorkSession(
  session: { origin?: string; bot?: { role?: string } | null } | null | undefined,
): boolean {
  return Boolean(session && (session.origin === 'bot_work' || session.bot?.role === 'work'))
}

/**
 * Whether a linked Bot work request is still actively executing or awaiting approval, so its
 * work session must stay protected from user-initiated archiving.
 */
export function isActiveBotRequest(
  request: Pick<BotRequest, 'status' | 'archivedAt'> | null | undefined,
): boolean {
  if (!request || request.archivedAt !== null) return false
  return (
    request.status === 'received' ||
    request.status === 'running' ||
    request.status === 'waiting_user'
  )
}

/** 判断一条 Bot 工作请求是否正处于等待用户审批状态（含审批超时释放槽位但卡片仍开启的情形）。 */
export function isBotRequestAwaitingApproval(
  request: Pick<BotRequest, 'status' | 'archivedAt' | 'escalatedEntryId'>,
): boolean {
  if (request.archivedAt !== null) return false
  if (request.status === 'waiting_user') return true
  return request.status === 'approval_timeout' && Boolean(request.escalatedEntryId)
}

/**
 * 按工作会话 ID 查找最新的关联 `BotRequest`：
 * 优先匹配未归档、未被取代（`!supersededBy`）且处于待审批/活跃状态的记录，
 * 避免同一工作会话返工或重跑后误命中历史终态记录。
 */
export function findBotWorkRequest(
  requests: Iterable<BotRequest> | Record<string, BotRequest>,
  workSessionId: string,
): BotRequest | undefined {
  const list =
    Symbol.iterator in requests
      ? (requests as Iterable<BotRequest>)
      : Object.values(requests as Record<string, BotRequest>)
  let best: BotRequest | undefined
  let bestRank = -1
  for (const req of list) {
    if (req.sessionId !== workSessionId) continue
    const rank =
      req.archivedAt === null && !req.supersededBy && isBotRequestAwaitingApproval(req)
        ? 4
        : req.archivedAt === null && !req.supersededBy && !BOT_TERMINAL_STATUSES.has(req.status)
          ? 3
          : req.archivedAt === null && !req.supersededBy
            ? 2
            : req.archivedAt === null
              ? 1
              : 0
    if (rank > bestRank || (rank === bestRank && best && req.updatedAt >= best.updatedAt)) {
      best = req
      bestRank = rank
    }
  }
  return best
}

/** Bot 工作会话内待审批工具条目的前端渲染与响应路由决策。 */
export type BotWorkPermissionDisplay =
  | {
      /** 在工作会话内就地渲染原生权限审批卡（与普通会话/Bot 主对话一致）。 */
      mode: 'inline'
      /**
       * 提交审批响应的目标会话 ID：
       * - 同主机时发往 `workSessionId`（后端按 `(workSessionId, requestId)` 精确命中 BotManager，
       *   兼顾多并发权限请求与幂等保护）；
       * - 跨主机且已知 `escalatedSessionId` 时发往 `escalatedSessionId`（直接路由至 Bot 所在主机，
       *   统一结算两端并维护并发槽位与 `heldAnswers`）。
       */
      respondSessionId: string
    }
  | {
      /** 正由 Bot 自主处理中，或用户已审批但因槽位占满排队等待续跑，暂展示只读处理中提示条。 */
      mode: 'bot_handling'
    }

/** 决定桌面端/Web 端在 `bot_work` 会话内如何展示待处理权限请求并路由审批操作。 */
export function resolveBotWorkPermissionDisplay(params: {
  workSessionId: string
  workRequest: BotRequest | undefined
  botsLoaded: boolean
  workHostId: string | null
  escalatedHostId?: string | null
}): BotWorkPermissionDisplay {
  const { workSessionId, workRequest, botsLoaded, workHostId, escalatedHostId } = params
  if (!workRequest) {
    // Bot 列表加载完毕但仍无匹配任务记录（如跨机未连接 Bot 主机或孤儿工作会话），允许就地审批避免卡死。
    return botsLoaded
      ? { mode: 'inline', respondSessionId: workSessionId }
      : { mode: 'bot_handling' }
  }
  if (isBotRequestAwaitingApproval(workRequest)) {
    const escalatedSessionId = workRequest.escalatedSessionId ?? null
    const crossHostEscalation =
      escalatedSessionId !== null && escalatedHostId !== undefined && escalatedHostId !== workHostId
    return {
      mode: 'inline',
      respondSessionId: crossHostEscalation ? escalatedSessionId : workSessionId,
    }
  }
  return { mode: 'bot_handling' }
}

/** A queued request's place in line: the lower goes first. */
export function botQueueKey(request: Pick<BotRequest, 'createdAt' | 'queueAt'>): number {
  return request.queueAt ?? request.createdAt
}

/** Orders queued requests as they take their turn. */
export function compareBotQueue(
  a: Pick<BotRequest, 'createdAt' | 'queueAt'>,
  b: Pick<BotRequest, 'createdAt' | 'queueAt'>,
): number {
  return botQueueKey(a) - botQueueKey(b)
}

/** Whether `request` failed, still counts as the result of its task, and was not seen yet. */
export function isUnseenBotFailure(
  request: Pick<BotRequest, 'status' | 'failureSeen' | 'supersededBy'>,
): boolean {
  return request.status === 'failed' && request.failureSeen === false && !request.supersededBy
}

/** The task a request belongs to: its first attempt's id. */
export function botTaskIdOf(request: Pick<BotRequest, 'id' | 'taskId'>): string {
  return request.taskId ?? request.id
}

/**
 * Splits requests into the rows a work record shows: each task's latest attempt, with the attempts
 * it superseded under it, newest first.
 */
export function groupBotAttempts<T extends BotRequest>(
  requests: readonly T[],
): { rows: T[]; earlier: Map<string, T[]> } {
  const byTask = new Map<string, T[]>()
  for (const request of requests) {
    const key = botTaskIdOf(request)
    const list = byTask.get(key)
    if (list) list.push(request)
    else byTask.set(key, [request])
  }
  const rows: T[] = []
  const earlier = new Map<string, T[]>()
  for (const request of requests) {
    const group = byTask.get(botTaskIdOf(request))!
    const latest = group.find((item) => !item.supersededBy) ?? group[group.length - 1]!
    if (latest.id !== request.id) continue
    rows.push(request)
    const rest = group
      .filter((item) => item.id !== latest.id)
      .sort((a, b) => (b.attempt ?? 1) - (a.attempt ?? 1))
    if (rest.length > 0) earlier.set(request.id, rest)
  }
  return { rows, earlier }
}

/** Live snapshot of a target host's online state, projects, agents and load. */
export interface BotHostTarget extends HostReach {
  /** null for this local Home Host. */
  hostId: string | null
  name: string
  platform: Platform
  /** Kettu version reported by the paired host, when known. */
  version?: string
  self: boolean
  projects: HostTargetProject[]
  /** Extra non-project folders authorized for the Bot on this computer (populated when filtered for a Bot). */
  extraFolders?: BotAuthorizedFolder[]
  agents: { id: AgentId; name: string; ready: boolean; mcp: boolean }[]
  /**
   * Live host load snapshot. `workingSessions` counts all listed sessions on this host
   * (excluding prepared, routine, and task sessions) whose status is starting, running,
   * or awaiting_permission, identically across the local Home Host and remote hosts.
   */
  load: { cpuPct: number | null; memPct: number | null; workingSessions: number } | null
}

/**
 * Returns whether a session status counts toward `BotHostTarget.load.workingSessions`
 * (active turn starting, running, or awaiting user approval).
 */
export function isWorkingSessionStatus(status: string | undefined): boolean {
  return status === 'starting' || status === 'running' || status === 'awaiting_permission'
}

/**
 * Counts active sessions on a host using one unified definition for both local and remote
 * `BotHostTarget.load.workingSessions`: listed sessions (excluding prepared, routine, and
 * task sessions) whose status is starting, running, or awaiting_permission.
 */
export function countHostWorkingSessions(
  sessions: readonly { status: string; origin?: string; prepared?: unknown }[],
): number {
  let count = 0
  for (const session of sessions) {
    if (session.prepared) continue
    if (session.origin === 'routine' || session.origin === 'task') continue
    if (isWorkingSessionStatus(session.status)) count++
  }
  return count
}

/** Bot ownership metadata carried on a SessionSummary / SessionView. */
export interface BotSessionRef {
  botId: string
  /** main for the Bot's isolated coordinator thread; work for dispatched or external threads. */
  role: 'main' | 'work'
  requestId?: string
  homeHostId?: string | null
  botName?: string
  botHandle?: string
  /** Source kind of this Bot session (external sessions trigger memory write confirmation). */
  sourceKind?: BotRequestSourceKind
  /** Visibility state for `bot_work` sessions (`bot_private` vs `project`). */
  visibility?: BotWorkVisibility
}

/**
 * A Bot's session as it reads outside the Bot's own page, "Dev · title"; `name` is the Bot's
 * current name when known, since the one the session keeps is from when it started.
 */
export function botSessionTitle(
  bot: Pick<BotSessionRef, 'botName'> | null | undefined,
  title: string,
  name?: string,
): string {
  const label = name || bot?.botName
  if (!bot || !label) return title
  return title ? `${label} · ${title}` : label
}

/** Controlled MCP self-management actions (always require user confirmation card). */
export type BotChangeAction = 'create' | 'update' | 'delete' | 'role_edit'

/** Why the host refused a Bot change, when it is one a card can word itself. */
export type BotChangeFailReason =
  | 'handle_taken'
  | 'invalid_handle'
  | 'invalid_name'
  | 'agent_unusable'
  | 'unsafe_folder'
  | 'not_found'
  | 'role_conflict'

export const BOT_CHANGE_FAIL_REASONS: readonly BotChangeFailReason[] = [
  'handle_taken',
  'invalid_handle',
  'invalid_name',
  'agent_unusable',
  'unsafe_folder',
  'not_found',
  'role_conflict',
]

export function isBotChangeFailReason(value: unknown): value is BotChangeFailReason {
  return (BOT_CHANGE_FAIL_REASONS as readonly unknown[]).includes(value)
}

/** Outcome recorded on a Bot confirmation card. */
export type BotChangeOutcome =
  | { kind: 'done'; botId: string; botName?: string }
  | { kind: 'declined' | 'expired' | 'ended' }
  | { kind: 'failed'; message: string; reason?: BotChangeFailReason; handle?: string }

/** Response payload for bots.list. */
export interface BotList {
  bots: BotView[]
  /** The open and newest requests of each Bot. */
  requests: BotRequest[]
  /** Where the older requests of each Bot that has some go on; absent from older hosts. */
  olderRequests?: Record<string, BotPageCursor>
  channels: BotChannelView[]
}

/** A file or folder in a Bot's own folder (workspace/). */
export interface BotWorkspaceEntry {
  name: string
  /** Forward-slash path relative to the workspace root. */
  path: string
  kind: 'file' | 'folder'
  /** Bytes; always 0 for a folder. */
  size: number
  /** Folders only: the number of direct children. */
  itemCount?: number
  /** Last modified, in epoch milliseconds. */
  updatedAt: number
}

/** `bots.workspaceList`: one folder's entries and the space the workspace takes. */
export interface BotWorkspaceList {
  botId: string
  /** The folder's real absolute path on the Bot's home computer. */
  displayPath: string
  /** The listed folder's relative path; `""` for the root. */
  currentPath: string
  /** Bytes of the whole workspace. */
  totalBytes: number
  /** Folders first, then by name. */
  entries: BotWorkspaceEntry[]
}

/** The three parts of a Bot's space, each a folder at its root. */
export type BotSpacePart = 'notes' | 'inbox' | 'temp'

/** The folder of each part, relative to the space's root. */
export const BOT_SPACE_FOLDERS: Readonly<Record<BotSpacePart, string>> = {
  notes: 'notes',
  inbox: 'inbox',
  temp: 'tmp',
}

/** The largest file the user can hand a Bot by dropping it into its space. */
export const BOT_SPACE_ADD_MAX_BYTES = 25 * 1024 * 1024

/** `bots.spaceList`: what each part of a Bot's space holds, its top level only. */
export interface BotSpaceList {
  botId: string
  /** The space's real absolute path on the Bot's home computer. */
  displayPath: string
  totalBytes: number
  /** The notes folder's entries, then anything else at the root the Bot wrote. */
  notes: BotWorkspaceEntry[]
  inbox: BotWorkspaceEntry[]
  temp: BotWorkspaceEntry[]
}

/** A Bot memory an outside session proposed, waiting for the user's answer. */
export interface BotMemoryProposal {
  /** The session whose thread holds the card. */
  sessionId: string
  /** The card's entry id in that thread. */
  entryId: string
  title: string
  description: string
  createdAt: number
}

/** One segment in a Bot space subfolder breadcrumb trail. */
export interface BotSpaceBreadcrumb {
  segment: string
  /** Workspace-relative POSIX path up to and including this segment. */
  path: string
  /** Matches the top-level space section when this is the first segment, or null. */
  part: BotSpacePart | null
}

const SPACE_PART_BY_FOLDER: Readonly<Record<string, BotSpacePart>> = {
  [BOT_SPACE_FOLDERS.notes]: 'notes',
  [BOT_SPACE_FOLDERS.inbox]: 'inbox',
  [BOT_SPACE_FOLDERS.temp]: 'temp',
}

/** Splits a workspace-relative folder path into clean POSIX segments. */
export function normalizeBotSpaceFolderPath(folderPath: string | null | undefined): string | null {
  if (!folderPath) return null
  const segments = folderPath
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
  return segments.length > 0 ? segments.join('/') : null
}

/**
 * Parent folder when stepping back from a Bot space subfolder; null returns to the grouped root.
 * Stepping back from a direct child of notes/inbox/tmp returns to the grouped root where it sits.
 */
export function botSpaceFolderParent(folderPath: string | null | undefined): string | null {
  const normalized = normalizeBotSpaceFolderPath(folderPath)
  if (!normalized) return null
  const segments = normalized.split('/')
  if (segments.length <= 1) return null
  if (segments.length === 2 && SPACE_PART_BY_FOLDER[segments[0]!] !== undefined) return null
  return segments.slice(0, -1).join('/')
}

/** Breadcrumb segments for a Bot space subfolder path. */
export function botSpaceBreadcrumbs(folderPath: string | null | undefined): BotSpaceBreadcrumb[] {
  const normalized = normalizeBotSpaceFolderPath(folderPath)
  if (!normalized) return []
  const segments = normalized.split('/')
  return segments.map((segment, index) => ({
    segment,
    path: segments.slice(0, index + 1).join('/'),
    part: index === 0 ? (SPACE_PART_BY_FOLDER[segment] ?? null) : null,
  }))
}

/** `bots.workspaceRead`: a file's preview, text or media grant. */
export interface BotWorkspaceFileContent {
  path: string
  content: string
  truncated: boolean
  size: number
  binary: boolean
  /** The workspace's real absolute path on the Bot's home computer. */
  workspacePath?: string
  /** Media or document preview grant when the file is an image, audio, video, or document. */
  media?: MediaGrant
}

/**
 * `bots.workspaceRead` as a paired device receives it from `agent-host`: media is described rather
 * than granted on main's media scheme; main (`HostSessions`) or the web client upgrades `mediaFile`
 * into a `media` grant streamed through `media.read`.
 */
export interface DeviceBotWorkspaceFileContent extends Omit<BotWorkspaceFileContent, 'media'> {
  mediaFile?: Omit<MediaFile, 'path'>
}

/** The most a workspace text preview reads (512 KB). */
export const BOT_WORKSPACE_READ_MAX_BYTES = 512 * 1024

/** Answer payload forwarded back to a Bot work session's pending request. */
export type BotWorkPermissionAnswer =
  { optionId: string; note?: string } | { answers: QuestionAnswer[] } | { values: FormValues }

/** Bridge calls from local AgentHost to main/remote-host for cross-computer dispatch and cloud auth. */
export type BotRemoteCall =
  | { kind: 'list_targets' }
  | { kind: 'account_context' }
  | {
      kind: 'dispatch_session'
      hostId: string
      projectPath: string
      agentId: AgentId
      model?: string | null
      effort?: string | null
      prompt: string
      title: string
      scope: PermissionScope
      /** Optional owner-only permission tier ceiling (ignored for non-main sources on target). */
      permissionMode?: WorkflowPermissionMode | null
      /** Optional explicit permission mode requested by `start_session`. */
      mode?: string | null
      /** Optional speed tier requested by `start_session`. */
      serviceTier?: string | null
      /** Optional explicit role reference requested by `start_session`. */
      role?: string | null
      worktree?: boolean
      /** Asks the target to work on the project's current branch; its own setting decides. */
      currentBranch?: true
      /** Optional explicit sub-repository paths or names selected for a multi-repo worktree. */
      repositories?: string[]
      /** Optional explicit base branch/ref requested via `start_session(baseBranch: ...)`. */
      baseBranch?: string
      /** True when dispatching to a Bot-only extra folder (must not be added to sidebar projects). */
      extraFolder?: boolean
      /**
       * Authorized remote grant roots that must contain the resolved `projectPath` on the target
       * host (enforced via realpath containment for remote project/folder subdirectories).
       */
      authorizedRoots?: string[]
      bot: BotSessionRef
      /** Origin attribution for the work session's opening prompt (Bot avatar and source chat). */
      from?: FromSession
      /** How the work delivers its change, which the session there is told as on the home computer. */
      context?: string
      /** The Bot's skills and servers; a computer too old to read it gives the session all of its own. */
      tools?: BotToolSet
    }
  | { kind: 'check_folder'; hostId: string; path: string }
  | ({
      kind: 'send_session'
      hostId: string
      sessionId: string
      text: string
      /** Who the text comes from, so the session draws it as theirs or as Kettu's event. */
      from?: FromSession
      /** When true, steer into or interrupt a running turn instead of queuing behind it. */
      now?: boolean
    } & BotRepeatable)
  | {
      kind: 'archive_session'
      hostId: string
      sessionId: string
      summary?: AutoArchiveSummaryPayload
    }
  | { kind: 'delete_session'; hostId: string; sessionId: string }
  | { kind: 'detach_session'; hostId: string; sessionId: string }
  | { kind: 'stop_session'; hostId: string; sessionId: string }
  /** Answers the latest turn's text, `EMPTY_TURN` when it gave nothing, else null. */
  | { kind: 'read_session_reply'; hostId: string; sessionId: string }
  | { kind: 'read_work_requests'; hostId: string; sessionId: string }
  | {
      kind: 'respond_permission'
      hostId: string
      sessionId: string
      requestId: string
      answer: BotWorkPermissionAnswer
    }
  | { kind: 'copy_work_session'; hostId: string; sessionId: string }
  | { kind: 'session_state'; hostId: string; sessionId: string }
  | {
      kind: 'find_request_session'
      hostId: string
      botId: string
      requestId: string
      excludeSessionIds?: string[]
    }
  | { kind: 'move_bot'; hostId: string; bundle: BotMoveBundle }
  | ({ kind: 'work_delivery'; hostId: string; sessionId: string } & BotWorkDeliveryOp)
  | { kind: 'list_remote_bots'; hostId?: string }
  | { kind: 'agent_handoff'; hostId: string; payload: RemoteAgentHandoffParams }
  | { kind: 'read_remote_handoff'; hostId: string; handoffId: string }
  | { kind: 'agent_handoff_follow_up'; hostId: string; payload: RemoteAgentHandoffFollowUpParams }

/**
 * What the Bot's home computer asks of a work session's delivery on another computer: the change
 * it reported, the user's answer on its card, or removing its worktree.
 */
export type BotWorkDeliveryOp =
  | { op: 'read' }
  | { op: 'sync'; delivery: BotDelivery }
  | {
      op: 'clean'
      why: 'merged' | 'discarded'
      /** When the turn to clean up after ended, by the other computer's clock; older hosts ignore it. */
      turnEndedAt?: number
      /** Says in the session why the worktree stays. */
      explain?: true
      /** With `discarded`: what the user was shown; without it, work that would be lost stays. */
      expected?: WorktreeInspection
    }
  | {
      /** Non-destructive check for a worktree already removed externally with merged/deleted branch. */
      op: 'recheck_gone'
      turnEndedAt?: number
    }

/** What a work session on another computer answers about its delivery. */
export type BotWorkDeliveryAnswer =
  | { delivery: BotDelivery | null }
  | { result: 'removed' | 'kept' | 'gone'; merged?: boolean; refused?: BotDeliveryGoesOn }
  | Record<string, never>

/** Resolved Bot webhook ingress route (official connectors or self-hosted relay). */
export interface BotWebhookRoute {
  kind: 'official' | 'own-relay'
  /** Base HTTP/HTTPS origin without trailing slash. */
  url: string
  /** Bearer credential for this exact target only (Kettu OAuth token for official; own-relay key for own-relay). */
  token: string | null
  /** Optional SPKI SHA-256 TLS pin for IP-based self-hosted relays. */
  pin?: string | null
}

/** 桌面主进程 / daemon 经 `account_context` 返回的账号与 Webhook 路由上下文载荷。 */
export interface BotAccountContextData {
  hostId: string
  accessToken: string | null
  /** Resolved webhook ingress route when available; absent from older hosts/mocks. */
  webhookRoute?: BotWebhookRoute | null
  /** Reason webhooks cannot connect when own-relay is active without official cloud. */
  webhookUnavailable?: 'own_relay_upgrade_required' | null
}

/** Result returned by the main/remote-host bridge. */
export type BotRemoteAnswer =
  | { ok: true; data: unknown }
  | {
      ok: false
      /** `unsure`: a message sent again did not go, since its computer cannot tell a repeat. */
      code: 'offline' | 'timeout' | 'not_found' | 'outdated' | 'unsure' | 'failed'
      message: string
      /** No answer came because macOS paused the app that holds the connections. */
      paused?: true
      /** The computer was not connected, so the call never left this one. */
      unsent?: true
    }

/**
 * 从 `account_context` 桥接结果中提取主机标识、访问令牌与可选的 Webhook 路由目标。
 * 除标准字符串外，也向下兼容误传 `{ token: string }` 对象形态的历史主进程响应。
 */
export function parseBotAccountContext(
  answer: BotRemoteAnswer,
  fallbackHostId: string,
): BotAccountContextData {
  if (!answer.ok || !answer.data || typeof answer.data !== 'object') {
    return { hostId: fallbackHostId, accessToken: null }
  }
  const record = answer.data as {
    hostId?: unknown
    accessToken?: unknown
    webhookRoute?: unknown
    webhookUnavailable?: unknown
  }
  const rawHostId = typeof record.hostId === 'string' ? record.hostId.trim() : ''
  const rawToken = record.accessToken
  let extractedToken: string | null = null
  if (typeof rawToken === 'string') {
    extractedToken = rawToken.trim() || null
  } else if (rawToken && typeof rawToken === 'object') {
    const nested = (rawToken as { token?: unknown }).token
    if (typeof nested === 'string') {
      extractedToken = nested.trim() || null
    }
  }
  let webhookRoute: BotWebhookRoute | null | undefined
  if (record.webhookRoute === null) {
    webhookRoute = null
  } else if (record.webhookRoute && typeof record.webhookRoute === 'object') {
    const r = record.webhookRoute as Record<string, unknown>
    if (
      (r.kind === 'official' || r.kind === 'own-relay') &&
      typeof r.url === 'string' &&
      r.url.trim().length > 0
    ) {
      webhookRoute = {
        kind: r.kind,
        url: r.url.trim().replace(/\/+$/, ''),
        token: typeof r.token === 'string' && r.token.trim().length > 0 ? r.token.trim() : null,
        pin: typeof r.pin === 'string' && r.pin.trim().length > 0 ? r.pin.trim() : null,
      }
    }
  }
  const webhookUnavailable =
    record.webhookUnavailable === 'own_relay_upgrade_required'
      ? 'own_relay_upgrade_required'
      : record.webhookUnavailable === null
        ? null
        : undefined
  return {
    hostId: rawHostId || fallbackHostId,
    accessToken: extractedToken,
    ...(webhookRoute !== undefined ? { webhookRoute } : {}),
    ...(webhookUnavailable !== undefined ? { webhookUnavailable } : {}),
  }
}

/** Remote host lifecycle and session events pushed into the local BotManager. */
export type BotRemoteEvent =
  | { kind: 'host_online'; hostId: string; hostName: string }
  | { kind: 'host_offline'; hostId: string }
  | { kind: 'host_renamed'; hostId: string; hostName: string }
  | { kind: 'projects_changed'; hostId: string; projects?: HostTargetProject[] }
  | ({
      kind: 'session_update'
      hostId: string
      sessionId: string
      status: string
      permissionCount: number
      error?: string | null
      title?: string | null
      branch?: string | null
      archivedAt?: number | null
      /** Its own turn ended but its sub-sessions, subagents or reports owed to it still run. */
      workPending?: boolean
      /** When its last turn ended, null for none; tells a turn cut off from one that finished. */
      lastTurnEndedAt?: number | null
      /** Terminal reason of the last turn, distinguishing stopped/cancelled turns from completed ones. */
      lastTurnReason?: StopReason | 'failed' | 'limit' | null
      /** Planned automatic continuation time (ms) when `lastTurnReason === 'limit'`. */
      lastTurnContinuesAt?: number | null
      /** Persisted host-restart interruption marker on the session, when unresolved. */
      interrupted?: SessionInterrupted | null
      /** When the work session last reported its change ready to deliver. */
      deliveryAt?: number | null
      /** When the user last sent the work session on, by the remote host's clock. */
      resumedAt?: number
      /** Set once the user looked at the work session there after its last change. */
      seen?: true
      /** Webhook calls the work session took but never ran, by delivery id. */
      droppedCalls?: string[]
      /** Owning Bot id when this summary belongs to a Bot work session. */
      botId?: string
      /** Owning Bot request id when this summary belongs to a Bot work session. */
      botRequestId?: string
      /** Session creation timestamp (ms) reported by the remote host. */
      createdAt?: number
      /** Whether the remote work session runs in an active git worktree. */
      worktree?: boolean
      /** Base branch/ref of the remote worktree, when applicable. */
      baseBranch?: string | null
    } & BotWorker)
  | { kind: 'session_removed'; hostId: string; sessionId: string }
  | ({ kind: 'handoff_settled'; hostId: string } & RemoteAgentHandoffSettledEvent)

/** What a session looks like to the Bot that started it, read again after its computer came back. */
export interface BotWorkSessionState extends BotWorker {
  status: string
  permissionCount: number
  error: string | null
  lastTurnEndedAt: number | null
  lastTurnReason?: StopReason | 'failed' | 'limit' | null
  lastTurnContinuesAt?: number | null
  workPending: boolean
  archivedAt?: number | null
  pinnedAt?: number | null
  interrupted?: SessionInterrupted | null
  /** A webhook's session whose permissions the owner never changed; absent otherwise. */
  outsideOnly?: true
  /** What comes from outside runs there at its own level, whatever the session's mode is. */
  outsideTurns?: true
  /** Webhook calls the session took but never ran, by delivery id. */
  droppedCalls?: string[]
}

/** Remote Bot work session matched by `(botId, requestId)` during dispatch reconciliation. */
export interface BotRemoteRequestSessionMatch {
  sessionId: string
  branch: string | null
  worktree?: boolean
  baseBranch?: string | null
  createdAt: number
  state: BotWorkSessionState
  deliveryAt?: number | null
}

/** A file, symlink or empty folder of a Bot's workspace or memory carried to its new home. */
export interface BotMoveFile {
  /** Relative path with `/` separators. */
  path: string
  /** Entry kind; omitted means a regular file for compatibility with older hosts. */
  kind?: 'file' | 'symlink' | 'dir'
  /** Contents in base64 (empty string for symlinks and empty directories). */
  data: string
  /** POSIX permission bits for regular files (e.g. `0o755`); omitted on older hosts. */
  mode?: number
  /** Raw symlink target when `kind === 'symlink'`. */
  linkTarget?: string
}

export {
  BOT_MOVE_VERIFIED_SINCE,
  hostSupportsVerifiedBotMove,
  type BotMoveAvatarFile,
  type BotMoveEntryCheck,
  type BotMoveVerification,
} from './bot-move'

/** Result of `bots.moveIn`: the moved Bot's view plus disk verification of its transferred files. */
export type BotMoveInResult = BotView & {
  moveVerification?: BotMoveVerification
}

/** Most bytes of files a Bot takes when it moves, which fit one message to the other computer. */
export const BOT_MOVE_MAX_BYTES = 20 * 1024 * 1024

/** Most bytes of memory and space files an export of a Bot takes before a delete. */
export const BOT_EXPORT_MAX_BYTES = 200 * 1024 * 1024

/** Everything a Bot takes to its new home computer. */
export interface BotMoveBundle {
  /** The new home computer's id as the old one knows it. */
  toHostId: string
  bot: Bot
  roleMarkdown: string
  avatar: BotMoveAvatarFile | null
  /** Every file the Bot's avatar uses (state images, rig JSON and rig assets). */
  avatarFiles?: BotMoveAvatarFile[]
  memory: BotMoveFile[]
  workspace: BotMoveFile[]
  requests: BotRequest[]
  /** The name of its sidebar group; a computer from before 0.1.99 leaves it out. */
  groupName?: string
}

/**
 * The error a session's last turn ended with, or null when it did not end in an error. A turn's
 * failure leaves the session ready, so its status alone does not say it.
 */
export function lastTurnError(
  lastTurn: { reason: string; error?: string } | null | undefined,
): string | null {
  if (!lastTurn || (lastTurn.reason !== 'failed' && lastTurn.reason !== 'limit')) return null
  return lastTurn.error ?? (lastTurn.reason === 'limit' ? 'Plan limit reached.' : 'Turn failed.')
}

/** Three starter Bot template IDs. */
export const BOT_EXAMPLE_IDS = ['dev-manager', 'pr-reviewer', 'ci-oncall'] as const
export type BotExampleId = (typeof BOT_EXAMPLE_IDS)[number]

export interface BotExampleSpec {
  id: BotExampleId
  defaultHandle: string
  avatar: BotAvatar
  scope: PermissionScope
  limits: BotLimits
}

/** Starter Bot specs (localized copy lives in bots.json). */
export const BOT_EXAMPLES: readonly BotExampleSpec[] = [
  {
    id: 'dev-manager',
    defaultHandle: 'dev',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    scope: { level: 'commands', web: true },
    limits: { ...DEFAULT_BOT_LIMITS },
  },
  {
    id: 'pr-reviewer',
    defaultHandle: 'reviewer',
    avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
    scope: { level: 'read', web: false },
    limits: { ...DEFAULT_BOT_LIMITS },
  },
  {
    id: 'ci-oncall',
    defaultHandle: 'oncall',
    avatar: { kind: 'preset', preset: 'penguin', palette: 'amber' },
    scope: { level: 'commands', web: true },
    limits: { ...DEFAULT_BOT_LIMITS },
  },
]

export function isBotAvatarPreset(value: unknown): value is BotAvatarPreset {
  return (BOT_AVATAR_PRESETS as readonly unknown[]).includes(value)
}

/** A preset id, an old one read as its animal; null when it is neither. */
export function botAvatarPreset(value: unknown): BotAvatarPreset | null {
  if (isBotAvatarPreset(value)) return value
  if (typeof value === 'string' && Object.hasOwn(LEGACY_BOT_AVATAR_PRESETS, value)) {
    return LEGACY_BOT_AVATAR_PRESETS[value]
  }
  return null
}

/** A valid avatar with an old preset id moved to its animal; null when it is not an avatar. */
export function normalizeBotAvatar(value: unknown): BotAvatar | null {
  if (typeof value === 'object' && value !== null) {
    const o = value as Record<string, unknown>
    if (o.kind === 'preset') {
      const preset = botAvatarPreset(o.preset)
      return preset && isBotAvatarPalette(o.palette)
        ? { kind: 'preset', preset, palette: o.palette }
        : null
    }
  }
  return isBotAvatar(value) ? value : null
}

export function isBotAvatarPalette(value: unknown): value is BotAvatarPalette {
  return (BOT_AVATAR_PALETTES as readonly unknown[]).includes(value)
}

export function isBotAvatar(value: unknown): value is BotAvatar {
  if (typeof value !== 'object' || value === null) return false
  const o = value as Record<string, unknown>
  if (o.kind === 'preset') {
    return isBotAvatarPreset(o.preset) && isBotAvatarPalette(o.palette)
  }
  if (o.kind === 'monogram') {
    return (
      typeof o.text === 'string' &&
      o.text.trim().length >= 1 &&
      [...o.text.trim()].length <= 2 &&
      isBotAvatarPalette(o.palette)
    )
  }
  if (o.kind === 'image') {
    if (typeof o.file !== 'string' || !/^[a-z0-9._-]+$/i.test(o.file)) return false
    if (o.crop !== undefined) {
      if (typeof o.crop !== 'object' || o.crop === null) return false
      const c = o.crop as Record<string, unknown>
      if (
        typeof c.x !== 'number' ||
        typeof c.y !== 'number' ||
        typeof c.scale !== 'number' ||
        !Number.isFinite(c.x) ||
        !Number.isFinite(c.y) ||
        !Number.isFinite(c.scale) ||
        c.scale < 0.5 ||
        c.scale > 4
      ) {
        return false
      }
    }
    return true
  }
  if (o.kind === 'pack') {
    if (
      typeof o.packId !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,47}$/i.test(o.packId) ||
      typeof o.avatarId !== 'string' ||
      !/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(o.avatarId) ||
      (o.mode !== 'tinted' && o.mode !== 'fullBleed') ||
      typeof o.file !== 'string' ||
      !/^[a-z0-9._-]+$/i.test(o.file)
    ) {
      return false
    }
    if (o.palette !== undefined && !isBotAvatarPalette(o.palette)) return false
    if (o.stateFiles !== undefined) {
      if (
        typeof o.stateFiles !== 'object' ||
        o.stateFiles === null ||
        Array.isArray(o.stateFiles)
      ) {
        return false
      }
      for (const [key, val] of Object.entries(o.stateFiles as Record<string, unknown>)) {
        if (!(BOT_AVATAR_STATES as readonly string[]).includes(key)) return false
        if (typeof val !== 'string' || !/^[a-z0-9._-]+$/i.test(val)) return false
      }
    }
    if (o.rigFile !== undefined) {
      if (typeof o.rigFile !== 'string' || !/^[a-z0-9._-]+\.json$/i.test(o.rigFile)) return false
    }
    if (o.rigAssets !== undefined) {
      if (!Array.isArray(o.rigAssets) || o.rigAssets.length > 16) return false
      for (const item of o.rigAssets) {
        if (typeof item !== 'string' || !/^[a-z0-9._-]+\.(?:png|webp|svg)$/i.test(item)) {
          return false
        }
      }
    }
    return true
  }
  return false
}

export function isBotTargetMode(value: unknown): value is BotTargetMode {
  return (BOT_TARGET_MODES as readonly unknown[]).includes(value)
}

export function isBotHostProjectMode(value: unknown): value is BotHostProjectMode {
  return (BOT_HOST_PROJECT_MODES as readonly unknown[]).includes(value)
}

export function isBotUnassignedTargetPolicy(value: unknown): value is BotUnassignedTargetPolicy {
  return (BOT_UNASSIGNED_TARGET_POLICIES as readonly unknown[]).includes(value)
}

export function isBotFolderAccess(value: unknown): value is BotFolderAccess {
  return (BOT_FOLDER_ACCESS_LEVELS as readonly unknown[]).includes(value)
}

export function isBotAuthorizedProject(value: unknown): value is BotAuthorizedProject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  return (
    typeof o.path === 'string' &&
    o.path.trim().length > 0 &&
    (o.name === undefined || typeof o.name === 'string')
  )
}

export function isBotAuthorizedFolder(value: unknown): value is BotAuthorizedFolder {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  return (
    typeof o.path === 'string' &&
    o.path.trim().length > 0 &&
    (o.name === undefined || typeof o.name === 'string') &&
    isBotFolderAccess(o.access)
  )
}

export function isBotAuthorizedHost(value: unknown): value is BotAuthorizedHost {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  return (
    (o.hostId === null || (typeof o.hostId === 'string' && o.hostId.length > 0)) &&
    (o.hostName === undefined || typeof o.hostName === 'string') &&
    isBotHostProjectMode(o.projectMode) &&
    Array.isArray(o.projects) &&
    o.projects.length <= BOT_MAX_TARGETS &&
    o.projects.every(isBotAuthorizedProject) &&
    (o.extraFolders === undefined ||
      (Array.isArray(o.extraFolders) &&
        o.extraFolders.length <= BOT_MAX_EXTRA_FOLDERS &&
        o.extraFolders.every(isBotAuthorizedFolder)))
  )
}

export function isBotTargetAccessOutcome(value: unknown): value is BotTargetAccessOutcome {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  if (o.decision === 'decline' || o.decision === 'expired' || o.decision === 'ended') {
    return true
  }
  if (o.decision === 'allow_once' || o.decision === 'allow_permanent') {
    return (
      isBotHostProjectMode(o.projectMode) &&
      Array.isArray(o.projectPaths) &&
      o.projectPaths.length <= BOT_MAX_TARGETS &&
      o.projectPaths.every((p) => typeof p === 'string' && p.trim().length > 0) &&
      (o.level === undefined || isBotGrantLevel(o.level)) &&
      (o.promotedProject === undefined || o.promotedProject === true) &&
      (o.unregisteredProjects === undefined || o.unregisteredProjects === true) &&
      !(o.promotedProject === true && o.unregisteredProjects === true)
    )
  }
  return false
}

/** Default authorized host list for a brand new Bot: local Home Host only (all registered projects). */
export function defaultBotAuthorizedHosts(): BotAuthorizedHost[] {
  return [{ hostId: null, projectMode: 'all_projects', projects: [] }]
}

function normalizeExtraFolderList(
  folders: readonly BotAuthorizedFolder[] | undefined,
): BotAuthorizedFolder[] {
  if (!Array.isArray(folders) || folders.length === 0) return []
  const byPath = new Map<string, BotAuthorizedFolder>()
  for (const raw of folders) {
    if (!isBotAuthorizedFolder(raw)) continue
    const cleanPath = raw.path.trim()
    if (!cleanPath) continue
    const cleanName =
      typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim() : undefined
    const existing = byPath.get(cleanPath)
    if (existing) {
      byPath.set(cleanPath, {
        path: cleanPath,
        ...((cleanName ?? existing.name) ? { name: cleanName ?? existing.name } : {}),
        access: raw.access,
      })
      continue
    }
    if (byPath.size >= BOT_MAX_EXTRA_FOLDERS) break
    byPath.set(cleanPath, {
      path: cleanPath,
      ...(cleanName ? { name: cleanName } : {}),
      access: raw.access,
    })
  }
  return [...byPath.values()]
}

/** Deduplicates and normalizes a Bot's explicit authorizedHosts allowlist. */
export function normalizeAuthorizedHosts(hosts: readonly BotAuthorizedHost[]): BotAuthorizedHost[] {
  const byHost = new Map<string | null, BotAuthorizedHost>()
  for (const raw of hosts) {
    if (!isBotAuthorizedHost(raw)) continue
    const hostId = raw.hostId === null ? null : raw.hostId.trim()
    if (hostId === '') continue
    const hostName =
      typeof raw.hostName === 'string' && raw.hostName.trim().length > 0
        ? raw.hostName.trim()
        : undefined
    const cleanProjects: BotAuthorizedProject[] = []
    if (raw.projectMode === 'selected_projects') {
      const seen = new Set<string>()
      for (const proj of raw.projects) {
        const cleanPath = proj.path.trim()
        if (!cleanPath || seen.has(cleanPath)) continue
        seen.add(cleanPath)
        cleanProjects.push({
          path: cleanPath,
          ...(proj.name && proj.name.trim() ? { name: proj.name.trim() } : {}),
        })
        if (cleanProjects.length >= BOT_MAX_TARGETS) break
      }
    }
    const cleanExtraFolders = normalizeExtraFolderList(raw.extraFolders)
    const existing = byHost.get(hostId)
    if (!existing) {
      byHost.set(hostId, {
        hostId,
        ...(hostName ? { hostName } : {}),
        projectMode: raw.projectMode,
        projects: raw.projectMode === 'all_projects' ? [] : cleanProjects,
        ...(cleanExtraFolders.length > 0 ? { extraFolders: cleanExtraFolders } : {}),
      })
      if (byHost.size >= BOT_MAX_AUTHORIZED_HOSTS) break
      continue
    }
    const mergedExtraFolders = normalizeExtraFolderList([
      ...(existing.extraFolders ?? []),
      ...cleanExtraFolders,
    ])
    if (existing.projectMode === 'all_projects' || raw.projectMode === 'all_projects') {
      byHost.set(hostId, {
        hostId,
        ...((hostName ?? existing.hostName) ? { hostName: hostName ?? existing.hostName } : {}),
        projectMode: 'all_projects',
        projects: [],
        ...(mergedExtraFolders.length > 0 ? { extraFolders: mergedExtraFolders } : {}),
      })
      continue
    }
    const mergedProjects = [...existing.projects]
    const seen = new Set(mergedProjects.map((p) => p.path))
    for (const proj of cleanProjects) {
      if (seen.has(proj.path) || mergedProjects.length >= BOT_MAX_TARGETS) continue
      seen.add(proj.path)
      mergedProjects.push(proj)
    }
    byHost.set(hostId, {
      hostId,
      ...((hostName ?? existing.hostName) ? { hostName: hostName ?? existing.hostName } : {}),
      projectMode: 'selected_projects',
      projects: mergedProjects,
      ...(mergedExtraFolders.length > 0 ? { extraFolders: mergedExtraFolders } : {}),
    })
  }
  return [...byHost.values()]
}

/**
 * Converts legacy `(targetMode, targets)` fields into explicit `authorizedHosts`.
 * Legacy `targetMode === 'all'` starts with the local Home Host and sets `legacyExpandAllPending`
 * so the host expands it once to currently known paired computers on first discovery.
 */
export function authorizedHostsFromLegacy(
  targetMode: BotTargetMode,
  targets: readonly BotTargetRef[],
): { authorizedHosts: BotAuthorizedHost[]; legacyExpandAllPending?: boolean } {
  if (targetMode === 'local') {
    return { authorizedHosts: defaultBotAuthorizedHosts() }
  }
  if (targetMode === 'all') {
    return {
      authorizedHosts: defaultBotAuthorizedHosts(),
      legacyExpandAllPending: true,
    }
  }
  // targetMode === 'selected': group targets by hostId; empty remains [] (fail-closed).
  const grouped = new Map<string | null, BotAuthorizedProject[]>()
  for (const ref of targets) {
    if (!isBotTargetRef(ref)) continue
    const list = grouped.get(ref.hostId) ?? []
    list.push({
      path: ref.projectPath.trim(),
      ...(ref.projectName ? { name: ref.projectName } : {}),
    })
    grouped.set(ref.hostId, list)
  }
  const authorizedHosts: BotAuthorizedHost[] = []
  for (const [hostId, projects] of grouped.entries()) {
    authorizedHosts.push({
      hostId,
      projectMode: 'selected_projects',
      projects,
    })
  }
  return { authorizedHosts: normalizeAuthorizedHosts(authorizedHosts) }
}

/**
 * Derives backward-compatible legacy `(targetMode, targets)` from explicit `authorizedHosts`.
 * Never emits `targetMode: 'all'` unless `legacyExpandAllPending` is explicitly set.
 */
export function deriveLegacyTargetsFromAuthorizedHosts(
  authorizedHosts: readonly BotAuthorizedHost[],
  legacyExpandAllPending?: boolean,
): { targetMode: BotTargetMode; targets: BotTargetRef[] } {
  if (legacyExpandAllPending) {
    return { targetMode: 'all', targets: [] }
  }
  const normalized = normalizeAuthorizedHosts(authorizedHosts)
  if (
    normalized.length === 1 &&
    normalized[0]!.hostId === null &&
    normalized[0]!.projectMode === 'all_projects'
  ) {
    return { targetMode: 'local', targets: [] }
  }
  const targets: BotTargetRef[] = []
  for (const host of normalized) {
    if (host.projectMode !== 'selected_projects') continue
    for (const proj of host.projects) {
      targets.push({
        hostId: host.hostId,
        projectPath: proj.path,
        ...(proj.name ? { projectName: proj.name } : {}),
      })
      if (targets.length >= BOT_MAX_TARGETS) break
    }
    if (targets.length >= BOT_MAX_TARGETS) break
  }
  return { targetMode: 'selected', targets }
}

/** Returns a Bot's effective explicit authorizedHosts list, falling back to legacy fields if absent. */
export function effectiveAuthorizedHosts(bot: BotTargetPolicy): BotAuthorizedHost[] {
  if (Array.isArray(bot.authorizedHosts)) {
    return normalizeAuthorizedHosts(bot.authorizedHosts)
  }
  const mode = bot.targetMode ?? DEFAULT_BOT_TARGET_MODE
  const refs = Array.isArray(bot.targets) ? bot.targets : []
  return authorizedHostsFromLegacy(mode, refs).authorizedHosts
}

/** Merges a permanent authorization decision into an existing Bot's authorizedHosts list. */
export function mergeBotHostAuthorization(
  current: readonly BotAuthorizedHost[],
  grant: {
    hostId: string | null
    hostName?: string
    platform: Platform
    projectMode: BotHostProjectMode
    projects: readonly BotAuthorizedProject[]
  },
): BotAuthorizedHost[] {
  const normalized = normalizeAuthorizedHosts(current)
  const idx = normalized.findIndex((h) => h.hostId === grant.hostId)
  if (grant.projectMode === 'all_projects') {
    const entry: BotAuthorizedHost = {
      hostId: grant.hostId,
      ...(grant.hostName ? { hostName: grant.hostName } : {}),
      projectMode: 'all_projects',
      projects: [],
    }
    if (idx === -1) return normalizeAuthorizedHosts([...normalized, entry])
    const copy = [...normalized]
    copy[idx] = {
      ...entry,
      ...((entry.hostName ?? copy[idx]!.hostName)
        ? { hostName: entry.hostName ?? copy[idx]!.hostName }
        : {}),
      ...(copy[idx]!.extraFolders && copy[idx]!.extraFolders.length > 0
        ? { extraFolders: copy[idx]!.extraFolders }
        : {}),
    }
    return normalizeAuthorizedHosts(copy)
  }

  if (idx === -1) {
    return normalizeAuthorizedHosts([
      ...normalized,
      {
        hostId: grant.hostId,
        ...(grant.hostName ? { hostName: grant.hostName } : {}),
        projectMode: 'selected_projects',
        projects: [...grant.projects],
      },
    ])
  }

  const existing = normalized[idx]!
  if (existing.projectMode === 'all_projects') {
    return normalized
  }
  const seenKeys = new Set(
    existing.projects.map((p) => normalizeBotProjectPath(p.path, grant.platform)),
  )
  const mergedProjects = [...existing.projects]
  for (const proj of grant.projects) {
    const key = normalizeBotProjectPath(proj.path, grant.platform)
    if (!key || seenKeys.has(key)) continue
    seenKeys.add(key)
    mergedProjects.push(proj)
  }
  const copy = [...normalized]
  copy[idx] = {
    ...existing,
    ...(grant.hostName ? { hostName: grant.hostName } : {}),
    projectMode: 'selected_projects',
    projects: mergedProjects,
  }
  return normalizeAuthorizedHosts(copy)
}

/**
 * Resolves the effective targetMode when creating a Bot or normalizing a draft:
 * uses explicit targetMode if supplied, otherwise 'selected' when non-empty targets
 * were explicitly passed, and 'local' otherwise.
 */
export function resolveInitialBotTargetMode(
  targetMode: BotTargetMode | undefined,
  targets: readonly BotTargetRef[] | undefined,
): BotTargetMode {
  if (targetMode !== undefined) return targetMode
  return targets && targets.length > 0 ? 'selected' : DEFAULT_BOT_TARGET_MODE
}

/**
 * Migrates a persisted legacy bot.json record that lacks a targetMode field:
 * non-empty targets -> 'selected'; empty targets -> 'local' (closes silent cross-host exposure).
 */
export function migrateLegacyBotTargetMode(
  rawTargetMode: unknown,
  targets: readonly BotTargetRef[],
): BotTargetMode {
  if (isBotTargetMode(rawTargetMode)) return rawTargetMode
  return targets.length > 0 ? 'selected' : DEFAULT_BOT_TARGET_MODE
}

export function isBotTargetRef(value: unknown): value is BotTargetRef {
  if (typeof value !== 'object' || value === null) return false
  const o = value as Record<string, unknown>
  return (
    (o.hostId === null || (typeof o.hostId === 'string' && o.hostId.length > 0)) &&
    typeof o.projectPath === 'string' &&
    o.projectPath.length > 0 &&
    (o.projectName === undefined || typeof o.projectName === 'string')
  )
}

/** Validates Bot ownership metadata attached to a session (used by remote sessions.create). */
export function isBotSessionRef(value: unknown): value is BotSessionRef {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  const knownKeys = new Set([
    'botId',
    'role',
    'requestId',
    'homeHostId',
    'botName',
    'botHandle',
    'sourceKind',
    'visibility',
  ])
  for (const key of Object.keys(o)) {
    if (!knownKeys.has(key)) return false
  }
  return (
    typeof o.botId === 'string' &&
    o.botId.length > 0 &&
    o.botId.length <= 128 &&
    (o.role === 'main' || o.role === 'work') &&
    (o.requestId === undefined ||
      (typeof o.requestId === 'string' && o.requestId.length > 0 && o.requestId.length <= 128)) &&
    (o.homeHostId === undefined ||
      o.homeHostId === null ||
      (typeof o.homeHostId === 'string' &&
        o.homeHostId.length > 0 &&
        o.homeHostId.length <= 128)) &&
    (o.botName === undefined ||
      (typeof o.botName === 'string' && o.botName.length <= BOT_NAME_CHARS)) &&
    (o.botHandle === undefined || isBotHandle(o.botHandle)) &&
    (o.sourceKind === undefined || isBotRequestSourceKind(o.sourceKind)) &&
    (o.visibility === undefined || isBotWorkVisibility(o.visibility))
  )
}

/**
 * Whether a PermissionScope requires explicit enforcement on a remote host.
 * Every PermissionScope level ('read', 'edit', 'commands') enforces project boundaries,
 * `.git` protection, and non-full-access asking mode, so none are unrestricted.
 */
export function isRestrictedBotScope(scope: PermissionScope): boolean {
  return scope.level === 'read' || scope.level === 'edit' || scope.level === 'commands'
}

/** Strips Windows extended-length prefixes (`\\?\` and `\\?\UNC\`). */
function stripWindowsExtendedPrefix(value: string): string {
  const slashed = value.replace(/\//g, '\\')
  if (/^\\\\\?\\UNC\\/i.test(slashed)) return `\\\\${slashed.slice(8)}`
  if (slashed.startsWith('\\\\?\\')) return slashed.slice(4)
  return slashed
}

/** Normalizes dot segments (`.` and `..`) inside path segments after the root. */
function normalizeSegments(rawSegments: readonly string[], allowLeadingParent: boolean): string[] {
  const out: string[] = []
  for (const part of rawSegments) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') {
        out.pop()
      } else if (allowLeadingParent) {
        out.push('..')
      }
      continue
    }
    out.push(part)
  }
  return out
}

/**
 * Normalizes a project path for target comparison using the target host's platform rules.
 * Windows paths use backslashes and case-insensitive matching; POSIX paths are case-sensitive.
 */
export function normalizeBotProjectPath(projectPath: string, platform: Platform): string {
  const trimmed = projectPath.trim()
  if (!trimmed) return ''
  if (platform === 'win32') {
    const cleaned = stripWindowsExtendedPrefix(trimmed).replace(/\//g, '\\')
    const uncMatch = cleaned.match(/^\\\\([^\\]+)\\([^\\]+)(?:\\(.*))?$/)
    if (uncMatch) {
      const server = uncMatch[1]!
      const share = uncMatch[2]!
      const tail = uncMatch[3] ? normalizeSegments(uncMatch[3].split('\\'), false) : []
      const joined =
        tail.length > 0 ? `\\\\${server}\\${share}\\${tail.join('\\')}` : `\\\\${server}\\${share}`
      return joined.toLowerCase()
    }
    const driveMatch = cleaned.match(/^([A-Za-z]:)(?:\\(.*))?$/)
    if (driveMatch) {
      const drive = driveMatch[1]!
      const rest = driveMatch[2]
      const segments = rest !== undefined ? normalizeSegments(rest.split('\\'), false) : []
      const joined = segments.length > 0 ? `${drive}\\${segments.join('\\')}` : `${drive}\\`
      return joined.toLowerCase()
    }
    const isRooted = cleaned.startsWith('\\')
    const segments = normalizeSegments(cleaned.split('\\'), !isRooted)
    const joined = isRooted ? `\\${segments.join('\\')}` : segments.join('\\')
    return joined.toLowerCase()
  }
  const isAbsolute = trimmed.startsWith('/')
  const segments = normalizeSegments(trimmed.split('/'), !isAbsolute)
  return isAbsolute ? `/${segments.join('/')}` : segments.join('/')
}

/** Whether `targetPath` is equal to `rootPath` or a descendant path inside it on `platform`. */
export function isBotPathEqualOrInside(
  targetPath: string,
  rootPath: string,
  platform: Platform,
): boolean {
  const target = normalizeBotProjectPath(targetPath, platform)
  const root = normalizeBotProjectPath(rootPath, platform)
  if (!target || !root) return false
  if (target === root) return true
  const sep = platform === 'win32' ? '\\' : '/'
  return target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

/** Extracts the folder basename of a project path using the target host's platform separators. */
export function botProjectBasename(projectPath: string, platform: Platform): string {
  const cleaned =
    platform === 'win32'
      ? stripWindowsExtendedPrefix(projectPath.trim()).replace(/\//g, '\\').replace(/\\+$/, '')
      : projectPath.trim().replace(/\/+$/, '')
  if (!cleaned) return projectPath
  const sep = platform === 'win32' ? '\\' : '/'
  const idx = cleaned.lastIndexOf(sep)
  return idx >= 0 ? cleaned.slice(idx + 1) || cleaned : cleaned
}

// High-risk POSIX directories blocked together with all of their descendants.
const POSIX_BLOCKED_SYSTEM_PREFIXES: readonly string[] = [
  '/etc',
  '/private/etc',
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin',
  '/usr/lib',
  '/usr/libexec',
  '/lib',
  '/lib64',
  '/boot',
  '/dev',
  '/proc',
  '/sys',
  '/root',
  '/var/root',
  '/private/var/root',
  '/var/db',
  '/private/var/db',
  '/run',
  '/var/run',
  '/private/var/run',
  '/system',
  '/library/keychains',
  '/library/security',
  '/library/preferences/systemconfiguration',
  '/library/launchdaemons',
  '/library/launchagents',
]

// High-risk POSIX top-level directories blocked as exact roots (subfolders such as /Users/alice/Docs stay allowed).
const POSIX_BLOCKED_EXACT_ROOTS: ReadonlySet<string> = new Set([
  '/users',
  '/home',
  '/volumes',
  '/mnt',
  '/media',
  '/usr',
  '/var',
  '/private',
  '/private/var',
  '/library',
  '/applications',
  '/opt',
])

// High-risk Windows top-level directories blocked together with all of their descendants.
const WINDOWS_BLOCKED_SYSTEM_ROOT_SEGMENTS: ReadonlySet<string> = new Set([
  'windows',
  'system volume information',
  '$recycle.bin',
  'recovery',
  'boot',
  'efi',
])

// High-risk Windows container directories blocked as exact roots (subfolders stay allowed unless matched below).
const WINDOWS_BLOCKED_EXACT_ROOT_SEGMENTS: ReadonlySet<string> = new Set([
  'users',
  'programdata',
  'program files',
  'program files (x86)',
])

// Secret, credential, and cryptographic directory segments blocked at any path depth (case-insensitive).
export const BLOCKED_SECRET_SEGMENTS: ReadonlySet<string> = new Set([
  '.ssh',
  '.gnupg',
  '.gpg',
  '.aws',
  '.kube',
  '.docker',
  '.azure',
  '.gcloud',
  '.password-store',
  '.1password',
  '.op',
  '.bitwarden',
  '.pki',
  '.git',
])

const BLOCKED_ENV_SEGMENT_RE = /^\.env(?:$|[._-]|rc$)/i

// Multi-segment sensitive credential store paths blocked anywhere inside a folder path.
export const BLOCKED_SECRET_CHAINS: readonly (readonly string[])[] = [
  ['library', 'keychains'],
  ['library', 'security'],
  ['library', 'cookies'],
  ['.config', 'gcloud'],
  ['.config', 'gh'],
  ['.config', 'op'],
  ['.config', '1password'],
  ['.config', 'sops'],
  ['.config', 'aws'],
  ['.local', 'share', 'keyrings'],
  ['appdata', 'roaming', 'microsoft', 'protect'],
  ['appdata', 'roaming', 'microsoft', 'credentials'],
  ['appdata', 'roaming', 'microsoft', 'crypto'],
  ['appdata', 'local', 'microsoft', 'credentials'],
  ['appdata', 'local', 'microsoft', 'vault'],
]

function normalizeSegmentKey(segment: string, platform: Platform): string {
  const cleaned = platform === 'win32' ? segment.replace(/[. ]+$/, '') : segment
  return cleaned.toLowerCase()
}

function hasSegmentChain(segments: readonly string[], chain: readonly string[]): boolean {
  if (segments.length < chain.length) return false
  for (let i = 0; i <= segments.length - chain.length; i++) {
    let matched = true
    for (let j = 0; j < chain.length; j++) {
      if (segments[i + j] !== chain[j]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

/** Whether `folderPath` uses a `~` home-directory prefix. */
export function isHomeRelativeBotFolderPath(folderPath: string, platform: Platform): boolean {
  const trimmed = folderPath.trim()
  return (
    trimmed === '~' ||
    trimmed.startsWith('~/') ||
    (platform === 'win32' && trimmed.startsWith('~\\'))
  )
}

/** Whether `folderPath` is an absolute path according to `platform` path rules. */
export function isAbsoluteBotFolderPath(folderPath: string, platform: Platform): boolean {
  const trimmed = folderPath.trim()
  if (!trimmed) return false
  if (platform === 'win32') {
    const cleaned = stripWindowsExtendedPrefix(trimmed)
    return /^[A-Za-z]:[\\/]/.test(cleaned) || /^\\\\[^\\]+\\[^\\]+/.test(cleaned)
  }
  return trimmed.startsWith('/')
}

/** Infers the path platform for a stored extra folder when a remote host snapshot is unavailable. */
export function inferBotFolderPlatform(
  folderPath: string,
  fallback: Platform = 'darwin',
): Platform {
  const trimmed = folderPath.trim()
  const cleaned = stripWindowsExtendedPrefix(trimmed)
  if (/^[A-Za-z]:[\\/]/.test(cleaned) || /^\\\\[^\\]+\\[^\\]+/.test(cleaned)) {
    return 'win32'
  }
  if (trimmed.startsWith('/')) {
    return fallback === 'win32' ? 'linux' : fallback
  }
  return fallback
}

function pathMatchesOrContains(a: string, b: string, platform: Platform): boolean {
  const caseInsensitive = platform === 'win32' || platform === 'darwin'
  const lhs = caseInsensitive ? a.toLowerCase() : a
  const rhs = caseInsensitive ? b.toLowerCase() : b
  if (lhs === rhs) return true
  const sep = platform === 'win32' ? '\\' : '/'
  const lhsPrefix = lhs.endsWith(sep) ? lhs : `${lhs}${sep}`
  const rhsPrefix = rhs.endsWith(sep) ? rhs : `${rhs}${sep}`
  return rhs.startsWith(lhsPrefix) || lhs.startsWith(rhsPrefix)
}

/** Result of validating whether a folder path is safe to authorize as a Bot extra folder. */
export type BotExtraFolderSafetyResult =
  { ok: true; normalizedPath: string } | { ok: false; code: BotExtraFolderDenyCode; reason: string }

/**
 * Validates that an extra Bot folder path is absolute and does not point to a filesystem root,
 * high-risk OS/system directory, user home root, secret/credential store, or Kettu data folder.
 */
export function checkBotExtraFolderSafety(
  folderPath: string,
  platform: Platform,
  options?: {
    homeDir?: string
    userDataPath?: string
    /** Allow unexpanded `~/sub` paths during remote pre-checks while still blocking `~` and secret segments. */
    allowHomePrefix?: boolean
  },
): BotExtraFolderSafetyResult {
  const trimmed = folderPath.trim()
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    return {
      ok: false,
      code: 'invalid_path',
      reason: 'Folder path is empty or contains invalid characters.',
    }
  }

  if (isHomeRelativeBotFolderPath(trimmed, platform)) {
    if (trimmed === '~' || trimmed === '~/' || (platform === 'win32' && trimmed === '~\\')) {
      return {
        ok: false,
        code: 'home_directory',
        reason:
          'Cannot authorize the entire home directory root. Choose a specific subfolder instead.',
      }
    }
    if (!options?.allowHomePrefix) {
      return {
        ok: false,
        code: 'not_absolute',
        reason: 'Folder path must be an absolute path.',
      }
    }
    const rawTail = trimmed.slice(2).split(/[\\/]+/)
    const normSegments = normalizeSegments(rawTail, true)
    if (normSegments.length === 0) {
      return {
        ok: false,
        code: 'home_directory',
        reason:
          'Cannot authorize the entire home directory root. Choose a specific subfolder instead.',
      }
    }
    if (normSegments[0] === '..') {
      return {
        ok: false,
        code: 'invalid_path',
        reason: 'Folder path must not traverse above the home directory.',
      }
    }
    const lowerSegs = normSegments.map((s) => normalizeSegmentKey(s, platform))
    if (lowerSegs.includes('.kettu')) {
      return {
        ok: false,
        code: 'kettu_data_directory',
        reason: 'Cannot authorize Kettu internal configuration or data directories.',
      }
    }
    for (const seg of lowerSegs) {
      if (BLOCKED_SECRET_SEGMENTS.has(seg) || BLOCKED_ENV_SEGMENT_RE.test(seg)) {
        return {
          ok: false,
          code: 'secret_directory',
          reason: `Cannot authorize secret or credential directory "${seg}".`,
        }
      }
    }
    for (const chain of BLOCKED_SECRET_CHAINS) {
      if (hasSegmentChain(lowerSegs, chain)) {
        return {
          ok: false,
          code: 'secret_directory',
          reason: `Cannot authorize credential store directory "${chain.join('/')}".`,
        }
      }
    }
    return { ok: true, normalizedPath: trimmed }
  }

  if (!isAbsoluteBotFolderPath(trimmed, platform)) {
    return {
      ok: false,
      code: 'not_absolute',
      reason: 'Folder path must be an absolute path.',
    }
  }

  const normalized = normalizeBotProjectPath(trimmed, platform)
  if (!normalized) {
    return { ok: false, code: 'invalid_path', reason: 'Folder path is invalid.' }
  }

  let segments: string[]
  if (platform === 'win32') {
    const uncMatch = normalized.match(/^\\\\([^\\]+)\\([^\\]+)(?:\\(.*))?$/)
    if (uncMatch) {
      const tail = uncMatch[3] ? uncMatch[3].split('\\').filter(Boolean) : []
      if (tail.length === 0) {
        return {
          ok: false,
          code: 'root_directory',
          reason: 'Cannot authorize a network share root. Choose a specific subfolder instead.',
        }
      }
      segments = tail
    } else {
      const driveMatch = normalized.match(/^[a-z]:\\(.*)$/)
      if (!driveMatch) {
        return { ok: false, code: 'not_absolute', reason: 'Folder path must be an absolute path.' }
      }
      const tail = driveMatch[1] ? driveMatch[1].split('\\').filter(Boolean) : []
      if (tail.length === 0) {
        return {
          ok: false,
          code: 'root_directory',
          reason: 'Cannot authorize a drive root. Choose a specific subfolder instead.',
        }
      }
      segments = tail
    }
  } else {
    if (normalized === '/') {
      return {
        ok: false,
        code: 'root_directory',
        reason: 'Cannot authorize the filesystem root "/". Choose a specific subfolder instead.',
      }
    }
    segments = normalized.slice(1).split('/').filter(Boolean)
    if (segments.length === 0) {
      return {
        ok: false,
        code: 'root_directory',
        reason: 'Cannot authorize the filesystem root "/". Choose a specific subfolder instead.',
      }
    }
  }

  const lowerSegments = segments.map((s) => normalizeSegmentKey(s, platform))

  // Check Kettu internal data directory first.
  if (lowerSegments.includes('.kettu')) {
    return {
      ok: false,
      code: 'kettu_data_directory',
      reason: 'Cannot authorize Kettu internal configuration or data directories.',
    }
  }
  if (options?.userDataPath) {
    const userDataNorm = normalizeBotProjectPath(options.userDataPath, platform)
    if (userDataNorm && pathMatchesOrContains(normalized, userDataNorm, platform)) {
      return {
        ok: false,
        code: 'kettu_data_directory',
        reason: 'Cannot authorize Kettu application data directory or its parent.',
      }
    }
  }

  // Check secret/credential directories at any depth.
  for (const seg of lowerSegments) {
    if (BLOCKED_SECRET_SEGMENTS.has(seg) || BLOCKED_ENV_SEGMENT_RE.test(seg)) {
      return {
        ok: false,
        code: 'secret_directory',
        reason: `Cannot authorize secret or credential directory "${seg}".`,
      }
    }
  }
  for (const chain of BLOCKED_SECRET_CHAINS) {
    if (hasSegmentChain(lowerSegments, chain)) {
      return {
        ok: false,
        code: 'secret_directory',
        reason: `Cannot authorize credential store directory "${chain.join('/')}".`,
      }
    }
  }

  // Check OS/system protected directories.
  if (platform === 'win32') {
    const isDrivePath = /^[a-z]:\\/.test(normalized)
    if (isDrivePath) {
      const first = lowerSegments[0]!
      if (WINDOWS_BLOCKED_SYSTEM_ROOT_SEGMENTS.has(first)) {
        return {
          ok: false,
          code: 'system_directory',
          reason: `Cannot authorize protected Windows system directory "${normalized}".`,
        }
      }
      if (lowerSegments.length === 1 && WINDOWS_BLOCKED_EXACT_ROOT_SEGMENTS.has(first)) {
        return {
          ok: false,
          code: 'system_directory',
          reason: `Cannot authorize top-level system directory "${normalized}". Choose a specific subfolder instead.`,
        }
      }
      if (lowerSegments.length === 2 && first === 'users') {
        return {
          ok: false,
          code: 'home_directory',
          reason:
            'Cannot authorize the entire user home directory root. Choose a specific subfolder instead.',
        }
      }
    }
  } else {
    const lowerPosix = `/${lowerSegments.join('/')}`
    if (POSIX_BLOCKED_EXACT_ROOTS.has(lowerPosix)) {
      return {
        ok: false,
        code: 'system_directory',
        reason: `Cannot authorize top-level system directory "${normalized}". Choose a specific subfolder instead.`,
      }
    }
    for (const prefix of POSIX_BLOCKED_SYSTEM_PREFIXES) {
      if (lowerPosix === prefix || lowerPosix.startsWith(`${prefix}/`)) {
        return {
          ok: false,
          code: 'system_directory',
          reason: `Cannot authorize protected system directory "${normalized}".`,
        }
      }
    }
    if (
      lowerSegments.length === 2 &&
      (lowerSegments[0] === 'users' || lowerSegments[0] === 'home')
    ) {
      return {
        ok: false,
        code: 'home_directory',
        reason:
          'Cannot authorize the entire user home directory root. Choose a specific subfolder instead.',
      }
    }
  }

  // Check exact match against the host's reported home directory.
  if (options?.homeDir) {
    const homeNorm = normalizeBotProjectPath(options.homeDir, platform)
    if (homeNorm) {
      const caseInsensitive = platform === 'win32' || platform === 'darwin'
      const sameHome = caseInsensitive
        ? normalized.toLowerCase() === homeNorm.toLowerCase()
        : normalized === homeNorm
      if (sameHome) {
        return {
          ok: false,
          code: 'home_directory',
          reason:
            'Cannot authorize the entire user home directory root. Choose a specific subfolder instead.',
        }
      }
    }
  }

  return { ok: true, normalizedPath: normalized }
}

/** Returns the normalized extra folders configured on a single authorized host entry. */
export function effectiveExtraFolders(
  host: Pick<BotAuthorizedHost, 'extraFolders'>,
): BotAuthorizedFolder[] {
  return normalizeExtraFolderList(host.extraFolders)
}

/** Counts the total number of extra authorized folders across all authorized host entries. */
export function countAuthorizedExtraFolders(hosts: readonly BotAuthorizedHost[]): number {
  let total = 0
  for (const entry of hosts) {
    total += entry.extraFolders?.length ?? 0
  }
  return total
}

/** Machine-readable reason code when a Bot target dispatch check fails. */
export type AuthorizedBotTargetDenyCode =
  | 'invalid_path'
  | 'dangerous_path'
  | 'host_not_found'
  | 'host_unauthorized'
  | 'project_unauthorized'
  | 'project_unregistered'
  | 'host_offline_unknown'

/** Result of checking whether a Bot is authorized to dispatch to a (hostId, projectPath) target. */
export type AuthorizedBotTargetResult =
  | {
      ok: true
      host: BotHostTarget
      project: HostTargetProject
      source: 'project' | 'extra_folder'
      folderAccess?: BotFolderAccess
      /** Authorized enclosing project root when `source === 'extra_folder'` inherits from a project grant. */
      inheritedProjectPath?: string
    }
  | {
      ok: false
      code: AuthorizedBotTargetDenyCode
      reason: string
      host?: BotHostTarget
      matchedRegisteredProject?: HostTargetProject
    }

/** Minimal Bot target authorization fields accepted by target filtering and resolution helpers. */
export interface BotTargetPolicy {
  authorizedHosts?: BotAuthorizedHost[]
  targetMode?: BotTargetMode
  targets?: BotTargetRef[]
  legacyExpandAllPending?: boolean
}

interface EffectiveHostRule {
  allProjects: boolean
  projects: BotAuthorizedProject[]
  extraFolders: BotAuthorizedFolder[]
}

function buildEffectiveHostRules(
  bot: BotTargetPolicy,
  allTargets: readonly BotHostTarget[],
  grants?: readonly BotTemporaryGrant[],
): Map<string | null, EffectiveHostRule> {
  const rules = new Map<string | null, EffectiveHostRule>()

  const addAll = (hostId: string | null, extraFolders: readonly BotAuthorizedFolder[] = []) => {
    const existing = rules.get(hostId)
    const mergedExtra = normalizeExtraFolderList([
      ...(existing?.extraFolders ?? []),
      ...extraFolders,
    ])
    rules.set(hostId, { allProjects: true, projects: [], extraFolders: mergedExtra })
  }

  const addSelected = (
    hostId: string | null,
    projects: readonly BotAuthorizedProject[],
    extraFolders: readonly BotAuthorizedFolder[] = [],
  ) => {
    const existing = rules.get(hostId)
    const mergedExtra = normalizeExtraFolderList([
      ...(existing?.extraFolders ?? []),
      ...extraFolders,
    ])
    if (existing?.allProjects) {
      rules.set(hostId, { ...existing, extraFolders: mergedExtra })
      return
    }
    const nextProjects = existing ? [...existing.projects, ...projects] : [...projects]
    rules.set(hostId, {
      allProjects: false,
      projects: nextProjects,
      extraFolders: mergedExtra,
    })
  }

  if (bot.authorizedHosts === undefined && bot.targetMode === 'all') {
    for (const host of allTargets) addAll(host.hostId)
  } else {
    const hosts = effectiveAuthorizedHosts(bot)
    for (const entry of hosts) {
      const extra = effectiveExtraFolders(entry)
      if (entry.projectMode === 'all_projects') {
        addAll(entry.hostId, extra)
      } else {
        addSelected(entry.hostId, entry.projects, extra)
      }
    }
  }

  if (grants) {
    for (const grant of grants) {
      const folders: BotAuthorizedFolder[] = (grant.folderPaths ?? []).map((path) => ({
        path,
        access: (grant.level ?? 'read') === 'read' ? 'read' : 'write',
      }))
      if (grant.projectMode === 'all_projects') {
        addAll(grant.hostId, folders)
      } else {
        addSelected(
          grant.hostId,
          grant.projectPaths.map((p) => ({ path: p })),
          folders,
        )
      }
    }
  }

  return rules
}

function safeExtraFoldersForHost(
  folders: readonly BotAuthorizedFolder[],
  platform: Platform,
): BotAuthorizedFolder[] {
  const out: BotAuthorizedFolder[] = []
  const seen = new Set<string>()
  for (const folder of folders) {
    const safety = checkBotExtraFolderSafety(folder.path, platform)
    if (!safety.ok) continue
    const key = normalizeBotProjectPath(folder.path, platform)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push({
      path: folder.path,
      name: folder.name || botProjectBasename(folder.path, platform),
      access: folder.access,
    })
  }
  return out
}

/**
 * Filters a full list of discovered host targets down to only the hosts, registered projects, and
 * safe extra folders authorized by the Bot's explicit `authorizedHosts` allowlist (plus session grants).
 */
export function filterAuthorizedTargets(
  bot: BotTargetPolicy,
  allTargets: readonly BotHostTarget[],
  grants?: readonly BotTemporaryGrant[],
): BotHostTarget[] {
  const rules = buildEffectiveHostRules(bot, allTargets, grants)
  if (rules.size === 0) return []

  const authorized: BotHostTarget[] = []
  for (const host of allTargets) {
    const rule = rules.get(host.hostId)
    if (!rule) continue
    const extraFolders = safeExtraFoldersForHost(rule.extraFolders, host.platform)
    const extraField = extraFolders.length > 0 ? { extraFolders } : {}
    if (rule.allProjects) {
      authorized.push({ ...host, projects: [...host.projects], ...extraField })
      continue
    }
    if (rule.projects.length === 0 && extraFolders.length === 0) continue
    const allowedKeys = new Set(
      rule.projects.map((proj) => normalizeBotProjectPath(proj.path, host.platform)),
    )
    if (host.hostId === null || hostReachable(host) || host.projects.length > 0) {
      const projects = host.projects.filter((proj) =>
        allowedKeys.has(normalizeBotProjectPath(proj.path, host.platform)),
      )
      if (projects.length === 0 && extraFolders.length === 0) continue
      authorized.push({ ...host, projects, ...extraField })
    } else {
      // Offline remote host whose live project list is unavailable: show explicit allowlist entries
      // so the user and Bot can still inspect offline status and queue waiting_host requests.
      const seen = new Set<string>()
      const projects: { path: string; name: string }[] = []
      for (const proj of rule.projects) {
        const key = normalizeBotProjectPath(proj.path, host.platform)
        if (!key || seen.has(key)) continue
        seen.add(key)
        projects.push({
          path: proj.path,
          name: proj.name || botProjectBasename(proj.path, host.platform),
        })
      }
      if (projects.length > 0 || extraFolders.length > 0) {
        authorized.push({ ...host, projects, ...extraField })
      }
    }
  }
  return authorized
}

/**
 * Returns minimal non-sensitive metadata for paired computers not currently authorized for this Bot.
 * Projects, agents, and host load are intentionally omitted to prevent cross-host information leaks.
 */
export function listUnassignedHosts(
  bot: BotTargetPolicy,
  allTargets: readonly BotHostTarget[],
  grants?: readonly BotTemporaryGrant[],
): BotUnassignedHostIndex[] {
  const authorizedIds = new Set(
    filterAuthorizedTargets(bot, allTargets, grants).map((host) => host.hostId),
  )
  const unassigned: BotUnassignedHostIndex[] = []
  for (const host of allTargets) {
    if (authorizedIds.has(host.hostId)) continue
    unassigned.push({
      hostId: host.hostId,
      name: host.name,
      platform: host.platform,
      online: host.online,
    })
  }
  return unassigned
}

/**
 * Authoritatively checks whether a Bot may dispatch to `(targetHostId, projectPath)` against the
 * discovered registered projects, explicit extra folders on each host, and optional session grants.
 * Never allows unauthorized computers, unregistered arbitrary paths, or high-risk system/secret roots.
 */
export function resolveAuthorizedTarget(
  bot: BotTargetPolicy,
  targetHostId: string | null,
  projectPath: string,
  allTargets: readonly BotHostTarget[],
  grants?: readonly BotTemporaryGrant[],
): AuthorizedBotTargetResult {
  const cleanPath = projectPath.trim()
  if (!cleanPath) {
    return { ok: false, code: 'invalid_path', reason: 'Project path is required.' }
  }

  const hostInfo = allTargets.find((host) => host.hostId === targetHostId)
  if (!hostInfo) {
    return {
      ok: false,
      code: 'host_not_found',
      reason:
        targetHostId === null
          ? 'Local Home Host target is unavailable.'
          : `Remote computer "${targetHostId}" is not a paired host.`,
    }
  }

  const wantKey = normalizeBotProjectPath(cleanPath, hostInfo.platform)
  const matched = hostInfo.projects.find(
    (proj) => normalizeBotProjectPath(proj.path, hostInfo.platform) === wantKey,
  )

  const rules = buildEffectiveHostRules(bot, allTargets, grants)
  const rule = rules.get(targetHostId)

  if (!rule) {
    return {
      ok: false,
      code: 'host_unauthorized',
      reason: `Computer "${hostInfo.name}" is not authorized for this Bot.`,
      host: hostInfo,
      ...(matched ? { matchedRegisteredProject: matched } : {}),
    }
  }

  const hasParentTraversalSegment = (rawPath: string): boolean =>
    /(?:^|[\\/])\.\.(?:$|[\\/])/.test(rawPath)

  const matchExtraFolder = (): AuthorizedBotTargetResult | null => {
    const exact = rule.extraFolders.find(
      (item) => normalizeBotProjectPath(item.path, hostInfo.platform) === wantKey,
    )
    let folder = exact
    if (!folder) {
      let bestLen = -1
      for (const item of rule.extraFolders) {
        if (!isBotPathEqualOrInside(cleanPath, item.path, hostInfo.platform)) continue
        const itemKey = normalizeBotProjectPath(item.path, hostInfo.platform)
        if (
          itemKey.length > bestLen ||
          (itemKey.length === bestLen && item.access === 'write' && folder?.access !== 'write')
        ) {
          folder = item
          bestLen = itemKey.length
        }
      }
    }
    if (!folder) return null
    if (hasParentTraversalSegment(cleanPath)) {
      return {
        ok: false,
        code: 'invalid_path',
        reason: `Folder path "${cleanPath}" must not contain ".." traversal segments.`,
        host: hostInfo,
      }
    }
    const targetPath = exact ? folder.path : cleanPath
    const rootSafety = checkBotExtraFolderSafety(folder.path, hostInfo.platform)
    if (!rootSafety.ok) {
      return {
        ok: false,
        code: 'dangerous_path',
        reason: rootSafety.reason,
        host: hostInfo,
      }
    }
    const targetSafety = exact
      ? rootSafety
      : checkBotExtraFolderSafety(targetPath, hostInfo.platform)
    if (!targetSafety.ok) {
      return {
        ok: false,
        code: 'dangerous_path',
        reason: targetSafety.reason,
        host: hostInfo,
      }
    }
    return {
      ok: true,
      host: hostInfo,
      project: {
        path: targetPath,
        name: exact
          ? folder.name || botProjectBasename(folder.path, hostInfo.platform)
          : botProjectBasename(targetPath, hostInfo.platform),
      },
      source: 'extra_folder',
      folderAccess: folder.access,
    }
  }

  const findDeepestStrictEnclosing = <T extends { path: string; name?: string }>(
    items: readonly T[],
  ): T | null => {
    let best: T | null = null
    let bestLen = -1
    for (const item of items) {
      if (!isBotPathEqualOrInside(cleanPath, item.path, hostInfo.platform)) continue
      const itemKey = normalizeBotProjectPath(item.path, hostInfo.platform)
      if (!itemKey || itemKey === wantKey) continue
      if (itemKey.length > bestLen) {
        best = item
        bestLen = itemKey.length
      }
    }
    return best
  }

  const enclosingProject:
    | { kind: 'authorized'; project: { path: string; name?: string } }
    | { kind: 'unauthorized'; project: { path: string; name: string } }
    | { kind: 'none' } = (() => {
    if (matched) return { kind: 'none' }
    if (rule.allProjects) {
      const enclosing = findDeepestStrictEnclosing(hostInfo.projects)
      return enclosing ? { kind: 'authorized', project: enclosing } : { kind: 'none' }
    }
    if (targetHostId === null || hostReachable(hostInfo) || hostInfo.projects.length > 0) {
      const enclosing = findDeepestStrictEnclosing(hostInfo.projects)
      if (!enclosing) return { kind: 'none' }
      const enclosingKey = normalizeBotProjectPath(enclosing.path, hostInfo.platform)
      const isAllowed = rule.projects.some(
        (proj) => normalizeBotProjectPath(proj.path, hostInfo.platform) === enclosingKey,
      )
      return isAllowed
        ? { kind: 'authorized', project: enclosing }
        : { kind: 'unauthorized', project: enclosing }
    }
    const enclosing = findDeepestStrictEnclosing(rule.projects)
    return enclosing ? { kind: 'authorized', project: enclosing } : { kind: 'none' }
  })()

  const attachInheritedProject = (result: AuthorizedBotTargetResult): AuthorizedBotTargetResult => {
    if (
      result.ok &&
      result.source === 'extra_folder' &&
      enclosingProject.kind === 'authorized' &&
      !hasParentTraversalSegment(cleanPath)
    ) {
      return { ...result, inheritedProjectPath: enclosingProject.project.path }
    }
    return result
  }

  const matchInheritedProjectSubdir = (parentProject: {
    path: string
    name?: string
  }): AuthorizedBotTargetResult => {
    if (hasParentTraversalSegment(cleanPath)) {
      return {
        ok: false,
        code: 'invalid_path',
        reason: `Project subdirectory "${cleanPath}" must not contain ".." traversal segments.`,
        host: hostInfo,
      }
    }
    const rootSafety = checkBotExtraFolderSafety(parentProject.path, hostInfo.platform)
    if (!rootSafety.ok) {
      return {
        ok: false,
        code: 'dangerous_path',
        reason: rootSafety.reason,
        host: hostInfo,
      }
    }
    const targetSafety = checkBotExtraFolderSafety(cleanPath, hostInfo.platform)
    if (!targetSafety.ok) {
      return {
        ok: false,
        code: 'dangerous_path',
        reason: targetSafety.reason,
        host: hostInfo,
      }
    }
    return {
      ok: true,
      host: hostInfo,
      project: {
        path: cleanPath,
        name: botProjectBasename(cleanPath, hostInfo.platform),
      },
      source: 'extra_folder',
      inheritedProjectPath: parentProject.path,
    }
  }

  if (rule.allProjects) {
    if (matched) {
      return { ok: true, host: hostInfo, project: matched, source: 'project' }
    }
    const extraVerdict = matchExtraFolder()
    if (extraVerdict) return attachInheritedProject(extraVerdict)
    if (enclosingProject.kind === 'authorized') {
      return matchInheritedProjectSubdir(enclosingProject.project)
    }
    if (targetHostId !== null && !hostReachable(hostInfo) && !hostInfo.projects.length) {
      return {
        ok: false,
        code: 'host_offline_unknown',
        reason: `Remote computer "${hostInfo.name}" ${hostInfo.stale ? 'cannot be asked right now' : 'is offline'} and its registered project list is unavailable.`,
        host: hostInfo,
      }
    }
    return {
      ok: false,
      code: 'project_unregistered',
      reason: `Project "${cleanPath}" is not a registered project or authorized folder on "${hostInfo.name}".`,
      host: hostInfo,
    }
  }

  // selected_projects on this host
  const allowedProj = rule.projects.find(
    (proj) => normalizeBotProjectPath(proj.path, hostInfo.platform) === wantKey,
  )
  if (!allowedProj) {
    const extraVerdict = matchExtraFolder()
    if (extraVerdict) return attachInheritedProject(extraVerdict)
    if (enclosingProject.kind === 'authorized') {
      return matchInheritedProjectSubdir(enclosingProject.project)
    }
    if (enclosingProject.kind === 'unauthorized') {
      return {
        ok: false,
        code: 'project_unauthorized',
        reason: `Project "${enclosingProject.project.path}" on "${hostInfo.name}" is not in this Bot's authorized targets.`,
        host: hostInfo,
        matchedRegisteredProject: enclosingProject.project,
      }
    }
    const listed = targetHostId === null || hostReachable(hostInfo) || hostInfo.projects.length > 0
    if (listed && !matched) {
      return {
        ok: false,
        code: 'project_unregistered',
        reason: `Project "${cleanPath}" is not a registered project or authorized folder on "${hostInfo.name}".`,
        host: hostInfo,
      }
    }
    return {
      ok: false,
      code: 'project_unauthorized',
      reason: `Project "${cleanPath}" on "${hostInfo.name}" is not in this Bot's authorized targets.`,
      host: hostInfo,
      ...(matched ? { matchedRegisteredProject: matched } : {}),
    }
  }

  if (targetHostId === null || hostReachable(hostInfo) || hostInfo.projects.length > 0) {
    if (!matched) {
      const extraVerdict = matchExtraFolder()
      if (extraVerdict) return extraVerdict
      return {
        ok: false,
        code: 'project_unregistered',
        reason: `Project "${cleanPath}" is not a registered project on "${hostInfo.name}".`,
        host: hostInfo,
      }
    }
    return { ok: true, host: hostInfo, project: matched, source: 'project' }
  }

  // Offline remote host without a cached live project list: allow queuing waiting_host for an
  // explicitly allowlisted target; retryPending re-verifies against the live project list on reconnect.
  return {
    ok: true,
    host: hostInfo,
    project: {
      path: allowedProj.path,
      name: allowedProj.name || botProjectBasename(allowedProj.path, hostInfo.platform),
    },
    source: 'project',
  }
}

/**
 * Resolves a project named for an offline computer, whose live project list is out of reach,
 * against what is known of it there: the projects and folders the Bot may use, from its grants
 * and the computer's last listed projects. An absolute path passes as given; a name that fits
 * more than one fails with the candidates.
 */
export function resolveOfflineBotProject(
  ref: string,
  host: Pick<BotHostTarget, 'name' | 'platform' | 'projects' | 'extraFolders'>,
): { ok: true; path: string; name: string } | { ok: false; reason: string } {
  const clean = ref.trim()
  const known = new Map<string, { path: string; name: string }>()
  const add = (path: string, name: string | undefined): void => {
    const key = normalizeBotProjectPath(path, host.platform)
    if (!key || known.has(key)) return
    known.set(key, { path, name: name?.trim() || botProjectBasename(path, host.platform) })
  }
  for (const project of host.projects) add(project.path, project.name)
  for (const folder of host.extraFolders ?? []) add(folder.path, folder.name)
  const list = (items: Iterable<{ path: string; name: string }>): string =>
    [...items].map((item) => `${item.name} (${item.path})`).join(', ')

  if (isAbsoluteBotFolderPath(clean, host.platform)) {
    const exact = known.get(normalizeBotProjectPath(clean, host.platform))
    return exact
      ? { ok: true, ...exact }
      : { ok: true, path: clean, name: botProjectBasename(clean, host.platform) }
  }
  const lower = clean.toLowerCase()
  const matches = [...known.values()].filter(
    (item) =>
      item.name.toLowerCase() === lower ||
      botProjectBasename(item.path, host.platform).toLowerCase() === lower,
  )
  if (matches.length === 1) return { ok: true, ...matches[0]! }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: `Project "${clean}" fits more than one project on "${host.name}": ${list(matches)}. Pass the path of the one you mean.`,
    }
  }
  return {
    ok: false,
    reason: `"${host.name}" is offline and no project named "${clean}" is known there. Known projects: ${list(known.values()) || '(none)'}. Pass the project's full path.`,
  }
}

export function isBotLimits(value: unknown): value is BotLimits {
  if (typeof value !== 'object' || value === null) return false
  const o = value as Record<string, unknown>
  const validIntOrNull = (v: unknown, min: number, max: number): boolean =>
    v === null || (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max)
  const validOptionalIntOrNull = (v: unknown, min: number, max: number): boolean =>
    v === undefined || validIntOrNull(v, min, max)
  return (
    validIntOrNull(o.maxConcurrent, BOT_MAX_CONCURRENT_MIN, BOT_MAX_CONCURRENT_MAX) &&
    validIntOrNull(o.maxDaily, BOT_MAX_DAILY_MIN, BOT_MAX_DAILY_MAX) &&
    (o.timeLimitMinutes === null || isTimeLimit(o.timeLimitMinutes)) &&
    validIntOrNull(o.maxUnattendedRounds, BOT_MAX_ROUNDS_MIN, BOT_MAX_ROUNDS_MAX) &&
    validOptionalIntOrNull(
      o.inactivityLimitMinutes,
      BOT_INACTIVITY_LIMIT_MIN,
      BOT_INACTIVITY_LIMIT_MAX,
    )
  )
}

export function isBotGlobalSettings(value: unknown): value is BotGlobalSettings {
  if (typeof value !== 'object' || value === null) return false
  const o = value as Record<string, unknown>
  return (
    (o.maxConcurrent === null ||
      (typeof o.maxConcurrent === 'number' &&
        Number.isInteger(o.maxConcurrent) &&
        o.maxConcurrent >= BOT_GLOBAL_CONCURRENT_MIN &&
        o.maxConcurrent <= BOT_GLOBAL_CONCURRENT_MAX)) &&
    typeof o.allowAgentHandoff === 'boolean' &&
    (o.excludeArchivedWorkFromSearch === undefined ||
      typeof o.excludeArchivedWorkFromSearch === 'boolean')
  )
}

export function isBotHandle(value: unknown): value is string {
  return typeof value === 'string' && BOT_HANDLE_RE.test(value)
}

export function isBotRequestSourceKind(value: unknown): value is BotRequestSourceKind {
  return (
    value === 'main' ||
    value === 'mention' ||
    value === 'handoff' ||
    value === 'channel' ||
    value === 'routine' ||
    value === 'webhook'
  )
}

/** Whether a request originated from an external or unattended source rather than in-app user chat. */
export function isExternalBotSource(kind: BotRequestSourceKind | undefined): boolean {
  return kind === 'channel' || kind === 'routine' || kind === 'webhook'
}

function cleanStringList(value: unknown, max = 100): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.length > 200 || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= max) break
  }
  return out
}

/** An entry's agent, model and effort, checked; null when it names no agent. */
export function parseBotChatStart(raw: unknown): BotChatStart | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (!isAgentId(o.agentId)) return null
  const text = (value: unknown) =>
    typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : null
  const serviceTier = text(o.serviceTier)
  return {
    agentId: o.agentId,
    model: text(o.model),
    effort: text(o.effort),
    ...(serviceTier !== null ? { serviceTier } : {}),
  }
}

/** An entry's project, checked; null when it names none. */
export function parseBotChannelProject(raw: unknown): BotChannelProject | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (typeof o.path !== 'string' || !o.path.trim() || o.path.length > 4096) return null
  if (o.hostId !== null && (typeof o.hostId !== 'string' || !o.hostId || o.hostId.length > 128)) {
    return null
  }
  const name = typeof o.name === 'string' && o.name.trim() ? o.name.trim().slice(0, 200) : o.path
  return { hostId: o.hostId, path: o.path, name }
}

/** Normalizes per-Bot plugin channel bindings (`Record<channelKey, BotChannelBinding>`). */
export function normalizeBotChannels(raw: unknown): BotChannelsConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const result: BotChannelsConfig = {}
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!parseBotChannelKey(key)) continue
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const o = entry as Record<string, unknown>
    const binding: BotChannelBinding = { enabled: o.enabled === true }
    if (isBotChannelReplySend(o.replyMode)) binding.replyMode = o.replyMode
    // Before group replies could wait for the owner, `summary` and `full` meant sent at that length.
    else if (isBotChannelReplyLength(o.replyMode)) {
      binding.replyMode = 'auto'
      binding.replyLength = o.replyMode
    }
    if (isBotChannelReplyLength(o.replyLength)) binding.replyLength = o.replyLength
    const scope = cleanStringList(o.scope, 200)
    if (scope.length > 0) binding.scope = scope
    if (isBotGrantLevel(o.maxLevel)) {
      binding.maxLevel = upgradeBotGrantLevel(o.maxLevel)
    }
    const access = parseRoleChoices(o.access)
    if (access) {
      binding.access = access
      const owner = access[BOT_OWNER_ROLE]
      if (owner) binding.maxLevel = levelOfTurnAccess(owner === 'act' ? 'act' : 'ask')
    }
    const chatAccess = parseChatRoleChoices(o.chatAccess)
    if (chatAccess) binding.chatAccess = chatAccess
    const start = parseBotChatStart(o.start)
    if (start) binding.start = start
    const project = parseBotChannelProject(o.project)
    if (project) binding.project = project
    result[key] = binding
  }
  return result
}

/** Normalizes host-level shared config for a plugin Bot channel. */
export function normalizeBotChannelConfig(raw: unknown): BotChannelConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_BOT_CHANNEL_CONFIG, ownerIds: [], allowedChatIds: [] }
  }
  const o = raw as Record<string, unknown>
  return {
    enabled: o.enabled === true,
    defaultBotId:
      typeof o.defaultBotId === 'string' && o.defaultBotId.trim().length > 0
        ? o.defaultBotId.trim().slice(0, 128)
        : null,
    ownerIds: cleanStringList(o.ownerIds, 100),
    allowGroupMention: o.allowGroupMention === true,
    allowedChatIds: cleanStringList(o.allowedChatIds, 200),
  }
}

/** Converts a user-provided Bot display name into a valid default @handle. */
export function slugifyBotHandle(input: string): string {
  const clean = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return clean && BOT_HANDLE_RE.test(clean) ? clean : 'bot'
}

/** Computes the highest-priority badge status for a Bot avatar. */
export function computeBotStatus(
  bot: Pick<Bot, 'paused'>,
  counts: { needsYouCount: number; activeCount: number; mainRunning?: boolean },
): BotStatus {
  if (counts.needsYouCount > 0) return 'needs_you'
  if (counts.activeCount > 0 || counts.mainRunning) return 'running'
  if (bot.paused) return 'paused'
  return 'idle'
}

/** 归一化并裁剪部分传入的 BotLimits；显式传 null 或缺省均表示无限制。 */
export function normalizeBotLimits(partial?: Partial<BotLimits>): BotLimits {
  const clamp = (
    value: unknown,
    min: number,
    max: number,
    fallback: number | null,
  ): number | null => {
    if (value === null) return null
    if (typeof value === 'number' && Number.isInteger(value)) {
      return Math.min(max, Math.max(min, value))
    }
    return fallback
  }
  const inactivityLimitMinutes = clamp(
    partial?.inactivityLimitMinutes,
    BOT_INACTIVITY_LIMIT_MIN,
    BOT_INACTIVITY_LIMIT_MAX,
    null,
  )
  return {
    maxConcurrent: clamp(
      partial?.maxConcurrent,
      BOT_MAX_CONCURRENT_MIN,
      BOT_MAX_CONCURRENT_MAX,
      DEFAULT_BOT_LIMITS.maxConcurrent,
    ),
    maxDaily: clamp(
      partial?.maxDaily,
      BOT_MAX_DAILY_MIN,
      BOT_MAX_DAILY_MAX,
      DEFAULT_BOT_LIMITS.maxDaily,
    ),
    timeLimitMinutes:
      partial?.timeLimitMinutes === null
        ? null
        : isTimeLimit(partial?.timeLimitMinutes)
          ? partial.timeLimitMinutes
          : DEFAULT_BOT_LIMITS.timeLimitMinutes,
    maxUnattendedRounds: clamp(
      partial?.maxUnattendedRounds,
      BOT_MAX_ROUNDS_MIN,
      BOT_MAX_ROUNDS_MAX,
      DEFAULT_BOT_LIMITS.maxUnattendedRounds,
    ),
    ...(inactivityLimitMinutes !== null ? { inactivityLimitMinutes } : {}),
  }
}

/** Extracts the target Bot handle and remaining text from a leading `@handle` message. */
export function parseLeadingBotMention(text: string): { handle: string; body: string } | null {
  const match = text.match(/^@([a-z0-9][a-z0-9_-]{0,31})(?:\s+([\s\S]*))?$/i)
  if (!match) return null
  return {
    handle: match[1]!.toLowerCase(),
    body: (match[2] ?? '').trim(),
  }
}

/** 句中 `@handle` 命中的真实 Bot 摘要，用于向底层 Agent 注入隐藏交接引导。 */
export interface BotMentionTarget {
  id: string
  name: string
  handle: string
  paused?: boolean
  /** Paired host ID when this Bot lives on another host; omitted for local Bots. */
  hostId?: string
  /** Paired host display name when this Bot lives on another host; omitted for local Bots. */
  hostName?: string
}

/** 普通会话中 `handoff_to_bot` 工具的当前可用状态。 */
export type BotMentionGuidanceMode = 'enabled' | 'disabled_by_setting' | 'mcp_unavailable'

/**
 * 匹配文本中符合词边界的 `@handle`（与 `parseLeadingBotMention` 使用同一套 handle 字符规范）：
 * - 允许中文、标点、空白等紧贴（如「让@auditor帮我审一下」「Ask @auditor.」）；
 * - 排除邮箱（`foo@auditor.com`）、域名/文件名（`@auditor.com`、`@auditor.ts`）、
 *   路径/作用域包（`@scope/pkg`、`/path/@auditor`）及超长标识符。
 */
const INLINE_BOT_MENTION_RE =
  /(?<![a-zA-Z0-9._+/\\@-])@([a-z0-9][a-z0-9_-]{0,31})(?![a-zA-Z0-9_@/-]|\\|\.[a-zA-Z0-9])/gi

/** 提取消息文本中出现的所有候选 Bot handle（统一转小写，按首次出现顺序去重）。 */
export function extractBotMentionHandles(text: string): string[] {
  if (!text.includes('@')) return []
  const seen = new Set<string>()
  const out: string[] = []
  INLINE_BOT_MENTION_RE.lastIndex = 0
  for (
    let match = INLINE_BOT_MENTION_RE.exec(text);
    match;
    match = INLINE_BOT_MENTION_RE.exec(text)
  ) {
    const handle = match[1]!.toLowerCase()
    if (seen.has(handle)) continue
    seen.add(handle)
    out.push(handle)
  }
  return out
}

/** 清洗 Bot 名称中的换行和尖括号，避免在 `<kettu-bot-mention>` 隐藏块中破坏标签边界。 */
function cleanMentionBotName(name: string): string {
  return (
    name
      .replace(/[\r\n<>]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Bot'
  )
}

/**
 * 为普通会话中提及的真实 Bot 构造仅发往底层 Agent 的 `<kettu-bot-mention>` 隐藏引导块；
 * 仅在命中真实可见 Bot 时返回非空文本，无命中时返回 null。
 */
export function buildBotMentionGuidance(
  targets: readonly BotMentionTarget[],
  mode: BotMentionGuidanceMode,
): string | null {
  if (targets.length === 0) return null
  const lines = targets.map((bot) => {
    const hostSuffix = bot.hostId
      ? `, host: ${cleanMentionBotName(bot.hostName ?? bot.hostId)} [${bot.hostId}]`
      : ''
    const label = `"${cleanMentionBotName(bot.name)}" (@${bot.handle}${hostSuffix})`
    return bot.paused ? `- ${label} [paused]` : `- ${label}`
  })
  const firstActive = targets.find((bot) => !bot.paused)
  const firstHandle = targets[0]!.handle
  const anyPaused = targets.some((bot) => bot.paused === true)
  const body: string[] = ['The user mentioned existing Kettu Bot(s):', ...lines]
  if (mode === 'enabled') {
    if (firstActive) {
      const exampleArgs = firstActive.hostId
        ? `bot: "@${firstActive.handle}", host: "${firstActive.hostId}"`
        : `bot: "@${firstActive.handle}"`
      body.push(
        `If the user wants to delegate a task to any active Bot above, you MUST call \`handoff_to_bot\` with its handle (for example \`${exampleArgs}\`).`,
      )
      body.push(
        'NEVER call `start_session` or `invoke_subagent` to impersonate a Bot or recreate its persona as an ordinary sub-session.',
      )
      if (anyPaused) {
        body.push(
          'Paused Bots cannot accept `handoff_to_bot`; tell the user to unpause them or start a message with `@handle <task>` to reach them directly.',
        )
      }
      body.push(
        'If the user is only discussing or referencing the Bot rather than delegating work, reply normally without calling `handoff_to_bot`.',
      )
    } else {
      body.push(
        'Paused Bots cannot accept `handoff_to_bot` right now. NEVER call `start_session` or `invoke_subagent` to impersonate a Bot or recreate its persona as an ordinary sub-session.',
      )
      body.push(
        `If the user wants to assign work to a paused Bot, tell them it is paused and that they can unpause it or start a message with \`@handle <task>\` (for example \`@${firstHandle} ...\`) to reach it directly. If they are only discussing the Bot, reply normally.`,
      )
    }
  } else if (mode === 'disabled_by_setting') {
    body.push(
      'Calling `handoff_to_bot` from regular sessions is currently disabled in Settings (Settings -> Bots -> Allow agent handoff).',
    )
    body.push(
      'NEVER call `start_session` or `invoke_subagent` to impersonate a Bot or recreate its persona as an ordinary sub-session.',
    )
    body.push(
      `If the user wants to delegate work to any of these Bots, tell them they can start a message with \`@handle <task>\` (for example \`@${firstHandle} ...\`) to hand off directly, or enable agent handoff in Settings -> Bots. If they are only discussing the Bot, reply normally.`,
    )
  } else {
    body.push(
      '`handoff_to_bot` is unavailable in this session because Kettu MCP tools are not connected.',
    )
    body.push(
      'NEVER call `start_session` or `invoke_subagent` to impersonate a Bot or recreate its persona as an ordinary sub-session.',
    )
    body.push(
      `If the user wants to delegate work to any of these Bots, tell them to start a message with \`@handle <task>\` (for example \`@${firstHandle} ...\`) to hand off directly. If they are only discussing the Bot, reply normally.`,
    )
  }
  return ['<kettu-bot-mention>', ...body, '</kettu-bot-mention>'].join('\n')
}

/** Formats a channel's `howToAsk` template for a specific Bot handle. */
export function formatChannelHowToAsk(template: string, handle: string): string {
  return template.replace(/\{\{\s*handle\s*\}\}/g, handle)
}

/** Validates a BotCreatedBy provenance record. */
export function isBotCreatedBy(value: unknown): value is BotCreatedBy {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  if (o.kind !== 'user' && o.kind !== 'bot' && o.kind !== 'session') return false
  if (typeof o.at !== 'number' || !Number.isFinite(o.at) || o.at < 0) return false
  if (o.botId !== undefined && typeof o.botId !== 'string') return false
  if (o.botName !== undefined && typeof o.botName !== 'string') return false
  if (o.sessionId !== undefined && typeof o.sessionId !== 'string') return false
  if (o.sessionTitle !== undefined && typeof o.sessionTitle !== 'string') return false
  if (o.request !== undefined && typeof o.request !== 'string') return false
  return true
}

/** Sanitizes a BotCreatedBy record from untrusted or persisted input, or returns undefined. */
export function normalizeBotCreatedBy(raw: unknown, fallbackAt?: number): BotCreatedBy | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (o.kind !== 'user' && o.kind !== 'bot' && o.kind !== 'session') return undefined
  const at =
    typeof o.at === 'number' && Number.isFinite(o.at) && o.at > 0
      ? o.at
      : typeof fallbackAt === 'number' && Number.isFinite(fallbackAt) && fallbackAt >= 0
        ? fallbackAt
        : 0
  const clean = (v: unknown, max: number): string | undefined => {
    if (typeof v !== 'string') return undefined
    const trimmed = v.trim().slice(0, max)
    return trimmed.length > 0 ? trimmed : undefined
  }
  const botId = clean(o.botId, 128)
  const botName = clean(o.botName, BOT_NAME_CHARS)
  const sessionId = clean(o.sessionId, 128)
  const sessionTitle = clean(o.sessionTitle, 160)
  const request = clean(o.request, BOT_DESCRIPTION_CHARS)
  return {
    kind: o.kind,
    at,
    ...(botId ? { botId } : {}),
    ...(botName ? { botName } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(sessionTitle ? { sessionTitle } : {}),
    ...(request ? { request } : {}),
  }
}

/** Validates a BotProposerInfo snapshot attached to a BotChangeEntry. */
export function isBotProposerInfo(value: unknown): value is BotProposerInfo {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  if (o.botId !== undefined && typeof o.botId !== 'string') return false
  if (o.botName !== undefined && typeof o.botName !== 'string') return false
  if (o.avatar !== undefined && !isBotAvatar(o.avatar)) return false
  if (
    o.widerGrantIndices !== undefined &&
    (!Array.isArray(o.widerGrantIndices) ||
      !o.widerGrantIndices.every((i) => typeof i === 'number' && Number.isInteger(i) && i >= 0))
  ) {
    return false
  }
  if (o.createdBy !== undefined && !isBotCreatedBy(o.createdBy)) return false
  return true
}

/** Latest known work timestamp (ms) for a Bot, or null when it has never worked. */
export function botLastWorkAt(bot: Pick<BotView, 'lastWorkAt' | 'lastActivityAt'>): number | null {
  const persisted =
    typeof bot.lastWorkAt === 'number' && Number.isFinite(bot.lastWorkAt) && bot.lastWorkAt > 0
      ? bot.lastWorkAt
      : null
  const live =
    typeof bot.lastActivityAt === 'number' &&
    Number.isFinite(bot.lastActivityAt) &&
    bot.lastActivityAt > 0
      ? bot.lastActivityAt
      : null
  if (persisted !== null && live !== null) return Math.max(persisted, live)
  return persisted ?? live
}

/**
 * Whether a Bot qualifies for the once-per-idle-period 30-day idle reminder:
 * - Not currently working or waiting for user approval / offline host
 * - No active entry (no routine naming it, no webhook, no enabled channel or default channel)
 * - No work for at least 30 days (from last work, or from creation if it has never worked)
 * - Not already dismissed since its last work (a dismissed Bot stays quiet until it works again
 *   and then goes idle for another 30 days)
 */
export function isBotIdleEligible(
  bot: Pick<
    BotView,
    | 'id'
    | 'createdAt'
    | 'lastWorkAt'
    | 'lastActivityAt'
    | 'idleDismissedAt'
    | 'webhooks'
    | 'channels'
    | 'activeCount'
    | 'pendingHostCount'
    | 'status'
  >,
  context: {
    now: number
    hasRoutine: boolean
    isChannelDefault?: boolean
  },
): boolean {
  if (bot.activeCount > 0 || bot.pendingHostCount > 0) return false
  if (bot.status === 'running' || bot.status === 'needs_you') return false
  if (context.hasRoutine) return false
  if ((bot.webhooks?.length ?? 0) > 0) return false
  if (context.isChannelDefault) return false
  if (Object.values(bot.channels ?? {}).some((binding) => binding.enabled)) return false

  const lastWork = botLastWorkAt(bot)
  const dismissedAt =
    typeof bot.idleDismissedAt === 'number' &&
    Number.isFinite(bot.idleDismissedAt) &&
    bot.idleDismissedAt > 0
      ? bot.idleDismissedAt
      : null
  if (dismissedAt !== null && (lastWork === null || lastWork <= dismissedAt)) {
    return false
  }
  const referenceAt = lastWork ?? (bot.createdAt > 0 ? bot.createdAt : null)
  if (referenceAt === null) return false
  return context.now - referenceAt >= BOT_IDLE_MS
}
