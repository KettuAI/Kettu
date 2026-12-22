// A plugin's `plugin.json`: the format's closed manifest, and Kettu's own entry under
// `extensions["sh.kettu"]`. An unknown top-level field is reported and ignored; anything else that
// does not fit refuses the whole package, with the reason.

import satisfies from 'semver/functions/satisfies'
import validRange from 'semver/ranges/valid'
import {
  EXTERNAL_QUOTA_LIMITS,
  PLUGIN_QUOTA_SOURCE_ID,
  type PluginQuotaSourceDecl,
} from '@shared/external-quotas'
import {
  PLUGIN_API_VERSIONS,
  PLUGIN_FORMAT,
  PLUGIN_METADATA_LIMITS,
  PLUGIN_NAME,
  PLUGIN_HOOK_EVENTS,
  PLUGIN_NAMESPACE,
  PLUGIN_SETTING_KEY,
  PLUGIN_TOOL_LIMITS,
  PLUGIN_TOOL_NAME,
  isPluginHookEvent,
  isPluginPermission,
  type PluginLocaleEntry,
  type PluginLocales,
  type PluginNativeDecl,
  type PluginSetting,
  type PluginTexts,
  type PluginTool,
  type PluginToolArgument,
} from '@shared/plugins'
import {
  isPluginViewIcon,
  isPluginViewKind,
  PLUGIN_ACTION_ID,
  PLUGIN_VIEW_ID,
  PLUGIN_VIEW_KINDS,
  PLUGIN_VIEW_LIMITS,
  type PluginActionDecl,
  type PluginViewDecl,
} from '@shared/plugin-views'
import {
  parseLinkPattern,
  patternHostAllowed,
  PLUGIN_REF_ID,
  PLUGIN_REF_LIMITS,
  type PluginLinkDecl,
  type PluginMentionDecl,
} from '@shared/plugin-refs'
import {
  PLUGIN_CHANNEL_ID,
  PLUGIN_CHANNEL_LIMITS,
  type PluginChannelDecl,
} from '@shared/plugin-channels'
import {
  isBotChannelReplyMode,
  PLUGIN_BOT_CHANNEL_ID,
  PLUGIN_BOT_CHANNEL_LIMITS,
  PLUGIN_BOT_CONNECTION_FIELD_TYPES,
  type BotChannelReplyMode,
  type PluginBotChannelCapabilities,
  type PluginBotChannelConnectionDecl,
  type PluginBotChannelDecl,
} from '@shared/plugin-bot-channels'
import { parseBotChannelRoles } from '@shared/bot-channel-roles'
import {
  isMemoryLayer,
  PLUGIN_MEMORY_BACKEND_ID,
  PLUGIN_MEMORY_LIMITS,
  type PluginMemoryBackendDecl,
  type PluginMemoryCapabilities,
} from '@shared/plugin-memory'
import type { MemoryLayer } from '@shared/memory'
import {
  PLUGIN_SYNC_BACKEND_ID,
  PLUGIN_SYNC_LIMITS,
  type PluginSyncBackendDecl,
} from '@shared/plugin-sync'
import { HostError } from '../errors'
import { t } from '../i18n'

/** The format versions Kettu reads, by the `$schema` each manifest names. */
const SCHEMAS: Readonly<Record<string, string>> = {
  'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json': '1.0.0',
  'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json': '1.1.0',
}
const TOP_LEVEL = new Set([
  '$schema',
  'name',
  'displayName',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'category',
  'locales',
  'i18n',
  'extensions',
])
const KETTU_FIELDS = new Set([
  'format',
  'kettu',
  'category',
  'tags',
  'locales',
  'native',
  'title',
  'description',
  'settings',
  'tools',
  'views',
  'actions',
  'script',
  'api',
  'permissions',
  'events',
  'mentions',
  'links',
  'channels',
  'botChannels',
  'syncBackend',
  'memoryBackend',
  'quotaSource',
])
const MAX_TEXT = 2_000
const MAX_ABOUT = 4_000
const MAX_LIST = 64
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/
// Reject control characters and bidi overrides that hide displayed text.
const UNPRINTABLE_LINE = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u
const UNPRINTABLE_TEXT = /(?![\t\n])[\p{Cc}\u202a-\u202e\u2066-\u2069]/u
const SETTING_TYPES = ['boolean', 'string', 'select', 'secret', 'url'] as const
const SETTING_FIELDS = new Set([
  'key',
  'type',
  'title',
  'description',
  'default',
  'options',
  'required',
])
const VIEW_FIELDS = new Set(['id', 'kind', 'title', 'description', 'icon', 'pane', 'page'])
const ACTION_FIELDS = new Set(['id', 'title', 'description', 'icon'])
const MENTION_FIELDS = new Set(['id', 'title', 'icon'])
const LINK_FIELDS = new Set(['id', 'patterns', 'icon'])
const CHANNEL_FIELDS = new Set(['id', 'title', 'description'])
const SYNC_BACKEND_FIELDS = new Set(['id', 'title', 'description'])
const MEMORY_BACKEND_FIELDS = new Set(['id', 'title', 'description', 'layers', 'capabilities'])
const QUOTA_SOURCE_FIELDS = new Set(['id', 'title', 'description', 'minRefreshSeconds'])
const MEMORY_CAPABILITY_KEYS = [
  'semanticSearch',
  'write',
  'update',
  'delete',
  'sessionContext',
] as const
const MEMORY_CAPABILITY_FIELDS = new Set<string>(MEMORY_CAPABILITY_KEYS)
const BOT_CHANNEL_FIELDS = new Set([
  'id',
  'title',
  'description',
  'shortLabel',
  'capabilities',
  'howToAsk',
  'connection',
  'roles',
  'replyReview',
])
const BOT_CONNECTION_FIELDS = new Set(['noun', 'help', 'fields', 'ownerIdentity'])

