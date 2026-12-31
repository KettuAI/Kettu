import { isValidElement, type ReactElement, type ReactNode } from 'react'
import type { TFunction } from 'i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { encodeProviderModelChoice, type AgentProvidersConfig } from '@shared/agent-providers'
import { limitLevel, shortLimitScope, type LimitView } from '@shared/plan-limits'
import {
  analyzeQuotaWindow,
  groupQuotaWindows,
  showQuotaGroupHeadings,
  summarizeQuotaCards,
} from '@shared/plan-quota'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption, SessionProviderView } from '@shared/thread'
import { PlanRings, type PlanRing } from '@renderer/components/plan-rings'
import type { UsageCard } from './plan-cards'
import type { PlanQuotaState, QuotaCardModel, QuotaWindowItem } from './use-plan-quota'

// ---- Minimal React hooks test harness (no react-dom dependency) ----

interface MemoSlot {
  deps: readonly unknown[] | undefined
  value: unknown
}

interface HookInstance {
  cursor: number
  states: { value: unknown }[]
  memos: (MemoSlot | undefined)[]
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

function runRender<T>(inst: HookInstance): T {
  const prev = activeInstance
  activeInstance = inst
  inst.rendering = true
  try {
    let passes = 0
    do {
      inst.renderDirty = false
      inst.cursor = 0
      inst.lastResult = inst.renderFn()
      passes += 1
      if (passes > 25) throw new Error('Too many render-phase state updates')
    } while (inst.renderDirty)
  } finally {
    inst.rendering = false
    activeInstance = prev
  }
  return inst.lastResult as T
}

function mountComponent<T>(renderFn: () => T) {
  const inst: HookInstance = {
    cursor: 0,
    states: [],
    memos: [],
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
    rerender(nextRender?: () => T): T {
      if (nextRender) inst.renderFn = nextRender
      return runRender<T>(inst)
    },
    unmount(): void {
      inst.mounted = false
    },
  }
}

// What reads the theme's templates also reads the platform as it loads, and there is no page here.
vi.hoisted(() => vi.stubGlobal('window', { kettu: { platform: 'darwin' } }))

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
  }
})

// ---- Module mocks ----

let currentLimitView: LimitView = 'used'

vi.mock('@dnd-kit/react', () => ({
  DragDropProvider: ({ children }: { children?: ReactNode }) => children ?? null,
  PointerSensor: {
    defaults: { activationConstraints: [] },
    configure: () => ({}),
  },
}))

vi.mock('@dnd-kit/react/sortable', () => ({
  isSortable: () => false,
  useSortable: () => ({ ref: undefined, isDragging: false }),
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}:${JSON.stringify(values)}` : key,
  }),
}))

vi.mock('@renderer/components/trans', () => ({
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  Dropdown: () => null,
  Icon: () => null,
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => null,
}))

vi.mock('@renderer/components/providers/provider-mark', () => ({
  ProviderMark: () => null,
}))

vi.mock('@renderer/components/plan-limit-view', () => ({
  LimitViewSwitch: () => null,
}))

vi.mock('@renderer/components/ui/hover-card', () => ({
  HoverCard: () => null,
  HoverCardTrigger: () => null,
  HoverCardContent: () => null,
}))

vi.mock('@renderer/components/ui/spinner', () => ({
  Spinner: () => null,
}))

vi.mock('@renderer/features/sidebar/plan-usage', () => ({
  countdown: (ms: number) => `${Math.round(ms / 60_000)}m`,
  planReset: () => 'in 2d',
  planResetShort: () => '2d',
}))

vi.mock('@renderer/hooks/use-limit-view', () => ({
  useLimitView: () => currentLimitView,
}))

vi.mock('@renderer/lib/format', () => ({
  balanceLabel: (label: string) => label,
  calendarDate: () => 'Dec 21',
  clockTime: () => '12:00',
  limitLength: (limit: Pick<PlanLimit, 'window' | 'label'>) => limit.label || limit.window,
  limitPhrase: (limit: Pick<PlanLimit, 'window' | 'label'>) => limit.label || limit.window,
  limitShort: (limit: Pick<PlanLimit, 'window' | 'label'>) => limit.label || limit.window,
  limitShortScope: () => null,
  longAgo: () => '1m ago',
  monthDay: () => 'Dec 21',
  monthDayTime: () => 'Dec 21 12:00',
  planAmount: (used: number, total: number, unit: string) => `${used}/${total} ${unit}`,
  planBalance: (amount: number, unit: string, unitLabel = unit) => `${amount} ${unitLabel}`,
  resetDay: () => 'Mon',
  resetTime: () => 'Mon 12:00',
  shortAgo: () => '1m',
}))

vi.mock('@renderer/lib/i18n', () => ({
  currentLocale: () => 'en',
  i18n: {
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}:${JSON.stringify(values)}` : key,
  },
}))

vi.mock('@renderer/stores/agents', async () => {
  const { awaitsPackage, hasProgram } = await import('@shared/harness-install-state')
  return {
    agentsOn: () => ({ byId: {} }),
    awaitsPackage,
    hasProgram,
    isRunnableHarness: () => true,
    useAgentsStore: (selector: (s: unknown) => unknown) => selector({}),
  }
})

vi.mock('@renderer/stores/overlays', () => ({
  useOverlayPresence: () => {},
}))

vi.mock('@renderer/stores/plan-order', () => ({
  movePlanCard: vi.fn(),
  setPlanCardOrder: vi.fn(),
  setPlanQuotaSort: vi.fn(),
  usePlanOrderStore: { getState: () => ({ order: [] }) },
}))

