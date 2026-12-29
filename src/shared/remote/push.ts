// Notifications a host sends a paired iOS device while it is away, through a push gateway that
// hands them to Apple's push service. A device sets its push target and the notifications it wants
// over the channel, from protocol version 4. The host seals each notification to the device's
// X25519 key and signs it with its Ed25519 key, so only the device reads it and no other host can
// pass for this one; it signs each request to the gateway with the same key and sends its Kettu
// access token, so the gateway knows the host and its account. The gateway sees only the target,
// the size and the time. Imports nothing of Node.js, so any side can run it.
//
// The sealed envelope, in bytes:
//
//   envelope  = 0x01 || E || C
//   E         = a fresh X25519 public key, 32 bytes
//   shared    = X25519(e, D), D being the device's X25519 public key
//   okm       = HKDF-SHA256(ikm = shared, salt = E || D, info = "kettu-push-seal/1", 44 bytes)
//   C         = AES-256-GCM(key = okm[0..32], nonce = okm[32..44], aad = 0x01 || E, S || B)
//   B         = the content, UTF-8 JSON
//   S         = Ed25519 signature, 64 bytes, over "kettu-push-content/1\n" || D || E || B
//
// The content names the host by its id, which is the relay's: the first 16 bytes of the SHA-256
// of the host's Ed25519 public key in base32. A device checks S against the key the host gave it
// over the channel, which hashes to that id.

import type { AttentionParts } from '../attention-parts'
import { currentPrimitives, type KeyPair } from './primitives'
import { decodeRelayBytes, encodeRelayBytes, relayOrigin, type RelayKey } from './relay'
import {
  parseStoredWebPush,
  parseWebPushSubscription,
  type StoredWebPush,
  type WebPushSubscription,
} from './web-push'
import { wholeJson } from '../whole-text'

/** The first protocol version in which a device may ask the host for notifications. */
export const PUSH_VERSION = 4

/** The welcome's feature of a host that sends notifications through the push gateway. */
export const PUSH_FEATURE = 'push'

/** The project's push gateway. */
export const PUSH_URL = 'https://push.kettu.sh'

/** Points a development run at another push gateway. */
export const PUSH_URL_ENV = 'KETTU_PUSH_URL'

/** The push gateway: the project's, or the origin `KETTU_PUSH_URL` names; throws for one that is none. */
export function pushUrlFrom(value: string | undefined): string {
  const raw = value?.trim()
  if (!raw) return PUSH_URL
  const origin = relayOrigin(raw)
  if (!origin) throw new Error(`${PUSH_URL_ENV} must be an http or https origin`)
  return origin
}

/** Where a host posts a push on the gateway. */
export const PUSH_PATH = '/v1/push'

/** The headers of a push request beside `Authorization: Bearer <access token>`. */
export const HOST_KEY_HEADER = 'Kettu-Host-Key'
export const SIGNATURE_HEADER = 'Kettu-Signature'

/** The first line of the text a host signs for each request. */
export const REQUEST_CONTEXT = 'kettu-push-request/1'
/** HKDF's info for an envelope's key and nonce. */
export const SEAL_CONTEXT = 'kettu-push-seal/1'
/** What the signature inside an envelope starts with. */
export const CONTENT_CONTEXT = 'kettu-push-content/1'
/** What a notification's tag is hashed from first. */
export const TAG_CONTEXT = 'kettu-push-tag/1'

const SEAL_VERSION = 1
const KEY_BYTES = 32
const SIGNATURE_BYTES = 64
const TAG_BYTES = 16
const NONCE_BYTES = 12

/** How far a request's time may be from the gateway's clock. */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000
/** The longest envelope a request carries, in base64url characters. */
export const MAX_SEALED = 3000
/** The longest request body the gateway reads. */
export const MAX_PUSH_BODY = 8192

/**
 * An APNs device token or Live Activity token: its bytes in lowercase hex. Device tokens are 32
 * bytes today, but Apple says they may grow.
 */
const APNS_TOKEN = /^(?:[0-9a-f]{2}){16,200}$/

/** The longest text a notification's title or body carries. */
export const MAX_PUSH_TITLE = 120
export const MAX_PUSH_BODY_TEXT = 400

export type ApnsEnvironment = 'production' | 'sandbox'

/** Legacy Live Activity payload version: waiting-only (`kind: 'waiting'` with `count`) and `end`. */
export const LIVE_ACTIVITY_V1 = 1
/** Multi-state Live Activity payload version (`waiting`, `error`, `running`, `limit`, `turn-ended`). */
export const LIVE_ACTIVITY_V2 = 2
/** Adds `waitsOnBackground` and `backgroundTasks` to `turn-ended`, which v2 would show as done. */
export const LIVE_ACTIVITY_V3 = 3
/** Adds followed-card pushes (`kind: 'follow'`) and grouped `rows` on multi-session `running`. */
export const LIVE_ACTIVITY_V4 = 4

const MAX_ACTIVITY_VERSION = 100

