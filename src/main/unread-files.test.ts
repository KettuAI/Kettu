import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accountFile, loadAccountDeviceId, readAccount } from './account/store'
import { AppStateStore } from './app-state'
import { BrowserOriginStore } from './browser/origins'
import { readJsonFile, UnreadFileError } from './json-file'
import { createLogger } from './log'
import { MarketKeys, marketKeysFile } from './market-keys'
import { loadAccessKeys, loadIdentity, loadRelayKey, type IdentityCipher } from './remote-identity'
import { SettingsStore } from './settings'
import { SharingStore } from './sharing/store'
import { SshSecretsStore } from './ssh-secrets'
import { SshVault } from './ssh-vault'
import { FileSyncKeyStore } from './sync/crypto'
import { forgetUnread, retryUnread, unreadFiles } from './unread-files'

/** The files whose reads fail, and how many times each still does. */
const failing = vi.hoisted(() => new Map<string, number>())

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  return {
    ...real,
    readFile: ((path: string, ...rest: never[]) => {
      const left = failing.get(path) ?? 0
      if (left === 0) return real.readFile(path, ...rest)
      failing.set(path, left - 1)
      return Promise.reject(Object.assign(new Error('EPERM: not permitted'), { code: 'EPERM' }))
    }) as typeof real.readFile,
  }
})

const log = createLogger('test')
const cipher: IdentityCipher = {
  available: async () => false,
  encrypt: async (text) => Buffer.from(text),
  decrypt: async (data) => ({ result: data.toString(), shouldReEncrypt: false }),
  plainText: () => true,
}

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kettu-unread-'))
})

afterEach(async () => {
  failing.clear()
  for (const name of await readdir(dir, { recursive: true })) forgetUnread(join(dir, name))
  await rm(dir, { recursive: true, force: true })
})

/** Writes a file that then fails to read, for good unless told how often. */
async function unreadable(path: string, value: unknown, times = Infinity): Promise<string> {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
  failing.set(path, times)
  return text
}

/** What the folder holds, read past the failures. */
async function contents(path: string): Promise<{ text: string; beside: string[] }> {
  const times = failing.get(path) ?? 0
  failing.delete(path)
  const text = await readFile(path, 'utf8')
  failing.set(path, times)
  return { text, beside: await readdir(dirname(path)) }
}

/** A settings file as Kettu saved it, with `change` of the user's. */
async function savedSettings(): Promise<string> {
  const store = await SettingsStore.load(dir)
  store.update({ appearance: { theme: 'dark' }, usage: { fromComputer: false } })
  await store.flush()
  return readFile(join(dir, 'settings.json'), 'utf8')
}

describe('readJsonFile', () => {
  it('reads a file that is held for a moment', async () => {
    const path = join(dir, 'a.json')
    await unreadable(path, { a: 1 }, 3)
    expect(await readJsonFile(path)).toEqual({ kind: 'ok', value: { a: 1 } })
  })

  it('tells a failed read from broken JSON and a missing file', async () => {
    const path = join(dir, 'a.json')
    await unreadable(path, { a: 1 })
    await writeFile(join(dir, 'b.json'), '{')
    expect((await readJsonFile(path)).kind).toBe('failed')
    expect((await readJsonFile(join(dir, 'b.json'))).kind).toBe('unreadable')
    expect((await readJsonFile(join(dir, 'c.json'))).kind).toBe('missing')
  })
})

describe('settings.json that could not be read', () => {
  it('stays as it is, whatever changes', async () => {
    const path = join(dir, 'settings.json')
    const text = await savedSettings()
    failing.set(path, Infinity)
    const store = await SettingsStore.load(dir)
    expect(store.unread).toBe(true)
    expect(store.marketServers()).toBeNull()
    expect(unreadFiles()).toEqual(['settings.json'])
    store.update({
      appearance: { theme: 'light' },
      remote: { direct: { listen: [{ address: '192.0.2.5' }] } },
    })
    expect(store.get().appearance.theme).toBe('light')
    expect(store.hasPendingWrite).toBe(false)
    await store.flush()
    expect(await contents(path)).toEqual({ text, beside: ['settings.json'] })
  })

  it('gives its settings back, and saves again, once it reads', async () => {
    const path = join(dir, 'settings.json')
    await savedSettings()
    failing.set(path, Infinity)
    const store = await SettingsStore.load(dir)
    const heard = vi.fn()
    store.onChange(heard)
    expect(await retryUnread()).toEqual(['settings.json'])
    expect(heard).not.toHaveBeenCalled()

    failing.delete(path)
    expect(await retryUnread()).toEqual([])
    expect(store.unread).toBe(false)
    expect(store.get().appearance.theme).toBe('dark')
    expect(store.get().usage.fromComputer).toBe(false)
    expect(heard).toHaveBeenCalledOnce()
    expect(heard.mock.calls[0]![1]).toContain('appearance')

    store.update({ appearance: { theme: 'light' } })
    await store.flush()
    const saved = JSON.parse(await readFile(path, 'utf8'))
    expect(saved.appearance.theme).toBe('light')
    expect(saved.usage.fromComputer).toBe(false)
    expect(saved).not.toHaveProperty('unread')
  })

  it('still moves broken JSON aside and starts a missing file anew', async () => {
    await writeFile(join(dir, 'settings.json'), '{ broken')
    const store = await SettingsStore.load(dir)
    await store.flush()
    expect(store.unread).toBe(false)
    const names = await readdir(dir)
    expect(names.some((name) => name.startsWith('settings.corrupt-'))).toBe(true)
    expect(names).toContain('settings.json')
    expect(unreadFiles()).toEqual([])
  })
})

