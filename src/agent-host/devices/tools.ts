// The `device_*` tools on Kettu's MCP service: an agent lists, opens and drives the mobile devices
// of its host. Kettu checks every argument and builds the action itself, asks the user before a
// session first uses a device, and the device host carries the action out.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import {
  DEVICE_ACCESS_WAIT_MS,
  DEVICE_CALL_TIMEOUT_MS,
  DEVICE_TOOL_NAMES,
  type DeviceAccessAnswer,
  type DeviceAction,
  type DeviceCall,
  type DeviceCallAnswer,
  type DeviceLeaseHolder,
  type DeviceLeaseReclaim,
  type DeviceToolName,
} from '@shared/device-agent'
import type { DeviceInfo, DeviceKind } from '@shared/device-host'
import type { Caller } from '../artifacts/tools'
import { imageType } from '../media'

type Schema = Record<string, unknown>

function object(properties: Record<string, Schema>, required: string[] = []): Tool['inputSchema'] {
  return { type: 'object', properties, required, additionalProperties: false }
}

const DEVICE_ID: Schema = {
  type: 'string',
  description: 'The device id that device_list gives, such as ios-sim:<udid> or android:<serial>.',
}
const REF: Schema = {
  type: 'string',
  description: 'An element reference from the latest device_snapshot, such as @e3.',
}
const READ_ONLY = { readOnlyHint: true } as const
const ACTS = { readOnlyHint: false, openWorldHint: false } as const

