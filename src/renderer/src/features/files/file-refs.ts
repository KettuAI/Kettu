import { createContext, createElement, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import { mediaKindOfName } from '@shared/media'
import type { Platform } from '@shared/platform'
import {
  classifyReplyProjectRef,
  collectReplyFileCandidates,
  insideProjectRoot,
  isPathInRoot,
  lookupReplyPathCheck,
  parseOutsideFileRef,
  parseReplyFileRef,
  resolveBotGrantedFileRoots,
  safeDecodePercent,
  shouldVerifyReplyLink,
  type ParsedReplyFileRef,
  type ReplyPathCheck,
  type ReplyProjectIndex,
} from '@shared/reply-file-link'
import { hostOfBotKey } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { ReplyContext } from '@renderer/features/session/markdown/live'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { useBotsStore } from '@renderer/stores/bots'
import {
  agentFolderKey,
  ensureAgentFolder,
  ensureFiles,
  ensureLinkChecked,
  useFilesStore,
  type FolderRead,
  type ProjectFiles,
} from '@renderer/stores/files'
import { hostPlatformById, useHostPlatformsStore } from '@renderer/stores/host-platforms'
import {
  ensureOutsideFile,
  outsideFileKey,
  useOutsideFilesStore,
} from '@renderer/stores/outside-files'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'

/** The project of the thread being shown, for telling which references in it name its files. */
export const ProjectPathContext = createContext<string | null>(null)

/** Ambient project path for file-type icon disambiguation inside file-browsing panels. */
export const FileIconProjectContext = createContext<string | null>(null)

/** All active workspace folders of the shown session (primary first, followed by added folders). */
export const WorkspaceFoldersContext = createContext<readonly string[] | null>(null)

/** Additional root directories explicitly granted to the shown session's Bot on the matching host. */
export const BotGrantedFoldersContext = createContext<readonly string[] | null>(null)

/** Shared per-session snapshot of active roots' file indices, avoiding per-code-span store subscriptions. */
export interface FileRefsSnapshot {
  readonly projectPath: string | null
  readonly roots: readonly string[]
  readonly grantedRoots: readonly string[] | null
  readonly byProject: Readonly<Record<string, ProjectFiles | undefined>>
  readonly folderReads: Readonly<Record<string, Readonly<Record<string, FolderRead>> | undefined>>
  readonly linkChecks: Readonly<
    Record<string, Readonly<Record<string, ReplyPathCheck>> | undefined>
  >
  readonly platformForRoot: (root: string) => Platform | undefined
}

export const UNPROVIDED_FILE_REFS = Symbol('unprovided-file-refs')

export const FileRefsSnapshotContext = createContext<
  FileRefsSnapshot | typeof UNPROVIDED_FILE_REFS
>(UNPROVIDED_FILE_REFS)

const EMPTY_ROOTS: readonly string[] = []
const EMPTY_PLATFORMS: readonly (Platform | undefined)[] = []

/**
 * Provides project/workspace/Bot-granted root contexts alongside a single shared subscription to
 * `useFilesStore` and `useHostPlatformsStore` for those roots so inline code spans and links in a
 * thread do not each open independent Zustand subscriptions.
 */
export function ProjectFileRefsProvider({
  projectPath,
  workspaceFolders,
  botGrantedFolders,
  children,
}: {
  projectPath: string | null
  workspaceFolders: readonly string[] | null
  botGrantedFolders: readonly string[] | null
  children: ReactNode
}) {
  const roots = useMemo<readonly string[]>(() => {
    if (workspaceFolders && workspaceFolders.length > 0) {
      if (projectPath && workspaceFolders[0] !== projectPath) {
        return [projectPath, ...workspaceFolders.filter((root) => root !== projectPath)]
      }
      return workspaceFolders
    }
    return projectPath ? [projectPath] : EMPTY_ROOTS
  }, [projectPath, workspaceFolders])

  const trackedRoots = useMemo<readonly string[]>(() => {
    if (!botGrantedFolders || botGrantedFolders.length === 0) return roots
    const merged = [...roots]
    for (const root of botGrantedFolders) {
      if (!merged.includes(root)) merged.push(root)
    }
    return merged
  }, [roots, botGrantedFolders])

  const filesSlice = useFilesStore(
    useShallow((s) => {
      const out: unknown[] = []
      for (const root of trackedRoots) {
        out.push(s.byProject[root], s.folderReads[root], s.linkChecks[root])
      }
      return out
    }),
  )

  const remoteHostIds = useMemo<readonly string[]>(() => {
    const ids: string[] = []
    for (const root of trackedRoots) {
      const hostId = hostOfPath(root)
      if (hostId !== null && !ids.includes(hostId)) ids.push(hostId)
    }
    return ids
  }, [trackedRoots])

  const remotePlatforms = useHostPlatformsStore(
    useShallow((s) =>
      remoteHostIds.length === 0
        ? EMPTY_PLATFORMS
        : remoteHostIds.map((id) => hostPlatformById(s, id)),
    ),
  )

  const snapshot = useMemo<FileRefsSnapshot>(() => {
    const byProject: Record<string, ProjectFiles | undefined> = {}
    const folderReads: Record<string, Readonly<Record<string, FolderRead>> | undefined> = {}
    const linkChecks: Record<string, Readonly<Record<string, ReplyPathCheck>> | undefined> = {}
    for (let i = 0; i < trackedRoots.length; i++) {
      const root = trackedRoots[i]!
      byProject[root] = filesSlice[i * 3] as ProjectFiles | undefined
      folderReads[root] = filesSlice[i * 3 + 1] as Readonly<Record<string, FolderRead>> | undefined
      linkChecks[root] = filesSlice[i * 3 + 2] as
        Readonly<Record<string, ReplyPathCheck>> | undefined
    }
    const platformByHost =
      remoteHostIds.length > 0
        ? new Map(remoteHostIds.map((id, i) => [id, remotePlatforms[i]]))
        : null
    return {
      projectPath,
      roots,
      grantedRoots: botGrantedFolders,
      byProject,
      folderReads,
      linkChecks,
      platformForRoot: (root) => {
        const hostId = hostOfPath(root)
        if (hostId === null) return localHostPlatform()
        return platformByHost?.has(hostId)
          ? platformByHost.get(hostId)
          : hostPlatformById(useHostPlatformsStore.getState(), hostId)
      },
    }
  }, [
    projectPath,
    roots,
    botGrantedFolders,
    trackedRoots,
    filesSlice,
    remoteHostIds,
    remotePlatforms,
  ])

  return createElement(
    ProjectPathContext,
    { value: projectPath },
    createElement(
      WorkspaceFoldersContext,
      { value: workspaceFolders },
      createElement(
        BotGrantedFoldersContext,
        { value: botGrantedFolders },
        createElement(FileRefsSnapshotContext, { value: snapshot }, children),
      ),
    ),
  )
}

/**
 * Resolves the Bot-granted project and extra-folder roots on `sessionHostId` for `summary` when
 * the session belongs to a Bot living on that same host; empty for regular or cross-host sessions.
 */
export function useBotGrantedFileRoots(
  summary: Pick<SessionSummary, 'bot'> | undefined,
  sessionHostId: string | null,
): readonly string[] {
  const botId = summary?.bot?.botId ?? null
  const grants = useBotsStore((s) => (botId ? s.byId[botId]?.grants : undefined))
  const botHomeHostId = useBotsStore((s) =>
    botId ? (s.homes[botId] ?? hostOfBotKey(botId)) : null,
  )
  const remotePlatform = useHostPlatformsStore((s) =>
    sessionHostId === null ? undefined : hostPlatformById(s, sessionHostId),
  )
  const platform = sessionHostId === null ? localHostPlatform() : remotePlatform
  return useProjectsStore(
    useShallow((s) =>
      botId && grants && grants.length > 0
        ? resolveBotGrantedFileRoots({
            sessionHostId,
            botHomeHostId,
            grants,
            projects: s.projects,
            platform,
          })
        : EMPTY_ROOTS,
    ),
  )
}

export interface FileRef {
  /** Relative to the project's (or `root`'s) root, with `/`. */
  path: string
  line: number | null
  /** Inclusive end line when the reference names a range such as `a.ts:10-20` or `a.ts#L10-L20`. */
  endLine?: number | null
  /** Whether this reference targets a folder (Markdown links only). */
  folder?: boolean
  /** Added workspace root or Bot-granted root when the target lives outside the panel's primary `projectPath`. */
  root?: string
  /** True when matched via the current session's Bot grants rather than the session's workspace folders. */
  granted?: boolean
}

/** A reference as a reply wrote it, and whether it named the file by its full path. */
export type ParsedRef = ParsedReplyFileRef

const SCHEME = /^[a-z][a-z\d+.-]*:/i
const FILE_URI = /^file:/i
const DRIVE = /^[a-z]:[\\/]/i
// `/C:/x`, a Windows path as a URL's path writes it.
const ROOTED_DRIVE = /^\/[a-z]:[\\/]/i
const ABSOLUTE = /^(?:\/|[a-z]:[\\/])/i
const TILDE_HOME = /^~[\\/]/

function localHostPlatform(): Platform | undefined {
  return typeof window === 'undefined' ? undefined : window.kettu?.hostPlatform?.()
}

function platformForRoot(root: string): Platform | undefined {
  const hostId = hostOfPath(root)
  if (hostId !== null) return hostPlatformById(useHostPlatformsStore.getState(), hostId)
  return localHostPlatform()
}

/** The path a `file:` URI names on this computer; null for another host's or a malformed one. */
function fileUriPath(uri: string): string | null {
  const url = URL.parse(uri)
  if (!url || url.protocol !== 'file:') return null
  if (url.host !== '' && url.host.toLowerCase() !== 'localhost') return null
  const decoded = safeDecodePercent(url.pathname)
  return ROOTED_DRIVE.test(decoded) ? decoded.slice(1) : decoded
}

/**
 * A file reference as replies write them: `src/x.ts`, `./src/x.ts:12`, `src/x.ts:12:5`,
 * `src/x.ts#L12`, or an absolute path, in-project `~/` path, or `file:` URI inside the project.
 * Whether the file exists is for the caller to check against the project's files. Null for
 * anything else, such as a URL. `link`: the text is a link's target, which may hold spaces,
 * query strings, or sheet/section fragments; other text with whitespace is no path.
 */
export function parseFileRef(
  text: string,
  projectPath: string,
  link = false,
  platform?: Platform,
): ParsedRef | null {
  return parseReplyFileRef(text, projectPath, link, platform ?? platformForRoot(projectPath))
}

/** A project file the Files pane shows rendered, whose Markdown images load from the project. */
export interface PreviewFile {
  projectPath: string
  /** Relative to the project's root, with `/`. */
  path: string
  /** Optional Bot session ID authorizing reads from a Bot-granted root folder. */
  sessionId?: string
}

export const PreviewFileContext = createContext<PreviewFile | null>(null)

/**
 * The project file an image of the Markdown file `file` names, relative to the project's root with
 * `/`: a path relative to the Markdown file's folder, with `/` or `\` between segments, or an
 * absolute path or a `file:` URI inside the project. Separates URL query (`?...`) and fragment
 * (`#...`) suffixes before percent-decoding so encoded `#` (`%23`) or `?` (`%3F`) in filenames
 * remain intact. Null for anything else, such as external URLs or a path that climbs above the
 * project's root; the host checks where the file really is.
 */
export function previewImagePath(written: string, file: PreviewFile): string | null {
  let value = written.trim()
  if (
    !value ||
    value.includes('\0') ||
    value.startsWith('#') ||
    value.startsWith('?') ||
    value.startsWith('//')
  ) {
    return null
  }
  // Reject mixed-slash network-path forms such as `/\host/a.png` or `\/host/a.png`.
  if (/^[/\\]{2}/.test(value) && !value.startsWith('\\\\')) return null
  if (FILE_URI.test(value)) {
    const path = fileUriPath(value)
    if (path === null) return null
    value = path
  } else {
    if (SCHEME.test(value) && !DRIVE.test(value)) return null
    // Strip fragment first, then query, before percent-decoding so `%23` and `%3F` survive.
    const hashIdx = value.indexOf('#')
    if (hashIdx >= 0) value = value.slice(0, hashIdx)
    const queryIdx = value.indexOf('?')
    if (queryIdx >= 0) value = value.slice(0, queryIdx)
    if (!value) return null
    value = safeDecodePercent(value)
    if (ROOTED_DRIVE.test(value)) value = value.slice(1)
  }
  if (!value || value.includes('\0') || /^~(?:[\\/]|$)/.test(value)) return null
  const rawSegments = value.split(/[\\/]/)
  const tail = rawSegments[rawSegments.length - 1]
  if (tail === '' || tail === '.' || tail === '..') return null
  let segments: string[]
  if (value.startsWith('/') || value.startsWith('\\') || DRIVE.test(value)) {
    const inside = insideProjectRoot(value, file.projectPath, platformForRoot(file.projectPath))
    if (inside === null) return null
    segments = inside.split(/[\\/]/)
  } else {
    segments = [...file.path.split('/').slice(0, -1), ...rawSegments]
  }
  const resolved: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment !== '..') resolved.push(segment)
    else if (resolved.pop() === undefined) return null
  }
  return resolved.length > 0 ? resolved.join('/') : null
}

