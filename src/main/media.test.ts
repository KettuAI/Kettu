import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DOCX_TYPE, PPTX_TYPE, XLS_TYPE, XLSX_TYPE, sameMediaGrant } from '@shared/media'
import { HostMedia } from './host-media'
import { MediaGrants, respondMedia } from './media'

const TOKEN = 'abcdefghijklmnopqrstuvwxyz'
const PDF = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<<>>\nendobj\n', 'latin1')

describe('respondMedia for a PDF', () => {
  let folder: string
  let file: string
  let grants: MediaGrants

  const get = (headers: Record<string, string> = {}, method = 'GET') =>
    respondMedia(new Request(`kettu-media://${TOKEN}/paper.pdf?v=1`, { method, headers }), grants)

  beforeEach(async () => {
    folder = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-serve-')))
    file = path.join(folder, 'paper.pdf')
    await writeFile(file, PDF)
    grants = new MediaGrants(10)
    grants.add({ token: TOKEN, path: file, mimeType: 'application/pdf', sessionId: null })
  })

  afterEach(() => rm(folder, { recursive: true, force: true }))

  it('serves the file as a PDF that is never sniffed into anything else', async () => {
    const response = await get()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/pdf')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-security-policy')).toContain('sandbox')
    // The page's range loading reads these from the answer.
    expect(response.headers.get('access-control-expose-headers')).toContain('Accept-Ranges')
    expect(response.headers.get('access-control-expose-headers')).toContain('Content-Range')
    expect(Buffer.from(await response.arrayBuffer()).equals(PDF)).toBe(true)
  })

  it('answers a range with only those bytes', async () => {
    const response = await get({ range: 'bytes=2-9' })
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe(`bytes 2-9/${PDF.length}`)
    expect(response.headers.get('content-type')).toBe('application/pdf')
    expect(Buffer.from(await response.arrayBuffer()).equals(PDF.subarray(2, 10))).toBe(true)
  })

  it('answers the last bytes of a suffix range, and a range past the end with 416', async () => {
    const tail = await get({ range: 'bytes=-4' })
    expect(tail.status).toBe(206)
    expect(Buffer.from(await tail.arrayBuffer()).equals(PDF.subarray(PDF.length - 4))).toBe(true)
    const past = await get({ range: `bytes=${PDF.length}-` })
    expect(past.status).toBe(416)
    expect(past.headers.get('content-range')).toBe(`bytes */${PDF.length}`)
  })

  it('answers a HEAD with the size and no body', async () => {
    const response = await get({}, 'HEAD')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe(String(PDF.length))
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(await response.text()).toBe('')
  })

  it('refuses a token it never granted', async () => {
    const response = await respondMedia(
      new Request('kettu-media://zyxwvutsrqponmlkjihgfedcba/paper.pdf'),
      grants,
    )
    expect(response.status).toBe(404)
  })

  it('refuses a file swapped for a link since it was granted', async () => {
    await rm(file)
    await writeFile(path.join(folder, 'other.pdf'), PDF)
    const { symlink } = await import('node:fs/promises')
    await symlink(path.join(folder, 'other.pdf'), file)
    expect((await get()).status).toBe(404)
  })
})

describe('respondMedia for Word and Excel files', () => {
  let folder: string
  let grants: MediaGrants
  const BYTES = Buffer.from('PK\x03\x04 not read here', 'latin1')

  beforeEach(async () => {
    folder = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-serve-')))
    grants = new MediaGrants(10)
  })

  afterEach(() => rm(folder, { recursive: true, force: true }))

  it.each([
    ['report.docx', DOCX_TYPE],
    ['numbers.xlsx', XLSX_TYPE],
    ['old.xls', XLS_TYPE],
    ['deck.pptx', PPTX_TYPE],
  ] as const)(
    'serves %s with its own type, never sniffed into anything else',
    async (name, type) => {
      const file = path.join(folder, name)
      await writeFile(file, BYTES)
      grants.add({ token: TOKEN, path: file, mimeType: type, sessionId: null })
      const response = await respondMedia(new Request(`kettu-media://${TOKEN}/${name}?v=1`), grants)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe(type)
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('content-security-policy')).toContain('sandbox')
      expect(Buffer.from(await response.arrayBuffer()).equals(BYTES)).toBe(true)
    },
  )
})

