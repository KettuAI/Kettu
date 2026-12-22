// A listing's fields as a GitHub repository gives them. `.kettu/listing.json` and the item's own
// manifest come first, as for any folder; what they leave out comes from the repository's files,
// then from what GitHub says of it. Each field keeps where it came from.

import path from 'node:path'
import { markdownCode } from '@shared/artifact-document'
import { guessLanguage, guessListingLanguage, listingTextIssues } from '@shared/listing-locale'
import { LISTING_FILE, parseListingManifest, readmeLanguage } from '@shared/listing-manifest'
import type { ListingManifest } from '@shared/listing-manifest'
import { CATEGORIES, type MarketCategory } from '@shared/market-categories'
import type { ListingOrigin, ListingOrigins } from '@shared/market-inspect'
import {
  LICENSE_ID,
  LISTING_ABOUT_CHARS,
  LISTING_LINE_CHARS,
  LISTING_NAME_CHARS,
  LISTING_NOTES_CHARS,
  LISTING_SCREENSHOTS,
  VERSION,
  lineProblem,
  type ListingChange,
  type ListingTextWrite,
  type PublishManifest,
  type SourceFollow,
} from '@shared/market-publish'
import { HARNESS_MANIFESTS } from '../plugins/convert'
import { frontmatter } from './frontmatter'
import type { GithubRepository, RepositoryInfo, RepositoryRelease } from './github-tree'
import { problem } from './localized-error'
import { describe, type FolderCheck } from './publish-check'
import type { Tarball } from './tarball'

/** The longest README the Marketplace takes. */
const README_CHARS = 20_000
const TEXT_BYTES = 1024 * 1024

interface TextFile {
  /** In the item's folder, or in the repository for one above it. */
  path: string
  text: string
}

/** What a repository says of one item in it, read once from the download the item is staged from. */
export interface GithubItem {
  repository: GithubRepository
  commit: string | null
  tag: string | null
  /** The manifest the item was found by, which a converted plugin no longer has. */
  manifest: { path: string; license: string | null; homepage: string | null; tags: string[] }
  listing: ListingManifest
  /** By language, '' for the original, with its links pinned to the commit. */
  readmes: Record<string, TextFile>
  license: TextFile | null
  changelog: TextFile | null
  info: RepositoryInfo | null
  release: RepositoryRelease | null
  /**
   * The item's folder and how many files it has, for the service to read the same ones; null for
   * a single file and for a converted plugin, which only the staged copy holds.
   */
  folder: { path: string; files: number } | null
  /** What the listing will follow; null when the service did not say it can. */
  follow: SourceFollow | null
  branch: string | null
  /** The waiting version of a listing this is, when it is one. */
  draft: { listing: string; id: string } | null
}

const MANIFESTS = [
  'plugin.json',
  ...HARNESS_MANIFESTS.map(({ file }) => file),
  'SKILL.md',
  'server.json',
  'workflow.yaml',
  'theme.json',
  'avatars.json',
]

/**
 * Reads what the table needs of `subpath`, a folder or a file of the repository. `only` says it is
 * the one item there, which the repository's own README and changelog are then about.
 */
