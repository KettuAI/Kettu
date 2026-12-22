import type { ChildProcess, ExecFileException } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HostError } from '../errors'
import type { ProcessControl } from '../process-tree'
import { createExec, GH_TIMEOUT_MS, type Exec, type ExecFileFn, type ExecResult } from './exec'
import {
  REFERENCE_RETRY_DELAY_MS,
  viewIssueByUrl,
  viewPullRequestByUrl,
  viewPullRequestStackByUrl,
} from './gh'
import { createReferenceWatcher } from './references'

const ISSUE_URL = 'https://github.com/KettuAI/Kettu/issues/5814'
const PR_URL = 'https://github.com/KettuAI/Kettu/pull/5814'
const STACK_URL = 'https://github.com/KettuAI/Kettu/stacks/42'

function ok(stdout: string): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '' }
}

function timeoutResult(): ExecResult {
  return {
    code: null,
    stdout: '',
    stderr: '',
    failure: 'timeout',
    message: `timed out after ${GH_TIMEOUT_MS} ms`,
  }
}

function exitError(stderr: string, stdout = ''): ExecResult {
  return { code: 1, stdout, stderr, failure: null, message: stderr }
}

function sampleIssueJson(number = 5814): string {
  return JSON.stringify({
    data: {
      repository: {
        issueOrPullRequest: {
          __typename: 'Issue',
          url: `https://github.com/KettuAI/Kettu/issues/${number}`,
          number,
          title: `Issue #${number}`,
          state: 'OPEN',
          stateReason: null,
          author: { __typename: 'User', login: 'alice', name: 'Alice' },
          labels: { totalCount: 0, nodes: [] },
          comments: { totalCount: 0 },
          createdAt: '2026-12-01T00:00:00Z',
          closedAt: null,
          closedByPullRequestsReferences: { nodes: [] },
        },
      },
    },
  })
}

function samplePullRequestJson(number = 5814): string {
  return JSON.stringify({
    url: `https://github.com/KettuAI/Kettu/pull/${number}`,
    number,
    title: `PR #${number}`,
    state: 'OPEN',
    isDraft: false,
    headRefName: 'fix/retry',
    baseRefName: 'dev',
    headRefOid: 'a'.repeat(40),
    statusCheckRollup: [],
    reviewDecision: null,
    mergeStateStatus: 'CLEAN',
    updatedAt: '2026-12-01T00:00:00Z',
  })
}

function sampleStackJson(number = 42): string {
  return JSON.stringify({
    id: number,
    title: `Stack #${number}`,
    state: 'open',
    base_branch: 'dev',
    pull_requests: [
      {
        number: 5814,
        html_url: PR_URL,
        state: 'open',
        head: { ref: 'fix/retry' },
        title: 'PR #5814',
      },
    ],
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  })
}

function createFakeProcessHarness(durationFor: (args: readonly string[]) => number | 'hang') {
  let nextPid = 10_000
  let inFlight = 0
  let maxInFlight = 0
  const startedAt: number[] = []
  const killHandlers = new Map<number, () => void>()

  const control: ProcessControl = {
    platform: 'darwin',
    async list() {
      return []
    },
    kill(pid) {
      killHandlers.get(pid)?.()
    },
    async taskkill() {},
    async delay() {},
  }

  const runFile: ExecFileFn = (_file, args, _options, callback) => {
    const pid = ++nextPid
    inFlight += 1
    if (inFlight > maxInFlight) maxInFlight = inFlight
    startedAt.push(Date.now())
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (error: ExecFileException | null, stdout: string) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      killHandlers.delete(pid)
      inFlight -= 1
      callback(error, stdout, '')
    }

    const onKill = () => {
      const err = Object.assign(new Error('killed'), { killed: true }) as ExecFileException
      finish(err, '')
    }
    killHandlers.set(pid, onKill)

    const duration = durationFor(args)
    if (duration !== 'hang') {
      timer = setTimeout(() => finish(null, `ok:${args.join(' ')}`), duration)
    }

    return {
      pid,
      kill: () => {
        onKill()
        return true
      },
      stdin: null,
    } as unknown as ChildProcess
  }

  return {
    control,
    runFile,
    startedAt,
    getMaxInFlight: () => maxInFlight,
  }
}

