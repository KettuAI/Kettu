// Bot templates for the Kettu Marketplace: pure Tier 1 declarative bundles containing `bot.yaml`
// and `ROLE.md` plus optional README/LICENSE/.kettu metadata and sanitized static avatar images.
// Zero scripts, zero binaries, zero private paths or credentials.

import { parseDocument, stringify, visit } from 'yaml'
import { languageTag } from './listing-locale'
import { isReadmeFile, LISTING_FILE } from './listing-manifest'
import {
  BOT_MAX_CONCURRENT_MAX,
  BOT_MAX_CONCURRENT_MIN,
  BOT_MAX_DAILY_MAX,
  BOT_MAX_DAILY_MIN,
  type BotAvatarPalette,
  type BotAvatarPreset,
} from './bots'
import { isTimeLimit, TIME_LIMITS } from './routines'

export const BOT_TEMPLATE_FORMAT = 1 as const
export const BOT_TEMPLATE_MANIFEST = 'bot.yaml'
export const BOT_TEMPLATE_ROLE = 'ROLE.md'

export const BOT_TEMPLATE_LIMITS = {
  files: 30,
  bytes: 2 * 1024 * 1024,
  manifestBytes: 64 * 1024,
  roleChars: 20_000,
  roleBytes: 64 * 1024,
  avatarBytes: 128 * 1024,
  grants: 16,
  skills: 30,
  mcp: 30,
  suggestedRoutines: 10,
  suggestedChannels: 10,
  suggestedEvents: 10,
  starters: 6,
  nameChars: 80,
  descriptionChars: 120,
} as const

export const BOT_TEMPLATE_CATEGORIES = [
  'dev',
  'review',
  'ops',
  'writing',
  'research',
  'assistant',
] as const
export type BotTemplateCategory = (typeof BOT_TEMPLATE_CATEGORIES)[number]

export const BOT_TEMPLATE_GRANT_KINDS = ['project', 'folder', 'ssh'] as const
export type BotTemplateGrantKind = (typeof BOT_TEMPLATE_GRANT_KINDS)[number]

export const BOT_TEMPLATE_GRANT_LEVELS = ['read', 'write'] as const
export type BotTemplateGrantLevel = (typeof BOT_TEMPLATE_GRANT_LEVELS)[number]

export const BOT_TEMPLATE_AVATAR_PRESETS: readonly BotAvatarPreset[] = [
  'whale',
  'fox',
  'elephant',
  'penguin',
  'rabbit',
  'bear',
  'owl',
  'lion',
  'turtle',
  'snail',
  'bat',
  'lamb',
]

export const BOT_TEMPLATE_AVATAR_PALETTES: readonly BotAvatarPalette[] = [
  'fox',
  'slate',
  'sage',
  'indigo',
  'amber',
  'rose',
  'cyan',
  'plum',
]

/** Invisible and bidirectional control characters rejected in declarative template files. */
export const TEMPLATE_INVISIBLE_OR_BIDI_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/
/** Closing `<kettu-role>` tag escape injection pattern. */
export const ROLE_TAG_ESCAPE_RE = /<\/\s*kettu-role\b/i
const PERSONAL_UNIX_PATH_RE = /(?:^|[\s"'`(=:,;[\]{}])\/(?:Users|home)\//m
const PERSONAL_WIN_PATH_RE = /\b[A-Za-z]:[\\/]Users[\\/]/i
const FILE_URI_RE = /\bfile:\/\//i

const TEMPLATE_SECRET_PATTERNS: readonly { kind: string; pattern: RegExp }[] = [
  {
    kind: 'a private key',
    pattern:
      /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:\r?\n|(?:\\r)?\\n)(?:[A-Za-z-]+:[^\r\n\\]*(?:\r?\n|(?:\\r)?\\n))*(?:\s|\\[rn])*[A-Za-z0-9+/=]{40,}/g,
  },
  {
    kind: 'a GitHub token',
    pattern: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g,
  },
  { kind: 'an Anthropic API key', pattern: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}/g },
  {
    kind: 'an OpenAI API key',
    pattern: /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g,
  },
  {
    kind: 'an AWS access key',
    pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  },
  { kind: 'a Slack token', pattern: /(?<![A-Za-z0-9_])xox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: 'a Stripe key', pattern: /(?<![A-Za-z0-9_])(?:sk|rk)_live_[A-Za-z0-9]{20,}/g },
  { kind: 'a Telegram bot token', pattern: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g },
  {
    kind: 'a bearer JWT token',
    pattern: /\beyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g,
  },
]

const FORBIDDEN_TOP_LEVEL_KEYS = new Set([
  'account',
  'accountId',
  'workspace',
  'memory',
  'chats',
  'sessions',
  'credentials',
  'secrets',
  'tokens',
  'apiKey',
  'oauth',
  'hostId',
  'homeHostId',
  'botDir',
  'path',
])

const FORBIDDEN_GRANT_KEYS = new Set([
  'path',
  'projectPath',
  'dir',
  'directory',
  'repoPath',
  'host',
  'hostId',
  'hostname',
  'address',
  'sshHost',
  'sshTarget',
  'ip',
])

const FORBIDDEN_ENTRY_SECRET_KEYS = new Set([
  'token',
  'botToken',
  'secret',
  'webhookSecret',
  'signingSecret',
  'appSecret',
  'clientSecret',
  'apiKey',
  'accessToken',
  'password',
  'ownerIds',
  'allowedChatIds',
  'chatId',
])

const DELIVERY_HEADING_RE =
  /^\s{0,3}#{1,6}\s+.*(?:\b(?:deliver(?:y|ing)?|pull\s+requests?|prs?|merg(?:e|ing)|git|branch(?:es|ing)?|push(?:ing)?|release|shipping|pre[- ]?(?:commit|push|merge|delivery))\b|交付|合并|合入|分支|推送|提\s*PR|发版|发布流程|提交规范)/im