/**
 * Resolves unique readable project image paths for the written image URLs collected from a
 * Markdown preview, grouping distinct raw `written` strings (such as `./cat.png?v=2` and
 * `./cat.png#cover`) that resolve to the same project file path so each file is read once.
 */
export function previewImageReadTargets(
  sources: readonly string[],
  preview: PreviewFile,
): ReadonlyMap<string, readonly string[]> {
  const targets = new Map<string, string[]>()
  for (const written of new Set(sources)) {
    const path = previewImagePath(written, preview)
    if (path === null || mediaKindOfName(path) !== 'image') continue
    const list = targets.get(path)
    if (list) list.push(written)
    else targets.set(path, [written])
  }
  return targets
}

/**
 * Classifies a parsed path reference against the project's loaded file/folder index as a file,
 * folder, or invalid reference.
 */
export function classifyProjectRef(
  ref: Pick<ParsedRef, 'path' | 'line' | 'absolute' | 'trailingSlash'> & {
    explicitRelative?: boolean
  },
  files:
    | (Pick<ProjectFiles, 'known' | 'knownFolders' | 'ignored' | 'ignoredFolders'> &
        Partial<
          Pick<
            ReplyProjectIndex,
            'normalizedKnown' | 'normalizedIgnored' | 'normalizedFolders' | 'truncated'
          >
        >)
    | undefined,
  folderReads: Readonly<Record<string, FolderRead>> | undefined,
  link: boolean,
  platform?: Platform,
  pathChecks?: Readonly<Record<string, ReplyPathCheck>>,
): 'file' | 'folder' | null {
  return (
    classifyReplyProjectRef(
      { ...ref, explicitRelative: ref.explicitRelative ?? false },
      files,
      folderReads,
      link,
      true,
      platform,
      pathChecks,
    )?.kind ?? null
  )
}

