import zlib from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativeImage } from 'electron'
import { jpegWidthOf } from '../artifacts/thumbnails'
import { encodeBgraToDataUrl, encodeBgraToPng } from './png-codec'
import { PngEncoderWorker } from './png-encoder'

/** 独立标准 PNG 解码校验器：校验签名、块 CRC32、IHDR 与反滤波，返回直通 RGBA 像素。 */
function decodeAndVerifyPng(png: Uint8Array): {
  width: number
  height: number
  bitDepth: number
  colorType: number
  rgba: Uint8Array
} {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let i = 0; i < sig.length; i++) {
    expect(png[i]).toBe(sig[i])
  }

  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatChunks: Uint8Array[] = []
  let sawIend = false

  while (offset < png.byteLength) {
    const length = view.getUint32(offset, false)
    const type = String.fromCharCode(
      png[offset + 4]!,
      png[offset + 5]!,
      png[offset + 6]!,
      png[offset + 7]!,
    )
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    const data = png.subarray(dataStart, dataEnd)
    const storedCrc = view.getUint32(dataEnd, false)
    const computedCrc = zlib.crc32(png.subarray(offset + 4, dataEnd)) >>> 0
    expect(storedCrc).toBe(computedCrc)

    if (type === 'IHDR') {
      const ihdrView = new DataView(data.buffer, data.byteOffset, data.byteLength)
      width = ihdrView.getUint32(0, false)
      height = ihdrView.getUint32(4, false)
      bitDepth = data[8]!
      colorType = data[9]!
    } else if (type === 'IDAT') {
      idatChunks.push(data)
    } else if (type === 'IEND') {
      sawIend = true
      expect(length).toBe(0)
    }
    offset = dataEnd + 4
  }

  expect(sawIend).toBe(true)
  expect(width).toBeGreaterThan(0)
  expect(height).toBeGreaterThan(0)
  expect(bitDepth).toBe(8)
  expect(colorType).toBe(6)

  const compressed = Buffer.concat(idatChunks)
  const raw = zlib.inflateSync(compressed)
  const stride = width * 4
  expect(raw.byteLength).toBe(height * (stride + 1))

  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1)
    const filter = raw[rowStart]!
    const outStart = y * stride
    for (let x = 0; x < stride; x++) {
      const cur = raw[rowStart + 1 + x]!
      const left = x >= 4 ? rgba[outStart + x - 4]! : 0
      const up = y > 0 ? rgba[outStart - stride + x]! : 0
      const upLeft = y > 0 && x >= 4 ? rgba[outStart - stride + x - 4]! : 0
      if (filter === 0) {
        rgba[outStart + x] = cur
      } else if (filter === 1) {
        rgba[outStart + x] = (cur + left) & 0xff
      } else if (filter === 2) {
        rgba[outStart + x] = (cur + up) & 0xff
      } else if (filter === 3) {
        rgba[outStart + x] = (cur + ((left + up) >> 1)) & 0xff
      } else if (filter === 4) {
        const p = left + up - upLeft
        const pa = Math.abs(p - left)
        const pb = Math.abs(p - up)
        const pc = Math.abs(p - upLeft)
        const pr = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft
        rgba[outStart + x] = (cur + pr) & 0xff
      } else {
        throw new Error(`未知 PNG 滤波类型: ${filter}`)
      }
    }
  }
  return { width, height, bitDepth, colorType, rgba }
}

/** 构造模拟 BGRA（预乘 Alpha）位图与对应的期望直通 RGBA 像素数组。 */
function makePatternBgra(
  width: number,
  height: number,
  includeAlpha = false,
): { bgra: Uint8Array; expectedRgba: Uint8Array } {
  const bgra = new Uint8Array(width * height * 4)
  const expectedRgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const r = (x * 17 + y * 31) & 0xff
      const g = (x * 7 + y * 53 + 40) & 0xff
      const b = (x * 29 + y * 11 + 90) & 0xff
      const a = includeAlpha ? ((x + y) % 3 === 0 ? 0 : (x + y) % 3 === 1 ? 128 : 255) : 255

      if (a === 255) {
        bgra[i] = b
        bgra[i + 1] = g
        bgra[i + 2] = r
        bgra[i + 3] = 255
        expectedRgba[i] = r
        expectedRgba[i + 1] = g
        expectedRgba[i + 2] = b
        expectedRgba[i + 3] = 255
      } else if (a === 0) {
        bgra[i] = 0
        bgra[i + 1] = 0
        bgra[i + 2] = 0
        bgra[i + 3] = 0
        expectedRgba[i] = 0
        expectedRgba[i + 1] = 0
        expectedRgba[i + 2] = 0
        expectedRgba[i + 3] = 0
      } else {
        // 写入预乘 Alpha 的 BGRA，并按与编码器一致的反预乘规则计算直通期望值。
        const pb = Math.round((b * a) / 255)
        const pg = Math.round((g * a) / 255)
        const pr = Math.round((r * a) / 255)
        bgra[i] = pb
        bgra[i + 1] = pg
        bgra[i + 2] = pr
        bgra[i + 3] = a
        const half = a >> 1
        expectedRgba[i] = Math.min(255, ((pr * 255 + half) / a) | 0)
        expectedRgba[i + 1] = Math.min(255, ((pg * 255 + half) / a) | 0)
        expectedRgba[i + 2] = Math.min(255, ((pb * 255 + half) / a) | 0)
        expectedRgba[i + 3] = a
      }
    }
  }
  return { bgra, expectedRgba }
}

