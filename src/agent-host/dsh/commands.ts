// DeepSeek Harness slash commands and skill discovery for `dsh --profile sdk`.
// The SDK wire exposes no command-listing RPC, and its `session/query` gateway routes exactly four
// first-party commands (`compact`, `plan`, `goal`, `permission`; `feedback` and `export` are not
// dispatched by `session/query` in SDK mode). Skills are discovered from the same filesystem roots
// `@deepseek-ai/dsh-skill-filesystem` scans and merged with any runtime `skill-catalog` event.

import { access, readdir, readFile, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { SlashCommand } from '@shared/thread'
import type { PromptBlock } from '../connection'
import type { Env } from '../find-command'
import { t } from '../i18n'
import { frontmatter } from '../marketplace/frontmatter'
import { SKILL_FILE, SKILL_MD_BYTES } from '../marketplace/skill-catalog'
import { compareVersions, normalizeVersion } from '../versions'
import type { PromptContent, SessionEvent } from './protocol'

/** First `@deepseek-ai/dsh` release whose SDK server implements `session/query`. */
export const DSH_QUERY_MIN_VERSION = '0.2.2-alpha.3'

/**
 * Whether a DeepSeek Harness runtime version is known to support `session/query`.
 * Unknown or non-semver versions return `true` until a runtime explicitly rejects `session/query`.
 */
export function supportsDshQuery(version: string | null | undefined): boolean {
  if (!version) return true
  const normalized = normalizeVersion(version)
  if (!normalized) return true
  return compareVersions(normalized, DSH_QUERY_MIN_VERSION) >= 0
}

/** Built-in commands routed by `@deepseek-ai/dsh-sdk-jsonrpc-server`'s `session/query`. */
const COMMANDS = ['compact', 'plan', 'goal', 'permission'] as const

export type DshCommand = (typeof COMMANDS)[number]

/** Commands that accept arguments after their name. */
const WITH_INPUT = ['plan', 'goal', 'permission'] as const

/** Canonical English names and DSH's built-in Simplified Chinese aliases for SDK query commands. */
const COMMAND_ALIASES: Readonly<Record<string, DshCommand>> = {
  compact: 'compact',
  plan: 'plan',
  goal: 'goal',
  permission: 'permission',
  '\u538b\u7f29': 'compact',
  '\u8ba1\u5212': 'plan',
  '\u76ee\u6807': 'goal',
  '\u6743\u9650': 'permission',
}

/** Matches `@deepseek-ai/dsh-skill`'s `isSkillName` grammar. */
const DSH_SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const MAX_SKILL_NAME_LENGTH = 64

export interface DshSkill {
  name: string
  description: string
}

export interface ScannedDshSkills {
  skills: DshSkill[]
  /** Skill names explicitly disabled for user slash invocation on disk. */
  nonUserInvocable: Set<string>
}

function hintOf(name: DshCommand): string | null {
  const input = (WITH_INPUT as readonly string[]).includes(name)
    ? (name as (typeof WITH_INPUT)[number])
    : null
  return input ? t(`dsh.command.${input}.hint`) : null
}

/**
 * The slash commands a DeepSeek Harness session offers: its SDK-supported built-in commands first,
 * followed by DSH local filesystem skills and any runtime skill-catalog skills, each name once.
 */
export function commandList(
  diskSkills: readonly DshSkill[] = [],
  catalogSkills: readonly DshSkill[] = [],
  nonUserInvocable: ReadonlySet<string> = new Set(),
  includeBuiltins = true,
): SlashCommand[] {
  const commands = new Map<string, SlashCommand>()
  if (includeBuiltins) {
    for (const name of COMMANDS) {
      const hint = hintOf(name)
      commands.set(name, {
        name,
        description: t(`dsh.command.${name}.description`),
        ...(hint ? { inputHint: hint } : {}),
      })
    }
  }
  for (const skill of diskSkills) {
    if (!skill.name || commands.has(skill.name)) continue
    commands.set(skill.name, {
      name: skill.name,
      description: skill.description,
      kind: 'skill',
    })
  }
  for (const skill of catalogSkills) {
    if (!skill.name || commands.has(skill.name) || nonUserInvocable.has(skill.name)) continue
    commands.set(skill.name, {
      name: skill.name,
      description: skill.description,
      kind: 'skill',
    })
  }
  return [...commands.values()]
}

/**
 * Recognizes prompts that `dsh --profile sdk` dispatches as native commands via `session/query`
 * (mirroring `@deepseek-ai/dsh-sdk-jsonrpc-server`'s `queryCommand`), returning null for ordinary
 * prompts and skill invocations.
 */
export function parseQueryCommand(prompt: readonly PromptBlock[]): DshCommand | null {
  const first = prompt[0]
  if (!first || first.type !== 'text') return null
  const trimmed = first.text.trim()
  if (!trimmed.startsWith('/')) return null
  const sep = trimmed.search(/\s/u)
  const token = sep === -1 ? trimmed.slice(1) : trimmed.slice(1, sep)
  const command = COMMAND_ALIASES[token]
  if (!command) return null
  if (command === 'compact') {
    return sep === -1 && prompt.length === 1 ? 'compact' : null
  }
  if (command === 'permission') {
    return sep !== -1 && prompt.every((block) => block.type === 'text') ? 'permission' : null
  }
  return command
}

/**
 * Normalizes prompt blocks for `session/query`, which requires a single text block followed by
 * optional encoded image blocks when dispatching a native command.
 */
export function queryContentBlocks(blocks: readonly PromptContent[]): PromptContent[] {
  const texts: string[] = []
  const images: Extract<PromptContent, { type: 'image' }>[] = []
  for (const block of blocks) {
    if (block.type === 'text') texts.push(block.text)
    else images.push(block)
  }
  const combined = texts.join('\n')
  return combined ? [{ type: 'text', text: combined }, ...images] : [...images]
}

/** Extracts DSH's durable runtime skill catalog from a `user/message` event, or null otherwise. */
export function catalogSkillsFromEvent(event: SessionEvent): DshSkill[] | null {
  if (event.type !== 'user/message') return null
  const data = event.data as { source?: unknown } | null | undefined
  if (!data || typeof data !== 'object') return null
  const source = data.source as { kind?: unknown; entries?: unknown } | null | undefined
  if (!source || typeof source !== 'object' || source.kind !== 'skill-catalog') return null
  if (!Array.isArray(source.entries)) return null
  const skills: DshSkill[] = []
  const seen = new Set<string>()
  for (const entry of source.entries as readonly unknown[]) {
    if (!entry || typeof entry !== 'object') continue
    const { name, description } = entry as { name?: unknown; description?: unknown }
    if (typeof name !== 'string' || !isValidSkillName(name) || seen.has(name)) continue
    if (typeof description !== 'string') continue
    seen.add(name)
    skills.push({ name, description: normalizeDescription(description) || name })
  }
  return skills
}

function isValidSkillName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_SKILL_NAME_LENGTH && DSH_SKILL_NAME.test(name)
}

