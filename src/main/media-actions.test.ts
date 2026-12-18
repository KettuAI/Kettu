import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MEDIA_SCHEME } from '@shared/media'
import type { RasterSize } from './media-rasterize'

type RasterizeFn = (
  bytes: Uint8Array,
  mimeType: string,
  size: RasterSize | null,
) => Promise<Uint8Array | null>

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  BrowserWindow: vi.fn(),
  clipboard: { write: vi.fn(async () => {}) },
  ClipboardItem: vi.fn(),
  dialog: { showSaveDialog: vi.fn() },
  nativeImage: {
    createFromBuffer: vi.fn(() => ({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) })),
  },
  nativeTheme: {},
  screen: {},
  session: { fromPartition: vi.fn() },
  shell: { showItemInFolder: vi.fn() },
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: true } }))

const { HostMedia } = await import('./host-media')
const { MediaGrants } = await import('./media')
const { copyImage, parseCopyImageOptions } = await import('./media-actions')
const {
  clampRasterSize,
  DEFAULT_RASTER_SIZE,
  MAX_RASTER_DIM,
  mayLoadMediaRenderUrl,
  respondMediaRenderRequest,
} = await import('./media-rasterize')

const TOKEN = 'abcdefghijklmnopqrstuvwxyz'
const SVG_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120">' +
    '<foreignObject width="240" height="120"><div xmlns="http://www.w3.org/1999/xhtml">Mermaid</div></foreignObject>' +
    '</svg>',
)
const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

describe('parseCopyImageOptions', () => {
  it('accepts null, undefined, empty options, and positive finite sizes', () => {
    expect(parseCopyImageOptions(null)).toEqual({ size: null })
    expect(parseCopyImageOptions(undefined)).toEqual({ size: null })
    expect(parseCopyImageOptions({})).toEqual({ size: null })
    expect(parseCopyImageOptions({ size: null })).toEqual({ size: null })
    expect(parseCopyImageOptions({ size: { width: 640, height: 480 } })).toEqual({
      size: { width: 640, height: 480 },
    })
  })

  it.each([
    42,
    'size',
    [],
    { size: '640x480' },
    { size: [] },
    { size: { width: 0, height: 100 } },
    { size: { width: 100, height: -5 } },
    { size: { width: Number.NaN, height: 100 } },
    { size: { width: Number.POSITIVE_INFINITY, height: 100 } },
    { size: { width: '100', height: 100 } },
  ])('rejects invalid options %j', (input) => {
    expect(() => parseCopyImageOptions(input)).toThrow()
  })
})

