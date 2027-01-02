import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isSharedAgyConfigLinked } from '@shared/antigravity-config-link'
import { AgentFolders } from './agent-folders'
import { SettingsStore } from './settings'

let baseDir: string
let dataDir: string
let homeDir: string
let agentsRoot: string

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), 'kettu-agent-folders-'))
  dataDir = join(baseDir, 'data')
  homeDir = join(baseDir, 'home')
  agentsRoot = join(homeDir, '.kettu', 'agents')
  await mkdir(dataDir, { recursive: true })
  await mkdir(homeDir, { recursive: true })
})

afterEach(async () => {
  await rm(baseDir, { recursive: true, force: true })
})

describe('AgentFolders.remove', () => {
  it('keeps the agent registered and retryable when trashing its folder fails', async () => {
    const store = await SettingsStore.load(dataDir)
    const trash = vi.fn<(folder: string) => Promise<void>>()
    const folders = new AgentFolders(store, agentsRoot, trash, () => {}, homeDir)

    const id = await folders.add('claude-code', 'Work', null)
    await store.flush()
    const added = store.get().addedAgents.find((agent) => agent.id === id)
    expect(added).toBeDefined()
    const marker = join(added!.configDir, 'marker.txt')
    await writeFile(marker, 'keep')

    const onChange = vi.fn()
    store.onChange(onChange)

    trash.mockRejectedValueOnce(new Error('Folder is locked'))
    await expect(folders.remove(id, true)).rejects.toThrow('Folder is locked')

    // Registration, listeners, persisted settings, and managed folder must all remain intact.
    expect(store.get().addedAgents).toEqual([added])
    expect(onChange).not.toHaveBeenCalled()
    await store.flush()
    const reloaded = await SettingsStore.load(dataDir)
    expect(reloaded.get().addedAgents).toEqual([added])
    expect(await readFile(marker, 'utf8')).toBe('keep')

    // Retrying once the trash operation can succeed completes the removal.
    trash.mockImplementationOnce(async (folder) => {
      // Settings must still hold the agent while trashing is in progress.
      expect(store.get().addedAgents.some((agent) => agent.id === id)).toBe(true)
      await rm(folder, { recursive: true, force: true })
    })
    await folders.remove(id, true)

    expect(trash).toHaveBeenCalledTimes(2)
    expect(trash).toHaveBeenLastCalledWith(added!.configDir)
    expect(store.get().addedAgents).toEqual([])
    expect(onChange).toHaveBeenCalledTimes(1)
    await expect(lstat(added!.configDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('allows falling back to unregister without trashing after a failed trash attempt', async () => {
    const store = await SettingsStore.load(dataDir)
    const trash = vi.fn<(folder: string) => Promise<void>>()
    const folders = new AgentFolders(store, agentsRoot, trash, () => {}, homeDir)

    const id = await folders.add('codex', 'Alt', null)
    const configDir = store.get().addedAgents[0]!.configDir

    trash.mockRejectedValueOnce(new Error('Trash unavailable'))
    await expect(folders.remove(id, true)).rejects.toThrow('Trash unavailable')
    expect(store.get().addedAgents.some((agent) => agent.id === id)).toBe(true)

    await folders.remove(id, false)
    expect(store.get().addedAgents).toEqual([])
    expect(trash).toHaveBeenCalledTimes(1)
    expect((await lstat(configDir)).isDirectory()).toBe(true)
  })

  it('restores shared Antigravity config link when trashing fails and detaches again on retry', async () => {
    const store = await SettingsStore.load(dataDir)
    const trash = vi.fn<(folder: string) => Promise<void>>()
    const folders = new AgentFolders(store, agentsRoot, trash, () => {}, homeDir)

    const sharedSource = join(homeDir, '.gemini', 'config')
    await mkdir(sharedSource, { recursive: true })
    const sharedFile = join(sharedSource, 'prefs.json')
    await writeFile(sharedFile, '{"ok":true}')

    const id = await folders.add('antigravity', 'Work', null, { sharedConfig: true })
    const added = store.get().addedAgents.find((agent) => agent.id === id)!
    expect(await isSharedAgyConfigLinked(added.configDir, { homeDir })).toBe(true)

    trash.mockImplementationOnce(async (folder) => {
      // Symlink must be detached before trash runs so ~/.gemini/config is never touched.
      expect(await isSharedAgyConfigLinked(folder, { homeDir })).toBe(false)
      throw new Error('Permission denied')
    })

    await expect(folders.remove(id, true)).rejects.toThrow('Permission denied')

    expect(store.get().addedAgents).toEqual([added])
    expect(await isSharedAgyConfigLinked(added.configDir, { homeDir })).toBe(true)
    expect(await readFile(sharedFile, 'utf8')).toBe('{"ok":true}')

    trash.mockImplementationOnce(async (folder) => {
      expect(await isSharedAgyConfigLinked(folder, { homeDir })).toBe(false)
      await rm(folder, { recursive: true, force: true })
    })

    await folders.remove(id, true)
    expect(store.get().addedAgents).toEqual([])
    expect(await readFile(sharedFile, 'utf8')).toBe('{"ok":true}')
  })

  it('unregisters cleanly when a Kettu-created folder was already deleted on disk', async () => {
    const store = await SettingsStore.load(dataDir)
    const trash = vi.fn<(folder: string) => Promise<void>>()
    const folders = new AgentFolders(store, agentsRoot, trash, () => {}, homeDir)

    const id = await folders.add('claude-code', 'Gone', null)
    const configDir = store.get().addedAgents[0]!.configDir
    await rm(configDir, { recursive: true, force: true })

    await folders.remove(id, true)
    expect(trash).not.toHaveBeenCalled()
    expect(store.get().addedAgents).toEqual([])
  })

  it('never trashes user-picked folders or folders outside the managed root', async () => {
    const store = await SettingsStore.load(dataDir)
    const trash = vi.fn<(folder: string) => Promise<void>>()
    const folders = new AgentFolders(store, agentsRoot, trash, () => {}, homeDir)

    const pickedDir = join(baseDir, 'external-agent')
    await mkdir(pickedDir, { recursive: true })
    folders.remember(pickedDir)
    const pickedId = await folders.add('claude-code', 'Picked', pickedDir)

    await folders.remove(pickedId, true)
    expect(trash).not.toHaveBeenCalled()
    expect(store.get().addedAgents).toEqual([])
    expect((await lstat(pickedDir)).isDirectory()).toBe(true)

    // Even if a stored created agent points outside root, never pass it to trash.
    const outsideDir = join(baseDir, 'outside-managed')
    await mkdir(outsideDir, { recursive: true })
    store.addAgent({
      id: 'codex~outside',
      name: 'Outside',
      configDir: outsideDir,
      created: true,
    })
    await folders.remove('codex~outside', true)
    expect(trash).not.toHaveBeenCalled()
    expect(store.get().addedAgents).toEqual([])
    expect((await lstat(outsideDir)).isDirectory()).toBe(true)
  })

  it('finishes cleanly if the agent was already unregistered while trashing was in flight', async () => {
    const store = await SettingsStore.load(dataDir)
    const trash = vi.fn<(folder: string) => Promise<void>>()
    const folders = new AgentFolders(store, agentsRoot, trash, () => {}, homeDir)

    const id = await folders.add('claude-code', 'Racing', null)
    trash.mockImplementationOnce(async (folder) => {
      store.removeAgent(id)
      await rm(folder, { recursive: true, force: true })
    })

    await expect(folders.remove(id, true)).resolves.toBeUndefined()
    expect(store.get().addedAgents).toEqual([])
  })

  it('unregisters a default harness agent without calling trash', async () => {
    const store = await SettingsStore.load(dataDir)
    store.update({ agents: { 'claude-code': { enabled: true } } })
    const trash = vi.fn<(folder: string) => Promise<void>>()
    const folders = new AgentFolders(store, agentsRoot, trash, () => {}, homeDir)

    await folders.remove('claude-code', true)
    expect(trash).not.toHaveBeenCalled()
    expect(store.get().agents['claude-code']?.enabled).toBe(false)
  })

  it('stops active processes/refreshes before trashing and retries handle release on Windows (#12892)', async () => {
    const store = await SettingsStore.load(dataDir)
    const events: string[] = []
    const logs: string[] = []
    let attempts = 0
    const trash = vi.fn<(folder: string) => Promise<void>>(async (folder) => {
      attempts++
      events.push(`trash:${attempts}`)
      if (attempts < 3) {
        const busy = Object.assign(new Error('Failed to perform delete operation'), {
          code: 'EBUSY',
          errno: -4082,
          syscall: 'unlink',
        })
        throw busy
      }
      await rm(folder, { recursive: true, force: true })
    })
    const beforeRemove = vi.fn(async (agentId: string) => {
      events.push(`beforeRemove:${agentId}`)
    })
    const onRemoveFailed = vi.fn(async (agentId: string) => {
      events.push(`onRemoveFailed:${agentId}`)
    })
    const folders = new AgentFolders(store, agentsRoot, trash, (msg) => logs.push(msg), homeDir, {
      beforeRemove,
      onRemoveFailed,
      platform: 'win32',
      trashRetryDelaysMs: [0, 0, 0],
    })

    const id = await folders.add('codebuddy', 'Agent', null)
    await folders.remove(id, true)

    expect(events).toEqual([`beforeRemove:${id}`, 'trash:1', 'trash:2', 'trash:3'])
    expect(onRemoveFailed).not.toHaveBeenCalled()
    expect(store.get().addedAgents).toEqual([])
    expect(
      logs.some((line) => line.includes('Retrying folder removal') && line.includes('EBUSY')),
    ).toBe(true)
  })

  it('releases the removal hold and logs/surfaces underlying deletion error details on failure (#12892)', async () => {
    const store = await SettingsStore.load(dataDir)
    const logs: string[] = []
    const locked = Object.assign(new Error('Failed to perform delete operation'), {
      code: 'EPERM',
      syscall: 'rmdir',
    })
    const trash = vi.fn<(folder: string) => Promise<void>>().mockRejectedValue(locked)
    const beforeRemove = vi.fn(async () => {})
    const onRemoveFailed = vi.fn(async () => {})
    const folders = new AgentFolders(store, agentsRoot, trash, (msg) => logs.push(msg), homeDir, {
      beforeRemove,
      onRemoveFailed,
      platform: 'win32',
      trashRetryDelaysMs: [0, 0],
    })

    const id = await folders.add('codebuddy', 'Locked', null)
    const folder = store.get().addedAgents[0]!.configDir

    await expect(folders.remove(id, true)).rejects.toThrow(
      /Could not delete folder.*Failed to perform delete operation.*code=EPERM.*syscall=rmdir/,
    )
    expect(trash).toHaveBeenCalledTimes(3)
    expect(beforeRemove).toHaveBeenCalledWith(id)
    expect(onRemoveFailed).toHaveBeenCalledWith(id)
    expect(store.get().addedAgents.some((agent) => agent.id === id)).toBe(true)
    expect(
      logs.some(
        (line) =>
          line.includes(id) &&
          line.includes(folder) &&
          line.includes('Failed to perform delete operation') &&
          line.includes('code=EPERM'),
      ),
    ).toBe(true)
  })

  it('permanently deletes the managed folder via fs.rm fallback after shell.trashItem fails (#13480)', async () => {
    const store = await SettingsStore.load(dataDir)
    const trash = vi.fn<(folder: string) => Promise<void>>()
    const beforeRemove = vi.fn(async () => {})
    const onRemoveFailed = vi.fn(async () => {})
    const folders = new AgentFolders(store, agentsRoot, trash, () => {}, homeDir, {
      beforeRemove,
      onRemoveFailed,
      platform: 'win32',
      trashRetryDelaysMs: [0, 0],
    })

    const id = await folders.add('codebuddy', 'Agent', null)
    const configDir = store.get().addedAgents[0]!.configDir
    await writeFile(join(configDir, 'state.json'), '{"ok":true}')

    trash.mockRejectedValue(new Error('Failed to perform delete operation'))
    await expect(folders.remove(id, true)).rejects.toThrow('Failed to perform delete operation')
    expect(store.get().addedAgents.some((agent) => agent.id === id)).toBe(true)
    expect(onRemoveFailed).toHaveBeenCalledTimes(1)

    // Explicit permanent-delete fallback bypasses shell.trashItem and removes the folder with fs.rm.
    await folders.remove(id, true, { permanent: true })
    expect(store.get().addedAgents).toEqual([])
    await expect(lstat(configDir)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(trash).toHaveBeenCalledTimes(3)
    expect(beforeRemove).toHaveBeenCalledTimes(2)
  })

  it('detaches shared Antigravity config before permanent delete and never permanently deletes picked folders (#13480)', async () => {
    const store = await SettingsStore.load(dataDir)
    const trash = vi.fn<(folder: string) => Promise<void>>()
    const folders = new AgentFolders(store, agentsRoot, trash, () => {}, homeDir)

    const sharedSource = join(homeDir, '.gemini', 'config')
    await mkdir(sharedSource, { recursive: true })
    const sharedFile = join(sharedSource, 'prefs.json')
    await writeFile(sharedFile, '{"keep":true}')

    const agyId = await folders.add('antigravity', 'Shared', null, { sharedConfig: true })
    const agyDir = store.get().addedAgents.find((agent) => agent.id === agyId)!.configDir
    expect(await isSharedAgyConfigLinked(agyDir, { homeDir })).toBe(true)

    await folders.remove(agyId, true, { permanent: true })
    expect(store.get().addedAgents).toEqual([])
    await expect(lstat(agyDir)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(sharedFile, 'utf8')).toBe('{"keep":true}')

    const pickedDir = join(baseDir, 'user-picked')
    await mkdir(pickedDir, { recursive: true })
    folders.remember(pickedDir)
    const pickedId = await folders.add('codebuddy', 'Picked', pickedDir)

    await folders.remove(pickedId, true, { permanent: true })
    expect(store.get().addedAgents).toEqual([])
    expect((await lstat(pickedDir)).isDirectory()).toBe(true)

    await expect(folders.remove('claude-code', true, { permanent: 'yes' })).rejects.toThrow(
      '"permanent" must be a boolean',
    )
  })
})

describe('AgentFolders.add', () => {
  it('adds an isolated Grok agent folder and rejects picking the default ~/.grok folder', async () => {
    const store = await SettingsStore.load(dataDir)
    const trash = vi.fn<(folder: string) => Promise<void>>()
    const folders = new AgentFolders(store, agentsRoot, trash, () => {}, homeDir)

    const id = await folders.add('grok', 'Work', null)
    expect(id).toBe('grok~work')
    const added = store.get().addedAgents.find((agent) => agent.id === id)
    expect(added?.configDir).toBe(join(agentsRoot, 'grok~work'))
    expect((await lstat(added!.configDir)).isDirectory()).toBe(true)

    const defaultGrokDir = join(homeDir, '.grok')
    await mkdir(defaultGrokDir, { recursive: true })
    folders.remember(defaultGrokDir)
    await expect(folders.add('grok', 'Default', defaultGrokDir)).rejects.toThrow(/Grok/)
  })
})
