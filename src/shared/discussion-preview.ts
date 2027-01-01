// The one line a folded review thread shows of its first comment.

import { stripInlineMarkdown } from './markdown-toc'

// A line that only draws a rule or a table's frame.
const RULE = /^[\s\-*_=|:+~]+$/
// What starts a heading, a quote, a list item or a task, before its text.
const LEAD = /^(?:>\s?)*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,9}[.)]\s+)?/
const FENCE = /^(`{3,}|~{3,})/
// A sentence ends at CJK punctuation, or at a Latin stop followed by a space or the line's end,
// so a file name or a version number is never cut in two.
const SENTENCE_END = /[。！？]|[.!?](?=\s|$)/u
const VISIBLE = /[\p{L}\p{N}]/u
const MAX_CHARS = 200
// Images, in Markdown or inside a link, say nothing a line of words can show.
const IMAGE = /!\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])/g
const EMPTY_LINK = /\[\s*\]\([^)]*\)/g
// What parts the labels of a line of them: a middle dot, a bullet, a bar, a spaced slash.
const LABEL_SEPARATOR = /\s*[·•|]\s*|\s+\/\s+/
const ENDS_SENTENCE = /[.!?。！？:：]$/u
// A label is a few short words; a line of them, or one marked out, tells no more than a badge.
const LABEL_WORDS = 4
const LABEL_CHARS = 32
const BADGE_WORDS = 3
const BADGE_CHARS = 28
const LEADING_SYMBOL = /^[^\p{L}\p{N}\s]/u
const EMPHASIZED = /^(\*\*|__|\*|_)(?=\S)[\s\S]*\S\1$/

/** `text` without its HTML comments; one left open hides everything after it. */
function withoutComments(text: string): string {
  let out = ''
  let at = 0
  for (;;) {
    const open = text.indexOf('<!--', at)
    if (open === -1) return out + text.slice(at)
    out += text.slice(at, open)
    const close = text.indexOf('-->', open + 4)
    if (close === -1) return out
    // A comment between words still parts them.
    out += ' '
    at = close + 3
  }
}

/** `text` without its HTML tags, keeping what they wrap. */
function withoutTags(text: string): string {
  return text.replace(/<\/?[A-Za-z][^<>]*>/g, ' ')
}

function short(text: string, words: number, chars: number): boolean {
  return text.length <= chars && text.split(/\s+/).length <= words && !ENDS_SENTENCE.test(text)
}

/**
 * Whether a line, as it shows, only labels the comment rather than saying something: short labels
 * parted by dots or bars (`Major · Correctness · Quick win`), or one short label led by a symbol
 * or set in emphasis (`⚠️ Potential issue`, `_Nitpick_`). `source` is the line before its marks
 * were taken away.
 */
export function isLabelLine(shown: string, source: string): boolean {
  const parts = shown.split(LABEL_SEPARATOR).filter((part) => VISIBLE.test(part))
  if (parts.length >= 2) return parts.every((part) => short(part.trim(), LABEL_WORDS, LABEL_CHARS))
  if (parts.length === 0 || !short(shown, BADGE_WORDS, BADGE_CHARS)) return false
  return LEADING_SYMBOL.test(shown) || EMPHASIZED.test(source)
}

/**
 * The first sentence a reader would see of a comment's Markdown, for a folded thread's one line:
 * no HTML comments or tags, code blocks, rules, or the marks of headings, quotes and lists, with
 * links as their words and inline code as its text. Lines that only label the comment, as a
 * reviewer's severity and category, are passed over unless nothing else is left. Empty when
 * nothing visible is left.
 */
export function previewLine(body: string): string {
  let fence: string | null = null
  let label: string | null = null
  for (const raw of withoutComments(body).split(/\r?\n/)) {
    const line = raw.trim()
    const fenced = FENCE.exec(line)
    if (fence !== null) {
      if (fenced && fenced[1]![0] === fence[0] && fenced[1]!.length >= fence.length) fence = null
      continue
    }
    if (fenced) {
      fence = fenced[1]!
      continue
    }
    if (!line || RULE.test(line)) continue
    const source = withoutTags(line.replace(IMAGE, ' ').replace(EMPTY_LINK, ' '))
      .trim()
      .replace(LEAD, '')
    const shown = stripInlineMarkdown(source)
    if (!VISIBLE.test(shown)) continue
    if (isLabelLine(shown, source)) {
      label ??= shown
      continue
    }
    return firstSentence(shown)
  }
  return label === null ? '' : firstSentence(label)
}

function firstSentence(shown: string): string {
  const end = SENTENCE_END.exec(shown)
  const sentence = end ? shown.slice(0, end.index + end[0].length) : shown
  return sentence.length > MAX_CHARS ? `${sentence.slice(0, MAX_CHARS - 1)}…` : sentence
}

/** Whether a reply draft holds anything to send. */
export function hasUnsentDraft(draft: string | null | undefined): boolean {
  return !!draft && draft.trim().length > 0
}
