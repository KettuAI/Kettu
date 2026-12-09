import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { HostConnection } from '@shared/remote/hosts'

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
  isWindows: false,
  isLinux: false,
  isMod: () => false,
  isWeb: false,
  platform: 'darwin',
  hasBand: false,
  formatShortcut: (shortcut: string) => shortcut,
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  host: vi.fn(() => Promise.resolve(undefined)),
  hostAt: vi.fn(() => Promise.resolve(undefined)),
}))

import { createLayout, createPane, focusedPane, type Layout } from '@renderer/features/split/layout'
import { leaveSessionOffHost } from '@renderer/app/actions'
import { onHost } from '@renderer/lib/host-paths'
import { LOCAL_SCOPE } from './host-scope'
import { cancelHostSwitch, switchHost, useHostSwitchStore } from './host-switch'
import {
  isHostOnline,
  reorderHostOrder,
  shownHosts,
  sidebarHosts,
  useHostsStore,
  type OtherHost,
} from './hosts'
import { useSessionsStore } from './sessions'
import { sidebarUsageHosts } from './usage'
import { ONLINE_HOSTS, readHostFilter, THIS_COMPUTER, useViewStore } from './view'
import { marketplaceScope, windowHost, windowHostIds, windowHosts } from './window-host'

const HOST_ONLINE = '11111111111111111111111111111111'
const HOST_CONNECTING = '22222222222222222222222222222222'
const HOST_OFFLINE = '33333333333333333333333333333333'
const HOST_STOPPED = '44444444444444444444444444444444'

const ONLINE: HostConnection = {
  state: 'online',
  relay: 'https://relay.kettu.sh',
}
const CONNECTING: HostConnection = { state: 'connecting' }
const OFFLINE: HostConnection = { state: 'offline' }
const STOPPED: HostConnection = { state: 'stopped', reason: 'removed' }

function makeHost(id: string, name: string, connection: HostConnection): OtherHost {
  return {
    id,
    name,
    platform: 'linux',
    connection,
    lastOnlineAt: 1_700_000_000_000,
  }
}

function makeSession(id: string, hostId: string | null): SessionSummary {
  const projectPath = onHost(hostId, '/workspace/demo')
  return {
    id,
    title: `Session ${id}`,
    projectPath,
    agentId: 'claude-code',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    status: 'idle',
  } as unknown as SessionSummary
}

