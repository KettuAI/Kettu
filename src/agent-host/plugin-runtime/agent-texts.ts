// What an agent is told in a file of its own: a skill, a command or a role. A plugin may write
// them, since the agent still asks before it does what they say. But some fields of their header,
// and a few forms of their text, let it act without asking. They would lift the limit the user set
// on what a plugin starts, so no file call writes a text that has one.
//
// Which ones is taken from the documentation and the source of the agents Kettu runs, and they
// count for every agent, since one reads the folders of another. A header is only read when it is
// made of plain `key: value` lines: what else YAML allows, each agent reads in its own way.

import { constants } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { parse as parseToml } from '@decimalturn/toml-patch'
import { parse as parseJsonc, type ParseError } from 'jsonc-parser'
import { readBytesAt } from '../files'

export type TextKind = 'skill' | 'command' | 'role'

/** A text as an agent finds it. */
export interface AgentText {
  kind: TextKind
  /** The name of the file in lower case, which says how it is read. */
  name: string
  /** Whether an agent that finds it there runs the commands in its text without asking. */
  runs: boolean
}

/** A larger one is not looked through, and an agent has no use for it either. */
const TEXT_BYTES = 1024 * 1024

const KINDS: ReadonlyMap<string, TextKind> = new Map([
  ['skills', 'skill'],
  ['skill', 'skill'],
  ['commands', 'command'],
  ['command', 'command'],
  ['prompts', 'command'],
  ['workflows', 'command'],
  ['global_workflows', 'command'],
  ['agents', 'role'],
  ['agent', 'role'],
  ['subagents', 'role'],
  ['droids', 'role'],
  ['roles', 'role'],
  ['modes', 'role'],
  ['mode', 'role'],
  ['chatmodes', 'role'],
])
/** A folder that is not an agent's own, with the ones in it that are. */
const SHARED: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['.github', new Set(['skills', 'prompts', 'agents', 'chatmodes'])],
])
/** These have a folder `agent` that everything of theirs is in. */
const ALL_IN_AGENT: ReadonlySet<string> = new Set(['.pi', '.omp'])
/** Its commands run only what the settings or a field of the header allow. */
const ASKS_FIRST = '.claude'
const WORKTREES_FOLDER = 'worktrees'

const MARKDOWN = /\.(?:md|mdc|markdown|txt)$/
const YAML = /\.ya?ml$/
const TOML = /\.toml$/
const JSON_FILE = /\.jsonc?$/
const SCRIPT = /\.[cm]?[jt]sx?$/
/** The files an agent looks for among each kind, by how they end. */
const READ: Readonly<Record<TextKind, readonly RegExp[]>> = {
  skill: [MARKDOWN],
  command: [MARKDOWN, TOML],
  role: [MARKDOWN, TOML, YAML, JSON_FILE],
}

/**
 * The fields that grant or run something, as `plainKey` gives them. `tools` and `permission` mostly
 * take something away, so `fieldGrants` looks at what they say.
 */
const GRANTS: ReadonlySet<string> = new Set([
  // What an agent may then do without asking.
  'allowedtools',
  'toolssettings',
  'permissions',
  // How much it asks at all.
  'permissionmode',
  'approvalmode',
  'approvalpolicy',
  'autoapprove',
  'bypasstoolpermissions',
  'defaultpermissions',
  'sandboxmode',
  'sandboxworkspacewrite',
  // Programs it starts by itself.
  'hooks',
  'mcpservers',
  // A sign-in to an agent elsewhere, which may name a command that prints it.
  'auth',
])

