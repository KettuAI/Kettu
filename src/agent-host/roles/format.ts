// A role of Kettu's as a Markdown file: front matter with its name, what it is for, the agent,
// model and effort it suggests and the skills and MCP servers it needs, then the instructions
// the agent is given.
//
//   ---
//   name: Release manager
//   description: Cuts a release
//   agent: claude-code
//   model: opus
//   effort: high
//   skills: [changelog-writer]
//   mcp: [github]
//   ---
//   You prepare releases. Never publish without asking.

import { stringify } from 'yaml'
import type { RoleSuggests } from '@shared/agent-host'
import { names, oneLine, readFrontMatter, type CommandNeeds } from '../commands/format'

export interface RoleDefinition {
  /** The name its own file gives it, when it gives one. */
  title?: string
  description: string
  suggests: RoleSuggests
  /** The skills and MCP servers it needs, by the names the Marketplace keeps them under. */
  needs: CommandNeeds
  /** The instructions for the agent. */
  body: string
}

/** A file read, or why it does not read. */
export type ParsedRole = { ok: true; role: RoleDefinition } | { ok: false; reason: string }

/** Instructions go into every session's system prompt and the sessions index, so they stay short. */
export const ROLE_FILE_BYTES = 32 * 1024
export const ROLE_TITLE_CHARS = 100
export const ROLE_DESCRIPTION_CHARS = 500
export const ROLE_SUGGESTION_CHARS = 200

function suggestion(data: Record<string, unknown>, key: keyof RoleSuggests): string | undefined {
  const value = data[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${key} is not text`)
  const text = oneLine(value, ROLE_SUGGESTION_CHARS)
  return text === '' ? undefined : text
}

/** Reads a role's file; `ok` false with the reason when it does not read. */
export function parseRole(text: string): ParsedRole {
  const read = readFrontMatter(text)
  if ('reason' in read) return { ok: false, reason: read.reason }
  const { data } = read
  for (const key of ['name', 'description'] as const) {
    if (data[key] !== undefined && typeof data[key] !== 'string') {
      return { ok: false, reason: `${key} is not text` }
    }
  }
  const suggests: RoleSuggests = {}
  try {
    for (const key of ['agent', 'model', 'effort'] as const) {
      const value = suggestion(data, key)
      if (value !== undefined) suggests[key] = value
    }
  } catch (error) {
    return { ok: false, reason: (error as Error).message }
  }
  const skills = names(data.skills, 'skills')
  if (typeof skills === 'string') return { ok: false, reason: skills }
  const mcp = names(data.mcp, 'mcp')
  if (typeof mcp === 'string') return { ok: false, reason: mcp }
  const body = read.body.trim()
  if (body === '') return { ok: false, reason: 'it has no instructions' }
  const title = oneLine(typeof data.name === 'string' ? data.name : '', ROLE_TITLE_CHARS)
  return {
    ok: true,
    role: {
      ...(title === '' ? {} : { title }),
      description: oneLine(
        typeof data.description === 'string' ? data.description : '',
        ROLE_DESCRIPTION_CHARS,
      ),
      suggests,
      needs: { skills, mcp },
      body,
    },
  }
}

/**
 * Serializes a role definition into a Markdown file with YAML front matter that round-trips
 * losslessly through `parseRole`.
 */
export function serializeRole(role: RoleDefinition): string {
  const body = role.body.trim()
  if (body === '') throw new Error('Role instructions cannot be empty')
  const meta: Record<string, unknown> = {}
  const title = role.title === undefined ? '' : oneLine(role.title, ROLE_TITLE_CHARS)
  if (title !== '') meta.name = title
  const description = oneLine(role.description, ROLE_DESCRIPTION_CHARS)
  if (description !== '') meta.description = description
  for (const key of ['agent', 'model', 'effort'] as const) {
    const raw = role.suggests[key]
    if (raw === undefined) continue
    const value = oneLine(raw, ROLE_SUGGESTION_CHARS)
    if (value !== '') meta[key] = value
  }
  const skills = names(role.needs.skills, 'skills')
  if (typeof skills === 'string') throw new Error(skills)
  if (skills.length > 0) meta.skills = skills
  const mcp = names(role.needs.mcp, 'mcp')
  if (typeof mcp === 'string') throw new Error(mcp)
  if (mcp.length > 0) meta.mcp = mcp
  if (Object.keys(meta).length === 0) {
    return body.startsWith('---') ? `---\n{}\n---\n\n${body}\n` : `${body}\n`
  }
  const frontMatter = stringify(meta, { lineWidth: 0 }).trimEnd()
  return `---\n${frontMatter}\n---\n\n${body}\n`
}

/** A role's instructions as the block an agent is given them in, marked as Kettu's own. */
export function roleBlock(title: string, instructions: string): string {
  return `<kettu-role name="${title.replace(/["<>\r\n]/g, ' ').trim()}">\n${instructions}\n</kettu-role>`
}
