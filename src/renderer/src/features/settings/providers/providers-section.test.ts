import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  DiscoveredConfigProvider,
  ModelProvider,
  ProviderCreateInput,
  ProviderImportInput,
  ProviderImportResult,
  ProviderTestInput,
  ProviderTestResult,
} from '@shared/providers'
import type { HostRequest } from '@renderer/lib/host'
import type {
  HostProvidersState,
  PendingProviderImport,
  ProvidersScopeActions,
} from '@renderer/stores/providers'
import {
  STALE_PROVIDER_TARGET_ERROR,
  applyProvidersDiscoverError,
  applyProvidersDiscoverResult,
  createProvidersSectionState,
  finishProviderRetry,
  openAddProviderDialog,
  providersHostTargetOf,
  setAddProviderDialogOpen,
  setImportDialogTarget,
  setKeyDialogTarget,
  startProviderRetry,
  syncProvidersSectionState,
} from './providers-section-state'

// ---- Minimal React hooks test harness (no react-dom dependency) ----

interface EffectSlot {
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
  cleanup?: (() => void) | void
}

interface StagedEffect {
  idx: number
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
}

interface MemoSlot {
  deps: readonly unknown[] | undefined
  value: unknown
}

interface HookInstance {
  cursor: number
  states: { value: unknown }[]
  refs: { current: unknown }[]
  memos: (MemoSlot | undefined)[]
  layoutEffects: (EffectSlot | undefined)[]
  stagedLayoutEffects: StagedEffect[]
  pendingLayoutEffects: number[]
  effects: (EffectSlot | undefined)[]
  stagedEffects: StagedEffect[]
  pendingEffects: number[]
  rendering: boolean
  renderDirty: boolean
  mounted: boolean
  renderFn: () => unknown
  lastResult: unknown
}

let activeInstance: HookInstance | null = null
let idCounter = 0

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
  return false
}

function flushSlotList(slots: (EffectSlot | undefined)[], pending: number[]): void {
  const queue = pending.splice(0)
  for (const idx of queue) {
    const slot = slots[idx]
    if (!slot) continue
    if (typeof slot.cleanup === 'function') slot.cleanup()
    slot.cleanup = slot.create()
  }
}

function runRender<T>(inst: HookInstance, flushEffects = true): T {
  const prev = activeInstance
  activeInstance = inst
  inst.rendering = true
  try {
    let passes = 0
    do {
      inst.renderDirty = false
      inst.cursor = 0
      inst.stagedLayoutEffects.length = 0
      inst.stagedEffects.length = 0
      inst.lastResult = inst.renderFn()
      passes += 1
      if (passes > 25) throw new Error('Too many render-phase state updates')
    } while (inst.renderDirty)
  } finally {
    inst.rendering = false
    activeInstance = prev
  }

  for (const staged of inst.stagedLayoutEffects) {
    const existing = inst.layoutEffects[staged.idx]
    if (!existing || depsChanged(existing.deps, staged.deps)) {
      inst.layoutEffects[staged.idx] = {
        deps: staged.deps,
        create: staged.create,
        cleanup: existing?.cleanup,
      }
      inst.pendingLayoutEffects.push(staged.idx)
    }
  }
  inst.stagedLayoutEffects.length = 0

  for (const staged of inst.stagedEffects) {
    const existing = inst.effects[staged.idx]
    if (!existing || depsChanged(existing.deps, staged.deps)) {
      inst.effects[staged.idx] = {
        deps: staged.deps,
        create: staged.create,
        cleanup: existing?.cleanup,
      }
      inst.pendingEffects.push(staged.idx)
    }
  }
  inst.stagedEffects.length = 0

  // Layout effects always run synchronously on commit before passive effects.
  flushSlotList(inst.layoutEffects, inst.pendingLayoutEffects)
  if (flushEffects) flushSlotList(inst.effects, inst.pendingEffects)
  return inst.lastResult as T
}

function mountHook<T>(renderFn: () => T) {
  const inst: HookInstance = {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    layoutEffects: [],
    stagedLayoutEffects: [],
    pendingLayoutEffects: [],
    effects: [],
    stagedEffects: [],
    pendingEffects: [],
    rendering: false,
    renderDirty: false,
    mounted: true,
    renderFn,
    lastResult: undefined,
  }
  runRender<T>(inst)
  return {
    get current(): T {
      return inst.lastResult as T
    },
    rerender(nextRender?: () => T, flushEffects = true): T {
      if (nextRender) inst.renderFn = nextRender
      return runRender<T>(inst, flushEffects)
    },
    unmount(): void {
      inst.mounted = false
      for (const slot of inst.layoutEffects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      inst.layoutEffects.length = 0
      inst.pendingLayoutEffects.length = 0
      inst.effects.length = 0
      inst.pendingEffects.length = 0
    },
  }
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useId: () => {
      const inst = activeInstance
      if (!inst) return actual.useId()
      const idx = inst.cursor++
      if (!(idx in inst.states)) inst.states[idx] = { value: `test-id-${++idCounter}` }
      return inst.states[idx]!.value as string
    },
    useState: <S>(initial: S | (() => S)) => {
      const inst = activeInstance
      if (!inst) return actual.useState(initial)
      const idx = inst.cursor++
      if (!(idx in inst.states)) {
        inst.states[idx] = {
          value: typeof initial === 'function' ? (initial as () => S)() : initial,
        }
      }
      const setState = (next: S | ((prev: S) => S)) => {
        if (!inst.mounted) return
        const prev = inst.states[idx]!.value as S
        const resolved = typeof next === 'function' ? (next as (p: S) => S)(prev) : next
        if (Object.is(prev, resolved)) return
        inst.states[idx]!.value = resolved
        if (inst.rendering) {
          inst.renderDirty = true
        } else {
          runRender(inst)
        }
      }
      return [inst.states[idx]!.value as S, setState] as const
    },
    useRef: <T>(initial: T) => {
      const inst = activeInstance
      if (!inst) return actual.useRef(initial)
      const idx = inst.cursor++
      if (!(idx in inst.refs)) inst.refs[idx] = { current: initial }
      return inst.refs[idx] as { current: T }
    },
    useMemo: <T>(factory: () => T, deps: readonly unknown[]) => {
      const inst = activeInstance
      if (!inst) return actual.useMemo(factory, deps)
      const idx = inst.cursor++
      const slot = inst.memos[idx]
      if (!slot || depsChanged(slot.deps, deps)) {
        const value = factory()
        inst.memos[idx] = { deps, value }
        return value
      }
      return slot.value as T
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) => {
      const inst = activeInstance
      if (!inst) return actual.useCallback(fn, deps)
      const idx = inst.cursor++
      const slot = inst.memos[idx]
      if (!slot || depsChanged(slot.deps, deps)) {
        inst.memos[idx] = { deps, value: fn }
        return fn
      }
      return slot.value as T
    },
    useLayoutEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      const inst = activeInstance
      if (!inst) return actual.useLayoutEffect(create, deps)
      const idx = inst.cursor++
      inst.stagedLayoutEffects.push({ idx, deps, create })
    },
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      const inst = activeInstance
      if (!inst) return actual.useEffect(create, deps)
      const idx = inst.cursor++
      inst.stagedEffects.push({ idx, deps, create })
    },
  }
})

