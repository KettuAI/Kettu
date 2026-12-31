// 可覆写应用快捷键注册表：跨进程（主进程菜单/转发、设置校验、渲染进程分发与 UI 提示）的唯一真理源。

import type { RunningSend } from './settings'

/** 快捷键在设置页与快捷键清单中的分组名称。 */
export type ShortcutGroupName = 'general' | 'sessions' | 'composer' | 'terminal' | 'git'

/** 开放给用户自定义的核心快捷键标识。 */
export const CUSTOMIZABLE_SHORTCUT_IDS = [
  'newSession',
  'newSessionNoProject',
  'searchSessions',
  'openProject',
  'settings',
  'toggleSidebar',
  'toggleSidePanel',
  'toggleAlwaysOnTop',
  'showShortcuts',
  'previousSession',
  'nextSession',
  'markAllRead',
  'jumpToMessage',
  'toggleSwarm',
  'focusComposer',
  'sideChat',
  'newSideChat',
  'toggleTerminal',
  'gitCommit',
  'gitCommitAndPush',
  'gitNextChange',
  'gitPreviousChange',
] as const

export type CustomizableShortcutId = (typeof CUSTOMIZABLE_SHORTCUT_IDS)[number]

/** 用户持久化的快捷键覆写表：仅存储偏离默认值的绑定。 */
export type CustomShortcutOverrides = Partial<Record<CustomizableShortcutId, string>>

/** Restricts a customizable shortcut to a specific focused region instead of global dispatch. */
export type ShortcutFocusScope = 'git-pane' | 'diff'

/** 单项可自定义快捷键的注册元信息。 */
export interface CustomizableShortcutDef {
  id: CustomizableShortcutId
  group: ShortcutGroupName
  /** 规范格式的默认按键串，例如 `Mod+K`、`Mod+Shift+[`、`Alt+S`、`Ctrl+\``。 */
  defaultKeys: string
  /** 是否仅在桌面端有效（Web 客户端不展示、不参与冲突检测）。 */
  desktopOnly?: boolean
  /** 是否在 macOS 原生应用菜单中存在对应菜单项（true 时默认注册原生加速器）。 */
  macMenu?: boolean
  /** Focus region that owns this shortcut; never registered globally on macOS menus. */
  focusScope?: ShortcutFocusScope
}

/** 全部可自定义快捷键定义，按设置页展示顺序排列。 */
export const CUSTOMIZABLE_SHORTCUTS: readonly CustomizableShortcutDef[] = [
  { id: 'newSession', group: 'general', defaultKeys: 'Mod+N', macMenu: true },
  { id: 'newSessionNoProject', group: 'general', defaultKeys: 'Mod+Shift+N', macMenu: true },
  { id: 'searchSessions', group: 'general', defaultKeys: 'Mod+K' },
  { id: 'openProject', group: 'general', defaultKeys: 'Mod+O', desktopOnly: true, macMenu: true },
  { id: 'settings', group: 'general', defaultKeys: 'Mod+,', macMenu: true },
  { id: 'toggleSidebar', group: 'general', defaultKeys: 'Mod+B', macMenu: true },
  { id: 'toggleSidePanel', group: 'general', defaultKeys: 'Mod+Shift+B', macMenu: true },
  {
    id: 'toggleAlwaysOnTop',
    group: 'general',
    defaultKeys: 'Mod+Shift+P',
    desktopOnly: true,
    macMenu: true,
  },
  { id: 'showShortcuts', group: 'general', defaultKeys: 'Mod+/' },
  { id: 'previousSession', group: 'sessions', defaultKeys: 'Mod+Shift+[' },
  { id: 'nextSession', group: 'sessions', defaultKeys: 'Mod+Shift+]' },
  { id: 'markAllRead', group: 'sessions', defaultKeys: 'Mod+Shift+M' },
  { id: 'jumpToMessage', group: 'sessions', defaultKeys: 'Mod+Shift+J' },
  { id: 'toggleSwarm', group: 'sessions', defaultKeys: 'Alt+S' },
  { id: 'focusComposer', group: 'composer', defaultKeys: 'Mod+L' },
  { id: 'sideChat', group: 'composer', defaultKeys: 'Mod+J' },
  { id: 'newSideChat', group: 'composer', defaultKeys: 'Alt+J' },
  { id: 'toggleTerminal', group: 'terminal', defaultKeys: 'Ctrl+`' },
  { id: 'gitCommit', group: 'git', defaultKeys: 'Mod+Enter', focusScope: 'git-pane' },
  {
    id: 'gitCommitAndPush',
    group: 'git',
    defaultKeys: 'Mod+Shift+Enter',
    focusScope: 'git-pane',
  },
  { id: 'gitNextChange', group: 'git', defaultKeys: 'F7', focusScope: 'diff' },
  { id: 'gitPreviousChange', group: 'git', defaultKeys: 'Shift+F7', focusScope: 'diff' },
] as const

const CUSTOMIZABLE_SET: ReadonlySet<string> = new Set(CUSTOMIZABLE_SHORTCUT_IDS)

/** 按 ID 索引的可自定义快捷键元信息表。 */
export const CUSTOMIZABLE_SHORTCUT_MAP: Readonly<
  Record<CustomizableShortcutId, CustomizableShortcutDef>
> = Object.fromEntries(CUSTOMIZABLE_SHORTCUTS.map((def) => [def.id, def])) as Record<
  CustomizableShortcutId,
  CustomizableShortcutDef
>

export function isCustomizableShortcutId(value: unknown): value is CustomizableShortcutId {
  return typeof value === 'string' && CUSTOMIZABLE_SET.has(value)
}

/** 快捷键覆写字符串长度上限，防止恶意长串进入配置文件。 */
export const MAX_SHORTCUT_LENGTH = 64

/** 解析后的结构化快捷键表示。 */
export interface ParsedShortcut {
  mod: boolean
  ctrl: boolean
  alt: boolean
  shift: boolean
  /** 规范主键名（如 `K`、`1`、`F2`、`[`、`,`、`` ` ``、`Left`、`Space`）。 */
  key: string
}

/** 跨平台键盘事件最小接口（不依赖 DOM 类型以便共享层独立编译）。 */
export interface ShortcutKeyEventLike {
  key: string
  code?: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  isComposing?: boolean
  keyCode?: number
}

const CODE_TO_KEY: Readonly<Record<string, string>> = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  Space: 'Space',
  Tab: 'Tab',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
}

const KEY_TO_CODE: Readonly<Record<string, string>> = {
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  ';': 'Semicolon',
  "'": 'Quote',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '\\': 'Backslash',
  '`': 'Backquote',
  '-': 'Minus',
  '=': 'Equal',
  Space: 'Space',
  Tab: 'Tab',
  Enter: 'Enter',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Up: 'ArrowUp',
  Down: 'ArrowDown',
  Left: 'ArrowLeft',
  Right: 'ArrowRight',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
}

// Shift 组合下物理标点可能映射为对应上档字符，供无 `code` 事件回退匹配。
const SHIFTED_SYMBOL_TO_BASE: Readonly<Record<string, string>> = {
  '<': ',',
  '>': '.',
  '?': '/',
  ':': ';',
  '"': "'",
  '{': '[',
  '}': ']',
  '|': '\\',
  '~': '`',
  _: '-',
  '+': '=',
}

const KEY_ALIASES: Readonly<Record<string, string>> = {
  space: 'Space',
  ' ': 'Space',
  tab: 'Tab',
  enter: 'Enter',
  return: 'Enter',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  up: 'Up',
  arrowup: 'Up',
  '↑': 'Up',
  down: 'Down',
  arrowdown: 'Down',
  '↓': 'Down',
  left: 'Left',
  arrowleft: 'Left',
  '←': 'Left',
  right: 'Right',
  arrowright: 'Right',
  '→': 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
}

