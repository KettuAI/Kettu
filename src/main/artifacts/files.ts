// What the user does with an artifact's files: open them in the browser, export them, or import a
// file or folder.

import { createHash } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rm, type FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, type BrowserWindow, dialog, shell } from 'electron'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import { CANVAS_FILE } from '@shared/canvas-doc'
import { isImagePath } from '@shared/artifact-document'
import {
  type ArtifactExportFormat,
  type ArtifactTypeInfo,
  EXPORT_EXTENSIONS,
  type ExportedFile,
  isExportFormat,
  VIEWER_ENTRIES,
} from '@shared/artifact-types'
import {
  type ArtifactImportKind,
  type ArtifactImportResult,
  parseArtifactRef,
} from '@shared/artifacts'
import type {
  ArtifactContentFile,
  ArtifactContentResult,
  ArtifactEmbeddedDiagramsResult,
} from '@shared/host-control'
import { safeName } from '@shared/file-name'
import type { Platform } from '@shared/platform'
import { PortRequestError } from '@shared/port-rpc'
import { copyExportFileAtomic, type ExportFileHandle, writeExportFileAtomic } from '../export-write'
import { t } from '../i18n'
import {
  canvasExportOf,
  writeArtifactFolder,
  type WriteArtifactFolderDeps,
  writeExportFolder,
} from './overview'
import { isInside, isStored } from './protocol'

const MAX_PROJECT_CHARS = 4_096
const COPY_BUFFER_BYTES = 256 * 1024
const CHMOD_UNSUPPORTED: ReadonlySet<string> = new Set([
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EINVAL',
  'ENOSYS',
])
const HTML_FILTER = { name: 'HTML', extensions: ['html', 'htm'] }
const SHEET_FILTER = { name: 'Excel, CSV', extensions: ['xlsx', 'csv'] }
const SLIDES_FILTER = { name: 'PowerPoint', extensions: ['pptx'] }
const IMPORT_FILTER = {
  name: 'HTML, Excel, CSV, PowerPoint',
  extensions: ['html', 'htm', 'xlsx', 'csv', 'pptx'],
}

/** Raised when an open-external/reveal staging directory or target fails symlink, ownership, or permission checks. */
export class UnsafeArtifactStagingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeArtifactStagingError'
  }
}

interface StagingSecurityOptions {
  platform: Platform
  expectedUid?: number
}

function currentPlatform(): Platform {
  if (process.platform === 'win32') return 'win32'
  if (process.platform === 'darwin') return 'darwin'
  return 'linux'
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? ''
}

function isNoFollowErrno(error: unknown): boolean {
  const code = errorCode(error)
  return code === 'ELOOP' || code === 'EMLINK'
}

function noFollowFlag(platform: Platform): number {
  return platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number'
    ? fsConstants.O_NOFOLLOW
    : 0
}

function resolveExpectedPosixUid(options: StagingSecurityOptions): number | undefined {
  if (options.platform === 'win32') return undefined
  if (options.expectedUid !== undefined) return options.expectedUid
  return typeof process.getuid === 'function' ? process.getuid() : undefined
}

/**
 * Ensures `dir` exists as a non-symlink directory owned by the current user and not group- or
 * world-writable on POSIX. Owner-only-writable directories with permissive read/execute bits
 * (e.g. `0755`) are tightened to owner-only permissions (`mode & 0o700`) and re-verified.
 */
