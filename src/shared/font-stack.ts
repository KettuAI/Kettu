import { cjkFontKey, isFontFamilyName, type UserFontRole, type UserFonts } from './user-fonts'

/**
 * Quotes a single font family name for a CSS font-family list, escaping backslashes and double
 * quotes so names with spaces or special characters remain syntactically valid and safe.
 */
export function quoteFontFamily(family: string): string {
  return `"${family.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** The name Settings offers for the Inter that Kettu ships, and the family its files load under. */
export const BUNDLED_INTER = 'Inter'
const BUNDLED_INTER_FAMILY = 'Inter Variable'

/** The chosen face in quotes; Inter falls back to Kettu's own copy where it is not installed. */
function chosenFace(family: string): string {
  const quoted = quoteFontFamily(family)
  return family === BUNDLED_INTER ? `${quoted}, ${quoteFontFamily(BUNDLED_INTER_FAMILY)}` : quoted
}

/** Places a single user-chosen face ahead of a fallback stack, or returns the fallback as-is. */
export function fontStack(family: string | undefined, fallback: string): string {
  return family ? `${chosenFace(family)}, ${fallback}` : fallback
}

/**
 * Builds the CSS custom property value for `--user-<role>-face`, or returns null when neither a
 * primary face nor an optional Chinese face is configured (preserving the theme stack unchanged).
 *
 * Ordering:
 * - Primary only: `"<primary>", var(--user-<role>-fallback)` so when the user explicitly sets a
 *   non-default primary font without a custom Chinese face, CJK glyphs fall back to the neutral
 *   system Chinese stack instead of a theme's stylized stack (such as Paper's `source-serif-4`).
 * - Primary + Chinese: `"<primary>", "<cjk>", var(--user-<role>-fallback)` so Latin/digits use the
 *   primary face, CJK glyphs use the chosen Chinese face, and remaining glyphs fall back cleanly.
 * - Chinese only: `var(--theme-<role>-latin), "<cjk>", var(--theme-<role>-face)` so the theme's
 *   Latin face still draws ASCII/digits while the chosen Chinese face precedes `Platform Chinese`
 *   and `system-ui` (avoiding Chromium's `system-ui` cascade intercepting Chinese glyphs).
 */
export function userFontStack(role: UserFontRole, fonts: UserFonts): string | null {
  const rawPrimary = fonts[role]
  const rawCjk = fonts[cjkFontKey(role)]
  const primary = rawPrimary && isFontFamilyName(rawPrimary) ? rawPrimary : undefined
  const cjk = rawCjk && isFontFamilyName(rawCjk) ? rawCjk : undefined
  if (!primary && !cjk) return null
  if (primary && cjk) {
    return `${chosenFace(primary)}, ${quoteFontFamily(cjk)}, var(--user-${role}-fallback)`
  }
  if (primary) {
    return `${chosenFace(primary)}, var(--user-${role}-fallback)`
  }
  return `var(--theme-${role}-latin), ${quoteFontFamily(cjk!)}, var(--theme-${role}-face)`
}