export interface ResolvedFileRefLookup {
  ref: (FileRef & { projectPath: string }) | null
  unindexedInlineRoots: string
  pendingLinkChecks: string
}

const EMPTY_FILE_REF_LOOKUP: ResolvedFileRefLookup = {
  ref: null,
  unindexedInlineRoots: '',
  pendingLinkChecks: '',
}

/** Purely resolves `text` against a shared `FileRefsSnapshot` with zero store subscriptions. */
export function resolveFileRefInSnapshot(
  text: string | null,
  link: boolean,
  snapshot: FileRefsSnapshot,
): ResolvedFileRefLookup {
  const { projectPath, roots, grantedRoots, byProject, folderReads, linkChecks, platformForRoot } =
    snapshot
  if (!text || (roots.length === 0 && (!grantedRoots || grantedRoots.length === 0))) {
    return EMPTY_FILE_REF_LOOKUP
  }
  const candidates = collectReplyFileCandidates({
    text,
    workspaceRoots: roots,
    grantedRoots: grantedRoots ?? undefined,
    link,
    platformForRoot,
  })
  if (candidates.length === 0) return EMPTY_FILE_REF_LOOKUP

  const primaryRoot = projectPath ?? roots[0]
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!
    const allowUnindexed =
      candidate.source === 'workspace' && i === 0 && candidate.root === primaryRoot
    const result = classifyReplyProjectRef(
      candidate.ref,
      byProject[candidate.root],
      folderReads[candidate.root],
      link,
      allowUnindexed,
      candidate.platform,
      linkChecks[candidate.root],
    )
    if (result !== null) {
      if (!projectPath) return EMPTY_FILE_REF_LOOKUP
      const { ref, root, source } = candidate
      return {
        ref: {
          path: result.path,
          line: result.kind === 'folder' ? null : ref.line,
          ...(result.kind !== 'folder' && ref.endLine != null && { endLine: ref.endLine }),
          ...(result.kind === 'folder' && { folder: true }),
          ...(root !== projectPath && { root }),
          ...(source === 'bot_grant' && { granted: true }),
          projectPath,
        },
        unindexedInlineRoots: '',
        pendingLinkChecks: '',
      }
    }
  }

  if (!link) {
    let unindexedInlineRoots = ''
    for (const candidate of candidates) {
      if (candidate.source !== 'workspace') continue
      if (!byProject[candidate.root]) {
        unindexedInlineRoots = unindexedInlineRoots
          ? `${unindexedInlineRoots}\0${candidate.root}`
          : candidate.root
      }
    }
    return { ref: null, unindexedInlineRoots, pendingLinkChecks: '' }
  }

  let pendingLinkChecks = ''
  for (const candidate of candidates) {
    if (candidate.source !== 'workspace') continue
    if (!shouldVerifyReplyLink(candidate.ref)) continue
    if (lookupReplyPathCheck(linkChecks[candidate.root], candidate.ref.path, candidate.platform)) {
      continue
    }
    const entry = `${candidate.root}\x01${candidate.ref.path}\x01${candidate.platform ?? ''}`
    pendingLinkChecks = pendingLinkChecks ? `${pendingLinkChecks}\0${entry}` : entry
  }
  return { ref: null, unindexedInlineRoots: '', pendingLinkChecks }
}

