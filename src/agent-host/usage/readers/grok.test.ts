import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { UsageDb } from '../db'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import {
  grokHomeDir,
  grokReader,
  grokSessionRoots,
  parseGrokSessionMeta,
  parseGrokUsageFile,
} from './grok'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(value, null, 2), 'utf8')
}

function createScanHarness(
  home: string,
  env: Record<string, string | undefined> = {},
  platform: 'darwin' | 'linux' | 'win32' = 'darwin',
) {
  const cursors = new Map<string, FileCursor>()
  const committed = new Map<string, UsageRow>()
  const warnings: string[] = []
  let commits = 0
  const context: ScanContext = {
    env,
    home,
    platform,
    signal: new AbortController().signal,
    cursor: (id) => cursors.get(id) ?? null,
    commit: (rows, cursor) => {
      commits++
      cursors.set(cursor.id, cursor)
      for (const row of rows) committed.set(row.key, row)
    },
    plan: () => {},
    done: () => {},
    log: (level, message) => {
      if (level === 'warn' || level === 'error') warnings.push(message)
    },
  }
  return {
    context,
    cursors,
    committed,
    warnings,
    get commits() {
      return commits
    },
  }
}

describe('grok usage log reader (#4561)', () => {
  it('resolves cross-platform session roots and respects GROK_HOME', () => {
    expect(grokHomeDir({}, '/Users/alice', 'darwin')).toBe('/Users/alice/.grok')
    expect(grokHomeDir({ GROK_HOME: '/custom/grok' }, '/Users/alice', 'linux')).toBe('/custom/grok')
    expect(grokSessionRoots({}, 'C:\\Users\\alice', 'win32')).toEqual([
      'C:\\Users\\alice\\.grok\\agent-host\\sessions',
      'C:\\Users\\alice\\.grok\\sessions',
    ])
    expect(parseGrokSessionMeta({ workspacePaths: ['C:\\Dev\\my-app'] }, 'win32').project).toBe(
      'C:\\Dev\\my-app',
    )
    expect(
      parseGrokSessionMeta({ workspacePaths: ['file:///C:/Dev/my-app'] }, 'win32').project,
    ).toBe('C:\\Dev\\my-app')
  })

  it('returns false when Grok sessions directories do not exist', async () => {
    const home = await makeTemp('kettu-grok-usage-empty-')
    const harness = createScanHarness(home)
    expect(await grokReader.scan(harness.context)).toBe(false)
    expect(harness.committed.size).toBe(0)
  })

  it('parses per-turn modelUsage with non-cached input, cache read/write, and output excluding duplicate reasoning', () => {
    const rows = parseGrokUsageFile(
      {
        sessionId: 'sess-1',
        primaryModelId: 'grok-4.7',
        turns: [
          {
            turn: 1,
            timestamp: '2026-12-08T10:00:00Z',
            modelUsage: {
              'grok-4.7': {
                inputTokens: 15_000,
                outputTokens: 1_200,
                reasoningTokens: 400,
                cachedReadTokens: 10_000,
                cacheCreationTokens: 2_000,
              },
            },
          },
          {
            turn: 2,
            timestamp: '2026-12-08T10:05:00Z',
            modelUsage: {
              'xai/grok-4.7': {
                // cachedReadTokens 大于 inputTokens 时安全钳位为 0，不产生负数。
                inputTokens: 500,
                outputTokens: 300,
                reasoningTokens: 100,
                cachedReadTokens: 800,
                cacheCreationTokens: 0,
              },
              'grok-4.6': {
                inputTokens: 4_000,
                outputTokens: 600,
                reasoningTokens: 200,
                cachedReadTokens: 1_000,
                cacheCreationTokens: 500,
              },
            },
          },
        ],
      },
      {
        fallbackSessionId: 'dir-fallback',
        project: '/work/repo',
        fallbackAt: 1000,
      },
    )

    expect(rows).toEqual([
      {
        key: 'grok:sess-1:1:grok-4.7',
        source: 'log',
        agentId: 'grok',
        sessionId: 'sess-1',
        project: '/work/repo',
        model: 'grok-4.7',
        at: Date.parse('2026-12-08T10:00:00Z'),
        input: 5_000,
        output: 1_200,
        reasoning: null,
        cacheRead: 10_000,
        cacheWrite: 2_000,
        cacheWrite1h: 0,
        turn: 0,
      },
      {
        key: 'grok:sess-1:2:grok-4.7',
        source: 'log',
        agentId: 'grok',
        sessionId: 'sess-1',
        project: '/work/repo',
        model: 'grok-4.7',
        at: Date.parse('2026-12-08T10:05:00Z'),
        input: 0,
        output: 300,
        reasoning: null,
        cacheRead: 800,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 0,
      },
      {
        key: 'grok:sess-1:2:grok-4.6',
        source: 'log',
        agentId: 'grok',
        sessionId: 'sess-1',
        project: '/work/repo',
        model: 'grok-4.6',
        at: Date.parse('2026-12-08T10:05:00Z'),
        input: 3_000,
        output: 600,
        reasoning: null,
        cacheRead: 1_000,
        cacheWrite: 500,
        cacheWrite1h: 0,
        turn: 0,
      },
    ])
  })

  it('scans agent-host and TUI sessions, reads meta.json workspacePaths, and stays idempotent on full-file rewrites in UsageDb', async () => {
    const home = await makeTemp('kettu-grok-usage-db-')
    const dbDir = await makeTemp('kettu-grok-db-file-')
    const db = UsageDb.open(path.join(dbDir, 'usage.db'), () => {})

    const agentSessionDir = path.join(home, '.grok', 'agent-host', 'sessions', 'sess-a')
    const tuiSessionDir = path.join(home, '.grok', 'sessions', 'sess-tui')
    const usageFile = path.join(agentSessionDir, 'usage.json')
    const metaFile = path.join(agentSessionDir, 'meta.json')

    await writeJson(metaFile, { workspacePaths: ['/work/grok-app'] })
    await writeJson(usageFile, {
      primaryModelId: 'grok-4.7',
      updatedAt: '2026-12-08T10:00:00Z',
      turns: [
        {
          turn: 1,
          timestamp: '2026-12-08T10:00:00Z',
          modelUsage: {
            'grok-4.7': {
              inputTokens: 10_000,
              outputTokens: 500,
              reasoningTokens: 150,
              cachedReadTokens: 6_000,
              cacheCreationTokens: 1_000,
            },
          },
        },
      ],
    })
    await writeJson(path.join(tuiSessionDir, 'usage.json'), {
      primaryModelId: 'grok-4.7',
      updatedAt: '2026-12-08T11:00:00Z',
      modelUsage: {
        'grok-4.7': {
          inputTokens: 3_000,
          outputTokens: 200,
          reasoningTokens: 50,
          cachedReadTokens: 1_000,
          cacheCreationTokens: 0,
        },
      },
    })

    const runScan = async (): Promise<boolean> =>
      grokReader.scan({
        env: {},
        home,
        platform: 'darwin',
        signal: new AbortController().signal,
        cursor: (id) => db.cursor(id),
        commit: (rows, cursor) => {
          db.write(rows, cursor)
        },
        plan: () => {},
        done: () => {},
        log: () => {},
      })

    expect(await runScan()).toBe(true)

    // 整文件重写：agent-host 会话增加第 2 轮，TUI 会话累计 token 增长。
    await writeJson(usageFile, {
      primaryModelId: 'grok-4.7',
      updatedAt: '2026-12-08T10:05:00Z',
      turns: [
        {
          turn: 1,
          timestamp: '2026-12-08T10:00:00Z',
          modelUsage: {
            'grok-4.7': {
              inputTokens: 10_000,
              outputTokens: 500,
              reasoningTokens: 150,
              cachedReadTokens: 6_000,
              cacheCreationTokens: 1_000,
            },
          },
        },
        {
          turn: 2,
          timestamp: '2026-12-08T10:05:00Z',
          modelUsage: {
            'grok-4.7': {
              inputTokens: 8_000,
              outputTokens: 400,
              reasoningTokens: 100,
              cachedReadTokens: 5_000,
              cacheCreationTokens: 500,
            },
          },
        },
      ],
    })
    await writeJson(path.join(tuiSessionDir, 'usage.json'), {
      primaryModelId: 'grok-4.7',
      updatedAt: '2026-12-08T11:05:00Z',
      modelUsage: {
        'grok-4.7': {
          inputTokens: 6_000,
          outputTokens: 450,
          reasoningTokens: 120,
          cachedReadTokens: 2_000,
          cacheCreationTokens: 300,
        },
      },
    })
    // 确保 mtime 推进，触发重新扫描。
    const bumped = new Date('2026-12-08T11:10:00Z')
    await utimes(usageFile, bumped, bumped)
    await utimes(path.join(tuiSessionDir, 'usage.json'), bumped, bumped)

    expect(await runScan()).toBe(true)

    const from = Date.parse('2026-12-08T00:00:00Z')
    const to = Date.parse('2026-12-09T00:00:00Z')
    const summary = db.summary([from, to], from, to, { grok: 'log' })

    // 总计应严格等于：
    // sess-a turn 1: input 4000, output 500, cacheRead 6000, cacheWrite 1000
    // sess-a turn 2: input 3000, output 400, cacheRead 5000, cacheWrite 500
    // sess-tui total: input 4000, output 450, cacheRead 2000, cacheWrite 300
    expect(summary.models).toHaveLength(1)
    expect(summary.models[0]).toMatchObject({
      model: 'grok-4.7',
      input: 11_000,
      output: 1_350,
      reasoning: 0,
      cacheRead: 13_000,
      cacheWrite: 1_800,
      requests: 3,
    })
    expect(summary.models[0]!.cost).not.toBeNull()
    expect(summary.models[0]!.cost!).toBeGreaterThan(0)
    expect(summary.projects).toEqual(
      expect.arrayContaining([expect.objectContaining({ project: '/work/grok-app' })]),
    )
    db.close()
  })

  it('tolerates corrupted JSON, missing meta.json, and unchanged re-scans', async () => {
    const home = await makeTemp('kettu-grok-usage-tolerate-')
    const goodDir = path.join(home, '.grok', 'agent-host', 'sessions', 'good-sess')
    const badDir = path.join(home, '.grok', 'agent-host', 'sessions', 'bad-sess')
    await writeJson(path.join(goodDir, 'usage.json'), {
      primaryModelId: 'grok-4.7',
      modelUsage: {
        'grok-4.7': { inputTokens: 1_000, outputTokens: 100, cachedReadTokens: 200 },
      },
    })
    await mkdir(badDir, { recursive: true })
    await writeFile(path.join(badDir, 'usage.json'), '{not-valid-json', 'utf8')

    const harness = createScanHarness(home)
    expect(await grokReader.scan(harness.context)).toBe(true)
    expect(harness.committed.size).toBe(1)
    expect(harness.committed.get('grok:good-sess:0:grok-4.7')).toMatchObject({
      project: null,
      model: 'grok-4.7',
      input: 800,
      output: 100,
      reasoning: null,
      cacheRead: 200,
      cacheWrite: 0,
    })
    expect(harness.warnings.length).toBeGreaterThan(0)

    const commitsAfterFirst = harness.commits
    expect(await grokReader.scan(harness.context)).toBe(true)
    expect(harness.commits).toBe(commitsAfterFirst)
  })
})
