// Installing from the Kettu Marketplace: what the host lists of it, a listing's page, and where an
// installed item stands with its listing. Skills and MCP servers from it are kept like any other,
// with ids of `kettu:` and the listing's id; workflows go into the workflow library, which records the
// listing and version.

import type { AvatarPackState, MarketAvatarPackSummary } from './avatar-packs'
import type { MarketBotTemplateSummary } from './bot-templates'
import type { MarketCardSummary } from './market-cards'
import type { MarketRoleSummary } from './role-templates'
import { listingField, localeField, pickLocalized, textInLanguage } from './listing-locale'
import type { CatalogServer } from './marketplace'
import type { MarketAuthor, MarketPublisherCard, MarketTipSum } from './market-people'
import type { ListedNative } from './plugin-native'
import type { Workflow } from './workflow'
import {
  LISTING_ID,
  type ListingVisibility,
  type MarketListing,
  type MarketIcon,
  type MarketLocaleText,
  type MarketRuntimeTier,
  type MarketThemeSummary,
  type PublishAdds,
  type PublishHarness,
  type PublishKind,
} from './market-publish'

const KETTU_PREFIX = 'kettu:'

/** The id a skill or MCP server from the listing is kept by. */
export function kettuId(listingId: string): string {
  return `${KETTU_PREFIX}${listingId}`
}

/** The listing a kept skill's or server's id names; null for any other source. */
export function listingIdOf(id: string): string | null {
  if (!id.startsWith(KETTU_PREFIX)) return null
  const rest = id.slice(KETTU_PREFIX.length)
  return LISTING_ID.test(rest) ? rest : null
}

const ASCII_WORD_RE = /[A-Za-z]+/g
const HAN_CHAR_RE = /\p{Script=Han}/gu
const KANA_CHAR_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu
const HANGUL_CHAR_RE = /\p{Script=Hangul}/gu

/** 社区本地化字段命中的来源层级。 */
export type CommunityLocaleMatch = 'exact' | 'prefix' | 'en' | 'raw'

/** 解析后的社区本地化文本及其回退来源信息。 */
export interface ResolvedCommunityText {
  text: string
  source: CommunityLocaleMatch
  /** 在非英文界面下因缺少译文而回退展示英文原文时为 true。 */
  englishFallback: boolean
}

function normalizeLocale(locale: string): {
  normalized: string
  short: string
  isEnglish: boolean
} {
  const normalized = locale.trim().replace(/_/g, '-')
  const short = normalized.split('-')[0] ?? normalized
  return {
    normalized,
    short,
    isEnglish: short.toLowerCase() === 'en',
  }
}

/** 判断原始文本是否已主要采用目标非英文文字体系（避免把中文作者直接写的中文简介误标为 EN）。 */
function matchesTargetScript(text: string, shortLocale: string): boolean {
  const lang = shortLocale.toLowerCase()
  const latinWords = text.match(ASCII_WORD_RE)?.length ?? 0
  if (lang === 'zh') {
    const hanChars = text.match(HAN_CHAR_RE)?.length ?? 0
    return hanChars > 0 && hanChars >= latinWords
  }
  if (lang === 'ja') {
    const kanaChars = text.match(KANA_CHAR_RE)?.length ?? 0
    return kanaChars > 0 && kanaChars >= latinWords
  }
  if (lang === 'ko') {
    const hangulChars = text.match(HANGUL_CHAR_RE)?.length ?? 0
    return hangulChars > 0 && hangulChars >= latinWords
  }
  return false
}

const MATCH_SOURCE = { exact: 'exact', region: 'prefix', english: 'en' } as const

/**
 * Resolves one localized field of a community listing in the shared listing fallback order
 * (exact language, another region of it, English), skipping blank values; the caller falls back
 * to the listing's own text.
 */
function pickCommunityLocaleField(
  locales: Record<string, MarketLocaleText> | undefined,
  locale: string,
  field: 'title' | 'description' | 'about',
): { text: string; source: Exclude<CommunityLocaleMatch, 'raw'> } | null {
  const texts: Record<string, string> = {}
  for (const [language, entry] of Object.entries(locales ?? {})) {
    // The service names a language's name `name`, and older ones `title` only.
    const value = field === 'title' ? (entry?.name ?? entry?.title) : entry?.[field]
    if (typeof value === 'string') texts[language] = value
  }
  const picked = pickLocalized(texts, locale)
  if (!picked || picked.match === 'original') return null
  return { text: picked.value.trim(), source: MATCH_SOURCE[picked.match] }
}

/**
 * A community listing's name in `locale`, in the listing fallback order (that language, another
 * region of it, English, the original); the original answers its own language first.
 */