// ---- Deferred & fixture helpers ----

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

function makeProvider(id: string, name = `Provider ${id}`): ModelProvider {
  return {
    id,
    name,
    kind: 'custom',
    icon: 'custom',
    presetId: null,
    endpoints: { chat: `https://${id}.example.com/v1` },
    authKind: 'bearer',
    headers: {},
    isLocal: false,
    key: { set: true, last4: '1234' },
    models: [],
    status: {
      state: 'auth_error',
      checkedAt: 1_700_000_000_000,
      latencyMs: null,
      httpStatus: 401,
      error: 'Invalid key',
    },
    balanceSpec: null,
    balance: null,
    quotaSpec: null,
    budget: null,
    currency: 'USD',
    followPresetUpdates: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  }
}

function makeDiscovered(id: string, hostLabel: string): DiscoveredConfigProvider {
  return {
    id,
    agentId: 'claude-code',
    harnessId: 'claude-code',
    sourceFile: `/Users/tester/.claude/${id}.json`,
    sourceFileName: `${id}.json`,
    baseUrl: `https://${hostLabel}/v1`,
    hostLabel,
    endpointField: 'ANTHROPIC_BASE_URL',
    authKind: 'bearer',
    protocol: 'anthropic',
    keyFound: true,
    keyLast4: '9999',
    isLocal: false,
  }
}

// ---- Mocks for useProvidersSection and ImportConfigProviderDialog ----

interface HostHarness {
  hostId: string | null
  request: ReturnType<typeof vi.fn<HostRequest>>
  actions: ProvidersScopeActions
  providersState: HostProvidersState
}

let currentHost: HostHarness
let providersSectionActive = true
let pendingImportState: PendingProviderImport | null = null

const toastMock = vi.fn<(...args: unknown[]) => void>()
const loadHostProvidersMock = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve())
const clearPendingProviderImportMock = vi.fn((nonce?: number) => {
  if (pendingImportState && (nonce === undefined || pendingImportState.nonce === nonce)) {
    pendingImportState = null
  }
})
const reloadAgentProviderConfigMock = vi.fn<(...args: unknown[]) => Promise<void>>(() =>
  Promise.resolve(),
)
const openProviderSettingsMock = vi.fn<(...args: unknown[]) => void>()

function createHostHarness(hostId: string | null, providers: ModelProvider[] = []): HostHarness {
  const request = vi.fn<HostRequest>()
  const actions: ProvidersScopeActions = {
    refresh: vi.fn(() => Promise.resolve()),
    test: vi.fn(() =>
      Promise.resolve<ProviderTestResult>({
        outcome: 'ok',
        isLocal: false,
        latencyMs: 12,
        models: [],
        message: null,
      }),
    ),
    createProvider: vi.fn((input: ProviderCreateInput) =>
      Promise.resolve(makeProvider(`created-${hostId ?? 'local'}`, input.name)),
    ),
    updateProvider: vi.fn(() => Promise.resolve(makeProvider('updated'))),
    updateProviderModels: vi.fn(() => Promise.resolve(makeProvider('updated'))),
    addProviderModel: vi.fn(() => Promise.resolve(makeProvider('updated'))),
    setKey: vi.fn((id: string) => Promise.resolve(makeProvider(id))),
    confirmKey: vi.fn((provider: ModelProvider) => Promise.resolve(provider)),
    clearKey: vi.fn((id: string) => Promise.resolve(makeProvider(id))),
    removeProvider: vi.fn(() => Promise.resolve()),
    refreshBalance: vi.fn(() => Promise.resolve(null)),
    syncModels: vi.fn((providerId: string) =>
      Promise.resolve({ providerId, upstreamCount: 0, added: [], missing: [], unchanged: [] }),
    ),
    applyModelSync: vi.fn(() => Promise.resolve(makeProvider('synced'))),
    refreshModels: vi.fn(() => Promise.resolve({ updatedIds: [] })),
  }
  return {
    hostId,
    request,
    actions,
    providersState: {
      loaded: true,
      loading: false,
      error: null,
      windowRevoked: false,
      providers,
      presets: {
        sequence: 1,
        updatedAt: '2026-01-01T00:00:00.000Z',
        pricesAsOf: '2026-01-01',
        source: 'bundled',
        presets: [],
      },
    },
  }
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@hugeicons/core-free-icons', () => ({
  Add01Icon: 'Add01Icon',
  ArrowDown01Icon: 'ArrowDown01Icon',
  ArrowRight01Icon: 'ArrowRight01Icon',
  ArrowUpRight01Icon: 'ArrowUpRight01Icon',
  CheckmarkCircle02Icon: 'CheckmarkCircle02Icon',
  Exchange01Icon: 'Exchange01Icon',
  File01Icon: 'File01Icon',
  MoreHorizontalIcon: 'MoreHorizontalIcon',
  PlugSocketIcon: 'PlugSocketIcon',
  RefreshIcon: 'RefreshIcon',
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => null,
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => null,
}))

