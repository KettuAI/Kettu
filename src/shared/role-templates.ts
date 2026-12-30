// Role templates for the Kettu Marketplace: pure Tier 1 declarative bundles containing `ROLE.md`
// (YAML frontmatter + instructions body) plus optional README/LICENSE/.kettu metadata and square icon.

import { parseDocument, visit } from 'yaml'
import {
  checkTemplateTextSecurity,
  markdownTextPreview,
  type BotTemplateProblem,
} from './bot-templates'
import { isReadmeFile, LISTING_FILE } from './listing-manifest'
import {
  formatRoleMarkdown,
  ROLE_DESCRIPTION_CHARS,
  ROLE_FILE_BYTES,
  ROLE_SUGGESTION_CHARS,
  ROLE_TITLE_CHARS,
} from './role-editor-draft'

export const ROLE_TEMPLATE_FORMAT = 1 as const
export const ROLE_TEMPLATE_MANIFEST = 'ROLE.md'

export const ROLE_TEMPLATE_LIMITS = {
  files: 20,
  bytes: 512 * 1024,
  roleBytes: ROLE_FILE_BYTES,
  titleChars: ROLE_TITLE_CHARS,
  descriptionChars: ROLE_DESCRIPTION_CHARS,
  suggestionChars: ROLE_SUGGESTION_CHARS,
  skills: 30,
  mcp: 30,
  iconBytes: 512 * 1024,
} as const

export const ROLE_TEMPLATE_CATEGORIES = [
  'dev',
  'review',
  'architecture',
  'writing',
  'research',
  'security',
] as const
export type RoleTemplateCategory = (typeof ROLE_TEMPLATE_CATEGORIES)[number]

export interface MarketRoleSuggests {
  agent?: string
  model?: string
  effort?: string
}

/** Public/listing summary returned by the Marketplace directory for `role` items. */
export interface MarketRoleSummary {
  suggests?: MarketRoleSuggests
  skills: string[]
  mcp: string[]
  bodyPreview: string
}

export interface RoleTemplateManifest {
  format?: 1
  name?: string
  description: string
  version?: string
  category?: RoleTemplateCategory
  tags?: string[]
  license?: string
  locales?: Record<string, { name?: string; description?: string }>
  suggests: MarketRoleSuggests
  skills: string[]
  mcp: string[]
  body: string
}

export type MarketRoleSource =
  | { kind: 'local'; path?: string }
  | { kind: 'marketplace'; listingId: string; handle: string; slug: string; version: string }

/** Installed Marketplace/imported role template managed separately from user-authored roles. */
export interface InstalledMarketRole {
  /** Stable identifier: listingId for Marketplace installs, or local folder slug. */
  id: string
  slug: string
  title: string
  description: string
  version: string
  category?: RoleTemplateCategory
  locales?: Record<string, { name?: string; description?: string }>
  suggests: MarketRoleSuggests
  needs: { skills: string[]; mcp: string[] }
  body: string
  source: MarketRoleSource
  enabled: boolean
  installedAt: number
  file: string
}

/** Preview payload downloaded on demand for a Marketplace `role` listing page. */
export interface RoleTemplatePreview {
  version: string
  manifest: RoleTemplateManifest
  rawMarkdown: string
}

export interface RoleTemplateFileEntry {
  path: string
  bytes: Uint8Array
}

export type RoleTemplateProblem = BotTemplateProblem

export type RoleTemplateValidation =
  | {
      ok: true
      manifest: RoleTemplateManifest
      rawMarkdown: string
      summary: MarketRoleSummary
    }
  | { ok: false; problems: RoleTemplateProblem[] }

const ROLE_ICON_RE = /^assets\/icon\.(?:png|webp|jpg)$/
const KETTU_META_RE =
  /^\.kettu\/(?:listing\.json|icon\.(?:png|webp|jpe?g|svg)|screenshots\/[^/]+)$/i
const LICENSE_RE = /^licen[sc]e(?:\.(?:txt|md))?$/i
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const EFFORT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i
const FRONTMATTER_RE = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/
const UTF8_KEEP_BOM = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanLine(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '' || text.length > max || /[\r\n\0]/.test(text)) return null
  return text
}

