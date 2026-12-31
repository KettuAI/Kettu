import { findCodeNotes } from './fences'
import { isBuiltInReplyCardKind, type ReplyCard } from './types'

// Reads a card's block. Models say one thing in several ways, so what they usually write is taken
// as well as what they were told: a task list for steps, a table without its outer pipes, a rule
// or a header left out, "(recommended)" on an option.

/** Names a block may give that belong to one of the built-in cards. */
const ALIASES: Readonly<Record<string, readonly [type: string, kind?: string]>> = {
  stat: ['stats'],
  metric: ['stats'],
  metrics: ['stats'],
  bar: ['chart', 'bar'],
  column: ['chart', 'column'],
  line: ['chart', 'line'],
  area: ['chart', 'area'],
  stacked: ['chart', 'stacked'],
  share: ['chart', 'share'],
  pie: ['chart', 'share'],
  donut: ['chart', 'share'],
  scatter: ['chart', 'scatter'],
  link: ['links'],
  file: ['files'],
  fact: ['facts'],
  point: ['points'],
  step: ['steps'],
  check: ['checks'],
  question: ['ask'],
  questions: ['ask'],
  schedule: ['timeline'],
  agenda: ['timeline'],
}

const SETTING = /^([a-z]+):\s*(.*)$/i
/** The settings of the cards that carry text as it is, which ends them at the first other line. */
const RAW_SETTING =
  /^(title|file|lang|language|note|to|cc|subject|kind|submit|tone|height|src):\s*(.*)$/i
const RULE_ROW = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/

const unquoted = (value: string): string => /^"([^"]*)"$/.exec(value.trim())?.[1] ?? value.trim()

/** The cells of a row, split at pipes not preceded by an odd run of backslashes. */
function cellsOf(line: string): string[] {
  let body = line.trim().replace(/^[-*]\s+(?=[^|]*\s\|)/, '')
  if (body.startsWith('|')) body = body.slice(1)
  if (body.endsWith('|')) {
    let trailingSlashes = 0
    for (let i = body.length - 2; i >= 0 && body[i] === '\\'; i--) trailingSlashes++
    if (trailingSlashes % 2 === 0) {
      body = body.slice(0, body.length - 1 - trailingSlashes / 2)
    }
  }
  const cells: string[] = []
  let current = ''
  let slashes = 0
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (ch === '\\') {
      slashes++
      continue
    }
    if (ch === '|') {
      if (slashes % 2 === 1) {
        current += `${'\\'.repeat((slashes - 1) / 2)}|`
      } else {
        if (slashes > 0) current += '\\'.repeat(slashes / 2)
        cells.push(current.trim())
        current = ''
      }
      slashes = 0
      continue
    }
    if (slashes > 0) {
      current += '\\'.repeat(slashes)
      slashes = 0
    }
    current += ch
  }
  if (slashes > 0) current += '\\'.repeat(slashes)
  cells.push(current.trim())
  return cells
}

interface Draft {
  type: string
  set: Record<string, string>
  outs: string[]
  head: string[] | null
  rows: string[][]
  raw: string | null
  text: string[] | null
  done: boolean
}

/** The card a fence names after `ui`, as in "ui chart" or "ui kettu/gantt"; `table` for none. */
export function replyCardName(meta: string | undefined): string {
  return /^\s*@?([\w-]+(?:\/[\w.-]+)?)/.exec(meta ?? '')?.[1]?.toLowerCase() ?? 'table'
}

/** Whether the first content lines after settings form a Markdown table (header + rule row). */
function startsWithTable(source: string): boolean {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  let at = 0
  while (at < lines.length && (lines[at]!.trim() === '' || RAW_SETTING.test(lines[at]!))) at++
  const head = lines[at] ?? ''
  const rule = lines[at + 1] ?? ''
  return head.includes('|') && rule.includes('-') && RULE_ROW.test(rule)
}

/**
 * Reads the block of the card `name`. `installed` finds the card from the Marketplace that a name
 * without its author means.
 */
