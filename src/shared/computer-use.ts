// Computer use: agents reading and driving the desktop apps of the computer the desktop app runs
// on, through the `computer_*` tools of the `kettu` MCP server.

import type { ActiveControl, ControlAsk, SurfaceControl } from './control'
import type { FileAccessStatus } from './file-access'

/** Full-screen vision fallback tools backed by the Remote Desktop engine (`caller.kind = 'agent'`). */
export const COMPUTER_SCREEN_TOOL_NAMES = [
  'computer_screen_snapshot',
  'computer_screen_act',
] as const

export type ComputerScreenToolName = (typeof COMPUTER_SCREEN_TOOL_NAMES)[number]

export function isComputerScreenToolName(name: string): name is ComputerScreenToolName {
  return (COMPUTER_SCREEN_TOOL_NAMES as readonly string[]).includes(name)
}

/** The tools the `kettu` MCP server offers for desktop automation (window AX tree + full-screen vision). */
export const COMPUTER_TOOL_NAMES = [
  'computer_list_apps',
  'computer_list_windows',
  'computer_get_window_state',
  'computer_click',
  'computer_type_text',
  'computer_press_key',
  'computer_hotkey',
  'computer_scroll',
  'computer_drag',
  'computer_invoke_menu',
  ...COMPUTER_SCREEN_TOOL_NAMES,
] as const

export type ComputerToolName = (typeof COMPUTER_TOOL_NAMES)[number]

export function isComputerToolName(name: string): name is ComputerToolName {
  return (COMPUTER_TOOL_NAMES as readonly string[]).includes(name)
}

export type ComputerToolErrorCode =
  // Off in Settings, not on this host, or for a turn nobody sent from this computer's window.
  | 'unavailable'
  // The user denied the app, or did not answer in time.
  | 'not_allowed'
  // An app, shortcut or menu item computer use never touches.
  | 'blocked'
  // Another session is using the computer.
  | 'busy'
  // The user pressed Stop; the next message from them lifts it.
  | 'stopped'
  | 'invalid'
  // The driver refused the call or failed; its message says why.
  | 'failed'
  | 'timeout'

/** More specific cause attached to structured tool errors so stop vs permission vs session state are distinct. */
export type ComputerToolErrorReason =
  | 'user_stopped'
  | 'pairing_permission'
  | 'host_disabled'
  | 'os_permission'
  | 'session_state'
  | 'host_offline'

/** First host version that supports user-configured `computerUse.blockedApps`. */
export const COMPUTER_BLOCKED_APPS_SINCE = '0.1.109'

/** An app as approvals know it: an identity that outlives its process, and the name shown. */
export interface ComputerApp {
  /** A bundle id on macOS; on Windows and Linux the executable's file name, lowercased. */
  id: string
  name: string
  /**
   * Normalized install root prefix on Windows/Linux (stripped of versioned subdirectories so
   * updates keep matching while unrelated executables with the same basename cannot share a grant).
   */
  installRoot?: string
  /** Verified publisher signature identity (e.g. Authenticode signer subject), when available. */
  publisher?: string
  /** Full executable path reported by the driver, shown in approval cards and settings. */
  path?: string
}

const COMPUTER_APP_KEYS = new Set(['id', 'name', 'installRoot', 'publisher', 'path'])

/** Normalizes a computer app identity (bundle id or executable filename) for case-insensitive matching. */
export function normalizeComputerAppId(id: string): string {
  return id.trim().toLowerCase()
}

/** Whether two computer app identities refer to the same app id (bundle id or executable basename). */
export function sameComputerAppId(a: string, b: string): boolean {
  return normalizeComputerAppId(a) === normalizeComputerAppId(b)
}

