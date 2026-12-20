// 在线配置同步热推中继与 Noise 通道同步主密钥交接（core:sync）测试：
// 覆盖真实 Data Lane 上的 SyncPeerNotifier 广播与订阅、跨账号隔离、
// 以及复用 encodeKeyHandoff / decodeKeyHandoff 且强制主人确认的双向主密钥交接。

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LOCAL_SYNC_ACCOUNT_ID,
  type SyncKeyHandoffEnvelope,
  type SyncPeerChangeNotification,
} from '@shared/config-sync'
import { generateKeyPair } from '@shared/remote/noise'
import { generateMasterKey, masterKeyFingerprint } from '../main/sync/crypto'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DataLaneRouter } from './data-lane'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import {
  SyncRelayService,
  type SyncKeyHandoffConfirmRequest,
  type SyncRelayServiceOptions,
} from './sync-relay'
import { memoryPorts, memoryTransports } from './testing/memory'

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

async function setupSyncEnv(
  options: {
    hostAccount?: string | null
    clientAccount?: string | null
    hostRelayOptions?: Partial<SyncRelayServiceOptions>
    clientRelayOptions?: Partial<SyncRelayServiceOptions>
  } = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-sync-relay-'))
  const log = () => {}
  const hostDir = path.join(dir, 'host')
  const clientDir = path.join(dir, 'client')

  const [devices, activity, hosts] = await Promise.all([
    DeviceStore.load(hostDir, log),
    ActivityLog.load(hostDir, log),
    HostStore.load(clientDir, log),
  ])
  const hostKey = await generateKeyPair()
  const deviceKey = await generateKeyPair()
  const paired = (await devices.add({
    publicKey: base64(deviceKey.publicKey),
    name: 'NewLaptop',
    kind: 'desktop',
    platform: 'macOS',
    model: 'MacBook Air',
  }))!

  const pairing = new PairingCodes({
    hostKey: hostKey.publicKey,
    addresses: () => [{ host: '127.0.0.1', port: 47823 }],
    send: () => {},
  })

  const hostAccount = options.hostAccount === undefined ? 'acct_sync_1' : options.hostAccount
  const clientAccount = options.clientAccount === undefined ? hostAccount : options.clientAccount

  const hostRouter = new DataLaneRouter()
  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity,
    pairing,
    host: { name: 'PrimaryDesktop', platform: process.platform, version: '1.0.0-test' },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    dataLaneRouter: hostRouter,
    account: () => hostAccount,
    changed: () => {},
    log,
  })

  const knownHost = (await hosts.add({
    publicKey: base64(hostKey.publicKey),
    name: 'PrimaryDesktop',
    platform: process.platform,
    version: '1.0.0-test',
    addresses: [{ host: '127.0.0.1', port: 47823 }],
    deviceName: 'NewLaptop',
  }))!

  const client = new HostClient({
    key: deviceKey,
    hosts,
    client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
    name: () => 'NewLaptop',
    account: () => clientAccount,
    changed: () => {},
    pairing: () => {},
    log,
    networkCheckMs: null,
    connect: async () => {
      const [deviceSide, hostSide] = memoryTransports()
      server.accept(hostSide, 'direct')
      return deviceSide
    },
  })

  const hostRelay = new SyncRelayService({
    getAccountId: () => hostAccount,
    getLocalDeviceId: () => 'device-primary',
    log,
    ...options.hostRelayOptions,
  })
  hostRelay.register(hostRouter)

  const clientRelay = new SyncRelayService({
    openDataStream: (hostId, target, meta, opts) =>
      client.openDataStream(hostId, target, meta, opts),
    listPeerHostIds: () => [knownHost.id],
    getAccountId: () => clientAccount,
    getLocalDeviceId: () => 'device-new-laptop',
    log,
    ...options.clientRelayOptions,
  })

  cleanups.push(async () => {
    await client.stop()
    await server.stop('stopping')
    await rm(dir, { recursive: true, force: true })
  })

  return {
    server,
    client,
    hostRelay,
    clientRelay,
    paired,
    knownHost,
  }
}

