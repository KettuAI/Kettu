import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath as fsRealpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  agentProvidersFile,
  agentsFile,
  agentUpdatesFile,
  corruptName,
  JsonFile,
  migrate,
  observeStorageWrites,
  parseAgentProcessesFile,
  parseAgentsFile,
  parseAgentUpdatesFile,
  parseProjectsFile,
  parseRoutinesFile,
  parseSessionsFile,
  projectsFile,
  routinesFile,
  sessionsFile,
  writeFileAtomic,
  writeFileAtomicExclusive,
  type Migration,
  type SessionRecord,
} from './storage'
import { parseRunningSessionsFile, runningSessionsFile } from './sessions/running-file'
import type { UnreadableEntry } from './unreadable'
import { parseAgentOptionsFile } from './agent-options'
import { Projects } from './projects'

it.each(['default', true, false] as const)(
  'preserves boolean configuration inheritance and metadata for %s',
  (value) => {
    const option = {
      id: 'workflow',
      name: 'Workflow',
      category: 'other',
      type: 'boolean',
      value,
      defaultValue: true,
      idleOnly: true,
      indicator: true,
    }
    const parsed = parseAgentOptionsFile({
      version: 1,
      agents: {
        'claude-code~work': {
          config: [option],
          remembered: {},
          levels: {},
          observedAt: 1,
        },
      },
    })
    expect(typeof parsed).not.toBe('string')
    if (typeof parsed === 'string') throw new Error(parsed)
    expect(parsed.agents['claude-code~work']?.config).toEqual([option])
  },
)

let dir: string
let logs: string[]
const log = (level: string, message: string): void => {
  logs.push(`${level}: ${message}`)
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-storage-'))
  logs = []
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('migrate', () => {
  const migrations: Record<number, Migration> = {
    1: (data) => ({ ...data, items: (data.list as string[]).map((name) => ({ name })) }),
    2: (data) => ({ ...data, list: undefined }),
  }

  it('runs every step from the file version to the current one', () => {
    const result = migrate({ version: 1, list: ['a'] }, 3, migrations)
    expect(result).toEqual({
      kind: 'ok',
      from: 1,
      data: { version: 3, items: [{ name: 'a' }], list: undefined },
    })
  })

  it('leaves current data alone', () => {
    expect(migrate({ version: 3, items: [] }, 3, migrations)).toEqual({
      kind: 'ok',
      from: 3,
      data: { version: 3, items: [] },
    })
  })

  it('reports newer, unversioned and unmigratable files', () => {
    expect(migrate({ version: 4 }, 3, migrations)).toEqual({ kind: 'newer', version: 4 })
    expect(migrate({}, 3, migrations).kind).toBe('invalid')
    expect(migrate([], 3, migrations).kind).toBe('invalid')
    expect(migrate({ version: 1.5 }, 3, migrations).kind).toBe('invalid')
    expect(migrate({ version: 1 }, 3, { 2: migrations[2]! })).toEqual({
      kind: 'invalid',
      reason: 'no migration from version 1',
    })
  })
})

describe('writeFileAtomic', () => {
  it('creates the folder and leaves no temporary file', async () => {
    const file = path.join(dir, 'state', 'x.json')
    await writeFileAtomic(file, '{"a":1}')
    await writeFileAtomic(file, '{"a":2}')
    expect(await readFile(file, 'utf8')).toBe('{"a":2}')
    expect(await readdir(path.join(dir, 'state'))).toEqual(['x.json'])
  })

  it('keeps the previous version when the write cannot complete', async () => {
    const file = path.join(dir, 'x.json')
    await writeFileAtomic(file, 'old')
    // A folder that takes no new files makes the write fail before the rename.
    await chmod(dir, 0o555)
    await expect(writeFileAtomic(file, 'new')).rejects.toThrow()
    await chmod(dir, 0o755)
    expect(await readFile(file, 'utf8')).toBe('old')
  })
})

describe('writeFileAtomicExclusive', () => {
  it('creates a new file without leaving temp files and refuses to overwrite an existing file', async () => {
    const file = path.join(dir, 'state', 'entry.md')
    await writeFileAtomicExclusive(file, 'old')
    expect(await readFile(file, 'utf8')).toBe('old')
    expect(await readdir(path.join(dir, 'state'))).toEqual(['entry.md'])

    await expect(writeFileAtomicExclusive(file, 'new')).rejects.toMatchObject({ code: 'EEXIST' })
    expect(await readFile(file, 'utf8')).toBe('old')
    expect(await readdir(path.join(dir, 'state'))).toEqual(['entry.md'])
  })

  it('refuses to overwrite an unreadable file, an existing directory, or a dangling symlink (#7561)', async () => {
    const folderTarget = path.join(dir, 'folder.md')
    await mkdir(folderTarget)
    await expect(writeFileAtomicExclusive(folderTarget, 'new')).rejects.toMatchObject({
      code: expect.stringMatching(/^(EEXIST|EISDIR)$/),
    })
    expect((await lstat(folderTarget)).isDirectory()).toBe(true)

    const dangling = path.join(dir, 'dangling.md')
    await symlink(path.join(dir, 'missing-target.md'), dangling)
    await expect(writeFileAtomicExclusive(dangling, 'new')).rejects.toMatchObject({
      code: 'EEXIST',
    })
    expect((await lstat(dangling)).isSymbolicLink()).toBe(true)

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const locked = path.join(dir, 'locked.md')
      await writeFile(locked, 'secret-old', 'utf8')
      await chmod(locked, 0o000)
      try {
        await expect(readFile(locked, 'utf8')).rejects.toMatchObject({ code: 'EACCES' })
        await expect(writeFileAtomicExclusive(locked, 'new')).rejects.toMatchObject({
          code: 'EEXIST',
        })
      } finally {
        await chmod(locked, 0o600)
      }
      expect(await readFile(locked, 'utf8')).toBe('secret-old')
    }
  })
})

