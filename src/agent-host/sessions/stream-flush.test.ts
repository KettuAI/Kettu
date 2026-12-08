import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Patch, PatchBatch } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import {
  isStreamOnlyPatch,
  patchFlushPolicy,
  SESSION_TIMINGS,
  SessionManager,
  type SessionEvents,
  type SessionManagerDeps,
} from '../sessions'
import { JsonFile, parseSessionsFile, returnedFile, type SessionsFile } from '../storage'

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const m of managers.splice(0)) m.shutdown()
  for (const d of tempDirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function makeManager(timings?: Partial<typeof SESSION_TIMINGS>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-stream-flush-'))
  tempDirs.push(dir)
  const batches: PatchBatch[] = []
  const agents = {
    hooks: {},
    info: () => ({ id: 'claude-code', name: 'Claude Code', available: true }),
    connect: async () => {
      throw new Error('not needed')
    },
    context: () => false,
    contextEstimates: () => false,
    usesRouter: () => false,
  } as unknown as AgentManager

  const file = new JsonFile<SessionsFile>({
    file: path.join(dir, 'state', 'sessions.json'),
    version: 1,
    migrations: {},
    parse: parseSessionsFile,
    empty: () => ({ version: 1, sessions: [] }),
    log: () => {},
    debounceMs: 0,
    retryMs: 60_000,
  })

  const events = new Proxy(
    { patches: (batch: PatchBatch) => batches.push(batch) },
    { get: (t, p) => (p in t ? t[p as keyof typeof t] : () => {}) },
  ) as unknown as SessionEvents

  const deps: SessionManagerDeps = {
    platform: 'darwin',
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file,
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events,
    settings: () => ({ startModes: {} }) as never,
    now: () => Date.now(),
    ...(timings ? { timings } : {}),
  }

  const manager = new SessionManager(deps)
  managers.push(manager)
  return { manager, batches }
}

describe('Agent 后台补丁分级合批推送', () => {
  it('patchFlushPolicy 对纯流式文本/输出走 32ms，混入结构或状态补丁回落 16ms', () => {
    const appendText: Patch = { op: 'entry.appendText', id: 'a1', text: 'hi' }
    const appendOutput: Patch = { op: 'entry.appendOutput', id: 't1', text: 'ok\n' }
    const statusUpdate: Patch = { op: 'session.update', changes: { status: 'awaiting_permission' } }

    expect(isStreamOnlyPatch(appendText)).toBe(true)
    expect(isStreamOnlyPatch(appendOutput)).toBe(true)
    expect(isStreamOnlyPatch(statusUpdate)).toBe(false)

    expect(patchFlushPolicy([appendText, appendOutput], SESSION_TIMINGS)).toEqual({
      mode: 'stream',
      intervalMs: 32,
    })
    expect(patchFlushPolicy([appendText, statusUpdate], SESSION_TIMINGS)).toEqual({
      mode: 'normal',
      intervalMs: 16,
    })
    // 若仅覆盖了 flushMs: 0 且未显式放大 streamFlushMs，则保持 0ms 不拖慢
    expect(patchFlushPolicy([appendText], { flushMs: 0, streamFlushMs: 0 })).toEqual({
      mode: 'normal',
      intervalMs: 0,
    })
  })

  it('纯流式追加按 32ms 合并发出；若期间混入状态变更则立刻升档按 16ms 冲刷', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)

    const { manager, batches } = await makeManager()
    const internal = manager as unknown as {
      watchers: Map<string, Set<string>>
      scheduleFlush(live: unknown): void
    }
    internal.watchers.set('s1', new Set(['port-1']))

    const live = {
      id: 's1',
      seq: 0,
      queue: [] as Patch[],
      timer: null as ReturnType<typeof setTimeout> | null,
      timerMode: null as 'normal' | 'stream' | null,
      lastFlushAt: 10_000,
      thread: { byId: {}, order: [], session: {} },
    }

    // 1. 纯流式文本追加：16ms 时不发出，32ms 时合并成单批发出
    live.queue.push({ op: 'entry.appendText', id: 'a1', text: 'hello' })
    internal.scheduleFlush(live)
    vi.advanceTimersByTime(16)
    live.queue.push({ op: 'entry.appendText', id: 'a1', text: ' world' })
    internal.scheduleFlush(live)
    expect(batches).toHaveLength(0)

    vi.advanceTimersByTime(16)
    expect(batches).toHaveLength(1)
    expect(batches[0]!.patches).toEqual([{ op: 'entry.appendText', id: 'a1', text: 'hello world' }])

    // 2. 先入队纯流式（挂起 32ms 定时器），第 10ms 混入状态变更 -> 立刻升档在 16ms（即再过 6ms）发出
    live.queue.push({ op: 'entry.appendText', id: 'a1', text: '!' })
    internal.scheduleFlush(live)
    expect(live.timerMode).toBe('stream')

    vi.advanceTimersByTime(10)
    live.queue.push({ op: 'session.update', changes: { status: 'awaiting_permission' } })
    internal.scheduleFlush(live)
    expect(live.timerMode).toBe('normal')

    vi.advanceTimersByTime(5)
    expect(batches).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(batches).toHaveLength(2)
    expect(batches[1]!.patches).toHaveLength(2)

    // 3. 若已超过 16ms 后才混入状态变更，则 wait=0 立即冲刷，不再等待剩余流式窗口
    live.queue.push({ op: 'entry.appendText', id: 'a1', text: ' more' })
    internal.scheduleFlush(live)
    vi.advanceTimersByTime(22)
    expect(batches).toHaveLength(2)

    live.queue.push({ op: 'session.update', changes: { status: 'ready' } })
    internal.scheduleFlush(live)
    vi.advanceTimersByTime(0)
    expect(batches).toHaveLength(3)
  })
})
