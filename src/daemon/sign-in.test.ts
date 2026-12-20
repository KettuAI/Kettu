import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountApi, type AccountFetch } from '../main/account/service'
import { accountFile, readAccount, writeAccount } from '../main/account/store'
import type { IdentityCipher } from '../main/remote-identity'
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
})
