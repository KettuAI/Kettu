// Headless Daemon Hosts Bot 跨机桥接单测：覆盖 runBotRemoteCall() 对全部 16 种 BotRemoteCall
// 分支的真实 DaemonHostPool 套接字路由、结果映射、错误处理，以及 session.summary 事件转发。

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotMoveBundle, BotRemoteCall } from '@shared/bots'
import type {
  HostToMain,
  MainToHost,
  MainToRemoteHost,
  RemoteHostToMain,
} from '@shared/host-control'
import type { PairedDevice } from '@shared/remote/device'
import { encodeRelayBytes } from '@shared/remote/relay'
import type { HostStatus } from '@shared/remote/hosts'
import { generateKeyPair } from '@shared/remote/noise'
import { LOAD_FEATURE, SESSION_SCOPE_FEATURE } from '@shared/remote/protocol'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import { connectPort } from '@shared/socket-port'
import { OwnRelayCapabilities } from '../main/webhook-route'
import type { DaemonHostPool } from './host-pool'
import { Hosts } from './hosts'

const HOST_ONLINE = '0123456789abcdef0123456789abcdef'
const HOST_OFFLINE = 'fedcba9876543210fedcba9876543210'

interface HostsTestView {
  hostPool: DaemonHostPool
  agent: {
    post(message: MainToHost): boolean
    ready(): Promise<void>
  }
  remote: {
    start(): void
    post(message: MainToRemoteHost): boolean
  }
  receive(message: HostToMain): void
  receiveRemote(message: RemoteHostToMain): void
}

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

function makeRemoteHost(
  id: string,
  name: string,
  state: 'online' | 'offline',
  features: string[] = [LOAD_FEATURE, SESSION_SCOPE_FEATURE],
): HostStatus {
  return {
    id,
    publicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    name,
    platform: 'darwin',
    version: '0.1.55',
    addresses: [],
    deviceName: 'daemon-box',
    addedAt: 1_700_000_000_000,
    lastOnlineAt: state === 'online' ? 1_700_000_000_000 : null,
    removed: false,
    connection:
      state === 'online'
        ? { state: 'online', relay: 'https://relay.kettu.sh', features }
        : { state: 'offline' },
  }
}

function makeDaemonHosts(accessToken?: () => Promise<string | null>): Hosts {
  return new Hosts({
    bundleDir: '/nonexistent/bundle',
    dataPath: '/nonexistent/data',
    version: '0.1.55',
    systemLocale: 'en',
    settings: () => DEFAULT_SETTINGS,
    marketKeys: () => ({ values: {}, oauth: {}, agentEnv: {}, pluginSecrets: {} }),
    marketAccount: () => null,
    privateKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    relayKey: null,
    accessKey: () => null,
    newIdentity: async () => 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    newRelayKey: async () => 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    relayUrl: 'https://relay.kettu.sh',
    pushUrl: 'https://push.kettu.sh',
    signedIn: () => true,
    hostName: 'wsl-daemon',
    env: {},
    sshPort: null,
    ...(accessToken ? { accessToken } : {}),
  })
}

const sampleMoveBundle: BotMoveBundle = {
  toHostId: HOST_ONLINE,
  bot: {
    id: 'bot-daemon-move',
    name: 'Daemon Bot',
    handle: 'daemon-bot',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'cyan' },
    agentId: 'codex',
    model: null,
    effort: null,
    grants: [],
    limits: {
      maxConcurrent: null,
      maxDaily: null,
      timeLimitMinutes: null,
      maxUnattendedRounds: null,
    },
    paused: false,
    mainSessionId: null,
    chats: [],
    unread: false,
    createdAt: 100,
    updatedAt: 200,
  },
  roleMarkdown: '# Daemon Bot',
  avatar: null,
  memory: [],
  workspace: [],
  requests: [],
}

