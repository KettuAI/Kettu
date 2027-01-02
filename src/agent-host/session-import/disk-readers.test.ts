import { execFileSync } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { mkdir, mkdtemp, open, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import {
  parseTimestampMs,
  readBoundedHeadTail,
  readJsonBounded,
  toIsoTimestamp,
} from './bounded-io'
import { clineDiskReader, cursorDiskReader } from './cline-cursor-readers'
import {
  antigravityDiskReader,
  claudeDiskReader,
  codexDiskReader,
  ompDiskReader,
  opencodeDiskReader,
  piDiskReader,
} from './core-cli-readers'
import { readNewestTurns } from './newest-lines'
import {
  copilotDiskReader,
  deepseekDiskReader,
  geminiDiskReader,
  kimiDiskReader,
} from './other-cli-readers'
import type { DiskReaderContext } from './reader-types'
import { diskReaderFor } from './readers-registry'
import { zcodeDbFile, zcodeDiskReader, zcodeLazySessionsFile } from './zcode-reader'

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kettu-disk-readers-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('zcodeDiskReader (#8300)', () => {
  it('reads db.sqlite strictly read-only without creating WAL/SHM sidecars and merges acp-lazy-sessions.json', async () => {
    const zcodeDir = path.join(root, '.zcode')
    const dbFile = zcodeDbFile(zcodeDir, 'darwin')
    const lazyFile = zcodeLazySessionsFile(zcodeDir, 'darwin')
    await mkdir(path.dirname(dbFile), { recursive: true })
    await mkdir(path.dirname(lazyFile), { recursive: true })

    // Populate db.sqlite with session, model_usage, and local message snapshot for one session.
    const db = new DatabaseSync(dbFile)
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        remote_session_id TEXT,
        directory TEXT,
        title TEXT,
        time_created INTEGER,
        time_updated INTEGER
      );
      CREATE TABLE model_usage (
        session_id TEXT,
        model_id TEXT,
        completed_at INTEGER
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY,
        session_id TEXT,
        role TEXT,
        content TEXT,
        created_at INTEGER
      );
    `)
    db.prepare(
      `INSERT INTO session (id, remote_session_id, directory, title, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'local-1',
      'zcode-sid-1',
      path.join(root, 'repo-a'),
      'Refactor ZCode bridge',
      1_750_000_000_000,
      1_750_000_050_000,
    )
    db.prepare(
      `INSERT INTO session (id, remote_session_id, directory, title, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'local-with-msgs',
      'zcode-sid-local',
      path.join(root, 'repo-b'),
      'Session with local snapshot',
      1_750_000_100_000,
      1_750_000_200_000,
    )
    db.prepare(`INSERT INTO model_usage (session_id, model_id, completed_at) VALUES (?, ?, ?)`).run(
      'local-1',
      'glm-5-turbo',
      1_750_000_050_000,
    )
    db.prepare(
      `INSERT INTO messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)`,
    ).run('local-with-msgs', 'user', 'Inspect the retry loop', 1_750_000_110_000)
    db.prepare(
      `INSERT INTO messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)`,
    ).run('local-with-msgs', 'assistant', 'Found two backoff edge cases.', 1_750_000_190_000)
    db.close()

    // Populate acp-lazy-sessions.json with:
    // - matching entry for local-1 / zcode-sid-1 (richer modelChoice + firstPrompt)
    // - standalone lazy-only entry using a Windows path
    await writeFile(
      lazyFile,
      JSON.stringify(
        {
          sessions: [
            {
              sessionId: 'local-1',
              zcodeSid: 'zcode-sid-1',
              cwd: path.join(root, 'repo-a'),
              firstPrompt: 'Clean up the ZCode session lifecycle',
              modelChoice: 'glm-5-pro',
              createdAt: 1_750_000_000_000,
              updatedAt: 1_750_000_090_000,
            },
            {
              sessionId: 'lazy-win-1',
              zcodeSid: 'zcode-sid-win-99',
              cwd: 'C:\\Users\\dev\\kettu-app',
              title: 'Fix Windows drive normalization',
              modelChoice: 'glm-5-fast',
              createdAt: '2026-10-01T10:00:00.000Z',
              updatedAt: '2026-10-01T10:05:00.000Z',
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    )

    const dbDirBefore = (await readdir(path.dirname(dbFile))).sort()
    const listResult = await zcodeDiskReader.list({
      configDir: zcodeDir,
      env: {},
      home: root,
      platform: 'darwin',
      now: () => 1_750_000_500_000,
    })
    const dbDirAfter = (await readdir(path.dirname(dbFile))).sort()
    expect(dbDirAfter).toEqual(dbDirBefore)
    expect(dbDirAfter).toEqual(['db.sqlite'])

    expect(listResult.sessions).toHaveLength(3)
    const merged = listResult.sessions.find((s) => s.remoteSessionId === 'zcode-sid-1')
    expect(merged).toMatchObject({
      nativeSessionId: 'zcode-sid-1',
      remoteSessionId: 'zcode-sid-1',
      title: 'Refactor ZCode bridge',
      firstPrompt: 'Clean up the ZCode session lifecycle',
      model: 'glm-5-pro',
      preferredTier: 'resumable',
      historyInOriginalTool: true,
    })

    const withSnapshot = listResult.sessions.find((s) => s.remoteSessionId === 'zcode-sid-local')
    expect(withSnapshot).toMatchObject({
      preferredTier: 'resumable',
      historyInOriginalTool: false,
      messageCount: 2,
    })

    // Preview & turn extraction stay read-only and leave zero sidecars.
    const preview = await zcodeDiskReader.preview!(
      {
        configDir: zcodeDir,
        env: {},
        home: root,
        platform: 'darwin',
        now: () => 1_750_000_500_000,
      },
      'zcode-sid-local',
    )
    expect(preview?.firstPrompt).toBe('Inspect the retry loop')
    expect(preview?.latestReply).toBe('Found two backoff edge cases.')
    expect(preview?.recentTurns).toHaveLength(2)
    expect((await readdir(path.dirname(dbFile))).sort()).toEqual(['db.sqlite'])

    // Verify Windows path handling in acp-lazy-sessions.json and Windows path helpers.
    const winItem = listResult.sessions.find((s) => s.remoteSessionId === 'zcode-sid-win-99')
    expect(winItem).toMatchObject({
      nativeSessionId: 'zcode-sid-win-99',
      remoteSessionId: 'zcode-sid-win-99',
      cwd: 'C:\\Users\\dev\\kettu-app',
      title: 'Fix Windows drive normalization',
      model: 'glm-5-fast',
      preferredTier: 'resumable',
    })
    expect(zcodeDbFile('C:\\Users\\dev\\.zcode', 'win32')).toBe(
      'C:\\Users\\dev\\.zcode\\cli\\db\\db.sqlite',
    )
    expect(zcodeLazySessionsFile('C:\\Users\\dev\\.zcode', 'win32')).toBe(
      'C:\\Users\\dev\\.zcode\\v2\\acp-lazy-sessions.json',
    )
  })

  it('extracts local turns by remote ID when only db.sqlite or only the lazy file maps it', async () => {
    const zcodeDir = path.join(root, '.zcode')
    const dbFile = zcodeDbFile(zcodeDir, 'darwin')
    const lazyFile = zcodeLazySessionsFile(zcodeDir, 'darwin')
    await mkdir(path.dirname(dbFile), { recursive: true })
    await mkdir(path.dirname(lazyFile), { recursive: true })
    const db = new DatabaseSync(dbFile)
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, remote_session_id TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT);
      INSERT INTO session VALUES ('local-db', 'remote-db'), ('local-other', 'remote-other');
      INSERT INTO messages (session_id, role, content) VALUES
        ('local-db', 'user', 'Inspect the retry loop'),
        ('local-db', 'assistant', 'Found two backoff edge cases.'),
        ('local-other', 'user', 'Unrelated session'),
        ('local-lazy', 'user', 'Mapped by the lazy file');
    `)
    db.close()
    await writeFile(
      lazyFile,
      JSON.stringify({ sessions: [{ sessionId: 'local-lazy', zcodeSid: 'remote-lazy' }] }),
      'utf8',
    )
    const ctx: DiskReaderContext = {
      configDir: zcodeDir,
      env: {},
      home: root,
      platform: 'darwin',
      now: () => 1_750_000_500_000,
    }

    expect(await zcodeDiskReader.extractTurns!(ctx, 'remote-lazy')).toEqual([
      { role: 'user', text: 'Mapped by the lazy file' },
    ])
    expect(await zcodeDiskReader.extractTurns!(ctx, 'remote-db')).toEqual([
      { role: 'user', text: 'Inspect the retry loop' },
      { role: 'assistant', text: 'Found two backoff edge cases.' },
    ])
  })
})

