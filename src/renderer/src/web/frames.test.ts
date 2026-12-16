import { describe, expect, it } from 'vitest'
import { ARTIFACT_ENTRY, artifactFileType } from '@shared/artifact-files'
import { CANVAS_FILE, parseCanvasDoc } from '@shared/canvas-doc'
import { isCanvasOverview } from '@shared/canvas-overview'
import type { ArtifactContent } from '@shared/artifacts'
import type { HostLink } from '@shared/remote/link'
import { exportFiles } from './frames'

const WORDS = {
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  fit: 'Fit',
  empty: 'Empty',
  lang: 'en',
}

function makeFakeDirectory(written: Map<string, string>) {
  const makeDir = (prefix: string): FileSystemDirectoryHandle =>
    ({
      async getDirectoryHandle(name: string) {
        return makeDir(`${prefix}${name}/`)
      },
      async getFileHandle(name: string) {
        const chunks: string[] = []
        return {
          async createWritable() {
            return {
              async write(data: ArrayBuffer | string) {
                chunks.push(
                  typeof data === 'string' ? data : new TextDecoder().decode(new Uint8Array(data)),
                )
              },
              async close() {
                written.set(`${prefix}${name}`, chunks.join(''))
              },
            }
          },
        }
      },
    }) as unknown as FileSystemDirectoryHandle

  return makeDir('')
}

function encode(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

describe('web exportFiles with canvas index.html page (#6556)', () => {
  it('generates canvasOverview and remaps index.html frame regardless of file ordering', async () => {
    const canvasJson = JSON.stringify({
      format: 1,
      canvases: [{ id: 'c1', name: 'Board' }],
      pages: [
        { id: 'p1', canvas: 'c1', name: 'Intro', file: 'index.html' },
        { id: 'p2', canvas: 'c1', name: 'Next', file: 'page2.html' },
      ],
      notes: [],
    })
    const blobs: Record<string, string> = {
      'index.html': '<link rel="stylesheet" href="./style.css"><h1>Intro</h1>',
      'page2.html': '<h1>Next</h1>',
      'style.css': 'h1 { color: red; }',
      'assets/icon.txt': 'ok',
      [CANVAS_FILE]: canvasJson,
    }

    const link = {
      async request(method: string, params: { path: string }) {
        expect(method).toBe('artifacts.file')
        return { bytes: encode(blobs[params.path]!) }
      },
    } as unknown as HostLink

    // Deliberately list `index.html` BEFORE `canvas.json` to ensure order independence.
    const read: ArtifactContent = {
      version: 1,
      title: 'Web Canvas',
      html: blobs['index.html']!,
      files: [
        {
          path: 'index.html',
          size: blobs['index.html']!.length,
          type: artifactFileType('index.html'),
        },
        {
          path: 'style.css',
          size: blobs['style.css']!.length,
          type: artifactFileType('style.css'),
        },
        {
          path: 'assets/icon.txt',
          size: blobs['assets/icon.txt']!.length,
          type: artifactFileType('assets/icon.txt'),
        },
        {
          path: CANVAS_FILE,
          size: blobs[CANVAS_FILE]!.length,
          type: artifactFileType(CANVAS_FILE),
        },
        {
          path: 'page2.html',
          size: blobs['page2.html']!.length,
          type: artifactFileType('page2.html'),
        },
      ],
    }

    const written = new Map<string, string>()
    const ok = await exportFiles(link, 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3', read, {
      showDirectoryPicker: async () => makeFakeDirectory(written),
      overviewWords: async () => WORDS,
    })

    expect(ok).toBe(true)
    expect([...written.keys()].sort()).toEqual([
      'assets/icon.txt',
      'canvas-index.html',
      'canvas.json',
      'index.html',
      'page2.html',
      'style.css',
    ])
    expect(isCanvasOverview(written.get(ARTIFACT_ENTRY)!)).toBe(true)
    expect(written.get(ARTIFACT_ENTRY)).toContain('"file":"canvas-index.html"')
    expect(written.get('canvas-index.html')).toBe(blobs['index.html'])
    expect(written.get('style.css')).toBe(blobs['style.css'])
    expect(parseCanvasDoc(written.get(CANVAS_FILE)!).pages.map((p) => p.file)).toEqual([
      'canvas-index.html',
      'page2.html',
    ])
  })
})
