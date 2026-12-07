import { createContext, useContext, useEffect } from 'react'
import type { AgentId } from '@shared/agents'
import { hostPath } from '@renderer/lib/host-paths'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import {
  agentFolderKey,
  ensureAgentFolder,
  useFilesStore,
  type FolderRead,
  type ProjectFiles,
} from '@renderer/stores/files'
import { useSessionsStore } from '@renderer/stores/sessions'
import { folderOf } from './paths'

/** The project of the thread being shown, for telling which references in it name its files. */
export const ProjectPathContext = createContext<string | null>(null)

export interface FileRef {
  /** Relative to the project's root, with `/`. */
  path: string
  line: number | null
  /** Inclusive end line when the reference names a range such as `a.ts:10-20` or `a.ts#L10-L20`. */
  endLine?: number | null
  /** 是否指向文件夹（仅 Markdown 链接可命中）。 */
  folder?: boolean
}

/** A reference as a reply wrote it, and whether it named the file by its full path. */
export interface ParsedRef extends FileRef {
  absolute: boolean
  /** 原始链接路径是否以 `/` 结尾，显式表示目录。 */
  trailingSlash: boolean
}

const SCHEME = /^[a-z][a-z\d+.-]*:/i
const FILE_URI = /^file:/i
const DRIVE = /^[a-z]:[\\/]/i
// `/C:/x`, a Windows path as a URL's path writes it.
const ROOTED_DRIVE = /^\/[a-z]:[\\/]/i
const LINE_SUFFIX = /^(.*?)(?::(\d+)(?:(?::\d+)|(?:[-–](\d+)))?|#L(\d+)(?:-L?(\d+))?)$/

/** The path a `file:` URI names on this computer; null for another host's or a malformed one. */
function fileUriPath(uri: string): string | null {
  const url = URL.parse(uri)
  if (!url || (url.host !== '' && url.host !== 'localhost')) return null
  try {
    const path = decodeURIComponent(url.pathname) + url.hash
    return ROOTED_DRIVE.test(path) ? path.slice(1) : path
  } catch {
    return null
  }
}

/**
 * An absolute path relative to the project's root when it lies inside it, else null. A Windows
 * root matches either separator in any case, as Windows does.
 */
function insideRoot(path: string, projectPath: string): string | null {
  const root = hostPath(projectPath).replace(/[\\/]+$/, '')
  if (!DRIVE.test(root) && !root.startsWith('\\\\')) {
    const inside = path.startsWith(root + '/') || path.startsWith(root + '\\')
    return inside ? path.slice(root.length + 1) : null
  }
  const prefix = root.replace(/\\/g, '/') + '/'
  const slashed = path.replace(/\\/g, '/')
  const inside = slashed.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
  return inside ? slashed.slice(prefix.length) : null
}

/**
 * A file reference as replies write them: `src/x.ts`, `./src/x.ts:12`, `src/x.ts:12:5`,
 * `src/x.ts#L12`, or an absolute path or a `file:` URI inside the project. Whether the file exists
 * is for the caller to check against the project's files. Null for anything else, such as a URL.
 * `link`: the text is a link's target, which may hold spaces; other text with one is no path.
 */
export function parseFileRef(text: string, projectPath: string, link = false): ParsedRef | null {
  let value = text.trim()
  if (!value || value.startsWith('#') || value.startsWith('//')) return null
  if (!link && /\s/.test(value)) return null
  if (FILE_URI.test(value)) {
    const path = fileUriPath(value)
    if (path === null) return null
    value = path
  } else {
    // A Windows drive path has a colon too, so only other schemes are URLs.
    if (SCHEME.test(value) && !DRIVE.test(value)) return null
    try {
      value = decodeURI(value)
    } catch {
      return null
    }
    if (ROOTED_DRIVE.test(value)) value = value.slice(1)
  }
  let line: number | null = null
  let endLine: number | null = null
  const suffix = LINE_SUFFIX.exec(value)
  if (suffix) {
    value = suffix[1]!
    line = Number(suffix[2] ?? suffix[4])
    const parsedEnd = suffix[3] ?? suffix[5]
    if (parsedEnd !== undefined) endLine = Number(parsedEnd)
  }
  const absolute = value.startsWith('/') || value.startsWith('\\') || DRIVE.test(value)
  if (absolute) {
    const inside = insideRoot(value, projectPath)
    if (inside === null) return null
    value = inside
  }
  value = value.replace(/\\/g, '/').replace(/^(\.\/)+/, '')
  const trailingSlash = value.endsWith('/')
  if (trailingSlash) {
    // 行内代码与带行号后缀的引用不按文件夹解析，仅允许 Markdown 链接带尾部斜杠。
    if (!link || line !== null) return null
    value = value.replace(/\/+$/, '')
  }
  if (!value || value.split('/').includes('..')) return null
  const validLine = line && line > 0 ? line : null
  const validEnd = validLine !== null && endLine && endLine > validLine ? endLine : null
  return {
    path: value,
    line: validLine,
    ...(validEnd !== null && { endLine: validEnd }),
    absolute,
    trailingSlash,
  }
}

/** A project file the Files pane shows rendered, whose Markdown images load from the project. */
export interface PreviewFile {
  projectPath: string
  /** Relative to the project's root, with `/`. */
  path: string
}

export const PreviewFileContext = createContext<PreviewFile | null>(null)

/**
 * The project file an image of the Markdown file `file` names, relative to the project's root with
 * `/`: a path relative to the Markdown file's folder, with `/` or `\` between segments, or an
 * absolute path or a `file:` URI inside the project. Null for anything else, such as a path that
 * climbs above the project's root; the host checks where the file really is.
 */
export function previewImagePath(written: string, file: PreviewFile): string | null {
  let value = written.trim()
  if (FILE_URI.test(value)) {
    const path = fileUriPath(value)
    if (path === null) return null
    value = path
  } else {
    if (SCHEME.test(value) && !DRIVE.test(value)) return null
    try {
      value = decodeURI(value)
    } catch {
      // A lone `%` is part of the name.
    }
    if (ROOTED_DRIVE.test(value)) value = value.slice(1)
  }
  if (/^~[\\/]/.test(value)) return null
  let segments: string[]
  if (value.startsWith('/') || value.startsWith('\\') || DRIVE.test(value)) {
    const inside = insideRoot(value, file.projectPath)
    if (inside === null) return null
    segments = inside.split(/[\\/]/)
  } else {
    segments = [...file.path.split('/').slice(0, -1), ...value.split(/[\\/]/)]
  }
  const resolved: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment !== '..') resolved.push(segment)
    else if (resolved.pop() === undefined) return null
  }
  return resolved.length > 0 ? resolved.join('/') : null
}