describe('Daemon Hosts.runBotRemoteCall', () => {
  it('经由 DaemonHostPool 完整路由全部 16 种 BotRemoteCall，包含 7 种跨机权限与控制分支及 from 透传', async () => {
    const hosts = makeDaemonHosts(async () => 'daemon-access-token')
    const internal = hosts as unknown as HostsTestView
    const socketPath = await internal.hostPool.start()
    cleanups.push(() => internal.hostPool.stop())

    const remote = await connectPort(socketPath)
    cleanups.push(() => remote.close())

    const received: { method: string; params: unknown }[] = []
    remote.onMessage((raw) => {
      const msg = raw as { type?: string; id?: number; method?: string; params?: unknown }
      if (msg.type !== 'request' || typeof msg.id !== 'number' || !msg.method) return
      received.push({ method: msg.method, params: msg.params })
      switch (msg.method) {
        case 'projects.list':
          remote.send({
            type: 'response',
            id: msg.id,
            result: [{ path: '/Users/dev/repo', name: 'repo', missing: false }],
          })
          return
        case 'agents.list':
          remote.send({
            type: 'response',
            id: msg.id,
            result: [
              {
                id: 'codex',
                name: 'Codex',
                state: 'ready',
                disabled: false,
                uninstalled: false,
                kettuServer: { runs: true },
                capabilities: { mcpHttp: true },
              },
            ],
          })
          return
        case 'sessions.list':
          remote.send({
            type: 'response',
            id: msg.id,
            result: [
              {
                id: 'work-remote-1',
                status: 'awaiting_permission',
                permissionCount: 1,
                origin: 'bot_work',
                archivedAt: null,
                workPending: false,
                lastTurn: { endedAt: 999, reason: 'end_turn', error: null },
              },
            ],
          })
          return
        case 'sessions.create':
          remote.send({
            type: 'response',
            id: msg.id,
            result: { id: 'work-remote-created', branch: 'bot/patch' },
          })
          return
        case 'bots.checkFolder':
          remote.send({
            type: 'response',
            id: msg.id,
            result: { ok: true, path: '/Users/dev/repo', name: 'repo' },
          })
          return
        case 'sessions.toolSend':
        case 'sessions.toolArchive':
        case 'sessions.deleteBotWork':
        case 'bots.detachSession':
        case 'sessions.toolStop':
        case 'bots.moveIn':
          remote.send({ type: 'response', id: msg.id, result: null })
          return
        case 'sessions.snapshot':
          remote.send({
            type: 'response',
            id: msg.id,
            result: { entries: [{ kind: 'agent', markdown: 'Remote agent answer' }] },
          })
          return
        case 'sessions.requests':
          remote.send({
            type: 'response',
            id: msg.id,
            result: {
              entries: [
                {
                  kind: 'tool',
                  id: 'tool-entry-1',
                  tool: 'bash',
                  permission: {
                    requestId: 'perm-req-1',
                    options: [{ id: 'allow-once', kind: 'allow_once', name: 'Allow' }],
                  },
                },
              ],
            },
          })
          return
        case 'sessions.toolRespondPermission':
          remote.send({
            type: 'response',
            id: msg.id,
            result: { permissionResult: { optionId: 'allow-once', kind: 'allow_once' } },
          })
          return
        case 'sessions.copyBotWork':
          remote.send({
            type: 'response',
            id: msg.id,
            result: { session: { id: 'work-copy-1', title: 'User Copy' } },
          })
          return
        case 'sessions.botWorkDelivery':
          remote.send({
            type: 'response',
            id: msg.id,
            result: { result: 'removed' },
          })
          return
        default:
          remote.send({
            type: 'error',
            id: msg.id,
            error: { code: 'unknown_method', message: `Unknown method ${msg.method}` },
          })
      }
    })

    // 同步远端主机清单并建立主协议端口握手
    internal.receiveRemote({
      type: 'remote-host:hosts',
      hosts: [
        makeRemoteHost(HOST_ONLINE, 'Studio Mac', 'online'),
        makeRemoteHost(HOST_OFFLINE, 'Sleepy Mac', 'offline'),
      ],
    })
    remote.send({ type: 'daemon-host:connect', hostId: HOST_ONLINE })
    await vi.waitFor(() => expect(internal.hostPool.openHosts()).toEqual([HOST_ONLINE]))

    const allCalls: Record<BotRemoteCall['kind'], BotRemoteCall> = {
      account_context: { kind: 'account_context' },
      list_targets: { kind: 'list_targets' },
      dispatch_session: {
        kind: 'dispatch_session',
        hostId: HOST_ONLINE,
        projectPath: '/Users/dev/repo',
        agentId: 'codex',
        prompt: 'Run tests',
        title: 'Run tests',
        scope: { level: 'commands', web: true },
        worktree: true,
        bot: {
          botId: 'bot-1',
          role: 'work',
          requestId: 'req-1',
          homeHostId: null,
          botName: 'Ops',
          botHandle: 'ops',
          sourceKind: 'main',
        },
      },
      check_folder: { kind: 'check_folder', hostId: HOST_ONLINE, path: '/Users/dev/repo' },
      send_session: {
        kind: 'send_session',
        hostId: HOST_ONLINE,
        sessionId: 'work-remote-1',
        text: 'Resume task',
        from: { sessionId: 'bot-main-1', title: 'Ops' },
      },
      archive_session: {
        kind: 'archive_session',
        hostId: HOST_ONLINE,
        sessionId: 'work-remote-1',
      },
      delete_session: {
        kind: 'delete_session',
        hostId: HOST_ONLINE,
        sessionId: 'work-remote-1',
      },
      detach_session: {
        kind: 'detach_session',
        hostId: HOST_ONLINE,
        sessionId: 'work-remote-1',
      },
      stop_session: {
        kind: 'stop_session',
        hostId: HOST_ONLINE,
        sessionId: 'work-remote-1',
      },
      read_session_reply: {
        kind: 'read_session_reply',
        hostId: HOST_ONLINE,
        sessionId: 'work-remote-1',
      },
      read_work_requests: {
        kind: 'read_work_requests',
        hostId: HOST_ONLINE,
        sessionId: 'work-remote-1',
      },
      respond_permission: {
        kind: 'respond_permission',
        hostId: HOST_ONLINE,
        sessionId: 'work-remote-1',
        requestId: 'perm-req-1',
        answer: { optionId: 'allow-once' },
      },
      copy_work_session: {
        kind: 'copy_work_session',
        hostId: HOST_ONLINE,
        sessionId: 'work-remote-1',
      },
      session_state: {
        kind: 'session_state',
        hostId: HOST_ONLINE,
        sessionId: 'work-remote-1',
      },
      move_bot: {
        kind: 'move_bot',
        hostId: HOST_ONLINE,
        bundle: sampleMoveBundle,
      },
      work_delivery: {
        kind: 'work_delivery',
        hostId: HOST_ONLINE,
        sessionId: 'work-remote-1',
        op: 'clean',
        why: 'merged',
      },
    }

    const kinds = Object.keys(allCalls) as BotRemoteCall['kind'][]
    expect(kinds).toHaveLength(16)

    for (const kind of kinds) {
      const answer = await hosts.runBotRemoteCall(allCalls[kind])
      expect(answer.ok, `Daemon runBotRemoteCall(${kind}) 应成功`).toBe(true)
    }

    // 重点断言此前缺失的 7 种分支及对齐后的 send_session / archive_session 行为
    const stateRes = await hosts.runBotRemoteCall(allCalls.session_state)
    expect(stateRes).toEqual({
      ok: true,
      data: {
        status: 'awaiting_permission',
        permissionCount: 1,
        error: null,
        lastTurnEndedAt: 999,
        lastTurnReason: 'end_turn',
        workPending: false,
      },
    })

    const reqRes = await hosts.runBotRemoteCall(allCalls.read_work_requests)
    expect(reqRes).toMatchObject({
      ok: true,
      data: [{ kind: 'tool', id: 'tool-entry-1', permission: { requestId: 'perm-req-1' } }],
    })

    const permRes = await hosts.runBotRemoteCall(allCalls.respond_permission)
    expect(permRes).toEqual({
      ok: true,
      data: { permissionResult: { optionId: 'allow-once', kind: 'allow_once' } },
    })

    const copyRes = await hosts.runBotRemoteCall(allCalls.copy_work_session)
    expect(copyRes).toEqual({
      ok: true,
      data: { id: 'work-copy-1', title: 'User Copy' },
    })

    const deliveryRes = await hosts.runBotRemoteCall(allCalls.work_delivery)
    expect(deliveryRes).toEqual({
      ok: true,
      data: { result: 'removed' },
    })

    expect(received.find((r) => r.method === 'sessions.toolSend')?.params).toEqual({
      sessionId: 'work-remote-1',
      text: 'Resume task',
      from: { sessionId: 'bot-main-1', title: 'Ops' },
      now: false,
    })
    expect(received.find((r) => r.method === 'sessions.toolArchive')?.params).toEqual({
      sessionId: 'work-remote-1',
      subSessions: true,
    })
    expect(received.find((r) => r.method === 'sessions.toolStop')?.params).toEqual({
      sessionId: 'work-remote-1',
      cascade: true,
    })
    expect(received.find((r) => r.method === 'bots.moveIn')?.params).toEqual(sampleMoveBundle)
    expect(received.find((r) => r.method === 'sessions.botWorkDelivery')?.params).toEqual({
      sessionId: 'work-remote-1',
      op: 'clean',
      why: 'merged',
    })

    const accountRes = await hosts.runBotRemoteCall(allCalls.account_context)
    expect(accountRes).toEqual({
      ok: true,
      data: { hostId: 'wsl-daemon', accessToken: 'daemon-access-token' },
    })

    // 离线主机调用返回 code: 'offline'
    const offlineRes = await hosts.runBotRemoteCall({
      kind: 'session_state',
      hostId: HOST_OFFLINE,
      sessionId: 'work-remote-1',
    })
    expect(offlineRes).toEqual({
      ok: false,
      code: 'offline',
      message: `Host ${HOST_OFFLINE} is offline.`,
    })
  })

  it('在线主机 RPC 报错时返回 code: failed 与真实错误消息，同时支持 host:bot-remote-call 与 deliveryAt 事件转发', async () => {
    const hosts = makeDaemonHosts()
    const internal = hosts as unknown as HostsTestView
    const socketPath = await internal.hostPool.start()
    cleanups.push(() => internal.hostPool.stop())

    const remote = await connectPort(socketPath)
    cleanups.push(() => remote.close())

    remote.onMessage((raw) => {
      const msg = raw as { type?: string; id?: number; method?: string }
      if (msg.type !== 'request' || typeof msg.id !== 'number') return
      if (msg.method === 'sessions.requests') {
        remote.send({
          type: 'error',
          id: msg.id,
          error: { code: 'internal', message: 'Remote permission store busy' },
        })
        return
      }
      if (msg.method === 'sessions.list') {
        remote.send({ type: 'response', id: msg.id, result: [] })
        return
      }
    })

    internal.receiveRemote({
      type: 'remote-host:hosts',
      hosts: [makeRemoteHost(HOST_ONLINE, 'Studio Mac', 'online')],
    })
    remote.send({ type: 'daemon-host:connect', hostId: HOST_ONLINE })
    await vi.waitFor(() => expect(internal.hostPool.openHosts()).toEqual([HOST_ONLINE]))

    // 1. 远端在线主机抛 PortError(internal) 时，返回 failed 且透出真实错误而非 [object Object]
    const errRes = await hosts.runBotRemoteCall({
      kind: 'read_work_requests',
      hostId: HOST_ONLINE,
      sessionId: 'work-1',
    })
    expect(errRes).toEqual({
      ok: false,
      code: 'failed',
      message: 'Remote permission store busy',
    })

    // 2. 通过 agent-host IPC 触发 host:bot-remote-call，回传 bot-remote-result
    const posted: MainToHost[] = []
    vi.spyOn(internal.agent, 'post').mockImplementation((msg) => {
      posted.push(msg)
      return true
    })

    internal.receive({
      type: 'host:bot-remote-call',
      callId: 42,
      call: { kind: 'session_state', hostId: HOST_ONLINE, sessionId: 'missing-id' },
    })
    await vi.waitFor(() =>
      expect(posted).toContainEqual({
        type: 'bot-remote-result',
        callId: 42,
        answer: { ok: false, code: 'not_found', message: 'Session not found.' },
      }),
    )

    // 2.5 无头 daemon 收到 host:open-browser 时安全回复 open-browser-result { ok: false }
    internal.receive({
      type: 'host:open-browser',
      callId: 43,
      url: 'https://auth.example.com/authorize',
    })
    await vi.waitFor(() =>
      expect(posted).toContainEqual({
        type: 'open-browser-result',
        callId: 43,
        ok: false,
      }),
    )

    // 3. 远端 session.summary 事件转发到 agent-host 时保留 botDeliveryAt -> deliveryAt
    internal.receive({ type: 'host:bot-remote-events', needed: true })
    remote.send({
      type: 'event',
      event: {
        type: 'session.summary',
        summary: {
          id: 'work-remote-1',
          status: 'awaiting_permission',
          permissionCount: 1,
          title: 'Deploy check',
          branch: 'bot/deploy',
          archivedAt: null,
          workPending: false,
          lastTurn: { endedAt: 1234, reason: 'end_turn', error: null },
          botDeliveryAt: 5678,
        },
      },
    })
    await vi.waitFor(() =>
      expect(posted).toContainEqual({
        type: 'host:bot-remote-event',
        event: {
          kind: 'session_update',
          hostId: HOST_ONLINE,
          sessionId: 'work-remote-1',
          status: 'awaiting_permission',
          permissionCount: 1,
          error: null,
          title: 'Deploy check',
          branch: 'bot/deploy',
          archivedAt: null,
          workPending: false,
          lastTurnEndedAt: 1234,
          lastTurnReason: 'end_turn',
          deliveryAt: 5678,
        },
      }),
    )
  })
})

