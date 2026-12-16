// Media files a reply names by file reference, shown under the block that names them.

import { createContext } from 'react'
import { mediaKindOfName } from '@shared/media'
import { diffPathOf, toolContentItems, type ToolEntry } from '@shared/thread'
import { hostPath } from '@renderer/lib/host-paths'
import { localTarget } from '@renderer/features/session/markdown/local-links'

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

const SCHEME = /^[a-z][a-z\d+.-]*:/i
const DRIVE = /^[a-z]:[\\/]/i
const FILE_URI = /^file:/i
const PATH_START = /^(?:\/(?!\/)|~[\\/]|\.{1,2}[\\/]|[a-z]:[\\/]|file:)/i

/** Whether text can be a local path at all: one line, no URL, and spaces only in an explicit path. */
function localPath(value: string): boolean {
  if (!value || value.includes('\n') || value.startsWith('#') || value.startsWith('//')) {
    return false
  }
  if (SCHEME.test(value) && !DRIVE.test(value) && !FILE_URI.test(value)) return false
  return !/\s/.test(value) || PATH_START.test(value)
}

/**
 * A file reference's text when it names a media file: a path relative to the session's folder,
 * absolute, `~/` or a `file:` URI, ending in a media file's extension. Text with a space counts
 * only from an explicit path start, so a command such as `ffmpeg -i a.mp4` stays text.
 */
export function mediaReference(text: string): string | null {
  const value = text.trim()
  return localPath(value) && mediaKindOfName(value) ? value : null
}

/** A file reference's text when it names a folder: a path that ends in a separator. */
function folderReference(text: string): string | null {
  const value = text.trim()
  if (value.length < 2 || !/[\\/]$/.test(value) || FILE_URI.test(value)) return null
  return localPath(value) ? value : null
}

/** Whether a media reference is a file's name alone, which says little of where the file is. */
export const bareName = (path: string) => !/[\\/]/.test(path) && !FILE_URI.test(path)

/** Whether a media reference is `/name`, a file in the root, as a site writes a path. */
export const rootFile = (path: string) => /^\/[^/\\]+$/.test(path)

/**
 * 按出现顺序收集区块内提及的媒体文件路径并按规范化路径去重（保留首次出现的原始写法）。
 * 行内代码中的裸文件名会拼接此前同区块内提及的目录前缀，如 `/tmp/shots/`: `a.png`。
 */
export function mediaCollector(workspaceRoot?: string | null) {
  const found: string[] = []
  const seen = new Set<string>()
  let folder: string | null = null
  const add = (path: string | null) => {
    if (path === null) return
    const key = sameFile(path, workspaceRoot)
    if (seen.has(key)) return
    seen.add(key)
    found.push(path)
  }
  return {
    found,
    code(text: string) {
      const named = folderReference(text)
      if (named !== null) {
        folder = named
        return
      }
      const path = mediaReference(text)
      add(path !== null && folder !== null && bareName(path) ? folder + path : path)
    },
    link(target: string) {
      add(mediaReference(target))
    },
  }
}

/** Blocks that show their own media, so a block above them leaves theirs alone. */
const BLOCKS = new Set(['p', 'li', 'ul', 'ol', 'table', 'pre', 'blockquote'])

function textOf(node: HastNode): string {
  if (node.type === 'text') return node.value ?? ''
  return (node.children ?? []).map(textOf).join('')
}

/** 按出现顺序提取区块内行内代码与链接提及的去重媒体文件路径。 */
export function namedMedia(block: HastNode | undefined, workspaceRoot?: string | null): string[] {
  const media = mediaCollector(workspaceRoot)
  const visit = (node: HastNode, top: boolean) => {
    if (node.type !== 'element') return
    if (!top && BLOCKS.has(node.tagName ?? '')) return
    if (node.tagName === 'code') {
      media.code(textOf(node))
      return
    }
    if (node.tagName === 'a') {
      const href = node.properties?.href
      const local = typeof href === 'string' ? localTarget(href) : null
      if (local !== null) media.link(local)
    }
    for (const child of node.children ?? []) visit(child, false)
  }
  if (block) visit(block, true)
  return media.found
}

/** A block's claim on the files it names. */
export interface MediaClaim<T> {
  at: T
  paths: readonly string[]
}