/** Kettu's entry of the manifest, at format 1. */
export interface KettuEntry {
  /** The Kettu versions it supports, as a semver range; null when it says none. */
  kettu: string | null
  /** Optional Marketplace category identifier; null when undeclared. */
  category: string | null
  /** Keyword tags declared for catalog discovery; empty when undeclared. */
  tags: string[]
  /** Localized metadata map keyed by BCP-47 language tag; empty when undeclared. */
  locales: PluginLocales
  /** Tier 3 native plugin declaration (boolean or non-empty object); null when undeclared. */
  native: PluginNativeDecl | null
  titles: PluginTexts
  descriptions: PluginTexts
  settings: PluginSetting[]
  /** The tools it gives agents; left out unless the entry asks for the `tools` permission. */
  tools: PluginTool[]
  views: PluginViewDecl[]
  actions: PluginActionDecl[]
  /** The mention sources of the composer's `@` menu; left out unless the entry holds `prompt.attach`. */
  mentions: PluginMentionDecl[]
  /** The kinds of link in replies that the plugin draws as references. */
  links: PluginLinkDecl[]
  /** The script's path inside the package, without the leading `./`; null without a script. */
  script: string | null
  api: number | null
  permissions: string[]
  /** The Kettu events that wake the script; each is one `PLUGIN_HOOK_EVENTS` names. */
  events: string[]
  /** The notification channels it declares; its script is told the notices the user sends to one. */
  channels: PluginChannelDecl[]
  /** Bidirectional Bot channels it declares; requires the `bots.bridge` permission. */
  botChannels: PluginBotChannelDecl[]
  /** Pluggable E2EE cloud sync storage backend declaration; null when undeclared. */
  syncBackend: PluginSyncBackendDecl | null
  /** Pluggable memory storage backend declaration; null when undeclared. */
  memoryBackend: PluginMemoryBackendDecl | null
  /** Pluggable external quota source declaration; null when undeclared. */
  quotaSource: PluginQuotaSourceDecl | null
}