vi.mock('@renderer/components/providers/provider-mark', () => ({
  ProviderMark: () => null,
}))

vi.mock('@renderer/features/account/model', () => ({
  joinPlanTier: (label: string) => label,
}))

vi.mock('@renderer/features/agents/readiness', () => ({
  usesModelProviders: () => false,
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}))

vi.mock('@renderer/stores/protocol-bridge', () => ({
  ensureProtocolBridge: vi.fn(),
}))

vi.mock('../agent-helpers', () => ({
  VENDORS: {},
}))

vi.mock('../agent-protocol-bridge-status', () => ({
  ProtocolBridgeRowStatus: () => null,
}))

vi.mock('../agent-gateway-row', () => ({
  AgentGatewayRow: () => null,
  GatewayFootnote: () => null,
}))

vi.mock('../agent-provider-row', () => ({
  AgentProviderRow: () => null,
}))

vi.mock('@renderer/stores/model-menu-request', () => ({
  openModelMenu: vi.fn(),
}))

vi.mock('@renderer/stores/provider-search-request', () => ({
  clearProviderSearchRequest: vi.fn(),
  useProviderSearchRequest: (selector: (s: { query: string | null }) => unknown) =>
    selector({ query: null }),
}))

vi.mock('./helpers', () => ({
  enabledModelsCount: () => 0,
  formatNameList: (items: readonly string[]) => items.join(', '),
  hostOfEndpoints: () => '',
  openExternalUrl: vi.fn(),
  protocolShortName: (protocol: string) => protocol,
}))

vi.mock('./providers.css', () => ({}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}))

vi.mock('@renderer/lib/host-features', () => ({
  useHostContext: () => ({ host: 'this computer' }),
}))

vi.mock('@renderer/stores/agents', () => ({
  agentName: (agentId: string) => agentId,
}))

vi.mock('@renderer/stores/agent-providers', () => ({
  AGENT_OFFICIAL_ROW_ID: '__official__',
  bindAgentProvidersSelection: vi.fn(),
  getAgentProviderConfig: vi.fn(() => ({ bindings: [] })),
  patchAgentProviderBinding: vi.fn(),
  refreshHostProviderModels: vi.fn(),
  reloadAgentProviderConfig: (...args: unknown[]) => reloadAgentProviderConfigMock(...args),
  reloadHostProvidersList: vi.fn(),
  setAgentOfficialDisabled: vi.fn(),
  toggleAgentProvider: vi.fn(),
  useAgentProviderConfig: vi.fn(() => ({ providers: [], config: { bindings: [] } })),
  useAgentProviderPendingRows: vi.fn(() => ({})),
}))

vi.mock('@renderer/stores/connection', () => ({
  useConnectionStore: (selector: (s: { agentHost: string }) => unknown) =>
    selector({ agentHost: 'connected' }),
}))

vi.mock('@renderer/stores/host-scope', () => ({
  useHostScope: () => ({
    hostId: currentHost.hostId,
    request: currentHost.request,
  }),
  useSettingsHostStore: Object.assign(
    (selector: (s: { hostId: string | null }) => unknown) =>
      selector({ hostId: currentHost.hostId }),
    {
      subscribe: vi.fn(() => () => {}),
      getState: () => ({ hostId: currentHost.hostId }),
      setState: vi.fn(),
    },
  ),
}))

vi.mock('@renderer/stores/providers', () => ({
  clearPendingProviderImport: (nonce?: number) => clearPendingProviderImportMock(nonce),
  loadHostProviders: (...args: unknown[]) => loadHostProvidersMock(...args),
  useHostProviders: () => currentHost.providersState,
  usePendingProviderImport: () => pendingImportState,
  useProvidersActions: () => currentHost.actions,
}))

vi.mock('@renderer/stores/view', () => {
  const getState = () => ({
    settings: {
      open: providersSectionActive,
      section: providersSectionActive ? 'providers' : 'general',
      item: null,
    },
    archivedFilter: null,
  })
  return {
    openProviderSettings: (...args: unknown[]) => openProviderSettingsMock(...args),
    useViewStore: Object.assign(
      (selector: (s: ReturnType<typeof getState>) => unknown) => selector(getState()),
      {
        subscribe: vi.fn(() => () => {}),
        getState,
        setState: vi.fn(),
      },
    ),
  }
})

vi.mock('../host-sections', () => ({
  openHostSettingsItem: vi.fn(),
}))

const AddProviderDialogStub = vi.fn(() => null)
const UpdateKeyDialogStub = vi.fn(() => null)
const ProviderDetailPageStub = vi.fn(() => null)
const DiscoveredStripStub = vi.fn(() => null)
const ProviderListTableStub = vi.fn(() => null)
const EmptyProvidersCatalogStub = vi.fn(() => null)
const SetButtonStub = vi.fn(() => null)

const { lazyPartTargets, lazyPartLoads } = vi.hoisted(() => ({
  lazyPartTargets: new WeakMap<object, unknown>(),
  lazyPartLoads: [] as Promise<void>[],
}))

vi.mock('@renderer/components/lazy-part', () => ({
  Placeholder: {},
  lazyPart: (load: () => Promise<{ default: unknown }>) => {
    function LazyPartStub(): null {
      return null
    }
    const ready = load().then((mod) => {
      lazyPartTargets.set(LazyPartStub, mod.default)
    })
    lazyPartLoads.push(ready)
    return Object.assign(LazyPartStub, { preload: () => ready })
  },
}))

vi.mock('./add-provider-dialog', () => ({
  AddProviderDialog: AddProviderDialogStub,
}))

