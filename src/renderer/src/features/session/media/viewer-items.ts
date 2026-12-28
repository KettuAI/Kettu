// What the viewer steps through: the session's images and videos in thread order, as far as the
// loaded pages reach, then the images attached to the composer's draft.

import { GFM, parser } from '@lezer/markdown'
import { mediaKindOfName, type MediaGrant } from '@shared/media'
import { galleryItemsOf, parseReplyCard, replyCardName } from '@shared/reply-cards'
import type { Attachment, ContentRef, ThreadEntry, ThreadState, UserContent } from '@shared/thread'
import type { DraftAttachment } from '@renderer/stores/attachments'
import { isLocalImage, spacedImages } from '../markdown/local-images'
import { isLocalLink } from '../markdown/local-links'
import { mediaCollector, sameFile, toolMedia } from './named'

const markdown = parser.configure(GFM)
type SyntaxNode = ReturnType<typeof markdown.parse>['topNode']

export type ViewerSource =
  | { kind: 'file'; path: string } // a file the thread names, shown through its grant
  | { kind: 'grant'; grant: MediaGrant } // an already-granted media URL (e.g. Bot space preview)
  // base64 the thread carries
  | { kind: 'bytes'; media: 'image' | 'video'; mimeType: string; data: string }
  // a picture the thread store keeps, by the hash of its bytes
  | { kind: 'stored'; hash: string }
  | { kind: 'attachment'; attachment: Attachment } // the user's, from the thread store or a draft

export interface ViewerItem {
  /** The item's place in the thread carries the same key, as `data-viewer-key`. */
  key: string
  source: ViewerSource
  /** Null for a picture, or a clip, the thread carries without a name. */
  name: string | null
  alt: string
}

export const fileKey = (entryId: string, path: string, workspaceRoot?: string | null) =>
  `${entryId}:file:${sameFile(path, workspaceRoot)}`
/** A content ref's key, by its index among the refs its entry shows. */
export const refKey = (entryId: string, index: number) => `${entryId}:ref:${index}`
export const attachmentKey = (entryId: string, id: string) => `${entryId}:attachment:${id}`
export const draftKey = (draft: string, key: string) => `draft:${draft}:${key}`

export function fileName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
}

/** A file a message shows, with the alt text of its Markdown image. */
export interface ShownFile {
  path: string
  alt: string
}

// Blocks whose own inline content names no file for the block around them.
const NESTED = new Set([
  'BulletList',
  'OrderedList',
  'ListItem',
  'Blockquote',
  'FencedCode',
  'CodeBlock',
  'Table',
  'HTMLBlock',
])
const SKIPPED = new Set([
  'CodeBlock',
  'HTMLBlock',
  'CommentBlock',
  'ProcessingInstructionBlock',
  'LinkReference',
])
const GALLERY_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*ui(?:[ \t]+(.*))?$/i

/** Extracts local image entries from a `ui gallery` fenced block for the thread media viewer. */
function galleryFiles(rawFence: string): ShownFile[] {
  const newline = rawFence.indexOf('\n')
  if (newline <= 0) return []
  const open = GALLERY_FENCE.exec(rawFence.slice(0, newline))
  if (!open) return []
  const name = replyCardName(open[2]?.trim())
  const mark = open[1]!
  const closes = new RegExp(`^ {0,3}${mark[0] === '`' ? '`' : '~'}{${mark.length},}[ \\t]*$`)
  const bodyLines = rawFence.slice(newline + 1).split('\n')
  if (bodyLines.length > 0 && closes.test(bodyLines[bodyLines.length - 1]!)) {
    bodyLines.pop()
  }
  const card = parseReplyCard(name, bodyLines.join('\n'), true)
  const items: ShownFile[] = []
  for (const item of galleryItemsOf(card)) {
    if (!isLocalImage(item.path)) continue
    if (mediaKindOfName(fileName(item.path)) !== 'image') continue
    items.push({ path: item.path, alt: item.caption })
  }
  return items
}
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** A destination or label as CommonMark reads it: backslash escapes and entities resolved. */
function unescape(text: string): string {
  return text
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]+);/gi, (entity, name: string) => {
      if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? entity
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : +name.slice(1)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\uFFFD'
    })
}

/**
 * 按消息展示顺序提取去重后的媒体文件列表：显式 Markdown 图片优先并在原地展示，
 * 正文链接/行内代码按规范化路径去重且被显式图片压制，与 `NamedMedia` 规则保持一致。
 */
