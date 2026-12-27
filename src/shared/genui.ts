// In-session Generative Interactive UI (GenUI, format 1): shared types, strict allowlist schema
// validator, zero-eval pure AST expression evaluator, semantic passive-action notice formatter,
// and Markdown fallback generator used by Agent Host, Desktop/Web, and future mobile clients.

import {
  findDocumentHeadTarget,
  findForbiddenSandboxedResourceTag,
  injectSandboxedHtmlHead,
  safeInlineJson,
} from './sandbox-html-inject'
import { GENUI_WHEEL_BRIDGE_SCRIPT } from './genui-wheel'

export const GENUI_FORMAT = 1

export const GENUI_MODES = ['spec', 'html'] as const
export type GenUiMode = (typeof GENUI_MODES)[number]

export const GENUI_INTERACTIONS = ['passive', 'blocking'] as const
export type GenUiInteraction = (typeof GENUI_INTERACTIONS)[number]

export const GENUI_STATUSES = ['active', 'waiting', 'submitted', 'dismissed', 'error'] as const
export type GenUiStatus = (typeof GENUI_STATUSES)[number]

export const GENUI_TONES = ['neutral', 'accent', 'ok', 'warn', 'danger', 'fox'] as const
export type GenUiTone = (typeof GENUI_TONES)[number]

export const GENUI_NODE_TYPES = [
  'stack',
  'grid',
  'tabs',
  'section',
  'divider',
  'text',
  'metric',
  'badge',
  'progress',
  'kv',
  'callout',
  'table',
  'chart',
  'slider',
  'number_input',
  'text_input',
  'switch',
  'segmented',
  'select',
  'radio_group',
  'checkbox_group',
  'date_picker',
  'button',
] as const
export type GenUiNodeType = (typeof GENUI_NODE_TYPES)[number]

/** Valid identifier for a state key or action id. */
export const GENUI_KEY_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/

/** Resource and nesting bounds enforced on every `render_ui` payload. */
export const GENUI_LIMITS = {
  maxTitleChars: 120,
  maxSubtitleChars: 240,
  maxSpecBytes: 128 * 1024,
  maxHtmlBytes: 256 * 1024,
  minHeightPx: 160,
  maxHeightPx: 680,
  defaultHeightPx: 360,
  maxStateBytes: 32 * 1024,
  maxStateKeys: 64,
  maxNodes: 120,
  maxDepth: 8,
  maxChildren: 40,
  maxOptions: 50,
  maxTabs: 8,
  maxKvItems: 30,
  maxTableColumns: 12,
  maxTableRows: 200,
  maxTableFilters: 8,
  maxChartPoints: 60,
  maxFooterActions: 4,
  maxTextChars: 4000,
  maxLabelChars: 160,
  maxExprChars: 256,
  maxSummaryChars: 300,
} as const

/** Strict offline Content-Security-Policy applied to Tier-2 GenUI HTML micro-app frames. */
export const GENUI_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; " +
  "base-uri 'none'; frame-src 'none'; object-src 'none'"

/**
 * Upper bound in UTF-8 bytes for the assembled document of a card registered with main: a page of
 * an agent's own, or one from the Marketplace with its pictures and fonts in it.
 */
export const GENUI_FRAME_MAX_HTML_BYTES = 4 * 1024 * 1024

export type GenUiScalar = string | number | boolean | null
export type GenUiValue = GenUiScalar | string[]
export type GenUiState = Record<string, GenUiValue>

export interface GenUiVisibleWhen {
  key: string
  eq?: GenUiScalar
  neq?: GenUiScalar
  truthy?: boolean
  in?: GenUiScalar[]
}

export interface GenUiOption {
  value: string
  label: string
  description?: string
}

interface GenUiNodeBase {
  id?: string
  visibleWhen?: GenUiVisibleWhen
}

export interface GenUiStackNode extends GenUiNodeBase {
  type: 'stack'
  direction?: 'vertical' | 'horizontal'
  gap?: 'sm' | 'md' | 'lg'
  children: GenUiNode[]
}

export interface GenUiGridNode extends GenUiNodeBase {
  type: 'grid'
  columns?: 2 | 3 | 4
  children: GenUiNode[]
}

export interface GenUiTabItem {
  id: string
  label: string
  children: GenUiNode[]
}

export interface GenUiTabsNode extends GenUiNodeBase {
  type: 'tabs'
  defaultTab?: string
  tabs: GenUiTabItem[]
}

export interface GenUiSectionNode extends GenUiNodeBase {
  type: 'section'
  title: string
  subtitle?: string
  collapsible?: boolean
  defaultOpen?: boolean
  children: GenUiNode[]
}

export interface GenUiDividerNode extends GenUiNodeBase {
  type: 'divider'
}

export interface GenUiTextNode extends GenUiNodeBase {
  type: 'text'
  content: string
  size?: 'sm' | 'md' | 'lg'
  tone?: GenUiTone
  mono?: boolean
}

export interface GenUiMetricNode extends GenUiNodeBase {
  type: 'metric'
  label: string
  value?: string | number
  expr?: string
  prefix?: string
  suffix?: string
  precision?: number
  delta?: string
  deltaExpr?: string
  deltaTone?: GenUiTone
}

export interface GenUiBadgeNode extends GenUiNodeBase {
  type: 'badge'
  text: string
  tone?: GenUiTone
}

export interface GenUiProgressNode extends GenUiNodeBase {
  type: 'progress'
  label?: string
  value?: number
  expr?: string
  max?: number
  tone?: GenUiTone
}

export interface GenUiKvItem {
  label: string
  value?: string | number
  expr?: string
  mono?: boolean
}

export interface GenUiKvNode extends GenUiNodeBase {
  type: 'kv'
  items: GenUiKvItem[]
}

export interface GenUiCalloutNode extends GenUiNodeBase {
  type: 'callout'
  title?: string
  content: string
  tone?: GenUiTone
}

export interface GenUiTableColumn {
  key: string
  label: string
  numeric?: boolean
  sortable?: boolean
  mono?: boolean
}

export interface GenUiTableFilter {
  label: string
  key: string
  value: GenUiScalar
}

export interface GenUiTableRow {
  id: string
  [key: string]: unknown
}

export interface GenUiTableNode extends GenUiNodeBase {
  type: 'table'
  columns: GenUiTableColumn[]
  rows: GenUiTableRow[]
  searchable?: boolean
  searchPlaceholder?: string
  filters?: GenUiTableFilter[]
  selectable?: 'none' | 'single' | 'multi'
  bindSelection?: string
  defaultSort?: { key: string; desc?: boolean }
}

export interface GenUiChartPoint {
  label: string
  value: number
  tone?: GenUiTone
  note?: string
}

export interface GenUiChartNode extends GenUiNodeBase {
  type: 'chart'
  chartType: 'bar' | 'line' | 'donut'
  data: GenUiChartPoint[]
  unit?: string
  bindSelected?: string
  height?: number
}

export interface GenUiSliderNode extends GenUiNodeBase {
  type: 'slider'
  bind: string
  label: string
  min: number
  max: number
  step?: number
  unit?: string
  marks?: { value: number; label: string }[]
}

export interface GenUiNumberInputNode extends GenUiNodeBase {
  type: 'number_input'
  bind: string
  label: string
  min?: number
  max?: number
  step?: number
  unit?: string
  placeholder?: string
}

export interface GenUiTextInputNode extends GenUiNodeBase {
  type: 'text_input'
  bind: string
  label: string
  placeholder?: string
  multiline?: boolean
  maxLength?: number
}

export interface GenUiSwitchNode extends GenUiNodeBase {
  type: 'switch'
  bind: string
  label: string
  description?: string
}

export interface GenUiSegmentedNode extends GenUiNodeBase {
  type: 'segmented'
  bind: string
  label?: string
  options: GenUiOption[]
}

export interface GenUiSelectNode extends GenUiNodeBase {
  type: 'select'
  bind: string
  label: string
  options: GenUiOption[]
}

export interface GenUiRadioGroupNode extends GenUiNodeBase {
  type: 'radio_group'
  bind: string
  label?: string
  options: GenUiOption[]
  columns?: 1 | 2 | 3
}

export interface GenUiCheckboxGroupNode extends GenUiNodeBase {
  type: 'checkbox_group'
  bind: string
  label?: string
  options: GenUiOption[]
}

export interface GenUiDatePickerNode extends GenUiNodeBase {
  type: 'date_picker'
  bind: string
  label: string
  min?: string
  max?: string
}

export interface GenUiButtonNode extends GenUiNodeBase {
  type: 'button'
  actionId: string
  label: string
  variant?: 'primary' | 'subtle' | 'ghost' | 'danger'
  behavior?: 'submit' | 'reset' | 'copy'
  copyText?: string
  copyExpr?: string
  summaryTemplate?: string
  disabledWhen?: GenUiVisibleWhen
}

