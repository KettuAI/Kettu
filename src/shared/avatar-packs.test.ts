import { describe, expect, it, vi } from 'vitest'
import {
  AVATAR_PACK_MAX_BYTES,
  AVATAR_PACK_MAX_IMAGE_BYTES,
  applyPackAvatarAcrossHosts,
  mergeAvatarPickerPacks,
  parsePackAvatarDataUrl,
  resolveAvatarPackLocaleText,
  validateAvatarAssetBytes,
  validateAvatarPackFiles,
  validateAvatarSvg,
  validatePackAvatarBundle,
  type AvatarPackFileEntry,
  type InstalledAvatarPack,
  type PackAvatarBundle,
} from './avatar-packs'
import { PortRequestError } from './port-rpc'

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

  it('validates optional zero-script declarative rig and enforces strict security bounds', () => {
    const validRig = {
      v: 1,
      box: [0, 0, 128, 128],
      bg: '#ECFDF8',
      body: {
        o: [64, 64],
        shapes: [{ k: 'sprite', asset: 'assets/body.png', x: 0, y: 0, w: 128, h: 128 }],
      },
      face: { kind: 'felt-morph', ex: 69, ey: 64, sp: 23, idleTilt: [8, 9] },
    }
    const manifest = {
      format: 1,
      id: 'rig-test',
      version: '1.0.0',
      name: 'Rig Test',
      avatars: [
        {
          id: 'moss',
          name: 'Moss',
          mode: 'fullBleed',
          states: { idle: 'assets/moss.png' },
          rig: validRig,
        },
      ],
    }
    const okRes = validateAvatarPackFiles([
      { path: 'avatars.json', bytes: enc(JSON.stringify(manifest)) },
      { path: 'assets/moss.png', bytes: fakePng(256, 256) },
      { path: 'assets/body.png', bytes: fakePng(256, 256) },
    ])
    expect(okRes.ok).toBe(true)
    if (okRes.ok) {
      expect(okRes.manifest.avatars[0]?.rig?.v).toBe(1)
    }

    // Missing sprite reference is rejected
    const missingSprite = validateAvatarPackFiles([
      { path: 'avatars.json', bytes: enc(JSON.stringify(manifest)) },
      { path: 'assets/moss.png', bytes: fakePng(256, 256) },
    ])
    expect(missingSprite.ok).toBe(false)

    // External URL / CSS injection in fill is rejected
    const badColorManifest = {
      ...manifest,
      avatars: [
        {
          ...manifest.avatars[0],
          rig: {
            v: 1,
            box: [0, 0, 128, 128],
            body: {
              o: [64, 64],
              shapes: [{ k: 'circle', cx: 64, cy: 64, r: 40, fill: 'url(https://evil.test/x)' }],
            },
          },
        },
      ],
    }
    const badColor = validateAvatarPackFiles([
      { path: 'avatars.json', bytes: enc(JSON.stringify(badColorManifest)) },
      { path: 'assets/moss.png', bytes: fakePng(256, 256) },
    ])
    expect(badColor.ok).toBe(false)
  })
})

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const SAFE_SVG_B64 = b64(enc(SAFE_SVG))
const ALT_SVG_B64 = b64(
  enc(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="18" y="18" width="64" height="64" fill="currentColor"/></svg>',
  ),
)
const VALID_PNG_B64 = b64(fakePng(256, 256))

function makeInstalledPack(id: string, name: string, avatarId = 'hero'): InstalledAvatarPack {
  return {
    id,
    name,
    description: `${name} pack`,
    version: '1.0.0',
    source: { kind: 'local' },
    avatars: [
      {
        id: avatarId,
        name: 'Hero',
        mode: 'tinted',
        defaultPalette: 'indigo',
        states: {
          idle: `assets/${avatarId}-idle.svg`,
          working: `assets/${avatarId}-working.svg`,
        },
      },
    ],
    states: ['idle', 'working'],
    modes: ['tinted'],
    installedAt: 100,
    previews: { [avatarId]: `data:image/svg+xml;base64,${SAFE_SVG_B64}` },
  }
}

