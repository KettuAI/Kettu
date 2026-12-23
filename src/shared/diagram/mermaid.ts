// Mermaid flowcharts read into a page. What a page has no place for is never dropped in silence:
// a line that cannot be read is a problem, and one that is read as something plainer, or that
// only styles, is a note, each with its line.

import {
  type Direction,
  type EdgeArrow,
  type DiagramColor,
  type NodeShape,
  DIAGRAM_COLORS,
  DIAGRAM_LIMITS,
  cleanText,
  isDiagramId,
} from './format'
import type { MermaidPage } from './update'

export interface MermaidLine {
  /** From 1. */
  line: number
  message: string
}

export type MermaidResult = {
  /** Null when the text has problems. */
  page: MermaidPage | null
  problems: MermaidLine[]
  notes: MermaidLine[]
}

const DIRECTION: Readonly<Record<string, Direction>> = {
  LR: 'right',
  RL: 'left',
  TB: 'down',
  TD: 'down',
  BT: 'up',
}

/** Brackets around a node's words, the longest first, with the shape they draw. */
const BRACKETS: readonly {
  open: string
  close: readonly string[]
  shape: NodeShape
  /** What Mermaid draws there, when a page draws something plainer. */
  as?: string
}[] = [
  { open: '(((', close: [')))'], shape: 'start-end', as: 'A double circle' },
  { open: '((', close: ['))'], shape: 'start-end', as: 'A circle' },
  { open: '([', close: ['])'], shape: 'start-end' },
  { open: '[(', close: [')]'], shape: 'data' },
  { open: '[[', close: [']]'], shape: 'step', as: 'A subroutine' },
  { open: '[/', close: ['/]', '\\]'], shape: 'data', as: 'A slanted box' },
  { open: '[\\', close: ['\\]', '/]'], shape: 'data', as: 'A slanted box' },
  { open: '{{', close: ['}}'], shape: 'step', as: 'A hexagon' },
  { open: '{', close: ['}'], shape: 'decision' },
  { open: '[', close: [']'], shape: 'step' },
  { open: '(', close: [')'], shape: 'step', as: 'A rounded box' },
  { open: '>', close: [']'], shape: 'note' },
]

/** The names of `@{ shape: ... }` that a page draws as they are. */
const NAMED: Readonly<Record<string, NodeShape>> = {
  rect: 'step',
  rectangle: 'step',
  proc: 'step',
  process: 'step',
  stadium: 'start-end',
  pill: 'start-end',
  terminal: 'start-end',
  diam: 'decision',
  diamond: 'decision',
  decision: 'decision',
  question: 'decision',
  cyl: 'data',
  cylinder: 'data',
  database: 'data',
  db: 'data',
  text: 'text',
  odd: 'note',
  'notch-rect': 'note',
  card: 'note',
}

const COLOR_HINT = `a node takes a color with a class named ${DIAGRAM_COLORS.join(', ')}, as in A:::green`

/** Other names people and agents write for a color. */
const ALSO: Readonly<Record<string, DiagramColor>> = {
  purple: 'violet',
  orange: 'amber',
  yellow: 'amber',
}

const KEYWORDS =
  /^(?:subgraph|end|direction|classDef|class|style|linkStyle|click|accTitle|accDescr|href)(?![\p{L}\p{M}\p{N}_-])/u
const ID_AT = /[\p{L}\p{M}\p{N}_](?:[\p{L}\p{M}\p{N}_]|-(?![-.=>])|(?<=-)[\p{L}\p{M}\p{N}_])*/uy
const LINK_AT = /([<ox]?)(?:(-{2,})([-xo>])|(={2,})([=xo>])|(-\.+-)([xo>]?)|(~{3,}))/y
const WORDED_AT = /([<ox]?)(--|==|-\.)/y

interface Statement {
  text: string
  line: number
}

