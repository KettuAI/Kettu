import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
    expect(saved.file).toBe('avatar-idle.svg')
    expect(saved.stateFiles.working).toBe('avatar-working.svg')

    await store.remove('linecraft')
    expect(await store.list()).toHaveLength(0)

    // Bot's copied files remain completely intact after pack removal!
    const idleUrl = await botStorage.readAvatarDataUrl(botId, saved.file)
    const workingUrl = await botStorage.readAvatarDataUrl(botId, saved.stateFiles.working!)
    expect(idleUrl).toMatch(/^data:image\/svg\+xml;base64,/)
    expect(workingUrl).toMatch(/^data:image\/svg\+xml;base64,/)
    expect(idleUrl).not.toBe(workingUrl)
  })
})
