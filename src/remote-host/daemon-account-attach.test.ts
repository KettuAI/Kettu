import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DaemonDelegationMode } from '@shared/account-api'
import type { DelegateDaemonAnswer } from '@shared/host-control'
import type { AccountAttachResult } from '@shared/remote/host-admin'
import type { HostPairingState } from '@shared/remote/hosts'
import type { KeepaliveTimings } from '@shared/remote/keepalive'
import { generateKeyPair } from '@shared/remote/noise'
import { parsePairingLink } from '@shared/remote/pairing'
import {
  parseWelcome,
  type WelcomeDaemon,
  type WelcomeDaemonClientInfo,
} from '@shared/remote/protocol'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { memoryPorts, memoryTransports } from './testing/memory'

vi.setConfig({ testTimeout: 30_000 })
const POLL = { timeout: 10_000 }

const log = (): void => {}
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-daemon-attach-e2e-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const DAEMON_INFO: WelcomeDaemonClientInfo = {
  kind: 'daemon',
  name: 'linux-box',
  os: 'Ubuntu 24.04',
  arch: 'x64',
  version: '0.1.43',
  user: 'dev',
}

async function createDaemonHarness(options: {
  ownRelayOnly?: boolean
  initialAccount?: string | null
  attachBehavior?: (params: unknown) => Promise<AccountAttachResult>
  delegateAnswer?: (
    info: WelcomeDaemonClientInfo,
    mode: DaemonDelegationMode,
  ) => Promise<DelegateDaemonAnswer>
  clientAccount?: string | null
  prePair?: boolean
  keepalive?: KeepaliveTimings
}) {
  const hostDir = tempDir()
  const clientDir = tempDir()
  const hostKey = await generateKeyPair()
  const clientKey = await generateKeyPair()
  const devices = await DeviceStore.load(hostDir, log)
  const hosts = await HostStore.load(clientDir, log)
  let daemonAccountId: string | null = options.initialAccount ?? null
  const attachedCalls: unknown[] = []
  const removedDevices: string[] = []
  let pairingLink: string | null = null

  const pairing = new PairingCodes({
    hostKey: hostKey.publicKey,
    addresses: () => [{ host: '127.0.0.1', port: 4444 }],
    send: (_codeId, state) => {
      if (state.state === 'waiting') pairingLink = state.link
      if (state.state === 'confirm') {
        pairing.answer(1, { add: true, name: 'Laptop', attempt: state.attempt ?? '' })
      }
    },
  })

  const daemonMeta = (): WelcomeDaemon => ({
    ownRelayOnly: options.ownRelayOnly === true,
    clientInfo: DAEMON_INFO,
  })

  const server: RemoteServer = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity: await ActivityLog.load(hostDir, log),
    pairing,
    host: { name: 'linux-box', platform: 'linux', version: '0.1.43' },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    account: () => daemonAccountId,
    daemon: daemonMeta,
    admin: async (deviceId, method, params) => {
      if (method === 'account.attach') {
        attachedCalls.push(params)
        if (options.attachBehavior) {
          return { result: await options.attachBehavior(params) }
        }
        const acc = (params as { account: { id: string } }).account
        daemonAccountId = acc.id
        return { result: { status: 'attached', accountId: acc.id, clientId: null } }
      }
      if (method === 'remote.removeDevice') {
        const target = (params as { id: string }).id
        if (target === deviceId) {
          removedDevices.push(target)
          await server.removeDevice(target)
          return { result: null }
        }
        return { error: { code: 'forbidden', message: 'forbidden' } }
      }
      return { error: { code: 'unknown_method', message: method } }
    },
    changed: () => {},
    keepalive: options.keepalive,
    log,
  })
  cleanups.push(() => server.stop('stopping'))

  if (options.prePair) {
    await server.addDevice({
      publicKey: Buffer.from(clientKey.publicKey).toString('base64'),
      name: 'Laptop',
      kind: 'desktop',
      platform: 'macOS 26',
      model: 'MacBookPro',
      account: null,
    })
    await hosts.add({
      publicKey: Buffer.from(hostKey.publicKey).toString('base64'),
      name: 'linux-box',
      platform: 'linux',
      version: '0.1.43',
      addresses: [{ host: '127.0.0.1', port: 4444 }],
      deviceName: 'Laptop',
      account: null,
    })
  }

  const delegatedCalls: { info: WelcomeDaemonClientInfo; mode: DaemonDelegationMode }[] = []
  const revokedTokens: string[] = []
  let checkedCount = 0
  const pairingStates: HostPairingState[] = []

  const client = new HostClient({
    key: clientKey,
    hosts,
    client: { kind: 'desktop', version: '0.1.43', platform: 'macOS 26' },
    name: () => 'Laptop',
    account: () => (options.clientAccount === undefined ? 'acc_alice' : options.clientAccount),
    changed: () => {},
    pairing: (_pairId, state) => pairingStates.push(state),
    connect: async () => {
      const [deviceEnd, hostEnd] = memoryTransports()
      server.accept(hostEnd)
      return deviceEnd
    },
    daemonAccount: {
      delegate: async (info, mode) => {
        delegatedCalls.push({ info, mode })
        if (options.delegateAnswer) return options.delegateAnswer(info, mode)
        return {
          ok: true,
          familyId: 'fam_daemon_1',
          account: {
            id: 'acc_alice',
            email: 'alice@example.com',
            name: 'Alice',
            avatarUrl: null,
          },
          subscription: 'active',
          refreshToken: 'rt_delegated_1',
        }
      },
      revoke: (token) => {
        revokedTokens.push(token)
      },
      check: () => {
        checkedCount++
      },
    },
    timeoutMs: 5000,
    keepalive: options.keepalive,
    networkCheckMs: null,
    log,
  })
  cleanups.push(() => client.stop())

  return {
    server,
    devices,
    hosts,
    client,
    pairing,
    getPairingLink: () => pairingLink,
    pairingStates,
    delegatedCalls,
    revokedTokens,
    attachedCalls,
    removedDevices,
    checkedCount: () => checkedCount,
  }
}