/** The text's statements: a line each, or several with semicolons between; quotes may run on. */
function statements(source: string): Statement[] {
  const out: Statement[] = []
  let text = ''
  let line = 1
  let start = 1
  let depth = 0
  const flush = (): void => {
    if (text.trim() !== '') out.push({ text: text.trim(), line: start })
    text = ''
    depth = 0
  }
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!
    if (text.trim() === '') {
      start = line
      if (source.startsWith('%%', i)) {
        const end = source.indexOf('\n', i)
        const comment = source.slice(i, end < 0 ? undefined : end)
        if (comment.startsWith('%%{')) out.push({ text: comment.trim(), line })
        if (end < 0) break
        i = end - 1
        continue
      }
    }
    if (char === '\n') {
      flush()
      line += 1
      continue
    }
    if (char === '"') {
      const end = source.indexOf('"', i + 1)
      const words = end < 0 ? '' : source.slice(i, end + 1)
      const breaks = words.split('\n').length - 1
      if (end >= 0 && breaks <= 10) {
        text += words
        line += breaks
        i = end
        continue
      }
    }
    if ('[({'.includes(char)) depth += 1
    if ('])}'.includes(char)) depth -= 1
    if (char === ';' && depth <= 0 && !/#\w+$/.test(text)) {
      flush()
      continue
    }
    text += char
  }
  flush()
  return out
}

const ENTITIES: Readonly<Record<string, string>> = {
  quot: '"',
  amp: '&',
  lt: '<',
  gt: '>',
  apos: "'",
  nbsp: ' ',
}

