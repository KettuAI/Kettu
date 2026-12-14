// Full-screen vision fallback call validation & input translation for `computer_screen_snapshot`
// and `computer_screen_act`, shared cleanly between `agent-host` and `main`'s
// `RemoteDesktopHostService` (`caller.kind = 'agent'`).

import type { ComputerAct, ComputerScreenToolName } from './computer-use'
import { isControlStep, type ControlStep } from './control'
import type { Platform } from './platform'
import {
  REMOTE_DESKTOP_MAX_DISPLAY_INDEX,
  REMOTE_DESKTOP_MAX_TEXT_BYTES,
  REMOTE_DESKTOP_MOUSE_BUTTONS,
  sanitizeRemoteDesktopInputEvent,
  type RemoteDesktopInputEvent,
  type RemoteDesktopModifier,
  type RemoteDesktopMouseButton,
} from './remote-desktop'

export const COMPUTER_SCREEN_ACTIONS = [
  'move',
  'click',
  'double_click',
  'mouse_down',
  'mouse_up',
  'drag',
  'scroll',
  'key',
  'type',
  'ask_user',
] as const

export type ComputerScreenAction = (typeof COMPUTER_SCREEN_ACTIONS)[number]

export type ComputerScreenCall =
  | {
      tool: 'computer_screen_snapshot'
      displayIndex?: number
    }
  | {
      tool: 'computer_screen_act'
      action: 'ask_user'
      displayIndex?: number
      step: ControlStep
      reason: string
      target: string | null
    }
  | {
      tool: 'computer_screen_act'
      action: Exclude<ComputerScreenAction, 'ask_user'>
      displayIndex?: number
      events: RemoteDesktopInputEvent[]
      actKind: ComputerAct['kind']
      actPoint: { x: number; y: number } | null
      includeScreenshot: boolean
    }

export class ComputerScreenCallError extends Error {
  constructor(
    readonly code: 'invalid' | 'blocked',
    message: string,
  ) {
    super(message)
  }
}

const SNAPSHOT_ALLOWED = new Set(['display_index'])
const ACT_ALLOWED = new Set([
  'display_index',
  'action',
  'x',
  'y',
  'to_x',
  'to_y',
  'button',
  'delta_x',
  'delta_y',
  'key',
  'modifiers',
  'text',
  'step',
  'reason',
  'target',
  'include_screenshot',
])

const MODIFIER_MAP: Record<string, RemoteDesktopModifier> = {
  cmd: 'meta',
  command: 'meta',
  meta: 'meta',
  super: 'meta',
  win: 'meta',
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  option: 'alt',
  opt: 'alt',
  shift: 'shift',
}

const FRIENDLY_KEY_TO_CODE: Record<string, string> = {
  return: 'Enter',
  enter: 'Enter',
  tab: 'Tab',
  space: 'Space',
  ' ': 'Space',
  esc: 'Escape',
  escape: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  forwarddelete: 'Delete',
  up: 'ArrowUp',
  arrowup: 'ArrowUp',
  down: 'ArrowDown',
  arrowdown: 'ArrowDown',
  left: 'ArrowLeft',
  arrowleft: 'ArrowLeft',
  right: 'ArrowRight',
  arrowright: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  insert: 'Insert',
  '-': 'Minus',
  minus: 'Minus',
  '=': 'Equal',
  equal: 'Equal',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '\\': 'Backslash',
  ';': 'Semicolon',
  "'": 'Quote',
  '`': 'Backquote',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
}

const DIRECT_CODE_RE = /^[A-Za-z][A-Za-z0-9]{0,31}$/

/** Maps a friendly key name or DOM `KeyboardEvent.code` into a canonical DOM code. */
export function normalizeScreenKeyCode(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 32) return null
  const lower = trimmed.toLowerCase()
  const mapped = FRIENDLY_KEY_TO_CODE[lower]
  if (mapped) return mapped
  if (/^[a-z]$/.test(lower)) return `Key${lower.toUpperCase()}`
  if (/^[0-9]$/.test(lower)) return `Digit${lower}`
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) return lower.toUpperCase()
  if (DIRECT_CODE_RE.test(trimmed)) return trimmed
  return null
}

/** Converts a DOM code to the canonical lowercase key token used by the refused-shortcut policy. */
function canonicalPolicyKey(code: string): string {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase()
  if (/^Digit[0-9]$/.test(code)) return code.slice(5)
  const lower = code.toLowerCase()
  if (lower === 'backspace' || lower === 'delete') return 'delete'
  return lower
}

const REFUSED_ON_MAC = new Set([
  'meta+q',
  'meta+shift+q',
  'meta+alt+shift+q',
  'meta+ctrl+q',
  'meta+alt+escape',
  'meta+shift+delete',
  'meta+alt+shift+delete',
])

const REFUSED_ELSEWHERE = new Set([
  'alt+f4',
  'ctrl+q',
  'meta+l',
  'ctrl+alt+delete',
  'ctrl+shift+escape',
])