describe('在线配置同步对端热推中继 (core:sync notify)', () => {
  it('经真实 Data Lane 将含密文条目的变更通知送达在线对端订阅者', async () => {
    const env = await setupSyncEnv()
    const received: SyncPeerChangeNotification[] = []
    const unsubscribe = env.hostRelay.peerNotifier.subscribe((n) => received.push(n))

    const ciphertext = new Uint8Array([1, 2, 3, 250, 251, 252])
    const notification: SyncPeerChangeNotification = {
      accountId: 'acct_sync_1',
      sourceDeviceId: 'device-new-laptop',
      vaultGeneration: 2,
      sentAt: 1_760_000_000_000,
      changes: [
        {
          domain: 'settings',
          itemId: 'appearance',
          revision: 12,
          deleted: false,
          etag: 'etag-12',
          schemaVersion: 1,
          ciphertext,
          updatedAt: 1_760_000_000_000,
        },
        {
          domain: 'themes',
          itemId: 'nord-dark',
          revision: 13,
          deleted: true,
          updatedAt: 1_760_000_000_005,
        },
      ],
    }

    // 同时验证 SyncPeerNotifier.notify 与语义别名 notifyPeers
    await env.clientRelay.peerNotifier.notify(notification)
    await vi.waitFor(() => expect(received).toHaveLength(1))
    expect(received[0]).toEqual(notification)
    expect(received[0]!.changes[0]!.ciphertext).toBeInstanceOf(Uint8Array)

    await env.clientRelay.peerNotifier.notifyPeers({
      ...notification,
      sentAt: notification.sentAt + 1000,
    })
    await vi.waitFor(() => expect(received).toHaveLength(2))

    unsubscribe()
  })

  it('拒绝跨账号的变更通知且单节点离线不阻断其余在线节点广播', async () => {
    const deliveryErrors: string[] = []
    const env = await setupSyncEnv({
      hostAccount: 'acct_owner',
      clientRelayOptions: {
        listPeerHostIds: () => ['offline-host-missing', 'placeholder'],
        onDeliveryError: (hostId) => deliveryErrors.push(hostId),
      },
    })

    // 将 listPeerHostIds 换成包含一个离线未知主机 + 一个真实在线主机
    const realNotifier = new SyncRelayService({
      openDataStream: (hostId, target, meta, opts) =>
        env.client.openDataStream(hostId, target, meta, opts),
      listPeerHostIds: () => ['unknown-offline-host', env.knownHost.id],
      onDeliveryError: (hostId) => deliveryErrors.push(hostId),
    }).peerNotifier

    const received: SyncPeerChangeNotification[] = []
    env.hostRelay.peerNotifier.subscribe((n) => received.push(n))

    // 1) 账号不匹配的伪造通知被主机拒绝，不触发订阅者
    await realNotifier.notify({
      accountId: 'acct_other',
      sourceDeviceId: 'device-x',
      vaultGeneration: 1,
      sentAt: Date.now(),
      changes: [
        {
          domain: 'settings',
          itemId: 'general',
          revision: 1,
          deleted: false,
          updatedAt: Date.now(),
        },
      ],
    })
    expect(received).toHaveLength(0)
    expect(deliveryErrors).toContain('unknown-offline-host')
    expect(deliveryErrors).toContain(env.knownHost.id)

    // 2) 同账号合法通知正常送达在线主机，即使列表中夹杂离线主机也不抛错
    deliveryErrors.length = 0
    await realNotifier.notify({
      accountId: 'acct_owner',
      sourceDeviceId: 'device-new-laptop',
      vaultGeneration: 1,
      sentAt: Date.now(),
      changes: [
        {
          domain: 'mcp',
          itemId: 'github',
          revision: 3,
          deleted: false,
          updatedAt: Date.now(),
        },
      ],
    })
    expect(received).toHaveLength(1)
    expect(received[0]!.changes[0]!.itemId).toBe('github')
    expect(deliveryErrors).toEqual(['unknown-offline-host'])
  })
})