export interface PluginManifest {
  /** The format version its `$schema` names. */
  spec: string
  name: string
  displayName: string | null
  version: string | null
  description: string
  author: string | null
  homepage: string | null
  repository: string | null
  license: string | null
  /** Optional top-level category identifier; null when undeclared. */
  category: string | null
  /** Optional top-level localized metadata map; empty when undeclared. */
  locales: PluginLocales
  /** Optional top-level i18n localized metadata map; empty when undeclared. */
  i18n: PluginLocales
  kettu: KettuEntry | null
  warnings: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Why a package is not installed, as the request's error. */
export function refusal(reason: string): HostError {
  return new HostError('invalid_params', t('plugins.invalid', { reason }))
}

function badField(field: string): HostError {
  return refusal(t('plugins.field', { field }))
}

function optionalText(o: Record<string, unknown>, key: string, where = key): string | null {
  const value = o[key]
  if (value === undefined) return null
  if (typeof value !== 'string' || value.length > MAX_TEXT) throw badField(where)
  return value
}

function parseCategory(o: Record<string, unknown>, key: string, where: string): string | null {
  const value = optionalText(o, key, where)
  if (value === null) return null
  const trimmed = value.trim()
  if (trimmed === '' || UNPRINTABLE_LINE.test(trimmed)) throw badField(where)
  return trimmed
}

/** Validates and deduplicates `extensions["sh.kettu"].tags` within Marketplace API limits. */
export function parseTags(value: unknown, where: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > PLUGIN_METADATA_LIMITS.tags) throw badField(where)
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < value.length; i++) {
    const raw = value[i]
    if (typeof raw !== 'string') throw badField(`${where}[${i}]`)
    const trimmed = raw.trim()
    if (
      trimmed === '' ||
      trimmed.length > PLUGIN_METADATA_LIMITS.tagChars ||
      UNPRINTABLE_LINE.test(trimmed)
    ) {
      throw badField(`${where}[${i}]`)
    }
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

/** Validates a language-keyed localization map (`locales` or `i18n`). */
export function parseLocales(value: unknown, where: string): PluginLocales {
  if (value === undefined) return {}
  if (!isRecord(value)) throw badField(where)
  const entries = Object.entries(value)
  if (entries.length > PLUGIN_METADATA_LIMITS.locales) throw badField(where)
  const out: PluginLocales = {}
  for (const [language, rawEntry] of entries) {
    if (!LANGUAGE.test(language) || !isRecord(rawEntry)) {
      throw badField(`${where}.${language.slice(0, 100)}`)
    }
    const fields = Object.entries(rawEntry)
    if (fields.length > MAX_LIST) throw badField(`${where}.${language}`)
    const entry: PluginLocaleEntry = {}
    for (const [key, rawText] of fields) {
      if (key.length === 0 || key.length > 64 || typeof rawText !== 'string') {
        throw badField(`${where}.${language}.${key.slice(0, 100)}`)
      }
      const multiline = key === 'about' || key === 'description'
      const maxChars = key === 'about' ? MAX_ABOUT : MAX_TEXT
      const cleaned = multiline ? rawText.replace(/\r\n?/g, '\n').trim() : rawText.trim()
      const unprintable = multiline ? UNPRINTABLE_TEXT : UNPRINTABLE_LINE
      if (cleaned === '' || cleaned.length > maxChars || unprintable.test(cleaned)) {
        throw badField(`${where}.${language}.${key}`)
      }
      entry[key] = cleaned
    }
    if (Object.keys(entry).length > 0) out[language] = entry
  }
  return out
}

/** Merges multiple locale maps; later sources override earlier ones per language and key. */
export function mergePluginLocales(
  ...sources: readonly (PluginLocales | null | undefined)[]
): PluginLocales {
  const out: PluginLocales = {}
  for (const source of sources) {
    if (!source) continue
    for (const [language, entry] of Object.entries(source)) {
      if (!LANGUAGE.test(language)) continue
      if (
        !Object.hasOwn(out, language) &&
        Object.keys(out).length >= PLUGIN_METADATA_LIMITS.locales
      ) {
        continue
      }
      const next: PluginLocaleEntry = { ...(out[language] ?? {}), ...entry }
      if (Object.keys(next).length > 0) out[language] = next
    }
  }
  return out
}

/** Validates `extensions["sh.kettu"].native` as a boolean or a non-empty plain object. */
export function parseNative(value: unknown, where: string): PluginNativeDecl | null {
  if (value === undefined) return null
  if (typeof value === 'boolean') return value
  if (!isRecord(value)) throw badField(where)
  const keys = Object.keys(value)
  if (keys.length === 0 || keys.length > MAX_LIST) throw badField(where)
  return { ...value }
}

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/**
 * A path a manifest names inside the package: `./` and parts with `/` between them, none of them
 * empty, `.` or `..`. Returns it without the `./`, or null when it could leave the package.
 */
export function packagePath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('./') || value.length > 512) return null
  const inner = value.slice(2)
  if (inner === '' || /[\\:*?"<>|]/.test(inner) || /\p{Cc}/u.test(inner)) return null
  const parts = inner.split('/')
  return parts.every(
    (part) =>
      part !== '' &&
      part !== '.' &&
      part !== '..' &&
      !/[. ]$/.test(part) &&
      !WINDOWS_RESERVED.test(part),
  )
    ? inner
    : null
}

function texts(value: unknown, field: string): PluginTexts {
  if (value === undefined) return {}
  if (typeof value === 'string') {
    if (value.length > MAX_TEXT) throw badField(field)
    return { en: value }
  }
  if (!isRecord(value)) throw badField(field)
  const out: PluginTexts = {}
  for (const [language, text] of Object.entries(value)) {
    if (!LANGUAGE.test(language) || typeof text !== 'string' || text.length > MAX_TEXT) {
      throw badField(`${field}.${language}`)
    }
    out[language] = text
  }
  return out
}

/**
 * A text written once or by language: the English text (or the only one written) and, when given
 * by language, every language. Null when left out.
 */
function textOrTexts(
  value: unknown,
  field: string,
  byLanguage: boolean,
): { text: string; texts?: PluginTexts } | null {
  if (value === undefined) return null
  if (typeof value === 'string' || !byLanguage) {
    if (typeof value !== 'string' || value.length > MAX_TEXT) throw badField(field)
    return { text: value }
  }
  const all = texts(value, field)
  const text = all.en ?? Object.values(all).find((item) => item.trim() !== '')
  if (text === undefined) throw badField(field)
  return { text, texts: all }
}

/**
 * The settings a manifest declares. A field a later Kettu may add is passed over with a warning;
 * `required` is taken only by a text or a secret, the kinds that can be left empty. With
 * `byLanguage`, titles and descriptions may also be written by language.
 */
function settings(
  value: unknown,
  field: string,
  warnings: string[],
  byLanguage = false,
): PluginSetting[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_LIST) throw badField(field)
  const keys = new Set<string>()
  return value.map((raw: unknown, index): PluginSetting => {
    const at = `${field}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    const { key, type, options } = raw
    if (typeof key !== 'string' || !PLUGIN_SETTING_KEY.test(key) || keys.has(key)) {
      throw badField(`${at}.key`)
    }
    keys.add(key)
    if (!(SETTING_TYPES as readonly unknown[]).includes(type)) throw badField(`${at}.type`)
    for (const name of Object.keys(raw)) {
      if (!SETTING_FIELDS.has(name)) {
        warnings.push(t('plugins.warn.settingField', { setting: key, field: name.slice(0, 100) }))
      }
    }
    const title = textOrTexts(raw.title, `${at}.title`, byLanguage)
    if (title === null || title.text.trim() === '') throw badField(`${at}.title`)
    const description = textOrTexts(raw.description, `${at}.description`, byLanguage)
    const fallback = raw.default
    const wanted = type === 'boolean' ? 'boolean' : 'string'
    // A secret has no default: its value only ever lives in the key store.
    if (fallback !== undefined && (typeof fallback !== wanted || type === 'secret')) {
      throw badField(`${at}.default`)
    }
    const setting: PluginSetting = { key, type: type as PluginSetting['type'], title: title.text }
    if (title.texts) setting.titles = title.texts
    if (description !== null) setting.description = description.text
    if (description?.texts) setting.descriptions = description.texts
    if (fallback !== undefined) setting.default = fallback as string | boolean
    if (type === 'select') {
      if (!Array.isArray(options) || options.length === 0 || options.length > MAX_LIST) {
        throw badField(`${at}.options`)
      }
      setting.options = options.map((option: unknown, n) => {
        if (
          !isRecord(option) ||
          typeof option.value !== 'string' ||
          option.value.length > MAX_TEXT
        ) {
          throw badField(`${at}.options[${n}]`)
        }
        const optionTitle = textOrTexts(option.title, `${at}.options[${n}]`, byLanguage)
        if (optionTitle === null) throw badField(`${at}.options[${n}]`)
        return {
          value: option.value,
          title: optionTitle.text,
          ...(optionTitle.texts ? { titles: optionTitle.texts } : {}),
        }
      })
    } else if (options !== undefined) {
      throw badField(`${at}.options`)
    }
    if (raw.required !== undefined) {
      if (typeof raw.required !== 'boolean') throw badField(`${at}.required`)
      if (raw.required) {
        if (type !== 'string' && type !== 'secret' && type !== 'url') {
          throw badField(`${at}.required`)
        }
        setting.required = true
      }
    }
    return setting
  })
}

/**
 * The views a manifest declares. An unknown kind is refused, since the script's data would not be
 * drawn; a field or an icon a later Kettu may add is passed over with a warning.
 */
export function parseViews(value: unknown, where: string, warnings: string[]): PluginViewDecl[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > PLUGIN_VIEW_LIMITS.views) throw badField(where)
  const ids = new Set<string>()
  return value.map((raw: unknown, index): PluginViewDecl => {
    const at = `${where}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    const { id, kind } = raw
    if (typeof id !== 'string' || !PLUGIN_VIEW_ID.test(id) || ids.has(id)) {
      throw badField(`${at}.id`)
    }
    ids.add(id)
    if (!isPluginViewKind(kind)) {
      throw refusal(
        t('plugins.viewKind', {
          id,
          kind: String(kind).slice(0, 40),
          kinds: PLUGIN_VIEW_KINDS.join(', '),
        }),
      )
    }
    for (const key of Object.keys(raw)) {
      if (!VIEW_FIELDS.has(key)) {
        warnings.push(t('plugins.warn.viewField', { view: id, field: key.slice(0, 100) }))
      }
    }
    const title = texts(raw.title, `${at}.title`)
    if (Object.values(title).every((text) => text.trim() === '')) throw badField(`${at}.title`)
    const decl: PluginViewDecl = { id, kind, title }
    const description = texts(raw.description, `${at}.description`)
    if (Object.keys(description).length > 0) decl.description = description
    if (raw.icon !== undefined) {
      if (isPluginViewIcon(raw.icon)) decl.icon = raw.icon
      else warnings.push(t('plugins.warn.viewIcon', { view: id }))
    }
    if (raw.pane !== undefined) {
      if (typeof raw.pane !== 'boolean') throw badField(`${at}.pane`)
      if (raw.pane) decl.pane = true
    }
    // A view of the plugin's page is never one of a session's panes.
    if (raw.page !== undefined) {
      if (typeof raw.page !== 'boolean' || (raw.page && decl.pane)) throw badField(`${at}.page`)
      if (raw.page) decl.page = true
    }
    return decl
  })
}

