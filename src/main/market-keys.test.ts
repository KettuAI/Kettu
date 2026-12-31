import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import type { Logger } from './log'
import {
  MarketKeys,
  MarketKeysError,
  marketKeysFile,
  UNINSTALL_HOLD_MS,
  type MarketKeysPush,
} from './market-keys'
import type { IdentityCipher } from './remote-identity'

const TOKEN = 'ghp_0123456789abcdefSECRET'

const github: MarketServer = {
  id: 'io.github.github/github-mcp-server',
  name: 'github',
  title: 'GitHub',
  source: 'registry',
  version: '1.2.0',
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: 'https://api.githubcopilot.com/mcp/',
    headers: [
      { name: 'X-Client', value: 'kettu' },
      { name: 'Authorization', input: true, secret: true, required: true },
    ],
  },
  agents: 'all',
  on: true,
}

const linear: MarketServer = {
  id: 'app.linear/linear',
  name: 'linear',
  title: 'Linear',
  source: 'registry',
  version: '1.0.0',
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: 'https://mcp.linear.app/mcp',
    headers: [],
    oauth: { flow: 'browser' },
  },
  agents: 'all',
  on: true,
}

const SIGN_IN = JSON.stringify({
  tokens: { access_token: 'at-SECRET-linear', refresh_token: 'rt-SECRET-linear' },
  client: { client_id: 'kettu-client' },
})

const notes: MarketServer = {
  id: 'manual:0f8fad5b-d9cb-469f-a165-70867728950e',
  name: 'notes',
  title: 'Notes',
  source: 'manual',
  version: null,
  spec: {
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@example/notes-mcp'],
    env: [
      { name: 'NOTES_TOKEN', input: true, secret: true, required: true },
      { name: 'NOTES_DIR', input: true, secret: false, required: false },
    ],
  },
  agents: ['codex'],
  on: true,
}

// Flips every byte, so the file never shows a value as it was given.
const flip = (bytes: Buffer): Buffer => Buffer.from(bytes.map((byte) => byte ^ 0x5a))

function cipher(available = true): IdentityCipher {
  return {
    available: async () => available,
    encrypt: async (text) => flip(Buffer.from(text, 'utf8')),
    decrypt: async (encrypted) => ({
      result: flip(encrypted).toString('utf8'),
      shouldReEncrypt: false,
    }),
    plainText: () => false,
  }
}

const NO_ENCRYPTION: IdentityCipher = {
  available: async () => false,
  encrypt: () => Promise.reject(new Error('no encryption')),
  decrypt: () => Promise.reject(new Error('no encryption')),
  plainText: () => true,
}

const silent: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

let dir: string
let servers: MarketServer[]
let pushed: MarketKeysPush[]
let loaded: MarketKeys[]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kettu-market-keys-'))
  servers = [github, notes, linear]
  pushed = []
  loaded = []
})

afterEach(async () => {
  // Loading drops the keys of servers that are gone, which writes the file in the background.
  await Promise.all(loaded.map((keys) => keys.flush()))
  await rm(dir, { recursive: true, force: true })
})

async function load(
  options: { cipher?: IdentityCipher; plainTextAllowed?: boolean; now?: () => number } = {},
): Promise<MarketKeys> {
  const keys = await MarketKeys.load({
    file: marketKeysFile(dir),
    cipher: options.cipher ?? cipher(),
    plainTextAllowed: options.plainTextAllowed ?? false,
    servers: () => servers,
    changed: (contents) => pushed.push(contents),
    log: silent,
    ...(options.now ? { now: options.now } : {}),
  })
  loaded.push(keys)
  return keys
}

const fileText = (): Promise<string> => readFile(marketKeysFile(dir), 'utf8')

