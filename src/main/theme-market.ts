// What the Marketplace says of a theme before any of its files is there: why it cannot be had, and
// whether the files its version lists are ones a theme may have.

import type { MarketFailure, VersionFile } from '@shared/market-publish'
import { safeThemePackagePath } from '@shared/theme-css'
import {
  THEME_PACKAGE_MAX_BYTES,
  THEME_PACKAGE_MAX_FILES,
  type ThemeFileError,
  type ThemeMarketplaceInstallError,
} from '@shared/themes'

const SHA256 = /^[0-9a-f]{64}$/

export function mapMarketFailure(
  failure: MarketFailure,
  signedIn = true,
): ThemeMarketplaceInstallError {
  if (failure.code === 'taken_down') return { code: 'taken-down' }
  if (failure.code === 'signed_out' || failure.code === 'unauthorized' || failure.status === 401) {
    return { code: 'signed-out' }
  }
  if (failure.code === 'not_found' || failure.status === 404) {
    return signedIn ? { code: 'not-found' } : { code: 'signed-out' }
  }
  return { code: 'unreachable' }
}

export function validateVersionFileList(files: readonly VersionFile[]): ThemeFileError | null {
  if (files.length === 0) return { code: 'not-package', file: 'theme.json', line: 1 }
  if (files.length > THEME_PACKAGE_MAX_FILES) {
    return { code: 'too-large', file: files[0]!.path, line: 1 }
  }
  let total = 0
  const seen = new Set<string>()
  for (const file of files) {
    if (!safeThemePackagePath(file.path)) {
      return { code: 'unsafe-path', file: file.path.slice(0, 200), line: 1 }
    }
    const key = file.path.normalize('NFC').toLowerCase()
    if (seen.has(key)) return { code: 'unsafe-path', file: file.path, line: 1 }
    seen.add(key)
    if (file.size < 0 || total + file.size > THEME_PACKAGE_MAX_BYTES) {
      return { code: 'too-large', file: file.path, line: 1 }
    }
    if (!SHA256.test(file.sha256.toLowerCase())) {
      return { code: 'not-package', file: file.path, line: 1 }
    }
    total += file.size
  }
  return null
}
