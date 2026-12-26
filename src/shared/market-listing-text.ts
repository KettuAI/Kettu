// A listing's text on the publish page: its name and one line in the original language and in
// each interface language, who wrote each, and what still has to be done before it can publish.
// The language list follows the interface languages Kettu supports and is never a fixed pair;
// the fallback order, the length limit and the issues are the shared listing language rules.

import {
  guessListingLanguage,
  listingLanguages,
  listingTextIssues,
  listingTextOverflow,
  UNKNOWN_LANGUAGE,
  type ListingTextIssue,
} from './listing-locale'
import type { PublishPlan } from './agent-host'
import type { ListingOrigins } from './market-inspect'
import {
  CATEGORY_SLUG,
  LISTING_LOCALES_MAX,
  type ListingLocales,
  type MarketLocaleText,
  type MineListing,
  type UnsavedListing,
} from './market-publish'

/**
 * Who wrote a language's text: the files, the publisher, or the Marketplace's machine
 * translation, which only the service makes.
 */
export type TextOrigin = 'original' | 'confirmed' | 'machine'

/** A listing's name and one line in one language. */
export interface LanguageText {
  name: string
  description: string
  origin: TextOrigin
}

/** The text of a listing being published: its original language and each language's text. */
export interface ListingText {
  /** The BCP 47 code of the language the publisher wrote it in, `und` when unknown. */
  original: string
  /** By language code; the original's is always there. */
  texts: Record<string, LanguageText>
}

function base(code: string): string {
  return code.split('-')[0]!.toLowerCase()
}