export function parseReplyCard(
  name: string,
  source: string,
  done: boolean,
  installed?: (name: string) => string | null,
): ReplyCard {
  const alias = isBuiltInReplyCardKind(name) || name.includes('/') ? undefined : ALIASES[name]
  const rawType = alias?.[0] ?? name
  const type = isBuiltInReplyCardKind(rawType)
    ? rawType
    : rawType.includes('/')
      ? rawType
      : (rawType === 'code' || rawType === 'draft') && !startsWithTable(source)
        ? rawType
        : (installed?.(rawType) ?? rawType)
  const card: Draft = {
    type,
    set: alias?.[1] ? { kind: alias[1] } : {},
    outs: [],
    head: null,
    rows: [],
    raw: null,
    text: null,
    done,
  }
  let lines = source.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')
  if (type === 'code' || type === 'draft' || type === 'app') lines = readRaw(card, lines)
  readLines(card, lines)
  if (done && card.rows.length === 0 && !card.raw?.trim() && card.set.images === undefined) {
    card.text = lines.filter((line) => line.trim() !== '' && !SETTING.test(line))
  }
  settle(card)
  return card
}

/** Takes the settings and the text of a card that carries text; gives back the notes after code. */
function readRaw(card: Draft, all: string[]): string[] {
  let lines = all
  let at = 0
  for (; at < lines.length; at++) {
    const match = RAW_SETTING.exec(lines[at]!)
    if (!match) break
    const [, key, value] = match
    if (card.done || at < lines.length - 1 || key!.toLowerCase() === 'title') {
      card.set[key!.toLowerCase()] = unquoted(value!)
    }
  }
  if (card.type === 'code') {
    if (at > 0 && /^\s*$/.test(lines[at] ?? 'x')) at++
    // The line being written may still turn out to be a setting.
    else if (!card.done && at >= lines.length - 1) at = lines.length
    if (!card.done && /^`+$/.test(lines.at(-1) ?? '')) lines = lines.slice(0, -1)
    const notes = findCodeNotes(lines, at, card.done)
    card.raw = lines.slice(at, notes < 0 ? undefined : notes).join('\n')
    return notes < 0 ? [] : lines.slice(notes)
  }
  if (/^(?:-{3,})?\s*$/.test(lines[at] ?? 'x')) at++
  // The line being written may still turn out to be a setting.
  else if (!card.done && at >= lines.length - 1) at = lines.length
  if (!card.done && /^`+$/.test(lines.at(-1) ?? '')) lines = lines.slice(0, -1)
  card.raw = lines
    .slice(at)
    .join('\n')
    .replace(/^(?:-{3,}|\s*```\w*)\s*\n/, '')
    .replace(/\n\s*```\s*$/, '')
  return []
}

function readLines(card: Draft, lines: readonly string[]): void {
  // Whether the header is one the model wrote, rather than one put in for a list.
  let written = false
  let ruled = false
  lines.forEach((line, i) => {
    const partial = !card.done && i === lines.length - 1
    if (/^\s*\|/.test(line) || (/\s\|\s/.test(line) && (card.head || !/^[a-z]+:/i.test(line)))) {
      if (partial) return
      if (RULE_ROW.test(line)) {
        if (!card.head || !ruled || card.type !== 'choice' || card.set.literal !== 'true') {
          if (card.head) ruled = true
          return
        }
      }
      const cells = cellsOf(line)
      if (card.head) card.rows.push(cells)
      else {
        card.head = cells
        written = true
      }
      return
    }
    const item = /^\s*(?:[-*]|\d+\.)\s+(?:\[([ xX~-])\]\s*)?(.+)$/.exec(line)
    if (item && !written) {
      if (partial) return
      const [, box, text] = item
      card.head ??= ['', '']
      card.rows.push([
        text!,
        box !== undefined && /x/i.test(box)
          ? 'done'
          : box === ' '
            ? 'waiting'
            : /中$|^正在|ing\b/.test(text!)
              ? 'running'
              : box !== undefined
                ? 'waiting'
                : '',
      ])
      return
    }
    const match = SETTING.exec(line)
    if (!match) return
    const key = match[1]!.toLowerCase()
    if (key === 'out') {
      if (!partial) card.outs.push(match[2]!)
    } else if (!partial || key === 'title') card.set[key] = unquoted(match[2]!)
  })
}

const RECOMMENDED = /\s*[（(]\s*(?:推荐|建议|首选|おすすめ|추천|recommended)\s*[)）]\s*$/i
const SAYS_RECOMMENDED = /^(?:我(?:的)?|最)?(?:推荐|建议)[：:，,]\s*/

/** Brings the usual ways to say one thing to one. */
function settle(card: Draft): void {
  const { rows, set } = card
  if (card.type === 'choice' && set.literal === 'true') {
    set.title ??= set.question ?? ''
    if (set.title === '') delete set.title
    return
  }
  const numbered = (row: string[], i: number) =>
    new RegExp(`^${i + 1}[.、)]\\s*\\S`).test(row[0] ?? '')
  if (card.type !== 'table' && rows.length > 1 && rows.every(numbered)) {
    for (const row of rows) row[0] = row[0]!.replace(/^\d+[.、)]\s*/, '')
  }
  const marked = (names: readonly string[]): number =>
    names.findIndex((name) => RECOMMENDED.test(name))
  if (card.type === 'choice') {
    set.title ??= set.question ?? ''
    if (set.title === '') delete set.title
    for (const row of rows) {
      if (row.slice(1).some((cell) => cell !== '')) continue
      const said = /^(.{1,24}?)[：:]\s*(.+)$/.exec(row[0] ?? '')
      if (said) row.splice(0, 2, said[1]!, said[2]!)
    }
    const own = rows.filter((row) => SAYS_RECOMMENDED.test(row[1] ?? ''))
    if (own.length === 1) {
      set.best ??= own[0]![0]!
      own[0]![1] = own[0]![1]!.replace(SAYS_RECOMMENDED, '')
    }
    const at = marked(rows.map((row) => row[0] ?? ''))
    if (at >= 0) {
      rows[at]![0] = rows[at]![0]!.replace(RECOMMENDED, '')
      set.best ??= rows[at]![0]!
    }
  }
  if (card.type === 'compare' && card.head) {
    const at = marked(card.head)
    if (at >= 0) {
      card.head[at] = card.head[at]!.replace(RECOMMENDED, '')
      set.best ??= card.head[at]!
    }
  }
  // One point of a line with a note in brackets is the point to mark.
  if (card.type === 'chart' && /line|area|column/.test(set.kind ?? '') && set.mark === undefined) {
    const noted = rows.flatMap((row) => {
      const match = /^(.+?)\s*[（(](.+?)[)）]$/.exec(row[0] ?? '')
      return match ? [{ row, at: match[1]!, note: match[2]! }] : []
    })
    if (noted.length === 1) {
      const { row, at, note } = noted[0]!
      row[0] = at
      set.mark = `${at}\t${note}`
    }
  }
}

/** The point a chart's `mark` names and what happened there. */
export function markOf(set: ReplyCard['set'], names: readonly string[]): [string, string] | null {
  const { mark } = set
  if (mark === undefined) return null
  if (mark.includes('\t')) {
    const [at, note] = mark.split('\t') as [string, string]
    return [at, note]
  }
  // The longest name first, since a name may hold spaces, as "Dec 18" does.
  const at = [...names].sort((a, b) => b.length - a.length).find((name) => mark.startsWith(name))
  return at ? [at, mark.slice(at.length).replace(/^[\s:：,，]+/, '')] : null
}

/** A setting that lists names, split at commas. */
export function listOf(value: string | undefined): string[] {
  return (value ?? '')
    .split(/\s*[,，、]\s*/)
    .map((name) => name.trim())
    .filter((name) => name !== '')
}

/** The names a setting lists that are among `known`, which may hold commas of their own. */
export function namesOf(value: string | undefined, known: readonly string[]): string[] {
  const whole = (value ?? '').trim()
  if (known.includes(whole)) return [whole]
  const listed = listOf(value)
  return known.filter((name) => listed.includes(name))
}
