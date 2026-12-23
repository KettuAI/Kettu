// Links to an artifact and to a place in it, which the artifact tools give an agent to write in a
// reply: `kettu://artifact/<id>`, then `/page/<id>` for a canvas's or a diagram's page, `/frame/<id>` for a canvas
// frame, `/section/<slug>` for a document's section, `/section/<slug>/<number>-<slug>` for a
// paragraph of it, `/slide/<number>-<slug>` for a slide,
// `/node/<page>/<id>` for a node of a diagram's page, `/file/<path>` for a web page's file, or `/range/<sheet>/<range>` for a workbook's cells. A
// page's, a frame's and a node's id never change, a section is named by its heading, a slide and a paragraph
// by their first words as well as their place and a range by its sheet's name, so a link written against one version still
// finds its place in a later one. Everything needed to tell where a link goes is in it, so a
// thread resolves it without asking the host.

import { artifactPathProblem, isHtmlPath } from './artifact-files'
import { isSheetName, parseRange } from './artifact-sheet'
import { isDiagramId } from './diagram/format'

export const ARTIFACT_LINK_PREFIX = 'kettu://artifact/'

export type ArtifactPlace =
  | { kind: 'page'; id: string }
  | { kind: 'frame'; id: string }
  /** A section, or a paragraph of it when `paragraph` is given. */
  | { kind: 'section'; slug: string; paragraph?: ParagraphRef }
  /** `slug` is the title's when the slide had one. */
  | { kind: 'slide'; number: number; slug: string | null }
  /** One of a web page's HTML files, by its path in the artifact. */
  | { kind: 'file'; path: string }
  /** A workbook's cells: a sheet by its name, and a range on it such as `B4:D6`. */
  | { kind: 'range'; sheet: string; range: string }
  /** A node of a diagram, by its page's id and its own. */
  | { kind: 'node'; page: string; id: string }

/**
 * A block of a document's section other than its heading, from 1 in the section, with the slug of
 * its first words when it has any, which finds it again after blocks before it come or go.
 */
export interface ParagraphRef {
  number: number
  slug: string | null
}

/** Where a link goes: the artifact, and the place in it, null for the whole of it. */
export interface ArtifactLocation {
  artifactId: string
  place: ArtifactPlace | null
}

const ID = /^art_[0-9A-HJKMNP-TV-Z]{26}$/
const FRAME = /^[A-Za-z0-9_-]{1,64}$/
const SLUG_CHARS = 120
const MAX_SLIDE = 10_000
const MAX_PARAGRAPH = 100_000

/**
 * A heading's or a title's slug: its words in lower case joined by hyphens, letters and digits of
 * any script kept and other marks dropped; "section" when nothing is left.
 */
export function headingSlug(heading: string): string {
  const slug = Array.from(
    heading
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .trim()
      .replace(/[\s-]+/g, '-'),
  )
    .slice(0, SLUG_CHARS)
    .join('')
    .replace(/-+$/, '')
  return slug === '' ? 'section' : slug
}

function isSlug(value: string): boolean {
  return value !== '' && Array.from(value).length <= SLUG_CHARS && /^[\p{L}\p{N}_-]+$/u.test(value)
}

function numbered(number: number, slug: string | null): string {
  return `${number}${slug ? `-${encodeURIComponent(slug)}` : ''}`
}

/** A number from 1 up to `max` with an optional slug after it, as `3-the-road-ahead`. */
function readNumbered(value: string, max: number): { number: number; slug: string | null } | null {
  const match = /^([1-9][0-9]{0,5})(?:-(.+))?$/u.exec(value)
  if (!match) return null
  const number = Number(match[1])
  const slug = match[2] ?? null
  if (number > max || (slug !== null && !isSlug(slug))) return null
  return { number, slug }
}

/** The link to an artifact, or to a place in it. */
export function artifactLink(artifactId: string, place: ArtifactPlace | null = null): string {
  const base = `${ARTIFACT_LINK_PREFIX}${artifactId}`
  if (!place) return base
  switch (place.kind) {
    case 'page':
      return `${base}/page/${encodeURIComponent(place.id)}`
    case 'frame':
      return `${base}/frame/${place.id}`
    case 'file':
      return `${base}/file/${place.path.split('/').map(encodeURIComponent).join('/')}`
    case 'section':
      return `${base}/section/${encodeURIComponent(place.slug)}${
        place.paragraph ? `/${numbered(place.paragraph.number, place.paragraph.slug)}` : ''
      }`
    case 'slide':
      return `${base}/slide/${numbered(place.number, place.slug)}`
    case 'range':
      return `${base}/range/${encodeURIComponent(place.sheet)}/${place.range}`
    case 'node':
      return `${base}/node/${encodeURIComponent(place.page)}/${encodeURIComponent(place.id)}`
  }
}

/** A web page file's path from its escaped segments, or null when it is no HTML file's. */
function filePath(segments: readonly string[]): string | null {
  let path: string
  try {
    path = segments.map((segment) => decodeURIComponent(segment)).join('/')
  } catch {
    return null
  }
  return artifactPathProblem(path) === null && isHtmlPath(path) ? path : null
}

