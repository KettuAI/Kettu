const MAX_NAME_CHARS = 100
const DEFAULT_FALLBACK = 'file'
const WINDOWS_RESERVED_NAME =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])[ ]*(?:\.|$)/i

/** Whether `name` is a Windows reserved device name (including with trailing spaces or an extension). */
export function isWindowsReservedName(name: string): boolean {
  return WINDOWS_RESERVED_NAME.test(name)
}

function sanitizeName(value: string): string {
  const cleaned = value.replace(/[<>:"/\\|?*\p{Cc}]/gu, '-')
  const capped = Array.from(cleaned.replace(/^[. ]+|[. ]+$/g, '')).slice(0, MAX_NAME_CHARS)
  const name = capped.join('').replace(/[. ]+$/, '')
  return name === '' || isWindowsReservedName(name) ? '' : name
}

/** A file name from a title: nothing a file system on any platform refuses, never empty. */
export function safeName(title: string, fallback: string): string {
  return sanitizeName(title) || sanitizeName(fallback) || DEFAULT_FALLBACK
}
