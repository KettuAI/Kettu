import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { hostSettings } from '../../main/settings-schema'
import type { SpawnedAgent } from '../agent-process'
import { AgentManager } from '../agents'
import { OPENCODE } from '../agents/opencode'
import type { Detection } from '../catalog'
import { Diagnostics } from '../diagnostics'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'
import { openCodeUpdateTarget, waitForOpenCodeRelease } from './opencode'
import { Harness, Slot } from './slot'

const open = vi.hoisted(() => vi.fn())
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  open,
}))

describe('OpenCode executable release on Windows', () => {
  const command = 'C:\\tools\\opencode.exe'

  function detected(file: string): Detection {
    return {
      state: 'available',
      adapter: null,
      spec: {
        command: file,
        args: [],
        env: {},
        shell: file.endsWith('.cmd'),
        display: { command: file, args: [], env: {} },
      },
    }
  }

  function updateSlot(file = command, state: 'running' | 'failed' = 'running') {
    const h = new Harness(OPENCODE)
    h.task = { kind: 'update', state, command: 'upgrade', method: null, error: null }
    h.detection = detected(file)
    return new Slot('opencode', h, null)
  }

  function release(slot = updateSlot(), platform: Platform = 'win32') {
    return waitForOpenCodeRelease([slot], platform, openCodeUpdateTarget(slot.h))
  }

  function fakeTimeouts() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
  }

  beforeEach(() => {
    open.mockReset()
  })

  it('retries a busy executable and closes the probe before proceeding', async () => {
    const close = vi.fn()
    open.mockRejectedValueOnce({ code: 'EBUSY' }).mockResolvedValue({ close })
    await release()
    expect(open).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenCalledWith(command, 'r+')
    expect(close).toHaveBeenCalledOnce()
  })

  it('rejects an update when the executable stays locked', async () => {
    fakeTimeouts()
    open.mockRejectedValue({ code: 'EBUSY' })
    const rejected = expect(release()).rejects.toMatchObject({ code: 'busy' })
    await vi.runAllTimersAsync()
    await rejected
    expect(open.mock.calls.length).toBeGreaterThan(1)
  })

  it('bounds the wait for a cancelled provider that never responds', async () => {
    fakeTimeouts()
    const slot = updateSlot()
    slot.providersRun = new Promise(() => {})
    open.mockResolvedValue({ close: vi.fn() })
    const released = release(slot)
    await vi.advanceTimersByTimeAsync(0)
    expect(open).not.toHaveBeenCalled()
    await vi.runAllTimersAsync()
    await released
    expect(open).toHaveBeenCalledOnce()
  })

  async function shimManager() {
    const root = await tempFolder('kettu-opencode-shim-')
    const shim = path.join(root, 'opencode.cmd')
    const target = 'node_modules\\@opencode\\cli\\bin\\opencode.exe'
    await writeFile(shim, `"%~dp0\\${target}" %*\r\n`)
    const runProgram = vi.fn(async () => {
      throw new Error('The installer must not start while OpenCode is locked')
    })
    const nodeRuntime = { command: process.execPath, env: {} }
    const settings = hostSettings(DEFAULT_SETTINGS, 'en')
    settings.agents.opencode = { enabled: true }
    const agents = new AgentManager({
      catalog: [OPENCODE],
      platform: 'win32',
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform: 'win32',
        nodeRuntime,
        baseEnv: { PATH: '', USERPROFILE: root },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
      }),
      diagnostics: new Diagnostics(),
      launcher: { launch: vi.fn() },
      settings: () => settings,
      homeDir: root,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      detect: async () => detected(shim),
      probeCli: async () => ({ version: '2.6.7' }),
      runProgram,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    onTestFinished(() => agents.stopAll())
    agents['cliUpdatePlan'] = async () => ({
      command: 'upgrade',
      run: { program: 'upgrade', args: [] },
    })
    return { agents, runProgram, binary: path.win32.join(root, target) }
  }

  it('waits for the planned version probe even if detection changes', async () => {
    const { agents, runProgram } = await shimManager()
    const version = Promise.withResolvers<{ version: string }>()
    agents['deps'].detect = async () => detected(command)
    agents['deps'].probeCli = () => version.promise
    await agents.detectAll()
    const plan = agents['cliUpdatePlan'].bind(agents)
    agents['cliUpdatePlan'] = async (h) => {
      h.binaryVersionAsked = null
      return plan(h)
    }
    fakeTimeouts()
    open.mockRejectedValue({ code: 'EBUSY' })
    const rejected = expect(agents.updateCli('opencode')).rejects.toMatchObject({ code: 'busy' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect.soft(open).not.toHaveBeenCalled()
    version.resolve({ version: '2.6.7' })
    await vi.runAllTimersAsync()
    await rejected
    expect(open).toHaveBeenCalledWith(command, 'r+')
    expect(runProgram).not.toHaveBeenCalled()
  })

  it('blocks the installer when the native executable behind opencode.cmd stays busy', async () => {
    const { agents, runProgram, binary } = await shimManager()
    await agents.detectAll()
    fakeTimeouts()
    const attempted = Promise.withResolvers<void>()
    open.mockImplementation(async () => {
      attempted.resolve()
      throw Object.assign(new Error('locked'), { code: 'EBUSY' })
    })
    const rejected = expect(agents.updateCli('opencode')).rejects.toMatchObject({
      code: 'busy',
      data: { agentId: 'opencode' },
    })
    await Promise.race([attempted.promise, rejected])
    await vi.runAllTimersAsync()
    await rejected
    expect(runProgram).not.toHaveBeenCalled()
    expect(open).toHaveBeenCalledWith(binary, 'r+')
  })

  it('blocks the installer when the NVM proxy is free but its npm target is locked', async () => {
    const { agents, runProgram } = await shimManager()
    const root = 'C:\\tools\\nvm'
    const proxy = path.win32.join(root, '.nodejs', 'opencode.exe')
    const prefix = 'D:\\versions\\v24.22.2'
    const shim = path.win32.join(prefix, 'opencode.cmd')
    const target = 'node_modules\\@opencode\\cli\\bin\\opencode.exe'
    const binary = path.win32.join(prefix, target)
    agents['deps'].detect = async () => detected(proxy)
    agents['deps'].windowsNvmProxy = {
      fs: {
        isDir: async (dir) => dir === prefix,
        isFile: async (file) => file === path.win32.join(root, 'proxy.exe') || file === shim,
        realpath: async (file) => file.replace('.nodejs', '.shim'),
        readDir: async () => [],
        readText: async (file) => (file === shim ? '"%~dp0\\' + target + '" %*' : null),
      },
      readRegistry: async () => ({ installRoot: 'D:\\versions', activeVersion: '24.22.2' }),
    }
    open.mockImplementation(async (file) => {
      if (file === binary) throw Object.assign(new Error('locked'), { code: 'EBUSY' })
      return { close: vi.fn() }
    })
    await agents.detectAll()
    const { h } = agents['slot']('opencode')
    expect(h.cliGlobal).toMatchObject({ manager: 'npm', dir: prefix })
    // The install plan still names this prefix if NVM changes before the update.
    agents['deps'].windowsNvmProxy.readRegistry = async () => null
    fakeTimeouts()
    const rejected = expect(agents.updateCli('opencode')).rejects.toMatchObject({ code: 'busy' })
    await vi.runAllTimersAsync()
    await rejected
    expect(open).toHaveBeenCalledWith(binary, 'r+')
    expect(open).not.toHaveBeenCalledWith(proxy, 'r+')
    expect(runProgram).not.toHaveBeenCalled()

    agents['deps'].detect = async () => detected(command)
    await agents['detect'](h)
    expect(h.cliInstallTarget).toBeNull()
  })

  it.each(['EACCES', 'EPERM'])('leaves %s to the installer without retrying', async (code) => {
    open.mockRejectedValue({ code })
    await release()
    expect(open).toHaveBeenCalledOnce()
  })

  it('skips the probe after a failed update', async () => {
    await release(updateSlot(command, 'failed'))
    expect(open).not.toHaveBeenCalled()
  })

  it.each(['npm', 'standalone'])(
    'checks the planned %s target if detection changes while the update waits',
    async (method) => {
      const { agents, binary, runProgram } = await shimManager()
      await agents.detectAll()
      const slot = agents['slot']('opencode')
      const target = method === 'npm' ? binary : command
      slot.h.cliInstallTarget = method === 'npm' ? binary : null
      slot.h.detection = detected(command)
      const pending = Promise.withResolvers<void>()
      slot.providersRun = pending.promise
      open.mockImplementation(async (file) => {
        if (file === target) throw Object.assign(new Error('locked'), { code: 'EBUSY' })
        return { close: vi.fn() }
      })
      fakeTimeouts()
      const update = agents.updateCli(slot.id).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(0)
      expect(slot.h.task?.state).toBe('running')
      expect(open).not.toHaveBeenCalled()
      const replacement = 'C:\\other\\opencode.exe'
      slot.h.detection = detected(replacement)
      slot.h.cliInstallTarget = method === 'npm' ? replacement : null
      pending.resolve()
      await vi.runAllTimersAsync()
      expect(await update).toMatchObject({ code: 'busy' })
      expect(open).toHaveBeenCalledWith(target, 'r+')
      expect(open).not.toHaveBeenCalledWith(replacement, 'r+')
      expect(runProgram).not.toHaveBeenCalled()
    },
  )

  it.each(['provider', 'version', 'lock'])('cancels during the %s wait', async (phase) => {
    const { agents, runProgram } = await shimManager()
    await agents.detectAll()
    const slot = agents['slot']('opencode')
    slot.h.cliInstallTarget = command
    if (phase === 'provider') slot.providersRun = new Promise(() => {})
    if (phase === 'version') slot.h.binaryVersionAsked = new Promise(() => {})
    open.mockRejectedValue({ code: 'EBUSY' })
    fakeTimeouts()
    const finished = vi.fn()
    const update = agents.updateCli(slot.id).then(finished)
    await vi.advanceTimersByTimeAsync(0)
    expect(slot.h.task?.state).toBe('running')
    const cancelled = agents.cancelTask(slot.id)
    await vi.advanceTimersByTimeAsync(0)
    expect.soft(finished).toHaveBeenCalledOnce()
    await vi.runAllTimersAsync()
    await Promise.all([update, cancelled])
    slot.providersRun = null
    expect(open).toHaveBeenCalledTimes(phase === 'lock' ? 1 : 0)
    expect(runProgram).not.toHaveBeenCalled()
    expect(slot.h.task).toBeNull()
  })

  it('waits for an earlier process stop before updating', async () => {
    const { agents } = await shimManager()
    const slot = agents['slot']('opencode')
    const stopping = Promise.withResolvers<void>()
    slot.stopping = stopping.promise
    const finished = vi.fn()
    const update = agents['stopRunningForWindowsCliUpdate'](slot.h).then(finished)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect.soft(finished).not.toHaveBeenCalled()
    stopping.resolve()
    await update
    expect(finished).toHaveBeenCalledOnce()
  })

  it('avoids detecting the CLI while an update is running', async () => {
    const { agents } = await shimManager()
    await agents.detectAll()
    const { h } = agents['slot']('opencode')
    h.task = updateSlot().h.task
    h.detection = null
    agents['detect'] = vi.fn(async () => {})
    await expect(agents.ensureReady('opencode')).rejects.toMatchObject({ code: 'busy' })
    expect(agents['detect']).not.toHaveBeenCalled()
  })

  it('skips the probe when a process is known to be running after stop', async () => {
    const { agents, runProgram } = await shimManager()
    agents['givenUpRuns'] = () => true
    await expect(agents.updateCli('opencode')).rejects.toMatchObject({ code: 'busy' })
    expect(runProgram).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })

  it.each([
    ['linux', command],
    ['win32', 'C:\\tools\\opencode.mjs'],
    ['win32', 'C:\\tools\\Node.EXE'],
  ] as const)('does not probe %s command %s', async (platform, file) => {
    await release(updateSlot(file), platform)
    expect(open).not.toHaveBeenCalled()
  })

  async function removingAccount() {
    const { agents, binary } = await shimManager()
    await agents.detectAll()
    const slot = agents['slot']('opencode')
    const servers = agents['accountServers']
    const child = {} as SpawnedAgent
    servers.set(child, slot)
    agents['stopChild'] = async (_slot, stopped) => {
      servers.delete(stopped)
    }
    return { agents, binary, slot, servers, child }
  }

  it('waits for a removed account to release the last executable handle', async () => {
    const { agents, binary, slot, servers } = await removingAccount()
    const close = vi.fn()
    open.mockRejectedValueOnce({ code: 'EBUSY' }).mockResolvedValue({ close })
    await agents.prepareRemove(slot.id)
    expect(servers.size).toBe(0)
    expect(open).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenCalledWith(binary, 'r+')
    expect(close).toHaveBeenCalledOnce()
  })

  it('stops the removed account without probing the executable used by a sibling', async () => {
    const { agents, slot, servers, child } = await removingAccount()
    const sibling = new Slot('opencode~other', slot.h, null)
    agents['slots'].set(sibling.id, sibling)
    const other = {} as SpawnedAgent
    servers.set(other, sibling)
    await agents.prepareRemove(slot.id)
    expect(servers.has(child)).toBe(false)
    expect(servers.get(other)).toBe(sibling)
    expect(open).not.toHaveBeenCalled()
  })

  it('stops retrying the lock when another account starts a provider action', async () => {
    const { agents, slot } = await removingAccount()
    const sibling = new Slot('opencode~other', slot.h, null)
    agents['slots'].set(sibling.id, sibling)
    open.mockImplementation(async () => {
      sibling.providerActionRun = Promise.resolve()
      throw Object.assign(new Error('locked'), { code: 'EBUSY' })
    })
    await agents.prepareRemove(slot.id)
    expect(open).toHaveBeenCalledOnce()
  })

  it('allows removal when an external process keeps the executable locked', async () => {
    const { agents, slot } = await removingAccount()
    slot.h.cliInstallTarget = command
    open.mockRejectedValue({ code: 'EBUSY' })
    fakeTimeouts()
    const removing = agents.prepareRemove(slot.id)
    await vi.runAllTimersAsync()
    await removing
    expect(open.mock.calls.length).toBeGreaterThan(1)
  })

  it('ends a pending removal lock wait immediately on quit', async () => {
    const { agents, slot } = await removingAccount()
    slot.h.cliInstallTarget = command
    open.mockRejectedValue({ code: 'EBUSY' })
    fakeTimeouts()
    const finished = vi.fn()
    const removing = agents.prepareRemove(slot.id).then(finished)
    await vi.advanceTimersByTimeAsync(0)
    expect(open).toHaveBeenCalledOnce()
    expect(finished).not.toHaveBeenCalled()
    await agents.stopAll()
    await vi.advanceTimersByTimeAsync(0)
    expect.soft(finished).toHaveBeenCalledOnce()
    await vi.runAllTimersAsync()
    await removing
    expect(open).toHaveBeenCalledOnce()
  })

  it('does not probe when the removed account was idle', async () => {
    const { agents } = await shimManager()
    await agents.detectAll()
    await agents.prepareRemove('opencode')
    expect(open).not.toHaveBeenCalled()
  })

  it('blocks new starts before notifying account cancellation listeners', async () => {
    const { agents } = await shimManager()
    const slot = agents['slot']('opencode')
    const controller = new AbortController()
    slot.openCodeAccountAbort = controller
    const disabled = vi.fn()
    controller.signal.addEventListener('abort', () => disabled(agents.isDisabled(slot.id)))
    await agents.prepareRemove(slot.id)
    expect(disabled).toHaveBeenCalledWith(true)
  })
})
