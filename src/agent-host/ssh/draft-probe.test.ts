import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Server as SshServer, utils as sshUtils } from 'ssh2'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ManagedSshServer, SshDraftProbeParams } from '@shared/ssh-vault'
import { formatHostKeyFingerprint } from '../../main/ssh-secrets'
import { probeSshDraft, type SshDraftProbeOptions } from './draft-probe'

const USER = 'deploy'
const PASSWORD = 'right-pass'

interface HostKey {
  pem: string
  algorithm: string
  fingerprint: string
  base64: string
}

function makeHostKey(): HostKey {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const parsed = sshUtils.parseKey(privateKey)
  if (parsed instanceof Error || Array.isArray(parsed)) throw new Error('key parse failed')
  const pub = parsed.getPublicSSH()
  return {
    pem: privateKey,
    algorithm: parsed.type,
    fingerprint: formatHostKeyFingerprint(pub),
    base64: pub.toString('base64'),
  }
}

interface Attempt {
  method: string
  password?: string
}

interface Sshd {
  port: number
  attempts: Attempt[]
  close(): Promise<void>
}

async function startSshd(hostKey: HostKey): Promise<Sshd> {
  const attempts: Attempt[] = []
  const server = new SshServer({ hostKeys: [hostKey.pem] }, (client) => {
    client.on('error', () => {})
    client.on('authentication', (ctx) => {
      attempts.push({
        method: ctx.method,
        ...(ctx.method === 'password' ? { password: ctx.password } : {}),
      })
      if (ctx.method === 'password' && ctx.username === USER && ctx.password === PASSWORD) {
        ctx.accept()
      } else {
        ctx.reject(['password'])
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    attempts,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

let dir: string
let userKnownHosts: string
let kettuKnownHosts: string
const cleanups: (() => Promise<void>)[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kettu-draft-probe-'))
  userKnownHosts = join(dir, 'known_hosts')
  kettuKnownHosts = join(dir, 'ssh-known-hosts')
  await writeFile(userKnownHosts, '')
  await writeFile(kettuKnownHosts, '')
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await rm(dir, { recursive: true, force: true })
})

function options(extra?: Partial<SshDraftProbeOptions>): SshDraftProbeOptions {
  return {
    servers: [],
    credentials: [],
    secrets: { byId: {}, plainText: false },
    knownHosts: { userFiles: [userKnownHosts], kettuFile: kettuKnownHosts },
    timeoutMs: 5_000,
    ...extra,
  }
}

function params(port: number, extra?: Partial<SshDraftProbeParams>): SshDraftProbeParams {
  return {
    requestId: 'req-1',
    host: '127.0.0.1',
    port,
    username: USER,
    login: { kind: 'typed', authType: 'managed_password', password: PASSWORD },
    ...extra,
  }
}

async function sshd(hostKey: HostKey): Promise<Sshd> {
  const s = await startSshd(hostKey)
  cleanups.push(() => s.close())
  return s
}

function sentPassword(attempts: readonly Attempt[]): boolean {
  return attempts.some((a) => a.method === 'password' || a.password !== undefined)
}

describe('probeSshDraft', () => {
  const key = makeHostKey()
  const otherKey = makeHostKey()

  it('answers new_fingerprint and sends no password before the host key is trusted', async () => {
    const s = await sshd(key)
    const result = await probeSshDraft(params(s.port), options())
    expect(result).toMatchObject({
      status: 'new_fingerprint',
      algorithm: key.algorithm,
      fingerprint: key.fingerprint,
    })
    expect(result.trustSource).toBeUndefined()
    expect(sentPassword(s.attempts)).toBe(false)
  })

  it('signs in with the password once the offered key is the trusted one', async () => {
    const s = await sshd(key)
    const trustedKey = { algorithm: key.algorithm, fingerprint: key.fingerprint }
    const ok = await probeSshDraft(params(s.port, { trustedKey }), options())
    expect(ok.status).toBe('verified')
    expect(ok.fingerprint).toBe(key.fingerprint)
    expect(ok.trustSource).toBeUndefined()
    expect(s.attempts.some((a) => a.password === PASSWORD)).toBe(true)

    const wrong = await probeSshDraft(
      params(s.port, {
        trustedKey,
        login: { kind: 'typed', authType: 'managed_password', password: 'wrong' },
      }),
      options(),
    )
    expect(wrong.status).toBe('auth_failed')
    expect(wrong.authReason).toBeDefined()
    expect(wrong.errorCode).toBeDefined()
  })

  it('answers mismatch and sends no password when the trusted key is not the offered one', async () => {
    const s = await sshd(key)
    const result = await probeSshDraft(
      params(s.port, {
        trustedKey: { algorithm: otherKey.algorithm, fingerprint: otherKey.fingerprint },
      }),
      options(),
    )
    expect(result).toMatchObject({
      status: 'mismatch',
      fingerprint: key.fingerprint,
      expectedFingerprint: otherKey.fingerprint,
    })
    expect(sentPassword(s.attempts)).toBe(false)
  })

  it('signs in without asking when the user known_hosts lists the key, hashed', async () => {
    const s = await sshd(key)
    const salt = randomBytes(20)
    const hash = createHmac('sha1', salt).update(`[127.0.0.1]:${s.port}`).digest()
    await writeFile(
      userKnownHosts,
      `|1|${salt.toString('base64')}|${hash.toString('base64')} ${key.algorithm} ${key.base64}\n`,
    )
    const result = await probeSshDraft(params(s.port), options())
    expect(result).toMatchObject({
      status: 'verified',
      fingerprint: key.fingerprint,
      trustSource: 'user_known_hosts',
    })
    expect(s.attempts.some((a) => a.password === PASSWORD)).toBe(true)
  })

  it("signs in without asking when Kettu's known_hosts lists the key", async () => {
    const s = await sshd(key)
    await writeFile(kettuKnownHosts, `[127.0.0.1]:${s.port} ${key.algorithm} ${key.base64}\n`)
    const result = await probeSshDraft(params(s.port), options())
    expect(result).toMatchObject({ status: 'verified', trustSource: 'kettu_known_hosts' })
  })

  it('answers mismatch when a saved server at the address trusts another key', async () => {
    const s = await sshd(key)
    const saved = (id: string, fingerprint: string, extra?: Partial<ManagedSshServer>) => ({
      id,
      alias: id,
      host: '127.0.0.1',
      port: s.port,
      username: 'root',
      groups: [],
      tier: 'standard' as const,
      note: '',
      hostKey: { algorithm: key.algorithm, fingerprint, verifiedAt: 1 },
      updatedAt: 1,
      ...extra,
    })
    const old = saved('old', otherKey.fingerprint)
    await expect(probeSshDraft(params(s.port), options({ servers: [old] }))).resolves.toMatchObject(
      {
        status: 'mismatch',
        fingerprint: key.fingerprint,
        expectedFingerprint: otherKey.fingerprint,
      },
    )
    expect(sentPassword(s.attempts)).toBe(false)

    // One of them trusts the new key already, or it is another machine behind a jump host.
    for (const servers of [
      [old, saved('new', key.fingerprint)],
      [saved('far', otherKey.fingerprint, { jumpServerId: 'jump' })],
      [saved('gone', otherKey.fingerprint, { deletedAt: 1 })],
    ]) {
      const result = await probeSshDraft(params(s.port), options({ servers }))
      expect(result.status).toBe('new_fingerprint')
    }
  })

  it('answers mismatch and sends no password when known_hosts records another key', async () => {
    const s = await sshd(key)
    await writeFile(
      userKnownHosts,
      `[127.0.0.1]:${s.port} ${otherKey.algorithm} ${otherKey.base64}\n`,
    )
    const result = await probeSshDraft(params(s.port), options())
    expect(result).toMatchObject({
      status: 'mismatch',
      fingerprint: key.fingerprint,
      expectedAlgorithm: otherKey.algorithm,
      expectedFingerprint: otherKey.fingerprint,
    })
    expect(sentPassword(s.attempts)).toBe(false)
  })

  describe('a server that never answers', () => {
    let silent: NetServer
    let port: number
    const sockets = new Set<Socket>()

    beforeEach(async () => {
      sockets.clear()
      silent = createServer((socket) => {
        sockets.add(socket)
        socket.on('error', () => {})
      })
      await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
      port = (silent.address() as AddressInfo).port
    })

    afterEach(async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => silent.close(() => resolve()))
    })

    it('gives up as unreachable after the timeout', async () => {
      const result = await probeSshDraft(params(port), options({ timeoutMs: 300 }))
      expect(result.status).toBe('unreachable')
    })

    it('stops when cancelled', async () => {
      const controller = new AbortController()
      const pending = probeSshDraft(params(port), options({ signal: controller.signal }))
      setTimeout(() => controller.abort(), 50)
      const result = await pending
      expect(result.status).toBe('error')
    })
  })
})
