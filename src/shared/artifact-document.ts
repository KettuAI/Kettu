// The document type's content: Markdown in `document.md`, with pictures under `images/`. Read alike
// by the host, which checks and exports it, and by the viewer, which shows and edits it.

import { GFM, parser } from '@lezer/markdown'
import { IMAGES_FOLDER } from './artifact-types'
import {
  MAX_EMBEDDED_DIAGRAMS,
  diagramRefKey,
  isKettuTarget,
  parseDiagramRef,
} from './diagram-embed'

const markdown = parser.configure(GFM)

/** The kinds of picture both types hold: what Word, PowerPoint and every browser show. */
export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif'] as const

/** Whether `path` is where a type keeps a picture: under `images/`, with a picture's extension. */
export function isImagePath(path: string): boolean {
  if (!path.startsWith(IMAGES_FOLDER) || path.length === IMAGES_FOLDER.length) return false
  const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  return path.includes('.') && (IMAGE_EXTENSIONS as readonly string[]).includes(extension)
}

/** A top-level block of the Markdown: where its source starts and ends. */
export interface MarkdownBlock {
  from: number
  to: number
  /** The parser's name for it, such as Paragraph, ATXHeading1 or FencedCode. */
  kind: string
}

/** The top-level blocks, in order; link reference definitions are blocks too. */
export function markdownBlocks(text: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = []
  for (let node = markdown.parse(text).topNode.firstChild; node; node = node.nextSibling) {
    blocks.push({ from: node.from, to: node.to, kind: node.name })
  }
  return blocks
}

/**
 * The code in the Markdown at any depth, in order: FencedCode, CodeBlock (indented) and InlineCode.
 * A fence ends only at one of the same mark that is at least as long, or with what holds it.
 */
export function markdownCode(text: string): MarkdownBlock[] {
  const code: MarkdownBlock[] = []
  markdown.parse(text).iterate({
    enter({ name, from, to }) {
      if (!/^(?:FencedCode|CodeBlock|InlineCode)$/.test(name)) return
      code.push({ from, to, kind: name })
      return false
    },
  })
  return code
}

/**
 * Where the marks that open a block or its lines lie: list bullets and numbers, heading hashes,
 * quote marks and task boxes, none of which is shown as words.
 */
export function blockMarks(text: string): [number, number][] {
  const marks: [number, number][] = []
  markdown.parse(text).iterate({
    enter(node) {
      if (/^(?:ListMark|HeaderMark|QuoteMark|TaskMarker)$/.test(node.name)) {
        marks.push([node.from, node.to])
      }
    },
  })
  return marks
}

/** The languages the Markdown's fenced code names, by its info's first word, lowercased. */
export function fenceLanguages(text: string): string[] {
  const languages = new Set<string>()
  markdown.parse(text).iterate({
    enter(node) {
      if (node.name !== 'CodeInfo') return
      const language = text.slice(node.from, node.to).trim().split(/\s/)[0]?.toLowerCase()
      if (language) languages.add(language)
    },
  })
  return [...languages]
}

/** A picture the Markdown shows: what it names, and the line it is on, from 1. */
export interface MarkdownImage {
  target: string
  line: number
}

function lineAt(text: string, offset: number): number {
  let line = 1
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) line++
  return line
}

function normalLabel(label: string): string {
  return label.slice(1, -1).trim().replace(/\s+/g, ' ').toLowerCase()
}

/** Every picture the Markdown shows, inline or by a reference, in order. */
export function markdownImages(text: string): MarkdownImage[] {
  const tree = markdown.parse(text)
  const references = new Map<string, string>()
  const images: { from: number; url: string | null; label: string | null }[] = []
  tree.iterate({
    enter(node) {
      if (node.name === 'LinkReference') {
        const label = node.node.getChild('LinkLabel')
        const url = node.node.getChild('URL')
        if (label && url) {
          const key = normalLabel(text.slice(label.from, label.to))
          if (!references.has(key)) references.set(key, text.slice(url.from, url.to))
        }
        return false
      }
      if (node.name !== 'Image') return
      const url = node.node.getChild('URL')
      const label = node.node.getChild('LinkLabel')
      images.push({
        from: node.from,
        url: url ? text.slice(url.from, url.to) : null,
        label: label ? text.slice(label.from, label.to) : null,
      })
      return false
    },
  })
  return images.flatMap(({ from, url, label }) => {
    const target = url ?? (label ? references.get(normalLabel(label)) : undefined)
    return target === undefined ? [] : [{ target: unwrap(target), line: lineAt(text, from) }]
  })
}

