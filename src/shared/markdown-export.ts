// What the conversation exports share, so each message stays apart from the ones after it: a code
// block or HTML block a message leaves open is closed at its end, a first line keeps its
// indentation, and file names are written as they are.

type Container =
  | { kind: 'quote' }
  /** `width` is how far its content is indented; `empty` until it has any. */
  | { kind: 'item'; width: number; empty: boolean }

type Leaf =
  | { kind: 'none' | 'paragraph' | 'indented' }
  | { kind: 'fence'; mark: string }
  /** `end` is what its last line holds, null where a blank line ends it; `close` writes one. */
  | { kind: 'html'; end: RegExp | null; close: string }

const NONE: Leaf = { kind: 'none' }
const LINE_END = /\r\n|\n|\r/
const FENCE = /^(?:(`{3,})[^`]*|(~{3,})[^]*)$/
const LIST_MARKER = /^(?:[-+*]|(\d{1,9})[.)])(?= |$)/
const RAW_TAG = /^<(script|pre|style|textarea)(?:\s|>|$)/i
const RAW_END = /<\/(?:script|pre|style|textarea)>/i
const BLOCK_TAG =
  /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i
const ANY_TAG =
  /^(?:<[a-z][a-z0-9-]*(?:\s+[a-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<\/[a-z][a-z0-9-]*\s*>)\s*$/i

/** Tabs as the spaces they stand for in Markdown's block structure. */
function expandTabs(line: string): string {
  if (!line.includes('\t')) return line
  let out = ''
  for (const part of line.split(/(\t)/)) {
    out += part === '\t' ? ' '.repeat(4 - (out.length % 4)) : part
  }
  return out
}

function indentOf(line: string): number {
  let n = 0
  while (line[n] === ' ') n++
  return n
}

function htmlStart(line: string, inParagraph: boolean): Leaf | null {
  if (!line.startsWith('<')) return null
  const raw = RAW_TAG.exec(line)
  if (raw) return { kind: 'html', end: RAW_END, close: `</${raw[1]}>` }
  if (line.startsWith('<!--')) return { kind: 'html', end: /-->/, close: '-->' }
  if (line.startsWith('<?')) return { kind: 'html', end: /\?>/, close: '?>' }
  if (line.startsWith('<![CDATA[')) return { kind: 'html', end: /\]\]>/, close: ']]>' }
  if (/^<![a-z]/i.test(line)) return { kind: 'html', end: />/, close: '>' }
  if (BLOCK_TAG.test(line) || (!inParagraph && ANY_TAG.test(line))) {
    return { kind: 'html', end: null, close: '' }
  }
  return null
}

