import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import { inUsageWorker } from '../testing/usage-worker'
import { UsageManager } from './manager'
import type { FileCursor, ScanContext, UsageRow } from './model'
import { claudeReader } from './readers/claude'
import { codebuddyReader } from './readers/codebuddy'
import { codexReader } from './readers/codex'
import { copilotReader } from './readers/copilot'
import { deepseekReader, scanZstdFrames } from './readers/deepseek'
import { geminiReader, parseGeminiSessionDocument } from './readers/gemini'
import { grokReader } from './readers/grok'
import { kimiReader } from './readers/kimi'
import { minimaxReader } from './readers/minimax'
import { ompReader } from './readers/omp'
import { piReader } from './readers/pi'
import { qoderCnReader, qoderReader } from './readers/qoder'
import { UsageStore } from './store'

const dirs: string[] = []

function tempDir(prefix = 'kettu-usage-cli-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function createScanContext(
  home: string,
  env: Record<string, string | undefined> = {},
  extraPaths: readonly string[] = [],
  excludePaths: readonly string[] = [],
) {
  const rows: UsageRow[] = []
  const cursors = new Map<string, FileCursor>()
  const controller = new AbortController()
  const ctx: ScanContext = {
    platform: process.platform,
    home,
    env,
    signal: controller.signal,
    extraPaths,
    excludePaths,
    cursor: (id) => cursors.get(id) ?? null,
    commit: (batch, cursor) => {
      rows.push(...batch)
      cursors.set(cursor.id, cursor)
    },
    plan: () => {},
    done: () => {},
    log: () => {},
  }
  return { ctx, rows, cursors }
}