vi.mock('./provider-detail-dialogs', () => ({
  EditEndpointsDialog: () => null,
  RemoveProviderConfirmDialog: () => null,
  UpdateKeyDialog: UpdateKeyDialogStub,
}))

vi.mock('./provider-detail-page', () => ({
  ProviderDetailPage: ProviderDetailPageStub,
}))

vi.mock('./providers-rows', () => ({
  DiscoveredStrip: DiscoveredStripStub,
  EmptyProvidersCatalog: EmptyProvidersCatalogStub,
  ProviderListTable: ProviderListTableStub,
}))

vi.mock('../controls', () => ({
  ControlError: () => null,
  Pill: () => null,
  SetButton: SetButtonStub,
  SettingSelect: () => null,
  SettingSwitch: () => null,
  WindowRevokedNotice: () => null,
}))

vi.mock('../rows', () => ({
  GroupLabel: () => null,
  PendingCard: () => null,
}))

vi.mock('@renderer/components/ui/dialog', () => ({
  Dialog: ({ children }: { children?: ReactNode }) => children ?? null,
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => children ?? null,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => children ?? null,
  DropdownMenuItem: ({ children }: { children?: ReactNode }) => children ?? null,
  DropdownMenuSeparator: () => null,
  DropdownMenuTrigger: () => null,
}))

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  hasCaptionButtons: false,
  TITLE_ROW: 44,
}))

vi.mock('../settings-dialog', () => ({
  DIALOG_FIELD: 'field',
  SettingsDialogBody: ({ children }: { children?: ReactNode }) => children ?? null,
  SettingsDialogContent: ({ children }: { children?: ReactNode }) => children ?? null,
  SettingsDialogFooter: ({ children }: { children?: ReactNode }) => children ?? null,
  SettingsDialogHeader: ({ children }: { children?: ReactNode }) => children ?? null,
  SettingsField: ({ children }: { children?: ReactNode }) => children ?? null,
}))

// ---- Element-tree lookup helper ----

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (
    node == null ||
    typeof node === 'boolean' ||
    typeof node === 'string' ||
    typeof node === 'number'
  ) {
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out)
    return out
  }
  if (isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) out.push(node)
    if ('children' in node.props) findElements(node.props.children as ReactNode, predicate, out)
  }
  return out
}

