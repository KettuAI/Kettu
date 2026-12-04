import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AccountApi } from '../main/account/service'
import { login } from './account'
import { NO_SYSTEM_ENCRYPTION } from './key'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function makeFakeApi(): AccountApi {
  return {
    base: 'https://account.test',
    startDevice: async () => ({
      deviceCode: 'dev-code',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://account.test/device',
      verificationUriComplete: 'https://account.test/device?user_code=ABCD-EFGH',
      expiresIn: 600,
      interval: 1,
    }),
    pollDevice: async () => ({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresIn: 3600,
    }),
    me: async () => ({
      account: {
        id: 'acct_1',
        email: 'lin@example.com',
        name: 'Lin',
        avatarUrl: null,
      },
      subscription: 'active',
    }),
    revoke: async () => undefined,
  } as unknown as AccountApi
}

describe('kettu login QR rendering and next-step guidance', () => {
  it('renders a terminal QR code in TTY mode and prints kettu pair guidance on success', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-login-qr-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const written: string[] = []
    const code = await login({
      api: makeFakeApi(),
      file: path.join(dir, 'account.json'),
      cipher: NO_SYSTEM_ENCRYPTION,
      clientInfo: async () => ({
        kind: 'daemon',
        name: 'linux-box',
        os: 'Linux',
        arch: 'x64',
        version: '0.1.0',
      }),
      write: (text) => written.push(text),
      error: () => {},
      signal: new AbortController().signal,
      live: true,
      noQr: false,
      wait: async () => undefined,
    })
    expect(code).toBe(0)
    const output = written.join('')
    expect(output).toContain('\x1b[30;107m')
    expect(output).toContain('Scan the QR code with your phone')
    expect(output).toContain('ABCD-EFGH')
    expect(output).toContain('Signed in as lin@example.com.')
    expect(output).toContain('kettu pair')
  })

  it('omits the QR code when --no-qr is passed', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-login-noqr-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const written: string[] = []
    const code = await login({
      api: makeFakeApi(),
      file: path.join(dir, 'account.json'),
      cipher: NO_SYSTEM_ENCRYPTION,
      clientInfo: async () => ({
        kind: 'daemon',
        name: 'linux-box',
        os: 'Linux',
        arch: 'x64',
        version: '0.1.0',
      }),
      write: (text) => written.push(text),
      error: () => {},
      signal: new AbortController().signal,
      live: true,
      noQr: true,
      wait: async () => undefined,
    })
    expect(code).toBe(0)
    const output = written.join('')
    expect(output).not.toContain('\x1b[30;107m')
    expect(output).toContain('ABCD-EFGH')
    expect(output).toContain('https://account.test/device?user_code=ABCD-EFGH')
  })
})