const DELIVERY_RULE_LINE_RE =
  /\b(?:report_delivery|delivery\s+rule|squash[- ]?merge|auto[- ]?merge|direct[- ]?push|force[- ]?push)\b|\b(?:open|create|submit|push|merge)\b[^\n]{0,40}\b(?:pull\s+requests?|prs?|branch|main|dev)\b|(?:提|提交|发起|创建|开|合并|合入|推送).{0,12}(?:PR|Pull\s*Request|分支|dev|main)|交付规则|怎么交付|合入\s*dev/i

const BOT_TEMPLATE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/
const BOT_HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const PACK_REF_RE =
  /^(?:@?[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?|[a-z2-7]{10})$/
const AVATAR_ID_RE = /^[a-z0-9](?:[a-z0-9_-]{0,46}[a-z0-9])?$/
const ASSET_IMAGE_RE = /^assets\/(?:[a-z0-9._-]+\/)*[a-z0-9._-]+\.(png|webp|svg)$/i
const KETTU_META_RE =
  /^\.kettu\/(?:listing\.json|icon\.(?:png|webp|jpe?g|svg)|screenshots\/[^/]+)$/i
const LICENSE_RE = /^licen[sc]e(?:\.(?:txt|md))?$/i
const UTF8_KEEP_BOM = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export type MarketBotTemplateAvatar =
  | { mode: 'preset'; preset: BotAvatarPreset; palette: BotAvatarPalette }
  | { mode: 'pack'; pack: string; avatarId: string; palette?: BotAvatarPalette }
  | {
      mode: 'static'
      idlePath: string
      idleUrl: string
      idleType: 'image/png' | 'image/webp' | 'image/svg+xml'
      idleSha256: string
      palette?: BotAvatarPalette
    }

/** Public/listing summary returned by the Marketplace directory for `bot-template` items. */
export interface MarketBotTemplateSummary {
  handle?: string
  avatar?: MarketBotTemplateAvatar
  rolePreview: string
  hasDeliveryRule: boolean
  grantsCount: number
  skillsCount: number
  mcpCount: number
  routinesCount: number
  starters?: string[]
}

/** Provenance metadata recorded on a Bot instantiated from a Marketplace or local Bot template. */
export interface BotFromTemplate {
  /** Local template cache id (listing id for Marketplace, or local template id). */
  templateId: string
  listingId?: string
  handle?: string
  slug?: string
  version?: string
  /** SHA-256 of the template ROLE.md at instantiation time (for detecting local edits before updates). */
  roleSha256?: string
  installedAt: number
}

/** Shared template provenance field mixed into `Bot` and `BotDraft`. */
export interface BotTemplateFields {
  fromTemplate?: BotFromTemplate
}

export type BotTemplateAvatarSpec =
  | { mode: 'preset'; preset: BotAvatarPreset; palette: BotAvatarPalette }
  | {
      mode: 'pack'
      pack: string
      avatarId: string
      palette?: BotAvatarPalette
      fallback?: { preset: BotAvatarPreset; palette: BotAvatarPalette }
    }
  | {
      mode: 'static'
      idle: string
      palette?: BotAvatarPalette
      fallback?: { preset: BotAvatarPreset; palette: BotAvatarPalette }
    }

export interface BotTemplateGrantHint {
  kind: BotTemplateGrantKind
  level: BotTemplateGrantLevel
  label?: string
  reason?: string
}

export interface BotTemplateToolRef {
  ref: string
  required?: boolean
  reason?: string
}

export interface BotTemplateSuggestedRoutine {
  name: string
  schedule?: string
  prompt?: string
  enabled?: boolean
}

export interface BotTemplateManifest {
  format: 1
  id?: string
  name: string
  description: string
  version?: string
  category?: BotTemplateCategory
  tags?: string[]
  license?: string
  locales?: Record<string, { name?: string; description?: string }>
  identity?: {
    handle?: string
    avatar?: BotTemplateAvatarSpec
  }
  defaults?: {
    agent?: string
    model?: string
    effort?: string
    limits?: {
      maxConcurrent?: number
      maxDailyRuns?: number
      maxRunMinutes?: number
    }
  }
  grants: BotTemplateGrantHint[]
  tools: {
    skills: BotTemplateToolRef[]
    mcp: BotTemplateToolRef[]
  }
  suggestedEntries: {
    routines: BotTemplateSuggestedRoutine[]
    channels: string[]
    events: string[]
  }
  starters: string[]
  /** The starters by language, when the template gives them so. */
  startersByLanguage?: Record<string, string[]>
}

export type BotTemplateSource =
  | { kind: 'local'; path?: string }
  | { kind: 'marketplace'; listingId: string; handle: string; slug: string; version: string }

export interface InstalledBotTemplate {
  /** Stable identifier: listingId for Marketplace templates, or slug/id for local folders. */
  id: string
  slug: string
  name: string
  description: string
  version: string
  category?: BotTemplateCategory
  locales?: Record<string, { name?: string; description?: string }>
  source: BotTemplateSource
  manifest: BotTemplateManifest
  roleMarkdown: string
  roleSha256: string
  hasDeliveryRule: boolean
  installedAt: number
  /** Local static avatar data URL if the template carries `assets/...` idle image. */
  staticAvatarDataUrl?: string | null
  folder?: string
}

/** Preview payload downloaded on demand for a Marketplace `bot-template` listing page. */
export interface BotTemplatePreview {
  version: string
  manifest: BotTemplateManifest
  roleMarkdown: string
  hasDeliveryRule: boolean
  staticAvatarDataUrl?: string | null
}

export interface BotTemplateFileEntry {
  path: string
  bytes: Uint8Array
}

export interface BotTemplateProblem {
  path: string
  message: string
}

export type BotTemplateValidation =
  | {
      ok: true
      manifest: BotTemplateManifest
      roleMarkdown: string
      hasDeliveryRule: boolean
      summary: Omit<MarketBotTemplateSummary, 'avatar'> & {
        avatar?:
          | { mode: 'preset'; preset: BotAvatarPreset; palette: BotAvatarPalette }
          | { mode: 'pack'; pack: string; avatarId: string; palette?: BotAvatarPalette }
          | { mode: 'static'; idlePath: string; palette?: BotAvatarPalette }
      }
    }
  | { ok: false; problems: BotTemplateProblem[] }

export interface TemplateDiffLine {
  kind: 'context' | 'add' | 'remove'
  text: string
}

/** Computes a simple line-by-line LCS diff for update review dialogs (`ROLE.md`). */
export function diffTemplateLines(before: string, after: string): TemplateDiffLine[] {
  const a = before.replace(/\r\n?/g, '\n').split('\n')
  const b = after.replace(/\r\n?/g, '\n').split('\n')
  // Cap DP table for very large files by falling back to a concise removed/added block.
  if (a.length * b.length > 250_000) {
    return [
      ...a.map((text): TemplateDiffLine => ({ kind: 'remove', text })),
      ...b.map((text): TemplateDiffLine => ({ kind: 'add', text })),
    ]
  }
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  )
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }
  const out: TemplateDiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'context', text: a[i]! })
      i++
      j++
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: 'remove', text: a[i]! })
      i++
    } else {
      out.push({ kind: 'add', text: b[j]! })
      j++
    }
  }
  while (i < a.length) out.push({ kind: 'remove', text: a[i++]! })
  while (j < b.length) out.push({ kind: 'add', text: b[j++]! })
  return out
}