/** Maximum followed Live Activity cards accepted per device on a host (matches iOS `Follows.most`). */
export const MAX_FOLLOWS = 3
/** Maximum UTF-16 length of a followed project folder path in a push target. */
export const MAX_FOLLOW_PATH = 1024
/** Maximum session/task rows shown inside a followed card (`FollowState.mostLines`). */
export const MAX_FOLLOW_LINES = 3
/** Maximum grouped Bot/project rows attached to an automatic v4 `running` push. */
export const MAX_RUNNING_ROWS = 3

/**
 * What a followed Live Activity watches on this host. Host-local: no `hostId` is included because
 * `notifications.set` is addressed directly to the target computer.
 */
export type FollowSubject =
  | { kind: 'bot'; botId: string }
  | { kind: 'project'; path: string }
  | { kind: 'session'; sessionId: string }
  | { kind: 'task'; taskId: string }

/** One followed Live Activity card's APNs update token and subject on this host. */
export interface PushFollowTarget {
  /** APNs Live Activity update token in lowercase hex. */
  token: string
  /** What this card follows on this host. */
  subject: FollowSubject
}

/**
 * Host-only persisted post-completion dismissal deadline for a followed Live Activity, stored with
 * the device so a host or daemon restart during the 10-minute grace window still sends APNs `end`.
 */
export interface StoredFollowEnd {
  token: string
  subject: FollowSubject
  /** Timestamp in ms since epoch when the host sends APNs `end` and drops the follow token. */
  endAt: number
  /** Final phase carried by the card (`done` or `failed`); defaults to `done` if omitted. */
  phase?: 'done' | 'failed'
}

/** Canonical string key identifying a followed subject on this host. */
export function followSubjectKey(subject: FollowSubject): string {
  switch (subject.kind) {
    case 'bot':
      return `bot:${subject.botId}`
    case 'project':
      return `project:${subject.path}`
    case 'session':
      return `session:${subject.sessionId}`
    case 'task':
      return `task:${subject.taskId}`
  }
}

/** Where the host sends a device's notifications. */
export interface PushTarget {
  apns: { token: string; environment: ApnsEnvironment }
  /**
   * The Live Activity tokens: `start` starts one by push, `update` reaches the one running now,
   * which the device sends once the activity has it. `version` declares the highest Live Activity
   * payload version the device supports (omitted or 1 = legacy waiting-only; 2 = multi-state v2;
   * 3 = v2 that tells a reply whose background tasks still run from one that is done;
   * 4 = adds `kind: 'follow'` followed-card updates and grouped `rows` on multi-session `running`).
   * `key` is an optional dedicated X25519 public key (32 bytes, base64url) used solely for sealing
   * Live Activity envelopes so widget extensions can decrypt without hitting iOS Keychain/securityd.
   * `follows` replaces the full list of followed cards on this host (at most `MAX_FOLLOWS`); when
   * omitted, no cards are followed.
   */
  activity?: {
    start?: string
    update?: string
    version?: number
    key?: string
    follows?: PushFollowTarget[]
  }
}

/** What a device wants to hear of this host. */
export interface NotificationChoices {
  /** A request waits for an answer. */
  permission: boolean
  /** A turn ended in a session that no device or window showed. */
  turnEnded: boolean
  /** A turn failed, a session could not start, or a routine's run failed. */
  errors: boolean
  /** A routine's run ended, or the routines paused near a plan limit. */
  routines: boolean
  /** A device of the account asks to be added, or a device joined the host. */
  device: boolean
  /** 套餐额度预警（90%）、触顶或重置推送开关（可选，默认关闭以兼容旧设备）。 */
  planLimits?: boolean
  /**
   * Opt in to non-waiting Live Activity updates (running progress, errors, turn-ended, plan limits)
   * on devices advertising Live Activity v2 (`target.activity.version >= 2`). Defaults to enabled
   * for v2 devices unless explicitly set to false.
   */
  liveActivityProgress?: boolean
  /** Only while the user is not at the host, when the host can tell: the desktop app can. */
  onlyAway: boolean
  /** Titles and text; without them a notification says only which host needs the user. */
  details: boolean
  /** Sessions it hears nothing of. */
  muted: string[]
}

export const DEFAULT_CHOICES: NotificationChoices = {
  permission: true,
  turnEnded: true,
  errors: true,
  routines: false,
  device: true,
  onlyAway: true,
  details: true,
  muted: [],
}

/** The most sessions a device mutes. */
export const MAX_MUTED = 500

/** A device's notifications, as the host stores them with the device. */
export interface DevicePush {
  target: PushTarget | null
  /** A browser's Web Push subscription (see web-push.ts), which it takes in place of APNs. */
  web?: StoredWebPush
  choices: NotificationChoices
  /**
   * Host-only persisted end deadlines for followed Live Activities waiting in their post-completion
   * grace window. Omitted when empty and never accepted from client `notifications.set`.
   */
  followEnds?: StoredFollowEnd[]
  /**
   * Host-only persisted followed Live Activities that have already been observed in an active
   * phase (`working`, `needsYou`, `background`), so a host/daemon restart after work stops moves
   * the card out of a stale active state into `done`/`failed` and dismisses it after 10 minutes.
   * Omitted when empty and never accepted from client `notifications.set`.
   */
  followActive?: PushFollowTarget[]
}

