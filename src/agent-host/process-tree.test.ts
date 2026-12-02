// Tests for Windows taskkill resolution, quit timeout limits, and deduplicated stop/kill teardown.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnAgent } from './agent-process'
import { processControl, toolLimits, type ProcessControl } from './process-tree'

const originalSystemRoot = process.env.SystemRoot

afterEach(() => {
  if (originalSystemRoot === undefined) delete process.env.SystemRoot
  else process.env.SystemRoot = originalSystemRoot
})

describe('Windows taskkill control', () => {
  it('uses a 1500 ms quit taskkill timeout on win32 and resolves SystemRoot taskkill.exe', async () => {
    expect(toolLimits('win32').quitTaskkillMs).toBe(1_500)
    expect(toolLimits('darwin').quitTaskkillMs).toBe(500)

    process.env.SystemRoot = 'C:\\Windows'
    const calls: { file: string; args: string[]; timeoutMs: number }[] = []
    const control = processControl('win32', {
      run: async (file, args, timeoutMs) => {
        calls.push({ file, args, timeoutMs })
        return ''
      },
    })

    await control.taskkill([1234], { quitting: true })
    expect(calls).toEqual([
      {
        file: 'C:\\Windows\\System32\\taskkill.exe',
        args: ['/T', '/F', '/PID', '1234'],
        timeoutMs: 1_500,
      },
    ])
  })

  it('falls back to taskkill on PATH when SystemRoot is unset', async () => {
    delete process.env.SystemRoot
    const calls: string[] = []
    const control = processControl('win32', {
      run: async (file) => {
        calls.push(file)
        return ''
      },
    })

    await control.taskkill([42], { quitting: false })
    expect(calls).toEqual(['taskkill'])
  })

  it('does not spawn a duplicate concurrent taskkill when quit kill() overlaps stop()', async () => {
    let releaseTaskkill!: () => void
    const taskkillStarted = new Promise<void>((resolve) => {
      releaseTaskkill = resolve
    })
    let finishTaskkill!: () => void
    const taskkillCalls: number[][] = []
    const events: string[] = []

    const fakeControl: ProcessControl = {
      platform: 'win32',
      list: async () => [],
      kill: () => {},
      taskkill: async (pids) => {
        taskkillCalls.push(pids)
        releaseTaskkill()
        await new Promise<void>((resolve) => {
          finishTaskkill = resolve
        })
      },
      delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    }

    // Spawn a short-lived script that ignores stdin EOF until killed explicitly by the test.
    const agent = spawnAgent(
      {
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 10000)'],
        env: {},
        shell: false,
        display: { command: process.execPath, args: [], env: {} },
      },
      {
        platform: 'win32',
        env: {},
        cwd: process.cwd(),
        onStderr: () => {},
        onEvent: (event) => events.push(event),
        timings: { eofMs: 20, termMs: 100 },
        control: fakeControl,
      },
    )

    try {
      const stopPromise = agent.stop({ quitting: true })
      await taskkillStarted
      expect(taskkillCalls).toHaveLength(1)

      // Calling kill() while stop()'s taskkill is still in flight must not spawn a second taskkill.
      const killPromise = agent.kill()
      await vi.waitFor(() => expect(taskkillCalls).toHaveLength(1))

      // Simulate the process exiting as the first taskkill finishes.
      agent.child.kill('SIGKILL')
      finishTaskkill()
      await Promise.all([stopPromise, killPromise])

      expect(taskkillCalls).toHaveLength(1)
      expect(events.filter((e) => e === 'taskkill')).toHaveLength(1)
    } finally {
      if (!agent.hasExited) agent.child.kill('SIGKILL')
    }
  })
})