const FUNCTION_KEY_RE = /^F(?:[1-9]|1[0-2])$/
const LETTER_KEY_RE = /^[A-Z]$/
const DIGIT_KEY_RE = /^[0-9]$/
const LETTER_CODE_RE = /^Key([A-Z])$/
const DIGIT_CODE_RE = /^Digit([0-9])$/
const NUMPAD_DIGIT_CODE_RE = /^Numpad([0-9])$/

// Physical Numpad1-Numpad9 keys emit navigation keys when NumLock is off on Windows/Linux.
const NUMPAD_NAV_CODE_TO_KEY: Readonly<Record<string, string>> = {
  Numpad1: 'End',
  Numpad2: 'Down',
  Numpad3: 'PageDown',
  Numpad4: 'Left',
  Numpad6: 'Right',
  Numpad7: 'Home',
  Numpad8: 'Up',
  Numpad9: 'PageUp',
}

/** 在输入框/编辑器中容易劫持光标或编辑行为的主键集合。 */
const TEXT_EDITING_KEYS: ReadonlySet<string> = new Set([
  'Space',
  'Tab',
  'Enter',
  'Backspace',
  'Delete',
  'Up',
  'Down',
  'Left',
  'Right',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

/** 纯修饰键 `event.code` 或 `event.key`，录制时仅表示正在按下修饰键。 */
const MODIFIER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'OS',
  'CapsLock',
  'Fn',
  'FnLock',
  'AltGraph',
])

function canonicalKeyToken(raw: string): string | null {
  if (!raw) return null
  if (raw.length === 1) {
    const upper = raw.toUpperCase()
    if (LETTER_KEY_RE.test(upper) || DIGIT_KEY_RE.test(upper)) return upper
    if (raw in KEY_TO_CODE) return raw
    return null
  }
  const upper = raw.toUpperCase()
  if (FUNCTION_KEY_RE.test(upper)) return upper
  const alias = KEY_ALIASES[raw.toLowerCase()]
  if (alias) return alias
  return null
}

/** 将结构化快捷键序列化为唯一规范字符串（顺序固定：`Mod+Ctrl+Alt+Shift+<Key>`）。 */
export function serializeShortcut(parsed: ParsedShortcut): string {
  const parts: string[] = []
  if (parsed.mod) parts.push('Mod')
  if (parsed.ctrl) parts.push('Ctrl')
  if (parsed.alt) parts.push('Alt')
  if (parsed.shift) parts.push('Shift')
  parts.push(parsed.key)
  return parts.join('+')
}

/** 解析快捷键字符串；非法格式、重复修饰键或不支持主键返回 null。 */
export function parseShortcut(raw: string): ParsedShortcut | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_SHORTCUT_LENGTH) return null
  const parts = trimmed.split(/\+(?=.)/)
  if (parts.length === 0) return null
  const keyToken = parts.pop()!
  const key = canonicalKeyToken(keyToken)
  if (!key) return null

  let mod = false
  let ctrl = false
  let alt = false
  let shift = false

  for (const part of parts) {
    const lower = part.trim().toLowerCase()
    if (lower === 'mod' || lower === 'cmd' || lower === 'command' || lower === 'cmdorctrl') {
      if (mod) return null
      mod = true
    } else if (lower === 'ctrl' || lower === 'control') {
      if (ctrl) return null
      ctrl = true
    } else if (lower === 'alt' || lower === 'option' || lower === 'opt') {
      if (alt) return null
      alt = true
    } else if (lower === 'shift') {
      if (shift) return null
      shift = true
    } else {
      return null
    }
  }

  return { mod, ctrl, alt, shift, key }
}

/** 将任意合法快捷键字符串规范化为标准格式，非法返回 null。 */
export function normalizeShortcut(raw: string): string | null {
  const parsed = parseShortcut(raw)
  return parsed ? serializeShortcut(parsed) : null
}

/** 跨平台严禁覆盖的系统核心快捷键（剪贴板/撤销/全选/退出）。 */
const UNIVERSAL_RESERVED_SHORTCUTS: ReadonlySet<string> = new Set([
  'Mod+C',
  'Mod+V',
  'Mod+X',
  'Mod+A',
  'Mod+Z',
  'Mod+Shift+Z',
  'Mod+Q',
  'Alt+F4',
])

/** macOS 系统级隐藏/最小化窗口快捷键，防止覆盖导致系统行为异常。 */
const MAC_RESERVED_SHORTCUTS: ReadonlySet<string> = new Set(['Mod+H', 'Mod+M', 'Mod+Alt+H'])

export type ShortcutValidationReason = 'invalid' | 'missing-modifier' | 'reserved-system'

export type ShortcutValidationResult =
  | { ok: true; normalized: string; parsed: ParsedShortcut }
  | { ok: false; reason: ShortcutValidationReason }

/**
 * 校验候选快捷键是否允许作为自定义绑定：
 * - 必须是合法规范键位；
 * - 必须包含至少一个非 Shift 修饰键（Mod / Ctrl / Alt），或为主功能键 F1–F12；
 * - 不能覆盖系统保留编辑/退出键。
 */
export function validateCustomShortcut(raw: unknown, platform?: string): ShortcutValidationResult {
  if (typeof raw !== 'string') return { ok: false, reason: 'invalid' }
  const parsed = parseShortcut(raw)
  if (!parsed) return { ok: false, reason: 'invalid' }
  const hasNonShiftModifier = parsed.mod || parsed.ctrl || parsed.alt
  const isFunctionKey = FUNCTION_KEY_RE.test(parsed.key)
  if (!hasNonShiftModifier && !isFunctionKey) {
    return { ok: false, reason: 'missing-modifier' }
  }
  const normalized = serializeShortcut(parsed)
  if (UNIVERSAL_RESERVED_SHORTCUTS.has(normalized)) {
    return { ok: false, reason: 'reserved-system' }
  }
  if (platform === 'darwin' && MAC_RESERVED_SHORTCUTS.has(normalized)) {
    return { ok: false, reason: 'reserved-system' }
  }
  return { ok: true, normalized, parsed }
}

/** 判断值是否为可写入配置文件的合法自定义快捷键串（平台无关校验）。 */
export function isValidCustomShortcut(value: unknown): value is string {
  return validateCustomShortcut(value).ok
}

/**
 * Validates a global shortcut candidate (such as `shortcuts.toggleWindow`):
 * - Must be a valid canonical shortcut;
 * - Must include at least one non-Shift modifier (Mod, Ctrl, or Alt) even for function keys;
 * - Must not overwrite reserved system shortcuts.
 */
export function validateGlobalShortcut(raw: unknown, platform?: string): ShortcutValidationResult {
  if (typeof raw !== 'string') return { ok: false, reason: 'invalid' }
  const parsed = parseShortcut(raw)
  if (!parsed) return { ok: false, reason: 'invalid' }
  const hasNonShiftModifier = parsed.mod || parsed.ctrl || parsed.alt
  if (!hasNonShiftModifier) {
    return { ok: false, reason: 'missing-modifier' }
  }
  const normalized = serializeShortcut(parsed)
  if (UNIVERSAL_RESERVED_SHORTCUTS.has(normalized)) {
    return { ok: false, reason: 'reserved-system' }
  }
  if (platform === 'darwin' && MAC_RESERVED_SHORTCUTS.has(normalized)) {
    return { ok: false, reason: 'reserved-system' }
  }
  return { ok: true, normalized, parsed }
}

/** Built-in modes for stopping a running session via keyboard shortcut. */
export const STOP_SESSION_PRESETS = ['esc', 'double-esc', 'off'] as const
export type StopSessionPreset = (typeof STOP_SESSION_PRESETS)[number]

/**
 * Keyboard trigger for stopping a running session:
 * - `'esc'`: single press of Esc (default)
 * - `'double-esc'`: press Esc twice quickly
 * - `'off'`: disabled (stop via button only)
 * - canonical custom shortcut string (e.g. `'Mod+.'`, `'Ctrl+Shift+X'`, `'F8'`)
 */
export type StopSessionShortcut = StopSessionPreset | (string & {})

export type StopSessionMode = StopSessionPreset | 'custom'