describe('the other files that could not be read', () => {
  it('are not saved to until they read, and then give back what they hold', async () => {
    const statePath = join(dir, 'app-state.json')
    const originsPath = join(dir, 'state', 'browser-origins.json')
    const sharingPath = join(dir, 'published-artifacts.json')
    const vaultPath = join(dir, 'ssh-servers.json')
    const before = await AppStateStore.load(dir)
    before.update({ lastRunVersion: '0.1.100' })
    await before.flush()
    const stateText = await readFile(statePath, 'utf8')
    failing.set(statePath, Infinity)
    const originsText = await unreadable(originsPath, {
      version: 1,
      projects: { '/p': ['https://a.example'] },
    })
    const sharingText = await unreadable(sharingPath, {
      version: 3,
      account: null,
      published: [],
      auto: null,
    })
    const vaultText = await unreadable(vaultPath, {
      version: 1,
      enabled: true,
      configSignInMigrated: true,
      servers: [],
      credentials: [],
    })
    const secrets = await SshSecretsStore.load({
      file: join(dir, 'ssh-secrets.json'),
      cipher: null,
      changed: () => {},
      log,
    })
    const [state, origins, sharing, vault] = await Promise.all([
      AppStateStore.load(dir),
      BrowserOriginStore.load(dir),
      SharingStore.load(dir, { encrypt: async (text) => text, decrypt: async (text) => text }),
      SshVault.load({ file: vaultPath, secrets, changed: () => {}, log }),
    ])
    state.update({ lastRunVersion: '0.1.104' })
    origins.add('/p', 'https://b.example')
    await sharing.connect('0'.repeat(32), 'fixture', 'fixture-token', true)
    await Promise.all([state.flush(), origins.flush(), sharing.flush()])
    expect((await contents(statePath)).text).toBe(stateText)
    expect((await contents(originsPath)).text).toBe(originsText)
    expect((await contents(sharingPath)).text).toBe(sharingText)
    expect((await contents(vaultPath)).text).toBe(vaultText)
    expect((await readdir(dir)).filter((name) => name.includes('corrupt'))).toEqual([])
    expect(vault.snapshot().enabled).toBe(false)

    failing.clear()
    expect(await retryUnread()).toEqual([])
    expect(state.get().lastRunVersion).toBe('0.1.100')
    expect(origins.origins('/p')).toEqual(['https://a.example'])
    expect(sharing.account()).toBeNull()
    expect(vault.snapshot().enabled).toBe(true)
    origins.add('/p', 'https://b.example')
    await origins.flush()
    expect(JSON.parse(await readFile(originsPath, 'utf8')).projects['/p']).toHaveLength(2)
  })

  it('are not replaced by a new key or sign-in', async () => {
    const paths = ['identity.json', 'relay-key.json', 'relay-access-key.json'].map((name) =>
      join(dir, 'remote', name),
    )
    await loadIdentity(dir, cipher)
    await loadRelayKey(dir, cipher)
    const made = (await readdir(join(dir, 'remote'))).map((name) => join(dir, 'remote', name))
    const texts = await Promise.all(made.map((path) => readFile(path, 'utf8')))
    for (const path of [...paths, ...made]) failing.set(path, Infinity)
    const account = accountFile(dir)
    const accountText = await unreadable(account, { version: 1 })
    const keys = new FileSyncKeyStore(join(dir, 'sync'))
    await keys.saveKey('account', new Uint8Array(32).fill(1))
    const [keyName] = await readdir(join(dir, 'sync'))
    failing.set(join(dir, 'sync', keyName!), Infinity)
    await writeFile(paths[2]!, '{}')

    await Promise.all(
      [
        () => loadIdentity(dir, cipher),
        () => loadRelayKey(dir, cipher),
        () => loadAccessKeys(dir, cipher),
        () => readAccount(account, () => {}),
        () => keys.loadKey('account'),
      ].map((load) => expect(load()).rejects.toBeInstanceOf(UnreadFileError)),
    )
    failing.clear()
    expect(await Promise.all(made.map((path) => readFile(path, 'utf8')))).toEqual(texts)
    expect(await readFile(account, 'utf8')).toBe(accountText)
    expect((await keys.loadKey('account'))?.masterKey).toEqual(new Uint8Array(32).fill(1))
    const names = await readdir(dir, { recursive: true })
    expect(names.filter((name) => name.includes('corrupt'))).toEqual([])
  })

  it('keep this installation known by the same id', async () => {
    const id = await loadAccountDeviceId(dir)
    vi.resetModules()
    const fresh = await import('./account/store')
    const path = fresh.accountDeviceIdFile(dir)
    failing.set(path, Infinity)
    await expect(fresh.loadAccountDeviceId(dir)).rejects.toThrow('Could not read')
    failing.clear()
    expect(await fresh.loadAccountDeviceId(dir)).toBe(id)
  })

  it('leaves the keys of MCP servers the stand-in settings do not name', async () => {
    const file = marketKeysFile(dir)
    const text = JSON.stringify({
      version: 1,
      encrypted: false,
      values: { server: { TOKEN: 'fixture' } },
    })
    await writeFile(file, text)
    const keys = await MarketKeys.load({
      file,
      cipher,
      plainTextAllowed: true,
      servers: () => null,
      changed: () => {},
      log,
    })
    await keys.flush()
    expect(keys.state()).toEqual({ server: ['TOKEN'] })
    expect(await readFile(file, 'utf8')).toContain('fixture')
  })
})