function normalizeDescription(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function isFalseFlag(value: string | undefined): boolean {
  if (value === undefined) return false
  const lower = value.trim().toLowerCase()
  return lower === 'false' || lower === '0' || lower === 'no' || lower === 'off'
}

function homeDir(env: Env): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir()
}

function resolvedDshHome(env: Env): string {
  const home = homeDir(env)
  const moved = env.DSH_HOME?.trim()
  return moved ? path.resolve(home, moved) : path.join(home, '.dsh')
}

function resolvedAgentsHome(env: Env): string {
  const home = homeDir(env)
  const moved = env.DSH_AGENTS_HOME?.trim()
  return moved ? path.resolve(home, moved) : path.join(home, '.agents')
}

async function findProjectRoot(cwd: string): Promise<string> {
  let current = path.resolve(cwd)
  for (;;) {
    try {
      await access(path.join(current, '.git'))
      return current
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(cwd)
      current = parent
    }
  }
}

async function pathKeyFor(folder: string): Promise<string> {
  const resolved = await realpath(folder).catch(() => path.resolve(folder))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function readSkillEntry(filePath: string): Promise<{
  name: string
  description: string
  userInvocable: boolean
} | null> {
  let info
  try {
    info = await stat(filePath)
  } catch {
    return null
  }
  if (!info.isFile() || info.size > SKILL_MD_BYTES) return null
  let content: string
  try {
    content = await readFile(filePath, 'utf8')
  } catch {
    return null
  }
  const meta = frontmatter(content)
  const name = meta.name?.trim()
  const description = normalizeDescription(meta.description ?? '')
  if (!name || !isValidSkillName(name) || !description) return null
  return {
    name,
    description,
    userInvocable: !isFalseFlag(meta['user-invocable']),
  }
}

async function scanRoot(
  dir: string,
  skipSystem: boolean,
): Promise<{ name: string; description: string; userInvocable: boolean }[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const found: { name: string; description: string; userInvocable: boolean }[] = []
  for (const entry of entries) {
    if (skipSystem && entry.name === '.system') continue
    const full = path.join(dir, entry.name)
    let isDir = entry.isDirectory()
    let isFile = entry.isFile()
    if (entry.isSymbolicLink()) {
      const target = await stat(full).catch(() => null)
      if (!target) continue
      isDir = target.isDirectory()
      isFile = target.isFile()
    }
    const candidate = isDir
      ? path.join(full, SKILL_FILE)
      : isFile && entry.name.endsWith('.md')
        ? full
        : null
    if (!candidate) continue
    const parsed = await readSkillEntry(candidate)
    if (parsed) found.push(parsed)
  }
  return found
}

/**
 * Discovers DeepSeek Harness skills on disk in the same precedence order as
 * `@deepseek-ai/dsh-skill-filesystem`: project `.dsh/skills`, project `.agents/skills`, user
 * `$DSH_HOME/skills` (excluding `.system`), and user `$DSH_AGENTS_HOME/skills`.
 */
export async function scanDshSkills(cwd: string, env: Env): Promise<ScannedDshSkills> {
  const projectRoot = await findProjectRoot(cwd)
  const roots = [
    { dir: path.join(projectRoot, '.dsh', 'skills'), skipSystem: false },
    { dir: path.join(projectRoot, '.agents', 'skills'), skipSystem: false },
    { dir: path.join(resolvedDshHome(env), 'skills'), skipSystem: true },
    { dir: path.join(resolvedAgentsHome(env), 'skills'), skipSystem: false },
  ]
  const uniqueRoots: typeof roots = []
  const seenRoots = new Set<string>()
  for (const root of roots) {
    const key = await pathKeyFor(root.dir)
    if (seenRoots.has(key)) continue
    seenRoots.add(key)
    uniqueRoots.push(root)
  }
  const perRoot = await Promise.all(uniqueRoots.map((root) => scanRoot(root.dir, root.skipSystem)))
  const skills: DshSkill[] = []
  const nonUserInvocable = new Set<string>()
  const seen = new Set<string>()
  for (const list of perRoot) {
    for (const item of list) {
      if (seen.has(item.name)) continue
      seen.add(item.name)
      if (!item.userInvocable) {
        nonUserInvocable.add(item.name)
        continue
      }
      skills.push({ name: item.name, description: item.description })
    }
  }
  return { skills, nonUserInvocable }
}