vi.mock('@renderer/stores/settings', () => ({
  prefersReducedMotion: () => false,
  useSettingsStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ settings: {} }),
    {
      getState: () => ({ settings: {} }),
      subscribe: () => () => {},
    },
  ),
}))

vi.mock('@renderer/stores/usage', () => ({
  openUsageAccount: vi.fn(),
  useUsageStore: { getState: () => ({}), subscribe: () => () => {} },
}))

vi.mock('@renderer/features/settings/host-sections', () => ({
  openHostSettingsItem: vi.fn(),
  openHostSettingsRow: vi.fn(),
}))

vi.mock('@renderer/stores/view', () => ({
  openMarketplace: vi.fn(),
  openProviderSettings: vi.fn(),
  openSettings: vi.fn(),
}))

vi.mock('@renderer/stores/window-host', () => ({
  useHostName: () => () => 'This computer',
}))

vi.mock('./spend-reset', () => ({
  SpendResetDialog: () => null,
}))

// ---- Element-tree helpers ----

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

function textContent(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textContent).join('')
  if (isValidElement<Record<string, unknown>>(node)) {
    return textContent(node.props.children as ReactNode)
  }
  return ''
}

// ---- Fixture builders ----

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0)

function makeLimit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'seven_day',
    label: 'Weekly',
    usedPercent: 20,
    resetsAt: NOW + 3.5 * DAY,
    state: 'ok',
    observedAt: NOW - 30_000,
    ...overrides,
  }
}

function makeCardModel(key: string, name: string, limits: readonly PlanLimit[]): QuotaCardModel {
  const rings = limits.map((limit) => {
    const stale = limit.resetsAt !== null && limit.resetsAt <= NOW
    const percent = stale ? 0 : Math.round(limit.usedPercent ?? 0)
    const level = stale ? 'ok' : limitLevel(limit)
    const reached = !stale && (limit.state === 'reached' || percent >= 100)
    return { limit, percent, level, reached }
  })

  const windows: QuotaWindowItem[] = rings.map((ring) => ({
    ring,
    analysis: analyzeQuotaWindow(
      {
        limit: ring.limit,
        percent: ring.percent,
        level: ring.level,
        reached: ring.reached,
      },
      NOW,
    ),
    percent: ring.percent,
    resetsAt: ring.limit.resetsAt,
  }))

  const groups = groupQuotaWindows(
    windows,
    (item) => item.ring.limit,
    (limit) => shortLimitScope(limit),
  )

  const card: UsageCard = {
    key,
    agentId: 'claude-code',
    harnessId: 'claude-code',
    hostId: null,
    name,
    email: null,
    plan: 'Claude Pro',
    tier: 'Pro',
    rings,
    state: 'ready',
    readAt: NOW - 30_000,
    places: [{ hostId: null, agentId: 'claude-code', agentName: name }],
    resets: null,
    showHostLabel: false,
  }

  return {
    key,
    name,
    tier: 'Pro',
    state: 'ready',
    card,
    windows,
    groups,
    showGroupHeadings: showQuotaGroupHeadings(groups),
  }
}

function makeQuotaState(summaryCards: QuotaCardModel[]): PlanQuotaState {
  return {
    cards: summaryCards,
    externalSections: [],
    hiddenMergedSources: [],
    summaryCards,
    summary: summarizeQuotaCards(summaryCards, NOW),
    unreported: [],
    limitsOff: [],
    named: false,
    readAt: NOW - 30_000,
    reading: false,
    sort: 'risk',
    now: NOW,
    refreshAll: vi.fn(),
    retryCard: vi.fn(),
    retryExternalSource: vi.fn(),
    toggleExternalInRing: vi.fn(),
    toggleExternalCollapsed: vi.fn(),
  }
}

// ---- Test suite ----

describe('QuotaSummaryTile', () => {
  let QuotaSummaryTile: typeof import('./plan-limits').QuotaSummaryTile

  beforeAll(async () => {
    ;({ QuotaSummaryTile } = await import('./plan-limits'))
  })

  beforeEach(() => {
    currentLimitView = 'used'
  })

  function renderTile(cards: QuotaCardModel[]) {
    const quota = makeQuotaState(cards)
    return mountComponent(() =>
      QuotaSummaryTile({
        quota,
        selected: true,
        id: 'quota-tab',
        panelId: 'quota-panel',
        onSelect: vi.fn(),
        onKeyDown: vi.fn(),
      }),
    )
  }

  /** The elements a component of the tile's renders, each time it is asked. */
  function rendered(tree: ReactNode, name: string) {
    return findElements(tree, (el) => typeof el.type === 'function' && el.type.name === name).map(
      (el) => {
        const component = el.type as (props: Record<string, unknown>) => ReactNode
        return mountComponent(() => component(el.props)).current
      },
    )
  }

  const rings = (tree: ReactNode) =>
    rendered(tree, 'AccountRing').map((ring) => ({
      circles: findElements(ring, (el) => el.type === PlanRings)[0]!.props
        .rings as readonly PlanRing[],
      percent: textContent(findElements(ring, (el) => el.type === 'b')),
    }))

  it('draws the longest windows outside and the shorter ones inside, in the chosen view', () => {
    const pooled = makeCardModel('a', 'Pooled', [
      makeLimit({ window: 'seven_day', usedPercent: 20 }),
      makeLimit({ window: 'five_hour', usedPercent: 85, resetsAt: NOW + 2.5 * HOUR }),
      makeLimit({ window: 'seven_day_opus', label: 'Weekly Opus', usedPercent: 40 }),
    ])
    const usedUp = makeCardModel('b', 'Used up', [
      makeLimit({ window: 'seven_day', usedPercent: 100, state: 'reached' }),
    ])
    const tile = renderTile([pooled, usedUp])
    expect(rings(tile.current)).toMatchObject([
      {
        circles: [
          { id: 'short', percent: 85, level: 'warn' },
          { id: 'long', percent: 40, level: 'ok' },
        ],
        percent: '85%',
      },
      { circles: [{ id: 'long', percent: 100, level: 'bad' }], percent: '100%' },
    ])

    currentLimitView = 'left'
    tile.rerender()
    expect(rings(tile.current)).toMatchObject([
      {
        circles: [
          { id: 'short', percent: 15, level: 'warn' },
          { id: 'long', percent: 60, level: 'ok' },
        ],
        percent: '15%',
      },
      { circles: [{ id: 'long', percent: 0, level: 'bad' }], percent: '0%' },
    ])
  })

  it('reads the account under the pointer, and counts those past the fifth place', () => {
    const cards = Array.from({ length: 7 }, (_, i) =>
      makeCardModel(`acc-${i}`, `Account ${i}`, [makeLimit({ usedPercent: 10 * (i + 1) })]),
    )
    currentLimitView = 'left'
    const tile = renderTile(cards)
    const found = findElements(
      tile.current,
      (el) => typeof el.type === 'function' && el.type.name === 'AccountRing',
    )
    expect(found).toHaveLength(4)
    expect(textContent(tile.current)).toContain('+3')

    ;(found[1]!.props.onRead as () => void)()
    expect(textContent(tile.current)).toContain('Account 1')
    expect(textContent(rendered(tile.current, 'AccountWindows'))).toContain('80%')
  })
})

