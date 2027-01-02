// The computer use tools of the `kettu` MCP server: what agents are told, Kettu's own schemas,
// and the checks that turn a call into the driver's call. Only the arguments named here reach the
// driver, so its file paths, desktop scope, sessions, clipboard and scripts stay out of reach.

import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { COMPUTER_SCREEN_ACTIONS } from '@shared/computer-screen'
import type {
  ComputerScreenToolName,
  ComputerToolErrorCode,
  ComputerToolErrorReason,
  ComputerToolName,
} from '@shared/computer-use'
import { isComputerScreenToolName, isComputerToolName } from '@shared/computer-use'
import { CONTROL_STEPS } from '@shared/control'
import type { Platform } from '@shared/platform'
import { REMOTE_DESKTOP_MAX_DISPLAY_INDEX } from '@shared/remote-desktop'

const MAX_TEXT_CHARS = 20_000
const MAX_KEYS = 6
const MAX_MENU_DEPTH = 16
const MAX_PID = 4_294_967_295

type Schema = Record<string, unknown>

function object(properties: Record<string, Schema>, required: string[] = []): Tool['inputSchema'] {
  return { type: 'object', properties, required, additionalProperties: false }
}

const PID: Schema = {
  type: 'integer',
  minimum: 1,
  maximum: MAX_PID,
  description: 'The app’s process id, from computer_list_apps.',
}
const WINDOW: Schema = {
  type: 'integer',
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
  description: 'The window’s id, from computer_list_windows.',
}
const TOKEN: Schema = {
  type: 'string',
  pattern: '^s[0-9a-f]{8}:[0-9]+$',
  description:
    'An element token from the latest computer_get_window_state of this window, such as ' +
    's0000002a:11. A newer read of the window makes older tokens stale.',
}
const COORD: Schema = {
  type: 'number',
  description: 'In pixels of the window’s latest screenshot.',
}
const MODIFIERS: Schema = {
  type: 'array',
  maxItems: 4,
  items: { type: 'string', enum: ['cmd', 'ctrl', 'alt', 'shift'] },
  description: 'Modifier keys: cmd (Windows or Super key elsewhere), ctrl, alt (option), shift.',
}
const DELIVERY_MODES = ['background', 'foreground'] as const
const DELIVERY_MODE: Schema = {
  type: 'string',
  enum: [...DELIVERY_MODES],
  default: 'background',
  description:
    'In the background by default without stealing focus; foreground briefly brings the window ' +
    'to the front, acts, and restores the prior frontmost app when background delivery is ' +
    'unavailable.',
}
const HOST: Schema = {
  type: 'string',
  maxLength: 200,
  description:
    'Optional paired computer id or display name from list_targets. Omit to use this computer.',
}
const UNIT_COORD: Schema = {
  type: 'number',
  minimum: 0,
  maximum: 1,
  description: 'Normalized display coordinate from 0 (top/left) to 1 (bottom/right).',
}
const DISPLAY_INDEX: Schema = {
  type: 'integer',
  minimum: 0,
  maximum: REMOTE_DESKTOP_MAX_DISPLAY_INDEX,
  description: 'Optional display index (0 for primary display).',
}

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const
const ACTS = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const

