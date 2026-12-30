import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  commandProcesses,
  createWindowsProcessReader,
  getPersistentHelperScript,
  hasRunningChildProcess,
  parseWindowsProcesses,
  type WindowsProcessHelperChild,
} from './windows-busy'

class FakeHelperChild extends EventEmitter implements WindowsProcessHelperChild {
  readonly writes: string[] = []
  killed = false
  ended = false
  readonly stdout = new EventEmitter()
  readonly stdin = Object.assign(new EventEmitter(), {
    write: (chunk: string) => {
      this.writes.push(chunk)
      return true
    },
    end: () => {
      this.ended = true
    },
  })

  emitStdout(text: string): void {
    this.stdout.emit('data', Buffer.from(text, 'utf8'))
  }

  kill(): boolean {
    this.killed = true
    return true
  }
}

describe('createWindowsProcessReader persistent Win32 helper', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each(['write', 'end'] as const)('absorbs async teardown EPIPE from %s', async (method) => {
    const child = new FakeHelperChild()
    const error = Object.assign(new Error('broken pipe'), { code: 'EPIPE' })
    const reader = createWindowsProcessReader({ spawnHelper: () => child })
    const pending = reader.list()
    child.emitStdout('1\t0\tcmd.exe\n__KETTU_PROC_END__\t1\n')
    await pending
    vi.spyOn(child.stdin, method).mockImplementation(() => {
      queueMicrotask(() => child.stdin.emit('error', error))
      return true
    })
    reader.dispose()
    await new Promise((resolve) => setImmediate(resolve))
    expect(child.killed).toBe(true)
    expect(child.stdout.listenerCount('data')).toBe(0)
  })

  it('reuses a single warm helper process across repeated polls and exits after idle timeout', async () => {
    vi.useFakeTimers()
    const spawned: FakeHelperChild[] = []
    const fallback = vi.fn(async () => null)

    const reader = createWindowsProcessReader({
      idleMs: 1_000,
      spawnHelper: () => {
        const child = new FakeHelperChild()
        spawned.push(child)
        return child
      },
      fallbackQuery: fallback,
    })

    const p1 = reader.list({ SystemRoot: 'C:\\Windows' }, 1_500)
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.writes).toEqual(['1\n'])
    spawned[0]!.emitStdout('100\t10\tpwsh.exe\n200\t100\tnode.exe\n__KETTU_PROC_END__\t1\n')
    const list1 = await p1
    expect(list1).toEqual([
      { pid: 100, parentPid: 10, name: 'pwsh.exe' },
      { pid: 200, parentPid: 100, name: 'node.exe' },
    ])

    // Second poll reuses the already-running helper without spawning another PowerShell.
    const p2 = reader.list({ SystemRoot: 'C:\\Windows' }, 1_500)
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.writes).toEqual(['1\n', '2\n'])
    spawned[0]!.emitStdout('100\t10\tpwsh.exe\n__KETTU_PROC_END__\t2\n')
    const list2 = await p2
    expect(list2).toEqual([{ pid: 100, parentPid: 10, name: 'pwsh.exe' }])
    expect(fallback).not.toHaveBeenCalled()

    // Idle timeout sends QUIT and terminates the helper.
    vi.advanceTimersByTime(1_000)
    expect(spawned[0]!.writes.at(-1)).toBe('QUIT\n')
    expect(spawned[0]!.killed).toBe(true)
  })

  it('coalesces concurrent list calls into one query on the helper', async () => {
    const spawned: FakeHelperChild[] = []
    const reader = createWindowsProcessReader({
      idleMs: 5_000,
      spawnHelper: () => {
        const child = new FakeHelperChild()
        spawned.push(child)
        return child
      },
    })

    const a = reader.list({}, 1_500)
    const b = reader.list({}, 1_500)
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.writes).toEqual(['1\n'])
    spawned[0]!.emitStdout('50\t1\tcmd.exe\n51\t50\tgit.exe\n__KETTU_PROC_END__\t1\n')

    const [resA, resB] = await Promise.all([a, b])
    expect(resA).toEqual(resB)
    expect(hasRunningChildProcess(50, resA!)).toBe(true)
    expect(commandProcesses(50, resA!).map((p) => p.name)).toEqual(['git.exe'])
    reader.dispose()
  })

  it('falls back to the one-shot query when the persistent helper crashes mid-request', async () => {
    const spawned: FakeHelperChild[] = []
    const fallback = vi.fn(async () => [{ pid: 77, parentPid: 1, name: 'pwsh.exe' }])
    const reader = createWindowsProcessReader({
      idleMs: 5_000,
      spawnHelper: () => {
        const child = new FakeHelperChild()
        spawned.push(child)
        return child
      },
      fallbackQuery: fallback,
    })

    const pending = reader.list({}, 1_500)
    spawned[0]!.emit('exit', 1)
    await expect(pending).resolves.toEqual([{ pid: 77, parentPid: 1, name: 'pwsh.exe' }])
    expect(fallback).toHaveBeenCalledTimes(1)
    reader.dispose()
  })

  it('uses Win32 CreateToolhelp32Snapshot with PS 5.1 compatible C# 5.0 syntax', () => {
    const script = getPersistentHelperScript()
    expect(script).toContain('CreateToolhelp32Snapshot')
    expect(script).toContain('Process32FirstW')
    expect(script).toContain('Process32NextW')
    expect(parseWindowsProcesses('12\t4\tconhost.exe\n13\t12\tnode.exe')).toEqual([
      { pid: 12, parentPid: 4, name: 'conhost.exe' },
      { pid: 13, parentPid: 12, name: 'node.exe' },
    ])
  })
})
