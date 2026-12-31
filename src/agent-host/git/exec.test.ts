import type { ChildProcess } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { CHILD_ENV, createExec } from './exec'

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