describe('createExec gh pool queue wait vs execution timeout', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('gives queued gh bursts their full per-command timeout after acquiring a slot', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    // 9 concurrent gh commands behind GH_POOL_LIMIT=3: 3 waves * 6s = 18s (> 10s GH_TIMEOUT_MS).
    // Each command takes 6s (< 10s), so all 9 must succeed without queue starvation or half-budget kills.
    const harness = createFakeProcessHarness(() => 6_000)
    const runner = createExec(() => ({}), {
      platform: 'darwin',
      control: harness.control,
      runFile: harness.runFile,
    })

    const tasks = Array.from({ length: 9 }, (_, i) =>
      runner.exec('gh', ['issue', 'view', String(i + 1)], { timeoutMs: GH_TIMEOUT_MS }),
    )

    await vi.advanceTimersByTimeAsync(18_500)
    const results = await Promise.all(tasks)

    expect(harness.getMaxInFlight()).toBe(3)
    expect(results.every((r) => r.failure === null && r.code === 0)).toBe(true)
    // Wave 1 starts at 0ms, wave 2 at 6s, wave 3 at 12s.
    expect(harness.startedAt.slice(0, 3)).toEqual([0, 0, 0])
    expect(harness.startedAt.slice(3, 6)).toEqual([6_000, 6_000, 6_000])
    expect(harness.startedAt.slice(6, 9)).toEqual([12_000, 12_000, 12_000])

    runner.killAll()
  })

  it('still enforces per-command execution timeout from slot grant and queueTimeoutMs in queue', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const harness = createFakeProcessHarness((args) => {
      if (args[0] === 'slow') return 6_000
      if (args[0] === 'hang') return 'hang'
      return 100
    })
    const runner = createExec(() => ({}), {
      platform: 'darwin',
      control: harness.control,
      runFile: harness.runFile,
    })

    // Occupy all 3 gh slots for 6s.
    const fillers = [
      runner.exec('gh', ['slow', '1'], { timeoutMs: GH_TIMEOUT_MS }),
      runner.exec('gh', ['slow', '2'], { timeoutMs: GH_TIMEOUT_MS }),
      runner.exec('gh', ['slow', '3'], { timeoutMs: GH_TIMEOUT_MS }),
    ]
    // 4th command waits 6s for a slot, then hangs and must time out 10s AFTER starting (at t=16s).
    const hanging = runner.exec('gh', ['hang'], { timeoutMs: GH_TIMEOUT_MS })
    // 5th command sets an explicit short queueTimeoutMs of 2s and must time out in the queue.
    const impatient = runner.exec('gh', ['fast'], {
      timeoutMs: GH_TIMEOUT_MS,
      queueTimeoutMs: 2_000,
    })

    let hangingSettledAt: number | null = null
    void hanging.then(() => {
      hangingSettledAt = Date.now()
    })

    await vi.advanceTimersByTimeAsync(2_100)
    expect((await impatient).failure).toBe('timeout')

    await vi.advanceTimersByTimeAsync(13_000) // t = 15.1s (9.1s after hang acquired its slot at 6s)
    expect(hangingSettledAt).toBeNull()

    await vi.advanceTimersByTimeAsync(1_000) // t = 16.1s
    expect((await hanging).failure).toBe('timeout')
    expect(hangingSettledAt).toBe(16_000)

    const fillerResults = await Promise.all(fillers)
    expect(fillerResults.every((r) => r.failure === null && r.code === 0)).toBe(true)

    runner.killAll()
  })
})

