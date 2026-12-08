import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const attachMock = vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>()
const notifyMock = vi.fn<(method: string, params: Record<string, unknown>) => void>()
const setSinkMock = vi.fn()

type StoreSubscriber = (
  state: { byId: Record<string, { stale?: boolean; activity?: boolean }> },
  previous: { byId: Record<string, { stale?: boolean; activity?: boolean }> },
) => void

let terminalStoreState: { byId: Record<string, { stale?: boolean; activity?: boolean }> } = {
  byId: {},
}
const storeSubscribers = new Set<StoreSubscriber>()

function setTerminalsById(byId: Record<string, { stale?: boolean; activity?: boolean }>): void {
  const prev = terminalStoreState
  terminalStoreState = { byId }
  for (const subscriber of storeSubscribers) subscriber(terminalStoreState, prev)
}

class FakeElement {
  className = ''
  dataset: Record<string, string> = {}
  parent: FakeElement | null = null
  children: FakeElement[] = []
  isConnected = false
  appendChild(child: FakeElement): FakeElement {
    child.parent = this
    child.isConnected = true
    this.children.push(child)
    return child
  }
  remove(): void {
    if (this.parent) {
      this.parent.children = this.parent.children.filter((c) => c !== this)
      this.parent = null
    }
    this.isConnected = false
  }
  addEventListener(): void {}
  closest(): null {
    return null
  }
  querySelectorAll(): FakeElement[] {
    return []
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 800, height: 400 }
  }
}

const createdTerms: FakeTerminal[] = []

class FakeTerminal {
  element: FakeElement | null = null
  cols = 80
  rows = 24
  options: Record<string, unknown> = {}
  buffer = { active: { viewportY: 0, baseY: 0, cursorX: 0, cursorY: 0 } }
  written: string[] = []
  disposeCount = 0
  loadAddon(): void {}
  attachCustomKeyEventHandler(): void {}
  onData(): { dispose(): void } {
    return { dispose: () => undefined }
  }
  open(el: FakeElement): void {
    this.element = el
  }
  write(data: string, cb?: () => void): void {
    this.written.push(data)
    cb?.()
  }
  reset(): void {}
  resize(cols: number, rows: number): void {
    this.cols = cols
    this.rows = rows
  }
  refresh(): void {}
  scrollToBottom(): void {}
  scrollToLine(): void {}
  hasSelection(): boolean {
    return false
  }
  getSelection(): string {
    return ''
  }
  clearSelection(): void {}
  focus(): void {}
  paste(): void {}
  dispose(): void {
    this.disposeCount += 1
  }
  constructor() {
    createdTerms.push(this)
  }
}

vi.mock('@xterm/xterm', () => ({ Terminal: FakeTerminal }))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    proposeDimensions() {
      return { cols: 80, rows: 24 }
    }
  },
}))
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    onContextLoss(): void {}
    dispose(): void {}
  },
}))
vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class {},
}))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('@renderer/app/events', () => ({ emitAppEvent: vi.fn() }))
vi.mock('@renderer/features/session/open-link', () => ({ openSessionLink: vi.fn() }))
vi.mock('@renderer/lib/css-color', () => ({
  createCssColorResolver: () => ({
    resolve: (value: string) => value,
    dispose: () => undefined,
  }),
}))
vi.mock('@renderer/lib/host', () => ({
  terminals: (method: string, params: Record<string, unknown>) => attachMock(method, params),
  notifyTerminal: (method: string, params: Record<string, unknown>) => notifyMock(method, params),
}))
vi.mock('@renderer/lib/platform', () => ({ isMac: true, isMod: () => false, isWeb: false }))
vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: { getState: () => ({ byId: {} }) },
}))
vi.mock('@renderer/stores/settings', () => ({
  useSettingsStore: {
    getState: () => ({
      settings: {
        terminal: { fontFamily: '', fontSize: 13, ctrlCopyPaste: false },
        appearance: { fonts: { code: '', codeCjk: '' } },
      },
    }),
    subscribe: vi.fn(() => () => undefined),
  },
}))
vi.mock('@renderer/stores/terminals', () => ({
  holdsTerminalInput: () => false,
  setSink: (...args: unknown[]) => setSinkMock(...args),
  useTerminalsStore: {
    getState: () => terminalStoreState,
    setState: (updater: (s: typeof terminalStoreState) => Partial<typeof terminalStoreState>) => {
      const next = { ...terminalStoreState, ...updater(terminalStoreState) }
      terminalStoreState = next
    },
    subscribe: (listener: StoreSubscriber) => {
      storeSubscribers.add(listener)
      return () => storeSubscribers.delete(listener)
    },
  },
}))
vi.mock('@renderer/stores/themes', () => ({ onColorsChange: vi.fn() }))
vi.mock('@renderer/features/terminal/font-stack', () => ({ terminalFontStack: () => 'monospace' }))
vi.mock('@renderer/features/terminal/shell-integration', () => ({
  attachShellIntegration: () => ({ jump: () => false, dispose: vi.fn() }),
}))
vi.mock('@renderer/features/terminal/terminal-keys', () => ({
  createTerminalKeyController: () => ({ handleKey: () => true, handlePaste: () => undefined }),
}))
vi.mock('@renderer/features/terminal/unicode-provider', () => ({
  MODERN_UNICODE_PROVIDER: {},
  MODERN_UNICODE_VERSION: '15',
}))

