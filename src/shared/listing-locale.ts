// The language a Marketplace listing's text is shown in, and how long one of its lines may be.
// Every kind of listing (plugin, skill, MCP server, workflow, theme, avatar pack) and every place
// that shows one (lists, search, item pages, the publish page) resolves its text here, so a line
// is always one whole text in one language.

import { LOCALES } from './locale'

/**
 * The languages a listing's text is offered in: Kettu's interface languages, never a fixed pair.
 * A language added to the interface is offered here with no other change.
 */
export function listingLanguages(): readonly string[] {
  return LOCALES
}

/** A BCP 47 tag in its canonical case (`zh-CN`, `en`, `pt-BR`); null when it is no tag. */
export function languageTag(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const raw = value.trim().replace(/_/g, '-')
  if (raw === '' || raw.length > 35) return null
  try {
    return Intl.getCanonicalLocales(raw)[0] ?? null
  } catch {
    return null
  }
}

interface TagParts {
  language: string
  script: string | null
  region: string | null
}

function partsOf(tag: string): TagParts | null {
  try {
    const locale = new Intl.Locale(tag)
    return {
      language: locale.language,
      script: locale.maximize().script ?? null,
      region: locale.region ?? null,
    }
  } catch {
    return null
  }
}

/**
 * How a shown text was found for the language asked: written in it, in another region of the
 * same language, in English, or the listing's original when none of those exists.
 */
export type LocalizedMatch = 'exact' | 'region' | 'english' | 'original'

export interface Localized<T> {
  value: T
  /** The language the value is in; null for an original whose language is unknown. */
  language: string | null
  match: LocalizedMatch
  /** The value is the listing's own text rather than one of its translations. */
  original: boolean
}

export interface LocalizedOptions<T> {
  /** The listing's own text, the last fallback. */
  original?: T | null
  /** The language the original is written in, when known. */
  originalLanguage?: string | null
  /** Whether a value counts; by default a string must have something besides spaces. */
  usable?: (value: T) => boolean
}

function defaultUsable(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  return value !== null && value !== undefined
}

interface Candidate<T> {
  tag: string
  parts: TagParts
  value: T
  original: boolean
}

/**
 * The value for `locale` from a map keyed by language tag, in the listing fallback order:
 *
 * 1. the interface language itself (`zh-CN`);
 * 2. another region of the same language (`zh`, then `zh-SG`, then `zh-TW`: the same script first);
 * 3. English (`en`, then any `en-*`);
 * 4. the listing's original text.
 *
 * The original counts as written in its language, so a Chinese original answers a Chinese
 * interface at step 1, ahead of any `locales` entry in that same language. Each value is taken whole; nothing is assembled from two languages.
 * Null only when the map has no usable value and there is no original.
 */
export function pickLocalized<T>(
  byLanguage: Readonly<Record<string, T>> | null | undefined,
  locale: string | null | undefined,
  options: LocalizedOptions<T> = {},
): Localized<T> | null {
  const usable = options.usable ?? defaultUsable
  const hasOriginal = options.original !== undefined && options.original !== null
  const originalUsable = hasOriginal && usable(options.original as T)
  const originalTag = languageTag(options.originalLanguage)
  const originalParts = originalTag ? partsOf(originalTag) : null
  const candidates: Candidate<T>[] = []
  // The original answers its own language even when `locales` repeats that language.
  const seen = new Set<string>(originalUsable && originalTag && originalParts ? [originalTag] : [])
  for (const [key, value] of Object.entries(byLanguage ?? {})) {
    if (!Object.hasOwn(byLanguage!, key) || !usable(value)) continue
    const tag = languageTag(key)
    const parts = tag ? partsOf(tag) : null
    if (!tag || !parts || seen.has(tag)) continue
    seen.add(tag)
    candidates.push({ tag, parts, value, original: false })
  }
  if (originalUsable && originalTag && originalParts) {
    candidates.push({
      tag: originalTag,
      parts: originalParts,
      value: options.original as T,
      original: true,
    })
  }
  const found = (candidate: Candidate<T>, match: LocalizedMatch): Localized<T> => ({
    value: candidate.value,
    language: candidate.tag,
    match,
    original: candidate.original,
  })

  const wantedTag = languageTag(locale)
  const wanted = wantedTag ? partsOf(wantedTag) : null
  if (wantedTag && wanted) {
    const exact = candidates.find((candidate) => candidate.tag === wantedTag)
    if (exact) return found(exact, 'exact')
    const region = closest(candidates, wanted)
    if (region) return found(region, 'region')
  }
  if (!wanted || wanted.language !== 'en') {
    const english = closest(candidates, { language: 'en', script: 'Latn', region: null })
    if (english) return found(english, 'english')
  }
  if (!originalUsable) return null
  return {
    value: options.original as T,
    language: originalTag,
    match: 'original',
    original: true,
  }
}