export type GenUiNode =
  | GenUiStackNode
  | GenUiGridNode
  | GenUiTabsNode
  | GenUiSectionNode
  | GenUiDividerNode
  | GenUiTextNode
  | GenUiMetricNode
  | GenUiBadgeNode
  | GenUiProgressNode
  | GenUiKvNode
  | GenUiCalloutNode
  | GenUiTableNode
  | GenUiChartNode
  | GenUiSliderNode
  | GenUiNumberInputNode
  | GenUiTextInputNode
  | GenUiSwitchNode
  | GenUiSegmentedNode
  | GenUiSelectNode
  | GenUiRadioGroupNode
  | GenUiCheckboxGroupNode
  | GenUiDatePickerNode
  | GenUiButtonNode

export interface GenUiFooter {
  summaryTemplate?: string
  actions?: GenUiButtonNode[]
}

export interface GenUiSpec {
  format?: 1
  subtitle?: string
  body: GenUiNode[]
  footer?: GenUiFooter
}

export interface GenUiSubmission {
  action: string
  label?: string
  summary?: string
  state: GenUiState
  payload?: GenUiState
  submittedAt: number
}

// ============================================================================
// Pure zero-eval AST expression evaluator
// ============================================================================

type TokenKind =
  'num' | 'str' | 'id' | 'op' | 'lparen' | 'rparen' | 'comma' | 'qmark' | 'colon' | 'dot' | 'eof'

interface Token {
  kind: TokenKind
  value: string
}

const MAX_EXPR_NODES = 128

function tokenize(source: string): Token[] | null {
  if (source.length > GENUI_LIMITS.maxExprChars) return null
  const tokens: Token[] = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++
      continue
    }
    if (
      (ch >= '0' && ch <= '9') ||
      (ch === '.' && source[i + 1] && source[i + 1]! >= '0' && source[i + 1]! <= '9')
    ) {
      const start = i
      let sawDot = false
      while (i < source.length) {
        const c = source[i]!
        if (c >= '0' && c <= '9') {
          i++
        } else if (c === '.' && !sawDot) {
          sawDot = true
          i++
        } else {
          break
        }
      }
      tokens.push({ kind: 'num', value: source.slice(start, i) })
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      i++
      let out = ''
      let closed = false
      while (i < source.length) {
        const c = source[i]!
        if (c === '\\' && i + 1 < source.length) {
          out += source[i + 1]!
          i += 2
          continue
        }
        if (c === quote) {
          closed = true
          i++
          break
        }
        out += c
        i++
      }
      if (!closed) return null
      tokens.push({ kind: 'str', value: out })
      continue
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      const start = i
      i++
      while (i < source.length) {
        const c = source[i]!
        if (
          (c >= 'a' && c <= 'z') ||
          (c >= 'A' && c <= 'Z') ||
          (c >= '0' && c <= '9') ||
          c === '_'
        ) {
          i++
        } else {
          break
        }
      }
      tokens.push({ kind: 'id', value: source.slice(start, i) })
      continue
    }
    const two = source.slice(i, i + 2)
    if (
      two === '==' ||
      two === '!=' ||
      two === '<=' ||
      two === '>=' ||
      two === '&&' ||
      two === '||'
    ) {
      tokens.push({ kind: 'op', value: two })
      i += 2
      continue
    }
    if (
      ch === '+' ||
      ch === '-' ||
      ch === '*' ||
      ch === '/' ||
      ch === '%' ||
      ch === '<' ||
      ch === '>' ||
      ch === '!'
    ) {
      tokens.push({ kind: 'op', value: ch })
      i++
      continue
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: ch })
      i++
      continue
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ch })
      i++
      continue
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ch })
      i++
      continue
    }
    if (ch === '?') {
      tokens.push({ kind: 'qmark', value: ch })
      i++
      continue
    }
    if (ch === ':') {
      tokens.push({ kind: 'colon', value: ch })
      i++
      continue
    }
    if (ch === '.') {
      tokens.push({ kind: 'dot', value: ch })
      i++
      continue
    }
    return null
  }
  tokens.push({ kind: 'eof', value: '' })
  return tokens
}

function toNum(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : 0
  }
  return 0
}

function isTruthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0
  return Boolean(v)
}

const SAFE_FUNCTIONS: Record<string, (...args: unknown[]) => unknown> = {
  round: (x, digits) => {
    const n = toNum(x)
    if (digits === undefined) return Math.round(n)
    const d = Math.max(0, Math.min(6, Math.trunc(toNum(digits))))
    const factor = 10 ** d
    return Math.round(n * factor) / factor
  },
  floor: (x) => Math.floor(toNum(x)),
  ceil: (x) => Math.ceil(toNum(x)),
  abs: (x) => Math.abs(toNum(x)),
  min: (...args) => (args.length === 0 ? 0 : Math.min(...args.map(toNum))),
  max: (...args) => (args.length === 0 ? 0 : Math.max(...args.map(toNum))),
  clamp: (x, lo, hi) => Math.min(toNum(hi), Math.max(toNum(lo), toNum(x))),
  count: (x) => (Array.isArray(x) ? x.length : typeof x === 'string' ? x.length : 0),
  len: (x) => (Array.isArray(x) ? x.length : typeof x === 'string' ? x.length : 0),
  includes: (target, item) =>
    Array.isArray(target)
      ? target.includes(item)
      : typeof target === 'string'
        ? target.includes(String(item ?? ''))
        : false,
  if: (cond, a, b) => (isTruthy(cond) ? a : b),
  sum: (...args) =>
    args.reduce<number>(
      (acc, item) =>
        acc +
        (Array.isArray(item) ? item.reduce<number>((s, el) => s + toNum(el), 0) : toNum(item)),
      0,
    ),
  formatNum: (x, digits) => {
    const n = toNum(x)
    const d = digits === undefined ? undefined : Math.max(0, Math.min(6, Math.trunc(toNum(digits))))
    return n.toLocaleString(
      'en-US',
      d === undefined ? undefined : { minimumFractionDigits: d, maximumFractionDigits: d },
    )
  },
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Evaluates a safe declarative expression against `state` using a pure recursive-descent parser.
 * Never uses `eval` or `new Function`. Returns `null` when the expression is invalid.
 */
export function evalGenUiExpr(expr: string, state: GenUiState): GenUiScalar | GenUiValue {
  const tokens = tokenize(expr.trim())
  if (!tokens) return null
  let pos = 0
  let steps = 0
  let failed = false

  const peek = (): Token => tokens[pos] ?? { kind: 'eof', value: '' }
  const consume = (): Token => tokens[pos++] ?? { kind: 'eof', value: '' }
  const fail = (): null => {
    failed = true
    return null
  }
  const step = (): boolean => {
    if (failed) return false
    if (++steps > MAX_EXPR_NODES) {
      failed = true
      return false
    }
    return true
  }

  function parseTernary(): unknown {
    if (!step()) return null
    const cond = parseOr()
    if (failed) return null
    if (peek().kind === 'qmark') {
      consume()
      const whenTrue = parseTernary()
      if (failed || peek().kind !== 'colon') return fail()
      consume()
      const whenFalse = parseTernary()
      if (failed) return null
      return isTruthy(cond) ? whenTrue : whenFalse
    }
    return cond
  }

  function parseOr(): unknown {
    let left = parseAnd()
    while (!failed && peek().kind === 'op' && peek().value === '||') {
      if (!step()) return null
      consume()
      const right = parseAnd()
      left = isTruthy(left) ? left : right
    }
    return left
  }

  function parseAnd(): unknown {
    let left = parseEquality()
    while (!failed && peek().kind === 'op' && peek().value === '&&') {
      if (!step()) return null
      consume()
      const right = parseEquality()
      left = isTruthy(left) ? right : left
    }
    return left
  }

  function parseEquality(): unknown {
    let left = parseComparison()
    while (!failed && peek().kind === 'op' && (peek().value === '==' || peek().value === '!=')) {
      if (!step()) return null
      const op = consume().value
      const right = parseComparison()
      left = op === '==' ? left === right : left !== right
    }
    return left
  }

  function parseComparison(): unknown {
    let left = parseAdditive()
    while (
      !failed &&
      peek().kind === 'op' &&
      (peek().value === '<' ||
        peek().value === '<=' ||
        peek().value === '>' ||
        peek().value === '>=')
    ) {
      if (!step()) return null
      const op = consume().value
      const right = parseAdditive()
      const a = toNum(left)
      const b = toNum(right)
      left = op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b
    }
    return left
  }

  function parseAdditive(): unknown {
    let left = parseMultiplicative()
    while (!failed && peek().kind === 'op' && (peek().value === '+' || peek().value === '-')) {
      if (!step()) return null
      const op = consume().value
      const right = parseMultiplicative()
      if (failed) return null
      if (op === '+' && (typeof left === 'string' || typeof right === 'string')) {
        left = `${left ?? ''}${right ?? ''}`
      } else {
        left = op === '+' ? toNum(left) + toNum(right) : toNum(left) - toNum(right)
      }
    }
    return left
  }

  function parseMultiplicative(): unknown {
    let left = parseUnary()
    while (
      !failed &&
      peek().kind === 'op' &&
      (peek().value === '*' || peek().value === '/' || peek().value === '%')
    ) {
      if (!step()) return null
      const op = consume().value
      const right = parseUnary()
      if (failed) return null
      const a = toNum(left)
      const b = toNum(right)
      if (op === '*') left = a * b
      else if (op === '/') left = b === 0 ? 0 : a / b
      else left = b === 0 ? 0 : a % b
    }
    return left
  }

  function parseUnary(): unknown {
    if (!step()) return null
    if (
      peek().kind === 'op' &&
      (peek().value === '-' || peek().value === '+' || peek().value === '!')
    ) {
      const op = consume().value
      const val = parseUnary()
      if (failed) return null
      if (op === '!') return !isTruthy(val)
      return op === '-' ? -toNum(val) : toNum(val)
    }
    return parsePrimary()
  }

  function parsePrimary(): unknown {
    if (!step()) return null
    const tok = peek()
    if (tok.kind === 'num') {
      consume()
      const n = Number(tok.value)
      return Number.isFinite(n) ? n : 0
    }
    if (tok.kind === 'str') {
      consume()
      return tok.value
    }
    if (tok.kind === 'lparen') {
      consume()
      const inner = parseTernary()
      if (failed || peek().kind !== 'rparen') return fail()
      consume()
      return inner
    }
    if (tok.kind === 'id') {
      consume()
      if (tok.value === 'true') return true
      if (tok.value === 'false') return false
      if (tok.value === 'null') return null
      // Function call
      if (peek().kind === 'lparen') {
        const fn = Object.hasOwn(SAFE_FUNCTIONS, tok.value) ? SAFE_FUNCTIONS[tok.value] : undefined
        if (!fn) return fail()
        consume()
        const args: unknown[] = []
        if (peek().kind !== 'rparen') {
          while (true) {
            args.push(parseTernary())
            if (failed) return null
            if (peek().kind === 'comma') {
              consume()
              continue
            }
            break
          }
        }
        if (peek().kind !== 'rparen') return fail()
        consume()
        return fn(...args)
      }
      if (FORBIDDEN_KEYS.has(tok.value)) return fail()
      // Support dotted state key or `.length` on array/string values.
      let key = tok.value
      let value: unknown = Object.hasOwn(state, key) ? state[key] : null
      while (peek().kind === 'dot') {
        consume()
        const prop = consume()
        if (prop.kind !== 'id' || FORBIDDEN_KEYS.has(prop.value)) return fail()
        if (prop.value === 'length' && (Array.isArray(value) || typeof value === 'string')) {
          value = value.length
          continue
        }
        key = `${key}.${prop.value}`
        value = Object.hasOwn(state, key) ? state[key] : null
      }
      return value
    }
    return fail()
  }

  const result = parseTernary()
  if (failed || peek().kind !== 'eof') return null
  if (typeof result === 'number') return Number.isFinite(result) ? result : 0
  if (typeof result === 'string' || typeof result === 'boolean' || result === null) return result
  if (Array.isArray(result) && result.every((item) => typeof item === 'string')) return result
  return null
}

/** Replaces `{{expr}}` tokens inside a template string using `evalGenUiExpr`. */
export function interpolateGenUiText(template: string, state: GenUiState): string {
  if (!template.includes('{{')) return template
  return template.replace(/\{\{([^}]{1,256})\}\}/g, (_match, raw: string) => {
    const value = evalGenUiExpr(raw, state)
    if (value === null || value === undefined) return ''
    if (Array.isArray(value)) return value.join(', ')
    return String(value)
  })
}

