import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  detectProjectIcons,
  parseIcoInfo,
  prepareProjectIconImage,
  ProjectIconCache,
} from './project-icons'

/** Builds a minimal PNG byte sequence with valid signature and IHDR dimensions. */
function makePng(width: number, height: number, extraPayloadBytes = 0): Buffer {
  const buf = Buffer.alloc(33 + extraPayloadBytes)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf[24] = 8
  buf[25] = 6
  return buf
}

/** Builds a minimal WebP VP8L byte sequence with valid signature and dimensions. */
function makeWebp(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(22, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8L', 12, 'ascii')
  buf.writeUInt32LE(10, 16)
  buf[20] = 0x2f
  const w0 = width - 1
  const h0 = height - 1
  buf[21] = w0 & 0xff
  buf[22] = ((w0 >> 8) & 0x3f) | ((h0 & 0x03) << 6)
  buf[23] = (h0 >> 2) & 0xff
  buf[24] = (h0 >> 10) & 0x0f
  return buf
}

/** Builds a minimal ICO file with one or more directory entries. */
function makeIco(entries: Array<{ width: number; height: number }>, type = 1): Buffer {
  const payload = Buffer.from([1, 2, 3, 4])
  const dirSize = 6 + entries.length * 16
  const buf = Buffer.alloc(dirSize + entries.length * payload.length)
  buf.writeUInt16LE(0, 0)
  buf.writeUInt16LE(type, 2)
  buf.writeUInt16LE(entries.length, 4)
  entries.forEach((entry, i) => {
    const off = 6 + i * 16
    buf[off] = entry.width === 256 ? 0 : entry.width
    buf[off + 1] = entry.height === 256 ? 0 : entry.height
    buf.writeUInt32LE(payload.length, off + 8)
    const imgOffset = dirSize + i * payload.length
    buf.writeUInt32LE(imgOffset, off + 12)
    payload.copy(buf, imgOffset)
  })
  return buf
}

describe('project icon binary validation and preparation', () => {
  it('parses valid ICO headers and rejects CUR or malformed ICO buffers', () => {
    expect(
      parseIcoInfo(
        makeIco([
          { width: 16, height: 16 },
          { width: 48, height: 48 },
        ]),
      ),
    ).toEqual({
      width: 48,
      height: 48,
    })
    expect(parseIcoInfo(makeIco([{ width: 256, height: 256 }]))).toEqual({
      width: 256,
      height: 256,
    })
    // Reject cursor files (type=2), truncated buffers, and out-of-bounds image offsets.
    expect(parseIcoInfo(makeIco([{ width: 32, height: 32 }], 2))).toBeNull()
    expect(parseIcoInfo(Buffer.alloc(10))).toBeNull()
    const badOffset = makeIco([{ width: 32, height: 32 }])
    badOffset.writeUInt32LE(9999, 6 + 12)
    expect(parseIcoInfo(badOffset)).toBeNull()
  })

  it('accepts <= 64px PNG/WebP and sanitized SVG, and rejects oversized or spoofed inputs', () => {
    const png64 = makePng(64, 48)
    const pngResult = prepareProjectIconImage(`data:image/png;base64,${png64.toString('base64')}`)
    expect(pngResult.ok).toBe(true)
    if (pngResult.ok) {
      expect(pngResult.fileName).toMatch(/^[0-9a-f]{16}\.png$/)
      expect(pngResult.mimeType).toBe('image/png')
    }

    const webp32 = makeWebp(32, 32)
    const webpResult = prepareProjectIconImage(
      `data:image/webp;base64,${webp32.toString('base64')}`,
    )
    expect(webpResult.ok).toBe(true)
    if (webpResult.ok) {
      expect(webpResult.fileName).toMatch(/^[0-9a-f]{16}\.webp$/)
      expect(webpResult.mimeType).toBe('image/webp')
    }

    // Reject images larger than 64px or over the 32 KB byte limit.
    const png65 = makePng(65, 64)
    expect(prepareProjectIconImage(`data:image/png;base64,${png65.toString('base64')}`).ok).toBe(
      false,
    )
    const webp128 = makeWebp(128, 128)
    expect(prepareProjectIconImage(`data:image/webp;base64,${webp128.toString('base64')}`).ok).toBe(
      false,
    )
    const bloatedPng = makePng(64, 64, 40 * 1024)
    expect(
      prepareProjectIconImage(`data:image/png;base64,${bloatedPng.toString('base64')}`).ok,
    ).toBe(false)

    // Reject MIME spoofing (SVG or HTML disguised as PNG, or PNG disguised as WebP).
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>')
    expect(prepareProjectIconImage(`data:image/png;base64,${svgBytes.toString('base64')}`).ok).toBe(
      false,
    )
    expect(prepareProjectIconImage(`data:image/webp;base64,${png64.toString('base64')}`).ok).toBe(
      false,
    )

    // Sanitize SVG payloads on save (stripping XSS and capping dimensions to <= 64px).
    const dirtySvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" onload="alert(1)"><script>evil()</script><rect width="256" height="256" fill="#0ea5e9"/></svg>',
    )
    const svgResult = prepareProjectIconImage(
      `data:image/svg+xml;base64,${dirtySvg.toString('base64')}`,
    )
    expect(svgResult.ok).toBe(true)
    if (svgResult.ok) {
      expect(svgResult.fileName).toMatch(/^[0-9a-f]{16}\.svg$/)
      const decoded = Buffer.from(
        svgResult.dataUrl.slice('data:image/svg+xml;base64,'.length),
        'base64',
      ).toString('utf8')
      expect(decoded).toContain('width="64"')
      expect(decoded).toContain('height="64"')
      expect(decoded).not.toMatch(/script|onload/i)
    }

    const scriptOnlySvg = Buffer.from('<svg><script>alert(1)</script></svg>')
    expect(
      prepareProjectIconImage(`data:image/svg+xml;base64,${scriptOnlySvg.toString('base64')}`).ok,
    ).toBe(false)
  })
})