/** The blocks still open after the last line of `text`, by CommonMark's block structure. */
function openBlocks(text: string): { containers: Container[]; leaf: Leaf } {
  const containers: Container[] = []
  let leaf: Leaf = NONE
  for (const raw of text.split(LINE_END)) {
    let rest = expandTabs(raw)
    let matched = 0
    for (const container of containers) {
      const indent = indentOf(rest)
      if (container.kind === 'quote') {
        if (indent > 3 || rest[indent] !== '>') break
        rest = rest.slice(indent + 1).replace(/^ /, '')
      } else if (indent === rest.length) {
        if (container.empty) break
        rest = rest.slice(container.width)
      } else if (indent >= container.width) {
        rest = rest.slice(container.width)
        container.empty = false
      } else break
      matched++
    }
    const inside = matched === containers.length
    const blank = indentOf(rest) === rest.length

    if (inside && leaf.kind === 'fence') {
      const run = /^ {0,3}(`+|~+) *$/.exec(rest)?.[1]
      const closes = run?.[0] === leaf.mark[0] && run.length >= leaf.mark.length
      if (closes) leaf = NONE
      continue
    }
    if (inside && leaf.kind === 'html') {
      if (leaf.end ? leaf.end.test(rest) : blank) leaf = NONE
      continue
    }
    if (blank) {
      containers.length = matched
      if (!inside || leaf.kind !== 'indented') leaf = NONE
      continue
    }

    // Closes what this line is not part of; a paragraph's lazy lines come without its markers.
    let inParagraph = leaf.kind === 'paragraph'
    const start = (next: Leaf): void => {
      containers.length = matched
      leaf = next
    }
    for (;;) {
      const indent = indentOf(rest)
      const line = rest.slice(indent)
      if (line === '') {
        start(NONE)
        break
      }
      if (indent > 3) {
        if (!inParagraph) start({ kind: 'indented' })
        break
      }
      if (line.startsWith('>')) {
        start(NONE)
        containers.push({ kind: 'quote' })
        matched++
        inParagraph = false
        rest = line.slice(1).replace(/^ /, '')
        continue
      }
      const fence = FENCE.exec(line)
      if (fence) {
        start({ kind: 'fence', mark: (fence[1] ?? fence[2])! })
        break
      }
      const html = htmlStart(line, inParagraph)
      if (html) {
        start(html.kind === 'html' && html.end?.test(line) ? NONE : html)
        break
      }
      const underline = inParagraph && matched === containers.length && /^(?:=+|-+) *$/.test(line)
      if (underline || /^#{1,6}(?: |$)/.test(line) || isRule(line)) {
        start(NONE)
        break
      }
      const marker = LIST_MARKER.exec(line)
      if (marker) {
        const after = line.slice(marker[0].length)
        const gap = indentOf(after)
        const empty = gap === after.length
        const interrupts = inParagraph && matched === containers.length
        if (!interrupts || (!empty && (marker[1] === undefined || Number(marker[1]) === 1))) {
          const pad = empty || gap > 4 ? 1 : gap
          start(NONE)
          containers.push({ kind: 'item', width: indent + marker[0].length + pad, empty })
          matched++
          inParagraph = false
          rest = after.slice(pad)
          continue
        }
      }
      if (!inParagraph) start({ kind: 'paragraph' })
      break
    }
  }
  return { containers, leaf }
}

function isRule(line: string): boolean {
  const marks = line.replaceAll(' ', '')
  return marks.length >= 3 && '*-_'.includes(marks[0]!) && marks === marks[0]!.repeat(marks.length)
}

/** `text` without its first and last blank lines; the first line keeps its indentation. */
function withoutOuterBlankLines(text: string): string {
  const start = /\S/.exec(text)?.index
  if (start === undefined) return ''
  const before = text.slice(0, start)
  const first = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) + 1
  const end = text.trimEnd().length
  const lineEnd = /[\r\n]/.exec(text.slice(end))
  return text.slice(first, lineEnd ? end + lineEnd.index : text.length)
}

/** A message's Markdown as it stands in a file: as written, with what it left open closed. */
export function messageMarkdown(text: string): string {
  const body = withoutOuterBlankLines(text)
  const { containers, leaf } = openBlocks(body)
  const close = leaf.kind === 'fence' ? leaf.mark : leaf.kind === 'html' ? leaf.close : ''
  if (close === '') return body
  const prefix = containers.map((c) => (c.kind === 'quote' ? '> ' : ' '.repeat(c.width))).join('')
  return `${body}\n${prefix}${close}`
}

/**
 * Blocks one under the other. A block with an indented first line would join a list or an indented
 * code block right before it, so an empty comment, which shows nothing, keeps the two apart.
 */
export function joinBlocks(blocks: readonly string[]): string {
  let out = ''
  let previous = ''
  for (const block of blocks) {
    if (block === '') continue
    if (out !== '') out += '\n\n'
    if (/^[ \t]/.test(block) && previous !== '') {
      const { containers, leaf } = openBlocks(previous)
      if (leaf.kind === 'indented' || containers.some((c) => c.kind === 'item')) {
        out += '<!-- -->\n\n'
      }
    }
    out += block
    previous = block
  }
  return out
}

/** Text as an inline code span, whatever backticks, spaces and line breaks it holds. */
export function codeSpan(text: string): string {
  // A line break would end the span's paragraph; the parser reads one as a space anyway.
  const line = text.replace(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/g, ' ')
  const runs = new Set((line.match(/`+/g) ?? []).map((run) => run.length))
  let ticks = 1
  while (runs.has(ticks)) ticks++
  const fence = '`'.repeat(ticks)
  // The parser takes one space off both ends when both have one.
  const spaced = line.startsWith(' ') && line.endsWith(' ') && line.trim() !== ''
  const pad = spaced || line.startsWith('`') || line.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${line}${pad}${fence}`
}

/** Labels with a number after each one that repeats an earlier one: `a`, `a` (2). */
export function numberRepeats(labels: readonly string[]): string[] {
  const seen = new Map<string, number>()
  return labels.map((label) => {
    const count = (seen.get(label) ?? 0) + 1
    seen.set(label, count)
    return count === 1 ? label : `${label} (${count})`
  })
}