export async function ensurePrivateStagingDir(
  dir: string,
  options: { platform?: Platform; expectedUid?: number } = {},
): Promise<void> {
  const security: StagingSecurityOptions = {
    platform: options.platform ?? currentPlatform(),
    ...(options.expectedUid !== undefined ? { expectedUid: options.expectedUid } : {}),
  }
  const expectedUid = resolveExpectedPosixUid(security)
  let st: Stats | null = null
  try {
    st = await lstat(dir)
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }

  if (!st) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    st = await lstat(dir)
  }

  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new UnsafeArtifactStagingError(
      `Unsafe artifact staging directory (must be a non-symlink directory): ${dir}`,
    )
  }

  if (security.platform !== 'win32') {
    if (expectedUid !== undefined && st.uid !== expectedUid) {
      throw new UnsafeArtifactStagingError(
        `Unsafe artifact staging directory (unexpected owner): ${dir}`,
      )
    }
    if ((st.mode & 0o022) !== 0) {
      throw new UnsafeArtifactStagingError(
        `Unsafe artifact staging directory (group/world-writable mode ${(st.mode & 0o777).toString(8)}): ${dir}`,
      )
    }
    if ((st.mode & 0o077) !== 0) {
      await chmod(dir, st.mode & 0o700)
      const verified = await lstat(dir)
      if (
        verified.isSymbolicLink() ||
        !verified.isDirectory() ||
        (expectedUid !== undefined && verified.uid !== expectedUid) ||
        (verified.mode & 0o077) !== 0
      ) {
        throw new UnsafeArtifactStagingError(
          `Unsafe artifact staging directory after permission tighten: ${dir}`,
        )
      }
    }
  }
}

async function inspectExistingStagedEntry(
  entryPath: string,
  expectedKind: 'file' | 'dir',
  options: StagingSecurityOptions,
): Promise<Stats | null> {
  let st: Stats
  try {
    st = await lstat(entryPath)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
  if (st.isSymbolicLink()) {
    throw new UnsafeArtifactStagingError(`Refusing symlink artifact staging path: ${entryPath}`)
  }
  const kindOk = expectedKind === 'file' ? st.isFile() : st.isDirectory()
  if (!kindOk) {
    throw new UnsafeArtifactStagingError(
      `Refusing non-${expectedKind === 'file' ? 'regular' : 'directory'} artifact staging path: ${entryPath}`,
    )
  }
  const expectedUid = resolveExpectedPosixUid(options)
  if (options.platform !== 'win32') {
    if (expectedUid !== undefined && st.uid !== expectedUid) {
      throw new UnsafeArtifactStagingError(
        `Refusing artifact staging path owned by unexpected user: ${entryPath}`,
      )
    }
    if (expectedKind === 'dir' && (st.mode & 0o022) !== 0) {
      throw new UnsafeArtifactStagingError(
        `Refusing group/world-writable artifact staging folder: ${entryPath}`,
      )
    }
  }
  return st
}

async function assertSafeExistingStagedTree(
  dir: string,
  options: StagingSecurityOptions,
): Promise<boolean> {
  const rootStat = await inspectExistingStagedEntry(dir, 'dir', options)
  if (!rootStat) return false
  const expectedUid = resolveExpectedPosixUid(options)
  const queue = [dir]
  while (queue.length > 0) {
    const current = queue.pop()!
    const entries = await readdir(current)
    for (const name of entries) {
      const full = path.join(current, name)
      let st: Stats
      try {
        st = await lstat(full)
      } catch (error) {
        if (errorCode(error) === 'ENOENT') continue
        throw error
      }
      if (st.isSymbolicLink()) {
        throw new UnsafeArtifactStagingError(
          `Refusing symlink inside artifact staging folder: ${full}`,
        )
      }
      if (options.platform !== 'win32' && expectedUid !== undefined && st.uid !== expectedUid) {
        throw new UnsafeArtifactStagingError(
          `Refusing foreign-owned entry inside artifact staging folder: ${full}`,
        )
      }
      if (st.isDirectory()) {
        if (options.platform !== 'win32' && (st.mode & 0o022) !== 0) {
          throw new UnsafeArtifactStagingError(
            `Refusing group/world-writable subfolder inside artifact staging folder: ${full}`,
          )
        }
        queue.push(full)
      } else if (!st.isFile()) {
        throw new UnsafeArtifactStagingError(
          `Refusing non-regular entry inside artifact staging folder: ${full}`,
        )
      }
    }
  }
  return true
}

/**
 * Copies `sourcePath` into `targetPath` without following symlinks (`lstat` pre-check, POSIX
 * `O_NOFOLLOW`, and post-open `fstat` regular-file/owner verification before truncating).
 */
async function copyStagedFileNoFollow(
  sourcePath: string,
  targetPath: string,
  options: StagingSecurityOptions,
): Promise<void> {
  await inspectExistingStagedEntry(targetPath, 'file', options)
  const expectedUid = resolveExpectedPosixUid(options)
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | noFollowFlag(options.platform)

  const srcHandle = await open(sourcePath, fsConstants.O_RDONLY)
  let dstHandle: FileHandle | null = null
  try {
    try {
      dstHandle = await open(targetPath, flags, 0o600)
    } catch (error) {
      if (isNoFollowErrno(error)) {
        throw new UnsafeArtifactStagingError(
          `Refusing symlink artifact staging target: ${targetPath}`,
        )
      }
      throw error
    }
    const st = await dstHandle.stat()
    if (
      !st.isFile() ||
      (options.platform !== 'win32' && expectedUid !== undefined && st.uid !== expectedUid)
    ) {
      throw new UnsafeArtifactStagingError(
        `Refusing unsafe opened artifact staging file: ${targetPath}`,
      )
    }
    if (options.platform !== 'win32' && (st.mode & 0o777) !== 0o600) {
      await dstHandle.chmod(0o600).catch((err) => {
        if (!CHMOD_UNSUPPORTED.has(errorCode(err))) throw err
      })
    }
    await dstHandle.truncate(0)
    const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES)
    let offset = 0
    for (;;) {
      const { bytesRead } = await srcHandle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      let written = 0
      while (written < bytesRead) {
        const { bytesWritten } = await dstHandle.write(
          buffer,
          written,
          bytesRead - written,
          offset + written,
        )
        if (
          !Number.isInteger(bytesWritten) ||
          bytesWritten <= 0 ||
          bytesWritten > bytesRead - written
        ) {
          throw new Error(
            `Short write while staging artifact file (${bytesRead - written} bytes remaining)`,
          )
        }
        written += bytesWritten
      }
      offset += written
    }
  } finally {
    if (dstHandle) await dstHandle.close().catch(() => {})
    await srcHandle.close().catch(() => {})
  }
}

