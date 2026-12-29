import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  claudeOutside,
  findHolder,
  outsideConfigDirOf,
  readAgyTail,
  readCodexTail,
  readTail,
} from './outside-sessions'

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

describe('readAgyTail and outsideConfigDirOf', () => {
  const row = (obj: Record<string, unknown>) => JSON.stringify(obj)

  it('tracks offset + digest, skips blank/partial trailing lines, and advances on identical appends', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'transcript.jsonl')
    await writeFile(
      file,
      [
        row({ step_index: 1, type: 'USER_INPUT', text: 'hello' }),
        row({ step_index: 2, type: 'PLANNER_RESPONSE', text: 'world' }),
        '',
        '{"step_index":3,"partial":',
      ].join('\n') + '\n',
    )

    const first = await readAgyTail(file)
    expect(first?.outside).toBe(true)
    expect(first?.uuid).toMatch(/^\d+:[0-9a-f]{16}$/)
    expect(typeof first?.updatedAt).toBe('number')

    // Valid append advances the fingerprint even if payload matches an earlier line.
    await appendFile(file, `${row({ step_index: 2, type: 'PLANNER_RESPONSE', text: 'world' })}\n`)
    const second = await readAgyTail(file)
    expect(second?.uuid).not.toBe(first?.uuid)

    // Non-conversational trailing steps (GENERIC, SYSTEM_MESSAGE, CHECKPOINT, ERROR_MESSAGE) and
    // bare `/compact` USER_INPUT lines do not advance the outside-sync tail fingerprint.
    await appendFile(
      file,
      [
        row({ step_index: 3, type: 'GENERIC', content: 'tool result' }),
        row({ step_index: 4, type: 'SYSTEM_MESSAGE', content: 'background notice' }),
        row({
          step_index: 5,
          type: 'USER_INPUT',
          content:
            '<USER_REQUEST>\n/compact\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-30\n</ADDITIONAL_METADATA>',
        }),
        row({ step_index: 6, type: 'CHECKPOINT', content: '# Resuming from a compaction' }),
        row({ step_index: 7, type: 'ERROR_MESSAGE', error: 'transient retry' }),
        row({ step_index: 8, type: 'USER_INPUT', text: '  /compact  ' }),
      ].join('\n') + '\n',
    )
    const afterInternal = await readAgyTail(file)
    expect(afterInternal?.uuid).toBe(second?.uuid)

    // A `/compact <instructions>` USER_INPUT still counts as a conversational user turn.
    await appendFile(
      file,
      `${row({
        step_index: 9,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n/compact focus on auth\n</USER_REQUEST>',
      })}\n`,
    )
    const afterCompactArgs = await readAgyTail(file)
    expect(afterCompactArgs?.uuid).not.toBe(second?.uuid)

    // Empty or non-object-only files return null.
    const emptyFile = path.join(dir, 'empty.jsonl')
    await writeFile(emptyFile, '\n"not-an-object"\n123\n{broken\n')
    expect(await readAgyTail(emptyFile)).toBeNull()
  })

  it('falls back to importInfo.sourceConfigDir for imported Antigravity records only', () => {
    expect(
      outsideConfigDirOf({
        agentId: 'antigravity',
        importInfo: { sourceHarness: 'antigravity', sourceConfigDir: '/Users/dev/.gemini' },
      }),
    ).toBe('/Users/dev/.gemini')
    expect(
      outsideConfigDirOf({
        agentId: 'antigravity~work',
        configDir: '/Users/dev/.agy-work',
        importInfo: { sourceHarness: 'antigravity', sourceConfigDir: '/Users/dev/.gemini' },
      }),
    ).toBe('/Users/dev/.agy-work')
    expect(
      outsideConfigDirOf({
        agentId: 'codex',
        importInfo: { sourceHarness: 'codex', sourceConfigDir: '/Users/dev/.codex' },
      }),
    ).toBeNull()
  })
})

describe('claudeOutside Antigravity transcript discovery', () => {
  const sessionId = '11111111-2222-3333-4444-555555555555'
  const altSessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

  it('resolves transcripts across default home, <home>/.gemini, <home>, and non-default appDataDir', async () => {
    const root = await tempDir()
    const defaultTranscript = path.join(
      root,
      '.gemini',
      'antigravity-cli',
      'brain',
      sessionId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    await mkdir(path.dirname(defaultTranscript), { recursive: true })
    await writeFile(
      defaultTranscript,
      `${JSON.stringify({ step_index: 1, type: 'USER_INPUT' })}\n`,
      'utf8',
    )

    const altHome = path.join(root, 'alt-home')
    const altTranscript = path.join(
      altHome,
      '.gemini',
      'antigravity',
      'brain',
      altSessionId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    await mkdir(path.dirname(altTranscript), { recursive: true })
    await writeFile(
      altTranscript,
      `${JSON.stringify({ step_index: 1, type: 'USER_INPUT' })}\n`,
      'utf8',
    )

    const reader = claudeOutside({
      platform: 'darwin',
      home: root,
      env: async () => ({}),
      log: () => {},
    })

    const initial = await reader.tail('antigravity', '/repo', sessionId, null)
    expect(initial?.outside).toBe(true)

    await appendFile(
      defaultTranscript,
      `${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE' })}\n`,
      'utf8',
    )
    const updated = await reader.tail('antigravity', '/repo', sessionId, path.join(root, '.gemini'))
    expect(updated?.uuid).not.toBe(initial?.uuid)

    // Accepts both <home>/.gemini and <home> as configDir and falls back across AGY_APP_DATA_DIRS.
    const fromGeminiDir = await reader.tail(
      'antigravity',
      '/repo',
      altSessionId,
      path.join(altHome, '.gemini'),
    )
    const fromHomeDir = await reader.tail('antigravity', '/repo', altSessionId, altHome)
    expect(fromGeminiDir?.outside).toBe(true)
    expect(fromHomeDir?.uuid).toBe(fromGeminiDir?.uuid)

    // Unsafe session ids are rejected safely.
    expect(await reader.tail('antigravity', '/repo', '../escape', null)).toBeNull()
  })
})
