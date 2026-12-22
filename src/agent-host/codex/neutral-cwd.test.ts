import { existsSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CODEX } from '../agents/codex'
import * as agentProcess from '../agent-process'
import { processLauncher } from '../agent-manager/deps'
import { neutralCodexCwd, resetNeutralCodexCwdCache } from './neutral-cwd'

describe('neutralCodexCwd (#5540)', () => {
  const createdRoots: string[] = []

  afterEach(() => {
    resetNeutralCodexCwdCache()
    vi.restoreAllMocks()
    for (const root of createdRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('creates an empty real directory distinct from os.homedir() with no .codex folder', () => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'kettu-neutral-cwd-test-'))
    createdRoots.push(base)

    const dir = neutralCodexCwd(base)
    expect(dir).not.toBe(os.homedir())
    expect(existsSync(dir)).toBe(true)
    expect(lstatSync(dir).isDirectory()).toBe(true)
    expect(existsSync(path.join(dir, '.codex'))).toBe(false)
    // Subsequent calls reuse the cached neutral directory.
    expect(neutralCodexCwd(base)).toBe(dir)
  })

  it('falls back to a unique directory if the preferred path is occupied by a file', () => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'kettu-neutral-cwd-collide-'))
    createdRoots.push(base)
    const uid = typeof process.getuid === 'function' ? process.getuid() : null
    const preferred = path.join(base, uid !== null ? `kettu-codex-cwd-${uid}` : 'kettu-codex-cwd')
    writeFileSync(preferred, 'not a directory')

    const dir = neutralCodexCwd(base)
    expect(dir).not.toBe(preferred)
    expect(lstatSync(dir).isDirectory()).toBe(true)
  })

  it('launches codex-app-server processes from neutralCodexCwd instead of os.homedir()', async () => {
    const calls: { cwd: string }[] = []
    vi.spyOn(agentProcess, 'spawnAgent').mockImplementation((_spec, options) => {
      calls.push({ cwd: options.cwd })
      return { pid: 1234 } as unknown as agentProcess.SpawnedAgent
    })
    vi.spyOn(agentProcess, 'spawnAgentWithRetry').mockImplementation(async (_spec, options) => {
      calls.push({ cwd: options.cwd })
      return { pid: 1234 } as unknown as agentProcess.SpawnedAgent
    })

    const launcher = processLauncher(process.platform as 'darwin')
    const spec = {
      command: 'codex',
      args: ['app-server'],
      env: {},
      shell: false,
      display: { command: 'codex', args: ['app-server'], env: {} },
    }
    const output = { stderr: () => {}, event: () => {} }

    launcher.launch(CODEX, spec, {}, output)
    await launcher.launchAsync?.(CODEX, spec, {}, output)
    launcher.launch(
      { ...CODEX, protocol: 'acp' },
      {
        command: 'other',
        args: [],
        env: {},
        shell: false,
        display: { command: 'other', args: [], env: {} },
      },
      {},
      output,
    )

    expect(calls).toHaveLength(3)
    expect(calls[0]!.cwd).toBe(neutralCodexCwd())
    expect(calls[0]!.cwd).not.toBe(os.homedir())
    expect(calls[1]!.cwd).toBe(neutralCodexCwd())
    expect(calls[2]!.cwd).toBe(os.homedir())
  })
})