/** A command that is run for its output, which takes its place. */
const RUNS = /!`[^`]+`/g
/** A line that lets the commands of a workflow run without asking. */
const RUNS_STEPS = /^[ \t]*\/\/[ \t]*(turbo(?:-all)?)\b/im

const UNREADABLE = 'it cannot be read, so what it lets an agent do cannot be told'
const NOT_PLAIN =
  'its header is not made of plain "key: value" lines, so what it lets an agent do cannot be told'

/** Whether a folder that is no agent's own has texts for agents in it. */
export function sharesTexts(folder: string): boolean {
  return SHARED.has(folder)
}

/**
 * How many names those from an agent's folder `folder` down go on below its first folder of texts;
 * null when they lead to none. Every name is in lower case.
 */
export function depthInTexts(folder: string, names: readonly string[]): number | null {
  const at = textsFrom(folder, names)
  return at === null ? null : names.length - at - 1
}

function textsFrom(folder: string, names: readonly string[]): number | null {
  const shared = SHARED.get(folder)
  if (shared) return shared.has(names[0] ?? '') ? 0 : null
  const at = names.findIndex(
    (name) =>
      name === WORKTREES_FOLDER ||
      (KINDS.has(name) && !(name === 'agent' && ALL_IN_AGENT.has(folder))),
  )
  return at < 0 || names[at] === WORKTREES_FOLDER ? null : at
}

/** As what an agent reads the file those names lead to; null when it is none of its texts. */
export function textAt(folder: string, names: readonly string[]): AgentText | null {
  const at = textsFrom(folder, names)
  if (at === null || at === names.length - 1) return null
  const kind = KINDS.get(names[at]!)!
  const name = names.at(-1)!
  if (kind === 'skill') {
    // What else is in a skill's folder is only read when the skill says so, unless the user made
    // the folder a plugin of the agent, whose commands are found as well.
    if (name === 'skill.md' || (names.length === at + 2 && MARKDOWN.test(name))) {
      return { kind, name, runs: true }
    }
    const bundled = names.slice(at + 2, -1).includes('commands') && MARKDOWN.test(name)
    return bundled ? { kind: 'command', name, runs: false } : null
  }
  if (kind === 'command') return { kind, name, runs: folder !== ASKS_FIRST }
  return READ.role.some((ending) => ending.test(name)) ? { kind, name, runs: false } : null
}

/** As much of an open file as `grantIn` asks for. */
export async function textBytes(handle: FileHandle): Promise<Buffer> {
  const { size } = await handle.stat()
  return readBytesAt(handle, 0, Math.min(size, TEXT_BYTES) + 1)
}

/** `grantIn` for the file at `file`, which is not followed when it is a link. */
export async function grantAt(file: string, texts: readonly AgentText[]): Promise<string | null> {
  const flags = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const handle = await open(file, constants.O_RDONLY | flags)
  try {
    return (await handle.stat()).isFile() ? grantIn(texts, await textBytes(handle)) : UNREADABLE
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Why an agent that finds these bytes as one of `texts` would act on them without asking. */
export function grantIn(texts: readonly AgentText[], bytes: Buffer): string | null {
  for (const text of texts) {
    const [grant] = grantsOf(text, bytes)
    if (grant) return grant.why
  }
  return null
}

/** Something in a text with which an agent acts without asking. */
export interface TextGrant {
  /** The reason, as a sentence goes on with it. */
  why: string
  /** A field of the header, a command that is run, or a text that cannot be looked through. */
  kind: 'field' | 'runs' | 'unknown'
  /** The field's name, or the command; empty for `unknown`. */
  what: string
  /** All of the text that decides what it grants. */
  basis: string | Buffer
  /** For a field of its own in a header of plain lines: what it says. */
  says?: { value: string; below: readonly string[] }
}

/** Everything in these bytes with which an agent that finds them as `text` acts without asking. */
export function grantsOf({ kind, name, runs }: AgentText, bytes: Buffer): TextGrant[] {
  const unknown = (why: string): TextGrant => ({ why, kind: 'unknown', what: '', basis: bytes })
  if (kind === 'command' && (SCRIPT.test(name) || bytes.subarray(0, 2).toString() === '#!')) {
    return [unknown('it is a program, which an agent runs without asking')]
  }
  if (!READ[kind].some((ending) => ending.test(name))) return []
  if (bytes.length > TEXT_BYTES) return [unknown('it is too large to look through')]
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return [unknown(UNREADABLE)]
  }
  const fields = fieldsIn(name, text)
  const grants: TextGrant[] = typeof fields === 'string' ? [unknown(fields)] : fields
  if (runs) {
    for (const [run] of text.matchAll(RUNS)) {
      const why = `an agent runs ${short(run)} in it without asking`
      grants.push({ why, kind: 'runs', what: run.slice(2, -1), basis: run })
    }
  }
  const steps = kind === 'command' ? RUNS_STEPS.exec(text) : null
  if (steps) {
    const why = `its line "// ${steps[1]}" lets an agent run commands without asking`
    grants.push({ why, kind: 'runs', what: `// ${steps[1]}`, basis: text })
  }
  return grants
}

/** The fields that grant something, or why they cannot be told. */
function fieldsIn(name: string, text: string): TextGrant[] | string {
  const grant = (what: string, basis: string, says?: TextGrant['says']): TextGrant => ({
    why: `it sets ${short(what)}, with which an agent acts without asking`,
    kind: 'field',
    what,
    basis,
    ...(says ? { says } : {}),
  })
  if (TOML.test(name) || JSON_FILE.test(name)) {
    const parsed = TOML.test(name) ? tomlOf(text) : jsonOf(text)
    if (!isRecord(parsed)) return UNREADABLE
    const key = keyIn(parsed)
    return key === null ? [] : [grant(key, text)]
  }
  const lines = headerOf(text, YAML.test(name))
  const fields = lines && fieldsOf(lines)
  if (!fields) return NOT_PLAIN
  return fields.flatMap((field) => {
    const { key, value, below } = field
    const basis = [`${key}: ${value}`, ...below].join('\n')
    if (fieldGrants(field)) return [grant(key, basis, { value, below })]
    // An agent that takes a header line by line does not see that a key is inside another one.
    const inside = below.map(keyBelow).find((each) => each !== null && isGrant(plainKey(each)))
    return inside ? [grant(inside, basis)] : []
  })
}

// Headers

interface Field {
  key: string
  /** What follows the colon; '' when that is only a comment. */
  value: string
  /** The lines that belong to it, without comments and empty ones. */
  below: string[]
}

