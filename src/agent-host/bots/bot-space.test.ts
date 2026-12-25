// A Bot's space on disk: its three parts, files handed to it, and the temporary part's cleanup.

import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_SPACE_ADD_MAX_BYTES, BOT_SPACE_TEMP_KEEP_MS } from '@shared/bots'
import {
  BotStorage,
  resolveSpaceFileName,
  scanWorkspaceBytes,
  sniffSpaceFileExtension,
} from './storage'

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

  it('compares file contents when name and byte size match, numbering distinct files and keeping lstat symlink checks', async () => {
    const devConfig = new TextEncoder().encode('{"env":"dev"}')
    const prdConfig = new TextEncoder().encode('{"env":"prd"}')
    const stgConfig = new TextEncoder().encode('{"env":"stg"}')
    expect(devConfig.byteLength).toBe(prdConfig.byteLength)

    const first = await storage.addToSpace(BOT, 'config.json', devConfig, 'darwin')
    expect(first.name).toBe('config.json')

    // Same name and length, different bytes: must save as next numbered name instead of reusing.
    const second = await storage.addToSpace(BOT, 'config.json', prdConfig, 'darwin')
    expect(second.name).toBe('config (2).json')

    // Re-uploading the second version reuses config (2).json instead of creating a third copy.
    const secondAgain = await storage.addToSpace(BOT, 'config.json', prdConfig, 'darwin')
    expect(secondAgain.name).toBe('config (2).json')

    // A third distinct same-length file advances to (3).
    const third = await storage.addToSpace(BOT, 'config.json', stgConfig, 'darwin')
    expect(third.name).toBe('config (3).json')

    expect(await readFile(path.join(root, 'inbox', 'config.json'), 'utf8')).toBe('{"env":"dev"}')
    expect(await readFile(path.join(root, 'inbox', 'config (2).json'), 'utf8')).toBe(
      '{"env":"prd"}',
    )
    expect(await readFile(path.join(root, 'inbox', 'config (3).json'), 'utf8')).toBe(
      '{"env":"stg"}',
    )

    // Multi-chunk (>64 KiB) files differing only at the last byte are still distinguished.
    const largeA = new Uint8Array(150 * 1024)
    largeA.fill(0x41)
    const largeB = new Uint8Array(largeA)
    largeB[largeB.length - 1] = 0x42
    expect((await storage.addToSpace(BOT, 'blob.bin', largeA, 'darwin')).name).toBe('blob.bin')
    expect((await storage.addToSpace(BOT, 'blob.bin', largeA, 'darwin')).name).toBe('blob.bin')
    expect((await storage.addToSpace(BOT, 'blob.bin', largeB, 'darwin')).name).toBe('blob (2).bin')

    // A symlink in inbox with the same name and target bytes is never followed or reused.
    const outside = path.join(tmpDir, 'linked-target.txt')
    const linkBytes = new TextEncoder().encode('PASS')
    await writeFile(outside, linkBytes)
    await symlink(outside, path.join(root, 'inbox', 'status.txt'))
    const saved = await storage.addToSpace(BOT, 'status.txt', linkBytes, 'darwin')
    expect(saved.name).toBe('status (2).txt')
    expect(await readFile(path.join(root, 'inbox', 'status (2).txt'), 'utf8')).toBe('PASS')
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

  it('tells an SVG from other text after hundreds of comments at once', () => {
    const notes = '<!--a-->'.repeat(500)
    const started = performance.now()
    expect(sniffSpaceFileExtension(Buffer.from(`${notes}<svg/>`))).toBe('.svg')
    expect(sniffSpaceFileExtension(Buffer.from(`${notes}<html>`))).toBeNull()
    expect(sniffSpaceFileExtension(Buffer.from(notes.repeat(10)))).toBeNull()
    expect(performance.now() - started).toBeLessThan(1_000)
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

  it('scans workspace bytes with symlink skipping, entry/time/depth caps, and event-loop yields', async () => {
    const outside = path.join(tmpDir, 'outside-scan')
    await mkdir(outside)
    await writeFile(path.join(outside, 'huge.bin'), Buffer.alloc(4096))

    const nested = path.join(root, 'notes', 'nested', 'deep')
    await mkdir(nested, { recursive: true })
    await writeFile(path.join(root, 'notes', 'a.txt'), '12345')
    await writeFile(path.join(root, 'notes', 'nested', 'b.txt'), '123456')
    await writeFile(path.join(nested, 'c.txt'), '1234567')
    await symlink(path.join(outside, 'huge.bin'), path.join(root, 'notes', 'link-file.bin'))
    await symlink(outside, path.join(root, 'notes', 'link-dir'))

    // 正常扫描计入全部常规文件并严格忽略符号链接。
    const full = await scanWorkspaceBytes(root)
    expect(full.truncated).toBe(false)
    expect(full.totalBytes).toBe(5 + 6 + 7)

    // 深度上限保护：仅遍历到 depth=1 时不进入 notes/nested/deep。
    const shallow = await scanWorkspaceBytes(root, { maxDepth: 1 })
    expect(shallow.totalBytes).toBe(5)

    // 条目上限保护：触发 maxEntries 时提前安全截断。
    const cappedEntries = await scanWorkspaceBytes(root, { maxEntries: 3 })
    expect(cappedEntries.truncated).toBe(true)
    expect(cappedEntries.visitedEntries).toBeLessThanOrEqual(3)

    // 时间预算保护：时钟跨过 maxDurationMs 时提前收口。
    let tick = 1000
    const timedOut = await scanWorkspaceBytes(root, {
      maxDurationMs: 50,
      now: () => {
        const current = tick
        tick += 30
        return current
      },
    })
    expect(timedOut.truncated).toBe(true)

    // 事件循环让出保护：大量小文件扫描期间允许 setImmediate 回调插入执行，避免饿死其他 RPC。
    const manyDir = path.join(root, 'tmp', 'many')
    await mkdir(manyDir, { recursive: true })
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => writeFile(path.join(manyDir, `f-${i}.txt`), 'ab')),
    )
    let interleaved = false
    const scanPromise = scanWorkspaceBytes(manyDir, { concurrency: 2, yieldEvery: 4 })
    setImmediate(() => {
      interleaved = true
    })
    const manyResult = await scanPromise
    expect(manyResult.truncated).toBe(false)
    expect(manyResult.totalBytes).toBe(80)
    expect(interleaved).toBe(true)
  })

  it('caches workspace bytes within TTL and invalidates immediately on workspace mutations', async () => {
    let clock = Date.now()
    const cachedStorage = new BotStorage(tmpDir, () => {}, {
      workspaceBytesCacheTtlMs: 30_000,
      now: () => clock,
    })
    const deepDir = path.join(root, 'notes', 'sub', 'leaf')
    await mkdir(deepDir, { recursive: true })
    await writeFile(path.join(deepDir, 'seed.txt'), '1234567890')

    const first = await cachedStorage.listSpace(BOT, 'darwin')
    expect(first.totalBytes).toBe(10)

    // 在 TTL 内修改深层子目录内容（不影响顶层 4 目录 mtime 指纹），应命中缓存而不全盘重扫。
    await writeFile(path.join(deepDir, 'seed.txt'), '12345678901234567890')
    const hit = await cachedStorage.listWorkspace(BOT, undefined, 'darwin')
    expect(hit.totalBytes).toBe(10)

    // 超过 TTL 后应重新扫描并反映最新字节数。
    clock += 31_000
    const refreshed = await cachedStorage.listSpace(BOT, 'darwin')
    expect(refreshed.totalBytes).toBe(20)

    // addToSpace 写入新文件后，即使时钟未前进也应立即失效缓存并返回新字节数。
    await cachedStorage.addToSpace(BOT, 'drop.txt', new Uint8Array([1, 2, 3, 4, 5]), 'darwin')
    const afterAdd = await cachedStorage.listSpace(BOT, 'darwin')
    expect(afterAdd.totalBytes).toBe(25)

    // sweepTemp 移除过期临时文件后立即失效缓存。
    const oldLog = path.join(root, 'tmp', 'expired.log')
    await writeFile(oldLog, '1234567')
    cachedStorage.invalidateWorkspaceBytesCache(BOT)
    expect((await cachedStorage.listSpace(BOT, 'darwin')).totalBytes).toBe(32)
    const later = Date.now() + 8 * DAY_MS
    const swept = await cachedStorage.sweepTemp(BOT, later, BOT_SPACE_TEMP_KEEP_MS, 'darwin')
    expect(swept.removed).toEqual([{ name: 'expired.log', bytes: 7 }])
    expect((await cachedStorage.listSpace(BOT, 'darwin')).totalBytes).toBe(25)

    // cleanWorkspace 清理后即使在同一毫秒也立即失效缓存。
    await cachedStorage.cleanWorkspace(BOT, undefined, 'darwin')
    const afterClean = await cachedStorage.listWorkspace(BOT, undefined, 'darwin')
    expect(afterClean.totalBytes).toBe(0)
  })

  it('prevents an invalidated in-flight workspace scan from poisoning subsequent cache reads', async () => {
    const clock = 50_000
    const cachedStorage = new BotStorage(tmpDir, () => {}, {
      workspaceBytesCacheTtlMs: 30_000,
      now: () => clock,
    })
    const batchDir = path.join(root, 'notes', 'batch')
    await mkdir(batchDir, { recursive: true })
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => writeFile(path.join(batchDir, `b-${i}.txt`), '12345')),
    )

    // 并发发起扫描与清空操作，确保旧扫描结果绝不会覆盖清理后的 0 字节状态。
    const staleScan = cachedStorage.listSpace(BOT, 'darwin')
    await cachedStorage.cleanWorkspace(BOT, undefined, 'darwin')
    await staleScan

    const afterClean = await cachedStorage.listSpace(BOT, 'darwin')
    expect(afterClean.totalBytes).toBe(0)
  })

  it('treats a space part removed between realpath and readdir as empty while preserving other errors and listWorkspace errors', async () => {
    await writeFile(path.join(root, 'notes', 'plan.md'), '# Plan')
    const inboxPath = path.join(root, 'inbox')

    // 1. Remove inbox right as readdir begins, after realpath succeeded.
    const racingStorage = new BotStorage(tmpDir, () => {}, {
      readDir: (async (
        target: Parameters<typeof readdir>[0],
        options?: Parameters<typeof readdir>[1],
      ) => {
        if (String(target).endsWith(`${path.sep}inbox`)) {
          await rm(inboxPath, { recursive: true, force: true })
        }
        return readdir(target, options as never)
      }) as typeof readdir,
    })
    const space = await racingStorage.listSpace(BOT, 'darwin')
    expect(space.inbox).toEqual([])
    expect(space.notes.map((e) => e.name)).toEqual(['plan.md'])

    // 2. Non-ENOENT errors (such as EACCES) are still reported.
    await mkdir(inboxPath, { recursive: true })
    const deniedStorage = new BotStorage(tmpDir, () => {}, {
      readDir: (async (
        target: Parameters<typeof readdir>[0],
        options?: Parameters<typeof readdir>[1],
      ) => {
        if (String(target).endsWith(`${path.sep}inbox`)) {
          const error = Object.assign(new Error('permission denied'), { code: 'EACCES' })
          throw error
        }
        return readdir(target, options as never)
      }) as typeof readdir,
    })
    await expect(deniedStorage.listSpace(BOT, 'darwin')).rejects.toMatchObject({ code: 'EACCES' })

    // 3. Explicit listWorkspace on a missing folder still reports an error.
    await expect(racingStorage.listWorkspace(BOT, 'inbox', 'darwin')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})