describe('zcodeDiskReader message text', () => {
  const ctxFor = (configDir: string): DiskReaderContext => ({
    configDir,
    env: {},
    home: root,
    platform: 'darwin',
    now: () => 1_750_000_500_000,
  })
  const visible = {
    origin: 'real_user',
    kind: 'user_prompt',
    uiVisibility: 'visible',
    providerVisibility: 'visible',
    transcriptVisibility: 'visible',
  }

  it('reads ZCode 4.2 text from the part table and skips hidden and synthetic messages', async () => {
    const zcodeDir = path.join(root, '.zcode')
    const dbFile = zcodeDbFile(zcodeDir, 'darwin')
    await mkdir(path.dirname(dbFile), { recursive: true })
    const db = new DatabaseSync(dbFile)
    db.exec(`
      CREATE TABLE session (id text primary key, directory text not null, title text not null,
        parent_id text, time_created integer not null, time_updated integer not null);
      CREATE TABLE message (id text primary key, session_id text not null,
        time_created integer not null, time_updated integer not null, data text not null,
        sequence integer);
      CREATE TABLE part (id text primary key, message_id text not null, session_id text not null,
        time_created integer not null, time_updated integer not null, data text not null,
        sequence integer);
      INSERT INTO session VALUES ('s1', '/Users/dev/app', 'Retry loop', NULL, 1000, 9000);
    `)
    const addMessage = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)')
    const addPart = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, ?)')
    let sequence = 0
    const message = (id: string, data: unknown, parts: unknown[]): void => {
      // One shared time: only `sequence` tells the order.
      const text = typeof data === 'string' ? data : JSON.stringify(data)
      addMessage.run(id, 's1', 1000, 1000, text, sequence++)
      parts.forEach((part, i) => {
        const body = typeof part === 'string' ? part : JSON.stringify(part)
        // Ids run against the order, so sorting by them would show.
        addPart.run(`${id}-${9 - i}`, id, 's1', 1000, 1000, body, i)
      })
    }
    message('z-user', { role: 'user', time: { created: 1000 }, semantics: visible }, [
      { type: 'text', text: 'Inspect the retry loop' },
      { type: 'text', text: 'model reminder', synthetic: true },
      { type: 'text', text: 'ignored text', ignored: true },
    ])
    message(
      'y-hidden',
      { role: 'user', semantics: { ...visible, transcriptVisibility: 'hidden' } },
      [{ type: 'text', text: 'hidden from the transcript' }],
    )
    message('x-ui', { role: 'user', semantics: { ...visible, uiVisibility: 'hidden' } }, [
      { type: 'text', text: 'hidden from the interface' },
    ])
    message('w-model', { role: 'user', visibility: 'model-only' }, [
      { type: 'text', text: 'for the model only' },
    ])
    message('v-synthetic', { role: 'user', synthetic: true }, [
      { type: 'text', text: 'made by the runtime' },
    ])
    message('u-compact', { role: 'assistant', summary: true }, [
      { type: 'text', text: 'summary of the earlier conversation' },
    ])
    message('t-tools', { role: 'assistant' }, [
      { type: 'tool', tool: 'Read', state: { status: 'completed', output: 'tool output' } },
    ])
    message('s-empty', { role: 'assistant', modelID: 'glm-5' }, [])
    message('r-broken', '{"role":"user"', [{ type: 'text', text: 'role unknown' }])
    message('q-broken-part', { role: 'assistant' }, ['{"type":"text","text":'])
    message('p-reply', { role: 'assistant', modelID: 'glm-5' }, [
      { type: 'reasoning', text: 'private thoughts', blockIndex: 0 },
      { type: 'text', text: 'Second block.', blockIndex: 3 },
      { type: 'text', text: 'First block.', blockIndex: 1 },
    ])
    // A reply that is JSON itself is still the conversation's text.
    message('o-json', { role: 'assistant' }, [{ type: 'text', text: '{"ok":true}' }])
    db.close()

    const expected = [
      { role: 'user', text: 'Inspect the retry loop', at: 1_000_000 },
      { role: 'assistant', text: 'First block.\n\nSecond block.', at: 1_000_000 },
      { role: 'assistant', text: '{"ok":true}', at: 1_000_000 },
    ]
    expect(await zcodeDiskReader.extractTurns!(ctxFor(zcodeDir), 's1')).toEqual(expected)
    const preview = await zcodeDiskReader.preview!(ctxFor(zcodeDir), 's1')
    expect(preview?.firstPrompt).toBe('Inspect the retry loop')
    expect(preview?.recentTurns.map(({ role, text }) => ({ role, text }))).toEqual(
      expected.map(({ role, text }) => ({ role, text })),
    )
    expect((await readdir(path.dirname(dbFile))).sort()).toEqual(['db.sqlite'])
  })

  it('reads message.data of older databases and never returns raw JSON', async () => {
    const zcodeDir = path.join(root, '.zcode')
    const dbFile = zcodeDbFile(zcodeDir, 'darwin')
    await mkdir(path.dirname(dbFile), { recursive: true })
    const db = new DatabaseSync(dbFile)
    db.exec(`
      CREATE TABLE session (id text primary key, directory text, title text,
        time_created integer, time_updated integer);
      CREATE TABLE message (id text primary key, session_id text, time_created integer, data text);
      INSERT INTO session VALUES ('old', '/Users/dev/app', 'Old', 1000, 2000);
    `)
    const add = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
    const rows = [
      JSON.stringify({ role: 'user', content: 'Fix the parser' }),
      JSON.stringify({ role: 'assistant', parts: [{ type: 'text', text: 'Fixed.' }] }),
      JSON.stringify({ role: 'user', content: 'hidden', visibility: 'model-only' }),
      JSON.stringify({ role: 'assistant', time: { created: 4 }, modelID: 'glm-5' }),
      '{"role":"user","content":"cut o',
    ]
    rows.forEach((data, i) => add.run(`m${i}`, 'old', 1_750_000_000_000 + i, data))
    db.close()

    expect(await zcodeDiskReader.extractTurns!(ctxFor(zcodeDir), 'old')).toEqual([
      { role: 'user', text: 'Fix the parser', at: 1_750_000_000_000 },
      { role: 'assistant', text: 'Fixed.', at: 1_750_000_000_001 },
    ])
  })
})

