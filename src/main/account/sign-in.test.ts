import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../log'
import type { IdentityCipher } from '../remote-identity'
import { Account } from './index'
import { encodeRelayBytes } from '@shared/remote/relay'
import { listenLoopback, type Loopback } from './loopback'
import { AccountApi, type AccountFetch } from './service'
import { accountFile, readAccount, writeAccount } from './store'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }

const plainCipher: IdentityCipher = {
  available: async () => false,
  encrypt: async (text) => Buffer.from(text),
  decrypt: async (encrypted) => ({ result: encrypted.toString(), shouldReEncrypt: false }),
  plainText: () => true,
}

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('Account.signIn', () => {
  let dir: string
  let file: string
  let cloud: boolean
  let openBrowser: ReturnType<typeof vi.fn<(url: string) => Promise<void>>>
  let bringToFront: ReturnType<typeof vi.fn<() => void>>
  let fetchMock: ReturnType<typeof vi.fn<AccountFetch>>
  let statuses: ReturnType<Account['status']>[]
  let accounts: Account[]
  let loopbacks: Loopback[]

  const load = async (overrides?: {
    timeoutMs?: number
    cipher?: IdentityCipher
    listenLoopback?: typeof listenLoopback
  }): Promise<Account> => {
    const account = await Account.load({
      file,
      api: new AccountApi('https://www.kettu.sh', fetchMock),
      cipher: overrides?.cipher ?? plainCipher,
      clientInfo: async () => ({
        kind: 'desktop',
        name: 'Test',
        os: 'test',
        arch: 'x64',
        version: '1.0.0',
      }),
      locale: () => 'en',
      openBrowser,
      bringToFront,
      avatar: async () => null,
      failureText: () => 'Failed',
      cloud: () => cloud,
      changed: (status) => {
        statuses.push(status)
      },
      log: silent,
      listenLoopback: async (params) => {
        const bind = overrides?.listenLoopback ?? listenLoopback
        const loopback = await bind(params)
        loopbacks.push(loopback)
        return loopback
      },
      ...(overrides?.timeoutMs !== undefined ? { timeoutMs: overrides.timeoutMs } : {}),
    })
    accounts.push(account)
    return account
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-signin-'))
    file = accountFile(dir)
    cloud = true
    statuses = []
    accounts = []
    loopbacks = []
    openBrowser = vi.fn(async () => {})
    bringToFront = vi.fn()
    fetchMock = vi.fn<AccountFetch>(async (url) => {
      switch (new URL(url).pathname) {
        case '/api/oauth/token':
          return json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 })
        case '/api/v1/me':
          return json({
            account: { id: 'acct-1', email: 'me@example.com', name: 'Me', avatarUrl: null },
            subscription: { status: 'active' },
          })
        default:
          return new Response(null, { status: 200 })
      }
    })
  })

  afterEach(async () => {
    for (const account of accounts) account.stop()
    await rm(dir, { recursive: true, force: true })
  })

  it('reopens the pending sign-in URL in the browser when called again while signing-in', async () => {
    const account = await load()

    const first = await account.signIn()
    expect(first.state).toBe('signing-in')
    expect(openBrowser).toHaveBeenCalledTimes(1)
    const firstUrl = openBrowser.mock.calls[0]![0]

    const second = await account.signIn()
    expect(second.state).toBe('signing-in')
    expect(openBrowser).toHaveBeenCalledTimes(2)
    expect(openBrowser.mock.calls[1]![0]).toBe(firstUrl)

    // The original loopback callback still completes the sign-in.
    const parsed = new URL(firstUrl)
    const redirectUri = parsed.searchParams.get('redirect_uri')!
    const state = parsed.searchParams.get('state')!
    const response = await fetch(`${redirectUri}?code=auth-code-1&state=${state}`, {
      redirect: 'manual',
    })
    expect(response.status).toBe(302)
    await vi.waitFor(() => {
      expect(account.status().state).toBe('signed-in')
    })
  })

  it('does not open the browser twice while the first openBrowser call is still in flight', async () => {
    const gate = deferred()
    openBrowser.mockImplementation(() => gate.promise)
    const account = await load()

    const first = account.signIn()
    await vi.waitFor(() => {
      expect(openBrowser).toHaveBeenCalledTimes(1)
    })
    const second = await account.signIn()
    expect(second.state).toBe('signing-in')
    expect(openBrowser).toHaveBeenCalledTimes(1)

    gate.resolve()
    expect((await first).state).toBe('signing-in')
  })

  it('reports local failure and clears signing-in if reopening the browser fails', async () => {
    openBrowser.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('no browser'))
    const account = await load()

    expect((await account.signIn()).state).toBe('signing-in')
    const failed = await account.signIn()
    expect(failed).toEqual({ state: 'signed-out', reason: null, failure: 'local' })
    expect(account.status()).toEqual({ state: 'signed-out', reason: null, failure: 'local' })
  })

  it('does not reopen the browser once the callback is already exchanging the code', async () => {
    const tokenGate = deferred<Response>()
    fetchMock.mockImplementation(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') return tokenGate.promise
      return json({
        account: { id: 'acct-1', email: 'me@example.com', name: 'Me', avatarUrl: null },
        subscription: { status: 'active' },
      })
    })
    const account = await load()
    await account.signIn()
    const firstUrl = openBrowser.mock.calls[0]![0]
    const parsed = new URL(firstUrl)
    const redirectUri = parsed.searchParams.get('redirect_uri')!
    const state = parsed.searchParams.get('state')!

    const callbackPromise = fetch(`${redirectUri}?code=auth-code-1&state=${state}`, {
      redirect: 'manual',
    })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    // While exchanging the authorization code, another signIn() does not re-launch the browser.
    await account.signIn()
    expect(openBrowser).toHaveBeenCalledTimes(1)

    tokenGate.resolve(
      json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 }),
    )
    const response = await callbackPromise
    expect(response.status).toBe(302)
    await vi.waitFor(() => {
      expect(account.status().state).toBe('signed-in')
    })
  })

  it('preserves Pro relayGroups in keep() and distinguishes unknown knownRelayGroups() across restarts', async () => {
    const kr1Payload = encodeRelayBytes(
      new TextEncoder().encode(
        JSON.stringify({ k: 'k1', a: 'acct-1', g: ['official', 'community'] }),
      ),
    )
    const kr1Token = `kr1.${kr1Payload}.sig`
    fetchMock.mockImplementation(async (url) => {
      switch (new URL(url).pathname) {
        case '/api/oauth/token':
          return json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 })
        case '/api/v1/me':
          return json({
            account: { id: 'acct-1', email: 'pro@example.com', name: 'Pro', avatarUrl: null },
            subscription: { status: 'active' },
            relayGroups: ['official', 'community'],
          })
        case '/api/v1/relay/token':
          return json({
            token: kr1Token,
            expiresAt: Date.now() + 3_600_000,
          })
        default:
          return new Response(null, { status: 200 })
      }
    })

    const account = await load()
    expect(account.knownRelayGroups()).toBeNull()

    await account.signIn()
    const firstUrl = openBrowser.mock.calls[0]![0]
    const parsed = new URL(firstUrl)
    const redirectUri = parsed.searchParams.get('redirect_uri')!
    const state = parsed.searchParams.get('state')!
    const response = await fetch(`${redirectUri}?code=auth-code-pro&state=${state}`, {
      redirect: 'manual',
    })
    expect(response.status).toBe(302)
    await vi.waitFor(() => {
      expect(account.status().state).toBe('signed-in')
    })

    // keep() must preserve me.relayGroups instead of wiping relayGroupsCache back to null.
    expect(account.knownRelayGroups()).toEqual(['official', 'community'])
    expect(account.relayGroups()).toEqual(['official', 'community'])
    expect(account.status()).toMatchObject({
      state: 'signed-in',
      relayGroups: ['official', 'community'],
    })

    // After restart from disk, status() omits relayGroups and knownRelayGroups() stays null until
    // learned, while relayGroups() remains backward-compatible for non-null callers.
    const restarted = await load()
    expect(restarted.knownRelayGroups()).toBeNull()
    expect(restarted.relayGroups()).toEqual(['community'])
    const restartedStatus = restarted.status()
    expect(restartedStatus.state).toBe('signed-in')
    expect(
      restartedStatus.state === 'signed-in' ? restartedStatus.relayGroups : null,
    ).toBeUndefined()

    // Learning groups from /api/v1/relay/token populates both knownRelayGroups() and status().
    await restarted.relayToken()
    expect(restarted.knownRelayGroups()).toEqual(['official', 'community'])
    expect(restarted.relayGroups()).toEqual(['official', 'community'])
    expect(restarted.status()).toMatchObject({
      state: 'signed-in',
      relayGroups: ['official', 'community'],
    })

    // Reloading a different account from disk clears relayGroupsCache so entitlements do not leak
    // and does not synthesize community-only in status().
    await writeAccount(file, {
      profile: { id: 'acct-2', email: 'free@example.com', name: 'Free', avatarUrl: null },
      subscription: 'free',
      token: 'refresh-2',
      encrypted: false,
      plainText: true,
    })
    await restarted.reload()
    expect(restarted.signedIn()?.id).toBe('acct-2')
    expect(restarted.knownRelayGroups()).toBeNull()
    expect(restarted.relayGroups()).toEqual(['community'])
    const reloadedStatus = restarted.status()
    expect(reloadedStatus.state).toBe('signed-in')
    expect(reloadedStatus.state === 'signed-in' ? reloadedStatus.relayGroups : null).toBeUndefined()
  })

  it('hydrates status().relayGroups from /api/v1/me on startup without falsely downgrading unhydrated accounts', async () => {
    await writeAccount(file, {
      profile: { id: 'acct-1', email: 'pro@example.com', name: 'Pro', avatarUrl: null },
      subscription: 'active',
      token: 'refresh-1',
      encrypted: false,
      plainText: true,
    })

    let meResponse: Record<string, unknown> = {
      account: { id: 'acct-1', email: 'pro@example.com', name: 'Pro', avatarUrl: null },
      subscription: { status: 'active' },
    }
    fetchMock.mockImplementation(async (url) => {
      switch (new URL(url).pathname) {
        case '/api/oauth/token':
          return json({ access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 3600 })
        case '/api/v1/me':
          return json(meResponse)
        default:
          return new Response(null, { status: 200 })
      }
    })

    const account = await load()

    // Startup from disk before /api/v1/me must omit relayGroups rather than synthesizing ['community'].
    const beforeCheck = account.status()
    expect(beforeCheck.state).toBe('signed-in')
    expect(beforeCheck.state === 'signed-in' ? beforeCheck.relayGroups : null).toBeUndefined()
    expect(account.knownRelayGroups()).toBeNull()

    // When /api/v1/me omits relayGroups (or returns empty []), status() still omits relayGroups.
    await account.check()
    const afterOmitted = account.status()
    expect(afterOmitted.state === 'signed-in' ? afterOmitted.relayGroups : null).toBeUndefined()
    expect(account.knownRelayGroups()).toBeNull()

    meResponse = { ...meResponse, relayGroups: [] }
    await account.check()
    const afterEmpty = account.status()
    expect(afterEmpty.state === 'signed-in' ? afterEmpty.relayGroups : null).toBeUndefined()
    expect(account.knownRelayGroups()).toBeNull()

    // Once /api/v1/me reports Pro/Team groups, status() exposes them and emits a change.
    const emittedBeforePro = statuses.length
    meResponse = { ...meResponse, relayGroups: ['official', 'community'] }
    await account.check()
    expect(account.knownRelayGroups()).toEqual(['official', 'community'])
    expect(account.status()).toMatchObject({
      state: 'signed-in',
      relayGroups: ['official', 'community'],
    })
    expect(statuses.length).toBeGreaterThan(emittedBeforePro)
    expect(statuses.at(-1)).toMatchObject({
      state: 'signed-in',
      relayGroups: ['official', 'community'],
    })

    // A later /api/v1/me omitting relayGroups or returning [] preserves already-known entitlements.
    meResponse = {
      account: { id: 'acct-1', email: 'pro@example.com', name: 'Pro', avatarUrl: null },
      subscription: { status: 'active' },
    }
    await account.check()
    expect(account.knownRelayGroups()).toEqual(['official', 'community'])
    expect(account.status()).toMatchObject({
      state: 'signed-in',
      relayGroups: ['official', 'community'],
    })

    // Confirmed downgrade to Free (['community']) updates status() and emits.
    const emittedBeforeFree = statuses.length
    meResponse = { ...meResponse, subscription: { status: 'none' }, relayGroups: ['community'] }
    await account.check()
    expect(account.knownRelayGroups()).toEqual(['community'])
    expect(account.status()).toMatchObject({
      state: 'signed-in',
      relayGroups: ['community'],
    })
    expect(statuses.length).toBeGreaterThan(emittedBeforeFree)
    expect(statuses.at(-1)).toMatchObject({
      state: 'signed-in',
      relayGroups: ['community'],
    })
  })

  it('closes the loopback port immediately after sign-in when the browser closes mid-callback', async () => {
    const tokenGate = deferred<Response>()
    fetchMock.mockImplementation(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') return tokenGate.promise
      return json({
        account: { id: 'acct-1', email: 'me@example.com', name: 'Me', avatarUrl: null },
        subscription: { status: 'active' },
      })
    })
    const account = await load({ timeoutMs: 600 })
    await account.signIn()
    const loopback = loopbacks.at(-1)!
    expect(loopback.listening).toBe(true)
    const parsed = new URL(openBrowser.mock.calls[0]![0])
    const redirectUri = parsed.searchParams.get('redirect_uri')!
    const state = parsed.searchParams.get('state')!

    const req = http.get(`${redirectUri}?code=auth-code-closed&state=${state}`)
    req.on('error', () => {})
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    // Close the browser callback connection before the token exchange finishes.
    const reqClosed = new Promise<void>((resolve) => req.once('close', () => resolve()))
    req.destroy()
    await reqClosed
    await new Promise((resolve) => setTimeout(resolve, 20))

    tokenGate.resolve(
      json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 }),
    )
    await vi.waitFor(() => {
      expect(account.status().state).toBe('signed-in')
    })
    expect(await readAccount(file, () => {})).toMatchObject({
      profile: { id: 'acct-1', email: 'me@example.com' },
    })

    // The callback server must already be closed without waiting for timeout or Account.stop().
    expect(loopback.listening).toBe(false)
    await loopback.closed
  })

  it('closes the loopback port when token exchange fails after the browser closes mid-callback', async () => {
    const tokenGate = deferred<Response>()
    fetchMock.mockImplementation(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') return tokenGate.promise
      return new Response(null, { status: 200 })
    })
    const account = await load({ timeoutMs: 600 })
    await account.signIn()
    const loopback = loopbacks.at(-1)!
    const parsed = new URL(openBrowser.mock.calls[0]![0])
    const redirectUri = parsed.searchParams.get('redirect_uri')!
    const state = parsed.searchParams.get('state')!

    const req = http.get(`${redirectUri}?code=auth-code-fail&state=${state}`)
    req.on('error', () => {})
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    const reqClosed = new Promise<void>((resolve) => req.once('close', () => resolve()))
    req.destroy()
    await reqClosed
    await new Promise((resolve) => setTimeout(resolve, 20))

    tokenGate.resolve(new Response(JSON.stringify({ error: 'server_error' }), { status: 500 }))
    await vi.waitFor(() => {
      expect(account.status()).toMatchObject({ state: 'signed-out', failure: 'service' })
    })

    expect(loopback.listening).toBe(false)
    await loopback.closed
  })

  it('closes the loopback port if Account.stop() is called while sign-in is exchanging a code', async () => {
    const tokenGate = deferred<Response>()
    fetchMock.mockImplementation(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') return tokenGate.promise
      return new Response(null, { status: 200 })
    })
    const account = await load({ timeoutMs: 5_000 })
    await account.signIn()
    const loopback = loopbacks.at(-1)!
    const parsed = new URL(openBrowser.mock.calls[0]![0])
    const redirectUri = parsed.searchParams.get('redirect_uri')!
    const state = parsed.searchParams.get('state')!

    const req = http.get(`${redirectUri}?code=auth-code-stop&state=${state}`)
    req.on('error', () => {})
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    const reqClosed = new Promise<void>((resolve) => req.once('close', () => resolve()))
    req.destroy()
    await reqClosed
    await new Promise((resolve) => setTimeout(resolve, 20))

    account.stop()
    expect(loopback.listening).toBe(false)
    await loopback.closed

    tokenGate.resolve(
      json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 }),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(account.status().state).toBe('signed-out')
    expect(loopback.listening).toBe(false)
  })

  it('ignores a stale token exchange failure after cancelSignIn and a second signIn', async () => {
    const firstExchange = deferred<Response>()
    let exchangeCalls = 0
    fetchMock.mockImplementation(async (url) => {
      switch (new URL(url).pathname) {
        case '/api/oauth/token': {
          exchangeCalls++
          if (exchangeCalls === 1) return firstExchange.promise
          return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
        }
        case '/api/v1/me':
          return json({
            account: { id: 'acct-2', email: 'second@example.com', name: 'Second', avatarUrl: null },
            subscription: { status: 'active' },
          })
        default:
          return new Response(null, { status: 200 })
      }
    })

    const account = await load()
    expect((await account.signIn()).state).toBe('signing-in')
    const firstLoopback = loopbacks[0]!
    const firstUrl = new URL(openBrowser.mock.calls[0]![0])
    const firstRedirectUri = firstUrl.searchParams.get('redirect_uri')!
    const firstState = firstUrl.searchParams.get('state')!

    const firstCallback = fetch(`${firstRedirectUri}?code=auth-code-1&state=${firstState}`, {
      redirect: 'manual',
    })
    await vi.waitFor(() => {
      expect(exchangeCalls).toBe(1)
    })

    // Cancel the first attempt while its token exchange is in flight, then immediately start a new sign-in.
    account.cancelSignIn()
    expect((await firstCallback).status).toBe(410)
    expect(firstLoopback.listening).toBe(false)
    await firstLoopback.closed

    expect((await account.signIn()).state).toBe('signing-in')
    const secondLoopback = loopbacks[1]!
    const secondUrl = new URL(openBrowser.mock.calls[1]![0])
    const secondRedirectUri = secondUrl.searchParams.get('redirect_uri')!
    const secondState = secondUrl.searchParams.get('state')!
    const statusCountAfterSecondStart = statuses.length

    // The cancelled first attempt's token exchange now fails with a network error.
    firstExchange.reject(new TypeError('network down'))
    await new Promise((resolve) => setTimeout(resolve, 20))

    // The stale failure must not abort the second attempt, emit an error, or focus the window.
    expect(account.status()).toEqual({ state: 'signing-in' })
    expect(statuses.length).toBe(statusCountAfterSecondStart)
    expect(bringToFront).not.toHaveBeenCalled()
    expect(firstLoopback.listening).toBe(false)
    expect(secondLoopback.listening).toBe(true)

    // The second callback completes cleanly and persists the signed-in account.
    const secondCallback = await fetch(
      `${secondRedirectUri}?code=auth-code-2&state=${secondState}`,
      { redirect: 'manual' },
    )
    expect(secondCallback.status).toBe(302)
    await vi.waitFor(() => {
      expect(account.status().state).toBe('signed-in')
    })
    expect(exchangeCalls).toBe(2)
    expect(bringToFront).toHaveBeenCalledTimes(1)
    expect(await readAccount(file, () => {})).toMatchObject({
      profile: { id: 'acct-2', email: 'second@example.com' },
      token: 'refresh-2',
    })
    expect(secondLoopback.listening).toBe(false)
    await secondLoopback.closed
  })

  it('ignores a stale /api/v1/me failure after cancelSignIn and revokes the orphaned token', async () => {
    const firstMe = deferred<Response>()
    let exchangeCalls = 0
    let meCalls = 0
    const revokedTokens: string[] = []
    fetchMock.mockImplementation(async (url, init) => {
      switch (new URL(url).pathname) {
        case '/api/oauth/token': {
          exchangeCalls++
          return json({
            access_token: `access-${exchangeCalls}`,
            refresh_token: `refresh-${exchangeCalls}`,
            expires_in: 3600,
          })
        }
        case '/api/v1/me': {
          meCalls++
          if (meCalls === 1) return firstMe.promise
          return json({
            account: { id: 'acct-2', email: 'second@example.com', name: 'Second', avatarUrl: null },
            subscription: { status: 'active' },
          })
        }
        case '/api/oauth/revoke': {
          const body = new URLSearchParams(String(init?.body ?? ''))
          revokedTokens.push(body.get('token') ?? '')
          return new Response(null, { status: 200 })
        }
        default:
          return new Response(null, { status: 200 })
      }
    })

    const account = await load()
    await account.signIn()
    const firstLoopback = loopbacks[0]!
    const firstUrl = new URL(openBrowser.mock.calls[0]![0])
    const firstCallback = fetch(
      `${firstUrl.searchParams.get('redirect_uri')!}?code=auth-code-1&state=${firstUrl.searchParams.get('state')!}`,
      { redirect: 'manual' },
    )
    await vi.waitFor(() => {
      expect(meCalls).toBe(1)
    })

    account.cancelSignIn()
    expect((await firstCallback).status).toBe(410)
    await firstLoopback.closed

    await account.signIn()
    const secondLoopback = loopbacks[1]!
    const secondUrl = new URL(openBrowser.mock.calls[1]![0])
    const statusCountAfterSecondStart = statuses.length

    firstMe.reject(new TypeError('socket hang up'))
    await vi.waitFor(() => {
      expect(revokedTokens).toEqual(['refresh-1'])
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(account.status()).toEqual({ state: 'signing-in' })
    expect(statuses.length).toBe(statusCountAfterSecondStart)
    expect(bringToFront).not.toHaveBeenCalled()

    const secondCallback = await fetch(
      `${secondUrl.searchParams.get('redirect_uri')!}?code=auth-code-2&state=${secondUrl.searchParams.get('state')!}`,
      { redirect: 'manual' },
    )
    expect(secondCallback.status).toBe(302)
    await vi.waitFor(() => {
      expect(account.status().state).toBe('signed-in')
    })
    expect(await readAccount(file, () => {})).toMatchObject({
      profile: { id: 'acct-2', email: 'second@example.com' },
      token: 'refresh-2',
    })
    await secondLoopback.closed
  })

  it('does not emit a sign-in failure when a cancelled exchange later rejects without a retry', async () => {
    const firstExchange = deferred<Response>()
    fetchMock.mockImplementation(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') return firstExchange.promise
      return new Response(null, { status: 200 })
    })

    const account = await load()
    await account.signIn()
    const firstLoopback = loopbacks[0]!
    const firstUrl = new URL(openBrowser.mock.calls[0]![0])
    const firstCallback = fetch(
      `${firstUrl.searchParams.get('redirect_uri')!}?code=auth-code-1&state=${firstUrl.searchParams.get('state')!}`,
      { redirect: 'manual' },
    )
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    account.cancelSignIn()
    expect((await firstCallback).status).toBe(410)
    await firstLoopback.closed
    expect(account.status()).toEqual({ state: 'signed-out', reason: null, failure: null })
    const statusCountAfterCancel = statuses.length

    firstExchange.reject(new TypeError('network down'))
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(account.status()).toEqual({ state: 'signed-out', reason: null, failure: null })
    expect(statuses.length).toBe(statusCountAfterCancel)
    expect(bringToFront).not.toHaveBeenCalled()
    expect(firstLoopback.listening).toBe(false)
  })

  it('ignores a stale sign-in cancelled while sealing the refresh token before persistence', async () => {
    const firstSeal = deferred<Buffer>()
    let sealCalls = 0
    const gatedCipher: IdentityCipher = {
      available: async () => true,
      encrypt: async (text) => {
        sealCalls++
        if (sealCalls === 1) return firstSeal.promise
        return Buffer.from(text)
      },
      decrypt: async (encrypted) => ({ result: encrypted.toString(), shouldReEncrypt: false }),
      plainText: () => false,
    }
    let exchangeCalls = 0
    const revokedTokens: string[] = []
    fetchMock.mockImplementation(async (url, init) => {
      switch (new URL(url).pathname) {
        case '/api/oauth/token': {
          exchangeCalls++
          return json({
            access_token: `access-${exchangeCalls}`,
            refresh_token: `refresh-${exchangeCalls}`,
            expires_in: 3600,
          })
        }
        case '/api/v1/me':
          return json({
            account: {
              id: `acct-${exchangeCalls}`,
              email: `user-${exchangeCalls}@example.com`,
              name: `User ${exchangeCalls}`,
              avatarUrl: null,
            },
            subscription: { status: 'active' },
          })
        case '/api/oauth/revoke': {
          const body = new URLSearchParams(String(init?.body ?? ''))
          revokedTokens.push(body.get('token') ?? '')
          return new Response(null, { status: 200 })
        }
        default:
          return new Response(null, { status: 200 })
      }
    })

    const account = await load({ cipher: gatedCipher })
    await account.signIn()
    const firstLoopback = loopbacks[0]!
    const firstUrl = new URL(openBrowser.mock.calls[0]![0])
    const firstCallback = fetch(
      `${firstUrl.searchParams.get('redirect_uri')!}?code=auth-code-1&state=${firstUrl.searchParams.get('state')!}`,
      { redirect: 'manual' },
    )
    await vi.waitFor(() => {
      expect(sealCalls).toBe(1)
    })

    account.cancelSignIn()
    expect((await firstCallback).status).toBe(410)
    await firstLoopback.closed

    await account.signIn()
    const secondLoopback = loopbacks[1]!
    const secondUrl = new URL(openBrowser.mock.calls[1]![0])
    const statusCountAfterSecondStart = statuses.length

    firstSeal.resolve(Buffer.from('refresh-1'))
    await vi.waitFor(() => {
      expect(revokedTokens).toEqual(['refresh-1'])
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(account.status()).toEqual({ state: 'signing-in' })
    expect(statuses.length).toBe(statusCountAfterSecondStart)
    expect(await readAccount(file, () => {})).toBeNull()

    const secondCallback = await fetch(
      `${secondUrl.searchParams.get('redirect_uri')!}?code=auth-code-2&state=${secondUrl.searchParams.get('state')!}`,
      { redirect: 'manual' },
    )
    expect(secondCallback.status).toBe(302)
    await vi.waitFor(() => {
      expect(account.status().state).toBe('signed-in')
    })
    expect(await readAccount(file, () => {})).toMatchObject({
      profile: { id: 'acct-2', email: 'user-2@example.com' },
      token: Buffer.from('refresh-2').toString('base64'),
    })
    await secondLoopback.closed
  })

  it('closes a stale loopback and ignores errors when cancelled while binding the loopback server', async () => {
    const firstBind = deferred<Loopback>()
    let bindCalls = 0
    const account = await load({
      listenLoopback: async (params) => {
        bindCalls++
        if (bindCalls === 1) return firstBind.promise
        return listenLoopback(params)
      },
    })

    const firstSignIn = account.signIn()
    await vi.waitFor(() => {
      expect(bindCalls).toBe(1)
    })

    account.cancelSignIn()
    expect((await account.signIn()).state).toBe('signing-in')
    const secondLoopback = loopbacks[0]!
    const secondUrl = new URL(openBrowser.mock.calls[0]![0])
    const statusCountAfterSecondStart = statuses.length

    // Resolving the stale loopback bind must close it immediately without disturbing the second sign-in.
    const staleLoopback = await listenLoopback({ state: 'stale', timeoutMs: 5_000 })
    firstBind.resolve(staleLoopback)
    await firstSignIn
    expect(staleLoopback.listening).toBe(false)
    await staleLoopback.closed
    expect(account.status()).toEqual({ state: 'signing-in' })
    expect(statuses.length).toBe(statusCountAfterSecondStart)

    const secondCallback = await fetch(
      `${secondUrl.searchParams.get('redirect_uri')!}?code=auth-code-2&state=${secondUrl.searchParams.get('state')!}`,
      { redirect: 'manual' },
    )
    expect(secondCallback.status).toBe(302)
    await vi.waitFor(() => {
      expect(account.status().state).toBe('signed-in')
    })
    await secondLoopback.closed
  })

  it('ignores a stale loopback bind error after cancelSignIn and a second signIn', async () => {
    const firstBind = deferred<Loopback>()
    let bindCalls = 0
    const account = await load({
      listenLoopback: async (params) => {
        bindCalls++
        if (bindCalls === 1) return firstBind.promise
        return listenLoopback(params)
      },
    })

    const firstSignIn = account.signIn()
    await vi.waitFor(() => {
      expect(bindCalls).toBe(1)
    })

    account.cancelSignIn()
    expect((await account.signIn()).state).toBe('signing-in')
    const secondLoopback = loopbacks[0]!
    const secondUrl = new URL(openBrowser.mock.calls[0]![0])
    const statusCountAfterSecondStart = statuses.length

    firstBind.reject(new Error('EADDRINUSE'))
    await firstSignIn

    expect(account.status()).toEqual({ state: 'signing-in' })
    expect(statuses.length).toBe(statusCountAfterSecondStart)

    const secondCallback = await fetch(
      `${secondUrl.searchParams.get('redirect_uri')!}?code=auth-code-2&state=${secondUrl.searchParams.get('state')!}`,
      { redirect: 'manual' },
    )
    expect(secondCallback.status).toBe(302)
    await vi.waitFor(() => {
      expect(account.status().state).toBe('signed-in')
    })
    await secondLoopback.closed
  })

  it('transitions to signed-out and surfaces the error on a normal non-cancelled sign-in failure', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (new URL(url).pathname === '/api/oauth/token') {
        throw new TypeError('network down')
      }
      return new Response(null, { status: 200 })
    })

    const account = await load()
    expect((await account.signIn()).state).toBe('signing-in')
    const loopback = loopbacks[0]!
    const url = new URL(openBrowser.mock.calls[0]![0])

    const response = await fetch(
      `${url.searchParams.get('redirect_uri')!}?code=auth-code-fail&state=${url.searchParams.get('state')!}`,
      { redirect: 'manual' },
    )
    expect(response.status).toBe(502)
    expect(await response.text()).toBe('Failed')

    await vi.waitFor(() => {
      expect(account.status()).toEqual({ state: 'signed-out', reason: null, failure: 'network' })
    })
    expect(statuses.at(-1)).toEqual({ state: 'signed-out', reason: null, failure: 'network' })
    expect(bringToFront).toHaveBeenCalledTimes(1)
    expect(await readAccount(file, () => {})).toBeNull()
    expect(loopback.listening).toBe(false)
    await loopback.closed
  })
})