export function communityName(
  item: Pick<CommunityItem, 'name' | 'locales'> & { language?: string | null },
  locale: string,
): string {
  return listingField(item, 'name', locale)?.value ?? item.name
}

/** A community listing's one line in `locale`, in the same order as its name; null without one. */
export function communityDescription(
  item: Pick<CommunityItem, 'description' | 'locales'> & { language?: string | null },
  locale: string,
): string | null {
  return listingField(item, 'description', locale)?.value || null
}

/**
 * 解析社区条目在指定语言下的长简介（精确 locale -> 语言前缀 -> 默认英文 -> 原始 about），
 * 并标明在非英文界面下是否因缺少对应译文而回退展示了英文原文。
 */
export function resolveCommunityAbout(
  item: Pick<MarketListing, 'about' | 'locales'>,
  locale: string,
): ResolvedCommunityText | null {
  const { normalized, short, isEnglish } = normalizeLocale(locale)
  const picked = pickCommunityLocaleField(item.locales, locale, 'about')
  if (picked) {
    return {
      text: picked.text,
      source: picked.source,
      englishFallback: !isEnglish && Boolean(normalized) && picked.source === 'en',
    }
  }
  const raw = item.about?.trim()
  if (!raw) return null
  const hasLatinWords = (raw.match(ASCII_WORD_RE)?.length ?? 0) > 0
  return {
    text: raw,
    source: 'raw',
    englishFallback:
      !isEnglish && Boolean(normalized) && hasLatinWords && !matchesTargetScript(raw, short),
  }
}

/** 返回社区条目在指定语言下的长简介文本（精确 locale -> 语言前缀 -> 默认英文 -> 原始 about；无则返回 null）。 */
export function communityAbout(
  item: Pick<MarketListing, 'about' | 'locales'>,
  locale: string,
): string | null {
  return resolveCommunityAbout(item, locale)?.text ?? null
}

/** Whether any language has text of its own; example requests alone do not count. */
export function hasCommunityLocaleText(
  locales: Record<string, MarketLocaleText> | undefined,
): boolean {
  return Object.values(locales ?? {}).some(
    (entry) => entry.name || entry.title || entry.description || entry.about || entry.readme,
  )
}

/**
 * Adds the text an item's own files give by language to its listing's. The author's words come
 * first: the listing's own text the author wrote stays, the files' text replaces a machine
 * translation of the same language or one of unknown origin, and fills a language without any.
 */
export function mergeCommunityLocales<T extends { locales?: Record<string, MarketLocaleText> }>(
  item: T,
  extra: Record<string, MarketLocaleText> | undefined,
): T {
  if (!extra || Object.keys(extra).length === 0) return item
  const merged: Record<string, MarketLocaleText> = { ...(item.locales ?? {}) }
  const names = localeField(extra, 'name')
  const lines = localeField(extra, 'description')
  let changed = false
  const put = (key: string, name?: string, description?: string, about?: string) => {
    const existing = merged[key]
    const authored = existing?.origin === 'author'
    const heldName = (existing?.name ?? existing?.title)?.trim()
    const next: MarketLocaleText = { ...existing }
    if (name && name !== heldName && !(authored && heldName)) {
      delete next.name
      next.title = name
    }
    if (description && !(authored && existing?.description?.trim())) next.description = description
    if (about && !existing?.about?.trim()) next.about = about
    if (
      next.title === existing?.title &&
      next.description === existing?.description &&
      next.about === existing?.about
    ) {
      return
    }
    // The mark speaks for a whole entry, so it goes once none of the translation is left.
    if (name && description && !next.about && !next.readme) {
      delete next.origin
      delete next.reviewed
    }
    merged[key] = next
    changed = true
  }
  for (const [lang, incoming] of Object.entries(extra)) {
    const key =
      Object.keys(merged).find((candidate) => candidate.toLowerCase() === lang.toLowerCase()) ??
      lang
    put(key, names[lang], lines[lang], incoming.about?.trim())
  }
  // Files that say `zh` also speak for a translation the service filed under `zh-CN`.
  for (const [key, entry] of Object.entries(item.locales ?? {})) {
    if (entry.origin !== 'machine') continue
    put(key, textInLanguage(names, key), textInLanguage(lines, key))
  }
  return changed ? { ...item, locales: merged } : item
}

/** Whether some of a listing's text is not known to be the author's, so its files may say better. */
export function lacksAuthorText(locales: Record<string, MarketLocaleText> | undefined): boolean {
  const written = Object.values(locales ?? {}).filter((entry) => hasCommunityLocaleText({ entry }))
  return written.length === 0 || written.some((entry) => entry.origin !== 'author')
}