/** Evaluates a declarative visibility/disabled condition against `state`. */
export function evalGenUiCondition(cond: GenUiVisibleWhen | undefined, state: GenUiState): boolean {
  if (!cond) return true
  if (FORBIDDEN_KEYS.has(cond.key)) return false
  const val = Object.hasOwn(state, cond.key) ? state[cond.key] : null
  if (cond.eq !== undefined && val !== cond.eq) return false
  if (cond.neq !== undefined && val === cond.neq) return false
  if (cond.truthy !== undefined && isTruthy(val) !== cond.truthy) return false
  if (cond.in !== undefined && !cond.in.includes(val as GenUiScalar)) return false
  return true
}

// ============================================================================
// Strict allowlist validation (fail fast with actionable messages for agents)
// ============================================================================

export type GenUiValidationResult<T> = { ok: true; value: T } | { ok: false; error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTone(value: unknown): value is GenUiTone {
  return typeof value === 'string' && (GENUI_TONES as readonly string[]).includes(value)
}

function isScalar(value: unknown): value is GenUiScalar {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  )
}

function isGenUiValue(value: unknown): value is GenUiValue {
  if (isScalar(value)) return true
  return (
    Array.isArray(value) &&
    value.length <= GENUI_LIMITS.maxTableRows &&
    value.every((x) => typeof x === 'string')
  )
}

const UTF8_ENCODER = new TextEncoder()

function utf8Bytes(text: string): number {
  return UTF8_ENCODER.encode(text).length
}

function clampText(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

/** Validates and normalizes an initial or patched GenUI state object. */
export function validateGenUiState(input: unknown): GenUiValidationResult<GenUiState> {
  if (input === undefined || input === null) return { ok: true, value: {} }
  if (!isRecord(input)) return { ok: false, error: 'state must be a JSON object.' }
  const keys = Object.keys(input)
  if (keys.length > GENUI_LIMITS.maxStateKeys) {
    return { ok: false, error: `state may hold at most ${GENUI_LIMITS.maxStateKeys} keys.` }
  }
  const out: GenUiState = {}
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key) || !GENUI_KEY_PATTERN.test(key)) {
      return { ok: false, error: `Invalid state key ${JSON.stringify(key)}.` }
    }
    const val = input[key]
    if (!isGenUiValue(val)) {
      return {
        ok: false,
        error: `state.${key} must be a string, finite number, boolean, null, or string[].`,
      }
    }
    out[key] = typeof val === 'string' ? clampText(val, GENUI_LIMITS.maxTextChars) : val
  }
  if (utf8Bytes(JSON.stringify(out)) > GENUI_LIMITS.maxStateBytes) {
    return { ok: false, error: `state exceeds ${GENUI_LIMITS.maxStateBytes} bytes.` }
  }
  return { ok: true, value: out }
}

function parseCondition(
  raw: unknown,
  path: string,
): GenUiValidationResult<GenUiVisibleWhen | undefined> {
  if (raw === undefined) return { ok: true, value: undefined }
  if (!isRecord(raw) || typeof raw.key !== 'string' || !GENUI_KEY_PATTERN.test(raw.key)) {
    return { ok: false, error: `${path}.key must be a valid state key.` }
  }
  const cond: GenUiVisibleWhen = { key: raw.key }
  if (raw.eq !== undefined) {
    if (!isScalar(raw.eq)) return { ok: false, error: `${path}.eq must be a scalar value.` }
    cond.eq = raw.eq
  }
  if (raw.neq !== undefined) {
    if (!isScalar(raw.neq)) return { ok: false, error: `${path}.neq must be a scalar value.` }
    cond.neq = raw.neq
  }
  if (raw.truthy !== undefined) {
    if (typeof raw.truthy !== 'boolean')
      return { ok: false, error: `${path}.truthy must be a boolean.` }
    cond.truthy = raw.truthy
  }
  if (raw.in !== undefined) {
    if (
      !Array.isArray(raw.in) ||
      raw.in.length > GENUI_LIMITS.maxOptions ||
      !raw.in.every(isScalar)
    ) {
      return { ok: false, error: `${path}.in must be an array of scalar values.` }
    }
    cond.in = raw.in
  }
  return { ok: true, value: cond }
}

function parseOptions(raw: unknown, path: string): GenUiValidationResult<GenUiOption[]> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > GENUI_LIMITS.maxOptions) {
    return { ok: false, error: `${path} must have 1 to ${GENUI_LIMITS.maxOptions} options.` }
  }
  const out: GenUiOption[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!isRecord(item) || typeof item.value !== 'string' || typeof item.label !== 'string') {
      return { ok: false, error: `${path}[${i}] must have string value and label.` }
    }
    out.push({
      value: clampText(item.value, GENUI_LIMITS.maxLabelChars),
      label: clampText(item.label, GENUI_LIMITS.maxLabelChars),
      ...(typeof item.description === 'string'
        ? { description: clampText(item.description, GENUI_LIMITS.maxSubtitleChars) }
        : {}),
    })
  }
  return { ok: true, value: out }
}