export function githubItem(
  tarball: Tarball,
  source: {
    repository: GithubRepository
    tag: string | null
    subpath: string
    only: boolean
    info: RepositoryInfo | null
    release: RepositoryRelease | null
    follow?: SourceFollow | null
    branch?: string | null
    draft?: GithubItem['draft']
  },
): GithubItem {
  const { repository, subpath } = source
  const files = new Map(tarball.files.map((file) => [file.path, file.data]))
  const isFile = files.has(subpath)
  const parent = path.posix.dirname(subpath)
  const folder = !isFile ? subpath : parent === '.' ? '' : parent
  const inFolder = (name: string) => (folder === '' ? name : `${folder}/${name}`)
  const read = (at: string, shown: string): TextFile | null => {
    const data = files.get(at)
    return data && data.length <= TEXT_BYTES
      ? { path: shown, text: data.toString('utf8').replace(/^\uFEFF/, '') }
      : null
  }
  /** The first of `names` in the item's folder, else at the repository's root when `above`. */
  const first = (names: RegExp, above: boolean): TextFile | null => {
    for (const dir of above && folder !== '' ? [folder, ''] : [folder]) {
      const at = [...files.keys()].find(
        (each) =>
          (path.posix.dirname(each) === '.' ? '' : path.posix.dirname(each)) === dir &&
          names.test(path.posix.basename(each)),
      )
      const found = at === undefined ? null : read(at, path.posix.basename(at))
      if (found) return found
    }
    return null
  }

  const manifestAt = isFile
    ? path.posix.basename(subpath)
    : (MANIFESTS.find((name) => files.has(inFolder(name))) ?? '')
  const listing = isFile ? null : read(inFolder(LISTING_FILE), LISTING_FILE)
  const readmes: GithubItem['readmes'] = {}
  for (const dir of source.only && folder !== '' ? [folder, ''] : [folder]) {
    for (const at of files.keys()) {
      const name = dir === '' ? at : at.startsWith(`${dir}/`) ? at.slice(dir.length + 1) : ''
      const language = readmeLanguage(name)
      if (language === undefined || readmes[language ?? '']) continue
      const file = read(at, name)
      if (!file || file.text.trim() === '' || file.text.length > README_CHARS) continue
      const text = tarball.commit ? pinLinks(file.text, repository, tarball.commit, dir) : file.text
      readmes[language ?? ''] = {
        path: name,
        text: (text.length > README_CHARS ? file.text : text).trim(),
      }
    }
  }
  return {
    repository,
    commit: tarball.commit,
    tag: source.tag,
    manifest: manifestFields(manifestAt, files.get(isFile ? subpath : inFolder(manifestAt))),
    listing: listing ? parseListingManifest(listing.text).manifest : {},
    readmes,
    license: first(/^(?:LICEN[CS]E|COPYING)(?:\.(?:md|txt))?$/i, true),
    changelog: first(/^CHANGELOG(?:\.md)?$/i, source.only),
    info: source.info,
    release: source.release,
    folder: isFile
      ? null
      : {
          path: folder,
          files: [...files.keys()].filter((at) => folder === '' || at.startsWith(`${folder}/`))
            .length,
        },
    follow: source.follow ?? null,
    branch: source.branch ?? null,
    draft: source.draft ?? null,
  }
}

function manifestFields(at: string, data: Buffer | undefined): GithubItem['manifest'] {
  const none = { path: at, license: null, homepage: null, tags: [] }
  if (!data || data.length > TEXT_BYTES) return none
  let raw: Record<string, unknown>
  if (at.endsWith('SKILL.md')) raw = frontmatter(data.toString('utf8'))
  else if (at.endsWith('.json')) {
    try {
      raw = (JSON.parse(data.toString('utf8').replace(/^\uFEFF/, '')) ?? {}) as typeof raw
    } catch {
      return none
    }
  } else return none
  const homepage = [raw.homepage, raw.websiteUrl].find(isHttps) ?? null
  const words = Array.isArray(raw.keywords) ? raw.keywords : []
  return {
    path: at,
    license: licenseId(raw.license),
    homepage,
    tags: [
      ...new Set(
        words.flatMap((word: unknown) =>
          typeof word === 'string' && word.trim() !== '' && word.trim().length <= 32
            ? [word.trim()]
            : [],
        ),
      ),
    ].slice(0, 12),
  }
}

const isHttps = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 2048 && /^https:\/\/\S+$/.test(value)

const licenseId = (value: unknown): string | null =>
  typeof value === 'string' && LICENSE_ID.test(value.trim()) ? value.trim() : null

/**
 * Fills what a check of the item's folder left empty, in the table's order, and says where every
 * field came from. A problem that a field was missing goes once the repository gives it.
 */