export const DEFAULT_STOP_SESSION_SHORTCUT: StopSessionShortcut = 'esc'

/** Maximum interval between two Esc presses in `'double-esc'` mode. */
export const DOUBLE_ESC_WINDOW_MS = 800

export function isStopSessionPreset(value: unknown): value is StopSessionPreset {
  return value === 'esc' || value === 'double-esc' || value === 'off'
}

export type StopSessionValidationResult =
  { ok: true; normalized: StopSessionShortcut } | { ok: false; reason: ShortcutValidationReason }

/** Validates a candidate `shortcuts.stopSession` value (`'esc'`, `'double-esc'`, `'off'`, or a custom shortcut). */
export function validateStopSessionShortcut(
  raw: unknown,
  platform?: string,
): StopSessionValidationResult {
  if (isStopSessionPreset(raw)) return { ok: true, normalized: raw }
  const checked = validateCustomShortcut(raw, platform)
  return checked.ok ? { ok: true, normalized: checked.normalized } : checked
}

/** Whether a value is a valid persisted `shortcuts.stopSession` setting. */
export function isValidStopSessionShortcut(value: unknown): value is StopSessionShortcut {
  return validateStopSessionShortcut(value).ok
}

/** Normalizes a persisted `shortcuts.stopSession` value; invalid values fall back to `'esc'`. */
export function sanitizeStopSessionShortcut(raw: unknown): StopSessionShortcut {
  const checked = validateStopSessionShortcut(raw)
  return checked.ok ? checked.normalized : DEFAULT_STOP_SESSION_SHORTCUT
}

/** Classifies a `shortcuts.stopSession` value into its UI mode. */
export function stopSessionMode(value: StopSessionShortcut | undefined): StopSessionMode {
  const normalized = sanitizeStopSessionShortcut(value)
  return isStopSessionPreset(normalized) ? normalized : 'custom'
}

/** Returns the normalized custom binding when `stopSession` is rebound, or null for preset modes. */
export function customStopSessionBinding(value: StopSessionShortcut | undefined): string | null {
  const normalized = sanitizeStopSessionShortcut(value)
  return isStopSessionPreset(normalized) ? null : normalized
}

/** Whether a keyboard event is a plain unmodified Escape press. */
export function isPlainEscapeEvent(event: ShortcutKeyEventLike): boolean {
  return (
    (event.code === 'Escape' || event.key === 'Escape') &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey
  )
}

export type StopSessionKeyOutcome = 'none' | 'arm' | 'stop'

/** Pure per-session double-Esc state machine and matcher for stopping a running turn. */
export class DoubleEscGate {
  private armedAt: number | null = null
  private armedSessionId: string | null = null

  constructor(private readonly windowMs = DOUBLE_ESC_WINDOW_MS) {}

  reset(): void {
    this.armedAt = null
    this.armedSessionId = null
  }

  handle(
    event: ShortcutKeyEventLike & { repeat?: boolean },
    setting: StopSessionShortcut | undefined,
    platform: string,
    sessionId: string,
    now: number,
  ): StopSessionKeyOutcome {
    if (event.isComposing || event.keyCode === 229) return 'none'
    const normalized = sanitizeStopSessionShortcut(setting)
    if (normalized === 'off') {
      this.reset()
      return 'none'
    }
    if (normalized === 'esc') {
      this.reset()
      return isPlainEscapeEvent(event) ? 'stop' : 'none'
    }
    if (normalized === 'double-esc') {
      if (!isPlainEscapeEvent(event)) {
        this.reset()
        return 'none'
      }
      if (event.repeat) return 'none'
      if (
        this.armedAt !== null &&
        this.armedSessionId === sessionId &&
        now - this.armedAt <= this.windowMs
      ) {
        this.reset()
        return 'stop'
      }
      this.armedAt = now
      this.armedSessionId = sessionId
      return 'arm'
    }
    this.reset()
    if (event.repeat) return 'none'
    return matchesShortcutEvent(event, normalized, platform) ? 'stop' : 'none'
  }
}

/** Whether a value is a valid persisted `shortcuts.toggleWindow` string (empty = off). */
export function isValidToggleWindowShortcut(value: unknown): value is string {
  return value === '' || validateGlobalShortcut(value).ok
}

/** Normalizes a persisted `shortcuts.toggleWindow` value; invalid or empty values become `''`. */
export function sanitizeToggleWindowShortcut(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return ''
  const checked = validateGlobalShortcut(raw)
  return checked.ok ? checked.normalized : ''
}

/** The desktop shortcuts the system can register, so they work while Kettu is in the background. */
export type GlobalShortcutId = 'toggleWindow' | 'captureArea'

export function isGlobalShortcutId(value: unknown): value is GlobalShortcutId {
  return value === 'toggleWindow' || value === 'captureArea'
}

/** Runtime OS registration outcome for a desktop global shortcut. */
export type GlobalShortcutState = 'disabled' | 'registered' | 'conflict' | 'error'

/** Registration status of a desktop global shortcut shown in Settings. */
export interface GlobalShortcutStatus {
  /** Normalized canonical shortcut currently configured, or empty string when disabled. */
  shortcut: string
  /** Current OS registration outcome from Electron globalShortcut. */
  state: GlobalShortcutState
  /** True on Linux Wayland sessions, where compositors may restrict global shortcuts. */
  wayland: boolean
}

// Resolves physical Numpad0-Numpad9 events to digits when NumLock is on (or on macOS),
// or to their navigation keys when NumLock is off, preventing false digit matches.
function numpadDigitKeyFromEvent(event: ShortcutKeyEventLike): string | null {
  const code = event.code ?? ''
  const match = NUMPAD_DIGIT_CODE_RE.exec(code)
  if (!match) return null
  const digit = match[1]!
  if (event.key === digit) return digit
  const navKey = NUMPAD_NAV_CODE_TO_KEY[code]
  if (navKey && canonicalKeyToken(event.key) === navKey) return navKey
  return null
}

/** 从键盘事件中提取物理按键名，避免 Option/Shift 组合导致字符偏移。 */
function keyFromEvent(event: ShortcutKeyEventLike): string | null {
  const code = event.code ?? ''
  const letterMatch = LETTER_CODE_RE.exec(code)
  if (letterMatch) return letterMatch[1]!
  const digitMatch = DIGIT_CODE_RE.exec(code)
  if (digitMatch) return digitMatch[1]!
  if (NUMPAD_DIGIT_CODE_RE.test(code)) return numpadDigitKeyFromEvent(event)
  if (FUNCTION_KEY_RE.test(code)) return code
  if (code in CODE_TO_KEY) return CODE_TO_KEY[code]!

  // 回退到 event.key（适用于无 code 的事件）。
  const key = event.key
  if (!key) return null
  if (key in SHIFTED_SYMBOL_TO_BASE) return SHIFTED_SYMBOL_TO_BASE[key]!
  return canonicalKeyToken(key)
}

export type RecordedShortcutEvent =
  | { kind: 'cancel' }
  | { kind: 'modifier-only' }
  | { kind: 'unsupported' }
  | { kind: 'shortcut'; shortcut: string }

/**
 * 将录制输入框收到的 `keydown` 事件转换为规范快捷键：
 * - 单按 Esc 取消录制；
 * - 仅按下修饰键时继续等待主键；
 * - Windows/Linux 上忽略 Win/Meta 键组合（避免与系统壳快捷键冲突），将 Ctrl 归一化为 `Mod`。
 */