export function markdownFiles(text: string, workspaceRoot?: string | null): ShownFile[] {
  const source = spacedImages(text)
  const slice = (node: SyntaxNode) => source.slice(node.from, node.to)
  const events: ({ image: ShownFile } | { under: string[] })[] = []

  const children = (node: SyntaxNode): SyntaxNode[] => {
    const list: SyntaxNode[] = []
    for (let child = node.firstChild; child; child = child.nextSibling) list.push(child)
    return list
  }
  const destination = (node: SyntaxNode): string | null => {
    const url = node.getChild('URL')
    if (!url) return null
    const raw = slice(url)
    return unescape(raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1) : raw)
  }
  const codeText = (node: SyntaxNode): string => {
    const marks = node.getChildren('CodeMark')
    const inner = source.slice(marks[0]?.to ?? node.from, marks.at(-1)?.from ?? node.to)
    const line = inner.replace(/\r\n?|\n/g, ' ')
    return /^ .*[^ ].* $/.test(line) ? line.slice(1, -1) : line
  }
  // A blank line between the items, or between the blocks of an item, makes a list loose.
  const loose = (list: SyntaxNode): boolean => {
    const blank = (a: SyntaxNode, b: SyntaxNode) => /\n[ \t]*\r?\n/.test(source.slice(a.to, b.from))
    const items = children(list).filter((child) => child.name === 'ListItem')
    return items.some((item, i) => {
      const next = items[i + 1]
      if (next && blank(item, next)) return true
      const blocks = children(item).filter((child) => child.name !== 'ListMark')
      return blocks.some((block, j) => j > 0 && blank(blocks[j - 1]!, block))
    })
  }
  // The files a block's inline code and links name, as `namedMedia` reads the rendered block. A
  // tight list item's paragraphs render as its own text.
  const named = (block: SyntaxNode, paragraphs: boolean): string[] => {
    const media = mediaCollector(workspaceRoot)
    const visit = (node: SyntaxNode) => {
      if (NESTED.has(node.name)) return
      if (!paragraphs && (node.name === 'Paragraph' || node.name === 'Task')) return
      if (node.name === 'InlineCode') return media.code(codeText(node))
      if (node.name === 'Link') {
        const url = destination(node)
        if (url !== null && isLocalLink(url)) media.link(url)
      }
      children(node).forEach(visit)
    }
    children(block).forEach(visit)
    return media.found
  }
  const walk = (node: SyntaxNode, tight: boolean): void => {
    if (SKIPPED.has(node.name)) return
    if (node.name === 'FencedCode') {
      for (const file of galleryFiles(slice(node))) events.push({ image: file })
      return
    }
    if (node.name === 'Image') {
      const url = destination(node)
      if (url === null || !isLocalImage(url)) return
      const marks = node.getChildren('LinkMark')
      const alt = source.slice(marks[0]?.to ?? node.from, marks[1]?.from ?? node.from)
      events.push({ image: { path: url, alt: unescape(alt) } })
      return
    }
    if (node.name === 'Paragraph' || node.name === 'Task') {
      children(node).forEach((child) => walk(child, false))
      if (!tight) events.push({ under: named(node, true) })
      return
    }
    if (node.name === 'ListItem') {
      const inTight = !!node.parent && !loose(node.parent)
      children(node).forEach((child) => walk(child, inTight))
      events.push({ under: named(node, inTight) })
      return
    }
    children(node).forEach((child) => walk(child, false))
    if (node.name === 'Table') events.push({ under: named(node, true) })
  }
  walk(markdown.parse(source).topNode, false)

  const images = new Set<string>()
  for (const event of events) {
    if ('image' in event) images.add(sameFile(event.image.path, workspaceRoot))
  }
  const shown = new Set<string>()
  const files: ShownFile[] = []
  const show = (file: ShownFile) => {
    const same = sameFile(file.path, workspaceRoot)
    if (shown.has(same)) return
    shown.add(same)
    files.push(file)
  }
  for (const event of events) {
    if ('image' in event) show(event.image)
    else {
      for (const path of event.under) {
        if (!images.has(sameFile(path, workspaceRoot))) show({ path, alt: '' })
      }
    }
  }
  return files
}

function fileItems(
  entryId: string,
  files: ShownFile[],
  workspaceRoot?: string | null,
): ViewerItem[] {
  return files
    .filter(({ path }) => mediaKindOfName(fileName(path)) !== 'audio')
    .map(({ path, alt }) => ({
      key: fileKey(entryId, path, workspaceRoot),
      source: { kind: 'file', path },
      name: fileName(path),
      alt,
    }))
}