/** An item's name and one line as shown. */
export interface ItemText {
  name: string
  description: string | null
}

/** The name and one line an installed item's own files give, with their translations. */
export interface ItemFilesText {
  name: string
  description?: string | null
  locales?: Record<string, MarketLocaleText>
}

/**
 * An item's name and one line in `locale`, wherever it is shown: the author's own text in that
 * language, then the listing's machine translation, then English, then the original. Without a
 * known listing the item's own files answer alone.
 */
export function itemText(
  listing: Pick<CommunityItem, 'name' | 'description' | 'locales' | 'language'> | null,
  files: ItemFilesText | null,
  locale: string,
): ItemText {
  const own = files
    ? { name: files.name, description: files.description ?? '', locales: files.locales }
    : null
  const shown = listing ? mergeCommunityLocales(listing, files?.locales) : own
  if (!shown) return { name: '', description: null }
  return {
    name: communityName(shown, locale),
    description: communityDescription(shown, locale) ?? (own?.description.trim() || null),
  }
}

/** 将工作流 locales 映射转为 MarketLocaleText 映射。 */
export function workflowLocalesToMarket(
  locales: Record<string, { name?: string; description?: string }> | null | undefined,
): Record<string, MarketLocaleText> | undefined {
  if (!locales) return undefined
  const out: Record<string, MarketLocaleText> = {}
  for (const [lang, text] of Object.entries(locales)) {
    const title = text.name?.trim() || undefined
    const description = text.description?.trim() || undefined
    if (title !== undefined || description !== undefined) {
      out[lang] = {
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** 将已安装插件包自带的多语言 titles / descriptions 转为 MarketLocaleText 映射。 */
export function pluginContentsLocales(
  contents:
    { titles?: Record<string, string>; descriptions?: Record<string, string> } | null | undefined,
): Record<string, MarketLocaleText> | undefined {
  if (!contents) return undefined
  const out: Record<string, MarketLocaleText> = {}
  for (const [lang, value] of Object.entries(contents.titles ?? {})) {
    const trimmed = value.trim()
    if (trimmed) out[lang] = { ...(out[lang] ?? {}), title: trimmed }
  }
  for (const [lang, value] of Object.entries(contents.descriptions ?? {})) {
    const trimmed = value.trim()
    if (!trimmed) continue
    const existingKey = Object.keys(out).find((k) => k.toLowerCase() === lang.toLowerCase())
    const key = existingKey ?? lang
    out[key] = { ...(out[key] ?? {}), description: trimmed }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** One row of the directory's Community or Yours section. */
export interface CommunityItem {
  id: string
  handle: string
  slug: string
  name: string
  kind: PublishKind
  harness?: PublishHarness
  description: string
  /** 分类标识（云端可选返回）。 */
  category?: string | null
  /** 附加标签（云端可选返回）。 */
  tags?: string[]
  /** 多语言标题与简介映射（云端可选返回）。 */
  locales?: Record<string, MarketLocaleText>
  /** The BCP 47 tag of the language `name` and `description` are written in, when known. */
  language?: string | null
  /** 运行时分层等级（云端可选返回）。 */
  runtimeTier?: MarketRuntimeTier
  visibility: ListingVisibility
  /** Published by Kettu's own publisher. */
  official: boolean
  version: string | null
  /** Null for an Only me listing, whose installs are not counted for anyone to see. */
  installs: number | null
  /** Who published it, with their name and picture; absent from an older service. */
  publisher?: MarketPublisherCard
  /** The points it was given; absent from an older service. */
  tips?: MarketTipSum
  updatedAt: string
  /** A workflow's step names in order and those that wait for the user, as its publisher's check listed them. */
  steps?: string[]
  waits?: string[]
  /** What a plugin's version holds, as its publisher's check listed it; only for a plugin. */
  adds?: PublishAdds[]
  /** The programs of its own a plugin brings, with the build each came from. */
  native?: ListedNative
  /** A plugin's icon as a data URL, the host's checked copy of the one its version stores. */
  icon?: string | null
  /** Where a plugin's icon is, for `market.screenshot`; absent from older hosts. */
  iconImage?: MarketIcon | null
  /** Summary for theme listings so cards draw without downloading the package. */
  theme?: MarketThemeSummary
  /** A theme's preview image as a data URL, checked by the host. */
  themeImage?: string | null
  /** Summary for Bot avatar pack listings. */
  avatarPack?: MarketAvatarPackSummary
  /** Checked preview data URLs for `avatarPack.sample` avatars, keyed by avatar id then state. */
  avatarPackPreviews?: Record<string, Partial<Record<AvatarPackState, string>>>
  /** When an agent uses a card, and what its columns hold. */
  card?: MarketCardSummary
  /** Summary for Bot template listings. */
  botTemplate?: MarketBotTemplateSummary
  /** Checked preview data URL for a Bot template's bundled static avatar, if any. */
  botTemplateAvatar?: string | null
  /** Summary for Role template listings. */
  role?: MarketRoleSummary
}

/** The most listings `market.communityTexts` reads at once: a page of the directory. */
export const COMMUNITY_TEXTS_MAX = 50

export interface CommunityDirectory {
  /** False while the host is not signed in to a Kettu account with Kettu's services on. */
  signedIn: boolean
  /** Public listings, most installed first. */
  items: CommunityItem[]
  /** The cursor of the next page; null on the last. */
  next: string | null
  /** Total public listings matching the active query; null or absent on older hosts/services. */
  total?: number | null
  /** The account's own Only me listings, which only its own hosts see. */
  yours: CommunityItem[]
  /** Publishers whose name or handle starts with the words searched for, at most three. */
  authors?: MarketAuthor[]
  /** Why the directory, or the account's own listings, could not be read. */
  error: string | null
}

/** A listing's page: what the service says of it, or that it is gone. */
export type CommunityListing =
  | {
      state: 'listed'
      listing: MarketListing
      /** An MCP server's spec, as it would be installed; null when Kettu cannot run it. */
      server: CatalogServer | null
      /** An MCP server's bundle, installed in two steps; null when it has none. */
      bundle: BundleRef | null
      /** A plugin's icon as a data URL, as `CommunityItem.icon`; absent from older hosts. */
      icon?: string | null
      /** A theme's preview image as a data URL, checked by the host. */
      themeImage?: string | null
      /** Checked preview data URLs for `avatarPack.sample` avatars, keyed by avatar id then state. */
      avatarPackPreviews?: Record<string, Partial<Record<AvatarPackState, string>>>
      /** Checked preview data URL for a Bot template's bundled static avatar, if any. */
      botTemplateAvatar?: string | null
      /** The listing's screenshots as data URLs, checked by the host, in order. */
      screenshots?: string[]
    }
  | { state: 'taken-down' }
  // Deleted, never there, or another account's Only me listing.
  | { state: 'gone' }

/** The Kettu a listing needs when the one here is too old for it, and the one here. */
export interface CommunityNeeds {
  /** Null when the one here will do. */
  kettu: string | null
  current: string
}

/**
 * A workflow listing's flow as its current version's `workflow.yaml` reads, for its page before it
 * is added; null with why when the file is missing or the workflow format refuses it.
 */
export type CommunityWorkflow =
  | { version: string; workflow: Workflow; problem: null }
  | { version: string; workflow: null; problem: string }

/** Where an installed item stands with its listing. */
export type CommunityStanding =
  | { state: 'listed' | 'unlisted'; current: string; versions: string[] }
  | { state: 'taken-down' | 'gone' }
  | { state: 'unknown'; error: string }

export interface CommunityInstalled {
  /** Always empty: clients from before Kettu stopped installing harness plugins require the field. */
  plugins: never[]
  /** By listing id, for every skill, workflow, MCP server and card installed from the Marketplace. */
  standings: Record<string, CommunityStanding>
}

/**
 * An MCP bundle (`.mcpb`) a server listing installs from: the version's own uploaded file, or an
 * https `mcpb` package its `server.json` names with the SHA-256 the file must have.
 */
export type BundleRef =
  | { from: 'upload'; path: string; size: number; sha256: string }
  | { from: 'url'; url: string; sha256: string }

/** What a bundle runs as. */
export type BundleType = 'node' | 'python' | 'uv' | 'binary'

/** A value the bundle asks for, from its manifest's `user_config`, in the manifest's order. */
export interface BundleInput {
  /** Its key in the manifest. */
  key: string
  title: string
  description?: string
  type: 'string' | 'number' | 'boolean' | 'directory' | 'file'
  secret: boolean
  required: boolean
  multiple: boolean
  default?: string
  min?: number
  max?: number
  /** The environment variable it fills, whose value the key store keeps; null when it fills none. */
  env: string | null
  /** Whether it is written into the stored arguments; never for a secret. */
  args: boolean
}

/** A bundle unpacked on the host and checked, waiting for Install; nothing of it has run. */
export interface BundlePlan {
  /** Names the unpacked folder for bundleCommit or bundleCancel; null when it cannot install. */
  token: string | null
  name: string
  version: string
  type: BundleType
  /** What will run, without any value the user fills in. */
  runs: string
  inputs: BundleInput[]
  /** Why it cannot run on this host; Install stays off. */
  blocked: string | null
  /** The values the arguments were given last time, by key, for an update. */
  previous: Record<string, string> | null
}
