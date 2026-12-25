import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claudeOutside, findHolder, readCodexTail, readTail } from './outside-sessions'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-outside-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('findHolder', () => {
  it('skips own PIDs before probing liveness or reading session files', async () => {
    const dir = await tempDir()
    // Even if the file is a directory (which would fail readFile) or claims a non-sdk entrypoint,
    // own PIDs are skipped before calling isAlive or touching the filesystem.
    await mkdir(path.join(dir, '4242.json'))
    await writeFile(
      path.join(dir, '4243.json'),
      JSON.stringify({ pid: 4243, sessionId: 'sess-1', entrypoint: 'cli', status: 'busy' }),
    )

    const probed: number[] = []
    const holder = await findHolder(
      dir,
      'sess-1',
      (pid) => {
        probed.push(pid)
        return true
      },
      new Set([4242, 4243]),
    )

    expect(holder).toBeNull()
    expect(probed).toEqual([])
  })

  it('finds an external holder while skipping own, dead, and sdk-entrypoint PIDs', async () => {
    const dir = await tempDir()
    await writeFile(
      path.join(dir, '1001.json'),
      JSON.stringify({ pid: 1001, sessionId: 'sess-1', entrypoint: 'cli', status: 'busy' }),
    )
    await writeFile(
      path.join(dir, '1002.json'),
      JSON.stringify({ pid: 1002, sessionId: 'sess-1', entrypoint: 'cli', status: 'idle' }),
    )
    await writeFile(
      path.join(dir, '1003.json'),
      JSON.stringify({ pid: 1003, sessionId: 'sess-1', entrypoint: 'sdk-ts', status: 'busy' }),
    )
    await writeFile(
      path.join(dir, '1004.json'),
      JSON.stringify({ pid: 1004, sessionId: 'sess-1', entrypoint: 'cli', status: 'busy' }),
    )

    const probed: number[] = []
    const alivePids = new Set([1001, 1003, 1004])
    const holder = await findHolder(
      dir,
      'sess-1',
      (pid) => {
        probed.push(pid)
        return alivePids.has(pid)
      },
      new Set([1001]),
    )

    expect(holder).toEqual({ pid: 1004, entrypoint: 'cli', busy: true })
    expect(probed).not.toContain(1001)
  })

  it('detects other SDK clients such as sdk-cli and sdk-py as external holders while skipping sdk-ts and own', async () => {
    const dir = await tempDir()
    await writeFile(
      path.join(dir, '4001.json'),
      JSON.stringify({ pid: 4001, sessionId: 'sess-1', entrypoint: 'sdk-ts', status: 'busy' }),
    )
    await writeFile(
      path.join(dir, '4002.json'),
      JSON.stringify({ pid: 4002, sessionId: 'sess-1', entrypoint: 'kettu', status: 'busy' }),
    )
    expect(await findHolder(dir, 'sess-1', () => true, new Set(), 'kettu')).toBeNull()

    for (const [pid, entrypoint] of [
      [4003, 'sdk-cli'],
      [4004, 'sdk-py'],
    ] as const) {
      const sub = await tempDir()
      await writeFile(
        path.join(sub, `${pid}.json`),
        JSON.stringify({ pid, sessionId: 'sess-1', entrypoint, status: 'busy' }),
      )
      expect(await findHolder(sub, 'sess-1', () => true, new Set(), 'kettu')).toEqual({
        pid,
        entrypoint,
        busy: true,
      })
      // Kettu's own PID is still skipped even if it had another entrypoint.
      expect(await findHolder(sub, 'sess-1', () => true, new Set([pid]), 'kettu')).toBeNull()
    }
  })

  it("skips a process under Kettu's own entry point and finds one under another", async () => {
    const dir = await tempDir()
    await writeFile(
      path.join(dir, '3001.json'),
      JSON.stringify({ pid: 3001, sessionId: 'sess-1', entrypoint: 'kettu', status: 'busy' }),
    )
    expect(await findHolder(dir, 'sess-1', () => true, new Set(), 'kettu')).toBeNull()

    await writeFile(
      path.join(dir, '3002.json'),
      JSON.stringify({ pid: 3002, sessionId: 'sess-1', entrypoint: 'cli', status: 'idle' }),
    )
    expect(await findHolder(dir, 'sess-1', () => true, new Set(), 'kettu')).toEqual({
      pid: 3002,
      entrypoint: 'cli',
      busy: false,
    })
  })

  it('skips entries whose inner pid belongs to Kettu even when filename pid differs', async () => {
    const dir = await tempDir()
    await writeFile(
      path.join(dir, '2000.json'),
      JSON.stringify({ pid: 2001, sessionId: 'sess-1', entrypoint: 'cli', status: 'idle' }),
    )

    const holder = await findHolder(dir, 'sess-1', () => true, new Set([2001]))
    expect(holder).toBeNull()
  })
})

describe('readTail', () => {
  const line = (uuid: string, entrypoint: string): string =>
    JSON.stringify({ type: 'assistant', uuid, entrypoint, message: { role: 'assistant' } })

  it("takes the last message as Kettu's own under its entry point or an SDK one", async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'session.jsonl')
    for (const entrypoint of ['kettu', 'sdk-ts']) {
      await writeFile(file, `${line('a', 'cli')}\n${line('b', entrypoint)}\n`)
      expect(await readTail(file, 'kettu')).toEqual({ uuid: 'b', outside: false })
    }
  })

  it('takes a message written under another entry point including sdk-cli and sdk-py as from outside', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'session.jsonl')
    for (const entrypoint of ['cli', 'claude-desktop', 'another-app', 'sdk-cli', 'sdk-py', 'sdk']) {
      await writeFile(file, `${line('a', 'kettu')}\n${line('b', entrypoint)}\n`)
      expect(await readTail(file, 'kettu')).toEqual({ uuid: 'b', outside: true })
    }
  })
})

