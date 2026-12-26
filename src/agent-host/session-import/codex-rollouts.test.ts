import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { checkCompressedRollout } from './codex-rollouts'
import { codexDiskReader } from './core-cli-readers'
import { SessionImportDiscoveryService } from './discovery-service'
import type { DiskReaderContext } from './reader-types'

let home: string
let codexDir: string
let day: string

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'kettu-codex-rollouts-'))
  codexDir = path.join(home, '.codex')
  day = path.join(codexDir, 'sessions', '2026', '12', '20')
  await mkdir(day, { recursive: true })
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

const at = '2026-12-20T10:00:00.000Z'
const idOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const nameOf = (n: number): string => `rollout-2026-12-20T10-00-00-${idOf(n)}.jsonl`
const line = (type: string, payload: unknown): string =>
  `${JSON.stringify({ timestamp: at, type, payload })}\n`
const history = (n: number, prompt: string, reply: string, filler = ''): string =>
  [
    line('session_meta', { id: idOf(n), cwd: home, timestamp: at }),
    line('event_msg', { type: 'user_message', message: prompt }),
    filler,
    line('event_msg', { type: 'agent_message', message: reply }),
  ].join('')
/** Output of tools, which no list or preview shows. */
const filler = (bytes: number): string =>
  Array.from({ length: Math.ceil(bytes / 4000) }, (_, i) =>
    line('response_item', { type: 'function_call_output', output: `${i} `.repeat(800) }),
  ).join('')

async function write(name: string, bytes: string | Buffer, mtime = at): Promise<string> {
  const file = path.join(day, name)
  await writeFile(file, bytes)
  await utimes(file, new Date(mtime), new Date(mtime))
  return file
}

const context = (): DiskReaderContext => ({
  configDir: codexDir,
  env: {},
  home,
  platform: process.platform as Platform,
  now: () => Date.now(),
})

const makeService = (): SessionImportDiscoveryService =>
  new SessionImportDiscoveryService({
    platform: process.platform as Platform,
    home,
    env: async () => ({}),
    settings: () => ({ agents: {}, addedAgents: [] }),
    listAgents: () => [],
    runningRuntime: () => null,
    isProjectRegistered: () => false,
    findImported: () => null,
  })

/** Every file under the Codex folder with its content and time. */
async function snapshot(): Promise<string[]> {
  const entries = await readdir(codexDir, { recursive: true, withFileTypes: true })
  const files = entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name))
  return Promise.all(
    files.sort().map(async (file) => {
      const hash = createHash('sha256')
        .update(await readFile(file))
        .digest('hex')
      return `${file} ${(await stat(file)).mtimeMs} ${hash}`
    }),
  )
}

