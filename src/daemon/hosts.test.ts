// Headless Daemon Hosts Bot 跨机桥接单测：覆盖 runBotRemoteCall() 对全部 16 种 BotRemoteCall
// 分支的真实 DaemonHostPool 套接字路由、结果映射、错误处理，以及 session.summary 事件转发。

import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotMoveBundle, BotRemoteCall } from '@shared/bots'
import {
  DEVICE_CALL_TIMEOUT_MS,
  type DeviceCall,
  type DeviceCallAnswer,
} from '@shared/device-agent'
import type {
  DeviceHostToMain,
  HostToMain,
  MainToDeviceHost,
  MainToHost,
  MainToRemoteHost,
  MainToTerminalHost,
  RemoteHostToMain,
  TerminalHostToMain,
} from '@shared/host-control'
import type { PairedDevice } from '@shared/remote/device'
import { encodeRelayBytes } from '@shared/remote/relay'
import type { HostStatus } from '@shared/remote/hosts'
import { generateKeyPair } from '@shared/remote/noise'
import { LOAD_FEATURE, SESSION_SCOPE_FEATURE } from '@shared/remote/protocol'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import { connectPort } from '@shared/socket-port'
import {
  TERMINAL_CALL_TIMEOUT_MS,
  type TerminalCall,
  type TerminalCallAnswer,
} from '@shared/terminal-agent'
import { t } from '../main/i18n'
import { OwnRelayCapabilities } from '../main/webhook-route'
import type { ForkedHost } from './forked-host'
import type { DaemonHostPool } from './host-pool'
import { Hosts, type HostsOptions } from './hosts'

const HOST_ONLINE = '0123456789abcdef0123456789abcdef'
const HOST_OFFLINE = 'fedcba9876543210fedcba9876543210'

interface HostsTestView {
  hostPool: DaemonHostPool
  agent: ForkedHost<MainToHost, HostToMain>
  terminal: ForkedHost<MainToTerminalHost, TerminalHostToMain>
  deviceHost: ForkedHost<MainToDeviceHost, DeviceHostToMain>
  remote: {
    start(): void
    post(message: MainToRemoteHost): boolean
  }
  terminalCalls: Map<number, unknown>
  deviceCalls: Map<number, unknown>
  terminalBusyRequests: Map<number, unknown>
  receive(message: HostToMain): void
  receiveRemote(message: RemoteHostToMain): void
  terminalExited(): void
  deviceHostExited(): void
  agentExited(clean: boolean): void
}

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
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