function stagedFolderDeps(options: StagingSecurityOptions): WriteArtifactFolderDeps {
  const expectedUid = resolveExpectedPosixUid(options)
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag(options.platform)
  return {
    platform: options.platform,
    mkdir: (dirPath) => mkdir(dirPath, { mode: 0o700 }),
    stat: async (dirPath) => {
      const st = await lstat(dirPath)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new UnsafeArtifactStagingError(
          `Refusing symlink or non-directory artifact staging folder: ${dirPath}`,
        )
      }
      if (options.platform !== 'win32') {
        if (expectedUid !== undefined && st.uid !== expectedUid) {
          throw new UnsafeArtifactStagingError(
            `Refusing artifact staging folder owned by unexpected user: ${dirPath}`,
          )
        }
        if ((st.mode & 0o022) !== 0) {
          throw new UnsafeArtifactStagingError(
            `Refusing group/world-writable artifact staging folder: ${dirPath}`,
          )
        }
      }
      return st
    },
    openWrite: async (filePath) => {
      let handle: FileHandle
      try {
        handle = await open(filePath, flags, 0o600)
      } catch (error) {
        if (isNoFollowErrno(error)) {
          throw new UnsafeArtifactStagingError(
            `Refusing symlink artifact staging target: ${filePath}`,
          )
        }
        throw error
      }
      try {
        const st = await handle.stat()
        if (
          !st.isFile() ||
          (options.platform !== 'win32' && expectedUid !== undefined && st.uid !== expectedUid)
        ) {
          throw new UnsafeArtifactStagingError(
            `Refusing unsafe opened artifact staging file: ${filePath}`,
          )
        }
        if (options.platform !== 'win32' && (st.mode & 0o777) !== 0o600) {
          await handle.chmod(0o600).catch((err) => {
            if (!CHMOD_UNSUPPORTED.has(errorCode(err))) throw err
          })
        }
        return handle as unknown as ExportFileHandle
      } catch (error) {
        await handle.close().catch(() => {})
        throw error
      }
    },
  }
}