/** Triggers lazy file indexing or on-demand link verification requested by a snapshot lookup. */
export function FileRefPendingEffect({
  unindexedInlineRoots,
  pendingLinkChecks,
}: {
  unindexedInlineRoots: string
  pendingLinkChecks: string
}) {
  useEffect(() => {
    if (unindexedInlineRoots) {
      for (const root of unindexedInlineRoots.split('\0')) {
        if (root) ensureFiles(root)
      }
    }
    if (pendingLinkChecks) {
      for (const entry of pendingLinkChecks.split('\0')) {
        const firstSep = entry.indexOf('\x01')
        const secondSep = entry.indexOf('\x01', firstSep + 1)
        if (firstSep <= 0 || secondSep <= firstSep + 1) continue
        const root = entry.slice(0, firstSep)
        const path = entry.slice(firstSep + 1, secondSep)
        const rawPlatform = entry.slice(secondSep + 1)
        const platform =
          rawPlatform === 'darwin' || rawPlatform === 'win32' || rawPlatform === 'linux'
            ? rawPlatform
            : undefined
        ensureLinkChecked(root, path, platform)
      }
    }
  }, [unindexedInlineRoots, pendingLinkChecks])
  return null
}

/** Fast syntactic pre-check for strings that can possibly resolve as outside/agent absolute paths. */
const OUTSIDE_OR_AGENT_PREFIX = /^(?:\/|~[\\/]|[a-z]:[\\/]|file:|%)/i