/** Parses YAML frontmatter (`---\n...\n---\n<body>`) strictly (no aliases/duplicate keys). */
export function parseRoleTemplateFrontmatter(
  rawText: string,
): { ok: true; data: Record<string, unknown>; body: string } | { ok: false; reason: string } {
  const normalized = rawText.replace(/\r\n?/g, '\n')
  const match = FRONTMATTER_RE.exec(normalized)
  if (!match) {
    return { ok: true, data: {}, body: normalized }
  }
  const doc = parseDocument(match[1]!, { uniqueKeys: true })
  if (doc.errors.length > 0) {
    return { ok: false, reason: `Invalid ROLE.md frontmatter YAML: ${doc.errors[0]!.message}` }
  }
  let hasAlias = false
  visit(doc, {
    Alias() {
      hasAlias = true
      return visit.BREAK
    },
  })
  if (hasAlias) return { ok: false, reason: 'YAML aliases and anchors are not allowed in ROLE.md.' }
  const data = doc.toJS()
  if (data !== null && data !== undefined && !isObject(data)) {
    return { ok: false, reason: 'ROLE.md frontmatter must be a YAML mapping.' }
  }
  return { ok: true, data: (data as Record<string, unknown>) ?? {}, body: match[2] ?? '' }
}

/** Validates a Role template bundle (`ROLE.md` + optional README/LICENSE/.kettu/icon). */
export function validateRoleTemplateFiles(
  files: readonly RoleTemplateFileEntry[],
  options: { expectedVersion?: string; allowPrivateSuggestions?: boolean } = {},
): RoleTemplateValidation {
  const problems: RoleTemplateProblem[] = []
  const totalBytes = files.reduce((sum, file) => sum + file.bytes.byteLength, 0)
  if (files.length > ROLE_TEMPLATE_LIMITS.files || totalBytes > ROLE_TEMPLATE_LIMITS.bytes) {
    return {
      ok: false,
      problems: [
        {
          path: ROLE_TEMPLATE_MANIFEST,
          message: `A role template is at most ${ROLE_TEMPLATE_LIMITS.bytes / 1024} KiB in ${ROLE_TEMPLATE_LIMITS.files} files.`,
        },
      ],
    }
  }

  const byPath = new Map<string, Uint8Array>()
  for (const file of files) {
    const normalized = file.path.replaceAll('\\', '/')
    if (
      normalized === '' ||
      normalized.startsWith('/') ||
      normalized.split('/').some((part) => part === '' || part === '.' || part === '..')
    ) {
      problems.push({ path: file.path, message: 'Invalid relative file path.' })
      continue
    }
    byPath.set(normalized, file.bytes)
  }

  for (const [filePath, bytes] of byPath) {
    if (filePath === ROLE_TEMPLATE_MANIFEST) continue
    if (filePath === LISTING_FILE || isReadmeFile(filePath) || LICENSE_RE.test(filePath)) continue
    if (KETTU_META_RE.test(filePath)) continue
    if (ROLE_ICON_RE.test(filePath)) {
      if (bytes.byteLength === 0 || bytes.byteLength > ROLE_TEMPLATE_LIMITS.iconBytes) {
        problems.push({
          path: filePath,
          message: `Icon file must be non-empty and at most ${ROLE_TEMPLATE_LIMITS.iconBytes / 1024} KB.`,
        })
      }
      continue
    }
    problems.push({
      path: filePath,
      message:
        'Role templates may only include ROLE.md, README/LICENSE, .kettu/ metadata, and assets/icon.{png,webp,jpg}.',
    })
  }

  const roleBytes = byPath.get(ROLE_TEMPLATE_MANIFEST)
  if (!roleBytes) {
    problems.push({
      path: ROLE_TEMPLATE_MANIFEST,
      message: 'A role template needs a ROLE.md at its top level.',
    })
    return { ok: false, problems }
  }
  if (roleBytes.byteLength > ROLE_TEMPLATE_LIMITS.roleBytes) {
    problems.push({
      path: ROLE_TEMPLATE_MANIFEST,
      message: `ROLE.md is at most ${ROLE_TEMPLATE_LIMITS.roleBytes / 1024} KiB.`,
    })
    return { ok: false, problems }
  }

  let rawMarkdown: string
  try {
    rawMarkdown = UTF8_KEEP_BOM.decode(roleBytes)
  } catch {
    problems.push({ path: ROLE_TEMPLATE_MANIFEST, message: 'ROLE.md must be valid UTF-8 text.' })
    return { ok: false, problems }
  }

  problems.push(
    ...checkTemplateTextSecurity(ROLE_TEMPLATE_MANIFEST, rawMarkdown, {
      checkPersonalPaths: false,
    }),
  )

  const parsed = parseRoleTemplateFrontmatter(rawMarkdown)
  if (!parsed.ok) {
    problems.push({ path: ROLE_TEMPLATE_MANIFEST, message: parsed.reason })
    return { ok: false, problems }
  }

  const { data, body } = parsed
  const wrong = (message: string) => problems.push({ path: ROLE_TEMPLATE_MANIFEST, message })

  if (data.format !== undefined && data.format !== null && data.format !== ROLE_TEMPLATE_FORMAT) {
    wrong(`ROLE.md frontmatter \`format\` must be ${ROLE_TEMPLATE_FORMAT}.`)
  }
  const name =
    data.name !== undefined && data.name !== null
      ? cleanLine(data.name, ROLE_TEMPLATE_LIMITS.titleChars)
      : undefined
  if (data.name !== undefined && data.name !== null && !name) {
    wrong(
      `ROLE.md \`name\` must be one line of at most ${ROLE_TEMPLATE_LIMITS.titleChars} characters.`,
    )
  }
  const description =
    data.description !== undefined && data.description !== null
      ? (cleanLine(data.description, ROLE_TEMPLATE_LIMITS.descriptionChars) ?? '')
      : ''
  if (
    data.description !== undefined &&
    data.description !== null &&
    typeof data.description !== 'string'
  ) {
    wrong('ROLE.md `description` must be text.')
  }
  const version = typeof data.version === 'string' ? data.version.trim() : undefined
  if (version !== undefined && options.expectedVersion && version !== options.expectedVersion) {
    wrong(`ROLE.md version (${version}) must match ${options.expectedVersion}.`)
  }

  const rawCategory = typeof data.category === 'string' ? data.category.trim().toLowerCase() : ''
  const category = rawCategory
    ? ROLE_TEMPLATE_CATEGORIES.find((each) => each === rawCategory)
    : undefined
  if (rawCategory && !category) {
    wrong(`ROLE.md \`category\` must be one of ${ROLE_TEMPLATE_CATEGORIES.join(', ')}.`)
  }

  const suggests: MarketRoleSuggests = {}
  if (data.agent !== undefined && data.agent !== null) {
    const rawAgent = typeof data.agent === 'string' ? data.agent.trim() : ''
    if (!rawAgent || rawAgent.length > ROLE_TEMPLATE_LIMITS.suggestionChars) {
      wrong('ROLE.md `agent` must be a non-empty agent identifier.')
    } else if (!options.allowPrivateSuggestions && rawAgent.includes('~')) {
      wrong(
        'ROLE.md `agent` must not include a private profile suffix (~). Use a generic harness id such as claude-code or codex.',
      )
    } else if (!options.allowPrivateSuggestions && !AGENT_ID_RE.test(rawAgent)) {
      wrong('ROLE.md `agent` must be a valid generic agent identifier.')
    } else {
      suggests.agent = rawAgent
    }
  }
  if (data.model !== undefined && data.model !== null) {
    const rawModel = typeof data.model === 'string' ? data.model.trim() : ''
    if (!rawModel || !cleanLine(rawModel, ROLE_TEMPLATE_LIMITS.suggestionChars)) {
      wrong(
        `ROLE.md \`model\` must be one line of at most ${ROLE_TEMPLATE_LIMITS.suggestionChars} characters.`,
      )
    } else if (!options.allowPrivateSuggestions && /^(?:account-)?provider:/i.test(rawModel)) {
      wrong(
        'ROLE.md `model` must not use a private `provider:` prefix. Use a generic model id or omit it.',
      )
    } else if (/\s/.test(rawModel)) {
      wrong('ROLE.md `model` must not contain whitespace.')
    } else {
      suggests.model = rawModel
    }
  }
  if (data.effort !== undefined && data.effort !== null) {
    const rawEffort = typeof data.effort === 'string' ? data.effort.trim() : ''
    if (!rawEffort || !EFFORT_RE.test(rawEffort)) {
      wrong(
        'ROLE.md `effort` must be a valid effort identifier such as low, medium, high or xhigh.',
      )
    } else {
      suggests.effort = rawEffort
    }
  }

  const readNeeds = (raw: unknown, field: 'skills' | 'mcp', max: number): string[] => {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw)) {
      wrong(`\`${field}\` must be a list of names.`)
      return []
    }
    if (raw.length > max) {
      wrong(`\`${field}\` may list at most ${max} entries.`)
      return []
    }
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of raw) {
      const clean = cleanLine(item, 200)
      if (!clean) {
        wrong(`\`${field}\` contains an invalid entry.`)
        continue
      }
      if (!seen.has(clean)) {
        seen.add(clean)
        out.push(clean)
      }
    }
    return out
  }

  const skills = readNeeds(data.skills, 'skills', ROLE_TEMPLATE_LIMITS.skills)
  const mcp = readNeeds(data.mcp, 'mcp', ROLE_TEMPLATE_LIMITS.mcp)

  const trimmedBody = body.trim()
  if (trimmedBody === '') {
    wrong('ROLE.md must have a non-empty instructions body after its frontmatter.')
  }

  const locales: Record<string, { name?: string; description?: string }> = {}
  if (isObject(data.locales)) {
    for (const [lang, raw] of Object.entries(data.locales)) {
      if (!isObject(raw)) continue
      const n = cleanLine(raw.name ?? raw.title, ROLE_TEMPLATE_LIMITS.titleChars)
      const d = cleanLine(raw.description, ROLE_TEMPLATE_LIMITS.descriptionChars)
      if (n || d) locales[lang] = { ...(n ? { name: n } : {}), ...(d ? { description: d } : {}) }
    }
  }

  const tags = Array.isArray(data.tags)
    ? data.tags
        .map((t) => cleanLine(t, 40))
        .filter((t): t is string => t !== null)
        .slice(0, 12)
    : undefined
  const license = cleanLine(data.license, 64) ?? undefined

  if (problems.length > 0) return { ok: false, problems }

  const manifest: RoleTemplateManifest = {
    ...(data.format === ROLE_TEMPLATE_FORMAT ? { format: ROLE_TEMPLATE_FORMAT } : {}),
    ...(name ? { name } : {}),
    description,
    ...(version ? { version } : {}),
    ...(category ? { category } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(license ? { license } : {}),
    ...(Object.keys(locales).length > 0 ? { locales } : {}),
    suggests,
    skills,
    mcp,
    body: trimmedBody,
  }

  return {
    ok: true,
    manifest,
    rawMarkdown,
    summary: {
      ...(Object.keys(suggests).length > 0 ? { suggests } : {}),
      skills,
      mcp,
      bodyPreview: markdownTextPreview(trimmedBody),
    },
  }
}