/**
 * `notifications.set`: a new target, none (`null`), or the same (absent), a browser's Web Push
 * subscription the same way, and choices to change.
 */
export interface NotificationsUpdate {
  target?: PushTarget | null
  web?: WebPushSubscription | null
  choices?: Partial<NotificationChoices>
}

/** What `notifications.get` and `notifications.set` answer. */
export interface NotificationsState {
  choices: NotificationChoices
  /** Whether a target is set, and which Live Activity tokens, version, and dedicated key. */
  target: {
    apns: boolean
    activityStart: boolean
    activityUpdate: boolean
    activityVersion?: number
    activityKey?: boolean
    /**
     * Number of followed Live Activity cards currently accepted on this host (0 when none).
     * Absent on older hosts that do not support followed-card pushes.
     */
    activityFollows?: number
  }
  /**
   * From a host with the `web-push` feature, the endpoint of the browser's subscription it keeps
   * and the tags of the notifications it withdrew since it last sent one of the same, which the
   * browser closes if it still shows them; null while it keeps none.
   */
  web?: { endpoint: string; withdrawn: string[] } | null
  /** Whether the host is signed in to a Kettu account, which it needs to send any through APNs. */
  signedIn: boolean
  /** The host's id and its Ed25519 public key in base64url, which signs what it sends. */
  host: { id: string; key: string }
}

/** The channel requests a device makes of the remote host itself for its notifications. */
export const NOTIFICATIONS_GET = 'notifications.get'
export const NOTIFICATIONS_SET = 'notifications.set'

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200

const isFollowPath = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_FOLLOW_PATH &&
  !value.includes('\0')

const isApnsToken = (value: unknown): value is string =>
  typeof value === 'string' && APNS_TOKEN.test(value)

const isActivityVersion = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= LIVE_ACTIVITY_V1 &&
  value <= MAX_ACTIVITY_VERSION

/** Parses one followed subject on this host, or null if invalid or unknown. */
export function parseFollowSubject(value: unknown): FollowSubject | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  switch (raw.kind) {
    case 'bot':
      return isId(raw.botId) ? { kind: 'bot', botId: raw.botId } : null
    case 'project':
      return isFollowPath(raw.path) ? { kind: 'project', path: raw.path } : null
    case 'session':
      return isId(raw.sessionId) ? { kind: 'session', sessionId: raw.sessionId } : null
    case 'task':
      return isId(raw.taskId) ? { kind: 'task', taskId: raw.taskId } : null
    default:
      return null
  }
}

/**
 * Leniently parses `target.activity.follows`: drops malformed entries, deduplicates by token and
 * subject (keeping the first), and caps at `MAX_FOLLOWS`. Never throws or rejects the parent target.
 */
export function parseFollowTargets(value: unknown): PushFollowTarget[] {
  if (!Array.isArray(value)) return []
  const out: PushFollowTarget[] = []
  const seenTokens = new Set<string>()
  const seenSubjects = new Set<string>()
  for (const entry of value) {
    if (out.length >= MAX_FOLLOWS) break
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const raw = entry as Record<string, unknown>
    if (!isApnsToken(raw.token)) continue
    const subject = parseFollowSubject(raw.subject)
    if (!subject) continue
    const key = followSubjectKey(subject)
    if (seenTokens.has(raw.token) || seenSubjects.has(key)) continue
    seenTokens.add(raw.token)
    seenSubjects.add(key)
    out.push({ token: raw.token, subject })
  }
  return out
}

function parseStoredFollowEnds(
  value: unknown,
  follows: readonly PushFollowTarget[] | undefined,
): StoredFollowEnd[] {
  if (!Array.isArray(value) || !follows?.length) return []
  const allowed = new Map<string, string>()
  for (const item of follows) allowed.set(item.token, followSubjectKey(item.subject))
  const out: StoredFollowEnd[] = []
  const seenTokens = new Set<string>()
  const seenSubjects = new Set<string>()
  for (const entry of value) {
    if (out.length >= MAX_FOLLOWS) break
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const raw = entry as Record<string, unknown>
    if (!isApnsToken(raw.token)) continue
    const subject = parseFollowSubject(raw.subject)
    if (!subject) continue
    if (typeof raw.endAt !== 'number' || !Number.isFinite(raw.endAt) || raw.endAt < 0) continue
    const key = followSubjectKey(subject)
    if (allowed.get(raw.token) !== key) continue
    if (seenTokens.has(raw.token) || seenSubjects.has(key)) continue
    seenTokens.add(raw.token)
    seenSubjects.add(key)
    const phase = raw.phase === 'done' || raw.phase === 'failed' ? raw.phase : undefined
    out.push({
      token: raw.token,
      subject,
      endAt: raw.endAt,
      ...(phase ? { phase } : {}),
    })
  }
  return out
}

