// The entry page a canvas document gets where its files leave Kettu: exported, opened in a browser
// or published. A version with its own standalone entry page (not a canvas frame) keeps it; when a
// canvas page itself is named `index.html`, that frame is remapped to a root-level sibling so the
// overview still opens at `index.html` and relative assets continue to resolve.

import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rmdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { ARTIFACT_ENTRY, artifactExportPathProblem } from '@shared/artifact-files'
import { CANVAS_FILE, parseCanvasDoc } from '@shared/canvas-doc'
import { planCanvasExport, type CanvasExportPlan } from '@shared/canvas-overview'
import type { ArtifactContentFile } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import type { ExportFileHandle, ExportReadHandle } from '../export-write'
import { locale, t } from '../i18n'
import { isInside } from './protocol'

export type { CanvasExportPlan }

const MAX_TEMP_ATTEMPTS = 8
const WIN_RENAME_RETRIES = 5
const WIN_RENAME_BASE_DELAY_MS = 20
const WRITE_CHUNK_BYTES = 4 * 1024 * 1024
const COPY_BUFFER_BYTES = 256 * 1024
const WIN_RENAME_TRANSIENT: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY'])
const CHMOD_UNSUPPORTED: ReadonlySet<string> = new Set([
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EINVAL',
  'ENOSYS',
])

export type ExportFolderEntry =
  { path: string; source: string } | { path: string; data: Uint8Array }

export interface WriteArtifactFolderDeps {
  platform?: Platform
  lstat?: (
    filePath: string,
  ) => Promise<Pick<Stats, 'isDirectory' | 'isFile' | 'isSymbolicLink' | 'mode'>>
  stat?: (filePath: string) => Promise<Pick<Stats, 'isDirectory' | 'isFile' | 'mode'>>
  mkdir?: (dirPath: string) => Promise<unknown>
  rmdir?: (dirPath: string) => Promise<void>
  openWrite?: (filePath: string, flags: string, mode?: number) => Promise<ExportFileHandle>
  openRead?: (filePath: string) => Promise<ExportReadHandle>
  rename?: (from: string, to: string) => Promise<void>
  unlink?: (filePath: string) => Promise<void>
  randomHex?: () => string
  sleep?: (ms: number) => Promise<void>
}

interface FolderOps {
  platform: Platform
  lstat: NonNullable<WriteArtifactFolderDeps['lstat']>
  stat: NonNullable<WriteArtifactFolderDeps['stat']>
  mkdir: NonNullable<WriteArtifactFolderDeps['mkdir']>
  rmdir: NonNullable<WriteArtifactFolderDeps['rmdir']>
  openWrite: NonNullable<WriteArtifactFolderDeps['openWrite']>
  openRead: NonNullable<WriteArtifactFolderDeps['openRead']>
  rename: NonNullable<WriteArtifactFolderDeps['rename']>
  unlink: NonNullable<WriteArtifactFolderDeps['unlink']>
  randomHex: NonNullable<WriteArtifactFolderDeps['randomHex']>
  sleep: NonNullable<WriteArtifactFolderDeps['sleep']>
}

function currentPlatform(): Platform {
  if (process.platform === 'win32') return 'win32'
  if (process.platform === 'darwin') return 'darwin'
  return 'linux'
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? ''
}

function isDirError(targetPath: string): NodeJS.ErrnoException {
  const error = new Error(
    `EISDIR: illegal operation on a directory, open '${targetPath}'`,
  ) as NodeJS.ErrnoException
  error.code = 'EISDIR'
  return error
}

function resolveOps(deps: WriteArtifactFolderDeps = {}): FolderOps {
  return {
    platform: deps.platform ?? currentPlatform(),
    lstat: deps.lstat ?? lstat,
    stat: deps.stat ?? stat,
    mkdir: deps.mkdir ?? ((dirPath) => mkdir(dirPath)),
    rmdir: deps.rmdir ?? rmdir,
    openWrite:
      deps.openWrite ??
      ((filePath, flags, mode) =>
        open(filePath, flags, mode) as unknown as Promise<ExportFileHandle>),
    openRead:
      deps.openRead ?? ((filePath) => open(filePath, 'r') as unknown as Promise<ExportReadHandle>),
    rename: deps.rename ?? rename,
    unlink: deps.unlink ?? unlink,
    randomHex: deps.randomHex ?? (() => randomBytes(8).toString('hex')),
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  }
}