/** An artifact's reference and a version number from the renderer, checked. */
export function parseVersion(id: unknown, version: unknown): { id: string; version: number } {
  if (typeof id !== 'string' || !parseArtifactRef(id)) {
    throw new PortRequestError({ code: 'invalid_params', message: 'Not an artifact id' })
  }
  if (!Number.isSafeInteger(version) || (version as number) < 1) {
    throw new PortRequestError({ code: 'invalid_params', message: 'Not a version' })
  }
  return { id, version: version as number }
}

/**
 * Verifies that `found` can be printed to PDF: either a typed version whose type supports PDF and
 * has a viewer in this build, or an untyped HTML page with `index.html` (excluding canvases) whose
 * files stay inside artifact storage. Throws a classified `PortRequestError` otherwise.
 */
export function assertPdfPrintable(
  found: ArtifactContentResult,
  isStoredFile: (file: string) => boolean,
): Extract<ArtifactContentResult, { kind: 'found' }> {
  if (found.kind === 'failed') {
    throw new PortRequestError({
      code: 'unavailable',
      message: t('artifacts.hostSilent'),
      log: 'Agent host did not answer artifact content request',
    })
  }
  if (found.kind === 'not_found') {
    throw new PortRequestError({
      code: 'not_found',
      message: t('artifacts.notFound'),
      log: 'Artifact version not found',
    })
  }
  if (found.type) {
    if (
      !isExportFormat(found.type.name, 'pdf') ||
      !VIEWER_ENTRIES[found.type.name]?.[found.type.format]
    ) {
      throw new PortRequestError({
        code: 'unsupported',
        message: t('artifacts.pdfUnsupported'),
        log: `Artifact type "${found.type.name}" (format ${found.type.format}) does not support PDF export`,
      })
    }
    return found
  }
  const hasCanvas = found.files.some((file) => file.path === CANVAS_FILE)
  const hasEntry = found.files.some((file) => file.path === ARTIFACT_ENTRY)
  if (hasCanvas || !hasEntry) {
    throw new PortRequestError({
      code: 'unsupported',
      message: t('artifacts.pdfUnsupported'),
      log: hasCanvas
        ? 'Canvas artifacts do not support PDF export'
        : 'Artifact has no printable index.html entry',
    })
  }
  if (!found.files.every((file) => isStoredFile(file.file))) {
    throw new PortRequestError({
      code: 'not_found',
      message: t('artifacts.notFound'),
      log: 'Artifact files are outside content storage',
    })
  }
  return found
}

/**
 * Safe file or folder base name under `tempDir` for an exported copy of a version. Local artifacts
 * keep `<id>-v<version>`; remote refs (`<hostId>:art_<ulid>`) carry a literal colon that Windows
 * rejects for folders and treats as an NTFS Alternate Data Stream for files, so remote copies use a
 * deterministic SHA-256 name that isolates hosts even when they share an artifact id.
 */
export function copyOutName(id: string, version: number): string {
  const parsed = parseArtifactRef(id)
  if (parsed?.hostId) {
    const digest = createHash('sha256')
      .update(`${parsed.hostId}\0${parsed.id}\0${version}`, 'utf8')
      .digest('hex')
      .slice(0, 32)
    return `remote-${digest}-v${version}`
  }
  const base = parsed ? parsed.id : safeName(id, 'artifact')
  return `${base}-v${version}`
}

/**
 * Where each of a version's files goes under `folder`: the paths the host stored, which have no
 * `..` or root, checked again so none lands outside.
 */