export const COMPUTER_TOOLS: Tool[] = [
  {
    name: 'computer_list_apps',
    title: 'List apps',
    description:
      'Lists the apps running on this computer (or a paired desktop computer named by host) ' +
      'with their process ids, and which of them computer use cannot use.',
    inputSchema: object({ host: HOST }),
    annotations: READ_ONLY,
  },
  {
    name: 'computer_list_windows',
    title: 'List windows',
    description:
      'Lists an app’s top-level windows with their ids, titles, bounds and whether they are on ' +
      'screen. The first use of an app asks the user.',
    inputSchema: object(
      {
        host: HOST,
        pid: PID,
        on_screen_only: {
          type: 'boolean',
          default: false,
          description: 'Leaves out minimized and hidden windows.',
        },
      },
      ['pid'],
    ),
    annotations: READ_ONLY,
  },
  {
    name: 'computer_get_window_state',
    title: 'Read window',
    description:
      'Reads a window: its accessibility tree as Markdown rows [N], addressed by the element ' +
      'token <snapshot_id>:N, and a screenshot. Read narrow first with query; after acting, read ' +
      'again with since to get only what changed. The first use of an app asks the user.',
    inputSchema: object(
      {
        host: HOST,
        pid: PID,
        window_id: WINDOW,
        query: {
          type: 'string',
          maxLength: 200,
          description: 'Only rows whose text contains this, with their ancestors.',
        },
        since: {
          type: 'string',
          maxLength: 64,
          description: 'latest, or a snapshot_id of this window: returns only what changed.',
        },
        max_elements: {
          type: 'integer',
          minimum: 1,
          maximum: 2_000,
          description: 'How many nodes to walk, 250 by default.',
        },
        max_depth: { type: 'integer', minimum: 1, maximum: 100 },
        include_screenshot: { type: 'boolean', default: true },
        include_accessibility_tree: { type: 'boolean', default: true },
      },
      ['pid', 'window_id'],
    ),
    annotations: READ_ONLY,
  },
  {
    name: 'computer_click',
    title: 'Click',
    description:
      'Clicks an element by its token, or a point by its pixels in the window’s latest ' +
      'screenshot for what the tree misses. In the background by default: foreground brings the ' +
      'window to the front for the click, then gives the front back.',
    inputSchema: object(
      {
        host: HOST,
        pid: PID,
        window_id: WINDOW,
        element_token: TOKEN,
        x: COORD,
        y: COORD,
        button: { type: 'string', enum: ['left', 'right', 'middle'], default: 'left' },
        count: { type: 'integer', minimum: 1, maximum: 3, default: 1 },
        delivery_mode: DELIVERY_MODE,
      },
      ['pid', 'window_id'],
    ),
    annotations: ACTS,
  },
  {
    name: 'computer_type_text',
    title: 'Type',
    description:
      'Types text into the window’s focused element, or on macOS into the element a token names.',
    inputSchema: object(
      {
        host: HOST,
        pid: PID,
        window_id: WINDOW,
        text: { type: 'string', maxLength: MAX_TEXT_CHARS },
        element_token: { ...TOKEN, description: `${TOKEN.description as string} macOS only.` },
        delivery_mode: DELIVERY_MODE,
      },
      ['pid', 'window_id', 'text'],
    ),
    annotations: ACTS,
  },
  {
    name: 'computer_press_key',
    title: 'Press key',
    description:
      'Presses one key, such as return, tab, escape, a letter or an arrow, with modifiers, in ' +
      'the window. Shortcuts that quit, log out or lock are refused.',
    inputSchema: object(
      {
        host: HOST,
        pid: PID,
        window_id: WINDOW,
        key: { type: 'string', minLength: 1, maxLength: 30 },
        modifiers: MODIFIERS,
        delivery_mode: DELIVERY_MODE,
      },
      ['pid', 'window_id', 'key'],
    ),
    annotations: ACTS,
  },
  {
    name: 'computer_hotkey',
    title: 'Hotkey',
    description:
      'Presses a combination such as ["cmd", "s"] in the window. Shortcuts that quit, log out or ' +
      'lock are refused.',
    inputSchema: object(
      {
        host: HOST,
        pid: PID,
        window_id: WINDOW,
        keys: {
          type: 'array',
          minItems: 2,
          maxItems: MAX_KEYS,
          items: { type: 'string', minLength: 1, maxLength: 30 },
        },
        delivery_mode: DELIVERY_MODE,
      },
      ['pid', 'window_id', 'keys'],
    ),
    annotations: ACTS,
  },
  {
    name: 'computer_scroll',
    title: 'Scroll',
    description:
      'Scrolls the window at a point of its latest screenshot. In the background by default: ' +
      'foreground briefly brings the window to the front, scrolls, then gives the front back.',
    inputSchema: object(
      {
        host: HOST,
        pid: PID,
        window_id: WINDOW,
        x: COORD,
        y: COORD,
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'integer', minimum: 1, maximum: 50, default: 3 },
        by: { type: 'string', enum: ['line', 'page'], default: 'line' },
        delivery_mode: DELIVERY_MODE,
      },
      ['pid', 'window_id', 'x', 'y', 'direction'],
    ),
    annotations: ACTS,
  },
  {
    name: 'computer_drag',
    title: 'Drag',
    description:
      'Presses, drags and releases between two points of the window’s latest screenshot.',
    inputSchema: object(
      {
        host: HOST,
        pid: PID,
        window_id: WINDOW,
        from_x: COORD,
        from_y: COORD,
        to_x: COORD,
        to_y: COORD,
        button: { type: 'string', enum: ['left', 'right', 'middle'], default: 'left' },
        modifier: MODIFIERS,
        duration_ms: { type: 'integer', minimum: 0, maximum: 10_000 },
        steps: { type: 'integer', minimum: 1, maximum: 200 },
        delivery_mode: DELIVERY_MODE,
      },
      ['pid', 'window_id', 'from_x', 'from_y', 'to_x', 'to_y'],
    ),
    annotations: ACTS,
  },
  {
    name: 'computer_invoke_menu',
    title: 'Menu',
    description:
      'Chooses an item of the app’s menu by its path, such as ["Format", "Make Plain Text"]. ' +
      'Items that quit, log out or shut down are refused.',
    inputSchema: object(
      {
        host: HOST,
        pid: PID,
        window_id: WINDOW,
        path: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_MENU_DEPTH,
          items: { type: 'string', minLength: 1, maxLength: 200 },
        },
        delivery_mode: DELIVERY_MODE,
      },
      ['pid', 'window_id', 'path'],
    ),
    annotations: ACTS,
  },
  {
    name: 'computer_screen_snapshot',
    title: 'Capture full screen',
    description:
      'Full-screen vision fallback via the Remote Desktop engine: captures an on-demand JPEG ' +
      'screenshot of a display and lists connected displays. Use when an app has no accessibility ' +
      'tree, or for menu bars, system tray, and multi-display desktop UI. Prefer window-level ' +
      'computer_get_window_state first when normal windows are available.',
    inputSchema: object({
      host: HOST,
      display_index: DISPLAY_INDEX,
    }),
    annotations: READ_ONLY,
  },
  {
    name: 'computer_screen_act',
    title: 'Act on full screen',
    description:
      'Full-screen vision fallback via the Remote Desktop engine: sends normalized [0, 1] mouse, ' +
      'drag, scroll, keyboard, or Unicode text input to a display, or uses action="ask_user" to ' +
      'pause and ask the user to complete a human-only step (sign-in, 2FA, approval). Shares the ' +
      'single-controller lock with human Remote Desktop viewers and refuses quit/lock shortcuts.',
    inputSchema: object(
      {
        host: HOST,
        display_index: DISPLAY_INDEX,
        action: {
          type: 'string',
          enum: [...COMPUTER_SCREEN_ACTIONS],
          description:
            'Action kind: move, click, double_click, mouse_down, mouse_up, drag, scroll, key, ' +
            'type (Unicode text), or ask_user (pauses for a user step).',
        },
        x: UNIT_COORD,
        y: UNIT_COORD,
        to_x: { ...UNIT_COORD, description: 'Normalized target X for drag.' },
        to_y: { ...UNIT_COORD, description: 'Normalized target Y for drag.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], default: 'left' },
        delta_x: { type: 'number', description: 'Horizontal scroll delta for action="scroll".' },
        delta_y: { type: 'number', description: 'Vertical scroll delta for action="scroll".' },
        key: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          description:
            'Key name or DOM code (e.g. Enter, Escape, Tab, ArrowDown, a, F5) for action="key".',
        },
        modifiers: MODIFIERS,
        text: {
          type: 'string',
          maxLength: 4_096,
          description: 'Unicode text to inject directly for action="type".',
        },
        step: {
          type: 'string',
          enum: [...CONTROL_STEPS],
          description: 'User step kind for action="ask_user": sign_in, code, check, or other.',
        },
        reason: {
          type: 'string',
          minLength: 1,
          maxLength: 400,
          description: 'Short explanation shown to the user for action="ask_user".',
        },
        target: {
          type: 'string',
          maxLength: 160,
          description: 'Optional app or screen label shown for action="ask_user".',
        },
        include_screenshot: {
          type: 'boolean',
          default: false,
          description: 'Set true to capture and return a fresh JPEG screenshot right after acting.',
        },
      },
      ['action'],
    ),
    annotations: ACTS,
  },
]

