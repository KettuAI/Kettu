import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REFRESH_RETRY_WINDOW_MS, REFRESH_TIMEOUT_MS } from '@shared/account-api'
import {
  AccountRefreshLockError,
  accountFile,
  REFRESH_LOCK_STALE_MS,
  REFRESH_LOCK_WAIT_MS,
  withAccountRefreshLock,
} from './store'

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('withAccountRefreshLock cross-process safety (#12287)', () => {
  let dir: string
  let file: string
  let lockPath: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-refresh-lock-'))
    file = accountFile(dir)
    lockPath = `${file}.refresh.lock`
    await mkdir(join(dir, 'remote'), { recursive: true })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('aligns wait and stale bounds with the full refresh retry budget', () => {
    expect(REFRESH_LOCK_WAIT_MS).toBeGreaterThanOrEqual(
      REFRESH_RETRY_WINDOW_MS + REFRESH_TIMEOUT_MS,
    )
    expect(REFRESH_LOCK_STALE_MS).toBeGreaterThan(REFRESH_LOCK_WAIT_MS)
  })

  it('waits past 35s with ref-kept timers while another live process holds the lock and runs only after release', async () => {
    let clock = 1_700_000_000_000
    const otherPid = process.pid + 10_000
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: otherPid,
        owner: 'other-live-process',
        createdAt: clock,
        updatedAt: clock,
      }),
      'utf8',
    )

    const waitTimers: ReturnType<typeof setTimeout>[] = []
    const originalSetTimeout = globalThis.setTimeout
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      ...args: Parameters<typeof setTimeout>
    ) => {
      const timer = originalSetTimeout(...args)
      if (args[1] === 15) waitTimers.push(timer)
      return timer
    }) as typeof setTimeout)

    try {
      let ranAt: number | null = null
      const pending = withAccountRefreshLock(
        file,
        async () => {
          ranAt = clock
          return 'acquired'
        },
        {
          retryMs: 15,
          now: () => clock,
          isPidRunning: (pid) => pid === otherPid,
        },
      )

      // Wait until the waiter has entered the retry loop.
      await vi.waitFor(() => expect(waitTimers.length).toBeGreaterThan(0))
      expect(waitTimers.every((timer) => timer.hasRef())).toBe(true)

      // Advance simulated clock past the old 35s timeout while the other PID is still live.
      clock += 45_000
      await delay(45)
      expect(ranAt).toBeNull()
      expect(existsSync(lockPath)).toBe(true)

      // The live holder finishes and releases the lock at +45s.
      await rm(lockPath, { force: true })
      await expect(pending).resolves.toBe('acquired')
      expect(ranAt).toBe(1_700_000_045_000)
      expect(existsSync(lockPath)).toBe(false)
    } finally {
      setTimeoutSpy.mockRestore()
    }
  })

  it('fails closed with ELOCKTIMEOUT instead of running unlocked when a live holder never releases', async () => {
    let clock = 1_700_000_000_000
    const otherPid = process.pid + 10_001
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: otherPid,
        owner: 'stuck-live-process',
        createdAt: clock,
        updatedAt: clock,
      }),
      'utf8',
    )

    const work = vi.fn(async () => 'should-never-run')
    const pending = withAccountRefreshLock(file, work, {
      retryMs: 10,
      now: () => clock,
      isPidRunning: (pid) => pid === otherPid,
    })

    // Let lock acquisition initialize deadline at start + REFRESH_LOCK_WAIT_MS and enter polling.
    await delay(30)

    // Still contended at +45s (> old 35s timeout): must keep waiting, not run unlocked.
    clock += 45_000
    await delay(30)
    expect(work).not.toHaveBeenCalled()

    // Advance past REFRESH_LOCK_WAIT_MS (140s) while staying below REFRESH_LOCK_STALE_MS (180s).
    clock += REFRESH_LOCK_WAIT_MS - 45_000 + 1_000
    await expect(pending).rejects.toMatchObject({
      name: 'AccountRefreshLockError',
      code: 'ELOCKTIMEOUT',
    })
    expect(work).not.toHaveBeenCalled()

    // The live holder's lock file was never deleted or clobbered.
    const raw = JSON.parse(await readFile(lockPath, 'utf8')) as { owner: string }
    expect(raw.owner).toBe('stuck-live-process')
  })

  it('reclaims locks held by dead PIDs and expired stale locks without blocking', async () => {
    const deadPid = process.pid + 20_000
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: deadPid,
        owner: 'dead-process',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
      'utf8',
    )

    const deadResult = await withAccountRefreshLock(file, async () => 'recovered-dead', {
      retryMs: 10,
      isPidRunning: () => false,
    })
    expect(deadResult).toBe('recovered-dead')
    expect(existsSync(lockPath)).toBe(false)

    // A lock whose last heartbeat is older than staleMs is reclaimed even if its PID looks alive.
    const stalePid = process.pid + 20_001
    const oldTime = Date.now() - REFRESH_LOCK_STALE_MS - 1_000
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: stalePid,
        owner: 'suspended-process',
        createdAt: oldTime,
        updatedAt: oldTime,
      }),
      'utf8',
    )

    const staleResult = await withAccountRefreshLock(file, async () => 'recovered-stale', {
      retryMs: 10,
      isPidRunning: () => true,
    })
    expect(staleResult).toBe('recovered-stale')
    expect(existsSync(lockPath)).toBe(false)
  })

  it('refreshes the lock heartbeat when enabled so active holders are not treated as stale', async () => {
    let now = 1_700_000_000_000
    let releaseWork!: () => void
    const workGate = new Promise<void>((resolve) => {
      releaseWork = resolve
    })
    let workStarted!: () => void
    const started = new Promise<void>((resolve) => {
      workStarted = resolve
    })

    const held = withAccountRefreshLock(
      file,
      async () => {
        workStarted()
        await workGate
        return 'done'
      },
      {
        heartbeatMs: 15,
        now: () => now,
      },
    )

    await started
    const first = JSON.parse(await readFile(lockPath, 'utf8')) as {
      createdAt: number
      updatedAt: number
    }
    expect(first.updatedAt).toBe(1_700_000_000_000)

    now = 1_700_000_050_000
    await vi.waitFor(async () => {
      const next = JSON.parse(await readFile(lockPath, 'utf8')) as { updatedAt: number }
      expect(next.updatedAt).toBe(1_700_000_050_000)
    })

    releaseWork()
    await expect(held).resolves.toBe('done')
    expect(existsSync(lockPath)).toBe(false)
  })

  it('fails closed on non-file lock paths and aborts waiting cleanly when signalled', async () => {
    const target = join(dir, 'decoy')
    await writeFile(target, 'decoy', 'utf8')
    await symlink(target, lockPath)

    const work = vi.fn(async () => 'never')
    await expect(withAccountRefreshLock(file, work, { waitMs: 50 })).rejects.toBeInstanceOf(
      AccountRefreshLockError,
    )
    await expect(withAccountRefreshLock(file, work, { waitMs: 50 })).rejects.toMatchObject({
      code: 'ELOCKINVALID',
    })
    expect(work).not.toHaveBeenCalled()
    await rm(lockPath, { force: true })

    const otherPid = process.pid + 30_000
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: otherPid,
        owner: 'holder',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
      'utf8',
    )
    const controller = new AbortController()
    const waiting = withAccountRefreshLock(file, work, {
      retryMs: 25,
      signal: controller.signal,
      isPidRunning: (pid) => pid === otherPid,
    })
    setTimeout(() => controller.abort(new Error('shutdown')), 30)
    await expect(waiting).rejects.toMatchObject({
      name: 'AccountRefreshLockError',
      code: 'ELOCKABORTED',
    })
    expect(work).not.toHaveBeenCalled()
  })
})