const DRIVE_ABS = /^[a-z]:(?:\/|$)/i
const DRIVE_PREFIX = /^[a-z]:(?:[\\/]|$)/i
const ROOTED_DRIVE_ABS = /^\/[a-z]:(?:\/|$)/i
const HOME_REL = /^~(?:\/|$)/
const PERCENT_RUN = /(?:%(?!2f|5c)[0-9a-f]{2})+/gi

/**
 * 安全百分号解码：仅解码合法 UTF-8 序列并跳过编码分隔符（`%2F`/`%5C`），
 * 遇到孤立 `%`、非法十六进制或截断字节序列时保留原样，不抛异常也不做二次解码。
 */
function safeDecodePercent(value: string): string {
  if (!value.includes('%')) return value
  return value.replace(PERCENT_RUN, (run) => {
    try {
      return decodeURIComponent(run)
    } catch {
      let out = ''
      let i = 0
      while (i < run.length) {
        let decoded: string | null = null
        for (let bytes = 4; bytes >= 1; bytes--) {
          const end = i + bytes * 3
          if (end > run.length) continue
          try {
            decoded = decodeURIComponent(run.slice(i, end))
            i = end
            break
          } catch {
            // 缩短字节数继续尝试单个合法 UTF-8 码点
          }
        }
        if (decoded !== null) {
          out += decoded
        } else {
          out += run.slice(i, i + 3)
          i += 3
        }
      }
      return out
    }
  })
}

/** 折叠路径段中的空段、`.` 与 `..`；`rooted` 为真时 `..` 不会越过根目录。 */
function collapseSegments(segments: readonly string[], rooted: boolean): string[] {
  const stack: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop()
      else if (!rooted) stack.push('..')
    } else {
      stack.push(segment)
    }
  }
  return stack
}

type ParsedRoot =
  | { kind: 'drive'; drive: string; segments: string[] }
  | { kind: 'unc'; prefix: string; segments: string[] }
  | { kind: 'posix'; segments: string[] }
  | { kind: 'relative'; segments: string[] }

/** 规范化工作区根目录（剥离远程主机前缀，保留原生字面 `%` 不做 URL 解码）。 */
function parseWorkspaceRoot(workspaceRoot: string | null | undefined): ParsedRoot | null {
  if (!workspaceRoot) return null
  const raw = hostPath(workspaceRoot).trim()
  if (!raw) return null
  const isUnc = raw.startsWith('\\\\')
  let slashed = raw.replace(/\\/g, '/')
  if (ROOTED_DRIVE_ABS.test(slashed)) slashed = slashed.slice(1)
  if (DRIVE_ABS.test(slashed)) {
    return {
      kind: 'drive',
      drive: slashed.slice(0, 2).toLowerCase(),
      segments: collapseSegments(slashed.slice(2).split('/'), true),
    }
  }
  if (isUnc || slashed.startsWith('//')) {
    const parts = slashed.replace(/^\/+/, '').split('/')
    const host = parts[0] ?? ''
    const share = parts[1] ?? ''
    if (host && share) {
      return {
        kind: 'unc',
        prefix: `//${host.toLowerCase()}/${share.toLowerCase()}`,
        segments: collapseSegments(parts.slice(2), true),
      }
    }
  }
  if (slashed.startsWith('/')) {
    return { kind: 'posix', segments: collapseSegments(slashed.slice(1).split('/'), true) }
  }
  return { kind: 'relative', segments: collapseSegments(slashed.split('/'), false) }
}