describe('compressed Codex rollouts (#10105)', () => {
  it('lists, previews and copies them like plain ones, and leaves their folder as it was', async () => {
    const long = history(2, 'Compressed prompt', 'Compressed reply', filler(600_000))
    await write(nameOf(1), history(1, 'Plain prompt', 'Plain reply'))
    await write(`${nameOf(2)}.zst`, zstdCompressSync(long))
    const before = await snapshot()

    const service = makeService()
    const { sessions, unreadable } = await service.discover({ harnessIds: ['codex'] })
    expect(new Map(sessions.map((s) => [s.acpSessionId, s.title]))).toEqual(
      new Map([
        [idOf(1), 'Plain prompt'],
        [idOf(2), 'Compressed prompt'],
      ]),
    )
    expect(sessions.map((s) => s.updatedAt)).toEqual([at, at])
    expect(unreadable).toBeUndefined()

    const source = { harnessId: 'codex' as const, nativeSessionId: idOf(2) }
    expect(await service.preview(source)).toMatchObject({
      firstPrompt: 'Compressed prompt',
      latestReply: 'Compressed reply',
    })
    expect((await service.extractTurns(source)).map((turn) => turn.text)).toEqual([
      'Compressed prompt',
      'Compressed reply',
    ])
    expect(await snapshot()).toEqual(before)
  })

  it('reads on for a prompt that comes after long instructions', async () => {
    const instructions = filler(400_000)
    const text = line('session_meta', { id: idOf(1), cwd: home }) + instructions
    await write(
      `${nameOf(1)}.zst`,
      zstdCompressSync(text + line('event_msg', { type: 'user_message', message: 'Late prompt' })),
    )
    const service = makeService()
    const [listed] = (await service.discover({ harnessIds: ['codex'] })).sessions
    expect(listed).toMatchObject({ title: null, titlePending: true })
    expect(await service.readTitles([listed!.dedupeKey])).toMatchObject([{ title: 'Late prompt' }])
  })

  it('shows a session that has both forms once, from the newer one', async () => {
    const later = '2026-12-21T10:00:00.000Z'
    const both = async (n: number, plainAt: string, compressedAt: string): Promise<void> => {
      await write(nameOf(n), history(n, `Plain ${n}`, 'Reply'), plainAt)
      const compressed = zstdCompressSync(history(n, `Compressed ${n}`, 'Reply'))
      await write(`${nameOf(n)}.zst`, compressed, compressedAt)
    }
    await both(1, later, at)
    await both(2, at, later)
    await both(3, at, at)
    const { sessions } = await codexDiskReader.list(context())
    expect(sessions.map((s) => s.title).sort()).toEqual(['Compressed 2', 'Plain 1', 'Plain 3'])
    const preview = await codexDiskReader.preview!(context(), idOf(2))
    expect(preview?.firstPrompt).toBe('Compressed 2')
  })

  it('finds a session that Codex compressed after it was listed', async () => {
    const plain = await write(nameOf(1), history(1, 'Prompt', 'Reply'))
    const service = makeService()
    await service.discover({ harnessIds: ['codex'] })
    await write(`${nameOf(1)}.zst`, zstdCompressSync(await readFile(plain)))
    await rm(plain)
    const source = { harnessId: 'codex' as const, nativeSessionId: idOf(1) }
    expect(await service.preview(source)).toMatchObject({ latestReply: 'Reply' })
  })

  it('counts damaged files and lists the others', async () => {
    const whole = zstdCompressSync(history(1, 'Prompt', 'Reply', filler(600_000)))
    await write(`${nameOf(1)}.zst`, whole)
    await write(`${nameOf(2)}.zst`, whole.subarray(0, whole.length - 20))
    await write(`${nameOf(3)}.zst`, 'not compressed at all')
    await write(`${nameOf(4)}.zst`, '')
    await write(`${nameOf(5)}.zst`, whole.subarray(0, 3))
    const { sessions, unreadable } = await makeService().discover({ harnessIds: ['codex'] })
    expect(sessions.map((s) => s.acpSessionId)).toEqual([idOf(1)])
    expect(unreadable).toEqual([{ harnessId: 'codex', count: 4 }])
  })

  it('fails to copy a damaged history rather than copying nothing', async () => {
    const bytes = zstdCompressSync(history(1, 'Prompt', 'Reply', filler(600_000)))
    bytes.fill(0xff, bytes.length - 60, bytes.length - 10)
    await write(`${nameOf(1)}.zst`, bytes)
    const source = { harnessId: 'codex' as const, nativeSessionId: idOf(1) }
    await expect(makeService().extractTurns(source)).rejects.toMatchObject({ code: 'internal' })
  })

  it('lists one that inflates past the limit as too large', { timeout: 60_000 }, async () => {
    // Kilobytes on the disk, more than a gigabyte inflated.
    const bomb = zstdCompressSync(Buffer.alloc(64 * 1024 * 1024))
    const bytes = Buffer.concat([
      zstdCompressSync(history(1, 'Huge', 'Reply')),
      ...Array.from({ length: 17 }, () => bomb),
    ])
    expect(bytes.length).toBeLessThan(1024 * 1024)
    await write(`${nameOf(1)}.zst`, bytes)
    const { sessions } = await makeService().discover({ harnessIds: ['codex'] })
    expect(sessions).toMatchObject([{ acpSessionId: idOf(1), title: 'Huge', tooLarge: true }])
  })

  it('takes the limit by the inflated size, however the blocks are cut', async () => {
    // Each frame's one small block could hold 128 KB, so the headers alone allow for far more.
    const small = zstdCompressSync(history(1, 'Prompt', 'Reply'))
    const file = await write(
      `${nameOf(1)}.zst`,
      Buffer.concat(Array.from({ length: 50 }, () => small)),
    )
    const size = Buffer.byteLength(history(1, 'Prompt', 'Reply')) * 50
    expect(await checkCompressedRollout(file, size)).toBe('ok')
    expect(await checkCompressedRollout(file, size - 1)).toBe('too_large')
  })

  it('lists hundreds of them', { timeout: 60_000 }, async () => {
    const body = filler(2_000_000)
    for (let n = 1; n <= 400; n++) {
      await write(`${nameOf(n)}.zst`, zstdCompressSync(history(n, `Prompt ${n}`, 'Reply', body)))
    }
    const started = performance.now()
    expect((await codexDiskReader.list(context())).sessions).toHaveLength(400)
    const first = performance.now() - started
    expect((await codexDiskReader.list(context())).sessions).toHaveLength(400)
    if (process.env.MEASURE) console.log({ first, again: performance.now() - started - first })
  })

  it('excludes Guardian review and subagent rollouts (.jsonl and .zst) while keeping user threads titled Guardian review (#11345)', async () => {
    const metaHistory = (n: number, meta: Record<string, unknown>, prompt: string): string =>
      [
        line('session_meta', { id: idOf(n), cwd: home, timestamp: at, ...meta }),
        line('event_msg', { type: 'user_message', message: prompt }),
        line('event_msg', { type: 'agent_message', message: 'ok' }),
      ].join('')

    const guardianBoth = metaHistory(
      1,
      { thread_source: 'guardian_review', source: { subagent: { other: 'guardian' } } },
      'Review proposed command',
    )
    const guardianPath = await write(nameOf(1), guardianBoth)
    await write(
      nameOf(2),
      metaHistory(2, { source: { subagent: { other: 'guardian' } } }, 'Guardian review'),
    )
    await write(nameOf(3), metaHistory(3, { thread_source: 'guardian_review' }, 'Guardian review'))
    await write(
      `${nameOf(4)}.zst`,
      zstdCompressSync(
        metaHistory(
          4,
          { thread_source: 'guardian_review', source: { subagent: { other: 'guardian' } } },
          'Compressed guardian review',
        ),
      ),
    )
    await write(
      nameOf(5),
      metaHistory(
        5,
        { source: { subagent: { thread_spawn: { parent_thread_id: idOf(10) } } } },
        'Spawned child task',
      ),
    )
    await write(nameOf(6), metaHistory(6, { source: { subagent: 'review' } }, 'Internal review'))
    await write(nameOf(7), metaHistory(7, { source: { subagent: 'compact' } }, 'Compaction'))
    await write(nameOf(10), metaHistory(10, { source: 'cli' }, 'Guardian review'))
    await writeFile(
      path.join(codexDir, 'session_index.jsonl'),
      `${JSON.stringify({ id: idOf(10), thread_name: 'Guardian review', updated_at: at })}\n`,
    )

    const listed = await codexDiskReader.list(context())
    expect(listed.unreadable ?? 0).toBe(0)
    expect(listed.sessions.map((s) => s.nativeSessionId)).toEqual([idOf(10)])
    expect(listed.sessions[0]?.title).toBe('Guardian review')

    const discovered = await makeService().discover({ harnessIds: ['codex'] })
    expect(discovered.total).toBe(1)
    expect(discovered.sessions.map((s) => s.acpSessionId)).toEqual([idOf(10)])
    expect(discovered.projects).toEqual([
      expect.objectContaining({ path: home, sessionCount: 1, importableCount: 1 }),
    ])

    const searched = await makeService().discover({
      harnessIds: ['codex'],
      query: 'Guardian review',
    })
    expect(searched.total).toBe(1)
    expect(searched.sessions.map((s) => s.acpSessionId)).toEqual([idOf(10)])

    // Original rollout file on disk remains untouched.
    expect(await readFile(guardianPath, 'utf8')).toBe(guardianBoth)
  })

  it('keeps an older compressed parent when a newer subagent rollout replays its session_meta (#11345)', async () => {
    const olderAt = '2026-12-20T09:00:00.000Z'
    const newerAt = '2026-12-20T11:00:00.000Z'
    const parentId = idOf(20)
    const childId = idOf(21)

    await write(
      `${nameOf(20)}.zst`,
      zstdCompressSync(
        [
          line('session_meta', { id: parentId, cwd: home, timestamp: olderAt, source: 'cli' }),
          line('event_msg', { type: 'user_message', message: 'Parent prompt' }),
          line('event_msg', { type: 'agent_message', message: 'Parent reply' }),
        ].join(''),
      ),
      olderAt,
    )
    await write(
      nameOf(21),
      [
        line('session_meta', {
          id: childId,
          cwd: home,
          timestamp: newerAt,
          thread_source: 'guardian_review',
          source: { subagent: { other: 'guardian' } },
        }),
        line('session_meta', { id: parentId, cwd: home, timestamp: olderAt, source: 'cli' }),
        line('event_msg', { type: 'user_message', message: 'Replayed review' }),
      ].join(''),
      newerAt,
    )
    await writeFile(
      path.join(codexDir, 'session_index.jsonl'),
      `${JSON.stringify({ id: parentId, thread_name: 'Parent thread', updated_at: olderAt })}\n`,
    )

    const listed = await codexDiskReader.list(context())
    expect(listed.unreadable ?? 0).toBe(0)
    expect(listed.sessions).toHaveLength(1)
    expect(listed.sessions[0]).toMatchObject({
      nativeSessionId: parentId,
      title: 'Parent thread',
    })
  })

  it('keeps both parent and forked user threads with distinct ids when the fork replays parent session_meta (#11345)', async () => {
    const olderAt = '2026-12-20T09:00:00.000Z'
    const newerAt = '2026-12-20T11:00:00.000Z'
    const parentId = idOf(22)
    const forkId = idOf(23)

    await write(
      `${nameOf(22)}.zst`,
      zstdCompressSync(
        [
          line('session_meta', { id: parentId, cwd: home, timestamp: olderAt, source: 'cli' }),
          line('event_msg', { type: 'user_message', message: 'Original prompt' }),
        ].join(''),
      ),
      olderAt,
    )
    await write(
      nameOf(23),
      [
        line('session_meta', {
          id: forkId,
          cwd: home,
          timestamp: newerAt,
          forked_from_id: parentId,
          source: 'cli',
        }),
        line('session_meta', { id: parentId, cwd: home, timestamp: olderAt, source: 'cli' }),
        line('event_msg', { type: 'user_message', message: 'Forked prompt' }),
      ].join(''),
      newerAt,
    )

    const listed = await codexDiskReader.list(context())
    const byId = new Map(listed.sessions.map((s) => [s.nativeSessionId, s]))
    expect([...byId.keys()].sort()).toEqual([parentId, forkId])
    expect(byId.get(parentId)?.title).toBe('Original prompt')
    expect(byId.get(forkId)?.title).toBe('Forked prompt')
  })

  it('keeps a user thread when a later replayed session_meta carries subagent metadata (#11345)', async () => {
    const userId = idOf(24)
    await write(
      nameOf(24),
      [
        line('session_meta', { id: userId, cwd: home, timestamp: at, source: 'cli' }),
        line('session_meta', {
          id: idOf(25),
          cwd: home,
          timestamp: at,
          thread_source: 'guardian_review',
          source: { subagent: { other: 'guardian' } },
        }),
        line('event_msg', { type: 'user_message', message: 'User thread with replay' }),
      ].join(''),
    )

    const listed = await codexDiskReader.list(context())
    expect(listed.sessions).toHaveLength(1)
    expect(listed.sessions[0]).toMatchObject({
      nativeSessionId: userId,
      title: 'User thread with replay',
    })
  })
})