function symlinkDirError(relDir: string): Error {
  return new Error(`Cannot export into "${relDir}": destination subfolder is a symbolic link`)
}

/**
 * Checks every already-existing directory segment strictly below `folder` with `lstat`,
 * rejecting symlinks (including Windows directory junctions) before touching disk. `folder`
 * itself may be a symlink chosen by the user.
 */
async function verifyParentDirsNoSymlinks(
  folder: string,
  planned: readonly { parentSegments: readonly string[] }[],
  ops: FolderOps,
): Promise<void> {
  const checkedDirs = new Set<string>()
  for (const { parentSegments } of planned) {
    let current = folder
    let relDir = ''
    for (const segment of parentSegments) {
      current = path.join(current, segment)
      relDir = relDir ? `${relDir}/${segment}` : segment
      if (checkedDirs.has(relDir)) continue
      try {
        const info = await ops.lstat(current)
        if (info.isSymbolicLink()) throw symlinkDirError(relDir)
        if (!info.isDirectory()) break
        checkedDirs.add(relDir)
      } catch (error) {
        if (errorCode(error) === 'ENOENT') break
        throw error
      }
    }
  }
}

/**
 * Creates the chosen export root `dir` (and missing ancestors above it), recording only
 * directories created by this call. An existing symlink to a directory is allowed for the root.
 */
async function ensureRootDirTracked(
  dir: string,
  createdDirs: string[],
  ops: FolderOps,
): Promise<void> {
  try {
    await ops.mkdir(dir)
    createdDirs.push(dir)
    return
  } catch (error) {
    const code = errorCode(error)
    if (code === 'EEXIST') {
      const info = await ops.stat(dir)
      if (!info.isDirectory()) throw error
      return
    }
    if (code === 'ENOENT') {
      const parent = path.dirname(dir)
      if (parent === dir) throw error
      await ensureRootDirTracked(parent, createdDirs, ops)
      try {
        await ops.mkdir(dir)
        createdDirs.push(dir)
        return
      } catch (retryError) {
        if (errorCode(retryError) === 'EEXIST') {
          const info = await ops.stat(dir)
          if (info.isDirectory()) return
        }
        throw retryError
      }
    }
    throw error
  }
}

/**
 * Creates each subdirectory segment strictly below `folder`, recording only directories created
 * by this call. Any pre-existing segment is verified with `lstat` so a symlink swapped in
 * mid-export is rejected rather than followed.
 */
async function ensureSubdirsTracked(
  folder: string,
  parentSegments: readonly string[],
  createdDirs: string[],
  ops: FolderOps,
): Promise<void> {
  let current = folder
  let relDir = ''
  for (const segment of parentSegments) {
    current = path.join(current, segment)
    relDir = relDir ? `${relDir}/${segment}` : segment
    try {
      await ops.mkdir(current)
      createdDirs.push(current)
    } catch (error) {
      if (errorCode(error) === 'EEXIST') {
        const info = await ops.lstat(current)
        if (info.isSymbolicLink()) throw symlinkDirError(relDir)
        if (!info.isDirectory()) throw error
        continue
      }
      throw error
    }
  }
}

async function openExclusiveTemp(
  dir: string,
  openMode: number,
  ops: FolderOps,
): Promise<{ tempPath: string; handle: ExportFileHandle }> {
  for (let attempt = 0; ; attempt++) {
    const tempPath = path.join(dir, `.kettu-export-${ops.randomHex()}.tmp`)
    try {
      const handle = await ops.openWrite(tempPath, 'wx', openMode)
      return { tempPath, handle }
    } catch (error) {
      if (errorCode(error) === 'EEXIST' && attempt + 1 < MAX_TEMP_ATTEMPTS) continue
      throw error
    }
  }
}

async function pickBackupPath(dir: string, ops: FolderOps): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const candidate = path.join(dir, `.kettu-export-bak-${ops.randomHex()}.tmp`)
    try {
      await ops.lstat(candidate)
      if (attempt + 1 >= MAX_TEMP_ATTEMPTS) {
        throw new Error(`Could not allocate backup path in ${dir}`)
      }
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return candidate
      throw error
    }
  }
}