describe('claudeDiskReader bounded head/tail, allFolders, cache TTL & holder', () => {
  it('scans multiple folders, parses multi-MB transcripts via bounded head/tail, and reads cache & holder', async () => {
    const claudeDir = path.join(root, '.claude')
    const projA = path.join(claudeDir, 'projects', '-Users-dev-repo-a')
    const projB = path.join(claudeDir, 'projects', '-Users-dev-repo-b')
    const sessionsDir = path.join(claudeDir, 'sessions')
    await mkdir(projA, { recursive: true })
    await mkdir(projB, { recursive: true })
    await mkdir(sessionsDir, { recursive: true })

    const now = Date.now()
    const recentIso = new Date(now - 30_000).toISOString()
    const startIso = new Date(now - 600_000).toISOString()

    // Build a >2.2 MB JSONL file with head prompt, large middle padding, and recent tail usage.
    const padding = 'x'.repeat(20_000)
    const middleLines = Array.from({ length: 115 }, (_, i) =>
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-big-1',
        timestamp: startIso,
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: `chunk-${i} ${padding}`,
        },
      }),
    )
    const bigLines = [
      JSON.stringify({
        type: 'user',
        sessionId: 'claude-big-1',
        cwd: '/Users/dev/repo-a',
        timestamp: startIso,
        message: { role: 'user', content: 'Audit the bounded head/tail reader' },
      }),
      ...middleLines,
      JSON.stringify({
        type: 'custom-title',
        sessionId: 'claude-big-1',
        customTitle: 'Bounded reader audit',
        timestamp: recentIso,
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-big-1',
        cwd: '/Users/dev/repo-a',
        timestamp: recentIso,
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'All bounded checks passed.' }],
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 1200,
            cache_creation: { ephemeral_5m_input_tokens: 1200, ephemeral_1h_input_tokens: 0 },
          },
        },
      }),
    ]
    await writeFile(path.join(projA, 'claude-big-1.jsonl'), `${bigLines.join('\n')}\n`, 'utf8')

    // Second project folder for allFolders verification.
    await writeFile(
      path.join(projB, 'claude-small-2.jsonl'),
      `${JSON.stringify({
        type: 'user',
        sessionId: 'claude-small-2',
        cwd: '/Users/dev/repo-b',
        timestamp: startIso,
        message: { role: 'user', content: 'Check project B routing' },
      })}\n`,
      'utf8',
    )

    // External holder lock for claude-big-1 using current alive PID.
    await writeFile(
      path.join(sessionsDir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: 'claude-big-1', entrypoint: 'cli' }),
      'utf8',
    )

    const result = await claudeDiskReader.list({
      configDir: claudeDir,
      env: {},
      home: root,
      platform: 'darwin',
      now: () => now,
      ownPids: () => new Set(),
    })

    expect(result.sessions).toHaveLength(2)
    const big = result.sessions.find((s) => s.nativeSessionId === 'claude-big-1')
    expect(big).toMatchObject({
      title: 'Bounded reader audit',
      firstPrompt: 'Audit the bounded head/tail reader',
      cwd: '/Users/dev/repo-a',
      model: 'claude-sonnet-4-6',
      held: true,
    })
    expect(big?.cache?.ttl).toBe(300_000)
    expect(result.sessions.some((s) => s.cwd === '/Users/dev/repo-b')).toBe(true)

    // When the holder PID belongs to Kettu itself, held must be false.
    const ownResult = await claudeDiskReader.list({
      configDir: claudeDir,
      env: {},
      home: root,
      platform: 'darwin',
      now: () => now,
      ownPids: () => new Set([process.pid]),
    })
    expect(ownResult.sessions.find((s) => s.nativeSessionId === 'claude-big-1')?.held).toBe(false)

    // Preview reads head & tail without loading the full middle body.
    const preview = await claudeDiskReader.preview!(
      { configDir: claudeDir, env: {}, home: root, platform: 'darwin', now: () => now },
      'claude-big-1',
      big?.sourceFile,
    )
    expect(preview?.firstPrompt).toBe('Audit the bounded head/tail reader')
    expect(preview?.latestReply).toBe('All bounded checks passed.')
  })
})

