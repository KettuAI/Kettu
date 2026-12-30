import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { hostSettings } from '../../main/settings-schema'
import { AgentManager } from '../agents'
import { OPENCODE } from '../agents/opencode'
import type { Detection } from '../catalog'
import { Diagnostics } from '../diagnostics'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'
import { stopOpenCodeAccounts } from './opencode'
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

  function release(state: 'running' | 'failed' = 'running', givenUp = false) {
    const h = new Harness(OPENCODE)
    h.task = { kind: 'update', state, command: 'upgrade', method: null, error: null }
    h.detection = detected(command)
    const slot = new Slot('opencode', h, null)
    return stopOpenCodeAccounts([slot], new Map(), 'win32', vi.fn(), () => givenUp)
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
    open.mockRejectedValue({ code: 'EBUSY' })
    await expect(release()).rejects.toMatchObject({ code: 'busy' })
    expect(open.mock.calls.length).toBeGreaterThan(1)
  })

  it('blocks the installer when the native executable behind opencode.cmd stays busy', async () => {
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
    open.mockRejectedValue({ code: 'EBUSY' })
    await expect(agents.updateCli('opencode')).rejects.toMatchObject({
      code: 'busy',
      data: { agentId: 'opencode' },
    })
    expect(runProgram).not.toHaveBeenCalled()
    expect(open).toHaveBeenCalledWith(path.win32.join(root, target), 'r+')
  })

  it.each(['EACCES', 'EPERM'])('leaves %s to the installer without retrying', async (code) => {
    open.mockRejectedValue({ code })
    await release()
    expect(open).toHaveBeenCalledOnce()
  })

  it('skips the probe on idle removal after a failed update', async () => {
    await release('failed')
    expect(open).not.toHaveBeenCalled()
  })

  it('skips the probe when a process is known to be running after stop', async () => {
    await release('running', true)
    expect(open).not.toHaveBeenCalled()
  })
})
