import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlanLimit } from '@shared/agent-host'
import { limitLevel, shortLimitScope, type LimitView } from '@shared/plan-limits'
import {
  analyzeQuotaWindow,
  groupQuotaWindows,
  showQuotaGroupHeadings,
  summarizeQuotaCards,
} from '@shared/plan-quota'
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
const useLimitViewMock = vi.fn(() => currentLimitView)

const HoverCardStub = ({
  children,
}: {
  open?: boolean
  onOpenChange?: (v: boolean) => void
  children?: ReactNode
}) => children ?? null
const HoverCardTriggerStub = ({
  children,
}: {
  delay?: number
  closeDelay?: number
  render?: ReactElement
  children?: ReactNode
}) => children ?? null
const HoverCardContentStub = ({ children }: { children?: ReactNode }) => children ?? null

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
  HoverCard: HoverCardStub,
  HoverCardTrigger: HoverCardTriggerStub,
  HoverCardContent: HoverCardContentStub,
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
  useLimitView: () => useLimitViewMock(),
}))

vi.mock('@renderer/lib/format', () => ({
  balanceLabel: (label: string) => label,
  calendarDate: () => 'Dec 21',
  clockTime: () => '12:00',
  limitLength: (limit: Pick<PlanLimit, 'label' | 'window'>) => limit.label || limit.window,
  longAgo: () => '1m ago',
  monthDay: () => 'Dec 21',
  monthDayTime: () => 'Dec 21 12:00',
  planAmount: (used: number, total: number, unit: string) => `${used}/${total} ${unit}`,
  planBalance: (amount: number, unit: string) => `${amount} ${unit}`,
  shortAgo: () => '1m',
}))

vi.mock('@renderer/lib/i18n', () => ({
  currentLocale: () => 'en',
}))

vi.mock('@renderer/stores/agents', () => ({
  agentsOn: () => ({ byId: {} }),
  isRunnableHarness: () => true,
  useAgentsStore: (selector: (s: unknown) => unknown) => selector({}),
}))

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
}))