/** A text by language whose every language is within `max`. */
function shortTexts(value: unknown, field: string, max: number): PluginTexts {
  const out = texts(value, field)
  for (const [language, text] of Object.entries(out)) {
    if (text.length > max) throw badField(`${field}.${language}`)
  }
  return out
}

/**
 * The actions a manifest declares for Search. Each has a title in at least one language, and an
 * icon or a field a later Kettu may add is passed over with a warning.
 */
export function parseActions(
  value: unknown,
  where: string,
  warnings: string[],
): PluginActionDecl[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > PLUGIN_VIEW_LIMITS.searchActions) {
    throw badField(where)
  }
  const ids = new Set<string>()
  return value.map((raw: unknown, index): PluginActionDecl => {
    const at = `${where}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    const { id } = raw
    if (typeof id !== 'string' || !PLUGIN_ACTION_ID.test(id) || ids.has(id)) {
      throw badField(`${at}.id`)
    }
    ids.add(id)
    for (const key of Object.keys(raw)) {
      if (!ACTION_FIELDS.has(key)) {
        warnings.push(t('plugins.warn.actionField', { action: id, field: key.slice(0, 100) }))
      }
    }
    const title = shortTexts(raw.title, `${at}.title`, PLUGIN_VIEW_LIMITS.actionLabel)
    if (Object.values(title).every((text) => text.trim() === '')) throw badField(`${at}.title`)
    const decl: PluginActionDecl = { id, title }
    const description = shortTexts(
      raw.description,
      `${at}.description`,
      PLUGIN_VIEW_LIMITS.actionDescription,
    )
    if (Object.keys(description).length > 0) decl.description = description
    if (raw.icon !== undefined) {
      if (isPluginViewIcon(raw.icon)) decl.icon = raw.icon
      else warnings.push(t('plugins.warn.actionIcon', { action: id }))
    }
    return decl
  })
}

/** The mention sources a manifest declares: an id, a title by language and optionally an icon. */
export function parseMentions(
  value: unknown,
  where: string,
  warnings: string[],
): PluginMentionDecl[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > PLUGIN_REF_LIMITS.mentions) throw badField(where)
  const ids = new Set<string>()
  return value.map((raw: unknown, index): PluginMentionDecl => {
    const at = `${where}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    const { id } = raw
    if (typeof id !== 'string' || !PLUGIN_REF_ID.test(id) || ids.has(id)) {
      throw badField(`${at}.id`)
    }
    ids.add(id)
    for (const key of Object.keys(raw)) {
      if (!MENTION_FIELDS.has(key)) {
        warnings.push(t('plugins.warn.refField', { id, field: key.slice(0, 100) }))
      }
    }
    const title = texts(raw.title, `${at}.title`)
    if (Object.values(title).every((text) => text.trim() === '')) throw badField(`${at}.title`)
    const decl: PluginMentionDecl = { id, title }
    if (raw.icon !== undefined) {
      if (isPluginViewIcon(raw.icon)) decl.icon = raw.icon
      else warnings.push(t('plugins.warn.refIcon', { id }))
    }
    return decl
  })
}

/**
 * The kinds of link a manifest declares. A pattern that is not one is refused, and so is one on a
 * host the plugin has no network permission for, since a plugin only hears of addresses on hosts
 * it may connect to.
 */
export function parseLinks(
  value: unknown,
  where: string,
  permissions: readonly string[],
  warnings: string[],
): PluginLinkDecl[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > PLUGIN_REF_LIMITS.links) throw badField(where)
  const ids = new Set<string>()
  return value.map((raw: unknown, index): PluginLinkDecl => {
    const at = `${where}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    const { id, patterns } = raw
    if (typeof id !== 'string' || !PLUGIN_REF_ID.test(id) || ids.has(id)) {
      throw badField(`${at}.id`)
    }
    ids.add(id)
    for (const key of Object.keys(raw)) {
      if (!LINK_FIELDS.has(key)) {
        warnings.push(t('plugins.warn.refField', { id, field: key.slice(0, 100) }))
      }
    }
    if (
      !Array.isArray(patterns) ||
      patterns.length === 0 ||
      patterns.length > PLUGIN_REF_LIMITS.patterns
    ) {
      throw badField(`${at}.patterns`)
    }
    const list = patterns.map((text: unknown, n) => {
      const pattern = typeof text === 'string' ? parseLinkPattern(text) : null
      if (typeof text !== 'string' || pattern === null) throw badField(`${at}.patterns[${n}]`)
      if (!patternHostAllowed(pattern, permissions)) {
        throw refusal(t('plugins.linkHost', { pattern: text.slice(0, 200), host: pattern.host }))
      }
      return text
    })
    const decl: PluginLinkDecl = { id, patterns: [...new Set(list)] }
    if (raw.icon !== undefined) {
      if (isPluginViewIcon(raw.icon)) decl.icon = raw.icon
      else warnings.push(t('plugins.warn.refIcon', { id }))
    }
    return decl
  })
}

/** The notification channels a manifest declares; a field a later Kettu may add is passed over. */
export function parseChannels(
  value: unknown,
  where: string,
  warnings: string[],
): PluginChannelDecl[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > PLUGIN_CHANNEL_LIMITS.channels) {
    throw badField(where)
  }
  const ids = new Set<string>()
  return value.map((raw: unknown, index): PluginChannelDecl => {
    const at = `${where}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    const { id } = raw
    if (typeof id !== 'string' || !PLUGIN_CHANNEL_ID.test(id) || ids.has(id)) {
      throw badField(`${at}.id`)
    }
    ids.add(id)
    for (const key of Object.keys(raw)) {
      if (!CHANNEL_FIELDS.has(key)) {
        warnings.push(t('plugins.warn.channelField', { channel: id, field: key.slice(0, 100) }))
      }
    }
    const title = shortTexts(raw.title, `${at}.title`, PLUGIN_CHANNEL_LIMITS.title)
    if (Object.values(title).every((text) => text.trim() === '')) throw badField(`${at}.title`)
    const decl: PluginChannelDecl = { id, title }
    const description = shortTexts(
      raw.description,
      `${at}.description`,
      PLUGIN_CHANNEL_LIMITS.description,
    )
    if (Object.keys(description).length > 0) decl.description = description
    return decl
  })
}