export function eventToShortcut(
  event: ShortcutKeyEventLike,
  platform: string,
): RecordedShortcutEvent {
  if (event.isComposing || event.keyCode === 229) return { kind: 'unsupported' }
  const isEsc =
    (event.code === 'Escape' || event.key === 'Escape') &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey
  if (isEsc) return { kind: 'cancel' }
  if (MODIFIER_ONLY_KEYS.has(event.key)) return { kind: 'modifier-only' }

  const mac = platform === 'darwin'
  if (!mac && event.metaKey) return { kind: 'unsupported' }

  const key = keyFromEvent(event)
  if (!key) return { kind: 'unsupported' }

  const parsed: ParsedShortcut = mac
    ? {
        mod: Boolean(event.metaKey),
        ctrl: Boolean(event.ctrlKey),
        alt: Boolean(event.altKey),
        shift: Boolean(event.shiftKey),
        key,
      }
    : {
        mod: Boolean(event.ctrlKey),
        ctrl: false,
        alt: Boolean(event.altKey),
        shift: Boolean(event.shiftKey),
        key,
      }

  return { kind: 'shortcut', shortcut: serializeShortcut(parsed) }
}

/** 获取指定快捷键当前生效的按键串（优先取用户覆写，缺省回退注册表默认值）。 */
export function resolveShortcut(
  id: CustomizableShortcutId,
  overrides?: CustomShortcutOverrides | null,
): string {
  const custom = overrides?.[id]
  if (custom) {
    const checked = validateCustomShortcut(custom)
    if (checked.ok) return checked.normalized
  }
  return CUSTOMIZABLE_SHORTCUT_MAP[id].defaultKeys
}

/** 一次性解析全部 16 项可自定义快捷键当前生效绑定。 */
export function resolveAllShortcuts(
  overrides?: CustomShortcutOverrides | null,
): Record<CustomizableShortcutId, string> {
  const resolved = {} as Record<CustomizableShortcutId, string>
  for (const def of CUSTOMIZABLE_SHORTCUTS) {
    resolved[def.id] = resolveShortcut(def.id, overrides)
  }
  return resolved
}

/** 判断某项快捷键是否偏离默认绑定。 */
export function isCustomizedShortcut(
  id: CustomizableShortcutId,
  overrides?: CustomShortcutOverrides | null,
  platform?: string,
): boolean {
  const custom = overrides?.[id]
  if (!custom) return false
  const effective = resolveShortcut(id, overrides)
  const fallback = CUSTOMIZABLE_SHORTCUT_MAP[id].defaultKeys
  if (platform) return !shortcutsEquivalentOnPlatform(effective, fallback, platform)
  return effective !== fallback
}

/** 清洗并规范化覆写映射表：移除非法项、未知键以及与默认值相同的冗余项。 */
export function sanitizeShortcutOverrides(raw: unknown): CustomShortcutOverrides {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const cleaned: CustomShortcutOverrides = {}
  for (const [id, value] of Object.entries(raw)) {
    if (!isCustomizableShortcutId(id)) continue
    const checked = validateCustomShortcut(value)
    if (!checked.ok) continue
    if (checked.normalized === CUSTOMIZABLE_SHORTCUT_MAP[id].defaultKeys) continue
    cleaned[id] = checked.normalized
  }
  return cleaned
}

/** 返回应用单项覆写后的新覆写表（若等于默认值则自动清除该项）。 */
export function withShortcutOverride(
  overrides: CustomShortcutOverrides | null | undefined,
  id: CustomizableShortcutId,
  binding: string | null,
  platform?: string,
): CustomShortcutOverrides {
  const next: CustomShortcutOverrides = sanitizeShortcutOverrides(overrides)
  if (binding === null) {
    delete next[id]
    return next
  }
  const checked = validateCustomShortcut(binding, platform)
  if (!checked.ok) return next
  const fallback = CUSTOMIZABLE_SHORTCUT_MAP[id].defaultKeys
  const sameAsDefault = platform
    ? shortcutsEquivalentOnPlatform(checked.normalized, fallback, platform)
    : checked.normalized === fallback
  if (sameAsDefault) delete next[id]
  else next[id] = checked.normalized
  return next
}

/** 单项恢复默认快捷键。 */
export function resetShortcutOverride(
  overrides: CustomShortcutOverrides | null | undefined,
  id: CustomizableShortcutId,
): CustomShortcutOverrides {
  return withShortcutOverride(overrides, id, null)
}

/** 全局恢复所有快捷键为默认值。 */
export function resetAllShortcuts(): CustomShortcutOverrides {
  return {}
}

/** 比较两个快捷键在目标平台上是否映射到同一物理按键组合。 */
export function shortcutsEquivalentOnPlatform(a: string, b: string, platform: string): boolean {
  const pa = parseShortcut(a)
  const pb = parseShortcut(b)
  if (!pa || !pb) return false
  if (pa.key !== pb.key || pa.alt !== pb.alt || pa.shift !== pb.shift) return false
  if (platform === 'darwin') {
    return pa.mod === pb.mod && pa.ctrl === pb.ctrl
  }
  // Windows/Linux 下 Mod 与 Ctrl 对应同一物理按键。
  return (pa.mod || pa.ctrl) === (pb.mod || pb.ctrl)
}

/** 判断键盘事件是否精确匹配指定快捷键（兼容跨平台修饰键与物理 key code）。 */
export function matchesShortcutEvent(
  event: ShortcutKeyEventLike,
  shortcut: string,
  platform: string,
): boolean {
  const parsed = parseShortcut(shortcut)
  if (!parsed) return false

  const mac = platform === 'darwin'
  const wantMeta = mac ? parsed.mod : false
  const wantCtrl = mac ? parsed.ctrl : parsed.mod || parsed.ctrl
  if (Boolean(event.metaKey) !== wantMeta) return false
  if (Boolean(event.ctrlKey) !== wantCtrl) return false
  if (Boolean(event.altKey) !== parsed.alt) return false
  if (Boolean(event.shiftKey) !== parsed.shift) return false

  const expectedCode = LETTER_KEY_RE.test(parsed.key)
    ? `Key${parsed.key}`
    : DIGIT_KEY_RE.test(parsed.key)
      ? `Digit${parsed.key}`
      : FUNCTION_KEY_RE.test(parsed.key)
        ? parsed.key
        : KEY_TO_CODE[parsed.key]

  if (event.code) {
    if (event.code === expectedCode) return true
    if (parsed.key === 'Enter' && event.code === 'NumpadEnter') return true
    if (NUMPAD_DIGIT_CODE_RE.test(event.code)) {
      return numpadDigitKeyFromEvent(event) === parsed.key
    }
    // 非美式键盘布局下，标点键的物理 code 与字符可能分离，允许按字符回退匹配（非字母且未按 Alt）。
    if (!LETTER_KEY_RE.test(parsed.key) && !DIGIT_KEY_RE.test(parsed.key) && !event.altKey) {
      const fallback =
        event.key in SHIFTED_SYMBOL_TO_BASE
          ? SHIFTED_SYMBOL_TO_BASE[event.key]!
          : canonicalKeyToken(event.key)
      if (fallback === parsed.key) return true
    }
    return false
  }

  const fromKey =
    event.key in SHIFTED_SYMBOL_TO_BASE
      ? SHIFTED_SYMBOL_TO_BASE[event.key]!
      : canonicalKeyToken(event.key)
  return fromKey === parsed.key
}

const MAC_KEY_DISPLAY: Readonly<Record<string, string>> = {
  Ctrl: '⌃',
  Alt: '⌥',
  Shift: '⇧',
  Mod: '⌘',
  Enter: '↩',
  Backspace: '⌫',
  Delete: '⌦',
  Tab: '⇥',
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
}

const OTHER_KEY_DISPLAY: Readonly<Record<string, string>> = {
  Mod: 'Ctrl',
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
}

const MAC_MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Mod'] as const

