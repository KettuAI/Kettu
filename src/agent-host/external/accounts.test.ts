import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import { ExternalAccounts, newExternalAgentId, type ExternalAccountsDeps } from './accounts'

const INFO = { id: 'acc-1', name: 'Ada', email: 'ada@example.com' }

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kettu-external-'))
})

afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))

function start() {
  const secrets = new Map<string, Record<string, string>>()
  const listed: AgentId[] = []
  const accounts = new ExternalAccounts({
    root,
    platform: 'darwin',
    arch: 'arm64',
    agents: {
      addExternalAgent: (agentId: AgentId) => void listed.push(agentId),
      removePluginAgent: async () => {},
      ensureReady: async () => {},
      sessionsChanged: () => {},
      stop: async () => {},
    },
    bots: { receives: () => false },
    secrets: {
      loaded: () => true,
      get: (id: string) => secrets.get(id) ?? null,
      set: async (id: string, values: Record<string, string> | null) =>
        void (values ? secrets.set(id, values) : secrets.delete(id)),
    },
    log: () => {},
  } as unknown as ExternalAccountsDeps)
  return { accounts, secrets, listed }
}

async function written(folder: string): Promise<string> {
  const names = await readdir(folder, { recursive: true })
  const texts = names.map(async (name) => {
    const file = path.join(folder, name)
    return (await stat(file)).isFile() ? readFile(file, 'utf8') : ''
  })
  return (await Promise.all(texts)).join('\n')
}

describe('ExternalAccounts', () => {
  it('keeps a key in the key store and never in its files', async () => {
    const { accounts, secrets } = start()
    const agentId = newExternalAgentId('cue')
    const { secret } = await accounts.keep(agentId, INFO, { apiKey: 'key-1' })
    expect(secrets.get(secret!)).toEqual({ apiKey: 'key-1' })
    const text = await written(root)
    expect(text).toContain('acc-1')
    expect(text).not.toContain('key-1')
    await accounts.remove(agentId)
    expect(secrets.size).toBe(0)
    expect(await written(root)).not.toContain('acc-1')
  })

  it('lists the accounts again after a restart, and none it cannot place', async () => {
    const agentId = newExternalAgentId('muse')
    await start().accounts.keep(agentId, INFO, {})
    const file = path.join(root, 'accounts.json')
    const saved = JSON.parse(await readFile(file, 'utf8')) as { accounts: object[] }
    saved.accounts.push(
      { agentId: 'claude-code', accountId: 'x' },
      { agentId: 'external~other-1', accountId: 'x' },
      { agentId: 'external~cue-0123456789ab' },
    )
    await writeFile(file, JSON.stringify(saved))
    const { accounts, listed } = start()
    await accounts.load()
    expect(listed).toEqual([agentId])
    expect(accounts.find('muse', 'acc-1')?.agentId).toBe(agentId)
    expect(accounts.find('cue', 'acc-1')).toBeNull()
  })

  it('gives every account a folder of its own inside its root', () => {
    const { accounts } = start()
    const folders = [1, 2].map(() => accounts.folder(newExternalAgentId('muse')))
    expect(new Set(folders).size).toBe(2)
    for (const folder of folders) expect(path.dirname(folder)).toBe(root)
  })
})
