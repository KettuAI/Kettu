// What the skills and commands of a package let an agent do without asking, and which of it a newer
// version adds or widens. What counts is decided in `agent-texts.ts` alone, which also holds what a
// script writes to it: here the user sees it before they agree.

import { createHash } from 'node:crypto'
import path from 'node:path'
import { allowanceKey, type PluginAllowance } from '@shared/plugin-allowances'
import type { PluginContents } from '@shared/plugins'
import { toolsNamed } from '../marketplace/skill-catalog'
import { grantsOf, plainKey, textAt, type TextGrant } from '../plugin-runtime/agent-texts'
import { foldName } from '../plugin-runtime/git-folder'
import { readPackageFolder, type PackageFile } from './package'

type Items = Pick<PluginContents, 'skills' | 'commands'>
type Allowed = Pick<PluginAllowance, 'kind' | 'what' | 'high' | 'digest'>

/** A tool as `allowed-tools` names one: its name, and in parentheses what it may be used for. */
const TOOL = /^([\w.-]+|\*)(?:\((.*)\))?$/s
/** Tools that only read, by `plainKey`; what any other may do is not known, or more than that. */
const READS: ReadonlySet<string> = new Set([
  'read',
  'readfile',
  'view',
  'grep',
  'glob',
  'ls',
  'list',
  'search',
  'webfetch',
  'websearch',
  'notebookread',
  'todoread',
  'todowrite',
  'askuserquestion',
])
/** What an MCP server's tool does is the server's affair, which the user sees apart from this. */
const MCP_TOOL = /^mcp__/i
/** A shell command as a rule names it, of plain words, and whether more may follow. */
const COMMAND = /^([\w.:/=@+-]+(?: [\w.:/=@+-]+)*?)(:\*| \*)?$/
const WHAT_CHARS = 200

/** The path an agent finds a file of the package at, below its own folder; null when it does not. */
function placeOf(
  items: Items,
  at: string,
): { item: 'skill' | 'command'; name: string; at: string } | null {
  const command = items.commands.find((each) => each.path === at)
  if (command) return { item: 'command', name: command.name, at: `commands/${command.name}.md` }
  const skill = items.skills.find((each) => at.startsWith(`${each.path}/`))
  if (!skill) return null
  const inner = at.slice(skill.path.length + 1)
  return { item: 'skill', name: skill.name, at: `skills/${skill.name}/${inner}` }
}

/** What the skills and commands of a package allow, each thing of an item once. */
export function allowancesIn(items: Items, files: readonly PackageFile[]): PluginAllowance[] {
  const found = new Map<string, PluginAllowance>()
  for (const file of files) {
    const place = placeOf(items, file.path)
    const text = place && textAt('.agents', place.at.split('/').map(foldName))
    if (!text) continue
    const { item, name } = place
    for (const allowed of grantsOf(text, file.data).flatMap(allowedBy)) {
      const allowance = { item, name, ...allowed }
      found.set(allowanceKey(allowance), allowance)
    }
  }
  return [...found.values()]
}

/**
 * Reads what installed plugins allow whose records are from before that was kept, each from its
 * package in `root`. One that cannot be read goes on without, so all of its next version is new.
 */
export async function readAllowances<T extends { contents: PluginContents }>(
  records: readonly T[],
  root: (record: T) => string,
): Promise<void> {
  for (const record of records) {
    const { contents } = record
    if (contents.allows) continue
    const { skills, commands } = contents
    const folders = new Set([
      ...skills.map((skill) => skill.path),
      ...commands.map((command) => path.posix.dirname(command.path)),
    ])
    const files: PackageFile[] = []
    try {
      for (const at of folders) {
        const read = await readPackageFolder(path.join(root(record), ...at.split('/')))
        files.push(...read.map((file) => ({ ...file, path: `${at}/${file.path}` })))
      }
      contents.allows = allowancesIn(contents, files)
    } catch {
      continue
    }
  }
}

function allowedBy(grant: TextGrant): Allowed[] {
  const tools = grant.says && plainKey(grant.what) === 'allowedtools' ? toolsOf(grant.says) : null
  if (tools) return tools.map((what) => ({ kind: 'tool', what, high: !onlyReads(what) }))
  const what =
    grant.kind === 'field' && grant.says
      ? [`${grant.what}:`, grant.says.value, ...grant.says.below].join(' ')
      : grant.what
  return [
    {
      kind: grant.kind,
      what: short(what),
      high: true,
      digest: createHash('sha256').update(grant.basis).digest('hex'),
    },
  ]
}

/** The tools a field names; null when it is not a list of tools as `TOOL` has them. */
function toolsOf({ value, below }: NonNullable<TextGrant['says']>): string[] | null {
  const items = below.filter((line) => /^\s*-(?:\s|$)/.test(line)).length
  if (/^[&*!{]/.test(value) || (items > 0 && (items < below.length || value !== ''))) return null
  const tools = toolsNamed(['---', `allowed-tools: ${value}`, ...below, '---'].join('\n'))
  if (tools.length === 0) return below.length === 0 && /^(?:\[\s*\])?$/.test(value) ? [] : null
  return tools.every((tool) => tool.length <= WHAT_CHARS && TOOL.test(tool)) ? tools : null
}

function onlyReads(tool: string): boolean {
  const name = TOOL.exec(tool)![1]!
  return READS.has(plainKey(name)) || MCP_TOOL.test(name)
}

/** What `after` allows that `before` did not: something new, or more than it had of it. */
export function addedAllowances(
  before: readonly PluginAllowance[],
  after: readonly PluginAllowance[],
): PluginAllowance[] {
  return after.filter(
    (now) =>
      !before.some(
        (was) =>
          allowanceKey(was) === allowanceKey(now) ||
          (was.kind === 'tool' &&
            now.kind === 'tool' &&
            was.item === now.item &&
            was.name === now.name &&
            covers(was.what, now.what)),
      ),
  )
}

/** Whether a tool allowed as `was` takes in all of `now`; false when that cannot be told. */
function covers(was: string, now: string): boolean {
  const [, tool, before] = TOOL.exec(was) ?? []
  const [, same, after] = TOOL.exec(now) ?? []
  if (tool === undefined || tool !== same) return false
  if (before === undefined) return true
  // What the parentheses mean is known for a shell only.
  if (tool !== 'Bash') return false
  if (before === '*') return true
  if (after === undefined) return false
  const wide = COMMAND.exec(before)
  const narrow = COMMAND.exec(after)
  if (!wide?.[2] || !narrow) return false
  return narrow[1] === wide[1] || narrow[1]!.startsWith(`${wide[1]!} `)
}

function short(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > WHAT_CHARS ? `${line.slice(0, WHAT_CHARS)}…` : line
}