describe('cross-host pack avatar bundle validation and transfer (#8209)', () => {
  it('validates and sanitizes multi-state and rigged bundles while stripping extra fields', () => {
    const validRig = {
      v: 1 as const,
      box: [0, 0, 128, 128] as [number, number, number, number],
      bg: '#F4F0FF',
      body: {
        o: [64, 78] as [number, number],
        shapes: [{ k: 'sprite' as const, asset: 'assets/body.svg', x: 0, y: 0, w: 128, h: 128 }],
      },
      face: {
        kind: 'pill-morph' as const,
        fill: '#FFFFFF',
        ex: 70,
        ey: 62,
        sp: 22,
        idleTilt: [-13, -11] as [number, number],
      },
    }

    const res = validatePackAvatarBundle({
      mode: 'tinted',
      defaultPalette: 'indigo',
      extraTop: 'ignored',
      files: {
        idle: { mime: 'image/svg+xml', dataBase64: SAFE_SVG_B64, extra: 1 },
        working: { mime: 'image/png', dataBase64: VALID_PNG_B64 },
      },
      rig: validRig,
      rigAssetFiles: {
        'assets/body.svg': { mime: 'image/svg+xml', dataBase64: ALT_SVG_B64, extra: true },
      },
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.mode).toBe('tinted')
    expect(res.defaultPalette).toBe('indigo')
    expect(res.files.idle?.mime).toBe('image/svg+xml')
    expect(res.files.working?.mime).toBe('image/png')
    expect(res.rig?.v).toBe(1)
    expect(res.rigAssetFiles?.['assets/body.svg']?.mime).toBe('image/svg+xml')
    expect(res.bundle).toEqual({
      mode: 'tinted',
      defaultPalette: 'indigo',
      files: {
        idle: { mime: 'image/svg+xml', dataBase64: SAFE_SVG_B64 },
        working: { mime: 'image/png', dataBase64: VALID_PNG_B64 },
      },
      rig: validRig,
      rigAssetFiles: {
        'assets/body.svg': { mime: 'image/svg+xml', dataBase64: ALT_SVG_B64 },
      },
    })

    // Pure-vector rig with no sprite layers is also accepted.
    const vectorRigRes = validatePackAvatarBundle({
      mode: 'fullBleed',
      files: { idle: { mime: 'image/svg+xml', dataBase64: SAFE_SVG_B64 } },
      rig: {
        v: 1,
        box: [0, 0, 128, 128],
        body: { o: [64, 64], shapes: [{ k: 'circle', cx: 64, cy: 64, r: 40, fill: '#6366F1' }] },
      },
    })
    expect(vectorRigRes.ok).toBe(true)
  })

  it('rejects unsafe SVG, bad bitmaps, oversized base64, traversal paths, and rig mismatches', () => {
    const base: PackAvatarBundle = {
      mode: 'fullBleed',
      files: { idle: { mime: 'image/svg+xml', dataBase64: SAFE_SVG_B64 } },
    }

    expect(validatePackAvatarBundle({ ...base, mode: 'unknown' }).ok).toBe(false)
    expect(validatePackAvatarBundle({ ...base, defaultPalette: 'neon' }).ok).toBe(false)
    expect(validatePackAvatarBundle({ mode: 'fullBleed', files: {} }).ok).toBe(false)
    expect(
      validatePackAvatarBundle({
        mode: 'fullBleed',
        files: {
          idle: { mime: 'image/svg+xml', dataBase64: SAFE_SVG_B64 },
          evil: { mime: 'image/svg+xml', dataBase64: SAFE_SVG_B64 },
        },
      }).ok,
    ).toBe(false)
    expect(
      validatePackAvatarBundle({
        mode: 'fullBleed',
        files: { idle: { mime: 'image/jpeg', dataBase64: VALID_PNG_B64 } },
      }).ok,
    ).toBe(false)
    expect(
      validatePackAvatarBundle({
        mode: 'fullBleed',
        files: { idle: { mime: 'image/svg+xml', dataBase64: 'not!valid!base64' } },
      }).ok,
    ).toBe(false)
    expect(
      validatePackAvatarBundle({
        mode: 'fullBleed',
        files: {
          idle: {
            mime: 'image/svg+xml',
            dataBase64: b64(enc('<svg><script>alert(1)</script></svg>')),
          },
        },
      }).ok,
    ).toBe(false)
    expect(
      validatePackAvatarBundle({
        mode: 'fullBleed',
        files: {
          idle: {
            mime: 'image/svg+xml',
            dataBase64: b64(enc('<svg onload="evil()"><circle/></svg>')),
          },
        },
      }).ok,
    ).toBe(false)
    expect(
      validatePackAvatarBundle({
        mode: 'fullBleed',
        files: {
          idle: { mime: 'image/png', dataBase64: b64(fakePng(256, 128)) },
        },
      }).ok,
    ).toBe(false)
    expect(
      validatePackAvatarBundle({
        mode: 'fullBleed',
        files: {
          idle: {
            mime: 'image/png',
            dataBase64: b64(new Uint8Array(AVATAR_PACK_MAX_IMAGE_BYTES + 1)),
          },
        },
      }).ok,
    ).toBe(false)

    // rigAssetFiles without rig
    expect(
      validatePackAvatarBundle({
        ...base,
        rigAssetFiles: {
          'assets/body.svg': { mime: 'image/svg+xml', dataBase64: SAFE_SVG_B64 },
        },
      }).ok,
    ).toBe(false)

    // Path traversal & extension/MIME mismatch in rigAssetFiles
    const spriteRig = {
      v: 1 as const,
      box: [0, 0, 128, 128] as [number, number, number, number],
      body: {
        o: [64, 64] as [number, number],
        shapes: [{ k: 'sprite' as const, asset: 'assets/body.svg', x: 0, y: 0, w: 128, h: 128 }],
      },
    }
    expect(
      validatePackAvatarBundle({
        ...base,
        rig: spriteRig,
        rigAssetFiles: {
          '../escape.svg': { mime: 'image/svg+xml', dataBase64: SAFE_SVG_B64 },
        },
      }).ok,
    ).toBe(false)
    expect(
      validatePackAvatarBundle({
        ...base,
        rig: spriteRig,
        rigAssetFiles: {
          'assets/body.svg': { mime: 'image/png', dataBase64: VALID_PNG_B64 },
        },
      }).ok,
    ).toBe(false)
    // Missing referenced sprite
    expect(
      validatePackAvatarBundle({
        ...base,
        rig: spriteRig,
      }).ok,
    ).toBe(false)
    // Extra unreferenced sprite asset
    expect(
      validatePackAvatarBundle({
        ...base,
        rig: spriteRig,
        rigAssetFiles: {
          'assets/body.svg': { mime: 'image/svg+xml', dataBase64: SAFE_SVG_B64 },
          'assets/extra.svg': { mime: 'image/svg+xml', dataBase64: ALT_SVG_B64 },
        },
      }).ok,
    ).toBe(false)
  })

  it('parses valid avatar pack data URLs and rejects invalid ones', () => {
    expect(parsePackAvatarDataUrl(`data:image/svg+xml;base64,${SAFE_SVG_B64}`)).toEqual({
      mime: 'image/svg+xml',
      dataBase64: SAFE_SVG_B64,
    })
    expect(parsePackAvatarDataUrl(`data:image/png;base64,${VALID_PNG_B64}`)).toEqual({
      mime: 'image/png',
      dataBase64: VALID_PNG_B64,
    })
    expect(parsePackAvatarDataUrl('data:image/jpeg;base64,AAAA')).toBeNull()
    expect(parsePackAvatarDataUrl('https://evil.example/avatar.png')).toBeNull()
    expect(parsePackAvatarDataUrl('data:image/svg+xml;base64,not-valid!')).toBeNull()
  })

  it('merges target-host and local-host avatar packs with deduplication preferring target host', () => {
    const localMicah = makeInstalledPack('micah', 'Micah (Desktop)')
    const localPixel = makeInstalledPack('pixel', 'Pixel (Desktop)')
    const wslMicah = makeInstalledPack('micah', 'Micah (WSL2)')
    const wslClay = makeInstalledPack('clay', 'Clay (WSL2)')

    expect(mergeAvatarPickerPacks(null, [localMicah], [localMicah, localPixel])).toEqual([
      { pack: localMicah, sourceHostId: null },
    ])

    expect(mergeAvatarPickerPacks('host-wsl2', [], [localMicah, localPixel])).toEqual([
      { pack: localMicah, sourceHostId: null },
      { pack: localPixel, sourceHostId: null },
    ])

    expect(
      mergeAvatarPickerPacks('host-wsl2', [wslMicah, wslClay], [localMicah, localPixel]),
    ).toEqual([
      { pack: wslMicah, sourceHostId: 'host-wsl2' },
      { pack: wslClay, sourceHostId: 'host-wsl2' },
      { pack: localPixel, sourceHostId: null },
    ])
  })

  it('applies pack avatars directly on same host and transfers bundle across hosts', async () => {
    const bundle: PackAvatarBundle = {
      mode: 'tinted',
      defaultPalette: 'indigo',
      files: {
        idle: { mime: 'image/svg+xml', dataBase64: SAFE_SVG_B64 },
        working: { mime: 'image/svg+xml', dataBase64: ALT_SVG_B64 },
      },
    }

    // 1. Same host (local Bot + local pack): skips readBundleFromHost and sends no bundle.
    const applyOnHost = vi.fn(async () => ({ ok: true }))
    const readBundleFromHost = vi.fn(async () => bundle)
    await applyPackAvatarAcrossHosts(
      {
        botId: 'bot-local1',
        targetHostId: null,
        sourceHostId: null,
        packId: 'micah',
        avatarId: 'hero',
        palette: 'amber',
      },
      { applyOnHost, readBundleFromHost },
    )
    expect(readBundleFromHost).not.toHaveBeenCalled()
    expect(applyOnHost).toHaveBeenCalledWith(null, {
      botId: 'bot-local1',
      packId: 'micah',
      avatarId: 'hero',
      palette: 'amber',
    })

    // 2. Same remote host (WSL2 Bot + WSL2 pack): skips readBundleFromHost.
    applyOnHost.mockClear()
    await applyPackAvatarAcrossHosts(
      {
        botId: 'kettu-host:host-wsl2:bot-wsl1',
        targetHostId: 'host-wsl2',
        sourceHostId: 'host-wsl2',
        packId: 'micah',
        avatarId: 'hero',
      },
      { applyOnHost, readBundleFromHost },
    )
    expect(readBundleFromHost).not.toHaveBeenCalled()
    expect(applyOnHost).toHaveBeenCalledWith('host-wsl2', {
      botId: 'kettu-host:host-wsl2:bot-wsl1',
      packId: 'micah',
      avatarId: 'hero',
    })

    // 3. Cross-host (Desktop local pack -> WSL2 Bot): reads bundle from null and transfers it.
    applyOnHost.mockClear()
    readBundleFromHost.mockClear()
    await applyPackAvatarAcrossHosts(
      {
        botId: 'kettu-host:host-wsl2:bot-wsl1',
        targetHostId: 'host-wsl2',
        sourceHostId: null,
        packId: 'micah',
        avatarId: 'hero',
        palette: 'rose',
      },
      { applyOnHost, readBundleFromHost },
    )
    expect(readBundleFromHost).toHaveBeenCalledWith(null, 'micah', 'hero')
    expect(applyOnHost).toHaveBeenCalledWith('host-wsl2', {
      botId: 'kettu-host:host-wsl2:bot-wsl1',
      packId: 'micah',
      avatarId: 'hero',
      palette: 'rose',
      bundle,
    })

    // 4. Cross-host fallback when an older source host lacks `avatarPacks.readAvatar`.
    const legacyPack = makeInstalledPack('micah', 'Micah')
    const legacyApply = vi.fn(async () => ({ ok: true }))
    const legacyRead = vi.fn(async () => {
      throw new PortRequestError({
        code: 'unknown_method',
        message: 'Unknown method avatarPacks.readAvatar',
      })
    })
    const listPacksOnHost = vi.fn(async () => [legacyPack])
    const readAssetDataUrlOnHost = vi.fn(
      async (_hostId: string | null, _packId: string, rel: string) =>
        rel.endsWith('-working.svg')
          ? `data:image/svg+xml;base64,${ALT_SVG_B64}`
          : `data:image/svg+xml;base64,${SAFE_SVG_B64}`,
    )
    await applyPackAvatarAcrossHosts(
      {
        botId: 'kettu-host:host-wsl2:bot-wsl1',
        targetHostId: 'host-wsl2',
        sourceHostId: 'host-older',
        packId: 'micah',
        avatarId: 'hero',
      },
      {
        applyOnHost: legacyApply,
        readBundleFromHost: legacyRead,
        listPacksOnHost,
        readAssetDataUrlOnHost,
      },
    )
    expect(legacyApply).toHaveBeenCalledWith('host-wsl2', {
      botId: 'kettu-host:host-wsl2:bot-wsl1',
      packId: 'micah',
      avatarId: 'hero',
      bundle,
    })

    // 5. Implicit sourceHostId on remote Bot falls back to local host bundle on avatar not_found,
    //    but never masks Bot not_found or offline errors.
    const fallbackApply = vi
      .fn()
      .mockRejectedValueOnce(
        new PortRequestError({ code: 'not_found', message: 'Avatar micah/hero not found' }),
      )
      .mockResolvedValueOnce({ ok: true })
    readBundleFromHost.mockClear()
    await applyPackAvatarAcrossHosts(
      {
        botId: 'kettu-host:host-wsl2:bot-wsl1',
        targetHostId: 'host-wsl2',
        packId: 'micah',
        avatarId: 'hero',
      },
      { applyOnHost: fallbackApply, readBundleFromHost },
    )
    expect(readBundleFromHost).toHaveBeenCalledWith(null, 'micah', 'hero')
    expect(fallbackApply).toHaveBeenCalledTimes(2)
    expect(fallbackApply).toHaveBeenLastCalledWith('host-wsl2', {
      botId: 'kettu-host:host-wsl2:bot-wsl1',
      packId: 'micah',
      avatarId: 'hero',
      bundle,
    })

    const missingBotApply = vi
      .fn()
      .mockRejectedValueOnce(
        new PortRequestError({ code: 'not_found', message: 'Bot bot-wsl1 not found' }),
      )
    readBundleFromHost.mockClear()
    await expect(
      applyPackAvatarAcrossHosts(
        {
          botId: 'kettu-host:host-wsl2:bot-wsl1',
          targetHostId: 'host-wsl2',
          packId: 'micah',
          avatarId: 'hero',
        },
        { applyOnHost: missingBotApply, readBundleFromHost },
      ),
    ).rejects.toThrow(/Bot bot-wsl1 not found/)
    expect(readBundleFromHost).not.toHaveBeenCalled()
  })
})
