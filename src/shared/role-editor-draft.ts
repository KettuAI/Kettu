// Pure draft normalization, dirty detection, serialization, and validation for Settings > Roles.

import { stringify } from 'yaml'
import type { EditableKettuRole, RoleNeeds, RoleSuggests, SaveKettuRoleParams } from './agent-host'
import { PLUGIN_ITEM_NAME } from './plugins'

export const ROLE_FILE_BYTES = 32 * 1024
export const ROLE_TITLE_CHARS = 100
export const ROLE_DESCRIPTION_CHARS = 500
export const ROLE_SUGGESTION_CHARS = 200
export const ROLE_SLUG_CHARS = 64
export const DEFAULT_ROLE_SLUG = 'my-role'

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

/** What names a role and where it is kept; the rest of it is configuration that a copy takes along. */
type RoleIdentity = 'ref' | 'slug' | 'origin' | 'file' | 'enabled' | 'locales'

/**
 * A role as the editor's fields. The records are typed by the role's own keys, so a field added to
 * a role does not compile until its draft, and with it every copy, carries it.
 */
export function roleDraftFields(role: EditableKettuRole): RoleDraftFields {
  const own: Record<
    Exclude<keyof EditableKettuRole, RoleIdentity | 'suggests' | 'needs'>,
    string
  > = {
    title: role.title,
    description: role.description,
    body: role.body,
  }
  const suggests: Required<RoleSuggests> = {
    agent: role.suggests.agent ?? '',
    model: role.suggests.model ?? '',
    effort: role.suggests.effort ?? '',
  }
  const needs: Record<keyof RoleNeeds, string> = {
    skills: role.needs.skills.join(', '),
    mcp: role.needs.mcp.join(', '),
  }
  return {
    title: own.title,
    slug: role.slug,
    description: own.description,
    ...suggests,
    ...needs,
    instructions: own.body,
  }
}

/** The title of a copy of `title`, numbered when a role already has it and cut to fit the limit. */
export function uniqueRoleCopyTitle(
  title: string,
  taken: Iterable<string>,
  format: (title: string, n: number) => string,
): string {
  const used = new Set(Array.from(taken, (name) => normalizeRoleOneLine(name).toLowerCase()))
  for (let n = 1; ; n += 1) {
    const room = ROLE_TITLE_CHARS - countRoleChars(format('', n))
    const name = format(sliceRoleChars(normalizeRoleOneLine(title), room).trimEnd(), n)
    if (!used.has(name.toLowerCase())) return name
  }
}

/** The slug of a copy of `slug`: `<slug>-copy`, numbered when it is taken. */
export function uniqueRoleCopySlug(slug: string, taken: ReadonlySet<string>): string {
  const base = slug.replace(/\.{2,}/g, '.')
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? '-copy' : `-copy-${n}`
    const candidate = `${base.slice(0, ROLE_SLUG_CHARS - suffix.length)}${suffix}`
    if (!hasRoleSlugConflict(candidate, taken, null)) return candidate
  }
}

/**
 * An unsaved copy of a role, the user's own or a plugin's. Its slug avoids plugins' roles too: a
 * user's role comes first under a shared name, so the copy would take over the original's.
 */
export function roleCopyDraft(
  role: EditableKettuRole,
  roles: readonly EditableKettuRole[],
  occupiedSlugs: Iterable<string>,
  formatTitle: (title: string, n: number) => string,
): RoleDraftFields {
  const taken = new Set([...roles.map((other) => other.slug), ...occupiedSlugs])
  return {
    ...roleDraftFields(role),
    title: uniqueRoleCopyTitle(
      role.title,
      roles.map((other) => other.title),
      formatTitle,
    ),
    slug: uniqueRoleCopySlug(role.slug, taken),
  }
}

/** What saving a draft asks the host to write; without `previousSlug` it creates a new role. */
export function roleSaveParams(
  draft: RoleDraftFields,
  previousSlug: string | null,
): SaveKettuRoleParams {
  const { title, description, agent, model, effort, skills, mcp, instructions } =
    normalizeRoleDraft(draft)
  const suggests: Required<RoleSuggests> = { agent, model, effort }
  const needs: RoleNeeds = { skills: [...skills], mcp: [...mcp] }
  const suggested = Object.entries(suggests).filter(([, value]) => value !== '')
  return {
    // Not the normalized slug: an existing file keeps the case its name has.
    slug: draft.slug.trim(),
    ...(previousSlug ? { previousSlug } : {}),
    title,
    ...(description ? { description } : {}),
    ...(suggested.length > 0 ? { suggests: Object.fromEntries(suggested) } : {}),
    ...(Object.values(needs).some((names) => names.length > 0) ? { needs } : {}),
    body: instructions,
  }
}

export type RoleSlugValidationError = 'slugInvalidStart' | 'slugInvalid'

export type RoleDraftValidationError =
  | 'titleRequired'
  | 'titleTooLong'
  | 'descriptionTooLong'
  | 'slugRequired'
  | RoleSlugValidationError
  | 'slugExists'
  | 'instructionsRequired'
  | 'tooLarge'

const ROLE_SLUG_START = /^[A-Za-z0-9]/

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
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, ROLE_SLUG_CHARS)
    .replace(/[._-]+$/g, '')
}

/** Picks `base` when free, else `base-2`, `base-3`, ... without colliding case-insensitively. */
export function uniqueRoleSlug(base: string, taken: ReadonlySet<string>): string {
  const cleaned = validRoleSlug(base) ? base : DEFAULT_ROLE_SLUG
  if (!hasRoleSlugConflict(cleaned, taken, null)) return cleaned
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`
    const stem = cleaned.slice(0, ROLE_SLUG_CHARS - suffix.length).replace(/[._-]+$/g, '')
    const candidate = `${stem}${suffix}`
    if (validRoleSlug(candidate) && !hasRoleSlugConflict(candidate, taken, null)) return candidate
  }
}

/** Auto-generated slug for a role title: empty for blank titles, deduplicated `my-role` for non-ASCII ones. */
export function autoRoleSlug(title: string, taken: ReadonlySet<string>): string {
  if (normalizeRoleOneLine(title) === '') return ''
  return slugifyRoleTitle(title) || uniqueRoleSlug(DEFAULT_ROLE_SLUG, taken)
}

export function validRoleSlug(slug: string): boolean {
  return PLUGIN_ITEM_NAME.test(slug) && !slug.includes('..')
}

export function roleSlugError(slug: string): RoleSlugValidationError | null {
  if (validRoleSlug(slug)) return null
  if (slug.length > 0 && !ROLE_SLUG_START.test(slug)) return 'slugInvalidStart'
  return 'slugInvalid'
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
  const slugFormatError = roleSlugError(trimmedSlug)
  if (slugFormatError !== null) return slugFormatError
  if (hasRoleSlugConflict(trimmedSlug, params.existingUserSlugs, params.previousSlug)) {
    return 'slugExists'
  }
  if (params.instructions.trim().length === 0) return 'instructionsRequired'
  if (params.previewBytes > ROLE_FILE_BYTES) return 'tooLarge'
  return null
}