/** Extracts a concise plain-text preview snippet from Markdown instructions. */
export function markdownTextPreview(markdown: string, maxChars = 240): string {
  const plain = markdown
    .replace(/\r\n?/g, '\n')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= maxChars) return plain
  return `${plain.slice(0, maxChars - 1).trimEnd()}…`
}

/** Detects whether a Bot `ROLE.md` defines code delivery / git / PR rules. */
export function hasDeliveryRule(roleMarkdown: string): boolean {
  return DELIVERY_HEADING_RE.test(roleMarkdown) || DELIVERY_RULE_LINE_RE.test(roleMarkdown)
}

/** Shared security checks for `bot-template` and `role` text files. */
export function checkTemplateTextSecurity(
  filePath: string,
  text: string,
  options: { checkPersonalPaths: boolean },
): BotTemplateProblem[] {
  const problems: BotTemplateProblem[] = []
  const invis = TEMPLATE_INVISIBLE_OR_BIDI_RE.exec(text)
  if (invis) {
    const code = invis[0]!.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')
    problems.push({
      path: filePath,
      message: `${filePath} contains disallowed invisible or bidirectional control character (U+${code}).`,
    })
  }
  if (ROLE_TAG_ESCAPE_RE.test(text)) {
    problems.push({
      path: filePath,
      message: `${filePath} must not contain a closing </kettu-role> tag.`,
    })
  }
  if (
    options.checkPersonalPaths &&
    (PERSONAL_UNIX_PATH_RE.test(text) || PERSONAL_WIN_PATH_RE.test(text) || FILE_URI_RE.test(text))
  ) {
    problems.push({
      path: filePath,
      message: `${filePath} must not contain hardcoded personal local paths (/Users/, /home/, C:\\Users\\, or file://).`,
    })
  }
  for (const { kind, pattern } of TEMPLATE_SECRET_PATTERNS) {
    pattern.lastIndex = 0
    for (const match of text.matchAll(pattern)) {
      if (/(.)\1{11,}|EXAMPLE|example|\*{3}|\.{3}|<|>/.test(match[0])) continue
      const line = text.slice(0, match.index).split('\n').length
      problems.push({
        path: filePath,
        message: `Line ${line} looks like ${kind}. Remove it before publishing.`,
      })
      break
    }
  }
  return problems
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanLine(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '' || text.length > max || /[\r\n\0]/.test(text)) return null
  return text
}

function cleanStarters(list: readonly unknown[]): string[] {
  return list
    .slice(0, BOT_TEMPLATE_LIMITS.starters)
    .map((line) => cleanLine(line, 160))
    .filter((line): line is string => line !== null)
}

const wholeNumber = (min: number, max: number) => ({
  allows: (value: number) => Number.isInteger(value) && value >= min && value <= max,
  says: `a whole number from ${min} to ${max}`,
})

/** The limits a template may set, each within what a Bot can have. */
const TEMPLATE_LIMITS = {
  maxConcurrent: wholeNumber(BOT_MAX_CONCURRENT_MIN, BOT_MAX_CONCURRENT_MAX),
  maxDailyRuns: wholeNumber(BOT_MAX_DAILY_MIN, BOT_MAX_DAILY_MAX),
  maxRunMinutes: {
    allows: (value: number) => isTimeLimit(value),
    says: `one of ${TIME_LIMITS.join(', ')}`,
  },
}

function readLocalizedText(
  value: unknown,
  max: number,
): { text: string | null; locales: Record<string, string> } {
  const locales: Record<string, string> = {}
  if (typeof value === 'string') return { text: cleanLine(value, max), locales }
  if (!isObject(value)) return { text: null, locales }
  let primary: string | null = null
  for (const [lang, raw] of Object.entries(value)) {
    const clean = cleanLine(raw, max)
    if (!clean) continue
    locales[lang] = clean
    if (lang.toLowerCase() === 'en' && !primary) primary = clean
  }
  if (!primary) primary = Object.values(locales)[0] ?? null
  return { text: primary, locales }
}

function parseStrictYaml(
  text: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const doc = parseDocument(text, { uniqueKeys: true })
  if (doc.errors.length > 0) {
    return { ok: false, error: doc.errors[0]!.message }
  }
  let hasAlias = false
  visit(doc, {
    Alias() {
      hasAlias = true
      return visit.BREAK
    },
  })
  if (hasAlias) return { ok: false, error: 'YAML aliases and anchors are not allowed.' }
  return { ok: true, value: doc.toJS() }
}

function normalizeAssetPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/^\.\//, '')
  if (!trimmed || trimmed.includes('\\') || trimmed.startsWith('/')) return null
  const parts = trimmed.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null
  if (parts[0] !== 'assets') return null
  return parts.join('/')
}

/** Validates a Bot template bundle (`bot.yaml` + `ROLE.md` + optional assets/docs). */
export function validateBotTemplateFiles(
  files: readonly BotTemplateFileEntry[],
  options: { expectedVersion?: string } = {},
): BotTemplateValidation {
  const problems: BotTemplateProblem[] = []
  const totalBytes = files.reduce((sum, file) => sum + file.bytes.byteLength, 0)
  if (files.length > BOT_TEMPLATE_LIMITS.files || totalBytes > BOT_TEMPLATE_LIMITS.bytes) {
    return {
      ok: false,
      problems: [
        {
          path: BOT_TEMPLATE_MANIFEST,
          message: `A Bot template is at most ${BOT_TEMPLATE_LIMITS.bytes / (1024 * 1024)} MiB in ${BOT_TEMPLATE_LIMITS.files} files.`,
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
    if (filePath === BOT_TEMPLATE_MANIFEST || filePath === BOT_TEMPLATE_ROLE) continue
    if (filePath === LISTING_FILE || isReadmeFile(filePath) || LICENSE_RE.test(filePath)) continue
    if (KETTU_META_RE.test(filePath)) continue
    if (ASSET_IMAGE_RE.test(filePath)) {
      if (bytes.byteLength === 0 || bytes.byteLength > BOT_TEMPLATE_LIMITS.avatarBytes) {
        problems.push({
          path: filePath,
          message: `Static avatar images must be non-empty and at most ${BOT_TEMPLATE_LIMITS.avatarBytes / 1024} KB.`,
        })
      }
      continue
    }
    problems.push({
      path: filePath,
      message:
        'Bot templates may only include bot.yaml, ROLE.md, README/LICENSE, .kettu/ metadata, and PNG/WebP/SVG images under assets/.',
    })
  }

  // 1. ROLE.md
  const roleBytes = byPath.get(BOT_TEMPLATE_ROLE)
  let roleMarkdown: string | null = null
  if (!roleBytes) {
    problems.push({
      path: BOT_TEMPLATE_ROLE,
      message: 'A Bot template needs a ROLE.md at its top level.',
    })
  } else if (roleBytes.byteLength > BOT_TEMPLATE_LIMITS.roleBytes) {
    problems.push({
      path: BOT_TEMPLATE_ROLE,
      message: `ROLE.md is at most ${BOT_TEMPLATE_LIMITS.roleBytes / 1024} KB.`,
    })
  } else {
    try {
      roleMarkdown = UTF8_KEEP_BOM.decode(roleBytes)
    } catch {
      problems.push({ path: BOT_TEMPLATE_ROLE, message: 'ROLE.md must be valid UTF-8 text.' })
    }
  }
  if (roleMarkdown !== null) {
    problems.push(
      ...checkTemplateTextSecurity(BOT_TEMPLATE_ROLE, roleMarkdown, { checkPersonalPaths: true }),
    )
    const trimmed = roleMarkdown.trim()
    if (trimmed === '') {
      problems.push({ path: BOT_TEMPLATE_ROLE, message: 'ROLE.md cannot be empty.' })
    } else if (trimmed.length > BOT_TEMPLATE_LIMITS.roleChars) {
      problems.push({
        path: BOT_TEMPLATE_ROLE,
        message: `ROLE.md must be at most ${BOT_TEMPLATE_LIMITS.roleChars} characters.`,
      })
    }
  }

  // 2. bot.yaml
  const manifestBytes = byPath.get(BOT_TEMPLATE_MANIFEST)
  let manifestText: string | null = null
  if (!manifestBytes) {
    problems.push({
      path: BOT_TEMPLATE_MANIFEST,
      message: 'A Bot template needs a bot.yaml at its top level.',
    })
  } else if (manifestBytes.byteLength > BOT_TEMPLATE_LIMITS.manifestBytes) {
    problems.push({
      path: BOT_TEMPLATE_MANIFEST,
      message: `bot.yaml is at most ${BOT_TEMPLATE_LIMITS.manifestBytes / 1024} KB.`,
    })
  } else {
    try {
      manifestText = UTF8_KEEP_BOM.decode(manifestBytes)
    } catch {
      problems.push({ path: BOT_TEMPLATE_MANIFEST, message: 'bot.yaml must be valid UTF-8 text.' })
    }
  }

  const wrong = (message: string) => problems.push({ path: BOT_TEMPLATE_MANIFEST, message })
  let parsed: Record<string, unknown> | null = null
  if (manifestText !== null) {
    problems.push(
      ...checkTemplateTextSecurity(BOT_TEMPLATE_MANIFEST, manifestText, {
        checkPersonalPaths: true,
      }),
    )
    const read = parseStrictYaml(manifestText)
    if (!read.ok) {
      wrong(`bot.yaml is not valid YAML: ${read.error}`)
    } else if (!isObject(read.value)) {
      wrong('bot.yaml must be a YAML mapping.')
    } else {
      parsed = read.value
    }
  }

  if (!parsed || roleMarkdown === null) {
    return { ok: false, problems }
  }

  for (const key of Object.keys(parsed)) {
    if (FORBIDDEN_TOP_LEVEL_KEYS.has(key)) {
      wrong(`\`${key}\` is private runtime data and cannot be published in bot.yaml.`)
    }
  }
  if (parsed.format !== BOT_TEMPLATE_FORMAT) {
    wrong(`bot.yaml must set \`format: ${BOT_TEMPLATE_FORMAT}\`.`)
  }
  const id = typeof parsed.id === 'string' ? parsed.id.trim() : undefined
  if (id !== undefined && !BOT_TEMPLATE_ID_RE.test(id)) {
    wrong('bot.yaml `id` must be 2 to 48 lowercase letters, digits and hyphens.')
  }
  const version = typeof parsed.version === 'string' ? parsed.version.trim() : undefined
  if (version !== undefined && options.expectedVersion && version !== options.expectedVersion) {
    wrong(`bot.yaml version (${version}) must match ${options.expectedVersion}.`)
  }
  const nameInfo = readLocalizedText(parsed.name, BOT_TEMPLATE_LIMITS.nameChars)
  if (!nameInfo.text) wrong('bot.yaml needs a `name`.')
  const descInfo =
    parsed.description !== undefined && parsed.description !== null
      ? readLocalizedText(parsed.description, BOT_TEMPLATE_LIMITS.descriptionChars)
      : { text: '', locales: {} }

  const rawCategory =
    typeof parsed.category === 'string' ? parsed.category.trim().toLowerCase() : ''
  const category = rawCategory
    ? BOT_TEMPLATE_CATEGORIES.find((each) => each === rawCategory)
    : undefined
  if (rawCategory && !category) {
    wrong(`bot.yaml \`category\` must be one of ${BOT_TEMPLATE_CATEGORIES.join(', ')}.`)
  }

  const locales: Record<string, { name?: string; description?: string }> = {}
  if (isObject(parsed.locales)) {
    for (const [lang, raw] of Object.entries(parsed.locales)) {
      if (!isObject(raw)) continue
      const n = cleanLine(raw.name ?? raw.title, BOT_TEMPLATE_LIMITS.nameChars)
      const d = cleanLine(raw.description, BOT_TEMPLATE_LIMITS.descriptionChars)
      if (n || d) locales[lang] = { ...(n ? { name: n } : {}), ...(d ? { description: d } : {}) }
    }
  }
  for (const [lang, n] of Object.entries(nameInfo.locales)) {
    locales[lang] = { ...(locales[lang] ?? {}), name: n }
  }
  for (const [lang, d] of Object.entries(descInfo.locales)) {
    locales[lang] = { ...(locales[lang] ?? {}), description: d }
  }

  let handle: string | undefined
  let avatarSpec: BotTemplateAvatarSpec | undefined
  let summaryAvatar:
    | { mode: 'preset'; preset: BotAvatarPreset; palette: BotAvatarPalette }
    | { mode: 'pack'; pack: string; avatarId: string; palette?: BotAvatarPalette }
    | { mode: 'static'; idlePath: string; palette?: BotAvatarPalette }
    | undefined

  if (parsed.identity !== undefined && parsed.identity !== null) {
    if (!isObject(parsed.identity)) {
      wrong('bot.yaml `identity` must be an object.')
    } else {
      if (parsed.identity.handle !== undefined && parsed.identity.handle !== null) {
        const rawHandle =
          typeof parsed.identity.handle === 'string' ? parsed.identity.handle.trim() : ''
        if (!BOT_HANDLE_RE.test(rawHandle)) {
          wrong('identity.handle must be 1 to 32 lowercase letters, digits, - or _.')
        } else {
          handle = rawHandle
        }
      }
      if (parsed.identity.avatar !== undefined && parsed.identity.avatar !== null) {
        const av = parsed.identity.avatar
        if (!isObject(av)) {
          wrong('identity.avatar must be an object.')
        } else {
          const mode = av.mode ?? av.kind
          const palette = BOT_TEMPLATE_AVATAR_PALETTES.find((p) => p === av.palette)
          if (av.palette !== undefined && av.palette !== null && !palette) {
            wrong(
              `identity.avatar.palette must be one of ${BOT_TEMPLATE_AVATAR_PALETTES.join(', ')}.`,
            )
          }
          if (mode === 'preset') {
            const preset = BOT_TEMPLATE_AVATAR_PRESETS.find((p) => p === av.preset)
            if (!preset) {
              wrong(
                `identity.avatar.preset must be one of ${BOT_TEMPLATE_AVATAR_PRESETS.join(', ')}.`,
              )
            } else {
              const p = palette ?? 'fox'
              avatarSpec = { mode: 'preset', preset, palette: p }
              summaryAvatar = { mode: 'preset', preset, palette: p }
            }
          } else if (mode === 'pack') {
            const pack =
              typeof (av.pack ?? av.packId) === 'string' ? String(av.pack ?? av.packId).trim() : ''
            const avatarId =
              typeof (av.avatarId ?? av.avatar) === 'string'
                ? String(av.avatarId ?? av.avatar).trim()
                : ''
            if (!PACK_REF_RE.test(pack)) {
              wrong(
                'identity.avatar.pack must be a Marketplace reference (@handle/slug or listing id).',
              )
            }
            if (!AVATAR_ID_RE.test(avatarId)) {
              wrong('identity.avatar.avatarId must be 2 to 48 lowercase letters, digits, - or _.')
            }
            const fb = isObject(av.fallback) ? av.fallback : null
            const fbPreset = fb
              ? BOT_TEMPLATE_AVATAR_PRESETS.find((p) => p === fb.preset)
              : undefined
            const fbPalette = fb
              ? BOT_TEMPLATE_AVATAR_PALETTES.find((p) => p === fb.palette)
              : undefined
            avatarSpec = {
              mode: 'pack',
              pack,
              avatarId,
              ...(palette ? { palette } : {}),
              ...(fbPreset ? { fallback: { preset: fbPreset, palette: fbPalette ?? 'fox' } } : {}),
            }
            summaryAvatar = { mode: 'pack', pack, avatarId, ...(palette ? { palette } : {}) }
          } else if (mode === 'static') {
            const idleRaw =
              typeof (av.idle ?? av.file ?? av.path) === 'string'
                ? String(av.idle ?? av.file ?? av.path)
                : ''
            const idlePath = normalizeAssetPath(idleRaw)
            if (!idlePath || !byPath.has(idlePath) || !ASSET_IMAGE_RE.test(idlePath)) {
              wrong(
                'identity.avatar.idle must reference an existing PNG/WebP/SVG file under assets/.',
              )
            } else {
              avatarSpec = { mode: 'static', idle: idlePath, ...(palette ? { palette } : {}) }
              summaryAvatar = { mode: 'static', idlePath, ...(palette ? { palette } : {}) }
            }
          } else {
            wrong('identity.avatar.mode must be preset, pack, or static.')
          }
        }
      }
    }
  }

  // Defaults (reject private ~ profile or provider: model)
  const defaults: BotTemplateManifest['defaults'] = {}
  if (isObject(parsed.defaults)) {
    const rawAgent = typeof parsed.defaults.agent === 'string' ? parsed.defaults.agent.trim() : ''
    if (rawAgent) {
      if (rawAgent.includes('~')) {
        wrong('defaults.agent must not include a private profile suffix (~).')
      } else {
        defaults.agent = rawAgent
      }
    }
    const rawModel = typeof parsed.defaults.model === 'string' ? parsed.defaults.model.trim() : ''
    if (rawModel) {
      if (/^(?:account-)?provider:/i.test(rawModel)) {
        wrong('defaults.model must not use a private `provider:` prefix.')
      } else {
        defaults.model = rawModel
      }
    }
    const rawEffort =
      typeof parsed.defaults.effort === 'string' ? parsed.defaults.effort.trim() : ''
    if (rawEffort) defaults.effort = rawEffort
    if (isObject(parsed.defaults.limits)) {
      const lim: NonNullable<NonNullable<BotTemplateManifest['defaults']>['limits']> = {}
      for (const [key, { allows, says }] of Object.entries(TEMPLATE_LIMITS)) {
        const value = parsed.defaults.limits[key]
        if (value === undefined || value === null) continue
        if (typeof value === 'number' && allows(value)) lim[key as keyof typeof lim] = value
        else wrong(`defaults.limits.${key} must be ${says}.`)
      }
      if (Object.keys(lim).length > 0) defaults.limits = lim
    }
  }

  // Grants (abstract hints only — reject local paths / hostnames)
  const grants: BotTemplateGrantHint[] = []
  if (parsed.grants !== undefined && parsed.grants !== null) {
    if (!Array.isArray(parsed.grants)) {
      wrong('bot.yaml `grants` must be a list.')
    } else if (parsed.grants.length > BOT_TEMPLATE_LIMITS.grants) {
      wrong(`bot.yaml \`grants\` may have at most ${BOT_TEMPLATE_LIMITS.grants} entries.`)
    } else {
      for (const entry of parsed.grants) {
        if (!isObject(entry)) {
          wrong('Each grant in bot.yaml must be an object.')
          continue
        }
        for (const key of Object.keys(entry)) {
          if (FORBIDDEN_GRANT_KEYS.has(key)) {
            wrong(`grants[].${key} is a local path or host address and cannot be published.`)
          }
        }
        const kind = BOT_TEMPLATE_GRANT_KINDS.find((k) => k === entry.kind)
        const level = BOT_TEMPLATE_GRANT_LEVELS.find((l) => l === (entry.level ?? 'read'))
        if (!kind) wrong(`grants[].kind must be one of ${BOT_TEMPLATE_GRANT_KINDS.join(', ')}.`)
        if (!level) wrong(`grants[].level must be one of ${BOT_TEMPLATE_GRANT_LEVELS.join(', ')}.`)
        if (kind && level) {
          const label = cleanLine(entry.label, 80) ?? undefined
          const reason = cleanLine(entry.reason, 200) ?? undefined
          grants.push({ kind, level, ...(label ? { label } : {}), ...(reason ? { reason } : {}) })
        }
      }
    }
  }

  // Tools: skills & mcp
  const parseToolList = (
    raw: unknown,
    field: 'skills' | 'mcp',
    max: number,
  ): BotTemplateToolRef[] => {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw)) {
      wrong(`tools.${field} must be a list.`)
      return []
    }
    if (raw.length > max) {
      wrong(`tools.${field} may list at most ${max} entries.`)
      return []
    }
    const out: BotTemplateToolRef[] = []
    for (const item of raw) {
      if (typeof item === 'string') {
        const ref = cleanLine(item, 200)
        if (ref) out.push({ ref })
        else wrong(`tools.${field} contains an invalid entry.`)
      } else if (isObject(item)) {
        for (const key of Object.keys(item)) {
          if (FORBIDDEN_ENTRY_SECRET_KEYS.has(key) || FORBIDDEN_GRANT_KEYS.has(key)) {
            wrong(`tools.${field}[].${key} is not allowed in a Bot template.`)
          }
        }
        const ref = cleanLine(
          item.ref ?? item.name ?? item.id ?? item.slug ?? item.server ?? item.source,
          200,
        )
        if (!ref) {
          wrong(`tools.${field} object needs a non-empty ref/name/id.`)
          continue
        }
        const reason = cleanLine(item.reason, 200) ?? undefined
        out.push({
          ref,
          ...(item.required === true ? { required: true } : {}),
          ...(reason ? { reason } : {}),
        })
      } else {
        wrong(`tools.${field} items must be strings or objects.`)
      }
    }
    return out
  }

  const toolsObj = isObject(parsed.tools) ? parsed.tools : {}
  const skills = parseToolList(toolsObj.skills, 'skills', BOT_TEMPLATE_LIMITS.skills)
  const mcp = parseToolList(toolsObj.mcp, 'mcp', BOT_TEMPLATE_LIMITS.mcp)

  // Suggested entries (routines / channels / events — always opt-in, zero secrets)
  const suggestedObj = isObject(parsed.suggestedEntries) ? parsed.suggestedEntries : {}
  const routines: BotTemplateSuggestedRoutine[] = []
  if (Array.isArray(suggestedObj.routines)) {
    if (suggestedObj.routines.length > BOT_TEMPLATE_LIMITS.suggestedRoutines) {
      wrong(
        `suggestedEntries.routines may list at most ${BOT_TEMPLATE_LIMITS.suggestedRoutines} items.`,
      )
    }
    for (const item of suggestedObj.routines.slice(0, BOT_TEMPLATE_LIMITS.suggestedRoutines)) {
      if (typeof item === 'string') {
        const name = cleanLine(item, 120)
        if (name) routines.push({ name, enabled: false })
      } else if (isObject(item)) {
        for (const key of Object.keys(item)) {
          if (FORBIDDEN_ENTRY_SECRET_KEYS.has(key)) {
            wrong(`suggestedEntries.routines[].${key} is not allowed.`)
          }
        }
        const name = cleanLine(item.name ?? item.title, 120)
        if (name) {
          routines.push({
            name,
            ...(cleanLine(item.schedule ?? item.cron, 80)
              ? { schedule: cleanLine(item.schedule ?? item.cron, 80)! }
              : {}),
            ...(typeof item.prompt === 'string' && item.prompt.trim()
              ? { prompt: item.prompt.trim().slice(0, 1000) }
              : {}),
            enabled: false,
          })
        }
      }
    }
  }
  const channels = Array.isArray(suggestedObj.channels)
    ? suggestedObj.channels
        .map((c) =>
          typeof c === 'string'
            ? cleanLine(c, 80)
            : isObject(c)
              ? cleanLine(c.name ?? c.kind, 80)
              : null,
        )
        .filter((c): c is string => c !== null)
        .slice(0, BOT_TEMPLATE_LIMITS.suggestedChannels)
    : []
  const events = Array.isArray(suggestedObj.events)
    ? suggestedObj.events
        .map((e) =>
          typeof e === 'string'
            ? cleanLine(e, 80)
            : isObject(e)
              ? cleanLine(e.name ?? e.kind, 80)
              : null,
        )
        .filter((e): e is string => e !== null)
        .slice(0, BOT_TEMPLATE_LIMITS.suggestedEvents)
    : []

  // Starters
  let starters: string[] = []
  const startersByLanguage: Record<string, string[]> = {}
  if (Array.isArray(parsed.starters)) {
    starters = cleanStarters(parsed.starters)
  } else if (isObject(parsed.starters)) {
    for (const [language, list] of Object.entries(parsed.starters)) {
      const lines = Array.isArray(list) ? cleanStarters(list) : []
      if (languageTag(language) && lines.length > 0) startersByLanguage[language] = lines
    }
    starters = startersByLanguage.en ?? Object.values(startersByLanguage)[0] ?? []
  }

  if (problems.length > 0 || !nameInfo.text) {
    return { ok: false, problems }
  }

  const tags = Array.isArray(parsed.tags)
    ? parsed.tags
        .map((t) => cleanLine(t, 40))
        .filter((t): t is string => t !== null)
        .slice(0, 12)
    : undefined
  const license = cleanLine(parsed.license, 64) ?? undefined
  const delivery = hasDeliveryRule(roleMarkdown)

  const manifest: BotTemplateManifest = {
    format: BOT_TEMPLATE_FORMAT,
    ...(id ? { id } : {}),
    name: nameInfo.text,
    description: descInfo.text ?? '',
    ...(version ? { version } : {}),
    ...(category ? { category } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(license ? { license } : {}),
    ...(Object.keys(locales).length > 0 ? { locales } : {}),
    ...(handle || avatarSpec
      ? {
          identity: {
            ...(handle ? { handle } : {}),
            ...(avatarSpec ? { avatar: avatarSpec } : {}),
          },
        }
      : {}),
    ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
    grants,
    tools: { skills, mcp },
    suggestedEntries: { routines, channels, events },
    starters,
    ...(Object.keys(startersByLanguage).length > 1 ? { startersByLanguage } : {}),
  }

  return {
    ok: true,
    manifest,
    roleMarkdown,
    hasDeliveryRule: delivery,
    summary: {
      ...(handle ? { handle } : {}),
      ...(summaryAvatar ? { avatar: summaryAvatar } : {}),
      rolePreview: markdownTextPreview(roleMarkdown),
      hasDeliveryRule: delivery,
      grantsCount: grants.length,
      skillsCount: skills.length,
      mcpCount: mcp.length,
      routinesCount: routines.length,
      ...(starters.length > 0 ? { starters } : {}),
    },
  }
}

export interface SanitizedBotTemplateResult {
  botYaml: string
  roleMarkdown: string
  stripped: string[]
  warnings: string[]
}

/**
 * Produces a clean, privacy-safe `bot.yaml` + `ROLE.md` template bundle from a live Bot:
 * strips all local paths, project names, SSH addresses, accounts, private profiles/providers,
 * secrets, chats, memory, and workspace files, and flags any personal paths or secrets inside ROLE.md.
 */
export function buildSanitizedBotTemplate(input: {
  name: string
  handle: string
  description?: string
  avatar:
    | { kind: 'preset'; preset: BotAvatarPreset; palette: BotAvatarPalette }
    | { kind: 'monogram'; text: string; palette: BotAvatarPalette }
    | { kind: 'image'; file: string }
    | { kind: 'pack'; packId: string; avatarId: string; palette?: BotAvatarPalette }
  agentId: string
  model?: string | null
  effort?: string | null
  grants: readonly { kind: string; level?: string }[]
  skills?: readonly string[]
  mcp?: readonly string[]
  limits?: { maxConcurrent?: number; maxDailyRuns?: number; maxRunMinutes?: number }
  roleMarkdown: string
  packMarketplaceRef?: string | null
}): SanitizedBotTemplateResult {
  const stripped: string[] = ['Local chats, memory, workspace files, and credentials']
  const warnings: string[] = []

  // Sanitize agent & model
  const rawAgent = input.agentId.trim()
  const baseAgent = rawAgent.includes('~') ? rawAgent.split('~')[0]! : rawAgent
  if (rawAgent.includes('~')) {
    stripped.push(`Private agent profile suffix (${rawAgent} -> ${baseAgent})`)
  }
  const rawModel = input.model?.trim() ?? ''
  let safeModel: string | undefined
  if (rawModel) {
    if (/^(?:account-)?provider:/i.test(rawModel)) {
      stripped.push('Private model provider reference (left unset to follow user default)')
    } else {
      safeModel = rawModel
    }
  }

  // Sanitize avatar
  let avatar: Record<string, unknown>
  if (input.avatar.kind === 'preset') {
    avatar = { mode: 'preset', preset: input.avatar.preset, palette: input.avatar.palette }
  } else if (input.avatar.kind === 'pack' && input.packMarketplaceRef) {
    avatar = {
      mode: 'pack',
      pack: input.packMarketplaceRef,
      avatarId: input.avatar.avatarId,
      ...(input.avatar.palette ? { palette: input.avatar.palette } : {}),
      fallback: { preset: 'fox', palette: input.avatar.palette ?? 'fox' },
    }
  } else {
    if (input.avatar.kind === 'image' || input.avatar.kind === 'pack') {
      stripped.push('Local custom avatar image (replaced with origami preset fallback)')
    }
    const palette = 'palette' in input.avatar && input.avatar.palette ? input.avatar.palette : 'fox'
    avatar = { mode: 'preset', preset: 'fox', palette }
  }

  // Convert concrete grants to abstract kind + level hints (stripping all local paths/hosts)
  const seenGrants = new Set<string>()
  const grants: BotTemplateGrantHint[] = []
  for (const g of input.grants) {
    const kind: BotTemplateGrantKind =
      g.kind === 'ssh' ? 'ssh' : g.kind === 'folder' ? 'folder' : 'project'
    const level: BotTemplateGrantLevel = g.level === 'read' ? 'read' : 'write'
    const key = `${kind}:${level}`
    if (!seenGrants.has(key) && grants.length < BOT_TEMPLATE_LIMITS.grants) {
      seenGrants.add(key)
      grants.push({ kind, level })
    }
  }
  if (input.grants.length > 0) {
    stripped.push('Specific local project paths, folder names, and SSH hosts from grants')
  }

  const slug = input.handle
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  const handle = BOT_HANDLE_RE.test(input.handle.toLowerCase())
    ? input.handle.toLowerCase()
    : slug || 'bot'

  const doc: Record<string, unknown> = {
    format: BOT_TEMPLATE_FORMAT,
    ...(slug && BOT_TEMPLATE_ID_RE.test(slug) ? { id: slug } : {}),
    name: input.name.trim().slice(0, BOT_TEMPLATE_LIMITS.nameChars) || 'Untitled Bot',
    description:
      (input.description ?? '')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, BOT_TEMPLATE_LIMITS.descriptionChars) ||
      markdownTextPreview(input.roleMarkdown, BOT_TEMPLATE_LIMITS.descriptionChars),
    version: '1.0.0',
    identity: { handle, avatar },
    defaults: {
      ...(baseAgent ? { agent: baseAgent } : {}),
      ...(safeModel ? { model: safeModel } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.limits ? { limits: input.limits } : {}),
    },
    ...(grants.length > 0 ? { grants } : {}),
    ...((input.skills?.length ?? 0) > 0 || (input.mcp?.length ?? 0) > 0
      ? {
          tools: {
            ...(input.skills && input.skills.length > 0
              ? { skills: input.skills.slice(0, BOT_TEMPLATE_LIMITS.skills) }
              : {}),
            ...(input.mcp && input.mcp.length > 0
              ? { mcp: input.mcp.slice(0, BOT_TEMPLATE_LIMITS.mcp) }
              : {}),
          },
        }
      : {}),
  }

  const roleText = input.roleMarkdown.replace(/\r\n?/g, '\n').trim() || `You are ${input.name}.`
  const securityHits = checkTemplateTextSecurity(BOT_TEMPLATE_ROLE, roleText, {
    checkPersonalPaths: true,
  })
  for (const hit of securityHits) warnings.push(hit.message)

  return {
    botYaml: stringify(doc),
    roleMarkdown: `${roleText}\n`,
    stripped,
    warnings,
  }
}

/** Sanitizes a BotFromTemplate provenance record from untrusted or persisted input. */
export function normalizeBotFromTemplate(raw: unknown): BotFromTemplate | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const clean = (v: unknown, max: number): string | undefined => {
    if (typeof v !== 'string') return undefined
    const trimmed = v.trim().slice(0, max)
    return trimmed.length > 0 && !/[\r\n\0]/.test(trimmed) ? trimmed : undefined
  }
  const templateId = clean(o.templateId, 128)
  if (!templateId) return undefined
  const listingId = clean(o.listingId, 64)
  const handle = clean(o.handle, 64)
  const slug = clean(o.slug, 64)
  const version = clean(o.version, 64)
  const roleSha256 =
    typeof o.roleSha256 === 'string' && /^[0-9a-f]{64}$/i.test(o.roleSha256)
      ? o.roleSha256.toLowerCase()
      : undefined
  const installedAt =
    typeof o.installedAt === 'number' && Number.isFinite(o.installedAt) && o.installedAt >= 0
      ? o.installedAt
      : Date.now()
  return {
    templateId,
    ...(listingId ? { listingId } : {}),
    ...(handle ? { handle } : {}),
    ...(slug ? { slug } : {}),
    ...(version ? { version } : {}),
    ...(roleSha256 ? { roleSha256 } : {}),
    installedAt,
  }
}

/** Returns `{ fromTemplate }` when valid, or `{}` so callers can spread cleanly. */
export function withBotTemplate(raw: unknown): BotTemplateFields {
  const fromTemplate = normalizeBotFromTemplate(raw)
  return fromTemplate ? { fromTemplate } : {}
}
