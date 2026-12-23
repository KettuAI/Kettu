// What changed in an MCP tool since the user accepted it, as the sentences the review window says.
// The words come from a server Kettu does not trust, so whatever differs gets a sentence, if only
// that the parameter or the definition changed, and the tool's details list all it says now.

import type { McpToolDefinition } from './mcp-insight'
import { canonicalJson, isRecord, normalizeInputSchema } from './mcp-tool-schema'
import { wordDiff } from './word-diff'

export interface ToolParam {
  /** Its path as JSON, since a name may hold any character. */
  key: string
  parent: string | null
  /** Its path as shown, such as `reason.en`. */
  name: string
  required: boolean
  /** JSON Schema's names; `array:string` is a list of strings. Empty when the schema gives none. */
  types: string[]
  /** Each as JSON, so that 1 and "1" stay apart; `plain` is how one is shown. */
  choices: string[] | null
  /** As JSON too. */
  default: string | null
  description: string
  /** Everything else its schema says, as `key: value` in JSON. */
  rest: string[]
}

export interface ToolParams {
  params: ToolParam[]
  /** What the schema says beside its parameters, as `key: value` in JSON. */
  rest: string[]
}

/** How a text changed, in the server's own words where they are few enough to quote. */
export type TextNote =
  | { how: 'added' | 'removed'; text: string }
  | { how: 'replaced'; from: string; to: string }
  | { how: 'places'; count: number }
  | { how: 'rewritten' | 'edited' }

export type ToolNote =
  | { kind: 'param-added'; param: string; required: boolean }
  | {
      kind: 'param-removed' | 'required' | 'optional' | 'choices-lifted' | 'default-gone' | 'param'
      param: string
    }
  | { kind: 'type'; param: string; from: string[]; to: string[] }
  | {
      kind: 'choices-added' | 'choices-removed' | 'choices-set'
      param: string
      choices: string[]
    }
  | { kind: 'default-set'; param: string; to: string }
  | { kind: 'default'; param: string; from: string; to: string }
  | { kind: 'param-text'; param: string; text: TextNote }
  | { kind: 'text'; text: TextNote }
  | { kind: 'definition' }

export interface ToolChangeNotes {
  notes: ToolNote[]
  /** The parameters, by key, the details mark as new or changed. */
  marks: ReadonlyMap<string, 'added' | 'changed'>
}

/** The most sentences a row says before it counts the rest. */
export const MAX_NOTES = 3
/** Parameters nested deeper stay as JSON in the one that holds them. */
const MAX_DEPTH = 4
const QUOTE_CHARS = 160

/** A choice or a default as it is shown: a text without its quotes, anything else as JSON. */
export function plain(json: string): string {
  const value: unknown = JSON.parse(json)
  return typeof value === 'string' && value !== '' ? value : json
}

function leftovers(rest: Record<string, unknown>): string[] {
  return Object.entries(rest).map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
}

/** The names of a union that only names types, such as a string or null. */
function unionTypes(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const names: string[] = []
  for (const part of value) {
    if (!isRecord(part) || typeof part.type !== 'string' || Object.keys(part).length !== 1) {
      return null
    }
    names.push(part.type)
  }
  return names
}

function takeTypes(rest: Record<string, unknown>): string[] {
  const { type } = rest
  if (typeof type === 'string') {
    delete rest.type
    return [type]
  }
  if (Array.isArray(type) && type.every((name): name is string => typeof name === 'string')) {
    delete rest.type
    return type.toSorted()
  }
  if (type !== undefined) return []
  for (const union of ['anyOf', 'oneOf']) {
    const names = unionTypes(rest[union])
    if (!names) continue
    delete rest[union]
    return names.toSorted()
  }
  return []
}

function takeChoices(rest: Record<string, unknown>): string[] | null {
  if (Array.isArray(rest.enum)) {
    const choices = rest.enum.map((choice) => JSON.stringify(choice))
    delete rest.enum
    return choices
  }
  if (rest.const === undefined) return null
  const only = JSON.stringify(rest.const)
  delete rest.const
  return [only]
}

/** Takes the parameters out of a schema, each after the one that holds it, required ones first. */
function takeParams(
  schema: Record<string, unknown>,
  parent: { path: string[]; name: string } | null,
  out: ToolParam[],
): void {
  const { properties } = schema
  const path = parent?.path ?? []
  if (!isRecord(properties) || path.length >= MAX_DEPTH) return
  delete schema.properties
  const names = Object.keys(properties)
  const listed = Array.isArray(schema.required) ? (schema.required as unknown[]) : []
  const required = new Set(listed)
  const strangers = listed.filter((name) => typeof name !== 'string' || !names.includes(name))
  if (strangers.length > 0) schema.required = strangers
  else if (Array.isArray(schema.required)) delete schema.required
  for (const name of [
    ...names.filter((name) => required.has(name)),
    ...names.filter((name) => !required.has(name)),
  ]) {
    const own = [...path, name]
    takeParam(properties[name], own, {
      key: JSON.stringify(own),
      parent: parent ? JSON.stringify(path) : null,
      name: parent ? `${parent.name}.${name}` : name,
      required: required.has(name),
      out,
    })
  }
}

