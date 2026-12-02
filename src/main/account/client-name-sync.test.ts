import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../log'
import type { IdentityCipher } from '../remote-identity'
import { Account } from './index'
import { AccountApi, type AccountFetch } from './service'
import {
  accountDeviceIdFile,
  accountFile,
  loadAccountDeviceId,
  readAccount,
  removeAccount,
  writeAccount,
} from './store'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }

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

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface PatchRecord {
  authorization: string | null
  contentType: string | null
  body: unknown
}

describe('Account client display name sync', () => {
  let dir: string
  let file: string
  let now: number
  let cloud: boolean
  let accounts: Account[]

  const seedStored = async (accountId = 'acct-1', refreshToken = 'refresh-1'): Promise<void> => {
    await writeAccount(file, {
      profile: { id: accountId, email: `${accountId}@example.com`, name: 'Me', avatarUrl: null },
      subscription: 'active',
      token: refreshToken,
      encrypted: false,
      plainText: true,
    })
  }

  const loadAccount = async (
    fetchMock: AccountFetch,
    overrides: Partial<Parameters<typeof Account.load>[0]> = {},
  ): Promise<Account> => {
    const account = await Account.load({
      file,
      api: new AccountApi('https://www.kettu.sh', fetchMock, () => now),
      cipher: plainCipher,
      clientInfo: async () => ({
        kind: 'desktop',
        name: 'DESKTOP-0N667TT',
        os: 'Windows 11',
        arch: 'x64',
        version: '0.1.42',
      }),
      locale: () => 'en',
      openBrowser: async () => {},
      bringToFront: () => {},
      avatar: async () => null,
      failureText: () => 'Failed',
      cloud: () => cloud,
      changed: () => {},
      log: silent,
      now: () => now,
      refreshRetryDelaysMs: [],
      refreshCooldownMs: [],
      ...overrides,
    })
    accounts.push(account)
    return account
  }

  const headerValue = (headers: RequestInit['headers'], name: string): string | null => {
    if (!headers) return null
    return new Headers(headers).get(name)
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-name-sync-'))
    file = accountFile(dir)
    now = 1_700_000_000_000
    cloud = true
    accounts = []
    await seedStored()
  })

  afterEach(async () => {
    for (const account of accounts) account.stop()
    await rm(dir, { recursive: true, force: true })
  })

  it('sends PATCH /api/v1/me/clients/current with Bearer token and JSON name, and deduplicates identical names', async () => {
    const patches: PatchRecord[] = []
    let deviceName = 'company-windows'

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        return json({ access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 3600 })
      }
      if (path === '/api/v1/me/clients/current' && init.method === 'PATCH') {
        patches.push({
          authorization: headerValue(init.headers, 'authorization'),
          contentType: headerValue(init.headers, 'content-type'),
          body: JSON.parse(String(init.body)),
        })
        return json({ ok: true })
      }
      if (path === '/api/v1/me') {
        return json({
          account: { id: 'acct-1', email: 'acct-1@example.com', name: 'Me', avatarUrl: null },
          subscription: { status: 'active' },
        })
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock, { deviceName: () => deviceName })
    await account.syncClientName()
    expect(patches).toEqual([
      {
        authorization: 'Bearer access-1',
        contentType: 'application/json',
        body: {
          name: 'company-windows',
          version: '0.1.42',
          os: 'Windows 11',
          arch: 'x64',
        },
      },
    ])

    // Calling again with the same effective name or running check() does not spam PATCH.
    await account.syncClientName()
    await account.syncClientName('  company-windows  ')
    await account.check()
    expect(patches).toHaveLength(1)

    // Changing the custom device name sends a new PATCH.
    deviceName = 'home-workstation'
    await account.syncClientName()
    expect(patches).toHaveLength(2)
    expect(patches[1]?.body).toEqual({
      name: 'home-workstation',
      version: '0.1.42',
      os: 'Windows 11',
      arch: 'x64',
    })

    // Reverting back to default hostname sends another PATCH.
    deviceName = 'DESKTOP-0N667TT'
    await account.syncClientName()
    expect(patches).toHaveLength(3)
    expect(patches[2]?.body).toEqual({
      name: 'DESKTOP-0N667TT',
      version: '0.1.42',
      os: 'Windows 11',
      arch: 'x64',
    })
  })

  it('skips redundant PATCH when GET /api/v1/me/clients already matches name, version, and os, and patches when version changed after upgrade', async () => {
    const patches: unknown[] = []
    let currentServerName = 'company-windows'
    let currentServerVersion = '0.1.42'

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        return json({ access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 3600 })
      }
      if (path === '/api/v1/me/clients' && init.method === 'GET') {
        return json({
          clients: [
            {
              id: 'fam-1',
              kind: 'desktop',
              name: currentServerName,
              os: 'Windows 11',
              version: currentServerVersion,
              lastUsedAt: new Date(now).toISOString(),
              current: true,
            },
          ],
        })
      }
      if (path === '/api/v1/me/clients/current' && init.method === 'PATCH') {
        patches.push(JSON.parse(String(init.body)))
        return json({ ok: true })
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock, { deviceName: () => 'company-windows' })
    await account.clients()
    await account.syncClientName()
    expect(patches).toEqual([])

    // If the server still reports an older version (e.g. 0.1.35 -> 0.1.42 upgrade), sync patches in place.
    currentServerVersion = '0.1.35'
    await account.clients()
    await account.syncClientName()
    expect(patches).toEqual([
      {
        name: 'company-windows',
        version: '0.1.42',
        os: 'Windows 11',
        arch: 'x64',
      },
    ])

    // If the server still reports an older name on a fresh check, sync patches it again.
    currentServerName = 'DESKTOP-0N667TT'
    currentServerVersion = '0.1.42'
    const upgraded = await loadAccount(fetchMock, { deviceName: () => 'company-windows' })
    await upgraded.clients()
    await upgraded.syncClientName()
    expect(patches).toHaveLength(2)
    expect(patches[1]).toEqual({
      name: 'company-windows',
      version: '0.1.42',
      os: 'Windows 11',
      arch: 'x64',
    })
  })

  it('coalesces concurrent renames in order and converges to the latest name', async () => {
    const firstGate = deferred<Response>()
    const patches: string[] = []

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        return json({ access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 3600 })
      }
      if (path === '/api/v1/me/clients/current' && init.method === 'PATCH') {
        const { name } = JSON.parse(String(init.body)) as { name: string }
        patches.push(name)
        if (patches.length === 1) return firstGate.promise
        return json({ ok: true })
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock)
    const p1 = account.syncClientName('First')
    await vi.waitFor(() => {
      expect(patches).toEqual(['First'])
    })

    // While 'First' is in flight, rapid edits skip superseded intermediate values and send 'Third'.
    const p2 = account.syncClientName('Second')
    const p3 = account.syncClientName('Third')
    firstGate.resolve(json({ ok: true }))
    await Promise.all([p1, p2, p3])
    expect(patches).toEqual(['First', 'Third'])
  })

  it('resets deduplication on sign-out and account reload, and syncs on sign-in completion', async () => {
    const patches: Array<{ token: string | null; name: string }> = []
    let tokenSeq = 0
    let deviceName = 'company-windows'

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        tokenSeq++
        return json({
          access_token: `access-${tokenSeq}`,
          refresh_token: `refresh-${tokenSeq}`,
          expires_in: 3600,
        })
      }
      if (path === '/api/v1/me') {
        return json({
          account: { id: 'acct-2', email: 'acct-2@example.com', name: 'Two', avatarUrl: null },
          subscription: { status: 'active' },
        })
      }
      if (path === '/api/v1/me/clients/current' && init.method === 'PATCH') {
        const { name } = JSON.parse(String(init.body)) as { name: string }
        patches.push({ token: headerValue(init.headers, 'authorization'), name })
        return json({ ok: true })
      }
      return new Response(null, { status: 200 })
    })

    let browserUrl = ''
    const account = await loadAccount(fetchMock, {
      deviceName: () => deviceName,
      openBrowser: async (url) => {
        browserUrl = url
      },
    })

    await account.syncClientName()
    expect(patches).toEqual([{ token: 'Bearer access-1', name: 'company-windows' }])

    // Reloading into a different stored account resets the dedupe cache.
    await seedStored('acct-other', 'refresh-other')
    await account.reload()
    await vi.waitFor(() => {
      expect(patches).toHaveLength(2)
    })
    expect(patches[1]).toEqual({ token: 'Bearer access-2', name: 'company-windows' })

    // Sign out and sign back in: sign-in completion triggers sync even for the same name.
    await account.signOut()
    deviceName = 'company-windows'
    await account.signIn()
    const parsed = new URL(browserUrl)
    const redirectUri = parsed.searchParams.get('redirect_uri')!
    const state = parsed.searchParams.get('state')!
    const callback = await fetch(`${redirectUri}?code=auth-code-1&state=${state}`, {
      redirect: 'manual',
    })
    expect(callback.status).toBe(302)
    await vi.waitFor(() => {
      expect(account.status().state).toBe('signed-in')
      expect(patches).toHaveLength(3)
    })
    expect(patches[2]).toEqual({ token: 'Bearer access-3', name: 'company-windows' })
  })

  it('refreshes the access token once when PATCH returns invalid_token', async () => {
    let tokenSeq = 0
    const patchTokens: Array<string | null> = []

    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        tokenSeq++
        return json({
          access_token: `access-${tokenSeq}`,
          refresh_token: `refresh-${tokenSeq}`,
          expires_in: 3600,
        })
      }
      if (path === '/api/v1/me/clients/current' && init.method === 'PATCH') {
        const auth = headerValue(init.headers, 'authorization')
        patchTokens.push(auth)
        if (auth === 'Bearer access-1') {
          return json({ error: 'invalid_token', error_description: 'expired' }, 401)
        }
        return json({ ok: true })
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock)
    await account.syncClientName('company-windows')
    expect(patchTokens).toEqual(['Bearer access-1', 'Bearer access-2'])
    expect(account.status().state).toBe('signed-in')
  })

  it('degrades quietly on 404, 405, and transient network errors without throwing or signing out', async () => {
    for (const status of [404, 405] as const) {
      await seedStored('acct-1', 'refresh-1')
      let patchCalls = 0
      const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
        const path = new URL(url).pathname
        if (path === '/api/oauth/token') {
          return json({ access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 3600 })
        }
        if (path === '/api/v1/me/clients/current' && init.method === 'PATCH') {
          patchCalls++
          return new Response('Not Supported', { status })
        }
        if (path === '/api/v1/me') {
          return json({
            account: { id: 'acct-1', email: 'acct-1@example.com', name: 'Me', avatarUrl: null },
            subscription: { status: 'active' },
          })
        }
        return new Response(null, { status: 200 })
      })

      const account = await loadAccount(fetchMock, { deviceName: () => 'company-windows' })
      await expect(account.syncClientName()).resolves.toBeUndefined()
      expect(patchCalls).toBe(1)
      expect(account.status().state).toBe('signed-in')
      expect((await readAccount(file, () => {}))?.token).toBe('refresh-2')

      // Subsequent syncs or checks in the same session do not keep hitting an unsupported endpoint.
      await expect(account.syncClientName('other-name')).resolves.toBeUndefined()
      await expect(account.check()).resolves.toMatchObject({ state: 'signed-in' })
      expect(patchCalls).toBe(1)
    }

    // Transient network failure does not throw or sign out, and retries once connectivity returns.
    await seedStored('acct-1', 'refresh-1')
    let offline = true
    let patchCalls = 0
    const netFetch = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        return json({ access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 3600 })
      }
      if (path === '/api/v1/me/clients/current' && init.method === 'PATCH') {
        patchCalls++
        if (offline) throw new TypeError('fetch failed: ECONNRESET')
        return json({ ok: true })
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(netFetch)
    await expect(account.syncClientName('company-windows')).resolves.toBeUndefined()
    expect(patchCalls).toBe(1)
    expect(account.status().state).toBe('signed-in')

    offline = false
    await expect(account.syncClientName('company-windows')).resolves.toBeUndefined()
    expect(patchCalls).toBe(2)
    await expect(account.syncClientName('company-windows')).resolves.toBeUndefined()
    expect(patchCalls).toBe(2)
  })

  it('sends no PATCH request while cloud services are off', async () => {
    cloud = false
    const fetchMock = vi.fn<AccountFetch>(async () => new Response(null, { status: 200 }))
    const account = await loadAccount(fetchMock, { deviceName: () => 'company-windows' })
    await account.syncClientName()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('persists a stable installation deviceId across sign-out and sends it in sign-in and metadata sync', async () => {
    const deviceId = await loadAccountDeviceId(dir)
    expect(deviceId).toMatch(/^[A-Za-z0-9_-]{16,64}$/)
    expect(accountDeviceIdFile(dir)).toContain('device-id.json')

    // Removing account.json (as after sign-out or keychain reset) preserves the same deviceId.
    await removeAccount(file)
    expect(await loadAccountDeviceId(dir)).toBe(deviceId)

    const patches: unknown[] = []
    let browserUrl = ''
    const fetchMock = vi.fn<AccountFetch>(async (url, init) => {
      const path = new URL(url).pathname
      if (path === '/api/oauth/token') {
        return json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 })
      }
      if (path === '/api/v1/me') {
        return json({
          account: { id: 'acct-1', email: 'acct-1@example.com', name: 'Me', avatarUrl: null },
          subscription: { status: 'active' },
        })
      }
      if (path === '/api/v1/me/clients/current' && init.method === 'PATCH') {
        patches.push(JSON.parse(String(init.body)))
        return json({ ok: true })
      }
      return new Response(null, { status: 200 })
    })

    const account = await loadAccount(fetchMock, {
      deviceName: () => 'MacBook-Pro.local',
      clientInfo: async () => ({
        kind: 'desktop',
        name: 'MacBook-Pro.local',
        os: 'macOS 27.0.0',
        arch: 'arm64',
        version: '0.1.39',
        device_id: await loadAccountDeviceId(dir),
      }),
      openBrowser: async (url) => {
        browserUrl = url
      },
    })

    await account.signIn()
    const authUrl = new URL(browserUrl)
    expect(JSON.parse(authUrl.searchParams.get('client_info')!)).toMatchObject({
      kind: 'desktop',
      name: 'MacBook-Pro.local',
      version: '0.1.39',
      device_id: deviceId,
    })

    const redirectUri = authUrl.searchParams.get('redirect_uri')!
    const state = authUrl.searchParams.get('state')!
    const callback = await fetch(`${redirectUri}?code=auth-code-2&state=${state}`, {
      redirect: 'manual',
    })
    expect(callback.status).toBe(302)
    await vi.waitFor(() => {
      expect(patches).toHaveLength(1)
    })
    expect(patches[0]).toEqual({
      name: 'MacBook-Pro.local',
      version: '0.1.39',
      os: 'macOS 27.0.0',
      arch: 'arm64',
      deviceId,
    })
  })
})
