// The facts grid's cells and the language of a listing's text, for the one-column item page.

import type { ReactNode } from 'react'
import type { TFunction } from 'i18next'
import { guessLanguage, languageTag, pickLocalized } from '@shared/listing-locale'
import type { MarketListing } from '@shared/market-publish'
import { authorLinks, linkText, type AuthorLinks } from '@shared/listing-links'
import { stripUrlScheme } from '@shared/marketplace-item'
import { calendarDate, count, monthDay } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { FactLink, type FactItem } from './item-page-parts'

/** The standard cells of the facts grid, in order; a kind swaps a cell for its own. */
export type FactKey =
  'version' | 'updated' | 'installs' | 'size' | 'languages' | 'license' | 'source'

export interface ListingFactsInput {
  version?: string | null
  /** An ISO date or epoch milliseconds. */
  updated?: string | number | null
  installs?: number | null
  /** Installed on these computers, in place of the install count. */
  installedOn?: string | null
  size?: ReactNode
  /** BCP 47 tags the listing's text is written in, the original first. */
  languages?: readonly string[] | null
  license?: string | null
  source?: { label: string; href?: string | null } | null
  /** What the author filled in, after every other cell. */
  links?: AuthorLinks
  /** A kind's own cell in place of a standard one, such as a workflow's steps for the size. */
  swap?: Partial<Record<FactKey, FactItem | null>>
}

/** The display name of a language tag in the interface language: "简体中文", "English". */
export function languageName(tag: string): string {
  try {
    return new Intl.DisplayNames([currentLocale()], { type: 'language' }).of(tag) ?? tag
  } catch {
    return tag
  }
}

/** A repository address as the facts grid shows it: `owner/repo` for GitHub. */
export function repoLabel(url: string): string {
  return stripUrlScheme(url)
    .replace(/^github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/$/, '')
}

function updatedText(value: string | number): string | null {
  const at = typeof value === 'number' ? value : Date.parse(value)
  if (Number.isNaN(at)) return null
  return new Date(at).getFullYear() === new Date().getFullYear() ? monthDay(at) : calendarDate(at)
}

/** The facts grid's cells: what is known, in the standard order, with the kind's swaps. */
export function listingFacts(input: ListingFactsInput, t: TFunction<'marketplace'>): FactItem[] {
  const updated = input.updated != null ? updatedText(input.updated) : null
  const standard: Record<FactKey, FactItem | null> = {
    version: input.version ? { label: t('listing.facts.version'), value: input.version } : null,
    updated: updated ? { label: t('listing.facts.updated'), value: updated } : null,
    installs: input.installedOn
      ? { label: t('itemPage.v5.facts.installedOn'), value: input.installedOn }
      : input.installs != null && input.installs > 0
        ? { label: t('itemPage.v5.facts.installs'), value: count(input.installs) }
        : null,
    size: input.size ? { label: t('itemPage.v5.facts.size'), value: input.size } : null,
    languages:
      input.languages && input.languages.length > 0
        ? {
            label: t('itemPage.v5.facts.languages'),
            value: input.languages.map(languageName).join(' · '),
          }
        : null,
    license: input.license ? { label: t('itemPage.v5.facts.license'), value: input.license } : null,
    source: input.source
      ? {
          label: t('itemPage.facts.source'),
          value: input.source.href ? (
            <FactLink href={input.source.href}>{input.source.label}</FactLink>
          ) : (
            input.source.label
          ),
        }
      : null,
  }
  const order: FactKey[] = [
    'version',
    'updated',
    'installs',
    'size',
    'languages',
    'license',
    'source',
  ]
  const cells = order
    .map((key) => (input.swap && key in input.swap ? (input.swap[key] ?? null) : standard[key]))
    .filter((fact): fact is FactItem => fact !== null)
  return input.links ? [...cells, ...linkFacts(input.links, t)] : cells
}

/** The cells of the links an item's author filled in, each showing where it goes. */
export function linkFacts(links: AuthorLinks, t: TFunction<'marketplace'>): FactItem[] {
  const cells: [string, string | null][] = [
    [t('itemPage.facts.source'), links.repository],
    [t('itemPage.v5.facts.homepage'), links.homepage],
    [t('itemPage.v5.facts.feedback'), links.feedback],
  ]
  return cells.flatMap(([label, href]) =>
    href ? [{ label, value: <FactLink href={href}>{linkText(href)}</FactLink> }] : [],
  )
}

export interface ReadmeVersion {
  /** BCP 47 tag. */
  lang: string
  text: string
  /** Translated by a machine rather than written or confirmed by the publisher. */
  machine?: boolean
}

type ReadmeListing = Pick<MarketListing, 'about' | 'description' | 'locales' | 'language'>

/** The language the listing's own text is in: as it says, or guessed from its text for older ones. */
function originalLanguage(listing: ReadmeListing): string | null {
  const text = listing.about?.trim() || listing.description
  return languageTag(listing.language) ?? (text.trim() ? guessLanguage(text) : null)
}

/** The README of one translation: its own README, else its longer description. */
function localeReadme(text: NonNullable<MarketListing['locales']>[string]): string {
  return (text.readme ?? text.about ?? '').trim()
}

/** The languages a listing's text is written in, its original first. */
export function listingTextLanguages(listing: ReadmeListing): string[] {
  const out: string[] = []
  const original = originalLanguage(listing)
  if (original) out.push(original)
  for (const [key, text] of Object.entries(listing.locales ?? {})) {
    if (!text.title?.trim() && !text.description?.trim() && !localeReadme(text)) continue
    const tag = languageTag(key)
    if (tag && !out.includes(tag)) out.push(tag)
  }
  return out
}

/** A listing's README as the README block reads it: the original and its translations. */
export function listingReadme(
  listing: ReadmeListing,
): { original: { lang: string | null; text: string }; versions: ReadmeVersion[] } | null {
  const text = listing.about?.trim() ?? ''
  const original = originalLanguage(listing)
  const versions: ReadmeVersion[] = Object.entries(listing.locales ?? {})
    // The original's own language in `locales` is an older copy; the top level wins.
    .filter(
      ([lang, value]) =>
        Boolean(localeReadme(value)) && !(text && original && languageTag(lang) === original),
    )
    .map(([lang, value]) => ({
      lang,
      text: localeReadme(value),
      machine: value.origin === 'machine' && value.reviewed !== true,
    }))
  if (!text && versions.length === 0) return null
  if (!text) {
    const first = versions[0]!
    return { original: { lang: first.lang, text: first.text }, versions: versions.slice(1) }
  }
  return { original: { lang: original, text }, versions }
}

/** The "try asking" lines in the interface language, in the listing fallback order. */
export function listingExamples(
  listing: Pick<MarketListing, 'examples' | 'locales' | 'language'>,
  locale: string,
): string[] {
  const byLanguage: Record<string, string[]> = {}
  for (const [lang, value] of Object.entries(listing.locales ?? {})) {
    if (value.examples && value.examples.length > 0) byLanguage[lang] = value.examples
  }
  return (
    pickLocalized(byLanguage, locale, {
      original: listing.examples ?? null,
      originalLanguage: listing.language ?? null,
    })?.value ?? []
  )
}

/** The links of a listing: its homepage, its source and where to give feedback on it. */
export function listingLinks(listing: Pick<MarketListing, 'homepage' | 'source'>): AuthorLinks {
  const { homepage, source } = listing
  // `repository` is `owner/repo` on GitHub.
  const named = source?.repository ? `https://github.com/${source.repository}` : null
  return authorLinks({ homepage, repository: source?.url ?? named })
}
