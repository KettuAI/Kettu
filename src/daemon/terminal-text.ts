// Escapes terminal control characters into visible text for log rendering and CLI error messages.

// eslint-disable-next-line no-control-regex -- intentionally matches C0, DEL and C1 controls.
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f]/
// eslint-disable-next-line no-control-regex -- intentionally matches C0, DEL and C1 controls.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g
// eslint-disable-next-line no-control-regex -- intentionally matches C0 (except LF), DEL and C1.
const HAS_CONTROL_KEEP_LF = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/
// eslint-disable-next-line no-control-regex -- intentionally matches C0 (except LF), DEL and C1.
const CONTROL_KEEP_LF = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g

const DEFAULT_MAX_CLI_ECHO_CHARS = 80
const ELLIPSIS = '...'

function escapeChar(char: string): string {
  if (char === '\n') return '\\n'
  if (char === '\r') return '\\r'
  if (char === '\t') return '\\t'
  return `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`
}

/**
 * Replaces C0, DEL, and C1 control characters with visible escape sequences (`\n`, `\r`, `\t`,
 * or `\xNN`). Returns the input unchanged when no matching control characters are present.
 */
export function escapeControlChars(
  text: string,
  options?: { readonly keepNewlines?: boolean },
): string {
  if (options?.keepNewlines) {
    if (!HAS_CONTROL_KEEP_LF.test(text)) return text
    return text.replace(CONTROL_KEEP_LF, escapeChar)
  }
  if (!HAS_CONTROL.test(text)) return text
  return text.replace(CONTROL, escapeChar)
}

/**
 * Formats a user-supplied CLI token for single-line error output: escapes all control characters
 * (including newlines) and truncates long values with `...` without splitting escape sequences
 * or surrogate pairs.
 */
export function quoteCliValue(value: string, maxChars = DEFAULT_MAX_CLI_ECHO_CHARS): string {
  const limit = Math.max(ELLIPSIS.length + 1, maxChars)
  let out = ''
  let truncated = false
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    const piece =
      ch.length === 1 && (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) ? escapeChar(ch) : ch
    if (out.length + piece.length > limit) {
      truncated = true
      break
    }
    out += piece
  }
  return truncated ? `'${out}${ELLIPSIS}'` : `'${out}'`
}
