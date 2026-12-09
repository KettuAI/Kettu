import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import type { HostConnection } from '@shared/remote/hosts'
import type { AgentId } from '@shared/thread'
import type { UsageSource, UsageSummary, UsageTotal } from '@shared/usage'

const hostAtMock = vi.fn()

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
  host: (method: string, params: unknown) => hostAtMock(null, method, params),
  hostAt: (hostId: string | null, method: string, params: unknown) =>
    hostAtMock(hostId, method, params),
}))

import { usageCards } from '@renderer/features/usage/plan-cards'
import { dayOf } from '@renderer/features/usage/model'
import { useHostsStore, type OtherHost } from './hosts'
import {
  DEFAULT_FILTERS,
  DEFAULT_USAGE_UI,
  followUsageHosts,
  loadToday,
  loadUsagePage,
  pruneUsageHostFilter,
  resolveUsageHostAway,
  resolveUsageHostKey,
  setUsageHostFilter,
  sidebarUsageHosts,
  usageChanged,
  usageHosts,
  usagePageShown,
  useUsageStore,
} from './usage'
import { THIS_COMPUTER, useViewStore } from './view'
import { windowHost, windowHosts } from './window-host'

const ONLINE: HostConnection = {
  state: 'online',
  address: { host: '127.0.0.1', port: 4000 },
}

const OFFLINE: HostConnection = { state: 'offline' }

function makeHost(id: string, name: string, connection: HostConnection = ONLINE): OtherHost {
  return {
    id,
    name,
    platform: 'linux',
    connection,
    lastOnlineAt: 1_700_000_000_000,
  }
}

function makeSummary(
  input: number,
  agentId: 'claude-code' | 'codex' = 'claude-code',
): UsageSummary {
  const today = dayOf(Date.now())
  return {
    days: [
      {
        day: 0,
        agentId,
        input,
        output: 0,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        requests: 1,
        turns: 1,
        cost: input / 1_000_000,
        unpricedTokens: 0,
        cacheSaved: 0,
      },
    ],
    clock: [],
    models: [],
    projects: [],
    sources: { [agentId]: 'log' as UsageSource } as Partial<Record<AgentId, UsageSource>>,
    first: today,
    agents: [agentId],
    pricesAsOf: '2026-12-01',
  }
}

function makeTotal(total: number, cost: number): UsageTotal {
  return {
    total,
    byAgent: { 'claude-code': total },
    requests: 1,
    turns: 1,
    cost,
    unpricedTokens: 0,
    cacheSaved: 0,
  }
}

function makeAgentWithLimit(
  id: 'claude-code' | 'codex',
  name: string,
  usedPercent: number,
): AgentStatus {
  const limit: PlanLimit = {
    window: 'five_hour',
    label: '5-hour',
    usedPercent,
    resetsAt: Date.now() + 3_600_000,
    observedAt: Date.now() - 10_000,
    state: 'ok',
  }
  return {
    id,
    name,
    harnessId: id,
    harnessName: name,
    color: null,
    state: 'ready',
    installed: true,
    models: [],
    account: null,
    limits: [limit],
    capabilities: { reports: true, session: true, cancel: true, model: true, effort: false },
  } as unknown as AgentStatus
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
  }
}

