import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  compressDeviceScreenshotFile,
  DEVICE_SCREENSHOT_JPEG_QUALITY,
  DEVICE_SCREENSHOT_MAX_SIDE,
  readPngDimensions,
} from './screenshot-compress'

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-screenshot-compress-test-'))
  tempDirs.push(dir)
  return dir
}

function makeFakePngHeader(width: number, height: number, totalBytes = 64): Buffer {
  const buf = Buffer.alloc(Math.max(24, totalBytes))
  PNG_SIG.copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width >>> 0, 16)
  buf.writeUInt32BE(height >>> 0, 20)
  return buf
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([len, tag, data, crc])
}

function makeValidPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2 // 8-bit RGB
  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0
    for (let x = 0; x < width; x++) {
      const i = y * stride + 1 + x * 3
      raw[i] = (x * 7 + y * 3) & 0xff
      raw[i + 1] = ((x * 13) ^ (y * 11)) & 0xff
      raw[i + 2] = (x + y * 5) & 0xff
    }
  }
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('readPngDimensions', () => {
  it('reads width and height from valid PNG buffers including non-zero byteOffset views', () => {
    const png = makeFakePngHeader(1320, 2868)
    expect(readPngDimensions(png)).toEqual({ width: 1320, height: 2868 })

    const padded = Buffer.concat([Buffer.from([1, 2, 3, 4, 5]), png])
    const view = new Uint8Array(padded.buffer, padded.byteOffset + 5, png.byteLength)
    expect(readPngDimensions(view)).toEqual({ width: 1320, height: 2868 })
  })

  it('returns null for truncated, non-PNG, non-IHDR, or zero-dimension buffers', () => {
    expect(readPngDimensions(Buffer.alloc(0))).toBeNull()
    expect(readPngDimensions(makeFakePngHeader(100, 200).subarray(0, 23))).toBeNull()
    expect(readPngDimensions(FAKE_JPEG)).toBeNull()

    const wrongChunk = makeFakePngHeader(100, 200)
    wrongChunk.write('IDAT', 12, 'ascii')
    expect(readPngDimensions(wrongChunk)).toBeNull()

    expect(readPngDimensions(makeFakePngHeader(0, 200))).toBeNull()
    expect(readPngDimensions(makeFakePngHeader(200, 0))).toBeNull()
    expect(readPngDimensions(makeFakePngHeader(0x80000000, 200))).toBeNull()
  })
})