function makeDaemonHosts(
  accessToken?: () => Promise<string | null>,
  overrides: Partial<HostsOptions> = {},
): Hosts {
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
    ...overrides,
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
        case 'sessions.checkSend':
          remote.send({ type: 'response', id: msg.id, result: { sent: true } })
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
        case 'bots.list':
          remote.send({
            type: 'response',
            id: msg.id,
            result: { bots: [], requests: [], channels: [] },
          })
          return
        case 'bots.agentHandoff':
          remote.send({
            type: 'response',
            id: msg.id,
            result: {
              handoffId: 'ho-remote-1',
              botId: 'bot-1',
              botName: 'Helper',
              botHandle: 'helper',
              botSessionId: 'remote-ho-sess-1',
            },
          })
          return
        case 'bots.agentHandoffResult':
          remote.send({
            type: 'response',
            id: msg.id,
            result: { found: true, status: 'running', botSessionId: 'remote-ho-sess-1' },
          })
          return
        case 'bots.agentHandoffFollowUp':
          remote.send({
            type: 'response',
            id: msg.id,
            result: { delivered: 'sent' },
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
        { ...makeRemoteHost(HOST_ONLINE, 'Studio Mac', 'online'), version: '0.1.109' },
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
      check_send: {
        kind: 'check_send',
        hostId: HOST_ONLINE,
        sessionId: 'work-remote-1',
        requestId: 'send-1',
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
      find_request_session: {
        kind: 'find_request_session',
        hostId: HOST_ONLINE,
        botId: 'bot-1',
        requestId: 'req-1',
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
      list_remote_bots: { kind: 'list_remote_bots' },
      agent_handoff: {
        kind: 'agent_handoff',
        hostId: HOST_ONLINE,
        payload: {
          botId: 'bot-1',
          sourceSessionId: 'sess-a',
          sourceHostId: 'host-a',
          text: 'Take over',
          callerLevel: 'commands',
          origin: 'owner',
          chain: [],
          fromBotId: null,
        },
      },
      read_remote_handoff: {
        kind: 'read_remote_handoff',
        hostId: HOST_ONLINE,
        handoffId: 'ho-remote-1',
      },
      agent_handoff_follow_up: {
        kind: 'agent_handoff_follow_up',
        hostId: HOST_ONLINE,
        payload: {
          handoffId: 'ho-remote-1',
          sourceSessionId: 'sess-a',
          text: 'Follow up',
          now: false,
        },
      },
    }

    const kinds = Object.keys(allCalls) as BotRemoteCall['kind'][]
    expect(kinds).toHaveLength(22)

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
        model: null,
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
          agentId: 'codex',
          model: 'gpt-a',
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
          agentId: 'codex',
          model: 'gpt-a',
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

describe('Daemon Hosts terminal-host and device-host exit cleanup and call timeouts (#7603)', () => {
  interface ForkedHostTestView<ToChild, FromChild extends { type: string }> {
    child: FakeForkedChild | null
    status: string
    spawn(): Promise<void>
    receive(child: unknown, message: FromChild): void
    handleExit(child: unknown, detail: string): void
    post(message: ToChild): boolean
  }

  class FakeForkedChild extends EventEmitter {
    connected = true
    readonly sent: unknown[] = []
    sendError: Error | null = null

    constructor(public readonly pid: number) {
      super()
    }

    send(message: unknown): boolean {
      if (this.sendError) throw this.sendError
      this.sent.push(message)
      return true
    }

    kill(): boolean {
      return true
    }
  }

  function attachFakeReadyChild<ToChild, FromChild extends { type: string }>(
    host: ForkedHost<ToChild, FromChild>,
    pid: number,
  ): { child: FakeForkedChild; view: ForkedHostTestView<ToChild, FromChild> } {
    const view = host as unknown as ForkedHostTestView<ToChild, FromChild>
    vi.spyOn(view, 'spawn').mockResolvedValue(undefined)
    const child = new FakeForkedChild(pid)
    view.child = child
    view.status = 'ready'
    return { child, view }
  }

  const sampleTerminalCall: TerminalCall = {
    kind: 'run',
    sessionId: 'sess-1',
    agentId: 'codex',
    folder: '/tmp/repo',
    command: 'echo hello',
  }

  const sampleDeviceCall: DeviceCall = {
    kind: 'open',
    sessionId: 'sess-1',
    agentName: 'Codex',
    deviceId: 'sim-1',
  }

  it('immediately fails in-flight terminal calls and busy queries on terminal-host exit and ignores late answers', async () => {
    vi.useFakeTimers()
    const hosts = makeDaemonHosts()
    cleanups.push(() => hosts.stop())
    const internal = hosts as unknown as HostsTestView
    const { child, view } = attachFakeReadyChild(internal.terminal, 4101)

    const posted: MainToHost[] = []
    vi.spyOn(internal.agent, 'post').mockImplementation((msg) => {
      posted.push(msg)
      return true
    })

    internal.receive({ type: 'host:terminal-call', callId: 10, call: sampleTerminalCall })
    internal.receive({
      type: 'host:terminal-call',
      callId: 11,
      call: { kind: 'wait', sessionId: 'sess-1', terminalId: 'term-1', lines: 50 },
    })
    const busyPromise = hosts.busyTerminalsChecked(10_000)

    await Promise.resolve()
    expect(child.sent).toHaveLength(3)
    const sentCalls = child.sent.filter(
      (msg): msg is Extract<MainToTerminalHost, { type: 'terminal-host:call' }> =>
        (msg as { type?: string }).type === 'terminal-host:call',
    )
    expect(sentCalls).toHaveLength(2)
    expect(internal.terminalCalls.size).toBe(2)
    expect(internal.terminalBusyRequests.size).toBe(1)

    // Simulate terminal-host crash: ForkedHost transitions out of 'ready' before invoking onExit.
    view.handleExit(child, 'code 1')

    expect(internal.terminal.state).toBe('waiting')
    expect(internal.terminalCalls.size).toBe(0)
    expect(internal.terminalBusyRequests.size).toBe(0)
    expect(posted).toEqual([
      {
        type: 'terminal-result',
        callId: 10,
        answer: { error: { code: 'unavailable', message: t('terminalHost.stopped') } },
      },
      {
        type: 'terminal-result',
        callId: 11,
        answer: { error: { code: 'unavailable', message: t('terminalHost.stopped') } },
      },
    ])
    await expect(busyPromise).resolves.toEqual({ terminals: [], covered: false })

    // Late answers or timeout ticks after exit must not emit duplicate results.
    const lateAnswer: TerminalCallAnswer = { result: { kind: 'list', terminals: [] } }
    view.receive(child, {
      type: 'terminal-host:answer',
      callId: sentCalls[0]!.callId,
      answer: lateAnswer,
    })
    vi.advanceTimersByTime(TERMINAL_CALL_TIMEOUT_MS + 1_000)
    expect(posted).toHaveLength(2)
  })

  it('immediately fails in-flight device calls on device-host exit and ignores late answers', async () => {
    vi.useFakeTimers()
    const hosts = makeDaemonHosts()
    cleanups.push(() => hosts.stop())
    const internal = hosts as unknown as HostsTestView
    const { child, view } = attachFakeReadyChild(internal.deviceHost, 4201)

    const posted: MainToHost[] = []
    vi.spyOn(internal.agent, 'post').mockImplementation((msg) => {
      posted.push(msg)
      return true
    })

    internal.receive({ type: 'host:device-call', callId: 20, call: sampleDeviceCall })
    internal.receive({
      type: 'host:device-call',
      callId: 21,
      call: {
        kind: 'action',
        sessionId: 'sess-1',
        agentName: 'Codex',
        deviceId: 'sim-1',
        action: { type: 'screenshot' },
        projectPath: null,
      },
    })

    await Promise.resolve()
    expect(child.sent).toHaveLength(2)
    expect(internal.deviceCalls.size).toBe(2)

    view.handleExit(child, 'signal SIGKILL')

    expect(internal.deviceHost.state).toBe('waiting')
    expect(internal.deviceCalls.size).toBe(0)
    expect(posted).toEqual([
      {
        type: 'device-result',
        callId: 20,
        answer: { error: { code: 'unavailable', message: t('deviceHost.stopped') } },
      },
      {
        type: 'device-result',
        callId: 21,
        answer: { error: { code: 'unavailable', message: t('deviceHost.stopped') } },
      },
    ])

    const lateAnswer: DeviceCallAnswer = { result: { text: 'late' } }
    view.receive(child, { type: 'device-host:answer', callId: 1, answer: lateAnswer })
    vi.advanceTimersByTime(DEVICE_CALL_TIMEOUT_MS + 1_000)
    expect(posted).toHaveLength(2)
  })

  it('enforces TERMINAL_CALL_TIMEOUT_MS and DEVICE_CALL_TIMEOUT_MS without prematurely killing long calls', async () => {
    vi.useFakeTimers()
    const hosts = makeDaemonHosts()
    cleanups.push(() => hosts.stop())
    const internal = hosts as unknown as HostsTestView
    const terminal = attachFakeReadyChild(internal.terminal, 4301)
    const device = attachFakeReadyChild(internal.deviceHost, 4302)

    const posted: MainToHost[] = []
    vi.spyOn(internal.agent, 'post').mockImplementation((msg) => {
      posted.push(msg)
      return true
    })

    internal.receive({ type: 'host:terminal-call', callId: 1, call: sampleTerminalCall })
    internal.receive({ type: 'host:device-call', callId: 2, call: sampleDeviceCall })
    await Promise.resolve()

    // Terminal call must survive up to TERMINAL_CALL_TIMEOUT_MS - 1 (covers 20s terminal_wait).
    vi.advanceTimersByTime(TERMINAL_CALL_TIMEOUT_MS - 1)
    expect(posted).toHaveLength(0)

    vi.advanceTimersByTime(1)
    expect(posted).toEqual([
      {
        type: 'terminal-result',
        callId: 1,
        answer: { error: { code: 'failed', message: t('terminalHost.silent') } },
      },
    ])
    expect(internal.terminalCalls.size).toBe(0)
    // Device call must still be in-flight well past terminal timeout (covers long app builds).
    expect(internal.deviceCalls.size).toBe(1)

    vi.advanceTimersByTime(DEVICE_CALL_TIMEOUT_MS - TERMINAL_CALL_TIMEOUT_MS - 1)
    expect(posted).toHaveLength(1)

    vi.advanceTimersByTime(1)
    expect(posted).toHaveLength(2)
    expect(posted[1]).toEqual({
      type: 'device-result',
      callId: 2,
      answer: { error: { code: 'failed', message: t('deviceHost.silent') } },
    })
    expect(internal.deviceCalls.size).toBe(0)

    // Late replies from either silent host are dropped once timed out.
    const termCallId = (terminal.child.sent[0] as { callId: number }).callId
    const devCallId = (device.child.sent[0] as { callId: number }).callId
    terminal.view.receive(terminal.child, {
      type: 'terminal-host:answer',
      callId: termCallId,
      answer: { result: { kind: 'list', terminals: [] } },
    })
    device.view.receive(device.child, {
      type: 'device-host:answer',
      callId: devCallId,
      answer: { result: { text: 'late' } },
    })
    expect(posted).toHaveLength(2)
  })

  it('bounds calls stuck waiting for ready() and never posts stale timed-out calls once ready resolves', async () => {
    vi.useFakeTimers()
    const hosts = makeDaemonHosts(undefined, {
      callTimeouts: { terminalMs: 250, deviceMs: 400 },
    })
    cleanups.push(() => hosts.stop())
    const internal = hosts as unknown as HostsTestView

    let resolveTerminalReady!: () => void
    let resolveDeviceReady!: () => void
    vi.spyOn(internal.terminal, 'ready').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveTerminalReady = resolve
        }),
    )
    vi.spyOn(internal.deviceHost, 'ready').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveDeviceReady = resolve
        }),
    )
    const terminalPost = vi.spyOn(internal.terminal, 'post').mockReturnValue(true)
    const devicePost = vi.spyOn(internal.deviceHost, 'post').mockReturnValue(true)

    const posted: MainToHost[] = []
    vi.spyOn(internal.agent, 'post').mockImplementation((msg) => {
      posted.push(msg)
      return true
    })

    internal.receive({ type: 'host:terminal-call', callId: 30, call: sampleTerminalCall })
    internal.receive({ type: 'host:device-call', callId: 31, call: sampleDeviceCall })

    vi.advanceTimersByTime(250)
    expect(posted).toEqual([
      {
        type: 'terminal-result',
        callId: 30,
        answer: { error: { code: 'failed', message: t('terminalHost.silent') } },
      },
    ])

    vi.advanceTimersByTime(150)
    expect(posted).toHaveLength(2)
    expect(posted[1]).toEqual({
      type: 'device-result',
      callId: 31,
      answer: { error: { code: 'failed', message: t('deviceHost.silent') } },
    })

    // Resolving ready() after timeout must not forward stale calls or emit duplicate results.
    resolveTerminalReady()
    resolveDeviceReady()
    await Promise.resolve()
    await Promise.resolve()

    expect(terminalPost).not.toHaveBeenCalled()
    expect(devicePost).not.toHaveBeenCalled()
    expect(posted).toHaveLength(2)
  })

  it('cancels pending sub-host calls on agent-host exit and prevents callId collisions after agent restart', async () => {
    vi.useFakeTimers()
    const hosts = makeDaemonHosts()
    cleanups.push(() => hosts.stop())
    const internal = hosts as unknown as HostsTestView
    const terminal = attachFakeReadyChild(internal.terminal, 4401)
    const device = attachFakeReadyChild(internal.deviceHost, 4402)

    const posted: MainToHost[] = []
    vi.spyOn(internal.agent, 'post').mockImplementation((msg) => {
      posted.push(msg)
      return true
    })

    // First agent-host sends callId = 1 to both sub-hosts.
    internal.receive({ type: 'host:terminal-call', callId: 1, call: sampleTerminalCall })
    internal.receive({ type: 'host:device-call', callId: 1, call: sampleDeviceCall })
    await Promise.resolve()

    const oldTermHostId = (terminal.child.sent[0] as { callId: number }).callId
    const oldDevHostId = (device.child.sent[0] as { callId: number }).callId

    // Agent-host exits; daemon cancels old pending waiters without posting stale errors.
    internal.agentExited(false)
    expect(internal.terminalCalls.size).toBe(0)
    expect(internal.deviceCalls.size).toBe(0)
    expect(posted).toHaveLength(0)

    // Restarted agent-host reuses callId = 1.
    internal.receive({
      type: 'host:terminal-call',
      callId: 1,
      call: { kind: 'list', sessionId: 'sess-new' },
    })
    internal.receive({
      type: 'host:device-call',
      callId: 1,
      call: { kind: 'list', sessionId: 'sess-new' },
    })
    await Promise.resolve()

    const termCalls = terminal.child.sent.filter(
      (msg): msg is Extract<MainToTerminalHost, { type: 'terminal-host:call' }> =>
        (msg as { type?: string }).type === 'terminal-host:call',
    )
    const devCalls = device.child.sent.filter(
      (msg): msg is Extract<MainToDeviceHost, { type: 'device-host:call' }> =>
        (msg as { type?: string }).type === 'device-host:call',
    )
    expect(termCalls).toHaveLength(2)
    expect(devCalls).toHaveLength(2)
    const newTermHostId = termCalls[1]!.callId
    const newDevHostId = devCalls[1]!.callId
    expect(newTermHostId).not.toBe(oldTermHostId)
    expect(newDevHostId).not.toBe(oldDevHostId)

    // Late answers for the dead agent-host's calls must not collide with the restarted agent's callId = 1.
    terminal.view.receive(terminal.child, {
      type: 'terminal-host:answer',
      callId: oldTermHostId,
      answer: { error: { code: 'failed', message: 'stale terminal answer' } },
    })
    device.view.receive(device.child, {
      type: 'device-host:answer',
      callId: oldDevHostId,
      answer: { error: { code: 'failed', message: 'stale device answer' } },
    })
    expect(posted).toHaveLength(0)

    // Real answers for the restarted agent-host arrive and settle cleanly.
    terminal.view.receive(terminal.child, {
      type: 'terminal-host:answer',
      callId: newTermHostId,
      answer: { result: { kind: 'list', terminals: [] } },
    })
    device.view.receive(device.child, {
      type: 'device-host:answer',
      callId: newDevHostId,
      answer: { result: { text: 'fresh devices' } },
    })
    expect(posted).toEqual([
      {
        type: 'terminal-result',
        callId: 1,
        answer: { result: { kind: 'list', terminals: [] } },
      },
      {
        type: 'device-result',
        callId: 1,
        answer: { result: { text: 'fresh devices' } },
      },
    ])
  })

  it('handles synchronous IPC send errors on ForkedHost.post without leaving calls stuck', async () => {
    const hosts = makeDaemonHosts()
    cleanups.push(() => hosts.stop())
    const internal = hosts as unknown as HostsTestView
    const terminal = attachFakeReadyChild(internal.terminal, 4501)
    terminal.child.sendError = new Error('ERR_IPC_CHANNEL_CLOSED')

    const posted: MainToHost[] = []
    vi.spyOn(internal.agent, 'post').mockImplementation((msg) => {
      posted.push(msg)
      return true
    })

    internal.receive({ type: 'host:terminal-call', callId: 55, call: sampleTerminalCall })
    await vi.waitFor(() => {
      expect(posted).toEqual([
        {
          type: 'terminal-result',
          callId: 55,
          answer: { error: { code: 'unavailable', message: t('terminalHost.notRunning') } },
        },
      ])
    })
    expect(internal.terminalCalls.size).toBe(0)
  })

  it('rejects pending RPCs immediately when real forked terminal-host and device-host crash, then recovers after automatic restart', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-daemon-hosts-crash-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))

    await writeFile(
      path.join(dir, 'terminal-host.cjs'),
      [
        "process.on('message', (msg) => {",
        "  if (msg?.type === 'terminal-host:init') {",
        "    process.send?.({ type: 'terminal-host:ready' })",
        "  } else if (msg?.type === 'terminal-host:call') {",
        "    if (msg.call?.kind === 'run' && msg.call.command === '__crash__') {",
        '      process.exit(1)',
        '    }',
        "    if (msg.call?.kind === 'run' && msg.call.command === '__hang__') {",
        '      return',
        '    }',
        '    process.send?.({',
        "      type: 'terminal-host:answer',",
        '      callId: msg.callId,',
        "      answer: { result: { kind: 'list', terminals: [] } },",
        '    })',
        "  } else if (msg?.type === 'terminal-host:shutdown') {",
        "    process.send?.({ type: 'terminal-host:stopped' })",
        '    setImmediate(() => process.exit(0))',
        '  }',
        '})',
      ].join('\n'),
    )

    await writeFile(
      path.join(dir, 'device-host.cjs'),
      [
        "process.on('message', (msg) => {",
        "  if (msg?.type === 'device-host:init') {",
        "    process.send?.({ type: 'device-host:ready' })",
        "  } else if (msg?.type === 'device-host:call') {",
        "    if (msg.call?.kind === 'open' && msg.call.deviceId === '__crash__') {",
        '      process.exit(1)',
        '    }',
        "    if (msg.call?.kind === 'open' && msg.call.deviceId === '__hang__') {",
        '      return',
        '    }',
        '    process.send?.({',
        "      type: 'device-host:answer',",
        '      callId: msg.callId,',
        '      answer: { result: { text: `pid:${process.pid}` } },',
        '    })',
        "  } else if (msg?.type === 'device-host:shutdown') {",
        "    process.send?.({ type: 'device-host:stopped' })",
        '    setImmediate(() => process.exit(0))',
        '  }',
        '})',
      ].join('\n'),
    )

    const hosts = makeDaemonHosts(undefined, {
      bundleDir: dir,
      timings: { readyMs: 10_000, stopMs: 3_000, killGraceMs: 1_000 },
      callTimeouts: { terminalMs: 5_000, deviceMs: 5_000 },
    })
    cleanups.push(() => hosts.stop())
    const internal = hosts as unknown as HostsTestView & {
      terminalCall(callId: number, call: TerminalCall, timeoutMs?: number): Promise<void>
      deviceCall(callId: number, call: DeviceCall, timeoutMs?: number): Promise<void>
    }

    const posted: MainToHost[] = []
    vi.spyOn(internal.agent, 'post').mockImplementation((msg) => {
      posted.push(msg)
      return true
    })

    // Boot both sub-hosts and record their initial PIDs.
    await Promise.all([internal.terminal.ready(), internal.deviceHost.ready()])
    const firstTermPid = internal.terminal.pid
    const firstDevPid = internal.deviceHost.pid
    expect(firstTermPid).toBeTypeOf('number')
    expect(firstDevPid).toBeTypeOf('number')

    // 1. Trigger crashes mid-RPC on both sub-hosts simultaneously.
    internal.receive({
      type: 'host:terminal-call',
      callId: 101,
      call: { ...sampleTerminalCall, command: '__crash__' },
    })
    internal.receive({
      type: 'host:device-call',
      callId: 201,
      call: { ...sampleDeviceCall, deviceId: '__crash__' },
    })

    await vi.waitFor(() => {
      expect(posted).toContainEqual({
        type: 'terminal-result',
        callId: 101,
        answer: { error: { code: 'unavailable', message: t('terminalHost.stopped') } },
      })
      expect(posted).toContainEqual({
        type: 'device-result',
        callId: 201,
        answer: { error: { code: 'unavailable', message: t('deviceHost.stopped') } },
      })
    })

    // 2. Immediately send follow-up calls while both sub-hosts are in restart backoff ('waiting').
    // They must wait for automatic respawn and succeed on the restarted child processes.
    internal.receive({
      type: 'host:terminal-call',
      callId: 102,
      call: { kind: 'list', sessionId: 'sess-1' },
    })
    internal.receive({
      type: 'host:device-call',
      callId: 202,
      call: { kind: 'list', sessionId: 'sess-1' },
    })

    await vi.waitFor(
      () => {
        expect(posted).toContainEqual({
          type: 'terminal-result',
          callId: 102,
          answer: { result: { kind: 'list', terminals: [] } },
        })
        expect(
          posted.some(
            (msg) =>
              msg.type === 'device-result' &&
              msg.callId === 202 &&
              'result' in msg.answer &&
              msg.answer.result.text === `pid:${internal.deviceHost.pid}`,
          ),
        ).toBe(true)
      },
      { timeout: 10_000 },
    )
    expect(internal.terminal.pid).not.toBe(firstTermPid)
    expect(internal.deviceHost.pid).not.toBe(firstDevPid)
    expect(internal.terminal.restarts).toBe(1)
    expect(internal.deviceHost.restarts).toBe(1)

    // 3. Silent hang on restarted sub-hosts settles via explicit bounded call timeout instead of hanging.
    void internal.terminalCall(103, { ...sampleTerminalCall, command: '__hang__' }, 150)
    void internal.deviceCall(203, { ...sampleDeviceCall, deviceId: '__hang__' }, 150)

    await vi.waitFor(
      () => {
        expect(posted).toContainEqual({
          type: 'terminal-result',
          callId: 103,
          answer: { error: { code: 'failed', message: t('terminalHost.silent') } },
        })
        expect(posted).toContainEqual({
          type: 'device-result',
          callId: 203,
          answer: { error: { code: 'failed', message: t('deviceHost.silent') } },
        })
      },
      { timeout: 10_000 },
    )
    expect(internal.terminalCalls.size).toBe(0)
    expect(internal.deviceCalls.size).toBe(0)
  })

  it('reports tri-state coverage for busySessionsChecked and busyTerminalsChecked across idle, transitioning, timeout, reply, and exit (#7472)', async () => {
    vi.useFakeTimers()
    const hosts = makeDaemonHosts()
    cleanups.push(() => hosts.stop())
    const internal = hosts as unknown as HostsTestView

    // Never-started hosts ('idle') have no live child process and confirm empty (covered: true).
    await expect(hosts.busySessionsChecked(2_000)).resolves.toEqual({
      sessions: [],
      covered: true,
    })
    await expect(hosts.busyTerminalsChecked(2_000)).resolves.toEqual({
      terminals: [],
      covered: true,
    })

    // Transitioning states ('starting', 'waiting', 'stopping') must return covered: false.
    const agentView = internal.agent as unknown as ForkedHostTestView<MainToHost, HostToMain>
    const termView = internal.terminal as unknown as ForkedHostTestView<
      MainToTerminalHost,
      TerminalHostToMain
    >
    for (const state of ['starting', 'waiting', 'stopping'] as const) {
      agentView.status = state
      termView.status = state
      await expect(hosts.busySessionsChecked(2_000)).resolves.toEqual({
        sessions: [],
        covered: false,
      })
      await expect(hosts.busyTerminalsChecked(2_000)).resolves.toEqual({
        terminals: [],
        covered: false,
      })
    }

    // Stopped / failed hosts have no live process and confirm empty.
    for (const state of ['stopped', 'failed'] as const) {
      agentView.status = state
      termView.status = state
      await expect(hosts.busySessionsChecked(2_000)).resolves.toEqual({
        sessions: [],
        covered: true,
      })
      await expect(hosts.busyTerminalsChecked(2_000)).resolves.toEqual({
        terminals: [],
        covered: true,
      })
    }

    // Ready hosts: silent timeout returns covered: false.
    const { child: agentChild } = attachFakeReadyChild(internal.agent, 4301)
    const { child: termChild } = attachFakeReadyChild(internal.terminal, 4302)
    const sessionTimeout = hosts.busySessionsChecked(2_000)
    const terminalTimeout = hosts.busyTerminalsChecked(2_000)
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(sessionTimeout).resolves.toEqual({ sessions: [], covered: false })
    await expect(terminalTimeout).resolves.toEqual({ terminals: [], covered: false })

    // Ready hosts: timely reply returns covered: true with exact items.
    const sessionReply = hosts.busySessionsChecked(2_000)
    const terminalReply = hosts.busyTerminalsChecked(2_000)
    const sentSessionReq = agentChild.sent.at(-1) as { requestId: number }
    const sentTermReq = termChild.sent.at(-1) as { requestId: number }
    agentView.receive(agentChild, {
      type: 'host:busy',
      requestId: sentSessionReq.requestId,
      sessions: [
        {
          sessionId: 'sess-live',
          agentId: 'codex',
          title: 'Active work',
          turnStartedAt: 1_700_000_000_000,
          background: null,
        },
      ],
    })
    termView.receive(termChild, {
      type: 'terminal-host:busy',
      requestId: sentTermReq.requestId,
      terminals: [{ id: 'term-live', projectPath: '/tmp', title: 'sleep 60', pid: 9001 }],
    })
    await expect(sessionReply).resolves.toEqual({
      sessions: [
        {
          sessionId: 'sess-live',
          agentId: 'codex',
          title: 'Active work',
          turnStartedAt: 1_700_000_000_000,
          background: null,
        },
      ],
      covered: true,
    })
    await expect(terminalReply).resolves.toEqual({
      terminals: [{ id: 'term-live', projectPath: '/tmp', title: 'sleep 60', pid: 9001 }],
      covered: true,
    })

    // Agent exit mid-query resolves in-flight busySessionsChecked with covered: false.
    const exitingSessionQuery = hosts.busySessionsChecked(10_000)
    agentView.handleExit(agentChild, 'code 1')
    await expect(exitingSessionQuery).resolves.toEqual({ sessions: [], covered: false })
  })

  it('buffers sessions-ended while device-host is offline and reconciles persisted leases via agent-host (#6621)', async () => {
    const hosts = makeDaemonHosts()
    cleanups.push(() => hosts.stop())
    const internal = hosts as unknown as HostsTestView
    const deviceView = internal.deviceHost as unknown as {
      config: { initMessage: (socketPath: string | null) => MainToDeviceHost }
      receive(child: unknown, message: DeviceHostToMain): void
    }

    // device-host is still idle; host:sessions-ended must buffer for next startup initMessage.
    internal.receive({ type: 'host:sessions-ended', sessionIds: ['s-offline-1'] })
    const init = deviceView.config.initMessage(null)
    expect(init).toMatchObject({
      type: 'device-host:init',
      endedSessionIds: ['s-offline-1'],
      reconcileLeases: true,
    })

    // Attach ready device-host while agent is still starting: reconcile defers until agent is ready.
    const { child: devChild, view: devHostView } = attachFakeReadyChild(internal.deviceHost, 4501)
    devHostView.receive(devChild, {
      type: 'device-host:reconcile-leases',
      requestId: 3,
      sessionIds: ['s-orphan', 's-live'],
    })
    await Promise.resolve()
    expect(
      devChild.sent.filter(
        (m) => (m as { type?: string }).type === 'device-host:reconcile-leases-result',
      ),
    ).toEqual([])

    // Agent becomes ready: deferred reconcile flushes to agent-host and relays result to device-host.
    const { child: agentChild, view: agentHostView } = attachFakeReadyChild(internal.agent, 4502)
    ;(internal.agent as unknown as { config: { onReady?: () => void } }).config.onReady?.()
    await vi.waitFor(() =>
      expect(agentChild.sent).toContainEqual(
        expect.objectContaining({
          type: 'host:reconcile-device-leases',
          sessionIds: ['s-orphan', 's-live'],
        }),
      ),
    )
    const agentReq = agentChild.sent.find(
      (m) => (m as { type?: string }).type === 'host:reconcile-device-leases',
    ) as { requestId: number }
    agentHostView.receive(agentChild, {
      type: 'host:device-leases-reconciled',
      requestId: agentReq.requestId,
      endedSessionIds: ['s-orphan'],
    })
    await vi.waitFor(() =>
      expect(devChild.sent).toContainEqual({
        type: 'device-host:reconcile-leases-result',
        requestId: 3,
        endedSessionIds: ['s-orphan'],
      }),
    )
  })

  it('waits for a starting agent host in externalMcpStatus and never sends rotateToken on timeout', async () => {
    const hosts = makeDaemonHosts()
    cleanups.push(() => hosts.stop())
    const internal = hosts as unknown as HostsTestView
    const agentView = internal.agent as unknown as ForkedHostTestView<MainToHost, HostToMain> & {
      waiters: Array<{ resolve: () => void; reject: (err: Error) => void }>
    }
    vi.spyOn(agentView, 'spawn').mockResolvedValue(undefined)
    const startSpy = vi.spyOn(internal.agent, 'start')

    // Idle host must not be started prematurely when waiting for ready.
    expect(await hosts.externalMcpStatus(false, 200, false, 100)).toBeNull()
    expect(startSpy).not.toHaveBeenCalled()

    // Starting host that becomes ready before waitForReadyMs succeeds and replies.
    const child = new FakeForkedChild(4601)
    agentView.child = child
    agentView.status = 'starting'
    const pendingLive = hosts.externalMcpStatus(false, 500, false, 500)

    await Promise.resolve()
    agentView.status = 'ready'
    for (const waiter of agentView.waiters.splice(0)) waiter.resolve()

    await vi.waitFor(() =>
      expect(child.sent).toContainEqual(
        expect.objectContaining({ type: 'host:external-mcp-status-request' }),
      ),
    )
    const req = child.sent.find(
      (m) => (m as { type?: string }).type === 'host:external-mcp-status-request',
    ) as { requestId: number }
    const liveStatus = {
      enabled: true,
      httpEnabled: true,
      configuredPort: 18998,
      httpUrl: 'http://127.0.0.1:18998/mcp',
      httpPort: 18998,
      httpToken: 'tok_test',
      httpError: null,
      bridgeCommand: 'kettu',
      bridgeArgs: ['mcp', 'connect', 'kettu'],
      toolCount: 5,
      activeConnections: 0,
    }
    internal.receive({
      type: 'host:external-mcp-status',
      requestId: req.requestId,
      status: liveStatus,
    })
    await expect(pendingLive).resolves.toEqual(liveStatus)

    // Starting host that times out never receives rotateToken request.
    child.sent.length = 0
    agentView.status = 'starting'
    const timedOut = await hosts.externalMcpStatus(true, 500, false, 30)
    expect(timedOut).toBeNull()
    expect(child.sent).toEqual([])
  })
})