function isReadFolderEntry(
  folderReads: Readonly<Record<string, FolderRead>> | undefined,
  path: string,
  kind: 'file' | 'folder',
): boolean {
  if (!folderReads) return false
  const read = folderReads[folderOf(path)]
  if (!read || read.status !== 'read') return false
  return kind === 'file' ? read.files.includes(path) : read.folders.includes(path)
}

/**
 * 根据项目已加载的文件/目录索引，判断解析出的路径引用属于文件、文件夹还是无效引用。
 * 行内代码（`link = false`）仅匹配已知文件；Markdown 链接（`link = true`）同时识别已知目录及显式尾斜杠目录。
 */
export function classifyProjectRef(
  ref: Pick<ParsedRef, 'path' | 'line' | 'absolute' | 'trailingSlash'>,
  files: Pick<ProjectFiles, 'known' | 'knownFolders' | 'ignored' | 'ignoredFolders'> | undefined,
  folderReads: Readonly<Record<string, FolderRead>> | undefined,
  link: boolean,
): 'file' | 'folder' | null {
  // 带行号的引用只能指向具体文件。
  if (ref.line !== null) {
    if (files?.known.has(ref.path)) return 'file'
    if (!link) return null
    if (files?.ignored.includes(ref.path)) return 'file'
    if (isReadFolderEntry(folderReads, ref.path, 'file')) return 'file'
    if (files?.ignoredFolders.some((folder) => ref.path.startsWith(`${folder}/`))) return 'file'
    return ref.absolute ? 'file' : null
  }
  if (!link) {
    return files?.known.has(ref.path) ? 'file' : null
  }
  if (!ref.trailingSlash) {
    if (files?.known.has(ref.path)) return 'file'
    if (files?.ignored.includes(ref.path)) return 'file'
    if (isReadFolderEntry(folderReads, ref.path, 'file')) return 'file'
  }
  if (files?.knownFolders.has(ref.path)) return 'folder'
  if (isReadFolderEntry(folderReads, ref.path, 'folder')) return 'folder'
  const insideIgnoredFolder =
    files?.ignoredFolders.some((folder) => ref.path.startsWith(`${folder}/`)) === true
  if (ref.trailingSlash) {
    return ref.absolute || insideIgnoredFolder ? 'folder' : null
  }
  if (insideIgnoredFolder || ref.absolute) return 'file'
  return null
}