function parseStoredFollowActive(
  value: unknown,
  follows: readonly PushFollowTarget[] | undefined,
  ends: readonly StoredFollowEnd[],
): PushFollowTarget[] {
  if (!Array.isArray(value) || !follows?.length) return []
  const allowed = new Map<string, string>()
  for (const item of follows) allowed.set(item.token, followSubjectKey(item.subject))
  const endedTokens = new Set(ends.map((item) => item.token))
  const endedSubjects = new Set(ends.map((item) => followSubjectKey(item.subject)))
  const out: PushFollowTarget[] = []
  const seenTokens = new Set<string>()
  const seenSubjects = new Set<string>()
  for (const entry of value) {
    if (out.length >= MAX_FOLLOWS) break
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const raw = entry as Record<string, unknown>
    if (!isApnsToken(raw.token)) continue
    const subject = parseFollowSubject(raw.subject)
    if (!subject) continue
    const key = followSubjectKey(subject)
    if (allowed.get(raw.token) !== key) continue
    if (endedTokens.has(raw.token) || endedSubjects.has(key)) continue
    if (seenTokens.has(raw.token) || seenSubjects.has(key)) continue
    seenTokens.add(raw.token)
    seenSubjects.add(key)
    out.push({ token: raw.token, subject })
  }
  return out
}

/**
 * Whether a device advertises Live Activity v2 support and accepts non-waiting updates
 * (`running`, `error`, `turn-ended`, `limit`). Legacy devices (omitted or v1 `activity.version`)
 * only receive legacy-compatible `waiting` payloads (with `count`) and `end`.
 */
export function supportsRichLiveActivity(push: DevicePush): boolean {
  const version = push.target?.activity?.version ?? LIVE_ACTIVITY_V1
  if (version < LIVE_ACTIVITY_V2) return false
  return push.choices.liveActivityProgress !== false
}

/** Whether a device's Live Activity can say that a reply's background tasks still run. */
export function supportsBackgroundActivity(push: DevicePush): boolean {
  const version = push.target?.activity?.version ?? LIVE_ACTIVITY_V1
  return version >= LIVE_ACTIVITY_V3 && supportsRichLiveActivity(push)
}

/** Whether a device advertises v4 Live Activity payloads (grouped `running` rows and follows). */
export function supportsRunningRowsActivity(push: DevicePush): boolean {
  const version = push.target?.activity?.version ?? LIVE_ACTIVITY_V1
  return version >= LIVE_ACTIVITY_V4 && supportsRichLiveActivity(push)
}

/** Decodes a canonical base64url 32-byte X25519 Live Activity public key, or null if invalid. */
export function decodeActivityKey(value: unknown): Uint8Array | null {
  if (typeof value !== 'string') return null
  const bytes = decodeRelayBytes(value)
  if (!bytes || bytes.length !== KEY_BYTES || encodeRelayBytes(bytes) !== value) return null
  return bytes
}

/** A target as a device sends it, or null when it is not one. */
export function parsePushTarget(value: unknown): PushTarget | null {
  if (typeof value !== 'object' || value === null) return null
  const { apns, activity } = value as Record<string, unknown>
  if (typeof apns !== 'object' || apns === null) return null
  const { token, environment } = apns as Record<string, unknown>
  if (!isApnsToken(token)) return null
  if (environment !== 'production' && environment !== 'sandbox') return null
  const target: PushTarget = { apns: { token, environment } }
  if (activity === undefined) return target
  if (typeof activity !== 'object' || activity === null) return null
  const { start, update, version, key, follows: rawFollows } = activity as Record<string, unknown>
  if (start !== undefined && !isApnsToken(start)) return null
  if (update !== undefined && !isApnsToken(update)) return null
  if (version !== undefined && !isActivityVersion(version)) return null
  if (key !== undefined && decodeActivityKey(key) === null) return null
  // Malformed `follows` entries are dropped individually so a bad follow never disables all pushes.
  const follows = parseFollowTargets(rawFollows)
  if (
    start === undefined &&
    update === undefined &&
    version === undefined &&
    key === undefined &&
    follows.length === 0
  ) {
    return target
  }
  target.activity = {
    ...(start === undefined ? {} : { start }),
    ...(update === undefined ? {} : { update }),
    ...(version === undefined ? {} : { version }),
    ...(key === undefined ? {} : { key: key as string }),
    ...(follows.length > 0 ? { follows } : {}),
  }
  return target
}

const SWITCHES = [
  'permission',
  'turnEnded',
  'errors',
  'routines',
  'device',
  'planLimits',
  'liveActivityProgress',
  'onlyAway',
  'details',
] as const satisfies readonly (keyof NotificationChoices)[]

/** Choices to change as a device sends them, or null when any of them is not one. */
export function parseChoices(value: unknown): Partial<NotificationChoices> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const given = value as Record<string, unknown>
  const choices: Partial<NotificationChoices> = {}
  for (const key of SWITCHES) {
    if (given[key] === undefined) continue
    if (typeof given[key] !== 'boolean') return null
    choices[key] = given[key]
  }
  if (given.muted !== undefined) {
    const { muted } = given
    if (!Array.isArray(muted) || muted.length > MAX_MUTED || !muted.every(isId)) return null
    choices.muted = [...new Set(muted)]
  }
  return choices
}