/** Validates and parses the pluggable E2EE cloud sync backend (`extensions["sh.kettu"].syncBackend`). */
export function parseSyncBackend(
  value: unknown,
  where: string,
  warnings: string[],
): PluginSyncBackendDecl | null {
  if (value === undefined) return null
  if (!isRecord(value)) throw badField(where)
  const { id } = value
  if (typeof id !== 'string' || !PLUGIN_SYNC_BACKEND_ID.test(id)) {
    throw badField(`${where}.id`)
  }
  for (const key of Object.keys(value)) {
    if (!SYNC_BACKEND_FIELDS.has(key)) {
      warnings.push(t('plugins.warn.syncBackendField', { id, field: key.slice(0, 100) }))
    }
  }
  const title = shortTexts(value.title, `${where}.title`, PLUGIN_SYNC_LIMITS.title)
  if (Object.values(title).every((text) => text.trim() === '')) throw badField(`${where}.title`)
  const decl: PluginSyncBackendDecl = { id, title }
  const description = shortTexts(
    value.description,
    `${where}.description`,
    PLUGIN_SYNC_LIMITS.description,
  )
  if (Object.keys(description).length > 0) decl.description = description
  return decl
}

/** Validates and parses the pluggable memory backend (`extensions["sh.kettu"].memoryBackend`). */
export function parseMemoryBackend(
  value: unknown,
  where: string,
  warnings: string[],
): PluginMemoryBackendDecl | null {
  if (value === undefined) return null
  if (!isRecord(value)) throw badField(where)
  const { id } = value
  if (typeof id !== 'string' || !PLUGIN_MEMORY_BACKEND_ID.test(id)) {
    throw badField(`${where}.id`)
  }
  for (const key of Object.keys(value)) {
    if (!MEMORY_BACKEND_FIELDS.has(key)) {
      warnings.push(t('plugins.warn.memoryBackendField', { id, field: key.slice(0, 100) }))
    }
  }
  const title = shortTexts(value.title, `${where}.title`, PLUGIN_MEMORY_LIMITS.title)
  if (Object.values(title).every((text) => text.trim() === '')) throw badField(`${where}.title`)
  const description = shortTexts(
    value.description,
    `${where}.description`,
    PLUGIN_MEMORY_LIMITS.manifestDescription,
  )
  if (!Array.isArray(value.layers) || value.layers.length === 0 || value.layers.length > 3) {
    throw badField(`${where}.layers`)
  }
  const layers: MemoryLayer[] = []
  const seenLayers = new Set<MemoryLayer>()
  for (const item of value.layers as unknown[]) {
    if (!isMemoryLayer(item) || seenLayers.has(item)) {
      throw badField(`${where}.layers`)
    }
    seenLayers.add(item)
    layers.push(item)
  }
  if (!isRecord(value.capabilities)) throw badField(`${where}.capabilities`)
  for (const key of Object.keys(value.capabilities)) {
    if (!MEMORY_CAPABILITY_FIELDS.has(key)) {
      warnings.push(
        t('plugins.warn.memoryBackendField', {
          id,
          field: `capabilities.${key.slice(0, 80)}`,
        }),
      )
    }
  }
  const capabilities = {} as PluginMemoryCapabilities
  for (const key of MEMORY_CAPABILITY_KEYS) {
    const flag = value.capabilities[key]
    if (typeof flag !== 'boolean') {
      throw badField(`${where}.capabilities.${key}`)
    }
    capabilities[key] = flag
  }
  const decl: PluginMemoryBackendDecl = { id, title, layers, capabilities }
  if (Object.keys(description).length > 0) decl.description = description
  return decl
}

/** Validates and parses the pluggable external quota source (`extensions["sh.kettu"].quotaSource`). */
export function parseQuotaSource(
  value: unknown,
  where: string,
  warnings: string[],
): PluginQuotaSourceDecl | null {
  if (value === undefined) return null
  if (!isRecord(value)) throw badField(where)
  const { id } = value
  if (typeof id !== 'string' || !PLUGIN_QUOTA_SOURCE_ID.test(id)) {
    throw badField(`${where}.id`)
  }
  for (const key of Object.keys(value)) {
    if (!QUOTA_SOURCE_FIELDS.has(key)) {
      warnings.push(t('plugins.warn.quotaSourceField', { id, field: key.slice(0, 100) }))
    }
  }
  const title = shortTexts(value.title, `${where}.title`, EXTERNAL_QUOTA_LIMITS.manifestTitle)
  if (Object.values(title).every((text) => text.trim() === '')) throw badField(`${where}.title`)
  const description = shortTexts(
    value.description,
    `${where}.description`,
    EXTERNAL_QUOTA_LIMITS.manifestDescription,
  )
  let minRefreshSeconds: number | undefined
  if (value.minRefreshSeconds !== undefined) {
    if (
      typeof value.minRefreshSeconds !== 'number' ||
      !Number.isFinite(value.minRefreshSeconds) ||
      value.minRefreshSeconds <= 0
    ) {
      throw badField(`${where}.minRefreshSeconds`)
    }
    minRefreshSeconds = Math.min(
      EXTERNAL_QUOTA_LIMITS.maxRefreshSeconds,
      Math.max(EXTERNAL_QUOTA_LIMITS.minRefreshSeconds, Math.round(value.minRefreshSeconds)),
    )
  }
  const decl: PluginQuotaSourceDecl = { id, title }
  if (Object.keys(description).length > 0) decl.description = description
  if (minRefreshSeconds !== undefined) decl.minRefreshSeconds = minRefreshSeconds
  return decl
}

