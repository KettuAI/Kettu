// Reads an artifact version's files from disk and assembles the static bundle for publishing:
// viewer assets for typed artifacts, canvas overview export, embedded diagram PNG baking, and CSP
// policy injection on every HTML file.

import { readFile } from 'node:fs/promises'
import { ARTIFACT_ENTRY, isHtmlPath } from '@shared/artifact-files'
import {
  CONTENT_ENTRIES,
  VIEWER_PREFIX,
  viewerPage,
  type ArtifactTypeInfo,
  type ArtifactTypeName,
} from '@shared/artifact-types'
import { CANVAS_FILE } from '@shared/canvas-doc'
import type {
  ArtifactContentFile,
  ArtifactContentResult,
  ArtifactEmbeddedDiagramsResult,
} from '@shared/host-control'
import type { Locale } from '@shared/locale'
import { canvasExportOf, type CanvasExportPlan } from '../artifacts/overview'
import { isInside } from '../artifacts/protocol'
import { preparePublishedDiagrams, type DiagramRasterizer } from './bake-diagrams'
import { withMeta } from './page'
import { SharingError, type PageFile } from './provider'

export interface PublishedViewerFile {
  path: string
  file: string
}

export interface PublishedContentResult {
  files: PageFile[]
  version: number
  ownerAccountId?: string | null
  diagramsDigest?: string
}

/** The code languages a document's fences name, whose grammars its viewer loads. */
async function codeLanguages(
  contentDir: string,
  type: ArtifactTypeInfo,
  content: ArtifactContentFile[],
): Promise<string[]> {
  const entry = content.find((file) => file.path === CONTENT_ENTRIES[type.name])
  if (type.name !== 'document' || !entry || !isInside(contentDir, entry.file)) return []
  try {
    const { fenceLanguages } = await import('@shared/artifact-document')
    return fenceLanguages(await readFile(entry.file, 'utf8'))
  } catch (error) {
    throw new SharingError('failed', `Could not read the artifact: ${(error as Error).message}`)
  }
}

/**
 * A typed version's page: its type's viewer, which reads the content files beside it as they are
 * published, without the runtime, so it shows them and offers no editing.
 */
async function viewerOf(input: {
  contentDir: string
  type: ArtifactTypeInfo
  version: number
  content: ArtifactContentFile[]
  locale?: Locale
  viewerFiles?: (
    type: ArtifactTypeName,
    languages: readonly string[],
  ) => Promise<PublishedViewerFile[]>
}): Promise<PageFile[]> {
  const page = viewerPage(input.type, input.version, input.locale ?? 'en', '')
  const viewers =
    (await input.viewerFiles?.(
      input.type.name,
      await codeLanguages(input.contentDir, input.type, input.content),
    )) ?? []
  if (!page || viewers.length === 0) {
    throw new SharingError('failed', 'This build has no viewer for the artifact’s type.')
  }
  const files: PageFile[] = [{ path: ARTIFACT_ENTRY, bytes: Buffer.from(withMeta(page), 'utf8') }]
  for (const viewer of viewers) {
    try {
      files.push({ path: `${VIEWER_PREFIX}${viewer.path}`, bytes: await readFile(viewer.file) })
    } catch (error) {
      throw new SharingError('failed', `Could not read the viewer: ${(error as Error).message}`)
    }
  }
  return files
}

/** Reads and packages an artifact version's files for publishing. */
export async function readPublishedFiles(input: {
  id: string
  version: number
  contentDir: string
  content: (id: string, version: number | null) => Promise<ArtifactContentResult>
  embeddedDiagrams?: (id: string, version: number | null) => Promise<ArtifactEmbeddedDiagramsResult>
  rasterizeDiagram?: DiagramRasterizer
  viewerFiles?: (
    type: ArtifactTypeName,
    languages: readonly string[],
  ) => Promise<PublishedViewerFile[]>
  locale?: Locale
}): Promise<PublishedContentResult> {
  const found = await input.content(input.id, input.version)
  if (found.kind === 'not_found') {
    throw new SharingError('not_found', 'The agent host no longer has this version.')
  }
  if (found.kind === 'failed') {
    throw new SharingError('unavailable', 'The agent host did not answer.')
  }
  const files: PageFile[] = []
  if (found.type) {
    files.push(
      ...(await viewerOf({
        contentDir: input.contentDir,
        type: found.type,
        version: found.version,
        content: found.files,
        locale: input.locale,
        viewerFiles: input.viewerFiles,
      })),
    )
  }
  for (const file of found.files) {
    if (!isInside(input.contentDir, file.file)) {
      throw new SharingError('failed', 'The artifact file is not in the artifacts folder.')
    }
  }
  let canvasExport: CanvasExportPlan | null = null
  if (!found.type) {
    try {
      canvasExport = await canvasExportOf(found.files, found.title)
    } catch (error) {
      throw new SharingError('failed', `Could not read the canvas: ${(error as Error).message}`)
    }
  }
  const baked = await preparePublishedDiagrams({
    id: input.id,
    version: found.version,
    type: found.type,
    files: found.files,
    embeddedDiagrams: input.embeddedDiagrams,
    rasterize: input.rasterizeDiagram,
    locale: input.locale,
  })
  for (const file of found.files) {
    const outPath =
      canvasExport?.remappedIndexPath && file.path === ARTIFACT_ENTRY
        ? canvasExport.remappedIndexPath
        : file.path
    try {
      const bytes =
        baked && file.path === baked.entryPath
          ? baked.entryBytes
          : canvasExport?.canvasJson !== null &&
              canvasExport?.canvasJson !== undefined &&
              file.path === CANVAS_FILE
            ? Buffer.from(canvasExport.canvasJson, 'utf8')
            : isHtmlPath(outPath)
              ? Buffer.from(withMeta(await readFile(file.file, 'utf8')), 'utf8')
              : await readFile(file.file)
      files.push({ path: outPath, bytes })
    } catch (error) {
      throw new SharingError('failed', `Could not read the artifact: ${(error as Error).message}`)
    }
  }
  if (baked && baked.extraFiles.length > 0) files.push(...baked.extraFiles)
  if (canvasExport) {
    files.push({
      path: ARTIFACT_ENTRY,
      bytes: Buffer.from(withMeta(canvasExport.overview), 'utf8'),
    })
  }
  return {
    files,
    version: found.version,
    ...(found.ownerAccountId !== undefined ? { ownerAccountId: found.ownerAccountId } : {}),
    ...(baked?.diagramsDigest ? { diagramsDigest: baked.diagramsDigest } : {}),
  }
}