/** `notifications.set`'s params, or null when they are not ones. */
export function parseNotificationsUpdate(value: unknown): NotificationsUpdate | null {
  if (typeof value !== 'object' || value === null) return null
  const { target, web, choices } = value as Record<string, unknown>
  const update: NotificationsUpdate = {}
  if (target === null) update.target = null
  else if (target !== undefined) {
    const parsed = parsePushTarget(target)
    if (!parsed) return null
    update.target = parsed
  }
  if (web === null) update.web = null
  else if (web !== undefined) {
    const parsed = parseWebPushSubscription(web)
    if (!parsed) return null
    update.web = parsed
  }
  if (choices !== undefined) {
    const parsed = parseChoices(choices)
    if (!parsed) return null
    update.choices = parsed
  }
  return update
}

/** A device's stored notifications, or null when they are not ones. */
export function parseDevicePush(value: unknown): DevicePush | null {
  if (typeof value !== 'object' || value === null) return null
  const { target, web, choices, followEnds, followActive } = value as Record<string, unknown>
  const parsedTarget = target === null ? null : parsePushTarget(target)
  if (target !== null && !parsedTarget) return null
  const parsedWeb = web === undefined ? null : parseStoredWebPush(web)
  if (web !== undefined && !parsedWeb) return null
  const parsedChoices = parseChoices(choices)
  if (!parsedChoices) return null
  const parsedFollowEnds = parseStoredFollowEnds(followEnds, parsedTarget?.activity?.follows)
  const parsedFollowActive = parseStoredFollowActive(
    followActive,
    parsedTarget?.activity?.follows,
    parsedFollowEnds,
  )
  return {
    target: parsedTarget,
    ...(parsedWeb ? { web: parsedWeb } : {}),
    choices: { ...DEFAULT_CHOICES, ...parsedChoices },
    ...(parsedFollowEnds.length > 0 ? { followEnds: parsedFollowEnds } : {}),
    ...(parsedFollowActive.length > 0 ? { followActive: parsedFollowActive } : {}),
  }
}

/** The one-time answers a notification offers, by the agent's own names for them. */
export interface PushActions {
  allow: { optionId: string; label: string }
  deny?: { optionId: string; label: string }
}

/** 移动端灵动岛与锁屏实时活动快捷选项的视觉语义（与桌面刘海岛对齐）。 */
export type LiveQuickOptionStyle = 'normal' | 'recommended' | 'allow' | 'deny'

export interface LiveQuickOption {
  id: string
  label: string
  style: LiveQuickOptionStyle
}

/** 灵动岛与锁屏实时活动卡片的快捷选项载荷（最多 3 项直选，超出由客户端引导进 App）。 */
export interface LiveQuickOptions {
  target: 'question' | 'permission'
  total: number
  questionCount: number
  multiSelect: boolean
  items: LiveQuickOption[]
}

/** 实时活动运行中携带的 Plan 步数进度摘要。 */
export interface LiveActivityPlan {
  done: number
  total: number
  current?: string
  /** 最近完成的步骤标题，用于 4/4 收尾或推进中的迷你步骤轨迹展示。 */
  lastCompleted?: string
}

/**
 * Phase of a followed Live Activity card, matching iOS `FollowState.Phase`.
 * (`quiet` is synthesized locally by the widget when the card's APNs `staleDate` elapses.)
 */
export type FollowPhase = 'working' | 'needsYou' | 'background' | 'done' | 'failed' | 'resting'

/** Workflow step status inside a followed task or task row, matching iOS `StepState` raw values. */
export type FollowStepState = 'not_reached' | 'waiting' | 'running' | 'needs_you' | 'done' | 'error'

/**
 * One active session or workflow row inside a followed Bot or project card, matching iOS
 * `FollowState.Line` (at most `MAX_FOLLOW_LINES` = 3 rows).
 */
export interface FollowLine {
  /** Session id (or task id for a workflow row), matching `FollowState.Line.id`. */
  id: string
  /** Session or workflow title, matching `FollowState.Line.title`. Omitted when `details` is off. */
  title: string
  /** Optional project name for a Bot work row, matching `FollowState.Line.detail`. */
  detail?: string
  /** Agent id for the row icon, matching `FollowState.Line.agentId`. */
  agentId?: string
  /** Owning local Bot id so iOS can resolve `faceKey` as `<hostId>/<botId>`. */
  botId?: string
  /** Ordered workflow step states for a task row, matching `FollowState.Line.steps`. */
  steps?: FollowStepState[]
  /** Completed plan steps for the row, matching `FollowState.Line.done`. */
  done?: number
  /** Total plan steps for the row, matching `FollowState.Line.total`. */
  total?: number
  /** Whether this row waits for user action, matching `FollowState.Line.waits`. */
  waits?: boolean
}

/**
 * One grouped Bot, project, or standalone session row attached to an automatic `running` Live
 * Activity push on v4+ devices when multiple sessions run and nothing is followed.
 */