describe('gh reference query auto-retry on transient timeout/connection errors', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('retries viewIssueByUrl once after a timeout and succeeds on the second attempt', async () => {
    vi.useFakeTimers()
    let calls = 0
    const exec: Exec = async () => {
      calls += 1
      return calls === 1 ? timeoutResult() : ok(sampleIssueJson(5814))
    }

    const promise = viewIssueByUrl(exec, ISSUE_URL, '/tmp')
    await vi.advanceTimersByTimeAsync(REFERENCE_RETRY_DELAY_MS)
    const outcome = await promise

    expect(calls).toBe(2)
    expect(outcome).toMatchObject({ ok: true, value: { number: 5814, title: 'Issue #5814' } })
  })

  it('retries viewPullRequestByUrl once on TLS handshake timeout and returns network failure if retry also times out', async () => {
    vi.useFakeTimers()
    let calls = 0
    const tlsExec: Exec = async () => {
      calls += 1
      if (calls === 1) {
        return exitError('Post "https://api.github.com/graphql": net/http: TLS handshake timeout')
      }
      return ok(samplePullRequestJson(5814))
    }

    const first = viewPullRequestByUrl(tlsExec, PR_URL, '/tmp')
    await vi.advanceTimersByTimeAsync(REFERENCE_RETRY_DELAY_MS)
    expect(await first).toMatchObject({ ok: true, value: { number: 5814, title: 'PR #5814' } })
    expect(calls).toBe(2)

    let doubleTimeoutCalls = 0
    const alwaysTimeout: Exec = async () => {
      doubleTimeoutCalls += 1
      return timeoutResult()
    }
    const second = viewPullRequestByUrl(alwaysTimeout, PR_URL, '/tmp')
    await vi.advanceTimersByTimeAsync(REFERENCE_RETRY_DELAY_MS)
    expect(await second).toMatchObject({ ok: false, kind: 'network' })
    expect(doubleTimeoutCalls).toBe(2)
  })

  it('retries viewPullRequestStackByUrl once on timeout', async () => {
    vi.useFakeTimers()
    let calls = 0
    const exec: Exec = async () => {
      calls += 1
      return calls === 1 ? timeoutResult() : ok(sampleStackJson(42))
    }

    const promise = viewPullRequestStackByUrl(exec, STACK_URL, '/tmp')
    await vi.advanceTimersByTimeAsync(REFERENCE_RETRY_DELAY_MS)
    expect(await promise).toMatchObject({ kind: 'stack', stack: { number: 42 } })
    expect(calls).toBe(2)
  })

  const MOVED_URL = 'https://github.com/KettuAI/android/issues/485'
  const NOT_FOUND =
    'GraphQL: Could not resolve to an issue or pull request with the number of 5814.'

  /** Answers like GitHub after a transfer: GraphQL knows only the new address, REST redirects. */
  function transferredExec(location: ExecResult, calls: string[]): Exec {
    return async (_file, args) => {
      if (!args.includes('graphql')) {
        calls.push('rest')
        return location
      }
      const moved = args.includes('repo=android') && args.includes('number=485')
      calls.push(moved ? 'new' : 'old')
      return moved ? ok(sampleIssueJson(485)) : exitError(NOT_FOUND)
    }
  }

  it('reads a transferred issue where it lives now', async () => {
    const calls: string[] = []
    const exec = transferredExec(ok(`${MOVED_URL}\n`), calls)
    expect(await viewIssueByUrl(exec, ISSUE_URL, '/tmp', { retryDelayMs: 0 })).toMatchObject({
      ok: true,
      value: {
        url: MOVED_URL,
        owner: 'KettuAI',
        repo: 'android',
        number: 485,
        title: 'Issue #485',
      },
    })
    expect(calls).toEqual(['old', 'rest', 'new'])
  })

  it('keeps not-found when the issue did not move, and says so when GitHub is unreachable', async () => {
    const cases: Array<[ExecResult, string]> = [
      [exitError('gh: Not Found (HTTP 404)'), 'not-found'],
      [ok(ISSUE_URL), 'not-found'],
      [ok(PR_URL), 'not-found'],
      [ok('https://example.com/KettuAI/android/issues/485'), 'not-found'],
      [exitError('HTTP 502 Bad Gateway'), 'network'],
    ]
    for (const [location, kind] of cases) {
      const calls: string[] = []
      const exec = transferredExec(location, calls)
      const outcome = await viewIssueByUrl(exec, ISSUE_URL, '/tmp', { retryDelayMs: 0 })
      expect(outcome, location.stdout || location.stderr).toMatchObject({ ok: false, kind })
      expect(calls).toEqual(['old', 'rest'])
    }
  })

  it('does not retry permanent, auth, killed, HTTP 502, or HTTP 429 failures', async () => {
    const nonRetryable: Array<{
      label: string
      result: ExecResult
      expectedKind: string
      expectedCalls?: number
    }> = [
      {
        label: 'not-found',
        result: exitError('GraphQL: Could not resolve to an Issue with the number of 999999.'),
        expectedKind: 'not-found',
        expectedCalls: 2, // the second one asks whether the issue moved
      },
      {
        label: 'gh-signed-out',
        result: exitError('HTTP 401: Bad credentials'),
        expectedKind: 'gh-signed-out',
      },
      {
        label: 'gh-missing',
        result: { code: null, stdout: '', stderr: '', failure: 'not-found', message: 'ENOENT' },
        expectedKind: 'gh-missing',
      },
      {
        label: 'killed',
        result: { code: null, stdout: '', stderr: '', failure: 'killed', message: 'aborted' },
        expectedKind: 'unreadable',
      },
      {
        label: 'http-502',
        result: exitError('HTTP 502 Bad Gateway'),
        expectedKind: 'network',
      },
      {
        label: 'http-429',
        result: exitError('HTTP 429: too many requests'),
        expectedKind: 'network',
      },
    ]

    for (const entry of nonRetryable) {
      let calls = 0
      const exec: Exec = async () => {
        calls += 1
        return entry.result
      }
      const outcome = await viewIssueByUrl(exec, ISSUE_URL, '/tmp', { retryDelayMs: 0 })
      expect(calls, entry.label).toBe(entry.expectedCalls ?? 1)
      expect(outcome, entry.label).toMatchObject({ ok: false, kind: entry.expectedKind })
    }
  })
})