describe('JsonFile', () => {
  interface Doc {
    version: 1
    value: number
  }
  const make = (file: string, debounceMs = 20): JsonFile<Doc> =>
    new JsonFile<Doc>({
      file,
      version: 1,
      migrations: {},
      parse: (data) =>
        typeof data.value === 'number' ? { version: 1, value: data.value } : 'bad value',
      empty: () => ({ version: 1, value: 0 }),
      log,
      debounceMs,
      now: () => Date.UTC(2026, 9, 20, 12, 0, 0),
    })

  it('starts empty when the file is missing', async () => {
    const store = make(path.join(dir, 'doc.json'))
    expect(await store.load()).toEqual({ version: 1, value: 0 })
    expect(store.status).toBe('missing')
  })

  it('coalesces saves within the debounce window into one write', async () => {
    const file = path.join(dir, 'doc.json')
    const store = make(file, 10_000)
    store.save({ version: 1, value: 1 })
    store.save({ version: 1, value: 2 })
    await expect(readFile(file, 'utf8')).rejects.toThrow()
    await store.flush()
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, value: 2 })
    const reloaded = make(file)
    expect(await reloaded.load()).toEqual({ version: 1, value: 2 })
    expect(reloaded.status).toBe('ok')
  })

  it('writes on its own once the debounce window passes', async () => {
    const file = path.join(dir, 'doc.json')
    const store = make(file, 10)
    store.save({ version: 1, value: 7 })
    // The write syncs to disk, which a busy Windows runner can take well over 50 ms to finish.
    await vi.waitFor(async () => expect(JSON.parse(await readFile(file, 'utf8')).value).toBe(7), {
      timeout: 10_000,
      interval: 20,
    })
  })

  it('moves a corrupt file aside, logs it and starts empty', async () => {
    const file = path.join(dir, 'doc.json')
    await writeFile(file, '{ not json')
    const store = make(file)
    expect(await store.load()).toEqual({ version: 1, value: 0 })
    expect(store.status).toBe('corrupt')
    const backup = corruptName(file, Date.UTC(2026, 9, 20, 12, 0, 0))
    expect(store.backupPath).toBe(backup)
    expect(path.basename(backup)).toBe('doc.json.corrupt-2026-10-20T12-00-00-000Z.json')
    expect(await readFile(backup, 'utf8')).toBe('{ not json')
    expect(
      logs.some((line) => line.startsWith('error:') && line.includes('could not be read')),
    ).toBe(true)
  })

  it('treats data that fails validation as corrupt too', async () => {
    const file = path.join(dir, 'doc.json')
    await writeFile(file, JSON.stringify({ version: 1, value: 'x' }))
    const store = make(file)
    await store.load()
    expect(store.status).toBe('corrupt')
  })

  it('says whether the last write reached the disk', async () => {
    const file = path.join(dir, 'doc.json')
    const store = make(file, 10_000)
    store.save({ version: 1, value: 1 })
    expect(await store.flushWritten()).toBe(true)
    await chmod(dir, 0o555)
    store.save({ version: 1, value: 2 })
    expect(await store.flushWritten()).toBe(false)
    expect(await store.flushWritten()).toBe(false)
    await chmod(dir, 0o755)
    store.save({ version: 1, value: 3 })
    expect(await store.flushWritten()).toBe(true)
  })

  it('keeps a write that failed and makes it once the file can be written again', async () => {
    const file = path.join(dir, 'doc.json')
    const store = new JsonFile<Doc>({
      file,
      version: 1,
      migrations: {},
      parse: (data) => ({ version: 1, value: Number(data.value) }),
      empty: () => ({ version: 1, value: 0 }),
      log,
      debounceMs: 10,
      retryMs: 20,
    })
    await chmod(dir, 0o555)
    store.save({ version: 1, value: 4 })
    await vi.waitFor(() => expect(logs.some((line) => line.includes('Could not write'))).toBe(true))
    await chmod(dir, 0o755)
    await vi.waitFor(async () => expect(JSON.parse(await readFile(file, 'utf8')).value).toBe(4), {
      timeout: 10_000,
      interval: 20,
    })
  })

  it('never writes over a file from a newer version', async () => {
    const file = path.join(dir, 'doc.json')
    const newer = JSON.stringify({ version: 9, value: 1, future: true })
    await writeFile(file, newer)
    const store = make(file)
    expect(await store.load()).toEqual({ version: 1, value: 0 })
    expect(store.readOnly).toBe(true)
    store.save({ version: 1, value: 5 })
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe(newer)
    expect(logs.some((line) => line.includes('newer than this app'))).toBe(true)
  })

  it('reports ENOSPC write failures and recoveries to both onWrite and root observers', async () => {
    const file = path.join(dir, 'state', 'doc.json')
    const enospc = Object.assign(new Error('ENOSPC: no space left on device, write'), {
      code: 'ENOSPC',
    })
    let fail = true
    const store = new JsonFile<Doc>({
      file,
      version: 1,
      migrations: {},
      parse: (data) => ({ version: 1, value: Number(data.value) }),
      empty: () => ({ version: 1, value: 0 }),
      log,
      debounceMs: 0,
      retryMs: 60_000,
      writeFile: async (target, contents) => {
        if (fail) throw enospc
        await writeFileAtomic(target, contents)
      },
    })
    const direct: { file: string; ok: boolean; code?: string }[] = []
    const rootSeen: { file: string; ok: boolean; code?: string }[] = []
    const otherRootSeen: string[] = []
    const unsubDirect = store.onWrite((outcome) =>
      direct.push({
        file: outcome.file,
        ok: outcome.ok,
        code: (outcome.error as NodeJS.ErrnoException | undefined)?.code,
      }),
    )
    const unsubRoot = observeStorageWrites(dir, (outcome) =>
      rootSeen.push({
        file: outcome.file,
        ok: outcome.ok,
        code: (outcome.error as NodeJS.ErrnoException | undefined)?.code,
      }),
    )
    const unsubOther = observeStorageWrites(path.join(dir, 'other-host'), (outcome) =>
      otherRootSeen.push(outcome.file),
    )
    try {
      store.save({ version: 1, value: 1 })
      expect(await store.flushWritten()).toBe(false)
      expect(direct).toEqual([{ file, ok: false, code: 'ENOSPC' }])
      expect(rootSeen).toEqual([{ file, ok: false, code: 'ENOSPC' }])
      expect(otherRootSeen).toEqual([])

      fail = false
      store.save({ version: 1, value: 2 })
      expect(await store.flushWritten()).toBe(true)
      expect(direct.at(-1)).toEqual({ file, ok: true, code: undefined })
      expect(rootSeen.at(-1)).toEqual({ file, ok: true, code: undefined })
    } finally {
      unsubDirect()
      unsubRoot()
      unsubOther()
    }
  })

  it('discards a failed older write when a newer snapshot succeeds so stale retry never rolls back disk (#5950)', async () => {
    const file = path.join(dir, 'first-failed-second-ok.json')
    let unblockFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      unblockFirst = resolve
    })
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })

    let attempts = 0
    const attemptedValues: number[] = []
    const store = new JsonFile<Doc>({
      file,
      version: 1,
      migrations: {},
      parse: (data) => ({ version: 1, value: Number(data.value) }),
      empty: () => ({ version: 1, value: 0 }),
      log,
      debounceMs: 60_000,
      retryMs: 20,
      writeFile: async (target, contents) => {
        attempts += 1
        attemptedValues.push((JSON.parse(contents) as Doc).value)
        if (attempts === 1) {
          markFirstStarted()
          await firstGate
          throw Object.assign(new Error('transient EBUSY'), { code: 'EBUSY' })
        }
        await writeFileAtomic(target, contents)
      },
    })

    store.save({ version: 1, value: 1 })
    const first = store.flushWritten()
    await firstStarted

    store.save({ version: 1, value: 2 })
    const second = store.flushWritten()

    unblockFirst()
    expect(await first).toBe(false)
    expect(await second).toBe(true)
    expect((JSON.parse(await readFile(file, 'utf8')) as Doc).value).toBe(2)

    // Subsequent flush and retry timer window must not overwrite snapshot 2 with stale snapshot 1.
    expect(await store.flushWritten()).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(attemptedValues).toEqual([1, 2])
    expect((JSON.parse(await readFile(file, 'utf8')) as Doc).value).toBe(2)
  })

  it('retries only the latest snapshot when two consecutive queued writes fail (#5950)', async () => {
    const file = path.join(dir, 'both-failed.json')
    let unblockFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      unblockFirst = resolve
    })
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })

    let attempts = 0
    const attemptedValues: number[] = []
    const store = new JsonFile<Doc>({
      file,
      version: 1,
      migrations: {},
      parse: (data) => ({ version: 1, value: Number(data.value) }),
      empty: () => ({ version: 1, value: 0 }),
      log,
      debounceMs: 60_000,
      retryMs: 60_000,
      writeFile: async (target, contents) => {
        attempts += 1
        attemptedValues.push((JSON.parse(contents) as Doc).value)
        if (attempts === 1) {
          markFirstStarted()
          await firstGate
          throw Object.assign(new Error('first transient failure'), { code: 'EBUSY' })
        }
        if (attempts === 2) {
          throw Object.assign(new Error('second transient failure'), { code: 'EBUSY' })
        }
        await writeFileAtomic(target, contents)
      },
    })

    store.save({ version: 1, value: 1 })
    const first = store.flushWritten()
    await firstStarted

    store.save({ version: 1, value: 2 })
    const second = store.flushWritten()

    unblockFirst()
    expect(await first).toBe(false)
    expect(await second).toBe(false)

    // Recovery flush must write the newer snapshot 2 rather than obsolete snapshot 1.
    expect(await store.flushWritten()).toBe(true)
    expect(attemptedValues).toEqual([1, 2, 2])
    expect((JSON.parse(await readFile(file, 'utf8')) as Doc).value).toBe(2)
  })

  it('supports serializeRaw to bypass JSON.stringify while preserving trailing newline and atomic writes', async () => {
    const file = path.join(dir, 'raw.json')
    const serializeSpy = vi.fn((doc: Doc) => doc)
    const serializeRaw = vi.fn((doc: Doc) => `{"version":${doc.version},"value":${doc.value}}`)
    const store = new JsonFile<Doc>({
      file,
      version: 1,
      migrations: {},
      parse: (data) =>
        typeof data.value === 'number' ? { version: 1, value: data.value } : 'bad value',
      empty: () => ({ version: 1, value: 0 }),
      log,
      debounceMs: 0,
      serialize: serializeSpy,
      serializeRaw,
    })

    store.save({ version: 1, value: 42 })
    expect(await store.flushWritten()).toBe(true)
    expect(serializeRaw).toHaveBeenCalledTimes(1)
    expect(serializeSpy).not.toHaveBeenCalled()
    expect(await readFile(file, 'utf8')).toBe('{"version":1,"value":42}\n')

    // 验证 sessionsFile 正确透传可选 serializeRaw。
    const rawSessions = vi.fn(() => '{"version":1,"sessions":[]}')
    const sess = sessionsFile(dir, log, { serializeRaw: rawSessions })
    sess.save({ version: 1, sessions: [] })
    expect(await sess.flushWritten()).toBe(true)
    expect(rawSessions).toHaveBeenCalledTimes(1)
    expect(await readFile(sess.file, 'utf8')).toBe('{"version":1,"sessions":[]}\n')
  })

  it('supports tiered debounce delays via save(value, { delayMs }) and shortens longer pending timers', async () => {
    vi.useFakeTimers()
    try {
      const file = path.join(dir, 'tiered.json')
      const written: string[] = []
      const store = new JsonFile<Doc>({
        file,
        version: 1,
        migrations: {},
        parse: (data) =>
          typeof data.value === 'number' ? { version: 1, value: data.value } : 'bad value',
        empty: () => ({ version: 1, value: 0 }),
        log,
        debounceMs: 2_000,
        compact: true,
        writeFile: async (_target, contents) => {
          written.push(contents)
        },
      })

      // 1) 低优保存设置 8000ms，1000ms 后收到关键保存（默认 2000ms），应缩短至总计 3000ms 触发。
      store.save({ version: 1, value: 1 }, { delayMs: 8_000 })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(written).toHaveLength(0)

      store.save({ version: 1, value: 2 })
      await vi.advanceTimersByTimeAsync(1_999)
      expect(written).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(written).toEqual(['{"version":1,"value":2}\n'])

      // 2) 短延时（2000ms）已排队时，新来长延时（8000ms）不得推迟原更早定时器，但落盘内容为最新值。
      store.save({ version: 1, value: 3 }, { delayMs: 2_000 })
      await vi.advanceTimersByTimeAsync(500)
      store.save({ version: 1, value: 4 }, { delayMs: 8_000 })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(written).toEqual(['{"version":1,"value":2}\n', '{"version":1,"value":4}\n'])

      // 3) 长延时仅剩 1000ms 时新来 2000ms，保留更早的 1000ms 触发。
      store.save({ version: 1, value: 5 }, { delayMs: 8_000 })
      await vi.advanceTimersByTimeAsync(7_000)
      store.save({ version: 1, value: 6 }, { delayMs: 2_000 })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(written.at(-1)).toBe('{"version":1,"value":6}\n')

      // 4) 退出前 flush() 立刻落盘并清理长定时器。
      store.save({ version: 1, value: 7 }, { delayMs: 8_000 })
      await store.flush()
      expect(written.at(-1)).toBe('{"version":1,"value":7}\n')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(written).toHaveLength(4)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the host files', () => {
  const session: SessionRecord = {
    id: 's1',
    agentId: 'claude-code',
    acpSessionId: 'acp-1',
    projectPath: '/repo',
    title: null,
    createdAt: 1,
    updatedAt: 2,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: 'main',
  }

  it('round-trips the session index', async () => {
    const store = sessionsFile(dir, log)
    store.save({ version: 1, sessions: [session] })
    await store.flush()
    expect(store.file).toBe(path.join(dir, 'state', 'sessions.json'))
    expect(await sessionsFile(dir, log).load()).toEqual({ version: 1, sessions: [session] })
  })

  it('repairs a summary an older version cut through an emoji, and only that', async () => {
    const file = path.join(dir, 'state', 'sessions.json')
    const cut = (summary: string): SessionRecord => ({
      ...session,
      lastTurn: { reason: 'end_turn', endedAt: 5, workedMs: 3, summary },
    })
    const records = [cut('done \ud83e'), cut('a\ud83eb'), cut('fine \ud83e\udd8a')]
    const text = JSON.stringify({ version: 1, sessions: records })
    await mkdir(path.dirname(file), { recursive: true })
    // Twice, as an older version that ran in between writes the half back.
    for (let run = 0; run < 2; run++) {
      await writeFile(file, text)
      const store = sessionsFile(dir, log)
      expect((await store.load()).sessions).toEqual([
        cut('done '),
        cut('a\ufffdb'),
        cut('fine \ud83e\udd8a'),
      ])
      await store.flush()
      expect(await readFile(file, 'utf8')).toBe(text)
    }
  })

  it('validates held MCP notice fingerprints independently', () => {
    const batch = 'a'.repeat(64)
    const parse = (heldMcpNotices: unknown) =>
      parseSessionsFile({ sessions: [{ ...session, heldMcpNotices }] })
    const mixed = { valid: batch, empty: '', invalid: 'x'.repeat(64), bad: 7 }
    expect(parse(mixed)).toEqual({
      version: 1,
      sessions: [{ ...session, heldMcpNotices: { valid: batch } }],
    })
    for (const invalid of [{}, null, [batch], { bad: 'short' }]) {
      expect(parse(invalid)).toEqual({ version: 1, sessions: [session] })
    }
  })

  it('validates every session field', () => {
    expect(parseSessionsFile({ sessions: [session] })).toEqual({ version: 1, sessions: [session] })
    for (const titleSource of ['agent', 'written', 'given'] as const) {
      const sourced = { ...session, titleSource }
      expect(parseSessionsFile({ sessions: [sourced] })).toEqual({
        version: 1,
        sessions: [sourced],
      })
    }
    const constrained = {
      ...session,
      titleSource: 'agent' as const,
      titleConstrained: true as const,
      titleOriginKnown: true as const,
    }
    expect(parseSessionsFile({ sessions: [constrained] })).toEqual({
      version: 1,
      sessions: [constrained],
    })
    expect(parseSessionsFile({ sessions: [{ ...session, titleSource: 'other' }] })).toEqual({
      version: 1,
      sessions: [session],
    })
    for (const bad of [{ ...session, agentId: 'other' }, { ...session, origin: 'x' }, null]) {
      const left: UnreadableEntry[] = []
      expect(parseSessionsFile({ sessions: [bad, session] }, left)).toEqual({
        version: 1,
        sessions: [session],
      })
      expect(left).toEqual([{ list: 'sessions', value: bad }])
    }
    expect(parseSessionsFile({ sessions: {} })).toBe('sessions is not a list')
  })

  it("keeps the skills and servers a Bot's work came with, and drops a set that does not read", () => {
    const item = { kind: 'mcp', id: 'exa', name: 'exa', source: 'registry' } as const
    const botTools = { items: [item], installed: false }
    const work = { ...session, botTools, missingBotTools: ['Exa'] }
    expect(parseSessionsFile({ sessions: [work] })).toEqual({ version: 1, sessions: [work] })
    expect(parseSessionsFile({ sessions: [{ ...session, botTools: 'all' }] })).toEqual({
      version: 1,
      sessions: [session],
    })
  })

  it('keeps when a limit-stopped session is carried on, and its cancellation', () => {
    const lastTurn = {
      reason: 'limit' as const,
      endedAt: 10,
      limit: { window: 'five_hour', label: '5-hour', account: 'me@example.com', resetsAt: 20 },
    }
    const planned = { ...session, lastTurn: { ...lastTurn, continuesAt: 20 } }
    expect(parseSessionsFile({ sessions: [planned] })).toEqual({ version: 1, sessions: [planned] })
    const cancelled = { ...session, lastTurn: { ...lastTurn, continuesAt: null } }
    expect(parseSessionsFile({ sessions: [cancelled] })).toEqual({
      version: 1,
      sessions: [cancelled],
    })
    const dropped = { ...session, lastTurn: { ...lastTurn, continuesAt: 'soon' } }
    expect(parseSessionsFile({ sessions: [dropped] })).toEqual({
      version: 1,
      sessions: [{ ...session, lastTurn }],
    })

    const coldPaused = {
      ...session,
      lastTurn: {
        ...lastTurn,
        continuesAt: null,
        continuePaused: { reason: 'cold_cache' as const, contextTokens: 342_000 },
      },
    }
    expect(parseSessionsFile({ sessions: [coldPaused] })).toEqual({
      version: 1,
      sessions: [coldPaused],
    })

    const coldPausedNoTokens = {
      ...session,
      lastTurn: {
        ...lastTurn,
        continuesAt: null,
        continuePaused: { reason: 'cold_cache' as const, contextTokens: -10 },
      },
    }
    expect(parseSessionsFile({ sessions: [coldPausedNoTokens] })).toEqual({
      version: 1,
      sessions: [
        {
          ...session,
          lastTurn: {
            ...lastTurn,
            continuesAt: null,
            continuePaused: { reason: 'cold_cache' },
          },
        },
      ],
    })

    const invalidPauseReason = {
      ...session,
      lastTurn: {
        ...lastTurn,
        continuesAt: null,
        continuePaused: { reason: 'unknown_reason', contextTokens: 200_000 },
      },
    }
    expect(parseSessionsFile({ sessions: [invalidPauseReason] })).toEqual({
      version: 1,
      sessions: [cancelled],
    })

    // A scheduled numeric continuesAt contradicts continuePaused, so continuePaused is dropped.
    const conflicting = {
      ...session,
      lastTurn: {
        ...lastTurn,
        continuesAt: 20,
        continuePaused: { reason: 'cold_cache' as const, contextTokens: 200_000 },
      },
    }
    expect(parseSessionsFile({ sessions: [conflicting] })).toEqual({
      version: 1,
      sessions: [planned],
    })

    // Non-limit turns never keep continuePaused.
    const nonLimit = {
      ...session,
      lastTurn: {
        reason: 'failed' as const,
        endedAt: 10,
        continuePaused: { reason: 'cold_cache' as const, contextTokens: 200_000 },
      },
    }
    expect(parseSessionsFile({ sessions: [nonLimit] })).toEqual({
      version: 1,
      sessions: [{ ...session, lastTurn: { reason: 'failed', endedAt: 10 } }],
    })
  })

  it('keeps allowlisted lastTurn failureReason and retryAt and drops invalid or non-failed values (#7641)', () => {
    const failed = {
      ...session,
      lastTurn: {
        reason: 'limit' as const,
        endedAt: 10_000,
        failureReason: 'usage_limit' as const,
        retryAt: 60_000,
      },
    }
    expect(parseSessionsFile({ sessions: [failed] })).toEqual({ version: 1, sessions: [failed] })

    // Invalid failureReason drops both failureReason and retryAt.
    const invalidReason = {
      ...session,
      lastTurn: {
        reason: 'failed' as const,
        endedAt: 10_000,
        failureReason: 'raw prompt injection',
        retryAt: 60_000,
      },
    }
    expect(parseSessionsFile({ sessions: [invalidReason] })).toEqual({
      version: 1,
      sessions: [{ ...session, lastTurn: { reason: 'failed', endedAt: 10_000 } }],
    })

    // Non-failed turns strip failureReason and retryAt.
    const completed = {
      ...session,
      lastTurn: {
        reason: 'end_turn' as const,
        endedAt: 10_000,
        failureReason: 'usage_limit',
        retryAt: 60_000,
      },
    }
    expect(parseSessionsFile({ sessions: [completed] })).toEqual({
      version: 1,
      sessions: [{ ...session, lastTurn: { reason: 'end_turn', endedAt: 10_000 } }],
    })
  })

  it('保留合法的已取消限额窗口签名，并兼容缺省或畸形数据', () => {
    const cancelledLimit = { window: 'five_hour', resetsAt: 1_800_000_000_000 }
    const withCancelled = { ...session, cancelledLimit }
    expect(parseSessionsFile({ sessions: [withCancelled] })).toEqual({
      version: 1,
      sessions: [withCancelled],
    })
    // 缺少 window、空 window、非数字或负数 resetsAt 等畸形字段均被安全丢弃，不影响整体加载。
    for (const invalid of [
      null,
      'five_hour',
      { window: '', resetsAt: 1_800_000_000_000 },
      { window: 'five_hour', resetsAt: null },
      { window: 'five_hour', resetsAt: -1 },
      { window: 'five_hour', resetsAt: 'soon' },
      { resetsAt: 1_800_000_000_000 },
    ]) {
      expect(parseSessionsFile({ sessions: [{ ...session, cancelledLimit: invalid }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }
  })

  it("keeps a session's opened pull requests and drops addresses that are not one", () => {
    const pullRequests = [
      'https://github.com/KettuAI/Kettu/pull/1',
      'https://github.com/KettuAI/website/pull/54',
    ]
    expect(parseSessionsFile({ sessions: [{ ...session, pullRequests }] })).toEqual({
      version: 1,
      sessions: [{ ...session, pullRequests }],
    })
    expect(
      parseSessionsFile({
        sessions: [
          {
            ...session,
            pullRequests: [
              pullRequests[0],
              'https://github.com/KettuAI/Kettu/issues/2',
              'file:///etc/passwd',
              7,
              pullRequests[0],
            ],
          },
        ],
      }),
    ).toEqual({ version: 1, sessions: [{ ...session, pullRequests: [pullRequests[0]] }] })
    expect(parseSessionsFile({ sessions: [{ ...session, pullRequests: 'x' }] })).toEqual({
      version: 1,
      sessions: [session],
    })
  })

  it('keeps dismissed GitHub references and drops invalid or duplicate entries', () => {
    const dismissedReferences = [
      'https://github.com/KettuAI/Kettu/pull/3059',
      'https://github.com/KettuAI/Kettu/issues/3028',
      'https://github.com/KettuAI/Kettu/stacks/12',
    ]
    expect(parseSessionsFile({ sessions: [{ ...session, dismissedReferences }] })).toEqual({
      version: 1,
      sessions: [{ ...session, dismissedReferences }],
    })
    expect(
      parseSessionsFile({
        sessions: [
          {
            ...session,
            dismissedReferences: [
              dismissedReferences[0],
              'https://github.com/kettuai/kettu/issues/3059',
              'https://example.com/KettuAI/Kettu/pull/1',
              'file:///etc/passwd',
              42,
            ],
          },
        ],
      }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, dismissedReferences: [dismissedReferences[0]] }],
    })
    expect(parseSessionsFile({ sessions: [{ ...session, dismissedReferences: 'x' }] })).toEqual({
      version: 1,
      sessions: [session],
    })
  })

  it('keeps whole session links, drops broken or repeated ones, and lets a link win a dismissal', () => {
    const issue = 'https://github.com/KettuAI/Kettu/issues/11770'
    const pull = 'https://github.com/KettuAI/android/pull/504'
    const links = [
      { url: issue, at: 5, by: 'user' },
      { url: pull, at: 6, by: 'agent' },
    ]
    expect(parseSessionsFile({ sessions: [{ ...session, links }] })).toEqual({
      version: 1,
      sessions: [{ ...session, links }],
    })
    expect(
      parseSessionsFile({
        sessions: [
          {
            ...session,
            links: [
              ...links,
              { url: 'https://github.com/kettuai/kettu/pull/11770', at: 7, by: 'user' },
              { url: 'https://github.com/KettuAI/Kettu/stacks/12', at: 7, by: 'user' },
              { url: 'https://github.com/KettuAI/Kettu/issues/011', at: 7, by: 'user' },
              { url: 'https://example.com/KettuAI/Kettu/issues/1', at: 7, by: 'user' },
              { url: 'https://github.com/KettuAI/Kettu/issues/2', at: 7, by: 'plugin' },
              { url: 'https://github.com/KettuAI/Kettu/issues/3', at: -1, by: 'user' },
              'https://github.com/KettuAI/Kettu/issues/4',
            ],
            dismissedReferences: [
              'https://github.com/kettuai/kettu/issues/504',
              'https://github.com/KettuAI/android/issues/504',
            ],
          },
        ],
      }),
    ).toEqual({
      version: 1,
      sessions: [
        {
          ...session,
          links,
          dismissedReferences: ['https://github.com/kettuai/kettu/issues/504'],
        },
      ],
    })
    expect(parseSessionsFile({ sessions: [{ ...session, links: 'x' }] })).toEqual({
      version: 1,
      sessions: [session],
    })
  })

  it('keeps the sub-sessions a session archived alone left in the list', () => {
    const archived: SessionRecord = { ...session, archivedAt: 3, leftSubSessions: ['c1', 'c2'] }
    expect(parseSessionsFile({ sessions: [archived] })).toEqual({
      version: 1,
      sessions: [archived],
    })
    expect(
      parseSessionsFile({ sessions: [{ ...archived, leftSubSessions: ['c1', '', 4, 'c1'] }] }),
    ).toEqual({ version: 1, sessions: [{ ...archived, leftSubSessions: ['c1'] }] })
    expect(parseSessionsFile({ sessions: [{ ...archived, leftSubSessions: 'c1' }] })).toEqual({
      version: 1,
      sessions: [{ ...session, archivedAt: 3 }],
    })
  })

  it('keeps project pinScope only on pinned project user sessions and sanitizes legacy/invalid values', () => {
    const projectPinned: SessionRecord = { ...session, pinnedAt: 10, pinScope: 'project' }
    expect(parseSessionsFile({ sessions: [projectPinned] })).toEqual({
      version: 1,
      sessions: [projectPinned],
    })
    // Global pin omits pinScope on disk, keeping legacy and new records identical.
    expect(
      parseSessionsFile({ sessions: [{ ...session, pinnedAt: 10, pinScope: 'global' }] }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, pinnedAt: 10 }],
    })
    // Legacy pinned records without pinScope stay valid.
    expect(parseSessionsFile({ sessions: [{ ...session, pinnedAt: 10 }] })).toEqual({
      version: 1,
      sessions: [{ ...session, pinnedAt: 10 }],
    })
    // Drops orphan pinScope without pinnedAt, unknown values, and non-user origins; keeps
    // project pinScope on pinned scratch user sessions so they can pin inside No project.
    expect(parseSessionsFile({ sessions: [{ ...session, pinScope: 'project' }] })).toEqual({
      version: 1,
      sessions: [session],
    })
    expect(
      parseSessionsFile({ sessions: [{ ...session, pinnedAt: 10, pinScope: 'bogus' }] }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, pinnedAt: 10 }],
    })
    expect(
      parseSessionsFile({
        sessions: [{ ...session, scratch: true, pinnedAt: 10, pinScope: 'project' }],
      }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, scratch: true, pinnedAt: 10, pinScope: 'project' }],
    })
    expect(
      parseSessionsFile({
        sessions: [{ ...session, origin: 'routine', pinnedAt: 10, pinScope: 'project' }],
      }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, origin: 'routine', pinnedAt: 10 }],
    })
  })

  it('heals persisted workflow step sessions whose origin drifted to user (#6237)', () => {
    const taskRef = {
      taskId: 't-step3',
      taskTitle: 'Ship release',
      stepId: 'verify',
      roundId: 'r-3',
      round: 3,
    }
    expect(
      parseSessionsFile({
        sessions: [
          { ...session, origin: 'user', task: taskRef, pinnedAt: 10, pinScope: 'project' },
        ],
      }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, origin: 'task', task: taskRef, pinnedAt: 10 }],
    })
  })

  it('keeps the agents that had a session before its current one', () => {
    const switched: SessionRecord = {
      ...session,
      agentId: 'codex',
      earlier: [
        { agentId: 'claude-code', acpSessionId: 'acp-0', configDir: '/cfg', endedAt: 'e7' },
        { agentId: 'codex', acpSessionId: '', endedAt: 'e12' },
      ],
      carry: { entryId: 'e20', fromTurn: 3, summarize: true, values: { model: 'gpt-5.5' } },
    }
    expect(parseSessionsFile({ sessions: [switched] })).toEqual({
      version: 1,
      sessions: [switched],
    })
    // A record that does not read drops itself, not the session; none left drops the list.
    const bad = { agentId: 'other', acpSessionId: 'x', endedAt: 'e1' }
    expect(
      parseSessionsFile({ sessions: [{ ...switched, earlier: [bad, ...switched.earlier!] }] }),
    ).toEqual({ version: 1, sessions: [switched] })
    expect(
      parseSessionsFile({
        sessions: [{ ...session, earlier: [{ ...bad, agentId: 'codex', endedAt: '' }] }],
      }),
    ).toEqual({ version: 1, sessions: [session] })
    expect(
      parseSessionsFile({ sessions: [{ ...session, carry: { entryId: 'e1', fromTurn: 0 } }] }),
    ).toEqual({ version: 1, sessions: [session] })
  })

  it('persists provider, null official, and legacy omission on EarlierAgent (#7195)', () => {
    const withProviders: SessionRecord = {
      ...session,
      agentId: 'codex',
      earlier: [
        {
          agentId: 'claude-code',
          acpSessionId: 'acp-provider',
          provider: {
            providerId: 'prov-a',
            model: 'claude-sonnet-4-6',
            protocol: 'anthropic',
          },
          endedAt: 'e2',
        },
        {
          agentId: 'claude-code',
          acpSessionId: 'acp-official',
          provider: null,
          endedAt: 'e4',
        },
        {
          agentId: 'codex',
          acpSessionId: 'acp-legacy',
          endedAt: 'e6',
        },
      ],
    }
    const parsed = parseSessionsFile({ sessions: [withProviders] })
    expect(parsed).toEqual({ version: 1, sessions: [withProviders] })
    if (typeof parsed === 'string') throw new Error(parsed)
    expect('provider' in parsed.sessions[0]!.earlier![2]!).toBe(false)

    // Malformed provider values on EarlierAgent are dropped without losing the entry.
    const malformed = parseSessionsFile({
      sessions: [
        {
          ...session,
          earlier: [
            {
              agentId: 'claude-code',
              acpSessionId: 'acp-bad-1',
              provider: { providerId: '', model: 'claude-sonnet-4-6' },
              endedAt: 'e1',
            },
            {
              agentId: 'claude-code',
              acpSessionId: 'acp-bad-2',
              provider: 'prov-a',
              endedAt: 'e2',
            },
          ],
        },
      ],
    })
    if (typeof malformed === 'string') throw new Error(malformed)
    expect(malformed.sessions[0]?.earlier).toEqual([
      { agentId: 'claude-code', acpSessionId: 'acp-bad-1', endedAt: 'e1' },
      { agentId: 'claude-code', acpSessionId: 'acp-bad-2', endedAt: 'e2' },
    ])
  })

  it("keeps a Bot's waiting message with its level and drops one without it", () => {
    const item = { id: 'q1', content: [{ type: 'text' as const, text: 'Check CI' }], at: 1 }
    const from = { sessionId: 'bot-main', title: 'Dev' }
    const bot = { id: 'b1', name: 'Dev', level: 'write' as const }
    const kept: SessionRecord = {
      ...session,
      pendingInterSession: [
        { ...item, from: { ...from, bot }, interSessionKind: 'directive' },
        { ...item, id: 'q2', from, interSessionKind: 'notification' },
      ],
      botTurnRestore: { optionId: 'mode', value: 'bypassPermissions', applied: 'default' },
    }
    expect(parseSessionsFile({ sessions: [kept] })).toEqual({ version: 1, sessions: [kept] })
    // Invalid interSessionKind values are stripped on load while valid entries remain intact.
    expect(
      parseSessionsFile({
        sessions: [
          {
            ...session,
            pendingInterSession: [
              { ...item, from, interSessionKind: 'unknown' },
              { ...item, from: { ...from, bot: { id: 'b1', name: 'Dev' } } },
            ],
          },
        ],
      }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, pendingInterSession: [{ ...item, from }] }],
    })
  })

  it('keeps who queued a prompt and whether they asked for no report of its turn', () => {
    const from = { sessionId: 's-parent', title: 'Build login' }
    const item = { id: 'q1', content: [{ type: 'text' as const, text: 'Review it' }], at: 1 }
    const queued: SessionRecord = {
      ...session,
      queue: [
        { ...item, from },
        { ...item, id: 'q2', from: { ...from, report: false } },
      ],
    }
    expect(parseSessionsFile({ sessions: [queued] })).toEqual({ version: 1, sessions: [queued] })
    // Only false is kept: a report is the default.
    expect(
      parseSessionsFile({
        sessions: [{ ...session, queue: [{ ...item, from: { ...from, report: 'no' } }] }],
      }),
    ).toEqual({ version: 1, sessions: [{ ...session, queue: [{ ...item, from }] }] })
  })

  it('keeps completion report metadata on queued prompts, including legacy and sanitized forms', () => {
    const item = { id: 'q1', content: [{ type: 'text' as const, text: 'Kettu: report' }], at: 100 }
    const withRound = {
      ...item,
      from: {
        sessionId: 's-child',
        title: 'Child task',
        ended: {
          agent: 'Codex',
          stopReason: 'end_turn' as const,
          round: 2,
          completedAt: 1_764_200_000_000,
          entryId: 'e5',
          pos: 4,
        },
      },
    }
    const legacy = {
      ...item,
      id: 'q2',
      from: {
        sessionId: 's-legacy',
        title: 'Legacy child',
        ended: { agent: 'Claude Code', stopReason: null },
      },
    }
    const malformed = {
      ...item,
      id: 'q3',
      from: {
        sessionId: 's-dirty',
        title: 'Dirty child',
        ended: {
          agent: 'Codex',
          stopReason: 'cancelled',
          round: 0,
          completedAt: -5,
          entryId: '',
          pos: -1,
        },
      },
    }
    expect(
      parseSessionsFile({
        sessions: [{ ...session, queue: [withRound, legacy, malformed as never] }],
      }),
    ).toEqual({
      version: 1,
      sessions: [
        {
          ...session,
          queue: [
            withRound,
            legacy,
            {
              ...item,
              id: 'q3',
              from: {
                sessionId: 's-dirty',
                title: 'Dirty child',
                ended: { agent: 'Codex', stopReason: 'cancelled' },
              },
            },
          ],
        },
      ],
    })
  })

  it("keeps a queued message's comment summary, dropping one that does not read", () => {
    const item = { id: 'q1', content: [{ type: 'text' as const, text: '> a\n\nb' }], at: 1 }
    const queued: SessionRecord = {
      ...session,
      queue: [{ ...item, comments: { count: 2, text: 'Looks good' } }],
    }
    expect(parseSessionsFile({ sessions: [queued] })).toEqual({ version: 1, sessions: [queued] })
    expect(
      parseSessionsFile({
        sessions: [{ ...session, queue: [{ ...item, comments: { count: '2', text: 'x' } }] }],
      }),
    ).toEqual({ version: 1, sessions: [{ ...session, queue: [item] }] })
  })

  it("keeps a session's worktree and never lets an unreadable one fall back to the project", () => {
    const worktree = {
      path: '/repo-worktrees/kettu-fix-login-1a2b3c',
      branch: 'kettu/fix-login',
      base: 'main',
      baseOid: 'a'.repeat(40),
    }
    const inWorktree = { ...session, worktree }
    expect(parseSessionsFile({ sessions: [inWorktree] })).toEqual({
      version: 1,
      sessions: [inWorktree],
    })
    const removed = { ...session, worktree: { ...worktree, removed: 'worktree' } }
    expect(parseSessionsFile({ sessions: [removed] })).toEqual({ version: 1, sessions: [removed] })
    const pending = { ...session, worktree: { ...worktree, pending: true } }
    expect(parseSessionsFile({ sessions: [pending] })).toEqual({ version: 1, sessions: [pending] })
    // An older record without the field works in its project's folder, as before.
    expect(parseSessionsFile({ sessions: [session] })).toEqual({ version: 1, sessions: [session] })
    const unreadable = {
      ...session,
      worktree: { path: '', branch: '', base: '', baseOid: '', removed: 'branch' },
    }
    for (const bad of [
      'x',
      null,
      { ...worktree, path: '' },
      { ...worktree, branch: 7 },
      { ...worktree, baseOid: 'HEAD' },
      { ...worktree, removed: 'all' },
    ]) {
      expect(parseSessionsFile({ sessions: [{ ...session, worktree: bad }] })).toEqual({
        version: 1,
        sessions: [unreadable],
      })
    }
  })

  it('keeps the worktree an agent made for a subagent and drops one that does not read', () => {
    const agentWorktree = { path: '/repo/.claude/worktrees/a', branch: 'worktree-a' }
    expect(parseSessionsFile({ sessions: [{ ...session, agentWorktree }] })).toEqual({
      version: 1,
      sessions: [{ ...session, agentWorktree }],
    })
    expect(
      parseSessionsFile({ sessions: [{ ...session, agentWorktree: { path: '/x', branch: 3 } }] }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, agentWorktree: { path: '/x', branch: null } }],
    })
    expect(parseSessionsFile({ sessions: [{ ...session, agentWorktree: { path: '' } }] })).toEqual({
      version: 1,
      sessions: [session],
    })
  })

  it('keeps multi-folder snapshots on session records and omits single-folder or malformed values', () => {
    const multi = { ...session, folders: ['/repo', '/repo/api', '/code/cloud', '/repo'] }
    expect(parseSessionsFile({ sessions: [multi] })).toEqual({
      version: 1,
      sessions: [{ ...session, folders: ['/repo', '/repo/api', '/code/cloud'] }],
    })
    for (const omitted of [['/repo'], [], [''], 'not-a-list', null]) {
      expect(parseSessionsFile({ sessions: [{ ...session, folders: omitted }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }
  })

  it("keeps which agent session was handed Kettu's memory, and drops one that does not read", () => {
    const sent = { ...session, memorySentTo: 'acp-1' }
    expect(parseSessionsFile({ sessions: [sent] })).toEqual({ version: 1, sessions: [sent] })
    for (const memorySentTo of ['', 3, null]) {
      expect(parseSessionsFile({ sessions: [{ ...session, memorySentTo }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }
  })

  it("keeps which agent session got Kettu's guide and memory in its system prompt", () => {
    const sent = { ...session, systemPromptSentTo: 'acp-1' }
    expect(parseSessionsFile({ sessions: [sent] })).toEqual({ version: 1, sessions: [sent] })
    for (const systemPromptSentTo of ['', 3, null]) {
      expect(parseSessionsFile({ sessions: [{ ...session, systemPromptSentTo }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }
  })

  it('保留有效的静态提示词前缀快照并丢弃损坏数据 (#4502)', () => {
    const fullSnapshot = {
      acpSessionId: 'acp-1',
      memory: { text: '<kettu-memory>v1</kettu-memory>' },
      botContext: '<kettu-bot-context>v1</kettu-bot-context>',
      systemPromptAppend: '<kettu-guide>v1</kettu-guide>',
    }
    expect(
      parseSessionsFile({ sessions: [{ ...session, promptPrefixSnapshot: fullSnapshot }] }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, promptPrefixSnapshot: fullSnapshot }],
    })

    const nullFieldsSnapshot = {
      acpSessionId: 'acp-2',
      memory: null,
      botContext: null,
    }
    expect(
      parseSessionsFile({ sessions: [{ ...session, promptPrefixSnapshot: nullFieldsSnapshot }] }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, promptPrefixSnapshot: nullFieldsSnapshot }],
    })

    for (const bad of [
      null,
      'invalid',
      { acpSessionId: '', memory: null, botContext: null },
      { acpSessionId: 'acp-1', memory: 'not-object', botContext: null },
      { acpSessionId: 'acp-1', memory: { text: 123 }, botContext: null },
      { acpSessionId: 'acp-1', memory: null, botContext: 42 },
      { acpSessionId: 'acp-1', memory: null, botContext: null, systemPromptAppend: 123 },
    ]) {
      expect(parseSessionsFile({ sessions: [{ ...session, promptPrefixSnapshot: bad }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }
  })

  it('keeps valid externalized prompt prefix refs and drops malformed values', () => {
    const ref = { acpSessionId: 'acp-1', hash: 'a'.repeat(64) }
    expect(parseSessionsFile({ sessions: [{ ...session, promptPrefixRef: ref }] })).toEqual({
      version: 1,
      sessions: [{ ...session, promptPrefixRef: ref }],
    })

    for (const bad of [
      null,
      'invalid',
      { acpSessionId: '', hash: 'a'.repeat(64) },
      { acpSessionId: 'acp-1', hash: '' },
      { acpSessionId: 'acp-1', hash: 'a'.repeat(63) },
      { acpSessionId: 'acp-1', hash: 'a'.repeat(65) },
      { acpSessionId: 'acp-1', hash: 'A'.repeat(64) },
      { acpSessionId: 'acp-1', hash: '../' + 'a'.repeat(61) },
      { acpSessionId: 'acp-1', hash: 123 },
    ]) {
      expect(parseSessionsFile({ sessions: [{ ...session, promptPrefixRef: bad }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }
  })

  it('keeps valid persisted suggestion routes and drops invalid values', () => {
    for (const suggestRoute of ['marker', 'tool', 'fork', 'off'] as const) {
      const saved = { ...session, suggestRoute }
      expect(parseSessionsFile({ sessions: [saved] })).toEqual({ version: 1, sessions: [saved] })
    }
    for (const suggestRoute of ['', 'unknown', 42, null]) {
      expect(parseSessionsFile({ sessions: [{ ...session, suggestRoute }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }
  })

  it('keeps how a session last ran outside Kettu, and drops what does not read', () => {
    const taken = {
      ...session,
      outside: { model: 'claude-opus-5-5[1m]', effort: 'xhigh', fast: false, mode: 'auto' },
      instructionsAhead: true,
    }
    expect(parseSessionsFile({ sessions: [taken] })).toEqual({ version: 1, sessions: [taken] })
    expect(
      parseSessionsFile({
        sessions: [
          { ...session, outside: { model: '', effort: 3, fast: 'no' }, instructionsAhead: 1 },
        ],
      }),
    ).toEqual({ version: 1, sessions: [session] })
    expect(
      parseSessionsFile({ sessions: [{ ...session, outside: { effort: 'high', extra: 'x' } }] }),
    ).toEqual({ version: 1, sessions: [{ ...session, outside: { effort: 'high' } }] })
  })

  it('keeps the skills and servers commands added to a session, and drops what does not read', () => {
    const added = { ...session, commandTools: { skills: ['code-review'], mcp: ['github'] } }
    expect(parseSessionsFile({ sessions: [added] })).toEqual({ version: 1, sessions: [added] })
    expect(
      parseSessionsFile({
        sessions: [{ ...session, commandTools: { skills: ['a', '', 3], mcp: 'github' } }],
      }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, commandTools: { skills: ['a'], mcp: [] } }],
    })
    for (const commandTools of [null, 'x', { skills: [], mcp: [] }]) {
      expect(parseSessionsFile({ sessions: [{ ...session, commandTools }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }
  })

  it('keeps the role a session started as, whole, and drops what does not read', () => {
    const role = { name: 'reviewer', title: 'Reviewer', instructions: 'Review it.' }
    expect(parseSessionsFile({ sessions: [{ ...session, role }] })).toEqual({
      version: 1,
      sessions: [{ ...session, role }],
    })
    for (const bad of [
      null,
      'x',
      { ...role, name: '' },
      { ...role, instructions: '  ' },
      { ...role, title: 3 },
    ]) {
      expect(parseSessionsFile({ sessions: [{ ...session, role: bad }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }
  })

  it('keeps the last outside message its thread holds, and drops what does not read', () => {
    const taken = { ...session, outsideTail: 'uuid-1' }
    expect(parseSessionsFile({ sessions: [taken] })).toEqual({ version: 1, sessions: [taken] })
    for (const outsideTail of ['', 3, null]) {
      expect(parseSessionsFile({ sessions: [{ ...session, outsideTail }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }
  })

  it('keeps persisted session config values and drops malformed entries', () => {
    const saved = {
      ...session,
      config: { mode: 'auto', model: 'opus', effort: 'high', fast: true },
    }
    expect(parseSessionsFile({ sessions: [saved] })).toEqual({ version: 1, sessions: [saved] })
    expect(
      parseSessionsFile({
        sessions: [
          {
            ...session,
            config: { mode: 'auto', fast: false, '': 'empty', badNum: 3, badObj: { x: 1 } },
          },
        ],
      }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, config: { mode: 'auto', fast: false } }],
    })
    for (const config of [null, 'auto', ['auto'], {}, { bad: 1 }]) {
      expect(parseSessionsFile({ sessions: [{ ...session, config }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }

    // Persisted stepAllowedPaths normalizes valid relative paths, drops invalid ones, and stays omitted when empty.
    expect(
      parseSessionsFile({
        sessions: [
          {
            ...session,
            stepAllowedPaths: [
              './docs/guide.md',
              'docs\\sub\\',
              'docs/guide.md',
              '../escape.ts',
              '/etc/passwd',
              '',
              42,
            ],
          },
        ],
      }),
    ).toEqual({
      version: 1,
      sessions: [{ ...session, stepAllowedPaths: ['docs/guide.md', 'docs/sub/'] }],
    })
    for (const stepAllowedPaths of [null, 'docs/guide.md', [], ['../escape.ts', '/abs']]) {
      expect(parseSessionsFile({ sessions: [{ ...session, stepAllowedPaths }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }
  })

  it("keeps a project's worktree settings key by key", () => {
    const project = { path: '/repo', name: 'repo', addedAt: 1, lastOpenedAt: 2 }
    const worktree = {
      branchTemplate: '{type}/{issue}-{slug}',
      copy: ['.env', '.claude/settings.local.json'],
      setup: 'pnpm install',
      waitForSetup: false,
    }
    expect(parseProjectsFile({ projects: [{ ...project, worktree }] })).toEqual({
      version: 1,
      projects: [{ ...project, worktree }],
    })
    expect(
      parseProjectsFile({
        projects: [
          { ...project, worktree: { branchTemplate: 3, copy: ['.env', 4, ''], setup: null } },
        ],
      }),
    ).toEqual({ version: 1, projects: [{ ...project, worktree: { copy: ['.env'], setup: null } }] })
    expect(parseProjectsFile({ projects: [{ ...project, worktree: 'x' }] })).toEqual({
      version: 1,
      projects: [project],
    })
  })

  it('round-trips the routines file', async () => {
    const routine = {
      id: 'r-0123456789ab',
      name: 'Morning briefing',
      prompt: 'Summarize the open pull requests',
      agentId: 'fake-agent' as const,
      projectPath: null,
      options: [],
      trigger: {
        kind: 'schedule' as const,
        schedule: { kind: 'weekly' as const, days: [1], time: '09:00' },
      },
      scope: { level: 'read' as const, web: false },
      timeLimitMinutes: 60 as const,
      keptRunSessions: 50 as const,
      enabled: true,
      createdAt: 1,
      updatedAt: 2,
      checkedThrough: 3,
    }
    const store = routinesFile(dir, log)
    expect(store.file).toBe(path.join(dir, 'state', 'routines.json'))
    store.save({ version: 1, routines: [routine] })
    await store.flush()
    expect(await routinesFile(dir, log).load()).toEqual({ version: 1, routines: [routine] })

    // Only a one-time routine that is on owes a run; a wait that does not read is left out.
    const owed = { for: 'plan_limit' as const, at: 3 }
    const once = {
      ...routine,
      trigger: {
        kind: 'schedule' as const,
        schedule: { kind: 'once' as const, at: '2026-11-25T12:01' },
      },
    }
    expect(
      parseRoutinesFile({
        routines: [
          { ...once, waiting: owed },
          { ...once, waiting: { for: 'rain', at: 3 } },
          { ...once, enabled: false, waiting: owed },
          { ...routine, waiting: owed },
        ],
      }),
    ).toEqual({
      version: 1,
      routines: [{ ...once, waiting: owed }, once, { ...once, enabled: false }, routine],
    })

    // A routine saved before the setting existed keeps the sessions of its latest 100 runs.
    const older = Object.fromEntries(
      Object.entries(routine).filter(([key]) => key !== 'keptRunSessions'),
    )
    expect(parseRoutinesFile({ routines: [older] })).toEqual({
      version: 1,
      routines: [{ ...routine, keptRunSessions: 100 }],
    })
    // Keeping all is a mark beside the largest number, since versions before 0.1.98 refuse the
    // whole file for another one. A number another computer chose waits beside the one in effect.
    const all = { ...routine, keptRunSessions: 200, keepAllRunSessions: true }
    const waiting = { ...routine, keptRunSessions: 100, waitingKeptRunSessions: 10 }
    expect(parseRoutinesFile({ routines: [all, waiting] })).toEqual({
      version: 1,
      routines: [all, waiting],
    })
    expect(
      parseRoutinesFile({
        routines: [{ ...routine, keepAllRunSessions: 'yes', waitingKeptRunSessions: 30 }],
      }),
    ).toEqual({ version: 1, routines: [routine] })
    expect(parseRoutinesFile({ routines: [{ ...routine, keptRunSessions: 30 }] })).toBe(
      'routine 0 is malformed',
    )

    // Optional botId persists when non-empty and is omitted when null or empty.
    const withBot = { ...routine, botId: 'bot-1' }
    store.save({ version: 1, routines: [withBot] })
    await store.flush()
    expect(await routinesFile(dir, log).load()).toEqual({ version: 1, routines: [withBot] })
    expect(parseRoutinesFile({ routines: [{ ...routine, botId: null }] })).toEqual({
      version: 1,
      routines: [routine],
    })
    expect(parseRoutinesFile({ routines: [{ ...routine, botId: '' }] })).toEqual({
      version: 1,
      routines: [routine],
    })

    // The chat its results go to is kept whole, and one that names no chat sends nowhere.
    const deliverTo = {
      botId: 'bot-1',
      channelKey: 'plugin:chat:main',
      chatId: 'dm-1',
      direct: true,
      channelTitle: 'Chat',
      chatTitle: null,
    }
    const delivering = { ...withBot, deliverTo }
    expect(parseRoutinesFile({ routines: [delivering] })).toEqual({
      version: 1,
      routines: [delivering],
    })
    const broken = { ...withBot, deliverTo: { ...deliverTo, chatId: '' } }
    expect(parseRoutinesFile({ routines: [broken] })).toEqual({ version: 1, routines: [withBot] })

    // Optional inheritBotAgent persists only when true; false is omitted and non-booleans fail.
    const inheriting = { ...routine, botId: 'bot-1', inheritBotAgent: true }
    store.save({ version: 1, routines: [inheriting] })
    await store.flush()
    expect(await routinesFile(dir, log).load()).toEqual({ version: 1, routines: [inheriting] })
    expect(
      parseRoutinesFile({ routines: [{ ...routine, botId: 'bot-1', inheritBotAgent: false }] }),
    ).toEqual({
      version: 1,
      routines: [withBot],
    })
    expect(parseRoutinesFile({ routines: [{ ...routine, inheritBotAgent: 'yes' }] })).toBe(
      'routine 0 is malformed',
    )

    // 额外可读文件夹：非空数组持久化，空数组省略，非法值判为文件损坏。
    const withRoots = { ...routine, readRoots: ['/extra/docs', '/extra/notes'] }
    store.save({ version: 1, routines: [withRoots] })
    await store.flush()
    expect(await routinesFile(dir, log).load()).toEqual({ version: 1, routines: [withRoots] })
    expect(parseRoutinesFile({ routines: [{ ...routine, readRoots: [] }] })).toEqual({
      version: 1,
      routines: [routine],
    })
    expect(parseRoutinesFile({ routines: [{ ...routine, readRoots: ['/ok', ''] }] })).toBe(
      'routine 0 is malformed',
    )
    expect(parseRoutinesFile({ routines: [{ ...routine, readRoots: '/not-array' }] })).toBe(
      'routine 0 is malformed',
    )

    // Optional reportPolicy persists non-default values, normalizes 'always' to omitted, and rejects invalid values.
    const withOnError = { ...routine, reportPolicy: 'on_error' as const }
    store.save({ version: 1, routines: [withOnError] })
    await store.flush()
    expect(await routinesFile(dir, log).load()).toEqual({ version: 1, routines: [withOnError] })
    const withNever = { ...routine, reportPolicy: 'never' as const }
    store.save({ version: 1, routines: [withNever] })
    await store.flush()
    expect(await routinesFile(dir, log).load()).toEqual({ version: 1, routines: [withNever] })
    expect(parseRoutinesFile({ routines: [{ ...routine, reportPolicy: 'always' }] })).toEqual({
      version: 1,
      routines: [routine],
    })
    expect(parseRoutinesFile({ routines: [{ ...routine, reportPolicy: 'silent' }] })).toBe(
      'routine 0 is malformed',
    )
    expect(parseRoutinesFile({ routines: [{ ...routine, reportPolicy: null }] })).toBe(
      'routine 0 is malformed',
    )
  })

  it('validates projects', async () => {
    const project = { path: '/repo', name: 'repo', addedAt: 1, lastOpenedAt: 2 }
    expect(parseProjectsFile({ projects: [project] })).toEqual({ version: 1, projects: [project] })
    expect(
      parseProjectsFile({
        projects: [
          {
            ...project,
            ignoreRepositories: ['vendor/pkg', '', 'vendor/pkg', 42],
            rememberedRepositories: ['packages/nested/deep', '', 'packages/nested/deep', null],
          },
        ],
      }),
    ).toEqual({
      version: 1,
      projects: [
        {
          ...project,
          ignoreRepositories: ['vendor/pkg'],
          rememberedRepositories: ['packages/nested/deep'],
        },
      ],
    })
    expect(parseProjectsFile({ projects: [], followedMoves: ['a', 1, 'b'] })).toEqual({
      version: 1,
      projects: [],
      followedMoves: ['a', 'b'],
    })
    expect(parseProjectsFile({ projects: [{ ...project, addedAt: -1 }] })).toBe(
      'project 0 is malformed',
    )
    const store = projectsFile(dir, log)
    expect(store.file).toBe(path.join(dir, 'state', 'projects.json'))
  })

  it('keeps project pins across loads and ignores invalid stored pin times', async () => {
    const project = { path: '/repo', name: 'repo', addedAt: 1, lastOpenedAt: 2 }
    const file = projectsFile(dir, log)
    file.save({ version: 1, projects: [project] })
    await file.flush()
    const registry = (time: number) =>
      new Projects({
        file: projectsFile(dir, log),
        platform: 'linux',
        now: () => time,
        isDirectory: async () => false,
      })

    const first = registry(3)
    await first.load()
    expect(first.list()).toEqual([
      {
        path: '/repo',
        name: 'repo',
        missing: true,
        lastOpenedAt: 2,
        pinnedAt: null,
        archivedAt: null,
        order: null,
        sessionSort: 'activity',
      },
    ])
    first.pin(first.match('/repo'), true)
    await first.flush()

    const next = registry(4)
    await next.load()
    next.pin(next.match('/repo'), true)
    next.touch(next.match('/repo'))
    expect(next.list()[0]).toMatchObject({ pinnedAt: 3, lastOpenedAt: 4 })
    next.pin(next.match('/repo'), false)
    await next.flush()
    expect((await projectsFile(dir, log).load()).projects).toEqual([
      { ...project, lastOpenedAt: 4 },
    ])
    expect(parseProjectsFile({ projects: [{ ...project, pinnedAt: -1 }] })).toEqual({
      version: 1,
      projects: [project],
    })
  })

  it('persists project archive state, clears pin on archive, and unarchives on restore or re-add', async () => {
    let time = 10
    const registry = () =>
      new Projects({
        file: projectsFile(dir, log),
        platform: 'linux',
        now: () => time,
        realpath: async (value) => value,
        isDirectory: async () => true,
      })

    const first = registry()
    await first.load()
    await first.add('/work/repo')
    await first.update(first.matchPrimary('/work/repo'), {
      name: 'My Repo',
      folders: ['/work/repo', '/work/repo-docs'],
    })
    first.pin(first.matchPrimary('/work/repo'), true)
    expect(first.list()[0]).toMatchObject({ pinnedAt: 10, archivedAt: null })

    time = 25
    const archived = first.archive(first.matchPrimary('/work/repo'))
    expect(archived).toMatchObject({
      path: '/work/repo',
      name: 'My Repo',
      customName: true,
      folders: ['/work/repo', '/work/repo-docs'],
      pinnedAt: null,
      archivedAt: 25,
    })
    // Pinning an archived project is ignored while it stays archived.
    first.pin(first.matchPrimary('/work/repo'), true)
    expect(first.list()[0]?.pinnedAt).toBeNull()
    await first.flush()

    const reloaded = registry()
    await reloaded.load()
    expect(reloaded.list()[0]).toMatchObject({
      path: '/work/repo',
      name: 'My Repo',
      folders: ['/work/repo', '/work/repo-docs'],
      pinnedAt: null,
      archivedAt: 25,
    })

    // Unarchiving clears archivedAt and updates lastOpenedAt while preserving settings.
    time = 40
    const restored = reloaded.unarchive(reloaded.matchPrimary('/work/repo'))
    expect(restored).toMatchObject({
      path: '/work/repo',
      name: 'My Repo',
      archivedAt: null,
      lastOpenedAt: 40,
    })
    await reloaded.flush()
    expect((await projectsFile(dir, log).load()).projects[0]?.archivedAt).toBeUndefined()

    // Re-adding an archived project (via primary or extra folder) automatically unarchives it.
    time = 50
    reloaded.archive(reloaded.matchPrimary('/work/repo'))
    time = 60
    const reopened = await reloaded.add('/work/repo-docs')
    expect(reopened).toMatchObject({
      path: '/work/repo',
      name: 'My Repo',
      archivedAt: null,
      lastOpenedAt: 60,
    })

    // Invalid archivedAt values are dropped cleanly without corrupting projects.json.
    const base = { path: '/repo', name: 'repo', addedAt: 1, lastOpenedAt: 2 }
    for (const bad of [-1, 'later', null, Number.NaN]) {
      expect(parseProjectsFile({ projects: [{ ...base, archivedAt: bad }] })).toEqual({
        version: 1,
        projects: [base],
      })
    }
    expect(parseProjectsFile({ projects: [{ ...base, archivedAt: 123 }] })).toEqual({
      version: 1,
      projects: [{ ...base, archivedAt: 123 }],
    })
  })

  it('keeps the order the user moved projects into, with later projects at the end', async () => {
    const at = (name: string, lastOpenedAt: number) => ({
      path: `/${name}`,
      name,
      addedAt: 1,
      lastOpenedAt,
    })
    const file = projectsFile(dir, log)
    file.save({ version: 1, projects: [at('a', 2), at('b', 4), at('c', 3)] })
    await file.flush()
    let time = 10
    const registry = () =>
      new Projects({
        file: projectsFile(dir, log),
        platform: 'linux',
        now: () => time,
        realpath: async (value) => value,
        isDirectory: async () => true,
      })
    const paths = (projects: Projects) => projects.list().map((project) => project.path)

    const first = registry()
    await first.load()
    // Until a project is moved, the latest opened comes first, and opening one moves it up.
    expect(paths(first)).toEqual(['/b', '/c', '/a'])
    expect(first.list().every((project) => project.order === null)).toBe(true)
    first.touch(first.match('/a'))
    expect(paths(first)).toEqual(['/a', '/b', '/c'])

    const heard: string[][] = []
    first.onChange((projects) => heard.push(projects.map((project) => project.path)))
    first.move(first.match('/a'), null)
    expect(heard).toEqual([['/b', '/c', '/a']])
    first.move(first.match('/c'), first.match('/b'))
    expect(paths(first)).toEqual(['/c', '/b', '/a'])
    // Once moved, opening a project keeps its place and a new one goes to the end.
    time = 20
    first.touch(first.match('/a'))
    await first.add('/d')
    await first.add('/b')
    expect(paths(first)).toEqual(['/c', '/b', '/a', '/d'])
    expect(first.list().map((project) => project.order)).toEqual([0, 1, 2, 3])
    first.remove(first.match('/b'))
    first.move(first.match('/d'), first.match('/c'))
    await first.flush()

    const next = registry()
    await next.load()
    expect(paths(next)).toEqual(['/d', '/c', '/a'])

    // A path the host does not list, or the project itself as its own neighbour, is refused.
    expect(() => next.move(next.match('/elsewhere'), null)).toThrow(/No project/)
    expect(() => next.move(next.match('/a'), next.match('/elsewhere'))).toThrow(/No project/)
    expect(() => next.move(next.match('/a'), next.match('/a'))).toThrow(/itself/)
    expect(paths(next)).toEqual(['/d', '/c', '/a'])

    // A stored order that is not a whole number at or above zero is dropped.
    for (const order of [-1, 1.5, '1', null]) {
      expect(parseProjectsFile({ projects: [{ ...at('a', 2), order }] })).toEqual({
        version: 1,
        projects: [at('a', 2)],
      })
    }
    expect(parseProjectsFile({ projects: [{ ...at('a', 2), order: 3 }] })).toEqual({
      version: 1,
      projects: [{ ...at('a', 2), order: 3 }],
    })
  })

  it('keeps the No project pin across loads, apart from the projects', async () => {
    const project = { path: '/repo', name: 'repo', addedAt: 1, lastOpenedAt: 2 }
    const file = projectsFile(dir, log)
    file.save({ version: 1, projects: [project] })
    await file.flush()
    const registry = (time: number) =>
      new Projects({
        file: projectsFile(dir, log),
        platform: 'linux',
        now: () => time,
        isDirectory: async () => true,
      })

    const first = registry(3)
    await first.load()
    expect(first.noProject()).toEqual({
      pinnedAt: null,
      sidebarPins: true,
      sessionSort: 'activity',
      pinnedSessionSort: 'pin',
      pinnedProjectSort: 'custom',
      pinnedProjectOrder: null,
    })
    const heard: unknown[] = []
    first.onChange((_, noProject) => heard.push(noProject))
    first.pinNoProject(true)
    first.pinNoProject(true)
    expect(heard).toEqual([
      {
        pinnedAt: 3,
        sidebarPins: true,
        sessionSort: 'activity',
        pinnedSessionSort: 'pin',
        pinnedProjectSort: 'custom',
        pinnedProjectOrder: null,
      },
    ])
    await first.flush()

    const next = registry(4)
    await next.load()
    expect(next.noProject()).toEqual({
      pinnedAt: 3,
      sidebarPins: true,
      sessionSort: 'activity',
      pinnedSessionSort: 'pin',
      pinnedProjectSort: 'custom',
      pinnedProjectOrder: null,
    })
    expect(next.list()[0]).toMatchObject({ path: '/repo', pinnedAt: null })
    next.pinNoProject(false)
    await next.flush()
    expect(await projectsFile(dir, log).load()).toEqual({ version: 1, projects: [project] })
    expect(parseProjectsFile({ projects: [], noProjectPinnedAt: 'soon' })).toEqual({
      version: 1,
      projects: [],
    })
  })

  it('exposes lastActivityAt from activity lookup and broadcasts only when timestamps change (#6076)', async () => {
    const file = projectsFile(dir, log)
    file.save({
      version: 1,
      projects: [
        { path: '/active', name: 'active', addedAt: 1, lastOpenedAt: 2 },
        { path: '/empty', name: 'empty', addedAt: 1, lastOpenedAt: 1 },
      ],
    })
    await file.flush()

    const projects = new Projects({
      file: projectsFile(dir, log),
      platform: 'linux',
      now: () => 100,
      isDirectory: async () => true,
    })
    await projects.load()

    let activeAt = 5000
    const scratchAt = 3000
    projects.setActivityLookup(() => ({
      byProject: new Map([['/active', activeAt]]),
      noProject: scratchAt,
    }))

    expect(projects.list().find((p) => p.path === '/active')?.lastActivityAt).toBe(5000)
    expect(projects.list().find((p) => p.path === '/empty')?.lastActivityAt).toBeUndefined()
    expect(projects.noProject().lastActivityAt).toBe(3000)

    const changes: Array<{ activeAt?: number; scratchAt?: number }> = []
    projects.onChange((list, noProject) => {
      changes.push({
        activeAt: list.find((p) => p.path === '/active')?.lastActivityAt,
        scratchAt: noProject.lastActivityAt,
      })
    })

    // Unchanged timestamps (e.g. archiving an old session) emit no redundant broadcast.
    projects.refreshActivity()
    expect(changes).toEqual([])

    // Updated timestamp (e.g. archiving a newly finished session) emits once.
    activeAt = 9000
    projects.refreshActivity()
    expect(changes).toEqual([{ activeAt: 9000, scratchAt: 3000 }])
  })

  it('persists per-project, No project, and Pinned session sort modes and custom order across reloads', async () => {
    const project = { path: '/repo', name: 'repo', addedAt: 1, lastOpenedAt: 2 }
    const file = projectsFile(dir, log)
    file.save({ version: 1, projects: [project] })
    await file.flush()
    const makeRegistry = () =>
      new Projects({
        file: projectsFile(dir, log),
        platform: 'linux',
        now: () => 10,
        isDirectory: async () => true,
      })

    const first = makeRegistry()
    await first.load()
    const record = first.matchPrimary('/repo')
    first.setSessionSort(record, 'custom', ['s3', 's1', 's2', 's1'])
    first.setNoProjectSessionSort('created', ['np2', 'np1'])
    first.setPinnedSessionSort('custom', ['p2', 'p1'])
    await first.flush()

    const reloaded = makeRegistry()
    await reloaded.load()
    expect(reloaded.list()[0]).toMatchObject({
      path: '/repo',
      sessionSort: 'custom',
      sessionOrder: ['s3', 's1', 's2'],
    })
    expect(reloaded.noProject()).toEqual({
      pinnedAt: null,
      sidebarPins: true,
      sessionSort: 'created',
      sessionOrder: ['np2', 'np1'],
      pinnedSessionSort: 'custom',
      pinnedSessionOrder: ['p2', 'p1'],
      pinnedProjectSort: 'custom',
      pinnedProjectOrder: null,
    })

    // Switching back to default sort keeps the saved custom order so returning to custom restores it.
    reloaded.setSessionSort(reloaded.matchPrimary('/repo'), 'activity')
    reloaded.setPinnedSessionSort('pin')
    await reloaded.flush()

    const third = makeRegistry()
    await third.load()
    expect(third.list()[0]).toMatchObject({
      sessionSort: 'activity',
      sessionOrder: ['s3', 's1', 's2'],
    })
    expect(third.noProject()).toMatchObject({
      pinnedSessionSort: 'pin',
      pinnedSessionOrder: ['p2', 'p1'],
    })

    // Invalid or malformed sort fields in projects.json are ignored safely.
    expect(
      parseProjectsFile({
        projects: [
          {
            ...project,
            pinnedAt: 50,
            pinScope: 'unknown-future-scope',
            sessionSort: 'pin',
            sessionOrder: ['a', '', 123, 'a', 'b'],
          },
        ],
        noProjectSessionSort: 'unknown',
        pinnedSessionSort: 'bogus',
        pinnedSessionOrder: ['x', '', 'x'],
      }),
    ).toEqual({
      version: 1,
      projects: [{ ...project, pinnedAt: 50, sessionOrder: ['a', 'b'] }],
      pinnedSessionOrder: ['x'],
    })
  })

  it('persists custom pinned project order, appends new pins at end, and prunes unpinned/archived/removed projects', async () => {
    const at = (name: string) => ({ path: `/${name}`, name, addedAt: 1, lastOpenedAt: 2 })
    const file = projectsFile(dir, log)
    file.save({ version: 1, projects: [at('a'), at('b'), at('c'), at('d')] })
    await file.flush()
    let time = 10
    const makeRegistry = (platform: 'linux' | 'win32' = 'linux') =>
      new Projects({
        file: projectsFile(dir, log),
        platform,
        now: () => time++,
        isDirectory: async () => true,
      })

    const first = makeRegistry()
    await first.load()
    expect(first.noProject().pinnedProjectOrder).toBeNull()

    // Pinning before any manual reorder leaves pinnedProjectOrder unset.
    first.pin(first.matchPrimary('/a'), true)
    first.pin(first.matchPrimary('/b'), true)
    first.pin(first.matchPrimary('/c'), true)
    expect(first.noProject().pinnedProjectOrder).toBeNull()

    const heard: (string[] | null | undefined)[] = []
    first.onChange((_, noProject) => heard.push(noProject.pinnedProjectOrder))
    first.setPinnedProjectOrder(['/c', '/a', '/b', '/a'])
    expect(heard).toEqual([['/c', '/a', '/b']])
    // Repeating the same order is a no-op.
    first.setPinnedProjectOrder(['/c', '/a', '/b'])
    expect(heard).toHaveLength(1)

    // Newly pinned project and No project append to the end once a custom order exists.
    first.pin(first.matchPrimary('/d'), true)
    first.pinNoProject(true)
    expect(first.noProject().pinnedProjectOrder).toEqual(['/c', '/a', '/b', '/d', 'no-project'])

    // Unpinning removes the entry; re-pinning appends it to the end.
    first.pin(first.matchPrimary('/a'), false)
    expect(first.noProject().pinnedProjectOrder).toEqual(['/c', '/b', '/d', 'no-project'])
    first.pin(first.matchPrimary('/a'), true)
    expect(first.noProject().pinnedProjectOrder).toEqual(['/c', '/b', '/d', 'no-project', '/a'])

    // Archiving, removing, and unpinning No project also remove their order entries.
    first.archive(first.matchPrimary('/c'))
    first.remove(first.matchPrimary('/b'))
    first.pinNoProject(false)
    expect(first.noProject().pinnedProjectOrder).toEqual(['/d', '/a'])
    await first.flush()

    // Custom pinned project order survives restart.
    const reloaded = makeRegistry()
    await reloaded.load()
    expect(reloaded.noProject().pinnedProjectOrder).toEqual(['/d', '/a'])

    // Unpinning the last remaining ordered projects clears pinnedProjectOrder from storage.
    reloaded.pin(reloaded.matchPrimary('/d'), false)
    reloaded.pin(reloaded.matchPrimary('/a'), false)
    expect(reloaded.noProject().pinnedProjectOrder).toBeNull()
    await reloaded.flush()
    expect((await projectsFile(dir, log).load()).pinnedProjectOrder).toBeUndefined()

    // Invalid or duplicate pinnedProjectOrder entries in projects.json are ignored safely.
    expect(
      parseProjectsFile({
        projects: [],
        pinnedProjectOrder: ['/b', '', 42, '/a\0/bad', '/b', 'no-project', '/a'],
      }),
    ).toEqual({
      version: 1,
      projects: [],
      pinnedProjectOrder: ['/b', 'no-project', '/a'],
    })

    // Windows matches local project paths case-insensitively while preserving remote host keys.
    const remoteKey = 'kettu-host:0123456789abcdef0123456789abcdef:/srv/app'
    const remoteNoProject = 'no-project:0123456789abcdef0123456789abcdef'
    file.save({
      version: 1,
      projects: [
        { path: 'C:\\Work\\Alpha', name: 'Alpha', addedAt: 1, lastOpenedAt: 2, pinnedAt: 10 },
      ],
      pinnedProjectOrder: [remoteKey, 'c:\\work\\alpha', remoteNoProject],
    })
    await file.flush()
    const win = makeRegistry('win32')
    await win.load()
    expect(win.noProject().pinnedProjectOrder).toEqual([
      remoteKey,
      'C:\\Work\\Alpha',
      remoteNoProject,
    ])
    win.pin(win.matchPrimary('C:\\Work\\Alpha'), false)
    expect(win.noProject().pinnedProjectOrder).toEqual([remoteKey, remoteNoProject])
  })

  it('persists sidebar pinScope on projects, No project, project groups, pinnedProjectSort, and pinnedBotOrder', async () => {
    const file = projectsFile(dir, log)
    file.save({
      version: 1,
      projects: [{ path: '/a', name: 'a', addedAt: 1, lastOpenedAt: 2 }],
    })
    await file.flush()
    let time = 100
    const makeRegistry = () =>
      new Projects({
        file: projectsFile(dir, log),
        platform: 'linux',
        now: () => ++time,
        isDirectory: async () => true,
      })

    const first = makeRegistry()
    await first.load()
    const record = first.matchPrimary('/a')
    // Legacy global (on-computer) pin omits pinScope.
    first.pin(record, true)
    expect(first.list()[0]).toMatchObject({ path: '/a', pinnedAt: 101 })
    expect(first.list()[0]!.pinScope).toBeUndefined()

    // Switching place updates pinnedAt and sets pinScope: 'sidebar'.
    first.pin(record, true, 'sidebar')
    expect(first.list()[0]).toMatchObject({ path: '/a', pinnedAt: 102, pinScope: 'sidebar' })
    // Re-pinning in the same place is a no-op.
    first.pin(record, true, 'sidebar')
    expect(first.list()[0]!.pinnedAt).toBe(102)

    // Pinning No project globally and pinning a project group.
    first.pinNoProject(true, 'sidebar')
    const grp = first.createGroup('Backend')
    const pinnedGrp = first.pinGroup(grp.id, true)
    expect(pinnedGrp.pinnedAt).toBe(104)

    first.setPinnedProjectSort('activity', [`project-group:${grp.id}`, '/a', 'no-project'])
    first.setPinnedBotOrder(['bot-1', 'bot-group::g1', 'bot-1'])
    await first.flush()

    const reloaded = makeRegistry()
    await reloaded.load()
    expect(reloaded.list()[0]).toMatchObject({ path: '/a', pinnedAt: 102, pinScope: 'sidebar' })
    expect(reloaded.noProject()).toMatchObject({
      pinnedAt: 103,
      pinScope: 'sidebar',
      sidebarPins: true,
      pinnedProjectSort: 'activity',
      pinnedProjectOrder: [`project-group:${grp.id}`, '/a', 'no-project'],
      pinnedBotOrder: ['bot-1', 'bot-group::g1'],
    })
    expect(reloaded.listGroups()[0]).toMatchObject({ id: grp.id, pinnedAt: 104 })

    // Archiving clears both pinnedAt and pinScope; dissolving group cleans order.
    reloaded.archive(reloaded.matchPrimary('/a'))
    expect(reloaded.list()[0]!.pinnedAt).toBeNull()
    expect(reloaded.list()[0]!.pinScope).toBeUndefined()
    reloaded.deleteGroup(grp.id)
    expect(reloaded.noProject().pinnedProjectOrder).toEqual(['no-project'])
  })

  it('persists custom project display names, falls back on clear, and manages multiple source folders', async () => {
    const existingDirs = new Set(['/work/alpha/app', '/work/alpha/docs', '/work/beta/app'])
    const symlinks = new Map([['/work/link-docs', '/work/alpha/docs']])
    const registry = (time = 10) =>
      new Projects({
        file: projectsFile(dir, log),
        platform: 'linux',
        now: () => time,
        realpath: async (value) => {
          const target = symlinks.get(value) ?? value
          if (!existingDirs.has(target)) throw new Error('ENOENT')
          return target
        },
        isDirectory: async (value) => existingDirs.has(value),
      })

    const first = registry(10)
    await first.load()
    await first.add('/work/alpha/app')
    await first.add('/work/beta/app')

    // Set a custom display name, icon, and associate an additional source folder.
    const updated = await first.update(first.matchPrimary('/work/alpha/app'), {
      name: '  Client Portal  ',
      folders: ['/work/alpha/app', '/work/alpha/docs'],
      icon: { kind: 'icon', value: 'terminal', color: 'blue' },
    })
    expect(updated).toMatchObject({
      path: '/work/alpha/app',
      name: 'Client Portal',
      customName: true,
      icon: { kind: 'icon', value: 'terminal', color: 'blue' },
      folders: ['/work/alpha/app', '/work/alpha/docs'],
      missing: false,
    })
    expect(first.paths()).toEqual(['/work/alpha/app', '/work/alpha/docs', '/work/beta/app'])
    // Adding an already-associated secondary folder touches the owning project instead of creating a duplicate.
    const touched = await first.add('/work/alpha/docs')
    expect(touched.path).toBe('/work/alpha/app')
    expect(first.list()).toHaveLength(2)

    // Reject duplicate folders (including via symlink), empty list, removing primary, and missing folder.
    await expect(
      first.update(first.matchPrimary('/work/alpha/app'), { folders: [] }),
    ).rejects.toThrow(/at least one/)
    await expect(
      first.update(first.matchPrimary('/work/alpha/app'), { folders: ['/work/alpha/docs'] }),
    ).rejects.toThrow(/primary/)
    await expect(
      first.update(first.matchPrimary('/work/alpha/app'), {
        folders: ['/work/alpha/app', '/work/alpha/docs', '/work/link-docs'],
      }),
    ).rejects.toThrow(/already listed/)
    await expect(
      first.update(first.matchPrimary('/work/alpha/app'), {
        folders: ['/work/alpha/app', '/work/missing'],
      }),
    ).rejects.toThrow(/does not exist/)
    // Another project's own folder may be shared, and that project keeps it.
    const sharing = await first.update(first.matchPrimary('/work/alpha/app'), {
      folders: ['/work/alpha/app', '/work/alpha/docs', '/work/beta/app'],
    })
    expect(sharing.folders).toEqual(['/work/alpha/app', '/work/alpha/docs', '/work/beta/app'])
    expect(first.matchPrimary('/work/beta/app').path).toBe('/work/beta/app')
    await first.update(first.matchPrimary('/work/alpha/app'), {
      folders: ['/work/alpha/app', '/work/alpha/docs'],
    })

    await first.flush()

    // Reload from disk and verify custom name, icon, folders, and missing-folder tracking persist.
    existingDirs.delete('/work/alpha/docs')
    const second = registry(20)
    await second.load()
    const reloaded = second.list().find((p) => p.path === '/work/alpha/app')!
    expect(reloaded).toMatchObject({
      path: '/work/alpha/app',
      name: 'Client Portal',
      customName: true,
      icon: { kind: 'icon', value: 'terminal', color: 'blue' },
      folders: ['/work/alpha/app', '/work/alpha/docs'],
      missingFolders: ['/work/alpha/docs'],
      missing: false,
    })

    // Updating name alone preserves the existing icon, and switching to emoji persists cleanly.
    const renamed = await second.update(second.matchPrimary('/work/alpha/app'), {
      name: 'Web Portal',
      folders: ['/work/alpha/app', '/work/alpha/docs'],
    })
    expect(renamed.name).toBe('Web Portal')
    expect(renamed.icon).toEqual({ kind: 'icon', value: 'terminal', color: 'blue' })
    expect(renamed.folders).toEqual(['/work/alpha/app', '/work/alpha/docs'])

    const emojified = await second.update(second.matchPrimary('/work/alpha/app'), {
      icon: { kind: 'emoji', value: '🦊' },
    })
    expect(emojified.icon).toEqual({ kind: 'emoji', value: '🦊' })

    // Invalid icon updates are rejected without mutating the existing record.
    await expect(
      second.update(second.matchPrimary('/work/alpha/app'), {
        name: 'Should Not Stick',
        icon: { kind: 'emoji', value: 'not-emoji' },
      }),
    ).rejects.toThrow(/emoji/)
    expect(second.list().find((p) => p.path === '/work/alpha/app')).toMatchObject({
      name: 'Web Portal',
      icon: { kind: 'emoji', value: '🦊' },
    })

    // Clearing the display name and icon restores defaults, and removing the secondary
    // folder returns the project to single-folder representation.
    const reset = await second.update(second.matchPrimary('/work/alpha/app'), {
      name: '   ',
      folders: ['/work/alpha/app'],
      icon: null,
    })
    expect(reset.name).toBe('app')
    expect(reset.customName).toBeUndefined()
    expect(reset.icon).toBeUndefined()
    expect(reset.folders).toBeUndefined()
    expect(reset.missingFolders).toBeUndefined()
    await second.flush()

    // Backwards-compatible parsing drops duplicates, self-references, and invalid icon entries cleanly.
    expect(
      parseProjectsFile({
        projects: [
          {
            path: '/work/alpha/app',
            name: 'Client Portal',
            customName: true,
            icon: { kind: 'icon', value: 'rocket', color: 'orange' },
            folders: ['/work/alpha/app', '/work/alpha/docs', '/work/alpha/docs', '', 42],
            addedAt: 1,
            lastOpenedAt: 2,
          },
          {
            path: '/work/beta/app',
            name: 'Beta',
            icon: { kind: 'icon', value: 'nonexistent', color: 'blue' },
            addedAt: 3,
            lastOpenedAt: 4,
          },
        ],
      }),
    ).toEqual({
      version: 1,
      projects: [
        {
          path: '/work/alpha/app',
          name: 'Client Portal',
          customName: true,
          icon: { kind: 'icon', value: 'rocket', color: 'orange' },
          folders: ['/work/alpha/docs'],
          addedAt: 1,
          lastOpenedAt: 2,
        },
        {
          path: '/work/beta/app',
          name: 'Beta',
          addedAt: 3,
          lastOpenedAt: 4,
        },
      ],
    })
  })

  it('caches project image icons out of projects.json, hydrates across reloads, falls back when missing, and cleans up unused files', async () => {
    const makePng = (width: number, height: number): Buffer => {
      const buf = Buffer.alloc(33)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
      buf.writeUInt32BE(13, 8)
      buf.write('IHDR', 12, 'ascii')
      buf.writeUInt32BE(width, 16)
      buf.writeUInt32BE(height, 20)
      buf[24] = 8
      buf[25] = 6
      return buf
    }
    const validDataUrl = `data:image/png;base64,${makePng(48, 48).toString('base64')}`
    const oversizedDataUrl = `data:image/png;base64,${makePng(128, 128).toString('base64')}`
    const existingDirs = new Set(['/work/alpha', '/work/beta'])
    const makeRegistry = () =>
      new Projects({
        file: projectsFile(dir, log),
        platform: process.platform,
        now: () => 10,
        realpath: async (value) => {
          if (existingDirs.has(value)) return value
          return fsRealpath(value)
        },
        isDirectory: async (value) => existingDirs.has(value),
      })

    const first = makeRegistry()
    await first.load()
    await first.add('/work/alpha')
    await first.add('/work/beta')

    // Reject oversized >64px image icons without mutating the project.
    await expect(
      first.update(first.matchPrimary('/work/alpha'), {
        icon: { kind: 'image', value: '', dataUrl: oversizedDataUrl },
      }),
    ).rejects.toThrow(/64px/)

    // Save a valid lightweight image icon: hydrated dataUrl returned, only filename persisted.
    const updated = await first.update(first.matchPrimary('/work/alpha'), {
      icon: { kind: 'image', value: '', dataUrl: validDataUrl },
    })
    expect(updated.icon?.kind).toBe('image')
    if (updated.icon?.kind !== 'image') return
    const cachedFile = updated.icon.value
    expect(cachedFile).toMatch(/^[0-9a-f]{16}\.png$/)
    expect(updated.icon.dataUrl).toBe(validDataUrl)

    // Share the same icon on a second project so content-addressed cleanup stays safe.
    await first.update(first.matchPrimary('/work/beta'), {
      icon: { kind: 'image', value: '', dataUrl: validDataUrl },
    })
    await first.flush()

    // Verify raw projects.json never embeds data URLs or image bytes.
    const rawJson = await readFile(path.join(dir, 'state', 'projects.json'), 'utf8')
    expect(rawJson).toContain(cachedFile)
    expect(rawJson).not.toContain('data:image/')
    expect(rawJson).not.toContain(makePng(48, 48).toString('base64'))

    // Reloading hydrates icon.dataUrl from state/project-icons/.
    const second = makeRegistry()
    await second.load()
    expect(second.list().find((p) => p.path === '/work/alpha')?.icon).toEqual({
      kind: 'image',
      value: cachedFile,
      dataUrl: validDataUrl,
    })

    // Removing alpha keeps the shared cache file because beta still references it.
    second.remove(second.matchPrimary('/work/alpha'))
    await second.flush()
    const cachedPath = path.join(dir, 'state', 'project-icons', cachedFile)
    expect(await readFile(cachedPath)).toEqual(makePng(48, 48))

    // Resetting beta's icon to null removes the now-unreferenced cache file on disk.
    await second.update(second.matchPrimary('/work/beta'), { icon: null })
    await second.flush()
    await expect(readFile(cachedPath)).rejects.toThrow()
    // Re-attach the icon to beta so we can verify graceful fallback when the cache file disappears.
    await second.update(second.matchPrimary('/work/beta'), {
      icon: { kind: 'image', value: '', dataUrl: validDataUrl },
    })
    await second.flush()

    // Deleting the cache file on disk degrades gracefully on reload (dataUrl absent -> UI fallback).
    await rm(cachedPath, { force: true })
    const third = makeRegistry()
    await third.load()
    expect(third.list().find((p) => p.path === '/work/beta')?.icon).toEqual({
      kind: 'image',
      value: cachedFile,
    })

    // Malformed image icons in projects.json (traversal or inline blobs) are dropped safely.
    expect(
      parseProjectsFile({
        projects: [
          {
            path: '/work/bad',
            name: 'Bad',
            icon: { kind: 'image', value: '../../etc/passwd' },
            addedAt: 1,
            lastOpenedAt: 2,
          },
          {
            path: '/work/inline',
            name: 'Inline',
            icon: { kind: 'image', value: validDataUrl },
            addedAt: 1,
            lastOpenedAt: 2,
          },
          {
            path: '/work/ok',
            name: 'Ok',
            icon: { kind: 'image', value: cachedFile, dataUrl: validDataUrl },
            addedAt: 1,
            lastOpenedAt: 2,
          },
        ],
      }),
    ).toEqual({
      version: 1,
      projects: [
        { path: '/work/bad', name: 'Bad', addedAt: 1, lastOpenedAt: 2 },
        { path: '/work/inline', name: 'Inline', addedAt: 1, lastOpenedAt: 2 },
        {
          path: '/work/ok',
          name: 'Ok',
          icon: { kind: 'image', value: cachedFile },
          addedAt: 1,
          lastOpenedAt: 2,
        },
      ],
    })
  })

  it('persists named project groups, moves projects atomically, dissolves groups without deleting projects, and stays backward compatible with zero groups', async () => {
    const at = (name: string) => ({ path: `/work/${name}`, name, addedAt: 1, lastOpenedAt: 2 })
    const file = projectsFile(dir, log)
    file.save({ version: 1, projects: [at('alpha'), at('beta'), at('gamma')] })
    await file.flush()

    const makeRegistry = () =>
      new Projects({
        file: projectsFile(dir, log),
        platform: 'linux',
        now: () => 10,
        realpath: async (value) => value,
        isDirectory: async () => true,
      })

    const first = makeRegistry()
    await first.load()
    // Zero groups: backward compatible empty list and no groupId on projects.
    expect(first.listGroups()).toEqual([])
    expect(first.list().every((p) => p.groupId === undefined)).toBe(true)

    const ai = first.createGroup('  AI Tools  ')
    const games = first.createGroup('Games')
    expect(ai.name).toBe('AI Tools')
    expect(ai.order).toBe(0)
    expect(games.order).toBe(1)

    // ensureGroupByName reuses case-insensitively and creates when missing.
    expect(first.ensureGroupByName('ai tools').id).toBe(ai.id)
    const seo = first.ensureGroupByName('SEO')
    expect(seo.order).toBe(2)

    // Rename and reorder groups.
    const renamed = first.renameGroup(games.id, 'Game Dev')
    expect(renamed.name).toBe('Game Dev')
    expect(first.reorderGroups([seo.id, ai.id, games.id]).map((g) => g.name)).toEqual([
      'SEO',
      'AI Tools',
      'Game Dev',
    ])

    // Assign via update and atomically move into/across groups via move().
    await first.update(first.matchPrimary('/work/alpha'), { groupId: ai.id })
    first.pin(first.matchPrimary('/work/beta'), true)
    await first.update(first.matchPrimary('/work/beta'), { groupId: ai.id })
    first.move(first.matchPrimary('/work/gamma'), first.matchPrimary('/work/alpha'), ai.id)
    expect(first.list().map((p) => [p.path, p.groupId])).toEqual([
      ['/work/gamma', ai.id],
      ['/work/alpha', ai.id],
      ['/work/beta', ai.id],
    ])
    await first.flush()

    // Reload from disk preserves groups, order, and memberships.
    const second = makeRegistry()
    await second.load()
    expect(second.listGroups().map((g) => [g.id, g.name, g.order])).toEqual([
      [seo.id, 'SEO', 0],
      [ai.id, 'AI Tools', 1],
      [games.id, 'Game Dev', 2],
    ])
    expect(second.list().map((p) => [p.path, p.groupId])).toEqual([
      ['/work/gamma', ai.id],
      ['/work/alpha', ai.id],
      ['/work/beta', ai.id],
    ])

    // Dissolving a group ONLY ungroups its projects — never deletes or unpins any project.
    second.deleteGroup(ai.id)
    expect(second.listGroups().map((g) => [g.id, g.order])).toEqual([
      [seo.id, 0],
      [games.id, 1],
    ])
    expect(second.list().map((p) => [p.path, p.groupId, p.pinnedAt !== null])).toEqual([
      ['/work/gamma', undefined, false],
      ['/work/alpha', undefined, false],
      ['/work/beta', undefined, true],
    ])

    // Dissolving all remaining groups removes `projectGroups` from projects.json cleanly.
    second.deleteGroup(seo.id)
    second.deleteGroup(games.id)
    await second.flush()
    const rawDisk = await projectsFile(dir, log).load()
    expect(rawDisk.projectGroups).toBeUndefined()
    expect(rawDisk.projects.every((p) => p.groupId === undefined)).toBe(true)

    // Validation errors on invalid names or unknown group IDs.
    expect(() => second.createGroup('   ')).toThrow()
    expect(() => second.renameGroup('missing-group', 'New')).toThrow()
    expect(() => second.deleteGroup('missing-group')).toThrow()
    expect(() => second.move(second.matchPrimary('/work/alpha'), null, 'missing-group')).toThrow()

    // Lenient parsing drops malformed projectGroups and dangling project.groupId references.
    expect(
      parseProjectsFile({
        projectGroups: [
          { id: 'g-ok', name: '  Valid  ', order: 2 },
          { id: '', name: 'No id', order: 0 },
          { id: 'g-empty', name: '   ', order: 1 },
        ],
        projects: [
          { ...at('keep'), groupId: 'g-ok' },
          { ...at('orphan'), groupId: 'deleted-group' },
        ],
      }),
    ).toEqual({
      version: 1,
      projectGroups: [{ id: 'g-ok', name: 'Valid', order: 0 }],
      projects: [{ ...at('keep'), groupId: 'g-ok' }, at('orphan')],
    })
  })

  it('keeps what each agent reported and drops what does not parse, entry by entry', () => {
    const account = { kind: 'account', label: 'Claude Max', email: 'me@example.com' }
    const limit = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 42,
      resetsAt: 1_000,
      state: 'ok',
      observedAt: 500,
      amount: { used: 1_240, total: 2_000, unit: 'credits' },
    }
    expect(
      parseAgentsFile({
        agents: {
          'claude-code': { account, limits: [limit, { ...limit, state: 'odd' }] },
          codex: { account: { kind: 'none', label: 'Not signed in', email: null }, limits: [] },
          opencode: 'nothing',
          'unknown-agent': { account, limits: [] },
        },
      }),
    ).toEqual({ version: 1, agents: { 'claude-code': { account, limits: [limit] } } })
    // Extra usage covering a window is kept with it, and only as the flag.
    expect(
      parseAgentsFile({
        agents: {
          'claude-code': {
            account,
            limits: [
              { ...limit, state: 'reached', extraUsage: true },
              { ...limit, window: 'seven_day', extraUsage: 'yes' },
            ],
          },
        },
      }),
    ).toEqual({
      version: 1,
      agents: {
        'claude-code': {
          account,
          limits: [
            { ...limit, state: 'reached', extraUsage: true },
            { ...limit, window: 'seven_day' },
          ],
        },
      },
    })
    expect(
      parseAgentsFile({
        agents: { 'claude-code': { account: { ...account, tier: '5x' }, limits: [] } },
      }),
    ).toEqual({
      version: 1,
      agents: { 'claude-code': { account: { ...account, tier: '5x' }, limits: [] } },
    })
    const nickname = { kind: 'account', label: 'Codebuddy Dev', email: null, nicknameLabel: true }
    const agents = { codebuddy: { account: nickname, limits: [] } }
    expect(parseAgentsFile({ agents })).toEqual({ version: 1, agents })
    // The account accepted for a shared sign-in outlives a sign-out; only an email is taken.
    expect(
      parseAgentsFile({
        agents: {
          antigravity: { account: null, limits: [], acceptedEmail: 'a@example.com' },
          codex: { account: null, limits: [], acceptedEmail: 'not an email' },
        },
      }),
    ).toEqual({
      version: 1,
      agents: { antigravity: { account: null, limits: [], acceptedEmail: 'a@example.com' } },
    })
    // Whose the limits are is kept as hashes only.
    const owned = (limitsOwner: unknown): unknown =>
      parseAgentsFile({ agents: { antigravity: { account, limits: [], limitsOwner } } })
    const hash = 'a1'.repeat(32)
    expect(owned({ id: 'acct-1', email: hash })).toEqual({
      version: 1,
      agents: { antigravity: { account, limits: [], limitsOwner: { id: 'acct-1', email: hash } } },
    })
    expect(owned({ email: 'a@example.com' })).toEqual({
      version: 1,
      agents: { antigravity: { account, limits: [] } },
    })
    // Legacy signInEnds fields from older state files are dropped on read.
    const ends = Date.parse('2026-12-02T13:46:01.033Z')
    expect(
      parseAgentsFile({
        agents: {
          'claude-code': { account: { ...account, signInEnds: ends }, limits: [] },
          codex: { account: { ...account, signInEnds: '2026-12-02' }, limits: [] },
        },
      }),
    ).toEqual({
      version: 1,
      agents: {
        'claude-code': { account, limits: [] },
        codex: { account, limits: [] },
      },
    })
    const init = { version: '0.94.0', capabilities: { forkSession: true, steering: 'yes' } }
    expect(
      parseAgentsFile({
        agents: { 'claude-code': { limits: [], init }, codex: { init: { version: 'next' } } },
      }),
    ).toEqual({
      version: 1,
      agents: {
        'claude-code': {
          account: null,
          limits: [],
          init: { version: '0.94.0', capabilities: { forkSession: true } },
        },
      },
    })
    const prompt = { image: false, audio: false, embeddedContext: true }
    expect(
      parseAgentsFile({
        agents: {
          'claude-code': { limits: [], init: { version: '0.94.0', capabilities: { prompt } } },
          codex: { limits: [], init: { version: '2.2.2', capabilities: { prompt: { image: 1 } } } },
        },
      }),
    ).toEqual({
      version: 1,
      agents: {
        'claude-code': {
          account: null,
          limits: [],
          init: { version: '0.94.0', capabilities: { prompt } },
        },
        codex: { account: null, limits: [], init: { version: '2.2.2', capabilities: {} } },
      },
    })
    expect(parseAgentsFile({ agents: [] })).toBe('agents is not an object')
    expect(agentsFile(dir, log).file).toBe(path.join(dir, 'state', 'agents.json'))
  })

  it('keeps the sign-in an agent’s answers showed, and drops one that is not a method', () => {
    const plan = { kind: 'account', label: 'Google AI Pro', email: null }
    expect(
      parseAgentsFile({
        agents: {
          antigravity: { account: plan, limits: [], signIn: 'oauth-personal' },
          codex: { account: plan, limits: [], signIn: 'Not a method' },
          gemini: { limits: [], signIn: 'oauth-personal' },
        },
      }),
    ).toEqual({
      version: 1,
      agents: {
        antigravity: { account: plan, limits: [], signIn: 'oauth-personal' },
        codex: { account: plan, limits: [] },
        gemini: { account: null, limits: [], signIn: 'oauth-personal' },
      },
    })
  })

  it('drops the time the archived Codex report threads were removed, which nothing runs anymore', () => {
    expect(parseAgentsFile({ agents: {}, codexReportThreadsRemovedAt: 7 })).toEqual({
      version: 1,
      agents: {},
    })
  })

  it('persists valid balances (including optional expiresAt) and drops malformed balance entries (#5793)', () => {
    const expiresAt = Date.UTC(2026, 11, 22, 0, 0, 0)
    expect(
      parseAgentsFile({
        agents: {
          'qoder-cn': {
            account: null,
            limits: [],
            balances: [
              { label: 'Add-on credits', amount: 903, currency: 'credits' },
              { label: 'Qoder Bot Exclusive', amount: 931, currency: 'credits', expiresAt },
              { label: '', amount: 100, currency: 'credits' },
              { label: 'Bad expiry', amount: 10, currency: 'credits', expiresAt: 'not-a-time' },
            ],
          },
          qoder: {
            account: { kind: 'account', label: 'Pro', email: null },
            limits: [],
            balances: [],
          },
        },
      }),
    ).toEqual({
      version: 1,
      agents: {
        'qoder-cn': {
          account: null,
          limits: [],
          balances: [
            { label: 'Add-on credits', amount: 903, currency: 'credits' },
            { label: 'Qoder Bot Exclusive', amount: 931, currency: 'credits', expiresAt },
          ],
        },
        qoder: {
          account: { kind: 'account', label: 'Pro', email: null },
          limits: [],
        },
      },
    })
  })

  it('keeps what each update check found and drops what does not parse, entry by entry', () => {
    const latest = { adapterVersion: '2.2.2', cliVersion: '0.160.3' }
    expect(
      parseAgentUpdatesFile({
        agents: {
          codex: { checkedAt: 1_000, latest },
          'claude-code': { checkedAt: -1, latest },
          opencode: { checkedAt: 1_000, latest: { adapterVersion: 2, cliVersion: null } },
          'fake-agent': {
            checkedAt: 1_000,
            latest: { adapterVersion: '../../x', cliVersion: null },
          },
          'unknown-agent': { checkedAt: 1_000, latest },
        },
      }),
    ).toEqual({ version: 1, agents: { codex: { checkedAt: 1_000, attemptedAt: 1_000, latest } } })
    // A check that failed is kept by when it ran, so the next one waits a day from it.
    expect(
      parseAgentUpdatesFile({
        agents: {
          codex: { checkedAt: 1_000, attemptedAt: 5_000, latest },
          'claude-code': { checkedAt: null, attemptedAt: 7_000, latest: null },
          opencode: { attemptedAt: 'soon' },
        },
      }),
    ).toEqual({
      version: 1,
      agents: {
        codex: { checkedAt: 1_000, attemptedAt: 5_000, latest },
        'claude-code': { checkedAt: null, attemptedAt: 7_000, latest: null },
      },
    })
    expect(parseAgentUpdatesFile({ agents: null })).toBe('agents is not an object')
    expect(agentUpdatesFile(dir, log).file).toBe(path.join(dir, 'state', 'agent-updates.json'))
  })

  it('preserves checkedAt for CLI-only harness entries and recovers legacy nulled entries', () => {
    expect(
      parseAgentUpdatesFile({
        agents: {
          // User-installed npm CLI (Codex) and script CLI (Antigravity) store latest: null with cli.
          codex: { checkedAt: 2_000, attemptedAt: 2_000, latest: null, cli: '0.172.0' },
          antigravity: { checkedAt: 3_000, latest: null, cli: '1.5.19' },
          // A later failed attempt preserves the earlier successful CLI check timestamp.
          opencode: { checkedAt: 1_500, attemptedAt: 4_000, latest: null, cli: '2.4.2' },
          // Legacy entries corrupted when older versions dropped checkedAt on CLI-only harnesses.
          pi: { checkedAt: null, attemptedAt: 5_000, latest: null, cli: '1.5.2' },
          // Corrupt non-time checkedAt must still be rejected.
          grok: { checkedAt: -1, latest: null, cli: '1.0.92' },
          kilo: { checkedAt: -1, attemptedAt: 6_000, latest: null, cli: '7.8.27' },
        },
      }),
    ).toEqual({
      version: 1,
      agents: {
        codex: { checkedAt: 2_000, attemptedAt: 2_000, latest: null, cli: '0.172.0' },
        antigravity: { checkedAt: 3_000, attemptedAt: 3_000, latest: null, cli: '1.5.19' },
        opencode: { checkedAt: 1_500, attemptedAt: 4_000, latest: null, cli: '2.4.2' },
        pi: { checkedAt: 5_000, attemptedAt: 5_000, latest: null, cli: '1.5.2' },
        kilo: { checkedAt: null, attemptedAt: 6_000, latest: null },
      },
    })
  })

  it('keeps why a version moved, and reads a reason it does not know as none', () => {
    const moved = { from: '1.1.0', to: '1.0.0', at: 9_000, withdrawn: true }
    const parsed = parseAgentUpdatesFile({
      agents: {
        gemini: { attemptedAt: null, moved: { ...moved, reason: 'broken' } },
        kimi: { attemptedAt: null, moved: { ...moved, reason: 'someday' } },
      },
    })
    expect(parsed).toMatchObject({
      agents: { gemini: { moved: { ...moved, reason: 'broken' } }, kimi: { moved } },
    })
    expect(typeof parsed === 'string' ? null : parsed.agents.kimi?.moved).not.toHaveProperty(
      'reason',
    )
  })

  it('keeps valid interrupted markers on session records and drops malformed ones', () => {
    const updateMarked: SessionRecord = {
      ...session,
      interrupted: {
        at: 1_764_200_000_000,
        reason: 'update',
        waitingForUser: true,
        fromVersion: '0.1.38',
      },
    }
    const restartMarked: SessionRecord = {
      ...session,
      id: 's2',
      interrupted: { at: 1_764_200_000_100, reason: 'restart' },
    }
    const crashMarked: SessionRecord = {
      ...session,
      id: 's3',
      interrupted: { at: 1_764_200_000_200, reason: 'crash', waitingBackground: true },
    }
    expect(parseSessionsFile({ sessions: [updateMarked, restartMarked, crashMarked] })).toEqual({
      version: 1,
      sessions: [updateMarked, restartMarked, crashMarked],
    })

    // Sanitize optional fields while keeping valid core metadata.
    expect(
      parseSessionsFile({
        sessions: [
          {
            ...session,
            interrupted: {
              at: 100,
              reason: 'restart',
              waitingForUser: false,
              waitingBackground: false,
              fromVersion: '',
            },
          },
          {
            ...session,
            id: 's-long',
            interrupted: {
              at: 100,
              reason: 'update',
              fromVersion: 'x'.repeat(257),
            },
          },
        ],
      }),
    ).toEqual({
      version: 1,
      sessions: [
        { ...session, interrupted: { at: 100, reason: 'restart' } },
        { ...session, id: 's-long', interrupted: { at: 100, reason: 'update' } },
      ],
    })

    // Drop malformed markers without rejecting the session record itself.
    for (const bad of [
      null,
      'restart',
      { at: -1, reason: 'restart' },
      { at: 100, reason: 'unknown' },
      { reason: 'crash' },
    ]) {
      expect(parseSessionsFile({ sessions: [{ ...session, interrupted: bad }] })).toEqual({
        version: 1,
        sessions: [session],
      })
    }
  })

  it('round-trips running-sessions.json and sanitizes malformed or duplicate entries', async () => {
    const store = runningSessionsFile(dir, log)
    expect(store.file).toBe(path.join(dir, 'state', 'running-sessions.json'))
    expect(await store.load()).toEqual({
      version: 1,
      updatedAt: 0,
      gracefulShutdown: false,
      sessions: [],
    })

    const doc = {
      version: 1 as const,
      updatedAt: 1_764_200_000_000,
      gracefulShutdown: true,
      sessions: [
        { sessionId: 's1', startedAt: 1_764_199_900_000, waitingForUser: false },
        { sessionId: 's2', startedAt: 1_764_199_950_000, waitingForUser: true },
        {
          sessionId: 's3',
          startedAt: 1_764_199_970_000,
          waitingForUser: false,
          waitingBackground: true,
        },
        {
          sessionId: 'step-1',
          startedAt: 1_764_199_980_000,
          waitingForUser: false,
          origin: 'task' as const,
        },
        {
          sessionId: 'sub-1',
          startedAt: 1_764_199_990_000,
          waitingForUser: true,
          origin: 'subagent' as const,
          parentId: 'step-1',
        },
        {
          sessionId: 's4',
          startedAt: 1_764_199_995_000,
          waitingForUser: false,
          message: {
            item: { id: 'q1', at: 1, content: [{ type: 'text' as const, text: 'hi' }] },
            entryId: 'e:4',
            giving: true as const,
          },
          took: ['q1'],
          channelMessage: 'm1',
        },
      ],
    }
    store.save(doc)
    await store.flush()
    expect(await runningSessionsFile(dir, log).load()).toEqual(doc)

    // Deduplicates repeated IDs (preferring waitingForUser=true, waitingBackground=true, newer startedAt, and valid origin/parentId) and skips bad entries.
    expect(
      parseRunningSessionsFile({
        updatedAt: 5_000,
        gracefulShutdown: 'yes',
        sessions: [
          { sessionId: 's1', startedAt: 1_000, waitingForUser: false },
          { sessionId: 's1', startedAt: 2_000, waitingForUser: true, origin: 'task' },
          {
            sessionId: 's2',
            startedAt: -5,
            waitingForUser: false,
            waitingBackground: false,
            origin: 'invalid-origin',
            parentId: '',
          },
          { sessionId: 's3', startedAt: 1_500, waitingForUser: false, waitingBackground: true },
          {
            sessionId: 's3',
            startedAt: 3_000,
            waitingForUser: false,
            origin: 'subagent',
            parentId: 's1',
          },
          { sessionId: '', startedAt: 1_000, waitingForUser: false },
          { sessionId: 'x'.repeat(257), startedAt: 1_000, waitingForUser: false },
          { sessionId: 'bad-flag', startedAt: 1_000, waitingForUser: 'true' },
          null,
        ],
      }),
    ).toEqual({
      version: 1,
      updatedAt: 5_000,
      gracefulShutdown: false,
      sessions: [
        { sessionId: 's1', startedAt: 2_000, waitingForUser: true, origin: 'task' },
        { sessionId: 's2', startedAt: 5_000, waitingForUser: false },
        {
          sessionId: 's3',
          startedAt: 3_000,
          waitingForUser: false,
          waitingBackground: true,
          origin: 'subagent',
          parentId: 's1',
        },
      ],
    })

    expect(parseRunningSessionsFile({ sessions: null })).toBe('sessions is not a list')
  })

  it('persists project worktree defaultWorkspace overrides and exposes worktreeDefault on Project', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-wt-default-'))
    const log = () => {}
    const makeRegistry = () =>
      new Projects({
        file: projectsFile(dir, log),
        platform: 'linux',
        now: () => 10,
        realpath: async (value) => value,
        isDirectory: async () => true,
      })

    try {
      const first = makeRegistry()
      await first.load()
      await first.add('/work/app')
      expect(first.list()[0]?.worktreeDefault).toBeUndefined()
      expect(first.worktreeSettings('/work/app').defaultWorkspace).toBeUndefined()

      first.setWorktreeSettings('/work/app', {
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: true,
        defaultWorkspace: 'worktree',
      })
      expect(first.list()[0]?.worktreeDefault).toBe('worktree')
      expect(first.worktreeSettings('/work/app').defaultWorkspace).toBe('worktree')
      await first.flush()

      const reloaded = makeRegistry()
      await reloaded.load()
      expect(reloaded.list()[0]?.worktreeDefault).toBe('worktree')
      expect(reloaded.worktreeSettings('/work/app').defaultWorkspace).toBe('worktree')

      // Resetting back to 'inherit' removes the stored override and omits worktreeDefault.
      reloaded.setWorktreeSettings('/work/app', {
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: true,
        defaultWorkspace: 'inherit',
      })
      expect(reloaded.list()[0]?.worktreeDefault).toBeUndefined()
      expect(reloaded.worktreeSettings('/work/app').defaultWorkspace).toBeUndefined()
      await reloaded.flush()
      const raw = await projectsFile(dir, log).load()
      expect(raw.projects[0]?.worktree).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('changes only the worktree settings a client names, on top of the latest (#9377)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-wt-changes-'))
    const log = () => {}
    const makeRegistry = () =>
      new Projects({
        file: projectsFile(dir, log),
        platform: 'linux',
        now: () => 10,
        realpath: async (value) => value,
        isDirectory: async () => true,
      })

    try {
      const projects = makeRegistry()
      await projects.load()
      await projects.add('/work/app')
      const saved = {
        branchTemplate: 'kettu/{slug}',
        copy: ['.env'],
        setup: 'make',
        waitForSetup: false,
        repositories: ['/work/app/api'],
        defaultWorkspace: 'worktree' as const,
        botsOnCurrentBranch: true,
      }
      projects.setWorktreeSettings('/work/app', saved)

      // Another client still shows the defaults when it changes only the prefix.
      expect(
        projects.updateWorktreeSettings('/work/app', { branchTemplate: 'alpha/{slug}' }),
      ).toEqual({ ...saved, branchTemplate: 'alpha/{slug}', setupMinutes: 10 })
      projects.updateWorktreeSettings('/work/app', { copy: [] })
      projects.updateWorktreeSettings('/work/app', { defaultWorkspace: 'inherit' })
      await projects.flush()

      const reloaded = makeRegistry()
      await reloaded.load()
      expect(reloaded.worktreeSettings('/work/app')).toEqual({
        branchTemplate: 'alpha/{slug}',
        copy: [],
        setup: 'make',
        waitForSetup: false,
        repositories: ['/work/app/api'],
        botsOnCurrentBranch: true,
        setupMinutes: 10,
      })
      expect(() => reloaded.updateWorktreeSettings('/work/other', { copy: [] })).toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('limits the setup command to 10 minutes unless the project says otherwise (#10196)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-wt-minutes-'))
    const log = () => {}
    const load = async () => {
      const projects = new Projects({
        file: projectsFile(dir, log),
        platform: 'linux',
        now: () => 10,
        realpath: async (value) => value,
        isDirectory: async () => true,
      })
      await projects.load()
      return projects
    }
    const file = path.join(dir, 'state', 'projects.json')
    const stored = async () =>
      (JSON.parse(await readFile(file, 'utf8')) as { projects: { worktree?: object }[] })
        .projects[0]!.worktree

    try {
      const projects = await load()
      await projects.add('/work/app')
      // As a client from before the setting saves: without it.
      const older = {
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: 'make',
        waitForSetup: true,
      }
      projects.setWorktreeSettings('/work/app', older)
      await projects.flush()
      expect(await stored()).toEqual({ setup: 'make' })
      expect((await load()).worktreeSettings('/work/app').setupMinutes).toBe(10)

      projects.updateWorktreeSettings('/work/app', { setupMinutes: 60 })
      projects.setWorktreeSettings('/work/app', { ...older, setup: 'make all' })
      await projects.flush()
      expect((await load()).worktreeSettings('/work/app')).toMatchObject({
        setup: 'make all',
        setupMinutes: 60,
      })

      // One that does not read is dropped alone.
      await writeFile(file, (await readFile(file, 'utf8')).replace(/60/, '6000'))
      expect((await load()).worktreeSettings('/work/app')).toMatchObject({
        setup: 'make all',
        setupMinutes: 10,
      })

      projects.updateWorktreeSettings('/work/app', { setupMinutes: 10 })
      await projects.flush()
      expect(await stored()).toEqual({ setup: 'make all' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('exposes project worktree default repositories on Project as worktreeRepositories (#7726)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-wt-repos-'))
    const log = () => {}
    const makeRegistry = () =>
      new Projects({
        file: projectsFile(dir, log),
        platform: 'linux',
        now: () => 10,
        realpath: async (value) => value,
        isDirectory: async () => true,
      })

    try {
      const first = makeRegistry()
      await first.load()
      await first.add('/work/mono')
      expect(first.list()[0]?.worktreeRepositories).toBeUndefined()

      first.setWorktreeSettings('/work/mono', {
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: true,
        repositories: ['/work/mono/api', '/work/mono/web'],
      })
      expect(first.list()[0]?.worktreeRepositories).toEqual(['/work/mono/api', '/work/mono/web'])
      await first.flush()

      const reloaded = makeRegistry()
      await reloaded.load()
      expect(reloaded.list()[0]?.worktreeRepositories).toEqual(['/work/mono/api', '/work/mono/web'])

      reloaded.setWorktreeSettings('/work/mono', {
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: true,
        repositories: 'all',
      })
      expect(reloaded.list()[0]?.worktreeRepositories).toBe('all')

      reloaded.setWorktreeSettings('/work/mono', {
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: true,
      })
      expect(reloaded.list()[0]?.worktreeRepositories).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('persists officialDisabled in agent-providers.json only when true and keeps older configs compatible', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-agent-providers-storage-'))
    const log = () => {}
    try {
      const store = agentProvidersFile(dir, log)
      store.save({
        version: 1,
        legacyMigrated: true,
        agents: {
          'claude-code': {
            bindings: [{ providerId: 'deepseek', mainModel: 'deepseek-chat' }],
            defaultSelection: {
              kind: 'provider',
              providerId: 'deepseek',
              model: 'deepseek-chat',
            },
            officialDisabled: true,
          },
          codex: {
            bindings: [],
            officialDisabled: false,
          },
        },
      })
      await store.flush()

      const reloaded = await agentProvidersFile(dir, log).load()
      expect(reloaded.agents['claude-code']).toEqual({
        bindings: [{ providerId: 'deepseek', mainModel: 'deepseek-chat' }],
        defaultSelection: {
          kind: 'provider',
          providerId: 'deepseek',
          model: 'deepseek-chat',
        },
        officialDisabled: true,
      })
      expect(reloaded.agents.codex).toEqual({ bindings: [] })
      expect('officialDisabled' in (reloaded.agents.codex ?? {})).toBe(false)

      // Older files without officialDisabled parse cleanly without setting the field.
      const legacyPath = path.join(dir, 'state', 'agent-providers.json')
      await writeFile(
        legacyPath,
        JSON.stringify({
          version: 1,
          legacyMigrated: true,
          agents: {
            gemini: { bindings: [{ providerId: 'my-gemini' }] },
          },
        }),
        'utf8',
      )
      const legacyLoaded = await agentProvidersFile(dir, log).load()
      expect(legacyLoaded.agents.gemini).toEqual({ bindings: [{ providerId: 'my-gemini' }] })
      expect(legacyLoaded.agents.gemini?.officialDisabled).toBeUndefined()

      // What a version that turned every provider on left there stays on, and stays marked.
      const given = agentProvidersFile(dir, log)
      given.save({
        ...legacyLoaded,
        agents: { gemini: { bindings: [{ providerId: 'my-gemini', auto: true }] } },
      })
      await given.flush()
      const reloadedGiven = await agentProvidersFile(dir, log).load()
      expect(reloadedGiven.agents.gemini?.bindings).toEqual([
        { providerId: 'my-gemini', auto: true },
      ])

      // One provider twice, as a move left it once: the user's own binding stays, in its place.
      const own = { providerId: 'glm', mainModel: 'glm-5', convert: false }
      const twice = agentProvidersFile(dir, log)
      twice.save({
        version: 1,
        legacyMigrated: true,
        agents: {
          gemini: { bindings: [{ providerId: 'glm', auto: true }, { providerId: 'glm-2' }, own] },
          codex: { bindings: [own, { providerId: 'glm', auto: true }] },
        },
      })
      await twice.flush()
      const merged = await agentProvidersFile(dir, log).load()
      expect(merged.agents.gemini?.bindings).toEqual([{ providerId: 'glm-2' }, own])
      expect(merged.agents.codex?.bindings).toEqual([own])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps parsing persisted sessions that reference retired agoragentic (#6055)', () => {
    const parsed = parseSessionsFile({
      version: 1,
      sessions: [
        {
          id: 'sess-retired-1',
          agentId: 'agoragentic',
          acpSessionId: 'acp-1',
          projectPath: '/tmp/project',
          title: 'Legacy session',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
      ],
    })
    expect(typeof parsed).not.toBe('string')
    if (typeof parsed !== 'string') {
      expect(parsed.sessions).toHaveLength(1)
      expect(parsed.sessions[0]?.agentId).toBe('agoragentic')
    }
  })

  it('keeps parsing persisted sessions that reference retired harn (#7461)', () => {
    const parsed = parseSessionsFile({
      version: 1,
      sessions: [
        {
          id: 'sess-retired-harn-1',
          agentId: 'harn',
          acpSessionId: 'acp-harn-1',
          projectPath: '/tmp/project',
          title: 'Legacy Harn session',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
      ],
    })
    expect(typeof parsed).not.toBe('string')
    if (typeof parsed !== 'string') {
      expect(parsed.sessions).toHaveLength(1)
      expect(parsed.sessions[0]?.agentId).toBe('harn')
    }
  })

  it('parses agent-processes.json with optional POSIX pgid while preserving legacy entries', () => {
    const parsed = parseAgentProcessesFile({
      version: 1,
      processes: [
        { pid: 100, startedAt: 1_000, seenAt: 2_000 },
        { pid: 101, startedAt: 1_100, seenAt: 2_000, pgid: 100 },
        { pid: 102, startedAt: 1_200, pgid: 0 },
        { pid: 103, startedAt: 1_300, pgid: -5 },
        { pid: 1, startedAt: 1_400, pgid: 1 },
      ],
    })
    expect(parsed).toEqual({
      version: 1,
      processes: [
        { pid: 100, startedAt: 1_000, seenAt: 2_000 },
        { pid: 101, startedAt: 1_100, seenAt: 2_000, pgid: 100 },
        { pid: 102, startedAt: 1_200 },
        { pid: 103, startedAt: 1_300 },
      ],
    })
  })

  it('preserves codexStuckCompactionModel across sessions.json persistence (#7200)', () => {
    const parsed = parseSessionsFile({
      version: 1,
      sessions: [
        {
          id: 'sess-codex-stuck',
          agentId: 'codex',
          acpSessionId: 'thread-stuck',
          projectPath: '/tmp/project',
          title: 'Stuck compaction',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          codexStuckCompactionModel: '  gpt-6.3-astra  ',
        },
        {
          id: 'sess-codex-blank',
          agentId: 'codex',
          acpSessionId: 'thread-blank',
          projectPath: '/tmp/project',
          title: 'Blank field dropped',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          codexStuckCompactionModel: '   ',
        },
      ],
    })
    expect(typeof parsed).not.toBe('string')
    if (typeof parsed !== 'string') {
      expect(parsed.sessions[0]?.codexStuckCompactionModel).toBe('gpt-6.3-astra')
      expect(parsed.sessions[1]?.codexStuckCompactionModel).toBeUndefined()
    }
  })

  it('preserves externalWorktree and Session Import 2.0 importInfo across sessions.json persistence', () => {
    const parsed = parseSessionsFile({
      version: 1,
      sessions: [
        {
          id: 'sess-ext-wt',
          agentId: 'claude-code',
          acpSessionId: 'claude-ext-1',
          projectPath: '/repo/main',
          title: 'External worktree session',
          createdAt: 1_750_000_000_000,
          updatedAt: 1_750_000_000_000,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: 'feat/wt',
          externalWorktree: true,
          worktree: {
            path: '/repo-wt/feat',
            branch: 'feat/wt',
            base: '',
            baseOid: '',
            externalWorktree: true,
          },
          importInfo: {
            tier: 'native',
            sourceHarness: 'claude-code',
            sourceSessionId: 'claude-ext-1',
            forked: true,
            sourceConfigDir: '/Users/dev/.claude',
            externalWorktree: true,
          },
        },
        {
          id: 'sess-zcode-b',
          agentId: 'zcode',
          acpSessionId: 'zcode-sid-7',
          projectPath: '/repo/main',
          title: 'ZCode resumable',
          createdAt: 1_750_000_000_000,
          updatedAt: 1_750_000_000_000,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          importInfo: {
            tier: 'resumable',
            sourceHarness: 'zcode',
            sourceSessionId: 'z-local-7',
            historyInOriginalTool: true,
          },
        },
      ],
    })
    expect(typeof parsed).not.toBe('string')
    if (typeof parsed !== 'string') {
      expect(parsed.sessions[0]?.externalWorktree).toBe(true)
      expect(parsed.sessions[0]?.worktree).toEqual({
        path: '/repo-wt/feat',
        branch: 'feat/wt',
        base: '',
        baseOid: '',
        externalWorktree: true,
      })
      expect(parsed.sessions[0]?.importInfo).toEqual({
        tier: 'native',
        sourceHarness: 'claude-code',
        sourceSessionId: 'claude-ext-1',
        forked: true,
        sourceConfigDir: '/Users/dev/.claude',
        externalWorktree: true,
      })
      expect(parsed.sessions[1]?.importInfo).toEqual({
        tier: 'resumable',
        sourceHarness: 'zcode',
        sourceSessionId: 'z-local-7',
        historyInOriginalTool: true,
      })
    }
  })
})