export function placed(
  folder: string,
  files: readonly Pick<ArtifactContentFile, 'path'>[],
): string[] {
  return files.map((file) => {
    const target = path.join(folder, ...file.path.split('/'))
    if (!isInside(folder, target))
      throw new Error(`Refused a path outside the folder: ${file.path}`)
    return target
  })
}

/** Copies a version's files into `folder`, making the folders they need. */
async function copyInto(
  folder: string,
  files: readonly ArtifactContentFile[],
  canvasExport: Awaited<ReturnType<typeof canvasExportOf>>,
  deps?: WriteArtifactFolderDeps,
): Promise<void> {
  await writeArtifactFolder(folder, files, canvasExport, deps)
}

export interface ArtifactFilesDeps {
  content(id: string, version: number | null): Promise<ArtifactContentResult>
  /** Puts every file of a version where `content` places it, as `ArtifactSource.ready` does. */
  ready?(id: string, version: number, paths: readonly string[] | null): Promise<void>
  /** `artifacts/content/` in the data folder, where the bytes of every file lie. */
  contentDir: string
  /** Where the files main fetched from other hosts lie. */
  remoteDir?: string
  /** Has the host make an artifact of a file or folder, in a project, or No project when null. */
  importFile(path: string, project: string | null): Promise<NonNullable<ArtifactImportResult>>
  /** Where the copies for the browser go. Defaults to a private per-instance `mkdtemp` folder. */
  tempDir?: string
  /** Override expected POSIX UID for staging directory ownership verification (defaults to `process.getuid()`). */
  expectedUid?: number
  /** Checks whether a Markdown export also includes rendered embedded diagrams. */
  embeddedDiagrams?(id: string, version: number | null): Promise<ArtifactEmbeddedDiagramsResult>
}

interface FoundVersion {
  id: string
  version: number
  title: string
  files: ArtifactContentFile[]
}

export class ArtifactFiles {
  private readonly configuredTempDir: string | undefined
  private allocatedTempDir: Promise<string> | null = null

  constructor(private readonly deps: ArtifactFilesDeps) {
    this.configuredTempDir = deps.tempDir
  }

  private securityOptions(): StagingSecurityOptions {
    return {
      platform: currentPlatform(),
      ...(this.deps.expectedUid !== undefined ? { expectedUid: this.deps.expectedUid } : {}),
    }
  }

  /**
   * Resolves and verifies the private per-user staging directory. Uses `deps.tempDir` when
   * configured, or lazily allocates an unguessable `0700` `mkdtemp` directory per instance.
   */
  private async resolveStagingDir(): Promise<string> {
    const security = this.securityOptions()
    if (this.configuredTempDir !== undefined) {
      await ensurePrivateStagingDir(this.configuredTempDir, security)
      return this.configuredTempDir
    }
    if (this.allocatedTempDir !== null) {
      const existing = await this.allocatedTempDir
      try {
        await lstat(existing)
        await ensurePrivateStagingDir(existing, security)
        return existing
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error
        this.allocatedTempDir = null
      }
    }
    const pending = (async () => {
      const created = await mkdtemp(path.join(os.tmpdir(), 'kettu-artifacts-'))
      try {
        await ensurePrivateStagingDir(created, security)
        return created
      } catch (error) {
        await rm(created, { recursive: true, force: true }).catch(() => {})
        throw error
      }
    })()
    this.allocatedTempDir = pending
    try {
      return await pending
    } catch (error) {
      if (this.allocatedTempDir === pending) this.allocatedTempDir = null
      throw error
    }
  }

  /**
   * `artifact:open-external`: a copy of the version in a private per-user staging folder, opened;
   * a version of several files in a folder of its own.
   */
  async openExternal(id: unknown, version: unknown): Promise<void> {
    await shell.openExternal(pathToFileURL(await this.copyOut(id, version)).href)
  }