/** 将快捷键拆分为按平台顺序排列的键帽数组（适用于 `<Kbd>` 展示）。 */
export function shortcutKeyCapsForPlatform(shortcut: string, platform: string): string[] {
  const mac = platform === 'darwin'
  const parsed = parseShortcut(shortcut)
  if (!parsed) {
    const rawParts = shortcut.split(/\+(?=.)/)
    if (mac) {
      const rank = (part: string) => {
        const index = MAC_MODIFIER_ORDER.indexOf(part as (typeof MAC_MODIFIER_ORDER)[number])
        return index < 0 ? MAC_MODIFIER_ORDER.length : index
      }
      return rawParts.sort((a, b) => rank(a) - rank(b)).map((part) => MAC_KEY_DISPLAY[part] ?? part)
    }
    return rawParts.map((part) => OTHER_KEY_DISPLAY[part] ?? part)
  }

  const caps: string[] = []
  if (mac) {
    if (parsed.ctrl) caps.push('⌃')
    if (parsed.alt) caps.push('⌥')
    if (parsed.shift) caps.push('⇧')
    if (parsed.mod) caps.push('⌘')
    caps.push(MAC_KEY_DISPLAY[parsed.key] ?? parsed.key)
    return caps
  }

  if (parsed.mod || parsed.ctrl) caps.push('Ctrl')
  if (parsed.alt) caps.push('Alt')
  if (parsed.shift) caps.push('Shift')
  caps.push(OTHER_KEY_DISPLAY[parsed.key] ?? parsed.key)
  return caps
}

/** 将快捷键格式化为平台展示字符串（如 macOS：`⇧⌘K`、`⌃\``；Windows/Linux：`Ctrl+Shift+K`、`Ctrl+\``）。 */
export function formatShortcutForPlatform(shortcut: string, platform: string): string {
  const caps = shortcutKeyCapsForPlatform(shortcut, platform)
  return caps.join(platform === 'darwin' ? '' : '+')
}

/** 转换为 Electron `MenuItem.accelerator` 所需字符串。 */
export function toElectronAccelerator(shortcut: string, platform: string): string {
  const parsed = parseShortcut(shortcut)
  if (!parsed) return shortcut
  const mac = platform === 'darwin'
  const parts: string[] = []
  if (mac) {
    if (parsed.ctrl) parts.push('Control')
    if (parsed.alt) parts.push('Alt')
    if (parsed.shift) parts.push('Shift')
    if (parsed.mod) parts.push('Cmd')
  } else {
    if (parsed.mod || parsed.ctrl) parts.push('Control')
    if (parsed.alt) parts.push('Alt')
    if (parsed.shift) parts.push('Shift')
  }
  parts.push(parsed.key)
  return parts.join('+')
}

const ARIA_KEY_MAP: Readonly<Record<string, string>> = {
  Up: 'ArrowUp',
  Down: 'ArrowDown',
  Left: 'ArrowLeft',
  Right: 'ArrowRight',
  Space: 'Space',
}

/** 转换为 WAI-ARIA `aria-keyshortcuts` 属性值。 */
export function toAriaKeyShortcuts(shortcut: string, platform: string): string {
  const parsed = parseShortcut(shortcut)
  if (!parsed) return shortcut
  const mac = platform === 'darwin'
  const parts: string[] = []
  if (mac) {
    if (parsed.ctrl) parts.push('Control')
    if (parsed.alt) parts.push('Alt')
    if (parsed.shift) parts.push('Shift')
    if (parsed.mod) parts.push('Meta')
  } else {
    if (parsed.mod || parsed.ctrl) parts.push('Control')
    if (parsed.alt) parts.push('Alt')
    if (parsed.shift) parts.push('Shift')
  }
  parts.push(ARIA_KEY_MAP[parsed.key] ?? parsed.key)
  return parts.join('+')
}

/** 应用内置固定快捷键标识（不开放改键，但参与冲突检测防止误占）。 */
export type BuiltinReservedShortcutId =
  | 'close'
  | 'findInSession'
  | 'filesSearch'
  | 'addFiles'
  | 'addMenu'
  | 'stashPrompt'
  | 'newTerminal'
  | 'focusPane'
  | 'zoomIn'
  | 'zoomOut'
  | 'resetZoom'
  | 'back'
  | 'forward'
  | 'history'
  | 'devTools'

export interface BuiltinReservedShortcut {
  id: BuiltinReservedShortcutId
  keys: string
}

/** 获取指定平台下参与冲突检测的应用内置固定快捷键表。 */
export function builtinReservedShortcuts(
  platform: string,
  desktop = true,
): readonly BuiltinReservedShortcut[] {
  const mac = platform === 'darwin'
  const items: BuiltinReservedShortcut[] = [
    { id: 'close', keys: 'Mod+W' },
    { id: 'findInSession', keys: 'Mod+F' },
    { id: 'filesSearch', keys: 'Mod+P' },
    { id: 'addFiles', keys: 'Mod+U' },
    { id: 'addMenu', keys: 'Mod+Shift+A' },
    { id: 'stashPrompt', keys: 'Alt+Shift+S' },
    { id: 'newTerminal', keys: 'Ctrl+Shift+`' },
    { id: 'back', keys: mac ? 'Mod+[' : 'Alt+Left' },
    { id: 'forward', keys: mac ? 'Mod+]' : 'Alt+Right' },
    { id: 'history', keys: mac ? 'Mod+Y' : 'Mod+H' },
  ]
  for (let digit = 1; digit <= 9; digit += 1) {
    items.push({ id: 'focusPane', keys: `Mod+${digit}` })
  }
  if (desktop) {
    items.push(
      { id: 'zoomIn', keys: 'Mod+=' },
      { id: 'zoomIn', keys: 'Mod+Shift+=' },
      { id: 'zoomOut', keys: 'Mod+-' },
      { id: 'zoomOut', keys: 'Mod+Shift+-' },
      { id: 'resetZoom', keys: 'Mod+0' },
      { id: 'devTools', keys: mac ? 'Mod+Alt+I' : 'Mod+Shift+I' },
    )
  }
  return items
}

export type ShortcutConflict =
  | { kind: 'custom'; actionId: CustomizableShortcutId; binding: string }
  | { kind: 'builtin'; builtinId: BuiltinReservedShortcutId; binding: string }
  | { kind: 'stop-shortcut'; binding: string }
  | { kind: 'stop-session'; binding: string }
  | { kind: 'toggle-window'; binding: string }
  | { kind: 'capture-area'; binding: string }

export interface ShortcutConflictOptions {
  desktop?: boolean
  /** 传入已生效的全局停止 Computer use 快捷键（Electron accelerator 格式）。 */
  stopShortcut?: string
  /** Effective Stop running session shortcut setting (custom bindings participate in conflicts). */
  stopSessionShortcut?: StopSessionShortcut
  /** Effective global show/hide main window shortcut (canonical shortcut format). */
  toggleWindowShortcut?: string
  /** Shortcut that captures an area of the screen (canonical shortcut format). */
  captureAreaShortcut?: string
}

/** 将 Computer use 的 Electron accelerator 转为规范快捷键串以参与冲突检测。 */
function stopShortcutToCanonical(accelerator: string | undefined, platform: string): string | null {
  if (!accelerator) return null
  const parts = accelerator.split('+')
  const mapped: string[] = []
  for (const part of parts) {
    if (part === 'Super') return null
    if (part === 'Command') {
      if (platform !== 'darwin') return null
      mapped.push('Mod')
    } else if (part === 'Control') {
      mapped.push('Ctrl')
    } else if (part) {
      mapped.push(part)
    }
  }
  return normalizeShortcut(mapped.join('+'))
}

