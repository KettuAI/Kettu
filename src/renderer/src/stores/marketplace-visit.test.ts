import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMarketplaceStore } from './marketplace'

function makeHostMock() {
  const calls: string[] = []
  const callHost = vi.fn(async (method: string) => {
    calls.push(method)
    switch (method) {
      case 'market.connections':
        return { servers: [] }
      case 'market.mcpChecks':
        return {}
      case 'market.mcpToolChanges':
        return []
      case 'market.discoverMcp':
        return { agents: [] }
      case 'market.mcpTerminal':
        return []
      case 'market.keys':
        return []
      case 'market.skillTerminal':
        return []
      case 'market.commandsAndRoles':
        return { commands: [], roles: [] }
      default:
        return {}
    }
  })
  return { calls, callHost }
}

describe('createMarketplaceStore 辅助数据按需拉取与 TTL 缓存', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('进入目录首页仅按需拉取目录侧 5 项辅助状态，并在 30 秒新鲜期内切页零重复请求', async () => {
    const { calls, callHost } = makeHostMock()
    const store = createMarketplaceStore(
      callHost as unknown as Parameters<typeof createMarketplaceStore>[0],
      vi.fn() as unknown as Parameters<typeof createMarketplaceStore>[1],
    )

    store.getState().visitAuxiliary({ installed: false, item: false })
    await vi.runAllTimersAsync()

    expect(calls).toEqual([
      'market.connections',
      'market.mcpChecks',
      'market.mcpToolChanges',
      'market.discoverMcp',
      'market.mcpTerminal',
    ])

    // 10 秒后再次切回市场首页，应在 TTL 内完全跳过重复拉取
    vi.advanceTimersByTime(10_000)
    calls.length = 0
    store.getState().visitAuxiliary({ installed: false, item: false })
    await vi.runAllTimersAsync()
    expect(calls).toEqual([])

    // 切入已安装页签时，仅补拉此前未加载的 keys、skillTerminal 与 commandsAndRoles
    store.getState().visitAuxiliary({ installed: true, item: false })
    await vi.runAllTimersAsync()
    expect(calls).toEqual(['market.keys', 'market.skillTerminal', 'market.commandsAndRoles'])

    // 超过 30 秒 TTL 后再次进入目录首页，重新拉取目录侧辅助数据
    vi.advanceTimersByTime(31_000)
    calls.length = 0
    store.getState().visitAuxiliary({ installed: false, item: false })
    await vi.runAllTimersAsync()
    expect(calls).toEqual([
      'market.connections',
      'market.mcpChecks',
      'market.mcpToolChanges',
      'market.discoverMcp',
      'market.mcpTerminal',
    ])
  })

  it('同一辅助请求在途时自动去重，且已有 discovery 数据刷新时不闪回加载态', async () => {
    let resolveDiscovery!: (value: unknown) => void
    const callHost = vi.fn((method: string) => {
      if (method === 'market.discoverMcp') {
        return new Promise((res) => {
          resolveDiscovery = res
        })
      }
      if (method === 'market.mcpChecks') return Promise.resolve({})
      if (method === 'market.mcpToolChanges' || method === 'market.mcpTerminal') {
        return Promise.resolve([])
      }
      if (method === 'market.connections') return Promise.resolve({ servers: [] })
      return Promise.resolve({})
    })
    const store = createMarketplaceStore(
      callHost as unknown as Parameters<typeof createMarketplaceStore>[0],
      vi.fn() as unknown as Parameters<typeof createMarketplaceStore>[1],
    )

    // 连续触发两次 visitAuxiliary，market.discoverMcp 应只发一次
    store.getState().visitAuxiliary({ installed: false, item: false })
    store.getState().visitAuxiliary({ installed: false, item: false })
    const discoveryCalls = callHost.mock.calls.filter(([method]) => method === 'market.discoverMcp')
    expect(discoveryCalls).toHaveLength(1)
    expect(store.getState().discoveryLoading).toBe(true)

    resolveDiscovery({ agents: [] })
    await vi.runAllTimersAsync()
    expect(store.getState().discoveryLoading).toBe(false)
    expect(store.getState().discovery).toEqual({ agents: [] })

    // 已有 discovery 数据时再次强制刷新，不应重新置回 discoveryLoading=true 导致界面闪烁
    let resolveSecond!: (value: unknown) => void
    callHost.mockImplementationOnce(() => new Promise((res) => (resolveSecond = res)))
    const p = store.getState().loadDiscovery()
    expect(store.getState().discoveryLoading).toBe(false)
    resolveSecond({ agents: [] })
    await p
  })
})