/** Bidirectional Bot channels declared by a plugin manifest (`extensions["sh.kettu"].botChannels`). */
export function parseBotChannels(
  value: unknown,
  where: string,
  warnings: string[],
): PluginBotChannelDecl[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > PLUGIN_BOT_CHANNEL_LIMITS.channels) {
    throw badField(where)
  }
  const ids = new Set<string>()
  return value.map((raw: unknown, index): PluginBotChannelDecl => {
    const at = `${where}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    const { id } = raw
    if (typeof id !== 'string' || !PLUGIN_BOT_CHANNEL_ID.test(id) || ids.has(id)) {
      throw badField(`${at}.id`)
    }
    ids.add(id)
    for (const key of Object.keys(raw)) {
      if (!BOT_CHANNEL_FIELDS.has(key)) {
        warnings.push(t('plugins.warn.channelField', { channel: id, field: key.slice(0, 100) }))
      }
    }
    const title = shortTexts(raw.title, `${at}.title`, PLUGIN_BOT_CHANNEL_LIMITS.title)
    if (Object.values(title).every((text) => text.trim() === '')) throw badField(`${at}.title`)
    const decl: PluginBotChannelDecl = { id, title }
    const description = shortTexts(
      raw.description,
      `${at}.description`,
      PLUGIN_BOT_CHANNEL_LIMITS.description,
    )
    if (Object.keys(description).length > 0) decl.description = description
    if (raw.shortLabel !== undefined) {
      if (
        typeof raw.shortLabel !== 'string' ||
        raw.shortLabel.trim() === '' ||
        raw.shortLabel.length > PLUGIN_BOT_CHANNEL_LIMITS.shortLabel
      ) {
        throw badField(`${at}.shortLabel`)
      }
      decl.shortLabel = raw.shortLabel.trim()
    }
    if (raw.howToAsk !== undefined) {
      if (
        typeof raw.howToAsk !== 'string' ||
        raw.howToAsk.trim() === '' ||
        raw.howToAsk.length > PLUGIN_BOT_CHANNEL_LIMITS.howToAsk
      ) {
        throw badField(`${at}.howToAsk`)
      }
      decl.howToAsk = raw.howToAsk.trim()
    }
    if (raw.capabilities !== undefined) {
      if (!isRecord(raw.capabilities)) throw badField(`${at}.capabilities`)
      const caps: PluginBotChannelCapabilities = {}
      for (const flag of [
        'direct',
        'group',
        'pairing',
        'scopes',
        'sharedApp',
        'proactiveSend',
        'outboundFiles',
      ] as const) {
        if (raw.capabilities[flag] !== undefined) {
          if (typeof raw.capabilities[flag] !== 'boolean') {
            throw badField(`${at}.capabilities.${flag}`)
          }
          caps[flag] = raw.capabilities[flag] as boolean
        }
      }
      if (raw.capabilities.replyModes !== undefined) {
        const modes = raw.capabilities.replyModes
        if (!Array.isArray(modes) || !modes.every(isBotChannelReplyMode)) {
          throw badField(`${at}.capabilities.replyModes`)
        }
        caps.replyModes = [...new Set(modes as BotChannelReplyMode[])]
      }
      decl.capabilities = caps
    }
    if (raw.connection !== undefined) {
      decl.connection = parseBotChannelConnection(raw.connection, `${at}.connection`, id, warnings)
    }
    if (raw.roles !== undefined) {
      const roles = parseBotChannelRoles(raw.roles)
      if (!roles.ok) throw badField(`${at}.roles${roles.field}`)
      if (roles.roles.length > 0) decl.roles = roles.roles
    }
    if (raw.replyReview !== undefined) {
      if (typeof raw.replyReview !== 'boolean') throw badField(`${at}.replyReview`)
      decl.replyReview = raw.replyReview
    }
    return decl
  })
}

/** What each Bot's own bot or app needs: its credential fields and whose ids its owners are. */
function parseBotChannelConnection(
  raw: unknown,
  at: string,
  channel: string,
  warnings: string[],
): PluginBotChannelConnectionDecl {
  if (!isRecord(raw)) throw badField(at)
  for (const key of Object.keys(raw)) {
    if (!BOT_CONNECTION_FIELDS.has(key)) {
      warnings.push(t('plugins.warn.channelField', { channel, field: key.slice(0, 100) }))
    }
  }
  if (
    !Array.isArray(raw.fields) ||
    raw.fields.length > PLUGIN_BOT_CHANNEL_LIMITS.connectionFields
  ) {
    throw badField(`${at}.fields`)
  }
  // Connection fields may be written by language, as its noun and help are.
  const fields = settings(raw.fields, `${at}.fields`, warnings, true)
  if (fields.length === 0) throw badField(`${at}.fields`)
  fields.forEach((field, index) => {
    if (!(PLUGIN_BOT_CONNECTION_FIELD_TYPES as readonly string[]).includes(field.type)) {
      throw badField(`${at}.fields[${index}].type`)
    }
  })
  if (raw.ownerIdentity !== 'platform' && raw.ownerIdentity !== 'connection') {
    throw badField(`${at}.ownerIdentity`)
  }
  const decl: PluginBotChannelConnectionDecl = { fields, ownerIdentity: raw.ownerIdentity }
  const noun = shortTexts(raw.noun, `${at}.noun`, PLUGIN_BOT_CHANNEL_LIMITS.noun)
  if (Object.keys(noun).length > 0) decl.noun = noun
  const help = shortTexts(raw.help, `${at}.help`, PLUGIN_BOT_CHANNEL_LIMITS.help)
  if (Object.keys(help).length > 0) decl.help = help
  return decl
}

const TOOL_ARGUMENT_TYPES = ['string', 'number', 'integer', 'boolean'] as const

function toolArgument(raw: unknown, at: string): PluginToolArgument {
  if (!isRecord(raw)) throw badField(at)
  const type = (TOOL_ARGUMENT_TYPES as readonly unknown[]).includes(raw.type)
    ? (raw.type as PluginToolArgument['type'])
    : null
  if (type === null) throw badField(`${at}.type`)
  for (const key of Object.keys(raw)) {
    if (!['type', 'description', 'enum', 'minimum', 'maximum'].includes(key)) {
      throw badField(`${at}.${key.slice(0, 100)}`)
    }
  }
  const argument: PluginToolArgument = { type }
  const description = optionalText(raw, 'description', `${at}.description`)
  if (description !== null) argument.description = description
  if (raw.enum !== undefined) {
    const values = raw.enum
    if (
      type !== 'string' ||
      !Array.isArray(values) ||
      values.length === 0 ||
      values.length > PLUGIN_TOOL_LIMITS.enumValues ||
      !values.every(
        (value) => typeof value === 'string' && value.length <= PLUGIN_TOOL_LIMITS.enumChars,
      )
    ) {
      throw badField(`${at}.enum`)
    }
    argument.enum = values as string[]
  }
  for (const bound of ['minimum', 'maximum'] as const) {
    const value = raw[bound]
    if (value === undefined) continue
    if (
      type === 'string' ||
      type === 'boolean' ||
      typeof value !== 'number' ||
      !Number.isFinite(value)
    ) {
      throw badField(`${at}.${bound}`)
    }
    argument[bound] = value
  }
  return argument
}

/** The tools a plugin gives agents: a name, a description and the arguments each takes. */
function tools(value: unknown, field: string): PluginTool[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw badField(field)
  const names = new Set<string>()
  return value.map((raw: unknown, index): PluginTool => {
    const at = `${field}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    const { name, inputSchema } = raw
    if (typeof name !== 'string' || !PLUGIN_TOOL_NAME.test(name) || names.has(name)) {
      throw badField(`${at}.name`)
    }
    names.add(name)
    const description = optionalText(raw, 'description', `${at}.description`)
    if (
      description === null ||
      description.trim() === '' ||
      description.length > PLUGIN_TOOL_LIMITS.description
    ) {
      throw badField(`${at}.description`)
    }
    const properties: Record<string, PluginToolArgument> = {}
    let required: string[] = []
    if (inputSchema !== undefined) {
      if (!isRecord(inputSchema) || inputSchema.type !== 'object') {
        throw badField(`${at}.inputSchema`)
      }
      for (const key of Object.keys(inputSchema)) {
        if (!['type', 'properties', 'required', 'additionalProperties'].includes(key)) {
          throw badField(`${at}.inputSchema.${key.slice(0, 100)}`)
        }
      }
      if (
        inputSchema.additionalProperties !== undefined &&
        inputSchema.additionalProperties !== false
      ) {
        throw badField(`${at}.inputSchema.additionalProperties`)
      }
      const declared = inputSchema.properties ?? {}
      if (!isRecord(declared)) {
        throw badField(`${at}.inputSchema.properties`)
      }
      for (const [key, argument] of Object.entries(declared)) {
        if (!PLUGIN_SETTING_KEY.test(key))
          throw badField(`${at}.inputSchema.properties.${key.slice(0, 100)}`)
        properties[key] = toolArgument(argument, `${at}.inputSchema.properties.${key}`)
      }
      if (inputSchema.required !== undefined) {
        const list = inputSchema.required
        if (
          !Array.isArray(list) ||
          !list.every((key) => typeof key === 'string' && Object.hasOwn(properties, key))
        ) {
          throw badField(`${at}.inputSchema.required`)
        }
        required = [...new Set(list as string[])]
      }
    }
    return {
      name,
      description,
      inputSchema: {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: false,
      },
    }
  })
}

