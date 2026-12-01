import { mkdtempSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { accountFile, openToken, readAccount, sealToken, writeAccount } from '../main/account/store'
import { createDaemonAccountAttacher } from './account'
import { NO_SYSTEM_ENCRYPTION } from './key'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempAccountFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-daemon-attach-'))
  dirs.push(dir)
  return accountFile(dir)
}

const LOG = { info: () => {}, warn: () => {} }

const PARAMS_A = {
  account: {
    id: 'acc_alice',
    email: 'alice@example.com',
    name: 'Alice',
    avatarUrl: null,
  },
  subscription: 'active',
  refreshToken: 'rt_daemon_a',
}

describe('daemon account.attach 处理器', () => {
  it('未登录时以 0600 权限写入账号文件并触发 account.reload', async () => {
    const file = tempAccountFile()
    let loadedId: string | null = null
    const reload = vi.fn(async () => {
      const stored = await readAccount(file, () => {})
      loadedId = stored?.profile.id ?? null
    })
    const attach = createDaemonAccountAttacher({
      file,
      cipher: NO_SYSTEM_ENCRYPTION,
      account: {
        signedIn: () => (loadedId ? { id: loadedId, email: 'alice@example.com' } : null),
        reload,
      },
      log: LOG,
    })

    const result = await attach(PARAMS_A)
    expect(result).toEqual({ status: 'attached', accountId: 'acc_alice', clientId: null })
    expect(reload).toHaveBeenCalledTimes(1)
    const stored = await readAccount(file, () => {})
    expect(stored?.profile.id).toBe('acc_alice')
    expect(stored?.subscription).toBe('active')
    expect(await openToken(stored!, NO_SYSTEM_ENCRYPTION)).toBe('rt_daemon_a')
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }
  })

  it('并发两次 attach 时严格串行，后到者返回 already_signed_in 且不覆盖凭证', async () => {
    const file = tempAccountFile()
    let loadedId: string | null = null
    const reload = vi.fn(async () => {
      const stored = await readAccount(file, () => {})
      loadedId = stored?.profile.id ?? null
    })
    const attach = createDaemonAccountAttacher({
      file,
      cipher: NO_SYSTEM_ENCRYPTION,
      account: {
        signedIn: () => (loadedId ? { id: loadedId, email: 'alice@example.com' } : null),
        reload,
      },
      log: LOG,
    })

    const [first, second] = await Promise.all([
      attach(PARAMS_A),
      attach({ ...PARAMS_A, refreshToken: 'rt_daemon_b' }),
    ])
    expect(first.status).toBe('attached')
    expect(second).toEqual({
      status: 'already_signed_in',
      accountId: 'acc_alice',
      clientId: null,
    })
    const stored = await readAccount(file, () => {})
    expect(await openToken(stored!, NO_SYSTEM_ENCRYPTION)).toBe('rt_daemon_a')
  })

  it('已登录其他账号时返回 other_account 且保持原账号不变', async () => {
    const file = tempAccountFile()
    await writeAccount(file, {
      profile: {
        id: 'acc_bob',
        email: 'bob@example.com',
        name: 'Bob',
        avatarUrl: null,
      },
      subscription: 'none',
      ...(await sealToken('rt_bob', NO_SYSTEM_ENCRYPTION)),
    })
    const reload = vi.fn(async () => {})
    const attach = createDaemonAccountAttacher({
      file,
      cipher: NO_SYSTEM_ENCRYPTION,
      account: {
        signedIn: () => ({ id: 'acc_bob', email: 'bob@example.com' }),
        reload,
      },
      log: LOG,
    })

    const result = await attach(PARAMS_A)
    expect(result).toEqual({ status: 'other_account', accountId: 'acc_bob', clientId: null })
    const stored = await readAccount(file, () => {})
    expect(stored?.profile.id).toBe('acc_bob')
  })

  it('无可用账号实例时返回 unsupported', async () => {
    const file = tempAccountFile()
    const attach = createDaemonAccountAttacher({
      file,
      cipher: NO_SYSTEM_ENCRYPTION,
      account: null,
      log: LOG,
    })
    expect(await attach(PARAMS_A)).toEqual({
      status: 'unsupported',
      accountId: null,
      clientId: null,
    })
  })
})
