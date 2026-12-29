// Unit tests for POSIX daemon control socket locking, stale-lock recovery, and ownership-checked release.

import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  callControl,
  ConnectionLost,
  NotRunning,
  serveControl,
  type ControlHandlers,
  type ControlServer,
  type DaemonStatus,
} from './control'
import {
  AlreadyRunning,
  claimControlSocket,
  controlLockPath,
  parseDarwinPsOutput,
  parseLinuxProcStat,
  type ClaimedControlSocket,
} from './control-socket'

const disk = vi.hoisted(() => ({ hardLinks: true, slowMs: 0 }))

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  return {
    ...real,
    link: async (from: string, to: string) => {
      if (!disk.hardLinks) throw Object.assign(new Error('EPERM: link'), { code: 'EPERM' })
      await real.link(from, to)
      if (disk.slowMs) await sleep(disk.slowMs)
    },
    rename: async (from: string, to: string) => {
      await real.rename(from, to)
      if (disk.slowMs) await sleep(disk.slowMs)
    },
  }
})

const cleanup: { claimed?: ClaimedControlSocket; server?: ControlServer; dir?: string }[] = []

afterEach(async () => {
  disk.hardLinks = true
  disk.slowMs = 0
  vi.restoreAllMocks()
  while (cleanup.length > 0) {
    const entry = cleanup.pop()!
    if (entry.claimed) await entry.claimed.release().catch(() => undefined)
    if (entry.server) await entry.server.close().catch(() => undefined)
    if (entry.dir) await rm(entry.dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-csock-'))
  cleanup.push({ dir })
  return dir
}

function statusHandlers(pid: number, dataPath: string): ControlHandlers {
  const stub = async (): Promise<never> => {
    throw new Error('unexpected call')
  }
  const idle = { state: 'idle' as const, pid: null, restarts: 0 }
  const status: DaemonStatus = {
    version: '0.0.0-test',
    pid,
    startedAt: Date.now(),
    stopping: false,
    dataPath,
    service: false,
    key: { storage: 'file', path: path.join(dataPath, 'identity.json'), private: true },
    hosts: { agent: idle, terminal: idle, remote: idle },
    connectedDevices: 0,
    direct: null,
  }
  return {
    status: async () => status,
    'busy.get': stub,
    'host.socket': stub,
    'devices.list': stub,
    'devices.remove': stub,
    'requests.get': stub,
    'requests.subscribe': stub,
    'requests.answer': stub,
    'pair.open': stub,
    'pair.answer': stub,
    'direct.get': stub,
    'direct.port': stub,
    'direct.listen': stub,
    'direct.add': stub,
    'direct.remove': stub,
    'direct.web': stub,
    'web-admin.get': stub,
    'web-admin.set': stub,
    'terminal.get': stub,
    'terminal.set': stub,
    'relay.get': stub,
    'relay.use': stub,
    'relay.add': stub,
    'relay.remove': stub,
    'relay.toggle': stub,
    'relay.order': stub,
    'relay.mode': stub,
    'relay.set': stub,
    'ssh.setup': stub,
    'report.build': stub,
    'verbose.set': stub,
    'perf.set': stub,
    'account.reload': stub,
    'hosts.list': stub,
    'hosts.discover': stub,
    'hosts.pair': stub,
    'hosts.pairDiscovered': stub,
    'hosts.addSsh': stub,
    'hosts.pairMatch': stub,
    'hosts.remove': stub,
    'mcp.external.get': stub,
    'mcp.external.set': stub,
    'mcp.external.rotateToken': stub,
    'agents.cli.get': stub,
    'agents.cli.set': stub,
    'sync.status': stub,
    'sync.init': stub,
    'sync.restore': stub,
    'sync.handoff': stub,
    'sync.now': stub,
    'sync.setEnabled': stub,
    'sync.setDomain': stub,
    'sync.setBackend': stub,
    'sync.setAutoTrustHandoff': stub,
    'sync.setRequireExecutableGate': stub,
    'sync.reset': stub,
    'proxy.get': stub,
    'proxy.set': stub,
  }
}

function serveReal(pid: number, dir: string): (bindPath: string) => Promise<ControlServer> {
  const handlers = statusHandlers(pid, dir)
  return (bindPath) => serveControl(bindPath, handlers, () => {})
}

async function createStaleUnixSocket(socketPath: string): Promise<void> {
  const stagedPath = `${socketPath}.stale-seed`
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(stagedPath, () => {
      server.off('error', reject)
      resolve()
    })
  })
  await link(stagedPath, socketPath)
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await rm(stagedPath, { force: true })
  expect((await lstat(socketPath)).isSocket()).toBe(true)
}

describe('claimControlSocket (POSIX)', () => {
  it('holds an exclusive 0600 lock until release completes and cleans up idempotently', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const lockPath = controlLockPath(socketPath)

    const claimed = await claimControlSocket(socketPath, serveReal(process.pid, dir))
    cleanup.push({ claimed })

    expect(claimed.lockPath).toBe(lockPath)
    const lockStat = await stat(lockPath)
    expect(lockStat.mode & 0o777).toBe(0o600)
    const sockStat = await lstat(socketPath)
    expect(sockStat.isSocket()).toBe(true)
    expect(sockStat.mode & 0o777).toBe(0o600)

    const lockRecord = JSON.parse(await readFile(lockPath, 'utf8')) as {
      pid: number
      owner: string
      createdAt: number
    }
    expect(lockRecord.pid).toBe(process.pid)
    expect(typeof lockRecord.owner).toBe('string')
    expect(lockRecord.owner.length).toBeGreaterThan(0)

    const status = await callControl(socketPath, 'status', undefined, 2000)
    expect(status.pid).toBe(process.pid)

    let lockExistedDuringPostCleanup = false
    let cleanupCalls = 0
    const afterClose = async (): Promise<void> => {
      cleanupCalls += 1
      lockExistedDuringPostCleanup = (await lstat(lockPath).catch(() => null)) !== null
    }

    await Promise.all([claimed.release(afterClose), claimed.release(afterClose)])

    expect(cleanupCalls).toBe(1)
    expect(lockExistedDuringPostCleanup).toBe(true)
    expect(await lstat(socketPath).catch(() => null)).toBeNull()
    expect(await lstat(lockPath).catch(() => null)).toBeNull()
  })

  it('takes no merge of a pull request from the command line', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    cleanup.push({ claimed: await claimControlSocket(socketPath, serveReal(process.pid, dir)) })
    await expect(
      callControl(socketPath, 'git.mergePullRequest' as 'status', undefined, 2000),
    ).rejects.toMatchObject({ code: 'unknown_method' })
  })

  it('rejects a second claim while a daemon owns the socket and leaves the live daemon untouched', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')

    const first = await claimControlSocket(socketPath, serveReal(process.pid, dir))
    cleanup.push({ claimed: first })

    await expect(
      claimControlSocket(socketPath, serveReal(process.pid + 1, dir), {
        pid: process.pid + 1,
        contentionWaitMs: 150,
        retryIntervalMs: 10,
      }),
    ).rejects.toMatchObject({ name: 'AlreadyRunning', pid: process.pid })

    const status = await callControl(socketPath, 'status', undefined, 2000)
    expect(status.pid).toBe(process.pid)
  })

  it('serializes concurrent starts over a stale socket so exactly one daemon wins', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')

    // Leave behind a real stale Unix socket as if a previous daemon died without cleanup.
    await createStaleUnixSocket(socketPath)

    let servedCount = 0
    const attempts = Array.from({ length: 5 }, (_, index) =>
      claimControlSocket(
        socketPath,
        async (bindPath) => {
          servedCount += 1
          return serveReal(process.pid, dir)(bindPath)
        },
        {
          owner: `concurrent-${index}`,
          contentionWaitMs: 500,
          retryIntervalMs: 10,
          beforeBind: async () => {
            await new Promise((resolve) => setTimeout(resolve, 40))
          },
        },
      ),
    )

    const results = await Promise.allSettled(attempts)
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<ClaimedControlSocket> =>
        result.status === 'fulfilled',
    )
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )

    for (const win of fulfilled) cleanup.push({ claimed: win.value })

    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(4)
    expect(servedCount).toBe(1)
    for (const failure of rejected) {
      expect(failure.reason).toBeInstanceOf(AlreadyRunning)
    }

    const status = await callControl(socketPath, 'status', undefined, 2000)
    expect(status.pid).toBe(process.pid)
  })

  it('does not unlink a newer live socket in release() when socketPath was replaced', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')

    const first = await claimControlSocket(socketPath, serveReal(10001, dir))
    cleanup.push({ claimed: first })

    // Simulate another process replacing control.sock before first.release() runs.
    await rm(socketPath, { force: true })
    const replacement = await serveReal(20002, dir)(socketPath)
    cleanup.push({ server: replacement })
    const replacementStat = await lstat(socketPath)

    await first.release()

    const afterStat = await lstat(socketPath)
    expect(afterStat.dev).toBe(replacementStat.dev)
    expect(afterStat.ino).toBe(replacementStat.ino)

    const status = await callControl(socketPath, 'status', undefined, 2000)
    expect(status.pid).toBe(20002)
  })

  it('does not unlink another instance lock or socket in release() when lock ownership moved', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const lockPath = controlLockPath(socketPath)

    const first = await claimControlSocket(socketPath, serveReal(10001, dir))
    cleanup.push({ claimed: first })

    // Simulate lock + socket both replaced by a newer instance.
    await rm(lockPath, { force: true })
    await rm(socketPath, { force: true })
    const second = await claimControlSocket(socketPath, serveReal(20002, dir), {
      owner: 'second-owner',
    })
    cleanup.push({ claimed: second })
    const secondLockStat = await lstat(lockPath)
    const secondSockStat = await lstat(socketPath)

    await first.release()

    const lockAfter = await lstat(lockPath)
    const sockAfter = await lstat(socketPath)
    expect(lockAfter.ino).toBe(secondLockStat.ino)
    expect(sockAfter.ino).toBe(secondSockStat.ino)

    const status = await callControl(socketPath, 'status', undefined, 2000)
    expect(status.pid).toBe(20002)
  })

  it('lets a starting daemon claim cleanly after an overlapping release() finishes', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')

    const first = await claimControlSocket(
      socketPath,
      async (bindPath) => {
        const inner = await serveReal(10001, dir)(bindPath)
        return {
          close: async () => {
            await inner.close()
            // Hold the lock briefly after closing the socket to simulate shutdown tail work.
            await new Promise((resolve) => setTimeout(resolve, 60))
          },
        }
      },
      { owner: 'exiting-daemon' },
    )
    cleanup.push({ claimed: first })

    const releasePromise = first.release()
    await new Promise((resolve) => setTimeout(resolve, 15))

    const second = await claimControlSocket(socketPath, serveReal(20002, dir), {
      owner: 'starting-daemon',
      contentionWaitMs: 1000,
      retryIntervalMs: 10,
    })
    cleanup.push({ claimed: second })

    await releasePromise

    const status = await callControl(socketPath, 'status', undefined, 2000)
    expect(status.pid).toBe(20002)
  })

  it('waits for a daemon that drops the status request because it is closing', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const first = await claimControlSocket(socketPath, serveReal(10001, dir), {
      owner: 'exiting-daemon',
    })
    cleanup.push({ claimed: first })

    let probes = 0
    const second = await claimControlSocket(socketPath, serveReal(20002, dir), {
      owner: 'starting-daemon',
      retryIntervalMs: 10,
      probeStatus: async (target, timeoutMs) => {
        if (++probes === 1) {
          void first.release()
          throw new ConnectionLost()
        }
        return (await callControl(target, 'status', undefined, timeoutMs)).pid
      },
    })
    cleanup.push({ claimed: second })
    expect((await callControl(socketPath, 'status', undefined, 2000)).pid).toBe(20002)
  })

  it('still refuses a live holder whose socket keeps dropping requests', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const first = await claimControlSocket(socketPath, serveReal(10001, dir))
    cleanup.push({ claimed: first })

    await expect(
      claimControlSocket(socketPath, serveReal(20002, dir), {
        contentionWaitMs: 50,
        retryIntervalMs: 10,
        probeStatus: () => Promise.reject(new ConnectionLost()),
      }),
    ).rejects.toBeInstanceOf(AlreadyRunning)
    expect((await callControl(socketPath, 'status', undefined, 2000)).pid).toBe(10001)
  })

  it('reclaims a stale lock left by a dead PID without blocking startup', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const lockPath = controlLockPath(socketPath)

    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: 999999, owner: 'crashed-daemon', createdAt: Date.now() - 60_000 })}\n`,
      { mode: 0o600 },
    )
    await createStaleUnixSocket(socketPath)

    const claimed = await claimControlSocket(socketPath, serveReal(process.pid, dir), {
      isPidAlive: (pid) => pid !== 999999,
    })
    cleanup.push({ claimed })

    const status = await callControl(socketPath, 'status', undefined, 2000)
    expect(status.pid).toBe(process.pid)

    const entries = await readdir(dir)
    expect(entries.filter((name) => name.includes('.reclaim.') || name.endsWith('.tmp'))).toEqual(
      [],
    )
  })

  it('reclaims a same-PID leftover lock from a prior crashed incarnation (e.g. container PID 1)', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const lockPath = controlLockPath(socketPath)

    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, owner: 'previous-container-run', createdAt: Date.now() - 5000 })}\n`,
      { mode: 0o600 },
    )

    const claimed = await claimControlSocket(socketPath, serveReal(process.pid, dir))
    cleanup.push({ claimed })

    const lockRecord = JSON.parse(await readFile(lockPath, 'utf8')) as { owner: string }
    expect(lockRecord.owner).not.toBe('previous-container-run')
  })

  it('reclaims a stale lock when bootId changed after a reboot even if the PID was recycled', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const lockPath = controlLockPath(socketPath)

    await writeFile(
      lockPath,
      `${JSON.stringify({
        pid: 4242,
        owner: 'pre-reboot',
        createdAt: Date.now() - 10_000,
        bootId: 'boot-old',
      })}\n`,
      { mode: 0o600 },
    )

    const claimed = await claimControlSocket(socketPath, serveReal(process.pid, dir), {
      isPidAlive: () => true,
      readBootId: async () => 'boot-new',
      readProcessIdentity: async () => null,
    })
    cleanup.push({ claimed })

    const lockRecord = JSON.parse(await readFile(lockPath, 'utf8')) as {
      owner: string
      bootId?: string
    }
    expect(lockRecord.owner).not.toBe('pre-reboot')
    expect(lockRecord.bootId).toBe('boot-new')
  })

  it('reclaims a stale lock when procStart changed (PID recycled) or holder is a zombie', async () => {
    for (const identity of [
      { zombie: false, start: '2000' },
      { zombie: true, start: '1000' },
    ]) {
      const dir = await makeTempDir()
      const socketPath = path.join(dir, 'control.sock')
      const lockPath = controlLockPath(socketPath)

      await writeFile(
        lockPath,
        `${JSON.stringify({
          pid: 5555,
          owner: 'recycled-holder',
          createdAt: Date.now() - 10_000,
          bootId: 'same-boot',
          procStart: '1000',
        })}\n`,
        { mode: 0o600 },
      )

      const claimed = await claimControlSocket(socketPath, serveReal(process.pid, dir), {
        isPidAlive: () => true,
        readBootId: async () => 'same-boot',
        readProcessIdentity: async (pid) =>
          pid === 5555 ? identity : { zombie: false, start: '3000' },
      })
      cleanup.push({ claimed })

      const lockRecord = JSON.parse(await readFile(lockPath, 'utf8')) as { owner: string }
      expect(lockRecord.owner).not.toBe('recycled-holder')
    }
  })

  it('reclaims a corrupt lock file once past grace period, but never when a live daemon answers', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const lockPath = controlLockPath(socketPath)

    // Case 1: old corrupt lock file with nothing listening -> reclaimed immediately.
    await writeFile(lockPath, '{truncated', { mode: 0o600 })
    const oldTime = new Date(Date.now() - 10_000)
    await utimes(lockPath, oldTime, oldTime)

    const claimed = await claimControlSocket(socketPath, serveReal(process.pid, dir))
    cleanup.push({ claimed })
    await claimed.release()

    // Case 2: fresh corrupt lock file with nothing listening -> reclaimed after corruptLockGraceMs.
    await writeFile(lockPath, '', { mode: 0o600 })
    const claimedFresh = await claimControlSocket(socketPath, serveReal(process.pid, dir), {
      corruptLockGraceMs: 40,
      contentionWaitMs: 300,
      retryIntervalMs: 10,
    })
    cleanup.push({ claimed: claimedFresh })

    // Case 3: corrupt lock file while a live daemon actually serves control.sock -> AlreadyRunning.
    await writeFile(lockPath, 'corrupt', { mode: 0o600 })
    await utimes(lockPath, oldTime, oldTime)

    await expect(
      claimControlSocket(socketPath, serveReal(process.pid + 1, dir), {
        pid: process.pid + 1,
        corruptLockGraceMs: 10,
      }),
    ).rejects.toMatchObject({ name: 'AlreadyRunning', pid: process.pid })
  })

  it.each(['', 'garbage!!!', '{"pid":4242,"owner":"cut', '{"pid":4242}'])(
    'lets one of two starts take over a fresh lock that reads %j',
    async (content) => {
      const dir = await makeTempDir()
      const socketPath = path.join(dir, 'control.sock')
      await writeFile(controlLockPath(socketPath), content, { mode: 0o600 })
      const written = Date.now()

      const results = await Promise.allSettled(
        ['one', 'two'].map((owner) =>
          claimControlSocket(socketPath, serveReal(process.pid, dir), {
            owner,
            corruptLockGraceMs: 80,
            contentionWaitMs: 400,
            retryIntervalMs: 10,
          }),
        ),
      )
      expect(Date.now() - written).toBeGreaterThanOrEqual(75)
      for (const result of results) {
        if (result.status === 'fulfilled') cleanup.push({ claimed: result.value })
      }
      const refused = results.filter((result) => result.status === 'rejected')
      expect(refused).toHaveLength(1)
      expect(refused[0]!.reason).toMatchObject({ name: 'AlreadyRunning', pid: process.pid })
      expect((await callControl(socketPath, 'status', undefined, 2000)).pid).toBe(process.pid)
    },
  )

  it('keeps the process alive while it waits for a lock', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    await writeFile(controlLockPath(socketPath), 'garbage!!!', { mode: 0o600 })
    const retryIntervalMs = 13
    const real = globalThis.setTimeout
    const holds: boolean[] = []
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      const timer = real(run, ms)
      if (ms === retryIntervalMs) queueMicrotask(() => holds.push(timer.hasRef()))
      return timer
    }) as typeof setTimeout)

    const claimed = await claimControlSocket(socketPath, serveReal(process.pid, dir), {
      corruptLockGraceMs: 60,
      retryIntervalMs,
    })
    cleanup.push({ claimed })
    expect(holds.length).toBeGreaterThan(0)
    expect(holds).not.toContain(false)
  })

  it('writes a complete lock and lets one start win where hard links do not work', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const lockPath = controlLockPath(socketPath)
    disk.hardLinks = false

    const results = await Promise.allSettled(
      ['one', 'two', 'three'].map((owner) =>
        claimControlSocket(socketPath, serveReal(process.pid, dir), {
          owner,
          contentionWaitMs: 300,
          retryIntervalMs: 10,
        }),
      ),
    )
    const won = results.filter((result) => result.status === 'fulfilled')
    expect(won).toHaveLength(1)
    cleanup.push({ claimed: won[0]!.value })
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toMatchObject({ pid: process.pid })
    expect((await stat(lockPath)).mode & 0o777).toBe(0o600)
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([])

    await won[0]!.value.release()
    expect(await lstat(lockPath).catch(() => null)).toBeNull()
  })

  it.each([true, false])(
    'keeps a lock that another start sees before its own knows of it (hard links: %s)',
    async (hardLinks) => {
      const dir = await makeTempDir()
      const socketPath = path.join(dir, 'control.sock')
      disk.hardLinks = hardLinks
      disk.slowMs = 60

      const results = await Promise.allSettled(
        ['one', 'two'].map((owner) =>
          claimControlSocket(socketPath, serveReal(process.pid, dir), {
            owner,
            contentionWaitMs: 1000,
            retryIntervalMs: 5,
          }),
        ),
      )
      const won = results.filter((result) => result.status === 'fulfilled')
      for (const result of won) cleanup.push({ claimed: result.value })
      expect(won).toHaveLength(1)
      const { owner } = JSON.parse(await readFile(controlLockPath(socketPath), 'utf8'))
      expect(owner).toBe(results[0]!.status === 'fulfilled' ? 'one' : 'two')
    },
  )

  it('starts over a leftover socket that still drops a connection or two', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    await createStaleUnixSocket(socketPath)
    let probes = 0
    const claimed = await claimControlSocket(socketPath, serveReal(process.pid, dir), {
      retryIntervalMs: 10,
      probeStatus: async () => {
        probes += 1
        if (probes === 1) throw new ConnectionLost()
        if (probes === 2) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' })
        throw new NotRunning()
      },
    })
    cleanup.push({ claimed })
    expect(probes).toBe(3)
    expect((await callControl(socketPath, 'status', undefined, 2000)).pid).toBe(process.pid)
  })

  it('recovers when a previous reclaimer crashed holding the reclaim file and serializes concurrent reclaimers', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const lockPath = controlLockPath(socketPath)

    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: 999998, owner: 'dead-owner', createdAt: Date.now() - 30_000 })}\n`,
      { mode: 0o600 },
    )
    const staleStat = await lstat(lockPath)
    const staleReclaimPath = `${lockPath}.reclaim.${staleStat.dev}-${staleStat.ino}`
    await writeFile(
      staleReclaimPath,
      `${JSON.stringify({ pid: 999997, owner: 'dead-reclaimer', createdAt: Date.now() - 30_000 })}\n`,
      { mode: 0o600 },
    )

    const attempts = Array.from({ length: 5 }, (_, index) =>
      claimControlSocket(socketPath, serveReal(process.pid, dir), {
        owner: `reclaimer-${index}`,
        isPidAlive: (pid) => pid !== 999998 && pid !== 999997,
        contentionWaitMs: 500,
        retryIntervalMs: 10,
      }),
    )

    const results = await Promise.allSettled(attempts)
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<ClaimedControlSocket> =>
        result.status === 'fulfilled',
    )
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    for (const win of fulfilled) cleanup.push({ claimed: win.value })

    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(4)
    for (const failure of rejected) {
      expect(failure.reason).toBeInstanceOf(AlreadyRunning)
    }

    const status = await callControl(socketPath, 'status', undefined, 2000)
    expect(status.pid).toBe(process.pid)

    const entries = await readdir(dir)
    expect(entries.filter((name) => name.includes('.reclaim.') || name.endsWith('.tmp'))).toEqual(
      [],
    )
  })

  it('releases the lock when an older non-locking daemon already serves control.sock or serve() throws', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const lockPath = controlLockPath(socketPath)

    // Simulate an older daemon listening on control.sock with no lock file.
    const legacy = await serveReal(7777, dir)(socketPath)
    cleanup.push({ server: legacy })

    await expect(claimControlSocket(socketPath, serveReal(process.pid, dir))).rejects.toMatchObject(
      { name: 'AlreadyRunning', pid: 7777 },
    )
    expect(await lstat(lockPath).catch(() => null)).toBeNull()

    await legacy.close()

    // When serve() throws, the lock must also be released cleanly.
    await expect(
      claimControlSocket(socketPath, async () => {
        throw new Error('bind failed')
      }),
    ).rejects.toThrow('bind failed')
    expect(await lstat(lockPath).catch(() => null)).toBeNull()
  })

  it('refuses a symlink at control.sock.lock without following it', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const lockPath = controlLockPath(socketPath)
    const targetPath = path.join(dir, 'victim.txt')

    await writeFile(targetPath, 'keep-me', 'utf8')
    await symlink(targetPath, lockPath)

    await expect(claimControlSocket(socketPath, serveReal(process.pid, dir))).rejects.toThrow(
      /non-regular control lock/,
    )

    expect(await readFile(targetPath, 'utf8')).toBe('keep-me')
  })

  it('replaces a stray regular file at socketPath and treats ENOTSOCK as not running', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')

    await writeFile(socketPath, 'stray-regular-file', 'utf8')
    await expect(callControl(socketPath, 'status', undefined, 500)).rejects.toBeInstanceOf(
      NotRunning,
    )

    const claimed = await claimControlSocket(socketPath, serveReal(process.pid, dir))
    cleanup.push({ claimed })

    expect((await lstat(socketPath)).isSocket()).toBe(true)
    const status = await callControl(socketPath, 'status', undefined, 2000)
    expect(status.pid).toBe(process.pid)
    await claimed.release()

    // Also exercise raw ENOTSOCK directly so Linux CI verifies the macOS probe path.
    await writeFile(socketPath, 'stray-regular-file-2', 'utf8')
    const claimedAfterEnotsock = await claimControlSocket(socketPath, serveReal(process.pid, dir), {
      probeStatus: async () => {
        throw Object.assign(new Error('connect ENOTSOCK'), { code: 'ENOTSOCK' })
      },
    })
    cleanup.push({ claimed: claimedAfterEnotsock })
    expect((await lstat(socketPath)).isSocket()).toBe(true)
    expect((await callControl(socketPath, 'status', undefined, 2000)).pid).toBe(process.pid)
  })

  it('refuses symlinks, directories, and live non-daemon listeners at socketPath', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')
    const lockPath = controlLockPath(socketPath)
    const targetPath = path.join(dir, 'victim.txt')

    // Case 1: symlink at socketPath is refused without following or deleting its target.
    await writeFile(targetPath, 'keep-target', 'utf8')
    await symlink(targetPath, socketPath)

    await expect(claimControlSocket(socketPath, serveReal(process.pid, dir))).rejects.toThrow(
      /symlinked control socket/,
    )
    expect((await lstat(socketPath)).isSymbolicLink()).toBe(true)
    expect(await readFile(targetPath, 'utf8')).toBe('keep-target')
    expect(await lstat(lockPath).catch(() => null)).toBeNull()
    await rm(socketPath, { force: true })

    // Case 2: directory at socketPath is refused cleanly without removing it.
    await mkdir(socketPath)
    await expect(claimControlSocket(socketPath, serveReal(process.pid, dir))).rejects.toThrow(
      /non-socket control path/,
    )
    expect((await lstat(socketPath)).isDirectory()).toBe(true)
    expect(await lstat(lockPath).catch(() => null)).toBeNull()
    await rm(socketPath, { recursive: true, force: true })

    // Case 3: live non-daemon Unix socket listener is treated as AlreadyRunning and left intact.
    const foreignServer = createServer((socket) => socket.destroy())
    await new Promise<void>((resolve, reject) => {
      foreignServer.once('error', reject)
      foreignServer.listen(socketPath, () => {
        foreignServer.off('error', reject)
        resolve()
      })
    })
    cleanup.push({
      server: {
        close: () => new Promise<void>((resolve) => foreignServer.close(() => resolve())),
      },
    })
    const foreignStat = await lstat(socketPath)

    await expect(claimControlSocket(socketPath, serveReal(process.pid, dir))).rejects.toMatchObject(
      { name: 'AlreadyRunning', pid: null },
    )
    const afterStat = await lstat(socketPath)
    expect(afterStat.dev).toBe(foreignStat.dev)
    expect(afterStat.ino).toBe(foreignStat.ino)
    expect(await lstat(lockPath).catch(() => null)).toBeNull()
  })

  it('supports direct-bind fallback and Windows named pipe passthrough without lock files', async () => {
    const dir = await makeTempDir()
    const socketPath = path.join(dir, 'control.sock')

    const direct = await claimControlSocket(socketPath, serveReal(process.pid, dir), {
      directBind: true,
    })
    cleanup.push({ claimed: direct })
    expect(direct.lockPath).toBe(controlLockPath(socketPath))
    expect((await callControl(socketPath, 'status', undefined, 2000)).pid).toBe(process.pid)
    await direct.release()
    expect(await lstat(controlLockPath(socketPath)).catch(() => null)).toBeNull()

    let closed = false
    const pipePath = '\\\\.\\pipe\\kettu-daemon-test'
    const winClaim = await claimControlSocket(
      pipePath,
      async (bindPath) => {
        expect(bindPath).toBe(pipePath)
        return {
          close: async () => {
            closed = true
          },
        }
      },
      {
        platform: 'win32',
        probeStatus: async () => {
          throw new NotRunning()
        },
      },
    )
    expect(winClaim.lockPath).toBeNull()
    await winClaim.release()
    expect(closed).toBe(true)
  })
})

describe('process identity parsers', () => {
  it('parses Linux /proc/<pid>/stat including comm names with spaces and parentheses', () => {
    const sample =
      '12345 (kettu (daemon) worker) S 1 12345 12345 0 -1 4194304 100 0 0 0 5 2 0 0 20 0 4 0 987654321 123456 500'
    expect(parseLinuxProcStat(sample)).toEqual({ zombie: false, start: '987654321' })

    const zombieSample =
      '12345 (kettu) Z 1 12345 12345 0 -1 4194304 100 0 0 0 5 2 0 0 20 0 4 0 987654321 123456 500'
    expect(parseLinuxProcStat(zombieSample)).toEqual({ zombie: true, start: '987654321' })

    expect(parseLinuxProcStat('not valid stat')).toBeNull()
  })

  it('parses macOS ps state and lstart output', () => {
    expect(parseDarwinPsOutput('Rs+  Fri Dec 18 00:41:14 2026\n')).toEqual({
      zombie: false,
      start: 'Fri Dec 18 00:41:14 2026',
    })
    expect(parseDarwinPsOutput('Z    Fri Dec 18 00:41:14 2026\n')).toEqual({
      zombie: true,
      start: 'Fri Dec 18 00:41:14 2026',
    })
    expect(parseDarwinPsOutput('')).toBeNull()
  })
})