/** 仅列出桌面运行中应用的只读工具。 */
export const COMPUTER_READ_TOOLS: readonly ComputerToolName[] = ['computer_list_apps']

/** 仅在 Auto 模式下自动放行的桌面只读查看工具（首次访问应用仍由 Kettu 授权卡把关，点击/键入仍需授权）。 */
export const COMPUTER_AUTO_MODE_TOOLS: readonly ComputerToolName[] = [
  'computer_list_windows',
  'computer_get_window_state',
  'computer_screen_snapshot',
]

/** A call that fits its schema, as the driver takes it, with what the checks around it read. */
export interface ComputerCall {
  tool: ComputerToolName
  /** The driver's tool. */
  driverTool: string
  /** The driver's arguments. */
  args: Record<string, unknown>
  /** The app the call reads or drives; null for the list of apps. */
  pid: number | null
  /** The window it reads or drives; null for the lists of apps and windows. */
  windowId: number | null
  /** Whether it acts on the app rather than reading it. */
  acts: boolean
  /** The element token it names, which must come from a read of this app's window. */
  elementToken?: string
  /** The keys it presses, for the refused shortcuts. */
  keys?: string[]
  /** The menu item it chooses, for the refused items. */
  menuPath?: string[]
}

/** An argument that does not fit its schema; its message goes back as the tool error. */
export class ComputerToolError extends Error {
  constructor(
    readonly code: ComputerToolErrorCode,
    message: string,
    readonly reason?: ComputerToolErrorReason,
  ) {
    super(message)
  }
}