export function applyGithubFields(check: FolderCheck, item: GithubItem): ListingOrigins {
  const origins: ListingOrigins = {}
  if (!check.kind || !check.name || !check.listing) return origins
  const { listing, info, manifest } = item
  const fromListing: ListingOrigin = { file: LISTING_FILE }
  const fromManifest: ListingOrigin = { file: manifest.path || (check.manifest ?? '') }
  const fromRepository: ListingOrigin = { repository: true }
  const resolved = (field: 'description' | 'version') => {
    const { message } = problem(undefined, `marketPublish.check.missing.${field}`)
    check.problems = check.problems.filter((each) => each.message !== message)
  }

  origins.name = listing.name ? fromListing : fromManifest

  const original = item.readmes['']
  const lead = original ? readmeLead(original.text) : null
  if (check.description) {
    origins.description = listing.description ? fromListing : fromManifest
  } else if (lead !== null || info?.description) {
    check.description = describe(lead ?? info!.description!).description
    origins.description = lead !== null ? { file: original!.path } : fromRepository
  }
  if (check.description) resolved('description')

  // The README is written in the original language, unless the name and one line plainly are not.
  if (!listing.language && original) {
    const line = guessListingLanguage(`${check.name} ${check.description ?? ''}`)
    if (line !== 'en') check.language = guessLanguage(prose(original.text)) ?? check.language
  }
  if (check.locales) {
    origins.locales = Object.fromEntries(
      Object.keys(check.locales).map((language) => [
        language,
        listing.locales?.[language] ? fromListing : fromManifest,
      ]),
    )
  }

  if (original) {
    // A longer one goes with the version whole, but the publish page has no room to edit it.
    check.about = original.text.length <= LISTING_ABOUT_CHARS ? original.text : null
    origins.readme = { file: original.path }
  }
  const others = Object.entries(item.readmes).filter(([language]) => language !== '')
  if (others.length > 0) {
    origins.readmes = Object.fromEntries(
      others.map(([language, file]) => [language, { file: file.path }]),
    )
  }

  if (check.kind !== 'theme' && check.kind !== 'avatar-pack') {
    const given = check.category
    const topics = info?.topics ?? []
    if (given) {
      check.category = categoryOf([given]) ?? given
      origins.category = listing.category ? fromListing : fromManifest
    } else {
      const own = categoryOf(manifest.tags)
      check.category = own ?? categoryOf(topics)
      if (check.category) origins.category = own ? fromManifest : fromRepository
    }
  }
  if (check.tags.length === 0) check.tags = manifest.tags
  if (check.tags.length > 0) origins.tags = listing.tags ? fromListing : fromManifest

  const facts = check.listing
  const ownLicense = facts.license ?? licenseId(check.plugin?.license) ?? manifest.license
  const fileLicense = item.license ? licenseOfText(item.license.text) : null
  facts.license = ownLicense ?? fileLicense ?? licenseId(info?.license)
  if (facts.license) {
    origins.license = listing.license
      ? fromListing
      : ownLicense
        ? fromManifest
        : fileLicense
          ? { file: item.license!.path }
          : fromRepository
  }
  const ownHomepage = facts.homepage ?? manifest.homepage
  facts.homepage = ownHomepage ?? (isHttps(info?.homepage) ? info.homepage : null)
  if (facts.homepage) {
    origins.homepage = listing.homepage ? fromListing : ownHomepage ? fromManifest : fromRepository
  }
  if (facts.examples) origins.examples = fromListing
  if (facts.screenshots.length > 0) origins.screenshots = fromListing
  else {
    facts.screenshots = check.files
      .map((file) => file.path)
      .filter((at) => /^\.kettu\/screenshots\/[^/]+\.(?:png|jpe?g|webp)$/i.test(at))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
      .slice(0, LISTING_SCREENSHOTS.max)
    if (facts.screenshots.length > 0) origins.screenshots = { file: '.kettu/screenshots' }
  }
  facts.icon ??=
    ['.kettu/icon.png', '.kettu/icon.svg'].find((at) =>
      check.files.some((file) => file.path === at),
    ) ?? null

  if (check.version) origins.version = fromManifest
  else if (check.kind !== 'mcp-server') {
    // A server.json has to name its version itself, or Kettu cannot install it.
    check.version = tagVersion(item.tag)
    if (check.version) {
      resolved('version')
      origins.version = { release: item.tag! }
    }
  }
  facts.issues = listingTextIssues({
    name: check.name,
    description: check.description,
    language: check.language,
    locales: check.locales,
  })
  return origins
}

