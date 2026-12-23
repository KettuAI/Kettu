import { spawn } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { processControl, type ProcessControl } from '../process-tree'
import { runSetup } from './setup'

const PLATFORM = process.platform as Platform
const TIMEOUT = 60_000

// Starts a child that ignores SIGTERM and one that leads a group of its own, and stays.
const PARENT = `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const stay = "process.on('SIGTERM', () => {}); process.stdout.write('up'); setInterval(() => {}, 1000)"
const start = (detached) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['-e', stay], { detached, stdio: ['ignore', 'pipe', 'inherit'] })
  child.stdout.once('data', () => resolve(child.pid))
})
const pids = [process.pid, await start(false), ...(process.argv[3] === 'group' ? [] : [await start(true)])]
writeFileSync(process.argv[2], JSON.stringify(pids))
setInterval(() => {}, 1000)
`

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe.skipIf(PLATFORM === 'win32')('a setup command that runs out of time', () => {
  let dir: string
  let pids: number[]
  let bystander: ReturnType<typeof spawn>

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-setup-')))
    pids = []
    await writeFile(path.join(dir, 'parent.mjs'), PARENT)
    bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  })

  afterEach(async () => {
    bystander.kill('SIGKILL')
    for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL')
    await rm(dir, { recursive: true, force: true })
  })

  const run = async (control: ProcessControl, mode: string) => {
    const file = path.join(dir, 'pids.json')
    const result = await runSetup(
      `"${process.execPath}" parent.mjs "${file}" ${mode}`,
      {
        cwd: dir,
        projectPath: dir,
        env: { PATH: process.env.PATH, HOME: dir, SHELL: '/bin/sh' },
        timeoutMs: 5_000,
      },
      { platform: PLATFORM, control, now: Date.now },
    )
    pids = JSON.parse(await readFile(file, 'utf8')) as number[]
    return result
  }

  it(
    'is ended with everything it started, and nothing else, before the result',
    async () => {
      const control = processControl(PLATFORM)
      // A busy kernel ends what was killed only some time after the signal is sent.
      const kill: ProcessControl['kill'] = (target, signal) => {
        if (signal !== 'SIGKILL') return control.kill(target, signal)
        setTimeout(() => {
          try {
            control.kill(target, signal)
          } catch {
            // Already gone.
          }
        }, 300)
      }
      const result = await run({ ...control, kill }, 'all')
      expect(result).toMatchObject({ exitCode: null, timedOut: true })
      expect(pids).toHaveLength(3)
      expect(pids.filter(alive)).toEqual([])
      expect(alive(bystander.pid!)).toBe(true)
    },
    TIMEOUT,
  )

  it(
    'is ended with its process group when the processes cannot be listed',
    async () => {
      const control: ProcessControl = {
        ...processControl(PLATFORM),
        list: () => Promise.reject(new Error('no ps')),
      }
      const result = await run(control, 'group')
      expect(result).toMatchObject({ exitCode: null, timedOut: true })
      expect(pids).toHaveLength(2)
      // The kernel may take a moment to finish off what was killed.
      await expect.poll(() => pids.filter(alive), { timeout: 10_000 }).toEqual([])
      expect(alive(bystander.pid!)).toBe(true)
    },
    TIMEOUT,
  )
})
