// The faces a user may pick, kept apart from the settings so a page can apply them without
// loading the rest of the settings' defaults.

export const MAX_FONT_FAMILY_CHARS = 100

/** The text the user may draw in a face of their own: the interface, replies and code. */
export const USER_FONT_ROLES = ['ui', 'prose', 'code'] as const
export type UserFontRole = (typeof USER_FONT_ROLES)[number]
export type UserCjkFontKey = `${UserFontRole}Cjk`
export const USER_FONT_KEYS = ['ui', 'prose', 'code', 'uiCjk', 'proseCjk', 'codeCjk'] as const
export type UserFontKey = (typeof USER_FONT_KEYS)[number]

/** The optional Chinese font key paired with a text role. */
export function cjkFontKey(role: UserFontRole): UserCjkFontKey {
  return `${role}Cjk`
}

/**
 * Faces installed on the computer by role, each drawn before the theme's fallback. An optional
 * `<role>Cjk` face follows the primary face for Chinese glyphs before falling back to the system.
 */
export type UserFonts = Partial<Record<UserFontKey, string>>

/** One face name, safe to put in quotes in a CSS font stack: no quotes, separators or controls. */
export function isFontFamilyName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_FONT_FAMILY_CHARS &&
    value === value.trim() &&
    !/[\p{Cc}"'`\\;,{}()<>]/u.test(value)
  )
}