export const DEVICE_TOOLS: Tool[] = [
  {
    name: 'device_list',
    title: 'List mobile devices',
    description:
      'Lists the iOS simulators, Android emulators and connected phones on this host, with their ids, state and anything they still need.',
    inputSchema: object({}),
    annotations: { ...READ_ONLY },
  },
  {
    name: 'device_open',
    title: 'Open a mobile device',
    description:
      'Opens a device for this session and shows it beside the conversation; a shut-down simulator or emulator boots first. Asks the user the first time.',
    inputSchema: object({ deviceId: DEVICE_ID }, ['deviceId']),
    annotations: { ...ACTS },
  },
  {
    name: 'device_close',
    title: 'Close a mobile device',
    description:
      'Lets go of a device this session opened. `shutdown` also shuts a simulator or emulator down.',
    inputSchema: object({ deviceId: DEVICE_ID, shutdown: { type: 'boolean', default: false } }, [
      'deviceId',
    ]),
    annotations: { ...ACTS },
  },
  {
    name: 'device_snapshot',
    title: 'Read the device screen',
    description:
      'The accessibility tree of what the device shows, each actionable element with a reference such as @e3. References change after the screen changes; read again then.',
    inputSchema: object({ deviceId: DEVICE_ID }, ['deviceId']),
    annotations: { ...READ_ONLY },
  },
  {
    name: 'device_tap',
    title: 'Tap on the device',
    description:
      'Taps an element by reference, or a point in device points when no element fits. `long` holds it. Returns the screen changes once they settle.',
    inputSchema: object(
      {
        deviceId: DEVICE_ID,
        ref: REF,
        x: { type: 'number', minimum: 0 },
        y: { type: 'number', minimum: 0 },
        long: { type: 'boolean', default: false },
      },
      ['deviceId'],
    ),
    annotations: { ...ACTS },
  },
  {
    name: 'device_fill',
    title: 'Fill a field on the device',
    description: 'Replaces the text of an input element.',
    inputSchema: object({ deviceId: DEVICE_ID, ref: REF, text: { type: 'string' } }, [
      'deviceId',
      'ref',
      'text',
    ]),
    annotations: { ...ACTS },
  },
  {
    name: 'device_type',
    title: 'Type on the device',
    description: 'Types text into the focused field, after what it holds.',
    inputSchema: object({ deviceId: DEVICE_ID, text: { type: 'string' } }, ['deviceId', 'text']),
    annotations: { ...ACTS },
  },
  {
    name: 'device_scroll',
    title: 'Scroll on the device',
    description: 'Scrolls the screen one page in a direction.',
    inputSchema: object(
      { deviceId: DEVICE_ID, direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] } },
      ['deviceId', 'direction'],
    ),
    annotations: { ...ACTS },
  },
  {
    name: 'device_swipe',
    title: 'Swipe on the device',
    description: 'Drags a finger from one point to another, in device points.',
    inputSchema: object(
      {
        deviceId: DEVICE_ID,
        fromX: { type: 'number', minimum: 0 },
        fromY: { type: 'number', minimum: 0 },
        toX: { type: 'number', minimum: 0 },
        toY: { type: 'number', minimum: 0 },
      },
      ['deviceId', 'fromX', 'fromY', 'toX', 'toY'],
    ),
    annotations: { ...ACTS },
  },
  {
    name: 'device_press_button',
    title: 'Press a device button',
    description:
      'Presses a hardware or system button: home, back (Android), recents, lock, volumeUp or volumeDown.',
    inputSchema: object(
      {
        deviceId: DEVICE_ID,
        button: {
          type: 'string',
          enum: ['home', 'back', 'recents', 'lock', 'volumeUp', 'volumeDown'],
        },
      },
      ['deviceId', 'button'],
    ),
    annotations: { ...ACTS },
  },
  {
    name: 'device_rotate',
    title: 'Rotate the device',
    description: 'Sets the orientation.',
    inputSchema: object(
      {
        deviceId: DEVICE_ID,
        orientation: {
          type: 'string',
          enum: ['portrait', 'portrait_upside_down', 'landscape_left', 'landscape_right'],
        },
      },
      ['deviceId', 'orientation'],
    ),
    annotations: { ...ACTS },
  },
  {
    name: 'device_screenshot',
    title: 'Take a device screenshot',
    description: 'A picture of the screen. Prefer device_snapshot to find what to tap.',
    inputSchema: object({ deviceId: DEVICE_ID }, ['deviceId']),
    annotations: { ...READ_ONLY },
  },
  {
    name: 'device_install_app',
    title: 'Install an app on the device',
    description:
      'Installs an app the project built: a .app for a simulator, an .ipa for an iPhone, an .apk for Android. Build it with the project’s own commands first.',
    inputSchema: object({ deviceId: DEVICE_ID, path: { type: 'string' } }, ['deviceId', 'path']),
    annotations: { ...ACTS },
  },
  {
    name: 'device_launch_app',
    title: 'Launch an app on the device',
    description:
      'Launches an installed app by bundle id or Android package, restarting it if it runs, and follows it for later snapshots and logs.',
    inputSchema: object({ deviceId: DEVICE_ID, app: { type: 'string' } }, ['deviceId', 'app']),
    annotations: { ...ACTS },
  },
  {
    name: 'device_terminate_app',
    title: 'Quit an app on the device',
    description: 'Stops a running app by bundle id or Android package.',
    inputSchema: object({ deviceId: DEVICE_ID, app: { type: 'string' } }, ['deviceId', 'app']),
    annotations: { ...ACTS },
  },
  {
    name: 'device_open_url',
    title: 'Open a URL on the device',
    description: 'Opens a web address or a deep link, which the app registered for it handles.',
    inputSchema: object({ deviceId: DEVICE_ID, url: { type: 'string' } }, ['deviceId', 'url']),
    annotations: { ...ACTS },
  },
  {
    name: 'device_logs',
    title: 'Read device logs',
    description: 'The latest log lines of the app open in this session.',
    inputSchema: object(
      { deviceId: DEVICE_ID, lines: { type: 'integer', minimum: 1, maximum: 2000, default: 200 } },
      ['deviceId'],
    ),
    annotations: { ...READ_ONLY },
  },
  {
    name: 'device_set_appearance',
    title: 'Set light or dark mode',
    description: 'Switches the device between light and dark appearance.',
    inputSchema: object(
      { deviceId: DEVICE_ID, mode: { type: 'string', enum: ['light', 'dark'] } },
      ['deviceId', 'mode'],
    ),
    annotations: { ...ACTS },
  },
  {
    name: 'device_set_location',
    title: 'Set the device location',
    description: 'Moves a simulator or emulator to a coordinate.',
    inputSchema: object(
      {
        deviceId: DEVICE_ID,
        latitude: { type: 'number', minimum: -90, maximum: 90 },
        longitude: { type: 'number', minimum: -180, maximum: 180 },
      },
      ['deviceId', 'latitude', 'longitude'],
    ),
    annotations: { ...ACTS },
  },
  {
    name: 'device_set_permission',
    title: 'Grant or deny an app permission',
    description:
      'Grants or denies a permission, such as camera, photos, location or notifications, to an app.',
    inputSchema: object(
      {
        deviceId: DEVICE_ID,
        app: { type: 'string' },
        permission: {
          type: 'string',
          enum: [
            'camera',
            'microphone',
            'photos',
            'contacts',
            'notifications',
            'calendar',
            'location',
            'reminders',
          ],
        },
        grant: { type: 'boolean' },
      },
      ['deviceId', 'app', 'permission', 'grant'],
    ),
    annotations: { ...ACTS },
  },
]