function parseButton(raw: unknown, path: string): GenUiValidationResult<GenUiButtonNode> {
  if (!isRecord(raw)) return { ok: false, error: `${path} must be an object.` }
  if (typeof raw.actionId !== 'string' || !GENUI_KEY_PATTERN.test(raw.actionId)) {
    return { ok: false, error: `${path}.actionId must match ${GENUI_KEY_PATTERN}.` }
  }
  if (typeof raw.label !== 'string' || !raw.label.trim()) {
    return { ok: false, error: `${path}.label must be a non-empty string.` }
  }
  const vis = parseCondition(raw.visibleWhen, `${path}.visibleWhen`)
  if (!vis.ok) return vis
  const dis = parseCondition(raw.disabledWhen, `${path}.disabledWhen`)
  if (!dis.ok) return dis
  const variant = raw.variant
  if (
    variant !== undefined &&
    variant !== 'primary' &&
    variant !== 'subtle' &&
    variant !== 'ghost' &&
    variant !== 'danger'
  ) {
    return { ok: false, error: `${path}.variant must be primary, subtle, ghost, or danger.` }
  }
  const behavior = raw.behavior
  if (
    behavior !== undefined &&
    behavior !== 'submit' &&
    behavior !== 'reset' &&
    behavior !== 'copy'
  ) {
    return { ok: false, error: `${path}.behavior must be submit, reset, or copy.` }
  }
  return {
    ok: true,
    value: {
      type: 'button',
      ...(typeof raw.id === 'string' ? { id: clampText(raw.id, 64) } : {}),
      ...(vis.value ? { visibleWhen: vis.value } : {}),
      actionId: raw.actionId,
      label: clampText(raw.label.trim(), 80),
      ...(variant ? { variant } : {}),
      ...(behavior ? { behavior } : {}),
      ...(typeof raw.copyText === 'string'
        ? { copyText: clampText(raw.copyText, GENUI_LIMITS.maxTextChars) }
        : {}),
      ...(typeof raw.copyExpr === 'string'
        ? { copyExpr: clampText(raw.copyExpr, GENUI_LIMITS.maxExprChars) }
        : {}),
      ...(typeof raw.summaryTemplate === 'string'
        ? { summaryTemplate: clampText(raw.summaryTemplate, GENUI_LIMITS.maxSummaryChars) }
        : {}),
      ...(dis.value ? { disabledWhen: dis.value } : {}),
    },
  }
}