export function mightBeOutsideOrAgentPath(text: string | null): boolean {
  if (!text) return false
  return OUTSIDE_OR_AGENT_PREFIX.test(text.trim())
}

/**
 * The reference when it names one of the shown project's (or its added workspace folders', or for
 * absolute/`file://`/`~/` references, the session Bot's granted) files or folders, else null.
 * `link`: the text is a link's target, which also matches known project folders, gitignored
 * files/folders, explicit `./` paths, or full paths inside authorized roots even when the tracked
 * file list leaves them out (such as freshly generated files or build output).
 */
export function useFileRef(
  text: string | null,
  link = false,
): (FileRef & { projectPath: string }) | null {
  const projectPath = useContext(ProjectPathContext)
  const workspaceFolders = useContext(WorkspaceFoldersContext)
  const botGrantedFolders = useContext(BotGrantedFoldersContext)
  const primaryHostId = projectPath ? hostOfPath(projectPath) : null
  const primaryRemotePlatform = useHostPlatformsStore((s) => hostPlatformById(s, primaryHostId))

  const roots =
    workspaceFolders && workspaceFolders.length > 0
      ? projectPath && workspaceFolders[0] !== projectPath
        ? [projectPath, ...workspaceFolders.filter((root) => root !== projectPath)]
        : workspaceFolders
      : projectPath
        ? [projectPath]
        : []

  const candidates =
    text && (roots.length > 0 || (botGrantedFolders && botGrantedFolders.length > 0))
      ? collectReplyFileCandidates({
          text,
          workspaceRoots: roots,
          grantedRoots: botGrantedFolders ?? undefined,
          link,
          platformForRoot: (root) => {
            const rootHostId = hostOfPath(root)
            if (rootHostId === null) return localHostPlatform()
            if (rootHostId === primaryHostId) return primaryRemotePlatform
            return hostPlatformById(useHostPlatformsStore.getState(), rootHostId)
          },
        })
      : []

  // Single primitive-tagged selector covering match resolution, unindexed inline-code root loads,
  // and on-demand link verification (mutually exclusive states) to keep Zustand subscriptions at 1.
  const resolution = useFilesStore((s): string | null => {
    if (candidates.length === 0) return null
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]!
      const allowUnindexed =
        candidate.source === 'workspace' && i === 0 && candidate.root === (projectPath ?? roots[0])
      const result = classifyReplyProjectRef(
        candidate.ref,
        s.byProject[candidate.root],
        s.folderReads[candidate.root],
        link,
        allowUnindexed,
        candidate.platform,
        s.linkChecks[candidate.root],
      )
      if (result !== null) return `m\0${i}\0${result.kind}\0${result.path}`
    }
    if (!link) {
      let out = ''
      for (const candidate of candidates) {
        if (candidate.source !== 'workspace') continue
        if (!s.byProject[candidate.root]) {
          out = out ? `${out}\0${candidate.root}` : candidate.root
        }
      }
      return out ? `u\0${out}` : null
    }
    let out = ''
    for (const candidate of candidates) {
      if (candidate.source !== 'workspace') continue
      if (!shouldVerifyReplyLink(candidate.ref)) continue
      if (
        lookupReplyPathCheck(s.linkChecks[candidate.root], candidate.ref.path, candidate.platform)
      ) {
        continue
      }
      const entry = `${candidate.root}\x01${candidate.ref.path}\x01${candidate.platform ?? ''}`
      out = out ? `${out}\0${entry}` : entry
    }
    return out ? `p\0${out}` : null
  })

  const matched = resolution !== null && resolution.startsWith('m\0') ? resolution.slice(2) : null
  const unindexedInlineRoots =
    resolution !== null && resolution.startsWith('u\0') ? resolution.slice(2) : ''
  const pendingLinkChecks =
    resolution !== null && resolution.startsWith('p\0') ? resolution.slice(2) : ''

  useEffect(() => {
    if (!unindexedInlineRoots) return
    for (const root of unindexedInlineRoots.split('\0')) {
      if (root) ensureFiles(root)
    }
  }, [unindexedInlineRoots])

  useEffect(() => {
    if (!pendingLinkChecks) return
    for (const entry of pendingLinkChecks.split('\0')) {
      const firstSep = entry.indexOf('\x01')
      const secondSep = entry.indexOf('\x01', firstSep + 1)
      if (firstSep <= 0 || secondSep <= firstSep + 1) continue
      const root = entry.slice(0, firstSep)
      const path = entry.slice(firstSep + 1, secondSep)
      const rawPlatform = entry.slice(secondSep + 1)
      const platform =
        rawPlatform === 'darwin' || rawPlatform === 'win32' || rawPlatform === 'linux'
          ? rawPlatform
          : undefined
      ensureLinkChecked(root, path, platform)
    }
  }, [pendingLinkChecks])

  if (!projectPath || matched === null) return null
  const firstSep = matched.indexOf('\0')
  const secondSep = matched.indexOf('\0', firstSep + 1)
  const index = Number(matched.slice(0, firstSep))
  const kind = matched.slice(firstSep + 1, secondSep) as 'file' | 'folder'
  const resolvedPath = matched.slice(secondSep + 1)
  const candidate = candidates[index]
  if (!candidate) return null
  const { ref, root, source } = candidate
  return {
    path: resolvedPath,
    line: kind === 'folder' ? null : ref.line,
    ...(kind !== 'folder' && ref.endLine != null && { endLine: ref.endLine }),
    ...(kind === 'folder' && { folder: true }),
    ...(root !== projectPath && { root }),
    ...(source === 'bot_grant' && { granted: true }),
    projectPath,
  }
}