vi.mock('@renderer/stores/usage', () => ({
  openUsageAccount: vi.fn(),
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

vi.mock('./plan-cards', () => ({
  ringStroke: (count: number, size: number) => ({
    stroke: Math.max(1.5, size / (count * 4)),
    gap: 1,
  }),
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

describe('QuotaSummaryTile and MiniAccountRing limit view (#8407)', () => {
  let QuotaSummaryTile: typeof import('./plan-limits').QuotaSummaryTile

  beforeAll(async () => {
    ;({ QuotaSummaryTile } = await import('./plan-limits'))
  })

  beforeEach(() => {
    currentLimitView = 'used'
    useLimitViewMock.mockClear()
  })

  function renderTile(quota: PlanQuotaState) {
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

  function findMiniRings(tree: ReactNode) {
    return findElements(
      tree,
      (el) => typeof el.type === 'function' && el.type.name === 'MiniAccountRing',
    )
  }

  function mountMiniRing(miniEl: ReactElement<Record<string, unknown>>) {
    const fn = miniEl.type as (props: Record<string, unknown>) => ReactNode
    return mountComponent(() => fn(miniEl.props))
  }

  it('passes active useLimitView() to MiniAccountRing and updates ring progress, elapsed ticks, and hover percentages across used/left views', () => {
    const accountA = makeCardModel('acc-a', 'Account A', [
      // 20% used (80% left), 50% of 7-day window elapsed -> non-idle
      makeLimit({
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 20,
        resetsAt: NOW + 3.5 * DAY,
        state: 'ok',
      }),
      // 0% used (100% left), not started -> idle
      makeLimit({
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 0,
        resetsAt: null,
        state: 'ok',
      }),
    ])
    const accountB = makeCardModel('acc-b', 'Account B', [
      // 100% used (0% left), 5/7 of 7-day window elapsed -> reached / bad
      makeLimit({
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 100,
        resetsAt: NOW + 2 * DAY,
        state: 'reached',
      }),
      // 85% used (15% left), 50% of 5-hour window elapsed -> warn
      makeLimit({
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 85,
        resetsAt: NOW + 2.5 * HOUR,
        state: 'warning',
      }),
    ])
    const quota = makeQuotaState([accountA, accountB])

    // 1. Used view
    currentLimitView = 'used'
    const tile = renderTile(quota)
    expect(useLimitViewMock).toHaveBeenCalledTimes(1)

    const usedMiniEls = findMiniRings(tile.current)
    expect(usedMiniEls).toHaveLength(2)
    expect(usedMiniEls.map((el) => el.props.view)).toEqual(['used', 'used'])

    const miniAUsed = mountMiniRing(usedMiniEls[0]!)
    const planRingsAUsed = findElements(miniAUsed.current, (el) => el.type === PlanRings)[0]!
    const ringsAUsed = planRingsAUsed.props.rings as readonly PlanRing[]
    // Reversed so innermost window (five_hour) comes first and outermost (seven_day) last.
    expect(ringsAUsed).toHaveLength(2)
    expect(ringsAUsed[0]).toEqual({
      id: 'five_hour',
      percent: 0,
      level: 'ok',
      passed: null,
    })
    expect(ringsAUsed[1]).toMatchObject({
      id: 'seven_day',
      percent: 20,
      level: 'ok',
    })
    expect(ringsAUsed[1]!.passed).toBeCloseTo(0.5, 5)

    // Verify rendered SVG circles in used view:
    // five_hour (0% used, idle) has base track only; seven_day (20% used, 50% elapsed) has base + elapsed + fill.
    const svgAUsed = PlanRings(planRingsAUsed.props as Parameters<typeof PlanRings>[0])
    const groupsAUsed = findElements(svgAUsed, (el) => el.type === 'g')
    expect(groupsAUsed).toHaveLength(2)
    const fiveHourCirclesUsed = findElements(groupsAUsed[0]!, (el) => el.type === 'circle')
    const sevenDayCirclesUsed = findElements(groupsAUsed[1]!, (el) => el.type === 'circle')
    expect(fiveHourCirclesUsed).toHaveLength(1)
    expect(sevenDayCirclesUsed).toHaveLength(3)
    expect(
      sevenDayCirclesUsed.some(
        (c) => c.props.className === 'stroke-current opacity-(--ring-passed)',
      ),
    ).toBe(true)

    // HoverCard percentages reflect used view.
    const hoverPctAUsed = findElements(
      miniAUsed.current,
      (el) => el.type === 'b' && el.props.className === 'k-u-qtip__mp k-num',
    ).map(textContent)
    expect(hoverPctAUsed).toEqual(['20%', '0%'])

    const miniBUsed = mountMiniRing(usedMiniEls[1]!)
    const planRingsBUsed = findElements(miniBUsed.current, (el) => el.type === PlanRings)[0]!
    const ringsBUsed = planRingsBUsed.props.rings as readonly PlanRing[]
    expect(ringsBUsed[0]).toMatchObject({ id: 'five_hour', percent: 85, level: 'warn' })
    expect(ringsBUsed[0]!.passed).toBeCloseTo(0.5, 5)
    expect(ringsBUsed[1]).toMatchObject({ id: 'seven_day', percent: 100, level: 'bad' })
    expect(ringsBUsed[1]!.passed).toBeCloseTo(5 / 7, 5)
    const hoverPctBUsed = findElements(
      miniBUsed.current,
      (el) => el.type === 'b' && el.props.className === 'k-u-qtip__mp k-num',
    ).map(textContent)
    expect(hoverPctBUsed).toEqual(['100%', '85%'])

    // 2. Switch to Left view and re-render QuotaSummaryTile
    currentLimitView = 'left'
    tile.rerender()
    expect(useLimitViewMock).toHaveBeenCalledTimes(2)

    const leftMiniEls = findMiniRings(tile.current)
    expect(leftMiniEls).toHaveLength(2)
    expect(leftMiniEls.map((el) => el.props.view)).toEqual(['left', 'left'])

    const miniALeft = mountMiniRing(leftMiniEls[0]!)
    const planRingsALeft = findElements(miniALeft.current, (el) => el.type === PlanRings)[0]!
    const ringsALeft = planRingsALeft.props.rings as readonly PlanRing[]
    expect(ringsALeft).toEqual([
      { id: 'five_hour', percent: 100, level: 'ok', passed: null },
      { id: 'seven_day', percent: 80, level: 'ok', passed: null },
    ])

    // Verify rendered SVG circles in left view:
    // no elapsed-time track circle, 100%-left five_hour draws a full ring (strokeLinecap='butt'),
    // and 80%-left seven_day draws an 80% progress arc (strokeLinecap='round').
    const svgALeft = PlanRings(planRingsALeft.props as Parameters<typeof PlanRings>[0])
    const groupsALeft = findElements(svgALeft, (el) => el.type === 'g')
    expect(groupsALeft).toHaveLength(2)
    const allCirclesALeft = findElements(svgALeft, (el) => el.type === 'circle')
    expect(
      allCirclesALeft.some((c) => c.props.className === 'stroke-current opacity-(--ring-passed)'),
    ).toBe(false)
    const fiveHourCirclesLeft = findElements(groupsALeft[0]!, (el) => el.type === 'circle')
    const sevenDayCirclesLeft = findElements(groupsALeft[1]!, (el) => el.type === 'circle')
    expect(fiveHourCirclesLeft).toHaveLength(2)
    expect(fiveHourCirclesLeft[1]!.props.strokeLinecap).toBe('butt')
    expect(sevenDayCirclesLeft).toHaveLength(2)
    expect(sevenDayCirclesLeft[1]!.props.strokeLinecap).toBe('round')

    const hoverPctALeft = findElements(
      miniALeft.current,
      (el) => el.type === 'b' && el.props.className === 'k-u-qtip__mp k-num',
    ).map(textContent)
    expect(hoverPctALeft).toEqual(['80%', '100%'])

    const miniBLeft = mountMiniRing(leftMiniEls[1]!)
    const planRingsBLeft = findElements(miniBLeft.current, (el) => el.type === PlanRings)[0]!
    const ringsBLeft = planRingsBLeft.props.rings as readonly PlanRing[]
    expect(ringsBLeft).toEqual([
      { id: 'five_hour', percent: 15, level: 'warn', passed: null },
      { id: 'seven_day', percent: 0, level: 'bad', passed: null },
    ])
    const hoverPctBLeft = findElements(
      miniBLeft.current,
      (el) => el.type === 'b' && el.props.className === 'k-u-qtip__mp k-num',
    ).map(textContent)
    expect(hoverPctBLeft).toEqual(['0%', '15%'])

    miniAUsed.unmount()
    miniBUsed.unmount()
    miniALeft.unmount()
    miniBLeft.unmount()
    tile.unmount()
  })

  it('toggles hover state on MiniAccountRing while keeping left-view hover figures and caps tile rings at 5', () => {
    const cards = Array.from({ length: 6 }, (_, idx) =>
      makeCardModel(`acc-${idx}`, `Account ${idx}`, [
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: (idx + 1) * 10,
          resetsAt: NOW + 3.5 * DAY,
        }),
      ]),
    )
    const quota = makeQuotaState(cards)

    currentLimitView = 'left'
    const tile = renderTile(quota)
    const miniEls = findMiniRings(tile.current)
    expect(miniEls).toHaveLength(5)
    expect(miniEls.every((el) => el.props.view === 'left')).toBe(true)

    const overflowBadge = findElements(
      tile.current,
      (el) => el.type === 'span' && el.props.className === 'k-u-clus__more',
    )
    expect(overflowBadge).toHaveLength(1)
    expect(textContent(overflowBadge[0]!)).toBe('+1')

    const mini = mountMiniRing(miniEls[0]!)
    const hoverCardBefore = findElements(mini.current, (el) => el.type === HoverCardStub)[0]!
    const triggerBefore = findElements(mini.current, (el) => el.type === HoverCardTriggerStub)[0]!
    expect(hoverCardBefore.props.open).toBe(false)
    expect(
      (triggerBefore.props.render as ReactElement<Record<string, unknown>>).props['data-hover'],
    ).toBeUndefined()

    const onOpenChange = hoverCardBefore.props.onOpenChange as (open: boolean) => void
    onOpenChange(true)

    const hoverCardAfter = findElements(mini.current, (el) => el.type === HoverCardStub)[0]!
    const triggerAfter = findElements(mini.current, (el) => el.type === HoverCardTriggerStub)[0]!
    expect(hoverCardAfter.props.open).toBe(true)
    expect(
      (triggerAfter.props.render as ReactElement<Record<string, unknown>>).props['data-hover'],
    ).toBe(true)

    // Account 0 has 10% used -> 90% left in HoverCardContent.
    const hoverPct = findElements(
      mini.current,
      (el) => el.type === 'b' && el.props.className === 'k-u-qtip__mp k-num',
    ).map(textContent)
    expect(hoverPct).toEqual(['90%'])

    mini.unmount()
    tile.unmount()
  })
})