export function isDeviceToolName(name: string): name is DeviceToolName {
  return (DEVICE_TOOL_NAMES as readonly string[]).includes(name)
}

/** 仅列出和读取移动设备状态的工具，未授权设备仍由 Kettu 首次设备授权卡把关。 */
export const DEVICE_READ_TOOLS: readonly DeviceToolName[] = [
  'device_list',
  'device_snapshot',
  'device_screenshot',
  'device_logs',
]

/** 仅在 Auto 模式下自动放行的设备调试交互工具（首次接入设备仍由 Kettu 授权卡把关）。 */
export const DEVICE_AUTO_MODE_TOOLS: readonly DeviceToolName[] = [
  'device_open',
  'device_close',
  'device_tap',
  'device_fill',
  'device_type',
  'device_scroll',
  'device_swipe',
  'device_press_button',
  'device_rotate',
  'device_install_app',
  'device_launch_app',
  'device_terminate_app',
  'device_open_url',
  'device_set_appearance',
  'device_set_location',
  'device_set_permission',
]

export interface DeviceToolDeps {
  call(call: DeviceCall): Promise<DeviceCallAnswer>
  /** The session whose devices a call uses: a subagent's, the session it runs under. */
  sessionOf(sessionId: string): string
  agentName(sessionId: string): string
  projectOf(sessionId: string): string | null
  /** Asks the user in the session's thread whether its agent may use the device. */
  ask(sessionId: string, deviceId: string, deviceName: string): Promise<DeviceAccessAnswer>
  /** Devices the user always allows, kept on the host. */
  alwaysAllowed(deviceId: string): boolean
  allowAlways(deviceId: string): void
  /** Full access (or relaxed surface access) uses a simulator/emulator without asking. */
  fullAccess?(sessionId: string): boolean
  /** Whether Kettu's shared gate lets the session use a physical device without asking (Full access and Auto). */
  physicalDirect?(sessionId: string): boolean
  /** Full access let the agent use a device without asking: the thread says so. */
  used?(sessionId: string, name: string): void
  /** The user referenced the device in a message to the session, which allows it. */
  shared?(sessionId: string, deviceId: string): boolean
  /** 主机上是否找到了设备工具；还不知道时为 true，为 false 时服务不列 device_* 工具。 */
  found?(): boolean
  /** Inspects metadata and live state for a session currently holding a device lease. */
  inspectHolder?(sessionId: string): DeviceLeaseHolder
}

export class DeviceArgsError extends Error {}

const MAX_TEXT = 4096
const MAX_NAME = 512

function args(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return {}
  return input as Record<string, unknown>
}

function text(value: unknown, key: string, max = MAX_TEXT): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new DeviceArgsError(`"${key}" must be a non-empty string of at most ${max} characters`)
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(value))
    throw new DeviceArgsError(`"${key}" has control characters`)
  return value
}

function number(value: unknown, key: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new DeviceArgsError(`"${key}" must be a number from ${min} to ${max}`)
  }
  return value
}

function oneOf<T extends string>(value: unknown, key: string, allowed: readonly T[]): T {
  if (!allowed.includes(value as T))
    throw new DeviceArgsError(`"${key}" must be one of ${allowed.join(', ')}`)
  return value as T
}

/** An app is named by its bundle id or package, never a path or a flag. */
function appId(value: unknown): string {
  const app = text(value, 'app', MAX_NAME)
  if (!/^[A-Za-z0-9][\w.-]*$/.test(app))
    throw new DeviceArgsError('"app" must be a bundle id or package name')
  return app
}

