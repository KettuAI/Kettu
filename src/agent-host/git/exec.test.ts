import type { ChildProcess } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { CHILD_ENV, createExec, type ExecLane } from './exec'

describe('CHILD_ENV', () => {
  it('uses GLAB_NO_PROMPT instead of deprecated NO_PROMPT', () => {
    expect(CHILD_ENV.GLAB_NO_PROMPT).toBe('1')
    expect(CHILD_ENV.NO_PROMPT).toBeUndefined()
  })
})

describe('createExec glab env handling', () => {
  function runWithStub(parentEnv: NodeJS.ProcessEnv) {
    const seen: { file: string; env: NodeJS.ProcessEnv | undefined }[] = []
    const runner = createExec(() => parentEnv, {
      platform: 'linux',
      runFile: (command, _args, opts, cb) => {
        seen.push({ file: command, env: opts.env })
        queueMicrotask(() => cb(null, '', ''))
        return {} as ChildProcess
      },
    })
    return { runner, seen }
  }

  it('strips inherited NO_PROMPT for glab and glab.exe while preserving GLAB_NO_PROMPT', async () => {
    const { runner, seen } = runWithStub({ NO_PROMPT: '1', PATH: '/usr/bin' })
    await runner.exec('glab', ['--version'], { cwd: '/tmp', timeoutMs: 1000 })
    await runner.exec('/usr/local/bin/glab.exe', ['--version'], { cwd: '/tmp', timeoutMs: 1000 })
    expect(seen).toHaveLength(2)
    for (const call of seen) {
      expect(call.env?.GLAB_NO_PROMPT).toBe('1')
      expect(call.env?.NO_PROMPT).toBeUndefined()
    }
  })

  it('lets explicit options.env override CHILD_ENV and keeps inherited NO_PROMPT for non-glab commands', async () => {
    const { runner, seen } = runWithStub({ NO_PROMPT: '1', PATH: '/usr/bin' })
    await runner.exec('glab', ['--version'], {
      cwd: '/tmp',
      timeoutMs: 1000,
      env: { GLAB_NO_PROMPT: '0', NO_PROMPT: '1' },
    })
    await runner.exec('gh', ['--version'], { cwd: '/tmp', timeoutMs: 1000 })
    expect(seen).toHaveLength(2)
    expect(seen[0]?.env?.GLAB_NO_PROMPT).toBe('0')
    expect(seen[0]?.env?.NO_PROMPT).toBe('1')
    expect(seen[1]?.env?.NO_PROMPT).toBe('1')
  })
})

describe('createExec queue', () => {
  it('starts background commands last, unless their lane is raised while they wait', async () => {
    const started: string[] = []
    const finish: (() => void)[] = []
    const { exec } = createExec(() => ({}), {
      platform: 'linux',
      maxConcurrency: 1,
      runFile: (_command, args, _opts, cb) => {
        started.push(args.at(-1)!)
        finish.push(() => cb(null, '', ''))
        return {} as ChildProcess
      },
    })
    const run = (name: string, lane?: ExecLane) =>
      exec('git', [name], { timeoutMs: 1000, ...(lane && { lane }) })
    const background: ExecLane = { priority: 'low' }
    const raised: ExecLane = { priority: 'low' }
    const all = [run('first'), run('background', background), run('raised', raised), run('next')]
    await vi.waitFor(() => expect(started).toEqual(['first']))
    expect(raised.begun).toBeUndefined()

    raised.priority = 'normal'
    for (let done = 0; done < all.length; done++) {
      await vi.waitFor(() => expect(finish.length).toBe(done + 1))
      finish[done]!()
    }
    await Promise.all(all)
    expect(started).toEqual(['first', 'raised', 'next', 'background'])
    expect([raised.begun, background.begun]).toEqual([true, true])
  })
})
