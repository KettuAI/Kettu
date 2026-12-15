// Pure normalization for Windows URL-style drive pathnames (e.g. `/C:/Users/...`, `/C%3A/...`)
// reported by ACP agents or persisted in older thread records.

const WINDOWS_URL_PATHNAME = /^\/[A-Za-z](?::|%3[aA])(?:[\\/]|%2[fF]|%5[cC]|$)/
const DECODED_WINDOWS_DRIVE = /^\/([A-Za-z]):(?:[\\/]|$)/

function safeDecodePercent(value: string): string {
  if (!value.includes('%')) return value
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run)
    } catch {
      return run
    }
  })
}

/** Whether `value` is a Windows drive path encoded as a URL pathname (`/<drive>:/...` or `/<drive>%3A/...`). */
export function isWindowsUrlPathname(value: string): boolean {
  return WINDOWS_URL_PATHNAME.test(value)
}

/**
 * Converts a Windows URL pathname (`/<drive>:/...`, `/<drive>%3A/...`) into a native Windows
 * drive path (`C:\...`). Native Windows paths, POSIX paths, UNC paths, and `file://` URIs are
 * returned unchanged.
 */
export function normalizeWindowsUrlPathname(value: string): string {
  if (!value || !WINDOWS_URL_PATHNAME.test(value)) return value
  const decoded = safeDecodePercent(value)
  const drive = DECODED_WINDOWS_DRIVE.exec(decoded)
  if (!drive) return value
  const letter = drive[1]!.toUpperCase()
  const rest = decoded.slice(3)
  const segments: string[] = []
  for (const part of rest.split(/[\\/]+/)) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      segments.pop()
    } else {
      segments.push(part)
    }
  }
  return segments.length === 0 ? `${letter}:\\` : `${letter}:\\${segments.join('\\')}`
}