/** The action a tool's checked arguments ask for; list, open and close are not actions. */
export function actionOf(
  tool: DeviceToolName,
  input: Record<string, unknown>,
): DeviceAction | null {
  switch (tool) {
    case 'device_snapshot':
      return { type: 'snapshot' }
    case 'device_tap': {
      const long = input.long === true
      if (typeof input.ref === 'string') {
        if (!/^@?e\d+(~s\d+)?$/.test(input.ref))
          throw new DeviceArgsError('"ref" must be a reference such as @e3')
        return { type: 'tap', ref: input.ref.startsWith('@') ? input.ref : `@${input.ref}`, long }
      }
      return {
        type: 'tap',
        x: number(input.x, 'x', 0, 100_000),
        y: number(input.y, 'y', 0, 100_000),
        long,
      }
    }
    case 'device_fill': {
      const ref = text(input.ref, 'ref', 32)
      if (!/^@?e\d+(~s\d+)?$/.test(ref))
        throw new DeviceArgsError('"ref" must be a reference such as @e3')
      return {
        type: 'fill',
        ref: ref.startsWith('@') ? ref : `@${ref}`,
        text: text(input.text, 'text'),
      }
    }
    case 'device_type':
      return { type: 'type', text: text(input.text, 'text') }
    case 'device_scroll':
      return {
        type: 'scroll',
        direction: oneOf(input.direction, 'direction', ['up', 'down', 'left', 'right']),
      }
    case 'device_swipe':
      return {
        type: 'swipe',
        from: {
          x: number(input.fromX, 'fromX', 0, 100_000),
          y: number(input.fromY, 'fromY', 0, 100_000),
        },
        to: { x: number(input.toX, 'toX', 0, 100_000), y: number(input.toY, 'toY', 0, 100_000) },
      }
    case 'device_press_button':
      return {
        type: 'button',
        button: oneOf(input.button, 'button', [
          'home',
          'back',
          'recents',
          'lock',
          'volumeUp',
          'volumeDown',
        ]),
      }
    case 'device_rotate':
      return {
        type: 'rotate',
        orientation: oneOf(input.orientation, 'orientation', [
          'portrait',
          'portrait_upside_down',
          'landscape_left',
          'landscape_right',
        ]),
      }
    case 'device_screenshot':
      return { type: 'screenshot' }
    case 'device_install_app': {
      const path = text(input.path, 'path')
      if (!/\.(app|ipa|apk)\/?$/i.test(path))
        throw new DeviceArgsError('"path" must be a .app, .ipa or .apk')
      return { type: 'install', path }
    }
    case 'device_launch_app':
      return { type: 'launch', app: appId(input.app) }
    case 'device_terminate_app':
      return { type: 'terminate', app: appId(input.app) }
    case 'device_open_url': {
      const url = text(input.url, 'url')
      // A scheme and something after it: a web address or an app's deep link, never a flag.
      if (!/^[a-z][a-z0-9+.-]*:\S+$/i.test(url)) throw new DeviceArgsError('"url" must be a URL')
      return { type: 'open_url', url }
    }
    case 'device_logs':
      return {
        type: 'logs',
        lines:
          input.lines === undefined || input.lines === null
            ? 200
            : number(input.lines, 'lines', 1, 2000),
      }
    case 'device_set_appearance':
      return { type: 'appearance', mode: oneOf(input.mode, 'mode', ['light', 'dark']) }
    case 'device_set_location':
      return {
        type: 'location',
        latitude: number(input.latitude, 'latitude', -90, 90),
        longitude: number(input.longitude, 'longitude', -180, 180),
      }
    case 'device_set_permission':
      return {
        type: 'permission',
        app: appId(input.app),
        permission: oneOf(input.permission, 'permission', [
          'camera',
          'microphone',
          'photos',
          'contacts',
          'notifications',
          'calendar',
          'location',
          'reminders',
        ]),
        grant: input.grant === true,
      }
    default:
      return null
  }
}

function failure(code: string, message: string, extra?: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { code, message, ...extra },
    isError: true,
  }
}

interface BusyErrorMeta {
  sessionId: string | null
  watched: boolean
  activeTurn: boolean
  kind: DeviceKind | null
}

function parseBusyMeta(data: unknown): BusyErrorMeta {
  if (typeof data !== 'object' || data === null) {
    return { sessionId: null, watched: false, activeTurn: false, kind: null }
  }
  const record = data as Record<string, unknown>
  const sessionId =
    typeof record.sessionId === 'string' && record.sessionId.length > 0 ? record.sessionId : null
  const kind =
    record.kind === 'simulator' || record.kind === 'emulator' || record.kind === 'physical'
      ? record.kind
      : null
  return {
    sessionId,
    watched: record.watched === true,
    activeTurn: record.activeTurn === true,
    kind,
  }
}

