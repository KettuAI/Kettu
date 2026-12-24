import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostLink } from '@shared/remote/link'

const { downloadFile } = vi.hoisted(() => ({ downloadFile: vi.fn() }))
vi.mock('./media', () => ({ downloadFile }))

import { exportAs } from './exports'

const DOC_ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
const DIAG_ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D4'

function stubCanvasAndImage(pngBytes: Uint8Array<ArrayBuffer>) {
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn(() => 'blob:mock-svg'),
    revokeObjectURL: vi.fn(),
  })
  class FakeImage {
    src = ''
    decode() {
      return Promise.resolve()
    }
  }
  vi.stubGlobal('Image', FakeImage)
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected tag ${tag}`)
      return {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: vi.fn() }),
        toBlob: (cb: (blob: Blob | null) => void) =>
          cb(new Blob([pngBytes], { type: 'image/png' })),
      }
    },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  downloadFile.mockReset()
})

describe('web client document and slide exports with embedded diagrams', () => {
  it('rasterizes embedded diagram SVGs and passes PNG pictures to artifacts.export', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    stubCanvasAndImage(pngBytes)

    const calls: { method: string; params: unknown }[] = []
    const link = {
      request: vi.fn(async (method: string, params?: unknown) => {
        calls.push({ method, params })
        if (method === 'artifacts.embeddedDiagrams') {
          return {
            snapshots: {},
            svgs: [
              {
                key: `${DIAG_ID}/refund`,
                id: DIAG_ID,
                pageId: 'refund',
                title: 'Refund flow',
                pageName: 'Refund',
                svg: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"></svg>',
                width: 400,
                height: 200,
              },
            ],
            digest: 'abc',
          }
        }
        if (method === 'artifacts.export') {
          return {
            title: 'Spec',
            files: [{ path: 'Spec.docx', bytes: new Uint8Array([1, 2, 3]).buffer }],
          }
        }
        throw new Error(`unexpected ${method}`)
      }),
    } as unknown as HostLink

    const ok = await exportAs(link, DOC_ID, 2, 'docx', undefined, async () => '')
    expect(ok).toBe(true)
    expect(calls.map((c) => c.method)).toEqual(['artifacts.embeddedDiagrams', 'artifacts.export'])
    const exportParams = calls[1]!.params as {
      diagrams?: Record<string, { pngBase64: string; width: number; height: number; title: string }>
    }
    expect(exportParams.diagrams?.[`${DIAG_ID}/refund`]).toEqual({
      pngBase64: Buffer.from(pngBytes).toString('base64'),
      width: 400,
      height: 200,
      title: 'Refund flow',
    })
    expect(downloadFile).toHaveBeenCalledTimes(1)
  })

  it('degrades gracefully when an older remote host does not support artifacts.embeddedDiagrams', async () => {
    const calls: { method: string; params: unknown }[] = []
    const link = {
      request: vi.fn(async (method: string, params?: unknown) => {
        calls.push({ method, params })
        if (method === 'artifacts.embeddedDiagrams') {
          throw { code: 'unknown_method', message: 'Unknown method "artifacts.embeddedDiagrams"' }
        }
        if (method === 'artifacts.export') {
          return {
            title: 'Spec',
            files: [{ path: 'Spec.docx', bytes: new Uint8Array([4, 5]).buffer }],
          }
        }
        throw new Error(`unexpected ${method}`)
      }),
    } as unknown as HostLink

    const ok = await exportAs(link, DOC_ID, 1, 'docx', undefined, async () => '')
    expect(ok).toBe(true)
    expect(calls[1]!.params).toEqual({ id: DOC_ID, version: 1, format: 'docx' })
    expect(downloadFile).toHaveBeenCalledTimes(1)
  })
})