/** The candidate of the same language nearest to `wanted`: same script, then no region, then tag. */
function closest<T>(candidates: readonly Candidate<T>[], wanted: TagParts): Candidate<T> | null {
  let best: { candidate: Candidate<T>; rank: number } | null = null
  for (const candidate of candidates) {
    if (candidate.parts.language !== wanted.language) continue
    const rank =
      (candidate.parts.script === wanted.script ? 0 : 4) +
      (candidate.parts.region === null ? 0 : candidate.parts.region === 'US' ? 1 : 2)
    if (!best || rank < best.rank || (rank === best.rank && candidate.tag < best.candidate.tag)) {
      best = { candidate, rank }
    }
  }
  return best?.candidate ?? null
}

/** A text by language, shown in `locale` in the fallback order; `original` when none fits. */
export function localizedText(
  texts: Readonly<Record<string, string>> | null | undefined,
  locale: string | null | undefined,
  original: string,
  originalLanguage?: string | null,
): string {
  return (
    pickLocalized(texts, locale, { original, originalLanguage })?.value.trim() ?? original.trim()
  )
}

/**
 * A listing's name and one line in one language, as manifests and `.kettu/listing.json` write it
 * under `locales`. The service names the first `title`; both are read.
 */
export interface ListingLocaleText {
  name?: string
  title?: string
  description?: string
  /** Who wrote it: the author (or the author confirmed it), or a machine translation. */
  origin?: 'author' | 'machine'
  /** A machine translation a person has reviewed, which needs no machine-translation label. */
  reviewed?: true
}

/** One field of a `locales` map as a text by language, leaving out languages without it. */
export function localeField(
  locales: Readonly<Record<string, ListingLocaleText>> | null | undefined,
  field: 'name' | 'description',
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [language, entry] of Object.entries(locales ?? {})) {
    if (!entry || typeof entry !== 'object') continue
    const value = field === 'name' ? (entry.name ?? entry.title) : entry.description
    if (typeof value === 'string' && value.trim() !== '') out[language] = value.trim()
  }
  return out
}

/** A listing's name or one line as shown, with whether to label it machine-translated. */
export interface ListingFieldText extends Localized<string> {
  /** A machine translation no person has reviewed: the item page says so and links the original. */
  machine: boolean
}

/**
 * A listing's name or one line in `locale`, in the fallback order, with where it came from. Use
 * it wherever a listing is shown (lists, search results, item pages, the publish page) so they
 * all agree. Null only when the listing has neither the field nor any translation of it.
 */
export function listingField(
  listing: {
    name?: string | null
    description?: string | null
    language?: string | null
    locales?: Readonly<Record<string, ListingLocaleText>> | null
  },
  field: 'name' | 'description',
  locale: string | null | undefined,
): ListingFieldText | null {
  const picked = pickLocalized(localeField(listing.locales, field), locale, {
    original: listing[field] ?? null,
    originalLanguage: listing.language ?? null,
  })
  if (!picked) return null
  const entry = picked.original ? undefined : entryOf(listing.locales, picked.language)
  return {
    ...picked,
    value: picked.value.trim(),
    machine: entry?.origin === 'machine' && entry.reviewed !== true,
  }
}

function entryOf(
  locales: Readonly<Record<string, ListingLocaleText>> | null | undefined,
  tag: string | null,
): ListingLocaleText | undefined {
  if (!locales || !tag) return undefined
  for (const [key, entry] of Object.entries(locales)) {
    if (Object.hasOwn(locales, key) && languageTag(key) === tag) return entry
  }
  return undefined
}

/** Every text a listing can be found by: its original and each translation, once each. */
export function listingSearchTexts(listing: {
  name?: string | null
  description?: string | null
  locales?: Readonly<Record<string, ListingLocaleText & { about?: string }>> | null
}): string[] {
  const texts = new Set<string>()
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim() !== '') texts.add(value.trim())
  }
  add(listing.name)
  add(listing.description)
  for (const entry of Object.values(listing.locales ?? {})) {
    if (!entry || typeof entry !== 'object') continue
    add(entry.name)
    add(entry.title)
    add(entry.description)
    add(entry.about)
  }
  return [...texts]
}

