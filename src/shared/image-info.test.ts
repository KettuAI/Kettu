import { describe, expect, it } from 'vitest'
import { gifFrameCount, imageInfo, isAnimatedGif, isGifSignature } from './image-info'

function concat(...parts: readonly (Uint8Array | readonly number[])[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function ascii(text: string): Uint8Array {
  return Uint8Array.from(text, (ch) => ch.charCodeAt(0))
}

function gifHeader(
  version: 'GIF87a' | 'GIF89a' = 'GIF89a',
  width = 16,
  height = 12,
  gctBits: number | null = 0,
): Uint8Array {
  const packed = gctBits === null ? 0x00 : 0x80 | (gctBits & 0x07)
  const header = [
    ...ascii(version),
    width & 0xff,
    (width >> 8) & 0xff,
    height & 0xff,
    (height >> 8) & 0xff,
    packed,
    0x00,
    0x00,
  ]
  const gctSize = gctBits === null ? 0 : 3 * (1 << ((gctBits & 0x07) + 1))
  return concat(header, new Uint8Array(gctSize))
}

function gifFrame(options?: {
  lctBits?: number | null
  lzwSubBlocks?: readonly (readonly number[])[]
}): Uint8Array {
  const lctBits = options?.lctBits ?? null
  const packed = lctBits === null ? 0x00 : 0x80 | (lctBits & 0x07)
  const lctSize = lctBits === null ? 0 : 3 * (1 << ((lctBits & 0x07) + 1))
  const subBlocks = options?.lzwSubBlocks ?? [[0x04, 0x01, 0x00]]
  const encodedSubBlocks = subBlocks.flatMap((block) => [block.length, ...block])
  return concat(
    [0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, packed],
    new Uint8Array(lctSize),
    [0x02], // LZW minimum code size
    encodedSubBlocks,
    [0x00], // Sub-block terminator
  )
}

function gceBlock(delayCs = 10): Uint8Array {
  return Uint8Array.from([
    0x21,
    0xf9,
    0x04,
    0x04,
    delayCs & 0xff,
    (delayCs >> 8) & 0xff,
    0x00,
    0x00,
  ])
}

function netscapeLoopBlock(): Uint8Array {
  return concat([0x21, 0xff, 0x0b], ascii('NETSCAPE2.0'), [0x03, 0x01, 0x00, 0x00, 0x00])
}

function commentBlock(payload: readonly number[]): Uint8Array {
  return concat([0x21, 0xfe, payload.length], payload, [0x00])
}

function plainTextBlock(text: string): Uint8Array {
  const bytes = ascii(text)
  return concat([0x21, 0x01, 0x0c], new Uint8Array(12), [bytes.length], bytes, [0x00])
}

describe('GIF frame detection (#6688)', () => {
  it('detects multi-frame GIF89a animations with GCE, NETSCAPE2.0, global/local color tables, and extensions', () => {
    const animated = concat(
      gifHeader('GIF89a', 320, 240, 2),
      netscapeLoopBlock(),
      commentBlock([0x2c, 0x00, 0x01, 0x02]),
      plainTextBlock('hello'),
      gceBlock(10),
      gifFrame({ lctBits: 1 }),
      gceBlock(10),
      gifFrame({ lctBits: 2 }),
      gceBlock(10),
      gifFrame(),
      [0x3b],
    )
    expect(isGifSignature(animated)).toBe(true)
    expect(gifFrameCount(animated)).toBe(3)
    expect(gifFrameCount(animated, 2)).toBe(2)
    expect(isAnimatedGif(animated)).toBe(true)
    expect(imageInfo(animated)).toEqual({ type: 'gif', width: 320, height: 240 })
  })

  it('detects multi-frame GIF87a and tolerates stray null padding between blocks', () => {
    const animated87a = concat(
      gifHeader('GIF87a', 64, 48, null),
      [0x00, 0x00],
      gifFrame(),
      [0x00],
      gifFrame(),
      [0x3b],
    )
    expect(isGifSignature(animated87a)).toBe(true)
    expect(gifFrameCount(animated87a)).toBe(2)
    expect(isAnimatedGif(animated87a)).toBe(true)
  })

  it('skips Adobe XMP application extensions with magic trailers cleanly', () => {
    const xmpBody = ascii('<?xpacket begin=""?>')
    const magicTrailer = new Uint8Array(258)
    magicTrailer[0] = 0x01
    for (let i = 0; i < 256; i++) magicTrailer[1 + i] = 0xff - i
    magicTrailer[257] = 0x00
    const xmpExt = concat([0x21, 0xff, 0x0b], ascii('XMP DataXMP'), xmpBody, magicTrailer)

    const animatedWithXmp = concat(
      gifHeader('GIF89a', 100, 100, 0),
      xmpExt,
      gceBlock(5),
      gifFrame(),
      gceBlock(5),
      gifFrame(),
      [0x3b],
    )
    expect(isAnimatedGif(animatedWithXmp)).toBe(true)

    const staticWithXmp = concat(
      gifHeader('GIF89a', 100, 100, 0),
      xmpExt,
      gceBlock(0),
      gifFrame(),
      [0x3b],
    )
    expect(isAnimatedGif(staticWithXmp)).toBe(false)
    expect(gifFrameCount(staticWithXmp)).toBe(1)
  })

  it('classifies static 1-frame GIF87a and GIF89a as non-animated, even with extensions and 0x2C bytes inside payloads', () => {
    // 0x2C bytes embedded inside LZW data and comment blocks must never be miscounted as a 2nd frame.
    const deceptivePayload = [
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x01, 0x00, 0x00,
    ]
    const static89a = concat(
      gifHeader('GIF89a', 120, 80, 1),
      netscapeLoopBlock(),
      commentBlock(deceptivePayload),
      gceBlock(0),
      gifFrame({ lctBits: 0, lzwSubBlocks: [deceptivePayload, deceptivePayload] }),
      commentBlock(deceptivePayload),
      [0x3b],
    )
    expect(isGifSignature(static89a)).toBe(true)
    expect(gifFrameCount(static89a)).toBe(1)
    expect(isAnimatedGif(static89a)).toBe(false)

    const static87a = concat(gifHeader('GIF87a', 32, 32, 0), gifFrame(), [0x3b])
    expect(gifFrameCount(static87a)).toBe(1)
    expect(isAnimatedGif(static87a)).toBe(false)
  })

  it('returns false safely for non-GIF formats and malformed/truncated GIF buffers', () => {
    const png = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10,
    ])
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const webp = concat(ascii('RIFF'), [0x10, 0x00, 0x00, 0x00], ascii('WEBP'))

    for (const sample of [new Uint8Array(0), ascii('GIF89a'), png, jpeg, webp]) {
      expect(isAnimatedGif(sample)).toBe(false)
      expect(gifFrameCount(sample)).toBe(0)
    }

    // Truncated Global Color Table
    const truncatedGct = concat(ascii('GIF89a'), [0x01, 0x00, 0x01, 0x00, 0x87, 0x00, 0x00, 0x00])
    expect(isAnimatedGif(truncatedGct)).toBe(false)
    expect(gifFrameCount(truncatedGct)).toBe(0)

    // Frame 1 complete, stray 0x2C truncated before 9-byte Image Descriptor
    const truncatedSecondDescriptor = concat(gifHeader('GIF89a'), gifFrame(), [0x2c, 0x00, 0x00])
    expect(gifFrameCount(truncatedSecondDescriptor)).toBe(1)
    expect(isAnimatedGif(truncatedSecondDescriptor)).toBe(false)

    // Frame 1 complete, frame 2 descriptor declares LCT that overflows EOF
    const truncatedSecondLct = concat(
      gifHeader('GIF89a'),
      gifFrame(),
      [0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x87, 0x00, 0x00],
    )
    expect(gifFrameCount(truncatedSecondLct)).toBe(1)
    expect(isAnimatedGif(truncatedSecondLct)).toBe(false)

    // Frame 1 sub-block length overflows EOF
    const truncatedSubBlock = concat(
      gifHeader('GIF89a'),
      [0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0xff, 0x01, 0x02],
    )
    expect(gifFrameCount(truncatedSubBlock)).toBe(1)
    expect(isAnimatedGif(truncatedSubBlock)).toBe(false)
  })
})