function holderTitle(holder: DeviceLeaseHolder): string {
  const trimmed = holder.title?.trim()
  if (trimmed) return trimmed
  if (holder.status === 'external') return 'External MCP'
  if (holder.status === 'missing') return 'Unknown session'
  return 'Untitled'
}

function formatListHolder(holder: DeviceLeaseHolder, watched: boolean): string {
  const flags = [`id: ${holder.sessionId}`, `status: ${holder.status}`]
  if (holder.showing || watched) flags.push('watched')
  if (holder.status === 'missing' && !holder.title?.trim()) {
    return `, in use by missing session [${flags.join(', ')}]`
  }
  return `, in use by session "${holderTitle(holder)}" [${flags.join(', ')}]`
}

function formatReclaimedNote(
  holder: DeviceLeaseHolder,
  reason: DeviceLeaseReclaim['reason'],
): string {
  if (holder.status === 'missing' && !holder.title?.trim()) {
    return `Reclaimed from missing session (id: ${holder.sessionId}, status: ${holder.status}).`
  }
  const label = reason === 'ended' ? 'ended' : 'idle'
  return `Reclaimed from ${label} session "${holderTitle(holder)}" (id: ${holder.sessionId}, status: ${holder.status}).`
}

function formatBusyDiagnostic(
  sessionId: string,
  holder: DeviceLeaseHolder | null,
  meta: BusyErrorMeta,
): { message: string; extra: Record<string, unknown> } {
  const isPhysical = meta.kind === 'physical'
  const isWatched = meta.watched || holder?.showing === true
  const isRunning = meta.activeTurn || holder?.running === true
  const subject = isPhysical ? 'Physical device' : 'Device'
  const holderText = holder
    ? holder.status === 'missing' && !holder.title?.trim()
      ? `missing session (id: ${sessionId}, status: ${holder.status}${isWatched ? ', currently viewed' : ''})`
      : `session "${holderTitle(holder)}" (id: ${sessionId}, status: ${holder.status}${isWatched ? ', currently viewed' : ''})`
    : `another session (id: ${sessionId}${isWatched ? ', currently viewed' : ''})`
  const guidance = isPhysical
    ? 'Physical devices are not automatically reclaimed; close the device in that session, archive it, or move it in the Devices panel.'
    : isRunning
      ? 'Wait for that session to finish, close the device there, or move it in the Devices panel.'
      : isWatched
        ? 'It is currently being viewed; close the device there or move it in the Devices panel.'
        : 'Close the device in that session or move it in the Devices panel.'
  const message = `${subject} is in use by ${holderText}. ${guidance}`
  const extra: Record<string, unknown> = {
    sessionId,
    ...(holder
      ? {
          holder: {
            sessionId: holder.sessionId,
            title: holder.title,
            status: holder.status,
            running: isRunning,
            watched: isWatched,
          },
        }
      : {}),
  }
  return { message, extra }
}

function parseListValue(value: unknown): { devices: DeviceInfo[] | null; watchedIds: Set<string> } {
  if (typeof value !== 'object' || value === null) return { devices: null, watchedIds: new Set() }
  const record = value as { devices?: unknown; watchedIds?: unknown }
  const devices = Array.isArray(record.devices) ? (record.devices as DeviceInfo[]) : null
  const watchedIds = new Set(
    Array.isArray(record.watchedIds)
      ? record.watchedIds.filter((id): id is string => typeof id === 'string')
      : [],
  )
  return { devices, watchedIds }
}

export class DeviceTools {
  /** The devices each session's user allowed for this session, by session. */
  private readonly allowed = new Map<string, Set<string>>()
  /** One pending access resolution per session and device at a time. */
  private readonly asking = new Map<string, Promise<CallToolResult | null>>()

