// Artifact frames in the web client. The session opens each frame on the host, which then serves
// the artifact's files on its direct port under the folder it answers with, sandboxed on an opaque
// origin with the artifact policy; the frames load from there, and nothing passes through this page.

import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import type { ArtifactContent } from '@shared/artifacts'
import { CANVAS_FILE, parseCanvasDoc } from '@shared/canvas-doc'
import {
  planCanvasExport,
  type CanvasExportPlan,
  type CanvasOverviewWords,
} from '@shared/canvas-overview'
import type { ArtifactOpenResult } from '@shared/ipc'
import { portErrorCode } from '@shared/port-rpc'
import type { HostLink } from '@shared/remote/link'
import { waitForFrameRuntimeWrites } from './runtime-relay'

const FRAME_PATH = '/frame/'

/** `artifact:open`: the frame's folder on the host's origin, which `close` gives back. */
export async function openFrame(link: HostLink, id: string): Promise<ArtifactOpenResult> {
  let path: unknown
  try {
    path = ((await link.request('artifacts.openFrame', { id })) as { path?: unknown } | null)?.path
  } catch (error) {
    if (portErrorCode(error) === 'not_found') return { failed: 'not_found' }
    throw error
  }
  if (typeof path !== 'string' || !path.startsWith(FRAME_PATH) || !path.endsWith('/')) {
    throw new Error('The host named no frame for the artifact')
  }
  return { url: `${location.origin}${path}` }
}

/** `artifact:close`: the host stops serving the frame at `url`. */
export async function closeFrame(
  link: HostLink,
  url: string,
  origin: string = location.origin,
): Promise<void> {
  const parsed = URL.parse(url)
  if (!parsed || parsed.origin !== origin) return
  await waitForFrameRuntimeWrites(url)
  await link.request('artifacts.closeFrame', { path: parsed.pathname })
}

/** The directory picker of the browsers that have one. */
export type DirectoryPicker = (options?: {
  mode?: 'readwrite'
}) => Promise<FileSystemDirectoryHandle>

export interface ExportFilesOptions {
  showDirectoryPicker?: DirectoryPicker
  overviewWords?: () => Promise<CanvasOverviewWords>
}

/**
 * `artifact:export` for a version of several files: each into the folder the user picks, in the
 * folders its path names. False when the user cancelled.
 */
export async function exportFiles(
  link: HostLink,
  id: string,
  read: ArtifactContent,
  options?: ExportFilesOptions,
): Promise<boolean> {
  const showDirectoryPicker =
    options?.showDirectoryPicker ??
    (window as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker
  if (!showDirectoryPicker) throw new Error('This browser cannot save a folder')
  let root: FileSystemDirectoryHandle
  try {
    root = await showDirectoryPicker({ mode: 'readwrite' })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return false
    throw error
  }

  let canvasExport: CanvasExportPlan | null = null
  const canvasEntry = read.files.find((file) => file.path === CANVAS_FILE)
  if (canvasEntry) {
    const { bytes } = (await link.request('artifacts.file', {
      id,
      version: read.version,
      path: CANVAS_FILE,
    })) as { bytes: ArrayBuffer }
    const words = await (options?.overviewWords ?? defaultOverviewWords)()
    canvasExport = planCanvasExport(
      parseCanvasDoc(new TextDecoder().decode(bytes)),
      read.files.map((file) => file.path),
      read.title,
      words,
    )
    await save(
      root,
      CANVAS_FILE,
      canvasExport?.canvasJson !== null && canvasExport?.canvasJson !== undefined
        ? canvasExport.canvasJson
        : bytes,
    )
  }

  for (const file of read.files) {
    if (file.path === CANVAS_FILE) continue
    const { bytes } = (await link.request('artifacts.file', {
      id,
      version: read.version,
      path: file.path,
    })) as { bytes: ArrayBuffer }
    const outPath =
      canvasExport?.remappedIndexPath && file.path === ARTIFACT_ENTRY
        ? canvasExport.remappedIndexPath
        : file.path
    const segments = outPath.split('/')
    let folder = root
    for (const name of segments.slice(0, -1)) {
      folder = await folder.getDirectoryHandle(name, { create: true })
    }
    await save(folder, segments.at(-1)!, bytes)
  }
  if (canvasExport) {
    await save(root, ARTIFACT_ENTRY, canvasExport.overview)
  }
  return true
}

async function save(
  folder: FileSystemDirectoryHandle,
  name: string,
  data: ArrayBuffer | string,
): Promise<void> {
  const writable = await (await folder.getFileHandle(name, { create: true })).createWritable()
  await writable.write(data)
  await writable.close()
}

/** The words used by the overview page in the reader's language. */
async function defaultOverviewWords(): Promise<CanvasOverviewWords> {
  const { i18n } = await import('@renderer/lib/i18n')
  return {
    zoomIn: i18n.t('artifacts:overview.zoomIn'),
    zoomOut: i18n.t('artifacts:overview.zoomOut'),
    fit: i18n.t('artifacts:overview.fit'),
    empty: i18n.t('artifacts:overview.empty'),
    lang: i18n.language,
  }
}
