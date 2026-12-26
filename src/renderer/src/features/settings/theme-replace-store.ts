import { create } from 'zustand'
import type { ThemeInstallResult } from '@shared/themes'

export type Conflict = Extract<ThemeInstallResult, { status: 'conflict' }>

export interface ThemeReplaceRequest {
  conflict: Conflict
  open: boolean
  onReplace: (token: string) => void
}

export const useThemeReplaceStore = create<{ request: ThemeReplaceRequest | null }>(() => ({
  request: null,
}))

/** Opens the app-level theme replace confirmation dialog for flows whose caller may unmount. */
export function requestThemeReplace(conflict: Conflict, onReplace: (token: string) => void): void {
  let settled = false
  useThemeReplaceStore.setState({
    request: {
      conflict,
      open: true,
      onReplace: (token) => {
        if (settled) return
        settled = true
        onReplace(token)
      },
    },
  })
}

/** Closes the app-level theme replace dialog while keeping its content during the exit transition. */
export function closeThemeReplace(): void {
  useThemeReplaceStore.setState((s) => (s.request ? { request: { ...s.request, open: false } } : s))
}
