// What the user does with an artifact's files: open them in the browser, export them, or import a
// file or folder.

import { createHash } from 'node:crypto'
import { copyFile, mkdir, rm } from 'node:fs/promises'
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
import { PortRequestError } from '@shared/port-rpc'
import { copyExportFileAtomic, writeExportFileAtomic } from '../export-write'
import { t } from '../i18n'
import { canvasExportOf, writeArtifactFolder } from './overview'
import { isInside, isStored } from './protocol'

const MAX_PROJECT_CHARS = 4_096
const HTML_FILTER = { name: 'HTML', extensions: ['html', 'htm'] }
const SHEET_FILTER = { name: 'Excel, CSV', extensions: ['xlsx', 'csv'] }
const SLIDES_FILTER = { name: 'PowerPoint', extensions: ['pptx'] }
const IMPORT_FILTER = {
  name: 'HTML, Excel, CSV, PowerPoint',
  extensions: ['html', 'htm', 'xlsx', 'csv', 'pptx'],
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
): Promise<void> {
  await writeArtifactFolder(folder, files, canvasExport)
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
  /** Where the copies for the browser go. */
  tempDir?: string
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
  private readonly tempDir: string

  constructor(private readonly deps: ArtifactFilesDeps) {
    this.tempDir = deps.tempDir ?? path.join(os.tmpdir(), 'kettu-artifacts')
  }

  /**
   * `artifact:open-external`: a copy of the version in the system's temporary folder, opened; a
   * version of several files in a folder of its own.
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

  /** Copies the version's files into the temporary folder; the page that opens it. */
  private async copyOut(id: unknown, version: unknown): Promise<string> {
    const found = await this.find(id, version)
    await mkdir(this.tempDir, { recursive: true, mode: 0o700 })
    const name = copyOutName(found.id, found.version)
    const canvasExport = await canvasExportOf(found.files, found.title)
    let page: string
    if (found.files.length === 1 && !canvasExport) {
      page = path.join(this.tempDir, `${name}.html`)
      if (!isInside(this.tempDir, page)) {
        throw new Error(`Refused a path outside the temporary folder: ${name}`)
      }
      await copyFile(found.files[0]!.file, page)
    } else {
      const folder = path.join(this.tempDir, name)
      if (!isInside(this.tempDir, folder)) {
        throw new Error(`Refused a path outside the temporary folder: ${name}`)
      }
      await rm(folder, { recursive: true, force: true })
      await copyInto(folder, found.files, canvasExport)
      page = path.join(folder, ARTIFACT_ENTRY)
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
    const targets = placed(result.filePath, files)
    for (const [i, file] of files.entries()) {
      await mkdir(path.dirname(targets[i]!), { recursive: true })
      await writeExportFileAtomic(targets[i]!, file.bytes)
    }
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