// ---- Rail quota line & tooltip derivation tests ----

function makeAgentStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'claude-code',
    harnessId: 'claude-code',
    name: 'Claude Code',
    harnessName: 'Claude Code',
    state: 'ready',
    signIn: 'optional',
    account: { kind: 'account', label: 'Claude Pro', tier: 'Pro', email: 'dev@example.com' },
    capabilities: { reports: true, subagents: true, steering: true, attachments: true },
    cli: {
      command: 'claude',
      method: null,
      installed: { path: '/usr/local/bin/claude', version: '2.0.0', problem: null, variable: null },
      checkable: true,
      update: null,
      newerVersion: null,
    },
    limits: [],
    updateCheckedAt: NOW,
    ...overrides,
  } as AgentStatus
}

function makeModelOpt(value: string): ConfigOption {
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value,
    choices: [{ value, name: value }],
  }
}

describe('agentQuotaLine', () => {
  let agentQuotaLine: typeof import('@renderer/features/session/new-session/agent-tag').agentQuotaLine
  let agentTag: typeof import('@renderer/features/session/new-session/agent-tag').agentTag

  beforeAll(async () => {
    ;({ agentQuotaLine, agentTag } =
      await import('@renderer/features/session/new-session/agent-tag'))
  })

  it('formats normal percentage windows in muted tone according to limitView', () => {
    const status = makeAgentStatus()
    const limits = [makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 35 })]

    expect(agentQuotaLine(status, { now: NOW, view: 'left', limits, model: undefined })).toEqual({
      text: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":65}',
      tone: 'muted',
    })
    expect(agentQuotaLine(status, { now: NOW, view: 'used', limits, model: undefined })).toEqual({
      text: 'session:newSession.picker.limit.used:{"limit":"5-hour","percent":35}',
      tone: 'muted',
    })
  })

  it('formats amount-only windows cleanly for bounded and unbounded totals', () => {
    const status = makeAgentStatus()
    const bounded = [
      makeLimit({
        window: 'monthly',
        label: 'Monthly',
        usedPercent: null,
        amount: { used: 30, total: 100, unit: 'USD' },
      }),
    ]
    expect(
      agentQuotaLine(status, { now: NOW, view: 'left', limits: bounded, model: undefined }),
    ).toEqual({
      text: 'session:newSession.picker.limit.amountLeft:{"limit":"Monthly","amount":"70 USD"}',
      tone: 'muted',
    })
    expect(
      agentQuotaLine(status, { now: NOW, view: 'used', limits: bounded, model: undefined }),
    ).toEqual({
      text: 'session:newSession.picker.limit.amountUsed:{"limit":"Monthly","amount":"30 USD"}',
      tone: 'muted',
    })

    // Unbounded/unknown totals (total <= 0) must always label amount.used as used, never left.
    const unbounded = [
      makeLimit({
        window: 'monthly',
        label: 'Monthly',
        usedPercent: null,
        amount: { used: 5, total: 0, unit: 'USD' },
      }),
    ]
    expect(
      agentQuotaLine(status, { now: NOW, view: 'left', limits: unbounded, model: undefined }),
    ).toEqual({
      text: 'session:newSession.picker.limit.amountUsed:{"limit":"Monthly","amount":"5 USD"}',
      tone: 'muted',
    })
    expect(
      agentQuotaLine(status, { now: NOW, view: 'used', limits: unbounded, model: undefined }),
    ).toEqual({
      text: 'session:newSession.picker.limit.amountUsed:{"limit":"Monthly","amount":"5 USD"}',
      tone: 'muted',
    })
  })

  it('preserves warning and danger tones for near-limit, reached, extra-usage, and exhausted balances', () => {
    const status = makeAgentStatus()
    const nearLimit = [makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 92 })]
    expect(
      agentQuotaLine(status, { now: NOW, view: 'left', limits: nearLimit, model: undefined }),
    ).toEqual({
      text: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":8}',
      tone: 'attention',
    })

    const reached = [
      makeLimit({
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        state: 'reached',
        resetsAt: NOW + 2 * HOUR,
      }),
    ]
    expect(
      agentQuotaLine(status, { now: NOW, view: 'left', limits: reached, model: undefined }),
    ).toEqual({
      text: 'session:newSession.picker.limitReachedResets:{"limit":"5-hour","time":"Mon 12:00"}',
      tone: 'danger',
    })

    const extraUsage = [
      makeLimit({
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        state: 'reached',
        extraUsage: true,
      }),
    ]
    expect(
      agentQuotaLine(status, { now: NOW, view: 'left', limits: extraUsage, model: undefined }),
    ).toEqual({
      text: 'session:newSession.picker.limitExtraUsage:{"limit":"5-hour"}',
      tone: 'attention',
    })

    const deepseekEmpty = makeAgentStatus({
      id: 'deepseek',
      harnessId: 'deepseek',
      account: { kind: 'api_key', label: 'Official API key', email: null },
      balance: {
        state: 'ready',
        limits: [],
        balances: [{ label: 'Balance', amount: 0, currency: 'CNY' }],
        observedAt: NOW,
        error: null,
      },
    })
    expect(
      agentQuotaLine(deepseekEmpty, { now: NOW, view: 'left', limits: [], model: undefined }),
    ).toEqual({
      text: 'session:newSession.picker.balanceUsedUp',
      tone: 'danger',
    })
  })

  it('summarizes pay-as-you-go balances in muted tone when no plan windows apply', () => {
    const deepseekReady = makeAgentStatus({
      id: 'deepseek',
      harnessId: 'deepseek',
      account: { kind: 'api_key', label: 'Official API key', email: null },
      balance: {
        state: 'ready',
        limits: [],
        balances: [
          { label: 'Recharge balance', amount: 12.5, currency: 'CNY' },
          { label: 'Bonus balance', amount: 7.5, currency: 'CNY' },
        ],
        observedAt: NOW,
        error: null,
      },
    })
    expect(
      agentQuotaLine(deepseekReady, { now: NOW, view: 'left', limits: [], model: undefined }),
    ).toEqual({
      text: 'composer:providers.balanceShort:{"amount":"20 CNY"}',
      tone: 'muted',
    })
  })

  it('scopes OpenCode limits and balances strictly to the selected model provider', () => {
    const opencode = makeAgentStatus({
      id: 'opencode',
      harnessId: 'opencode',
      name: 'OpenCode',
      harnessName: 'OpenCode',
      account: { kind: 'external', label: 'OpenAI · DeepSeek', email: null },
      providers: [
        {
          id: 'openai',
          name: 'OpenAI',
          methods: [],
          accounts: [],
          loginCommand: '',
          usage: {
            state: 'ready',
            limits: [],
            balances: [],
            observedAt: NOW,
            error: null,
          },
        },
        {
          id: 'deepseek',
          name: 'DeepSeek',
          methods: [],
          accounts: [],
          loginCommand: '',
          usage: {
            state: 'ready',
            limits: [],
            balances: [{ label: 'Balance', amount: 42, currency: 'CNY' }],
            observedAt: NOW,
            error: null,
          },
        },
      ],
    })
    const limits = [
      makeLimit({ window: 'openai:five_hour', label: 'OpenAI · 5-hour', usedPercent: 25 }),
      makeLimit({ window: 'openai:overage', label: 'OpenAI · Extra usage', usedPercent: 10 }),
      makeLimit({
        window: 'zai:monthly',
        label: 'Z.ai · Monthly',
        usedPercent: 100,
        state: 'reached',
      }),
    ]

    // Unattributed or non-prefixed model must not mix cross-provider limits with prefixes stripped.
    expect(
      agentQuotaLine(opencode, { now: NOW, view: 'left', limits, model: undefined }),
    ).toBeNull()
    expect(
      agentQuotaLine(opencode, {
        now: NOW,
        view: 'left',
        limits,
        model: makeModelOpt('unprefixed-model'),
      }),
    ).toBeNull()

    // OpenAI model picks only the OpenAI window and ignores Z.ai exhaustion.
    expect(
      agentQuotaLine(opencode, {
        now: NOW,
        view: 'left',
        limits,
        model: makeModelOpt('openai/gpt-5'),
      }),
    ).toEqual({
      text: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":75}',
      tone: 'muted',
    })

    // DeepSeek model picks DeepSeek's balance.
    expect(
      agentQuotaLine(opencode, {
        now: NOW,
        view: 'left',
        limits,
        model: makeModelOpt('deepseek/deepseek-chat'),
      }),
    ).toEqual({
      text: 'composer:providers.balanceShort:{"amount":"42 CNY"}',
      tone: 'muted',
    })

    // Provider with only an overage window does not treat overage as a plan window.
    const overageOnly = [
      makeLimit({ window: 'openai:overage', label: 'OpenAI · Extra usage', usedPercent: 40 }),
    ]
    expect(
      agentQuotaLine(opencode, {
        now: NOW,
        view: 'left',
        limits: overageOnly,
        model: makeModelOpt('openai/gpt-5'),
      }),
    ).toBeNull()
  })

  it('excludes unmatched model pools instead of displaying another family pool quota', () => {
    const antigravity = makeAgentStatus({
      id: 'antigravity',
      harnessId: 'antigravity',
      name: 'Antigravity',
      harnessName: 'Antigravity',
    })
    const geminiOnly = [
      makeLimit({
        window: 'five_hour',
        label: '5-hour · Gemini',
        models: ['Gemini 2.5 Pro'],
        usedPercent: 30,
      }),
    ]

    // Selected Claude model with only a Gemini pool must not fall back to Gemini's quota.
    expect(
      agentQuotaLine(antigravity, {
        now: NOW,
        view: 'left',
        limits: geminiOnly,
        model: makeModelOpt('claude-sonnet-4-6'),
      }),
    ).toBeNull()

    // If the account also carries pay-as-you-go credits, unmatched model pools fall through to balanceTotal.
    const antigravityWithCredits = makeAgentStatus({
      id: 'antigravity',
      harnessId: 'antigravity',
      name: 'Antigravity',
      harnessName: 'Antigravity',
      balances: [{ label: 'Workspace AI Credits', amount: 150, currency: 'credits' }],
    })
    expect(
      agentQuotaLine(antigravityWithCredits, {
        now: NOW,
        view: 'left',
        limits: geminiOnly,
        model: makeModelOpt('claude-sonnet-4-6'),
      }),
    ).toEqual({
      text: 'composer:providers.balanceShort:{"amount":"150 usage:limits.units.credits"}',
      tone: 'muted',
    })

    // Without a selected model, Antigravity still summarizes its primary Gemini pool.
    expect(
      agentQuotaLine(antigravity, {
        now: NOW,
        view: 'left',
        limits: geminiOnly,
        model: undefined,
      }),
    ).toEqual({
      text: 'session:newSession.picker.limit.left:{"limit":"5-hour · Gemini","percent":70}',
      tone: 'muted',
    })
  })

  it('suppresses quota when officialDisabled, signed out without native providers, outdated, or version-warned', () => {
    const limits = [makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 20 })]
    const ready = makeAgentStatus()

    expect(
      agentQuotaLine(ready, {
        now: NOW,
        view: 'left',
        limits,
        model: undefined,
        officialDisabled: true,
      }),
    ).toBeNull()

    // Provider-encoded model selections omit official windows and official account balances.
    const readyWithBalance = makeAgentStatus({
      balances: [{ label: 'Add-on credits', amount: 25, currency: 'USD' }],
    })
    expect(
      agentQuotaLine(readyWithBalance, {
        now: NOW,
        view: 'left',
        limits,
        model: makeModelOpt(encodeProviderModelChoice('custom-provider', 'claude-sonnet-4-6')),
      }),
    ).toBeNull()

    const signedOut = makeAgentStatus({
      signIn: 'required',
      account: { kind: 'none', label: '', email: null },
    })
    expect(
      agentQuotaLine(signedOut, { now: NOW, view: 'left', limits, model: undefined }),
    ).toBeNull()

    const missingAccount = makeAgentStatus({ account: null })
    expect(
      agentQuotaLine(missingAccount, { now: NOW, view: 'left', limits, model: undefined }),
    ).toBeNull()

    const outdated = makeAgentStatus({
      cli: {
        command: 'claude',
        method: null,
        installed: {
          path: '/usr/local/bin/claude',
          version: '0.1.0',
          problem: { kind: 'too-old', minimum: '1.0.0' },
          variable: null,
        },
        checkable: true,
        update: null,
        newerVersion: null,
      },
    })
    expect(agentTag(outdated, { now: NOW, view: 'left', limits, model: undefined })?.tone).toBe(
      'attention',
    )
    expect(
      agentQuotaLine(outdated, { now: NOW, view: 'left', limits, model: undefined }),
    ).toBeNull()

    const versionWarned = makeAgentStatus({
      versionWarning: {
        version: '9.9.9',
        broken: true,
        supported: '<9.0.0',
        recommended: '2.0.0',
      },
    })
    expect(
      agentTag(versionWarned, { now: NOW, view: 'left', limits, model: undefined })?.tone,
    ).toBe('attention')
    expect(
      agentQuotaLine(versionWarned, { now: NOW, view: 'left', limits, model: undefined }),
    ).toBeNull()

    // Multi-provider harnesses (such as Pi with modelProviders) are not suppressed by account.kind === 'none'.
    const pi = makeAgentStatus({
      id: 'pi',
      harnessId: 'pi',
      account: { kind: 'none', label: '', email: null },
      modelProviders: [{ id: 'anthropic', models: 3 }],
    })
    expect(agentQuotaLine(pi, { now: NOW, view: 'left', limits, model: undefined })).toEqual({
      text: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":80}',
      tone: 'muted',
    })
  })
})