function kettuEntry(raw: Record<string, unknown>, appVersion: string, warnings: string[]) {
  const where = `extensions["${PLUGIN_NAMESPACE}"]`
  const { format } = raw
  if (typeof format !== 'number' || !Number.isInteger(format) || format < 1) {
    throw badField(`${where}.format`)
  }
  if (format !== PLUGIN_FORMAT) {
    throw refusal(t('plugins.format', { version: format, reads: PLUGIN_FORMAT }))
  }
  // A version of the format only ever adds fields, so one this app does not know is passed over.
  for (const key of Object.keys(raw)) {
    if (!KETTU_FIELDS.has(key)) warnings.push(t('plugins.warn.kettuField', { field: key }))
  }
  const range = optionalText(raw, 'kettu', `${where}.kettu`)
  if (range !== null) {
    if (validRange(range) === null) throw badField(`${where}.kettu`)
    if (!satisfies(appVersion, range, { includePrerelease: true })) {
      throw refusal(t('plugins.kettuVersion', { range, version: appVersion }))
    }
  }
  const category = parseCategory(raw, 'category', `${where}.category`)
  const tags = parseTags(raw.tags, `${where}.tags`)
  const locales = parseLocales(raw.locales, `${where}.locales`)
  const native = parseNative(raw.native, `${where}.native`)
  let script: string | null = null
  if (raw.script !== undefined) {
    script = packagePath(raw.script)
    if (script === null) throw badField(`${where}.script`)
  }
  let api: number | null = null
  if (raw.api !== undefined) {
    if (typeof raw.api !== 'number' || !Number.isInteger(raw.api)) throw badField(`${where}.api`)
    api = raw.api
  }
  if (script !== null) {
    if (api === null) throw badField(`${where}.api`)
    if (!PLUGIN_API_VERSIONS.includes(api)) throw refusal(t('plugins.api', { version: api }))
  }
  const permissions: string[] = []
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions) || raw.permissions.length > MAX_LIST) {
      throw badField(`${where}.permissions`)
    }
    for (const permission of raw.permissions as unknown[]) {
      if (typeof permission !== 'string') throw badField(`${where}.permissions`)
      if (!isPluginPermission(permission)) {
        throw refusal(t('plugins.permission', { permission: permission.slice(0, 200) }))
      }
      if (!permissions.includes(permission)) permissions.push(permission)
    }
  }
  const events: string[] = []
  if (raw.events !== undefined) {
    if (!Array.isArray(raw.events) || raw.events.length > MAX_LIST) {
      throw badField(`${where}.events`)
    }
    for (const event of raw.events as unknown[]) {
      if (typeof event !== 'string') throw badField(`${where}.events`)
      // A later Kettu may know more events; this one passes over them.
      if (!isPluginHookEvent(event)) {
        warnings.push(t('plugins.warn.event', { event: event.slice(0, 100) }))
      } else if (!permissions.includes(PLUGIN_HOOK_EVENTS[event])) {
        warnings.push(
          t('plugins.warn.eventPermission', { event, permission: PLUGIN_HOOK_EVENTS[event] }),
        )
      } else if (!events.includes(event)) {
        events.push(event)
      }
    }
  }
  const views = parseViews(raw.views, `${where}.views`, warnings)
  if (views.length > 0 && script === null) {
    throw refusal(t('plugins.viewsNeedScript', { view: views[0]!.id }))
  }
  let toolList = tools(raw.tools, `${where}.tools`)
  if (toolList.length > 0 && !permissions.includes('tools')) {
    warnings.push(t('plugins.warn.toolsPermission'))
    toolList = []
  }
  if (toolList.length > 0 && script === null) throw badField(`${where}.script`)
  const actions = parseActions(raw.actions, `${where}.actions`, warnings)
  let mentionList = parseMentions(raw.mentions, `${where}.mentions`, warnings)
  if (mentionList.length > 0 && !permissions.includes('prompt.attach')) {
    warnings.push(t('plugins.warn.mentionsPermission'))
    mentionList = []
  }
  const linkList = parseLinks(raw.links, `${where}.links`, permissions, warnings)
  if (actions.length > 0 && script === null) {
    throw refusal(t('plugins.actionsNeedScript', { action: actions[0]!.id }))
  }
  if ((mentionList.length > 0 || linkList.length > 0) && script === null) {
    throw badField(`${where}.script`)
  }
  const channels = parseChannels(raw.channels, `${where}.channels`, warnings)
  if (channels.length > 0 && script === null) {
    throw refusal(t('plugins.channelsNeedScript', { channel: channels[0]!.id }))
  }
  let botChannels = parseBotChannels(raw.botChannels, `${where}.botChannels`, warnings)
  if (botChannels.length > 0 && !permissions.includes('bots.bridge')) {
    warnings.push(
      `botChannels ignored because plugin does not declare the "bots.bridge" permission`,
    )
    botChannels = []
  }
  if (botChannels.length > 0 && script === null) {
    throw refusal(t('plugins.channelsNeedScript', { channel: botChannels[0]!.id }))
  }
  const syncBackend = parseSyncBackend(raw.syncBackend, `${where}.syncBackend`, warnings)
  if (syncBackend !== null && script === null) {
    throw refusal(t('plugins.syncBackendNeedsScript', { id: syncBackend.id }))
  }
  const memoryBackend = parseMemoryBackend(raw.memoryBackend, `${where}.memoryBackend`, warnings)
  if (memoryBackend !== null && script === null) {
    throw refusal(t('plugins.memoryBackendNeedsScript', { id: memoryBackend.id }))
  }
  const quotaSource = parseQuotaSource(raw.quotaSource, `${where}.quotaSource`, warnings)
  if (quotaSource !== null && script === null) {
    throw refusal(t('plugins.quotaSourceNeedsScript', { id: quotaSource.id }))
  }
  const entry: KettuEntry = {
    kettu: range,
    category,
    tags,
    locales,
    native,
    titles: texts(raw.title, `${where}.title`),
    descriptions: texts(raw.description, `${where}.description`),
    settings: settings(raw.settings, `${where}.settings`, warnings, true),
    tools: toolList,
    views,
    actions,
    mentions: mentionList,
    links: linkList,
    script,
    api,
    permissions,
    events,
    channels,
    botChannels,
    syncBackend,
    memoryBackend,
    quotaSource,
  }
  return entry
}