/** Normalizes an install root prefix for consistent cross-write comparison. */
export function normalizeComputerAppRoot(root: string): string {
  let text = root.trim()
  if (!text) return ''
  if (/^\\\\\?\\unc\\/i.test(text)) {
    text = `//${text.slice(8)}`
  } else if (/^\\\\\?\\[a-z]:[\\/]/i.test(text)) {
    text = text.slice(4)
  }
  const unc = text.startsWith('\\\\') || text.startsWith('//')
  const normalized = text.replace(/\\/g, '/')
  const winDrive = /^[a-z]:(?:\/|$)/i.test(normalized)
  const posixAbs = !unc && !winDrive && normalized.startsWith('/')
  const body = unc ? normalized.replace(/^\/+/, '') : normalized
  const rawParts = body.split('/').filter((part) => part.length > 0 && part !== '.')
  const resolved: string[] = []
  const minDepth = unc ? 2 : winDrive ? 1 : 0
  for (const part of rawParts) {
    if (part === '..') {
      if (resolved.length > minDepth) resolved.pop()
      continue
    }
    resolved.push(part)
  }
  let joined: string
  if (unc) {
    joined = resolved.length > 0 ? `//${resolved.join('/')}` : '//'
  } else if (winDrive) {
    const drive = (resolved[0] ?? normalized.slice(0, 2)).toLowerCase()
    const rest = resolved.slice(1)
    joined = rest.length > 0 ? `${drive}/${rest.join('/')}` : `${drive}/`
  } else if (posixAbs) {
    joined = resolved.length > 0 ? `/${resolved.join('/')}` : '/'
  } else {
    joined = resolved.join('/')
  }
  if (joined.length > 1 && !(winDrive && joined.length === 3)) {
    joined = joined.replace(/\/+$/, '')
  }
  return unc || winDrive ? joined.toLowerCase() : joined
}

