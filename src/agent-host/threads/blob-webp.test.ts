import { createHash } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  AUTOMATED_SCREENSHOT_WEBP_MIN_BYTES,
  AUTOMATED_SCREENSHOT_WEBP_QUALITY,
  createCwebpCliEncoder,
  isPngBytes,
  isWebpBytes,
  shouldTranscodeScreenshotToWebp,
  transcodeAutomatedScreenshot,
  transcodeAutomatedScreenshotSync,
  type AsyncWebpEncoder,
  type SyncWebpEncoder,
} from './blob-webp'

function makeFakePng(size: number): Uint8Array {
  const buf = new Uint8Array(size)
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  for (let i = 8; i < size; i++) buf[i] = i & 0xff
  return buf
}

function makeFakeWebp(size: number): Uint8Array {
  const buf = new Uint8Array(size)
  buf.set(Buffer.from('RIFF\x24\x00\x00\x00WEBP', 'latin1'), 0)
  for (let i = 12; i < size; i++) buf[i] = (i * 7) & 0xff
  return buf
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

describe('blob-webp', () => {
  it('transcodes only explicitly marked tool screenshots that are valid PNGs strictly > 100 KB and shrink as WebP', () => {
    const bigPng = makeFakePng(AUTOMATED_SCREENSHOT_WEBP_MIN_BYTES + 1)
    const smallWebp = makeFakeWebp(24 * 1024)
    const encodeSpy = vi.fn(() => smallWebp)
    const encoder: SyncWebpEncoder = { encodePngToWebpSync: encodeSpy }

    const res = transcodeAutomatedScreenshotSync(
      { data: bigPng, mime: 'image/png', origin: 'tool_screenshot' },
      encoder,
    )
    expect(encodeSpy).toHaveBeenCalledWith(bigPng, AUTOMATED_SCREENSHOT_WEBP_QUALITY)
    expect(res.transcoded).toBe(true)
    expect(res.mime).toBe('image/webp')
    expect(res.data).toEqual(smallWebp)
    expect(res.hash).toBe(sha256(smallWebp))
    expect(isPngBytes(bigPng)).toBe(true)
    expect(isWebpBytes(res.data)).toBe(true)
  })

  it('always preserves user uploads, unlabeled images, <= 100 KB PNGs, and non-PNGs without invoking the encoder', async () => {
    const bigPng = makeFakePng(AUTOMATED_SCREENSHOT_WEBP_MIN_BYTES + 4096)
    const thresholdPng = makeFakePng(AUTOMATED_SCREENSHOT_WEBP_MIN_BYTES)
    const fakeJpeg = new Uint8Array(AUTOMATED_SCREENSHOT_WEBP_MIN_BYTES + 4096)
    fakeJpeg.set([0xff, 0xd8, 0xff], 0)
    const bogusPng = new Uint8Array(AUTOMATED_SCREENSHOT_WEBP_MIN_BYTES + 4096)

    const syncSpy = vi.fn(() => makeFakeWebp(1024))
    const asyncSpy = vi.fn(async () => makeFakeWebp(1024))
    const syncEncoder: SyncWebpEncoder = { encodePngToWebpSync: syncSpy }
    const asyncEncoder: AsyncWebpEncoder = { encodePngToWebp: asyncSpy }

    const cases = [
      { data: bigPng, mime: 'image/png', origin: 'user_upload' as const },
      { data: bigPng, mime: 'image/png', origin: 'unknown' as const },
      { data: thresholdPng, mime: 'image/png', origin: 'tool_screenshot' as const },
      { data: fakeJpeg, mime: 'image/jpeg', origin: 'tool_screenshot' as const },
      { data: bogusPng, mime: 'image/png', origin: 'tool_screenshot' as const },
    ]

    for (const input of cases) {
      expect(shouldTranscodeScreenshotToWebp(input)).toBe(false)
      const s = transcodeAutomatedScreenshotSync(input, syncEncoder)
      expect(s.transcoded).toBe(false)
      expect(s.data).toBe(input.data)
      expect(s.mime).toBe(input.mime)
      expect(s.hash).toBe(sha256(input.data))

      const a = await transcodeAutomatedScreenshot(input, asyncEncoder)
      expect(a.transcoded).toBe(false)
      expect(a.data).toBe(input.data)
      expect(a.mime).toBe(input.mime)
    }

    expect(syncSpy).not.toHaveBeenCalled()
    expect(asyncSpy).not.toHaveBeenCalled()
  })

  it('keeps original PNG when encoder is absent, fails, outputs invalid WebP, or does not shrink', async () => {
    const bigPng = makeFakePng(AUTOMATED_SCREENSHOT_WEBP_MIN_BYTES + 2048)

    expect(
      transcodeAutomatedScreenshotSync(
        { data: bigPng, mime: 'image/png', origin: 'tool_screenshot' },
        null,
      ),
    ).toEqual({
      data: bigPng,
      mime: 'image/png',
      hash: sha256(bigPng),
      transcoded: false,
    })

    // Larger WebP must be rejected in favor of original PNG.
    const largerWebp = makeFakeWebp(bigPng.byteLength + 100)
    expect(
      transcodeAutomatedScreenshotSync(
        { data: bigPng, mime: 'image/png', origin: 'tool_screenshot' },
        { encodePngToWebpSync: () => largerWebp },
      ).transcoded,
    ).toBe(false)

    // Non-WebP bytes must be rejected.
    expect(
      transcodeAutomatedScreenshotSync(
        { data: bigPng, mime: 'image/png', origin: 'tool_screenshot' },
        { encodePngToWebpSync: () => new Uint8Array([1, 2, 3, 4]) },
      ).transcoded,
    ).toBe(false)

    // Throwing encoder falls back gracefully.
    const asyncRes = await transcodeAutomatedScreenshot(
      { data: bigPng, mime: 'image/png', origin: 'tool_screenshot' },
      {
        encodePngToWebp: async () => {
          throw new Error('encoder crashed')
        },
      },
    )
    expect(asyncRes.transcoded).toBe(false)
    expect(asyncRes.data).toBe(bigPng)
    expect(asyncRes.mime).toBe('image/png')
  })

  it('runs cwebp CLI adapter with quality 90 and cleans up temp directories on success and error', async () => {
    const bigPng = makeFakePng(AUTOMATED_SCREENSHOT_WEBP_MIN_BYTES + 2048)
    const smallWebp = makeFakeWebp(20 * 1024)
    const seenDirs: string[] = []
    const seenArgs: string[][] = []

    const encoder = createCwebpCliEncoder({
      binaryPath: '/fake/cwebp',
      runSync: (_binary, args) => {
        seenArgs.push([...args])
        const outIdx = args.indexOf('-o') + 1
        const outPath = args[outIdx]!
        seenDirs.push(path.dirname(outPath))
        writeFileSync(outPath, smallWebp)
      },
      runAsync: async (_binary, args) => {
        const outIdx = args.indexOf('-o') + 1
        const outPath = args[outIdx]!
        seenDirs.push(path.dirname(outPath))
        throw new Error('simulated cwebp failure')
      },
    })
    expect(encoder).not.toBeNull()

    const syncOut = transcodeAutomatedScreenshotSync(
      { data: bigPng, mime: 'image/png', origin: 'tool_screenshot' },
      encoder,
    )
    expect(syncOut.transcoded).toBe(true)
    expect(syncOut.mime).toBe('image/webp')
    expect(seenArgs[0]).toContain('-q')
    expect(seenArgs[0]).toContain('90')

    const asyncOut = await transcodeAutomatedScreenshot(
      { data: bigPng, mime: 'image/png', origin: 'tool_screenshot' },
      encoder,
    )
    expect(asyncOut.transcoded).toBe(false)
    expect(asyncOut.mime).toBe('image/png')

    for (const dir of seenDirs) {
      expect(existsSync(dir)).toBe(false)
    }
  })
})