  /**
   * `artifact:reveal`: the same copy as `openExternal` makes, selected in the file manager and
   * never run.
   */
  async reveal(id: unknown, version: unknown): Promise<void> {
    shell.showItemInFolder(await this.copyOut(id, version))
  }

  /** Copies the version's files into the private staging folder; returns the page that opens it. */
  private async copyOut(id: unknown, version: unknown): Promise<string> {
    const found = await this.find(id, version)
    const security = this.securityOptions()
    const stagingDir = await this.resolveStagingDir()
    const name = copyOutName(found.id, found.version)
    const canvasExport = await canvasExportOf(found.files, found.title)
    let page: string
    if (found.files.length === 1 && !canvasExport) {
      page = path.join(stagingDir, `${name}.html`)
      if (!isInside(stagingDir, page)) {
        throw new Error(`Refused a path outside the temporary folder: ${name}`)
      }
      await copyStagedFileNoFollow(found.files[0]!.file, page, security)
    } else {
      const folder = path.join(stagingDir, name)
      if (!isInside(stagingDir, folder)) {
        throw new Error(`Refused a path outside the temporary folder: ${name}`)
      }
      const existed = await assertSafeExistingStagedTree(folder, security)
      if (existed) {
        await rm(folder, { recursive: true, force: true })
      }
      await mkdir(folder, { mode: 0o700 })
      try {
        await ensurePrivateStagingDir(folder, security)
        await copyInto(folder, found.files, canvasExport, stagedFolderDeps(security))
        page = path.join(folder, ARTIFACT_ENTRY)
        const entryStat = await inspectExistingStagedEntry(page, 'file', security)
        if (!entryStat) {
          throw new UnsafeArtifactStagingError(`Missing staged artifact entry file: ${page}`)
        }
      } catch (error) {
        if (!(error instanceof UnsafeArtifactStagingError)) {
          await rm(folder, { recursive: true, force: true }).catch(() => {})
        }
        throw error
      }
    }
    return page
  }