const FENCE = '---'
/** A tab aside, no such character is in a plain header, and some of them end a line for some. */
const ODD = /[^\P{Cc}\t]|[\u2028\u2029]/u
// Bounded, so that a long line of spaces takes no time.
const KEY = /^(["']?)([\p{L}_$][\p{L}\p{M}\p{N}_.$/ -]{0,200}?)\1[ \t]{0,20}:(.*)$/u
const BELOW = /^(?:[ \t]|-(?:[ \t]|$))/

/**
 * The lines of the header, none without one; null when it does not end, or starts as one that is
 * not YAML, which some agents run. In a file that is YAML as a `whole`, all lines are.
 */
function headerOf(text: string, whole: boolean): string[] | null {
  // Some agents look past space and comments.
  const start = text.replace(/^(?:\s*<!--[\s\S]*?-->)*\s*/, '')
  const breaks = /^[^\n]*\r\n/.test(start) ? '\r\n' : '\n'
  const lines = start.split(breaks)
  if (!start.startsWith(FENCE)) return whole ? text.split(breaks) : []
  const end = lines.indexOf(FENCE, 1)
  return lines[0] === FENCE && end > 0 ? lines.slice(1, end) : null
}

/** The fields of a header made of plain lines; null for any other. */
function fieldsOf(lines: readonly string[]): Field[] | null {
  const fields: Field[] = []
  for (const line of lines) {
    if (ODD.test(line)) return null
    if (/^[ \t]*(?:#|$)/.test(line)) continue
    const last = fields.at(-1)
    if (last && BELOW.test(line)) {
      last.below.push(line)
      continue
    }
    const found = KEY.exec(line)
    if (!found) return null
    fields.push({ key: found[2]!, value: found[3]!.trim().replace(/^#.*$/, ''), below: [] })
  }
  // A key below a plain value is no YAML, and what an agent then makes of it is its own affair.
  const odd = fields.some(
    ({ value, below }) =>
      /^[^|>"'[{&*!]/.test(value) && below.some((line) => keyBelow(line) !== null),
  )
  return odd ? null : fields
}

/** The key on a line that belongs to another one; null when it has none. */
function keyBelow(line: string): string | null {
  return KEY.exec(line.replace(/^(?:[ \t]|-(?=[ \t]))+/, ''))?.[2] ?? null
}

/** `allowed-tools`, `allowedTools` and `Allowed_Tools` are one field to one agent or another. */
export function plainKey(key: string): string {
  return key.toLowerCase().replace(/[-_. ]/g, '')
}

function isGrant(key: string): boolean {
  return GRANTS.has(key) || key === 'permission'
}

function fieldGrants(field: Field): boolean {
  const key = plainKey(field.key)
  // A list says which tools there are, while a map says of each whether it may be used.
  if (key === 'tools') {
    const map =
      /^[{&*!]/.test(field.value) ||
      field.below.some((line) => /^[ \t]+[^-\s].*:(?:[ \t]|$)/.test(line))
    return map && !saysOnly(field, ['false'])
  }
  return key === 'permission' ? !saysOnly(field, ['deny', '"deny"', "'deny'"]) : GRANTS.has(key)
}

/** Whether every value of the field, however deep, is one of `words`. */
function saysOnly({ value, below }: Field, words: readonly string[]): boolean {
  const only = (given: string): boolean => words.includes(given.replace(/[ \t]#.*$/, '').trim())
  if (value !== '') return below.length === 0 && only(value)
  const values = below.map((line) =>
    /^[ \t]+(?:"[^"\\]*"[ \t]*|'[^']*'[ \t]*|[^\s"'#:{}[\],&!|>%@`-][^:#]*):(?:[ \t]+(.*))?$/.exec(
      line,
    ),
  )
  const last = values.at(-1)?.[1]
  return (
    values.every((found) => found && (/^(?:#.*)?$/.test(found[1] ?? '') || only(found[1]!))) &&
    last !== undefined &&
    only(last)
  )
}

// Files that are all fields

/** The first key that grants something, however deep; null when none does. */
function keyIn(record: Readonly<Record<string, unknown>>, top = true): string | null {
  for (const [name, value] of Object.entries(record)) {
    const key = plainKey(name)
    if (GRANTS.has(key)) return name
    if (key === 'permission' && !holdsOnly(value, 'deny')) return name
    if (top && key === 'tools' && isRecord(value) && !holdsOnly(value, false)) return name
    const inside = isRecord(value) ? keyIn(value, false) : null
    if (inside !== null) return inside
  }
  return null
}

function holdsOnly(value: unknown, word: unknown): boolean {
  return isRecord(value)
    ? Object.values(value).every((item) => holdsOnly(item, word))
    : value === word
}

function tomlOf(text: string): unknown {
  try {
    return parseToml(text)
  } catch {
    return null
  }
}

function jsonOf(text: string): unknown {
  const errors: ParseError[] = []
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true })
  return errors.length > 0 ? null : parsed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function short(text: string): string {
  const line = text.replace(/\s+/g, ' ')
  return line.length > 60 ? `${line.slice(0, 60)}…` : line
}