function decode(text: string): string {
  return text.replace(/[#&](#?)(\w{1,8});/g, (whole, _, name: string) => {
    const known = Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : undefined
    if (known !== undefined) return known
    const code = /^\d+$/.test(name)
      ? Number(name)
      : /^x[0-9a-f]+$/i.test(name)
        ? Number(`0${name}`)
        : NaN
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

class Reader {
  readonly problems: MermaidLine[] = []
  readonly notes: MermaidLine[] = []
  readonly nodes = new Map<string, MermaidPage['nodes'][number]>()
  readonly edges: MermaidPage['edges'] = []
  /** The lines of the edges, for what is only known at the end. */
  readonly edgeLines: number[] = []
  readonly lanes: { id: string; line: number }[] = []
  direction: Direction | undefined
  lane: string | null = null

  problem(line: number, message: string): void {
    if (this.problems.length < 20) this.problems.push({ line, message })
  }

  note(line: number, message: string): void {
    if (this.notes.some((note) => note.line === line && note.message === message)) return
    if (this.notes.length < 50) this.notes.push({ line, message })
  }

  /** A label as it is written, in or out of quotes, as plain words. */
  words(raw: string, line: number): string {
    let text = raw.trim()
    if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1)
    if (text.length >= 2 && text.startsWith('`') && text.endsWith('`')) {
      text = text.slice(1, -1)
      this.note(line, 'Markdown in a label is kept as plain text.')
    }
    text = text.replace(/<br\s*\/?>/gi, '\n')
    const plain = text.replace(
      /<\/?(?:b|i|u|s|strong|em|small|sub|sup|code|span|div|p)(?:\s[^<>]*)?>/gi,
      '',
    )
    if (plain !== text) this.note(line, 'HTML in a label is left out, and its words kept.')
    return cleanText(decode(plain).replace(/\\n/g, '\n'))
      .split('\n')
      .map((part) => part.trim())
      .join('\n')
      .trim()
  }

  limited(text: string, line: number, max: number): string {
    if ([...text].length > max) this.problem(line, `A label is longer than ${max} characters.`)
    return text
  }

  node(id: string): MermaidPage['nodes'][number] {
    let node = this.nodes.get(id)
    if (!node) {
      node = { id }
      this.nodes.set(id, node)
    }
    if (this.lane !== null && node.lane === undefined && id !== this.lane) node.lane = this.lane
    return node
  }

  classes(id: string, names: string, line: number): void {
    for (const name of names.split(/[\s,]+/).filter(Boolean)) {
      const color = Object.hasOwn(ALSO, name) ? ALSO[name] : name
      if ((DIAGRAM_COLORS as readonly string[]).includes(color!)) {
        this.node(id).color = color as DiagramColor
      } else if (name === 'text' || name === 'note') this.node(id).shape = name
      else this.note(line, `The class ${name} is left out; ${COLOR_HINT}.`)
    }
  }

  /** One node at `at`, with its shape, words and class; null once a problem is reported. */
  vertex(text: string, at: number, line: number): { id: string; end: number } | null {
    ID_AT.lastIndex = at
    const id = ID_AT.exec(text)?.[0]
    if (!id) {
      const seen = text.slice(at, at + 20).trim()
      this.problem(line, seen ? `Expected a node at "${seen}".` : 'Expected a node at the end.')
      return null
    }
    if (!isDiagramId(id)) {
      this.problem(line, 'A node id is 1 to 64 letters, digits, _ or -.')
      return null
    }
    let end = at + id.length
    if (id.toLowerCase() === 'end') {
      this.problem(line, 'A node cannot have the id end; Mermaid keeps the word.')
      return null
    }
    if (text[end] === '.' || text[end] === '/') {
      this.problem(
        line,
        `The id at "${text.slice(at, at + 20)}" holds more than letters, digits, _ and -.`,
      )
      return null
    }
    const node = this.node(id)
    if (text.startsWith('@{', end)) {
      const close = text.indexOf('}', end)
      if (close < 0) {
        this.problem(line, `${id}@{ is never closed.`)
        return null
      }
      if (!this.named(node, text.slice(end + 2, close), line)) return null
      end = close + 1
    } else {
      const bracket = BRACKETS.find((b) => text.startsWith(b.open, end))
      if (bracket) {
        let from = end + bracket.open.length
        let close = -1
        let closer = ''
        const quote = /^\s*"/.exec(text.slice(from))
        const search = quote ? text.indexOf('"', from + quote[0].length) + 1 : from
        if (quote && search === 0) {
          this.problem(line, `The quote in ${id} is never closed.`)
          return null
        }
        for (const option of bracket.close) {
          const found = text.indexOf(option, search)
          if (found >= 0 && (close < 0 || found < close)) {
            close = found
            closer = option
          }
        }
        if (close < 0 || (quote && text.slice(search, close).trim() !== '')) {
          this.problem(line, `${id}${bracket.open} is never closed with ${bracket.close[0]}.`)
          return null
        }
        if (!quote && bracket.open === '[/') from = end + 2
        const words = this.words(text.slice(from, close), line)
        const shape = bracket.shape
        node.shape = shape
        node.text = this.limited(
          words === '' ? id : words,
          line,
          shape === 'note' ? DIAGRAM_LIMITS.note : DIAGRAM_LIMITS.text,
        )
        if (bracket.as) this.note(line, `${bracket.as} is drawn as a ${shape} node.`)
        end = close + closer.length
      }
    }
    while (text.startsWith(':::', end)) {
      const name = /^:::([\w-]+)/.exec(text.slice(end))
      if (!name) {
        this.problem(line, 'Expected a class name after :::.')
        return null
      }
      this.classes(id, name[1]!, line)
      end += name[0].length
    }
    return { id, end }
  }

  /** `@{ shape: ..., label: "..." }`. */
  named(node: MermaidPage['nodes'][number], body: string, line: number): boolean {
    const pair = /\s*([\w-]+)\s*:\s*("[^"]*"|[^,"]+?)\s*(?:,|$)/y
    let at = 0
    while (body.slice(at).trim() !== '') {
      pair.lastIndex = at
      const found = pair.exec(body)
      if (!found) {
        this.problem(line, `Cannot read @{${body}}; write it as @{ shape: rect, label: "..." }.`)
        return false
      }
      at = pair.lastIndex
      const [, key, value] = found as unknown as [string, string, string]
      if (key === 'shape') {
        const shape = Object.hasOwn(NAMED, value) ? NAMED[value] : undefined
        if (!shape) this.note(line, `The shape ${value} is drawn as a step node.`)
        node.shape = shape ?? 'step'
      } else if (key === 'label') {
        node.text = this.limited(this.words(value, line), line, DIAGRAM_LIMITS.text) || node.id
      } else this.note(line, `${key} in @{ } is left out.`)
    }
    return true
  }

  /** Nodes joined with &, from `at`. */
  group(text: string, at: number, line: number): { ids: string[]; end: number } | null {
    const ids: string[] = []
    let end = at
    for (;;) {
      const found = this.vertex(text, end, line)
      if (!found) return null
      ids.push(found.id)
      const more = /^\s*&\s*/.exec(text.slice(found.end))
      if (!more) return { ids, end: found.end }
      end = found.end + more[0].length
    }
  }

  link(
    text: string,
    at: number,
    line: number,
  ): {
    dashed: boolean
    arrow: EdgeArrow
    back: boolean
    words: string
    hidden: boolean
    end: number
  } | null {
    let head: string
    let tail: string
    let kind: string
    let words = ''
    let end: number
    LINK_AT.lastIndex = at
    const plain = LINK_AT.exec(text)
    if (plain) {
      head = plain[1]!
      kind = plain[2] ? '--' : plain[4] ? '==' : plain[6] ? '-.' : '~~'
      tail = plain[3] ?? plain[5] ?? plain[7] ?? ''
      end = LINK_AT.lastIndex
    } else {
      WORDED_AT.lastIndex = at
      const open = WORDED_AT.exec(text)
      if (!open) {
        this.problem(line, `Expected an arrow such as --> at "${text.slice(at, at + 20)}".`)
        return null
      }
      head = open[1]!
      kind = open[2]!
      const rest = text.slice(WORDED_AT.lastIndex)
      const closing =
        kind === '--'
          ? /^\s*("[^"]*"|.*?)\s*-{2,}([-xo>])/s
          : kind === '=='
            ? /^\s*("[^"]*"|.*?)\s*={2,}([=xo>])/s
            : /^\s*("[^"]*"|.*?)\s*\.+-([xo>]?)/s
      const closed = closing.exec(rest)
      if (!closed) {
        this.problem(line, `The arrow at "${text.slice(at, at + 20)}" has no end such as -->.`)
        return null
      }
      words = closed[1]!
      tail = closed[2]!
      end = WORDED_AT.lastIndex + closed[0].length
    }
    const label = /^\s*\|\s*("[^"]*"|[^|]*)\s*\|/.exec(text.slice(end))
    if (label) {
      words = label[1]!
      end += label[0].length
    }
    if (kind === '==') this.note(line, 'A thick arrow is drawn as a plain one.')
    if ([head, tail].some((part) => part === 'x' || part === 'o')) {
      this.note(line, 'An arrow that ends in a circle or a cross ends in an arrowhead.')
    }
    const atEnd = tail !== '' && !'-='.includes(tail)
    const atStart = head !== ''
    return {
      dashed: kind === '-.',
      arrow: atStart && atEnd ? 'both' : atStart || atEnd ? 'end' : 'none',
      back: atStart && !atEnd,
      words: this.limited(this.words(words, line), line, DIAGRAM_LIMITS.label),
      hidden: kind === '~~',
      end,
    }
  }

  chain(text: string, line: number): void {
    let from = this.group(text, 0, line)
    if (!from) return
    for (;;) {
      const space = /^\s*/.exec(text.slice(from.end))![0].length
      const at: number = from.end + space
      if (at >= text.length) return
      const link = this.link(text, at, line)
      if (!link) return
      const next = link.end + /^\s*/.exec(text.slice(link.end))![0].length
      const to = this.group(text, next, line)
      if (!to) return
      if (link.hidden) this.note(line, 'A hidden link (~~~) is left out.')
      else {
        for (const a of from.ids) {
          for (const b of to.ids) {
            this.edges.push({
              from: link.back ? b : a,
              to: link.back ? a : b,
              ...(link.words !== '' && { text: link.words }),
              ...(link.dashed && { dashed: true }),
              ...(link.arrow !== 'end' && { arrow: link.arrow }),
            })
            this.edgeLines.push(line)
            if (this.edges.length > DIAGRAM_LIMITS.edges) return
          }
        }
      }
      from = to
    }
  }

  subgraph(rest: string, line: number): void {
    if (this.lane !== null) {
      this.problem(line, 'A subgraph inside another is not supported; lanes stand side by side.')
    }
    const named = /^([\p{L}\p{M}\p{N}_-]+)\s*\[\s*("[^"]*"|[^\]]*)\]$/u.exec(rest)
    const title = this.words(named ? named[2]! : rest, line)
    let id = named ? named[1]! : rest
    if (!isDiagramId(id)) {
      // The same title gives the same id, so the lane is found again when the text is read anew.
      const slug = title.replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')
      id = `lane-${[...slug].slice(0, 50).join('') || this.lanes.length + 1}`
    }
    if (this.lanes.some((lane) => lane.id === id)) {
      this.problem(line, `The subgraph ${id} is there twice; give each an id of its own.`)
    }
    this.lanes.push({ id, line })
    const node = this.node(id)
    node.shape = 'lane'
    node.text = this.limited(title === '' ? id : title, line, DIAGRAM_LIMITS.text)
    delete node.lane
    this.lane = id
  }

  statement(text: string, line: number): void {
    const word = KEYWORDS.exec(text)?.[0]
    const rest = word ? text.slice(word.length).trim() : ''
    switch (word) {
      case 'subgraph':
        return this.subgraph(rest, line)
      case 'end':
        if (rest !== '') return this.problem(line, `Cannot read "${rest.slice(0, 20)}" after end.`)
        if (this.lane === null) return this.problem(line, 'This end closes no subgraph.')
        this.lane = null
        return
      case 'direction': {
        const direction = Object.hasOwn(DIRECTION, rest) ? DIRECTION[rest] : undefined
        if (!direction) return this.problem(line, 'direction takes LR, RL, TB or BT.')
        if (direction !== this.direction) {
          this.note(line, 'A direction of its own in a subgraph is left out; the page has one.')
        }
        return
      }
      case 'classDef': {
        const names = /^[\w,-]+/.exec(rest)?.[0].split(',') ?? []
        const own = [...DIAGRAM_COLORS, 'text', 'note'] as string[]
        if (!names.every((name) => own.includes(name))) {
          this.note(line, `classDef is left out; ${COLOR_HINT}.`)
        }
        return
      }
      case 'class': {
        const found = /^([^\s]+(?:\s*,\s*[^\s,]+)*)\s+([\w-]+)$/.exec(rest)
        if (!found) return this.problem(line, 'Write class as: class A,B green.')
        for (const id of found[1]!.split(/\s*,\s*/)) {
          if (!this.nodes.has(id))
            this.problem(line, `class names ${id}, which is no node above it.`)
          else {
            const lane = this.lane
            this.lane = null
            this.classes(id, found[2]!, line)
            this.lane = lane
          }
        }
        return
      }
      case 'style':
        return this.note(line, `style is left out; ${COLOR_HINT}.`)
      case 'linkStyle':
        return this.note(line, 'linkStyle is left out.')
      case 'click':
      case 'href':
        return this.note(line, 'click is left out: a diagram holds no links or scripts.')
      case 'accTitle':
      case 'accDescr':
        return this.note(line, `${word} is left out.`)
    }
    if (text.startsWith('%%{')) {
      return this.note(line, 'The settings in %%{ }%% are left out; the diagram follows the theme.')
    }
    this.chain(text, line)
  }
}

/** The page a Mermaid flowchart draws. */
export function readMermaid(source: string): MermaidResult {
  if (source.length > DIAGRAM_LIMITS.file) {
    return {
      page: null,
      notes: [],
      problems: [
        { line: 1, message: `The text is longer than ${DIAGRAM_LIMITS.file} characters.` },
      ],
    }
  }
  const reader = new Reader()
  let text = source.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n')
  let name: string | undefined
  const front = /^\s*---[ \t]*\n([\s\S]*?)\n[ \t]*---[ \t]*(?:\n|$)/.exec(text)
  if (front) {
    const first = text.slice(0, text.indexOf('---')).split('\n').length
    front[1]!.split('\n').forEach((entry, i) => {
      const title = /^title:\s*(.+)$/.exec(entry)
      if (title) name = readTitle(title[1]!)
      else if (entry.trim() !== '') {
        reader.note(
          first + 1 + i,
          'Only title is read from the front matter; the rest is left out.',
        )
      }
    })
    // Its lines stay as empty ones, so the lines after it keep their numbers.
    text = front[0].replace(/[^\n]/g, '') + text.slice(front[0].length)
  }
  const all = statements(text)
  const start = all.findIndex((statement) => !statement.text.startsWith('%%{'))
  for (const directive of all.slice(0, Math.max(0, start))) {
    reader.statement(directive.text, directive.line)
  }
  const head = start < 0 ? undefined : all[start]
  const kind = head && /^(?:flowchart(?:-elk)?|graph)(?:\s+(\w+))?$/.exec(head.text)
  if (!head || !kind) {
    const line = head?.line ?? 1
    const message = head
      ? `Expected flowchart or graph with a direction, such as flowchart LR, not "${cleanText(head.text).slice(0, 40)}". Only flowcharts are read.`
      : 'The text is empty; start it with a line such as flowchart LR.'
    return { page: null, problems: [{ line, message }], notes: reader.notes }
  }
  if (kind[1] !== undefined && !Object.hasOwn(DIRECTION, kind[1])) {
    reader.problem(head.line, `The direction ${kind[1]} is not one of LR, RL, TB, TD and BT.`)
  }
  reader.direction = DIRECTION[kind[1] ?? 'TB']
  for (const statement of all.slice(start + 1)) {
    reader.statement(statement.text, statement.line)
    if (reader.nodes.size > DIAGRAM_LIMITS.nodes || reader.edges.length > DIAGRAM_LIMITS.edges) {
      reader.problem(
        statement.line,
        `A page holds at most ${DIAGRAM_LIMITS.nodes} nodes and ${DIAGRAM_LIMITS.edges} edges; split the flowchart into pages.`,
      )
      break
    }
  }
  if (reader.lane !== null) {
    reader.problem(reader.lanes.at(-1)!.line, `The subgraph ${reader.lane} has no end.`)
  }
  const lanes = new Set(reader.lanes.map((lane) => lane.id))
  const nodes = [...reader.nodes.values()]
  for (const node of nodes) {
    if (!lanes.has(node.id)) continue
    // An edge or a class may name a subgraph; it stays the lane and stands in no other.
    delete node.lane
    node.shape = 'lane'
  }
  if (nodes.length === 0) reader.problem(head.line, 'The flowchart has no nodes.')
  reader.problems.sort((a, b) => a.line - b.line)
  return {
    page:
      reader.problems.length > 0
        ? null
        : {
            ...(name && { name }),
            direction: reader.direction,
            nodes: nodes.toSorted((a, b) => Number(lanes.has(b.id)) - Number(lanes.has(a.id))),
            edges: reader.edges,
          },
    problems: reader.problems,
    notes: reader.notes,
  }
}

function readTitle(raw: string): string {
  let title = raw.trim()
  if (/^".*"$/.test(title)) {
    try {
      title = String(JSON.parse(title))
    } catch {
      title = title.slice(1, -1)
    }
  } else if (/^'.*'$/.test(title)) title = title.slice(1, -1).replaceAll("''", "'")
  return [...cleanText(title).replace(/\s+/g, ' ').trim()].slice(0, DIAGRAM_LIMITS.name).join('')
}

/** Problems or notes as sentences, those that say the same named with all their lines. */
export function mermaidSentences(lines: readonly MermaidLine[]): string[] {
  const by = new Map<string, number[]>()
  for (const { line, message } of lines) by.set(message, [...(by.get(message) ?? []), line])
  return [...by].map(
    ([message, at]) => `${at.length > 1 ? 'Lines' : 'Line'} ${at.join(', ')}: ${message}`,
  )
}