describe('Daemon Hosts own-relay startup & on-demand capability probing (#4949)', () => {
  function makeOwnRelayHosts(options: {
    fetchInfo: (url: string, pin?: string) => Promise<unknown>
    ownRelayCapsChanged?: () => void
    accessKey?: string | null
  }): Hosts {
    const settings: SettingsFile = {
      ...DEFAULT_SETTINGS,
      remote: {
        ...DEFAULT_SETTINGS.remote,
        relay: false,
        ownRelayEnabled: true,
        ownRelay: { url: 'https://relay.example.com', pin: null },
      },
    }
    return new Hosts({
      bundleDir: '/nonexistent/bundle',
      dataPath: '/nonexistent/data',
      version: '0.1.61',
      systemLocale: 'en',
      settings: () => settings,
      marketKeys: () => ({ values: {}, oauth: {}, agentEnv: {}, pluginSecrets: {} }),
      marketAccount: () => null,
      privateKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      relayKey: null,
      accessKey: () => (options.accessKey === undefined ? 'krk_daemon_secret' : options.accessKey),
      newIdentity: async () => 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      newRelayKey: async () => 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      relayUrl: 'https://relay.kettu.sh',
      pushUrl: 'https://push.kettu.sh',
      signedIn: () => false,
      hostName: 'linux-daemon',
      env: {},
      sshPort: null,
      ownRelayCaps: new OwnRelayCapabilities(options.fetchInfo),
      ...(options.ownRelayCapsChanged ? { ownRelayCapsChanged: options.ownRelayCapsChanged } : {}),
    })
  }

  it('start() 立即探测自建中继能力并向 agent-host 推送 webhookRoute，同时通知云同步刷新', async () => {
    const fetchInfo = vi.fn(async () => ({
      relay: 'kettu',
      protocol: 1,
      version: '0.1.6',
      features: ['access-key', 'hosts', 'drain', 'webhooks', 'sync', 'web'],
    }))
    const capsChanged = vi.fn()
    const hosts = makeOwnRelayHosts({ fetchInfo, ownRelayCapsChanged: capsChanged })
    const internal = hosts as unknown as HostsTestView

    const posted: MainToHost[] = []
    vi.spyOn(internal.agent, 'ready').mockResolvedValue(undefined)
    vi.spyOn(internal.remote, 'start').mockImplementation(() => {})
    vi.spyOn(internal.agent, 'post').mockImplementation((msg) => {
      posted.push(msg)
      return true
    })

    hosts.start()

    await vi.waitFor(() => {
      expect(fetchInfo).toHaveBeenCalledTimes(1)
      expect(fetchInfo).toHaveBeenCalledWith('https://relay.example.com/v1', undefined)
      expect(capsChanged).toHaveBeenCalledTimes(1)
    })

    expect(hosts.ownRelayFeatures('https://relay.example.com', null)).toEqual([
      'access-key',
      'hosts',
      'drain',
      'webhooks',
      'sync',
      'web',
    ])
    const settingsPush = posted.find(
      (msg): msg is Extract<MainToHost, { type: 'host:settings' }> => msg.type === 'host:settings',
    )
    expect(settingsPush?.settings.webhookRoute).toEqual({
      mode: 'own-relay',
      baseUrl: 'https://relay.example.com/hooks/',
      unavailable: null,
    })
  })

  it('启动探测失败后，ensureOwnRelayCapabilities() 按需幂等重探并推送更新后的自建中继能力', async () => {
    let attempt = 0
    const fetchInfo = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) return null
      return {
        relay: 'kettu',
        protocol: 1,
        version: '0.1.6',
        features: ['access-key', 'webhooks', 'sync'],
      }
    })
    const hosts = makeOwnRelayHosts({ fetchInfo })
    const internal = hosts as unknown as HostsTestView

    const posted: MainToHost[] = []
    vi.spyOn(internal.agent, 'ready').mockResolvedValue(undefined)
    vi.spyOn(internal.remote, 'start').mockImplementation(() => {})
    vi.spyOn(internal.agent, 'post').mockImplementation((msg) => {
      posted.push(msg)
      return true
    })

    hosts.start()
    await vi.waitFor(() => expect(fetchInfo).toHaveBeenCalledTimes(1))
    expect(hosts.ownRelayFeatures('https://relay.example.com', null)).toBeNull()

    posted.length = 0
    const [a, b] = await Promise.all([
      hosts.ensureOwnRelayCapabilities(500),
      hosts.ensureOwnRelayCapabilities(500),
    ])
    expect(fetchInfo).toHaveBeenCalledTimes(2)
    expect(a).toEqual(['access-key', 'webhooks', 'sync'])
    expect(b).toEqual(['access-key', 'webhooks', 'sync'])

    const settingsPush = posted.find(
      (msg): msg is Extract<MainToHost, { type: 'host:settings' }> => msg.type === 'host:settings',
    )
    expect(settingsPush?.settings.webhookRoute).toEqual({
      mode: 'own-relay',
      baseUrl: 'https://relay.example.com/hooks/',
      unavailable: null,
    })
  })
})