describe('compressDeviceScreenshotFile', () => {
  it('passes -Z on macOS for oversized PNGs, adopts smaller JPEG, and cleans up the temp jpg', async () => {
    const dir = await makeTempDir()
    const filePath = path.join(dir, 'capture.png')
    const rawPng = makeFakePngHeader(1320, 2868, 4096)
    await writeFile(filePath, rawPng)

    const recordedArgs: string[][] = []
    const result = await compressDeviceScreenshotFile(filePath, rawPng, {
      platform: 'darwin',
      runSips: async (args) => {
        recordedArgs.push(args)
        const outPath = args[args.indexOf('--out') + 1]!
        expect(path.dirname(outPath)).toBe(dir)
        expect(outPath.endsWith('.jpg')).toBe(true)
        await writeFile(outPath, FAKE_JPEG)
      },
    })

    expect(recordedArgs).toHaveLength(1)
    expect(recordedArgs[0]!.slice(0, 8)).toEqual([
      '-Z',
      String(DEVICE_SCREENSHOT_MAX_SIDE),
      '-s',
      'format',
      'jpeg',
      '-s',
      'formatOptions',
      String(DEVICE_SCREENSHOT_JPEG_QUALITY),
    ])
    expect(recordedArgs[0]![8]).toBe(filePath)
    expect(recordedArgs[0]![9]).toBe('--out')
    expect(result).toEqual({ bytes: FAKE_JPEG, mimeType: 'image/jpeg' })
    expect(await readdir(dir)).toEqual(['capture.png'])
  })

  it('omits -Z for captures at or below the max side so small screenshots are never upscaled', async () => {
    const dir = await makeTempDir()
    const filePath = path.join(dir, 'small.png')
    const rawPng = makeFakePngHeader(800, 1600, 2048)
    await writeFile(filePath, rawPng)

    const recordedArgs: string[][] = []
    const result = await compressDeviceScreenshotFile(filePath, rawPng, {
      platform: 'darwin',
      runSips: async (args) => {
        recordedArgs.push(args)
        await writeFile(args[args.indexOf('--out') + 1]!, FAKE_JPEG)
      },
    })

    expect(recordedArgs).toHaveLength(1)
    expect(recordedArgs[0]).not.toContain('-Z')
    expect(recordedArgs[0]!.slice(0, 6)).toEqual([
      '-s',
      'format',
      'jpeg',
      '-s',
      'formatOptions',
      String(DEVICE_SCREENSHOT_JPEG_QUALITY),
    ])
    expect(result).toEqual({ bytes: FAKE_JPEG, mimeType: 'image/jpeg' })
    expect(await readdir(dir)).toEqual(['small.png'])
  })

  it('falls back to PNG when JPEG output is not smaller, has invalid magic bytes, or sips fails', async () => {
    const dir = await makeTempDir()
    const filePath = path.join(dir, 'guard.png')
    const rawPng = makeFakePngHeader(2400, 1200, 128)
    await writeFile(filePath, rawPng)

    // Larger JPEG output is rejected.
    const largerJpeg = Buffer.concat([FAKE_JPEG, Buffer.alloc(256, 0xaa)])
    const largerResult = await compressDeviceScreenshotFile(filePath, rawPng, {
      platform: 'darwin',
      runSips: async (args) => {
        await writeFile(args[args.indexOf('--out') + 1]!, largerJpeg)
      },
    })
    expect(largerResult).toEqual({ bytes: rawPng, mimeType: 'image/png' })
    expect(await readdir(dir)).toEqual(['guard.png'])

    // Invalid JPEG magic bytes are rejected.
    const badMagicResult = await compressDeviceScreenshotFile(filePath, rawPng, {
      platform: 'darwin',
      runSips: async (args) => {
        await writeFile(args[args.indexOf('--out') + 1]!, Buffer.from('not-jpeg'))
      },
    })
    expect(badMagicResult).toEqual({ bytes: rawPng, mimeType: 'image/png' })
    expect(await readdir(dir)).toEqual(['guard.png'])

    // sips error falls back safely and still cleans up any partial temp file.
    const failedResult = await compressDeviceScreenshotFile(filePath, rawPng, {
      platform: 'darwin',
      runSips: async (args) => {
        await writeFile(args[args.indexOf('--out') + 1]!, Buffer.from('partial'))
        throw new Error('sips failed')
      },
    })
    expect(failedResult).toEqual({ bytes: rawPng, mimeType: 'image/png' })
    expect(await readdir(dir)).toEqual(['guard.png'])
  })

  it('passes through untouched on non-darwin platforms, aborted signals, and already-JPEG buffers', async () => {
    const rawPng = makeFakePngHeader(1320, 2868, 4096)
    let called = 0
    const runSips = async () => {
      called += 1
    }

    expect(
      await compressDeviceScreenshotFile('/tmp/win.png', rawPng, { platform: 'win32', runSips }),
    ).toEqual({ bytes: rawPng, mimeType: 'image/png' })
    expect(
      await compressDeviceScreenshotFile('/tmp/linux.png', rawPng, { platform: 'linux', runSips }),
    ).toEqual({ bytes: rawPng, mimeType: 'image/png' })

    const controller = new AbortController()
    controller.abort()
    expect(
      await compressDeviceScreenshotFile('/tmp/aborted.png', rawPng, {
        platform: 'darwin',
        signal: controller.signal,
        runSips,
      }),
    ).toEqual({ bytes: rawPng, mimeType: 'image/png' })

    expect(
      await compressDeviceScreenshotFile('/tmp/already.jpg', FAKE_JPEG, {
        platform: 'darwin',
        runSips,
      }),
    ).toEqual({ bytes: FAKE_JPEG, mimeType: 'image/jpeg' })
    expect(called).toBe(0)
  })

  it.runIf(process.platform === 'darwin')(
    'downscales and JPEG-encodes a real oversized PNG via macOS sips without leaving temp files',
    async () => {
      const dir = await makeTempDir()
      const filePath = path.join(dir, 'real.png')
      const rawPng = makeValidPng(900, 1800)
      await writeFile(filePath, rawPng)

      const result = await compressDeviceScreenshotFile(filePath, rawPng, { platform: 'darwin' })

      expect(result.mimeType).toBe('image/jpeg')
      expect(result.bytes.byteLength).toBeGreaterThan(0)
      expect(result.bytes.byteLength).toBeLessThan(rawPng.byteLength)
      expect(result.bytes[0]).toBe(0xff)
      expect(result.bytes[1]).toBe(0xd8)
      expect(result.bytes[2]).toBe(0xff)
      expect(await readdir(dir)).toEqual(['real.png'])
    },
  )
})