function writeClaudeTranscript(
  configDir: string,
  sessionId: string,
  msgId: string,
  input: number,
  output: number,
  timestamp = '2026-12-20T10:00:00.000Z',
): string {
  const dir = path.join(configDir, 'projects', 'demo-proj')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${sessionId}.jsonl`)
  const line = JSON.stringify({
    type: 'assistant',
    timestamp,
    sessionId,
    cwd: '/repo/demo',
    message: {
      id: msgId,
      model: 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  })
  appendFileSync(file, `${line}\n`, 'utf8')
  return file
}

function writeCodexRollout(
  codexDir: string,
  rolloutId: string,
  input: number,
  output: number,
  timestamp = '2026-12-20T10:00:00.000Z',
): string {
  const dir = path.join(codexDir, 'sessions', '2026', '12', '20')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `rollout-2026-12-20T10-00-00-${rolloutId}.jsonl`)
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      timestamp,
      payload: { id: rolloutId, cwd: '/repo/codex' },
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp,
      payload: { model: 'gpt-5.4' },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp,
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: input,
            cached_input_tokens: 0,
            output_tokens: output,
          },
          last_token_usage: {
            input_tokens: input,
            cached_input_tokens: 0,
            output_tokens: output,
          },
        },
      },
    }),
  ]
  writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  return file
}

function createStore(
  file: string,
  readers = [claudeReader],
  onChanged: () => void = () => {},
): UsageStore {
  return new UsageStore({
    file,
    createWorker: (dbFile) => inUsageWorker(dbFile, readers),
    log: () => {},
    onChanged,
    onProgress: () => {},
    onStatus: () => {},
  })
}

describe('multi-directory auto-discovery for Claude Code and Codex (#8436)', () => {
  it('auto-discovers default ~/.claude, sibling ~/.claude-*, nested profiles, and Claude Desktop homes while excluding added instance dirs', async () => {
    const home = tempDir()
    const customPrimary = path.join(home, '.claude-primary')
    const defaultDir = path.join(home, '.claude')
    const workDir = path.join(home, '.claude-work')
    const nestedProfile = path.join(home, '.claude-profiles', 'team')
    const addedOwned = path.join(home, '.claude-added')
    const desktopBase =
      process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', 'Claude')
        : process.platform === 'win32'
          ? path.join(home, 'AppData', 'Roaming', 'Claude')
          : path.join(home, '.config', 'Claude')
    const desktopClaude = path.join(
      desktopBase,
      'local-agent-mode-sessions',
      'org-1',
      'user-1',
      'local_sess1',
      '.claude',
    )

    writeClaudeTranscript(customPrimary, 's-prim', 'msg-prim', 100, 20)
    writeClaudeTranscript(defaultDir, 's-def', 'msg-def', 200, 30)
    writeClaudeTranscript(workDir, 's-work', 'msg-work', 300, 40)
    writeClaudeTranscript(nestedProfile, 's-nest', 'msg-nest', 400, 50)
    writeClaudeTranscript(addedOwned, 's-added', 'msg-added', 500, 60)
    writeClaudeTranscript(desktopClaude, 's-desk', 'msg-desk', 600, 70)

    const env = { CLAUDE_CONFIG_DIR: customPrimary }
    const locations = claudeReader.locations(
      env,
      home,
      process.platform,
      [],
      [path.join(addedOwned, 'projects')],
    )
    expect(locations).toContain(path.join(customPrimary, 'projects'))
    expect(locations).toContain(path.join(defaultDir, 'projects'))
    expect(locations).toContain(path.join(workDir, 'projects'))
    expect(locations).toContain(path.join(nestedProfile, 'projects'))
    expect(locations).toContain(path.join(desktopClaude, 'projects'))
    expect(locations).not.toContain(path.join(addedOwned, 'projects'))

    const scan = createScanContext(home, env, [], [path.join(addedOwned, 'projects')])
    const found = await claudeReader.scan(scan.ctx)
    expect(found).toBe(true)
    const keys = scan.rows.map((r) => r.key).sort()
    expect(keys).toEqual([
      'claude:msg-def',
      'claude:msg-desk',
      'claude:msg-nest',
      'claude:msg-prim',
      'claude:msg-work',
    ])
  })

  it('keeps added claude-code~* attribution intact when added instance uses a ~/.claude-* folder', async () => {
    const home = tempDir()
    const dbFile = path.join(home, 'usage.db')
    const defaultDir = path.join(home, '.claude')
    const externalDir = path.join(home, '.claude-cli-only')
    const addedDir = path.join(home, '.claude-work')

    writeClaudeTranscript(defaultDir, 's1', 'm1', 100, 10)
    writeClaudeTranscript(externalDir, 's2', 'm2', 200, 20)
    writeClaudeTranscript(addedDir, 's3', 'm3', 300, 30)

    const store = createStore(dbFile, [claudeReader])
    const manager = new UsageManager({
      store,
      readers: [claudeReader],
      addedAgents: ['claude-code~work' as AgentId],
      fromComputer: true,
      platform: process.platform,
      home,
      env: async (id) => (id === 'claude-code~work' ? { CLAUDE_CONFIG_DIR: addedDir } : {}),
      isScratch: () => false,
      log: () => {},
      changed: () => {},
      status: () => {},
      timings: { enableWatcher: false },
    })

    try {
      await store.ready
      await manager.sync()
      const dayStart = Date.UTC(2026, 11, 20, 0, 0, 0)
      const dayEnd = Date.UTC(2026, 11, 21, 0, 0, 0)
      const summary = await manager.summary([dayStart, dayEnd], dayStart, dayEnd, 'computer')
      const byAgent = Object.fromEntries(summary.days.map((d) => [d.agentId, d]))
      // Default claude-code gets ~/.claude + auto-discovered ~/.claude-cli-only, NOT ~/.claude-work.
      expect(byAgent['claude-code']).toMatchObject({ input: 300, output: 30 })
      expect(byAgent['claude-code~work']).toMatchObject({ input: 300, output: 30 })
    } finally {
      await manager.close()
    }
  })

  it('auto-discovers default ~/.codex and sibling ~/.codex-* while respecting excluded added codex~* homes', async () => {
    const home = tempDir()
    const primary = path.join(home, '.codex-main')
    const defaultCodex = path.join(home, '.codex')
    const extraCodex = path.join(home, '.codex-extra')
    const addedCodex = path.join(home, '.codex-work')

    writeCodexRollout(primary, '01950000-0000-7000-8000-000000000001', 100, 10)
    writeCodexRollout(defaultCodex, '01950000-0000-7000-8000-000000000002', 200, 20)
    writeCodexRollout(extraCodex, '01950000-0000-7000-8000-000000000003', 300, 30)
    writeCodexRollout(addedCodex, '01950000-0000-7000-8000-000000000004', 400, 40)

    const env = { CODEX_HOME: primary }
    const excluded = [path.join(addedCodex, 'sessions'), path.join(addedCodex, 'archived_sessions')]
    const locations = codexReader.locations(env, home, process.platform, [], excluded)
    expect(locations).toContain(path.join(primary, 'sessions'))
    expect(locations).toContain(path.join(defaultCodex, 'sessions'))
    expect(locations).toContain(path.join(extraCodex, 'sessions'))
    expect(locations).not.toContain(path.join(addedCodex, 'sessions'))

    const scan = createScanContext(home, env, [], excluded)
    expect(await codexReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows).toHaveLength(3)
    const totalInput = scan.rows.reduce((sum, r) => sum + r.input, 0)
    expect(totalInput).toBe(600)
  })
})

describe('live external log watcher and turn-end log sync (#8436)', () => {
  it('automatically scans newly written external Claude CLI logs via directory watcher', async () => {
    const home = tempDir()
    const dbFile = path.join(home, 'usage.db')
    const claudeDir = path.join(home, '.claude')
    mkdirSync(path.join(claudeDir, 'projects', 'demo-proj'), { recursive: true })

    let changeCount = 0
    let manager: UsageManager | null = null
    const store = createStore(dbFile, [claudeReader], () => {
      manager?.rowsChanged()
    })
    manager = new UsageManager({
      store,
      readers: [claudeReader],
      fromComputer: true,
      platform: process.platform,
      home,
      env: async () => ({}),
      isScratch: () => false,
      log: () => {},
      changed: () => {
        changeCount++
      },
      status: () => {},
      timings: {
        firstScanMs: 60_000,
        intervalMs: 60_000,
        watchDebounceMs: 60,
        turnSyncDebounceMs: 50,
        enableWatcher: true,
      },
    })

    try {
      await store.ready
      await manager.sync()
      // Now simulate an external `claude` CLI writing a brand-new transcript file.
      writeClaudeTranscript(claudeDir, 'live-sess', 'live-msg-1', 777, 88)

      const dayStart = Date.UTC(2026, 11, 20, 0, 0, 0)
      const dayEnd = Date.UTC(2026, 11, 21, 0, 0, 0)
      const deadline = Date.now() + 30_000
      // macOS can drop what happens in a folder just as its watch begins, so a CLI that goes on
      // writing is what is told of for sure.
      let writeAgainAt = Date.now() + 5_000
      let foundInput = 0
      while (Date.now() < deadline) {
        const summary = await manager.summary([dayStart, dayEnd], dayStart, dayEnd, 'computer')
        foundInput = summary.days.find((d) => d.agentId === 'claude-code')?.input ?? 0
        if (foundInput === 777 && changeCount > 0) break
        if (Date.now() >= writeAgainAt) {
          writeAgainAt = Date.now() + 5_000
          writeClaudeTranscript(claudeDir, 'live-sess', 'live-msg-1', 777, 88)
        }
        await new Promise((resolve) => setTimeout(resolve, 60))
      }
      expect(foundInput).toBe(777)
      expect(changeCount).toBeGreaterThan(0)
    } finally {
      await manager.close()
    }
  }, 40_000)

  it('schedules a debounced log sync when record() writes a Kettu turn under fromComputer', async () => {
    const home = tempDir()
    const dbFile = path.join(home, 'usage.db')
    const claudeDir = path.join(home, '.claude')
    writeClaudeTranscript(claudeDir, 'turn-sess', 'turn-msg-1', 111, 11)

    const store = createStore(dbFile, [claudeReader])
    const manager = new UsageManager({
      store,
      readers: [claudeReader],
      fromComputer: true,
      platform: process.platform,
      home,
      env: async () => ({}),
      isScratch: () => false,
      log: () => {},
      changed: () => {},
      status: () => {},
      timings: {
        firstScanMs: 60_000,
        intervalMs: 60_000,
        turnSyncDebounceMs: 50,
        enableWatcher: false,
      },
    })

    try {
      await store.ready
      await manager.sync()
      // Append a new log entry, then notify via record() as a Kettu turn ending would.
      writeClaudeTranscript(claudeDir, 'turn-sess', 'turn-msg-2', 222, 22)
      manager.record([
        {
          key: 'kettu:turn-sess:t1:claude-sonnet-4-6',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 'turn-sess',
          project: '/repo/demo',
          model: 'claude-sonnet-4-6',
          at: Date.UTC(2026, 11, 20, 10, 5, 0),
          input: 222,
          output: 22,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
      ])

      const dayStart = Date.UTC(2026, 11, 20, 0, 0, 0)
      const dayEnd = Date.UTC(2026, 11, 21, 0, 0, 0)
      const deadline = Date.now() + 10_000
      let totalInput = 0
      while (Date.now() < deadline) {
        const summary = await manager.summary([dayStart, dayEnd], dayStart, dayEnd, 'computer')
        totalInput = summary.days.find((d) => d.agentId === 'claude-code')?.input ?? 0
        if (totalInput === 333) break
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
      expect(totalInput).toBe(333)
    } finally {
      await manager.close()
    }
  })
})

describe('Gemini CLI reader (#8436)', () => {
  it('counts a lone $set once, even with an old subagent cursor (#12434)', async () => {
    const home = tempDir()
    const dir = path.join(home, '.gemini', 'tmp', 'proj', 'chats', 'parent')
    mkdirSync(dir, { recursive: true })
    const message = { id: 'm1', type: 'gemini', tokens: { input: 1000, output: 100 } }
    const line = JSON.stringify({ $set: { sessionId: 'child', messages: [message] } })
    const file = path.join(dir, 'snapshot.jsonl')
    writeFileSync(file, `${line}\n`)
    writeFileSync(path.join(dir, 'pending.jsonl'), JSON.stringify(message))

    const expected = { key: 'gemini:child:m1', sessionId: 'parent', input: 1000, output: 100 }
    const scan = createScanContext(home)
    expect(await geminiReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows).toMatchObject([expected])

    // The old reader saved the full cursor without the row.
    const cursor = scan.cursors.get(file)!
    expect(cursor.offset).toBe(Buffer.byteLength(line) + 1)
    const recovery = createScanContext(home)
    recovery.cursors.set(file, { ...cursor, state: null })
    await geminiReader.scan(recovery.ctx)
    await geminiReader.scan(recovery.ctx)
    expect(recovery.rows).toMatchObject([{ ...expected, insertOnly: true }])
  })

  it('replays JSONL ($set, $rewindTo, upsert), skips migrated .json, subtracts cached from input, and preserves thoughts', async () => {
    const home = tempDir()
    const projDir = path.join(home, '.gemini', 'tmp', 'proj-hash')
    const chatsDir = path.join(projDir, 'chats')
    mkdirSync(chatsDir, { recursive: true })
    writeFileSync(path.join(projDir, '.project_root'), '/repo/gemini-app\n', 'utf8')

    // Migrated pair: both .json and .jsonl share stem -> only .jsonl should be scanned.
    writeFileSync(
      path.join(chatsDir, 'session-2026-12-20-abc.json'),
      JSON.stringify({
        sessionId: 'gem-1',
        messages: [
          {
            id: 'legacy-only',
            type: 'gemini',
            model: 'gemini-2.5-pro',
            timestamp: '2026-12-20T09:00:00Z',
            tokens: { input: 9999, output: 999, cached: 0, thoughts: 0 },
          },
        ],
      }),
      'utf8',
    )

    const jsonlLines = [
      JSON.stringify({ sessionId: 'gem-1', kind: 'main' }),
      JSON.stringify({ id: 'u1', type: 'user', content: 'hi' }),
      JSON.stringify({
        id: 'm1',
        type: 'gemini',
        model: 'gemini-2.5-pro',
        timestamp: '2026-12-20T10:00:00Z',
        tokens: { input: 1000, output: 200, cached: 600, thoughts: 50 },
      }),
      JSON.stringify({
        id: 'm2',
        type: 'gemini',
        model: 'gemini-2.5-pro',
        timestamp: '2026-12-20T10:01:00Z',
        tokens: { input: 500, output: 100, cached: 0, thoughts: 0 },
      }),
      // Rewind drops m2, then m1 is updated in place with higher tokens.
      JSON.stringify({ $rewindTo: 'm2' }),
      JSON.stringify({
        id: 'm1',
        type: 'gemini',
        model: 'gemini-2.5-pro',
        timestamp: '2026-12-20T10:00:05Z',
        tokens: { input: 1200, output: 250, cached: 700, thoughts: 80 },
      }),
    ]
    writeFileSync(
      path.join(chatsDir, 'session-2026-12-20-abc.jsonl'),
      `${jsonlLines.join('\n')}\n`,
      'utf8',
    )

    // Standalone legacy .json file (no .jsonl peer).
    writeFileSync(
      path.join(chatsDir, 'session-2026-12-19-old.json'),
      JSON.stringify({
        id: 'legacy-document',
        sessionId: 'gem-old',
        messages: [
          {
            id: 'old-1',
            type: 'gemini',
            model: 'gemini-2.5-flash',
            timestamp: '2026-12-19T08:00:00Z',
            tokens: { input: 400, output: 80, cached: 100, thoughts: 0 },
          },
        ],
      }),
      'utf8',
    )

    expect(parseGeminiSessionDocument(`${jsonlLines.join('\n')}\n`)?.messages).toHaveLength(2)

    const scan = createScanContext(home)
    expect(await geminiReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows).toHaveLength(2)
    const m1 = scan.rows.find((r) => r.key === 'gemini:gem-1:m1')
    expect(m1).toMatchObject({
      agentId: 'gemini',
      project: '/repo/gemini-app',
      model: 'gemini-2.5-pro',
      input: 500, // 1200 - 700 cached
      output: 250,
      reasoning: 80,
      cacheRead: 700,
    })
    const oldRow = scan.rows.find((r) => r.key === 'gemini:gem-old:old-1')
    expect(oldRow).toMatchObject({
      input: 300,
      output: 80,
      reasoning: null,
      cacheRead: 100,
    })
  })

  it('imports subagent JSONL transcripts under chats/<mainSessionId>/ attributed to the project without double counting', async () => {
    const home = tempDir()
    const projDir = path.join(home, '.gemini', 'tmp', 'proj-sub')
    const chatsDir = path.join(projDir, 'chats')
    const subDir = path.join(chatsDir, 'parent-1111')
    const deepDir = path.join(subDir, 'nested')
    mkdirSync(deepDir, { recursive: true })
    writeFileSync(path.join(projDir, '.project_root'), '/repo/gemini-sub\n', 'utf8')

    writeFileSync(
      path.join(chatsDir, 'session-2026-12-20-parent.jsonl'),
      `${[
        JSON.stringify({ sessionId: 'parent-1111', kind: 'main' }),
        JSON.stringify({
          id: 'm1',
          type: 'gemini',
          model: 'gemini-2.5-pro',
          timestamp: '2026-12-20T10:00:00Z',
          tokens: { input: 1000, output: 100, cached: 0, thoughts: 0 },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    const subFile = path.join(subDir, 'sub-2222.jsonl')
    writeFileSync(
      subFile,
      `${[
        JSON.stringify({ sessionId: 'sub-2222', kind: 'subagent' }),
        JSON.stringify({
          id: 'm1',
          type: 'gemini',
          model: 'gemini-2.5-pro',
          timestamp: '2026-12-20T10:01:00Z',
          tokens: { input: 50000, output: 5000, cached: 10000, thoughts: 2000 },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    // Non-jsonl files and deeper subdirectories inside chats/<mainSessionId>/ are ignored.
    writeFileSync(
      path.join(subDir, 'metadata.json'),
      JSON.stringify({
        sessionId: 'ignored-meta',
        messages: [
          {
            id: 'x1',
            type: 'gemini',
            model: 'gemini-2.5-pro',
            tokens: { input: 999, output: 99, cached: 0, thoughts: 0 },
          },
        ],
      }),
      'utf8',
    )
    writeFileSync(
      path.join(deepDir, 'too-deep.jsonl'),
      `${[
        JSON.stringify({ sessionId: 'deep-1', kind: 'subagent' }),
        JSON.stringify({
          id: 'd1',
          type: 'gemini',
          model: 'gemini-2.5-pro',
          tokens: { input: 777, output: 77, cached: 0, thoughts: 0 },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    const scan = createScanContext(home)
    expect(await geminiReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows.map((r) => r.key).sort()).toEqual([
      'gemini:parent-1111:m1',
      'gemini:sub-2222:m1',
    ])
    expect(scan.rows.find((r) => r.key === 'gemini:sub-2222:m1')).toMatchObject({
      agentId: 'gemini',
      sessionId: 'parent-1111',
      project: '/repo/gemini-sub',
      model: 'gemini-2.5-pro',
      input: 40000,
      output: 5000,
      reasoning: 2000,
      cacheRead: 10000,
    })

    // Unchanged subagent file is not re-read on the next scan.
    const countAfterFirst = scan.rows.length
    expect(await geminiReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows).toHaveLength(countAfterFirst)

    // Updating a message in place keeps the same deterministic key (deduplicated on upsert).
    appendFileSync(
      subFile,
      `${JSON.stringify({
        id: 'm1',
        type: 'gemini',
        model: 'gemini-2.5-pro',
        timestamp: '2026-12-20T10:01:05Z',
        tokens: { input: 52000, output: 5500, cached: 10000, thoughts: 2100 },
      })}\n`,
      'utf8',
    )
    expect(await geminiReader.scan(scan.ctx)).toBe(true)
    const updatedRows = scan.rows.slice(countAfterFirst)
    expect(updatedRows).toHaveLength(1)
    expect(updatedRows[0]).toMatchObject({
      key: 'gemini:sub-2222:m1',
      input: 42000,
      output: 5500,
      reasoning: 2100,
    })
  })
})

describe('GitHub Copilot CLI reader (#8436)', () => {
  it('parses session.usage_record with tokenDetails and fallback subtraction incrementally', async () => {
    const home = tempDir()
    const sessDir = path.join(home, '.copilot', 'session-state', 'sess-cp-1')
    mkdirSync(sessDir, { recursive: true })
    const file = path.join(sessDir, 'events.jsonl')
    const lines = [
      JSON.stringify({
        type: 'session.start',
        timestamp: '2026-12-20T10:00:00Z',
        data: { selectedModel: 'claude-sonnet-4.6', context: { cwd: '/repo/copilot' } },
      }),
      JSON.stringify({
        id: 'ev-1',
        type: 'session.usage_record',
        timestamp: '2026-12-20T10:00:10Z',
        data: {
          usage: {
            model: 'claude-sonnet-4.6',
            inputTokens: 1500,
            outputTokens: 300,
            cacheReadTokens: 1000,
            cacheWriteTokens: 100,
            copilotUsage: {
              tokenDetails: [
                { tokenType: 'input', tokenCount: 400 },
                { tokenType: 'cache_read', tokenCount: 1000 },
                { tokenType: 'cache_write', tokenCount: 100 },
                { tokenType: 'output', tokenCount: 300 },
              ],
            },
          },
        },
      }),
    ]
    writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')

    const scan = createScanContext(home)
    expect(await copilotReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows).toHaveLength(1)
    expect(scan.rows[0]).toMatchObject({
      key: 'copilot:sess-cp-1:ev-1',
      agentId: 'copilot',
      project: '/repo/copilot',
      model: 'claude-sonnet-4.6',
      input: 400,
      output: 300,
      cacheRead: 1000,
      cacheWrite: 100,
    })

    // Append a second event without tokenDetails (fallback subtraction) and model change.
    const more = [
      JSON.stringify({
        type: 'session.model_change',
        timestamp: '2026-12-20T10:01:00Z',
        data: { newModel: 'gpt-5.4' },
      }),
      JSON.stringify({
        type: 'session.usage_record',
        timestamp: '2026-12-20T10:01:10Z',
        data: {
          usage: {
            accounting: { sequence: 2 },
            inputTokens: 900,
            cacheReadTokens: 600,
            cacheWriteTokens: 50,
            outputTokens: 120,
          },
        },
      }),
    ]
    appendFileSync(file, `${more.join('\n')}\n`, 'utf8')
    expect(await copilotReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows).toHaveLength(2)
    expect(scan.rows[1]).toMatchObject({
      key: 'copilot:sess-cp-1:seq2',
      project: '/repo/copilot',
      model: 'gpt-5.4',
      input: 250,
      output: 120,
      cacheRead: 600,
      cacheWrite: 50,
    })
  })
})

describe('CodeBuddy CLI reader (#8436)', () => {
  it('parses main and subagent transcripts, normalizes rawUsage & custom-* model prefix, and supports forAgent', async () => {
    const home = tempDir()
    const cbDir = path.join(home, '.codebuddy-work')
    const projDir = path.join(cbDir, 'projects', 'Users-dev-repo')
    const subDir = path.join(projDir, 'sess-cb-1', 'subagents')
    mkdirSync(subDir, { recursive: true })

    writeFileSync(
      path.join(projDir, 'sess-cb-1.jsonl'),
      `${JSON.stringify({
        id: 'm-1',
        type: 'message',
        role: 'assistant',
        sessionId: 'sess-cb-1',
        cwd: '/repo/cb',
        timestamp: 1797760800000,
        providerData: {
          stepSeq: 1,
          requestModelId: 'custom-local:deepseek-v3',
          rawUsage: {
            prompt_tokens: 1000,
            prompt_cache_hit_tokens: 600,
            prompt_cache_write_tokens: 100,
            completion_tokens: 220,
          },
        },
      })}\n`,
      'utf8',
    )

    writeFileSync(
      path.join(subDir, 'sub-1.jsonl'),
      `${JSON.stringify({
        id: 'fn-1',
        type: 'function_call',
        sessionId: 'sub-sess-1',
        cwd: '/repo/cb',
        timestamp: '2026-12-20T10:05:00Z',
        providerData: {
          stepSeq: 2,
          model: 'claude-sonnet-4-6',
          usage: {
            inputTokens: 500,
            outputTokens: 80,
            inputTokensDetails: [{ cached_tokens: 200 }],
          },
        },
      })}\n`,
      'utf8',
    )

    const workReader = codebuddyReader.forAgent!('codebuddy~work' as AgentId)
    const scan = createScanContext(home, { CODEBUDDY_CONFIG_DIR: cbDir })
    expect(await workReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows).toHaveLength(2)

    const mainRow = scan.rows.find((r) => r.key === 'codebuddy:sess-cb-1:step:1')
    expect(mainRow).toMatchObject({
      agentId: 'codebuddy~work',
      sessionId: 'sess-cb-1',
      project: '/repo/cb',
      model: 'deepseek-v3',
      input: 300,
      output: 220,
      cacheRead: 600,
      cacheWrite: 100,
    })

    const subRow = scan.rows.find((r) => r.key === 'codebuddy:sub-sess-1:step:2')
    expect(subRow).toMatchObject({
      agentId: 'codebuddy~work',
      sessionId: 'sess-cb-1',
      model: 'claude-sonnet-4-6',
      input: 300,
      output: 80,
      cacheRead: 200,
    })
  })
})

describe('DeepSeek Harness (dsh) reader (#8436)', () => {
  it('decodes multi-frame concatenated .jsonl.zstd incrementally and tolerates torn trailing frames', async () => {
    const home = tempDir()
    const sessDir = path.join(home, '.dsh', 'sessions', '--repo-dsh--', 'session-dsh-1')
    mkdirSync(sessDir, { recursive: true })
    const file = path.join(sessDir, 'session.v4.jsonl.zstd')

    const frame1 = zstdCompressSync(
      Buffer.from(
        `${[
          JSON.stringify({ type: 'session', version: 4, id: 'dsh-1', cwd: '/repo/dsh' }),
          JSON.stringify({
            type: 'assistant/message',
            time: 1797760800000,
            data: {
              turn: 1,
              step: 1,
              message: { id: 'dm-1', source: { model: 'deepseek-reasoner' } },
              usage: {
                inputTokens: 800,
                outputTokens: 350,
                cacheReadTokens: 2000,
                cacheWriteTokens: 50,
              },
            },
          }),
        ].join('\n')}\n`,
      ),
    )
    const frame2 = zstdCompressSync(
      Buffer.from(
        `${JSON.stringify({
          type: 'compaction/summary',
          time: 1797760860000,
          data: {
            compactionId: 'cmp-1',
            model: 'deepseek-chat',
            usage: {
              inputTokens: 400,
              outputTokens: 90,
              cacheReadTokens: 1000,
              cacheWriteTokens: 0,
            },
          },
        })}\n`,
      ),
    )

    // Write complete frame1 + torn half of frame2.
    const tornHalf = frame2.subarray(0, Math.max(5, Math.floor(frame2.length / 2)))
    writeFileSync(file, Buffer.concat([frame1, tornHalf]))

    expect(scanZstdFrames(Buffer.concat([frame1, tornHalf])).frames).toHaveLength(1)

    const scan = createScanContext(home)
    expect(await deepseekReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows).toHaveLength(1)
    expect(scan.rows[0]).toMatchObject({
      key: 'deepseek:dm-1',
      agentId: 'deepseek',
      sessionId: 'dsh-1',
      project: '/repo/dsh',
      model: 'deepseek-reasoner',
      input: 800,
      output: 350,
      cacheRead: 2000,
      cacheWrite: 50,
    })

    // Finish writing frame2; incremental scan resumes from end of frame1 and imports compaction.
    writeFileSync(file, Buffer.concat([frame1, frame2]))
    expect(await deepseekReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows).toHaveLength(2)
    expect(scan.rows[1]).toMatchObject({
      key: 'deepseek:compact:cmp-1',
      project: '/repo/dsh',
      model: 'deepseek-chat',
      input: 400,
      output: 90,
      cacheRead: 1000,
    })
  })
})

describe('Kimi Code reader (#8436)', () => {
  it('parses both legacy assistant projections and step.end + usage.record events across main and subagent wires', async () => {
    const home = tempDir()
    const sessDir = path.join(home, '.kimi-code', 'sessions', 'ws-1', 'ksess-1')
    const mainDir = path.join(sessDir, 'agents', 'main')
    const subDir = path.join(sessDir, 'agents', 'agent-1')
    mkdirSync(mainDir, { recursive: true })
    mkdirSync(subDir, { recursive: true })
    writeFileSync(path.join(sessDir, 'session.json'), JSON.stringify({ cwd: '/repo/kimi' }), 'utf8')

    const mainLines = [
      JSON.stringify({
        type: 'usage.record',
        time: 1797760800,
        model: 'kimi-k2.5',
        usage: { inputOther: 500, output: 120, inputCacheRead: 300, inputCacheCreation: 40 },
      }),
      JSON.stringify({
        type: 'context.append_loop_event',
        time: 1797760801,
        event: {
          type: 'step.end',
          messageId: 'km-1',
          usage: { inputOther: 500, output: 120, inputCacheRead: 300, inputCacheCreation: 40 },
        },
      }),
      JSON.stringify({
        type: 'agent.message.appended',
        time: 1797760810,
        message: {
          message: { role: 'assistant' },
          meta: {
            messageId: 'km-2',
            model: { provider: 'kimi', model: 'kimi-k2-thinking' },
            usage: { inputOther: 200, output: 90, inputCacheRead: 100, inputCacheCreation: 0 },
          },
        },
      }),
    ]
    writeFileSync(path.join(mainDir, 'wire.jsonl'), `${mainLines.join('\n')}\n`, 'utf8')

    const subLines = [
      JSON.stringify({
        type: 'context.append_loop_event',
        agentId: 'agent-1',
        time: 1797760820,
        event: {
          type: 'step.end',
          messageId: 'km-sub-1',
          model: 'kimi-k2.5',
          usage: { inputOther: 150, output: 60, inputCacheRead: 50, inputCacheCreation: 0 },
        },
      }),
    ]
    writeFileSync(path.join(subDir, 'wire.jsonl'), `${subLines.join('\n')}\n`, 'utf8')

    const scan = createScanContext(home)
    expect(await kimiReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows).toHaveLength(3)
    expect(scan.rows.find((r) => r.key === 'kimi:agent-loop:km-1')).toMatchObject({
      agentId: 'kimi',
      project: '/repo/kimi',
      model: 'kimi-k2.5',
      input: 500,
      output: 120,
      cacheRead: 300,
      cacheWrite: 40,
    })
    expect(scan.rows.find((r) => r.key === 'kimi:kimi:km-2')).toMatchObject({
      model: 'kimi-k2-thinking',
      input: 200,
      output: 90,
      cacheRead: 100,
    })
    expect(scan.rows.find((r) => r.key === 'kimi:subagent:km-sub-1')).toMatchObject({
      model: 'kimi-k2.5',
      input: 150,
      output: 60,
      cacheRead: 50,
    })
  })

  it('reads the project from state.json as Kimi Code writes it', async () => {
    const home = tempDir()
    const sessDir = path.join(home, '.kimi-code', 'sessions', 'ws-1', 'ksess-state')
    const mainDir = path.join(sessDir, 'agents', 'main')
    mkdirSync(mainDir, { recursive: true })
    writeFileSync(
      path.join(sessDir, 'state.json'),
      JSON.stringify({ cwd: '/repo/kimi-state', title: 'Kimi state session' }),
      'utf8',
    )
    const lines = [
      JSON.stringify({
        type: 'context.append_loop_event',
        time: 1797760900,
        event: {
          type: 'step.end',
          messageId: 'km-state-1',
          model: 'kimi-k2.5',
          usage: { inputOther: 10, output: 5, inputCacheRead: 0, inputCacheCreation: 0 },
        },
      }),
    ]
    writeFileSync(path.join(mainDir, 'wire.jsonl'), `${lines.join('\n')}\n`, 'utf8')

    const scan = createScanContext(home)
    expect(await kimiReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows.find((r) => r.key === 'kimi:agent-loop:km-state-1')).toMatchObject({
      project: '/repo/kimi-state',
    })
  })
})

describe('MiniMax Code SQLite reader (#8436)', () => {
  it('reads local_runtime_token_usage incrementally with project join and reasoning separation', async () => {
    const home = tempDir()
    const dbPath = path.join(home, '.minimax', 'v2', 'sqlite', 'runtime-state.sqlite')
    mkdirSync(path.dirname(dbPath), { recursive: true })
    const db = new DatabaseSync(dbPath)
    try {
      db.exec(`
        CREATE TABLE local_runtime_sessions (
          session_id TEXT PRIMARY KEY,
          workspace_dir TEXT,
          project_workspace_dir TEXT
        );
        CREATE TABLE local_runtime_token_usage (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          model TEXT,
          ts INTEGER,
          input_tokens INTEGER,
          output_tokens INTEGER,
          reasoning_tokens INTEGER,
          cache_read_tokens INTEGER,
          cache_write_tokens INTEGER,
          cost_usd REAL
        );
      `)
      db.prepare(
        'INSERT INTO local_runtime_sessions (session_id, workspace_dir, project_workspace_dir) VALUES (?, ?, ?)',
      ).run('mm-1', '/repo/ws', '/repo/minimax')
      db.prepare(
        `INSERT INTO local_runtime_token_usage
          (session_id, model, ts, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('mm-1', 'custom_provider:p1/MiniMax-M2.5', 1797760800000, 600, 180, 40, 200, 30, 0)
    } finally {
      db.close()
    }

    const scan = createScanContext(home)
    expect(await minimaxReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows).toHaveLength(1)
    expect(scan.rows[0]).toMatchObject({
      key: 'minimax:mm-1:1',
      agentId: 'minimax',
      sessionId: 'mm-1',
      project: '/repo/minimax',
      model: 'minimax-m2.5',
      input: 600,
      output: 180,
      reasoning: 40,
      cacheRead: 200,
      cacheWrite: 30,
    })
    // 0.0 from a custom provider falls back to the price table.
    expect(scan.rows[0]!.cost ?? null).toBeNull()

    // Insert a second row with reported positive cost and verify incremental cursor resumes.
    const db2 = new DatabaseSync(dbPath)
    try {
      db2
        .prepare(
          `INSERT INTO local_runtime_token_usage
            (session_id, model, ts, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('mm-1', 'minimax/minimax-m2.5', 1797760860000, 300, 100, 0, 50, 0, 0.0125)
    } finally {
      db2.close()
    }
    // Bump mtime slightly to guarantee stat change even on coarse filesystems or same-page SQLite inserts.
    const bumped = new Date(Date.now() + 2_000)
    utimesSync(dbPath, bumped, bumped)
    const nextScan = await minimaxReader.scan(scan.ctx)
    expect(nextScan).toBe(true)
    expect(scan.rows).toHaveLength(2)
    expect(scan.rows[1]).toMatchObject({
      key: 'minimax:mm-1:2',
      input: 300,
      output: 100,
      reasoning: null,
      cost: 0.0125,
    })
  })

  it('reads a database made anew under the same path from its start (#14846)', async () => {
    const home = tempDir()
    const dbPath = path.join(home, '.minimax', 'v2', 'sqlite', 'runtime-state.sqlite')
    mkdirSync(path.dirname(dbPath), { recursive: true })
    const create = (session: string, inputs: readonly number[], writtenAt: number): void => {
      rmSync(dbPath, { force: true })
      const db = new DatabaseSync(dbPath)
      try {
        db.exec(`CREATE TABLE local_runtime_token_usage (
          id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, input_tokens INTEGER)`)
        const add = db.prepare(
          'INSERT INTO local_runtime_token_usage (session_id, input_tokens) VALUES (?, ?)',
        )
        for (const input of inputs) add.run(session, input)
      } finally {
        db.close()
      }
      utimesSync(dbPath, writtenAt, writtenAt)
    }

    const scan = createScanContext(home)
    create('mm-old', [100, 200, 300], 1797760800)
    await minimaxReader.scan(scan.ctx)
    create('mm-new', [400, 500], 1797760860)
    await minimaxReader.scan(scan.ctx)
    expect(scan.rows.slice(3).map((row) => row.key)).toEqual([
      'minimax:mm-new:1',
      'minimax:mm-new:2',
    ])
    expect(scan.cursors.get(dbPath)?.offset).toBe(2)
  })
})

describe('Oh My Pi (omp) and Pi shared-folder deduplication (#8436)', () => {
  it('splits shared PI_CODING_AGENT_SESSION_DIR cleanly by title slot so neither reader double-counts', async () => {
    const home = tempDir()
    const sharedDir = path.join(home, 'shared-pi-sessions', '--repo-demo--')
    mkdirSync(sharedDir, { recursive: true })

    // OMP transcript opens with {"type":"title",...}
    writeFileSync(
      path.join(sharedDir, '2026-12-20T10-00-00Z_omp-1.jsonl'),
      `${[
        JSON.stringify({ type: 'title', v: 1, title: 'OMP Task' }),
        JSON.stringify({ type: 'session', version: 3, id: 'omp-1', cwd: '/repo/omp' }),
        JSON.stringify({
          type: 'message',
          id: 'omp-m1',
          timestamp: '2026-12-20T10:00:05Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            usage: { input: 500, output: 120, cacheRead: 200, cacheWrite: 0 },
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    // Pi transcript opens with {"type":"session",...}
    writeFileSync(
      path.join(sharedDir, '2026-12-20T10-01-00Z_pi-1.jsonl'),
      `${[
        JSON.stringify({ type: 'session', version: 3, id: 'pi-1', cwd: '/repo/pi' }),
        JSON.stringify({
          type: 'message',
          id: 'pi-m1',
          timestamp: '2026-12-20T10:01:05Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            usage: { input: 400, output: 90, cacheRead: 100, cacheWrite: 0 },
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    )

    const env = { PI_CODING_AGENT_SESSION_DIR: path.join(home, 'shared-pi-sessions') }
    const ompScan = createScanContext(home, env)
    const piScan = createScanContext(home, env)

    expect(await ompReader.scan(ompScan.ctx)).toBe(true)
    expect(await piReader.scan(piScan.ctx)).toBe(true)

    expect(ompScan.rows).toHaveLength(1)
    expect(ompScan.rows[0]).toMatchObject({
      agentId: 'omp',
      project: '/repo/omp',
      input: 500,
      output: 120,
      cacheRead: 200,
    })

    expect(piScan.rows).toHaveLength(1)
    expect(piScan.rows[0]).toMatchObject({
      agentId: 'pi',
      project: '/repo/pi',
      input: 400,
      output: 90,
      cacheRead: 100,
    })
  })
})

describe('Qoder and Qoder CN readers (#8436)', () => {
  it('handles built-in cache-inclusive input vs custom anthropic provider fresh input and subagents', async () => {
    const home = tempDir()
    const qoderDir = path.join(home, '.qoder')
    const projDir = path.join(qoderDir, 'projects', 'demo')
    const subDir = path.join(projDir, 'sess-q1', 'subagents')
    mkdirSync(subDir, { recursive: true })
    writeFileSync(
      path.join(qoderDir, 'settings.json'),
      JSON.stringify({
        customProviders: {
          my_anth: { protocol: 'anthropic' },
        },
      }),
      'utf8',
    )

    // Built-in model: input_tokens includes cache_read + cache_creation.
    writeFileSync(
      path.join(projDir, 'sess-q1.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-20T10:00:00Z',
        sessionId: 'sess-q1',
        cwd: '/repo/qoder',
        message: {
          id: 'q-msg-1',
          model: 'qoder-coder',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 1500,
            output_tokens: 200,
            cache_read_input_tokens: 900,
            cache_creation_input_tokens: 100,
            cache_creation: { ephemeral_1h_input_tokens: 40 },
          },
        },
      })}\n`,
      'utf8',
    )

    // Subagent using custom Anthropic provider: input_tokens is already fresh.
    writeFileSync(
      path.join(subDir, 'agent-1.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-20T10:02:00Z',
        sessionId: 'sess-q1',
        cwd: '/repo/qoder',
        customProviderId: 'my_anth',
        message: {
          id: 'q-msg-2',
          model: 'my_anth/claude-sonnet-4-6',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 300,
            output_tokens: 80,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 0,
          },
        },
      })}\n`,
      'utf8',
    )

    // Qoder CN transcript in ~/.qoder-cn/projects
    const qoderCnProj = path.join(home, '.qoder-cn', 'projects', 'demo-cn')
    mkdirSync(qoderCnProj, { recursive: true })
    writeFileSync(
      path.join(qoderCnProj, 'sess-cn.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-20T11:00:00Z',
        sessionId: 'sess-cn',
        cwd: '/repo/qoder-cn',
        message: {
          id: 'qcn-1',
          model: 'qwen3-coder',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 1000,
            output_tokens: 150,
            cache_read_input_tokens: 400,
            cache_creation_input_tokens: 0,
          },
        },
      })}\n`,
      'utf8',
    )

    const scan = createScanContext(home)
    expect(await qoderReader.scan(scan.ctx)).toBe(true)
    expect(scan.rows).toHaveLength(2)
    expect(scan.rows.find((r) => r.key === 'qoder:q-msg-1')).toMatchObject({
      agentId: 'qoder',
      input: 500, // 1500 - 900 - 100
      output: 200,
      cacheRead: 900,
      cacheWrite: 100,
      cacheWrite1h: 40,
    })
    expect(scan.rows.find((r) => r.key === 'qoder:q-msg-2')).toMatchObject({
      agentId: 'qoder',
      model: 'claude-sonnet-4-6',
      input: 300, // fresh under anthropic customProviderId
      output: 80,
      cacheRead: 500,
    })

    const cnScan = createScanContext(home)
    expect(await qoderCnReader.scan(cnScan.ctx)).toBe(true)
    expect(cnScan.rows).toHaveLength(1)
    expect(cnScan.rows[0]).toMatchObject({
      key: 'qoder-cn:qcn-1',
      agentId: 'qoder-cn',
      input: 600,
      output: 150,
      cacheRead: 400,
    })
  })
})

describe('Grok CLI session updates', () => {
  function turnCompleted(sessionId: string, promptId: string, input: number, cached: number) {
    return JSON.stringify({
      timestamp: 1789788512,
      method: '_x.ai/session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'turn_completed',
          prompt_id: promptId,
          usage: {
            inputTokens: input,
            outputTokens: 66,
            cachedReadTokens: cached,
            reasoningTokens: 32,
            costUsdTicks: 139270800,
            modelUsage: {
              'grok-4.6-build': {
                inputTokens: input,
                outputTokens: 66,
                cachedReadTokens: cached,
                reasoningTokens: 32,
                costUsdTicks: 139270800,
              },
            },
          },
        },
      },
    })
  }

  it('reads turn_completed updates of TUI sessions under their encoded working folder', async () => {
    const home = tempDir()
    const sessionDir = path.join(
      home,
      '.grok',
      'sessions',
      encodeURIComponent('/repo/grok'),
      '01a0b7b5-36cb-7451-ac97-1a4f26ae8ea5',
    )
    mkdirSync(sessionDir, { recursive: true })
    const updates = path.join(sessionDir, 'updates.jsonl')
    const progress = JSON.stringify({
      method: '_x.ai/session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', usage: { inputTokens: 9 } } },
    })
    writeFileSync(
      updates,
      [progress, turnCompleted('01a0b7b5-36cb-7451-ac97-1a4f26ae8ea5', 'p1', 20379, 128)].join(
        '\n',
      ) + '\n',
    )
    // A usage.json beside it misses the first prompt, so the updates win.
    writeFileSync(path.join(sessionDir, 'usage.json'), JSON.stringify({ turns: [] }))

    const first = createScanContext(home)
    expect(await grokReader.scan(first.ctx)).toBe(true)
    expect(first.rows).toHaveLength(1)
    expect(first.rows[0]).toMatchObject({
      key: 'grok:01a0b7b5-36cb-7451-ac97-1a4f26ae8ea5:p1:grok-4.6-build',
      sessionId: '01a0b7b5-36cb-7451-ac97-1a4f26ae8ea5',
      project: '/repo/grok',
      model: 'grok-4.6-build',
      at: 1789788512000,
      input: 20251,
      output: 66,
      reasoning: null,
      cacheRead: 128,
      cacheWrite: 0,
    })
    expect(first.rows[0]!.cost).toBeCloseTo(0.01392708, 8)

    // The next prompt is read from the cursor on; the first is not counted again.
    appendFileSync(
      updates,
      turnCompleted('01a0b7b5-36cb-7451-ac97-1a4f26ae8ea5', 'p2', 500, 0) + '\n',
    )
    const second = createScanContext(home)
    for (const [id, cursor] of first.cursors) second.cursors.set(id, cursor)
    await grokReader.scan(second.ctx)
    expect(second.rows.map((row) => row.key)).toEqual([
      'grok:01a0b7b5-36cb-7451-ac97-1a4f26ae8ea5:p2:grok-4.6-build',
    ])
  })

  it('finds nothing when the Grok home has no sessions', async () => {
    const home = tempDir()
    const { ctx } = createScanContext(home)
    expect(await grokReader.scan(ctx)).toBe(false)
  })
})