async function writeAll(
  handle: Pick<ExportFileHandle, 'write'>,
  bytes: Uint8Array,
  startOffset: number,
): Promise<number> {
  let written = 0
  while (written < bytes.byteLength) {
    const remaining = bytes.byteLength - written
    const chunkLength = Math.min(remaining, WRITE_CHUNK_BYTES)
    const { bytesWritten } = await handle.write(bytes, written, chunkLength, startOffset + written)
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > chunkLength) {
      throw new Error(`Short write while staging export (${remaining} bytes remaining)`)
    }
    written += bytesWritten
  }
  return startOffset + written
}

async function preserveMode(
  handle: Pick<ExportFileHandle, 'chmod'>,
  mode: number,
  platform: Platform,
): Promise<void> {
  if (platform === 'win32') return
  const bits = mode & 0o777
  if (bits === 0) return
  try {
    await handle.chmod(bits)
  } catch (error) {
    if (!CHMOD_UNSUPPORTED.has(errorCode(error))) throw error
  }
}

async function renameWithRetry(from: string, to: string, ops: FolderOps): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await ops.rename(from, to)
      return
    } catch (error) {
      const transient = ops.platform === 'win32' && WIN_RENAME_TRANSIENT.has(errorCode(error))
      if (!transient || attempt >= WIN_RENAME_RETRIES) throw error
      await ops.sleep(WIN_RENAME_BASE_DELAY_MS * (attempt + 1))
    }
  }
}

async function stageEntry(
  entry: ExportFolderEntry,
  target: string,
  ops: FolderOps,
): Promise<string> {
  let existingMode: number | undefined
  try {
    const info = await ops.lstat(target)
    if (info.isDirectory()) throw isDirError(target)
    if (info.isFile()) existingMode = info.mode & 0o777
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }

  const openMode = ops.platform === 'win32' ? 0o666 : (existingMode ?? 0o666)
  const { tempPath, handle } = await openExclusiveTemp(path.dirname(target), openMode, ops)
  let activeHandle: ExportFileHandle | null = handle
  let srcHandle: ExportReadHandle | null = null
  try {
    if ('data' in entry) {
      await writeAll(handle, entry.data, 0)
    } else {
      srcHandle = await ops.openRead(entry.source)
      const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES)
      let offset = 0
      for (;;) {
        const { bytesRead } = await srcHandle.read(buffer, 0, buffer.length, null)
        if (bytesRead === 0) break
        offset = await writeAll(handle, buffer.subarray(0, bytesRead), offset)
      }
      const toClose = srcHandle
      srcHandle = null
      await toClose.close()
    }
    if (existingMode !== undefined) {
      await preserveMode(handle, existingMode, ops.platform)
    }
    await handle.sync()
    activeHandle = null
    await handle.close()
    return tempPath
  } catch (error) {
    if (srcHandle) await srcHandle.close().catch(() => {})
    if (activeHandle) await activeHandle.close().catch(() => {})
    await ops.unlink(tempPath).catch(() => {})
    throw error
  }
}

/**
 * Writes a set of relative files into `folder`: validates every target path before touching the
 * disk, stages every file into a temporary sibling, then commits them into place. On any failure,
 * removes only files and directories created by this call and restores any overwritten files.
 */