const MODIFIER_ORDER: readonly RemoteDesktopModifier[] = ['meta', 'ctrl', 'alt', 'shift']

/** Whether a Remote Desktop key press quits apps, logs out, locks, force-quits, or empties trash. */
export function isRefusedScreenShortcut(
  code: string,
  modifiers: readonly RemoteDesktopModifier[],
  platform: Platform,
): boolean {
  const mods = new Set(modifiers)
  const canonical = [...MODIFIER_ORDER.filter((m) => mods.has(m)), canonicalPolicyKey(code)].join(
    '+',
  )
  return (platform === 'darwin' ? REFUSED_ON_MAC : REFUSED_ELSEWHERE).has(canonical)
}

function invalid(message: string): ComputerScreenCallError {
  return new ComputerScreenCallError('invalid', message)
}

function blocked(message: string): ComputerScreenCallError {
  return new ComputerScreenCallError('blocked', message)
}

function readUnit(o: Record<string, unknown>, key: string, required = true): number | undefined {
  const value = o[key]
  if (value === undefined || value === null) {
    if (required) throw invalid(`${key} is needed (normalized 0 to 1).`)
    return undefined
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw invalid(`${key} must be a normalized coordinate from 0 to 1.`)
  }
  return value
}

function readDisplayIndex(o: Record<string, unknown>): number | undefined {
  const value = o.display_index
  if (value === undefined || value === null) return undefined
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > REMOTE_DESKTOP_MAX_DISPLAY_INDEX
  ) {
    throw invalid(
      `display_index must be a whole number from 0 to ${REMOTE_DESKTOP_MAX_DISPLAY_INDEX}.`,
    )
  }
  return value
}

function readButton(o: Record<string, unknown>): RemoteDesktopMouseButton {
  const value = o.button
  if (value === undefined || value === null) return 'left'
  if (
    typeof value !== 'string' ||
    !(REMOTE_DESKTOP_MOUSE_BUTTONS as readonly string[]).includes(value)
  ) {
    throw invalid('button must be left, right, or middle.')
  }
  return value as RemoteDesktopMouseButton
}

function readModifiers(o: Record<string, unknown>): RemoteDesktopModifier[] {
  const value = o.modifiers
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 4) {
    throw invalid('modifiers must be a list of at most 4 modifier names.')
  }
  const seen = new Set<RemoteDesktopModifier>()
  const out: RemoteDesktopModifier[] = []
  for (const item of value) {
    if (typeof item !== 'string') throw invalid('Each modifier must be a string.')
    const mapped = MODIFIER_MAP[item.trim().toLowerCase()]
    if (!mapped) throw invalid(`Unknown modifier "${item}". Use cmd, ctrl, alt, or shift.`)
    if (!seen.has(mapped)) {
      seen.add(mapped)
      out.push(mapped)
    }
  }
  return out
}

const textEncoder = new TextEncoder()

/**
 * Validates a `computer_screen_snapshot` or `computer_screen_act` tool call (with `host` already
 * stripped) and translates it into sanitized Remote Desktop input events.
 */