// Characters a line gives the width of two Latin letters: Han, kana, Hangul, CJK punctuation,
// full-width forms and emoji. Joiners and variation selectors take no width of their own.
const WIDE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}\u2e80-\u2fdf\u3000-\u303f\u3190-\u31ff\uff01-\uff60\uffe0-\uffe6]/u
/** A zero-width joiner or variation selector, which only shapes the character before it. */
function zeroWidth(char: string): boolean {
  const code = char.codePointAt(0) ?? 0
  return code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)
}

/**
 * The widest a listing's name or one line may be: 60 Latin letters, or 30 CJK characters. The
 * Marketplace checks the same width.
 */
export const LISTING_LINE_WIDTH = 60

/** A line's width as a list lays it out: a CJK character or emoji counts two, any other one. */
export function listingTextWidth(text: string): number {
  let width = 0
  for (const char of text.trim()) width += zeroWidth(char) ? 0 : WIDE.test(char) ? 2 : 1
  return width
}

/** How far a line is past `max`, in the units of `listingTextWidth`; 0 when it fits. */
export function listingTextOverflow(text: string, max: number = LISTING_LINE_WIDTH): number {
  return Math.max(0, listingTextWidth(text) - max)
}

/** Whether a text is mostly CJK, so its overflow is said in characters of two widths each. */
export function isWideText(text: string): boolean {
  let wide = 0
  let other = 0
  for (const char of text.trim()) {
    if (WIDE.test(char)) wide += 1
    else if (/\p{L}/u.test(char)) other += 1
  }
  return wide > 0 && wide * 2 >= other
}

/** The BCP 47 tag of a text whose language is not known, for where a tag must stand. */
export const UNKNOWN_LANGUAGE = 'und'

/** A letter of a script other than Latin; letters all scripts share, such as math ones, are none. */
const NON_LATIN = /(?![\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}])\p{L}/u
/** Two such letters in a row, with the marks on them: a word, not a lone symbol such as Ω. */
const NON_LATIN_WORD =
  /(?:(?![\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}])\p{L}\p{M}*){2}/u
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

/** Whether a text is mostly in letters other than Latin ones, weighed as `isWideText` does. */
function isNonLatinText(text: string): boolean {
  let nonLatin = 0
  let other = 0
  for (const char of text) {
    if (NON_LATIN.test(char)) nonLatin += 1
    else if (/\p{L}/u.test(char)) other += 1
  }
  return nonLatin > 0 && nonLatin * 2 >= other
}

/**
 * The language a text with no declared language is most likely written in, from its script:
 * kana is Japanese, Hangul Korean, other Han Simplified Chinese (the interface's Chinese), and
 * Latin letters English. Null for any other script, which several languages share.
 */
export function guessLanguage(text: string): string | null {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'ja'
  if (/\p{Script=Hangul}/u.test(text)) return 'ko'
  if (/\p{Script=Han}/u.test(text) && isWideText(text)) return 'zh-CN'
  return isNonLatinText(text) ? null : 'en'
}

/** Whether a name or one line is in Latin letters alone, so it reads in English as it is. */
function readsInEnglish(text: string): boolean {
  return !CJK.test(text) && !NON_LATIN_WORD.test(text)
}

/**
 * `guessLanguage` for a listing's name and one line, which are short: a few Chinese characters
 * among Latin words make them Chinese, and a word in another script leaves them unknown.
 */
export function guessListingLanguage(text: string): string | null {
  const guess = guessLanguage(text)
  if (guess !== 'en' || readsInEnglish(text)) return guess
  return /\p{Script=Han}/u.test(text) ? 'zh-CN' : null
}

/** Whether a text in one tag reads as one in another: the same language and script. */
function covers(tag: string, wanted: string): boolean {
  if (tag === wanted) return true
  const a = partsOf(tag)
  const b = partsOf(wanted)
  return Boolean(a && b && a.language === b.language && a.script === b.script)
}

