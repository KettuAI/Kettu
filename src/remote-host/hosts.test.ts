import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { generateKeyPair } from '@shared/remote/noise'
import { HostClient } from './client'
import { HostStore } from './hosts'

const log = (): void => {}
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-hosts-alias-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const keyText = async (): Promise<string> =>
  Buffer.from((await generateKeyPair()).publicKey).toString('base64')

async function setup() {
  const dir = tempDir()
  const hostKey = await keyText()
  const hosts = await HostStore.load(dir, log)
  const host = await hosts.add({
    publicKey: hostKey,
    name: 'SuGerady',
    platform: 'linux',
    version: '0.1.34',
    addresses: [],
    deviceName: 'Windows',
    ssh: { target: 'wsl-local', port: 41000 },
  })
  let changes = 0
  const client = new HostClient({
    key: await generateKeyPair(),
    hosts,
    client: { kind: 'desktop', version: '0.1.40', platform: 'Windows 11' },
    name: () => 'Windows',
    changed: () => {
      changes++
    },
    pairing: () => {},
    log,
    networkCheckMs: null,
  })
  cleanups.push(() => client.stop())
  return { dir, hosts, id: host!.id, hostKey, client, changes: () => changes }
}

describe('host display name persistence and fallback', () => {
  it('sets, persists across reload, and clears a local display name while offline', async () => {
    const t = await setup()

    expect(t.client.setDisplayName(t.id, '  WSL Ubuntu  ')).toBe(true)
    expect(t.hosts.get(t.id)?.displayName).toBe('WSL Ubuntu')
    expect(t.hosts.get(t.id)?.name).toBe('SuGerady')
    expect(t.client.list()[0]?.displayName).toBe('WSL Ubuntu')
    expect(t.changes()).toBe(1)

    await t.hosts.flush()
    const reloaded = await HostStore.load(t.dir, log)
    expect(reloaded.get(t.id)?.displayName).toBe('WSL Ubuntu')
    expect(reloaded.get(t.id)?.name).toBe('SuGerady')
    expect(reloaded.get(t.id)?.version).toBe('0.1.34')

    // Clearing via null or whitespace falls back cleanly to hostname.
    expect(t.client.setDisplayName(t.id, null)).toBe(true)
    expect(t.hosts.get(t.id)?.displayName).toBeUndefined()
    expect(t.client.list()[0]?.displayName).toBeUndefined()

    expect(t.client.setDisplayName(t.id, 'Dev VM')).toBe(true)
    expect(t.hosts.get(t.id)?.displayName).toBe('Dev VM')
    expect(t.client.setDisplayName(t.id, '   ')).toBe(true)
    expect(t.hosts.get(t.id)?.displayName).toBeUndefined()

    await t.hosts.flush()
    const clearedReload = await HostStore.load(t.dir, log)
    expect(clearedReload.get(t.id)?.displayName).toBeUndefined()
  })

  it('clears displayName when set back to the reported hostname', async () => {
    const t = await setup()
    expect(t.client.setDisplayName(t.id, 'WSL Ubuntu')).toBe(true)
    expect(t.hosts.get(t.id)?.displayName).toBe('WSL Ubuntu')

    expect(t.client.setDisplayName(t.id, 'SuGerady')).toBe(true)
    expect(t.hosts.get(t.id)?.displayName).toBeUndefined()
  })

  it('returns false for an unknown host id', async () => {
    const t = await setup()
    expect(t.client.setDisplayName('00000000000000000000000000000000', 'Alias')).toBe(false)
    expect(t.changes()).toBe(0)
  })

  it('preserves displayName across host metadata updates such as welcome version/name refresh', async () => {
    const t = await setup()
    expect(t.client.setDisplayName(t.id, 'WSL Ubuntu')).toBe(true)

    const updated = t.hosts.update(t.id, {
      name: 'SuGerady-2',
      version: '0.1.40',
    })
    expect(updated?.displayName).toBe('WSL Ubuntu')
    expect(updated?.name).toBe('SuGerady-2')
    expect(updated?.version).toBe('0.1.40')

    // Re-adding the same public key also retains the saved custom display name by default.
    const readded = await t.hosts.add({
      publicKey: t.hostKey,
      name: 'SuGerady-3',
      platform: 'linux',
      version: '0.1.41',
      addresses: [],
      deviceName: 'Windows',
      ssh: { target: 'wsl-local', port: 41000 },
    })
    expect(readded?.displayName).toBe('WSL Ubuntu')
    expect(readded?.name).toBe('SuGerady-3')
    expect(readded?.version).toBe('0.1.41')
  })

  it('persists and clears per-host relayRoute across reload and rejects unknown host ids', async () => {
    const t = await setup()

    expect(t.client.setHostRelayRoute(t.id, 'own')).toBe(true)
    expect(t.hosts.get(t.id)?.relayRoute).toBe('own')
    expect(t.client.list()[0]?.relayRoute).toBe('own')

    await t.hosts.flush()
    const reloadedOwn = await HostStore.load(t.dir, log)
    expect(reloadedOwn.get(t.id)?.relayRoute).toBe('own')

    expect(t.client.setHostRelayRoute(t.id, 'official')).toBe(true)
    expect(t.hosts.get(t.id)?.relayRoute).toBe('official')
    await t.hosts.flush()
    const reloadedOfficial = await HostStore.load(t.dir, log)
    expect(reloadedOfficial.get(t.id)?.relayRoute).toBe('official')

    // Resetting to 'auto' omits relayRoute for backward-compatible storage.
    expect(t.client.setHostRelayRoute(t.id, 'auto')).toBe(true)
    expect(t.hosts.get(t.id)?.relayRoute).toBeUndefined()
    await t.hosts.flush()
    const reloadedAuto = await HostStore.load(t.dir, log)
    expect(reloadedAuto.get(t.id)?.relayRoute).toBeUndefined()

    expect(t.client.setHostRelayRoute('00000000000000000000000000000000', 'own')).toBe(false)
  })
})