/** Normalizes a verified publisher signature string for case- and whitespace-insensitive matching. */
export function normalizeComputerAppPublisher(publisher: string): string {
  return publisher.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** Normalizes a display executable path without altering platform casing. */
export function normalizeComputerAppPath(path: string): string {
  return path.trim()
}

/**
 * Canonical grant key distinguishing same-named executables across different install roots or
 * publishers while remaining identical to `normalizeComputerAppId` for unbound/macOS entries.
 */
export function computerAppGrantKey(
  app: Pick<ComputerApp, 'id' | 'installRoot' | 'publisher'>,
): string {
  const id = normalizeComputerAppId(app.id)
  const root = app.installRoot ? normalizeComputerAppRoot(app.installRoot) : ''
  const publisher = app.publisher ? normalizeComputerAppPublisher(app.publisher) : ''
  if (!root && !publisher) return id
  return `${id}\0${root}\0${publisher}`
}

/** Extracts the normalized app id (basename or bundle id) from a `computerAppGrantKey`. */
export function computerAppIdFromGrantKey(key: string): string {
  const sep = key.indexOf('\0')
  return normalizeComputerAppId(sep === -1 ? key : key.slice(0, sep))
}

/** Whether two computer app entries represent the exact same grant binding. */
export function sameComputerAppGrant(
  a: Pick<ComputerApp, 'id' | 'installRoot' | 'publisher'>,
  b: Pick<ComputerApp, 'id' | 'installRoot' | 'publisher'>,
): boolean {
  return computerAppGrantKey(a) === computerAppGrantKey(b)
}

/**
 * Whether a stored/session grant authorizes `candidate`:
 * - Executable basename / bundle id must always match.
 * - Legacy or macOS grants without `installRoot` or `publisher` match any candidate with that id.
 * - Grants bound to `installRoot` and/or `publisher` require the candidate to match every bound
 *   constraint so unrelated executables sharing a basename cannot reuse the grant.
 */
export function matchesComputerAppGrant(
  grant: Pick<ComputerApp, 'id' | 'installRoot' | 'publisher'>,
  candidate: Pick<ComputerApp, 'id' | 'installRoot' | 'publisher'>,
): boolean {
  if (!sameComputerAppId(grant.id, candidate.id)) return false
  const grantRoot = grant.installRoot ? normalizeComputerAppRoot(grant.installRoot) : ''
  const grantPublisher = grant.publisher ? normalizeComputerAppPublisher(grant.publisher) : ''
  if (grantRoot) {
    const candidateRoot = candidate.installRoot
      ? normalizeComputerAppRoot(candidate.installRoot)
      : ''
    if (!candidateRoot || candidateRoot !== grantRoot) return false
  }
  if (grantPublisher) {
    const candidatePublisher = candidate.publisher
      ? normalizeComputerAppPublisher(candidate.publisher)
      : ''
    if (!candidatePublisher || candidatePublisher !== grantPublisher) return false
  }
  return true
}

/** Returns a sanitized, normalized copy of a valid `ComputerApp` for persistence. */
export function normalizeComputerApp(app: ComputerApp): ComputerApp {
  const id = normalizeComputerAppId(app.id)
  const name = app.name.trim() || id
  const installRoot = app.installRoot ? normalizeComputerAppRoot(app.installRoot) : ''
  const publisher = app.publisher ? normalizeComputerAppPublisher(app.publisher) : ''
  const path = app.path ? normalizeComputerAppPath(app.path) : ''
  return {
    id,
    name,
    ...(installRoot ? { installRoot } : {}),
    ...(publisher ? { publisher } : {}),
    ...(path ? { path } : {}),
  }
}

/** Whether `value` has no unexpected keys outside the `ComputerApp` schema. */
export function hasOnlyComputerAppKeys(value: Record<string, unknown>): boolean {
  return Object.keys(value).every((key) => COMPUTER_APP_KEYS.has(key))
}

export function isComputerApp(value: unknown): value is ComputerApp {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { id, name, installRoot, publisher, path } = value as Record<string, unknown>
  return (
    typeof id === 'string' &&
    id.trim().length > 0 &&
    id.length <= 512 &&
    typeof name === 'string' &&
    name.length <= 512 &&
    (installRoot === undefined ||
      (typeof installRoot === 'string' &&
        installRoot.trim().length > 0 &&
        installRoot.length <= 1024)) &&
    (publisher === undefined ||
      (typeof publisher === 'string' && publisher.trim().length > 0 && publisher.length <= 512)) &&
    (path === undefined ||
      (typeof path === 'string' && path.trim().length > 0 && path.length <= 4096))
  )
}

/** What the user answered a session's first use of an app. */
export type ComputerAppDecision = 'session' | 'always' | 'deny'

export function isComputerAppDecision(value: unknown): value is ComputerAppDecision {
  return value === 'session' || value === 'always' || value === 'deny'
}

/** The answer to a first use of an app; `timeout` when the user did not answer. */
export type ComputerAppAnswer = ComputerAppDecision | 'timeout'

/** Runtime validator for the fields of a `computer_app` thread entry. */
export function isComputerAppEntryFields(value: Record<string, unknown>): boolean {
  return (
    Number.isSafeInteger(value.requestId) &&
    typeof value.appId === 'string' &&
    typeof value.appName === 'string' &&
    (value.appPath === undefined || typeof value.appPath === 'string') &&
    (value.decision === null ||
      value.decision === 'session' ||
      value.decision === 'always' ||
      value.decision === 'deny' ||
      value.decision === 'timeout') &&
    (value.workSessionId === undefined || typeof value.workSessionId === 'string') &&
    (value.workSessionTitle === undefined || typeof value.workSessionTitle === 'string') &&
    (value.after === null || typeof value.after === 'string')
  )
}

/** How long a call waits for the user to answer a first use of an app. */
export const COMPUTER_APP_WAIT_MS = 120_000

/** A step of the setup a first call waits on: the switch, or a macOS permission. */
export type ComputerSetupStep = 'enable' | 'accessibility' | 'screen-recording'

export function isComputerSetupStep(value: unknown): value is ComputerSetupStep {
  return value === 'enable' || value === 'accessibility' || value === 'screen-recording'
}

/** How a setup card ended: all done, the user said not now, or not done in time. */
export type ComputerSetupOutcome = 'ready' | 'declined' | 'timeout'

/** How long a call waits for the user to finish the setup. */
export const COMPUTER_SETUP_WAIT_MS = 5 * 60_000
/** How often a waiting setup checks the switch and the permissions again. */
export const COMPUTER_SETUP_POLL_MS = 1_500

/** The macOS permissions as the driver reports Kettu's grants. */
export interface ComputerPermissions {
  accessibility: boolean
  screenRecording: boolean
}

/** The part of the settings computer use reads, which main keeps and the host is sent. */
export interface ComputerUseSettings {
  enabled: boolean
  /**
   * Independent local-only switch allowing Agents running on paired computers to automate this
   * computer over HostBridge. Default off; paired devices and Agents can never turn it on remotely.
   */
  allowRemoteAgentAutomation: boolean
  /** Apps the user allowed for every session. */
  allowedApps: ComputerApp[]
  /** Apps the user blocked from computer use; checked after the built-in list and before allowedApps. */
  blockedApps: ComputerApp[]
  /** A click or key of the user's in the app an agent uses takes it over, and the agent waits. */
  pauseOnUse: boolean
  /** The global shortcut that stops using the computer from anywhere, as an Electron accelerator. */
  stopShortcut: string
}

/** Stop from anywhere: Control, Option, Command and period on macOS; with Shift elsewhere. */
export function defaultStopShortcut(platform: string): string {
  return platform === 'darwin' ? 'Control+Alt+Command+.' : 'Control+Alt+Shift+.'
}

export const DEFAULT_COMPUTER_USE: ComputerUseSettings = {
  enabled: false,
  allowRemoteAgentAutomation: false,
  allowedApps: [],
  blockedApps: [],
  pauseOnUse: true,
  stopShortcut: '',
}

const SHORTCUT_MODIFIERS = new Set(['Control', 'Alt', 'Shift', 'Command', 'Super'])
// Keys that may end a global shortcut: a letter, digit, function key or one of these.
const SHORTCUT_KEY =
  /^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|[.,;'/\\[\]`=-]|Space|Tab|Up|Down|Left|Right|Home|End|PageUp|PageDown|Insert|Delete)$/

/**
 * Whether `value` is a stop shortcut Kettu registers: modifiers then one key, with at least two
 * modifiers so that ordinary typing never stops computer use. Empty means the platform's default.
 */
export function isStopShortcut(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value === '') return true
  if (value.length > 64) return false
  const parts = value.split('+')
  const key = parts.pop()!
  const modifiers = new Set(parts)
  if (modifiers.size !== parts.length || modifiers.size < 2) return false
  if (![...modifiers].every((part) => SHORTCUT_MODIFIERS.has(part))) return false
  return SHORTCUT_KEY.test(key)
}

const MAC_KEYS: Record<string, string> = { Control: '⌃', Alt: '⌥', Shift: '⇧', Command: '⌘' }
const OTHER_KEYS: Record<string, string> = { Control: 'Ctrl', Command: 'Super' }

/** An accelerator's keys as the platform writes them: ⌃ ⌥ ⌘ . on macOS, Ctrl Alt Shift . elsewhere. */
export function acceleratorKeys(accelerator: string, platform: string): string[] {
  const names = platform === 'darwin' ? MAC_KEYS : OTHER_KEYS
  return accelerator.split('+').map((part) => names[part] ?? part)
}

/** The stop shortcut as a label writes it, `⌃⌥⌘.` or `Ctrl+Alt+Shift+.`; empty is the default. */
export function stopShortcutText(shortcut: string, platform: string): string {
  const keys = acceleratorKeys(shortcut || defaultStopShortcut(platform), platform)
  return keys.join(platform === 'darwin' ? '' : '+')
}

/**
 * Who has the app a session uses, as the shared control model's states name it: the agent, or the
 * user, who took it over. Computer use asks the user for no step, so it has no `asks`.
 */
export type ComputerControl = Extract<SurfaceControl['kind'], 'agent' | 'you'>

/** Who has the app or screen as the shared control state the label and the pill draw. */
export function computerControl(
  control: ComputerControl | undefined,
  ask?: ControlAsk | null,
): ActiveControl {
  if (ask) return { kind: 'asks', ask }
  return control === 'you' ? { kind: 'you', since: 0 } : { kind: 'agent', acting: false }
}

/**
 * Where the agent acted last in the window it uses, as a share of the window's width and height
 * from its top left, so every view of the window places it; null where the action has no point,
 * such as a key. `seq` counts the actions, so a repeat at the same point still shows.
 */
export interface ComputerAct {
  seq: number
  kind: 'click' | 'type' | 'key' | 'scroll' | 'drag' | 'menu'
  x: number | null
  y: number | null
}

/** The window a session uses, as computer use knows it from the driver. */
export interface ComputerWindowRef {
  pid: number
  id: number
  title: string | null
}

/**
 * The session that holds the computer, as main draws it while Kettu is in the background: the
 * floating label, the light around the real window and the agent's pointer.
 */
export interface ComputerHold {
  sessionId: string
  agentId: string
  agentName: string
  /** When held by an Agent from another paired computer, that computer's display name. */
  sourceHostName?: string
  /** When held by an Agent from another paired computer, its origin session id. */
  sourceSessionId?: string
  /** When a local Agent on this computer holds a paired remote computer, that target's display name. */
  targetHostName?: string
  /** The app it last read or drove, and where the app lies, for its icon. */
  app: string | null
  appPath: string | null
  window: ComputerWindowRef | null
  control: ComputerControl
  act: ComputerAct | null
}

/** Provenance of a paired computer's Agent invoking `computer_*` on this host via HostBridge. */
export interface RemoteComputerCaller {
  sourceHostName: string
  sourceSessionId: string
  agentId: string
  agentName: string
  sessionTitle: string
  /** Per-turn token from the calling host so a new turn clears stale remote stop state. */
  turnId?: string
}

/** Control actions forwarded from a local session to a paired host holding its remote Computer use. */
export type RemoteComputerControlAction = 'take-over' | 'hand-back' | 'stop' | 'release'

/** Lightweight hold snapshot returned to the calling host to sync its composer status row. */
export interface RemoteComputerHoldSnapshot {
  app: string | null
  appPath: string | null
  action: 'read' | 'act' | null
  control: ComputerControl
  /** Set when the Agent asked the user to perform a human-only step (sign-in, 2FA, approval). */
  ask?: ControlAsk | null
  /** Which automation track holds the target: window-level AX tree or full-screen Remote Desktop vision. */
  surface?: 'window' | 'screen'
  window: { id: number; title: string | null } | null
  act: ComputerAct | null
}

/** Result of `computer.remoteCall` returned over HostBridge. */
export interface RemoteComputerCallResult {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
  structuredContent?: Record<string, unknown>
  isError?: boolean
  hold: RemoteComputerHoldSnapshot | null
}

/** Where the window a session uses is now, in screen points, as main asks for it. */
export interface ComputerFrame {
  bounds: { x: number; y: number; width: number; height: number }
  /** On screen and on the current Space: neither minimized, hidden nor on another Space. */
  visible: boolean
  title: string | null
}

/** A system permission computer use needs, as the Settings page shows it. */
export type ComputerPermission = 'granted' | 'denied' | 'not-determined' | 'unknown'

/** This computer as computer use sees it, for Settings › Computer use. */
export interface ComputerUseStatus {
  /** The build carries the driver; a development checkout may not have fetched it. */
  driver: boolean
  /** macOS: Accessibility, Screen Recording, and Full Disk Access held by Kettu. */
  accessibility: ComputerPermission | null
  screenRecording: ComputerPermission | null
  fullDiskAccess?: FileAccessStatus | null
  /** Linux: the desktop session's kind and desktop, which decide what the driver can do. */
  sessionType: 'x11' | 'wayland' | null
  desktop: string | null
}

/** The macOS permission a Settings button asks for. */
export type ComputerPermissionKind = 'accessibility' | 'screen-recording'

export function isComputerPermissionKind(value: unknown): value is ComputerPermissionKind {
  return value === 'accessibility' || value === 'screen-recording'
}

/** IPC invoke channels for desktop Computer use. */
export interface ComputerInvokes {
  /** This computer as computer use sees it: the driver, and the permissions on macOS. */
  'computer:status': { args: []; result: ComputerUseStatus }
  /** Asks macOS for a permission computer use needs, or opens its pane in System Settings. */
  'computer:request-permission': { args: [kind: ComputerPermissionKind]; result: void }
  /** The icon of an app a session uses, as a data URL; null when the system has none. */
  'computer:app-icon': { args: [path: string]; result: string | null }
  /** Opens a native file dialog to pick an app on this computer and resolves its identity. */
  'computer:pick-app': { args: []; result: ComputerApp | null }
}

/** Preload API surface for desktop Computer use (`window.kettu.computer`). */
export interface ComputerPart {
  /** Agents using the desktop apps of this computer. */
  computer: {
    status(): Promise<ComputerUseStatus>
    requestPermission(kind: ComputerPermissionKind): Promise<void>
    /** The icon of the app at `path`, the bundle on macOS, as a data URL; null when none. */
    appIcon(path: string): Promise<string | null>
    /** Opens a native file picker for an app on this computer; null when cancelled. */
    pickApp(): Promise<ComputerApp | null>
  }
}

function isShare(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && value >= 0 && value <= 1)
}