describe('HostMedia.grant cache invalidation', () => {
  it('reuses tokens for unchanged remote files and mints a fresh URL on in-place edits with identical size', () => {
    let seq = 1
    const hostMedia = new HostMedia(
      async () => ({ kind: 'not_found' }),
      (size) => Buffer.alloc(size, seq++),
    )
    const target = {
      hostId: 'remote-1',
      projectPath: '/work',
      path: 'qa-1.jpg',
      sessionId: 'sess-1',
    }

    const v1 = hostMedia.grant(target, {
      name: 'qa-1.jpg',
      kind: 'image',
      mimeType: 'image/jpeg',
      size: 4096,
      mtimeMs: 1_700_000_001_000,
      version: '4096:1700000001000:1700000001000:aaaa',
      width: 800,
      height: 600,
    })
    const v1Again = hostMedia.grant(target, {
      name: 'qa-1.jpg',
      kind: 'image',
      mimeType: 'image/jpeg',
      size: 4096,
      mtimeMs: 1_700_000_001_000,
      version: '4096:1700000001000:1700000001000:aaaa',
      width: 800,
      height: 600,
    })
    expect(v1Again.url).toBe(v1.url)
    expect(sameMediaGrant(v1, v1Again)).toBe(true)

    // Same path and identical byte size, but overwritten in place with new mtime and content hash.
    const v2 = hostMedia.grant(target, {
      name: 'qa-1.jpg',
      kind: 'image',
      mimeType: 'image/jpeg',
      size: 4096,
      mtimeMs: 1_700_000_009_000,
      version: '4096:1700000009000:1700000009000:bbbb',
      width: 800,
      height: 600,
    })
    expect(v2.url).not.toBe(v1.url)
    expect(v2.url).toContain('?v=1700000009000')
    expect(sameMediaGrant(v1, v2)).toBe(false)

    // Same path, size, and mtime, but distinct content hash.
    const v3 = hostMedia.grant(target, {
      name: 'qa-1.jpg',
      kind: 'image',
      mimeType: 'image/jpeg',
      size: 4096,
      mtimeMs: 1_700_000_009_000,
      version: '4096:1700000009000:1700000009000:cccc',
      width: 800,
      height: 600,
    })
    expect(v3.url).not.toBe(v2.url)
    expect(sameMediaGrant(v2, v3)).toBe(false)
  })

  it('stops pulling further remote video chunks cleanly when a range stream is cancelled', async () => {
    let calls = 0
    const totalSize = 3 * 1024 * 1024
    const hostMedia = new HostMedia(async (_hostId, params) => {
      calls++
      const len = params.length ?? 0
      return {
        kind: 'granted',
        media: { size: totalSize },
        offset: params.offset ?? 0,
        length: len,
        bytes: new ArrayBuffer(len),
      }
    })
    const grant = hostMedia.grant(
      { hostId: 'remote-1', projectPath: '/work', path: 'clip.mp4', sessionId: 'sess-1' },
      {
        name: 'clip.mp4',
        kind: 'video',
        mimeType: 'video/mp4',
        size: totalSize,
        mtimeMs: 1_700_000_001_000,
        version: `${totalSize}:1:1:mp4`,
      },
    )
    const record = hostMedia.byUrl(grant.url)
    expect(record).not.toBeNull()
    const response = await hostMedia.respond(
      new Request(grant.url, { headers: { range: 'bytes=0-' } }),
      record!,
    )
    expect(response.status).toBe(206)
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    await reader.cancel()
    expect(calls).toBeLessThanOrEqual(2)
  })

  it('saveTo preserves an existing target file and leaves no temp file when remote transfer fails mid-stream', async () => {
    const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-host-media-save-')))
    try {
      const existing = path.join(folder, 'image.png')
      await writeFile(existing, 'original-image', 'utf8')

      let partCalls = 0
      const totalSize = 2 * 1024 * 1024
      const hostMedia = new HostMedia(async (_hostId, params) => {
        partCalls++
        if (partCalls === 2) return { kind: 'not_found' }
        const len = params.length ?? 0
        return {
          kind: 'granted',
          media: { size: totalSize },
          offset: params.offset ?? 0,
          length: len,
          bytes: new ArrayBuffer(len),
        }
      })
      const grant = hostMedia.grant(
        { hostId: 'remote-1', projectPath: '/work', path: 'image.png', sessionId: 'sess-1' },
        {
          name: 'image.png',
          kind: 'image',
          mimeType: 'image/png',
          size: totalSize,
        },
      )
      const record = hostMedia.byUrl(grant.url)!

      await expect(hostMedia.saveTo(record, existing)).rejects.toThrow()
      expect(await readFile(existing, 'utf8')).toBe('original-image')
      expect(await readdir(folder)).toEqual(['image.png'])

      // When saving to a new path fails, neither the destination nor any temp file remains.
      partCalls = 0
      const fresh = path.join(folder, 'fresh.png')
      await expect(hostMedia.saveTo(record, fresh)).rejects.toThrow()
      expect(await readdir(folder)).toEqual(['image.png'])
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })
})
