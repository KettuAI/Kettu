// Unit tests for AgentFolders Antigravity isolation: sharedConfig persistence, switching,
// and unlinking shared `~/.gemini/config` before trashing a Kettu-created folder.

import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentAgyConfigDir, defaultAgyConfigDir } from '@shared/antigravity-config-link'
import { AgentFolders } from './agent-folders'
import { SettingsStore } from './settings'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('AgentFolders Antigravity sharedConfig lifecycle', () => {
  it('defaults to isolated config, supports toggling sharedConfig, and unlinks before trashing', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-agent-folders-'))
    tempDirs.push(root)

    const fakeHome = path.join(root, 'home')
    const userData = path.join(root, 'userData')
    const agentsRoot = path.join(root, 'agents')
    await mkdir(userData, { recursive: true })
    const defaultCfg = defaultAgyConfigDir(fakeHome)
    await mkdir(defaultCfg, { recursive: true })
    const sentinel = path.join(defaultCfg, 'AGENTS.md')
    await writeFile(sentinel, '# Shared global rules\n')

    const store = await SettingsStore.load(userData)

    const trashed: string[] = []
    const trash = vi.fn(async (folder: string) => {
      // Assert the symlink is already unlinked before trash runs.
      const cfg = agentAgyConfigDir(folder)
      const st = await lstat(cfg).catch(() => null)
      expect(st?.isSymbolicLink() ?? false).toBe(false)
      trashed.push(folder)
      await rm(folder, { recursive: true, force: true })
    })

    const folders = new AgentFolders(store, agentsRoot, trash, () => {}, fakeHome)
    const id = await folders.add('antigravity', 'Work', null)
    const added = store.get().addedAgents.find((a) => a.id === id)
    expect(added).toBeDefined()
    expect(added?.sharedConfig).toBeUndefined()

    await folders.setSharedConfig(id, true)
    expect(store.get().addedAgents.find((a) => a.id === id)?.sharedConfig).toBe(true)
    expect((await lstat(agentAgyConfigDir(added!.configDir))).isSymbolicLink()).toBe(true)

    // Persist and reload settings to confirm `sharedConfig` survives round-trip.
    await store.flush()
    const reloaded = await SettingsStore.load(userData)
    expect(reloaded.get().addedAgents.find((a) => a.id === id)?.sharedConfig).toBe(true)

    // Remove with trash=true: must unlink symlink BEFORE trashing and leave source config intact.
    await folders.remove(id, true)
    expect(trashed).toEqual([added!.configDir])
    expect(await readFile(sentinel, 'utf8')).toBe('# Shared global rules\n')
  })

  it('renames a default agent through AgentFolders and persists the custom name', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-agent-folders-'))
    tempDirs.push(root)

    const userData = path.join(root, 'userData')
    const agentsRoot = path.join(root, 'agents')
    await mkdir(userData, { recursive: true })
    const store = await SettingsStore.load(userData)
    store.update({ agents: { 'claude-code': { enabled: true } } })

    const folders = new AgentFolders(
      store,
      agentsRoot,
      async () => {},
      () => {},
      root,
    )
    folders.rename('claude-code', 'Claude 个人')
    expect(store.get().agents['claude-code']?.name).toBe('Claude 个人')

    await store.flush()
    const reloaded = await SettingsStore.load(userData)
    expect(reloaded.get().agents['claude-code']?.name).toBe('Claude 个人')
  })
})