function takeParam(
  schema: unknown,
  path: string[],
  at: Pick<ToolParam, 'key' | 'parent' | 'name' | 'required'> & { out: ToolParam[] },
): void {
  const { out, ...place } = at
  const param: ToolParam = {
    ...place,
    types: [],
    choices: null,
    default: null,
    description: '',
    rest: [],
  }
  out.push(param)
  if (!isRecord(schema)) {
    param.rest = [JSON.stringify(schema)]
    return
  }
  const rest = { ...schema }
  param.types = takeTypes(rest)
  param.choices = takeChoices(rest)
  if (rest.default !== undefined) {
    param.default = JSON.stringify(rest.default)
    delete rest.default
  }
  if (typeof rest.description === 'string') {
    param.description = rest.description
    delete rest.description
  }
  takeParams(rest, { path, name: param.name }, out)
  if (isRecord(rest.items)) {
    const items = { ...rest.items }
    param.choices ??= takeChoices(items)
    const list = param.types.indexOf('array')
    if (list >= 0 && typeof items.type === 'string') {
      param.types = param.types.with(list, `array:${items.type}`)
      delete items.type
    }
    // The paths of what the items hold would meet those of the parameter's own.
    if (!isRecord(schema.properties)) takeParams(items, { path, name: `${param.name}[]` }, out)
    if (Object.keys(items).length > 0) rest.items = items
    else delete rest.items
  }
  param.rest = leftovers(rest)
}

/** A tool's parameters as it lists them, and all else its schema says. */
export function toolParams(inputSchema: unknown): ToolParams {
  const schema = normalizeInputSchema(inputSchema ?? null)
  if (!isRecord(schema))
    return { params: [], rest: schema === null ? [] : [JSON.stringify(schema)] }
  const rest = { ...schema }
  const params: ToolParam[] = []
  takeParams(rest, null, params)
  if (rest.type === 'object') delete rest.type
  return { params, rest: leftovers(rest) }
}

/** Words, each mark and each space on its own, and Chinese and Japanese by the character. */
const pieces = (text: string): string[] =>
  text.match(
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}_])+|\s+|[^\p{L}\p{N}_\s]/gu,
  ) ?? []

const words = (text: string): string[] =>
  pieces(text).filter((piece) => /[\p{L}\p{N}_]/u.test(piece))

/** A passage to quote: without the marks at its ends, and cut when it is long. */
function quote(text: string): string {
  const bare = text.replace(/\s+/g, ' ').replace(/^[\s,;:.，；：。、]+|[\s,;:.，；：。、]+$/gu, '')
  return bare.length > QUOTE_CHARS ? `${bare.slice(0, QUOTE_CHARS - 1).trimEnd()}…` : bare
}

interface Hunk {
  removed: string
  added: string
}

/** The changed passages, those with at most two words between them as one, and the words kept. */
function hunksOf(before: string, after: string): { hunks: Hunk[]; kept: number } {
  const a = pieces(before)
  const b = pieces(after)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a.at(-1 - end) === b.at(-1 - end))
    end++
  const ends = [...a.slice(0, start), ...a.slice(a.length - end)]
  let kept = words(ends.join(' ')).length
  const hunks: Hunk[] = []
  let open: Hunk | null = null
  let between = ''
  const cut = (parts: string[]) => parts.join('')
  for (const part of wordDiff(
    cut(a.slice(start, a.length - end)),
    cut(b.slice(start, b.length - end)),
    pieces,
  )) {
    if (part.op === 'same') {
      kept += words(part.text).length
      between += part.text
      if (words(between).length > 2) open = null
      continue
    }
    if (!open) hunks.push((open = { removed: '', added: '' }))
    else if (between) {
      open.removed += between
      open.added += between
    }
    between = ''
    open[part.op] += part.text
  }
  return { hunks, kept }
}

/** How a text changed: a few passages in their own words, more by their number. */
export function textNotes(before: string, after: string): TextNote[] {
  if (before === after) return []
  const { hunks, kept } = hunksOf(before, after)
  const was = words(before).length
  if (was > 0 && words(after).length > 0 && kept < was / 2) return [{ how: 'rewritten' }]
  if (hunks.length > 2) return [{ how: 'places', count: hunks.length }]
  const notes = hunks.flatMap((hunk): TextNote[] => {
    const from = quote(hunk.removed)
    const to = quote(hunk.added)
    if (from === to) return []
    if (!from) return [{ how: 'added', text: to }]
    if (!to) return [{ how: 'removed', text: from }]
    return [{ how: 'replaced', from, to }]
  })
  // Only spaces or marks differ, or passages that read the same once they are cut.
  return notes.length === hunks.length && notes.length > 0 ? notes : [...notes, { how: 'edited' }]
}