/** The text written in the language of `wanted`, in that tag or another of the same script. */
export function textInLanguage(
  texts: Readonly<Record<string, string>>,
  wanted: string,
): string | undefined {
  const tag = languageTag(wanted)
  if (!tag) return undefined
  const found = Object.fromEntries(
    Object.entries(texts).filter(([key]) => {
      const own = languageTag(key)
      return own !== null && covers(own, tag)
    }),
  )
  return pickLocalized(found, tag)?.value
}

/**
 * The interface languages a listing has no name or one line of its own in, which a publish has
 * machine-translated. A language counts as written when the original is in it, or `locales` has
 * both fields in it or in a tag of the same language and script.
 */
export function missingListingLanguages(
  listing: {
    language?: string | null
    locales?: Readonly<Record<string, ListingLocaleText>> | null
  },
  languages: readonly string[] = listingLanguages(),
): string[] {
  const names = localeField(listing.locales, 'name')
  const lines = localeField(listing.locales, 'description')
  const originalTag = languageTag(listing.language)
  return languages.filter((wanted) => {
    if (originalTag && covers(originalTag, wanted)) return false
    const has = (texts: Record<string, string>) =>
      Object.keys(texts).some((key) => {
        const tag = languageTag(key)
        return tag !== null && covers(tag, wanted)
      })
    return !(has(names) && has(lines))
  })
}

/**
 * What keeps a listing's name or one line from a first publish: a text too wide for a list's
 * line, or no English when the original is in another language. Text already listed is kept as
 * it is; the limit applies the next time it is edited.
 */
export interface ListingTextIssue {
  /**
   * The text's path as the Marketplace names it: `name` or `description` for the original,
   * `locales.<lang>.name` or `locales.<lang>.description` for another language.
   */
  path: string
  field: 'name' | 'description'
  /** The language of the text, `und` when unknown, or `en` for one missing. */
  language: string
  problem: 'long' | 'missing'
  /** For `long`: how far over, in characters, CJK ones when `wide`. */
  over?: number
  /** For `long`: the text is mostly CJK, so `over` counts CJK characters. */
  wide?: boolean
}

/** How far a text is over the limit, in the characters a person would shorten it by. */
function overBy(text: string): { over: number; wide: boolean } | null {
  const over = listingTextOverflow(text)
  if (over === 0) return null
  const wide = isWideText(text)
  return { over: wide ? Math.ceil(over / 2) : over, wide }
}

/**
 * The issues of a listing's name and one line, in its original language and every language
 * `locales` gives: each too-wide text by field and language, and English missing when the
 * original is in another language. Nothing is cut; the author shortens or adds the text.
 */
export function listingTextIssues(listing: {
  name?: string | null
  description?: string | null
  language?: string | null
  locales?: Readonly<Record<string, ListingLocaleText>> | null
}): ListingTextIssue[] {
  const issues: ListingTextIssue[] = []
  const original =
    languageTag(listing.language) ??
    guessListingLanguage(`${listing.name ?? ''} ${listing.description ?? ''}`) ??
    UNKNOWN_LANGUAGE
  const long = (
    field: 'name' | 'description',
    language: string | null,
    text: string | null | undefined,
  ) => {
    if (!text) return
    const found = overBy(text)
    if (!found) return
    const path = language === null ? field : `locales.${language}.${field}`
    issues.push({ path, field, language: language ?? original, problem: 'long', ...found })
  }
  long('name', null, listing.name)
  long('description', null, listing.description)
  const names = localeField(listing.locales, 'name')
  const lines = localeField(listing.locales, 'description')
  for (const language of Object.keys({ ...names, ...lines })) {
    const tag = languageTag(language) ?? language
    if (tag === original) continue
    long('name', tag, names[language])
    long('description', tag, lines[language])
  }
  if (partsOf(original)?.language !== 'en') {
    const english = (texts: Record<string, string>) =>
      Object.keys(texts).some((key) => partsOf(languageTag(key) ?? '')?.language === 'en')
    // An original in Latin letters, such as a skill's name or a brand, reads in English already.
    const latin = (text: string | null | undefined) => Boolean(text) && readsInEnglish(text!)
    if (!english(names) && !latin(listing.name)) {
      issues.push({ path: 'locales.en.name', field: 'name', language: 'en', problem: 'missing' })
    }
    if (!english(lines) && !latin(listing.description)) {
      issues.push({
        path: 'locales.en.description',
        field: 'description',
        language: 'en',
        problem: 'missing',
      })
    }
  }
  return issues
}