const encoders: PngEncoderWorker[] = []

afterEach(async () => {
  for (const encoder of encoders.splice(0)) {
    await encoder.shutdown()
  }
})

describe('encodeBgraToPng / encodeBgraToDataUrl', () => {
  it.each([
    { width: 1, height: 1, alpha: false },
    { width: 7, height: 5, alpha: false },
    { width: 64, height: 48, alpha: false },
    { width: 33, height: 29, alpha: true },
  ])('无损编码并逐像素还原 $width×$height（alpha=$alpha）', ({ width, height, alpha }) => {
    const { bgra, expectedRgba } = makePatternBgra(width, height, alpha)
    const png = encodeBgraToPng(bgra, width, height)
    const decoded = decodeAndVerifyPng(png)
    expect(decoded.width).toBe(width)
    expect(decoded.height).toBe(height)
    expect(Buffer.from(decoded.rgba).equals(Buffer.from(expectedRgba))).toBe(true)

    const dataUrl = encodeBgraToDataUrl(bgra, width, height)
    expect(dataUrl.startsWith('data:image/png;base64,')).toBe(true)
    const fromUrl = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64')
    expect(fromUrl.equals(Buffer.from(png))).toBe(true)
  })
})

describe('PngEncoderWorker 常驻后台线程', () => {
  it('通过 Transferable 零拷贝在常驻 worker 中并发编码 PNG 与 Data URL，不触发主线程同步回退', async () => {
    const encoder = new PngEncoderWorker()
    encoders.push(encoder)

    const { bgra, expectedRgba } = makePatternBgra(200, 120, true)
    const ownedBuffer = new Uint8Array(bgra).buffer
    const bitmap = Buffer.from(ownedBuffer)
    const toPNG = vi.fn(() => Buffer.from('FALLBACK_PNG'))
    const toDataURL = vi.fn(() => 'data:image/png;base64,FALLBACK')
    const fakeImage = {
      isEmpty: () => false,
      getSize: () => ({ width: 200, height: 120 }),
      getScaleFactors: () => [1],
      toBitmap: () => bitmap,
      toPNG,
      toDataURL,
    } as unknown as NativeImage

    const png = await encoder.encodeNativeImageToPng(fakeImage)
    expect(toPNG).not.toHaveBeenCalled()
    // 独占 ArrayBuffer 已被零拷贝 transfer 给 worker，主线程侧长度归零。
    expect(ownedBuffer.byteLength).toBe(0)
    const decoded = decodeAndVerifyPng(png)
    expect(decoded.width).toBe(200)
    expect(decoded.height).toBe(120)
    expect(Buffer.from(decoded.rgba).equals(Buffer.from(expectedRgba))).toBe(true)

    // 并发编码多张不同尺寸图像为 Data URL。
    const sizes = [
      [32, 24],
      [65, 31],
      [128, 96],
    ] as const
    const results = await Promise.all(
      sizes.map(async ([w, h]) => {
        const pattern = makePatternBgra(w, h, false)
        const buf = Buffer.from(new Uint8Array(pattern.bgra).buffer)
        const img = {
          isEmpty: () => false,
          getSize: () => ({ width: w, height: h }),
          toBitmap: () => buf,
          toPNG,
          toDataURL,
        } as unknown as NativeImage
        const url = await encoder.encodeNativeImageToDataUrl(img)
        return { w, h, url, expected: pattern.expectedRgba }
      }),
    )

    expect(toDataURL).not.toHaveBeenCalled()
    for (const item of results) {
      expect(item.url.startsWith('data:image/png;base64,')).toBe(true)
      const bytes = Buffer.from(item.url.slice('data:image/png;base64,'.length), 'base64')
      const out = decodeAndVerifyPng(bytes)
      expect(out.width).toBe(item.w)
      expect(out.height).toBe(item.h)
      expect(Buffer.from(out.rgba).equals(Buffer.from(item.expected))).toBe(true)
    }
  })

  it('HiDPI 场景下正确按缩放因子推导物理像素尺寸，且共享 Buffer 切片不被误 detach', async () => {
    const encoder = new PngEncoderWorker()
    encoders.push(encoder)

    const { bgra, expectedRgba } = makePatternBgra(80, 60, false)
    // 模拟嵌入在更大共享缓冲中的切片视图（byteOffset > 0）。
    const shared = new ArrayBuffer(bgra.byteLength + 128)
    const sliceView = Buffer.from(shared, 64, bgra.byteLength)
    sliceView.set(bgra)

    const fakeHiDpi = {
      isEmpty: () => false,
      // 模拟 getSize() 返回 1x 逻辑尺寸 40×30，而 toBitmap() 返回 2x 物理像素 80×60。
      getSize: () => ({ width: 40, height: 30 }),
      getScaleFactors: () => [2],
      toBitmap: () => sliceView,
      toPNG: vi.fn(() => Buffer.from('FALLBACK')),
      toDataURL: vi.fn(() => 'data:image/png;base64,FALLBACK'),
    } as unknown as NativeImage

    const png = await encoder.encodeNativeImageToPng(fakeHiDpi)
    expect(shared.byteLength).toBe(bgra.byteLength + 128)
    const decoded = decodeAndVerifyPng(png)
    expect(decoded.width).toBe(80)
    expect(decoded.height).toBe(60)
    expect(Buffer.from(decoded.rgba).equals(Buffer.from(expectedRgba))).toBe(true)
  })

  it('worker 不可用或图像对象缺少位图尺寸信息时安全回退原生同步编码', async () => {
    const brokenEncoder = new PngEncoderWorker({ workerPath: null })
    encoders.push(brokenEncoder)

    const { bgra } = makePatternBgra(16, 16, false)
    const toPNG = vi.fn(() => Buffer.from('SYNC_PNG'))
    const toDataURL = vi.fn(() => 'data:image/png;base64,SYNC_URL')
    const validImage = {
      isEmpty: () => false,
      getSize: () => ({ width: 16, height: 16 }),
      toBitmap: () => Buffer.from(bgra),
      toPNG,
      toDataURL,
    } as unknown as NativeImage

    expect((await brokenEncoder.encodeNativeImageToPng(validImage)).toString()).toBe('SYNC_PNG')
    expect(await brokenEncoder.encodeNativeImageToDataUrl(validImage)).toBe(
      'data:image/png;base64,SYNC_URL',
    )
    expect(toPNG).toHaveBeenCalledTimes(1)
    expect(toDataURL).toHaveBeenCalledTimes(1)

    // 缺少 getSize / 字节数不匹配的测试替身对象直接走回退，不抛出异常。
    const mockEncoder = new PngEncoderWorker()
    encoders.push(mockEncoder)
    const mockImage = {
      isEmpty: () => false,
      toBitmap: () => Buffer.from('STILL'),
      toDataURL: () => 'data:image/png;base64,STILL',
      toPNG: () => Buffer.from('STILL'),
    } as unknown as NativeImage
    expect(await mockEncoder.encodeNativeImageToDataUrl(mockImage)).toBe(
      'data:image/png;base64,STILL',
    )
  })
})

describe('jpegWidthOf', () => {
  it('能正确从 SOF0 / SOF2 段解析 JPEG 宽度，并对非法数据返回 null', () => {
    // 构造极简合法 JPEG：SOI + APP0(4B) + SOF0(width=720, height=450) + SOS + EOI
    const jpeg = new Uint8Array([
      0xff,
      0xd8, // SOI
      0xff,
      0xe0,
      0x00,
      0x04,
      0x00,
      0x00, // APP0
      0xff,
      0xc0,
      0x00,
      0x0b,
      0x08, // SOF0, len=11, 8-bit
      0x01,
      0xc2, // height = 450
      0x02,
      0xd0, // width = 720
      0x01,
      0x01,
      0x11,
      0x00,
      0xff,
      0xda,
      0x00,
      0x02, // SOS
      0xff,
      0xd9, // EOI
    ])
    expect(jpegWidthOf(jpeg)).toBe(720)
    expect(jpegWidthOf(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull()
    expect(jpegWidthOf(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]))).toBeNull()
  })
})