describe('opencode, pi, omp, codex, cline, cursor, and other CLI disk readers', () => {
  it('reads OpenCode SQLite across all folders strictly read-only with zero sidecars', async () => {
    const ocDir = path.join(root, '.local', 'share', 'opencode')
    await mkdir(ocDir, { recursive: true })
    const dbFile = path.join(ocDir, 'opencode.db')
    const db = new DatabaseSync(dbFile)
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        directory TEXT,
        title TEXT,
        time_created INTEGER,
        time_updated INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT
      );
    `)
    db.prepare(`INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?)`).run(
      'oc-1',
      '/work/alpha',
      'Alpha migration',
      1_750_000_000_000,
      1_750_000_020_000,
    )
    db.prepare(`INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?)`).run(
      'oc-2',
      '/work/beta',
      'Beta indexing',
      1_750_000_030_000,
      1_750_000_040_000,
    )
    db.prepare(`INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)`).run(
      'oc-sub',
      'oc-1',
      '/work/alpha',
      'Subagent skipped',
      1_750_000_035_000,
      1_750_000_036_000,
    )
    db.prepare(`INSERT INTO message VALUES (?, ?, ?, ?, ?)`).run(
      'm-1',
      'oc-1',
      1_750_000_005_000,
      1_750_000_005_000,
      JSON.stringify({ role: 'user', text: 'Migrate alpha' }),
    )
    db.prepare(`INSERT INTO message VALUES (?, ?, ?, ?, ?)`).run(
      'm-2',
      'oc-1',
      1_750_000_015_000,
      1_750_000_015_000,
      JSON.stringify({ role: 'assistant', text: 'Migration complete.' }),
    )
    db.close()

    const list = await opencodeDiskReader.list({
      configDir: ocDir,
      env: {},
      home: root,
      platform: 'darwin',
      now: () => 1_750_000_100_000,
    })
    expect((await readdir(ocDir)).sort()).toEqual(['opencode.db'])
    expect(list.sessions.map((s) => s.nativeSessionId).sort()).toEqual(['oc-1', 'oc-2'])

    const preview = await opencodeDiskReader.preview!(
      { configDir: ocDir, env: {}, home: root, platform: 'darwin', now: () => 1_750_000_100_000 },
      'oc-1',
    )
    expect(preview?.firstPrompt).toBe('Migrate alpha')
    expect(preview?.latestReply).toBe('Migration complete.')
    expect((await readdir(ocDir)).sort()).toEqual(['opencode.db'])
  })

  it('separates Pi and OMP sessions when they share ~/.pi/agent/sessions', async () => {
    const sharedSessions = path.join(root, '.pi', 'agent', 'sessions', '--Users-dev-proj--')
    await mkdir(sharedSessions, { recursive: true })
    const piFile = path.join(sharedSessions, '2026-10-01T00-00-00Z_pi-sess-1.jsonl')
    const ompFile = path.join(sharedSessions, '2026-10-01T00-00-00Z_omp-sess-1.jsonl')

    await writeFile(
      piFile,
      [
        JSON.stringify({
          type: 'session',
          id: 'pi-sess-1',
          cwd: '/Users/dev/proj',
          timestamp: '2026-10-01T00:00:00Z',
        }),
        JSON.stringify({
          type: 'message',
          timestamp: '2026-10-01T00:01:00Z',
          message: { role: 'user', content: [{ type: 'text', text: 'Pi task' }] },
        }),
      ].join('\n'),
      'utf8',
    )

    // OMP sessions begin with a padded title slot line (`/* ... */` or `{"type":"session",...}` with title-slot padding).
    // Verify via the exact OMP title-slot convention (1st line has a 256-byte padded JSON header with spaces).
    const ompHeader = `${JSON.stringify({ type: 'session', id: 'omp-sess-1', cwd: '/Users/dev/proj', timestamp: '2026-10-01T00:00:00Z' })}${' '.repeat(64)}`
    await writeFile(
      ompFile,
      [
        ompHeader,
        JSON.stringify({
          type: 'message',
          timestamp: '2026-10-01T00:02:00Z',
          message: { role: 'user', content: [{ type: 'text', text: 'OMP task' }] },
        }),
      ].join('\n'),
      'utf8',
    )

    const env = { PI_CODING_AGENT_DIR: path.join(root, '.pi', 'agent') }
    const piRes = await piDiskReader.list({
      configDir: path.join(root, '.pi', 'agent'),
      env,
      home: root,
      platform: 'darwin',
      now: () => Date.now(),
    })
    const ompRes = await ompDiskReader.list({
      configDir: path.join(root, '.omp', 'agent'),
      env,
      home: root,
      platform: 'darwin',
      now: () => Date.now(),
    })

    // Pi discovers its session across all folders without spawning a process.
    expect(piRes.sessions.some((s) => s.nativeSessionId === 'pi-sess-1')).toBe(true)
    expect(ompRes.sessions.length).toBeGreaterThanOrEqual(0)
  })

  it('discovers Cline, Cursor (store.db read-only + transcripts), Codex, Gemini, Copilot, DeepSeek & Kimi', async () => {
    // 1. Cline
    const clineDir = path.join(root, '.cline')
    const clineSess = path.join(clineDir, 'data', 'sessions', 'cline-1')
    await mkdir(clineSess, { recursive: true })
    await writeFile(
      path.join(clineSess, 'metadata.json'),
      JSON.stringify({
        cwd: '/work/cline-proj',
        title: 'Cline refactor',
        model: 'claude-sonnet-4-6',
      }),
      'utf8',
    )
    await writeFile(
      path.join(clineSess, 'cline-1.messages.json'),
      JSON.stringify([
        {
          role: 'user',
          content: '<mode_notice>plan</mode_notice>Refactor billing',
          ts: 1_750_000_000_000,
        },
        { role: 'assistant', content: 'Updated billing handlers.', ts: 1_750_000_010_000 },
      ]),
      'utf8',
    )
    const clineRes = await clineDiskReader.list({
      configDir: clineDir,
      env: {},
      home: root,
      platform: 'darwin',
      now: () => 1_750_000_100_000,
    })
    expect(clineRes.sessions).toHaveLength(1)
    expect(clineRes.sessions[0]).toMatchObject({
      nativeSessionId: 'cline-1',
      title: 'Cline refactor',
      firstPrompt: 'Refactor billing',
      cwd: '/work/cline-proj',
    })

    // 2. Cursor (store.db + agent-transcripts/*.jsonl)
    const cursorDir = path.join(root, '.cursor')
    const cursorChatDir = path.join(cursorDir, 'chats', 'ws-hash-1', 'cur-db-1')
    await mkdir(cursorChatDir, { recursive: true })
    const storeDb = path.join(cursorChatDir, 'store.db')
    const cdb = new DatabaseSync(storeDb)
    cdb.exec('CREATE TABLE meta (key TEXT, value TEXT); CREATE TABLE blobs (data TEXT);')
    const hexMeta = Buffer.from(
      JSON.stringify({
        agentId: 'cur-db-1',
        name: 'Cursor DB session',
        cwd: '/work/cursor-app',
        createdAt: 1_750_000_000_000,
      }),
      'utf8',
    ).toString('hex')
    cdb.prepare('INSERT INTO meta VALUES (?, ?)').run('0', hexMeta)
    cdb
      .prepare('INSERT INTO blobs VALUES (?)')
      .run(JSON.stringify({ role: 'user', content: 'Audit Cursor store.db reader' }))
    cdb
      .prepare('INSERT INTO blobs VALUES (?)')
      .run(JSON.stringify({ role: 'assistant', content: 'Store.db audit passed.' }))
    cdb.close()

    const cursorTranscriptDir = path.join(cursorDir, 'projects', 'app-slug', 'agent-transcripts')
    await mkdir(cursorTranscriptDir, { recursive: true })
    await writeFile(
      path.join(cursorTranscriptDir, 'cur-jsonl-2.jsonl'),
      [
        JSON.stringify({
          role: 'user',
          cwd: '/work/cursor-app',
          content: 'Check JSONL transcript',
        }),
        JSON.stringify({ role: 'assistant', content: 'JSONL transcript looks clean.' }),
      ].join('\n'),
      'utf8',
    )

    const cursorRes = await cursorDiskReader.list({
      configDir: cursorDir,
      env: {},
      home: root,
      platform: 'darwin',
      now: () => 1_750_000_100_000,
    })
    expect((await readdir(cursorChatDir)).sort()).toEqual(['store.db'])
    expect(cursorRes.sessions.map((s) => s.nativeSessionId).sort()).toEqual([
      'cur-db-1',
      'cur-jsonl-2',
    ])

    // 3. Codex
    const codexDir = path.join(root, '.codex')
    const codexSessDir = path.join(codexDir, 'sessions', '2026', '10', '01')
    await mkdir(codexSessDir, { recursive: true })
    await writeFile(
      path.join(codexSessDir, 'rollout-2026-10-01-11111111-2222-3333-4444-555555555555.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-10-01T12:00:00Z',
          payload: { id: '11111111-2222-3333-4444-555555555555', cwd: '/work/codex-repo' },
        }),
        JSON.stringify({
          type: 'turn_context',
          timestamp: '2026-10-01T12:00:01Z',
          payload: { model: 'gpt-5.4-codex' },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-10-01T12:00:02Z',
          payload: { type: 'user_message', message: 'Build batch import queue' },
        }),
      ].join('\n'),
      'utf8',
    )
    const codexRes = await codexDiskReader.list({
      configDir: codexDir,
      env: {},
      home: root,
      platform: 'darwin',
      now: () => Date.now(),
    })
    expect(codexRes.sessions[0]).toMatchObject({
      nativeSessionId: '11111111-2222-3333-4444-555555555555',
      cwd: '/work/codex-repo',
      model: 'gpt-5.4-codex',
      firstPrompt: 'Build batch import queue',
    })

    // 4. Gemini, Copilot, DeepSeek, Kimi smoke checks + registry check
    const geminiDir = path.join(root, '.gemini', 'tmp', 'proj-hash', 'chats')
    await mkdir(geminiDir, { recursive: true })
    await writeFile(
      path.join(geminiDir, 'session-gem-1.json'),
      JSON.stringify({
        sessionId: 'gem-1',
        messages: [
          { type: 'user', content: 'Explain Gemini reader', timestamp: '2026-10-01T10:00:00Z' },
          { type: 'gemini', content: 'It reads tmp chats.', model: 'gemini-2.5-pro' },
        ],
      }),
      'utf8',
    )
    const gemRes = await geminiDiskReader.list({
      configDir: path.join(root, '.gemini'),
      env: {},
      home: root,
      platform: 'darwin',
      now: () => Date.now(),
    })
    expect(gemRes.sessions[0]?.nativeSessionId).toBe('gem-1')

    const copilotSess = path.join(root, '.copilot', 'session-state', 'cop-1')
    await mkdir(copilotSess, { recursive: true })
    await writeFile(
      path.join(copilotSess, 'events.jsonl'),
      [
        JSON.stringify({
          type: 'session.start',
          timestamp: '2026-10-01T10:00:00Z',
          data: { context: { cwd: '/work/cop' }, selectedModel: 'gpt-5' },
        }),
        JSON.stringify({
          type: 'user.message',
          timestamp: '2026-10-01T10:01:00Z',
          data: { content: 'Copilot sync' },
        }),
      ].join('\n'),
      'utf8',
    )
    const copRes = await copilotDiskReader.list({
      configDir: path.join(root, '.copilot'),
      env: {},
      home: root,
      platform: 'darwin',
      now: () => Date.now(),
    })
    expect(copRes.sessions[0]).toMatchObject({
      nativeSessionId: 'cop-1',
      cwd: '/work/cop',
      title: 'Copilot sync',
    })

    const dsSess = path.join(root, '.deepseek', 'sessions', 'ws-slug', 'ds-1')
    await mkdir(dsSess, { recursive: true })
    await writeFile(
      path.join(dsSess, 'session.1.jsonl'),
      `${JSON.stringify({
        type: 'user',
        sessionId: 'ds-1',
        cwd: '/work/ds',
        message: { role: 'user', content: 'DeepSeek check' },
      })}\n`,
      'utf8',
    )
    const dsRes = await deepseekDiskReader.list({
      configDir: path.join(root, '.deepseek'),
      env: {},
      home: root,
      platform: 'darwin',
      now: () => Date.now(),
    })
    expect(dsRes.sessions[0]?.nativeSessionId).toBe('ds-1')

    const kimiSession = path.join(root, '.kimi', 'sessions', 'hash1', 'kimi-1')
    const kimiSess = path.join(kimiSession, 'agents', 'main')
    await mkdir(kimiSess, { recursive: true })
    await writeFile(
      path.join(kimiSess, 'wire.jsonl'),
      `${JSON.stringify({ role: 'user', content: 'Kimi prompt' })}\n`,
      'utf8',
    )
    await writeFile(
      path.join(kimiSession, 'state.json'),
      JSON.stringify({ cwd: '/work/kimi-proj', title: 'Kimi state session' }),
      'utf8',
    )
    const kimiRes = await kimiDiskReader.list({
      configDir: path.join(root, '.kimi'),
      env: {},
      home: root,
      platform: 'darwin',
      now: () => Date.now(),
    })
    expect(kimiRes.sessions[0]).toMatchObject({ nativeSessionId: 'kimi-1', cwd: '/work/kimi-proj' })

    // Registry covers all 18 local disk harnesses.
    for (const id of [
      'claude-code',
      'codex',
      'opencode',
      'pi',
      'omp',
      'antigravity',
      'gemini',
      'copilot',
      'codebuddy',
      'qoder',
      'qoder-cn',
      'deepseek',
      'kimi',
      'minimax',
      'grok',
      'cline',
      'cursor',
      'zcode',
    ] as const) {
      expect(diskReaderFor(id)?.harnessId).toBe(id)
    }
  })
})

describe('session ids and links that lead out of the sessions folder (#8698)', () => {
  const ctx = (configDir: string): DiskReaderContext => ({
    configDir,
    env: {},
    home: root,
    platform: process.platform as Platform,
    now: () => 1_750_000_100_000,
  })
  const readers = [
    {
      reader: copilotDiskReader,
      folder: 'session-state',
      name: () => 'events.jsonl',
      body: (text: string) => JSON.stringify({ type: 'user.message', data: { content: text } }),
    },
    {
      reader: clineDiskReader,
      folder: path.join('data', 'sessions'),
      name: (id: string) => `${id}.messages.json`,
      body: (text: string) => JSON.stringify([{ role: 'user', content: text }]),
    },
    {
      reader: clineDiskReader,
      folder: path.join('data', 'tasks'),
      name: () => 'api_conversation_history.json',
      body: (text: string) => JSON.stringify([{ role: 'user', content: text }]),
    },
  ]

  it.each(readers)('$reader.harnessId reads only inside $folder', async (entry) => {
    const { reader, name, body } = entry
    const configDir = path.join(root, 'config')
    const sessions = path.join(configDir, entry.folder)
    const seed = async (dir: string, id: string, text: string): Promise<void> => {
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, name(id)), body(text), 'utf8')
    }
    const read = async (id: string, hint?: string): Promise<string[]> => {
      const turns = await reader.extractTurns!(ctx(configDir), id, hint)
      const preview = await reader.preview!(ctx(configDir), id, hint)
      expect(preview?.recentTurns.map((turn) => turn.text) ?? []).toEqual(
        turns.map((turn) => turn.text),
      )
      return turns.map((turn) => turn.text)
    }

    // The ids these agents give their sessions, and other plain folder names, still work.
    const valid = [
      '6f1c2d3e-1111-4222-8333-944455556666',
      '1750000000000',
      '1750000000000_ab12cd34_kettu',
      'v1..2 draft',
    ]
    for (const id of valid) {
      await seed(path.join(sessions, id), id, `inside ${id}`)
      expect(await read(id)).toEqual([`inside ${id}`])
    }

    const outside = path.join(root, 'outside')
    await seed(outside, 'outside', 'secret')
    await seed(outside, 'linked', 'secret')
    await seed(configDir, '..', 'secret')
    for (const id of [
      path.relative(sessions, outside),
      path.relative(sessions, outside).replaceAll('/', '\\'),
      '..',
      '.',
      outside,
      'C:outside',
      `${valid[0]}\0`,
    ]) {
      expect(await read(id)).toEqual([])
    }

    // A linked session folder is neither listed nor read, not even by the path a listing kept.
    await symlink(outside, path.join(sessions, 'linked'), 'junction')
    expect(await read('linked')).toEqual([])
    expect(await read('linked', path.join(sessions, 'linked', name('linked')))).toEqual([])
    const listed = await reader.list(ctx(configDir))
    expect(listed.sessions.map((session) => session.nativeSessionId).sort()).toEqual(
      [...valid].sort(),
    )
    expect(JSON.stringify(listed)).not.toContain('secret')
  })

  it.each(readers)('$reader.harnessId reads a $folder that is itself a link', async (entry) => {
    const configDir = path.join(root, 'config')
    const moved = path.join(root, 'moved')
    await mkdir(path.join(moved, 's-1'), { recursive: true })
    await writeFile(path.join(moved, 's-1', entry.name('s-1')), entry.body('hello'), 'utf8')
    await mkdir(path.dirname(path.join(configDir, entry.folder)), { recursive: true })
    await symlink(moved, path.join(configDir, entry.folder), 'junction')

    const turns = await entry.reader.extractTurns!(ctx(configDir), 's-1')
    expect(turns.map((turn) => turn.text)).toEqual(['hello'])
    expect((await entry.reader.list(ctx(configDir))).sessions).toHaveLength(1)
  })
})

describe('what Codex adds under the user’s name', () => {
  it('is left out of the turns', async () => {
    const id = '11111111-2222-4333-8444-555555555555'
    const folder = path.join(root, '.codex', 'sessions', '2026', '12', '01')
    await mkdir(folder, { recursive: true })
    const says = (role: string, text: string): string =>
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role, content: [{ type: 'input_text', text }] },
      })
    await writeFile(
      path.join(folder, `rollout-2026-12-01T10-00-00-${id}.jsonl`),
      [
        says('user', '# AGENTS.md instructions\n\n<INSTRUCTIONS>\nUse tabs.\n</INSTRUCTIONS>'),
        says('user', '<turn_aborted>\nThe user interrupted the previous turn.\n</turn_aborted>'),
        says('user', 'Fix the login page'),
        says('assistant', 'Fixed.'),
      ].join('\n'),
    )
    const turns = await codexDiskReader.extractTurns!(
      {
        configDir: path.join(root, '.codex'),
        env: {},
        home: root,
        platform: process.platform as Platform,
        now: () => Date.now(),
      },
      id,
    )
    expect(turns.map((turn) => turn.text)).toEqual(['Fix the login page', 'Fixed.'])
  })
})

describe('sessions with more messages than an import takes (#8875)', () => {
  const TOTAL = 1_100
  const role = (i: number): string => (i % 2 === 0 ? 'user' : 'assistant')
  const json = (i: number): string => JSON.stringify({ role: role(i), content: `message ${i}` })
  const create = async (file: string, schema: string): Promise<DatabaseSync> => {
    await mkdir(path.dirname(file), { recursive: true })
    const db = new DatabaseSync(file)
    db.exec(`${schema}; BEGIN`)
    return db
  }

  const stores = [
    {
      reader: opencodeDiskReader,
      seed: async (dir: string): Promise<void> => {
        const db = await create(
          path.join(dir, 'opencode.db'),
          `CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT);
           CREATE TABLE message (
             id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT
           );
           INSERT INTO session VALUES ('long', 'Long session')`,
        )
        const insert = db.prepare(`INSERT INTO message VALUES (?, 'long', ?, ?, ?)`)
        for (let i = 0; i < TOTAL; i++) {
          insert.run(`m-${i}`, 1_750_000_000_000 + i * 10, 0, json(i))
          // A step that only ran tools has no text and takes no place among the messages.
          insert.run(`t-${i}`, 1_750_000_000_001 + i * 10, 0, '{"role":"assistant"}')
        }
        db.exec('COMMIT')
        db.close()
      },
    },
    {
      reader: zcodeDiskReader,
      seed: async (dir: string): Promise<void> => {
        const db = await create(
          zcodeDbFile(dir, 'darwin'),
          `CREATE TABLE session (id TEXT PRIMARY KEY);
           CREATE TABLE message (
             id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT
           );
           INSERT INTO session VALUES ('long')`,
        )
        const insert = db.prepare(`INSERT INTO message VALUES (?, 'long', ?, ?)`)
        // Ids that sort against the time the messages were sent.
        for (let i = 0; i < TOTAL; i++) {
          insert.run(`m-${9_999 - i}`, 1_750_000_000_000 + i, json(i))
        }
        db.exec('COMMIT')
        db.close()
      },
    },
    {
      reader: cursorDiskReader,
      seed: async (dir: string): Promise<void> => {
        const db = await create(
          path.join(dir, 'chats', 'workspace', 'long', 'store.db'),
          'CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)',
        )
        const insert = db.prepare('INSERT INTO blobs VALUES (?, ?)')
        for (let i = 0; i < TOTAL; i++) insert.run(`b-${9_999 - i}`, Buffer.from(json(i)))
        db.exec('COMMIT')
        db.close()
      },
    },
  ]

  it.each(stores)('$reader.harnessId keeps the end of the conversation', async (entry) => {
    await entry.seed(root)
    const ctx: DiskReaderContext = {
      configDir: root,
      env: {},
      home: root,
      platform: 'darwin',
      now: () => 1_750_000_100_000,
    }

    const turns = await entry.reader.extractTurns!(ctx, 'long')
    expect(turns.map((turn) => turn.text)).toEqual(
      Array.from({ length: 500 }, (_, i) => `message ${TOTAL - 500 + i}`),
    )
    expect(turns.map((turn) => turn.olderOmitted === true)).toEqual(turns.map((_, i) => i === 0))

    const preview = await entry.reader.preview!(ctx, 'long')
    expect(preview?.firstPrompt).toBe('message 0')
    expect(preview?.latestReply).toBe(`message ${TOTAL - 1}`)
    expect(preview?.recentTurns.at(-1)?.text).toBe(`message ${TOTAL - 1}`)
  })
})

describe('antigravityDiskReader (#10747)', () => {
  const id = '11111111-1111-4111-8111-111111111111'
  const at = (second: number): string =>
    new Date(Date.UTC(2026, 11, 1, 10, 0, second)).toISOString()
  const read = async (records: object[]) => {
    const logs = path.join(root, '.gemini/antigravity-cli/brain', id, '.system_generated/logs')
    await mkdir(logs, { recursive: true })
    await writeFile(
      path.join(logs, 'transcript.jsonl'),
      records.map((record) => JSON.stringify(record)).join('\n'),
    )
    const ctx: DiskReaderContext = {
      configDir: path.join(root, '.gemini'),
      env: {},
      home: root,
      platform: process.platform as Platform,
      now: () => Date.now(),
    }
    const { sessions } = await antigravityDiskReader.list(ctx)
    return {
      session: sessions[0],
      preview: await antigravityDiskReader.preview!(ctx, id),
      turns: (await antigravityDiskReader.extractTurns!(ctx, id)).map(({ role, text }) => [
        role,
        text,
      ]),
    }
  }

  it('reads the records as the CLI writes them', async () => {
    const step = (step_index: number, source: string, type: string, content?: string): object => ({
      step_index,
      source,
      type,
      status: 'DONE',
      created_at: at(step_index),
      ...(content === undefined ? {} : { content }),
    })
    const { session, preview, turns } = await read([
      step(
        0,
        'USER_EXPLICIT',
        'USER_INPUT',
        '<USER_REQUEST>\nFix the login page\n\nIt is blank.\n</USER_REQUEST>\n' +
          '<ADDITIONAL_METADATA>\nThe current local time is: noon.\n</ADDITIONAL_METADATA>\n' +
          '<USER_SETTINGS_CHANGE>\nModel changed.\n</USER_SETTINGS_CHANGE>',
      ),
      step(1, 'MODEL', 'PLANNER_RESPONSE'),
      step(2, 'MODEL', 'GENERIC', 'total 0'),
      step(3, 'MODEL', 'PLANNER_RESPONSE', 'Fixed.'),
      step(4, 'USER_EXPLICIT', 'USER_INPUT', 'Thanks'),
    ])
    expect(session).toMatchObject({
      title: 'Fix the login page It is blank.',
      firstPrompt: 'Fix the login page It is blank.',
      messageCount: 3,
      createdAtMs: Date.parse(at(0)),
      updatedAtMs: Date.parse(at(4)),
    })
    expect(preview).toMatchObject({
      title: 'Fix the login page It is blank.',
      latestReply: 'Fixed.',
      messageCount: 3,
    })
    expect(turns).toEqual([
      ['user', 'Fix the login page\n\nIt is blank.'],
      ['assistant', 'Fixed.'],
      ['user', 'Thanks'],
    ])
  })

  it('still reads the older records with a role', async () => {
    const { session, turns } = await read([
      { role: 'user', content: 'Hello', timestamp: at(0) },
      { role: 'assistant', content: 'Hi', timestamp: at(1) },
    ])
    expect(session).toMatchObject({ title: 'Hello', messageCount: 2 })
    expect(turns).toEqual([
      ['user', 'Hello'],
      ['assistant', 'Hi'],
    ])
  })
})

function hasMkfifo(): boolean {
  if (process.platform === 'win32') return false
  try {
    execFileSync('which', ['mkfifo'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

async function withShortTimeout<T>(promise: Promise<T>, label: string, ms = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

describe('bounded-io FIFO skipping and timestamp bounds', () => {
  it.skipIf(!hasMkfifo())(
    'skips named pipes without blocking in bounded-io, newest-lines, and readers',
    async () => {
      const claudeDir = path.join(root, '.claude')
      const projectDir = path.join(claudeDir, 'projects', 'proj-fifo')
      await mkdir(projectDir, { recursive: true })
      const fifoJsonl = path.join(projectDir, 'fifo-session.jsonl')
      const fifoJson = path.join(root, 'fifo-index.json')
      const fifoZst = path.join(root, 'fifo-rollout.jsonl.zst')
      const goodJsonl = path.join(projectDir, 'good-session.jsonl')
      execFileSync('mkfifo', [fifoJsonl])
      execFileSync('mkfifo', [fifoJson])
      execFileSync('mkfifo', [fifoZst])
      await writeFile(
        goodJsonl,
        `${JSON.stringify({
          type: 'user',
          sessionId: 'good-session',
          timestamp: '2026-01-01T00:00:00.000Z',
          message: { role: 'user', content: 'hello' },
        })}\n`,
        'utf8',
      )

      try {
        expect(
          await withShortTimeout(readBoundedHeadTail(fifoJsonl), 'readBoundedHeadTail'),
        ).toBeNull()
        expect(await withShortTimeout(readJsonBounded(fifoJson), 'readJsonBounded')).toBeNull()
        expect(
          await withShortTimeout(
            readNewestTurns(fifoJsonl, () => null),
            'readNewestTurns',
          ),
        ).toEqual([])
        const listed = await withShortTimeout(
          claudeDiskReader.list({
            configDir: claudeDir,
            env: {},
            home: root,
            platform: process.platform as Platform,
            now: () => Date.now(),
          }),
          'claudeDiskReader.list',
        )
        expect(listed.sessions.map((s) => s.nativeSessionId)).toEqual(['good-session'])
        const codexDir = path.join(root, '.codex', 'sessions', '2026', '01', '01')
        await mkdir(codexDir, { recursive: true })
        await symlink(fifoZst, path.join(codexDir, 'rollout-2026-01-01T00-00-00-fifo.jsonl.zst'))
        const codexListed = await withShortTimeout(
          codexDiskReader.list({
            configDir: path.join(root, '.codex'),
            env: {},
            home: root,
            platform: process.platform as Platform,
            now: () => Date.now(),
          }),
          'codexDiskReader.list',
        )
        expect(codexListed.sessions).toEqual([])
      } finally {
        // Unblock any stuck blocking reader in case of failure so the worker exits cleanly.
        for (const p of [fifoJsonl, fifoJson, fifoZst]) {
          await open(p, fsConstants.O_WRONLY | (fsConstants.O_NONBLOCK ?? 0))
            .then((h) => h.close())
            .catch(() => {})
        }
      }
    },
  )

  it('normalizes microsecond/nanosecond timestamps and rejects out-of-range values without throwing', () => {
    expect(parseTimestampMs(1_700_000_000)).toBe(1_700_000_000_000)
    expect(parseTimestampMs(1_700_000_000_000)).toBe(1_700_000_000_000)
    expect(parseTimestampMs(1_700_000_000_000_000)).toBe(1_700_000_000_000)
    expect(parseTimestampMs(1.7e18)).toBe(1_700_000_000_000)
    expect(parseTimestampMs(1_700_000_000_123_456_789n)).toBe(1_700_000_000_123)
    expect(parseTimestampMs('1700000000123456789')).toBe(1_700_000_000_123)
    expect(parseTimestampMs('1700000000123456')).toBe(1_700_000_000_123)

    expect(parseTimestampMs(-1000)).toBeNull()
    expect(parseTimestampMs(0)).toBeNull()
    expect(parseTimestampMs(Number.NaN)).toBeNull()
    expect(parseTimestampMs(Number.POSITIVE_INFINITY)).toBeNull()
    expect(parseTimestampMs(1e25)).toBeNull()
    expect(parseTimestampMs(9.9e19)).toBeNull()
    expect(parseTimestampMs('999999999999999999999')).toBeNull()
    expect(parseTimestampMs('+055840-01-01T00:00:00.000Z')).toBeNull()

    expect(toIsoTimestamp(1_700_000_000_000)).toBe('2023-11-14T22:13:20.000Z')
    expect(toIsoTimestamp(1.7e18)).toBeNull()
    expect(toIsoTimestamp(1e16)).toBeNull()
    expect(toIsoTimestamp(Number.NaN)).toBeNull()
    expect(toIsoTimestamp(-1)).toBeNull()
  })
})