describe('ProjectIconCache and repo logo detection', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'kettu-project-icons-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('caches icons atomically, blocks symlinks and traversal, and cleans up unreferenced files', async () => {
    const cacheDir = path.join(root, 'state', 'project-icons')
    const cache = new ProjectIconCache(cacheDir, { platform: process.platform })
    const pngDataUrl = `data:image/png;base64,${makePng(48, 48).toString('base64')}`

    const saved = await cache.save(pngDataUrl)
    expect(saved.ok).toBe(true)
    if (!saved.ok) return

    expect(await cache.readDataUrl(saved.fileName)).toBe(saved.dataUrl)
    expect(await cache.readDataUrl('../outside.png')).toBeNull()
    expect(await cache.readDataUrl('/etc/passwd')).toBeNull()
    expect(await cache.readDataUrl('0000000000000000.png')).toBeNull()

    // Symlinks placed inside the cache directory are never followed.
    const outsidePng = path.join(root, 'outside.png')
    await writeFile(outsidePng, makePng(32, 32))
    const symlinkName = 'abcdef0123456789.png'
    await symlink(outsidePng, path.join(cacheDir, symlinkName))
    expect(await cache.readDataUrl(symlinkName)).toBeNull()

    // Tampering with a cached file (replacing with oversized PNG) degrades cleanly to null.
    const tamperedName = '1111222233334444.png'
    await writeFile(path.join(cacheDir, tamperedName), makePng(256, 256))
    expect(await cache.readDataUrl(tamperedName)).toBeNull()

    // Shared icon stays on disk while referenced; removed once no project references it.
    await cache.deleteIfUnused(saved.fileName, new Set([saved.fileName]))
    expect(await cache.readDataUrl(saved.fileName)).toBe(saved.dataUrl)
    await cache.deleteIfUnused(saved.fileName, new Set())
    expect(await cache.readDataUrl(saved.fileName)).toBeNull()
  })

  it('auto-detects common logo and favicon paths, sanitizes SVGs, deduplicates, and blocks escaping symlinks', async () => {
    const projectDir = path.join(root, 'my-web-app')
    const outsideDir = path.join(root, 'outside-secret')
    await mkdir(path.join(projectDir, 'public'), { recursive: true })
    await mkdir(path.join(projectDir, 'app'), { recursive: true })
    await mkdir(path.join(projectDir, 'src', 'app'), { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    // 1. Escaping symlink at public/logo.svg must be ignored completely.
    const secretSvg = path.join(outsideDir, 'secret.svg')
    await writeFile(secretSvg, '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8"/></svg>')
    await symlink(secretSvg, path.join(projectDir, 'public', 'logo.svg'))

    // 2. Spoofed file at public/logo.png (plain text pretending to be PNG) must be skipped.
    await writeFile(path.join(projectDir, 'public', 'logo.png'), 'not a real png')

    // 3. Valid PNG, sanitized SVG (containing XSS that must be stripped), ICO, and duplicate ICO.
    const logoWebp = makeWebp(128, 128)
    await writeFile(path.join(projectDir, 'public', 'logo.webp'), logoWebp)

    const dirtyAppSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" onload="alert(1)"><script>steal()</script><path d="M4 4h24v24H4z" fill="#10b981"/></svg>'
    await writeFile(path.join(projectDir, 'app', 'icon.svg'), dirtyAppSvg)

    const touchPng = makePng(180, 180)
    await writeFile(path.join(projectDir, 'public', 'apple-touch-icon.png'), touchPng)

    const faviconIco = makeIco([
      { width: 16, height: 16 },
      { width: 32, height: 32 },
    ])
    await writeFile(path.join(projectDir, 'public', 'favicon.ico'), faviconIco)
    // Identical bytes at src/app/favicon.ico should be deduplicated.
    await writeFile(path.join(projectDir, 'src', 'app', 'favicon.ico'), faviconIco)

    const detected = await detectProjectIcons(projectDir, process.platform)
    expect(detected.map((item) => item.relativePath)).toEqual([
      'public/logo.webp',
      'app/icon.svg',
      'public/apple-touch-icon.png',
      'public/favicon.ico',
    ])

    expect(detected[0]).toMatchObject({
      relativePath: 'public/logo.webp',
      mimeType: 'image/webp',
      width: 128,
      height: 128,
    })
    expect(detected[2]).toMatchObject({
      relativePath: 'public/apple-touch-icon.png',
      mimeType: 'image/png',
      width: 180,
      height: 180,
    })
    expect(detected[3]).toMatchObject({
      relativePath: 'public/favicon.ico',
      mimeType: 'image/x-icon',
      width: 32,
      height: 32,
    })

    // Detected SVG preview must already be sanitized before leaving agent-host.
    const svgCandidate = detected[1]!
    expect(svgCandidate.mimeType).toBe('image/svg+xml')
    const decodedSvg = Buffer.from(
      svgCandidate.dataUrl.slice('data:image/svg+xml;base64,'.length),
      'base64',
    ).toString('utf8')
    expect(decodedSvg).toContain('<path d="M4 4h24v24H4z" fill="#10b981"/>')
    expect(decodedSvg).not.toMatch(/script|onload/i)
  })
})