function invalid(message: string): ComputerToolError {
  return new ComputerToolError('invalid', message)
}

type Args = Record<string, unknown>

type WindowComputerToolName = Exclude<ComputerToolName, ComputerScreenToolName>

const ALLOWED: Record<WindowComputerToolName, readonly string[]> = {
  computer_list_apps: [],
  computer_list_windows: ['pid', 'on_screen_only'],
  computer_get_window_state: [
    'pid',
    'window_id',
    'query',
    'since',
    'max_elements',
    'max_depth',
    'include_screenshot',
    'include_accessibility_tree',
  ],
  computer_click: [
    'pid',
    'window_id',
    'element_token',
    'x',
    'y',
    'button',
    'count',
    'delivery_mode',
  ],
  computer_type_text: ['pid', 'window_id', 'text', 'element_token', 'delivery_mode'],
  computer_press_key: ['pid', 'window_id', 'key', 'modifiers', 'delivery_mode'],
  computer_hotkey: ['pid', 'window_id', 'keys', 'delivery_mode'],
  computer_scroll: ['pid', 'window_id', 'x', 'y', 'direction', 'amount', 'by', 'delivery_mode'],
  computer_drag: [
    'pid',
    'window_id',
    'from_x',
    'from_y',
    'to_x',
    'to_y',
    'button',
    'modifier',
    'duration_ms',
    'steps',
    'delivery_mode',
  ],
  computer_invoke_menu: ['pid', 'window_id', 'path', 'delivery_mode'],
}

const DRIVER_TOOL: Record<WindowComputerToolName, string> = {
  computer_list_apps: 'list_apps',
  computer_list_windows: 'list_windows',
  computer_get_window_state: 'get_window_state',
  computer_click: 'click',
  computer_type_text: 'type_text',
  computer_press_key: 'press_key',
  computer_hotkey: 'hotkey',
  computer_scroll: 'scroll',
  computer_drag: 'drag',
  computer_invoke_menu: 'invoke_menu',
}

const TOKEN_PATTERN = /^s[0-9a-f]{8}:[0-9]+$/
const MODIFIER_NAMES = new Set(['cmd', 'ctrl', 'alt', 'shift'])

/** Reads one call's arguments, each checked as the schema says. */
class Reader {
  constructor(private readonly o: Args) {}

  has(key: string): boolean {
    return this.o[key] !== undefined && this.o[key] !== null
  }

  integer(key: string, min: number, max: number, required = false): number | undefined {
    const value = this.o[key]
    if (value === undefined || value === null) {
      if (required) throw invalid(`${key} is needed.`)
      return undefined
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      throw invalid(`${key} must be a whole number from ${min} to ${max}.`)
    }
    return value
  }

  number(key: string, required = false): number | undefined {
    const value = this.o[key]
    if (value === undefined || value === null) {
      if (required) throw invalid(`${key} is needed.`)
      return undefined
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100_000) {
      throw invalid(`${key} must be a pixel position in the window’s screenshot.`)
    }
    return value
  }

  text(key: string, max: number, required = false): string | undefined {
    const value = this.o[key]
    if (value === undefined || value === null) {
      if (required) throw invalid(`${key} is needed.`)
      return undefined
    }
    if (typeof value !== 'string' || value.length > max) {
      throw invalid(`${key} must be text of at most ${max} characters.`)
    }
    return value
  }

  flag(key: string): boolean | undefined {
    const value = this.o[key]
    if (value === undefined || value === null) return undefined
    if (typeof value !== 'boolean') throw invalid(`${key} must be true or false.`)
    return value
  }

