// A Bot's space on disk: its three parts, files handed to it, and the temporary part's cleanup.

import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_SPACE_ADD_MAX_BYTES, BOT_SPACE_TEMP_KEEP_MS } from '@shared/bots'
import { BotStorage, resolveSpaceFileName, sniffSpaceFileExtension } from './storage'

const BOT = 'bot-space01'
const DAY_MS = 24 * 60 * 60_000

describe('BotStorage space', () => {
  let tmpDir: string
  let storage: BotStorage
  let root: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-space-'))
    storage = new BotStorage(tmpDir, () => {})
    root = await storage.ensureWorkspace(BOT)
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('creates the three parts and lists loose files with the notes', async () => {
    expect((await readdir(root)).sort()).toEqual(['inbox', 'notes', 'tmp'])
    await writeFile(path.join(root, 'notes', 'plan.md'), '# Plan')
    await writeFile(path.join(root, 'loose.txt'), 'x')
    await writeFile(path.join(root, '.hidden'), 'x')
    await writeFile(path.join(root, 'tmp', 'out.log'), 'log')

    const space = await storage.listSpace(BOT, 'darwin')
    expect(space.notes.map((e) => e.name).sort()).toEqual(['loose.txt', 'plan.md'])
    expect(space.inbox).toEqual([])
    expect(space.temp.map((e) => e.name)).toEqual(['out.log'])
    expect(space.totalBytes).toBeGreaterThanOrEqual(6 + 1 + 1 + 3)
  })

  it('lists nothing for a part replaced by a link out of the space', async () => {
    const outside = path.join(tmpDir, 'outside')
    await mkdir(outside)
    await writeFile(path.join(outside, 'secret.txt'), 'secret')
    await rm(path.join(root, 'inbox'), { recursive: true })
    await symlink(outside, path.join(root, 'inbox'))

    const space = await storage.listSpace(BOT, 'darwin')
    expect(space.inbox).toEqual([])
    await expect(storage.addToSpace(BOT, 'a.txt', new Uint8Array([1]), 'darwin')).rejects.toThrow()
    expect(await readdir(outside)).toEqual(['secret.txt'])
  })

  it('saves handed files into the inbox under a name of their own', async () => {
    const a = await storage.addToSpace(BOT, 'report.pdf', new Uint8Array([1, 2, 3]), 'darwin')
    expect(a.name).toBe('report.pdf')
    // The same name and size is the same file.
    const same = await storage.addToSpace(BOT, 'report.pdf', new Uint8Array([1, 2, 3]), 'darwin')
    expect(same.name).toBe('report.pdf')
    const other = await storage.addToSpace(BOT, 'report.pdf', new Uint8Array([9]), 'darwin')
    expect(other.name).toBe('report (2).pdf')
    expect((await readdir(path.join(root, 'inbox'))).sort()).toEqual([
      'report (2).pdf',
      'report.pdf',
    ])
    expect([...(await readFile(path.join(root, 'inbox', 'report (2).pdf')))]).toEqual([9])
  })

  it('keeps a handed file inside the inbox whatever its name says', async () => {
    const saved = await storage.addToSpace(BOT, '../../escape.txt', new Uint8Array([1]), 'darwin')
    expect(saved.name).not.toContain('/')
    expect(await readdir(path.join(root, 'inbox'))).toEqual([saved.name])
    await expect(readdir(path.join(tmpDir, 'escape.txt'))).rejects.toThrow()
  })

  it('refuses a file larger than the limit', async () => {
    await expect(
      storage.addToSpace(BOT, 'big.bin', new Uint8Array(BOT_SPACE_ADD_MAX_BYTES + 1), 'darwin'),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('clears the temporary part of what lay there longer than a week', async () => {
    const now = Date.now()
    const temp = path.join(root, 'tmp')
    await writeFile(path.join(temp, 'old.log'), 'old')
    await writeFile(path.join(temp, 'fresh.log'), 'fresh')
    await mkdir(path.join(temp, 'old-dir'))
    await writeFile(path.join(temp, 'old-dir', 'inner.txt'), 'x')
    await writeFile(path.join(root, 'notes', 'old-note.md'), 'keep')
    const old = (now - 8 * DAY_MS) / 1000
    await utimes(path.join(temp, 'old.log'), old, old)
    await utimes(path.join(temp, 'old-dir'), old, old)
    await utimes(path.join(root, 'notes', 'old-note.md'), old, old)
    const sixDays = (now - 6 * DAY_MS) / 1000
    await utimes(path.join(temp, 'fresh.log'), sixDays, sixDays)

    const removed = await storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, 'darwin')
    expect(removed).toBe(2)
    expect(await readdir(temp)).toEqual(['fresh.log'])
    expect(await readdir(path.join(root, 'notes'))).toEqual(['old-note.md'])
  })

  it('never follows a link in the temporary part', async () => {
    const outside = path.join(tmpDir, 'outside')
    await mkdir(outside)
    await writeFile(path.join(outside, 'keep.txt'), 'keep')
    const link = path.join(root, 'tmp', 'link')
    await symlink(outside, link)
    const now = Date.now()
    const removed = await storage.sweepTemp(BOT, now + 8 * DAY_MS, BOT_SPACE_TEMP_KEEP_MS, 'darwin')
    expect(removed).toBe(1)
    expect(await readdir(path.join(root, 'tmp'))).toEqual([])
    expect(await readdir(outside)).toEqual(['keep.txt'])

    // A temporary part that is itself a link is left alone.
    await rm(path.join(root, 'tmp'), { recursive: true })
    await symlink(outside, path.join(root, 'tmp'))
    expect(await storage.sweepTemp(BOT, now + 8 * DAY_MS, BOT_SPACE_TEMP_KEEP_MS, 'darwin')).toBe(0)
    expect(await readdir(outside)).toEqual(['keep.txt'])
  })

  it('infers lowercase extensions from mimeType when pasted attachments lack one and preserves deduplication', async () => {
    const first = await storage.addToSpace(
      BOT,
      '图片 1',
      new Uint8Array([1, 2, 3]),
      'darwin',
      'IMAGE/PNG; charset=binary',
    )
    expect(first.name).toBe('图片 1.png')
    expect(first.path).toBe('inbox/图片 1.png')

    // 同名且同字节长度视为同一文件，不重复保存。
    const duplicate = await storage.addToSpace(
      BOT,
      '图片 1',
      new Uint8Array([1, 2, 3]),
      'darwin',
      'image/png',
    )
    expect(duplicate.name).toBe('图片 1.png')

    // 同名但内容不同应按补齐后缀后的基名自动编号。
    const second = await storage.addToSpace(
      BOT,
      '图片 1',
      new Uint8Array([4, 5, 6, 7]),
      'darwin',
      'image/png',
    )
    expect(second.name).toBe('图片 1 (2).png')

    const jpeg = await storage.addToSpace(
      BOT,
      'image',
      new Uint8Array([10, 20]),
      'darwin',
      'image/jpeg',
    )
    expect(jpeg.name).toBe('image.jpg')

    expect((await readdir(path.join(root, 'inbox'))).sort()).toEqual([
      'image.jpg',
      '图片 1 (2).png',
      '图片 1.png',
    ])
  })

  it('falls back to magic bytes when mimeType is absent or generic octet-stream', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const gifBytes = new TextEncoder().encode('GIF89a\x01\x00\x01\x00')
    const webpBytes = new TextEncoder().encode('RIFF\x24\x00\x00\x00WEBPVP8 ')
    const bmpBytes = new Uint8Array([
      0x42, 0x4d, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0e, 0x00, 0x00, 0x00,
    ])
    const svgBytes = new TextEncoder().encode(
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>',
    )
    const wavBytes = new TextEncoder().encode('RIFF\x24\x00\x00\x00WAVEfmt ')
    const mp3Id3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00])
    const mp3FrameBytes = new Uint8Array([0xff, 0xfb, 0x90, 0x00])
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n')

    expect((await storage.addToSpace(BOT, 'clip-png', pngBytes, 'darwin')).name).toBe(
      'clip-png.png',
    )
    expect(
      (await storage.addToSpace(BOT, 'clip-jpg', jpegBytes, 'darwin', 'application/octet-stream'))
        .name,
    ).toBe('clip-jpg.jpg')
    expect((await storage.addToSpace(BOT, 'clip-gif', gifBytes, 'darwin')).name).toBe(
      'clip-gif.gif',
    )
    expect((await storage.addToSpace(BOT, 'clip-webp', webpBytes, 'darwin')).name).toBe(
      'clip-webp.webp',
    )
    expect((await storage.addToSpace(BOT, 'clip-bmp', bmpBytes, 'darwin')).name).toBe(
      'clip-bmp.bmp',
    )
    expect((await storage.addToSpace(BOT, 'clip-svg', svgBytes, 'darwin')).name).toBe(
      'clip-svg.svg',
    )
    expect((await storage.addToSpace(BOT, 'clip-wav', wavBytes, 'darwin')).name).toBe(
      'clip-wav.wav',
    )
    expect((await storage.addToSpace(BOT, 'clip-mp3', mp3Id3Bytes, 'darwin')).name).toBe(
      'clip-mp3.mp3',
    )
    expect(sniffSpaceFileExtension(mp3FrameBytes)).toBe('.mp3')
    expect((await storage.addToSpace(BOT, 'clip-pdf', pdfBytes, 'darwin')).name).toBe(
      'clip-pdf.pdf',
    )

    // 普通以 BM 开头的文本不满足 BMP 文件头结构，不应误判为 .bmp。
    const plainBmText = new TextEncoder().encode('BM benchmark summary text')
    expect((await storage.addToSpace(BOT, 'NOTES', plainBmText, 'darwin')).name).toBe('NOTES')
  })

  it('does not double-append extensions and preserves safe filename boundaries', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

    // 已有扩展名（含大写或自定义扩展名）保持原样，不重复追加。
    expect(resolveSpaceFileName('screenshot.png', pngBytes, 'image/png')).toBe('screenshot.png')
    expect(resolveSpaceFileName('SCREENSHOT.PNG', pngBytes, 'image/png')).toBe('SCREENSHOT.PNG')
    expect(resolveSpaceFileName('archive.tar.gz', new Uint8Array([1]), 'application/gzip')).toBe(
      'archive.tar.gz',
    )

    // 路径穿越、非法字符、尾随点与版本号后缀边界。
    expect(resolveSpaceFileName('../../dir/image', pngBytes, 'image/png')).toBe('image.png')
    expect(resolveSpaceFileName('a:b*c?d', pngBytes, 'image/png')).toBe('a_b_c_d.png')
    expect(resolveSpaceFileName('image.', pngBytes, 'image/png')).toBe('image.png')
    expect(resolveSpaceFileName('截图 v1.2', pngBytes, 'image/png')).toBe('截图 v1.2.png')

    // 超长无后缀名补齐后总长度仍不超过 200 字符。
    const longName = 'a'.repeat(250)
    const resolvedLong = resolveSpaceFileName(longName, pngBytes, 'image/png')
    expect(resolvedLong.endsWith('.png')).toBe(true)
    expect(resolvedLong.length).toBeLessThanOrEqual(200)

    // 非法文件名（隐藏文件、空名、. / ..）仍然拒绝，绝不会因扩展名补齐绕过校验。
    for (const bad of ['', '   ', '.', '..', '.hidden', '../../.env']) {
      expect(() => resolveSpaceFileName(bad, pngBytes, 'image/png')).toThrow(/Invalid file name/)
    }
  })
})