/**
 * Reads a `plugin.json`. Throws with the reason when the manifest, or Kettu's entry in it, is
 * not one this app installs; `appVersion` is checked against the Kettu versions the entry names.
 */
export function parseManifest(text: string, appVersion: string): PluginManifest {
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw refusal(t('plugins.notJson'))
  }
  if (!isRecord(raw)) throw refusal(t('plugins.notJson'))
  const warnings: string[] = []
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL.has(key)) {
      warnings.push(t('plugins.warn.unknownField', { field: key.slice(0, 100) }))
    }
  }
  const schema = raw.$schema
  if (typeof schema !== 'string') throw badField('$schema')
  const spec = SCHEMAS[schema]
  if (spec === undefined) throw refusal(t('plugins.schema', { schema: schema.slice(0, 200) }))
  const { name } = raw
  if (typeof name !== 'string' || !PLUGIN_NAME.test(name)) throw badField('name')
  // `displayName` came with 1.1.0; in a 1.0.0 manifest it is an unknown field.
  let displayName: string | null = null
  if (spec === '1.0.0') {
    if (raw.displayName !== undefined) {
      warnings.push(t('plugins.warn.unknownField', { field: 'displayName' }))
    }
  } else {
    displayName = optionalText(raw, 'displayName')
  }
  let author: string | null = null
  if (raw.author !== undefined) {
    if (!isRecord(raw.author)) throw badField('author')
    for (const [key, value] of Object.entries(raw.author)) {
      if (!['name', 'email', 'url'].includes(key) || typeof value !== 'string') {
        throw badField(`author.${key.slice(0, 100)}`)
      }
    }
    author = optionalText(raw.author, 'name', 'author.name')
  }
  if (raw.keywords !== undefined) {
    const { keywords } = raw
    if (!Array.isArray(keywords) || !keywords.every((word) => typeof word === 'string')) {
      throw badField('keywords')
    }
  }
  const category = parseCategory(raw, 'category', 'category')
  const locales = parseLocales(raw.locales, 'locales')
  const i18n = parseLocales(raw.i18n, 'i18n')
  let kettu: KettuEntry | null = null
  if (raw.extensions !== undefined) {
    if (!isRecord(raw.extensions)) {
      warnings.push(t('plugins.warn.extensions'))
    } else {
      const own = raw.extensions[PLUGIN_NAMESPACE]
      if (own !== undefined) {
        if (!isRecord(own)) throw badField(`extensions["${PLUGIN_NAMESPACE}"]`)
        kettu = kettuEntry(own, appVersion, warnings)
      }
    }
  }
  return {
    spec,
    name,
    displayName: displayName?.trim() || null,
    version: optionalText(raw, 'version'),
    description: optionalText(raw, 'description') ?? '',
    author,
    homepage: optionalText(raw, 'homepage'),
    repository: optionalText(raw, 'repository'),
    license: optionalText(raw, 'license'),
    category,
    locales,
    i18n,
    kettu,
    warnings,
  }
}