/** Validates a declarative Tier-1 `GenUiSpec` against the strict component allowlist and size caps. */
export function validateGenUiSpec(input: unknown): GenUiValidationResult<GenUiSpec> {
  if (!isRecord(input)) return { ok: false, error: 'spec must be a JSON object.' }
  if (utf8Bytes(JSON.stringify(input)) > GENUI_LIMITS.maxSpecBytes) {
    return { ok: false, error: `spec exceeds ${GENUI_LIMITS.maxSpecBytes} bytes.` }
  }
  if (!Array.isArray(input.body) || input.body.length === 0) {
    return { ok: false, error: 'spec.body must be a non-empty array of nodes.' }
  }
  let nodeCount = 0

  function parseNodeList(
    rawList: unknown,
    path: string,
    depth: number,
  ): GenUiValidationResult<GenUiNode[]> {
    if (!Array.isArray(rawList) || rawList.length > GENUI_LIMITS.maxChildren) {
      return {
        ok: false,
        error: `${path} must be an array with at most ${GENUI_LIMITS.maxChildren} items.`,
      }
    }
    const out: GenUiNode[] = []
    for (let i = 0; i < rawList.length; i++) {
      const parsed = parseNode(rawList[i], `${path}[${i}]`, depth)
      if (!parsed.ok) return parsed
      out.push(parsed.value)
    }
    return { ok: true, value: out }
  }

  function parseNode(raw: unknown, path: string, depth: number): GenUiValidationResult<GenUiNode> {
    if (depth > GENUI_LIMITS.maxDepth) {
      return { ok: false, error: `${path} exceeds max nesting depth ${GENUI_LIMITS.maxDepth}.` }
    }
    if (++nodeCount > GENUI_LIMITS.maxNodes) {
      return { ok: false, error: `spec exceeds max node count ${GENUI_LIMITS.maxNodes}.` }
    }
    if (!isRecord(raw) || typeof raw.type !== 'string') {
      return { ok: false, error: `${path} must be an object with a string type.` }
    }
    const vis = parseCondition(raw.visibleWhen, `${path}.visibleWhen`)
    if (!vis.ok) return vis
    const base: GenUiNodeBase = {
      ...(typeof raw.id === 'string' ? { id: clampText(raw.id, 64) } : {}),
      ...(vis.value ? { visibleWhen: vis.value } : {}),
    }

    switch (raw.type) {
      case 'stack': {
        const direction = raw.direction
        if (direction !== undefined && direction !== 'vertical' && direction !== 'horizontal') {
          return { ok: false, error: `${path}.direction must be vertical or horizontal.` }
        }
        const gap = raw.gap
        if (gap !== undefined && gap !== 'sm' && gap !== 'md' && gap !== 'lg') {
          return { ok: false, error: `${path}.gap must be sm, md, or lg.` }
        }
        const children = parseNodeList(raw.children, `${path}.children`, depth + 1)
        if (!children.ok) return children
        return {
          ok: true,
          value: {
            ...base,
            type: 'stack',
            ...(direction ? { direction } : {}),
            ...(gap ? { gap } : {}),
            children: children.value,
          },
        }
      }
      case 'grid': {
        const columns = raw.columns
        if (columns !== undefined && columns !== 2 && columns !== 3 && columns !== 4) {
          return { ok: false, error: `${path}.columns must be 2, 3, or 4.` }
        }
        const children = parseNodeList(raw.children, `${path}.children`, depth + 1)
        if (!children.ok) return children
        return {
          ok: true,
          value: {
            ...base,
            type: 'grid',
            ...(columns ? { columns } : {}),
            children: children.value,
          },
        }
      }
      case 'tabs': {
        if (
          !Array.isArray(raw.tabs) ||
          raw.tabs.length === 0 ||
          raw.tabs.length > GENUI_LIMITS.maxTabs
        ) {
          return {
            ok: false,
            error: `${path}.tabs must contain 1 to ${GENUI_LIMITS.maxTabs} tabs.`,
          }
        }
        const tabs: GenUiTabItem[] = []
        for (let i = 0; i < raw.tabs.length; i++) {
          const tab = raw.tabs[i]
          if (!isRecord(tab) || typeof tab.id !== 'string' || typeof tab.label !== 'string') {
            return { ok: false, error: `${path}.tabs[${i}] must have string id and label.` }
          }
          const children = parseNodeList(tab.children, `${path}.tabs[${i}].children`, depth + 1)
          if (!children.ok) return children
          tabs.push({
            id: clampText(tab.id, 64),
            label: clampText(tab.label, 60),
            children: children.value,
          })
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'tabs',
            ...(typeof raw.defaultTab === 'string'
              ? { defaultTab: clampText(raw.defaultTab, 64) }
              : {}),
            tabs,
          },
        }
      }
      case 'section': {
        if (typeof raw.title !== 'string' || !raw.title.trim()) {
          return { ok: false, error: `${path}.title must be a non-empty string.` }
        }
        const children = parseNodeList(raw.children, `${path}.children`, depth + 1)
        if (!children.ok) return children
        return {
          ok: true,
          value: {
            ...base,
            type: 'section',
            title: clampText(raw.title.trim(), GENUI_LIMITS.maxLabelChars),
            ...(typeof raw.subtitle === 'string'
              ? { subtitle: clampText(raw.subtitle, GENUI_LIMITS.maxSubtitleChars) }
              : {}),
            ...(typeof raw.collapsible === 'boolean' ? { collapsible: raw.collapsible } : {}),
            ...(typeof raw.defaultOpen === 'boolean' ? { defaultOpen: raw.defaultOpen } : {}),
            children: children.value,
          },
        }
      }
      case 'divider':
        return { ok: true, value: { ...base, type: 'divider' } }
      case 'text': {
        if (typeof raw.content !== 'string')
          return { ok: false, error: `${path}.content must be a string.` }
        const size = raw.size
        if (size !== undefined && size !== 'sm' && size !== 'md' && size !== 'lg') {
          return { ok: false, error: `${path}.size must be sm, md, or lg.` }
        }
        if (raw.tone !== undefined && !isTone(raw.tone)) {
          return { ok: false, error: `${path}.tone must be one of ${GENUI_TONES.join(', ')}.` }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'text',
            content: clampText(raw.content, GENUI_LIMITS.maxTextChars),
            ...(size ? { size } : {}),
            ...(raw.tone ? { tone: raw.tone } : {}),
            ...(typeof raw.mono === 'boolean' ? { mono: raw.mono } : {}),
          },
        }
      }
      case 'metric': {
        if (typeof raw.label !== 'string' || !raw.label.trim()) {
          return { ok: false, error: `${path}.label must be a non-empty string.` }
        }
        if (raw.deltaTone !== undefined && !isTone(raw.deltaTone)) {
          return { ok: false, error: `${path}.deltaTone is invalid.` }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'metric',
            label: clampText(raw.label.trim(), GENUI_LIMITS.maxLabelChars),
            ...(typeof raw.value === 'string' ||
            (typeof raw.value === 'number' && Number.isFinite(raw.value))
              ? { value: raw.value }
              : {}),
            ...(typeof raw.expr === 'string'
              ? { expr: clampText(raw.expr, GENUI_LIMITS.maxExprChars) }
              : {}),
            ...(typeof raw.prefix === 'string' ? { prefix: clampText(raw.prefix, 16) } : {}),
            ...(typeof raw.suffix === 'string' ? { suffix: clampText(raw.suffix, 32) } : {}),
            ...(typeof raw.precision === 'number' &&
            Number.isInteger(raw.precision) &&
            raw.precision >= 0 &&
            raw.precision <= 6
              ? { precision: raw.precision }
              : {}),
            ...(typeof raw.delta === 'string' ? { delta: clampText(raw.delta, 80) } : {}),
            ...(typeof raw.deltaExpr === 'string'
              ? { deltaExpr: clampText(raw.deltaExpr, GENUI_LIMITS.maxExprChars) }
              : {}),
            ...(raw.deltaTone ? { deltaTone: raw.deltaTone } : {}),
          },
        }
      }
      case 'badge': {
        if (typeof raw.text !== 'string' || !raw.text.trim()) {
          return { ok: false, error: `${path}.text must be a non-empty string.` }
        }
        if (raw.tone !== undefined && !isTone(raw.tone)) {
          return { ok: false, error: `${path}.tone is invalid.` }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'badge',
            text: clampText(raw.text.trim(), 60),
            ...(raw.tone ? { tone: raw.tone } : {}),
          },
        }
      }
      case 'progress': {
        if (raw.tone !== undefined && !isTone(raw.tone)) {
          return { ok: false, error: `${path}.tone is invalid.` }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'progress',
            ...(typeof raw.label === 'string'
              ? { label: clampText(raw.label, GENUI_LIMITS.maxLabelChars) }
              : {}),
            ...(typeof raw.value === 'number' && Number.isFinite(raw.value)
              ? { value: raw.value }
              : {}),
            ...(typeof raw.expr === 'string'
              ? { expr: clampText(raw.expr, GENUI_LIMITS.maxExprChars) }
              : {}),
            ...(typeof raw.max === 'number' && Number.isFinite(raw.max) && raw.max > 0
              ? { max: raw.max }
              : {}),
            ...(raw.tone ? { tone: raw.tone } : {}),
          },
        }
      }
      case 'kv': {
        if (
          !Array.isArray(raw.items) ||
          raw.items.length === 0 ||
          raw.items.length > GENUI_LIMITS.maxKvItems
        ) {
          return {
            ok: false,
            error: `${path}.items must have 1 to ${GENUI_LIMITS.maxKvItems} entries.`,
          }
        }
        const items: GenUiKvItem[] = []
        for (let i = 0; i < raw.items.length; i++) {
          const it = raw.items[i]
          if (!isRecord(it) || typeof it.label !== 'string') {
            return { ok: false, error: `${path}.items[${i}].label must be a string.` }
          }
          items.push({
            label: clampText(it.label, GENUI_LIMITS.maxLabelChars),
            ...(typeof it.value === 'string' ||
            (typeof it.value === 'number' && Number.isFinite(it.value))
              ? { value: it.value }
              : {}),
            ...(typeof it.expr === 'string'
              ? { expr: clampText(it.expr, GENUI_LIMITS.maxExprChars) }
              : {}),
            ...(typeof it.mono === 'boolean' ? { mono: it.mono } : {}),
          })
        }
        return { ok: true, value: { ...base, type: 'kv', items } }
      }
      case 'callout': {
        if (typeof raw.content !== 'string' || !raw.content.trim()) {
          return { ok: false, error: `${path}.content must be a non-empty string.` }
        }
        if (raw.tone !== undefined && !isTone(raw.tone)) {
          return { ok: false, error: `${path}.tone is invalid.` }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'callout',
            ...(typeof raw.title === 'string'
              ? { title: clampText(raw.title, GENUI_LIMITS.maxLabelChars) }
              : {}),
            content: clampText(raw.content, GENUI_LIMITS.maxTextChars),
            ...(raw.tone ? { tone: raw.tone } : {}),
          },
        }
      }
      case 'table': {
        if (
          !Array.isArray(raw.columns) ||
          raw.columns.length === 0 ||
          raw.columns.length > GENUI_LIMITS.maxTableColumns
        ) {
          return {
            ok: false,
            error: `${path}.columns must have 1 to ${GENUI_LIMITS.maxTableColumns} columns.`,
          }
        }
        const columns: GenUiTableColumn[] = []
        for (let i = 0; i < raw.columns.length; i++) {
          const c = raw.columns[i]
          if (!isRecord(c) || typeof c.key !== 'string' || typeof c.label !== 'string') {
            return { ok: false, error: `${path}.columns[${i}] must have string key and label.` }
          }
          columns.push({
            key: clampText(c.key, 64),
            label: clampText(c.label, 80),
            ...(typeof c.numeric === 'boolean' ? { numeric: c.numeric } : {}),
            ...(typeof c.sortable === 'boolean' ? { sortable: c.sortable } : {}),
            ...(typeof c.mono === 'boolean' ? { mono: c.mono } : {}),
          })
        }
        if (!Array.isArray(raw.rows) || raw.rows.length > GENUI_LIMITS.maxTableRows) {
          return {
            ok: false,
            error: `${path}.rows must be an array with at most ${GENUI_LIMITS.maxTableRows} rows.`,
          }
        }
        const rows: GenUiTableRow[] = []
        for (let i = 0; i < raw.rows.length; i++) {
          const r = raw.rows[i]
          if (!isRecord(r)) return { ok: false, error: `${path}.rows[${i}] must be an object.` }
          const id = typeof r.id === 'string' && r.id ? clampText(r.id, 128) : `row_${i}`
          const rowOut: GenUiTableRow = { id }
          for (const [k, v] of Object.entries(r)) {
            if (k === 'id' || FORBIDDEN_KEYS.has(k)) continue
            if (isScalar(v)) rowOut[k] = typeof v === 'string' ? clampText(v, 500) : v
          }
          rows.push(rowOut)
        }
        const filters: GenUiTableFilter[] = []
        if (raw.filters !== undefined) {
          if (!Array.isArray(raw.filters) || raw.filters.length > GENUI_LIMITS.maxTableFilters) {
            return {
              ok: false,
              error: `${path}.filters may have at most ${GENUI_LIMITS.maxTableFilters} items.`,
            }
          }
          for (let i = 0; i < raw.filters.length; i++) {
            const f = raw.filters[i]
            if (
              !isRecord(f) ||
              typeof f.label !== 'string' ||
              typeof f.key !== 'string' ||
              !isScalar(f.value)
            ) {
              return {
                ok: false,
                error: `${path}.filters[${i}] must have label, key, and scalar value.`,
              }
            }
            filters.push({
              label: clampText(f.label, 40),
              key: clampText(f.key, 64),
              value: f.value,
            })
          }
        }
        const selectable = raw.selectable
        if (
          selectable !== undefined &&
          selectable !== 'none' &&
          selectable !== 'single' &&
          selectable !== 'multi'
        ) {
          return { ok: false, error: `${path}.selectable must be none, single, or multi.` }
        }
        if (
          raw.bindSelection !== undefined &&
          (typeof raw.bindSelection !== 'string' || !GENUI_KEY_PATTERN.test(raw.bindSelection))
        ) {
          return { ok: false, error: `${path}.bindSelection must be a valid state key.` }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'table',
            columns,
            rows,
            ...(typeof raw.searchable === 'boolean' ? { searchable: raw.searchable } : {}),
            ...(typeof raw.searchPlaceholder === 'string'
              ? { searchPlaceholder: clampText(raw.searchPlaceholder, 80) }
              : {}),
            ...(filters.length > 0 ? { filters } : {}),
            ...(selectable ? { selectable } : {}),
            ...(typeof raw.bindSelection === 'string' ? { bindSelection: raw.bindSelection } : {}),
            ...(isRecord(raw.defaultSort) && typeof raw.defaultSort.key === 'string'
              ? {
                  defaultSort: {
                    key: clampText(raw.defaultSort.key, 64),
                    ...(typeof raw.defaultSort.desc === 'boolean'
                      ? { desc: raw.defaultSort.desc }
                      : {}),
                  },
                }
              : {}),
          },
        }
      }
      case 'chart': {
        if (raw.chartType !== 'bar' && raw.chartType !== 'line' && raw.chartType !== 'donut') {
          return { ok: false, error: `${path}.chartType must be bar, line, or donut.` }
        }
        if (
          !Array.isArray(raw.data) ||
          raw.data.length === 0 ||
          raw.data.length > GENUI_LIMITS.maxChartPoints
        ) {
          return {
            ok: false,
            error: `${path}.data must have 1 to ${GENUI_LIMITS.maxChartPoints} points.`,
          }
        }
        const data: GenUiChartPoint[] = []
        for (let i = 0; i < raw.data.length; i++) {
          const pt = raw.data[i]
          if (
            !isRecord(pt) ||
            typeof pt.label !== 'string' ||
            typeof pt.value !== 'number' ||
            !Number.isFinite(pt.value)
          ) {
            return {
              ok: false,
              error: `${path}.data[${i}] must have string label and finite numeric value.`,
            }
          }
          if (pt.tone !== undefined && !isTone(pt.tone)) {
            return { ok: false, error: `${path}.data[${i}].tone is invalid.` }
          }
          data.push({
            label: clampText(pt.label, 48),
            value: pt.value,
            ...(pt.tone ? { tone: pt.tone } : {}),
            ...(typeof pt.note === 'string' ? { note: clampText(pt.note, 120) } : {}),
          })
        }
        if (
          raw.bindSelected !== undefined &&
          (typeof raw.bindSelected !== 'string' || !GENUI_KEY_PATTERN.test(raw.bindSelected))
        ) {
          return { ok: false, error: `${path}.bindSelected must be a valid state key.` }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'chart',
            chartType: raw.chartType,
            data,
            ...(typeof raw.unit === 'string' ? { unit: clampText(raw.unit, 24) } : {}),
            ...(typeof raw.bindSelected === 'string' ? { bindSelected: raw.bindSelected } : {}),
            ...(typeof raw.height === 'number' && Number.isFinite(raw.height)
              ? { height: Math.max(140, Math.min(360, Math.round(raw.height))) }
              : {}),
          },
        }
      }
      case 'slider': {
        if (typeof raw.bind !== 'string' || !GENUI_KEY_PATTERN.test(raw.bind)) {
          return { ok: false, error: `${path}.bind must be a valid state key.` }
        }
        if (typeof raw.label !== 'string' || !raw.label.trim()) {
          return { ok: false, error: `${path}.label must be a non-empty string.` }
        }
        if (
          typeof raw.min !== 'number' ||
          typeof raw.max !== 'number' ||
          !Number.isFinite(raw.min) ||
          !Number.isFinite(raw.max) ||
          raw.max <= raw.min
        ) {
          return { ok: false, error: `${path}.min and max must be finite numbers with max > min.` }
        }
        const marks: { value: number; label: string }[] = []
        if (Array.isArray(raw.marks)) {
          for (const m of raw.marks.slice(0, 10)) {
            if (
              isRecord(m) &&
              typeof m.value === 'number' &&
              Number.isFinite(m.value) &&
              typeof m.label === 'string'
            ) {
              marks.push({ value: m.value, label: clampText(m.label, 32) })
            }
          }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'slider',
            bind: raw.bind,
            label: clampText(raw.label.trim(), GENUI_LIMITS.maxLabelChars),
            min: raw.min,
            max: raw.max,
            ...(typeof raw.step === 'number' && Number.isFinite(raw.step) && raw.step > 0
              ? { step: raw.step }
              : {}),
            ...(typeof raw.unit === 'string' ? { unit: clampText(raw.unit, 24) } : {}),
            ...(marks.length > 0 ? { marks } : {}),
          },
        }
      }
      case 'number_input': {
        if (typeof raw.bind !== 'string' || !GENUI_KEY_PATTERN.test(raw.bind)) {
          return { ok: false, error: `${path}.bind must be a valid state key.` }
        }
        if (typeof raw.label !== 'string' || !raw.label.trim()) {
          return { ok: false, error: `${path}.label must be a non-empty string.` }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'number_input',
            bind: raw.bind,
            label: clampText(raw.label.trim(), GENUI_LIMITS.maxLabelChars),
            ...(typeof raw.min === 'number' && Number.isFinite(raw.min) ? { min: raw.min } : {}),
            ...(typeof raw.max === 'number' && Number.isFinite(raw.max) ? { max: raw.max } : {}),
            ...(typeof raw.step === 'number' && Number.isFinite(raw.step) && raw.step > 0
              ? { step: raw.step }
              : {}),
            ...(typeof raw.unit === 'string' ? { unit: clampText(raw.unit, 24) } : {}),
            ...(typeof raw.placeholder === 'string'
              ? { placeholder: clampText(raw.placeholder, 80) }
              : {}),
          },
        }
      }
      case 'text_input': {
        if (typeof raw.bind !== 'string' || !GENUI_KEY_PATTERN.test(raw.bind)) {
          return { ok: false, error: `${path}.bind must be a valid state key.` }
        }
        if (typeof raw.label !== 'string' || !raw.label.trim()) {
          return { ok: false, error: `${path}.label must be a non-empty string.` }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'text_input',
            bind: raw.bind,
            label: clampText(raw.label.trim(), GENUI_LIMITS.maxLabelChars),
            ...(typeof raw.placeholder === 'string'
              ? { placeholder: clampText(raw.placeholder, 120) }
              : {}),
            ...(typeof raw.multiline === 'boolean' ? { multiline: raw.multiline } : {}),
            ...(typeof raw.maxLength === 'number' &&
            Number.isInteger(raw.maxLength) &&
            raw.maxLength > 0
              ? { maxLength: Math.min(raw.maxLength, GENUI_LIMITS.maxTextChars) }
              : {}),
          },
        }
      }
      case 'switch': {
        if (typeof raw.bind !== 'string' || !GENUI_KEY_PATTERN.test(raw.bind)) {
          return { ok: false, error: `${path}.bind must be a valid state key.` }
        }
        if (typeof raw.label !== 'string' || !raw.label.trim()) {
          return { ok: false, error: `${path}.label must be a non-empty string.` }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'switch',
            bind: raw.bind,
            label: clampText(raw.label.trim(), GENUI_LIMITS.maxLabelChars),
            ...(typeof raw.description === 'string'
              ? { description: clampText(raw.description, GENUI_LIMITS.maxSubtitleChars) }
              : {}),
          },
        }
      }
      case 'segmented': {
        if (typeof raw.bind !== 'string' || !GENUI_KEY_PATTERN.test(raw.bind)) {
          return { ok: false, error: `${path}.bind must be a valid state key.` }
        }
        const options = parseOptions(raw.options, `${path}.options`)
        if (!options.ok) return options
        return {
          ok: true,
          value: {
            ...base,
            type: 'segmented',
            bind: raw.bind,
            ...(typeof raw.label === 'string'
              ? { label: clampText(raw.label, GENUI_LIMITS.maxLabelChars) }
              : {}),
            options: options.value,
          },
        }
      }
      case 'select': {
        if (typeof raw.bind !== 'string' || !GENUI_KEY_PATTERN.test(raw.bind)) {
          return { ok: false, error: `${path}.bind must be a valid state key.` }
        }
        if (typeof raw.label !== 'string' || !raw.label.trim()) {
          return { ok: false, error: `${path}.label must be a non-empty string.` }
        }
        const options = parseOptions(raw.options, `${path}.options`)
        if (!options.ok) return options
        return {
          ok: true,
          value: {
            ...base,
            type: 'select',
            bind: raw.bind,
            label: clampText(raw.label.trim(), GENUI_LIMITS.maxLabelChars),
            options: options.value,
          },
        }
      }
      case 'radio_group': {
        if (typeof raw.bind !== 'string' || !GENUI_KEY_PATTERN.test(raw.bind)) {
          return { ok: false, error: `${path}.bind must be a valid state key.` }
        }
        const options = parseOptions(raw.options, `${path}.options`)
        if (!options.ok) return options
        const columns = raw.columns
        if (columns !== undefined && columns !== 1 && columns !== 2 && columns !== 3) {
          return { ok: false, error: `${path}.columns must be 1, 2, or 3.` }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'radio_group',
            bind: raw.bind,
            ...(typeof raw.label === 'string'
              ? { label: clampText(raw.label, GENUI_LIMITS.maxLabelChars) }
              : {}),
            options: options.value,
            ...(columns ? { columns } : {}),
          },
        }
      }
      case 'checkbox_group': {
        if (typeof raw.bind !== 'string' || !GENUI_KEY_PATTERN.test(raw.bind)) {
          return { ok: false, error: `${path}.bind must be a valid state key.` }
        }
        const options = parseOptions(raw.options, `${path}.options`)
        if (!options.ok) return options
        return {
          ok: true,
          value: {
            ...base,
            type: 'checkbox_group',
            bind: raw.bind,
            ...(typeof raw.label === 'string'
              ? { label: clampText(raw.label, GENUI_LIMITS.maxLabelChars) }
              : {}),
            options: options.value,
          },
        }
      }
      case 'date_picker': {
        if (typeof raw.bind !== 'string' || !GENUI_KEY_PATTERN.test(raw.bind)) {
          return { ok: false, error: `${path}.bind must be a valid state key.` }
        }
        if (typeof raw.label !== 'string' || !raw.label.trim()) {
          return { ok: false, error: `${path}.label must be a non-empty string.` }
        }
        return {
          ok: true,
          value: {
            ...base,
            type: 'date_picker',
            bind: raw.bind,
            label: clampText(raw.label.trim(), GENUI_LIMITS.maxLabelChars),
            ...(typeof raw.min === 'string' ? { min: clampText(raw.min, 20) } : {}),
            ...(typeof raw.max === 'string' ? { max: clampText(raw.max, 20) } : {}),
          },
        }
      }
      case 'button':
        return parseButton(raw, path)
      default:
        return {
          ok: false,
          error: `${path}.type ${JSON.stringify(raw.type)} is unsupported; allowed types: ${GENUI_NODE_TYPES.join(', ')}.`,
        }
    }
  }

  const body = parseNodeList(input.body, 'spec.body', 1)
  if (!body.ok) return body

  let footer: GenUiFooter | undefined
  if (input.footer !== undefined) {
    if (!isRecord(input.footer)) return { ok: false, error: 'spec.footer must be an object.' }
    let actions: GenUiButtonNode[] | undefined
    if (input.footer.actions !== undefined) {
      if (
        !Array.isArray(input.footer.actions) ||
        input.footer.actions.length > GENUI_LIMITS.maxFooterActions
      ) {
        return {
          ok: false,
          error: `spec.footer.actions may hold at most ${GENUI_LIMITS.maxFooterActions} buttons.`,
        }
      }
      actions = []
      for (let i = 0; i < input.footer.actions.length; i++) {
        const btn = parseButton(input.footer.actions[i], `spec.footer.actions[${i}]`)
        if (!btn.ok) return btn
        actions.push(btn.value)
      }
    }
    footer = {
      ...(typeof input.footer.summaryTemplate === 'string'
        ? { summaryTemplate: clampText(input.footer.summaryTemplate, GENUI_LIMITS.maxSummaryChars) }
        : {}),
      ...(actions ? { actions } : {}),
    }
  }

  return {
    ok: true,
    value: {
      format: GENUI_FORMAT,
      ...(typeof input.subtitle === 'string'
        ? { subtitle: clampText(input.subtitle, GENUI_LIMITS.maxSubtitleChars) }
        : {}),
      body: body.value,
      ...(footer ? { footer } : {}),
    },
  }
}