/** A file or folder the session's agent keeps in its own folder, outside the project, as a reply links it. */
export interface AgentFileRef {
  /** Absolute on the agent's host, with `/` between segments. */
  path: string
  line: number | null
  endLine?: number | null
  /** Whether this reference targets a folder. */
  folder?: boolean
  projectPath: string
  sessionId: string
  agentId: AgentId
}

/**
 * A reference's absolute path when it lies in `folder`, the session agent's own, else null. Only
 * an absolute path, in-folder `~/` path, or a `file:` URI names one; the host checks where it really is.
 */
export function agentFileRef(text: string, folder: string, platform?: Platform): FileRef | null {
  const value = text.trim()
  const uri = FILE_URI.test(value)
  if (!uri && !ABSOLUTE.test(value) && !TILDE_HOME.test(value)) return null
  // With `/` on every host, which Windows takes too, so the name is the part after the last one.
  const root = folder.replace(/\\/g, '/').replace(/\/+$/, '')
  const ref = parseFileRef(uri ? value : value.replace(/\\/g, '/'), root, true, platform)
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
  const hostId = projectPath ? hostOfPath(projectPath) : null
  const remotePlatform = useHostPlatformsStore((s) => hostPlatformById(s, hostId))
  const agentId = useSessionsStore((s) => (sessionId ? s.byId[sessionId]?.agentId : null) ?? null)
  const trimmed = text?.trim() ?? ''
  const named =
    trimmed !== '' && (FILE_URI.test(trimmed) || ABSOLUTE.test(trimmed) || TILDE_HOME.test(trimmed))
  const key = named && sessionId && agentId ? agentFolderKey(sessionId, agentId) : null
  const folder = useFilesStore((s) => (key ? s.agentFolders[key] : undefined))
  useEffect(() => {
    if (key && folder === undefined) ensureAgentFolder(sessionId!, agentId!)
  }, [key, folder, sessionId, agentId])
  if (!folder || !text || !projectPath || !sessionId || !agentId) return null
  const platform = hostId === null ? localHostPlatform() : remotePlatform
  const ref = agentFileRef(text, folder, platform)
  return ref && { ...ref, projectPath, sessionId, agentId }
}