function unwrap(target: string): string {
  return target.startsWith('<') && target.endsWith('>') ? target.slice(1, -1) : target
}

/**
 * The artifact path a picture's target names, such as `images/chart.png` for `./images/chart.png`
 * or `images/my%20chart.png`; null for a URL, an absolute path or one that leaves the artifact.
 */
export function imagePathOf(target: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/') || target.startsWith('#')) {
    return null
  }
  let path = target.split(/[?#]/, 1)[0]!
  try {
    path = decodeURIComponent(path)
  } catch {
    return null
  }
  while (path.startsWith('./')) path = path.slice(2)
  return path === '' || path.split('/').some((segment) => segment === '..') ? null : path
}

function encodeImagePath(target: string): string {
  return target
    .split('/')
    .map((segment) => segment.replace(/[\s()<>#?%"]/g, (ch) => encodeURIComponent(ch)))
    .join('/')
}

function rewriteImageTarget(raw: string, targets: ReadonlyMap<string, string>): string | null {
  const wrapped = raw.startsWith('<') && raw.endsWith('>')
  const inner = wrapped ? raw.slice(1, -1) : raw
  const artifactPath = imagePathOf(inner)
  if (artifactPath === null) return null
  const mapped = targets.get(artifactPath)
  if (!mapped || mapped === artifactPath) return null
  const suffixAt = inner.search(/[?#]/)
  const suffix = suffixAt >= 0 ? inner.slice(suffixAt) : ''
  const next = `${mapped}${suffix}`
  return wrapped && !/[<>\r\n]/.test(next) ? `<${next}>` : `${encodeImagePath(mapped)}${suffix}`
}

/**
 * Rewrites image targets in `text` whose resolved artifact path appears in `targets`, covering
 * inline images and link reference definitions used by images without touching code blocks.
 */
export function rewriteMarkdownImages(text: string, targets: ReadonlyMap<string, string>): string {
  if (targets.size === 0) return text
  const tree = markdown.parse(text)
  const references = new Map<string, { from: number; to: number; raw: string }>()
  const usedLabels = new Set<string>()
  const edits: { from: number; to: number; value: string }[] = []

  tree.iterate({
    enter(node) {
      if (node.name === 'LinkReference') {
        const label = node.node.getChild('LinkLabel')
        const url = node.node.getChild('URL')
        if (label && url) {
          const key = normalLabel(text.slice(label.from, label.to))
          if (!references.has(key)) {
            references.set(key, { from: url.from, to: url.to, raw: text.slice(url.from, url.to) })
          }
        }
        return false
      }
      if (node.name !== 'Image') return
      const url = node.node.getChild('URL')
      if (url) {
        const next = rewriteImageTarget(text.slice(url.from, url.to), targets)
        if (next !== null) edits.push({ from: url.from, to: url.to, value: next })
      } else {
        const label = node.node.getChild('LinkLabel')
        if (label) {
          const rawLabel = text.slice(label.from, label.to)
          if (rawLabel === '[]') {
            const alt = text.slice(node.from + 1, label.from)
            if (alt.startsWith('[') && alt.endsWith(']')) usedLabels.add(normalLabel(alt))
          } else {
            usedLabels.add(normalLabel(rawLabel))
          }
        } else {
          const shortcut = text.slice(node.from + 1, node.to)
          if (shortcut.startsWith('[') && shortcut.endsWith(']')) {
            usedLabels.add(normalLabel(shortcut))
          }
        }
      }
      return false
    },
  })

  for (const key of usedLabels) {
    const ref = references.get(key)
    if (!ref) continue
    const next = rewriteImageTarget(ref.raw, targets)
    if (next !== null) edits.push({ from: ref.from, to: ref.to, value: next })
  }

  if (edits.length === 0) return text
  edits.sort((a, b) => b.from - a.from)
  let out = text
  for (const edit of edits) {
    out = out.slice(0, edit.from) + edit.value + out.slice(edit.to)
  }
  return out
}

function isStandaloneLine(text: string, from: number, to: number): boolean {
  const lineStart = text.lastIndexOf('\n', from - 1) + 1
  const nlAfter = text.indexOf('\n', to)
  const lineEnd = nlAfter < 0 ? text.length : nlAfter
  return /^ {0,3}$/.test(text.slice(lineStart, from)) && /^[ \t]*\r?$/.test(text.slice(to, lineEnd))
}

function unescapedBangStart(text: string, bangIndex: number): number {
  let start = bangIndex
  while (start > 0 && text[start - 1] === '!') {
    let slashes = 0
    for (let i = start - 2; i >= 0 && text[i] === '\\'; i--) slashes++
    if (slashes % 2 === 1) break
    start--
  }
  return start
}

/**
 * Converts every Markdown image node in `text` that would fail `checkDocument` (without bundled
 * `images/*` files) into a plain Markdown link (or plain text when already inside an outer link),
 * leaving fenced code, indented code, inline code, and valid standalone top-level diagram embeds
 * untouched via fixed-point GFM syntax-tree passes.
 */
export function markdownImagesToLinks(text: string): string {
  let current = text
  for (let pass = 0; pass < 8; pass++) {
    if (!current.includes('![')) return current
    const tree = markdown.parse(current)
    const references = new Map<string, string>()
    const images: {
      from: number
      to: number
      inLink: boolean
      topParagraph: boolean
      urlFrom: number | null
      rawUrl: string | null
      labelFrom: number | null
      rawLabel: string | null
    }[] = []

    tree.iterate({
      enter(node) {
        if (node.name === 'LinkReference') {
          const label = node.node.getChild('LinkLabel')
          const url = node.node.getChild('URL')
          if (label && url) {
            const key = normalLabel(current.slice(label.from, label.to))
            if (!references.has(key)) references.set(key, current.slice(url.from, url.to))
          }
          return false
        }
        if (node.name !== 'Image') return
        let inLink = false
        for (let p = node.node.parent; p; p = p.parent) {
          if (p.name === 'Link') {
            inLink = true
            break
          }
        }
        const parent = node.node.parent
        const topParagraph = parent?.name === 'Paragraph' && parent.parent?.name === 'Document'
        const url = node.node.getChild('URL')
        const label = node.node.getChild('LinkLabel')
        images.push({
          from: node.from,
          to: node.to,
          inLink,
          topParagraph,
          urlFrom: url ? url.from : null,
          rawUrl: url ? current.slice(url.from, url.to) : null,
          labelFrom: label ? label.from : null,
          rawLabel: label ? current.slice(label.from, label.to) : null,
        })
        return false
      },
    })

    const keptDiagrams = new Set<string>()
    const allowsDiagram = (target: string, img: (typeof images)[number]): boolean => {
      if (!isKettuTarget(target)) return false
      const ref = parseDiagramRef(target)
      if (!ref || !img.topParagraph || img.inLink) return false
      if (!isStandaloneLine(current, img.from, img.to)) return false
      if (img.from > 0 && current[img.from - 1] === '!') return false
      const key = diagramRefKey(ref)
      if (!keptDiagrams.has(key) && keptDiagrams.size >= MAX_EMBEDDED_DIAGRAMS) return false
      keptDiagrams.add(key)
      return true
    }

    const edits: { from: number; to: number; value: string }[] = []
    for (const img of images) {
      const bangFrom = unescapedBangStart(current, img.from)
      if (img.urlFrom !== null && img.rawUrl !== null) {
        const target = unwrap(img.rawUrl)
        if (allowsDiagram(target, img)) continue
        const openParen = current.lastIndexOf('(', img.urlFrom)
        const alt =
          openParen > img.from + 2 ? current.slice(img.from + 2, openParen - 1).trim() : ''
        if (img.inLink) {
          edits.push({ from: bangFrom, to: img.to, value: alt || target })
        } else if (alt === '' && openParen > img.from) {
          edits.push({ from: bangFrom, to: openParen, value: `[${target}]` })
        } else {
          edits.push({ from: bangFrom, to: img.from + 1, value: '' })
        }
        continue
      }
      const bracketEnd = img.labelFrom ?? img.to
      const altBracket = current.slice(img.from + 1, bracketEnd)
      const alt = altBracket.slice(1, -1).trim()
      const refKey =
        img.rawLabel && img.rawLabel !== '[]' ? normalLabel(img.rawLabel) : normalLabel(altBracket)
      const rawRefUrl = references.get(refKey)
      if (rawRefUrl === undefined) continue
      const target = unwrap(rawRefUrl)
      if (allowsDiagram(target, img)) continue
      if (img.inLink) {
        edits.push({ from: bangFrom, to: img.to, value: alt || target })
      } else if (alt === '' && img.labelFrom !== null) {
        edits.push({ from: bangFrom, to: img.labelFrom, value: `[${target}]` })
      } else {
        edits.push({ from: bangFrom, to: img.from + 1, value: '' })
      }
    }

    if (edits.length === 0) return current
    edits.sort((a, b) => b.from - a.from)
    let next = current
    for (const edit of edits) {
      next = next.slice(0, edit.from) + edit.value + next.slice(edit.to)
    }
    if (next === current) return current
    current = next
  }
  return current
}
