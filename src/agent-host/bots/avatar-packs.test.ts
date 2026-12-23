import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { validatePackAvatarBundle } from '@shared/avatar-packs'
import { parseStoredAvatarRig } from '@shared/avatar-rig'
import { AvatarPackStore } from './avatar-packs'
import { BotStorage } from './storage'

const enc = (s: string) => new TextEncoder().encode(s)
const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="36" fill="currentColor"/></svg>'
const WORK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="20" y="20" width="60" height="60" fill="currentColor"/></svg>'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('AvatarPackStore + Bot copy-on-apply durability', () => {
  it('installs multiple packs, copies 5-state files into Bot dir, and keeps Bot intact after pack removal', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-avatar-packs-'))
    tempDirs.push(dir)

    const store = new AvatarPackStore(dir)
    const manifest = {
      format: 1,
      id: 'linecraft',
      version: '1.0.0',
      name: 'Linecraft',
      description: 'Tinted glyphs with 5 expressions.',
      avatars: [
        {
          id: 'bot-head',
          name: 'Bot Head',
          mode: 'tinted',
          defaultPalette: 'indigo',
          states: {
            idle: 'assets/bot-idle.svg',
            working: 'assets/bot-working.svg',
          },
        },
      ],
    }

    const installed = await store.installFromFiles(
      [
        { path: 'avatars.json', bytes: enc(JSON.stringify(manifest)) },
        { path: 'assets/bot-idle.svg', bytes: enc(SAFE_SVG) },
        { path: 'assets/bot-working.svg', bytes: enc(WORK_SVG) },
      ],
      {
        kind: 'marketplace',
        listingId: 'pack000001',
        handle: 'kettu-labs',
        slug: 'linecraft',
        version: '1.0.0',
      },
    )
    expect(installed.ok).toBe(true)
    if (!installed.ok) return
    expect(installed.pack.id).toBe('linecraft')
    expect(installed.pack.previews?.['bot-head']).toMatch(/^data:image\/svg\+xml;base64,/)

    const listed = await store.list()
    expect(listed).toHaveLength(1)

    const stateFiles = await store.readAvatarStateFiles('linecraft', 'bot-head')
    expect(stateFiles).not.toBeNull()
    expect(stateFiles!.files.idle).toBeDefined()
    expect(stateFiles!.files.working).toBeDefined()

    // Copy into Bot directory via BotStorage and then uninstall the pack
    const botStorage = new BotStorage(dir, () => {})
    const botId = 'bot-packtest1'
    const saved = await botStorage.savePackAvatarFiles(botId, stateFiles!.files)
    expect(saved.file).toMatch(/^avatar-idle\.[0-9a-f]{12}\.svg$/)
    expect(saved.stateFiles.working).toMatch(/^avatar-working\.[0-9a-f]{12}\.svg$/)

    await store.remove('linecraft')
    expect(await store.list()).toHaveLength(0)

    // Bot's copied files remain completely intact after pack removal!
    const idleUrl = await botStorage.readAvatarDataUrl(botId, saved.file)
    const workingUrl = await botStorage.readAvatarDataUrl(botId, saved.stateFiles.working!)
    expect(idleUrl).toMatch(/^data:image\/svg\+xml;base64,/)
    expect(workingUrl).toMatch(/^data:image\/svg\+xml;base64,/)
    expect(idleUrl).not.toBe(workingUrl)
  })

  it('copies declarative rig + referenced sprite layers self-contained into Bot dir', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-avatar-rigs-'))
    tempDirs.push(dir)

    const store = new AvatarPackStore(dir)
    const manifest = {
      format: 1,
      id: 'rig-pack',
      version: '1.0.0',
      name: 'Rig Pack',
      description: 'Rigged avatar pack.',
      avatars: [
        {
          id: 'ghost',
          name: 'Ghost',
          mode: 'fullBleed',
          states: { idle: 'assets/ghost-idle.svg' },
          rig: {
            v: 1,
            box: [0, 0, 128, 128],
            bg: '#F4F0FF',
            body: {
              o: [64, 78],
              shapes: [{ k: 'sprite', asset: 'assets/ghost-body.svg', x: 0, y: 0, w: 128, h: 128 }],
            },
            face: {
              kind: 'pill-morph',
              fill: '#FFFFFF',
              ex: 70,
              ey: 62,
              sp: 22,
              idleTilt: [-13, -11],
            },
          },
        },
      ],
    }

    const installed = await store.installFromFiles(
      [
        { path: 'avatars.json', bytes: enc(JSON.stringify(manifest)) },
        { path: 'assets/ghost-idle.svg', bytes: enc(SAFE_SVG) },
        { path: 'assets/ghost-body.svg', bytes: enc(WORK_SVG) },
      ],
      { kind: 'local', path: '/tmp/rig-pack' },
    )
    expect(installed.ok).toBe(true)

    const loaded = await store.readAvatarStateFiles('rig-pack', 'ghost')
    expect(loaded?.rig).toBeDefined()
    expect(loaded?.rigAssetFiles?.['assets/ghost-body.svg']).toBeDefined()

    const botStorage = new BotStorage(dir, () => {})
    const botId = 'bot-rigtest1'
    const saved = await botStorage.savePackAvatarFiles(
      botId,
      loaded!.files,
      loaded?.rig ? { rig: loaded.rig, assetFiles: loaded.rigAssetFiles } : undefined,
    )
    expect(saved.rigFile).toMatch(/^avatar-rig\.[0-9a-f]{12}\.json$/)
    expect(saved.rigAssets).toEqual([expect.stringMatching(/^avatar-rig-0\.[0-9a-f]{12}\.svg$/)])

    // Remove pack; Bot's self-contained rig and rewritten sprite must survive intact!
    await store.remove('rig-pack')
    const rigDataUrl = await botStorage.readAvatarDataUrl(botId, saved.rigFile!)
    expect(rigDataUrl).toMatch(/^data:application\/json;base64,/)
    const parsed = parseStoredAvatarRig(rigDataUrl!)
    expect(parsed).not.toBeNull()
    expect(parsed!.body.shapes[0]).toEqual({
      k: 'sprite',
      asset: saved.rigAssets![0],
      x: 0,
      y: 0,
      w: 128,
      h: 128,
    })
    const spriteUrl = await botStorage.readAvatarDataUrl(botId, saved.rigAssets![0]!)
    expect(spriteUrl).toMatch(/^data:image\/svg\+xml;base64,/)
  })

  it('exports a validated wire-transferable bundle including multi-state files and rig sprites (#8209)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-avatar-bundle-'))
    tempDirs.push(dir)

    const store = new AvatarPackStore(dir)
    const manifest = {
      format: 1,
      id: 'micah',
      version: '1.0.0',
      name: 'Micah',
      description: 'Desktop-installed pack for cross-host transfer.',
      avatars: [
        {
          id: 'studio',
          name: 'Studio',
          mode: 'tinted',
          defaultPalette: 'cyan',
          states: {
            idle: 'assets/studio-idle.svg',
            working: 'assets/studio-working.svg',
          },
          rig: {
            v: 1,
            box: [0, 0, 128, 128],
            body: {
              o: [64, 64],
              shapes: [
                { k: 'sprite', asset: 'assets/studio-layer.svg', x: 0, y: 0, w: 128, h: 128 },
              ],
            },
          },
        },
      ],
    }

    const installed = await store.installFromFiles(
      [
        { path: 'avatars.json', bytes: enc(JSON.stringify(manifest)) },
        { path: 'assets/studio-idle.svg', bytes: enc(SAFE_SVG) },
        { path: 'assets/studio-working.svg', bytes: enc(WORK_SVG) },
        { path: 'assets/studio-layer.svg', bytes: enc(WORK_SVG) },
      ],
      { kind: 'local', path: '/tmp/micah' },
    )
    expect(installed.ok).toBe(true)

    const bundle = await store.readAvatarBundle('micah', 'studio')
    expect(bundle).not.toBeNull()
    const checked = validatePackAvatarBundle(bundle)
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    expect(checked.mode).toBe('tinted')
    expect(checked.defaultPalette).toBe('cyan')
    expect(Buffer.from(checked.files.idle!.bytes).toString('utf8')).toBe(SAFE_SVG)
    expect(Buffer.from(checked.files.working!.bytes).toString('utf8')).toBe(WORK_SVG)
    expect(
      Buffer.from(checked.rigAssetFiles!['assets/studio-layer.svg']!.bytes).toString('utf8'),
    ).toBe(WORK_SVG)

    expect(await store.readAvatarBundle('micah', 'missing')).toBeNull()
    expect(await store.readAvatarBundle('nonexistent', 'studio')).toBeNull()
  })
})