describe('readCodexTail', () => {
  const row = (value: Record<string, unknown>): string => JSON.stringify(value)

  it('returns a stable tail fingerprint for the last non-metadata record and ignores broken trailing lines', async () => {
    const dir = await tempDir()
    const file = path.join(
      dir,
      'rollout-2026-12-20T10-00-00-019b1234-5678-7abc-8def-1234567890ab.jsonl',
    )
    await writeFile(
      file,
      [
        row({
          timestamp: '2026-12-20T10:00:00.000Z',
          type: 'session_meta',
          payload: { id: '019b1234-5678-7abc-8def-1234567890ab', cwd: '/work/app' },
        }),
        row({
          timestamp: '2026-12-20T10:00:01.000Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
        }),
        row({
          timestamp: '2026-12-20T10:00:02.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'hello' }],
          },
        }),
        '{incomplete-json-tail',
      ].join('\r\n') + '\r\n\r\n',
    )

    const first = await readCodexTail(file)
    const second = await readCodexTail(file, { chunk: 32 })
    expect(first).not.toBeNull()
    expect(first?.outside).toBe(true)
    expect(typeof first?.updatedAt).toBe('number')
    expect(second?.uuid).toBe(first?.uuid)

    // Appending only metadata lines does not advance the tail.
    await appendFile(
      file,
      [
        row({
          timestamp: '2026-12-20T10:00:03.000Z',
          type: 'session_meta',
          payload: { id: '019b1234-5678-7abc-8def-1234567890ab', cwd: '/work/app' },
        }),
        row({
          timestamp: '2026-12-20T10:00:04.000Z',
          type: 'event_msg',
          payload: { type: 'thread_settings_applied' },
        }),
      ].join('\n') + '\n',
    )
    const afterMeta = await readCodexTail(file)
    expect(afterMeta?.uuid).toBe(first?.uuid)

    // Appending an identical response line still advances the tail via byte offset.
    await appendFile(
      file,
      `${row({
        timestamp: '2026-12-20T10:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'hello' }],
        },
      })}\n`,
    )
    const afterAppend = await readCodexTail(file)
    expect(afterAppend?.uuid).not.toBe(first?.uuid)
  })

  it('returns null for session_meta-only rollouts and compressed .zst archives', async () => {
    const dir = await tempDir()
    const headerOnly = path.join(dir, 'rollout-header-only.jsonl')
    await writeFile(
      headerOnly,
      `${row({ type: 'session_meta', payload: { id: 't1', cwd: '/work/app' } })}\n`,
    )
    expect(await readCodexTail(headerOnly)).toBeNull()

    const compressed = path.join(dir, 'rollout-old.jsonl.zst')
    await writeFile(compressed, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]))
    expect(await readCodexTail(compressed)).toBeNull()
  })
})

describe('claudeOutside Codex rollout discovery', () => {
  const threadId = '019b1234-5678-7abc-8def-1234567890ab'

  it('resolves rollouts under CODEX_HOME, custom configDir, and survives archive moves', async () => {
    const root = await tempDir()
    const codexHomeDir = path.join(root, 'custom-codex-home')
    const altConfigDir = path.join(root, 'work-codex')
    const dayDir = path.join(codexHomeDir, 'sessions', '2026', '12', '20')
    const archivedDir = path.join(codexHomeDir, 'archived_sessions')
    const altDayDir = path.join(altConfigDir, 'sessions', '2026', '12', '20')
    await mkdir(dayDir, { recursive: true })
    await mkdir(archivedDir, { recursive: true })
    await mkdir(altDayDir, { recursive: true })

    const rolloutName = `rollout-2026-12-20T10-00-00-${threadId}.jsonl`
    const rolloutPath = path.join(dayDir, rolloutName)
    await writeFile(
      rolloutPath,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: '/repo' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'turn 1' } }),
      ].join('\n') + '\n',
    )

    const altThreadId = '019b1234-5678-7abc-8def-abcdefabcdef'
    const altRollout = path.join(altDayDir, `rollout-2026-12-20T10-00-00-${altThreadId}.jsonl`)
    await writeFile(
      altRollout,
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'alt 1' } }) +
        '\n',
    )

    const reader = claudeOutside({
      platform: 'darwin',
      home: root,
      env: async () => ({}),
      codexEnv: async () => ({ CODEX_HOME: codexHomeDir }),
      log: () => {},
    })

    const initial = await reader.tail('codex', '/repo', threadId, null)
    expect(initial?.outside).toBe(true)

    // External CLI appends a second turn: tail changes.
    await appendFile(
      rolloutPath,
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'reply 2' },
      }) + '\n',
    )
    const updated = await reader.tail('codex', '/repo', threadId, null)
    expect(updated?.uuid).not.toBe(initial?.uuid)

    // Moving the rollout into archived_sessions invalidates the cached path and still reads it.
    const movedPath = path.join(archivedDir, rolloutName)
    await rename(rolloutPath, movedPath)
    const afterMove = await reader.tail('codex', '/repo', threadId, null)
    expect(afterMove?.uuid).toBe(updated?.uuid)

    // Explicit configDir takes precedence over CODEX_HOME for multi-instance Codex agents.
    const altTail = await reader.tail('codex~work', '/repo', altThreadId, altConfigDir)
    expect(altTail?.outside).toBe(true)

    // Non-UUID session ids are rejected safely.
    expect(await reader.tail('codex', '/repo', '../escape', null)).toBeNull()
  })
})
