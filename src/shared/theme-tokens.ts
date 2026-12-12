// Non-color theme value tokens and their validation bounds; populated alongside the CSS tokens.

export type ThemeTokenSpec =
  | { kind: 'length'; min: number; max: number; default: number } // px
  | { kind: 'number'; min: number; max: number; default: number }
  | { kind: 'enum'; values: readonly string[]; default: string }
  | { kind: 'shadow'; default: string }

export const THEME_VALUE_TOKENS: Readonly<Record<string, ThemeTokenSpec>> = {}