/** 拆解 `file:` URI（支持 `file://`、`file://localhost/`、`file:/` 及 Windows 盘符 URI）。 */
function unwrapFileUri(uri: string): { path: string; isUnc: boolean } {
  const url = URL.parse(uri)
  if (url && url.protocol === 'file:') {
    const host = url.hostname.toLowerCase()
    const decoded = safeDecodePercent(url.pathname)
    if (host === '' || host === 'localhost') {
      const normalized = ROOTED_DRIVE_ABS.test(decoded) ? decoded.slice(1) : decoded
      return { path: normalized, isUnc: false }
    }
    return { path: `//${host}${decoded}`, isUnc: true }
  }
  // 畸形 file: URI 回退：剥离 query/hash 并尽量提取本地路径部分
  const stripped = uri.replace(/[?#][\s\S]*$/, '')
  const matched =
    /^file:\/\/(?:localhost)?(\/[\s\S]*)$/i.exec(stripped) ?? /^file:(\/[\s\S]*)$/i.exec(stripped)
  if (matched) {
    const decoded = safeDecodePercent(matched[1]!)
    const normalized = ROOTED_DRIVE_ABS.test(decoded) ? decoded.slice(1) : decoded
    return { path: normalized, isUnc: false }
  }
  return { path: safeDecodePercent(uri), isUnc: false }
}

/**
 * 将本地媒体路径规范化为统一的去重键：
 * 解 `file://` / `file://localhost/` URI、安全百分号解码、统一分隔符、
 * 折叠 `.`/`..`、相对路径按 `workspaceRoot` 归约，并统一 Windows 盘符与大小写。
 */
export function sameFile(path: string, workspaceRoot?: string | null): string {
  const trimmed = path.trim()
  if (!trimmed) return ''

  const root = parseWorkspaceRoot(workspaceRoot)
  const windowsRoot = root?.kind === 'drive' || root?.kind === 'unc'

  let value: string
  let isUnc: boolean
  if (FILE_URI.test(trimmed)) {
    const unwrapped = unwrapFileUri(trimmed)
    value = unwrapped.path
    isUnc = unwrapped.isUnc
  } else {
    // 非 file: 协议（且非 Windows 盘符）按原样返回，避免破坏外部 URL
    if (SCHEME.test(trimmed) && !DRIVE_PREFIX.test(trimmed)) return trimmed
    isUnc = trimmed.startsWith('\\\\')
    value = safeDecodePercent(trimmed)
  }

  let slashed = value.replace(/\\/g, '/')
  if (!isUnc && ROOTED_DRIVE_ABS.test(slashed)) slashed = slashed.slice(1)

  // 1. Windows 盘符绝对路径（如 C:/Users/...）
  if (DRIVE_ABS.test(slashed)) {
    const drive = slashed.slice(0, 2).toLowerCase()
    const rest = collapseSegments(slashed.slice(2).split('/'), true)
    return `${drive}/${rest.join('/')}`.toLowerCase()
  }

  // 2. Windows UNC 或非 localhost 的远程 file://host/share 路径
  if (isUnc || slashed.startsWith('//')) {
    const parts = slashed.replace(/^\/+/, '').split('/')
    const host = parts[0] ?? ''
    const share = parts[1] ?? ''
    if (host && share) {
      const rest = collapseSegments(parts.slice(2), true)
      const joined = rest.length > 0 ? `/${rest.join('/')}` : ''
      return `//${host}/${share}${joined}`.toLowerCase()
    }
    const rest = collapseSegments(parts, true)
    return `//${rest.join('/')}`.toLowerCase()
  }

  // 3. POSIX 绝对路径（如 /Users/...）
  if (slashed.startsWith('/')) {
    const rest = collapseSegments(slashed.slice(1).split('/'), true)
    return `/${rest.join('/')}`
  }

  // 4. Home 相对路径（如 ~/Desktop/...），不与工作区拼接
  if (HOME_REL.test(slashed)) {
    const rest = collapseSegments(slashed.slice(1).split('/'), false)
    const collapsed = rest.length > 0 ? `~/${rest.join('/')}` : '~'
    return windowsRoot ? collapsed.toLowerCase() : collapsed
  }

  // 5. 普通相对路径：存在工作区根目录时拼入工作区归约，否则就地折叠
  const relParts = slashed.split('/')
  if (root) {
    if (root.kind === 'drive') {
      const merged = collapseSegments([...root.segments, ...relParts], true)
      return `${root.drive}/${merged.join('/')}`.toLowerCase()
    }
    if (root.kind === 'unc') {
      const merged = collapseSegments([...root.segments, ...relParts], true)
      const joined = merged.length > 0 ? `/${merged.join('/')}` : ''
      return `${root.prefix}${joined}`.toLowerCase()
    }
    if (root.kind === 'posix') {
      const merged = collapseSegments([...root.segments, ...relParts], true)
      return `/${merged.join('/')}`
    }
    const merged = collapseSegments([...root.segments, ...relParts], false)
    return merged.join('/')
  }

  return collapseSegments(relParts, false).join('/')
}

/**
 * The media files a tool call names, which its details show: its diffs' paths, then its
 * locations, each once. Its command and text output are full of paths, so they are not read. A
 * call whose content carries a picture shows that alone, since Claude Code's Read sends the file
 * it read both ways; and what a deletion names is gone.
 */
export function toolMedia(
  entry: Pick<ToolEntry, 'toolKind' | 'content' | 'locations'>,
  workspaceRoot?: string | null,
): string[] {
  if (entry.toolKind === 'delete') return []
  const items = toolContentItems(entry)
  if (items.some((c) => c.type === 'ref' && c.ref.kind === 'image')) return []
  const mediaPaths: string[] = []
  for (const c of items) {
    const path = diffPathOf(c)
    if (path !== null && mediaKindOfName(path)) mediaPaths.push(path)
  }
  for (const location of entry.locations) {
    if (mediaKindOfName(location.path)) mediaPaths.push(location.path)
  }
  if (mediaPaths.length === 0) return []
  const seen = new Set<string>()
  return mediaPaths.filter((path) => {
    const file = sameFile(path, workspaceRoot)
    if (seen.has(file)) return false
    seen.add(file)
    return true
  })
}

/**
 * 单条消息内的媒体协调器：显式 Markdown 图片在原地展示并压制正文自动预览，
 * 正文链接/行内代码按规范化路径在首个提及它的区块下仅预览一次。
 */
export class NamedMedia<T = Element> {
  private readonly claims = new Set<MediaClaim<T>>()
  /** 原始图片路径的引用计数，用于在 workspaceRoot 变化时无损重建规范化索引。 */
  private readonly imageCounts = new Map<string, number>()
  /** 规范化路径键的引用计数，用于 O(1) 判断某文件是否已被显式 `![]()` 嵌入。 */
  private readonly imageKeys = new Map<string, number>()
  private readonly listeners = new Set<() => void>()
  private workspaceRoot: string | null
  private version = 0

  constructor(
    private readonly before: (a: T, b: T) => boolean = (a, b) =>
      !!((a as Element).compareDocumentPosition(b as Element) & Node.DOCUMENT_POSITION_FOLLOWING),
    workspaceRoot?: string | null,
  ) {
    this.workspaceRoot = workspaceRoot ?? null
  }

  /** 更新工作区根目录，变更时重建显式图片的规范化索引并通知所有区块重新计算。 */
  setWorkspaceRoot(workspaceRoot: string | null | undefined): void {
    const next = workspaceRoot ?? null
    if (this.workspaceRoot === next) return
    this.workspaceRoot = next
    this.imageKeys.clear()
    for (const [path, count] of this.imageCounts) {
      const key = sameFile(path, this.workspaceRoot)
      this.imageKeys.set(key, (this.imageKeys.get(key) ?? 0) + count)
    }
    this.changed()
  }

  claim(claim: MediaClaim<T>): () => void {
    this.claims.add(claim)
    this.changed()
    return () => {
      this.claims.delete(claim)
      this.changed()
    }
  }

  /** 登记显式 Markdown 图片，压制同一规范化路径在正文链接/行内代码中的重复自动预览。 */
  image(path: string): () => void {
    this.imageCounts.set(path, (this.imageCounts.get(path) ?? 0) + 1)
    const file = sameFile(path, this.workspaceRoot)
    this.imageKeys.set(file, (this.imageKeys.get(file) ?? 0) + 1)
    this.changed()
    return () => {
      const rawLeft = (this.imageCounts.get(path) ?? 1) - 1
      if (rawLeft > 0) this.imageCounts.set(path, rawLeft)
      else this.imageCounts.delete(path)
      const currentFile = sameFile(path, this.workspaceRoot)
      const keyLeft = (this.imageKeys.get(currentFile) ?? 1) - 1
      if (keyLeft > 0) this.imageKeys.set(currentFile, keyLeft)
      else this.imageKeys.delete(currentFile)
      this.changed()
    }
  }

  /** 计算区块应展示的自动预览路径：块内去重、排除已被显式图片展示或被更早区块声明的文件。 */
  shown(claim: MediaClaim<T>): string[] {
    const seen = new Set<string>()
    return claim.paths.filter((path) => {
      const file = sameFile(path, this.workspaceRoot)
      if (seen.has(file) || this.imageKeys.has(file)) return false
      for (const other of this.claims) {
        if (other === claim || !other.paths.some((p) => sameFile(p, this.workspaceRoot) === file)) {
          continue
        }
        if (this.before(other.at, claim.at)) return false
      }
      seen.add(file)
      return true
    })
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getVersion = (): number => this.version

  private changed(): void {
    this.version++
    for (const listener of this.listeners) listener()
  }
}

/** The message being rendered, whose blocks share out the media they name. */
export const NamedMediaContext = createContext<NamedMedia | null>(null)
