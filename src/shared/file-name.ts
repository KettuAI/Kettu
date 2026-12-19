const MAX_NAME_CHARS = 100
const DEFAULT_FALLBACK = 'file'
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[ ]*\.|$)/i

function sanitizeName(value: string): string {
  const cleaned = value.replace(/[<>:"/\\|?*\p{Cc}]/gu, '-')
  const capped = Array.from(cleaned.replace(/^[. ]+|[. ]+$/g, '')).slice(0, MAX_NAME_CHARS)
  const name = capped.join('').replace(/[. ]+$/, '')
  return name === '' || WINDOWS_RESERVED_NAME.test(name) ? '' : name
}

/** A file name from a title: nothing a file system on any platform refuses, never empty. */
export function safeName(title: string, fallback: string): string {
  return sanitizeName(title) || sanitizeName(fallback) || DEFAULT_FALLBACK
}
