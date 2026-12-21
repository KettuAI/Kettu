import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import { mistralVibeReader, vibeSessionsFolder } from './mistral-vibe'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-vibe-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scanContext(home: string, env: Record<string, string | undefined> = {}) {
  const commits: UsageRow[][] = []
  const rows = new Map<string, UsageRow>()
  const cursors = new Map<string, FileCursor>()
  const ctx: ScanContext = {
    platform: process.platform,
    home,
    env,
    signal: new AbortController().signal,
    cursor: (id) => cursors.get(id) ?? null,
    commit: (batch, cursor) => {
      commits.push(batch)
      for (const row of batch) rows.set(row.key, row)
      cursors.set(cursor.id, cursor)
    },
    plan: () => {},
    done: () => {},
    log: () => {},
  }
  return { ctx, commits, rows }
}

function writeMeta(folder: string, meta: Record<string, unknown>): void {
  mkdirSync(folder, { recursive: true })
  const file = path.join(folder, 'meta.json')
  writeFileSync(file, JSON.stringify(meta), 'utf8')
  const bumped = new Date(Date.now() + 2_000 + Math.random() * 1_000)
  utimesSync(file, bumped, bumped)
}

function unifiedMeta(input: number, output: number, cached: number): Record<string, unknown> {
  return {
    session_id: 'u-1',
    start_time: '2026-12-20T10:00:00+00:00',
    end_time: '2026-12-20T10:30:00+00:00',
    environment: { working_directory: '/repo/vibe' },
    origin_directory: '/repo/start',
    config: { active_model: 'devstral', model_name: 'devstral-2-2512' },
    token_usage: {
      input_tokens: input,
      output_tokens: output,
      total_tokens: input + output,
      cached_input_tokens: cached,
    },
  }
}

describe('Mistral Vibe usage reader', () => {
  it('reads unified and legacy session totals as one row per session', async () => {
    const home = tempDir()
    const sessions = path.join(home, '.vibe', 'logs', 'session')
    expect(vibeSessionsFolder({}, home, process.platform)).toBe(sessions)
    writeMeta(path.join(sessions, 'unified', 'u-1'), unifiedMeta(1000, 200, 600))
    // A subagent keeps no meta.json; its folder is skipped.
    mkdirSync(path.join(sessions, 'unified', 'child-0a1b', 'journal'), { recursive: true })
    writeMeta(path.join(sessions, 'session_20250101_120000_abcd1234'), {
      session_id: 'legacy-1',
      start_time: '2025-01-01T12:00:00Z',
      environment: { working_directory: '/repo/old' },
      config: { active_model: 'mistral-medium-latest' },
      stats: { steps: 1, session_prompt_tokens: 10, session_completion_tokens: 20 },
    })

    const scan = scanContext(home)
    expect(await mistralVibeReader.scan(scan.ctx)).toBe(true)
    expect([...scan.rows.keys()].sort()).toEqual(['mistral-vibe:legacy-1', 'mistral-vibe:u-1'])
    expect(scan.rows.get('mistral-vibe:u-1')).toMatchObject({
      source: 'log',
      agentId: 'mistral-vibe',
      sessionId: 'u-1',
      project: '/repo/vibe',
      model: 'devstral-2-2512',
      at: Date.UTC(2026, 11, 20, 10),
      input: 400,
      output: 200,
      reasoning: null,
      cacheRead: 600,
      cacheWrite: 0,
      turn: 0,
    })
    expect(scan.rows.get('mistral-vibe:u-1')).not.toHaveProperty('cost')
    expect(scan.rows.get('mistral-vibe:legacy-1')).toMatchObject({
      project: '/repo/old',
      model: 'mistral-medium-latest',
      at: Date.UTC(2025, 0, 1, 12),
      input: 10,
      output: 20,
      cacheRead: 0,
    })

    // Nothing changed: nothing is read or committed.
    const commits = scan.commits.length
    expect(await mistralVibeReader.scan(scan.ctx)).toBe(true)
    expect(scan.commits).toHaveLength(commits)

    // The running total grows: the same row is rewritten, never a second one added.
    writeMeta(path.join(sessions, 'unified', 'u-1'), unifiedMeta(3000, 500, 2000))
    expect(await mistralVibeReader.scan(scan.ctx)).toBe(true)
    expect(scan.commits.at(-1)?.map((row) => row.key)).toEqual(['mistral-vibe:u-1'])
    expect(scan.rows.size).toBe(2)
    expect(scan.rows.get('mistral-vibe:u-1')).toMatchObject({
      input: 1000,
      output: 500,
      cacheRead: 2000,
    })

    // A rescan from no cursors yields the same keys and values.
    const fresh = scanContext(home)
    expect(await mistralVibeReader.scan(fresh.ctx)).toBe(true)
    expect([...fresh.rows.entries()].sort()).toEqual([...scan.rows.entries()].sort())
  })

  it('honors VIBE_HOME and the session log folder setting', async () => {
    const home = tempDir()
    expect(await mistralVibeReader.scan(scanContext(home).ctx)).toBe(false)

    const vibeHome = tempDir()
    writeMeta(path.join(vibeHome, 'logs', 'session', 'unified', 'u-1'), unifiedMeta(5, 5, 0))
    const moved = scanContext(home, { VIBE_HOME: vibeHome })
    expect(await mistralVibeReader.scan(moved.ctx)).toBe(true)
    expect([...moved.rows.keys()]).toEqual(['mistral-vibe:u-1'])

    const saveDir = tempDir()
    writeMeta(path.join(saveDir, 'unified', 'u-2'), { ...unifiedMeta(7, 3, 0), session_id: 'u-2' })
    const custom = scanContext(home, {
      VIBE_HOME: vibeHome,
      VIBE_SESSION_LOGGING__SAVE_DIR: saveDir,
    })
    expect(await mistralVibeReader.scan(custom.ctx)).toBe(true)
    expect([...custom.rows.keys()]).toEqual(['mistral-vibe:u-2'])
    expect(mistralVibeReader.locations({ VIBE_HOME: vibeHome }, home, process.platform)).toEqual([
      path.join(vibeHome, 'logs', 'session'),
    ])
  })
})
