// A comment on a passage goes as the passage in a Markdown blockquote with the comment after it.

import { fileQuote } from '@renderer/features/files/file-quote'
import { rootFileDisplayPath } from '@renderer/features/files/multi-root'
import { QUOTE_LIMIT, quoteBlock } from './quote-block'

export { QUOTE_LIMIT, quoteBlock }

export interface QuotableComment {
  passage: string
  comment: string
  file?: {
    projectPath?: string
    root?: string
    path: string
    startLine: number
    endLine: number
    text: string
  }
}

/**
 * The message the composer sends with comments: each passage quoted with its comment after it, in
 * the order given, then the composer's text. Without comments, the text as it is.
 */
export function commentsMessage(comments: readonly QuotableComment[], text: string): string {
  if (comments.length === 0) return text
  const parts = comments.map((c) => {
    const quoted = c.file
      ? fileQuote(rootFileDisplayPath(c.file.root, c.file.path, c.file.projectPath), {
          lines: [c.file.startLine, c.file.endLine],
          text: c.file.text,
        })
      : quoteBlock(c.passage)
    return `${quoted}\n\n${c.comment.trim()}`
  })
  if (text.trim()) parts.push(text.trim())
  return parts.join('\n\n')
}

/** The quote a message starts with, without its markers, and the text after it. */
export function splitQuote(text: string): { quote: string; rest: string } | null {
  const lines = text.split('\n')
  let end = 0
  while (end < lines.length && lines[end]!.startsWith('>')) end++
  if (end === 0) return null
  const quote = lines
    .slice(0, end)
    .map((line) => line.replace(/^> ?/, ''))
    .join('\n')
    .trim()
  if (!quote) return null
  return {
    quote,
    rest: lines
      .slice(end)
      .join('\n')
      .replace(/^\s*\n/, ''),
  }
}
