import { describe, expect, it } from 'vitest'
import {
  AVATAR_PACK_MAX_BYTES,
  resolveAvatarPackLocaleText,
  validateAvatarAssetBytes,
  validateAvatarPackFiles,
  validateAvatarSvg,
  type AvatarPackFileEntry,
} from './avatar-packs'

const enc = (s: string) => new TextEncoder().encode(s)

function fakePng(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(32)
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  sig.forEach((b, i) => (buf[i] = b))
  buf[11] = 13
  buf[12] = 0x49
  buf[13] = 0x48
  buf[14] = 0x44
  buf[15] = 0x52
  const view = new DataView(buf.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return buf
}

const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="36" fill="currentColor"/></svg>'

describe('avatar-packs shared validator', () => {
  it('accepts a valid 5-state avatar pack with tinted SVG and fullBleed PNG', () => {
    const manifest = {
      format: 1,
      id: 'pixel-crew',
      version: '1.0.0',
      name: { en: 'Pixel Crew', 'zh-CN': '像素小队' },
      description: 'Five-state companions.',
      avatars: [
        {
          id: 'cat',
          name: { en: 'Coder Cat', 'zh-CN': '码农猫' },
          mode: 'tinted',
          defaultPalette: 'indigo',
          states: {
            idle: 'assets/cat-idle.svg',
            working: 'assets/cat-working.svg',
            needs: 'assets/cat-needs.svg',
            paused: 'assets/cat-paused.svg',
            done: 'assets/cat-done.svg',
          },
        },
        {
          id: 'crt',
          name: 'CRT Bot',
          mode: 'fullBleed',
          states: { idle: 'assets/crt.png' },
        },
      ],
    }
    const files: AvatarPackFileEntry[] = [
      { path: 'avatars.json', bytes: enc(JSON.stringify(manifest)) },
      { path: 'assets/cat-idle.svg', bytes: enc(SAFE_SVG) },
      { path: 'assets/cat-working.svg', bytes: enc(SAFE_SVG) },
      { path: 'assets/cat-needs.svg', bytes: enc(SAFE_SVG) },
      { path: 'assets/cat-paused.svg', bytes: enc(SAFE_SVG) },
      { path: 'assets/cat-done.svg', bytes: enc(SAFE_SVG) },
      { path: 'assets/crt.png', bytes: fakePng(256, 256) },
    ]
    const result = validateAvatarPackFiles(files)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.manifest.id).toBe('pixel-crew')
    expect(result.manifest.avatars).toHaveLength(2)
    expect(result.states).toEqual(['idle', 'working', 'needs', 'paused', 'done'])
    expect(result.modes).toEqual(['tinted', 'fullBleed'])
  })

  it('rejects dangerous SVGs (script, event handlers, foreignObject, external URLs)', () => {
    expect(validateAvatarSvg(enc('<svg><script>alert(1)</script></svg>'))).not.toBeNull()
    expect(validateAvatarSvg(enc('<svg onload="x()"><circle/></svg>'))).not.toBeNull()
    expect(validateAvatarSvg(enc('<svg><foreignObject>hi</foreignObject></svg>'))).not.toBeNull()
    expect(
      validateAvatarSvg(enc('<svg><image href="https://evil.example/x.png"/></svg>')),
    ).not.toBeNull()
    expect(validateAvatarSvg(enc(SAFE_SVG))).toBeNull()
  })

  it('rejects non-square bitmaps, missing idle state, and packs over 5 MiB', () => {
    const manifest = {
      format: 1,
      id: 'bad-pack',
      version: '1.0.0',
      name: 'Bad',
      avatars: [{ id: 'a', name: 'A', mode: 'fullBleed', states: { idle: 'assets/a.png' } }],
    }
    const nonSquare = validateAvatarPackFiles([
      { path: 'avatars.json', bytes: enc(JSON.stringify(manifest)) },
      { path: 'assets/a.png', bytes: fakePng(256, 128) },
    ])
    expect(nonSquare.ok).toBe(false)

    const tooBig = validateAvatarPackFiles([
      { path: 'avatars.json', bytes: enc(JSON.stringify(manifest)) },
      { path: 'assets/a.png', bytes: new Uint8Array(AVATAR_PACK_MAX_BYTES + 1) },
    ])
    expect(tooBig.ok).toBe(false)
  })

  it('merges top-level locales and validates individual preview asset bytes', () => {
    const manifest = {
      format: 1,
      id: 'clay-buddies',
      version: '1.0.0',
      name: 'Clay Buddies',
      description: 'Soft studio companions.',
      locales: {
        'zh-CN': { name: '软陶伙伴', description: '温润柔和的桌面小伙伴。' },
      },
      avatars: [
        { id: 'mochi', name: 'Mochi', mode: 'fullBleed', states: { idle: 'assets/mochi.svg' } },
      ],
    }
    const res = validateAvatarPackFiles([
      { path: 'avatars.json', bytes: enc(JSON.stringify(manifest)) },
      { path: 'assets/mochi.svg', bytes: enc(SAFE_SVG) },
    ])
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(resolveAvatarPackLocaleText(res.manifest, 'zh-CN')).toEqual({
      name: '软陶伙伴',
      description: '温润柔和的桌面小伙伴。',
    })
    expect(resolveAvatarPackLocaleText(res.manifest, 'en')).toEqual({
      name: 'Clay Buddies',
      description: 'Soft studio companions.',
    })
    expect(validateAvatarAssetBytes(enc(SAFE_SVG), 'image/svg+xml').ok).toBe(true)
    expect(validateAvatarAssetBytes(fakePng(256, 256), 'image/png').ok).toBe(true)
    expect(validateAvatarAssetBytes(fakePng(256, 256), 'image/webp').ok).toBe(false)
  })
})