describe('daemon 账号自动挂载与设备额度校验', () => {
  it('parseWelcome 正确解析 daemon 元数据并在字段非法时忽略', () => {
    const valid = parseWelcome({
      type: 'welcome',
      protocol: 4,
      host: { name: 'box', platform: 'linux', version: '0.1.43' },
      features: ['account-attach'],
      role: 'owner',
      device: { id: '0123456789abcdef0123456789abcdef', name: 'Mac' },
      terminal: true,
      addresses: [],
      daemon: { ownRelayOnly: false, clientInfo: DAEMON_INFO },
    })
    expect(valid?.daemon).toEqual({ ownRelayOnly: false, clientInfo: DAEMON_INFO })

    const invalid = parseWelcome({
      type: 'welcome',
      protocol: 4,
      host: { name: 'box', platform: 'linux', version: '0.1.43' },
      features: ['account-attach'],
      role: 'owner',
      device: { id: '0123456789abcdef0123456789abcdef', name: 'Mac' },
      terminal: true,
      addresses: [],
      daemon: { ownRelayOnly: 'yes', clientInfo: { kind: 'desktop' } },
    })
    expect(invalid).not.toBeNull()
    expect(invalid?.daemon).toBeUndefined()
  })

  it('通过配对码接入未登录 daemon 时自动以 new 模式代签发并挂载账号', async () => {
    const h = await createDaemonHarness({})
    h.pairing.open(1)
    const payload = parsePairingLink(h.getPairingLink()!)!
    h.client.pair(1, payload, 'MacBookPro')

    await expect.poll(() => h.pairingStates.find((s) => s.state === 'added'), POLL).toBeTruthy()
    expect(h.delegatedCalls).toEqual([{ info: DAEMON_INFO, mode: 'new' }])
    expect(h.attachedCalls).toHaveLength(1)
    expect(h.revokedTokens).toEqual([])
    expect(h.checkedCount()).toBe(1)
    const saved = h.hosts.list()[0]
    expect(saved?.account).toBe('acc_alice')
    expect(saved?.clientId).toBe('fam_daemon_1')
  })

  it('配对新 daemon 时达到设备上限（device_limit）直接拦截并清理临时配对', async () => {
    const h = await createDaemonHarness({
      delegateAnswer: async () => ({
        ok: false,
        reason: 'device_limit',
        devices: 5,
        maxDevices: 5,
      }),
    })
    h.pairing.open(1)
    const payload = parsePairingLink(h.getPairingLink()!)!
    h.client.pair(1, payload, 'MacBookPro')

    await expect
      .poll(() => h.pairingStates.find((s) => s.state === 'failed'), POLL)
      .toEqual({ state: 'failed', reason: 'device_limit', detail: '5/5' })
    expect(h.hosts.list()).toHaveLength(0)
    expect(h.removedDevices).toHaveLength(1)
    expect(h.devices.list()).toHaveLength(0)
  })

  it('并发撞车（already_signed_in）与异账号（other_account）时立即 revoke 多余凭证', async () => {
    const h1 = await createDaemonHarness({
      attachBehavior: async () => ({
        status: 'already_signed_in',
        accountId: 'acc_alice',
        clientId: 'fam_existing',
      }),
    })
    h1.pairing.open(1)
    h1.client.pair(1, parsePairingLink(h1.getPairingLink()!)!, 'MacBookPro')
    await expect.poll(() => h1.pairingStates.find((s) => s.state === 'added'), POLL).toBeTruthy()
    expect(h1.revokedTokens).toEqual(['rt_delegated_1'])
    expect(h1.hosts.list()[0]?.clientId).toBe('fam_existing')

    const h2 = await createDaemonHarness({
      attachBehavior: async () => ({
        status: 'other_account',
        accountId: 'acc_bob',
        clientId: null,
      }),
    })
    h2.pairing.open(1)
    h2.client.pair(1, parsePairingLink(h2.getPairingLink()!)!, 'MacBookPro')
    await expect
      .poll(() => h2.pairingStates.find((s) => s.state === 'failed'), POLL)
      .toEqual({ state: 'failed', reason: 'other_account' })
    expect(h2.revokedTokens).toEqual(['rt_delegated_1'])
    expect(h2.hosts.list()).toHaveLength(0)
    expect(h2.removedDevices).toHaveLength(1)
  })

  it('纯自建 Relay（ownRelayOnly=true）的 daemon 完全豁免，不请求代签发也不占额度', async () => {
    const h = await createDaemonHarness({ ownRelayOnly: true })
    h.pairing.open(1)
    h.client.pair(1, parsePairingLink(h.getPairingLink()!)!, 'MacBookPro')

    await expect.poll(() => h.pairingStates.find((s) => s.state === 'added'), POLL).toBeTruthy()
    expect(h.delegatedCalls).toEqual([])
    expect(h.attachedCalls).toEqual([])
    expect(h.hosts.list()).toHaveLength(1)
  })

  it('存量已配对的未登录 daemon 重连时后台以 existing 模式静默补登，超额也不踢人', async () => {
    const h1 = await createDaemonHarness({ prePair: true })
    h1.client.start()
    await expect.poll(() => h1.hosts.list()[0]?.account, POLL).toBe('acc_alice')
    expect(h1.delegatedCalls).toEqual([{ info: DAEMON_INFO, mode: 'existing' }])
    expect(h1.hosts.list()[0]?.clientId).toBe('fam_daemon_1')

    // 即使 existing 模式返回 device_limit（如新账号或达到硬顶），也保持存量连接不断开
    const h2 = await createDaemonHarness({
      prePair: true,
      delegateAnswer: async () => ({
        ok: false,
        reason: 'device_limit',
        devices: 50,
        maxDevices: 5,
      }),
    })
    h2.client.start()
    await expect.poll(() => h2.delegatedCalls.length, POLL).toBe(1)
    expect(h2.client.list()[0]?.connection.state).toBe('online')
  })

  it('retries silent daemon backfill with exponential backoff after transient failures', async () => {
    let attempts = 0
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let markThirdStarted!: () => void
    const thirdStarted = new Promise<void>((resolve) => {
      markThirdStarted = resolve
    })
    let releaseThird!: () => void
    const thirdGate = new Promise<void>((resolve) => {
      releaseThird = resolve
    })

    const h = await createDaemonHarness({
      prePair: true,
      keepalive: { quietMs: 10_000_000, answerMs: 10_000_000 },
      delegateAnswer: async () => {
        attempts++
        if (attempts === 1) {
          markFirstStarted()
          await firstGate
          return { ok: false, reason: 'network' }
        }
        if (attempts === 2) return { ok: false, reason: 'failed' }
        markThirdStarted()
        await thirdGate
        return {
          ok: true,
          familyId: 'fam_daemon_retry',
          account: {
            id: 'acc_alice',
            email: 'alice@example.com',
            name: 'Alice',
            avatarUrl: null,
          },
          subscription: 'active',
          refreshToken: 'rt_delegated_retry',
        }
      },
    })

    try {
      h.client.start()
      await firstStarted
      expect(h.delegatedCalls).toHaveLength(1)
      expect(h.hosts.list()[0]?.account).toBeNull()

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      releaseFirst()
      await vi.advanceTimersByTimeAsync(0)

      // First retry waits 30_000 ms (DAEMON_BACKFILL_RETRY_MS[0]).
      await vi.advanceTimersByTimeAsync(29_999)
      expect(h.delegatedCalls).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(1)
      expect(h.delegatedCalls).toHaveLength(2)
      expect(h.hosts.list()[0]?.account).toBeNull()

      // Second retry waits 120_000 ms (DAEMON_BACKFILL_RETRY_MS[1]).
      await vi.advanceTimersByTimeAsync(119_999)
      expect(h.delegatedCalls).toHaveLength(2)

      await vi.advanceTimersByTimeAsync(1)
      await thirdStarted
      expect(h.delegatedCalls).toHaveLength(3)

      // Restore real timers before account.attach RPC completes over memoryTransports.
      vi.useRealTimers()
      releaseThird()

      await expect.poll(() => h.hosts.list()[0]?.account, POLL).toBe('acc_alice')
      expect(h.attachedCalls).toHaveLength(1)
      expect(h.hosts.list()[0]?.clientId).toBe('fam_daemon_retry')
    } finally {
      releaseFirst()
      releaseThird()
      vi.useRealTimers()
    }
  })
})
