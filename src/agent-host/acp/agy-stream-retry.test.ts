import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgyStreamRetryWatcher,
  parseAcpRetryUpdate,
  parseAgyRetryLogLine,
  parseGoDurationMs,
  sanitizeModelRetryError,
  type ModelRetryEffect,
} from './agy-stream-retry'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeAgyHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-retry-'))
  tempDirs.push(dir)
  await mkdir(path.join(dir, '.gemini', 'antigravity-cli', 'log'), { recursive: true })
  return dir
}

describe('parseGoDurationMs', () => {
  it('parses integer, fractional, and compound Go durations', () => {
    expect(parseGoDurationMs('4s')).toBe(4_000)
    expect(parseGoDurationMs('7.420614395s')).toBe(7_421)
    expect(parseGoDurationMs('500ms')).toBe(500)
    expect(parseGoDurationMs('1m30s')).toBe(90_000)
    expect(parseGoDurationMs('5m0s')).toBe(300_000)
    expect(parseGoDurationMs('1h2m3.5s')).toBe(3_723_500)
  })

  it('rejects empty, zero, and malformed durations', () => {
    expect(parseGoDurationMs('')).toBeNull()
    expect(parseGoDurationMs('0s')).toBeNull()
    expect(parseGoDurationMs('soon')).toBeNull()
    expect(parseGoDurationMs('4s extra')).toBeNull()
  })
})

describe('sanitizeModelRetryError', () => {
  it('preserves concise timeout descriptions while stripping HTTP URL wrappers and secrets', () => {
    expect(
      sanitizeModelRetryError(
        'stream reading error: stream idle timeout (5m0s): context deadline exceeded',
      ),
    ).toBe('stream reading error: stream idle timeout (5m0s): context deadline exceeded')

    expect(
      sanitizeModelRetryError(
        'request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": Post "https://oauth2.googleapis.com/token": EOF',
      ),
    ).toBe('request failed: EOF')

    expect(
      sanitizeModelRetryError(
        'request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": write tcp 127.0.0.1:57975->127.0.0.1:7897: write: broken pipe',
      ),
    ).toBe('request failed: write: broken pipe')

    const redacted = sanitizeModelRetryError(
      'auth failed Bearer secretToken123456 user@example.com /Users/alice/.secret/key token=abc123',
    )
    expect(redacted).not.toContain('secretToken123456')
    expect(redacted).not.toContain('user@example.com')
    expect(redacted).not.toContain('/Users/alice')
    expect(redacted).not.toContain('abc123')
  })

  it('clamps overly long errors with an ellipsis', () => {
    const long = `transport error: ${'x'.repeat(300)}`
    const out = sanitizeModelRetryError(long)
    expect(out.length).toBeLessThanOrEqual(160)
    expect(out.endsWith('…')).toBe(true)
  })
})

describe('parseAgyRetryLogLine', () => {
  it('parses Antigravity stream idle timeout retries with nested parentheses', () => {
    const line =
      'I1216 23:27:25.114154     447 machine_generate.go:598] Run: attempt 1 failed (stream reading error: stream idle timeout (5m0s): context deadline exceeded), retrying in 4s'
    const parsed = parseAgyRetryLogLine(line, 2026, 12, 16)
    expect(parsed).toEqual({
      attempt: 1,
      error: 'stream reading error: stream idle timeout (5m0s): context deadline exceeded',
      retryDelayMs: 4_000,
      timestampMs: new Date(2026, 11, 16, 23, 27, 25, 114).getTime(),
    })
  })

  it('parses nested HTTP 500 parentheses and fractional retry backoff', () => {
    const line =
      'I1216 01:02:07.871935     483 machine_generate.go:598] Run: attempt 2 failed (transport error (Internal, HTTP 500): Internal error encountered.: INTERNAL (code 500): Internal error encountered.), retrying in 7.519426688s'
    const parsed = parseAgyRetryLogLine(line, 2026, 12, 16)
    expect(parsed).toMatchObject({
      attempt: 2,
      retryDelayMs: 7_519,
      timestampMs: new Date(2026, 11, 16, 1, 2, 7, 871).getTime(),
    })
    expect(parsed?.error).toContain('HTTP 500')
    expect(parsed?.error).toContain('Internal error encountered')
  })

  it('parses attempt-failed lines without a retrying-in suffix and handles year rollover', () => {
    const line =
      'I0101 00:01:02.500000 100 machine_generate.go:598] Run: attempt 3 failed (request failed: stream idle timeout (5m0s): context deadline exceeded)'
    const parsed = parseAgyRetryLogLine(line, 2026, 12, 31)
    expect(parsed).toEqual({
      attempt: 3,
      error: 'request failed: stream idle timeout (5m0s): context deadline exceeded',
      retryDelayMs: null,
      timestampMs: new Date(2027, 0, 1, 0, 1, 2, 500).getTime(),
    })
  })

  it('ignores non-retry log lines', () => {
    expect(
      parseAgyRetryLogLine(
        'I1217 00:07:07.017451 524 http_helpers.go:816] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse ResponseID: abc',
        2026,
        12,
        17,
      ),
    ).toBeNull()
  })
})

