// Pure helpers and field specifications for the shared select-or-type number field in Settings.

import { AUTOFIX_FAILURES_MAX, AUTOFIX_FAILURES_MIN, AUTOFIX_MAX_FAILURES } from './autofix'
import {
  BOT_GLOBAL_CONCURRENT_MAX,
  BOT_GLOBAL_CONCURRENT_MIN,
  BOT_WEBHOOK_CALLS_PER_MINUTE_MAX,
} from './bots'
import {
  CODE_SIZE_MAX,
  CODE_SIZE_MIN,
  CODE_SIZE_PRESETS,
  DEFAULT_CODE_SIZE,
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_TEXT_SIZE,
  DEFAULT_ZOOM_PERCENT,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_FONT_SIZE_PRESETS,
  TEXT_SIZE_MAX,
  TEXT_SIZE_MIN,
  TEXT_SIZE_PRESETS,
  DEFAULT_UI_SIZE,
  UI_SIZE_MAX,
  UI_SIZE_MIN,
  UI_SIZE_PRESETS,
  ZOOM_PERCENT_MAX,
  ZOOM_PERCENT_MIN,
  ZOOM_PRESET_PERCENTS,
} from './settings'
import { STARTED_LIMIT_MAX, STARTED_LIMIT_MIN, type StartedLimitKey } from './started-sessions'
import { DEFAULT_WORKING_STEPS, WORKING_STEP_LIMITS } from './workflow'

/** Every select-or-type number field lists all presets at once without a scrollbar (<= 10 items). */
export const MAX_NUMBER_FIELD_PRESETS = 10

export interface NumberFieldSpec {
  readonly min: number
  readonly max: number
  /** Numeric preset choices in menu order (excluding the leading empty/"No limit" item). */
  readonly presets: readonly number[]
  /** Default value marked Default in the menu; null means "No limit" is the default. */
  readonly defaultValue: number | null
  /** Optional unit shown right after the number (e.g. 'px', '%'). */
  readonly unit?: string
  /** When true, an empty input or picking the first preset clears the value to null ("No limit"). */
  readonly allowEmpty?: boolean
}

export interface NumberFieldMenuItem {
  readonly value: number | null
  readonly label: string
  readonly isDefault: boolean
}

export type NumberFieldCommitResult =
  | { status: 'commit'; value: number | null; changed: boolean }
  | { status: 'revert' }
  | { status: 'invalid' }

export type NumberFieldSubmitResult =
  | { status: 'commit'; value: number | null; changed: boolean; showRangeHint: false }
  | { status: 'revert'; value: number | null; showRangeHint: boolean }

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Formats a numeric setting consistently for both the input display and preset menu items. */
export function formatNumberValue(
  value: number | null,
  options: { unit?: string; emptyLabel?: string } = {},
): string {
  if (value === null) return options.emptyLabel ?? ''
  return options.unit ? `${value} ${options.unit}` : String(value)
}

/** Formats the allowed range with its unit (e.g. "12–16 px", "50–200%", or "1–12"). */
export function formatNumberFieldRange(
  spec: Pick<NumberFieldSpec, 'min' | 'max' | 'unit'>,
): string {
  const bounds = `${spec.min}\u2013${spec.max}`
  if (!spec.unit) return bounds
  return spec.unit === '%' ? `${bounds}%` : `${bounds} ${spec.unit}`
}

/** Whether typed input already ends with the field's unit so the inline unit overlay hides. */
export function hasTrailingUnit(raw: string, unit: string | undefined): boolean {
  if (!unit) return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  return new RegExp(`${escapeRegExp(unit)}$`, 'i').test(trimmed)
}

/** Strips an optional matching trailing unit suffix from typed or pasted input. */
function stripMatchingUnit(trimmed: string, unit: string | undefined): string {
  if (!unit) return trimmed
  const match = new RegExp(`^(.+?)\\s*${escapeRegExp(unit)}$`, 'i').exec(trimmed)
  return match ? match[1]!.trim() : trimmed
}

/** Parses a whole integer within `[spec.min, spec.max]`, allowing an optional matching unit suffix. */
export function parseNumberFieldText(
  raw: string,
  spec: Pick<NumberFieldSpec, 'min' | 'max' | 'unit'>,
): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const body = stripMatchingUnit(trimmed, spec.unit)
  if (!/^\d+$/.test(body)) return null
  const value = Number(body)
  if (!Number.isSafeInteger(value) || value < spec.min || value > spec.max) return null
  return value
}