describe('createReferenceWatcher transient vs permanent failure backoff', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('retries transient network errors on short backoff (3s -> 10s -> 30s) and clears backoff after recovery', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const readTimes: number[] = []
    let cachedEntry: { at: number; live: boolean } | undefined

    const watcher = createReferenceWatcher({
      now: () => Date.now(),
      cached: () => cachedEntry,
      async read() {
        readTimes.push(Date.now())
        if (readTimes.length <= 3) {
          throw new HostError('unavailable', 'Timed out', { reason: 'network' })
        }
        cachedEntry = { at: Date.now(), live: true }
      },
    })

    watcher.watch('win-1', [ISSUE_URL])
    await vi.advanceTimersByTimeAsync(0)
    expect(readTimes).toEqual([0])

    // First transient retry must wake early at 3s (not wait for TICK_MS=15s or RETRY_MS=60s).
    await vi.advanceTimersByTimeAsync(2_900)
    expect(readTimes).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(readTimes).toEqual([0, 3_000])

    // Second transient retry waits 10s (t=13s).
    await vi.advanceTimersByTimeAsync(9_800)
    expect(readTimes).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(300)
    expect(readTimes).toEqual([0, 3_000, 13_000])

    // Third transient retry waits 30s (t=43s) and succeeds.
    await vi.advanceTimersByTimeAsync(29_500)
    expect(readTimes).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(readTimes).toHaveLength(4)
    expect(readTimes[3]).toBeGreaterThanOrEqual(43_000)
    expect(cachedEntry).toBeDefined()

    watcher.stop()
  })

  it('keeps 60s initial backoff for permanent not-found and unreadable errors', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const readTimes: number[] = []

    const watcher = createReferenceWatcher({
      now: () => Date.now(),
      cached: () => undefined,
      async read() {
        readTimes.push(Date.now())
        throw new HostError('not_found', 'Not found', { reason: 'not-found' })
      },
    })

    watcher.watch('win-1', [ISSUE_URL])
    await vi.advanceTimersByTimeAsync(0)
    expect(readTimes).toEqual([0])

    // Must not retry during the first 55s despite multiple 15s polling ticks.
    await vi.advanceTimersByTimeAsync(55_000)
    expect(readTimes).toHaveLength(1)

    // Retries once 60s has elapsed.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(readTimes).toHaveLength(2)
    expect(readTimes[1]).toBeGreaterThanOrEqual(60_000)

    watcher.stop()
  })
})