  choice<T extends string>(key: string, values: readonly T[]): T | undefined {
    const value = this.o[key]
    if (value === undefined || value === null) return undefined
    if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
      throw invalid(`${key} must be one of ${values.join(', ')}.`)
    }
    return value as T
  }

  token(key: string): string | undefined {
    const value = this.o[key]
    if (value === undefined || value === null) return undefined
    if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) {
      throw invalid(`${key} must be an element token such as s0000002a:11.`)
    }
    return value
  }

  strings(key: string, min: number, max: number, maxChars: number, required = false): string[] {
    const value = this.o[key]
    if (value === undefined || value === null) {
      if (required) throw invalid(`${key} is needed.`)
      return []
    }
    if (
      !Array.isArray(value) ||
      value.length < min ||
      value.length > max ||
      !value.every((item) => typeof item === 'string' && item.length > 0 && item.length <= maxChars)
    ) {
      throw invalid(`${key} must list ${min} to ${max} names of at most ${maxChars} characters.`)
    }
    return value as string[]
  }

  modifiers(key: string): string[] | undefined {
    if (!this.has(key)) return undefined
    const list = this.strings(key, 0, 4, 10)
    if (!list.every((item) => MODIFIER_NAMES.has(item))) {
      throw invalid(`${key} may hold cmd, ctrl, alt and shift.`)
    }
    return list
  }
}

/** Sets `key` on `args` when the value is there. */
function put(args: Args, key: string, value: unknown): void {
  if (value !== undefined) args[key] = value
}

/**
 * Extracts and validates the optional cross-host `host` argument from a `computer_*` call,
 * returning the remaining arguments without `host` so `host` never reaches the local driver.
 */
export function extractComputerHost(input: unknown): {
  host: string | null
  rest: Record<string, unknown>
} {
  if (input === undefined || input === null) return { host: null, rest: {} }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('The arguments must be an object.')
  }
  const o = input as Args
  const rawHost = o.host
  if (rawHost === undefined || rawHost === null) {
    const rest = { ...o }
    delete rest.host
    return { host: null, rest }
  }
  if (typeof rawHost !== 'string') {
    throw invalid('host must be a computer id or display name.')
  }
  const trimmed = rawHost.trim()
  if (trimmed.length > 200) {
    throw invalid('host must be text of at most 200 characters.')
  }
  const rest = { ...o }
  delete rest.host
  return { host: trimmed.length > 0 ? trimmed : null, rest }
}

/**
 * Checks a call against its schema and builds the driver's call. Throws `ComputerToolError`
 * with `invalid` for arguments that do not fit, naming what to change.
 */
