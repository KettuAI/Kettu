// Shared numeric input parsing, live-edit, commit, and step helpers for artifact geometry fields
// and inline GenUI number inputs.

export interface NumericBounds {
  min?: number
  max?: number
}

function clampToBounds(value: number, bounds?: NumericBounds): number {
  let out = value
  if (bounds?.min !== undefined) out = Math.max(bounds.min, out)
  if (bounds?.max !== undefined) out = Math.min(bounds.max, out)
  return out === 0 ? 0 : out
}

/**
 * Parses a numeric input string strictly: returns `null` for empty, whitespace-only, or
 * non-finite text instead of letting `Number('')` coerce to `0`.
 */
export function parseFiniteNumber(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) return null
  return parsed === 0 ? 0 : parsed
}

/**
 * Resolves a committed integer geometry field (such as X, Y, width, or height): restores
 * `Math.round(fallback)` when `raw` is empty, whitespace-only, or not a finite number; otherwise
 * rounds `raw` and optionally clamps it within `bounds`.
 */
export function resolveGeometryNumber(
  raw: string,
  fallback: number,
  bounds?: NumericBounds,
): { value: number; text: string; changed: boolean } {
  const fallbackRounded = Math.round(fallback) || 0
  const parsed = parseFiniteNumber(raw)
  if (parsed === null) {
    return { value: fallbackRounded, text: String(fallbackRounded), changed: false }
  }
  const rounded = Math.round(parsed) || 0
  const value = clampToBounds(rounded, bounds)
  return { value, text: String(value), changed: value !== fallbackRounded }
}

/**
 * Parses a number while the user is typing: returns the numeric value only when `raw` is a
 * complete finite number already within `bounds`, so blank text, a lone `-`, or intermediate
 * out-of-range digits (like `"5"` on the way to `"50"` when `min: 10`) are never clamped live.
 */
export function parseLiveNumber(raw: string, bounds?: NumericBounds): number | null {
  const parsed = parseFiniteNumber(raw)
  if (parsed === null) return null
  if (bounds?.min !== undefined && parsed < bounds.min) return null
  if (bounds?.max !== undefined && parsed > bounds.max) return null
  return parsed
}

/**
 * Commits a numeric input string on blur, Enter, or form submission: clamps valid finite numbers
 * into `bounds`, and restores `fallback` when `raw` is blank or not a finite number.
 */
export function commitNumberInput(
  raw: string,
  fallback: number,
  bounds?: NumericBounds,
): { value: number; valid: boolean } {
  const parsed = parseFiniteNumber(raw)
  if (parsed === null) {
    return { value: fallback === 0 ? 0 : fallback, valid: false }
  }
  return { value: clampToBounds(parsed, bounds), valid: true }
}

function stepDecimals(value: number): number {
  const text = String(value)
  const exp = /e-(\d+)$/i.exec(text)
  if (exp) return Math.min(8, Number(exp[1]))
  const dot = text.indexOf('.')
  return dot < 0 ? 0 : Math.min(8, text.length - dot - 1)
}

/**
 * Steps a numeric input string by `direction * step`, clamping to `bounds` and avoiding binary
 * floating-point drift on fractional steps.
 */
export function stepNumberInput(
  raw: string,
  direction: 1 | -1,
  step: number,
  fallback: number,
  bounds?: NumericBounds,
): number {
  const parsed = parseFiniteNumber(raw)
  const base = parsed ?? fallback
  const rawNext = base + direction * step
  const decimals = Math.max(stepDecimals(step), stepDecimals(base))
  const clean = decimals > 0 ? Number(rawNext.toFixed(decimals)) : rawNext
  return clampToBounds(clean, bounds)
}
