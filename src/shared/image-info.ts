// The pictures typed artifacts hold: their kind from their first bytes, and their size, which the
// exports lay them out by.

export interface ImageInfo {
  type: 'png' | 'jpeg' | 'gif'
  /** In pixels; 0 when the header does not say. */
  width: number
  height: number
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return prefix.every((byte, i) => bytes[i] === byte)
}

/** Whether `bytes` begins with a GIF87a or GIF89a signature. */
export function isGifSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  )
}

function skipGifSubBlocks(bytes: Uint8Array, offset: number): number {
  while (offset < bytes.length) {
    const size = bytes[offset++]!
    if (size === 0) return offset
    offset += size
    if (offset > bytes.length) return -1
  }
  return -1
}

/**
 * Counts image frames (Image Descriptor blocks) in a GIF87a/GIF89a byte stream, stopping early
 * once `maxFrames` is reached. Returns 0 for non-GIF or malformed headers.
 */
export function gifFrameCount(bytes: Uint8Array, maxFrames = Number.POSITIVE_INFINITY): number {
  if (!isGifSignature(bytes) || bytes.length < 13 || maxFrames <= 0) return 0
  let offset = 13
  const packed = bytes[10]!
  if ((packed & 0x80) !== 0) {
    offset += 3 * (1 << ((packed & 0x07) + 1))
    if (offset > bytes.length) return 0
  }

  let frames = 0
  while (offset < bytes.length) {
    const introducer = bytes[offset++]!
    if (introducer === 0x3b) break
    if (introducer === 0x00) continue
    if (introducer === 0x2c) {
      if (offset + 9 > bytes.length) break
      const imagePacked = bytes[offset + 8]!
      offset += 9
      if ((imagePacked & 0x80) !== 0) {
        offset += 3 * (1 << ((imagePacked & 0x07) + 1))
      }
      if (offset >= bytes.length) break
      frames++
      if (frames >= maxFrames) return frames
      offset++
      offset = skipGifSubBlocks(bytes, offset)
      if (offset < 0) break
      continue
    }
    if (introducer === 0x21) {
      if (offset >= bytes.length) break
      offset++
      offset = skipGifSubBlocks(bytes, offset)
      if (offset < 0) break
      continue
    }
    break
  }
  return frames
}

/** Whether `bytes` is a multi-frame animated GIF (more than 1 image frame). */
export function isAnimatedGif(bytes: Uint8Array): boolean {
  return gifFrameCount(bytes, 2) > 1
}

/** The picture's kind and size, or null for bytes that are none of the kinds a type holds. */
export function imageInfo(bytes: Uint8Array): ImageInfo | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (startsWith(bytes, PNG)) {
    if (bytes.length < 24) return { type: 'png', width: 0, height: 0 }
    return { type: 'png', width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (isGifSignature(bytes)) {
    if (bytes.length < 10) return { type: 'gif', width: 0, height: 0 }
    return { type: 'gif', width: view.getUint16(6, true), height: view.getUint16(8, true) }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return { type: 'jpeg', ...jpegSize(bytes, view) }
  return null
}

/** The size in a JPEG's start-of-frame segment. */
function jpegSize(bytes: Uint8Array, view: DataView): { width: number; height: number } {
  let at = 2
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) {
      at++
      continue
    }
    const marker = bytes[at + 1]!
    // Fill bytes, and the markers that carry no length.
    if (marker === 0xff || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      at += marker === 0xff ? 1 : 2
      continue
    }
    const length = view.getUint16(at + 2)
    const frame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (frame) return { height: view.getUint16(at + 5), width: view.getUint16(at + 7) }
    at += 2 + length
  }
  return { width: 0, height: 0 }
}