describe('copyImage', () => {
  let folder: string
  let grants: InstanceType<typeof MediaGrants>

  beforeEach(async () => {
    folder = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-media-copy-')))
    grants = new MediaGrants(10)
  })

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true })
  })

  it('decodes PNG natively without invoking the offscreen rasterizer', async () => {
    const decodeNative = vi.fn(() => FAKE_PNG)
    const rasterize = vi.fn<RasterizeFn>(async () => FAKE_PNG)
    const writePng = vi.fn(async () => {})

    await copyImage(
      { bytes: FAKE_PNG, mimeType: 'image/png', name: 'shot.png' },
      grants,
      undefined,
      null,
      { decodeNative, rasterize, writePng },
    )

    expect(decodeNative).toHaveBeenCalledTimes(1)
    expect(rasterize).not.toHaveBeenCalled()
    expect(writePng).toHaveBeenCalledWith(FAKE_PNG)
  })

  it('rasterizes carried SVG (including foreignObject) through the offscreen rasterizer', async () => {
    const decodeNative = vi.fn(() => FAKE_PNG)
    const rasterize = vi.fn<RasterizeFn>(async () => FAKE_PNG)
    const writePng = vi.fn(async () => {})

    await copyImage(
      { bytes: SVG_BYTES, mimeType: 'image/svg+xml', name: 'diagram.svg' },
      grants,
      undefined,
      { size: { width: 480, height: 240 } },
      { decodeNative, rasterize, writePng },
    )

    expect(decodeNative).not.toHaveBeenCalled()
    expect(rasterize).toHaveBeenCalledWith(SVG_BYTES, 'image/svg+xml', { width: 480, height: 240 })
    expect(writePng).toHaveBeenCalledWith(FAKE_PNG)
  })

  it('rasterizes granted local SVG files without calling nativeImage', async () => {
    const svgPath = path.join(folder, 'diagram.svg')
    await writeFile(svgPath, SVG_BYTES)
    grants.add({ token: TOKEN, path: svgPath, mimeType: 'image/svg+xml', sessionId: null })

    const decodeNative = vi.fn(() => FAKE_PNG)
    const rasterize = vi.fn<RasterizeFn>(async () => FAKE_PNG)
    const writePng = vi.fn(async () => {})

    await copyImage(
      `${MEDIA_SCHEME}://${TOKEN}/diagram.svg?v=1`,
      grants,
      undefined,
      { size: { width: 320, height: 160 } },
      { decodeNative, rasterize, writePng },
    )

    expect(decodeNative).not.toHaveBeenCalled()
    expect(rasterize).toHaveBeenCalledTimes(1)
    expect(Buffer.from(rasterize.mock.calls[0]![0]).equals(Buffer.from(SVG_BYTES))).toBe(true)
    expect(rasterize.mock.calls[0]![1]).toBe('image/svg+xml')
    expect(rasterize.mock.calls[0]![2]).toEqual({ width: 320, height: 160 })
    expect(writePng).toHaveBeenCalledWith(FAKE_PNG)
  })

  it('rasterizes remote host SVG files via HostMedia', async () => {
    const hostMedia = new HostMedia(
      async () => ({
        kind: 'granted',
        media: { size: SVG_BYTES.byteLength },
        offset: 0,
        length: SVG_BYTES.byteLength,
        bytes: SVG_BYTES.slice().buffer,
      }),
      (size) => Buffer.alloc(size, 1),
    )
    const grant = hostMedia.grant(
      { hostId: 'remote-1', projectPath: '/work', path: 'chart.svg', sessionId: 'sess-1' },
      {
        name: 'chart.svg',
        kind: 'image',
        mimeType: 'image/svg+xml',
        size: SVG_BYTES.byteLength,
        mtimeMs: 1_700_000_000_000,
      },
    )

    const rasterize = vi.fn<RasterizeFn>(async () => FAKE_PNG)
    const writePng = vi.fn(async () => {})

    await copyImage(grant.url, grants, hostMedia, null, { rasterize, writePng })

    expect(rasterize).toHaveBeenCalledTimes(1)
    expect(Buffer.from(rasterize.mock.calls[0]![0]).equals(Buffer.from(SVG_BYTES))).toBe(true)
    expect(rasterize.mock.calls[0]![1]).toBe('image/svg+xml')
    expect(rasterize.mock.calls[0]![2]).toBeNull()
    expect(writePng).toHaveBeenCalledWith(FAKE_PNG)
  })

  it('rejects non-image media and empty rasterization output', async () => {
    const rasterize = vi.fn(async () => null)
    const writePng = vi.fn(async () => {})

    await expect(
      copyImage(
        { bytes: new Uint8Array([1, 2, 3]), mimeType: 'video/mp4', name: 'clip.mp4' },
        grants,
        undefined,
        null,
        { rasterize, writePng },
      ),
    ).rejects.toThrow()
    expect(rasterize).not.toHaveBeenCalled()

    await expect(
      copyImage(
        { bytes: SVG_BYTES, mimeType: 'image/svg+xml', name: 'bad.svg' },
        grants,
        undefined,
        null,
        { rasterize, writePng },
      ),
    ).rejects.toThrow()
    expect(writePng).not.toHaveBeenCalled()
  })
})