/**
 * Splits a first publish of a listing that follows its repository into what the repository gave
 * and what its publisher changed of it. The service only stops a field from following when it is
 * changed on the listing, so those changes are made there once the version is out; sent with the
 * version, the next one would take them back.
 */
export function splitEdits(
  given: Partial<PublishManifest>,
  wanted: PublishManifest,
): {
  manifest: PublishManifest
  change: ListingChange
  texts: Record<string, ListingTextWrite>
} {
  const manifest = { ...wanted }
  const change: ListingChange = {}
  const fits = (text: string | undefined, max: number): text is string =>
    text !== undefined && lineProblem(text, null, max) === null
  if (fits(given.name, LISTING_NAME_CHARS) && given.name !== wanted.name) {
    manifest.name = given.name
    change.name = wanted.name
  }
  if (fits(given.description, LISTING_LINE_CHARS) && given.description !== wanted.description) {
    manifest.description = given.description
    change.description = wanted.description
  }
  if (given.about && given.about !== wanted.about) {
    manifest.about = given.about
    change.about = wanted.about ?? ''
  }
  for (const key of ['homepage', 'license'] as const) {
    if (!given[key] || given[key] === wanted[key]) continue
    manifest[key] = given[key]
    change[key] = wanted[key] ?? null
  }
  const categories = wanted.categories ?? (wanted.category ? [wanted.category] : [])
  if (given.category && categories.join() !== given.category) {
    manifest.category = given.category
    delete manifest.categories
    change.categories = categories
  }
  const original = wanted.language ?? given.language ?? 'en'
  const examples = given.examples?.[original]
  const wantedExamples = wanted.examples?.[original] ?? []
  if (examples && JSON.stringify(examples) !== JSON.stringify(wantedExamples)) {
    manifest.examples = given.examples
    change.examples = wantedExamples
  }
  const texts: Record<string, ListingTextWrite> = {}
  for (const [language, own] of Object.entries(given.locales ?? {})) {
    const now = wanted.locales?.[language]
    const text: ListingTextWrite = {}
    for (const [key, max] of [
      ['name', LISTING_NAME_CHARS],
      ['description', LISTING_LINE_CHARS],
    ] as const) {
      if (!fits(own[key], max) || !now?.[key] || now[key] === own[key]) continue
      text[key] = now[key]
      manifest.locales = {
        ...manifest.locales,
        [language]: { ...manifest.locales?.[language], [key]: own[key] },
      }
    }
    if (Object.keys(text).length > 0) texts[language] = text
  }
  return { manifest, change, texts }
}

/** The version a release's tag names, without its `v`; null for a tag that is none. */
export function tagVersion(tag: string | null): string | null {
  const version = tag?.replace(/^v(?=\d)/i, '') ?? ''
  return VERSION.test(version) ? version : null
}

/** What a version's notes start from: its part of the changelog, else its release's own. */
export function githubNotes(
  item: GithubItem,
  version: string | null,
): { notes: string; origin: ListingOrigin } | null {
  const section = version && item.changelog ? changelogOf(item.changelog.text, version) : null
  const notes = section ?? item.release?.notes ?? null
  if (!notes) return null
  const cut = notes.slice(0, LISTING_NOTES_CHARS)
  return {
    // A longer one ends at a line's end; the author sees it before it goes out.
    notes: cut === notes ? notes : cut.slice(0, cut.lastIndexOf('\n') + 1 || cut.length).trim(),
    origin: section ? { file: item.changelog!.path } : { release: item.release!.tag },
  }
}

/** The Markdown with its code blocks, and its code spans when `inline`, as `replace` gives them. */
function replaceCode(
  markdown: string,
  replace: (code: string) => string,
  { inline = false } = {},
): string {
  let text = ''
  let end = 0
  for (const { kind, from, to } of markdownCode(markdown)) {
    if (kind === 'InlineCode' && !inline) continue
    text += markdown.slice(end, from) + replace(markdown.slice(from, to))
    end = to
  }
  return text + markdown.slice(end)
}

/** The Markdown with its code blocks blanked in place, so that the rest keeps its offsets. */
const blankCode = (markdown: string): string =>
  replaceCode(markdown, (code) => ' '.repeat(code.length))