export interface LiveActivityRunningRow {
  /** Group kind: a local Bot, a project folder, or an ungrouped scratch session. */
  kind: 'bot' | 'project' | 'session'
  /** Bot id (`bot`), project folder path (`project`), or session id (`session`). */
  id: string
  /** Display name (Bot name, project name, or session title). Omitted when `details` is off. */
  name: string
  /** Number of actively running sessions in this group. */
  count: number
  /** Agent id of the newest running session in this group for fallback icon display. */
  agentId?: string
}

/** What the host notifies about, as the sealed content says it. */
export type PushEvent =
  /** A request waits: `requestId` answers it with `permissions.respond`, `actions` when they fit. */
  | {
      kind: 'permission'
      sessionId: string
      agentId?: string
      requestId?: string
      actions?: PushActions
      actionKind?: 'execute' | 'edit' | 'review' | 'question'
      quickOptions?: LiveQuickOptions
      /** What the title and body are made of, sent only with them and where there is room. */
      parts?: AttentionParts
    }
  | {
      kind: 'turn-ended'
      sessionId: string
      agentId?: string
      workedMs?: number
      changedFiles?: number
      project?: string
      parts?: AttentionParts
      /** Inbox summary item opened when tapping an auto-archive completion notification. */
      inboxItemId?: string
      /** A Live Activity's, from v3: the reply is in, but what it left in the background runs on. */
      waitsOnBackground?: true
      /** How many such tasks run, without scheduled wake-ups; absent when they cannot be counted. */
      backgroundTasks?: number
      /** With `waitsOnBackground`: the user keeps details off the Lock Screen. */
      redacted?: true
    }
  | {
      kind: 'error'
      sessionId: string
      agentId?: string
      exitCode?: number
      project?: string
    }
  | { kind: 'routine-ended'; sessionId: string; agentId?: string }
  /** An agent's routines paused near a plan limit; it opens the Routines page. */
  | { kind: 'routine-paused'; agentId: string }
  /** 套餐额度预警（90%）、触顶或窗口重置通知，点击直达用量页。 */
  | {
      kind: 'plan-limit'
      agentId: string
      limitLevel?: 'warning' | 'reached' | 'reset'
      label?: string
    }
  /** A device of the account asks to be added; it opens the request's card. */
  | { kind: 'device-request'; requestId: number }
  /** A device joined the host, which the device may remove. */
  | { kind: 'device-joined'; deviceId: string }
  /** Removes the notification of the same tag, which no longer applies. */
  | { kind: 'withdraw'; sessionId?: string }
  /** A Live Activity's state: how many requests wait, and the session of the latest. */
  | {
      kind: 'waiting'
      count: number
      sessionId?: string
      agentId?: string
      requestId?: string
      actions?: PushActions
      since?: number
      actionKind?: 'execute' | 'edit' | 'review' | 'question'
      diffAdded?: number
      diffRemoved?: number
      quickOptions?: LiveQuickOptions
      parts?: AttentionParts
    }
  /** 实时活动运行中态：当前焦点会话、启动时刻、实时阶段与可选 Plan 进度。 */
  | {
      kind: 'running'
      sessionId: string
      agentId?: string
      turnStartedAt?: number
      phase?: string
      activityKind?: string
      runningCount?: number
      plan?: LiveActivityPlan
      project?: string
      /**
       * v4+ only when multiple sessions run and the device follows nothing on this host: up to 3
       * active rows grouped by Bot and project. Never sent to v3 or earlier devices, or when
       * `details` is off.
       */
      rows?: LiveActivityRunningRow[]
      /** Total number of distinct running groups corresponding to `rows` (v4+ only). */
      rowCount?: number
    }
  /**
   * Followed Live Activity card update (`Activity<FollowAttributes>` on iOS). Fields align 1:1
   * with iOS `FollowState`:
   * - `phase` -> `FollowState.phase` (`working`, `needsYou`, `background`, `done`, `failed`, `resting`)
   * - `count` -> `FollowState.count` (running/waiting items, or background tasks; 0 if unnamed/idle)
   * - `line` -> `FollowState.line` (one-line summary of step, ask, or outcome; omitted when `details` is off)
   * - `since` -> `FollowState.since` (ms since epoch when work began, for the running clock)
   * - `lines` -> `FollowState.lines` (up to `MAX_FOLLOW_LINES` = 3 active rows; omitted when `details` is off)
   * - `done` / `total` -> `FollowState.done` / `FollowState.total` (plan progress for a session/task)
   * - `steps` -> `FollowState.steps` (workflow step states for a followed task)
   * - `files` -> `FollowState.files` (changed file count)
   * - `added` / `removed` -> `FollowState.added` / `FollowState.removed` (diff line counts when known)
   * - `pullRequest` -> `FollowState.pullRequest` (open PR number; omitted when `details` is off)
   * - `redacted` -> `true` when `details` is off so only `phase` and `count` are carried
   */
  | {
      kind: 'follow'
      phase: FollowPhase
      count: number
      line?: string
      since?: number
      lines?: FollowLine[]
      done?: number
      total?: number
      steps?: FollowStepState[]
      files?: number
      added?: number
      removed?: number
      pullRequest?: number
      redacted?: true
    }
  /** 实时活动限额用完态：达到上限的智能体窗口与重置时刻。 */
  | {
      kind: 'limit'
      agentId: string
      label?: string
      planLabel?: string
      resetsAt?: number
      pausedSessions?: number
    }
  /** A Live Activity's attributes, fixed while it runs. */
  | { kind: 'activity' }