describe('xterm-registry hidden instance LRU pool', () => {
  beforeEach(() => {
    vi.resetModules()
    attachMock.mockReset()
    notifyMock.mockReset()
    setSinkMock.mockReset()
    createdTerms.length = 0
    storeSubscribers.clear()
    terminalStoreState = { byId: {} }

    vi.stubGlobal('document', {
      documentElement: {},
      fonts: { load: vi.fn(async () => []) },
      createElement: () => new FakeElement(),
    })
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }))
    vi.stubGlobal('requestAnimationFrame', () => 0)
    attachMock.mockImplementation(async (method, params) => {
      if (method === 'terminals.attach') return { replay: `replay:${String(params.id)}` }
      return undefined
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('evicts the least-recently-hidden non-stale instances past MAX_HIDDEN_INSTANCES, detaches host, and re-attaches on return', async () => {
    const registry = await import('@renderer/features/terminal/xterm-registry')
    const total = registry.MAX_HIDDEN_INSTANCES + 2
    const ids = Array.from({ length: total }, (_, i) => `t${i + 1}`)
    setTerminalsById(Object.fromEntries(ids.map((id) => [id, { stale: false }])))

    const container = new FakeElement() as unknown as HTMLElement
    const firstInstances = new Map<string, Awaited<ReturnType<typeof registry.getInstance>>>()

    // 依次挂载再卸载前 MAX_HIDDEN_INSTANCES 个终端，不应触发任何驱逐。
    for (let i = 0; i < registry.MAX_HIDDEN_INSTANCES; i++) {
      const id = ids[i]!
      const inst = await registry.getInstance(id)
      firstInstances.set(id, inst)
      registry.mount(inst, container, false)
      registry.unmount(inst, container)
    }
    expect(notifyMock).not.toHaveBeenCalledWith('terminals.detach', expect.anything())

    // 重新查看 t1 刷新其 LRU 顺序，使 t2 成为最久未查看的隐藏实例。
    registry.mount(firstInstances.get('t1')!, container, false)
    registry.unmount(firstInstances.get('t1')!, container)

    // 隐藏第 7 个终端：应驱逐 t2 并通知宿主 detach，而 t1 仍保留。
    const t7 = await registry.getInstance(ids[registry.MAX_HIDDEN_INSTANCES]!)
    registry.mount(t7, container, false)
    registry.unmount(t7, container)

    expect(notifyMock).toHaveBeenCalledWith('terminals.detach', { id: 't2' })
    expect((firstInstances.get('t2')!.term as unknown as FakeTerminal).disposeCount).toBe(1)
    expect((firstInstances.get('t1')!.term as unknown as FakeTerminal).disposeCount).toBe(0)

    // 再次切回被驱逐的 t2：应创建新实例并重新向宿主 attach 拉取 replay。
    attachMock.mockClear()
    const recreated = await registry.getInstance('t2')
    expect(recreated).not.toBe(firstInstances.get('t2'))
    expect(attachMock).toHaveBeenCalledWith('terminals.attach', { id: 't2' })
    expect((recreated.term as unknown as FakeTerminal).written).toContain('replay:t2')
  })

  it('skips stale hidden instances when evicting and evicts unmounted orphan instances after microtask', async () => {
    const registry = await import('@renderer/features/terminal/xterm-registry')
    const ids = Array.from({ length: registry.MAX_HIDDEN_INSTANCES + 2 }, (_, i) => `s${i + 1}`)
    // 将最早隐藏的 s1 标为 stale（宿主重启后无 replay），其余为正常存活终端。
    setTerminalsById(Object.fromEntries(ids.map((id, i) => [id, { stale: i === 0 }])))

    const container = new FakeElement() as unknown as HTMLElement
    const map = new Map<string, Awaited<ReturnType<typeof registry.getInstance>>>()
    for (let i = 0; i < registry.MAX_HIDDEN_INSTANCES; i++) {
      const id = ids[i]!
      const inst = await registry.getInstance(id)
      map.set(id, inst)
      registry.mount(inst, container, false)
      registry.unmount(inst, container)
    }

    // 模拟快速切换导致的“已创建但从未调用 mount() 的孤儿实例”。
    await registry.getInstance(ids[registry.MAX_HIDDEN_INSTANCES]!)
    await Promise.resolve()
    await Promise.resolve()

    // 应跳过 stale 的 s1，转而驱逐最早的非 stale 终端 s2。
    expect(notifyMock).not.toHaveBeenCalledWith('terminals.detach', { id: 's1' })
    expect((map.get('s1')!.term as unknown as FakeTerminal).disposeCount).toBe(0)
    expect(notifyMock).toHaveBeenCalledWith('terminals.detach', { id: 's2' })
    expect((map.get('s2')!.term as unknown as FakeTerminal).disposeCount).toBe(1)
  })

  it('disposes cleanly and detaches host if a terminal is removed while terminals.attach is in flight', async () => {
    const registry = await import('@renderer/features/terminal/xterm-registry')
    let resolveAttach!: (value: { replay: string }) => void
    attachMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAttach = resolve
        }),
    )
    setTerminalsById({ racing: { stale: false } })

    const creating = registry.getInstance('racing')
    // 等待 loadModules 完成并进入 terminals.attach 挂起态。
    await vi.waitFor(() =>
      expect(attachMock).toHaveBeenCalledWith('terminals.attach', { id: 'racing' }),
    )

    // 在 attach 返回前终端已被宿主移除。
    setTerminalsById({})
    resolveAttach({ replay: 'late' })
    const inst = await creating

    expect((inst.term as unknown as FakeTerminal).disposeCount).toBe(1)
    expect(notifyMock).toHaveBeenCalledWith('terminals.detach', { id: 'racing' })
  })
})
