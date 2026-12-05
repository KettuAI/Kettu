import { userFontStack } from '@shared/font-stack'
import { isFontFamilyName, USER_FONT_ROLES, type UserFonts } from '@shared/user-fonts'

/** Applies the user's primary and optional Chinese fonts onto `:root`. */
export function applyUserFonts(root: HTMLElement, fonts: UserFonts): void {
  for (const role of USER_FONT_ROLES) {
    const stack = userFontStack(role, fonts)
    if (stack) root.style.setProperty(`--user-${role}-face`, stack)
    else root.style.removeProperty(`--user-${role}-face`)
    const primary = fonts[role]
    if (primary && isFontFamilyName(primary)) root.setAttribute(`data-user-font-${role}`, '')
    else root.removeAttribute(`data-user-font-${role}`)
  }
}