/**
 * Whether an in-progress typed string can still become an in-range whole number by typing more
 * digits, avoiding false red flashes while the user types multi-digit values like `125` in `50-200`.
 */
export function isPartialNumberPrefix(
  raw: string,
  spec: Pick<NumberFieldSpec, 'min' | 'max' | 'unit'>,
): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return true
  const body = stripMatchingUnit(trimmed, spec.unit)
  if (!/^\d+$/.test(body)) return false
  if (body.length > 1 && body.startsWith('0')) return false
  const value = Number(body)
  if (!Number.isSafeInteger(value)) return false
  if (value === 0) return spec.min <= 0
  if (value >= spec.min && value <= spec.max) return true
  if (value > spec.max) return false
  let low = value
  let high = value
  while (low <= spec.max) {
    if (high >= spec.min && low <= spec.max) return true
    low = low * 10
    high = high * 10 + 9
  }
  return false
}

/**
 * Whether the input should display its red invalid state. Once submitted via Enter or blur, any
 * non-empty out-of-range input turns red; while typing, impossible prefixes turn red immediately.
 */
export function isNumberFieldDraftInvalid(
  draft: string | null,
  submitted: boolean,
  spec: Pick<NumberFieldSpec, 'min' | 'max' | 'unit' | 'allowEmpty'>,
): boolean {
  if (draft === null) return false
  const trimmed = draft.trim()
  if (trimmed === '') return false
  if (parseNumberFieldText(draft, spec) !== null) return false
  if (submitted) return true
  return !isPartialNumberPrefix(draft, spec)
}

/** Resolves an Enter or blur submission without saving out-of-range values. */
export function resolveNumberFieldCommit(
  draft: string,
  current: number | null,
  spec: Pick<NumberFieldSpec, 'min' | 'max' | 'unit' | 'allowEmpty'>,
): NumberFieldCommitResult {
  const trimmed = draft.trim()
  if (trimmed === '') {
    if (spec.allowEmpty) {
      return { status: 'commit', value: null, changed: current !== null }
    }
    return { status: 'revert' }
  }
  const parsed = parseNumberFieldText(draft, spec)
  if (parsed === null) return { status: 'invalid' }
  return { status: 'commit', value: parsed, changed: parsed !== current }
}

/**
 * Resolves an Enter or blur submission for the UI: valid values commit, empty required fields
 * revert silently, and out-of-range or malformed inputs revert to the active value while showing
 * the allowed range hint.
 */
export function resolveNumberFieldSubmit(
  draft: string,
  current: number | null,
  spec: Pick<NumberFieldSpec, 'min' | 'max' | 'unit' | 'allowEmpty'>,
): NumberFieldSubmitResult {
  const result = resolveNumberFieldCommit(draft, current, spec)
  if (result.status === 'commit') {
    return {
      status: 'commit',
      value: result.value,
      changed: result.changed,
      showRangeHint: false,
    }
  }
  return {
    status: 'revert',
    value: current,
    showRangeHint: result.status === 'invalid',
  }
}

/** Builds the ordered menu items (optional "No limit" first, followed by formatted presets). */
export function buildNumberFieldMenuItems(
  spec: NumberFieldSpec,
  emptyLabel = '',
): NumberFieldMenuItem[] {
  const items: NumberFieldMenuItem[] = []
  if (spec.allowEmpty) {
    items.push({
      value: null,
      label: emptyLabel,
      isDefault: spec.defaultValue === null,
    })
  }
  for (const preset of spec.presets) {
    items.push({
      value: preset,
      label: formatNumberValue(preset, { unit: spec.unit }),
      isDefault: spec.defaultValue === preset,
    })
  }
  return items
}

export const ZOOM_NUMBER_FIELD: NumberFieldSpec = {
  min: ZOOM_PERCENT_MIN,
  max: ZOOM_PERCENT_MAX,
  defaultValue: DEFAULT_ZOOM_PERCENT,
  unit: '%',
  presets: ZOOM_PRESET_PERCENTS,
}

export const UI_SIZE_NUMBER_FIELD: NumberFieldSpec = {
  min: UI_SIZE_MIN,
  max: UI_SIZE_MAX,
  defaultValue: DEFAULT_UI_SIZE,
  unit: 'px',
  presets: UI_SIZE_PRESETS,
}