describe('用量页独立设备筛选与窗口全局主机解耦（#3814）', () => {
  let stopFollow: (() => void) | null = null

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    hostAtMock.mockReset()
    hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
      if (method === 'usage.summary') return Promise.resolve(makeSummary(0))
      if (method === 'usage.total') return Promise.resolve(makeTotal(0, 0))
      return Promise.resolve(undefined)
    })
    usagePageShown(false)
    useViewStore.setState({ hostFilter: null })
    useHostsStore.setState({
      status: null,
      kept: [makeHost('host-a', 'Alpha'), makeHost('host-b', 'Beta')],
    })
    useUsageStore.setState({
      context: {},
      status: null,
      today: null,
      todayCost: null,
      filters: DEFAULT_FILTERS,
      hostFilter: null,
      ui: DEFAULT_USAGE_UI,
      generations: { agent: 0, figures: 0 },
      page: null,
      loading: false,
      error: null,
    })
    stopFollow = followUsageHosts()
  })

  afterEach(() => {
    usagePageShown(false)
    stopFollow?.()
    stopFollow = null
    vi.restoreAllMocks()
  })

  it('纯解析与安全回退：默认全部电脑，断开保留离线识别，移除安全回退', () => {
    const hosts = [makeHost('host-a', 'Alpha', ONLINE), makeHost('host-b', 'Beta', OFFLINE)]

    expect(resolveUsageHostKey(hosts, null)).toBe('all')
    expect(resolveUsageHostKey(hosts, THIS_COMPUTER)).toBeNull()
    expect(resolveUsageHostKey(hosts, 'host-a')).toBe('host-a')
    expect(resolveUsageHostKey(hosts, 'host-b')).toBe('host-b')
    expect(resolveUsageHostKey(hosts, 'removed-host')).toBe('all')
    expect(resolveUsageHostKey([], 'host-a')).toBeNull()

    // 仅聚焦离线远程主机时判定 away；本机、全部电脑、在线或已移除主机均为 null。
    expect(resolveUsageHostAway(hosts, 'host-b')?.id).toBe('host-b')
    expect(resolveUsageHostAway(hosts, 'host-a')).toBeNull()
    expect(resolveUsageHostAway(hosts, null)).toBeNull()
    expect(resolveUsageHostAway(hosts, THIS_COMPUTER)).toBeNull()
    expect(resolveUsageHostAway(hosts, 'removed-host')).toBeNull()

    // 仅当选中的远程主机被移除时回退为 null；本机选择不受远程主机变更影响。
    expect(pruneUsageHostFilter(hosts, null)).toBeNull()
    expect(pruneUsageHostFilter(hosts, THIS_COMPUTER)).toBe(THIS_COMPUTER)
    expect(pruneUsageHostFilter(hosts, 'host-a')).toBe('host-a')
    expect(pruneUsageHostFilter(hosts, 'host-b')).toBe('host-b')
    expect(pruneUsageHostFilter(hosts, 'removed-host')).toBeNull()
    expect(pruneUsageHostFilter([], THIS_COMPUTER)).toBe(THIS_COMPUTER)
    expect(pruneUsageHostFilter([], 'host-a')).toBeNull()
  })

  it('在用量页切换设备仅筛选用量视图，不反向修改左侧边栏和窗口全局主机范围', async () => {
    const summariesByHost: Record<string, UsageSummary> = {
      '': makeSummary(100),
      'host-a': makeSummary(200),
      'host-b': makeSummary(400),
    }
    hostAtMock.mockImplementation((hostId: string | null, method: string) => {
      if (method === 'usage.summary') return Promise.resolve(summariesByHost[hostId ?? ''])
      if (method === 'usage.sync') return Promise.resolve(undefined)
      if (method === 'usage.total') return Promise.resolve(makeTotal(500, 0.5))
      return Promise.resolve(undefined)
    })

    // 假设侧边栏全局固定在「本机」，用量页默认仍为「全部电脑」。
    useViewStore.setState({ hostFilter: THIS_COMPUTER })
    await flushMicrotasks()
    hostAtMock.mockClear()

    expect(useUsageStore.getState().hostFilter).toBeNull()
    expect(usageHosts()).toEqual([null, 'host-a', 'host-b'])
    expect(windowHost()).toEqual({ kind: 'one', hostId: null })
    expect(sidebarUsageHosts()).toEqual([null])

    usagePageShown(true)
    await flushMicrotasks()
    expect(useUsageStore.getState().page?.key).toBe('*')
    expect(useUsageStore.getState().page?.summary.days.reduce((sum, d) => sum + d.input, 0)).toBe(
      700,
    )

    // 在用量页切换到 host-a：仅向 host-a 重新查询，左侧边栏全局主机范围与 today 不受影响。
    hostAtMock.mockClear()
    setUsageHostFilter('host-a')
    await flushMicrotasks()

    expect(useViewStore.getState().hostFilter).toBe(THIS_COMPUTER)
    expect(windowHost()).toEqual({ kind: 'one', hostId: null })
    expect(windowHosts()).toEqual([null])
    expect(useUsageStore.getState().hostFilter).toBe('host-a')
    expect(usageHosts()).toEqual(['host-a'])
    expect(useUsageStore.getState().page?.key).toBe('host-a')
    expect(useUsageStore.getState().page?.summary.days.reduce((sum, d) => sum + d.input, 0)).toBe(
      200,
    )
    const summaryCalls = hostAtMock.mock.calls.filter(([, method]) => method === 'usage.summary')
    expect(summaryCalls.length).toBeGreaterThan(0)
    expect(summaryCalls.every(([hostId]) => hostId === 'host-a')).toBe(true)
    expect(hostAtMock.mock.calls.some(([, method]) => method === 'usage.total')).toBe(false)

    // 切去其他页面再切回用量页，保留运行期设备筛选状态 host-a。
    usagePageShown(false)
    expect(useUsageStore.getState().hostFilter).toBe('host-a')
    setUsageHostFilter(null)
    await flushMicrotasks()
    expect(useViewStore.getState().hostFilter).toBe(THIS_COMPUTER)
    expect(usageHosts()).toEqual([null, 'host-a', 'host-b'])
  })

  it('侧边栏切换全局主机仅刷新侧边栏今日用量，不打扰用量页筛选与数据', async () => {
    hostAtMock.mockImplementation((hostId: string | null, method: string) => {
      if (method === 'usage.summary')
        return Promise.resolve(makeSummary(hostId === 'host-a' ? 300 : 100))
      if (method === 'usage.total') {
        const totals: Record<string, UsageTotal> = {
          '': makeTotal(100, 0.1),
          'host-a': makeTotal(250, 0.25),
          'host-b': makeTotal(900, 0.9),
        }
        return Promise.resolve(totals[hostId ?? ''])
      }
      return Promise.resolve(undefined)
    })

    setUsageHostFilter('host-a')
    usagePageShown(true)
    await flushMicrotasks()
    expect(useUsageStore.getState().page?.key).toBe('host-a')
    hostAtMock.mockClear()

    // 侧边栏切到 host-b：仅刷新 today / todayCost，用量页保持 host-a 且不重查 usage.summary。
    useViewStore.setState({ hostFilter: 'host-b' })
    await flushMicrotasks()

    expect(useUsageStore.getState().hostFilter).toBe('host-a')
    expect(useUsageStore.getState().page?.key).toBe('host-a')
    expect(useUsageStore.getState().today).toBe(900)
    expect(useUsageStore.getState().todayCost).toBeCloseTo(0.9)
    expect(hostAtMock.mock.calls.some(([, method]) => method === 'usage.summary')).toBe(false)
    expect(
      hostAtMock.mock.calls
        .filter(([, method]) => method === 'usage.total')
        .map(([hostId]) => hostId),
    ).toEqual(['host-b'])
  })

  it('已选主机断开时保留筛选与上次缓存页，恢复在线后自动刷新', async () => {
    let hostAInput = 150
    hostAtMock.mockImplementation((hostId: string | null, method: string) => {
      if (method === 'usage.summary') {
        return Promise.resolve(makeSummary(hostId === 'host-a' ? hostAInput : 50))
      }
      if (method === 'usage.total') return Promise.resolve(makeTotal(50, 0.05))
      return Promise.resolve(undefined)
    })

    useViewStore.setState({ hostFilter: THIS_COMPUTER })
    setUsageHostFilter('host-a')
    usagePageShown(true)
    await flushMicrotasks()
    expect(useUsageStore.getState().page?.key).toBe('host-a')
    expect(useUsageStore.getState().page?.summary.days[0]?.input).toBe(150)

    // host-a 断开连接：不清空 hostFilter，保留上次缓存页，不报错，也不影响本机侧边栏。
    hostAtMock.mockClear()
    useHostsStore.setState({
      kept: [makeHost('host-a', 'Alpha', OFFLINE), makeHost('host-b', 'Beta', ONLINE)],
    })
    await flushMicrotasks()

    expect(useUsageStore.getState().hostFilter).toBe('host-a')
    expect(useUsageStore.getState().error).toBeNull()
    expect(useUsageStore.getState().page?.key).toBe('host-a')
    expect(useUsageStore.getState().page?.summary.days[0]?.input).toBe(150)
    expect(useViewStore.getState().hostFilter).toBe(THIS_COMPUTER)

    // host-a 重连上线后，用量页自动拉取最新数据。
    hostAInput = 360
    useHostsStore.setState({
      kept: [makeHost('host-a', 'Alpha', ONLINE), makeHost('host-b', 'Beta', ONLINE)],
    })
    await flushMicrotasks()

    expect(useUsageStore.getState().page?.key).toBe('host-a')
    expect(useUsageStore.getState().page?.summary.days[0]?.input).toBe(360)
  })

  it('已选远程主机从列表移除时安全回退到全部电脑（或仅本机）并刷新用量页', async () => {
    hostAtMock.mockImplementation((hostId: string | null, method: string) => {
      if (method === 'usage.summary') {
        if (hostId === 'host-a') return Promise.resolve(makeSummary(200))
        if (hostId === 'host-b') return Promise.resolve(makeSummary(300))
        return Promise.resolve(makeSummary(100))
      }
      if (method === 'usage.total') return Promise.resolve(makeTotal(100, 0.1))
      return Promise.resolve(undefined)
    })

    // 侧边栏选中 host-b，用量页选中 host-a。
    useViewStore.setState({ hostFilter: 'host-b' })
    setUsageHostFilter('host-a')
    usagePageShown(true)
    await flushMicrotasks()
    expect(useUsageStore.getState().page?.key).toBe('host-a')

    // 移除 host-a（仍剩 host-b）：用量页安全回退到全部电脑，侧边栏 host-b 不受影响。
    useHostsStore.setState({
      kept: [makeHost('host-b', 'Beta', ONLINE)],
    })
    await flushMicrotasks()

    expect(useUsageStore.getState().hostFilter).toBeNull()
    expect(useViewStore.getState().hostFilter).toBe('host-b')
    expect(usageHosts()).toEqual([null, 'host-b'])
    expect(useUsageStore.getState().page?.key).toBe('*')
    expect(useUsageStore.getState().page?.summary.days.reduce((sum, d) => sum + d.input, 0)).toBe(
      400,
    )

    // 再切到 host-b 后移除所有远程主机：安全回退为仅本机。
    setUsageHostFilter('host-b')
    await flushMicrotasks()
    expect(useUsageStore.getState().page?.key).toBe('host-b')

    useHostsStore.setState({ kept: [] })
    await flushMicrotasks()

    expect(useUsageStore.getState().hostFilter).toBeNull()
    expect(usageHosts()).toEqual([null])
    expect(useUsageStore.getState().page?.key).toBe('')
    expect(useUsageStore.getState().page?.summary.days.reduce((sum, d) => sum + d.input, 0)).toBe(
      100,
    )
  })

  it('usageChanged 事件按侧边栏全局主机与用量页本地主机分别独立响应', async () => {
    let localTotal = 100
    let hostAInput = 200
    hostAtMock.mockImplementation((hostId: string | null, method: string) => {
      if (method === 'usage.summary') {
        return Promise.resolve(makeSummary(hostId === 'host-a' ? hostAInput : 50))
      }
      if (method === 'usage.total') {
        return Promise.resolve(makeTotal(hostId === null ? localTotal : 999, 0.2))
      }
      return Promise.resolve(undefined)
    })

    // 侧边栏仅看本机，用量页仅看 host-a。
    useViewStore.setState({ hostFilter: THIS_COMPUTER })
    setUsageHostFilter('host-a')
    await loadToday()
    usagePageShown(true)
    await loadUsagePage()
    await flushMicrotasks()
    hostAtMock.mockClear()

    // host-a 产生新用量：仅更新用量页，不请求侧边栏 today。
    hostAInput = 550
    usageChanged('host-a')
    await flushMicrotasks()
    expect(useUsageStore.getState().page?.summary.days[0]?.input).toBe(550)
    expect(hostAtMock.mock.calls.some(([, method]) => method === 'usage.total')).toBe(false)

    // 本机产生新用量：仅更新侧边栏 today，不打扰正在看 host-a 的用量页。
    hostAtMock.mockClear()
    localTotal = 777
    usageChanged(null)
    await flushMicrotasks()
    expect(useUsageStore.getState().today).toBe(777)
    expect(hostAtMock.mock.calls.some(([, method]) => method === 'usage.summary')).toBe(false)

    // 双方都未选中的 host-b 产生事件：不发出任何 IPC 请求。
    hostAtMock.mockClear()
    usageChanged('host-b')
    await flushMicrotasks()
    expect(hostAtMock).not.toHaveBeenCalled()
  })

  it('计划限额卡片按用量页筛选主机范围过滤，不受侧边栏全局主机影响', () => {
    const localAgent = makeAgentWithLimit('claude-code', 'Claude Local', 20)
    const remoteAgent = makeAgentWithLimit('codex', 'Codex Alpha', 65)
    const agentsByHost = new Map<string | null, AgentStatus[]>([
      [null, [localAgent]],
      ['host-a', [remoteAgent]],
      ['host-b', []],
    ])

    // 侧边栏切到本机，用量页切到 host-a：usageHosts() 只包含 host-a，卡片只出 Codex Alpha。
    useViewStore.setState({ hostFilter: THIS_COMPUTER })
    setUsageHostFilter('host-a')
    const singleHostCards = usageCards(
      usageHosts().map((hostId) => ({ hostId, agents: agentsByHost.get(hostId) ?? [] })),
      new Map(),
      {},
      {},
      Date.now(),
    ).cards
    expect(singleHostCards.map((c) => `${c.hostId ?? 'local'}:${c.agentId}`)).toEqual([
      'host-a:codex',
    ])

    // 用量页切回全部电脑：卡片同时包含本机与 host-a 的账号，侧边栏依然停在本机。
    setUsageHostFilter(null)
    expect(useViewStore.getState().hostFilter).toBe(THIS_COMPUTER)
    const allHostCards = usageCards(
      usageHosts().map((hostId) => ({ hostId, agents: agentsByHost.get(hostId) ?? [] })),
      new Map(),
      {},
      {},
      Date.now(),
    ).cards
    expect(allHostCards.map((c) => `${c.hostId ?? 'local'}:${c.agentId}`)).toEqual([
      'local:claude-code',
      'host-a:codex',
    ])
  })
})
