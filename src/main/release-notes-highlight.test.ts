import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  detectHighlightImageMime,
  ReleaseNotesHighlightLoader,
  type HighlightFetch,
} from './release-notes-highlight'
import { GITHUB_SOURCE, type UpdateSource } from './update-sources'

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])
const WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
])
const MIRROR_A: UpdateSource = { id: 'mirror-a', url: 'https://mirror-a.example' }
const MIRROR_B: UpdateSource = { id: 'mirror-b', url: 'https://mirror-b.example' }

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-rn-hl-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function binaryResponse(body: Uint8Array, headers: Record<string, string>, status = 200): Response {
  const copy = new Uint8Array(body)
  return new Response(copy, { status, headers })
}

describe('ReleaseNotesHighlightLoader', () => {
  it('detects PNG and WebP signatures and rejects other bytes', () => {
    expect(detectHighlightImageMime(PNG_BYTES)).toBe('image/png')
    expect(detectHighlightImageMime(WEBP_BYTES)).toBe('image/webp')
    expect(detectHighlightImageMime(Buffer.from('<svg></svg>'))).toBeNull()
    expect(detectHighlightImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBeNull()
  })

  it('tries mirrors in source order before GitHub and caches the winning image on disk', async () => {
    const cacheDir = makeTempDir()
    const requested: string[] = []
    const fetcher: HighlightFetch = vi.fn(async (url) => {
      requested.push(url)
      if (url === 'https://mirror-a.example/download/v0.1.65/highlight-zh-light.png') {
        return new Response(null, { status: 404 })
      }
      if (url === 'https://mirror-a.example/download/v0.1.65/highlight-zh-light.webp') {
        return binaryResponse(WEBP_BYTES, { 'content-type': 'image/webp' })
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    const loader = new ReleaseNotesHighlightLoader({
      cacheDir,
      resolveSources: () => ({ sources: [MIRROR_A, MIRROR_B, GITHUB_SOURCE], timeoutMs: 5000 }),
      fetch: fetcher,
    })

    const dataUrl = await loader.load('0.1.65', { lang: 'zh', theme: 'light' })
    expect(dataUrl).toBe(`data:image/webp;base64,${WEBP_BYTES.toString('base64')}`)
    expect(requested).toEqual([
      'https://mirror-a.example/download/v0.1.65/highlight-zh-light.png',
      'https://mirror-a.example/download/v0.1.65/highlight-zh-light.webp',
    ])

    // A fresh loader pointing at the same cache directory reads from disk without hitting network.
    const secondFetch: HighlightFetch = vi.fn(async () => {
      throw new Error('Should not fetch when cached on disk')
    })
    const reloaded = new ReleaseNotesHighlightLoader({
      cacheDir,
      resolveSources: () => ({ sources: [MIRROR_A, GITHUB_SOURCE], timeoutMs: 5000 }),
      fetch: secondFetch,
    })
    const cached = await reloaded.load('0.1.65', { lang: 'zh', theme: 'light' })
    expect(cached).toBe(dataUrl)
    expect(secondFetch).not.toHaveBeenCalled()
  })

  it('falls through mirrors to GitHub last and follows HTTPS redirects', async () => {
    const cacheDir = makeTempDir()
    const requested: string[] = []
    const fetcher: HighlightFetch = vi.fn(async (url) => {
      requested.push(url)
      if (url.startsWith('https://mirror-a.example/')) {
        throw new Error('mirror-a unreachable')
      }
      if (url.startsWith('https://mirror-b.example/')) {
        return new Response(null, { status: 502 })
      }
      if (url === `${GITHUB_SOURCE.url}/download/v0.1.65/highlight-en-dark.png`) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/assets/hl.png' },
        })
      }
      if (url === 'https://objects.githubusercontent.com/assets/hl.png') {
        return binaryResponse(PNG_BYTES, { 'content-type': 'application/octet-stream' })
      }
      return new Response(null, { status: 404 })
    })

    const loader = new ReleaseNotesHighlightLoader({
      cacheDir,
      resolveSources: () => ({ sources: [MIRROR_A, MIRROR_B, GITHUB_SOURCE], timeoutMs: 5000 }),
      fetch: fetcher,
    })

    const dataUrl = await loader.load('0.1.65', { lang: 'en', theme: 'dark' })
    expect(dataUrl).toBe(`data:image/png;base64,${PNG_BYTES.toString('base64')}`)
    expect(requested).toEqual([
      'https://mirror-a.example/download/v0.1.65/highlight-en-dark.png',
      'https://mirror-b.example/download/v0.1.65/highlight-en-dark.png',
      `${GITHUB_SOURCE.url}/download/v0.1.65/highlight-en-dark.png`,
      'https://objects.githubusercontent.com/assets/hl.png',
    ])
  })

  it('rejects disallowed content types, spoofed MIME headers, and non-image octet-streams', async () => {
    const cacheDir = makeTempDir()
    const cases: Array<{ contentType: string; bytes: Uint8Array }> = [
      { contentType: 'text/html; charset=utf-8', bytes: Buffer.from('<html>hi</html>') },
      { contentType: 'image/svg+xml', bytes: Buffer.from('<svg></svg>') },
      { contentType: 'image/jpeg', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]) },
      { contentType: 'image/png', bytes: Buffer.from('not actually png') },
      { contentType: 'image/png', bytes: WEBP_BYTES },
      { contentType: 'application/octet-stream', bytes: Buffer.from('plain binary') },
    ]

    for (let i = 0; i < cases.length; i++) {
      const testCase = cases[i]!
      const loader = new ReleaseNotesHighlightLoader({
        cacheDir,
        resolveSources: () => ({ sources: [GITHUB_SOURCE], timeoutMs: 5000 }),
        fetch: vi.fn(async () =>
          binaryResponse(testCase.bytes, { 'content-type': testCase.contentType }),
        ),
      })
      const result = await loader.load(`0.1.${100 + i}`, { lang: 'en', theme: 'light' })
      expect(result, `case ${i} (${testCase.contentType})`).toBeNull()
    }
  })

  it('rejects images exceeding the size limit by content-length or streamed bytes', async () => {
    const cacheDir = makeTempDir()
    const oversized = Buffer.concat([PNG_BYTES, Buffer.alloc(128)])

    // 1) Rejected via declared Content-Length header
    const byHeader = new ReleaseNotesHighlightLoader({
      cacheDir,
      maxBytes: 64,
      resolveSources: () => ({ sources: [GITHUB_SOURCE], timeoutMs: 5000 }),
      fetch: vi.fn(async () =>
        binaryResponse(PNG_BYTES, { 'content-type': 'image/png', 'content-length': '9999' }),
      ),
    })
    expect(await byHeader.load('0.1.65', { lang: 'zh', theme: 'light' })).toBeNull()

    // 2) Rejected while streaming when Content-Length is absent
    const byStream = new ReleaseNotesHighlightLoader({
      cacheDir,
      maxBytes: 64,
      resolveSources: () => ({ sources: [GITHUB_SOURCE], timeoutMs: 5000 }),
      fetch: vi.fn(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(oversized))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'image/png' } })
      }),
    })
    expect(await byStream.load('0.1.66', { lang: 'zh', theme: 'light' })).toBeNull()

    // 3) Accepted when at or under maxBytes
    const exactFit = new ReleaseNotesHighlightLoader({
      cacheDir,
      maxBytes: PNG_BYTES.length,
      resolveSources: () => ({ sources: [GITHUB_SOURCE], timeoutMs: 5000 }),
      fetch: vi.fn(async () => binaryResponse(PNG_BYTES, { 'content-type': 'image/png' })),
    })
    expect(await exactFit.load('0.1.67', { lang: 'zh', theme: 'light' })).toBe(
      `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
    )
  })

  it('blocks HTTPS-to-HTTP redirect downgrades and rejects invalid versions', async () => {
    const cacheDir = makeTempDir()
    const requested: string[] = []
    const loader = new ReleaseNotesHighlightLoader({
      cacheDir,
      resolveSources: () => ({ sources: [GITHUB_SOURCE], timeoutMs: 5000 }),
      fetch: vi.fn(async (url) => {
        requested.push(url)
        return new Response(null, {
          status: 302,
          headers: { location: 'http://insecure.example/highlight-zh-light.png' },
        })
      }),
    })

    expect(await loader.load('../etc/passwd', { lang: 'zh', theme: 'light' })).toBeNull()
    expect(requested).toEqual([])

    expect(await loader.load('0.1.65', { lang: 'zh', theme: 'light' })).toBeNull()
    expect(requested).toEqual([`${GITHUB_SOURCE.url}/download/v0.1.65/highlight-zh-light.png`])
  })
})
