// 无损 PNG 纯编码实现：将 BGRA（预乘 Alpha）原始位图在单趟内完成反预乘与 Sub 行滤波，
// 并使用 Node 内置 zlib DEFLATE + IEEE 802.3 CRC32 封装为标准 RGBA PNG 字节流或 Data URL。

import zlib from 'node:zlib'

/** 标准 PNG 文件头 8 字节魔数签名。 */
const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const CHUNK_IHDR = new Uint8Array([0x49, 0x48, 0x44, 0x52])
const CHUNK_IDAT = new Uint8Array([0x49, 0x44, 0x41, 0x54])
const CHUNK_IEND = new Uint8Array([0x49, 0x45, 0x4e, 0x44])

/** 兼顾编码速度与压缩率的无损 DEFLATE 压缩级别。 */
const PNG_DEFLATE_LEVEL = 3

export interface PngEncodeRequest {
  id: number
  buffer: ArrayBuffer
  width: number
  height: number
  format: 'png' | 'dataUrl'
}

export type PngEncodeReply =
  | { id: number; ok: true; format: 'png'; png: Uint8Array }
  | { id: number; ok: true; format: 'dataUrl'; dataUrl: string }
  | { id: number; ok: false; error: string }

/** 当运行环境不支持原生 `zlib.crc32` 时的标准 IEEE 802.3 CRC32 查找表。 */
let crc32Table: Uint32Array | null = null

function getCrc32Table(): Uint32Array {
  if (crc32Table) return crc32Table
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  crc32Table = table
  return table
}

/** 计算字节片段的 IEEE 802.3 CRC32，优先调用 Node 原生 C++ 实现。 */
function computeCrc32(data: Uint8Array, initial = 0): number {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(data, initial) >>> 0
  }
  const table = getCrc32Table()
  let c = (initial ^ 0xffffffff) >>> 0
  for (let i = 0; i < data.byteLength; i++) {
    c = table[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function writeUint32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff
  target[offset + 1] = (value >>> 16) & 0xff
  target[offset + 2] = (value >>> 8) & 0xff
  target[offset + 3] = value & 0xff
}

/** 向输出缓冲写入一个完整 PNG Chunk（长度 + 类型 + 数据 + CRC32），返回写入后的新偏移。 */
function writeChunk(out: Uint8Array, offset: number, type: Uint8Array, data: Uint8Array): number {
  const length = data.byteLength
  writeUint32BE(out, offset, length)
  out.set(type, offset + 4)
  if (length > 0) out.set(data, offset + 8)
  const crc = computeCrc32(out.subarray(offset + 4, offset + 8 + length))
  writeUint32BE(out, offset + 8 + length, crc)
  return offset + 12 + length
}

/**
 * 将 Electron `NativeImage.toBitmap()` 产出的 BGRA（预乘 Alpha）原始像素无损编码为标准 RGBA PNG。
 * 返回的 `Uint8Array` 持有独立独占的 `ArrayBuffer`，可直接通过 Transferable 零拷贝回传。
 */
export function encodeBgraToPng(bgra: Uint8Array, width: number, height: number): Uint8Array {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`非法的 PNG 图像尺寸: ${width}x${height}`)
  }
  const expectedBytes = width * height * 4
  if (bgra.byteLength !== expectedBytes) {
    throw new RangeError(`BGRA 像素字节数不匹配：期望 ${expectedBytes}，实际 ${bgra.byteLength}`)
  }

  // 单趟完成 BGRA -> 直通 RGBA（含半透明反预乘）与 PNG Filter Type 1 (Sub) 行差分。
  const rowStride = width * 4
  const filteredRowStride = rowStride + 1
  const filtered = new Uint8Array(height * filteredRowStride)

  for (let y = 0; y < height; y++) {
    let src = y * rowStride
    let dst = y * filteredRowStride
    filtered[dst++] = 1 // Filter type 1: Sub
    let prevR = 0
    let prevG = 0
    let prevB = 0
    let prevA = 0
    for (let x = 0; x < width; x++) {
      const b = bgra[src]!
      const g = bgra[src + 1]!
      const r = bgra[src + 2]!
      const a = bgra[src + 3]!
      src += 4

      let ur: number
      let ug: number
      let ub: number
      if (a === 255) {
        ur = r
        ug = g
        ub = b
      } else if (a === 0) {
        ur = 0
        ug = 0
        ub = 0
      } else {
        // Skia 位图为预乘 Alpha，还原为 PNG 规范要求的非预乘直通 RGBA 通道值。
        const half = a >> 1
        ur = ((r * 255 + half) / a) | 0
        ug = ((g * 255 + half) / a) | 0
        ub = ((b * 255 + half) / a) | 0
        if (ur > 255) ur = 255
        if (ug > 255) ug = 255
        if (ub > 255) ub = 255
      }

      filtered[dst] = (ur - prevR) & 0xff
      filtered[dst + 1] = (ug - prevG) & 0xff
      filtered[dst + 2] = (ub - prevB) & 0xff
      filtered[dst + 3] = (a - prevA) & 0xff
      dst += 4

      prevR = ur
      prevG = ug
      prevB = ub
      prevA = a
    }
  }

  const compressed = zlib.deflateSync(filtered, { level: PNG_DEFLATE_LEVEL })

  const ihdr = new Uint8Array(13)
  writeUint32BE(ihdr, 0, width)
  writeUint32BE(ihdr, 4, height)
  ihdr[8] = 8 // 8-bit 通道深度
  ihdr[9] = 6 // Color type 6: RGBA
  ihdr[10] = 0 // 压缩方法：DEFLATE
  ihdr[11] = 0 // 滤波方法：自适应滤波
  ihdr[12] = 0 // 非隔行扫描

  const empty = new Uint8Array(0)
  // PNG 总长度 = 8(签名) + (12+13)(IHDR) + (12+compressed)(IDAT) + (12+0)(IEND)
  const totalLength = 8 + 25 + 12 + compressed.byteLength + 12
  const png = new Uint8Array(totalLength)
  png.set(PNG_SIGNATURE, 0)
  let offset = 8
  offset = writeChunk(png, offset, CHUNK_IHDR, ihdr)
  offset = writeChunk(png, offset, CHUNK_IDAT, compressed)
  writeChunk(png, offset, CHUNK_IEND, empty)
  return png
}

/** 将 BGRA 原始像素无损编码为标准 `data:image/png;base64,...` 数据 URL。 */
export function encodeBgraToDataUrl(bgra: Uint8Array, width: number, height: number): string {
  const png = encodeBgraToPng(bgra, width, height)
  const base64 = Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString('base64')
  return `data:image/png;base64,${base64}`
}