function findShortcutConflictInternal(
  excludeId: CustomizableShortcutId | null,
  candidate: string,
  overrides: CustomShortcutOverrides | null | undefined,
  platform: string,
  options: ShortcutConflictOptions = {},
): ShortcutConflict | null {
  const normalized = normalizeShortcut(candidate)
  if (!normalized) return null
  const desktop = options.desktop ?? true

  for (const def of CUSTOMIZABLE_SHORTCUTS) {
    if (def.id === excludeId) continue
    if (!desktop && def.desktopOnly) continue
    const other = resolveShortcut(def.id, overrides)
    if (shortcutsEquivalentOnPlatform(normalized, other, platform)) {
      return { kind: 'custom', actionId: def.id, binding: other }
    }
  }

  for (const builtin of builtinReservedShortcuts(platform, desktop)) {
    if (shortcutsEquivalentOnPlatform(normalized, builtin.keys, platform)) {
      return { kind: 'builtin', builtinId: builtin.id, binding: builtin.keys }
    }
  }

  if (desktop && options.stopShortcut) {
    const stopCanonical = stopShortcutToCanonical(options.stopShortcut, platform)
    if (stopCanonical && shortcutsEquivalentOnPlatform(normalized, stopCanonical, platform)) {
      return { kind: 'stop-shortcut', binding: stopCanonical }
    }
  }

  const stopSessionCustom = customStopSessionBinding(options.stopSessionShortcut)
  if (stopSessionCustom && shortcutsEquivalentOnPlatform(normalized, stopSessionCustom, platform)) {
    return { kind: 'stop-session', binding: stopSessionCustom }
  }

  if (desktop && options.toggleWindowShortcut) {
    const toggleCanonical = normalizeShortcut(options.toggleWindowShortcut)
    if (toggleCanonical && shortcutsEquivalentOnPlatform(normalized, toggleCanonical, platform)) {
      return { kind: 'toggle-window', binding: toggleCanonical }
    }
  }

  if (desktop && options.captureAreaShortcut) {
    const captureCanonical = normalizeShortcut(options.captureAreaShortcut)
    if (captureCanonical && shortcutsEquivalentOnPlatform(normalized, captureCanonical, platform)) {
      return { kind: 'capture-area', binding: captureCanonical }
    }
  }

  return null
}

/** 检测候选按键串是否与其他可自定义操作、内置固定快捷键或全局热键冲突。 */
export function findShortcutConflict(
  targetId: CustomizableShortcutId,
  candidate: string,
  overrides: CustomShortcutOverrides | null | undefined,
  platform: string,
  options: ShortcutConflictOptions = {},
): ShortcutConflict | null {
  return findShortcutConflictInternal(targetId, candidate, overrides, platform, options)
}

export type ResetShortcutResult =
  { ok: true; overrides: CustomShortcutOverrides } | { ok: false; conflict: ShortcutConflict }

/**
 * Checks whether restoring a single customizable shortcut to its default binding conflicts with
 * any active shortcut (respecting platform and desktop context) before clearing its override.
 */
export function tryResetShortcutOverride(
  overrides: CustomShortcutOverrides | null | undefined,
  id: CustomizableShortcutId,
  platform: string,
  options: ShortcutConflictOptions = {},
): ResetShortcutResult {
  const defaultKeys = CUSTOMIZABLE_SHORTCUT_MAP[id].defaultKeys
  const conflict = findShortcutConflict(id, defaultKeys, overrides, platform, options)
  if (conflict) return { ok: false, conflict }
  return { ok: true, overrides: resetShortcutOverride(overrides, id) }
}

/**
 * Checks whether a candidate global `shortcuts.toggleWindow` binding conflicts with any
 * customizable in-app shortcut, built-in reserved shortcut, Computer use stop shortcut, or the
 * area capture shortcut.
 */
export function findToggleWindowConflict(
  candidate: string,
  overrides: CustomShortcutOverrides | null | undefined,
  platform: string,
  options: Omit<ShortcutConflictOptions, 'toggleWindowShortcut'> = {},
): ShortcutConflict | null {
  const desktop = options.desktop ?? true
  if (!desktop) return null
  return findShortcutConflictInternal(null, candidate, overrides, platform, {
    desktop: true,
    stopShortcut: options.stopShortcut,
    stopSessionShortcut: options.stopSessionShortcut,
    captureAreaShortcut: options.captureAreaShortcut,
  })
}

/** Checks a candidate `shortcuts.captureArea` binding against every other shortcut of the app. */
export function findCaptureAreaConflict(
  candidate: string,
  overrides: CustomShortcutOverrides | null | undefined,
  platform: string,
  options: Omit<ShortcutConflictOptions, 'captureAreaShortcut' | 'desktop'> = {},
): ShortcutConflict | null {
  return findShortcutConflictInternal(null, candidate, overrides, platform, {
    desktop: true,
    stopShortcut: options.stopShortcut,
    stopSessionShortcut: options.stopSessionShortcut,
    toggleWindowShortcut: options.toggleWindowShortcut,
  })
}

/** Checks a candidate custom `shortcuts.stopSession` binding against every other shortcut of the app. */
export function findStopSessionConflict(
  candidate: string,
  overrides: CustomShortcutOverrides | null | undefined,
  platform: string,
  options: Omit<ShortcutConflictOptions, 'stopSessionShortcut'> = {},
): ShortcutConflict | null {
  return findShortcutConflictInternal(null, candidate, overrides, platform, {
    desktop: options.desktop ?? true,
    stopShortcut: options.stopShortcut,
    toggleWindowShortcut: options.toggleWindowShortcut,
    captureAreaShortcut: options.captureAreaShortcut,
  })
}

/** 扫描当前整张可自定义快捷键表中的所有冲突项（用于展示外部编辑 settings.json 产生的冲突）。 */
export function findAllShortcutConflicts(
  overrides: CustomShortcutOverrides | null | undefined,
  platform: string,
  options: ShortcutConflictOptions = {},
): Partial<Record<CustomizableShortcutId, ShortcutConflict>> {
  const conflicts: Partial<Record<CustomizableShortcutId, ShortcutConflict>> = {}
  const desktop = options.desktop ?? true
  for (const def of CUSTOMIZABLE_SHORTCUTS) {
    if (!desktop && def.desktopOnly) continue
    const binding = resolveShortcut(def.id, overrides)
    const conflict = findShortcutConflict(def.id, binding, overrides, platform, options)
    if (conflict) conflicts[def.id] = conflict
  }
  return conflicts
}

/**
 * 判断某项快捷键是否属于终端高频控制键（单 Ctrl+<字母> 或单 Alt+<字母>）。
 * 这类按键在内置终端内拥有核心 shell/readline/tmux 语义，即使绑定到 `toggleTerminal` 也不得劫持终端。
 */
export function isTerminalControlKey(shortcut: string, platform: string): boolean {
  const parsed = parseShortcut(shortcut)
  if (!parsed) return false
  const isLetter = LETTER_KEY_RE.test(parsed.key)
  if (!isLetter) return false
  if (platform === 'darwin') {
    if (parsed.mod) return false
    return (
      (parsed.ctrl && !parsed.alt && !parsed.shift) || (parsed.alt && !parsed.ctrl && !parsed.shift)
    )
  }
  // Windows/Linux 上 Mod 与 Ctrl 等价，单 Ctrl+<字母> 和单 Alt+<字母> 均视为终端控制键。
  const hasCtrl = parsed.mod || parsed.ctrl
  return (hasCtrl && !parsed.alt && !parsed.shift) || (parsed.alt && !hasCtrl && !parsed.shift)
}

/** 快捷键分发前的焦点上下文快照。 */
export interface ShortcutFocusContext {
  /** 是否正处于快捷键录制态。 */
  recording: boolean
  /** 焦点是否位于内置终端（主终端或底部终端）。 */
  inTerminal: boolean
  /** 焦点是否位于文件面板代码编辑器（`[data-code-editor]`）。 */
  inCodeEditor: boolean
  /** 焦点是否位于表单输入框/普通可编辑控件（`input`、`textarea`、`select`、非会话 Composer 的 `contenteditable`）。 */
  inTextInput: boolean
  /** 焦点是否位于会话主消息输入框 Composer（`.cm-content`）。 */
  inComposer: boolean
  /** Focus is inside the Git pane (`[data-git-pane]`). */
  inGitPane?: boolean
}