/** The content of an envelope, as UTF-8 JSON. */
export type PushContent = {
  v: 1
  /** The host's id. */
  host: string
  hostName: string
  /** When the host sent it, in ms since the epoch. */
  at: number
  /** The notification it replaces or withdraws: its APNs collapse id. */
  tag: string
  /** Present only while the device wants details. */
  title?: string
  body?: string
} & PushEvent

const encoder = new TextEncoder()

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** HKDF-SHA256 (RFC 5869). */
async function hkdf(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const primitives = currentPrimitives()
  const prk = await primitives.hmacSha256(salt, ikm)
  const out = new Uint8Array(length)
  let previous: Uint8Array = new Uint8Array(0)
  for (let i = 1, at = 0; at < length; i++) {
    previous = await primitives.hmacSha256(prk, concat(previous, info, Uint8Array.of(i)))
    out.set(previous.subarray(0, Math.min(previous.length, length - at)), at)
    at += previous.length
  }
  return out
}

/** A notification's tag: what the device's notifications of one subject on this host share. */
export async function pushTag(
  devicePublicKey: Uint8Array,
  hostId: string,
  subject: string,
): Promise<string> {
  const data = concat(
    encoder.encode(`${TAG_CONTEXT}\n`),
    devicePublicKey,
    encoder.encode(`${hostId}\n${subject}`),
  )
  const digest = await currentPrimitives().sha256(data)
  return encodeRelayBytes(digest.subarray(0, TAG_BYTES))
}

function contentText(devicePublicKey: Uint8Array, ephemeral: Uint8Array, body: Uint8Array) {
  return concat(encoder.encode(`${CONTENT_CONTEXT}\n`), devicePublicKey, ephemeral, body)
}

async function envelopeKeys(shared: Uint8Array, ephemeral: Uint8Array, device: Uint8Array) {
  const okm = await hkdf(shared, concat(ephemeral, device), encoder.encode(SEAL_CONTEXT), 44)
  return {
    key: okm.subarray(0, KEY_BYTES),
    nonce: okm.subarray(KEY_BYTES, KEY_BYTES + NONCE_BYTES),
  }
}

/** Seals content to a device's X25519 key, signed with the host's key. */
export async function sealPush(
  content: PushContent,
  devicePublicKey: Uint8Array,
  hostKey: RelayKey,
  /** Only for test vectors: a fixed ephemeral key gives up forward secrecy. */
  ephemeral?: KeyPair,
): Promise<Uint8Array> {
  if (devicePublicKey.length !== KEY_BYTES) throw new RangeError('An X25519 key is 32 bytes')
  const primitives = currentPrimitives()
  const pair = ephemeral ?? (await primitives.generateKeyPair(false))
  const body = encoder.encode(wholeJson(JSON.stringify(content)))
  const signature = await hostKey.sign(contentText(devicePublicKey, pair.publicKey, body))
  const shared = await primitives.dh(pair.privateKey, devicePublicKey)
  const { key, nonce } = await envelopeKeys(shared, pair.publicKey, devicePublicKey)
  const header = concat(Uint8Array.of(SEAL_VERSION), pair.publicKey)
  const cipher = await primitives.aesGcm(key)
  return concat(header, await cipher.seal(nonce, concat(signature, body), header))
}

/** An envelope opened by its device: the content's bytes, its signature and what it was signed with. */
export interface OpenedPush {
  body: Uint8Array
  signature: Uint8Array
  /** The text the signature is over. */
  signed: Uint8Array
}

/** Opens an envelope with the device's key; null when it is not one sealed to it. */
export async function openPush(envelope: Uint8Array, device: KeyPair): Promise<OpenedPush | null> {
  const minimum = 1 + KEY_BYTES + 16 + SIGNATURE_BYTES
  if (envelope.length < minimum || envelope[0] !== SEAL_VERSION) return null
  const header = envelope.subarray(0, 1 + KEY_BYTES)
  const ephemeral = envelope.subarray(1, 1 + KEY_BYTES)
  try {
    const primitives = currentPrimitives()
    const shared = await primitives.dh(device.privateKey, ephemeral)
    const { key, nonce } = await envelopeKeys(shared, ephemeral, device.publicKey)
    const cipher = await primitives.aesGcm(key)
    const plain = await cipher.open(nonce, envelope.subarray(header.length), header)
    const signature = plain.subarray(0, SIGNATURE_BYTES)
    const body = plain.subarray(SIGNATURE_BYTES)
    return { body, signature, signed: contentText(device.publicKey, ephemeral, body) }
  } catch {
    return null
  }
}

/** A request's body as the gateway reads it. */
export type PushRequest = {
  /** When the host sent it, in ms since the epoch. */
  time: number
  /** The APNs token: the device's for an alert or background push, a Live Activity's for one. */
  token: string
  environment: ApnsEnvironment
  push: GatewayPush
}