export const TEXT_SIZE_NUMBER_FIELD: NumberFieldSpec = {
  min: TEXT_SIZE_MIN,
  max: TEXT_SIZE_MAX,
  defaultValue: DEFAULT_TEXT_SIZE,
  unit: 'px',
  presets: TEXT_SIZE_PRESETS,
}

export const CODE_SIZE_NUMBER_FIELD: NumberFieldSpec = {
  min: CODE_SIZE_MIN,
  max: CODE_SIZE_MAX,
  defaultValue: DEFAULT_CODE_SIZE,
  unit: 'px',
  presets: CODE_SIZE_PRESETS,
}

export const TERMINAL_SIZE_NUMBER_FIELD: NumberFieldSpec = {
  min: TERMINAL_FONT_SIZE_MIN,
  max: TERMINAL_FONT_SIZE_MAX,
  defaultValue: DEFAULT_TERMINAL_FONT_SIZE,
  unit: 'px',
  presets: TERMINAL_FONT_SIZE_PRESETS,
}

export const STARTED_LIMIT_NUMBER_FIELDS: Readonly<Record<StartedLimitKey, NumberFieldSpec>> = {
  working: {
    min: STARTED_LIMIT_MIN,
    max: STARTED_LIMIT_MAX,
    defaultValue: null,
    allowEmpty: true,
    presets: [1, 2, 3, 4, 5, 8, 10],
  },
  reports: {
    min: STARTED_LIMIT_MIN,
    max: STARTED_LIMIT_MAX,
    defaultValue: null,
    allowEmpty: true,
    presets: [1, 2, 3, 5, 10, 20],
  },
  unarchived: {
    min: STARTED_LIMIT_MIN,
    max: STARTED_LIMIT_MAX,
    defaultValue: null,
    allowEmpty: true,
    presets: [5, 10, 20, 30, 50, 100],
  },
}

export const BOT_CONCURRENT_NUMBER_FIELD: NumberFieldSpec = {
  min: BOT_GLOBAL_CONCURRENT_MIN,
  max: BOT_GLOBAL_CONCURRENT_MAX,
  defaultValue: null,
  allowEmpty: true,
  presets: [1, 2, 3, 5, 8, 10],
}

export const WEBHOOK_CALLS_NUMBER_FIELD: NumberFieldSpec = {
  min: 1,
  max: BOT_WEBHOOK_CALLS_PER_MINUTE_MAX,
  defaultValue: null,
  allowEmpty: true,
  presets: [10, 30, 60, 120, 600],
}

export const WORKFLOW_STEPS_NUMBER_FIELD: NumberFieldSpec = {
  min: WORKING_STEP_LIMITS[0],
  max: WORKING_STEP_LIMITS[WORKING_STEP_LIMITS.length - 1],
  defaultValue: DEFAULT_WORKING_STEPS,
  presets: [1, 2, 3, 4, 6, 8, 10, 12],
}

export const AUTOFIX_FAILURES_NUMBER_FIELD: NumberFieldSpec = {
  min: AUTOFIX_FAILURES_MIN,
  max: AUTOFIX_FAILURES_MAX,
  defaultValue: AUTOFIX_MAX_FAILURES,
  presets: [1, 2, 3, 5, 10, 20],
}

/** All Settings number-field specs, exported for invariant tests (preset count, bounds, defaults). */
export const ALL_SETTINGS_NUMBER_FIELDS: Readonly<Record<string, NumberFieldSpec>> = {
  zoom: ZOOM_NUMBER_FIELD,
  uiSize: UI_SIZE_NUMBER_FIELD,
  textSize: TEXT_SIZE_NUMBER_FIELD,
  codeSize: CODE_SIZE_NUMBER_FIELD,
  terminalSize: TERMINAL_SIZE_NUMBER_FIELD,
  startedWorking: STARTED_LIMIT_NUMBER_FIELDS.working,
  startedReports: STARTED_LIMIT_NUMBER_FIELDS.reports,
  startedUnarchived: STARTED_LIMIT_NUMBER_FIELDS.unarchived,
  botConcurrent: BOT_CONCURRENT_NUMBER_FIELD,
  webhookCalls: WEBHOOK_CALLS_NUMBER_FIELD,
  workflowSteps: WORKFLOW_STEPS_NUMBER_FIELD,
  autoFixFailures: AUTOFIX_FAILURES_NUMBER_FIELD,
}