export function computerCall(name: string, input: unknown, platform: Platform): ComputerCall {
  if (!isComputerToolName(name)) throw invalid(`Unknown tool ${name}.`)
  if (isComputerScreenToolName(name)) {
    throw invalid(`${name} uses the Remote Desktop screen vision engine, not the window driver.`)
  }
  const { rest: o } = extractComputerHost(input)
  for (const key of Object.keys(o)) {
    if (!ALLOWED[name].includes(key)) throw invalid(`Unknown argument ${key}.`)
  }
  const read = new Reader(o)
  const driverTool = DRIVER_TOOL[name]
  if (name === 'computer_list_apps') {
    return { tool: name, driverTool, args: {}, pid: null, windowId: null, acts: false }
  }
  const pid = read.integer('pid', 1, MAX_PID, true)!
  if (name === 'computer_list_windows') {
    const args: Args = { pid }
    put(args, 'on_screen_only', read.flag('on_screen_only'))
    return { tool: name, driverTool, args, pid, windowId: null, acts: false }
  }
  const windowId = read.integer('window_id', 0, Number.MAX_SAFE_INTEGER, true)!
  const target = { kind: 'window', pid, window_id: windowId }
  switch (name) {
    case 'computer_get_window_state': {
      const args: Args = { pid, window_id: windowId }
      put(args, 'query', read.text('query', 200))
      put(args, 'since', read.text('since', 64))
      put(args, 'max_elements', read.integer('max_elements', 1, 2_000))
      put(args, 'max_depth', read.integer('max_depth', 1, 100))
      const screenshot = read.flag('include_screenshot')
      const tree = read.flag('include_accessibility_tree')
      if (screenshot === false && tree === false) {
        throw invalid('Ask for the screenshot, the accessibility tree or both.')
      }
      put(args, 'include_screenshot', screenshot)
      put(args, 'include_accessibility_tree', tree)
      return { tool: name, driverTool, args, pid, windowId, acts: false }
    }
    case 'computer_click': {
      const elementToken = read.token('element_token')
      const x = read.number('x')
      const y = read.number('y')
      if (elementToken === undefined && (x === undefined || y === undefined)) {
        throw invalid('Give an element_token, or both x and y.')
      }
      if (elementToken !== undefined && (x !== undefined || y !== undefined)) {
        throw invalid('Give an element_token or x and y, not both.')
      }
      const args: Args = {
        target,
        delivery_mode: read.choice('delivery_mode', DELIVERY_MODES) ?? 'background',
      }
      put(args, 'element_token', elementToken)
      put(args, 'x', x)
      put(args, 'y', y)
      put(args, 'button', read.choice('button', ['left', 'right', 'middle']))
      put(args, 'count', read.integer('count', 1, 3))
      return {
        tool: name,
        driverTool,
        args,
        pid,
        windowId,
        acts: true,
        ...(elementToken ? { elementToken } : {}),
      }
    }
    case 'computer_type_text': {
      const elementToken = read.token('element_token')
      if (elementToken !== undefined && platform !== 'darwin') {
        throw invalid('element_token works only on macOS; click the field first, then type.')
      }
      const args: Args = {
        target,
        text: read.text('text', MAX_TEXT_CHARS, true)!,
        delivery_mode: read.choice('delivery_mode', DELIVERY_MODES) ?? 'background',
      }
      put(args, 'element_token', elementToken)
      return {
        tool: name,
        driverTool,
        args,
        pid,
        windowId,
        acts: true,
        ...(elementToken ? { elementToken } : {}),
      }
    }
    case 'computer_press_key': {
      const key = read.text('key', 30, true)!
      if (key.trim() === '') throw invalid('key must not be empty.')
      const modifiers = read.modifiers('modifiers')
      const args: Args = {
        target,
        key,
        delivery_mode: read.choice('delivery_mode', DELIVERY_MODES) ?? 'background',
      }
      put(args, 'modifiers', modifiers)
      return {
        tool: name,
        driverTool,
        args,
        pid,
        windowId,
        acts: true,
        keys: [...(modifiers ?? []), key],
      }
    }
    case 'computer_hotkey': {
      const keys = read.strings('keys', 2, MAX_KEYS, 30, true)
      const deliveryMode = read.choice('delivery_mode', DELIVERY_MODES) ?? 'background'
      return {
        tool: name,
        driverTool,
        args: { target, keys, delivery_mode: deliveryMode },
        pid,
        windowId,
        acts: true,
        keys,
      }
    }
    case 'computer_scroll': {
      const args: Args = {
        target,
        x: read.number('x', true),
        y: read.number('y', true),
        direction: read.choice('direction', ['up', 'down', 'left', 'right']),
        delivery_mode: read.choice('delivery_mode', DELIVERY_MODES) ?? 'background',
      }
      if (args.direction === undefined) throw invalid('direction is needed.')
      put(args, 'amount', read.integer('amount', 1, 50))
      put(args, 'by', read.choice('by', ['line', 'page']))
      return { tool: name, driverTool, args, pid, windowId, acts: true }
    }
    case 'computer_drag': {
      const args: Args = {
        target,
        from_x: read.number('from_x', true),
        from_y: read.number('from_y', true),
        to_x: read.number('to_x', true),
        to_y: read.number('to_y', true),
        delivery_mode: read.choice('delivery_mode', DELIVERY_MODES) ?? 'background',
      }
      put(args, 'button', read.choice('button', ['left', 'right', 'middle']))
      put(args, 'modifier', read.modifiers('modifier'))
      put(args, 'duration_ms', read.integer('duration_ms', 0, 10_000))
      put(args, 'steps', read.integer('steps', 1, 200))
      return { tool: name, driverTool, args, pid, windowId, acts: true }
    }
    case 'computer_invoke_menu': {
      const path = read.strings('path', 1, MAX_MENU_DEPTH, 200, true)
      const deliveryMode = read.choice('delivery_mode', DELIVERY_MODES) ?? 'background'
      return {
        tool: name,
        driverTool,
        args: { pid, window_id: windowId, path, delivery_mode: deliveryMode },
        pid,
        windowId,
        acts: true,
        menuPath: path,
      }
    }
  }
}

/** The snapshot an element token belongs to: what comes before its colon. */
export function tokenSnapshot(token: string): string {
  return token.slice(0, token.indexOf(':'))
}
