// The entry page a canvas document gets where its files leave Kettu: exported, opened in a browser
// or published. A version with its own standalone entry page (not a canvas frame) keeps it; when a
// canvas page itself is named `index.html`, that frame is remapped to a root-level sibling so the
// overview still opens at `index.html` and relative assets continue to resolve.

import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import { CANVAS_FILE, parseCanvasDoc } from '@shared/canvas-doc'
import { planCanvasExport, type CanvasExportPlan } from '@shared/canvas-overview'
import type { ArtifactContentFile } from '@shared/host-control'
import { locale, t } from '../i18n'
import { isInside } from './protocol'

export type { CanvasExportPlan }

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
): Promise<void> {
  const mapped = files.map((file) => ({
    ...file,
    path:
      canvasExport?.remappedIndexPath && file.path === ARTIFACT_ENTRY
        ? canvasExport.remappedIndexPath
        : file.path,
  }))
  const targets = mapped.map((file) => {
    const target = path.join(folder, ...file.path.split('/'))
    if (!isInside(folder, target)) {
      throw new Error(`Refused a path outside the folder: ${file.path}`)
    }
    return target
  })
  for (const [i, file] of mapped.entries()) {
    await mkdir(path.dirname(targets[i]!), { recursive: true })
    if (
      canvasExport?.canvasJson !== null &&
      canvasExport?.canvasJson !== undefined &&
      file.path === CANVAS_FILE
    ) {
      await writeFile(targets[i]!, canvasExport.canvasJson, 'utf8')
    } else {
      await copyFile(file.file, targets[i]!)
    }
  }
  if (canvasExport) {
    await writeFile(path.join(folder, ARTIFACT_ENTRY), canvasExport.overview, 'utf8')
  }
}