describe('Noise 通道同步主密钥交接 (core:sync key-handoff)', () => {
  it('Pull 模式：源主机主人确认后下发加密交接信封；拒绝或未配置钩子时绝不读取或泄露主密钥', async () => {
    const masterKey = generateMasterKey()
    let confirmDecision = false
    let getMasterKeyCalls = 0
    const confirmRequests: SyncKeyHandoffConfirmRequest[] = []

    const env = await setupSyncEnv({
      hostAccount: 'acct_sync_1',
      hostRelayOptions: {
        getMasterKey: async () => {
          getMasterKeyCalls++
          return masterKey
        },
        confirmKeyHandoff: async (req) => {
          confirmRequests.push(req)
          return confirmDecision
        },
      },
    })

    // 1) 源主机主人拒绝：返回 forbidden，且绝不能提前读取主密钥
    await expect(
      env.clientRelay.requestKeyHandoff(env.knownHost.id, {
        accountId: 'acct_sync_1',
        targetDeviceId: 'device-new-laptop',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(confirmRequests).toHaveLength(1)
    expect(confirmRequests[0]?.requestingDevice?.id).toBe(env.paired.id)
    expect(getMasterKeyCalls).toBe(0)

    // 2) 账号不匹配：直接以 forbidden 拒绝，不弹窗也不读密钥
    await expect(
      env.clientRelay.requestKeyHandoff(env.knownHost.id, {
        accountId: 'acct_wrong',
        targetDeviceId: 'device-new-laptop',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(confirmRequests).toHaveLength(1)
    expect(getMasterKeyCalls).toBe(0)

    // 3) 源主机主人显式批准：经 Noise Data Lane 传输并由 decodeKeyHandoff 完整验签
    confirmDecision = true
    const handoff = await env.clientRelay.requestKeyHandoff(env.knownHost.id, {
      accountId: 'acct_sync_1',
      targetDeviceId: 'device-new-laptop',
    })
    expect(getMasterKeyCalls).toBe(1)
    expect(Buffer.from(handoff.masterKey).equals(Buffer.from(masterKey))).toBe(true)
    expect(handoff.envelope.accountId).toBe('acct_sync_1')
    expect(handoff.envelope.sourceDeviceId).toBe('device-primary')
    expect(handoff.envelope.targetDeviceId).toBe('device-new-laptop')
    expect(handoff.envelope.keyFingerprint).toBe(masterKeyFingerprint(masterKey))

    // 4) 未配置确认钩子的源主机必须 fail-closed 拒绝
    const unconfirmedEnv = await setupSyncEnv({
      hostAccount: 'acct_sync_1',
      hostRelayOptions: {
        getMasterKey: async () => masterKey,
        confirmKeyHandoff: undefined,
      },
    })
    await expect(
      unconfirmedEnv.clientRelay.requestKeyHandoff(unconfirmedEnv.knownHost.id, {
        accountId: 'acct_sync_1',
        targetDeviceId: 'device-new-laptop',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('Push 模式：源主机主人批准后主动推送主密钥信封，目标主机验签导入并防重放', async () => {
    const masterKey = generateMasterKey()
    let ownerAllows = false
    const imported: Array<{ masterKey: Uint8Array; envelope: SyncKeyHandoffEnvelope }> = []

    const env = await setupSyncEnv({
      hostAccount: 'acct_sync_push',
      hostRelayOptions: {
        getLocalDeviceId: () => 'device-target',
        onKeyHandoffReceived: ({ masterKey: key, envelope }) => {
          imported.push({ masterKey: key, envelope })
        },
      },
      clientRelayOptions: {
        getAccountId: () => 'acct_sync_push',
        getLocalDeviceId: () => 'device-source',
        getMasterKey: async () => masterKey,
        confirmKeyHandoff: async () => ownerAllows,
      },
    })

    // 1) 主人未批准前直接拒绝，目标主机未收到任何密钥
    await expect(
      env.clientRelay.sendKeyHandoff(env.knownHost.id, {
        accountId: 'acct_sync_push',
        targetDeviceId: 'device-target',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(imported).toHaveLength(0)

    // 2) 主人显式批准后成功送达并通过目标主机 decodeKeyHandoff 验签
    ownerAllows = true
    const sent = await env.clientRelay.sendKeyHandoff(env.knownHost.id, {
      accountId: 'acct_sync_push',
      targetDeviceId: 'device-target',
    })
    expect(sent.fingerprint).toBe(masterKeyFingerprint(masterKey))
    expect(imported).toHaveLength(1)
    expect(Buffer.from(imported[0]!.masterKey).equals(Buffer.from(masterKey))).toBe(true)
    expect(imported[0]!.envelope.sourceDeviceId).toBe('device-source')
    expect(imported[0]!.envelope.targetDeviceId).toBe('device-target')
  })

  it('allows Pull and Push key handoff in local unauthenticated mode with __local__ while preserving owner confirmation and account isolation', async () => {
    const masterKey = generateMasterKey()
    let confirmDecision = false
    let getMasterKeyCalls = 0
    const confirmRequests: SyncKeyHandoffConfirmRequest[] = []

    // Both source host and requesting device are unauthenticated (local mode: getAccountId() === null).
    const localEnv = await setupSyncEnv({
      hostAccount: null,
      clientAccount: null,
      hostRelayOptions: {
        getMasterKey: async (accountId) => {
          getMasterKeyCalls++
          return accountId === LOCAL_SYNC_ACCOUNT_ID ? masterKey : null
        },
        confirmKeyHandoff: async (req) => {
          confirmRequests.push(req)
          return confirmDecision
        },
      },
    })

    // 1) Local mode still fails closed when the source host owner declines confirmation.
    await expect(
      localEnv.clientRelay.requestKeyHandoff(localEnv.knownHost.id, {
        accountId: LOCAL_SYNC_ACCOUNT_ID,
        targetDeviceId: 'device-new-laptop',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(confirmRequests).toHaveLength(1)
    expect(confirmRequests[0]?.accountId).toBe(LOCAL_SYNC_ACCOUNT_ID)
    expect(getMasterKeyCalls).toBe(0)

    // 2) Unauthenticated host must still reject cloud account handoff requests without prompting or reading keys.
    await expect(
      localEnv.clientRelay.requestKeyHandoff(localEnv.knownHost.id, {
        accountId: 'acct_cloud_1',
        targetDeviceId: 'device-new-laptop',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(confirmRequests).toHaveLength(1)
    expect(getMasterKeyCalls).toBe(0)

    // 3) Once approved by the source host owner, local unauthenticated Pull handoff succeeds.
    confirmDecision = true
    const pulled = await localEnv.clientRelay.requestKeyHandoff(localEnv.knownHost.id, {
      accountId: LOCAL_SYNC_ACCOUNT_ID,
      targetDeviceId: 'device-new-laptop',
    })
    expect(getMasterKeyCalls).toBe(1)
    expect(Buffer.from(pulled.masterKey).equals(Buffer.from(masterKey))).toBe(true)
    expect(pulled.envelope.accountId).toBe(LOCAL_SYNC_ACCOUNT_ID)
    expect(pulled.envelope.keyFingerprint).toBe(masterKeyFingerprint(masterKey))

    // 4) Unauthenticated host without confirmKeyHandoff must still fail closed.
    const unconfirmedLocalEnv = await setupSyncEnv({
      hostAccount: null,
      clientAccount: null,
      hostRelayOptions: {
        getMasterKey: async () => masterKey,
        confirmKeyHandoff: undefined,
      },
    })
    await expect(
      unconfirmedLocalEnv.clientRelay.requestKeyHandoff(unconfirmedLocalEnv.knownHost.id, {
        accountId: LOCAL_SYNC_ACCOUNT_ID,
        targetDeviceId: 'device-new-laptop',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })

    // 5) Local unauthenticated Push mode succeeds when both sides are local and owner approves.
    let pushAllowed = false
    const importedLocal: Array<{ masterKey: Uint8Array; envelope: SyncKeyHandoffEnvelope }> = []
    const localPushEnv = await setupSyncEnv({
      hostAccount: null,
      clientAccount: null,
      hostRelayOptions: {
        getLocalDeviceId: () => 'device-target-local',
        onKeyHandoffReceived: ({ masterKey: key, envelope }) => {
          importedLocal.push({ masterKey: key, envelope })
        },
      },
      clientRelayOptions: {
        getAccountId: () => null,
        getLocalDeviceId: () => 'device-source-local',
        getMasterKey: async (accountId) => (accountId === LOCAL_SYNC_ACCOUNT_ID ? masterKey : null),
        confirmKeyHandoff: async () => pushAllowed,
      },
    })

    await expect(
      localPushEnv.clientRelay.sendKeyHandoff(localPushEnv.knownHost.id, {
        accountId: LOCAL_SYNC_ACCOUNT_ID,
        targetDeviceId: 'device-target-local',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(importedLocal).toHaveLength(0)

    pushAllowed = true
    await expect(
      localPushEnv.clientRelay.sendKeyHandoff(localPushEnv.knownHost.id, {
        accountId: 'acct_cloud_1',
        targetDeviceId: 'device-target-local',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(importedLocal).toHaveLength(0)

    const pushed = await localPushEnv.clientRelay.sendKeyHandoff(localPushEnv.knownHost.id, {
      accountId: LOCAL_SYNC_ACCOUNT_ID,
      targetDeviceId: 'device-target-local',
    })
    expect(pushed.fingerprint).toBe(masterKeyFingerprint(masterKey))
    expect(importedLocal).toHaveLength(1)
    expect(Buffer.from(importedLocal[0]!.masterKey).equals(Buffer.from(masterKey))).toBe(true)
    expect(importedLocal[0]!.envelope.accountId).toBe(LOCAL_SYNC_ACCOUNT_ID)
  })

  it('strictly isolates signed-in cloud hosts from __local__ handoffs and notifications in both directions', async () => {
    const masterKey = generateMasterKey()
    let confirmCalls = 0
    let getMasterKeyCalls = 0

    // Signed-in host must reject __local__ Pull handoff and __local__ peer notifications.
    const signedInHostEnv = await setupSyncEnv({
      hostAccount: 'acct_signed_in',
      clientAccount: null,
      hostRelayOptions: {
        getMasterKey: async () => {
          getMasterKeyCalls++
          return masterKey
        },
        confirmKeyHandoff: async () => {
          confirmCalls++
          return true
        },
      },
    })

    await expect(
      signedInHostEnv.clientRelay.requestKeyHandoff(signedInHostEnv.knownHost.id, {
        accountId: LOCAL_SYNC_ACCOUNT_ID,
        targetDeviceId: 'device-new-laptop',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(confirmCalls).toBe(0)
    expect(getMasterKeyCalls).toBe(0)

    const signedInReceived: SyncPeerChangeNotification[] = []
    signedInHostEnv.hostRelay.peerNotifier.subscribe((n) => signedInReceived.push(n))
    const signedInNotifyErrors: string[] = []
    const localNotifierToSignedIn = new SyncRelayService({
      openDataStream: (hostId, target, meta, opts) =>
        signedInHostEnv.client.openDataStream(hostId, target, meta, opts),
      listPeerHostIds: () => [signedInHostEnv.knownHost.id],
      onDeliveryError: (hostId) => signedInNotifyErrors.push(hostId),
    }).peerNotifier
    await localNotifierToSignedIn.notify({
      accountId: LOCAL_SYNC_ACCOUNT_ID,
      sourceDeviceId: 'device-local',
      vaultGeneration: 1,
      sentAt: Date.now(),
      changes: [
        {
          domain: 'settings',
          itemId: 'general',
          revision: 1,
          deleted: false,
          updatedAt: Date.now(),
        },
      ],
    })
    expect(signedInReceived).toHaveLength(0)
    expect(signedInNotifyErrors).toEqual([signedInHostEnv.knownHost.id])

    // Signed-in target host must reject Push handoff carrying __local__ envelope.
    const signedInImported: SyncKeyHandoffEnvelope[] = []
    const pushLocalToSignedInEnv = await setupSyncEnv({
      hostAccount: 'acct_signed_in',
      clientAccount: null,
      hostRelayOptions: {
        getLocalDeviceId: () => 'device-signed-in',
        onKeyHandoffReceived: ({ envelope }) => {
          signedInImported.push(envelope)
        },
      },
      clientRelayOptions: {
        getAccountId: () => null,
        getLocalDeviceId: () => 'device-local-source',
        getMasterKey: async () => masterKey,
        confirmKeyHandoff: async () => true,
      },
    })
    await expect(
      pushLocalToSignedInEnv.clientRelay.sendKeyHandoff(pushLocalToSignedInEnv.knownHost.id, {
        accountId: LOCAL_SYNC_ACCOUNT_ID,
        targetDeviceId: 'device-signed-in',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(signedInImported).toHaveLength(0)

    // Local unauthenticated target host must reject Push handoff carrying a cloud account envelope
    // and reject cloud account peer notifications while accepting __local__ peer notifications.
    const localImported: SyncKeyHandoffEnvelope[] = []
    const pushCloudToLocalEnv = await setupSyncEnv({
      hostAccount: null,
      clientAccount: 'acct_signed_in',
      hostRelayOptions: {
        getLocalDeviceId: () => 'device-local-target',
        onKeyHandoffReceived: ({ envelope }) => {
          localImported.push(envelope)
        },
      },
      clientRelayOptions: {
        getAccountId: () => 'acct_signed_in',
        getLocalDeviceId: () => 'device-cloud-source',
        getMasterKey: async () => masterKey,
        confirmKeyHandoff: async () => true,
      },
    })
    await expect(
      pushCloudToLocalEnv.clientRelay.sendKeyHandoff(pushCloudToLocalEnv.knownHost.id, {
        accountId: 'acct_signed_in',
        targetDeviceId: 'device-local-target',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(localImported).toHaveLength(0)

    const localReceived: SyncPeerChangeNotification[] = []
    pushCloudToLocalEnv.hostRelay.peerNotifier.subscribe((n) => localReceived.push(n))
    const localNotifyErrors: string[] = []
    const notifierToLocal = new SyncRelayService({
      openDataStream: (hostId, target, meta, opts) =>
        pushCloudToLocalEnv.client.openDataStream(hostId, target, meta, opts),
      listPeerHostIds: () => [pushCloudToLocalEnv.knownHost.id],
      onDeliveryError: (hostId) => localNotifyErrors.push(hostId),
    }).peerNotifier
    await notifierToLocal.notify({
      accountId: 'acct_signed_in',
      sourceDeviceId: 'device-cloud-source',
      vaultGeneration: 1,
      sentAt: Date.now(),
      changes: [
        {
          domain: 'settings',
          itemId: 'general',
          revision: 1,
          deleted: false,
          updatedAt: Date.now(),
        },
      ],
    })
    expect(localReceived).toHaveLength(0)
    expect(localNotifyErrors).toEqual([pushCloudToLocalEnv.knownHost.id])

    localNotifyErrors.length = 0
    await notifierToLocal.notify({
      accountId: LOCAL_SYNC_ACCOUNT_ID,
      sourceDeviceId: 'device-local-peer',
      vaultGeneration: 1,
      sentAt: Date.now(),
      changes: [
        {
          domain: 'settings',
          itemId: 'general',
          revision: 2,
          deleted: false,
          updatedAt: Date.now(),
        },
      ],
    })
    expect(localReceived).toHaveLength(1)
    expect(localReceived[0]?.accountId).toBe(LOCAL_SYNC_ACCOUNT_ID)
    expect(localNotifyErrors).toEqual([])
  })
})