describe('media-rasterize security and sizing boundaries', () => {
  it('clamps oversized dimensions while preserving aspect ratio', () => {
    expect(clampRasterSize({ width: 8_192, height: 2_048 })).toEqual({
      width: MAX_RASTER_DIM,
      height: 1_024,
    })
    expect(clampRasterSize({ width: 0.2, height: 0.2 })).toEqual({ width: 1, height: 1 })
    expect(clampRasterSize({ width: Number.NaN, height: -1 })).toEqual(DEFAULT_RASTER_SIZE)
  })

  it('allows only active token endpoints and inline data URLs in the offscreen session', () => {
    const jobs = new Map([
      [
        TOKEN,
        { bytes: SVG_BYTES, mimeType: 'image/svg+xml', initialSize: { width: 240, height: 120 } },
      ],
    ])

    expect(mayLoadMediaRenderUrl(`${MEDIA_SCHEME}://${TOKEN}/frame.html`, jobs)).toBe(true)
    expect(mayLoadMediaRenderUrl(`${MEDIA_SCHEME}://${TOKEN}/image`, jobs)).toBe(true)
    expect(mayLoadMediaRenderUrl('data:image/png;base64,AAAA', jobs)).toBe(true)

    expect(mayLoadMediaRenderUrl(`${MEDIA_SCHEME}://${TOKEN}/other`, jobs)).toBe(false)
    expect(mayLoadMediaRenderUrl(`${MEDIA_SCHEME}://${TOKEN}/image?x=1`, jobs)).toBe(false)
    expect(mayLoadMediaRenderUrl(`${MEDIA_SCHEME}://zyxwvutsrqponmlkjihgfedcba/image`, jobs)).toBe(
      false,
    )
    expect(mayLoadMediaRenderUrl('https://example.com/pixel.png', jobs)).toBe(false)
    expect(mayLoadMediaRenderUrl('http://127.0.0.1:8080/leak', jobs)).toBe(false)
    expect(mayLoadMediaRenderUrl('file:///etc/passwd', jobs)).toBe(false)
    expect(mayLoadMediaRenderUrl('blob:https://app.kettu.sh/123', jobs)).toBe(false)
  })

  it('serves frame and image with strict CSP and rejects invalid methods or paths', async () => {
    const jobs = new Map([
      [
        TOKEN,
        { bytes: SVG_BYTES, mimeType: 'image/svg+xml', initialSize: { width: 240, height: 120 } },
      ],
    ])

    const frame = respondMediaRenderRequest(
      new Request(`${MEDIA_SCHEME}://${TOKEN}/frame.html`),
      jobs,
    )
    expect(frame.status).toBe(200)
    expect(frame.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(frame.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(frame.headers.get('content-security-policy')).toContain("img-src 'self' data:")
    expect(await frame.text()).toContain(`src="${MEDIA_SCHEME}://${TOKEN}/image"`)

    const image = respondMediaRenderRequest(new Request(`${MEDIA_SCHEME}://${TOKEN}/image`), jobs)
    expect(image.status).toBe(200)
    expect(image.headers.get('content-type')).toBe('image/svg+xml')
    expect(image.headers.get('x-content-type-options')).toBe('nosniff')
    expect(image.headers.get('content-security-policy')).toContain('sandbox')
    expect(Buffer.from(await image.arrayBuffer()).equals(Buffer.from(SVG_BYTES))).toBe(true)

    expect(
      respondMediaRenderRequest(
        new Request(`${MEDIA_SCHEME}://${TOKEN}/image`, { method: 'POST' }),
        jobs,
      ).status,
    ).toBe(405)
    expect(
      respondMediaRenderRequest(new Request(`${MEDIA_SCHEME}://${TOKEN}/secret`), jobs).status,
    ).toBe(404)
    expect(
      respondMediaRenderRequest(
        new Request(`${MEDIA_SCHEME}://zyxwvutsrqponmlkjihgfedcba/image`),
        jobs,
      ).status,
    ).toBe(404)
  })
})