describe('在线电脑动态筛选（#4576 方案 A）', () => {
  beforeEach(() => {
    useHostSwitchStore.setState({ switching: null })
    useViewStore.setState({
      hostFilter: null,
      hostOrder: [],
      main: { kind: 'launch' },
      layout: createLayout(),
      newSessionDraft: null,
    })
    useHostsStore.setState({
      status: null,
      kept: [
        makeHost(HOST_ONLINE, 'Prod Linux', ONLINE),
        makeHost(HOST_CONNECTING, 'Office PC', CONNECTING),
        makeHost(HOST_OFFLINE, 'Home Mini', OFFLINE),
        makeHost(HOST_STOPPED, 'Old Box', STOPPED),
      ],
    })
    useSessionsStore.setState({
      byId: {
        'sess-local': makeSession('sess-local', null),
        'sess-online': makeSession('sess-online', HOST_ONLINE),
        'sess-offline': makeSession('sess-offline', HOST_OFFLINE),
        'sess-connecting': makeSession('sess-connecting', HOST_CONNECTING),
      },
    })
  })

  describe('shownHosts 与设备上下线动态跟随', () => {
    it('ONLINE_HOSTS 仅展示本机与 connection.state === online 的远端主机，过滤离线、连接中与已停止设备', () => {
      const hosts = useHostsStore.getState().kept
      expect(isHostOnline(ONLINE)).toBe(true)
      expect(isHostOnline(CONNECTING)).toBe(false)
      expect(isHostOnline(OFFLINE)).toBe(false)
      expect(isHostOnline(STOPPED)).toBe(false)
      expect(isHostOnline(null)).toBe(false)

      expect(shownHosts(hosts, ONLINE_HOSTS)).toEqual([null, HOST_ONLINE])
    })

    it('设备上线与离线时，shownHosts、sidebarHosts 与 sidebarUsageHosts 自动跟随变化', () => {
      useViewStore.setState({ hostFilter: ONLINE_HOSTS })
      expect(sidebarHosts()).toEqual([null, HOST_ONLINE])
      expect(sidebarUsageHosts()).toEqual([null, HOST_ONLINE])

      // 原本离线的 Home Mini 恢复上线：自动进入展示列表（按名称排序 Home Mini 在 Prod Linux 之前）。
      useHostsStore.setState({
        kept: [
          makeHost(HOST_ONLINE, 'Prod Linux', ONLINE),
          makeHost(HOST_OFFLINE, 'Home Mini', ONLINE),
        ],
      })
      expect(sidebarHosts()).toEqual([null, HOST_OFFLINE, HOST_ONLINE])
      expect(sidebarUsageHosts()).toEqual([null, HOST_OFFLINE, HOST_ONLINE])

      // 所有远端设备全部离线：优雅收敛为仅本机 [null]。
      useHostsStore.setState({
        kept: [
          makeHost(HOST_ONLINE, 'Prod Linux', OFFLINE),
          makeHost(HOST_OFFLINE, 'Home Mini', CONNECTING),
        ],
      })
      expect(sidebarHosts()).toEqual([null])
      expect(sidebarUsageHosts()).toEqual([null])
    })

    it('在 ONLINE_HOSTS 模式下保持用户拖拽的 hostOrder，并在拖拽排序时保留离线主机的既有槽位', () => {
      const hosts = [
        makeHost('host-a', 'Alpha', ONLINE),
        makeHost('host-b', 'Beta', OFFLINE),
        makeHost('host-c', 'Gamma', ONLINE),
      ]
      const savedOrder = ['host-b', 'host-c', THIS_COMPUTER, 'host-a']

      // 仅在线主机按 savedOrder 排列，离线机 host-b 被隐藏。
      expect(shownHosts(hosts, ONLINE_HOSTS, savedOrder)).toEqual(['host-c', null, 'host-a'])

      // 在「在线电脑」视图里把 host-a（第 2 位）拖到最前（第 0 位）：离线机 host-b 仍保住原始槽位。
      const nextOrder = reorderHostOrder(savedOrder, ['host-c', null, 'host-a'], 2, 0)
      expect(nextOrder).toEqual(['host-b', 'host-a', 'host-c', THIS_COMPUTER])
      // 当 host-b 重新上线后，依然位于既有顺序槽位。
      const allOnline = hosts.map((host) => ({ ...host, connection: ONLINE }))
      expect(shownHosts(allOnline, ONLINE_HOSTS, nextOrder)).toEqual([
        'host-b',
        'host-a',
        'host-c',
        null,
      ])
    })
  })

  describe('hostFilter 持久化向后兼容', () => {
    it('兼容读取历史值（null / THIS_COMPUTER / 远端 ID）与新值 ONLINE_HOSTS，异常值安全回退为 null', () => {
      expect(readHostFilter(null)).toBeNull()
      expect(readHostFilter(undefined)).toBeNull()
      expect(readHostFilter(THIS_COMPUTER)).toBe(THIS_COMPUTER)
      expect(readHostFilter(ONLINE_HOSTS)).toBe(ONLINE_HOSTS)
      expect(readHostFilter(HOST_ONLINE)).toBe(HOST_ONLINE)
      expect(readHostFilter('')).toBeNull()
      expect(readHostFilter(123)).toBeNull()
      expect(readHostFilter([HOST_ONLINE])).toBeNull()
      expect(readHostFilter({ mode: 'online' })).toBeNull()
    })
  })

  describe('windowHost / windowHosts 与单机作用域回退本机', () => {
    it('多台电脑在线时，windowHosts 仅包含在线主机，单机作用域（如市场）安全回退到本机 LOCAL_SCOPE', () => {
      useViewStore.setState({ hostFilter: ONLINE_HOSTS })

      expect(windowHost()).toEqual({ kind: 'all' })
      expect(windowHosts()).toEqual([null, HOST_ONLINE])
      expect(marketplaceScope(undefined)).toBe(LOCAL_SCOPE)
    })

    it('所有远端均离线仅本机在线时，windowHost 自动收敛为本机且单机作用域仍回退本机', () => {
      useViewStore.setState({ hostFilter: ONLINE_HOSTS })
      useHostsStore.setState({
        kept: [
          makeHost(HOST_OFFLINE, 'Home Mini', OFFLINE),
          makeHost(HOST_CONNECTING, 'Office PC', CONNECTING),
        ],
      })

      expect(windowHost()).toEqual({ kind: 'one', hostId: null })
      expect(windowHosts()).toEqual([null])
      expect(marketplaceScope(undefined)).toBe(LOCAL_SCOPE)
    })

    it('无任何远端主机时，windowHostIds 恒返回 [null]', () => {
      expect(windowHostIds([], ONLINE_HOSTS)).toEqual([null])
    })
  })

  describe('switchHost 与 leaveSessionOffHost 行为', () => {
    it('切换到 ONLINE_HOSTS 时，不误跳出仍在展示范围内的本机会话与在线远端会话', () => {
      // 当前在本机会话
      useViewStore.setState({
        hostFilter: null,
        main: { kind: 'session', sessionId: 'sess-local' },
      })
      switchHost(ONLINE_HOSTS, false)
      expect(useViewStore.getState().hostFilter).toBe(ONLINE_HOSTS)
      expect(useViewStore.getState().main).toEqual({ kind: 'session', sessionId: 'sess-local' })

      // 切回全部再切到在线，当前在在线远端会话
      useViewStore.setState({
        hostFilter: null,
        main: { kind: 'session', sessionId: 'sess-online' },
      })
      switchHost(ONLINE_HOSTS, false)
      expect(useViewStore.getState().hostFilter).toBe(ONLINE_HOSTS)
      expect(useViewStore.getState().main).toEqual({ kind: 'session', sessionId: 'sess-online' })
    })

    it('切换到 ONLINE_HOSTS 时，若当前正在看离线或连接中远端会话，则离开该会话并回退新会话主机至本机', () => {
      useViewStore.setState({
        hostFilter: null,
        main: { kind: 'session', sessionId: 'sess-offline' },
      })
      switchHost(ONLINE_HOSTS, false)
      expect(useViewStore.getState().hostFilter).toBe(ONLINE_HOSTS)
      expect(useViewStore.getState().main.kind).toBe('new')
      expect(focusedPane(useViewStore.getState().layout).view).toMatchObject({
        kind: 'new',
        hostId: null,
      })

      useViewStore.setState({
        hostFilter: null,
        main: { kind: 'session', sessionId: 'sess-connecting' },
        layout: createLayout(),
      })
      switchHost(ONLINE_HOSTS, false)
      expect(useViewStore.getState().main.kind).toBe('new')
      expect(focusedPane(useViewStore.getState().layout).view).toMatchObject({
        kind: 'new',
        hostId: null,
      })
    })

    it('分屏模式下切换到 ONLINE_HOSTS 时，关闭离线远端分屏且保留在线远端分屏', () => {
      const onlinePane = createPane({
        kind: 'session',
        sessionId: 'sess-online',
        projectPath: onHost(HOST_ONLINE, '/workspace/demo'),
      })
      const offlinePane = createPane({
        kind: 'session',
        sessionId: 'sess-offline',
        projectPath: onHost(HOST_OFFLINE, '/workspace/demo'),
      })
      const splitLayout: Layout = {
        root: {
          kind: 'split',
          id: 'split-test',
          direction: 'row',
          share: 1,
          children: [onlinePane, offlinePane],
        },
        focus: offlinePane.id,
      }
      useViewStore.setState({
        hostFilter: null,
        main: { kind: 'session', sessionId: 'sess-offline' },
        layout: splitLayout,
      })

      switchHost(ONLINE_HOSTS, false)
      expect(useViewStore.getState().hostFilter).toBe(ONLINE_HOSTS)
      // 离线会话的分屏被关闭，保留在线会话。
      expect(useViewStore.getState().main).toEqual({ kind: 'session', sessionId: 'sess-online' })
    })

    it('leaveSessionOffHost 兼容单主机参数与多主机集合参数', () => {
      useViewStore.setState({
        main: { kind: 'session', sessionId: 'sess-online' },
        layout: createLayout(),
      })
      // 单主机本机：离开远端会话，新会话回退本机
      leaveSessionOffHost(null)
      expect(useViewStore.getState().main.kind).toBe('new')
      expect(focusedPane(useViewStore.getState().layout).view).toMatchObject({
        kind: 'new',
        hostId: null,
      })

      // 多主机集合包含当前会话主机：保留会话
      useViewStore.setState({
        main: { kind: 'session', sessionId: 'sess-online' },
      })
      leaveSessionOffHost([null, HOST_ONLINE])
      expect(useViewStore.getState().main).toEqual({ kind: 'session', sessionId: 'sess-online' })
    })

    it('从连接中远端切换回 ONLINE_HOSTS 时清除 switching 状态；取消切往连接中主机仍恢复原值', () => {
      useViewStore.setState({ hostFilter: ONLINE_HOSTS })
      switchHost(HOST_CONNECTING, true)
      expect(useHostSwitchStore.getState().switching).toEqual({
        hostId: HOST_CONNECTING,
        from: ONLINE_HOSTS,
      })

      cancelHostSwitch()
      expect(useHostSwitchStore.getState().switching).toBeNull()
      expect(useViewStore.getState().hostFilter).toBe(ONLINE_HOSTS)
    })
  })
})
