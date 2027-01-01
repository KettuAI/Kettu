// What a page's own dialog says, cut to what the pane shows of it.

import { BROWSER_DIALOG_LIMITS, isBrowserDialogType, type BrowserDialogType } from '@shared/browser'

export function normalizeDialogType(value: unknown): BrowserDialogType {
  return isBrowserDialogType(value) ? value : 'alert'
}

export function clampDialogText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return value.length > max ? value.slice(0, max) : value
}

export function normalizeDialogUrl(value: unknown, fallback: string | null): string | null {
  if (typeof value === 'string' && value.length > 0) {
    return value.slice(0, BROWSER_DIALOG_LIMITS.url)
  }
  return fallback ? fallback.slice(0, BROWSER_DIALOG_LIMITS.url) : null
}