function byteItem(entryId: string, index: number, ref: ContentRef): ViewerItem[] {
  if (ref.kind !== 'image' && ref.kind !== 'video') return []
  return [
    {
      key: refKey(entryId, index),
      source:
        'data' in ref
          ? { kind: 'bytes', media: ref.kind, mimeType: ref.mimeType, data: ref.data }
          : { kind: 'stored', hash: ref.blob },
      name: ref.kind === 'video' ? ref.name : null,
      alt: '',
    },
  ]
}

const refItems = (entryId: string, refs: ContentRef[]) =>
  refs.flatMap((ref, i) => byteItem(entryId, i, ref))

const refsOf = (content: UserContent[]) => content.flatMap((c) => (c.type === 'ref' ? [c.ref] : []))

function entryItems(entry: ThreadEntry, workspaceRoot?: string | null): ViewerItem[] {
  switch (entry.kind) {
    case 'user': {
      // The attachments show above the bubble, its pictures after its text.
      const refs = refsOf(entry.content)
      const attachments = refs.flatMap((ref) =>
        ref.kind === 'attachment' && ref.attachment.type === 'image'
          ? [
              {
                key: attachmentKey(entry.id, ref.attachment.id),
                source: { kind: 'attachment', attachment: ref.attachment },
                name: ref.attachment.name,
                alt: '',
              } satisfies ViewerItem,
            ]
          : [],
      )
      return [
        ...attachments,
        ...refItems(
          entry.id,
          refs.filter((ref) => ref.kind !== 'attachment'),
        ),
      ]
    }
    case 'session_message':
      return refItems(entry.id, refsOf(entry.content))
    case 'agent':
      return [
        ...fileItems(entry.id, markdownFiles(entry.markdown, workspaceRoot), workspaceRoot),
        ...refItems(entry.id, entry.attachments),
      ]
    case 'thought':
      return fileItems(entry.id, markdownFiles(entry.markdown, workspaceRoot), workspaceRoot)
    case 'tool':
      if (entry.drawingOf !== undefined) return []
      // Its pictures by their index among the call's content, then the files it names.
      return [
        ...entry.content.flatMap((content, i) =>
          content.type === 'ref' ? byteItem(entry.id, i, content.ref) : [],
        ),
        ...fileItems(
          entry.id,
          toolMedia(entry, workspaceRoot).map((path) => ({ path, alt: '' })),
          workspaceRoot,
        ),
      ]
    default:
      return []
  }
}

// 随工作区路径一起缓存单条记录的查看器项，避免不同工作区下复用错位规范化键。
const byEntry = new WeakMap<ThreadEntry, { workspaceRoot: string | null; items: ViewerItem[] }>()

/** 按线程顺序收集图片与视频查看器项，按 `workspaceRoot` 规范化路径键去重。 */
export function threadItems(state: ThreadState, workspaceRoot?: string | null): ViewerItem[] {
  const root = workspaceRoot ?? null
  const items: ViewerItem[] = []
  for (const id of state.order) {
    const entry = state.byId[id]
    if (!entry) continue
    const cached = byEntry.get(entry)
    let found: ViewerItem[]
    if (cached && cached.workspaceRoot === root) {
      found = cached.items
    } else {
      found = entryItems(entry, root)
      byEntry.set(entry, { workspaceRoot: root, items: found })
    }
    items.push(...found)
  }
  return items
}

/** The images a composer's draft holds once added, in the order of its tiles. */
export function draftItems(draft: string, attachments: readonly DraftAttachment[]): ViewerItem[] {
  return attachments.flatMap((item) =>
    item.kind === 'image' && item.status === 'ready' && item.attachment
      ? [
          {
            key: draftKey(draft, item.key),
            source: { kind: 'attachment', attachment: item.attachment },
            name: item.name,
            alt: '',
          } satisfies ViewerItem,
        ]
      : [],
  )
}

/**
 * Orders viewer items starting from `currentKey` and expanding outward (`+1, -1, +2, -2, ...`)
 * so the opened item and its immediate neighbors are probed before distant entries in long threads.
 */
export function viewerProbeOrder<T extends { key: string }>(
  items: readonly T[],
  currentKey: string,
): T[] {
  const start = items.findIndex((item) => item.key === currentKey)
  if (start < 0) return [...items]
  const ordered: T[] = [items[start]!]
  for (let delta = 1; start + delta < items.length || start - delta >= 0; delta++) {
    if (start + delta < items.length) ordered.push(items[start + delta]!)
    if (start - delta >= 0) ordered.push(items[start - delta]!)
  }
  return ordered
}