/** An existing file or folder outside the session's folders: it can be located, never opened. */
export interface OutsideFile {
  /** Absolute on the session's host, as that host writes it. */
  path: string
  line: number | null
  endLine: number | null
  folder: boolean
  /** Whether the session runs on another computer, whose files this one cannot show. */
  remote: boolean
}

/**
 * The reference when an agent's reply in a regular session names a file or folder that exists
 * outside the session's folders, else null. A Bot's sessions keep to the folders it was granted.
 */
export function useOutsideFile(text: string | null, link = false): OutsideFile | null {
  const projectPath = useContext(ProjectPathContext)
  const workspaceFolders = useContext(WorkspaceFoldersContext)
  const replySession = useContext(ReplyContext)
  const regular = useSessionsStore((s) => {
    const summary = replySession ? s.byId[replySession] : undefined
    return summary !== undefined && !summary.bot
  })
  const hostId = projectPath ? hostOfPath(projectPath) : null
  const remotePlatform = useHostPlatformsStore((s) => hostPlatformById(s, hostId))
  const platform = hostId === null ? localHostPlatform() : remotePlatform
  const roots = projectPath ? [projectPath, ...(workspaceFolders ?? [])] : []
  const ref =
    text !== null && projectPath && regular
      ? parseOutsideFileRef(text, roots, link, platform)
      : null
  const path = ref?.path ?? null
  const found = useOutsideFilesStore((s) =>
    path === null ? undefined : s.found[outsideFileKey(hostId, path)],
  )
  useEffect(() => {
    if (path !== null && projectPath) return ensureOutsideFile(projectPath, path)
  }, [projectPath, path])
  if (!ref || !found || roots.some((root) => isPathInRoot(found.path, root, platform))) return null
  const folder = found.kind === 'folder'
  return {
    path: found.path,
    line: folder ? null : ref.line,
    endLine: folder ? null : ref.endLine,
    folder,
    remote: hostId !== null || window.kettu.client === 'web',
  }
}