  constructor(private readonly deps: DeviceToolDeps) {}

  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    if (!isDeviceToolName(name)) throw new Error(`Unknown tool ${name}`)
    const sessionId = this.deps.sessionOf(caller.sessionId)
    const given = args(input)
    try {
      if (name === 'device_list') return await this.listDevices(sessionId)
      const deviceId = text(given.deviceId, 'deviceId', 256)
      if (name === 'device_close') {
        return this.answer(
          await this.forward({
            kind: 'close',
            sessionId,
            deviceId,
            shutdown: given.shutdown === true,
          }),
        )
      }
      const action = name === 'device_open' ? null : actionOf(name, given)
      const refused = await this.access(sessionId, deviceId, !action)
      if (refused) return refused
      const agentName = this.deps.agentName(sessionId)
      if (!action) return await this.openDevice(sessionId, agentName, deviceId)
      return this.answer(
        await this.forward({
          kind: 'action',
          sessionId,
          agentName,
          deviceId,
          action,
          projectPath: this.deps.projectOf(sessionId),
        }),
      )
    } catch (error) {
      if (error instanceof DeviceArgsError) return failure('invalid_params', error.message)
      throw error
    }
  }

  /** Forgets the user's allow for this session; a device always allowed stays so. */
  revoke(sessionId: string, deviceId: string): void {
    this.allowed.get(sessionId)?.delete(deviceId)
  }

  /** 会话或外部连接断开时清空内存中的设备临时授权记录。 */
  forget(sessionId: string): void {
    this.allowed.delete(sessionId)
  }

  /**
   * Null when the session may use the device; otherwise the refusal to return. A simulator or
   * emulator the agent connects itself (`opening`) is its own; one the user connected to the
   * session, and every physical device, which holds the user's own things, needs their allow.
   */
  private access(
    sessionId: string,
    deviceId: string,
    opening: boolean,
  ): Promise<CallToolResult | null> {
    if (this.deps.alwaysAllowed(deviceId) || this.allowed.get(sessionId)?.has(deviceId)) {
      return Promise.resolve(null)
    }
    if (this.deps.shared?.(sessionId, deviceId)) {
      return Promise.resolve(this.allow(sessionId, deviceId))
    }
    const key = `${sessionId}\0${deviceId}`
    const existing = this.asking.get(key)
    if (existing) return existing
    const pending = this.resolveAccess(sessionId, deviceId, opening).finally(() => {
      if (this.asking.get(key) === pending) this.asking.delete(key)
    })
    this.asking.set(key, pending)
    return pending
  }

  private async resolveAccess(
    sessionId: string,
    deviceId: string,
    opening: boolean,
  ): Promise<CallToolResult | null> {
    const listed = await this.forward({ kind: 'list', sessionId })
    const devices =
      'result' in listed ? ((listed.result.value as { devices?: DeviceInfo[] })?.devices ?? []) : []
    const device = devices.find((entry) => entry.id === deviceId)
    if (!device) {
      return failure('not_found', 'No such device on this host. Call device_list for the ids.')
    }
    if (opening && device.kind !== 'physical' && device.sessionId !== sessionId) {
      return this.allow(sessionId, deviceId)
    }
    if (
      this.deps.physicalDirect?.(sessionId) ||
      (device.kind !== 'physical' && this.deps.fullAccess?.(sessionId))
    ) {
      this.deps.used?.(sessionId, device.name)
      return this.allow(sessionId, deviceId)
    }
    const answer = await this.deps.ask(sessionId, deviceId, device.name)
    if (answer === 'always') this.deps.allowAlways(deviceId)
    if (answer === 'session' || answer === 'always') return this.allow(sessionId, deviceId)
    return failure(
      'not_allowed',
      answer === 'timeout'
        ? 'The user did not answer in time, so the device was not used.'
        : 'The user did not allow this session to use the device.',
    )
  }

  private allow(sessionId: string, deviceId: string): null {
    let set = this.allowed.get(sessionId)
    if (!set) this.allowed.set(sessionId, (set = new Set()))
    set.add(deviceId)
    return null
  }

  private async listDevices(sessionId: string): Promise<CallToolResult> {
    let answer = await this.forward({ kind: 'list', sessionId })
    if ('error' in answer) return this.answer(answer)
    const inspectHolder = this.deps.inspectHolder
    if (!inspectHolder) return this.answer(answer)
    let { devices, watchedIds } = parseListValue(answer.result.value)
    if (!devices) return this.answer(answer)
    const endedIds = new Set<string>()
    for (const device of devices) {
      if (!device.sessionId || device.sessionId === sessionId) continue
      if (inspectHolder(device.sessionId).ended) endedIds.add(device.sessionId)
    }
    if (endedIds.size > 0) {
      await this.forward({ kind: 'reclaim_ended', sessionIds: [...endedIds] })
      answer = await this.forward({ kind: 'list', sessionId })
      if ('error' in answer) return this.answer(answer)
      const refreshed = parseListValue(answer.result.value)
      if (!refreshed.devices) return this.answer(answer)
      devices = refreshed.devices
      watchedIds = refreshed.watchedIds
    }
    if (devices.length === 0) {
      return {
        content: [
          { type: 'text', text: 'No simulators, emulators or devices were found on this host.' },
        ],
      }
    }
    const lines = devices.map((device) => {
      const held =
        device.sessionId === sessionId
          ? ', open in this session'
          : device.sessionId
            ? formatListHolder(inspectHolder(device.sessionId), watchedIds.has(device.id))
            : ''
      const problems = device.problems.length ? `, needs: ${device.problems.join(', ')}` : ''
      return `- ${device.id}: ${device.name} (${device.platform} ${device.kind}${device.osVersion ? ` ${device.osVersion}` : ''}, ${device.state}${held}${problems})`
    })
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }

  private async openDevice(
    sessionId: string,
    agentName: string,
    deviceId: string,
  ): Promise<CallToolResult> {
    const first = await this.forward({ kind: 'open', sessionId, agentName, deviceId })
    if ('result' in first || first.error.code !== 'busy') return this.answer(first)
    const busy = parseBusyMeta(first.error.data)
    if (!busy.sessionId) return this.answer(first)
    const inspectHolder = this.deps.inspectHolder
    const holder = inspectHolder ? inspectHolder(busy.sessionId) : null
    const reclaimReason: DeviceLeaseReclaim['reason'] | null = holder?.ended
      ? 'ended'
      : holder !== null &&
          (busy.kind === 'simulator' || busy.kind === 'emulator') &&
          !holder.running &&
          !holder.showing &&
          !busy.watched &&
          !busy.activeTurn
        ? 'idle_virtual'
        : null
    if (reclaimReason && holder) {
      const retry = await this.forward({
        kind: 'open',
        sessionId,
        agentName,
        deviceId,
        reclaimFrom: { sessionId: holder.sessionId, reason: reclaimReason },
      })
      if ('result' in retry) {
        const value = retry.result.value as
          { reclaimedFrom?: unknown; reclaimReason?: unknown } | undefined
        const reclaimedFrom = typeof value?.reclaimedFrom === 'string' ? value.reclaimedFrom : null
        const resolvedReason =
          value?.reclaimReason === 'ended' || value?.reclaimReason === 'idle_virtual'
            ? value.reclaimReason
            : reclaimReason
        const text =
          reclaimedFrom === holder.sessionId
            ? `${retry.result.text} ${formatReclaimedNote(holder, resolvedReason)}`
            : retry.result.text
        return { content: [{ type: 'text', text }] }
      }
      if (retry.error.code === 'busy') {
        const latestBusy = parseBusyMeta(retry.error.data)
        if (latestBusy.sessionId) {
          const latestHolder = inspectHolder ? inspectHolder(latestBusy.sessionId) : null
          const { message, extra } = formatBusyDiagnostic(
            latestBusy.sessionId,
            latestHolder,
            latestBusy,
          )
          return failure('busy', message, extra)
        }
      }
      return this.answer(retry)
    }
    const { message, extra } = formatBusyDiagnostic(busy.sessionId, holder, busy)
    return failure('busy', message, extra)
  }

  private forward(call: DeviceCall): Promise<DeviceCallAnswer> {
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => resolve({ error: { code: 'failed', message: 'The device did not answer in time.' } }),
        DEVICE_CALL_TIMEOUT_MS + 5_000,
      )
      void this.deps.call(call).then((answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
    })
  }

  private answer(answer: DeviceCallAnswer): CallToolResult {
    if ('error' in answer) return failure(answer.error.code, answer.error.message)
    const content: CallToolResult['content'] = [{ type: 'text', text: answer.result.text }]
    if (answer.result.image) {
      const sniffed = imageType(Buffer.from(answer.result.image.trimStart().slice(0, 24), 'base64'))
      const mimeType =
        sniffed === 'image/jpeg' || sniffed === 'image/png'
          ? sniffed
          : (answer.result.imageMimeType ?? 'image/png')
      content.push({ type: 'image', data: answer.result.image, mimeType })
    }
    return { content }
  }
}

export { DEVICE_ACCESS_WAIT_MS }