describe('railTooltipForTarget', () => {
  let railTooltipForTarget: typeof import('@renderer/features/agents/rail-tooltip').railTooltipForTarget
  let ROLES_SLOT: typeof import('@renderer/features/agents/rail-tooltip').ROLES_SLOT
  let agentQuotaLine: typeof import('@renderer/features/session/new-session/agent-tag').agentQuotaLine
  let agentTag: typeof import('@renderer/features/session/new-session/agent-tag').agentTag

  const t = (key: string, options?: Record<string, string>) =>
    options ? `${key}:${JSON.stringify(options)}` : key

  beforeAll(async () => {
    ;({ railTooltipForTarget, ROLES_SLOT } = await import('@renderer/features/agents/rail-tooltip'))
    ;({ agentQuotaLine, agentTag } =
      await import('@renderer/features/session/new-session/agent-tag'))
  })

  function buildContext(
    agents: readonly AgentStatus[],
    overrides: {
      viewed?: AgentId | typeof ROLES_SLOT
      switchLocked?: boolean
      lockedAgentId?: AgentId | null
      hasBack?: boolean
      hasRoles?: boolean
      activeRoleTitle?: string | null
      limitsById?: Partial<Record<AgentId, readonly PlanLimit[]>>
      tagModelsById?: Partial<Record<AgentId, ConfigOption | undefined>>
      quotaModelsById?: Partial<Record<AgentId, ConfigOption | undefined>>
      hostProviders?: readonly ModelProvider[]
      hostProviderConfigs?: Partial<Record<AgentId, AgentProvidersConfig>>
    } = {},
  ) {
    const limitsById = overrides.limitsById ?? {}
    const tagModelsById = overrides.tagModelsById ?? {}
    const quotaModelsById = overrides.quotaModelsById ?? {}
    const hostProviders = overrides.hostProviders ?? []
    const hostProviderConfigs = overrides.hostProviderConfigs ?? {}
    const tags = new Map(
      agents.map((s) => [
        s.id,
        agentTag(s, {
          now: NOW,
          view: 'left',
          limits: limitsById[s.id] ?? [],
          model: tagModelsById[s.id],
        }),
      ]),
    )
    const quotas = new Map(
      agents.map((s) => [
        s.id,
        agentQuotaLine(s, {
          now: NOW,
          view: 'left',
          limits: limitsById[s.id] ?? [],
          model: quotaModelsById[s.id],
        }),
      ]),
    )
    return {
      viewed: overrides.viewed ?? agents[0]?.id ?? 'claude-code',
      switchLocked: overrides.switchLocked ?? false,
      lockedAgentId: overrides.lockedAgentId ?? null,
      hasBack: overrides.hasBack ?? true,
      hasRoles: overrides.hasRoles ?? true,
      activeRoleTitle: overrides.activeRoleTitle ?? null,
      agents,
      tags,
      quotas,
      hostProviders,
      hostProviderConfigs,
      t: t as unknown as TFunction<'composer'>,
      tSession: t as unknown as TFunction<'session'>,
    }
  }

  it('shows normal muted quota and warning quota in both unlocked and switch-locked states', () => {
    const claude = makeAgentStatus({ id: 'claude-code', name: 'Claude Code' })
    const codex = makeAgentStatus({
      id: 'codex',
      harnessId: 'codex',
      name: 'Codex Work',
      harnessName: 'Codex',
      account: { kind: 'account', label: 'ChatGPT Plus', tier: 'Plus', email: 'work@example.com' },
    })
    const limitsById = {
      'claude-code': [makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 25 })],
      codex: [makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 94 })],
    }

    const unlocked = buildContext([claude, codex], { limitsById })
    expect(railTooltipForTarget('claude-code', unlocked)).toEqual({
      key: 'agent:claude-code',
      l1: 'Claude Code',
      l2: 'Pro · dev@example.com',
      l3: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":75}',
      l3Tone: 'muted',
    })
    expect(railTooltipForTarget('codex', unlocked)).toEqual({
      key: 'agent:codex',
      l1: 'Codex Work',
      harness: 'Codex',
      l2: 'Plus · work@example.com',
      l3: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":6}',
      l3Tone: 'attention',
    })

    // During a running turn (`switchLocked`), non-active agents show switchAfterTurn + quota line.
    const locked = buildContext([claude, codex], {
      limitsById,
      switchLocked: true,
      lockedAgentId: 'claude-code',
    })
    expect(railTooltipForTarget('claude-code', locked)?.key).toBe('agent:claude-code')
    expect(railTooltipForTarget('codex', locked)).toEqual({
      key: 'disabled:codex',
      l1: 'Codex Work',
      harness: 'Codex',
      l2: 'agentPicker.switchAfterTurn',
      l3: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":6}',
      l3Tone: 'attention',
    })

    const lockedReversed = buildContext([claude, codex], {
      limitsById,
      switchLocked: true,
      lockedAgentId: 'codex',
    })
    expect(railTooltipForTarget('claude-code', lockedReversed)).toEqual({
      key: 'disabled:claude-code',
      l1: 'Claude Code',
      l2: 'agentPicker.switchAfterTurn',
      l3: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":75}',
      l3Tone: 'muted',
    })
  })

  it('keeps update/versionWarning priority consistent and returns null when a hovered agent disappears', () => {
    const outdated = makeAgentStatus({
      id: 'claude-code',
      cli: {
        command: 'claude',
        method: null,
        installed: {
          path: '/usr/local/bin/claude',
          version: '0.1.0',
          problem: { kind: 'too-old', minimum: '1.0.0' },
          variable: null,
        },
        checkable: true,
        update: null,
        newerVersion: null,
      },
    })
    const limitsById = {
      'claude-code': [makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 25 })],
    }

    // Unlocked shows the update requirement; locked shows switchAfterTurn without falling back to quota.
    const unlocked = buildContext([outdated], { limitsById })
    expect(railTooltipForTarget('claude-code', unlocked)?.l3Tone).toBe('attention')
    expect(railTooltipForTarget('claude-code', unlocked)?.l3).toContain('needsUpdate')

    const locked = buildContext([outdated], {
      limitsById,
      switchLocked: true,
      lockedAgentId: 'codex',
    })
    expect(railTooltipForTarget('claude-code', locked)).toEqual({
      key: 'disabled:claude-code',
      l1: 'Claude Code',
      l2: 'agentPicker.switchAfterTurn',
    })

    // Missing/disappeared agent target yields null so tipShown hides the tooltip shell.
    expect(railTooltipForTarget('codex', unlocked)).toBeNull()
    expect(railTooltipForTarget(null, unlocked)).toBeNull()

    // Non-agent rail slots remain intact when present and hide cleanly if removed.
    expect(railTooltipForTarget('__back__', unlocked)).toEqual({
      key: '__back_to_at__',
      l1: 'mentions.browseFilesBack',
    })
    expect(
      railTooltipForTarget('__back__', buildContext([outdated], { hasBack: false })),
    ).toBeNull()
    expect(railTooltipForTarget('__manage__', unlocked)).toEqual({
      key: '__manage__',
      l1: 'agentPicker.manage',
    })
    expect(
      railTooltipForTarget(
        ROLES_SLOT,
        buildContext([outdated], { activeRoleTitle: 'Reviewer', viewed: ROLES_SLOT }),
      ),
    ).toEqual({
      key: ROLES_SLOT,
      l1: 'newSession.role.group',
      l2: 'agentPicker.roleActiveTooltip:{"role":"Reviewer"}',
    })
    expect(
      railTooltipForTarget(ROLES_SLOT, buildContext([outdated], { hasRoles: false })),
    ).toBeNull()
  })

  it('does not let startModel limit tags shadow the active session model quota', () => {
    const opencode = makeAgentStatus({
      id: 'opencode',
      harnessId: 'opencode',
      name: 'OpenCode',
      harnessName: 'OpenCode',
      account: { kind: 'external', label: 'OpenAI · Z.ai', email: null },
      providers: [
        {
          id: 'openai',
          name: 'OpenAI',
          methods: [],
          accounts: [],
          loginCommand: '',
          usage: { state: 'ready', limits: [], balances: [], observedAt: NOW, error: null },
        },
        {
          id: 'zai',
          name: 'Z.ai',
          methods: [],
          accounts: [],
          loginCommand: '',
          usage: { state: 'ready', limits: [], balances: [], observedAt: NOW, error: null },
        },
      ],
    })
    const limitsById = {
      opencode: [
        makeLimit({ window: 'openai:five_hour', label: 'OpenAI · 5-hour', usedPercent: 25 }),
        makeLimit({
          window: 'zai:monthly',
          label: 'Z.ai · Monthly',
          usedPercent: 100,
          state: 'reached',
        }),
      ],
    }

    // startModel (`zai/glm-5`) is exhausted (`tag.tone === 'danger'`), while session model (`openai/gpt-5`) is 25% used.
    const activeOpenAi = buildContext([opencode], {
      limitsById,
      tagModelsById: { opencode: makeModelOpt('zai/glm-5') },
      quotaModelsById: { opencode: makeModelOpt('openai/gpt-5') },
    })
    expect(activeOpenAi.tags.get('opencode')?.tone).toBe('danger')
    expect(railTooltipForTarget('opencode', activeOpenAi)).toEqual({
      key: 'agent:opencode',
      l1: 'OpenCode',
      l2: 'OpenAI · Z.ai',
      l3: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":75}',
      l3Tone: 'muted',
    })

    // Session model (`ollama/llama3`) has no quota: exhausted `startModel` tag must not leak into l3.
    const activeOllama = buildContext([opencode], {
      limitsById,
      tagModelsById: { opencode: makeModelOpt('zai/glm-5') },
      quotaModelsById: { opencode: makeModelOpt('ollama/llama3') },
    })
    expect(railTooltipForTarget('opencode', activeOllama)).toEqual({
      key: 'agent:opencode',
      l1: 'OpenCode',
      l2: 'OpenAI · Z.ai',
    })
  })

  it('locates rail tip buttons by slot id or special tip-target attribute', async () => {
    const { findRailTipButton } = await import('@renderer/features/agents/rail-tooltip')
    const stubEl = (id: string) => ({ id }) as unknown as HTMLElement
    const selectors = new Map<string, HTMLElement>([
      ['[data-tip-target="__back__"]', stubEl('back')],
      ['[data-tip-target="__manage__"]', stubEl('manage')],
      [`[data-slot-id="${ROLES_SLOT}"]`, stubEl('roles')],
      ['[data-slot-id="claude-code"]', stubEl('claude')],
    ])
    const rail = {
      querySelector: <E extends Element = Element>(sel: string) =>
        (selectors.get(sel) as unknown as E) ?? null,
    }
    expect(findRailTipButton(rail, '__back__')?.id).toBe('back')
    expect(findRailTipButton(rail, '__manage__')?.id).toBe('manage')
    expect(findRailTipButton(rail, ROLES_SLOT)?.id).toBe('roles')
    expect(findRailTipButton(rail, 'claude-code')?.id).toBe('claude')
    expect(findRailTipButton(rail, 'codex')).toBeNull()
    expect(findRailTipButton(null, 'claude-code')).toBeNull()
    expect(findRailTipButton(rail, null)).toBeNull()
  })
})