/** Whether a parameter's description changed only by naming the choices that came or went. */
function onlyNamesChoices(before: ToolParam, after: ToolParam, came: string[], went: string[]) {
  if (came.length + went.length === 0) return false
  const cameWords = new Set(came.flatMap(words))
  const wentWords = new Set(went.flatMap(words))
  return hunksOf(before.description, after.description).hunks.every(
    (hunk) =>
      words(hunk.added).every((word) => cameWords.has(word)) &&
      words(hunk.removed).every((word) => wentWords.has(word)),
  )
}

const same = (a: readonly string[], b: readonly string[]) => canonicalJson(a) === canonicalJson(b)

function paramNotes(before: ToolParam, after: ToolParam): ToolNote[] {
  const param = after.name
  const notes: ToolNote[] = []
  let other = !same(before.rest, after.rest)
  if (before.required !== after.required) {
    notes.push({ kind: after.required ? 'required' : 'optional', param })
  }
  if (!same(before.types, after.types)) {
    notes.push({ kind: 'type', param, from: before.types, to: after.types })
  }
  const came = (after.choices ?? []).filter((choice) => !before.choices?.includes(choice))
  const went = (before.choices ?? []).filter((choice) => !after.choices?.includes(choice))
  if (!before.choices && after.choices) {
    notes.push({ kind: 'choices-set', param, choices: after.choices })
  } else if (before.choices && !after.choices) notes.push({ kind: 'choices-lifted', param })
  else if (before.choices && after.choices) {
    if (came.length > 0) notes.push({ kind: 'choices-added', param, choices: came })
    if (went.length > 0) notes.push({ kind: 'choices-removed', param, choices: went })
    if (came.length + went.length === 0 && !same(before.choices, after.choices)) other = true
  }
  if (before.default !== after.default) {
    if (after.default === null) notes.push({ kind: 'default-gone', param })
    else if (before.default === null) notes.push({ kind: 'default-set', param, to: after.default })
    else notes.push({ kind: 'default', param, from: before.default, to: after.default })
  }
  if (!onlyNamesChoices(before, after, came, went)) {
    for (const text of textNotes(before.description, after.description)) {
      notes.push({ kind: 'param-text', param, text })
    }
  }
  if (other) notes.push({ kind: 'param', param })
  return notes
}

/** Everything that changed in a tool the user accepted before, as one note each. */
export function toolChangeNotes(
  before: McpToolDefinition,
  after: McpToolDefinition,
): ToolChangeNotes {
  const was = toolParams(before.inputSchema)
  const now = toolParams(after.inputSchema)
  const old = new Map(was.params.map((param) => [param.key, param]))
  const current = new Map(now.params.map((param) => [param.key, param]))
  const marks = new Map<string, 'added' | 'changed'>()
  const notes: ToolNote[] = []
  for (const param of now.params) {
    const earlier = old.get(param.key)
    if (!earlier) {
      marks.set(param.key, 'added')
      // What a new parameter holds is new with it.
      if (param.parent !== null && marks.get(param.parent) === 'added') continue
      notes.push({ kind: 'param-added', param: param.name, required: param.required })
      continue
    }
    const changed = paramNotes(earlier, param)
    if (changed.length > 0) marks.set(param.key, 'changed')
    notes.push(...changed)
  }
  for (const param of was.params) {
    if (current.has(param.key)) continue
    const holder = param.parent
    if (holder !== null && !current.has(holder)) continue
    notes.push({ kind: 'param-removed', param: param.name })
  }
  if (!same(was.rest, now.rest)) notes.push({ kind: 'definition' })
  for (const text of textNotes(before.description ?? '', after.description ?? '')) {
    notes.push({ kind: 'text', text })
  }
  return { notes: notes.length > 0 ? notes : [{ kind: 'definition' }], marks }
}

/**
 * The notes a row says, at most three in their order. Changed wording steers an agent the most,
 * so it is never what the count of the rest leaves out while another note is said.
 */
export function rowNotes(notes: readonly ToolNote[]): { said: ToolNote[]; more: number } {
  if (notes.length <= MAX_NOTES) return { said: [...notes], more: 0 }
  const rank = (note: ToolNote) => (note.kind === 'text' ? 0 : note.kind === 'param-text' ? 1 : 2)
  const chosen = new Set([...notes].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_NOTES))
  return { said: notes.filter((note) => chosen.has(note)), more: notes.length - MAX_NOTES }
}