/** Where a link goes, or null for anything that is not a link to an artifact. */
export function parseArtifactLink(href: string): ArtifactLocation | null {
  if (!href.startsWith(ARTIFACT_LINK_PREFIX)) return null
  const parts = href.slice(ARTIFACT_LINK_PREFIX.length).split('/')
  const artifactId = parts[0] ?? ''
  if (!ID.test(artifactId)) return null
  if (parts.length === 1) return { artifactId, place: null }
  if (parts[1] === 'file' && parts.length >= 3) {
    const path = filePath(parts.slice(2))
    return path === null ? null : { artifactId, place: { kind: 'file', path } }
  }
  if (parts[1] === 'range' && parts.length === 4) {
    let sheet: string
    try {
      sheet = decodeURIComponent(parts[2]!)
    } catch {
      return null
    }
    const range = parts[3]!
    return isSheetName(sheet) && parseRange(range) && /^[A-Z0-9:]+$/.test(range)
      ? { artifactId, place: { kind: 'range', sheet, range } }
      : null
  }
  if (parts[1] === 'node' && parts.length === 4) {
    try {
      const page = decodeURIComponent(parts[2]!)
      const id = decodeURIComponent(parts[3]!)
      return isDiagramId(page) && isDiagramId(id)
        ? { artifactId, place: { kind: 'node', page, id } }
        : null
    } catch {
      return null
    }
  }
  if (parts[1] === 'section' && parts.length === 4) {
    let slug: string
    let paragraph: string
    try {
      slug = decodeURIComponent(parts[2]!)
      paragraph = decodeURIComponent(parts[3]!)
    } catch {
      return null
    }
    const ref = readNumbered(paragraph, MAX_PARAGRAPH)
    return isSlug(slug) && ref
      ? { artifactId, place: { kind: 'section', slug, paragraph: ref } }
      : null
  }
  if (parts.length !== 3) return null
  let value: string
  try {
    value = decodeURIComponent(parts[2]!)
  } catch {
    return null
  }
  switch (parts[1]) {
    case 'page':
      return isDiagramId(value) ? { artifactId, place: { kind: 'page', id: value } } : null
    case 'frame':
      return FRAME.test(value) ? { artifactId, place: { kind: 'frame', id: value } } : null
    case 'section':
      return isSlug(value) ? { artifactId, place: { kind: 'section', slug: value } } : null
    case 'slide': {
      const ref = readNumbered(value, MAX_SLIDE)
      return ref ? { artifactId, place: { kind: 'slide', ...ref } } : null
    }
    default:
      return null
  }
}

/**
 * What a version holds that links name: its canvas pages and frames, its sections, its slides, its
 * HTML files or its diagram's pages and nodes, in order.
 */
export interface ArtifactOutline {
  pages?: readonly { id: string; name: string }[]
  frames?: readonly { id: string; name: string }[]
  sections?: readonly { slug: string | null; heading: string | null }[]
  /** From 1. */
  slides?: readonly { number: number; title: string | null }[]
  files?: readonly string[]
  /** A workbook's sheets by name, in order. */
  sheets?: readonly string[]
  /** A diagram's nodes by their page's id. */
  nodes?: readonly { page: string; id: string; name: string }[]
}

/** A place found in a version: what it is called there, and a slide's number in it. */
export type ResolvedPlace =
  | { kind: 'page'; id: string; name: string }
  | { kind: 'frame'; id: string; name: string }
  | { kind: 'file'; path: string }
  | { kind: 'section'; slug: string; heading: string | null; paragraph?: ParagraphRef }
  | { kind: 'slide'; number: number; title: string | null }
  | { kind: 'range'; sheet: string; range: string }
  | { kind: 'node'; page: string; id: string; name: string }

/**
 * The place a link names in a version, by what it holds: a page or a frame by its id, a file by its
 * path, a section by its slug, a slide by its title's slug first, the nearest to its number when
 * several share it, else by its number. Null when the version no longer has it, and the link then
 * opens the artifact.
 */
export function resolvePlace(place: ArtifactPlace, outline: ArtifactOutline): ResolvedPlace | null {
  switch (place.kind) {
    case 'page': {
      const page = outline.pages?.find((p) => p.id === place.id)
      return page ? { kind: 'page', id: page.id, name: page.name } : null
    }
    case 'frame': {
      const frame = outline.frames?.find((f) => f.id === place.id)
      return frame ? { kind: 'frame', id: frame.id, name: frame.name } : null
    }
    case 'file':
      return outline.files?.includes(place.path) ? { kind: 'file', path: place.path } : null
    case 'section': {
      const section = outline.sections?.find((s) => s.slug === place.slug)
      if (!section) return null
      return {
        kind: 'section',
        slug: place.slug,
        heading: section.heading,
        ...(place.paragraph ? { paragraph: place.paragraph } : {}),
      }
    }
    case 'range': {
      const sheet = outline.sheets?.find((name) => name.toLowerCase() === place.sheet.toLowerCase())
      return sheet ? { kind: 'range', sheet, range: place.range } : null
    }
    case 'node': {
      const node = outline.nodes?.find((n) => n.page === place.page && n.id === place.id)
      return node ? { kind: 'node', page: node.page, id: node.id, name: node.name } : null
    }
    case 'slide': {
      const slides = outline.slides ?? []
      const titled =
        place.slug === null
          ? []
          : slides.filter((s) => s.title !== null && headingSlug(s.title) === place.slug)
      const near = titled.toSorted(
        (a, b) => Math.abs(a.number - place.number) - Math.abs(b.number - place.number),
      )[0]
      const slide = near ?? slides.find((s) => s.number === place.number)
      return slide ? { kind: 'slide', number: slide.number, title: slide.title } : null
    }
  }
}

/** A slide's place for a link: its number, with its title's slug when it has a title. */
export function slidePlace(number: number, title: string | null): ArtifactPlace {
  return { kind: 'slide', number, slug: title ? headingSlug(title) : null }
}