/**
 * The part of a changelog under the heading that names `version`; null when none does. A heading
 * inside a code block is text.
 */
export function changelogOf(text: string, version: string): string | null {
  const source = text.replace(/\r\n/g, '\n')
  const headings = [...blankCode(source).matchAll(/^(#{1,4})[^\S\n]+(.*)$/gm)].map(
    ({ index, 0: line, 1: marks = '', 2: title = '' }) => {
      return { from: index, to: index + line.length, level: marks.length, title }
    },
  )
  const start = headings.findIndex(({ title }) => {
    const named = /(?<![\w.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]*[0-9A-Za-z])?)/.exec(title)
    return named?.[1] === version
  })
  const own = headings[start]
  if (!own) return null
  const next = headings.slice(start + 1).find(({ level }) => level <= own.level)
  return source.slice(own.to, next?.from).trim() || null
}

/** Words of repositories' topics and manifests' keywords by the category they speak for. */
const CATEGORY_WORDS: Record<MarketCategory, readonly string[]> = {
  development: ['developer-tools', 'devtools', 'cli', 'git', 'github', 'testing', 'code-review'],
  documents: ['documentation', 'docs', 'markdown', 'pdf', 'writing', 'office'],
  frontend: ['react', 'vue', 'svelte', 'css', 'ui', 'web', 'nextjs', 'tailwindcss'],
  backend: ['api', 'database', 'sql', 'postgresql', 'mysql', 'redis', 'server'],
  cloud: ['aws', 'azure', 'gcp', 'kubernetes', 'docker', 'devops', 'terraform', 'cloudflare'],
  design: ['figma', 'design-system', 'ux', 'ui-design', 'illustration'],
  security: ['appsec', 'pentesting', 'vulnerability', 'cybersecurity', 'infosec'],
  research: ['data-analysis', 'data-science', 'science', 'papers', 'search'],
  automation: ['workflow', 'productivity', 'browser-automation', 'scraping', 'integration'],
}

/** The category the first word with one speaks for; null when none does. */
export function categoryOf(words: readonly string[]): MarketCategory | null {
  for (const given of words) {
    const word = given.trim().toLowerCase().replace(/\s+/g, '-')
    const found = CATEGORIES.find((slug) => slug === word || CATEGORY_WORDS[slug].includes(word))
    if (found) return found
  }
  return null
}

const LICENSES: readonly [RegExp, string][] = [
  [/GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3/i, 'AGPL-3.0'],
  [/GNU LESSER GENERAL PUBLIC LICENSE\s+Version 3/i, 'LGPL-3.0'],
  [/GNU GENERAL PUBLIC LICENSE\s+Version 3/i, 'GPL-3.0'],
  [/GNU GENERAL PUBLIC LICENSE\s+Version 2/i, 'GPL-2.0'],
  [/Apache License\s+Version 2\.0/i, 'Apache-2.0'],
  [/Mozilla Public License,? Version 2\.0/i, 'MPL-2.0'],
  [/This is free and unencumbered software released into the public domain/i, 'Unlicense'],
  [/CC0 1\.0 Universal/i, 'CC0-1.0'],
  [/Permission is hereby granted, free of charge, to any person obtaining a copy/i, 'MIT'],
  [/Permission to use, copy, modify, and\/or distribute this software for any/i, 'ISC'],
  [/Redistribution and use in source and binary forms[\s\S]*Neither the name/i, 'BSD-3-Clause'],
  [/Redistribution and use in source and binary forms/i, 'BSD-2-Clause'],
]

/** The SPDX id of a well-known license's text; null for any other. */
export function licenseOfText(text: string): string | null {
  return LICENSES.find(([pattern]) => pattern.test(text))?.[1] ?? null
}

/** A README's lines of prose: no headings, badges, quotes, lists, tables, HTML or code. */
function* proseLines(markdown: string): Generator<string> {
  const body = markdown.replace(/^---\n[\s\S]*?\n---\n/, '')
  for (const raw of blankCode(body).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || /^(?:#|<|>|\||[-*+] |\d+\. |---|===|\[[^\]]+\]:)/.test(line)) {
      continue
    }
    const text = line
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*`]|(?<!\w)_|_(?!\w)/g, '')
      .trim()
    if (/\p{L}/u.test(text)) yield text
  }
}

const prose = (markdown: string): string => [...proseLines(markdown)].join(' ')

/** The first line of a README's prose; null when it has none. */
export function readmeLead(markdown: string): string | null {
  return proseLines(markdown).next().value ?? null
}

const LINK =
  /(!?)\[((?:[^[\]]|\[[^\]\n]{0,500}\])*)\]\(\s*(<[^>\n]*>|[^()\s]+(?:\([^()\s]*\)[^()\s]*)?)(\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g
const DEFINITION = /^( {0,3}\[([^\]\n]+)\]:[ \t]*)(<[^>\n]*>|\S+)/gm
/** An image by reference: `![alt][label]`, `![label][]` or `![label]`. */
const IMAGE_REFERENCE =
  /(?<!\\)!\[((?:[^[\]]|\[[^\]\n]{0,500}\])*)\](?:\[([^[\]]{0,999})\]|(?!\())/g
const TAG_SOURCE = /(<(?:img|source|video)\b[^>]{0,2000}?\bsrc=)(["'])([^"'\n]+)\2/gi
const TAG_LINK = /(<a\b[^>]{0,2000}?\bhref=)(["'])([^"'\n]+)\2/gi
const IMAGE = /\.(?:png|jpe?g|gif|webp|svg|avif)$/i

const unwrapped = (target: string): string => target.replace(/^<(.*)>$/, '$1')
const labelKey = (label: string): string => label.trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * A README with its relative links and images pointing at the commit it was read from, over https.
 * An address with a scheme of its own, one that leaves the repository and code stay as they are.
 */
export function pinLinks(
  markdown: string,
  { owner, repo }: GithubRepository,
  commit: string,
  folder: string,
): string {
  if (markdown.includes('\0')) return markdown
  const pin = (given: string, image: boolean, query = !image): string => {
    const target = unwrapped(given)
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\?|\/\/)/i.test(target) || target.includes('\\')) return given
    const [, file = '', rest = ''] = /^([^?#]*)(.*)$/.exec(target)!
    let plain: string
    try {
      plain = decodeURIComponent(file)
    } catch {
      return given
    }
    const from = plain.startsWith('/') || folder === '' ? '' : `${folder}/`
    const inside = path.posix
      .normalize(`${from}${plain.replace(/^\/+/, '')}`)
      .replace(/^\/+|\/+$/g, '')
    if (inside.split('/').includes('..') || inside === '' || inside === '.') return given
    const encoded = inside.split('/').map(encodeURIComponent).join('/')
    const base = image
      ? `https://raw.githubusercontent.com/${owner}/${repo}/${commit}`
      : `https://github.com/${owner}/${repo}/blob/${commit}`
    return `${base}/${encoded}${query ? rest : ''}`
  }
  const links = (text: string): string =>
    text.replace(LINK, (_, bang: string, label: string, target: string, title = '') => {
      return `${bang}[${links(label)}](${pin(target, bang === '!')}${title})`
    })
  const code: string[] = []
  const masked = replaceCode(markdown, (found) => `\0${code.push(found) - 1}\0`, { inline: true })
  const shown = new Set(
    [...masked.matchAll(IMAGE_REFERENCE)].map(([, alt = '', label]) => labelKey(label || alt)),
  )
  // A definition has one address, so one that an image and a link share is the image's.
  const define = (_: string, head: string, label: string, to: string): string => {
    const image = shown.has(labelKey(label)) || IMAGE.test(unwrapped(to).replace(/[?#].*$/, ''))
    return head + pin(to, image, true)
  }
  return links(masked)
    .replace(DEFINITION, define)
    .replace(TAG_SOURCE, (_, head: string, q: string, to: string) => head + q + pin(to, true) + q)
    .replace(TAG_LINK, (_, head: string, q: string, to: string) => head + q + pin(to, false) + q)
    .replace(/\0(\d+)\0/g, (_, index: string) => code[Number(index)]!)
}