/**
 * 严格焦点隔离守卫：判定某项可自定义快捷键在当前焦点上下文下是否允许触发。
 * 规则：
 * 1. 快捷键录制态：屏蔽所有快捷键；
 * 2. 内置终端聚焦：仅 `toggleTerminal`（且非单 Ctrl/Alt+字母控制键）可触发；其余自定义快捷键一律屏蔽；
 *    未覆写的默认键在 Windows/Linux 全屏蔽，在 macOS 仅保留原有带 `Mod` 且不带 `Ctrl` 的全局键；
 * 3. 代码编辑器聚焦：所有自定义覆写快捷键与非 `Mod` 快捷键（`toggleTerminal` 安全键除外）一律屏蔽；
 * 4. 表单输入框/非 Composer 编辑区聚焦：所有自定义覆写快捷键与非 `Mod` 快捷键（`toggleTerminal` 安全键除外）一律屏蔽；
 * 5. 会话 Composer 聚焦：屏蔽编辑/导航主键（Space/Tab/Enter/Backspace/Delete/方向键/Home/End/PageUp/PageDown）
 *    以及所有非 `Mod` 自定义键（`toggleTerminal` 安全键与未覆写的 `toggleSwarm` 默认 `Alt+S` 除外）。
 */
export function shouldAllowShortcutInFocus(
  id: CustomizableShortcutId,
  binding: string,
  focus: ShortcutFocusContext,
  platform: string,
  isCustomized: boolean,
): boolean {
  if (focus.recording) return false
  const parsed = parseShortcut(binding)
  if (!parsed) return false
  const def = CUSTOMIZABLE_SHORTCUT_MAP[id]
  if (def.focusScope === 'git-pane') {
    return Boolean(focus.inGitPane) && !focus.inTerminal && !focus.inCodeEditor && !focus.inComposer
  }
  if (def.focusScope === 'diff') {
    return !focus.inTerminal
  }
  const mac = platform === 'darwin'

  if (focus.inTerminal) {
    if (id === 'toggleTerminal') {
      return !isTerminalControlKey(binding, platform)
    }
    // 终端聚焦时绝不触发任何自定义覆写快捷键，避免劫持终端控制流。
    if (isCustomized) return false
    // Windows/Linux 终端内屏蔽所有全局快捷键（终端自带查找/选中询问/缩放由各自专用逻辑处理）。
    if (!mac) return false
    // macOS 终端内仅放行原本使用 Cmd 且不带 Ctrl/Alt 的内置全局键（排除局部快捷键）。
    if (!parsed.mod || parsed.ctrl || parsed.alt) return false
    if (id === 'jumpToMessage' || id === 'toggleSwarm' || id === 'newSideChat') return false
    return true
  }

  if (focus.inCodeEditor) {
    if (id === 'toggleTerminal') {
      return !isTerminalControlKey(binding, platform)
    }
    if (isCustomized) return false
    if (!parsed.mod || parsed.ctrl || parsed.alt) return false
    if (TEXT_EDITING_KEYS.has(parsed.key)) return false
    // 代码编辑器保留自有快捷键：注释(Mod+/)、折叠(Mod+Shift+[ / ])、大纲、Swarm。
    if (
      id === 'showShortcuts' ||
      id === 'previousSession' ||
      id === 'nextSession' ||
      id === 'markAllRead' ||
      id === 'jumpToMessage' ||
      id === 'toggleSwarm' ||
      id === 'newSideChat'
    ) {
      return false
    }
    return true
  }

  if (focus.inTextInput) {
    if (id === 'toggleTerminal') {
      return !isTerminalControlKey(binding, platform)
    }
    // 表单输入框/重命名框/搜索框内绝不误触自定义快捷键，防止劫持常规输入。
    if (isCustomized) return false
    if (!parsed.mod || parsed.ctrl || parsed.alt) return false
    if (TEXT_EDITING_KEYS.has(parsed.key)) return false
    return true
  }

  if (focus.inComposer) {
    if (id === 'toggleTerminal') {
      return !isTerminalControlKey(binding, platform)
    }
    // 编辑与光标导航主键在会话输入框内绝不抢占。
    if (TEXT_EDITING_KEYS.has(parsed.key)) return false
    // Keep unmodified Alt+S (Swarm) and Alt+J (New side chat) working inside the composer.
    if (!parsed.mod) {
      return !isCustomized && (id === 'toggleSwarm' || id === 'newSideChat')
    }
    // 带 Ctrl 的组合键在 macOS 文本框具 Emacs 行编辑语义，禁止抢占。
    if (mac && parsed.ctrl) return false
    return true
  }

  return true
}

/**
 * macOS 原生菜单项是否由 AppKit 注册加速器（`registerAccelerator`）：
 * - 未自定义且默认使用 `Mod` 的菜单项保持原生注册，兼容无窗口时响应菜单热键；
 * - 一旦用户自定义覆写该项或改成了不含 `Mod` 的按键，菜单仅展示提示（`registerAccelerator: false`），
 *   由渲染进程统一接管以保证 100% 终端与输入焦点隔离。
 */
export function menuRegistersAcceleratorOnMac(
  id: CustomizableShortcutId,
  overrides?: CustomShortcutOverrides | null,
): boolean {
  const def = CUSTOMIZABLE_SHORTCUT_MAP[id]
  if (!def.macMenu || def.focusScope) return false
  if (isCustomizedShortcut(id, overrides, 'darwin')) return false
  const parsed = parseShortcut(def.defaultKeys)
  return Boolean(parsed?.mod && !parsed.ctrl)
}

/** 判断指定菜单项快捷键当前是否应由渲染进程页面接管。 */
export function pageHandlesCustomizableShortcut(
  id: CustomizableShortcutId,
  overrides: CustomShortcutOverrides | null | undefined,
  platform: string,
  client: 'desktop' | 'web',
): boolean {
  if (client === 'web' || platform !== 'darwin') return true
  const def = CUSTOMIZABLE_SHORTCUT_MAP[id]
  if (!def.macMenu) return true
  return !menuRegistersAcceleratorOnMac(id, overrides)
}

/** Bot workbench state snapshot used to gate in-session find (`Mod+F`). */
export interface BotFindInSessionContext {
  /** Bot ID whose settings sub-view is currently open (`view.botManage?.botId`). */
  manageBotId: string | null
  /** Bot ID whose full-sheet memory document editor is open (`botPanel.memoryDoc?.botId`). */
  memoryDocBotId: string | null
  /** Bot ID whose full-sheet work record is open (`botPanel.record`). */
  recordBotId: string | null
  /** Bot ID whose read-only diff dialog is open (`botPanel.diffPreview?.botId`). */
  diffPreviewBotId: string | null
  /** Active chat session ID currently shown on the Bot page, or null for a blank chat. */
  chatSessionId: string | null
  /** True when `chatSessionId` has a loaded summary so `SessionView` (and `FindInSession`) is mounted. */
  hasChatSummary: boolean
}

/** View and focus snapshot used to decide whether `Mod+F` emits `find-in-session`. */
export interface FindInSessionContext {
  shiftKey: boolean
  inCodeEditor: boolean
  inTerminal: boolean
  inBrowser: boolean
  settingsOpen: boolean
  hasUsedPane: boolean
  layerOpen: boolean
  main: { kind: 'session' } | { kind: 'bot'; botId: string } | { kind: string }
  bot?: BotFindInSessionContext
}

/**
 * Whether plain `Mod+F` should emit `find-in-session` for the visible chat thread:
 * - Standard session view (`main.kind === 'session'`) keeps existing focus/pane/overlay guards.
 * - Bot workbench (`main.kind === 'bot'`) allows it only when no full-page/dialog Bot sub-view
 *   (`botManage`, `memoryDoc`, `record`, `diffPreview`) covers the chat and a live chat session
 *   with a loaded summary is mounted (never on `BotEmptyComposer` or loading skeletons).
 */
export function canTriggerFindInSession(ctx: FindInSessionContext): boolean {
  if (
    ctx.shiftKey ||
    ctx.inCodeEditor ||
    ctx.inTerminal ||
    ctx.inBrowser ||
    ctx.settingsOpen ||
    ctx.hasUsedPane ||
    ctx.layerOpen
  ) {
    return false
  }
  if (ctx.main.kind === 'session') return true
  if (ctx.main.kind !== 'bot' || !('botId' in ctx.main)) return false
  const bot = ctx.bot
  if (!bot) return false
  const { botId } = ctx.main
  if (
    bot.manageBotId === botId ||
    bot.memoryDocBotId === botId ||
    bot.recordBotId === botId ||
    bot.diffPreviewBotId === botId
  ) {
    return false
  }
  return bot.chatSessionId !== null && bot.hasChatSummary
}