export function parseComputerScreenCall(
  tool: ComputerScreenToolName,
  input: Record<string, unknown>,
  platform: Platform,
): ComputerScreenCall {
  const allowed = tool === 'computer_screen_snapshot' ? SNAPSHOT_ALLOWED : ACT_ALLOWED
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw invalid(`Unknown argument ${key}.`)
  }
  const displayIndex = readDisplayIndex(input)
  if (tool === 'computer_screen_snapshot') {
    return { tool, ...(displayIndex !== undefined ? { displayIndex } : {}) }
  }

  const rawAction = input.action
  if (
    typeof rawAction !== 'string' ||
    !(COMPUTER_SCREEN_ACTIONS as readonly string[]).includes(rawAction)
  ) {
    throw invalid(`action must be one of: ${COMPUTER_SCREEN_ACTIONS.join(', ')}.`)
  }
  const action = rawAction as ComputerScreenAction

  if (action === 'ask_user') {
    const rawStep = input.step ?? 'other'
    if (!isControlStep(rawStep)) {
      throw invalid('step must be sign_in, code, check, or other.')
    }
    const rawReason = input.reason
    if (typeof rawReason !== 'string' || rawReason.trim().length === 0 || rawReason.length > 400) {
      throw invalid('reason is needed for ask_user (1 to 400 characters).')
    }
    const rawTarget = input.target
    if (
      rawTarget !== undefined &&
      rawTarget !== null &&
      (typeof rawTarget !== 'string' || rawTarget.length > 160)
    ) {
      throw invalid('target must be a short string of at most 160 characters.')
    }
    return {
      tool,
      action: 'ask_user',
      ...(displayIndex !== undefined ? { displayIndex } : {}),
      step: rawStep,
      reason: rawReason.trim(),
      target: typeof rawTarget === 'string' && rawTarget.trim() ? rawTarget.trim() : null,
    }
  }

  const includeScreenshot = input.include_screenshot === true
  if (input.include_screenshot !== undefined && typeof input.include_screenshot !== 'boolean') {
    throw invalid('include_screenshot must be true or false.')
  }

  const events: RemoteDesktopInputEvent[] = []
  let actKind: ComputerAct['kind'] = 'click'
  let actPoint: { x: number; y: number } | null = null

  const pushSanitized = (event: RemoteDesktopInputEvent): void => {
    const clean = sanitizeRemoteDesktopInputEvent(event)
    if (!clean) throw invalid('Input event parameters are out of range.')
    events.push(clean)
  }

  switch (action) {
    case 'move': {
      const x = readUnit(input, 'x', true)!
      const y = readUnit(input, 'y', true)!
      pushSanitized({ kind: 'mouseMove', x, y })
      actKind = 'click'
      actPoint = { x, y }
      break
    }
    case 'click':
    case 'double_click':
    case 'mouse_down':
    case 'mouse_up': {
      const x = readUnit(input, 'x', true)!
      const y = readUnit(input, 'y', true)!
      const button = readButton(input)
      const modifiers = readModifiers(input)
      const mouseAction =
        action === 'click'
          ? 'click'
          : action === 'double_click'
            ? 'doubleClick'
            : action === 'mouse_down'
              ? 'down'
              : 'up'
      pushSanitized({
        kind: 'mouseButton',
        button,
        action: mouseAction,
        x,
        y,
        ...(modifiers.length > 0 ? { modifiers } : {}),
      })
      actKind = 'click'
      actPoint = { x, y }
      break
    }
    case 'drag': {
      const x = readUnit(input, 'x', true)!
      const y = readUnit(input, 'y', true)!
      const toX = readUnit(input, 'to_x', true)!
      const toY = readUnit(input, 'to_y', true)!
      const button = readButton(input)
      const modifiers = readModifiers(input)
      pushSanitized({
        kind: 'mouseButton',
        button,
        action: 'down',
        x,
        y,
        ...(modifiers.length > 0 ? { modifiers } : {}),
      })
      pushSanitized({ kind: 'mouseMove', x: toX, y: toY })
      pushSanitized({
        kind: 'mouseButton',
        button,
        action: 'up',
        x: toX,
        y: toY,
        ...(modifiers.length > 0 ? { modifiers } : {}),
      })
      actKind = 'drag'
      actPoint = { x: toX, y: toY }
      break
    }
    case 'scroll': {
      const x = readUnit(input, 'x', false)
      const y = readUnit(input, 'y', false)
      if ((x === undefined) !== (y === undefined)) {
        throw invalid('Give both x and y, or neither, for scroll.')
      }
      const deltaX = input.delta_x === undefined ? 0 : input.delta_x
      const deltaY = input.delta_y === undefined ? 0 : input.delta_y
      if (
        typeof deltaX !== 'number' ||
        !Number.isFinite(deltaX) ||
        Math.abs(deltaX) > 10_000 ||
        typeof deltaY !== 'number' ||
        !Number.isFinite(deltaY) ||
        Math.abs(deltaY) > 10_000
      ) {
        throw invalid('delta_x and delta_y must be finite numbers between -10000 and 10000.')
      }
      if (deltaX === 0 && deltaY === 0) {
        throw invalid('delta_x or delta_y must be non-zero for scroll.')
      }
      pushSanitized({
        kind: 'wheel',
        deltaX,
        deltaY,
        ...(x !== undefined && y !== undefined ? { x, y } : {}),
      })
      actKind = 'scroll'
      actPoint = x !== undefined && y !== undefined ? { x, y } : null
      break
    }
    case 'key': {
      const rawKey = input.key
      if (typeof rawKey !== 'string' || rawKey.trim().length === 0) {
        throw invalid('key is needed for action "key".')
      }
      const code = normalizeScreenKeyCode(rawKey)
      if (!code) {
        throw invalid(`Unsupported key "${rawKey}".`)
      }
      const modifiers = readModifiers(input)
      if (isRefusedScreenShortcut(code, modifiers, platform)) {
        throw blocked(
          'That shortcut quits an app, logs out, locks or empties the trash, which computer use ' +
            'never presses.',
        )
      }
      pushSanitized({
        kind: 'key',
        code,
        action: 'press',
        ...(modifiers.length > 0 ? { modifiers } : {}),
      })
      actKind = 'key'
      actPoint = null
      break
    }
    case 'type': {
      const text = input.text
      if (typeof text !== 'string' || text.length === 0) {
        throw invalid('text is needed for action "type".')
      }
      if (textEncoder.encode(text).byteLength > REMOTE_DESKTOP_MAX_TEXT_BYTES) {
        throw invalid(`text must be at most ${REMOTE_DESKTOP_MAX_TEXT_BYTES} UTF-8 bytes.`)
      }
      pushSanitized({ kind: 'text', text })
      actKind = 'type'
      actPoint = null
      break
    }
  }

  return {
    tool,
    action,
    ...(displayIndex !== undefined ? { displayIndex } : {}),
    events,
    actKind,
    actPoint,
    includeScreenshot,
  }
}