/** Allowed APNs alert expiration TTL bounds (seconds) accepted by the push gateway. */
export const MIN_ALERT_TTL_S = 60
export const MAX_ALERT_TTL_S = 24 * 60 * 60
/** Allowed Live Activity stale-date offset bounds (seconds) accepted by the push gateway. */
export const MIN_ACTIVITY_STALE_S = 60
export const MAX_ACTIVITY_STALE_S = 8 * 60 * 60

export type GatewayPush =
  /** A notification the device shows; `collapse` replaces an earlier one of the same tag. */
  | { type: 'alert'; sealed: string; collapse: string; ttl?: number }
  /** A silent update for the app, as to withdraw a notification. */
  | { type: 'background'; sealed: string }
  /** Starts a Live Activity, its state and its fixed attributes each sealed. */
  | {
      type: 'liveactivity'
      event: 'start'
      sealed: string
      attributes: string
      staleAfter?: number
    }
  | { type: 'liveactivity'; event: 'update'; sealed: string; staleAfter?: number }
  | { type: 'liveactivity'; event: 'end'; sealed: string }

/** Why the gateway refused a push, in the body of its answer: `{ "error": <reason> }`. */
export type PushRefusal =
  /** 400: the request is not one. */
  | 'malformed'
  /** 401: the key, the signature or the time does not check out. */
  | 'unauthorized'
  /** 403: the access token is not a signed-in account's. */
  | 'signed_out'
  /** 410: Apple no longer takes the token: the device or the activity is gone. */
  | 'unregistered'
  /** 413: the body is too long. */
  | 'too_big'
  /** 429: too many pushes from the account, the host or the address. */
  | 'too_many'
  /** 502: Apple refused or could not be reached; try again later. */
  | 'apns'
  /** 503: the gateway cannot check the account now; try again later. */
  | 'unavailable'

const BASE64URL = /^[A-Za-z0-9_-]+$/

const isSealed = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_SEALED && BASE64URL.test(value)

const COLLAPSE = /^[A-Za-z0-9_-]{1,64}$/

const isAlertTtl = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= MIN_ALERT_TTL_S &&
  value <= MAX_ALERT_TTL_S

const isActivityStaleAfter = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= MIN_ACTIVITY_STALE_S &&
  value <= MAX_ACTIVITY_STALE_S

function parseGatewayPush(value: unknown): GatewayPush | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, sealed, collapse, ttl, event, attributes, staleAfter } = value as Record<
    string,
    unknown
  >
  if (!isSealed(sealed)) return null
  switch (type) {
    case 'alert':
      if (typeof collapse !== 'string' || !COLLAPSE.test(collapse)) return null
      if (ttl !== undefined && !isAlertTtl(ttl)) return null
      return ttl === undefined ? { type, sealed, collapse } : { type, sealed, collapse, ttl }
    case 'background':
      return { type, sealed }
    case 'liveactivity':
      if (event === 'start') {
        if (!isSealed(attributes)) return null
        if (staleAfter !== undefined && !isActivityStaleAfter(staleAfter)) return null
        return staleAfter === undefined
          ? { type, event, sealed, attributes }
          : { type, event, sealed, attributes, staleAfter }
      }
      if (event === 'update') {
        if (staleAfter !== undefined && !isActivityStaleAfter(staleAfter)) return null
        return staleAfter === undefined
          ? { type, event, sealed }
          : { type, event, sealed, staleAfter }
      }
      return event === 'end' ? { type, event, sealed } : null
    default:
      return null
  }
}

/** A request's body, as the gateway reads it; null when it is not one. */
export function parsePushRequest(text: unknown): PushRequest | null {
  if (typeof text !== 'string' || text.length > MAX_PUSH_BODY) return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { time, token, environment, push } = value as Record<string, unknown>
  if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0) return null
  if (!isApnsToken(token)) return null
  if (environment !== 'production' && environment !== 'sandbox') return null
  const parsed = parseGatewayPush(push)
  return parsed ? { time, token, environment, push: parsed } : null
}

/**
 * The text a host signs for a request: the context, the gateway's origin, the host's id and the
 * request's body, one per line, so a signature fits only that body at that gateway.
 */
export function pushRequestText(origin: string, id: string, body: string): Uint8Array {
  return encoder.encode([REQUEST_CONTEXT, origin, id, body].join('\n'))
}

/** The headers of a request whose body is `body`, signed for the gateway at `origin`. */
export async function pushRequestHeaders(
  key: RelayKey,
  origin: string,
  id: string,
  body: string,
  accessToken: string,
): Promise<Record<string, string>> {
  const signature = await key.sign(pushRequestText(origin, id, body))
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    [HOST_KEY_HEADER]: encodeRelayBytes(key.publicKey),
    [SIGNATURE_HEADER]: encodeRelayBytes(signature),
  }
}

/** The bytes of an envelope in base64url, as a request carries it. */
export const encodeSealed = encodeRelayBytes
export const decodeSealed = decodeRelayBytes