export async function writeExportFolder(
  folder: string,
  entries: readonly ExportFolderEntry[],
  deps?: WriteArtifactFolderDeps,
): Promise<void> {
  const ops = resolveOps(deps)
  const planned = entries.map((entry) => {
    const segments = entry.path.split('/')
    const target = path.join(folder, ...segments)
    if (!isInside(folder, target)) {
      throw new Error(`Refused a path outside the folder: ${entry.path}`)
    }
    const problem = artifactExportPathProblem(entry.path, ops.platform)
    if (problem) {
      throw new Error(`Cannot export "${entry.path}": it ${problem}`)
    }
    return { entry, target, parentSegments: segments.slice(0, -1) }
  })

  await verifyParentDirsNoSymlinks(folder, planned, ops)

  const createdDirs: string[] = []
  const staged: { target: string; tempPath: string }[] = []
  const committed: (
    { kind: 'created'; target: string } | { kind: 'replaced'; target: string; backupPath: string }
  )[] = []

  try {
    if (planned.length > 0) {
      await ensureRootDirTracked(folder, createdDirs, ops)
    }
    for (const { entry, target, parentSegments } of planned) {
      await ensureSubdirsTracked(folder, parentSegments, createdDirs, ops)
      const tempPath = await stageEntry(entry, target, ops)
      staged.push({ target, tempPath })
    }

    for (const item of staged) {
      let existed = false
      try {
        const info = await ops.lstat(item.target)
        if (info.isDirectory()) throw isDirError(item.target)
        existed = true
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error
      }

      if (existed) {
        const backupPath = await pickBackupPath(path.dirname(item.target), ops)
        await renameWithRetry(item.target, backupPath, ops)
        try {
          await renameWithRetry(item.tempPath, item.target, ops)
        } catch (error) {
          await renameWithRetry(backupPath, item.target, ops).catch(() => {})
          throw error
        }
        committed.push({ kind: 'replaced', target: item.target, backupPath })
      } else {
        await renameWithRetry(item.tempPath, item.target, ops)
        committed.push({ kind: 'created', target: item.target })
      }
    }
  } catch (error) {
    for (let i = committed.length - 1; i >= 0; i--) {
      const done = committed[i]!
      if (done.kind === 'created') {
        await ops.unlink(done.target).catch(() => {})
      } else {
        await renameWithRetry(done.backupPath, done.target, ops).catch(() => {})
      }
    }
    for (const item of staged) {
      await ops.unlink(item.tempPath).catch(() => {})
    }
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      await ops.rmdir(createdDirs[i]!).catch(() => {})
    }
    throw error
  }

  for (const done of committed) {
    if (done.kind === 'replaced') {
      await ops.unlink(done.backupPath).catch(() => {})
    }
  }
}

/** Plans the canvas overview and optional `index.html` frame remapping; null for non-canvas or custom-entry versions. */
export async function canvasExportOf(
  files: readonly ArtifactContentFile[],
  title: string,
): Promise<CanvasExportPlan | null> {
  const doc = files.find((file) => file.path === CANVAS_FILE)
  if (!doc) return null
  return planCanvasExport(
    parseCanvasDoc(await readFile(doc.file, 'utf8')),
    files.map((file) => file.path),
    title,
    {
      zoomIn: t('canvasOverview.zoomIn'),
      zoomOut: t('canvasOverview.zoomOut'),
      fit: t('canvasOverview.fit'),
      empty: t('canvasOverview.empty'),
      lang: locale(),
    },
  )
}

/** The overview's HTML for a canvas document; null for any other version. */
export async function overviewOf(
  files: readonly ArtifactContentFile[],
  title: string,
): Promise<string | null> {
  return (await canvasExportOf(files, title))?.overview ?? null
}

/**
 * Copies a version's files into `folder`, applying any canvas export plan (remapping a canvas
 * page named `index.html` to its root-level sibling, writing updated `canvas.json`, and writing
 * the generated overview at `index.html`).
 */
export async function writeArtifactFolder(
  folder: string,
  files: readonly ArtifactContentFile[],
  canvasExport: CanvasExportPlan | null,
  deps?: WriteArtifactFolderDeps,
): Promise<void> {
  const entries: ExportFolderEntry[] = files.map((file) => {
    const outPath =
      canvasExport?.remappedIndexPath && file.path === ARTIFACT_ENTRY
        ? canvasExport.remappedIndexPath
        : file.path
    if (
      canvasExport?.canvasJson !== null &&
      canvasExport?.canvasJson !== undefined &&
      outPath === CANVAS_FILE
    ) {
      return { path: outPath, data: Buffer.from(canvasExport.canvasJson, 'utf8') }
    }
    return { path: outPath, source: file.file }
  })
  if (canvasExport) {
    entries.push({ path: ARTIFACT_ENTRY, data: Buffer.from(canvasExport.overview, 'utf8') })
  }
  await writeExportFolder(folder, entries, deps)
}