describe('Daemon Hosts device rename and discovery approval (#4978)', () => {
  const sampleDevice = (
    id: string,
    name: string,
    publicKey = 'A'.repeat(43) + '=',
  ): PairedDevice => ({
    id,
    publicKey,
    name,
    kind: 'desktop',
    platform: 'macOS 26.1',
    model: 'MacBook Pro',
    addedAt: 1_700_000_000_000,
    lastConnectedAt: 1_700_000_000_100,
    account: 'acc_1',
  })

  const statusWith = (devices: PairedDevice[]): RemoteHostToMain => ({
    type: 'remote-host:status',
    status: {
      publicKey: 'A'.repeat(43) + '=',
      plainTextKey: true,
      devices,
      online: devices.map((d) => d.id),
      refused: 0,
      direct: { state: 'off' },
      relays: [],
    },
  })

  it('awaits remote-host persistence before resolving renameDevice and reports failures', async () => {
    const hosts = makeDaemonHosts()
    const internal = hosts as unknown as HostsTestView
    const deviceId = '0123456789abcdef0123456789abcdef'
    internal.receiveRemote(statusWith([sampleDevice(deviceId, 'Old Name')]))

    const posted: MainToRemoteHost[] = []
    vi.spyOn(internal.remote, 'post').mockImplementation((msg) => {
      posted.push(msg)
      return true
    })

    let settled = false
    const pending = Promise.resolve(hosts.renameDevice(deviceId, 'New Name')).then((result) => {
      settled = true
      return result
    })
    await Promise.resolve()
    // Must not resolve synchronously before remote-host confirms persistence.
    expect(settled).toBe(false)

    const renameMessage = posted.find(
      (msg): msg is Extract<MainToRemoteHost, { type: 'remote-host:rename-device' }> =>
        msg.type === 'remote-host:rename-device',
    )
    expect(renameMessage).toMatchObject({ id: deviceId, name: 'New Name' })
    const requestId = renameMessage?.requestId
    expect(typeof requestId).toBe('number')

    // remote-host sends updated status ahead of the rename confirmation reply.
    internal.receiveRemote(statusWith([sampleDevice(deviceId, 'New Name')]))
    internal.receiveRemote({
      type: 'remote-host:device-renamed',
      requestId: requestId!,
      renamed: true,
    })

    await expect(pending).resolves.toBe(true)
    expect(hosts.remoteAccess().devices[0]?.name).toBe('New Name')

    // When remote-host rejects the rename, renameDevice resolves to false instead of false-positive true.
    posted.length = 0
    const failed = hosts.renameDevice(deviceId, 'Rejected Name')
    const second = posted.find(
      (msg): msg is Extract<MainToRemoteHost, { type: 'remote-host:rename-device' }> =>
        msg.type === 'remote-host:rename-device',
    )
    internal.receiveRemote({
      type: 'remote-host:device-renamed',
      requestId: second!.requestId!,
      renamed: false,
    })
    await expect(failed).resolves.toBe(false)
  })

  it('tracks the updated approved name across repeated answerDiscovery calls and waits for new name in addDevice', async () => {
    const hosts = makeDaemonHosts()
    const internal = hosts as unknown as HostsTestView
    const posted: MainToRemoteHost[] = []
    vi.spyOn(internal.remote, 'post').mockImplementation((msg) => {
      posted.push(msg)
      if (msg.type === 'remote-host:discovery-answer') {
        queueMicrotask(() => {
          internal.receiveRemote({
            type: 'remote-host:discovery-answer',
            requestId: msg.requestId,
            counted: true,
          })
        })
      }
      return true
    })

    const nonce = encodeRelayBytes(new Uint8Array(32).fill(7))
    internal.receiveRemote({
      type: 'remote-host:discovery',
      event: {
        requestId: 7,
        request: {
          state: 'confirm',
          code: '123456',
          startedAt: 1,
          expiresAt: 60_000,
          deviceConfirmed: false,
          transcript: { hash: nonce, hostNonce: nonce, deviceNonce: nonce },
          device: {
            name: 'MacBook',
            model: 'MacBook Pro',
            kind: 'desktop',
            platform: 'macOS 26.1',
            known: false,
          },
        },
      },
    })

    await expect(hosts.answerDiscovery(7, true, 'Mistyped')).resolves.toBe(true)
    expect(hosts.discoveryAdded()).toBe(true)
    expect(hosts.discoveryAddedName()).toBe('Mistyped')

    await expect(hosts.answerDiscovery(7, true, 'Corrected')).resolves.toBe(true)
    expect(hosts.discoveryAdded()).toBe(true)
    expect(hosts.discoveryAddedName()).toBe('Corrected')

    // Re-adding an already-paired device id under a new name must wait until remoteStatus reflects the new name.
    const key = await generateKeyPair()
    const publicKey = Buffer.from(key.publicKey).toString('base64')
    const { deviceId: computeDeviceId } = await import('@shared/remote/device')
    const id = await computeDeviceId(key.publicKey)
    internal.receiveRemote(statusWith([sampleDevice(id, 'Old SSH Name', publicKey)]))

    let addDone = false
    const adding = hosts
      .addDevice({
        publicKey,
        name: 'New SSH Name',
        kind: 'desktop',
        platform: 'macOS 26.1',
        model: 'MacBook Pro',
      })
      .then(() => {
        addDone = true
      })

    // Wait until addDevice posts remote-host:add-device before simulating remote-host status replies.
    await vi.waitFor(() => {
      expect(posted.some((msg) => msg.type === 'remote-host:add-device')).toBe(true)
    })

    // Unrelated status with the old name must not resolve addDevice early.
    internal.receiveRemote(statusWith([sampleDevice(id, 'Old SSH Name', publicKey)]))
    await Promise.resolve()
    expect(addDone).toBe(false)

    internal.receiveRemote(statusWith([sampleDevice(id, 'New SSH Name', publicKey)]))
    await adding
    expect(addDone).toBe(true)
  })
})
