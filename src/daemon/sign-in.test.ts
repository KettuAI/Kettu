import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountApi, type AccountFetch } from '../main/account/service'
import { accountFile, readAccount, writeAccount } from '../main/account/store'
import type { IdentityCipher } from '../main/remote-identity'
import { submitCliBundle } from './problem-report'
import { DaemonSignIn } from './sign-in'

const plainCipher: IdentityCipher = {
  available: async () => false,
  encrypt: async (text) => Buffer.from(text),
  decrypt: async (encrypted) => ({ result: encrypted.toString(), shouldReEncrypt: false }),
  plainText: () => true,
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const sampleUpload = {
  bundle: new Uint8Array([1, 2, 3, 4]),
  description: 'test report',
  version: '1.0.0',
  platform: 'macOS',
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('DaemonSignIn token refresh safety', () => {
  let dir: string
  let file: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-daemon-signin-'))
    file = accountFile(dir)
    await writeAccount(file, {
      profile: { id: 'acct-1', email: 'me@example.com', name: null, avatarUrl: null },
      subscription: 'active',
      token: 'refresh-1',
      encrypted: false,
      plainText: true,
    })
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(dir, { recursive: true, force: true })
  })

  it('deduplicates concurrent refreshes and persists the rotated token before returning', async () => {
    const refreshGate = deferred<Response>()
    let refreshCalls = 0
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        refreshCalls++
        return refreshGate.promise
      }
      if (path === '/api/v1/reports') {
        return json({ id: 'KR-7F3K2Q' })
      }
      return new Response(null, { status: 200 })
    })

    const signIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', fetchMock),
      file,
      plainCipher,
      () => {},
    )

    const p1 = signIn.submitReport(sampleUpload)
    const p2 = signIn.submitReport(sampleUpload)

    await vi.waitFor(() => {
      expect(refreshCalls).toBe(1)
    })
    refreshGate.resolve(
      json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }),
    )

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual({ ok: true, id: 'KR-7F3K2Q' })
    expect(r2).toEqual({ ok: true, id: 'KR-7F3K2Q' })
    expect(refreshCalls).toBe(1)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')
  })

  it('retries transient timeouts within the grace window and preserves saved credentials on exhaustion', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    let attempts = 0
    const firstTimeoutAttempt = deferred<void>()
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        attempts++
        if (attempts === 1) {
          firstTimeoutAttempt.resolve()
          throw Object.assign(new Error('The operation was aborted due to timeout'), {
            name: 'TimeoutError',
          })
        }
        return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
      }
      return json({ id: 'KR-7F3K2Q' })
    })

    const signIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', fetchMock, () => Date.now()),
      file,
      plainCipher,
      () => {},
      () => Date.now(),
    )

    const pending = signIn.submitReport(sampleUpload)
    await firstTimeoutAttempt.promise
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(pending).resolves.toEqual({ ok: true, id: 'KR-7F3K2Q' })
    expect(attempts).toBe(2)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')

    // Now test permanent 503 exhaustion: must NOT clear stored credentials.
    const failGates = [deferred<void>(), deferred<void>(), deferred<void>(), deferred<void>()]
    const failingFetch = vi.fn<AccountFetch>(async () => {
      failGates[failingFetch.mock.calls.length - 1]?.resolve()
      return new Response('Unavailable', { status: 503 })
    })
    const failingSignIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', failingFetch, () => Date.now()),
      file,
      plainCipher,
      () => {},
      () => Date.now(),
    )

    const failed = failingSignIn.submitReport(sampleUpload)
    await failGates[0]!.promise
    await vi.advanceTimersByTimeAsync(2_000)
    await failGates[1]!.promise
    await vi.advanceTimersByTimeAsync(5_000)
    await failGates[2]!.promise
    await vi.advanceTimersByTimeAsync(10_000)
    await failGates[3]!.promise
    await expect(failed).resolves.toEqual({ ok: false, reason: 'failed' })
    expect(failingFetch).toHaveBeenCalledTimes(4)
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')
  })

  it('clears saved credentials on explicit invalid_grant', async () => {
    const fetchMock = vi.fn<AccountFetch>(async () =>
      json({ error: 'invalid_grant', error_description: 'revoked', reason: 'expired' }, 400),
    )

    const signIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', fetchMock),
      file,
      plainCipher,
      () => {},
    )

    expect(await signIn.submitReport(sampleUpload)).toEqual({ ok: false, reason: 'signed_out' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await readAccount(file, () => {})).toBeNull()
  })

  it('retains rotated refresh token in memory on write failure and flushes without reusing consumed tokens (#8095)', async () => {
    let now = 1_700_000_000_000
    let failWrites = true
    const sentTokens: string[] = []
    const usedTokens = new Set<string>()
    let seq = 1

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        const token = new URLSearchParams(String(init.body)).get('refresh_token') ?? ''
        sentTokens.push(token)
        if (usedTokens.has(token)) {
          return json({ error: 'invalid_grant', reason: 'refresh_token_reused' }, 400)
        }
        usedTokens.add(token)
        seq++
        return json({
          access_token: `access-${seq}`,
          refresh_token: `refresh-${seq}`,
          expires_in: 300,
        })
      }
      if (path === '/api/v1/reports') {
        return json({ id: `KR-7F3K2${seq}` })
      }
      return new Response(null, { status: 200 })
    })

    const signIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', fetchMock, () => now),
      file,
      plainCipher,
      () => {},
      () => now,
      {
        persistRetryDelaysMs: [0],
        writeAccount: async (path, stored) => {
          if (failWrites) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
          await writeAccount(path, stored)
        },
      },
    )

    // First report succeeds even when writing refresh-2 to disk fails; disk still holds refresh-1.
    expect(await signIn.submitReport(sampleUpload)).toEqual({ ok: true, id: 'KR-7F3K22' })
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')

    // After access-2 expires (past 120s reuse grace window), the next refresh uses refresh-2.
    now += 400_000
    expect(await signIn.submitReport(sampleUpload)).toEqual({ ok: true, id: 'KR-7F3K23' })
    expect(sentTokens).toEqual(['refresh-1', 'refresh-2'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-1')

    // Once disk writes recover, a cached-token report flushes refresh-3 to disk without re-refreshing.
    failWrites = false
    expect(await signIn.submitReport(sampleUpload)).toEqual({ ok: true, id: 'KR-7F3K23' })
    expect(sentTokens).toEqual(['refresh-1', 'refresh-2'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')

    // If another process writes refresh-9 while a rotated token is pending, flush must not clobber it.
    failWrites = true
    now += 400_000
    expect(await signIn.submitReport(sampleUpload)).toEqual({ ok: true, id: 'KR-7F3K24' })
    await writeAccount(file, {
      profile: { id: 'acct-1', email: 'me@example.com', name: null, avatarUrl: null },
      subscription: 'active',
      token: 'refresh-9',
      encrypted: false,
      plainText: true,
    })
    failWrites = false
    expect(await signIn.submitReport(sampleUpload)).toEqual({ ok: true, id: 'KR-7F3K24' })
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-9')
    now += 400_000
    expect(await signIn.submitReport(sampleUpload)).toEqual({ ok: true, id: 'KR-7F3K25' })
    expect(sentTokens).toEqual(['refresh-1', 'refresh-2', 'refresh-3', 'refresh-9'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-5')
  })

  it('flushes a transiently unwritable rotated token before notifying daemon and exiting one-shot CLI (#8129)', async () => {
    let now = 1_700_000_000_000
    let failWrites = true
    let flushWriteAttempts = 0
    let submitReturned = false
    const sentTokens: string[] = []
    const usedTokens = new Set<string>()
    let seq = 1

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        const token = new URLSearchParams(String(init.body)).get('refresh_token') ?? ''
        sentTokens.push(token)
        if (usedTokens.has(token)) {
          return json({ error: 'invalid_grant', reason: 'refresh_token_reused' }, 400)
        }
        usedTokens.add(token)
        seq++
        return json({
          access_token: `access-${seq}`,
          refresh_token: `refresh-${seq}`,
          expires_in: 300,
        })
      }
      if (path === '/api/v1/reports') {
        submitReturned = true
        return json({ id: `KR-7F3K2${seq}` })
      }
      return new Response(null, { status: 200 })
    })

    const bundleFile = join(dir, 'report.zip')
    await writeFile(bundleFile, Buffer.from([1, 2, 3, 4]))

    const signIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', fetchMock, () => now),
      file,
      plainCipher,
      () => {},
      () => now,
      {
        persistRetryDelaysMs: [0],
        flushRetryDelaysMs: [0, 0],
        writeAccount: async (path, stored) => {
          // Keep EBUSY active throughout submitReport() and the first flush() attempt, then recover.
          if (submitReturned) {
            flushWriteAttempts++
            if (flushWriteAttempts >= 2) failWrites = false
          }
          if (failWrites) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
          await writeAccount(path, stored)
        },
      },
    )

    const warnings: string[] = []
    let tokenWhenDaemonReloaded: string | null = null
    const notifyDaemon = vi.fn(async () => {
      tokenWhenDaemonReloaded = (await readAccount(file, () => {}))?.token ?? null
    })

    const submitted = await submitCliBundle({
      file: bundleFile,
      description: 'one-shot report',
      version: '1.0.0',
      signIn,
      notifyDaemon,
      warn: (message) => warnings.push(message),
    })

    expect(submitted).toMatchObject({ ok: true, id: 'KR-7F3K22' })
    expect(warnings).toEqual([])
    expect(flushWriteAttempts).toBe(2)
    expect(notifyDaemon).toHaveBeenCalledTimes(1)
    expect(tokenWhenDaemonReloaded).toBe('refresh-2')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')

    // Simulate a second one-shot CLI process starting past the 120s reuse grace window.
    now += 400_000
    const nextProcessSignIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', fetchMock, () => now),
      file,
      plainCipher,
      () => {},
      () => now,
    )
    expect(await nextProcessSignIn.submitReport(sampleUpload)).toEqual({
      ok: true,
      id: 'KR-7F3K23',
    })
    expect(sentTokens).toEqual(['refresh-1', 'refresh-2'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')
  })

  it('still flushes a rotated token in finally when report submission fails or throws after refresh (#8129)', async () => {
    let now = 1_700_000_000_000
    let failWrites = true
    let reportFailed = false
    const sentTokens: string[] = []
    const usedTokens = new Set<string>()
    let seq = 1

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        const token = new URLSearchParams(String(init.body)).get('refresh_token') ?? ''
        sentTokens.push(token)
        if (usedTokens.has(token)) {
          return json({ error: 'invalid_grant', reason: 'refresh_token_reused' }, 400)
        }
        usedTokens.add(token)
        seq++
        return json({
          access_token: `access-${seq}`,
          refresh_token: `refresh-${seq}`,
          expires_in: 300,
        })
      }
      if (path === '/api/v1/reports') {
        reportFailed = true
        throw new TypeError('fetch failed')
      }
      return new Response(null, { status: 200 })
    })

    const bundleFile = join(dir, 'report.zip')
    await writeFile(bundleFile, Buffer.from([1, 2, 3, 4]))

    const signIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', fetchMock, () => now),
      file,
      plainCipher,
      () => {},
      () => now,
      {
        persistRetryDelaysMs: [0],
        flushRetryDelaysMs: [0],
        writeAccount: async (path, stored) => {
          if (reportFailed) failWrites = false
          if (failWrites) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
          await writeAccount(path, stored)
        },
      },
    )

    const warnings: string[] = []
    let tokenWhenDaemonReloaded: string | null = null
    const notifyDaemon = vi.fn(async () => {
      tokenWhenDaemonReloaded = (await readAccount(file, () => {}))?.token ?? null
    })

    // 1. Network error returned as `{ ok: false, reason: 'network' }` after token rotation.
    const failedResult = await submitCliBundle({
      file: bundleFile,
      description: 'report with network failure',
      version: '1.0.0',
      signIn,
      notifyDaemon,
      warn: (message) => warnings.push(message),
    })

    expect(failedResult).toEqual({ ok: false, reason: 'network' })
    expect(warnings).toEqual([])
    expect(notifyDaemon).toHaveBeenCalledTimes(1)
    expect(tokenWhenDaemonReloaded).toBe('refresh-2')
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')

    // 2. Unexpected throw after token rotation must still run flush() and rethrow the error.
    now += 400_000
    failWrites = true
    reportFailed = false
    const throwingInner = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', fetchMock, () => now),
      file,
      plainCipher,
      () => {},
      () => now,
      {
        persistRetryDelaysMs: [0],
        flushRetryDelaysMs: [0],
        writeAccount: async (path, stored) => {
          if (reportFailed) failWrites = false
          if (failWrites) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
          await writeAccount(path, stored)
        },
      },
    )
    const throwingNotify = vi.fn(async () => {
      tokenWhenDaemonReloaded = (await readAccount(file, () => {}))?.token ?? null
    })
    await expect(
      submitCliBundle({
        file: bundleFile,
        description: 'report throwing unexpectedly',
        version: '1.0.0',
        signIn: {
          submitReport: async (upload) => {
            await throwingInner.submitReport(upload)
            throw new Error('unexpected submit crash')
          },
          flush: (timeoutMs) => throwingInner.flush(timeoutMs),
        },
        notifyDaemon: throwingNotify,
        warn: (message) => warnings.push(message),
      }),
    ).rejects.toThrow('unexpected submit crash')

    expect(warnings).toEqual([])
    expect(throwingNotify).toHaveBeenCalledTimes(1)
    expect(tokenWhenDaemonReloaded).toBe('refresh-3')
    expect(sentTokens).toEqual(['refresh-1', 'refresh-2'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')
  })

  it('resolves flush() immediately with true when nothing is pending (#8129)', async () => {
    const writeSpy = vi.fn(writeAccount)
    const signIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', vi.fn<AccountFetch>()),
      file,
      plainCipher,
      () => {},
      Date.now,
      { writeAccount: writeSpy },
    )

    await expect(signIn.flush()).resolves.toBe(true)
    expect(writeSpy).not.toHaveBeenCalled()
  })

  it('respects cross-process newer tokens, external sign-outs, newer versions, and other accounts during flush() (#8129)', async () => {
    let seq = 1
    const makeFetch = (): AccountFetch =>
      vi.fn<AccountFetch>(async (url) => {
        const path = new URL(url).pathname
        if (path === '/api/oauth/token') {
          seq++
          return json({
            access_token: `access-${seq}`,
            refresh_token: `refresh-${seq}`,
            expires_in: 300,
          })
        }
        return json({ id: `KR-7F3K2${seq}` })
      })

    const createWithPending = async (seedToken: string) => {
      await writeAccount(file, {
        profile: { id: 'acct-1', email: 'me@example.com', name: null, avatarUrl: null },
        subscription: 'active',
        token: seedToken,
        encrypted: false,
        plainText: true,
      })
      let failWrites = true
      const writeSpy = vi.fn(async (path: string, stored: Parameters<typeof writeAccount>[1]) => {
        if (failWrites) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
        await writeAccount(path, stored)
      })
      const signIn = new DaemonSignIn(
        new AccountApi('https://www.kettu.sh', makeFetch()),
        file,
        plainCipher,
        () => {},
        Date.now,
        { persistRetryDelaysMs: [0], flushRetryDelaysMs: [0], writeAccount: writeSpy },
      )
      expect(await signIn.submitReport(sampleUpload)).toMatchObject({ ok: true })
      writeSpy.mockClear()
      failWrites = false
      return { signIn, writeSpy }
    }

    // 1. Newer token written externally by another process must not be overwritten.
    {
      const { signIn, writeSpy } = await createWithPending('refresh-1')
      await writeAccount(file, {
        profile: { id: 'acct-1', email: 'me@example.com', name: null, avatarUrl: null },
        subscription: 'active',
        token: 'refresh-external',
        encrypted: false,
        plainText: true,
      })
      await expect(signIn.flush()).resolves.toBe(true)
      expect(writeSpy).not.toHaveBeenCalled()
      expect((await readAccount(file, () => {}))?.token).toBe('refresh-external')
    }

    // 2. External sign-out (account.json removed) must not be resurrected by flush().
    {
      const { signIn, writeSpy } = await createWithPending('refresh-10')
      await rm(file, { force: true })
      await expect(signIn.flush()).resolves.toBe(true)
      expect(writeSpy).not.toHaveBeenCalled()
      expect(await readAccount(file, () => {})).toBeNull()
    }

    // 3. Newer schema version on disk must not be downgraded by flush().
    {
      const { signIn, writeSpy } = await createWithPending('refresh-20')
      const newerRaw = `${JSON.stringify({ version: 2, future: true })}\n`
      await writeFile(file, newerRaw, 'utf8')
      await expect(signIn.flush()).resolves.toBe(true)
      expect(writeSpy).not.toHaveBeenCalled()
      expect(await readFile(file, 'utf8')).toBe(newerRaw)
    }

    // 4. Different account signed in externally must not be clobbered by flush().
    {
      const { signIn, writeSpy } = await createWithPending('refresh-30')
      await writeAccount(file, {
        profile: { id: 'acct-2', email: 'other@example.com', name: null, avatarUrl: null },
        subscription: 'active',
        token: 'refresh-other',
        encrypted: false,
        plainText: true,
      })
      await expect(signIn.flush()).resolves.toBe(true)
      expect(writeSpy).not.toHaveBeenCalled()
      const disk = await readAccount(file, () => {})
      expect(disk?.profile.id).toBe('acct-2')
      expect(disk?.token).toBe('refresh-other')
    }
  })

  it('retries sealing an unencrypted pending token during flush() once cipher recovers (#8129)', async () => {
    let encryptAttempts = 0
    let failEncrypt = true
    const flakyCipher: IdentityCipher = {
      available: async () => true,
      encrypt: async (text) => {
        encryptAttempts++
        if (failEncrypt) throw new Error('Keychain locked')
        return Buffer.from(`enc:${text}`, 'utf8')
      },
      decrypt: async (encrypted) => ({
        result: encrypted.toString('utf8').replace(/^enc:/, ''),
        shouldReEncrypt: false,
      }),
      plainText: () => false,
    }
    await writeAccount(file, {
      profile: { id: 'acct-1', email: 'me@example.com', name: null, avatarUrl: null },
      subscription: 'active',
      token: Buffer.from('enc:refresh-1', 'utf8').toString('base64'),
      encrypted: true,
      plainText: false,
    })
    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') {
        return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 300 })
      }
      return json({ id: 'KR-7F3K2E' })
    })

    const signIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', fetchMock),
      file,
      flakyCipher,
      () => {},
      Date.now,
      { flushRetryDelaysMs: [0, 0] },
    )

    expect(await signIn.submitReport(sampleUpload)).toEqual({ ok: true, id: 'KR-7F3K2E' })
    expect(encryptAttempts).toBe(1)

    // Recover encryption on the second flush attempt without downgrading account.json to plaintext.
    const originalEncrypt = flakyCipher.encrypt
    flakyCipher.encrypt = async (text) => {
      if (encryptAttempts >= 2) failEncrypt = false
      return originalEncrypt(text)
    }
    await expect(signIn.flush()).resolves.toBe(true)
    const disk = await readAccount(file, () => {})
    expect(disk?.encrypted).toBe(true)
    expect(disk?.token).toBe(Buffer.from('enc:refresh-2', 'utf8').toString('base64'))
  })

  it('bounds flush() when disk remains persistently unwritable and warns without swallowing CLI report result (#8129)', async () => {
    const realSetTimeout = globalThis.setTimeout
    const realDateNow = Date.now
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(1_700_000_000_000)

    const waitForBackoffScheduled = async (): Promise<void> => {
      const lockPath = `${file}.refresh.lock`
      const deadline = realDateNow() + 10_000
      while (realDateNow() < deadline) {
        const locked = await access(lockPath).then(
          () => true,
          () => false,
        )
        if (!locked) break
        await new Promise<void>((resolve) => realSetTimeout(resolve, 2))
      }
      // Yield one macrotask so `drain()` finishes microtasks after lock release and schedules sleep.
      await new Promise<void>((resolve) => realSetTimeout(resolve, 2))
    }

    const fetchMock = vi.fn<AccountFetch>(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') {
        return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 300 })
      }
      return json({ id: 'KR-7F3K2Q' })
    })

    const bundleFile = join(dir, 'report.zip')
    await writeFile(bundleFile, Buffer.from([1, 2, 3, 4]))

    let writeAttempts = 0
    const flushAttempts = [deferred<void>(), deferred<void>(), deferred<void>()]
    const signIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', fetchMock, () => Date.now()),
      file,
      plainCipher,
      () => {},
      () => Date.now(),
      {
        persistRetryDelaysMs: [0],
        flushRetryDelaysMs: [50, 150, 300],
        writeAccount: async () => {
          writeAttempts++
          if (writeAttempts >= 3) flushAttempts[writeAttempts - 3]?.resolve()
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
        },
      },
    )

    const warnings: string[] = []
    const notifyDaemon = vi.fn(async () => {})
    const cliPromise = submitCliBundle({
      file: bundleFile,
      description: 'unwritable disk report',
      version: '1.0.0',
      signIn,
      notifyDaemon,
      warn: (message) => warnings.push(message),
      flushTimeoutMs: 300,
    })

    await flushAttempts[0]!.promise
    await waitForBackoffScheduled()
    await vi.advanceTimersByTimeAsync(50)
    await flushAttempts[1]!.promise
    await waitForBackoffScheduled()
    await vi.advanceTimersByTimeAsync(150)
    await flushAttempts[2]!.promise

    const result = await cliPromise
    // Primary report submission result is preserved even though flush() timed out.
    expect(result).toMatchObject({ ok: true, id: 'KR-7F3K2Q' })
    expect(writeAttempts).toBe(5)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/could not save the refreshed sign-in token/i)
    expect(notifyDaemon).toHaveBeenCalledTimes(1)

    // Also verify a hung writeAccount is bounded cleanly by flush(timeoutMs).
    const writeHung = deferred<void>()
    const writeGate = deferred<void>()
    let failInitial = true
    const hungSignIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', fetchMock, () => Date.now()),
      file,
      plainCipher,
      () => {},
      () => Date.now(),
      {
        persistRetryDelaysMs: [0],
        writeAccount: async () => {
          if (failInitial) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
          writeHung.resolve()
          await writeGate.promise
        },
      },
    )
    expect(await hungSignIn.submitReport(sampleUpload)).toEqual({ ok: true, id: 'KR-7F3K2Q' })
    failInitial = false

    let settled: boolean | null = null
    const hungFlush = hungSignIn.flush(250).then((ok) => {
      settled = ok
      return ok
    })
    await writeHung.promise
    await vi.advanceTimersByTimeAsync(249)
    expect(settled).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    await expect(hungFlush).resolves.toBe(false)

    // Release the hung write cleanly before afterEach removes the temp directory.
    writeGate.resolve()
    await hungSignIn.flush(0)
  })

  it('waits past 35s for a live cross-process lock, reloads rotated credentials, and fails closed on timeout (#12287)', async () => {
    let clock = 1_700_000_000_000
    await writeAccount(file, {
      profile: { id: 'acct-1', email: 'me@example.com', name: null, avatarUrl: null },
      subscription: 'active',
      token: 'refresh-1',
      encrypted: false,
      plainText: true,
    })

    const lockPath = `${file}.refresh.lock`
    const otherPid = process.pid + 50_000
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: otherPid,
        owner: 'other-live-daemon',
        createdAt: clock,
        updatedAt: clock,
      }),
      'utf8',
    )

    const refreshedTokens: string[] = []
    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      if (new URL(url).pathname === '/api/oauth/token') {
        const params = new URLSearchParams(String(init.body))
        refreshedTokens.push(params.get('refresh_token') ?? '')
        return json({ access_token: 'access-3', refresh_token: 'refresh-3', expires_in: 300 })
      }
      return json({ id: 'KR-7F3K2Z' })
    })

    const signIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', fetchMock, () => clock),
      file,
      plainCipher,
      () => {},
      () => clock,
      {
        refreshLock: {
          retryMs: 10,
          isPidRunning: (pid) => pid === otherPid,
        },
      },
    )

    const reportPromise = signIn.submitReport(sampleUpload)
    await new Promise((resolve) => setTimeout(resolve, 30))

    // Still contended past the old 35s timeout: must not spend refresh-1 unlocked.
    clock += 45_000
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(refreshedTokens).toEqual([])

    // Holder persists rotated refresh-2 and releases the lock.
    await writeAccount(file, {
      profile: { id: 'acct-1', email: 'me@example.com', name: null, avatarUrl: null },
      subscription: 'active',
      token: 'refresh-2',
      encrypted: false,
      plainText: true,
    })
    await rm(lockPath, { force: true })

    await expect(reportPromise).resolves.toEqual({ ok: true, id: 'KR-7F3K2Z' })
    expect(refreshedTokens).toEqual(['refresh-2'])
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')

    // Now verify fail-closed timeout when another live process never releases the lock.
    await writeFile(
      lockPath,
      JSON.stringify({
        pid: otherPid,
        owner: 'stuck-live-daemon',
        createdAt: clock,
        updatedAt: clock,
      }),
      'utf8',
    )
    const neverCalledFetch = vi.fn<AccountFetch>(async () => {
      throw new Error('Refresh HTTP call must never run unlocked on lock timeout')
    })
    const timedOutSignIn = new DaemonSignIn(
      new AccountApi('https://www.kettu.sh', neverCalledFetch, () => clock),
      file,
      plainCipher,
      () => {},
      () => clock,
      {
        refreshLock: {
          waitMs: 5_000,
          retryMs: 10,
          isPidRunning: (pid) => pid === otherPid,
        },
      },
    )

    const timedOutReport = timedOutSignIn.submitReport(sampleUpload)
    await new Promise((resolve) => setTimeout(resolve, 30))
    clock += 6_000
    await expect(timedOutReport).resolves.toEqual({ ok: false, reason: 'failed' })
    expect(neverCalledFetch).not.toHaveBeenCalled()
    expect((await readAccount(file, () => {}))?.token).toBe('refresh-3')
  })
})