// ============================================================================
// Semantic passive-action notice (rendered as a quiet action row, never raw JSON bubble)
// ============================================================================

export interface GenUiActionNotice {
  entryId: string
  title: string
  action: string
  summary: string
  state: GenUiState
  payload?: Record<string, unknown>
}

const ACTION_NOTICE_HEADER =
  /^I submitted an action in GenUI card `([^`\n]+)` \(`([^`\n]+)`\): ([^\n]+)\n\n```json\n([\s\S]*?)\n```\s*$/

/** Formats a passive GenUI button submission as a prompt for the agent and quiet notice for clients. */
export function formatGenUiActionNotice(notice: GenUiActionNotice): string {
  const safeTitle = notice.title.replace(/[`\r\n]+/g, ' ').trim() || 'Interactive UI'
  const safeSummary = notice.summary.replace(/[\r\n]+/g, ' ').trim() || notice.action
  const body = JSON.stringify(
    {
      entryId: notice.entryId,
      action: notice.action,
      state: notice.state,
      ...(notice.payload ? { payload: notice.payload } : {}),
    },
    null,
    2,
  )
  return `I submitted an action in GenUI card \`${safeTitle}\` (\`${notice.entryId}\`): ${safeSummary}\n\n\`\`\`json\n${body}\n\`\`\``
}

/** Recognizes a passive GenUI submission message so threads draw a clean semantic action line. */
export function parseGenUiActionNotice(text: string): GenUiActionNotice | null {
  if (!text.startsWith('I submitted an action in GenUI card `')) return null
  const match = ACTION_NOTICE_HEADER.exec(text)
  if (!match) return null
  const [, title, entryId, summary, rawJson] = match
  try {
    const parsed = JSON.parse(rawJson!) as Record<string, unknown>
    if (!isRecord(parsed) || typeof parsed.action !== 'string') return null
    const state = isRecord(parsed.state) ? (parsed.state as GenUiState) : {}
    const payload = isRecord(parsed.payload) ? parsed.payload : undefined
    return {
      entryId: entryId!,
      title: title!,
      action: parsed.action,
      summary: summary!,
      state,
      ...(payload ? { payload } : {}),
    }
  } catch {
    return null
  }
}

/** Validates a Tier-2 inline HTML micro-app payload before storing or rendering it in a sandbox. */
export function validateGenUiHtml(input: unknown): GenUiValidationResult<string> {
  if (typeof input !== 'string' || input.trim() === '') {
    return { ok: false, error: 'html must be a non-empty UTF-8 HTML string.' }
  }
  if (utf8Bytes(input) > GENUI_LIMITS.maxHtmlBytes) {
    return {
      ok: false,
      error: `html exceeds ${GENUI_LIMITS.maxHtmlBytes} bytes (use create_artifact for larger pages).`,
    }
  }
  const forbidden = findForbiddenSandboxedResourceTag(input)
  if (forbidden === 'script') {
    return {
      ok: false,
      error:
        'External <script src="..."> tags are blocked in inline GenUI sandboxes; inline your JS/SVG/Canvas or use create_artifact.',
    }
  }
  if (forbidden === 'frame_or_object') {
    return {
      ok: false,
      error:
        'External frames, embeds, and objects (<iframe/frame/embed src>, <object data>) stay empty in offline sandboxes. Draw it inline with HTML/SVG/Canvas, or share the link in your reply.',
    }
  }
  return { ok: true, value: input }
}

/** Validates and clamps an optional initial height (in px) for Tier-2 inline HTML cards. */
export function validateGenUiHeight(input: unknown): GenUiValidationResult<number | undefined> {
  if (input === undefined) return { ok: true, value: undefined }
  if (typeof input !== 'number' || !Number.isFinite(input)) {
    return { ok: false, error: 'height must be a finite number in pixels.' }
  }
  const clamped = Math.max(
    GENUI_LIMITS.minHeightPx,
    Math.min(GENUI_LIMITS.maxHeightPx, Math.round(input)),
  )
  return { ok: true, value: clamped }
}

/** Escapes HTML special characters for safe static document assembly. */
function escapeHtmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export interface GenUiHostTheme {
  mode: 'light' | 'dark'
  vars: Record<string, string>
}

/** Clamps a GenUI iframe height while keeping subpixel precision to avoid DPI rounding jitter. */
export function clampGenUiHeight(height: number): number {
  const clamped = Math.max(GENUI_LIMITS.minHeightPx, Math.min(GENUI_LIMITS.maxHeightPx, height))
  return Math.round(clamped * 100) / 100
}

/** Builds the offline CSP `<meta>`, base styles, and `window.kettuGenUi` bridge `<script>`. */
export function buildGenUiBridgeScript(
  token: string,
  initialState: GenUiState,
  initialReadOnly: boolean,
  theme: GenUiHostTheme,
): string {
  const safeToken = safeInlineJson(token)
  const safeState = safeInlineJson(initialState)
  const safeTheme = safeInlineJson(theme)
  return `<meta http-equiv="Content-Security-Policy" content="${GENUI_SANDBOX_CSP}" />
<style data-kettu-genui-base>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; }
  html, body { margin: 0; padding: 0; background: transparent; color: var(--text-primary, inherit); font-size: 13px; line-height: 1.5; }
  *, *::before, *::after { box-sizing: border-box; }
</style>
<script>
(function () {
  var TOKEN = ${safeToken};
  var state = ${safeState};
  var readOnly = ${initialReadOnly ? 'true' : 'false'};
  var currentTheme = ${safeTheme};
  var stateListeners = [];
  var themeListeners = [];

  function applyTheme(t) {
    if (!t || typeof t !== 'object') return;
    currentTheme = t;
    document.documentElement.setAttribute('data-theme', t.mode === 'dark' ? 'dark' : 'light');
    document.documentElement.style.colorScheme = t.mode === 'dark' ? 'dark' : 'light';
    if (t.vars && typeof t.vars === 'object') {
      var keys = Object.keys(t.vars);
      for (var i = 0; i < keys.length; i++) {
        document.documentElement.style.setProperty(keys[i], String(t.vars[keys[i]]));
      }
    }
    api.theme = t.mode === 'dark' ? 'dark' : 'light';
  }

  function post(type, extra) {
    try {
      window.parent.postMessage(Object.assign({ channel: 'kettu-genui', token: TOKEN, type: type }, extra || {}), '*');
    } catch (_) {}
  }

  var api = {
    theme: currentTheme.mode === 'dark' ? 'dark' : 'light',
    readOnly: readOnly,
    state: Object.assign({}, state),
    getState: function () { return Object.assign({}, state); },
    setState: function (patch) {
      if (readOnly || !patch || typeof patch !== 'object' || Array.isArray(patch)) return;
      state = Object.assign({}, state, patch);
      api.state = Object.assign({}, state);
      post('saveState', { state: state });
    },
    submit: function (action, opts) {
      if (readOnly) return;
      var o = opts && typeof opts === 'object' ? opts : {};
      var nextState = o.state && typeof o.state === 'object' ? Object.assign({}, state, o.state) : state;
      state = nextState;
      api.state = Object.assign({}, state);
      post('submit', {
        action: typeof action === 'string' && action.trim() ? action.trim() : 'submit',
        label: typeof o.label === 'string' ? o.label : undefined,
        summary: typeof o.summary === 'string' ? o.summary : undefined,
        state: nextState,
        payload: o.payload && typeof o.payload === 'object' ? o.payload : undefined,
      });
    },
    dismiss: function () {
      if (readOnly) return;
      post('dismiss');
    },
    resize: function (height) {
      if (typeof height === 'number' && isFinite(height)) post('resize', { height: height });
    },
    onStateChange: function (fn) {
      if (typeof fn !== 'function') return function () {};
      stateListeners.push(fn);
      return function () { stateListeners = stateListeners.filter(function (f) { return f !== fn; }); };
    },
    onThemeChange: function (fn) {
      if (typeof fn !== 'function') return function () {};
      themeListeners.push(fn);
      return function () { themeListeners = themeListeners.filter(function (f) { return f !== fn; }); };
    },
  };

  window.kettuGenUi = api;
  applyTheme(currentTheme);

  window.addEventListener('message', function (ev) {
    var msg = ev.data;
    if (!msg || msg.channel !== 'kettu-genui-host' || msg.token !== TOKEN) return;
    if (msg.type === 'theme' && msg.theme) {
      applyTheme(msg.theme);
      for (var i = 0; i < themeListeners.length; i++) {
        try { themeListeners[i](api.theme, msg.theme.vars || {}); } catch (_) {}
      }
    } else if (msg.type === 'state' && msg.state && typeof msg.state === 'object') {
      state = Object.assign({}, msg.state);
      api.state = Object.assign({}, state);
      if (typeof msg.readOnly === 'boolean') {
        readOnly = msg.readOnly;
        api.readOnly = readOnly;
      }
      for (var j = 0; j < stateListeners.length; j++) {
        try { stateListeners[j](api.getState(), readOnly); } catch (_) {}
      }
    }
  });

  var lastHeight = 0;
  function reportHeight() {
    var body = document.body;
    if (!body) return;
    // Measure exact subpixel box height so 125%/150% DPI scaling does not oscillate between integers.
    var root = document.documentElement;
    var exact = Math.max(
      root ? root.getBoundingClientRect().height : 0,
      body.getBoundingClientRect().height
    );
    var scroll = body.scrollHeight;
    var raw = scroll > exact + 1 ? scroll : exact;
    if (!(raw > 0)) return;
    var h = Math.round(raw * 100) / 100;
    if (Math.abs(h - lastHeight) < 0.25) return;
    lastHeight = h;
    post('resize', { height: h });
  }

  window.addEventListener('DOMContentLoaded', function () {
    reportHeight();
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      new ResizeObserver(reportHeight).observe(document.body);
    }
  });
  window.addEventListener('load', reportHeight);${GENUI_WHEEL_BRIDGE_SCRIPT}
})();
</script>`
}

/** Assembles the strictly sandboxed `srcDoc` for a Tier-2 GenUI HTML micro-app. */
export function buildGenUiSandboxedSrcDoc(
  html: string,
  token: string,
  initialState: GenUiState,
  readOnly: boolean,
  theme: GenUiHostTheme,
): string {
  const bridge = buildGenUiBridgeScript(token, initialState, readOnly, theme)
  // Without a doctype Quirks mode stretches body to the iframe height, preventing shrink updates.
  const whole = /^\s*(?:<!--[^]*?-->\s*)*<!doctype\b/i.test(html)
    ? html
    : /^\s*(?:<!--[^]*?-->\s*)*<(?:html|head)\b/i.test(html)
      ? `<!doctype html>\n${html}`
      : html
  return injectSandboxedHtmlHead(whole, bridge)
}

/** Wraps an HTML preview option for `request_decision` with the offline sandbox CSP and base styles. */
export function wrapDecisionSandboxedHtml(html: string): string {
  const csp =
    `<meta http-equiv="Content-Security-Policy" content="${GENUI_SANDBOX_CSP}">` +
    '<style>:root{color-scheme:light}html,body{margin:0;padding:0;background:Canvas;color:CanvasText;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif;overflow:hidden}*,*::before,*::after{box-sizing:border-box}</style>'
  return injectSandboxedHtmlHead(html, csp, { fragmentHeadPrefix: '<meta charset="utf-8">' })
}

/**
 * Wraps an inline Tier-2 GenUI HTML payload (or a Tier-1 summary fallback) as a standalone
 * HTML document suitable for promotion into a versioned Kettu Artifact.
 */
export function buildGenUiStandaloneArtifactHtml(
  title: string,
  html: string | undefined,
  state: GenUiState,
  fallbackMarkdown?: string,
): string {
  const safeStateJson = safeInlineJson(state)
  const stateBootstrap =
    `<script>(function(){` +
    `var s=${safeStateJson};` +
    `window.kettuGenUi=window.kettuGenUi||{` +
    `theme:document.documentElement.dataset.theme==='dark'?'dark':'light',` +
    `readOnly:false,` +
    `state:Object.assign({},s),` +
    `getState:function(){return Object.assign({},s);},` +
    `setState:function(p){if(p&&typeof p==='object'){Object.assign(s,p);this.state=Object.assign({},s);}},` +
    `submit:function(){},dismiss:function(){},resize:function(){},` +
    `onStateChange:function(){return function(){};},onThemeChange:function(){return function(){};}` +
    `};` +
    `})();</script>`

  if (html && html.trim() !== '') {
    if (findDocumentHeadTarget(html) !== null) {
      return injectSandboxedHtmlHead(html, stateBootstrap)
    }
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtmlText(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; }
  body { margin: 0; padding: 20px; background: #ffffff; color: #1f1f1f; }
  @media (prefers-color-scheme: dark) { body { background: #141416; color: #ececef; } }
</style>
${stateBootstrap}
</head>
<body>
${html}
</body>
</html>`
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtmlText(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; }
  body { margin: 0 auto; max-width: 760px; padding: 28px 24px; line-height: 1.6; color: #242426; background: #ffffff; }
  pre { padding: 14px; border-radius: 10px; background: #f5f5f7; overflow: auto; font-size: 13px; }
  @media (prefers-color-scheme: dark) { body { background: #141416; color: #ececef; } pre { background: #1f1f23; } }
</style>
</head>
<body>
<h1>${escapeHtmlText(title)}</h1>
<pre>${escapeHtmlText(fallbackMarkdown ?? JSON.stringify(state, null, 2))}</pre>
</body>
</html>`
}

/** Builds a concise plain-text / Markdown summary for search indexing, export, and older clients. */
export function buildGenUiFallbackMarkdown(
  title: string,
  spec: GenUiSpec | undefined,
  state: GenUiState,
  submission?: GenUiSubmission,
): string {
  const lines: string[] = [`**${title}**`]
  if (spec?.subtitle) lines.push(spec.subtitle)
  if (submission) {
    lines.push(`Submitted (${submission.action}): ${submission.summary ?? JSON.stringify(state)}`)
  } else {
    const entries = Object.entries(state).slice(0, 8)
    if (entries.length > 0) {
      lines.push(
        entries
          .map(([k, v]) => `- ${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
          .join('\n'),
      )
    }
  }
  return lines.join('\n')
}
