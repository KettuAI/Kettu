// Pure draft normalization, dirty detection, serialization, and validation for Settings > Roles.

import { stringify } from 'yaml'
import { PLUGIN_ITEM_NAME } from './plugins'

export const ROLE_FILE_BYTES = 32 * 1024
export const ROLE_TITLE_CHARS = 100
export const ROLE_DESCRIPTION_CHARS = 500
export const ROLE_SUGGESTION_CHARS = 200

const UTF8_ENCODER = new TextEncoder()

export interface RoleDraftFields {
  title: string
  slug: string
  description: string
  agent: string
  model: string
  effort: string
  skills: string
  mcp: string
  instructions: string
}

export interface NormalizedRoleDraft {
  title: string
  slug: string
  description: string
  agent: string
  model: string
  effort: string
  skills: readonly string[]
  mcp: readonly string[]
  instructions: string
}

export type RoleDraftValidationError =
  | 'titleRequired'
  | 'titleTooLong'
  | 'descriptionTooLong'
  | 'slugRequired'
  | 'slugInvalid'
  | 'slugExists'
  | 'instructionsRequired'
  | 'tooLarge'

export function normalizeRoleOneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

export function countRoleChars(value: string): number {
  return Array.from(value).length
}

/** Slices `value` to at most `max` Unicode code points so surrogate pairs are never split. */
export function sliceRoleChars(value: string, max: number): string {
  if (value.length <= max) return value
  const chars = Array.from(value)
  return chars.length <= max ? value : chars.slice(0, max).join('')
}

export function roleMarkdownBytes(markdown: string): number {
  return UTF8_ENCODER.encode(markdown).byteLength
}

export function slugifyRoleTitle(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.{2,}/g, '.')
    .slice(0, 64)
    .replace(/[^a-z0-9]+$/g, '')
}

export function validRoleSlug(slug: string): boolean {
  return PLUGIN_ITEM_NAME.test(slug) && !slug.includes('..')
}

export function parseRoleListInput(raw: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(/[,，\n]+/)) {
    const item = part.trim()
    if (!item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

export interface RoleMarkdownInput {
  title?: string
  description: string
  agent?: string
  model?: string
  effort?: string
  skills: readonly string[]
  mcp: readonly string[]
  instructions: string
}

/**
 * Formats a role into its canonical Markdown + YAML frontmatter representation.
 * Shared by the editor preview and disk writer so byte counts always match.
 */
export function formatRoleMarkdown(fields: RoleMarkdownInput): string {
  const meta: Record<string, unknown> = {}
  const title = fields.title === undefined ? '' : normalizeRoleOneLine(fields.title)
  if (title !== '') meta.name = title
  const description = normalizeRoleOneLine(fields.description)
  if (description !== '') meta.description = description
  for (const [key, raw] of [
    ['agent', fields.agent],
    ['model', fields.model],
    ['effort', fields.effort],
  ] as const) {
    if (raw === undefined) continue
    const value = normalizeRoleOneLine(raw)
    if (value !== '') meta[key] = value
  }
  if (fields.skills.length > 0) meta.skills = [...fields.skills]
  if (fields.mcp.length > 0) meta.mcp = [...fields.mcp]
  const body = fields.instructions.replace(/\r\n?/g, '\n').trim()
  if (Object.keys(meta).length === 0) {
    if (body === '') return ''
    return body.startsWith('---') ? `---\n{}\n---\n\n${body}\n` : `${body}\n`
  }
  const frontMatter = stringify(meta, { lineWidth: 0 }).trimEnd()
  return `---\n${frontMatter}\n---\n\n${body}\n`
}

export const buildRolePreviewMarkdown = formatRoleMarkdown

export function normalizeRoleDraft(fields: RoleDraftFields): NormalizedRoleDraft {
  return {
    title: normalizeRoleOneLine(fields.title),
    slug: fields.slug.trim().toLowerCase(),
    description: normalizeRoleOneLine(fields.description),
    agent: normalizeRoleOneLine(fields.agent),
    model: normalizeRoleOneLine(fields.model),
    effort: normalizeRoleOneLine(fields.effort),
    skills: parseRoleListInput(fields.skills),
    mcp: parseRoleListInput(fields.mcp),
    instructions: fields.instructions.replace(/\r\n?/g, '\n').trim(),
  }
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Returns true when normalized role draft fields differ from the initial baseline.
 * Reverting edits back to the original normalized values clears the dirty state.
 */
export function isRoleDraftDirty(current: RoleDraftFields, baseline: RoleDraftFields): boolean {
  const a = normalizeRoleDraft(current)
  const b = normalizeRoleDraft(baseline)
  return (
    a.title !== b.title ||
    a.slug !== b.slug ||
    a.description !== b.description ||
    a.agent !== b.agent ||
    a.model !== b.model ||
    a.effort !== b.effort ||
    !sameList(a.skills, b.skills) ||
    !sameList(a.mcp, b.mcp) ||
    a.instructions !== b.instructions
  )
}

/**
 * Case-insensitive collision check so creating or renaming a role never collides with
 * a case-variant Markdown file on Windows/macOS or across Cloud Sync.
 */
export function hasRoleSlugConflict(
  slug: string,
  existingUserSlugs: ReadonlySet<string>,
  previousSlug: string | null,
): boolean {
  const trimmed = slug.trim()
  if (trimmed === '' || trimmed === previousSlug) return false
  const lower = trimmed.toLowerCase()
  for (const existing of existingUserSlugs) {
    if (previousSlug !== null && existing === previousSlug) continue
    if (existing.toLowerCase() === lower) return true
  }
  return false
}

export function validateRoleDraft(params: {
  title: string
  description?: string
  slug: string
  instructions: string
  previousSlug: string | null
  existingUserSlugs: ReadonlySet<string>
  previewBytes: number
}): RoleDraftValidationError | null {
  const normalizedTitle = normalizeRoleOneLine(params.title)
  if (normalizedTitle.length === 0) return 'titleRequired'
  if (countRoleChars(normalizedTitle) > ROLE_TITLE_CHARS) return 'titleTooLong'
  if (
    params.description !== undefined &&
    countRoleChars(normalizeRoleOneLine(params.description)) > ROLE_DESCRIPTION_CHARS
  ) {
    return 'descriptionTooLong'
  }
  const trimmedSlug = params.slug.trim()
  if (trimmedSlug.length === 0) return 'slugRequired'
  if (!validRoleSlug(trimmedSlug)) return 'slugInvalid'
  if (hasRoleSlugConflict(trimmedSlug, params.existingUserSlugs, params.previousSlug)) {
    return 'slugExists'
  }
  if (params.instructions.trim().length === 0) return 'instructionsRequired'
  if (params.previewBytes > ROLE_FILE_BYTES) return 'tooLarge'
  return null
}