function findOne(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>> | null {
  return (
    findElements(
      node,
      (el) =>
        el.type === type ||
        (typeof el.type === 'function' && lazyPartTargets.get(el.type) === type),
    )[0] ?? null
  )
}

// ---- Test suite ----

describe('providers-section-state pure transitions', () => {
  it('clears discovered entries, open dialogs, and retrying state on host switch and remote disconnect fallback', () => {
    const providerA = makeProvider('prov-a')
    const entryA = makeDiscovered('disc-a', 'host-a.api')
    let state = createProvidersSectionState('host-a')
    const targetA0 = providersHostTargetOf(state)

    state = applyProvidersDiscoverResult(state, targetA0, 1, 1, [entryA])
    state = openAddProviderDialog(state, targetA0, { kind: 'custom' })
    state = setKeyDialogTarget(state, targetA0, providerA)
    state = setImportDialogTarget(state, targetA0, entryA)
    state = startProviderRetry(state, targetA0, providerA.id, 1)

    expect(state.discovered).toEqual([entryA])
    expect(state.addState.open).toBe(true)
    expect(state.keyTarget).toBe(providerA)
    expect(state.importing).toBe(entryA)
    expect(state.retrying).toEqual({ providerId: providerA.id, seq: 1 })

    // Remote host goes offline -> fallback to local host (null).
    const fallback = syncProvidersSectionState(state, null, true)
    expect(fallback.hostId).toBeNull()
    expect(fallback.hostEpoch).toBe(1)
    expect(fallback.discovered).toEqual([])
    expect(fallback.addState).toEqual({ open: false, start: { kind: 'pick' } })
    expect(fallback.keyTarget).toBeNull()
    expect(fallback.importing).toBeNull()
    expect(fallback.retrying).toBeNull()

    // Reconnecting and returning to host-a bumps hostEpoch again and does not resurrect old state.
    const backToA = syncProvidersSectionState(fallback, 'host-a', true)
    expect(backToA.hostId).toBe('host-a')
    expect(backToA.hostEpoch).toBe(2)
    expect(backToA.discovered).toEqual([])
    expect(backToA.addState.open).toBe(false)
    expect(backToA.keyTarget).toBeNull()
    expect(backToA.importing).toBeNull()

    // Stale async response or dialog callback from epoch 0 on host-a is rejected in epoch 2.
    expect(applyProvidersDiscoverResult(backToA, targetA0, 1, 1, [entryA])).toBe(backToA)
    expect(openAddProviderDialog(backToA, targetA0, { kind: 'pick' })).toBe(backToA)
    expect(setKeyDialogTarget(backToA, targetA0, providerA)).toBe(backToA)
    expect(setImportDialogTarget(backToA, targetA0, entryA)).toBe(backToA)
  })

  it('rejects out-of-order discovery results/errors and cross-host retry completions', () => {
    const entryA = makeDiscovered('disc-a', 'host-a.api')
    const entryB = makeDiscovered('disc-b', 'host-b.api')

    const stateA = createProvidersSectionState('host-a')
    const targetA = providersHostTargetOf(stateA)
    // Out-of-order discovery on same host (seq 1 arrives after seq 2 started).
    expect(applyProvidersDiscoverResult(stateA, targetA, 1, 2, [entryA])).toBe(stateA)
    expect(applyProvidersDiscoverError(stateA, targetA, 1, 2)).toBe(stateA)

    // Switch to host-b and populate host-b state + retry for shared provider id.
    let stateB = syncProvidersSectionState(stateA, 'host-b', true)
    const targetB = providersHostTargetOf(stateB)
    stateB = applyProvidersDiscoverResult(stateB, targetB, 3, 3, [entryB])
    stateB = startProviderRetry(stateB, targetB, 'shared-provider', 2)

    // Slow host-a discover result or error cannot overwrite or clear host-b's list.
    expect(applyProvidersDiscoverResult(stateB, targetA, 1, 1, [entryA])).toBe(stateB)
    expect(applyProvidersDiscoverError(stateB, targetA, 1, 1)).toBe(stateB)

    // Slow host-a retry completion cannot clear host-b's retry of the same provider id.
    expect(finishProviderRetry(stateB, targetA, 'shared-provider', 1)).toBe(stateB)
    expect(finishProviderRetry(stateB, targetB, 'shared-provider', 1)).toBe(stateB)
    expect(finishProviderRetry(stateB, targetB, 'shared-provider', 2).retrying).toBeNull()
  })

  it('closes open dialogs and bumps hostEpoch when the providers section becomes inactive', () => {
    const providerA = makeProvider('prov-a')
    let state = createProvidersSectionState('host-a')
    const targetA0 = providersHostTargetOf(state)
    state = setKeyDialogTarget(state, targetA0, providerA)

    const inactive = syncProvidersSectionState(state, 'host-a', false)
    expect(inactive.hostEpoch).toBe(1)
    expect(inactive.keyTarget).toBeNull()
    expect(setAddProviderDialogOpen(inactive, targetA0, true)).toBe(inactive)
    // Subsequent inactive render with closed dialogs is a no-op.
    expect(syncProvidersSectionState(inactive, 'host-a', false)).toBe(inactive)
  })
})

describe('useProvidersSection cross-host isolation', () => {
  let useProvidersSection: typeof import('./providers-section').useProvidersSection
  let ImportConfigProviderDialog: typeof import('../agent-model-providers').ImportConfigProviderDialog

  beforeAll(async () => {
    ;({ useProvidersSection } = await import('./providers-section'))
    ;({ ImportConfigProviderDialog } = await import('../agent-model-providers'))
    await Promise.all(lazyPartLoads)
  })

  beforeEach(() => {
    toastMock.mockReset()
    loadHostProvidersMock.mockClear()
    clearPendingProviderImportMock.mockClear()
    reloadAgentProviderConfigMock.mockClear()
    openProviderSettingsMock.mockClear()
    providersSectionActive = true
    pendingImportState = null
  })

  it('immediately resets discovered configs, retrying state, and all open dialogs on host switch', async () => {
    const providerA = makeProvider('shared-id', 'Remote A Provider')
    const providerB = makeProvider('shared-id', 'Remote B Provider')
    const entryA = makeDiscovered('disc-a', 'a.example.com')

    const hostA = createHostHarness('host-a', [providerA])
    const hostB = createHostHarness('host-b', [providerB])
    const discoverA = deferred<DiscoveredConfigProvider[]>()
    const discoverB = deferred<DiscoveredConfigProvider[]>()
    const retryA = deferred<ProviderTestResult>()

    hostA.request.mockImplementation((method) => {
      if (method === 'providers.discover') return discoverA.promise
      return Promise.resolve(undefined)
    })
    hostA.actions.test = vi.fn(() => retryA.promise)
    hostB.request.mockImplementation((method) => {
      if (method === 'providers.discover') return discoverB.promise
      return Promise.resolve(undefined)
    })

    currentHost = hostA
    const hook = mountHook(() => useProvidersSection())

    // Resolve host-a discovered configs.
    discoverA.resolve([entryA])
    await flushMicrotasks()

    const listElA = hook.current.rows[0]!.render(null)
    const stripA = findOne(listElA, DiscoveredStripStub)
    const tableA = findOne(listElA, ProviderListTableStub)
    const addBtnA = findOne(hook.current.hero, SetButtonStub)

    expect(stripA?.props.entries).toEqual([entryA])

    // Open all three dialogs and start a retry on host-a.
    ;(addBtnA?.props.onClick as () => void)()
    ;(stripA?.props.onImport as (entry: DiscoveredConfigProvider) => void)(entryA)
    ;(tableA?.props.onChangeKey as (provider: ModelProvider) => void)(providerA)
    ;(tableA?.props.onRetry as (provider: ModelProvider) => void)(providerA)

    const footerA = hook.current.footer
    expect(findOne(footerA, AddProviderDialogStub)?.props.open).toBe(true)
    expect(findOne(footerA, UpdateKeyDialogStub)?.props.provider).toBe(providerA)
    expect(findOne(footerA, ImportConfigProviderDialog)?.props.entry).toBe(entryA)
    expect(
      findOne(hook.current.rows[0]!.render(null), ProviderListTableStub)?.props.retryingId,
    ).toBe('shared-id')

    // Switch to host-b while host-b discovery and host-a retry are still pending.
    currentHost = hostB
    hook.rerender()

    // On the very first render for host-b, no host-a state leaks.
    const listElB = hook.current.rows[0]!.render(null)
    const footerB = hook.current.footer
    expect(findOne(listElB, DiscoveredStripStub)?.props.entries).toEqual([])
    expect(findOne(listElB, ProviderListTableStub)?.props.retryingId).toBeNull()
    expect(findOne(footerB, AddProviderDialogStub)).toBeNull()
    expect(findOne(footerB, UpdateKeyDialogStub)).toBeNull()
    expect(findOne(footerB, ImportConfigProviderDialog)).toBeNull()

    // Start a retry on host-b for the same provider id, then settle host-a's retry first.
    const retryB = deferred<ProviderTestResult>()
    hostB.actions.test = vi.fn(() => retryB.promise)
    ;(findOne(listElB, ProviderListTableStub)?.props.onRetry as (p: ModelProvider) => void)(
      providerB,
    )
    expect(
      findOne(hook.current.rows[0]!.render(null), ProviderListTableStub)?.props.retryingId,
    ).toBe('shared-id')

    retryA.resolve({ outcome: 'ok', isLocal: false, latencyMs: 10, models: [], message: null })
    await flushMicrotasks()
    // Host-a's retry settling must not clear host-b's retryingId.
    expect(
      findOne(hook.current.rows[0]!.render(null), ProviderListTableStub)?.props.retryingId,
    ).toBe('shared-id')

    retryB.resolve({ outcome: 'ok', isLocal: false, latencyMs: 10, models: [], message: null })
    await flushMicrotasks()
    expect(
      findOne(hook.current.rows[0]!.render(null), ProviderListTableStub)?.props.retryingId,
    ).toBeNull()

    hook.unmount()
  })

  it('guards refreshDiscovered() against slow responses and errors from previous hosts and out-of-order replies', async () => {
    const entryA1 = makeDiscovered('disc-a1', 'a1.example.com')
    const entryAStale = makeDiscovered('disc-a-stale', 'stale-a.example.com')
    const entryB = makeDiscovered('disc-b', 'b.example.com')

    const hostA = createHostHarness('host-a')
    const hostB = createHostHarness('host-b')

    const discoverAInitial = deferred<DiscoveredConfigProvider[]>()
    const discoverARefresh = deferred<DiscoveredConfigProvider[]>()
    let hostADiscoverCalls = 0
    hostA.request.mockImplementation((method) => {
      if (method === 'providers.discover') {
        hostADiscoverCalls += 1
        return hostADiscoverCalls === 1 ? discoverAInitial.promise : discoverARefresh.promise
      }
      return Promise.resolve(undefined)
    })

    const discoverB = deferred<DiscoveredConfigProvider[]>()
    hostB.request.mockImplementation((method) => {
      if (method === 'providers.discover') return discoverB.promise
      return Promise.resolve(undefined)
    })

    currentHost = hostA
    const hook = mountHook(() => useProvidersSection())

    discoverAInitial.resolve([entryA1])
    await flushMicrotasks()

    // Open Import dialog on host-a and finish import -> triggers refreshDiscovered() on host-a.
    const stripA = findOne(hook.current.rows[0]!.render(null), DiscoveredStripStub)
    ;(stripA?.props.onImport as (entry: DiscoveredConfigProvider) => void)(entryA1)
    const importDialogA = findOne(hook.current.footer, ImportConfigProviderDialog)
    ;(importDialogA?.props.onImported as (provider: ModelProvider) => void)(makeProvider('imp-a'))

    expect(hostADiscoverCalls).toBe(2)

    // Switch to host-b BEFORE host-a's refreshDiscovered() resolves.
    currentHost = hostB
    hook.rerender()

    discoverB.resolve([entryB])
    await flushMicrotasks()
    expect(findOne(hook.current.rows[0]!.render(null), DiscoveredStripStub)?.props.entries).toEqual(
      [entryB],
    )

    // Slow host-a refreshDiscovered() now resolves with stale host-a entries -> must NOT overwrite host-b.
    discoverARefresh.resolve([entryAStale])
    await flushMicrotasks()
    expect(findOne(hook.current.rows[0]!.render(null), DiscoveredStripStub)?.props.entries).toEqual(
      [entryB],
    )

    // Now test the rejection variant: host-b triggers refreshDiscovered() that rejects after switching to local host.
    const hostLocal = createHostHarness(null)
    const entryLocal = makeDiscovered('disc-local', 'local.example.com')
    const discoverBRefresh = deferred<DiscoveredConfigProvider[]>()
    hostB.request.mockImplementation((method) => {
      if (method === 'providers.discover') return discoverBRefresh.promise
      return Promise.resolve(undefined)
    })
    hostLocal.request.mockImplementation((method) => {
      if (method === 'providers.discover') return Promise.resolve([entryLocal])
      return Promise.resolve(undefined)
    })

    ;(
      findOne(hook.current.rows[0]!.render(null), DiscoveredStripStub)?.props.onImport as (
        entry: DiscoveredConfigProvider,
      ) => void
    )(entryB)
    ;(
      findOne(hook.current.footer, ImportConfigProviderDialog)?.props.onImported as (
        provider: ModelProvider,
      ) => void
    )(makeProvider('imp-b'))

    // Switch to local host (simulating remote host-b going offline).
    currentHost = hostLocal
    hook.rerender()
    await flushMicrotasks()
    expect(findOne(hook.current.rows[0]!.render(null), DiscoveredStripStub)?.props.entries).toEqual(
      [entryLocal],
    )

    // Host-b's refreshDiscovered() rejects late -> must NOT clear local host's discovered list.
    discoverBRefresh.reject(new Error('host-b disconnected'))
    await flushMicrotasks()
    expect(findOne(hook.current.rows[0]!.render(null), DiscoveredStripStub)?.props.entries).toEqual(
      [entryLocal],
    )

    hook.unmount()
  })

  it('ignores an older same-host discovery reply that finishes after a newer refreshDiscovered()', async () => {
    const entryStale = makeDiscovered('disc-stale', 'stale.example.com')
    const entryFresh = makeDiscovered('disc-fresh', 'fresh.example.com')
    const hostA = createHostHarness('host-a')
    const discoverSlow1 = deferred<DiscoveredConfigProvider[]>()
    const discoverFast2 = deferred<DiscoveredConfigProvider[]>()
    let calls = 0
    hostA.request.mockImplementation((method) => {
      if (method === 'providers.discover') {
        calls += 1
        return calls === 1 ? discoverSlow1.promise : discoverFast2.promise
      }
      return Promise.resolve(undefined)
    })

    currentHost = hostA
    const hook = mountHook(() => useProvidersSection())

    // Trigger refreshDiscovered() before the initial discover finishes.
    ;(
      findOne(hook.current.rows[0]!.render(null), DiscoveredStripStub)?.props.onImport as (
        entry: DiscoveredConfigProvider,
      ) => void
    )(entryStale)
    ;(
      findOne(hook.current.footer, ImportConfigProviderDialog)?.props.onImported as (
        provider: ModelProvider,
      ) => void
    )(makeProvider('imp-a'))

    expect(calls).toBe(2)

    discoverFast2.resolve([entryFresh])
    await flushMicrotasks()
    expect(findOne(hook.current.rows[0]!.render(null), DiscoveredStripStub)?.props.entries).toEqual(
      [entryFresh],
    )

    discoverSlow1.resolve([entryStale])
    await flushMicrotasks()
    expect(findOne(hook.current.rows[0]!.render(null), DiscoveredStripStub)?.props.entries).toEqual(
      [entryFresh],
    )

    hook.unmount()
  })

  it('closes dialogs and blocks stale dialog submissions when remote host falls back to local host', async () => {
    const remoteProvider = makeProvider('synced-id', 'Remote Provider')
    const remoteEntry = makeDiscovered('disc-remote', 'remote.example.com')
    const remoteHost = createHostHarness('remote-a', [remoteProvider])
    const localHost = createHostHarness(null, [makeProvider('synced-id', 'Local Provider')])

    remoteHost.request.mockImplementation((method) => {
      if (method === 'providers.discover') return Promise.resolve([remoteEntry])
      return Promise.resolve({ provider: makeProvider('imported') })
    })
    localHost.request.mockImplementation((method) => {
      if (method === 'providers.discover') return Promise.resolve([])
      return Promise.resolve({ provider: makeProvider('imported-local') })
    })

    // Queued local deep-link import must not be cleared when interacting with a remote host.
    pendingImportState = {
      nonce: 42,
      draft: { presetId: 'openai', name: 'Local Deep Link' },
    }

    currentHost = remoteHost
    const hook = mountHook(() => useProvidersSection())
    await flushMicrotasks()

    // Open all 3 dialogs on remote-a.
    ;(findOne(hook.current.hero, SetButtonStub)?.props.onClick as () => void)()
    ;(
      findOne(hook.current.rows[0]!.render(null), DiscoveredStripStub)?.props.onImport as (
        e: DiscoveredConfigProvider,
      ) => void
    )(remoteEntry)
    ;(
      findOne(hook.current.rows[0]!.render(null), ProviderListTableStub)?.props.onChangeKey as (
        p: ModelProvider,
      ) => void
    )(remoteProvider)

    // Opening Add on remote-a did NOT discard local host's pendingImport.
    expect(clearPendingProviderImportMock).not.toHaveBeenCalled()

    // Capture the dialog callbacks bound to remote-a before remote-a goes offline.
    const remoteAddDialog = findOne(hook.current.footer, AddProviderDialogStub)!
    const remoteKeyDialog = findOne(hook.current.footer, UpdateKeyDialogStub)!
    const remoteImportDialog = findOne(hook.current.footer, ImportConfigProviderDialog)!

    const staleOnTest = remoteAddDialog.props.onTest as (
      input: ProviderTestInput,
    ) => Promise<ProviderTestResult>
    const staleOnCreate = remoteAddDialog.props.onCreate as (
      input: ProviderCreateInput,
    ) => Promise<ModelProvider>
    const staleOnAddOpenChange = remoteAddDialog.props.onOpenChange as (open: boolean) => void
    const staleOnSetKey = remoteKeyDialog.props.onSetKey as (apiKey: string) => Promise<void>
    const staleOnClearKey = remoteKeyDialog.props.onClearKey as () => Promise<void>
    const staleOnImport = remoteImportDialog.props.onImport as (
      input: ProviderImportInput,
    ) => Promise<ProviderImportResult>

    // Clear local pendingImport before simulating disconnect so we verify AddProviderDialog closes.
    pendingImportState = null

    // Remote host goes offline -> useShownHost() falls back to local host (null).
    currentHost = localHost
    hook.rerender()

    // All remote-a dialogs are immediately closed on fallback.
    expect(findOne(hook.current.footer, AddProviderDialogStub)).toBeNull()
    expect(findOne(hook.current.footer, UpdateKeyDialogStub)).toBeNull()
    expect(findOne(hook.current.footer, ImportConfigProviderDialog)).toBeNull()

    // Any stale submission from remote-a's dialogs is blocked and never hits localHost OR remoteHost.
    await expect(staleOnTest({ baseUrl: 'https://api.example.com' })).rejects.toThrow(
      STALE_PROVIDER_TARGET_ERROR,
    )
    await expect(
      staleOnCreate({
        name: 'Should Not Create',
        endpoints: { chat: 'https://api.example.com/v1' },
        authKind: 'bearer',
        apiKey: 'sk-secret',
        models: [],
      }),
    ).rejects.toThrow(STALE_PROVIDER_TARGET_ERROR)
    await expect(staleOnSetKey('sk-new-secret')).rejects.toThrow(STALE_PROVIDER_TARGET_ERROR)
    await expect(staleOnClearKey()).rejects.toThrow(STALE_PROVIDER_TARGET_ERROR)
    await expect(
      staleOnImport({
        agentId: 'claude-code',
        discoveredId: remoteEntry.id,
        name: 'Should Not Import',
        bindAgent: true,
      }),
    ).rejects.toThrow(STALE_PROVIDER_TARGET_ERROR)

    expect(localHost.actions.test).not.toHaveBeenCalled()
    expect(localHost.actions.createProvider).not.toHaveBeenCalled()
    expect(localHost.actions.setKey).not.toHaveBeenCalled()
    expect(localHost.actions.clearKey).not.toHaveBeenCalled()
    expect(remoteHost.actions.createProvider).not.toHaveBeenCalled()
    expect(remoteHost.actions.setKey).not.toHaveBeenCalled()
    expect(remoteHost.actions.clearKey).not.toHaveBeenCalled()
    expect(
      localHost.request.mock.calls.filter(([method]) => method === 'providers.import'),
    ).toHaveLength(0)

    // Stale remote-a onOpenChange(false) must not clear a new local pendingImport or close a local dialog.
    pendingImportState = {
      nonce: 99,
      draft: { presetId: 'openai', name: 'New Local Deep Link' },
    }
    hook.rerender()
    expect(findOne(hook.current.footer, AddProviderDialogStub)?.props.open).toBe(true)
    staleOnAddOpenChange(false)
    expect(clearPendingProviderImportMock).not.toHaveBeenCalled()
    expect(findOne(hook.current.footer, AddProviderDialogStub)?.props.open).toBe(true)

    // Returning to remote-a after reconnection must NOT resurrect old remote-a dialogs.
    pendingImportState = null
    currentHost = remoteHost
    hook.rerender()
    expect(findOne(hook.current.footer, AddProviderDialogStub)).toBeNull()
    expect(findOne(hook.current.footer, UpdateKeyDialogStub)).toBeNull()
    expect(findOne(hook.current.footer, ImportConfigProviderDialog)).toBeNull()

    hook.unmount()
  })

  it('prevents an in-flight create or import from host A from closing dialogs or toasting on host B', async () => {
    const entryA = makeDiscovered('disc-a', 'a.example.com')
    const entryB = makeDiscovered('disc-b', 'b.example.com')
    const hostA = createHostHarness('host-a')
    const hostB = createHostHarness('host-b')

    const createADeferred = deferred<ModelProvider>()
    hostA.actions.createProvider = vi.fn(() => createADeferred.promise)
    hostA.request.mockImplementation((method) => {
      if (method === 'providers.discover') return Promise.resolve([entryA])
      return Promise.resolve({ provider: makeProvider('imported-a') })
    })
    hostB.request.mockImplementation((method) => {
      if (method === 'providers.discover') return Promise.resolve([entryB])
      return Promise.resolve({ provider: makeProvider('imported-b') })
    })

    currentHost = hostA
    const hook = mountHook(() => useProvidersSection())
    await flushMicrotasks()

    // Open Add and Import dialogs on host-a, start in-flight createProvider on host-a.
    ;(findOne(hook.current.hero, SetButtonStub)?.props.onClick as () => void)()
    ;(
      findOne(hook.current.rows[0]!.render(null), DiscoveredStripStub)?.props.onImport as (
        e: DiscoveredConfigProvider,
      ) => void
    )(entryA)

    const addA = findOne(hook.current.footer, AddProviderDialogStub)!
    const importA = findOne(hook.current.footer, ImportConfigProviderDialog)!

    const createPromise = (
      addA.props.onCreate as (input: ProviderCreateInput) => Promise<ModelProvider>
    )({
      name: 'Host A Provider',
      endpoints: { chat: 'https://a.example.com/v1' },
      authKind: 'bearer',
      apiKey: 'sk-a',
      models: [],
    })
    const staleAddOpenChange = addA.props.onOpenChange as (open: boolean) => void
    const staleOnImported = importA.props.onImported as (provider: ModelProvider) => void

    // Switch to host-b while host-a create/import are in flight, and open host-b dialogs.
    currentHost = hostB
    hook.rerender()
    await flushMicrotasks()

    ;(findOne(hook.current.hero, SetButtonStub)?.props.onClick as () => void)()
    ;(
      findOne(hook.current.rows[0]!.render(null), DiscoveredStripStub)?.props.onImport as (
        e: DiscoveredConfigProvider,
      ) => void
    )(entryB)

    expect(findOne(hook.current.footer, AddProviderDialogStub)?.props.open).toBe(true)
    expect(findOne(hook.current.footer, ImportConfigProviderDialog)?.props.entry).toBe(entryB)

    // Settle host-a create and invoke host-a's completion callbacks.
    const createdA = makeProvider('created-a', 'Host A Provider')
    createADeferred.resolve(createdA)
    await createPromise
    staleAddOpenChange(false)
    staleOnImported(makeProvider('imported-a'))
    await flushMicrotasks()

    // Host-b dialogs remain open and unaffected, and no misleading toast fired on host-b.
    expect(findOne(hook.current.footer, AddProviderDialogStub)?.props.open).toBe(true)
    expect(findOne(hook.current.footer, ImportConfigProviderDialog)?.props.entry).toBe(entryB)
    expect(toastMock).not.toHaveBeenCalled()

    // Host-a's own stores were refreshed without touching host-b's stores or discovery.
    expect(hostA.actions.refresh).toHaveBeenCalled()
    expect(reloadAgentProviderConfigMock).toHaveBeenCalledWith('host-a', entryA.agentId)
    expect(hostB.actions.refresh).not.toHaveBeenCalled()

    hook.unmount()
  })

  it('guards ImportConfigProviderDialog directly if host scope changes while mounted', async () => {
    const remoteEntry = makeDiscovered('disc-remote', 'remote.example.com')
    const remoteHost = createHostHarness('remote-a')
    const localHost = createHostHarness(null)
    remoteHost.request.mockResolvedValue({ provider: makeProvider('remote-imported') })
    localHost.request.mockResolvedValue({ provider: makeProvider('local-imported') })

    const onOpenChange = vi.fn()
    const onImported = vi.fn()

    currentHost = remoteHost
    const hook = mountHook(() =>
      ImportConfigProviderDialog({
        open: true,
        targetHostId: 'remote-a',
        onOpenChange,
        agentName: 'Claude Code',
        entry: remoteEntry,
        onImported,
      }),
    )

    // Host falls back to local while ImportConfigProviderDialog stays mounted.
    currentHost = localHost
    hook.rerender()

    // Dialog forces itself closed (`open: false`) when targetHostId mismatches active hostId.
    const dialogRoot = hook.current as ReactElement<Record<string, unknown>>
    expect(dialogRoot.props.open).toBe(false)

    // Clicking the Confirm SetButton must refuse to invoke localHost.request('providers.import', ...).
    const buttons = findElements(dialogRoot, (el) => el.type === SetButtonStub)
    const confirmButton = buttons.find((btn) => btn.props.variant === 'primary')
    expect(confirmButton).toBeDefined()
    ;(confirmButton!.props.onClick as () => void)()
    await flushMicrotasks()

    expect(localHost.request).not.toHaveBeenCalled()
    expect(onImported).not.toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)

    hook.unmount()
  })
})