/**
 * The reference when it names one of the shown project's files or folders, else null. `link`: the
 * text is a link's target, which also matches known project folders, gitignored files/folders or
 * full paths inside the project even when the tracked file list leaves them out (such as build
 * output or `.answers/`).
 */
export function useFileRef(
  text: string | null,
  link = false,
): (FileRef & { projectPath: string }) | null {
  const projectPath = useContext(ProjectPathContext)
  const ref = projectPath && text ? parseFileRef(text, projectPath, link) : null
  const kind = useFilesStore((s) =>
    ref && projectPath
      ? classifyProjectRef(ref, s.byProject[projectPath], s.folderReads[projectPath], link)
      : null,
  )
  if (!ref || !projectPath || kind === null) return null
  return {
    path: ref.path,
    line: kind === 'folder' ? null : ref.line,
    ...(kind !== 'folder' && ref.endLine != null && { endLine: ref.endLine }),
    ...(kind === 'folder' && { folder: true }),
    projectPath,
  }
}

/** A file or folder the session's agent keeps in its own folder, outside the project, as a reply links it. */
export interface AgentFileRef {
  /** Absolute on the agent's host, with `/` between segments. */
  path: string
  line: number | null
  endLine?: number | null
  /** 是否指向文件夹。 */
  folder?: boolean
  projectPath: string
  sessionId: string
  agentId: AgentId
}

const ABSOLUTE = /^(?:\/|[a-z]:[\\/])/i

/**
 * A reference's absolute path when it lies in `folder`, the session agent's own, else null. Only
 * an absolute path or a `file:` URI names one; the host checks where it really is.
 */
export function agentFileRef(text: string, folder: string): FileRef | null {
  const value = text.trim()
  const uri = FILE_URI.test(value)
  if (!uri && !ABSOLUTE.test(value)) return null
  // With `/` on every host, which Windows takes too, so the name is the part after the last one.
  const root = folder.replace(/\\/g, '/').replace(/\/+$/, '')
  const ref = parseFileRef(uri ? value : value.replace(/\\/g, '/'), root, true)
  return (
    ref && {
      path: `${root}/${ref.path}`,
      line: ref.trailingSlash ? null : ref.line,
      ...(!ref.trailingSlash && ref.endLine != null && { endLine: ref.endLine }),
      ...(ref.trailingSlash && { folder: true }),
    }
  )
}

/** The reference when it names a file of the shown session's agent's own folder, else null. */
export function useAgentFileRef(text: string | null): AgentFileRef | null {
  const projectPath = useContext(ProjectPathContext)
  const sessionId = useContext(SessionIdContext)
  const agentId = useSessionsStore((s) => (sessionId ? s.byId[sessionId]?.agentId : null) ?? null)
  const named = !!text && (FILE_URI.test(text.trim()) || ABSOLUTE.test(text.trim()))
  const key = named && sessionId && agentId ? agentFolderKey(sessionId, agentId) : null
  const folder = useFilesStore((s) => (key ? s.agentFolders[key] : undefined))
  useEffect(() => {
    if (key && folder === undefined) ensureAgentFolder(sessionId!, agentId!)
  }, [key, folder, sessionId, agentId])
  if (!folder || !text || !projectPath || !sessionId || !agentId) return null
  const ref = agentFileRef(text, folder)
  return ref && { ...ref, projectPath, sessionId, agentId }
}