describe('resolveRailAgentQuota', () => {
  let resolveRailAgentQuota: typeof import('@renderer/features/agents/rail-tooltip').resolveRailAgentQuota

  beforeAll(async () => {
    ;({ resolveRailAgentQuota } = await import('@renderer/features/agents/rail-tooltip'))
  })

  const providerView: SessionProviderView = {
    providerId: 'custom-api',
    protocol: 'anthropic',
    model: 'gpt-5',
  }

  function makeOpenCode() {
    return makeAgentStatus({
      id: 'opencode',
      harnessId: 'opencode',
      name: 'OpenCode',
      harnessName: 'OpenCode',
      account: { kind: 'external', label: 'OpenAI · Z.ai', email: null },
      providers: [
        {
          id: 'openai',
          name: 'OpenAI',
          methods: [],
          accounts: [],
          loginCommand: '',
          usage: { state: 'ready', limits: [], balances: [], observedAt: NOW, error: null },
        },
        {
          id: 'zai',
          name: 'Z.ai',
          methods: [],
          accounts: [],
          loginCommand: '',
          usage: { state: 'ready', limits: [], balances: [], observedAt: NOW, error: null },
        },
      ],
    })
  }

  const openCodeLimits = [
    makeLimit({ window: 'openai:five_hour', label: 'OpenAI · 5-hour', usedPercent: 25 }),
    makeLimit({
      window: 'zai:monthly',
      label: 'Z.ai · Monthly',
      usedPercent: 100,
      state: 'reached',
    }),
  ]

  it('uses botChoice.model and effectiveActiveProvider in Bot mode instead of startModel', () => {
    const opencode = makeOpenCode()
    const claude = makeAgentStatus({ id: 'claude-code' })
    const claudeLimits = [makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 20 })]

    // OpenCode Bot explicitly running `openai/gpt-5` while saved `startModel` is exhausted `zai/glm-5`.
    expect(
      resolveRailAgentQuota(
        opencode,
        { limits: openCodeLimits, startModel: makeModelOpt('zai/glm-5'), officialDisabled: false },
        {
          now: NOW,
          view: 'left',
          activeAgentId: 'opencode',
          effectiveActiveProvider: null,
          isBotMode: true,
          botModel: 'openai/gpt-5',
          ownConfig: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              value: 'zai/glm-5',
              choices: [
                { value: 'openai/gpt-5', name: 'GPT-5' },
                { value: 'zai/glm-5', name: 'GLM-5' },
              ],
            },
          ],
          agentId: 'opencode',
          originalAgentId: null,
        },
      ),
    ).toEqual({
      text: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":75}',
      tone: 'muted',
    })

    // Third-party provider Bot (`effectiveActiveProvider !== null`) omits official quota for the active Bot agent,
    // while non-active agents keep their own `startModel` quota.
    const botProviderCtx = {
      now: NOW,
      view: 'left' as const,
      activeAgentId: 'claude-code' as AgentId,
      effectiveActiveProvider: providerView,
      isBotMode: true,
      botModel: encodeProviderModelChoice('custom-api', 'gpt-5'),
      agentId: 'claude-code' as AgentId,
      originalAgentId: null,
    }
    expect(
      resolveRailAgentQuota(
        claude,
        {
          limits: claudeLimits,
          startModel: makeModelOpt('claude-sonnet-4-6'),
          officialDisabled: false,
        },
        botProviderCtx,
      ),
    ).toBeNull()
    expect(
      resolveRailAgentQuota(
        opencode,
        {
          limits: openCodeLimits,
          startModel: makeModelOpt('openai/gpt-5'),
          officialDisabled: false,
        },
        botProviderCtx,
      ),
    ).toEqual({
      text: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":75}',
      tone: 'muted',
    })
  })

  it('uses config model on non-session surfaces and guards against foreign originalConfig', () => {
    const opencode = makeOpenCode()

    // Role-suggested or side-chat (`rememberSelection={false}`) config on `newSession`/`assign` surfaces
    // overrides saved `startModel`.
    expect(
      resolveRailAgentQuota(
        opencode,
        { limits: openCodeLimits, startModel: makeModelOpt('zai/glm-5'), officialDisabled: false },
        {
          now: NOW,
          view: 'left',
          activeAgentId: 'opencode',
          effectiveActiveProvider: null,
          isBotMode: false,
          agentId: 'opencode',
          config: [makeModelOpt('openai/gpt-5')],
          originalAgentId: null,
        },
      ),
    ).toEqual({
      text: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":75}',
      tone: 'muted',
    })

    // If `config` does not belong to `activeAgentId` (e.g. same array reference as `originalConfig` of another agent),
    // falls back to `activeAgentId`'s own `startModel`.
    const sharedForeignConfig = [makeModelOpt('zai/glm-5')]
    expect(
      resolveRailAgentQuota(
        opencode,
        {
          limits: openCodeLimits,
          startModel: makeModelOpt('openai/gpt-5'),
          officialDisabled: false,
        },
        {
          now: NOW,
          view: 'left',
          activeAgentId: 'opencode',
          effectiveActiveProvider: null,
          isBotMode: false,
          agentId: 'opencode',
          config: sharedForeignConfig,
          originalAgentId: 'claude-code',
          originalConfig: sharedForeignConfig,
        },
      ),
    ).toEqual({
      text: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":75}',
      tone: 'muted',
    })
  })

  it('resolves originalAgentId from originalConfig and respects sessionProvider during cross-agent switches', () => {
    const opencode = makeOpenCode()

    // Pending switch from `opencode` (running `openai/gpt-5`, saved `startModel` `zai/glm-5`) to `codex`:
    // hovering `opencode` shows its live `originalConfig` (`openai/gpt-5`) quota rather than `zai/glm-5`.
    expect(
      resolveRailAgentQuota(
        opencode,
        { limits: openCodeLimits, startModel: makeModelOpt('zai/glm-5'), officialDisabled: false },
        {
          now: NOW,
          view: 'left',
          activeAgentId: 'codex',
          effectiveActiveProvider: null,
          isBotMode: false,
          agentId: 'codex',
          config: [makeModelOpt('gpt-5.4')],
          originalAgentId: 'opencode',
          originalConfig: [makeModelOpt('openai/gpt-5')],
          sessionProvider: null,
        },
      ),
    ).toEqual({
      text: 'session:newSession.picker.limit.left:{"limit":"5-hour","percent":75}',
      tone: 'muted',
    })

    // If the original session runs on a third-party `sessionProvider`, omit official quota for `originalAgentId`.
    const claude = makeAgentStatus({ id: 'claude-code' })
    const claudeLimits = [makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 20 })]
    expect(
      resolveRailAgentQuota(
        claude,
        {
          limits: claudeLimits,
          startModel: makeModelOpt('claude-sonnet-4-6'),
          officialDisabled: false,
        },
        {
          now: NOW,
          view: 'left',
          activeAgentId: 'codex',
          effectiveActiveProvider: null,
          isBotMode: false,
          agentId: 'codex',
          config: [makeModelOpt('gpt-5.4')],
          originalAgentId: 'claude-code',
          originalConfig: [makeModelOpt('claude-sonnet-4-6')],
          sessionProvider: providerView,
        },
      ),
    ).toBeNull()
  })
})