describe('the Marketplace key store', () => {
  it('keeps the backup key sealed, for good, once one is asked for', async () => {
    const keys = await load()
    expect(keys.contentsForHost().backupKey).toBeUndefined()
    await keys.ensureBackupKey()
    const made = keys.contentsForHost().backupKey!
    expect(Buffer.from(made, 'base64')).toHaveLength(32)
    expect(pushed.at(-1)?.backupKey).toBe(made)
    expect(await fileText()).not.toContain(made)
    await keys.ensureBackupKey()
    const again = await load()
    expect(again.contentsForHost().backupKey).toBe(made)
  })

  it('keeps values encrypted and reads them back', async () => {
    const keys = await load()
    await keys.set({ serverId: github.id, values: { Authorization: `Bearer ${TOKEN}` } })
    await keys.set({ serverId: notes.id, values: { NOTES_TOKEN: 'n0tes', NOTES_DIR: '/tmp/n' } })
    expect(await fileText()).not.toContain(TOKEN)
    const again = await load()
    expect(again.values()).toEqual({
      [github.id]: { Authorization: `Bearer ${TOKEN}` },
      [notes.id]: { NOTES_TOKEN: 'n0tes', NOTES_DIR: '/tmp/n' },
    })
  })

  it('tells clients which inputs are set, never their values', async () => {
    const keys = await load()
    const state = await keys.set({ serverId: github.id, values: { Authorization: TOKEN } })
    expect(state).toEqual({ [github.id]: ['Authorization'] })
    expect(JSON.stringify(keys.state())).not.toContain(TOKEN)
  })

  it('hands every change to the agent host', async () => {
    const keys = await load()
    await keys.set({ serverId: github.id, values: { Authorization: TOKEN } })
    await keys.set({ serverId: github.id, values: { Authorization: null } })
    expect(pushed).toEqual([
      {
        values: { [github.id]: { Authorization: TOKEN } },
        oauth: {},
        agentEnv: {},
        pluginSecrets: {},
      },
      { values: {}, oauth: {}, agentEnv: {}, pluginSecrets: {} },
    ])
    expect(keys.state()).toEqual({})
  })

  it.each([
    ['a patch that is no object', 'github'],
    ['an unknown field', { serverId: github.id, values: {}, extra: 1 }],
    ['values that are no object', { serverId: github.id, values: [TOKEN] }],
    ['a value that is no string', { serverId: github.id, values: { Authorization: 1 } }],
    ['a server not installed', { serverId: 'io.github.other/server', values: { A: 'x' } }],
    ['an input the spec does not declare', { serverId: github.id, values: { Cookie: 'x' } }],
    ['a fixed header', { serverId: github.id, values: { 'X-Client': 'other' } }],
    ['an empty value', { serverId: github.id, values: { Authorization: '' } }],
    ['a value over 8 KB', { serverId: github.id, values: { Authorization: 'a'.repeat(8193) } }],
    [
      'a header value with a line break',
      { serverId: github.id, values: { Authorization: 'a\nb' } },
    ],
    ['a value with a NUL', { serverId: notes.id, values: { NOTES_TOKEN: 'a\0b' } }],
  ])('rejects %s and keeps nothing', async (_, patch) => {
    const keys = await load()
    await expect(keys.set(patch)).rejects.toBeInstanceOf(MarketKeysError)
    expect(keys.state()).toEqual({})
    expect(pushed).toEqual([])
    await expect(stat(marketKeysFile(dir))).rejects.toThrow()
  })

  it('takes a value of 8 KB, counted in bytes', async () => {
    const keys = await load()
    await keys.set({ serverId: notes.id, values: { NOTES_TOKEN: 'a'.repeat(8192) } })
    await expect(
      keys.set({
        serverId: notes.id,
        values: { NOTES_TOKEN: String.fromCharCode(0xe9).repeat(4097) },
      }),
    ).rejects.toBeInstanceOf(MarketKeysError)
  })

  it('drops the keys of a server that is uninstalled', async () => {
    const keys = await load()
    await keys.set({ serverId: github.id, values: { Authorization: TOKEN } })
    await keys.set({ serverId: notes.id, values: { NOTES_TOKEN: 'n0tes' } })
    servers = [notes]
    keys.prune()
    await keys.flush()
    expect(keys.values()).toEqual({ [notes.id]: { NOTES_TOKEN: 'n0tes' } })
    expect(pushed.at(-1)).toEqual({
      values: { [notes.id]: { NOTES_TOKEN: 'n0tes' } },
      oauth: {},
      agentEnv: {},
      pluginSecrets: {},
    })
    expect((await load()).values()).toEqual({ [notes.id]: { NOTES_TOKEN: 'n0tes' } })
  })

  it('drops the value of an input the spec no longer declares', async () => {
    const keys = await load()
    await keys.set({ serverId: notes.id, values: { NOTES_TOKEN: 'n0tes', NOTES_DIR: '/tmp/n' } })
    const spec = notes.spec as Extract<MarketServer['spec'], { type: 'stdio' }>
    servers = [github, { ...notes, spec: { ...spec, env: [spec.env[0]!] } }]
    keys.prune()
    await keys.flush()
    expect(keys.state()).toEqual({ [notes.id]: ['NOTES_TOKEN'] })
  })

  it('removes the file once no key is left, and prunes on load', async () => {
    const keys = await load()
    await keys.set({ serverId: github.id, values: { Authorization: TOKEN } })
    servers = []
    const again = await load()
    await again.flush()
    expect(again.values()).toEqual({})
    await expect(stat(marketKeysFile(dir))).rejects.toThrow()
  })

  it.skipIf(process.platform === 'win32')('writes a file only the user can read', async () => {
    const keys = await load()
    await keys.set({ serverId: github.id, values: { Authorization: TOKEN } })
    expect((await stat(marketKeysFile(dir))).mode & 0o777).toBe(0o600)
  })

  it('refuses to keep keys where the system cannot encrypt them', async () => {
    const keys = await load({ cipher: cipher(false) })
    await expect(
      keys.set({ serverId: github.id, values: { Authorization: TOKEN } }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(keys.state()).toEqual({})
    await expect(stat(marketKeysFile(dir))).rejects.toThrow()
  })

  it.skipIf(process.platform === 'win32')(
    "keeps them in the user's file alone where that is allowed, as under the daemon",
    async () => {
      const keys = await load({ cipher: NO_ENCRYPTION, plainTextAllowed: true })
      await keys.set({ serverId: github.id, values: { Authorization: TOKEN } })
      expect((await stat(marketKeysFile(dir))).mode & 0o777).toBe(0o600)
      const again = await load({ cipher: NO_ENCRYPTION, plainTextAllowed: true })
      expect(again.values()).toEqual({ [github.id]: { Authorization: TOKEN } })
    },
  )

  it('moves an invalid file aside and starts with no keys', async () => {
    await writeFile(marketKeysFile(dir), '{"version":1,"encrypted":false,"values":[1]}')
    const keys = await load()
    expect(keys.values()).toEqual({})
    const names = await readdir(dir)
    expect(names.some((name) => name.startsWith('market-keys.corrupt-'))).toBe(true)
  })

  it('leaves a file from a newer version as it is and refuses to change it', async () => {
    const text = '{"version":4,"encrypted":true,"contents":"x"}'
    await writeFile(marketKeysFile(dir), text)
    const keys = await load()
    await expect(
      keys.set({ serverId: github.id, values: { Authorization: TOKEN } }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(await fileText()).toBe(text)
  })
})

describe('OAuth sign-ins in the key store', () => {
  const empty: MarketKeysPush = { values: {}, oauth: {}, agentEnv: {}, pluginSecrets: {} }

  it('keeps a sign-in encrypted beside the keys and reads it back', async () => {
    const keys = await load()
    await keys.set({ serverId: github.id, values: { Authorization: TOKEN } })
    expect(await keys.setOAuth(linear.id, SIGN_IN)).toBe(true)
    const pushedLast: MarketKeysPush = {
      values: { [github.id]: { Authorization: TOKEN } },
      oauth: { [linear.id]: SIGN_IN },
      agentEnv: {},
      pluginSecrets: {},
    }
    expect(pushed.at(-1)).toEqual(pushedLast)
    expect(await fileText()).not.toContain('SECRET')
    expect((await load()).contentsForHost()).toEqual(pushedLast)
  })

  it('never tells a client anything of a sign-in', async () => {
    const keys = await load()
    await keys.setOAuth(linear.id, SIGN_IN)
    expect(keys.state()).toEqual({})
    await keys.set({ serverId: github.id, values: { Authorization: TOKEN } })
    expect(keys.state()).toEqual({ [github.id]: ['Authorization'] })
    expect(JSON.stringify(keys.state())).not.toContain('SECRET')
  })

  it.each([
    ['a server not installed', 'app.example/other', SIGN_IN],
    ['a remote server without OAuth', github.id, SIGN_IN],
    ['a local server', notes.id, SIGN_IN],
    ['a server id that is no string', 7, SIGN_IN],
    ['a sign-in that is not JSON', linear.id, 'access_token=x'],
    ['an empty sign-in', linear.id, ''],
    ['a sign-in that is no string', linear.id, { access_token: 'x' }],
    ['a sign-in over 64 KB', linear.id, JSON.stringify('a'.repeat(64 * 1024))],
  ])('refuses %s, keeps nothing and sends the host what it holds', async (_, id, state) => {
    const keys = await load()
    expect(await keys.setOAuth(id, state)).toBe(false)
    expect(keys.contentsForHost()).toEqual(empty)
    expect(pushed).toEqual([empty])
    await expect(stat(marketKeysFile(dir))).rejects.toThrow()
  })

  it('clears a sign-in with null', async () => {
    const keys = await load()
    await keys.setOAuth(linear.id, SIGN_IN)
    expect(await keys.setOAuth(linear.id, null)).toBe(true)
    expect(pushed.at(-1)).toEqual(empty)
    await expect(stat(marketKeysFile(dir))).rejects.toThrow()
  })

  it('refuses to keep a sign-in where the system cannot encrypt it', async () => {
    const keys = await load({ cipher: cipher(false) })
    expect(await keys.setOAuth(linear.id, SIGN_IN)).toBe(false)
    expect(pushed).toEqual([empty])
    await expect(stat(marketKeysFile(dir))).rejects.toThrow()
  })

  it('drops the sign-in of a server that is uninstalled', async () => {
    const keys = await load()
    await keys.setOAuth(linear.id, SIGN_IN)
    servers = [github, notes]
    keys.prune()
    await keys.flush()
    expect(keys.contentsForHost()).toEqual(empty)
    expect(pushed.at(-1)).toEqual(empty)
    await expect(stat(marketKeysFile(dir))).rejects.toThrow()
  })

  it('holds the keys and sign-in of an uninstalled server in memory, for Undo to bring back', async () => {
    const keys = await load()
    await keys.set({ serverId: github.id, values: { Authorization: TOKEN } })
    await keys.setOAuth(linear.id, SIGN_IN)
    servers = [notes]
    keys.prune()
    await keys.flush()
    expect(keys.contentsForHost()).toEqual(empty)
    await expect(stat(marketKeysFile(dir))).rejects.toThrow()
    servers = [github, notes, linear]
    keys.prune()
    await keys.flush()
    expect(keys.contentsForHost()).toEqual({
      values: { [github.id]: { Authorization: TOKEN } },
      oauth: { [linear.id]: SIGN_IN },
      agentEnv: {},
      pluginSecrets: {},
    })
  })

  it('gives held keys to no other server under the same id, nor once the hold ends', async () => {
    let now = 1_000
    const keys = await load({ now: () => now })
    await keys.setOAuth(linear.id, SIGN_IN)
    servers = [github, notes]
    keys.prune()
    await keys.flush()
    const spec = linear.spec as Extract<MarketServer['spec'], { type: 'http' }>
    servers = [
      github,
      notes,
      { ...linear, spec: { ...spec, url: 'https://elsewhere.example/mcp' } },
    ]
    keys.prune()
    await keys.flush()
    expect(keys.contentsForHost().oauth).toEqual({})

    await keys.setOAuth(linear.id, null)
    servers = [github, notes, linear]
    keys.prune()
    await keys.flush()
    await keys.setOAuth(linear.id, SIGN_IN)
    servers = [github, notes]
    keys.prune()
    await keys.flush()
    now += UNINSTALL_HOLD_MS
    servers = [github, notes, linear]
    keys.prune()
    await keys.flush()
    expect(keys.contentsForHost().oauth).toEqual({})
  })

  it('drops the sign-in of a server that no longer signs in with OAuth', async () => {
    const keys = await load()
    await keys.setOAuth(linear.id, SIGN_IN)
    const spec = { ...(linear.spec as Extract<MarketServer['spec'], { type: 'http' }>) }
    delete spec.oauth
    servers = [{ ...linear, spec }]
    keys.prune()
    await keys.flush()
    expect(keys.contentsForHost().oauth).toEqual({})
  })

  it.skipIf(process.platform === 'win32')(
    "keeps a sign-in in the user's file alone under the daemon",
    async () => {
      const keys = await load({ cipher: NO_ENCRYPTION, plainTextAllowed: true })
      expect(await keys.setOAuth(linear.id, SIGN_IN)).toBe(true)
      expect((await stat(marketKeysFile(dir))).mode & 0o777).toBe(0o600)
      const again = await load({ cipher: NO_ENCRYPTION, plainTextAllowed: true })
      expect(again.contentsForHost().oauth).toEqual({ [linear.id]: SIGN_IN })
    },
  )

  it('reads the keys of a file from before sign-ins and writes it anew', async () => {
    const values = { [github.id]: { Authorization: TOKEN } }
    const sealed = flip(Buffer.from(JSON.stringify(values), 'utf8')).toString('base64')
    await writeFile(
      marketKeysFile(dir),
      JSON.stringify({ version: 1, encrypted: true, values: sealed }),
    )
    const keys = await load()
    await keys.flush()
    expect(keys.contentsForHost()).toEqual({ values, oauth: {}, agentEnv: {}, pluginSecrets: {} })
    const stored = JSON.parse(await fileText()) as Record<string, unknown>
    expect(stored.version).toBe(3)
    expect((await load()).values()).toEqual(values)
  })
})

describe('agent environment keys in the key store', () => {
  it('stores, pushes, and clears values without exposing them in key state', async () => {
    const keys = await load()
    await keys.setAgentEnv('glm-agent', 'ZHIPU_API_KEY', 'SECRET')
    expect(keys.agentEnvState()).toEqual({ 'glm-agent': ['ZHIPU_API_KEY'] })
    expect(pushed.at(-1)?.agentEnv).toEqual({ 'glm-agent': { ZHIPU_API_KEY: 'SECRET' } })
    expect(await fileText()).not.toContain('SECRET')
    expect((await load()).contentsForHost().agentEnv).toEqual({
      'glm-agent': { ZHIPU_API_KEY: 'SECRET' },
    })
    await keys.setAgentEnv('glm-agent', 'ZHIPU_API_KEY', null)
    expect(keys.agentEnvState()).toEqual({})
  })

  it(
    'enforces MAX_INPUTS per agent without corrupting the vault on reload',
    { timeout: 15_000 },
    async () => {
      const keys = await load()
      // Seed 63 variables in a single atomic commit to avoid 64 sequential fsyncs under CI load,
      // then exercise setAgentEnv across the exact 64-entry boundary.
      const initialVars: Record<string, string> = {}
      for (let i = 0; i < 63; i++) {
        initialVars[`VAR_${i}`] = `val-${i}`
      }
      await keys.applySyncSecrets({ agentEnv: { 'glm-agent': initialVars } })
      await keys.setAgentEnv('glm-agent', 'VAR_63', 'val-63')
      // Updating an existing variable at the 64-entry limit stays allowed.
      await keys.setAgentEnv('glm-agent', 'VAR_0', 'updated-0')
      // Adding a 65th variable is rejected before committing to disk.
      await expect(keys.setAgentEnv('glm-agent', 'VAR_64', 'overflow')).rejects.toMatchObject({
        code: 'invalid_params',
      })
      expect(keys.agentEnvState()['glm-agent']).toHaveLength(64)

      // Clearing one variable frees a slot for a new one.
      await keys.setAgentEnv('glm-agent', 'VAR_63', null)
      await keys.setAgentEnv('glm-agent', 'VAR_64', 'fits-now')

      const reloaded = await load()
      expect(reloaded.contentsForHost().agentEnv['glm-agent']?.VAR_0).toBe('updated-0')
      expect(reloaded.contentsForHost().agentEnv['glm-agent']?.VAR_64).toBe('fits-now')
      expect(Object.keys(reloaded.contentsForHost().agentEnv['glm-agent'] ?? {})).toHaveLength(64)
      const names = await readdir(dir)
      expect(names.some((name) => name.startsWith('market-keys.corrupt-'))).toBe(false)
    },
  )

  it(
    'enforces MAX_MARKET_SERVERS agents without corrupting the vault on reload',
    { timeout: 15_000 },
    async () => {
      const keys = await load()
      // Seed 199 agents in a single atomic commit to avoid 200 sequential fsyncs under CI load,
      // then exercise setAgentEnv across the exact 200-agent boundary.
      const initialAgents: Record<string, Record<string, string>> = {}
      for (let i = 0; i < 199; i++) {
        initialAgents[`agent-${i}`] = { API_KEY: `secret-${i}` }
      }
      await keys.applySyncSecrets({ agentEnv: initialAgents })
      await keys.setAgentEnv('agent-199', 'API_KEY', 'secret-199')
      // Updating an already-stored agent at the 200-agent limit stays allowed.
      await keys.setAgentEnv('agent-0', 'EXTRA_KEY', 'extra-0')
      // Adding a 201st distinct agent is rejected before committing.
      await expect(keys.setAgentEnv('agent-200', 'API_KEY', 'overflow')).rejects.toMatchObject({
        code: 'invalid_params',
      })

      const reloaded = await load()
      expect(Object.keys(reloaded.contentsForHost().agentEnv)).toHaveLength(200)
      expect(reloaded.contentsForHost().agentEnv['agent-0']?.EXTRA_KEY).toBe('extra-0')
      expect(reloaded.contentsForHost().agentEnv['agent-199']?.API_KEY).toBe('secret-199')
      expect(reloaded.contentsForHost().agentEnv['agent-200']).toBeUndefined()
      const names = await readdir(dir)
      expect(names.some((name) => name.startsWith('market-keys.corrupt-'))).toBe(false)
    },
  )
})

describe('applySyncSecrets store limit parity', () => {
  it('caps synced mcpValues, agentEnv, providerKeys, and botChannelSecrets to loadable limits', async () => {
    const keys = await load()
    await keys.setProviderKey('existing-provider', 'sk-existing-secret')

    const oversizedInputs: Record<string, string> = {}
    for (let i = 0; i < 70; i++) oversizedInputs[`K_${i}`] = `v-${i}`

    const oversizedMcp: Record<string, Record<string, string>> = {}
    const oversizedAgentEnv: Record<string, Record<string, string>> = {}
    for (let i = 0; i < 205; i++) {
      oversizedMcp[`srv-${i}`] = i === 0 ? oversizedInputs : { TOKEN: `tok-${i}` }
      oversizedAgentEnv[`agent-${i}`] = i === 0 ? oversizedInputs : { API_KEY: `key-${i}` }
    }

    const oversizedChannels: Record<string, string> = {}
    for (let i = 0; i < 20; i++) oversizedChannels[`field_${i}`] = `val-${i}`

    await keys.applySyncSecrets({
      mcpValues: oversizedMcp,
      agentEnv: oversizedAgentEnv,
      providerKeys: {
        'bad-line-break': 'sk-bad\nsecret',
        'good-provider': 'sk-good-secret',
      },
      botChannelSecrets: {
        bcc_0123456789abcdefABCD: oversizedChannels,
      },
    })

    // Deleting an entry and adding a replacement in the same patch works even at the limit.
    await keys.applySyncSecrets({
      agentEnv: {
        'agent-205': { API_KEY: 'replacement-key' },
        'agent-1': null,
      },
    })

    // Reloading from disk must succeed with zero quarantine and preserve existing secrets.
    const reloaded = await load()
    expect(Object.keys(reloaded.contentsForHost().agentEnv)).toHaveLength(200)
    expect(Object.keys(reloaded.contentsForHost().agentEnv['agent-0'] ?? {})).toHaveLength(64)
    expect(reloaded.contentsForHost().agentEnv['agent-1']).toBeUndefined()
    expect(reloaded.contentsForHost().agentEnv['agent-205']).toEqual({
      API_KEY: 'replacement-key',
    })
    expect(reloaded.contentsForHost().providerKeys).toEqual({
      'existing-provider': 'sk-existing-secret',
      'good-provider': 'sk-good-secret',
    })
    expect(
      Object.keys(reloaded.contentsForHost().botChannelSecrets?.bcc_0123456789abcdefABCD ?? {}),
    ).toHaveLength(16)
    const names = await readdir(dir)
    expect(names.some((name) => name.startsWith('market-keys.corrupt-'))).toBe(false)
  })

  it('rejects applySyncSecrets with unavailable when loaded read-only and preserves disk file', async () => {
    const seeded = await load()
    await seeded.setProviderKey('deepseek', 'sk-keep-encrypted-on-disk')
    const originalFile = await fileText()

    const readOnlyKeys = await load({ cipher: cipher(false) })
    expect(readOnlyKeys.isReadOnly()).toBe(true)

    await expect(
      readOnlyKeys.applySyncSecrets({
        providerKeys: { openai: 'sk-remote-secret' },
      }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(readOnlyKeys.contentsForHost().providerKeys).toBeUndefined()
    expect(await fileText()).toBe(originalFile)

    const newerText = '{"version":4,"encrypted":true,"contents":"x"}'
    await writeFile(marketKeysFile(dir), newerText)
    const newerKeys = await load()
    expect(newerKeys.isReadOnly()).toBe(true)
    await expect(
      newerKeys.applySyncSecrets({
        providerKeys: { openai: 'sk-remote-secret' },
      }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(await fileText()).toBe(newerText)
  })
})

describe('the secrets of plugins in the key store', () => {
  const PLUGIN = 'p0123456789ab'
  const OTHER = 'pba9876543210'
  const SECRET = 'sk-plugin-SECRET-value'

  it('protects Git channel credentials from incoming updates and deletes after restart', async () => {
    const id = 'bcc_git_0123456789abcdef'
    await (await load()).setBotChannelSecrets(id, { token: SECRET })
    const keys = await load()
    await keys.applySyncSecrets({ botChannelSecrets: { [id]: { token: 'remote' } } })
    await keys.applySyncSecrets({ botChannelSecrets: { [id]: null } })
    expect(keys.contentsForHost().botChannelSecrets?.[id]).toEqual({ token: SECRET })
    await keys.setBotChannelSecrets(id, null)
    expect(keys.contentsForHost().botChannelSecrets).toBeUndefined()
  })

  it('keeps Git secrets local through restart, sync writes and deletions', async () => {
    const id = `git:${PLUGIN}`
    await (await load()).setPluginSecret(id, 'token', SECRET)
    const keys = await load()
    await keys.applySyncSecrets({ pluginSecrets: { [id]: { token: 'remote' } } })
    await keys.applySyncSecrets({ pluginSecrets: { [id]: null } })
    expect(keys.contentsForHost().pluginSecrets[id]).toEqual({ token: SECRET })
    await keys.setPluginSecret(id, null, null)
    expect(keys.contentsForHost().pluginSecrets).toEqual({})
  })

  it('keeps a secret encrypted by plugin and key, and gives it to the agent host alone', async () => {
    const keys = await load()
    await keys.setPluginSecret(PLUGIN, 'token', SECRET)
    await keys.setPluginSecret(OTHER, 'token', 'other-SECRET')
    const held = { [PLUGIN]: { token: SECRET }, [OTHER]: { token: 'other-SECRET' } }
    expect(pushed.at(-1)).toMatchObject({ pluginSecrets: held })
    expect(await fileText()).not.toContain('SECRET')
    expect((await load()).contentsForHost().pluginSecrets).toEqual(held)
    // A client is told nothing of it: neither the inputs of servers nor anything else.
    expect(keys.state()).toEqual({})
    expect(JSON.stringify(keys.agentEnvState())).not.toContain('SECRET')
  })

  it('clears one secret, or with no key every secret of the plugin, and writes no file when none is left', async () => {
    const keys = await load()
    await keys.setPluginSecret(PLUGIN, 'one', 'a')
    await keys.setPluginSecret(PLUGIN, 'two', 'b')
    await keys.setPluginSecret(PLUGIN, 'one', null)
    expect(pushed.at(-1)?.pluginSecrets).toEqual({ [PLUGIN]: { two: 'b' } })
    await keys.setPluginSecret(PLUGIN, null, null)
    expect(pushed.at(-1)?.pluginSecrets).toEqual({})
    await expect(stat(marketKeysFile(dir))).rejects.toThrow()
  })

  it('keeps them through the pruning of servers, which only drops what a server no longer has', async () => {
    const keys = await load()
    await keys.setPluginSecret(PLUGIN, 'token', SECRET)
    servers = []
    keys.prune()
    await keys.flush()
    expect((await load()).contentsForHost().pluginSecrets).toEqual({ [PLUGIN]: { token: SECRET } })
  })

  it.each([
    ['an id that is no plugin', 'not-a-plugin', 'token', SECRET],
    ['a plugin that is no string', 7, 'token', SECRET],
    ['an empty key', PLUGIN, '', SECRET],
    ['a key that is no string', PLUGIN, 3, SECRET],
    ['a value that is no string', PLUGIN, 'token', 5],
    ['an empty value', PLUGIN, 'token', ''],
    ['a value past 8 KB', PLUGIN, 'token', 'x'.repeat(8193)],
    ['a value with a NUL', PLUGIN, 'token', 'a\0b'],
  ])('refuses %s and keeps nothing', async (_, id, key, value) => {
    const keys = await load()
    await expect(keys.setPluginSecret(id, key, value)).rejects.toMatchObject({
      code: 'invalid_params',
    })
    expect(keys.contentsForHost().pluginSecrets).toEqual({})
    await expect(stat(marketKeysFile(dir))).rejects.toThrow()
  })

  it('refuses to keep one where the system cannot encrypt it', async () => {
    const keys = await load({ cipher: cipher(false) })
    await expect(keys.setPluginSecret(PLUGIN, 'token', SECRET)).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(keys.contentsForHost().pluginSecrets).toEqual({})
  })

  it('reads a file from before plugins had secrets as holding none', async () => {
    const keys = await load()
    await keys.set({ serverId: github.id, values: { Authorization: TOKEN } })
    expect((await load()).contentsForHost().pluginSecrets).toEqual({})
  })
})

describe('the secrets of webhook entries in the key store', () => {
  const ENTRY = 'Wh0123456789abcdefABCD'
  const SECRET = 'whsec_SECRET-value'

  it('keeps a secret encrypted by entry, gives it to the agent host alone, and clears it', async () => {
    const keys = await load()
    await keys.setBotWebhookSecret(ENTRY, SECRET)
    expect(pushed.at(-1)?.botWebhookSecrets).toEqual({ [ENTRY]: SECRET })
    expect(await fileText()).not.toContain('SECRET')
    expect((await load()).contentsForHost().botWebhookSecrets).toEqual({ [ENTRY]: SECRET })
    expect(keys.state()).toEqual({})
    await keys.setBotWebhookSecret(ENTRY, null)
    expect(pushed.at(-1)?.botWebhookSecrets).toBeUndefined()
    await expect(stat(marketKeysFile(dir))).rejects.toThrow()
  })

  it.each([
    ['an id that is no entry', 'short', SECRET],
    ['an id that is no string', 7, SECRET],
    ['a value that is no string', ENTRY, 5],
    ['an empty value', ENTRY, ''],
    ['a value past 8 KB', ENTRY, 'x'.repeat(8193)],
  ])('refuses %s and keeps nothing', async (_, id, value) => {
    const keys = await load()
    await expect(keys.setBotWebhookSecret(id, value)).rejects.toMatchObject({
      code: 'invalid_params',
    })
    expect(keys.contentsForHost().botWebhookSecrets).toBeUndefined()
  })

  it('refuses to keep one where the system cannot encrypt it', async () => {
    const keys = await load({ cipher: cipher(false) })
    await expect(keys.setBotWebhookSecret(ENTRY, SECRET)).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(keys.contentsForHost().botWebhookSecrets).toBeUndefined()
  })
})

describe('the credentials of Bot channel connections in the key store', () => {
  const CONNECTION = 'bcc_0123456789abcdefABCD'
  const TOKEN = '123456:SECRET-token'

  it('keeps credentials encrypted by connection, gives them to the agent host alone, and clears them', async () => {
    const keys = await load()
    await keys.setBotChannelSecrets(CONNECTION, { botToken: TOKEN, empty: '' })
    expect(pushed.at(-1)?.botChannelSecrets).toEqual({ [CONNECTION]: { botToken: TOKEN } })
    expect(await fileText()).not.toContain('SECRET')
    expect((await load()).contentsForHost().botChannelSecrets).toEqual({
      [CONNECTION]: { botToken: TOKEN },
    })
    await keys.setBotChannelSecrets(CONNECTION, { appId: 'cli_1' })
    expect(pushed.at(-1)?.botChannelSecrets).toEqual({ [CONNECTION]: { appId: 'cli_1' } })
    await keys.setBotChannelSecrets(CONNECTION, null)
    expect(pushed.at(-1)?.botChannelSecrets).toBeUndefined()
    await expect(stat(marketKeysFile(dir))).rejects.toThrow()
  })

  it.each([
    ['an id that is no connection', 'Wh0123456789abcdefABCD', { botToken: TOKEN }],
    ['values that are no record', CONNECTION, 'token'],
    ['a value that is no string', CONNECTION, { botToken: 5 }],
    ['a value past 8 KB', CONNECTION, { botToken: 'x'.repeat(8193) }],
  ])('refuses %s and keeps nothing', async (_, id, values) => {
    const keys = await load()
    await expect(keys.setBotChannelSecrets(id, values)).rejects.toMatchObject({
      code: 'invalid_params',
    })
    expect(keys.contentsForHost().botChannelSecrets).toBeUndefined()
  })

  it('refuses to keep them where the system cannot encrypt them', async () => {
    const keys = await load({ cipher: cipher(false) })
    await expect(keys.setBotChannelSecrets(CONNECTION, { botToken: TOKEN })).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(keys.contentsForHost().botChannelSecrets).toBeUndefined()
  })
})

describe('importing a discovered MCP server', () => {
  it('stores only the selected source in the key store and keeps values out of the library', async () => {
    const { McpDiscoveryService } = await import('../agent-host/marketplace/mcp-discovery')
    const { SettingsStore } = await import('./settings')
    const { installDiscoveredMcp } = await import('./mcp-install')
    const files = ['work', 'personal'].map((app) => ({
      app,
      path: join(dir, app),
      layout: 'standard' as const,
    }))
    const settings = await SettingsStore.load(dir)
    servers = settings.get().marketplace.mcp
    settings.onChange((current) => {
      servers = current.marketplace.mcp
    })
    const service = new McpDiscoveryService({
      files: () => files,
      library: () => servers,
      changed: () => {},
    })
    try {
      for (const { path, app } of files) {
        await writeFile(
          path,
          JSON.stringify({
            mcpServers: {
              notes: {
                command: 'node',
                args: ['-v'],
                env: { API_KEY: 'fixture-' + app, HOME_DIR: '${HOME}' },
              },
            },
          }),
        )
      }
      const summary = await service.scan()
      expect(JSON.stringify(summary)).not.toContain('fixture-')
      const row = summary.servers[0]!
      const entries = service.prepare([
        { id: row.id, sourceId: row.sources[0]!.id, name: 'notes', agents: ['codex'] },
      ])
      const keys = await load()
      expect(await installDiscoveredMcp(settings, keys, entries)).toBeNull()
      await settings.flush()
      const id = entries[0]!.server.id
      expect((await load()).values()).toEqual({ [id]: { API_KEY: 'fixture-work' } })
      expect(await fileText()).not.toContain('fixture-work')
      expect(await readFile(join(dir, 'settings.json'), 'utf8')).not.toContain('fixture-')
      expect(settings.get().marketplace.mcp).toMatchObject([
        {
          id,
          on: true,
          name: 'notes',
          agents: ['codex'],
          importedFrom: [{ app: 'work' }, { app: 'personal' }],
          importedWith: { app: 'work' },
          spec: {
            env: [
              { name: 'API_KEY', input: true },
              { name: 'HOME_DIR', value: '${HOME}' },
            ],
          },
        },
      ])
    } finally {
      service.stop()
    }
  })

  it('moves Codex http_headers secrets into the key store and serves them on outbound requests', async () => {
    const { McpDiscoveryService } = await import('../agent-host/marketplace/mcp-discovery')
    const { parseMarketKeys, serverHeaders } = await import('../agent-host/marketplace/servers')
    const { SettingsStore } = await import('./settings')
    const { installDiscoveredMcp } = await import('./mcp-install')
    const codexFile = {
      agentId: 'codex' as const,
      path: join(dir, 'config.toml'),
      layout: 'codex' as const,
    }
    const settings = await SettingsStore.load(dir)
    servers = settings.get().marketplace.mcp
    settings.onChange((current) => {
      servers = current.marketplace.mcp
    })
    const service = new McpDiscoveryService({
      files: () => [codexFile],
      library: () => servers,
      changed: () => {},
    })
    try {
      await writeFile(
        codexFile.path,
        [
          '[mcp_servers.cloud]',
          'url = "https://mcp.example.com/mcp"',
          'bearer_token_env_var = "CLOUD_TOKEN"',
          '',
          '[mcp_servers.cloud.http_headers]',
          'authorization = "Bearer overridden-secret"',
          '"X-Api-Key" = "codex-keychain-secret"',
          '',
          '[mcp_servers.cloud.env_http_headers]',
          '"X-Tenant" = "CLOUD_TENANT"',
        ].join('\n'),
      )
      const summary = await service.scan()
      expect(JSON.stringify(summary)).not.toContain('codex-keychain-secret')
      expect(JSON.stringify(summary)).not.toContain('overridden-secret')
      const row = summary.servers[0]!
      expect(row.sources[0]?.keys).toEqual(['X-Api-Key'])

      const entries = service.prepare([{ id: row.id, name: 'cloud', agents: ['codex'] }])
      const keys = await load()
      expect(await installDiscoveredMcp(settings, keys, entries)).toBeNull()
      await settings.flush()

      const id = entries[0]!.server.id
      const reloadedKeys = await load()
      expect(reloadedKeys.values()).toEqual({ [id]: { 'X-Api-Key': 'codex-keychain-secret' } })
      expect(await fileText()).not.toContain('codex-keychain-secret')
      expect(await readFile(join(dir, 'settings.json'), 'utf8')).not.toContain(
        'codex-keychain-secret',
      )
      const saved = settings.get().marketplace.mcp.find((entry) => entry.id === id)!
      expect(saved.spec).toMatchObject({
        type: 'http',
        url: 'https://mcp.example.com/mcp',
        headers: [
          { name: 'Authorization', value: 'Bearer ${CLOUD_TOKEN}' },
          { name: 'X-Api-Key', input: true, secret: true, required: true },
          { name: 'X-Tenant', value: '${CLOUD_TENANT}' },
        ],
      })
      const runtimeKeys = parseMarketKeys(reloadedKeys.values())!
      expect(
        serverHeaders(saved, runtimeKeys, {
          env: { CLOUD_TOKEN: 'live-bearer', CLOUD_TENANT: 'acme' },
          platform: 'darwin',
        }),
      ).toEqual({
        'X-Api-Key': 'codex-keychain-secret',
        'X-Tenant': 'acme',
        Authorization: 'Bearer live-bearer',
      })
    } finally {
      service.stop()
    }
  })

  it('imports a Codex stdio server whose env table contains empty strings alongside non-empty values', async () => {
    const { McpDiscoveryService } = await import('../agent-host/marketplace/mcp-discovery')
    const { SettingsStore } = await import('./settings')
    const { installDiscoveredMcp } = await import('./mcp-install')
    const codexFile = {
      agentId: 'codex' as const,
      path: join(dir, 'config.toml'),
      layout: 'codex' as const,
    }
    const settings = await SettingsStore.load(dir)
    servers = settings.get().marketplace.mcp
    settings.onChange((current) => {
      servers = current.marketplace.mcp
    })
    const service = new McpDiscoveryService({
      files: () => [codexFile],
      library: () => servers,
      changed: () => {},
    })
    try {
      await writeFile(
        codexFile.path,
        [
          '[mcp_servers.node_repl]',
          'command = "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl"',
          'env_vars = ["BROWSER_USE_ACCESS_EXECUTOR_ID"]',
          'startup_timeout_sec = 120.0',
          '',
          '[mcp_servers.node_repl.env]',
          'CODEX_HOME = "/Users/demo/.codex"',
          'NODE_REPL_INSTRUCTIONS_USE_CASE_BROWSER = ""',
          'NODE_REPL_INSTRUCTIONS_USE_CASE_CHROME = ""',
          'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS = "1000"',
        ].join('\n'),
      )
      const summary = await service.scan()
      expect(summary.errors).toEqual([])
      expect(summary.servers).toHaveLength(1)
      const row = summary.servers[0]!
      expect(row.name).toBe('node_repl')
      expect(row.nameConflict).toBe(false)
      expect(row.sources[0]?.keys).toEqual([
        'CODEX_HOME',
        'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS',
      ])

      const entries = service.prepare([{ id: row.id, name: row.name, agents: 'all' }])
      const keys = await load()
      const warnings: string[] = []
      expect(
        await installDiscoveredMcp(settings, keys, entries, {
          warn: (message) => warnings.push(message),
        }),
      ).toBeNull()
      expect(warnings).toEqual([])
      await settings.flush()

      const id = entries[0]!.server.id
      expect((await load()).values()).toEqual({
        [id]: {
          CODEX_HOME: '/Users/demo/.codex',
          NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS: '1000',
        },
      })
      const saved = settings.get().marketplace.mcp.find((entry) => entry.id === id)!
      expect(saved.spec).toEqual({
        type: 'stdio',
        command: '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl',
        args: [],
        env: [
          { name: 'CODEX_HOME', input: true, secret: true, required: true },
          { name: 'NODE_REPL_INSTRUCTIONS_USE_CASE_BROWSER', value: '' },
          { name: 'NODE_REPL_INSTRUCTIONS_USE_CASE_CHROME', value: '' },
          {
            name: 'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS',
            input: true,
            secret: true,
            required: true,
          },
        ],
      })
    } finally {
      service.stop()
    }
  })

  it('keeps empty headers as literals while still detecting differences against non-empty secrets', async () => {
    const { McpDiscoveryService } = await import('../agent-host/marketplace/mcp-discovery')
    const files = ['first', 'second'].map((app) => ({
      app,
      path: join(dir, `empty-diff-${app}.json`),
      layout: 'standard' as const,
    }))
    const service = new McpDiscoveryService({
      files: () => files,
      library: () => [],
      changed: () => {},
    })
    try {
      await writeFile(
        files[0]!.path,
        JSON.stringify({
          mcpServers: {
            remote: {
              url: 'https://mcp.example.com/mcp',
              headers: { 'X-Empty': '', 'X-Token': '' },
            },
          },
        }),
      )
      await writeFile(
        files[1]!.path,
        JSON.stringify({
          mcpServers: {
            remote: {
              url: 'https://mcp.example.com/mcp',
              headers: { 'X-Empty': '', 'X-Token': 'live-secret' },
            },
          },
        }),
      )
      const summary = await service.scan()
      expect(summary.servers).toHaveLength(1)
      expect(summary.servers[0]!.differentKeys).toEqual(['X-Token'])
      expect(summary.servers[0]!.spec).toMatchObject({
        type: 'http',
        headers: [
          { name: 'X-Empty', value: '' },
          { name: 'X-Token', value: '' },
        ],
      })
    } finally {
      service.stop()
    }
  })
})

describe('model provider API keys', () => {
  it('encrypts provider keys on desktop, persists across reloads, and clears cleanly', async () => {
    const keys = await load()
    await keys.setProviderKey('deepseek', 'sk-provider-secret-7f3a')
    expect(keys.contentsForHost().providerKeys).toEqual({ deepseek: 'sk-provider-secret-7f3a' })
    expect(keys.contentsForHost().providerKeysPlainText).toBeUndefined()
    expect(await fileText()).not.toContain('sk-provider-secret-7f3a')

    const reloaded = await load()
    expect(reloaded.contentsForHost().providerKeys).toEqual({
      deepseek: 'sk-provider-secret-7f3a',
    })

    await reloaded.setProviderKey('deepseek', null)
    expect(reloaded.contentsForHost().providerKeys).toBeUndefined()
    expect((await load()).contentsForHost().providerKeys).toBeUndefined()
  })

  it('keeps the addresses a key was entered for, and those a sync brings with one (#9003)', async () => {
    const keys = await load()
    const addresses = (): unknown => keys.contentsForHost().providerKeyAddresses
    await keys.setProviderKey('own', 'sk-own-7f3a', [
      'https://b.example.com',
      'https://a.example.com',
    ])
    await keys.setProviderKey('unknown', 'sk-unknown-7f3a')
    const own = ['https://a.example.com', 'https://b.example.com']
    expect((await load()).contentsForHost().providerKeyAddresses).toEqual({ own, unknown: [] })

    await keys.applySyncSecrets({
      providerKeys: { own: 'sk-own-7f3a', unknown: 'sk-unknown-7f3a', earlier: 'sk-earlier-7f3a' },
    })
    expect(addresses()).toEqual({ own, unknown: [], earlier: [] })

    // The same key confirmed elsewhere adds to its addresses; another key starts over.
    await keys.applySyncSecrets({
      providerKeys: { own: 'sk-own-7f3a', unknown: 'sk-other-7f3a' },
      providerKeyAddresses: {
        own: ['https://c.example.com'],
        unknown: ['https://d.example.com'],
      },
    })
    expect(addresses()).toEqual({
      own: [...own, 'https://c.example.com'],
      unknown: ['https://d.example.com'],
      earlier: [],
    })
    await keys.applySyncSecrets({ providerKeys: { own: 'sk-new-7f3a', unknown: null } })
    expect(addresses()).toEqual({ own: [], earlier: [] })
  })

  it('stores provider keys in an owner-only file when plainTextAllowed (daemon) and refuses when encryption is required', async () => {
    const strict = await load({ cipher: cipher(false), plainTextAllowed: false })
    await expect(strict.setProviderKey('deepseek', 'sk-strict-12345678')).rejects.toMatchObject({
      code: 'unavailable',
    })

    const daemon = await load({ cipher: cipher(false), plainTextAllowed: true })
    await daemon.setProviderKey('deepseek', 'sk-daemon-12345678')
    expect(daemon.contentsForHost().providerKeys).toEqual({ deepseek: 'sk-daemon-12345678' })
    expect(daemon.contentsForHost().providerKeysPlainText).toBe(true)
    const reloaded = await load({ cipher: cipher(false), plainTextAllowed: true })
    expect(reloaded.contentsForHost().providerKeys).toEqual({ deepseek: 'sk-daemon-12345678' })
    expect(reloaded.contentsForHost().providerKeysPlainText).toBe(true)
  })
})
