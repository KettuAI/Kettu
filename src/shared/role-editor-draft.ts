// Pure draft normalization, dirty detection, and validation for Settings > Roles editor.

import { PLUGIN_ITEM_NAME } from './plugins'

export const ROLE_FILE_BYTES = 32 * 1024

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
  | 'slugRequired'
  | 'slugInvalid'
  | 'slugExists'
  | 'instructionsRequired'
  | 'tooLarge'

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

function yamlScalar(value: string): string {
  if (
    value === '' ||
    /^[\s"'#&*!|>%@`?,-]|[:\n\r]|[\s]$/.test(value) ||
    /^(?:true|false|null|yes|no|on|off|~|-?\d+(?:\.\d+)?)$/i.test(value)
  ) {
    return JSON.stringify(value)
  }
  return value
}

export function buildRolePreviewMarkdown(fields: {
  title: string
  description: string
  agent: string
  model: string
  effort: string
  skills: readonly string[]
  mcp: readonly string[]
  instructions: string
}): string {
  const lines: string[] = []
  if (fields.title.trim()) lines.push(`name: ${yamlScalar(fields.title.trim())}`)
  if (fields.description.trim()) lines.push(`description: ${yamlScalar(fields.description.trim())}`)
  if (fields.agent.trim()) lines.push(`agent: ${yamlScalar(fields.agent.trim())}`)
  if (fields.model.trim()) lines.push(`model: ${yamlScalar(fields.model.trim())}`)
  if (fields.effort.trim()) lines.push(`effort: ${yamlScalar(fields.effort.trim())}`)
  if (fields.skills.length > 0) {
    lines.push('skills:')
    for (const item of fields.skills) lines.push(`  - ${yamlScalar(item)}`)
  }
  if (fields.mcp.length > 0) {
    lines.push('mcp:')
    for (const item of fields.mcp) lines.push(`  - ${yamlScalar(item)}`)
  }
  const body = fields.instructions.replace(/\r\n?/g, '\n').trim()
  if (lines.length === 0) return body ? `${body}\n` : ''
  return `---\n${lines.join('\n')}\n---\n\n${body}\n`
}

export function normalizeRoleDraft(fields: RoleDraftFields): NormalizedRoleDraft {
  return {
    title: fields.title.trim(),
    slug: fields.slug.trim().toLowerCase(),
    description: fields.description.trim(),
    agent: fields.agent.trim(),
    model: fields.model.trim(),
    effort: fields.effort.trim(),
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

export function validateRoleDraft(params: {
  title: string
  slug: string
  instructions: string
  previousSlug: string | null
  existingUserSlugs: ReadonlySet<string>
  previewBytes: number
}): RoleDraftValidationError | null {
  if (params.title.trim().length === 0) return 'titleRequired'
  const trimmedSlug = params.slug.trim()
  if (trimmedSlug.length === 0) return 'slugRequired'
  if (!validRoleSlug(trimmedSlug)) return 'slugInvalid'
  if (trimmedSlug !== params.previousSlug && params.existingUserSlugs.has(trimmedSlug)) {
    return 'slugExists'
  }
  if (params.instructions.trim().length === 0) return 'instructionsRequired'
  if (params.previewBytes > ROLE_FILE_BYTES) return 'tooLarge'
  return null
}
