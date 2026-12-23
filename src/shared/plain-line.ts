// Markdown as one line of plain text, for what cannot draw it: a notification, a session's summary
// and a Bot's row. Every step is one pass over the text, so neither its length nor the number of
// its symbols makes it slow.

/** Stands for what the passes after it leave alone: no space, letter or Markdown symbol. */
const OPAQUE = '\uFFFC'

const WORD = /\w/
const SPACE = /\s/

/** Which characters go, and the text with everything already settled made opaque. */
interface Pass {
  text: string
  masked: string
  drop: Uint8Array
}

function settle(pass: Pass, ranges: readonly (readonly [from: number, to: number])[]): void {
  let masked = ''
  let at = 0
  for (const [from, to] of ranges) {
    masked += pass.masked.slice(at, from) + OPAQUE.repeat(to - from)
    at = to
  }
  pass.masked = masked + pass.masked.slice(at)
}

/** Takes the backticks away and keeps what the code spans hold as it is written. */
function codeSpans(pass: Pass): void {
  const runs = [...pass.text.matchAll(/`+/g)].map((run) => ({
    from: run.index,
    to: run.index + run[0].length,
  }))
  // The next run as long as each one, which closes it.
  const closes = new Array<number | undefined>(runs.length)
  const seen = new Map<number, number>()
  for (let i = runs.length - 1; i >= 0; i--) {
    const length = runs[i]!.to - runs[i]!.from
    closes[i] = seen.get(length)
    seen.set(length, i)
  }
  const spans: [number, number][] = []
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i]!
    pass.drop.fill(1, open.from, open.to)
    const end = closes[i]
    if (end === undefined) continue
    const close = runs[end]!
    pass.drop.fill(1, close.from, close.to)
    spans.push([open.from, close.to])
    i = end
  }
  settle(pass, spans)
}

/** Keeps the text of a link or an image and drops its address. */
function links(pass: Pass): void {
  const { masked, drop } = pass
  const addresses: [number, number][] = []
  let open = -1
  for (let i = 0; i < masked.length; i++) {
    const char = masked[i]
    if (char === '[') {
      if (open === -1) open = i
    } else if (char === ']') {
      if (open !== -1 && masked[i + 1] === '(') {
        const end = masked.indexOf(')', i + 2)
        // No link after this one closes either.
        if (end === -1) break
        drop[open] = 1
        if (masked[open - 1] === '!') drop[open - 1] = 1
        drop.fill(1, i, end + 1)
        addresses.push([i, end + 1])
        i = end
      }
      open = -1
    }
  }
  settle(pass, addresses)
}

/** Drops what makes a line a heading, a list item or a quote. */
function linePrefixes({ masked, drop }: Pass): void {
  const prefix = /^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/gm
  for (const found of masked.matchAll(prefix)) {
    // A space stays between the lines it stood between.
    const from = found.index + found[0].search(/\S/)
    drop.fill(1, from, found.index + found[0].length)
  }
}

/**
 * Drops the pairs of symbols around emphasized and struck text. A symbol that may belong to a name,
 * a path, a pattern or a sum, as in `snake_case`, `*.ts` and `2 * 3 * 4`, stays.
 */
function emphasis({ masked, drop }: Pass): void {
  const opened = new Map<string, number[]>()
  for (const run of masked.matchAll(/\*+|_+|~+/g)) {
    const symbol = run[0][0]!
    const length = run[0].length
    if (length > 3 || (symbol === '~' && length !== 2)) continue
    const before = masked[run.index - 1] ?? ' '
    const after = masked[run.index + length] ?? ' '
    if (before === '\\') continue
    // Two stars mark emphasis within a word too; one star and underscores only at its edges.
    const atEdges = symbol === '_' || (symbol === '*' && length === 1)
    const opens =
      !SPACE.test(after) &&
      !(symbol === '*' && (before === '/' || after === '/')) &&
      !(atEdges && (WORD.test(before) || after === '.'))
    const closes =
      !SPACE.test(before) && !(symbol === '*' && after === '/') && !(atEdges && WORD.test(after))
    // Three are two and one, which may close apart.
    const parts = length === 3 ? [2, 1] : [length]
    let at = run.index
    for (const size of parts) {
      const kind = symbol + size
      const starts = opened.get(kind) ?? []
      opened.set(kind, starts)
      const start = closes ? starts.pop() : undefined
      if (start !== undefined) {
        drop.fill(1, start, start + size)
        drop.fill(1, at, at + size)
      } else if (opens) {
        starts.push(at)
      }
      at += size
    }
  }
}

/** Markdown in one line, without the symbols around its words. */
export function plainLine(markdown: string): string {
  const pass: Pass = { text: markdown, masked: markdown, drop: new Uint8Array(markdown.length) }
  // Code first: a symbol inside it marks nothing.
  codeSpans(pass)
  links(pass)
  linePrefixes(pass)
  emphasis(pass)
  const kept: string[] = []
  let from = 0
  for (let i = 0; i <= markdown.length; i++) {
    if (i < markdown.length && pass.drop[i] === 0) continue
    if (i > from) kept.push(markdown.slice(from, i))
    from = i + 1
  }
  return kept.join('').replace(/\s+/g, ' ').trim()
}