export interface SanitizedRolePublishResult {
  markdown: string
  stripped: string[]
  warnings: string[]
}

/**
 * Prepares a user-authored role for publishing to the Marketplace: strips private `~profile`
 * suffixes from `agent`, drops private `provider:` model bindings, and scans for disallowed text.
 */
export function sanitizeRoleForPublish(role: {
  title: string
  description: string
  suggests: MarketRoleSuggests
  needs: { skills: readonly string[]; mcp: readonly string[] }
  body: string
}): SanitizedRolePublishResult {
  const stripped: string[] = []
  const warnings: string[] = []

  let agent = role.suggests.agent?.trim() || undefined
  if (agent && agent.includes('~')) {
    const base = agent.split('~')[0]!.trim()
    stripped.push(`Private agent profile (${agent} -> ${base || 'unset'})`)
    agent = base || undefined
  }
  let model = role.suggests.model?.trim() || undefined
  if (model && /^(?:account-)?provider:/i.test(model)) {
    stripped.push('Private model provider binding (left unset to follow user default)')
    model = undefined
  }
  const effort = role.suggests.effort?.trim() || undefined

  const markdown = formatRoleMarkdown({
    title: role.title,
    description: role.description,
    agent,
    model,
    effort,
    skills: [...role.needs.skills],
    mcp: [...role.needs.mcp],
    instructions: role.body,
  })

  for (const hit of checkTemplateTextSecurity(ROLE_TEMPLATE_MANIFEST, markdown, {
    checkPersonalPaths: false,
  })) {
    warnings.push(hit.message)
  }

  return { markdown, stripped, warnings }
}