  /**
   * `artifact:export`: the version's files, as stored, where the save dialog says: one HTML file,
   * or a folder for a version of several. The path written; false when the user cancelled.
   */
  async export(
    window: BrowserWindow | null,
    id: unknown,
    version: unknown,
  ): Promise<string | false> {
    const found = await this.find(id, version)
    const canvasExport = await canvasExportOf(found.files, found.title)
    const single = found.files.length === 1 && !canvasExport
    const name = safeName(found.title, found.id)
    const options: Electron.SaveDialogOptions = single
      ? {
          defaultPath: path.join(app.getPath('downloads'), `${name}.html`),
          filters: [HTML_FILTER],
        }
      : {
          defaultPath: path.join(app.getPath('downloads'), name),
          properties: ['createDirectory', 'showOverwriteConfirmation'],
        }
    const result = window
      ? await dialog.showSaveDialog(window, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return false
    if (single) await copyExportFileAtomic(found.files[0]!.file, result.filePath)
    else {
      await copyInto(result.filePath, found.files, canvasExport)
    }
    return result.filePath
  }

  /**
   * `artifact:export-as`: a typed version in one of its type's formats, or a printable HTML page
   * as PDF, `make` converting it once the user chose where: one file, or a folder for Markdown
   * with pictures. The path written; false when cancelled.
   */
  async exportAs(
    window: BrowserWindow | null,
    id: unknown,
    version: unknown,
    format: unknown,
    make: (
      wanted: { id: string; version: number },
      type: ArtifactTypeInfo | null,
      format: ArtifactExportFormat,
    ) => Promise<ExportedFile[]>,
  ): Promise<string | false> {
    const wanted = parseVersion(id, version)
    const found = await this.deps.content(wanted.id, wanted.version)
    let resolved: Extract<ArtifactContentResult, { kind: 'found' }>
    let checkedFormat: ArtifactExportFormat
    if (format === 'pdf') {
      resolved = assertPdfPrintable(found, (file) => isStored(this.deps, wanted.id, file))
      checkedFormat = 'pdf'
    } else {
      if (found.kind === 'failed') {
        throw new PortRequestError({
          code: 'unavailable',
          message: t('artifacts.hostSilent'),
          log: 'Agent host did not answer artifact content request',
        })
      }
      if (found.kind === 'not_found') {
        throw new PortRequestError({
          code: 'not_found',
          message: t('artifacts.notFound'),
          log: 'Artifact version not found',
        })
      }
      if (!found.type || !isExportFormat(found.type.name, format)) {
        throw new PortRequestError({
          code: 'unsupported',
          message: 'Not a format this type exports to',
        })
      }
      resolved = found
      checkedFormat = format
    }
    const type = resolved.type ?? null
    const name = safeName(resolved.title, wanted.id)
    let hasDiagrams = false
    if (checkedFormat === 'md' && type?.name === 'document' && this.deps.embeddedDiagrams) {
      const embedded = await this.deps.embeddedDiagrams(wanted.id, wanted.version).catch(() => null)
      hasDiagrams = embedded?.kind === 'resolved' && embedded.resolved.svgs.length > 0
    }
    const folder =
      checkedFormat === 'md' &&
      (resolved.files.some((file) => isImagePath(file.path)) || hasDiagrams)
    const extension = EXPORT_EXTENSIONS[checkedFormat]
    const options: Electron.SaveDialogOptions = folder
      ? {
          defaultPath: path.join(app.getPath('downloads'), name),
          properties: ['createDirectory', 'showOverwriteConfirmation'],
        }
      : {
          defaultPath: path.join(app.getPath('downloads'), `${name}.${extension}`),
          filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
        }
    const result = window
      ? await dialog.showSaveDialog(window, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return false
    const files = await make(wanted, type, checkedFormat)
    if (!folder) {
      await writeExportFileAtomic(result.filePath, files[0]!.bytes)
      return result.filePath
    }
    await writeExportFolder(
      result.filePath,
      files.map((file) => ({ path: file.path, data: file.bytes })),
    )
    return result.filePath
  }

  /**
   * `artifact:import`: asks for one HTML, Excel, CSV or PowerPoint file or for a folder with an `index.html`;
   * the host reads it, so the renderer names no path.
   */
  async import(
    window: BrowserWindow | null,
    project: unknown,
    kind: unknown,
  ): Promise<ArtifactImportResult> {
    if (project !== null) {
      if (typeof project !== 'string' || project.length < 1 || project.length > MAX_PROJECT_CHARS) {
        throw new Error('Not a project')
      }
    }
    if (kind !== 'file' && kind !== 'folder') throw new Error('Not a kind of import')
    const options: Electron.OpenDialogOptions =
      (kind as ArtifactImportKind) === 'file'
        ? {
            properties: ['openFile', 'dontAddToRecent'],
            filters: [IMPORT_FILTER, HTML_FILTER, SHEET_FILTER, SLIDES_FILTER],
          }
        : { properties: ['openDirectory', 'dontAddToRecent'] }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    const [chosen] = result.filePaths
    if (result.canceled || !chosen) return null
    return this.deps.importFile(chosen, project)
  }

  private async find(id: unknown, version: unknown): Promise<FoundVersion> {
    const wanted = parseVersion(id, version)
    const found = await this.deps.content(wanted.id, wanted.version)
    if (found.kind === 'failed') throw new Error(t('artifacts.hostSilent'))
    if (
      found.kind === 'not_found' ||
      !found.files.some((file) => file.path === ARTIFACT_ENTRY || file.path === CANVAS_FILE) ||
      !found.files.every((file) => isStored(this.deps, wanted.id, file.file))
    ) {
      throw new Error(t('artifacts.notFound'))
    }
    await this.deps.ready?.(wanted.id, found.version, null)
    return { ...wanted, title: found.title, files: found.files }
  }
}
