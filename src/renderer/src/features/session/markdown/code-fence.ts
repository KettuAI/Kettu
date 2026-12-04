// CommonMark §4.5 fenced code block helpers shared by Markdown preprocessors.

/** Matches a top-level code fence (0-3 leading spaces) and its trailing text on the same line. */
export const TOP_LEVEL_FENCE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?\n?$/

/** Matches a code fence optionally preceded by blockquote markers and indentation. */
export const BLOCKQUOTE_FENCE = /^(?:[ \t]*>)*[ \t]*(`{3,}|~{3,})([^\r\n]*)\r?\n?$/

const TRAILING_SPACES = /^[ \t]*$/

/**
 * Returns the opening fence delimiter run (` ``` `, `~~~`, etc.) if `line` opens a fenced code
 * block under CommonMark §4.5, or `null` otherwise.
 *
 * Backtick fence info strings cannot contain backtick characters, so line-leading multi-backtick
 * inline code spans such as ```` ```inline code``` ```` are not mistaken for opening fences. Tilde
 * fences allow backticks in their info string.
 */
export function openingFence(line: string, pattern: RegExp = TOP_LEVEL_FENCE): string | null {
  const match = pattern.exec(line)
  if (!match) return null
  const marker = match[1]!
  const info = match[2]!
  if (marker[0] === '`' && info.includes('`')) return null
  return marker
}

/**
 * Returns whether `line` closes an active fenced code block started by `fence`: matching fence
 * character, at least as many characters, and only optional trailing spaces or tabs on the line.
 */
export function closesFence(
  line: string,
  fence: string,
  pattern: RegExp = TOP_LEVEL_FENCE,
): boolean {
  const match = pattern.exec(line)
  return (
    match !== null &&
    match[1]![0] === fence[0] &&
    match[1]!.length >= fence.length &&
    TRAILING_SPACES.test(match[2]!)
  )
}