describe('parseAcpRetryUpdate', () => {
  it('parses structured ACP retry updates and ignores unrelated updates', () => {
    const now = 1_700_000_000_000
    expect(
      parseAcpRetryUpdate(
        {
          sessionUpdate: 'retry',
          attempt: 2,
          maxAttempts: 5,
          error: { message: 'stream idle timeout (5m0s): context deadline exceeded' },
          retryDelayMs: 4_000,
        },
        now,
      ),
    ).toEqual({
      kind: 'modelRetry',
      attempt: 2,
      maxAttempts: 5,
      error: 'stream idle timeout (5m0s): context deadline exceeded',
      nextRetryAt: now + 4_000,
      observedAt: now,
    })

    expect(
      parseAcpRetryUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hi' },
      }),
    ).toBeNull()
  })
})

describe('AgyStreamRetryWatcher', () => {
  it('incrementally surfaces attempt 1 -> 2 -> 3 from acp-server-<ts>-<pid>.log and ignores prior-turn entries', async () => {
    const home = await makeAgyHome()
    const pid = 42424
    const logFile = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'log',
      `acp-server-20250615_194000-${pid}.log`,
    )
    const otherPidFile = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'log',
      `acp-server-20250615_194500-99999.log`,
    )

    // Pre-existing retry from an earlier turn before prompt start.
    await writeFile(
      logFile,
      'I0615 19:41:00.000000 100 machine_generate.go:598] Run: attempt 1 failed (stream reading error: old timeout), retrying in 4s\n',
      'utf8',
    )
    await writeFile(
      otherPidFile,
      'I0615 19:49:36.000000 100 machine_generate.go:598] Run: attempt 9 failed (wrong pid error), retrying in 4s\n',
      'utf8',
    )

    let currentNow = new Date(2025, 5, 15, 19, 44, 31, 0).getTime()
    const emitted: Array<{ sessionId: string; effect: ModelRetryEffect }> = []
    const watcher = new AgyStreamRetryWatcher({
      home: () => home,
      processOf: () => ({ pid, startedAt: new Date(2025, 5, 15, 19, 40, 0, 0).getTime() }),
      appDataDirOf: () => 'antigravity-cli',
      emit: (sessionId, effect) => emitted.push({ sessionId, effect }),
      pollMs: 0,
      now: () => currentNow,
    })

    watcher.onPromptStart('ses-1')
    // Initial poll sees only the pre-prompt line and ignores it.
    await watcher.pollNow('ses-1')
    expect(emitted).toEqual([])

    // Attempt 1 fails after 5m idle timeout.
    currentNow = new Date(2025, 5, 15, 19, 49, 37, 0).getTime()
    await appendFile(
      logFile,
      'I0615 19:49:36.100000 447 machine_generate.go:598] Run: attempt 1 failed (request failed: stream idle timeout (5m0s): context deadline exceeded), retrying in 4s\n',
      'utf8',
    )
    await watcher.pollNow('ses-1')
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.effect).toMatchObject({
      kind: 'modelRetry',
      attempt: 1,
      error: 'request failed: stream idle timeout (5m0s): context deadline exceeded',
    })

    // Repeated poll with no new bytes does not re-emit.
    await watcher.pollNow('ses-1')
    expect(emitted).toHaveLength(1)

    // Attempt 2 and attempt 3 follow.
    currentNow = new Date(2025, 5, 15, 19, 54, 42, 0).getTime()
    await appendFile(
      logFile,
      'I0615 19:54:41.200000 447 machine_generate.go:598] Run: attempt 2 failed (request failed: stream idle timeout (5m0s): context deadline exceeded), retrying in 8s\n',
      'utf8',
    )
    await watcher.pollNow('ses-1')
    expect(emitted).toHaveLength(2)
    expect(emitted[1]!.effect.attempt).toBe(2)

    currentNow = new Date(2025, 5, 15, 19, 59, 48, 0).getTime()
    await appendFile(
      logFile,
      'I0615 19:59:47.300000 447 machine_generate.go:598] Run: attempt 3 failed (request failed: stream idle timeout (5m0s): context deadline exceeded), retrying in 12s\n',
      'utf8',
    )
    await watcher.pollNow('ses-1')
    expect(emitted).toHaveLength(3)
    expect(emitted[2]!.effect.attempt).toBe(3)

    // Live output arrives -> onActivity suppresses stale retry timestamps.
    currentNow = new Date(2025, 5, 15, 20, 5, 9, 0).getTime()
    watcher.onActivity('ses-1')
    await appendFile(
      logFile,
      'I0615 20:04:50.000000 447 machine_generate.go:598] Run: attempt 4 failed (stale error before output), retrying in 4s\n',
      'utf8',
    )
    await watcher.pollNow('ses-1')
    expect(emitted).toHaveLength(3)

    watcher.stop()
  })

  it('skips attribution while waitingBackground or another session shares the same PID', async () => {
    const home = await makeAgyHome()
    const pid = 51515
    const logFile = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'log',
      `acp-server-20250615_194000-${pid}.log`,
    )
    await writeFile(logFile, '', 'utf8')

    let waitingBg = true
    let concurrent = false
    const now = new Date(2025, 5, 15, 19, 45, 0, 0).getTime()
    const emitted: ModelRetryEffect[] = []
    const watcher = new AgyStreamRetryWatcher({
      home: () => home,
      processOf: () => ({ pid, startedAt: now - 60_000 }),
      appDataDirOf: () => 'antigravity-cli',
      isWaitingBackground: () => waitingBg,
      hasConcurrentSession: () => concurrent,
      emit: (_id, effect) => emitted.push(effect),
      pollMs: 0,
      now: () => now,
    })

    watcher.onPromptStart('ses-bg')
    await appendFile(
      logFile,
      'I0615 19:45:01.000000 447 machine_generate.go:598] Run: attempt 1 failed (request failed: EOF), retrying in 4s\n',
      'utf8',
    )
    await watcher.pollNow('ses-bg')
    expect(emitted).toEqual([])

    waitingBg = false
    concurrent = true
    await watcher.pollNow('ses-bg')
    expect(emitted).toEqual([])

    concurrent = false
    await watcher.pollNow('ses-bg')
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.attempt).toBe(1)

    watcher.stop()
  })

  it('ignores stale log files written before the current process started (PID reuse)', async () => {
    const home = await makeAgyHome()
    const pid = 61616
    const logFile = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'log',
      `acp-server-20250615_180000-${pid}.log`,
    )
    await writeFile(
      logFile,
      'I0615 19:45:01.000000 447 machine_generate.go:598] Run: attempt 1 failed (stale reused pid error), retrying in 4s\n',
      'utf8',
    )
    const staleMtime = new Date(2025, 5, 15, 19, 30, 0, 0)
    await utimes(logFile, staleMtime, staleMtime)

    const now = new Date(2025, 5, 15, 19, 45, 0, 0).getTime()
    const emitted: ModelRetryEffect[] = []
    const watcher = new AgyStreamRetryWatcher({
      home: () => home,
      processOf: () => ({ pid, startedAt: new Date(2025, 5, 15, 19, 40, 0, 0).getTime() }),
      appDataDirOf: () => 'antigravity-cli',
      emit: (_id, effect) => emitted.push(effect),
      pollMs: 0,
      now: () => now,
    })

    watcher.onPromptStart('ses-stale')
    await watcher.pollNow('ses-stale')
    expect(emitted).toEqual([])

    watcher.stop()
  })
})