/** Whether two codes name the same language and region, ignoring case. */
export function sameCode(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** The languages the publish page lists: the original first, then each interface language. */
export function publishLanguages(
  original: string,
  languages: readonly string[] = listingLanguages(),
): string[] {
  const out = [original]
  for (const code of languages) {
    if (!out.some((kept) => sameCode(kept, code))) out.push(code)
  }
  return out
}

/** The listing's text in the shape the listing language functions read. */
export function listingFacts(listing: ListingText) {
  const own = listing.texts[listing.original]
  return {
    name: own?.name ?? '',
    description: own?.description ?? '',
    language: listing.original,
    locales: localesOf(listing),
  }
}

/** Whether a name or one line in some language is too wide for a list's line, or breaks it. */
export function textTooLong(text: LanguageText): boolean {
  return (
    /[\r\n]/.test(text.name) ||
    /[\r\n]/.test(text.description.trim()) ||
    listingTextOverflow(text.name.trim()) > 0 ||
    listingTextOverflow(text.description.trim()) > 0
  )
}

/** Whether a language's text has both its name and its one line. */
export function hasText(text: LanguageText | undefined): text is LanguageText {
  return Boolean(text && text.name.trim() !== '' && text.description.trim() !== '')
}

/**
 * What a language of the menu says of its text: who wrote it; `missing` when it is required and
 * not written; `later` when the Marketplace will machine-translate it once published.
 */
export type LanguageState = TextOrigin | 'missing' | 'later'

export function languageState(listing: ListingText, code: string): LanguageState {
  if (sameCode(code, listing.original)) return 'original'
  const text = listing.texts[code]
  if (hasText(text)) return text.origin
  const required = listingTextIssues(listingFacts(listing)).some(
    (issue) => issue.problem === 'missing' && base(issue.language) === base(code),
  )
  return required ? 'missing' : 'later'
}

/**
 * The listing's text to start a publish from: the name and one line as the original, and the
 * other languages the folder or the service gives, as the publisher's own or, for a machine
 * translation no person reviewed, as machine-translated.
 */
export function listingTextOf(
  name: string,
  description: string,
  original: string | null | undefined,
  kept: Readonly<Record<string, MarketLocaleText>> | null | undefined,
): ListingText {
  const code = original ?? guessListingLanguage(`${name} ${description}`) ?? UNKNOWN_LANGUAGE
  const texts: Record<string, LanguageText> = {
    [code]: { name, description, origin: 'original' },
  }
  for (const [lang, text] of Object.entries(kept ?? {})) {
    if (sameCode(lang, code)) continue
    const keptName = (text.name ?? text.title)?.trim() ?? ''
    const keptLine = text.description?.trim() ?? ''
    if (keptName === '' && keptLine === '') continue
    texts[lang] = {
      name: keptName || name,
      description: keptLine,
      // A service without origins kept only what its publisher wrote.
      origin: text.origin === 'machine' && text.reviewed !== true ? 'machine' : 'confirmed',
    }
  }
  return { original: code, texts }
}

/**
 * The text a kept draft left, laid over the text the folder or the listing gives: its original
 * and the languages its publisher wrote; the Marketplace's machine translations stay under it.
 */
export function withDraftText(
  base: ListingText,
  draft: {
    language: string
    name: string
    description: string
    locales: Readonly<Record<string, { name: string; description: string }>>
  },
): ListingText {
  const texts = { ...base.texts }
  if (!sameCode(base.original, draft.language)) delete texts[base.original]
  texts[draft.language] = { name: draft.name, description: draft.description, origin: 'original' }
  for (const [code, text] of Object.entries(draft.locales)) {
    if (sameCode(code, draft.language)) continue
    texts[code] = { ...text, origin: 'confirmed' }
  }
  return { original: draft.language, texts }
}

/** The listing's text with the changes laid over it that are not on the listing yet. */
export function withUnsavedText(base: ListingText, unsaved: UnsavedListing): ListingText {
  const texts = { ...base.texts }
  const own = texts[base.original]
  texts[base.original] = {
    name: unsaved.name ?? own?.name ?? '',
    description: unsaved.description ?? own?.description ?? '',
    origin: 'original',
  }
  for (const [code, text] of Object.entries(unsaved.locales ?? {})) {
    if (!sameCode(code, base.original)) texts[code] = { ...text, origin: 'confirmed' }
  }
  return { original: base.original, texts }
}

/**
 * The text with the parts of one language that were left empty as `source`, the listing, has them;
 * a language the listing does not have goes again unless some of it was written.
 */
export function restoreEmptyText(now: ListingText, source: ListingText, code: string): ListingText {
  const was = now.texts[code]
  if (!was || (was.name.trim() !== '' && was.description.trim() !== '')) return now
  const own = source.texts[code]
  const originalName = now.texts[now.original]?.name ?? ''
  const name = was.name.trim() === '' ? (own?.name ?? originalName) : was.name
  const description = was.description.trim() === '' ? (own?.description ?? '') : was.description
  const texts = { ...now.texts }
  if (own && name === own.name && description === own.description) texts[code] = own
  else if (!own && description === '' && name === originalName) delete texts[code]
  else if (name === was.name && description === was.description) return now
  else texts[code] = { ...was, name, description }
  return { ...now, texts }
}

/** The languages other than the original the publisher wrote, as the service takes them. */
export function localesOf(listing: ListingText): ListingLocales {
  const out: ListingLocales = {}
  for (const [code, text] of Object.entries(listing.texts)) {
    // A machine translation is the Marketplace's own; sending it back would make it the author's.
    if (sameCode(code, listing.original) || !hasText(text) || text.origin === 'machine') continue
    if (Object.keys(out).length >= LISTING_LOCALES_MAX) break
    out[code] = { name: text.name.trim(), description: text.description.trim() }
  }
  return out
}

/** One thing the publish bar's list says is left: a field, and the language it is about. */
export interface LeftItem {
  id:
    'name' | 'line' | 'too-long' | 'category' | 'license' | 'checks' | 'readme' | 'readme-original'
  language?: string
}

export interface LeftInput {
  listing: ListingText
  /** The interface language the publisher reads. */
  interfaceLanguage: string
  /** Whether the service takes a category and the kind needs one. */
  categoryRequired: boolean
  category: string | null
  /** Whether it has to say what others may do with it, as a first publish to others has. */
  licenseRequired?: boolean
  license?: string | null
  /** How many checks of the files failed. */
  failedChecks: number
  /** The listing's longer text in the original language, which can be empty. */
  readme: string
  /**
   * The README in the interface language, empty when there is none yet; left out where the
   * listing has the one README in its original language.
   */
  ownReadme?: string
  /**
   * The issues a check of the folder found, while the publisher has not changed its text; once
   * they have, the issues are worked out from the page's text the same way.
   */
  issues?: readonly ListingTextIssue[]
}

/**
 * What still blocks a publish, and what is only suggested: an empty name or one line, English
 * missing, text too long, a category, a license and failed checks block; a README only in the original, where
 * each language can have its own, or none, is suggested only. Languages left out are the Marketplace's to machine-translate.
 */
export function publishLeft(input: LeftInput): { blocking: LeftItem[]; suggested: LeftItem[] } {
  const { listing } = input
  const blocking: LeftItem[] = []
  const suggested: LeftItem[] = []
  const own = listing.texts[listing.original]
  if (!own || own.name.trim() === '') blocking.push({ id: 'name', language: listing.original })
  if (!own || own.description.trim() === '') {
    blocking.push({ id: 'line', language: listing.original })
  }
  const longIn = new Set<string>()
  for (const issue of input.issues ?? listingTextIssues(listingFacts(listing))) {
    if (issue.problem === 'missing') {
      blocking.push({ id: issue.field === 'name' ? 'name' : 'line', language: issue.language })
    } else if (!longIn.has(issue.language)) {
      longIn.add(issue.language)
      blocking.push({ id: 'too-long', language: issue.language })
    }
  }
  if (input.categoryRequired && !(input.category && CATEGORY_SLUG.test(input.category))) {
    blocking.push({ id: 'category' })
  }
  if (input.licenseRequired && !input.license) blocking.push({ id: 'license' })
  if (input.failedChecks > 0) blocking.push({ id: 'checks' })

  if (input.readme.trim() === '') suggested.push({ id: 'readme' })
  else if (
    input.ownReadme?.trim() === '' &&
    base(input.interfaceLanguage) !== base(listing.original)
  ) {
    suggested.push({ id: 'readme-original', language: listing.original })
  }
  return { blocking, suggested }
}

/**
 * An existing listing as it will read once a version of its repository is out: every field its
 * publisher has not changed takes what the repository gives, field by field and language by
 * language, and what the repository leaves out stays.
 */
export function followedListing(
  listing: MineListing,
  item: { name: string; description: string },
  given: Pick<PublishPlan, 'about' | 'listing' | 'readmes'>,
): MineListing {
  const follows = (path: string) => !listing.pins?.includes(path)
  const facts = given.listing
  const next: MineListing = { ...listing }
  if (follows('name')) next.name = item.name
  if (follows('description') && item.description) next.description = item.description
  if (follows('readme') && given.about) next.about = given.about
  if (follows('category') && facts?.category) {
    next.category = facts.category
    next.categories = [facts.category]
  }
  if (follows('homepage') && facts?.homepage) next.homepage = facts.homepage
  if (follows('license') && facts?.license) next.license = facts.license
  const examples = facts?.examples?.[listing.language ?? facts.language ?? 'en']
  if (follows('examples') && examples) next.examples = examples
  const locales = { ...listing.locales }
  const languages = new Set([
    ...Object.keys(facts?.locales ?? {}),
    ...Object.keys(given.readmes ?? {}).filter((language) => language !== ''),
  ])
  for (const language of languages) {
    const own = facts?.locales?.[language]
    const readme = given.readmes?.[language]
    const name = follows(`locales.${language}.name`) ? own?.name : undefined
    const line = follows(`locales.${language}.description`) ? own?.description : undefined
    const { origin, ...was } = locales[language] ?? {}
    locales[language] = {
      ...was,
      ...(name ? { name, title: name } : {}),
      ...(line ? { description: line } : {}),
      ...(readme && follows(`locales.${language}.readme`) ? { readme } : {}),
      ...(name || line ? { origin: 'author' as const } : origin ? { origin } : {}),
    }
  }
  if (languages.size > 0) next.locales = locales
  return next
}

/** Where the repository gave each block of such a listing, without the ones that are pinned. */
export function followedOrigins(origins: ListingOrigins, pins: readonly string[]): ListingOrigins {
  const follows = (path: string) => !pins.includes(path)
  const { locales, readmes, ...rest } = origins
  return {
    ...Object.fromEntries(Object.entries(rest).filter(([field]) => follows(field))),
    ...(locales
      ? {
          locales: Object.fromEntries(
            Object.entries(locales).filter(([code]) => follows(`locales.${code}.description`)),
          ),
        }
      : {}),
    ...(readmes
      ? {
          readmes: Object.fromEntries(
            Object.entries(readmes).filter(([code]) => follows(`locales.${code}.readme`)),
          ),
        }
      : {}),
  }
}
