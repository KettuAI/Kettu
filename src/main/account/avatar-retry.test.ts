import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountStatus } from '@shared/account'
import type { Logger } from '../log'
import type { IdentityCipher } from '../remote-identity'
import { AVATAR_RETRY_COOLDOWN_MS, Account } from './index'
import { AccountApi, type AccountFetch } from './service'
import { accountFile, writeAccount } from './store'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }

const plainCipher: IdentityCipher = {
  available: async () => false,
  encrypt: async (text) => Buffer.from(text),
  decrypt: async (encrypted) => ({ result: encrypted.toString(), shouldReEncrypt: false }),
  plainText: () => true,
}

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

const AVATAR_URL = 'https://lh3.googleusercontent.com/a/example-avatar'
const AVATAR_DATA = 'data:image/png;base64,iVBORw0KGgo='

/** 等待微任务队列排空，确保异步头像回调完成。 */
const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('Account avatar retry behavior', () => {
  let dir: string
  let file: string
  let now: number
  let cloud: boolean
  let currentAvatarUrl: string | null
  let fetch: ReturnType<typeof vi.fn<AccountFetch>>
  let avatar: ReturnType<typeof vi.fn<(url: string) => Promise<string | null>>>
  let changes: AccountStatus[]

  async function createSignedInAccount(): Promise<Account> {
    await writeAccount(file, {
      profile: {
        id: 'acct-1',
        email: 'me@example.com',
        name: 'Tester',
        avatarUrl: currentAvatarUrl,
      },
      subscription: 'active',
      token: 'refresh-1',
      encrypted: false,
      plainText: true,
    })
    return Account.load({
      file,
      api: new AccountApi('https://www.kettu.sh', fetch),
      cipher: plainCipher,
      clientInfo: async () => ({
        kind: 'desktop',
        name: 'Test',
        os: 'test',
        arch: 'x64',
        version: '1.0.0',
      }),
      locale: () => 'zh-CN',
      openBrowser: async () => {},
      bringToFront: () => {},
      avatar,
      failureText: () => 'Failed',
      cloud: () => cloud,
      changed: (status) => {
        changes.push(status)
      },
      log: silent,
      now: () => now,
    })
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-account-avatar-'))
    file = accountFile(dir)
    now = 1_000_000
    cloud = true
    currentAvatarUrl = AVATAR_URL
    changes = []
    avatar = vi.fn(async () => null)
    fetch = vi.fn<AccountFetch>(async (url) => {
      switch (new URL(url).pathname) {
        case '/api/oauth/token':
          return json({ access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 3600 })
        case '/api/v1/me':
          return json({
            account: {
              id: 'acct-1',
              email: 'me@example.com',
              name: 'Tester',
              avatarUrl: currentAvatarUrl,
            },
            subscription: { status: 'active' },
          })
        default:
          return new Response(null, { status: 200 })
      }
    })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('retries failed avatar fetches after cooldown expires and caches once loaded', async () => {
    avatar.mockResolvedValueOnce(null).mockResolvedValueOnce(AVATAR_DATA)
    const account = await createSignedInAccount()

    // 首次 check 拉取失败，头像仍为 null。
    await account.check()
    await flushMicrotasks()
    expect(avatar).toHaveBeenCalledTimes(1)
    expect(account.status()).toMatchObject({ state: 'signed-in', account: { avatar: null } })

    // 冷却期内再次 check 不重复请求。
    now += AVATAR_RETRY_COOLDOWN_MS - 1
    await account.check()
    await flushMicrotasks()
    expect(avatar).toHaveBeenCalledTimes(1)

    // 冷却期满后再次 check 自动重试，成功后广播新头像。
    now += 1
    await account.check()
    await flushMicrotasks()
    expect(avatar).toHaveBeenCalledTimes(2)
    expect(account.status()).toMatchObject({
      state: 'signed-in',
      account: { avatar: AVATAR_DATA },
    })
    expect(changes.at(-1)).toMatchObject({
      state: 'signed-in',
      account: { avatar: AVATAR_DATA },
    })

    // 已成功拿到头像后，后续 check 与 retryAvatar 均不再重复拉取。
    now += AVATAR_RETRY_COOLDOWN_MS * 2
    await account.check()
    account.retryAvatar()
    await flushMicrotasks()
    expect(avatar).toHaveBeenCalledTimes(2)
  })

  it('recovers from rejected avatar promise and supports immediate retryAvatar() bypassing cooldown', async () => {
    avatar.mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce(AVATAR_DATA)
    const account = await createSignedInAccount()

    await account.check()
    await flushMicrotasks()
    expect(avatar).toHaveBeenCalledTimes(1)
    expect(account.status()).toMatchObject({ state: 'signed-in', account: { avatar: null } })

    // 模拟用户修改代理设置后立即调用 retryAvatar()，跳过 30s 冷却直接拉通。
    account.retryAvatar()
    await flushMicrotasks()
    expect(avatar).toHaveBeenCalledTimes(2)
    expect(account.status()).toMatchObject({
      state: 'signed-in',
      account: { avatar: AVATAR_DATA },
    })
  })

  it('deduplicates concurrent loads on check() while letting retryAvatar() supersede a hung attempt', async () => {
    let resolveFirst!: (value: string | null) => void
    let resolveSecond!: (value: string | null) => void
    const firstPromise = new Promise<string | null>((resolve) => {
      resolveFirst = resolve
    })
    const secondPromise = new Promise<string | null>((resolve) => {
      resolveSecond = resolve
    })
    avatar.mockReturnValueOnce(firstPromise).mockReturnValueOnce(secondPromise)

    const account = await createSignedInAccount()

    // 连续两次 check 不会重复并发拉取同一个头像。
    await account.check()
    await account.check()
    expect(avatar).toHaveBeenCalledTimes(1)

    // 修改代理后强制 retryAvatar()，发起新请求取代挂起的旧请求。
    account.retryAvatar()
    expect(avatar).toHaveBeenCalledTimes(2)

    // 旧请求后到达（返回 null）不应覆盖或污染新请求。
    resolveFirst(null)
    await flushMicrotasks()
    expect(account.status()).toMatchObject({ state: 'signed-in', account: { avatar: null } })

    // 新请求返回图片后立即更新。
    resolveSecond(AVATAR_DATA)
    await flushMicrotasks()
    expect(account.status()).toMatchObject({
      state: 'signed-in',
      account: { avatar: AVATAR_DATA },
    })
  })

  it('ignores stale avatar responses after signOut and skips retry when cloud is off or stopped', async () => {
    let resolvePending!: (value: string | null) => void
    avatar.mockReturnValueOnce(
      new Promise<string | null>((resolve) => {
        resolvePending = resolve
      }),
    )

    const account = await createSignedInAccount()
    await account.check()
    expect(avatar).toHaveBeenCalledTimes(1)

    await account.signOut()
    resolvePending(AVATAR_DATA)
    await flushMicrotasks()
    expect(account.status()).toMatchObject({ state: 'signed-out' })

    // 重新建一个已登录实例，验证 cloud=false 与 stop() 时 retryAvatar 不发请求。
    const account2 = await createSignedInAccount()
    cloud = false
    account2.retryAvatar()
    expect(avatar).toHaveBeenCalledTimes(1)

    cloud = true
    account2.stop()
    account2.retryAvatar()
    expect(avatar).toHaveBeenCalledTimes(1)
  })
})