export type ShortcutAction =
  | 'newSession'
  | 'newSessionNoProject'
  | 'searchSessions'
  | 'openProject'
  | 'settings'
  | 'toggleSidebar'
  | 'toggleSidePanel'
  | 'toggleAlwaysOnTop'
  | 'toggleWindow'
  | 'back'
  | 'forward'
  | 'history'
  | 'zoomIn'
  | 'zoomOut'
  | 'resetZoom'
  | 'wheelZoom'
  | 'showShortcuts'
  | 'filesSearch'
  | 'newBrowserTab'
  | 'devTools'
  | 'close'
  | 'quit'
  | 'previousSession'
  | 'nextSession'
  | 'markAllRead'
  | 'focusPane'
  | 'answerPermission'
  | 'cancelTurn'
  | 'findInSession'
  | 'jumpToMessage'
  | 'toggleSwarm'
  | 'send'
  | 'sendNow'
  | 'queue'
  | 'newLine'
  | 'focusComposer'
  | 'sideChat'
  | 'newSideChat'
  | 'addFiles'
  | 'addMenu'
  | 'captureArea'
  | 'stashPrompt'
  | 'toggleTerminal'
  | 'newTerminal'
  | 'askSelection'
  | 'gitCommit'
  | 'gitCommitAndPush'
  | 'gitNextChange'
  | 'gitPreviousChange'

export interface Shortcut {
  group: ShortcutGroupName
  action: ShortcutAction
  /** Keys joined by "+"; the last may be a range of keys such as "1-9". */
  keys: string
}

export interface HistoryShortcutKeys {
  readonly back: string
  readonly forward: string
  readonly all: string
}

export function historyShortcutsForPlatform(platform: string): HistoryShortcutKeys {
  return platform === 'darwin'
    ? { back: 'Mod+[', forward: 'Mod+]', all: 'Mod+Y' }
    : { back: 'Alt+\u2190', forward: 'Alt+\u2192', all: 'Mod+H' }
}

const DEFAULT_STASH_PROMPT_SHORTCUT = 'Alt+Shift+S'

export interface BuildShortcutListOptions {
  sendKey: 'enter' | 'mod-enter'
  runningSend?: RunningSend
  desktop?: boolean
  overrides?: CustomShortcutOverrides | null
  toggleWindow?: string
  captureArea?: string
  stopSession?: StopSessionShortcut
  historyShortcuts?: HistoryShortcutKeys
  stashPromptShortcut?: string
  platform?: string
}

/**
 * Builds the ordered list of shortcuts shown in the quick-reference dialog and command palette.
 * Customizable items are filtered from `CUSTOMIZABLE_SHORTCUT_MAP` metadata so desktop-only
 * actions (such as `openProject` and `toggleAlwaysOnTop`) stay hidden on Web.
 */
export function buildShortcutList({
  sendKey,
  runningSend = 'queue',
  desktop = true,
  overrides,
  toggleWindow,
  captureArea,
  stopSession = DEFAULT_STOP_SESSION_SHORTCUT,
  historyShortcuts = historyShortcutsForPlatform('darwin'),
  stashPromptShortcut = DEFAULT_STASH_PROMPT_SHORTCUT,
  platform,
}: BuildShortcutListOptions): Shortcut[] {
  const mac = platform ? platform === 'darwin' : historyShortcuts.back === 'Mod+['
  const normalizedStopSession = sanitizeStopSessionShortcut(stopSession)
  const customItem = (id: CustomizableShortcutId): Shortcut[] => {
    const def = CUSTOMIZABLE_SHORTCUT_MAP[id]
    if (!desktop && def.desktopOnly) return []
    return [{ group: def.group, action: id, keys: resolveShortcut(id, overrides) }]
  }

  return [
    // General: 9 editable, then optional global toggleWindow, then fixed built-ins.
    ...customItem('newSession'),
    ...customItem('newSessionNoProject'),
    ...customItem('searchSessions'),
    ...customItem('openProject'),
    ...customItem('settings'),
    ...customItem('toggleSidebar'),
    ...customItem('toggleSidePanel'),
    ...customItem('toggleAlwaysOnTop'),
    ...customItem('showShortcuts'),
    ...(desktop && toggleWindow
      ? [{ group: 'general' as const, action: 'toggleWindow' as const, keys: toggleWindow }]
      : []),
    { group: 'general', action: 'back', keys: historyShortcuts.back },
    { group: 'general', action: 'forward', keys: historyShortcuts.forward },
    { group: 'general', action: 'history', keys: historyShortcuts.all },
    { group: 'general', action: 'zoomIn', keys: 'Mod+=' },
    { group: 'general', action: 'zoomOut', keys: 'Mod+-' },
    { group: 'general', action: 'resetZoom', keys: 'Mod+0' },
    // A browser zooms its own page with the wheel.
    ...(desktop
      ? [{ group: 'general' as const, action: 'wheelZoom' as const, keys: 'Mod+Wheel' }]
      : []),
    { group: 'general', action: 'filesSearch', keys: 'Mod+P' },
    ...(desktop
      ? [
          { group: 'general' as const, action: 'newBrowserTab' as const, keys: 'Mod+T' },
          {
            group: 'general' as const,
            action: 'devTools' as const,
            keys: mac ? 'Mod+Alt+I' : 'Mod+Shift+I',
          },
        ]
      : []),
    { group: 'general', action: 'close', keys: 'Mod+W' },
    ...(desktop ? [{ group: 'general' as const, action: 'quit' as const, keys: 'Mod+Q' }] : []),
    // Sessions: editable shortcuts, then fixed/configured session controls.
    ...customItem('previousSession'),
    ...customItem('nextSession'),
    ...customItem('markAllRead'),
    ...customItem('jumpToMessage'),
    ...customItem('toggleSwarm'),
    { group: 'sessions', action: 'focusPane', keys: 'Mod+1-9' },
    { group: 'sessions', action: 'answerPermission', keys: '1-9' },
    ...(normalizedStopSession === 'off'
      ? []
      : [
          {
            group: 'sessions' as const,
            action: 'cancelTurn' as const,
            keys:
              normalizedStopSession === 'esc'
                ? 'Esc'
                : normalizedStopSession === 'double-esc'
                  ? 'Esc Esc'
                  : normalizedStopSession,
          },
        ]),
    { group: 'sessions', action: 'findInSession', keys: 'Mod+F' },
    // Composer: 2 editable, then 6 fixed.
    ...customItem('focusComposer'),
    ...customItem('sideChat'),
    ...customItem('newSideChat'),
    { group: 'composer', action: 'send', keys: sendKey === 'enter' ? 'Enter' : 'Mod+Enter' },
    {
      group: 'composer',
      action: runningSend === 'queue' ? 'sendNow' : 'queue',
      keys: sendKey === 'enter' ? 'Mod+Enter' : 'Mod+Shift+Enter',
    },
    { group: 'composer', action: 'newLine', keys: sendKey === 'enter' ? 'Shift+Enter' : 'Enter' },
    { group: 'composer', action: 'addFiles', keys: 'Mod+U' },
    { group: 'composer', action: 'addMenu', keys: 'Mod+Shift+A' },
    ...(desktop && captureArea
      ? [{ group: 'composer' as const, action: 'captureArea' as const, keys: captureArea }]
      : []),
    { group: 'composer', action: 'stashPrompt', keys: stashPromptShortcut },
    // Terminal: 1 editable, then 2 fixed.
    ...customItem('toggleTerminal'),
    { group: 'terminal', action: 'newTerminal', keys: 'Ctrl+Shift+`' },
    { group: 'terminal', action: 'askSelection', keys: 'Mod+L' },
    // Git: 4 editable.
    ...customItem('gitCommit'),
    ...customItem('gitCommitAndPush'),
    ...customItem('gitNextChange'),
    ...customItem('gitPreviousChange'),
  ]
}