const ACT_KINDS = new Set(['click', 'type', 'key', 'scroll', 'drag', 'menu'])

function isAct(value: unknown): value is ComputerAct {
  if (typeof value !== 'object' || value === null) return false
  const { seq, kind, x, y } = value as Record<string, unknown>
  return Number.isSafeInteger(seq) && ACT_KINDS.has(kind as string) && isShare(x) && isShare(y)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isText(value: unknown, max = 1_024): value is string {
  return typeof value === 'string' && value.length <= max
}

/** Whether a host's message is a hold main can draw. */
export function isComputerHold(value: unknown): value is ComputerHold {
  if (typeof value !== 'object' || value === null) return false
  const o = value as Record<string, unknown>
  const window = o.window as Record<string, unknown> | null | undefined
  return (
    isText(o.sessionId) &&
    isText(o.agentId) &&
    isText(o.agentName) &&
    (o.sourceHostName === undefined || isText(o.sourceHostName, 256)) &&
    (o.sourceSessionId === undefined || isText(o.sourceSessionId, 256)) &&
    (o.targetHostName === undefined || isText(o.targetHostName, 256)) &&
    (o.app === null || isText(o.app)) &&
    (o.appPath === null || isText(o.appPath, 4_096)) &&
    (window === null ||
      (typeof window === 'object' &&
        Number.isSafeInteger(window.pid) &&
        Number.isSafeInteger(window.id) &&
        (window.title === null || isText(window.title)))) &&
    (o.control === 'agent' || o.control === 'you') &&
    (o.act === null || isAct(o.act))
  )
}

/** Whether a host's answer is a window's frame. */
export function isComputerFrame(value: unknown): value is ComputerFrame {
  if (typeof value !== 'object' || value === null) return false
  const { bounds, visible, title } = value as Record<string, unknown>
  const b = bounds as Record<string, unknown> | null | undefined
  return (
    typeof b === 'object' &&
    b !== null &&
    isFiniteNumber(b.x) &&
    isFiniteNumber(b.y) &&
    isFiniteNumber(b.width) &&
    isFiniteNumber(b.height) &&
    b.width > 0 &&
    b.height > 0 &&
    typeof visible === 'boolean' &&
    (title === null || isText(title))
  )
}
