// Exports of typed artifacts in the web client: the host converts the version, and the browser
// saves what it made, one file as a download or Markdown with its pictures into a folder.

import { EXPORT_EXTENSIONS, EXPORT_TYPES, type ArtifactExportFormat } from '@shared/artifact-types'
import { PNG_EDGE, PNG_SCALE, svgSize } from '@shared/diagram/svg'
import { safeName } from '@shared/file-name'
import type { HostLink } from '@shared/remote/link'
import { downloadFile } from './media'

/** The directory picker of the browsers that have one. */
type DirectoryPicker = (options?: { mode?: 'readwrite' }) => Promise<FileSystemDirectoryHandle>

/** Whether this browser can save a folder, which Markdown with pictures needs. */
export function canSaveFolder(): boolean {
  return (
    typeof (window as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker === 'function'
  )
}

async function saveFolder(files: { path: string; bytes: ArrayBuffer }[]): Promise<boolean> {
  const picker = (window as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker
  if (!picker) throw new Error('This browser cannot save a folder')
  let root: FileSystemDirectoryHandle
  try {
    root = await picker({ mode: 'readwrite' })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return false
    throw error
  }
  for (const file of files) {
    const segments = file.path.split('/')
    let folder = root
    for (const name of segments.slice(0, -1)) {
      folder = await folder.getDirectoryHandle(name, { create: true })
    }
    const writable = await (
      await folder.getFileHandle(segments.at(-1)!, { create: true })
    ).createWritable()
    await writable.write(file.bytes)
    await writable.close()
  }
  return true
}

/** A diagram's picture as a PNG: loaded as an image, where nothing in it runs or loads. */
async function pngOf(svg: ArrayBuffer): Promise<Blob> {
  const size = svgSize(new TextDecoder().decode(svg))
  if (!size) throw new Error('The picture could not be drawn')
  const scale = Math.min(PNG_SCALE, PNG_EDGE / Math.max(size.width, size.height))
  const url = URL.createObjectURL(new Blob([svg], { type: EXPORT_TYPES.svg }))
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(size.width * scale))
    canvas.height = Math.max(1, Math.round(size.height * scale))
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height)
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!png) throw new Error('The picture could not be drawn')
    return png
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** `artifact:export-as`: the host's conversion, saved by the browser. */
export async function exportAs(
  link: HostLink,
  id: string,
  version: number,
  format: ArtifactExportFormat,
  sheet: number | undefined,
  printPdf: () => Promise<string>,
): Promise<boolean> {
  if (format === 'pdf') {
    const bytes = Uint8Array.from(atob(await printPdf()), (c) => c.charCodeAt(0))
    const { title } = (await link.request('artifacts.read', { id, version })) as { title: string }
    downloadFile(new Blob([bytes], { type: EXPORT_TYPES.pdf }), `${safeName(title, id)}.pdf`)
    return true
  }
  const { title, files } = (await link.request('artifacts.export', {
    id,
    version,
    // The host makes no pixels; the browser draws them from the picture it does make.
    format: format === 'png' ? 'svg' : format,
    ...(sheet !== undefined && { sheet }),
  })) as {
    title: string
    files: { path: string; bytes: ArrayBuffer }[]
  }
  if (files.length > 1) return saveFolder(files)
  const name = `${safeName(title, id)}.${EXPORT_EXTENSIONS[format]}`
  if (format === 'png') {
    downloadFile(await pngOf(files[0]!.bytes), name)
    return true
  }
  downloadFile(new Blob([files[0]!.bytes], { type: EXPORT_TYPES[format] }), name)
  return true
}
