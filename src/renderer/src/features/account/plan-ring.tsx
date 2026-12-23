import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { DragDropProvider, PointerSensor, type DragEndEvent } from '@dnd-kit/react'
import { isSortable } from '@dnd-kit/react/sortable'
import { ArrowRight01Icon, PieChartIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { accountBalances } from '@shared/account-balances'
import type { ProviderBalance } from '@shared/agent-host'
import {
  decodeProviderModelChoice,
  resolveAgentDefaultProviderView,
  resolveBotActiveProvider,
} from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import {
  reconcileExternalQuotas,
  selectDenoisedExternalCards,
  selectPlanRingExternalCardKey,
  type HostExternalQuotaCard,
  type HostExternalQuotaSource,
  type NativeDedupCardInput,
} from '@shared/external-quotas'
import { limitsForModel, modelOptionForValue } from '@shared/plan-limits'
import { planAccountKeys } from '@shared/plan-accounts'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption, SessionProviderView } from '@shared/thread'
import { Icon, Popover } from '@renderer/components/affect/app-shell'
import { LimitViewSwitch } from '@renderer/components/plan-limit-view'
import { PlanRings } from '@renderer/components/plan-rings'
import { Spinner } from '@renderer/components/ui/spinner'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import {
  balanceLabel,
  exhaustedSecondaryText,
  planBalance,
  windowShort,
} from '@renderer/lib/format'
import { botHost, errorMessage } from '@renderer/lib/host'
import { shownPercent } from '@renderer/lib/plan-limit'
import {
  accountAgents,
  accountCardKey,
  focusUnidentifiedAccounts,
  ownKey,
  type AccountAgent,
} from '@renderer/lib/plan-readings'
import {
  resolveBotShownChat,
  resolveShownAgent,
  resolveShownSessionId,
  type ShownAgentTarget,
} from '@renderer/lib/plan-ring-agent'
import { uiScale } from '@renderer/lib/ui-scale'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { isSelect } from '@renderer/features/session/composer/options'
import { startConfig } from '@renderer/features/session/new-session/start-options'
import { useStartConfig } from '@renderer/features/session/new-session/use-start-config'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import {
  ensureHostModelProviders,
  hostProviderStateOf,
  isAgentOfficialDisabled,
  useAgentProvidersStore,
} from '@renderer/stores/agent-providers'
import { useAgentSwitchStore } from '@renderer/stores/agent-switch'
import { agentsOn, planReadingsOf, useAgentsStore, usePlanReadings } from '@renderer/stores/agents'
import {
  externalQuotaHostKey,
  externalSourcePrefKey,
  refreshExternalQuotas,
  toggleExternalSourceInRing,
  useExternalQuotasStore,
  useHostsExternalQuotas,
} from '@renderer/stores/external-quotas'
import { botEmptyStartKey, resolveBotEmptyStart, useBotsStore } from '@renderer/stores/bots'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { movePlanCard, usePlanCardOrder } from '@renderer/stores/plan-order'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThreadsStore } from '@renderer/stores/threads'
import { planLimitWays, readLimitsThrough, setUsageView } from '@renderer/stores/usage'
import { ONLINE_HOSTS, openUsage, useViewStore } from '@renderer/stores/view'
import {
  activeHostId,
  shownHostAgents,
  useActiveHostId,
  useActiveHostWorkspace,
  useHostName,
  useShownHostAgents,
  useWindowHost,
  useWindowHosts,
} from '@renderer/stores/window-host'
import { closeAccountMenu } from './menu-close'
import {
  applyLimitsToPlanCard,
  balanceTotal,
  externalPlanCard,
  fullWidthCards,
  hasRingDisplay,
  planCards,
  popoverCards,
  resolvePlanRingCard,
  ringSummaryFor,
  type PlanCard,
  type RingCardRef,
} from './model'
import { PlanLimitCard, PlanLimitCardDetails } from './plan-limit-card'
import { UsageButton } from './usage-button'

/**
 * Reads the plan limits the popover lists again, each account once through one of its hosts; the
 * host asks each agent at most once a minute.
 */
function readLimits(): void {
  const accounts = focusUnidentifiedAccounts(
    accountAgents(shownHostAgents(), planReadingsOf(useAgentsStore.getState())),
    activeHostId(),
  )
  const listed = new Set(accounts.map((a) => a.key))
  for (const [key, ways] of planLimitWays()) {
    if (!listed.has(key)) continue
    readLimitsThrough(ways).catch((error: unknown) =>
      console.warn(`Could not read the plan limits: ${errorMessage(error)}`),
    )
  }
}

/**
 * 判断该 agent 是否适合在窗口过期时静默自动补刷：
 * - 已运行中（ready）的 agent 直接复用现有进程；
 * - Google Antigravity 通过一次性 `agy usage --json` 读取，不会拉起常驻后台进程，因此在 available 且已登录态也允许立刻补刷。
 */
function canRefreshExpiredAgent(
  agent: ReturnType<typeof agentsOn>['byId'][AgentId] | undefined,
  hostId: string | null,
): boolean {
  if (
    !agent ||
    agent.disabled ||
    agent.signIn === 'required' ||
    isAgentOfficialDisabled(useAgentProvidersStore.getState().byHost, hostId, agent)
  ) {
    return false
  }
  if (agent.state === 'ready') return true
  return agent.harnessId === 'antigravity' && agent.state === 'available'
}

/**
 * 窗口重置时间已过时自动补刷对应卡片配额：对普通 agent 仅走已运行进程，对 Antigravity 也支持空闲直读。
 */
function refreshExpiredCard(cardKey: string): boolean {
  const state = useAgentsStore.getState()
  for (const [wayKey, ways] of planLimitWays()) {
    if (wayKey !== cardKey && !cardKey.startsWith(`${wayKey}:`)) continue
    const eligible = ways.filter((way) =>
      canRefreshExpiredAgent(agentsOn(state, way.hostId).byId[way.agentId], way.hostId),
    )
    if (eligible.length === 0) continue
    readLimitsThrough(eligible).catch((error: unknown) =>
      console.warn(`Could not read the plan limits: ${errorMessage(error)}`),
    )
    return true
  }
  return false
}

function expiredWindowKey(card: PlanCard | null, now: number): string | null {
  if (!card) return null
  const expired = card.limits
    .filter(
      (limit) =>
        limit.resetsAt !== null && limit.resetsAt <= now && limit.observedAt < limit.resetsAt,
    )
    .map((limit) => `${limit.window}@${limit.resetsAt}`)
  return expired.length > 0 ? `${card.key}\n${expired.join(',')}` : null
}

/**
 * The window's hosts' accounts with plan limits, an account once however many hosts it is on.
 * Unidentified multi-host harnesses focus onto the active host in compact surfaces.
 */
function useAccountsWithLimits(focusHost?: string | null): AccountAgent[] {
  const shown = useShownHostAgents()
  const readings = usePlanReadings()
  const activeHost = useActiveHostId()
  const targetHost = focusHost !== undefined ? focusHost : activeHost
  return useMemo(() => {
    const withLimits = accountAgents(shown, readings).filter(
      (a) =>
        a.limits.length > 0 ||
        accountBalances(a.agent).length > 0 ||
        (a.agent.providers?.some((p) => (p.usage?.limits.length ?? 0) > 0) ?? false),
    )
    return focusUnidentifiedAccounts(withLimits, targetHost)
  }, [shown, readings, targetHost])
}

const NO_PROVIDERS: readonly ModelProvider[] = []

interface ShownPlanTarget extends ShownAgentTarget {
  key: string | null
  model: ConfigOption | undefined
}

/**
 * Resolves the viewed session, Bot chat, or New session's target agent, active Model API provider,
 * account card key, and active model option so the sidebar PlanRing stays aligned with the
 * composer tray.
 */
function useShownPlanTarget(): ShownPlanTarget {
  const main = useViewStore((s) => s.main)
  const projectPath = useViewStore((s) => s.projectPath)
  const bot = useBotsStore((s) => (main.kind === 'bot' ? s.byId[main.botId] : undefined))
  const shownChatId = useBotsStore((s) =>
    main.kind === 'bot' ? (s.chatShown?.[main.botId] ?? null) : null,
  )
  const botHome = useBotsStore((s) =>
    main.kind === 'bot' ? (s.homes?.[main.botId] ?? null) : null,
  )
  const botChat = useMemo(() => resolveBotShownChat(bot, shownChatId), [bot, shownChatId])
  const emptyStartKey =
    main.kind === 'bot' && bot && botChat.emptyChatId
      ? botEmptyStartKey(bot.id, botChat.emptyChatId)
      : null
  const emptyStart = useBotsStore((s) =>
    emptyStartKey ? (s.emptyStart?.[emptyStartKey] ?? null) : null,
  )
  const targetSessionId = resolveShownSessionId(main, botChat)
  const summary = useSessionsStore((s) => (targetSessionId ? s.byId[targetSessionId] : undefined))
  const threadSession = useThreadsStore((s) =>
    targetSessionId ? s.replicas[targetSessionId]?.state?.session : undefined,
  )
  const pendingSwitch = useAgentSwitchStore((s) =>
    targetSessionId ? (s.pending[targetSessionId] ?? null) : null,
  )
  const botHostId = main.kind === 'bot' ? (botHome ?? botHost(main.botId)) : null

  const target = useMemo(
    () =>
      resolveShownAgent({
        main,
        projectPath,
        bot,
        botHostId,
        botChat,
        botEmptyAgentId: emptyStart?.agentId ?? null,
        summary,
        threadSession,
        pendingSwitch,
      }),
    [
      main,
      projectPath,
      bot,
      botHostId,
      botChat,
      emptyStart?.agentId,
      summary,
      threadSession,
      pendingSwitch,
    ],
  )

  const shownHosts = useShownHostAgents()
  const targetHostId = target.agent?.hostId ?? null
  const targetAgentId = target.agent?.agentId ?? null
  const hasTargetAgent = target.agent !== null
  useEffect(() => {
    if (hasTargetAgent) ensureHostModelProviders(targetHostId)
  }, [hasTargetAgent, targetHostId])

  const providersByHost = useAgentProvidersStore((s) => s.byHost)
  const hostProviderState = hasTargetAgent
    ? hostProviderStateOf(providersByHost, targetHostId)
    : undefined
  const targetStatus = useAgentsStore((s) =>
    targetAgentId ? agentsOn(s, targetHostId).byId[targetAgentId] : undefined,
  )
  const cachedEntry = useAgentOptionsStore((s) =>
    targetAgentId ? optionsOn(s, targetHostId)[targetAgentId] : undefined,
  )
  const newSessionConfig = useStartConfig(
    main.kind === 'new' && targetAgentId ? targetAgentId : null,
    undefined,
    targetHostId,
  )

  const activeProvider = useMemo<SessionProviderView | null>(() => {
    if (!targetAgentId) return null
    if (target.provider) return target.provider
    const agentProviderConfig = hostProviderState?.configs[targetAgentId]
    const hostProviders = hostProviderState?.providers ?? NO_PROVIDERS
    const missingNativeSignIn = Boolean(
      targetStatus && (targetStatus.signIn === 'required' || targetStatus.account?.kind === 'none'),
    )
    if (main.kind === 'new') {
      const newModel = newSessionConfig?.find((o) => o.category === 'model' && isSelect(o))
      const decodedNew =
        typeof newModel?.value === 'string' ? decodeProviderModelChoice(newModel.value) : null
      if (decodedNew) {
        return { providerId: decodedNew.providerId, model: decodedNew.modelId }
      }
      return resolveAgentDefaultProviderView({
        harnessId: harnessOf(targetAgentId),
        providerConfig: agentProviderConfig,
        providers: hostProviders,
        missingNativeSignIn,
      })
    }
    if (main.kind === 'bot' && bot) {
      const cachedModel = cachedEntry?.config.find((o) => o.category === 'model' && isSelect(o))
      const officialModelValues = cachedModel?.choices?.map((c) => c.value)
      if (botChat.activeChat && botChat.activeChat.sessionId === null) {
        const resolvedEmpty = resolveBotEmptyStart(bot, emptyStart)
        return resolveBotActiveProvider({
          harnessId: harnessOf(targetAgentId),
          botModel: resolvedEmpty.model,
          providerConfig: agentProviderConfig,
          providers: hostProviders,
          officialModelValues,
          missingNativeSignIn,
        })
      }
      if (!threadSession && !summary && !pendingSwitch) {
        return resolveBotActiveProvider({
          harnessId: harnessOf(targetAgentId),
          botModel: bot.model,
          providerConfig: agentProviderConfig,
          providers: hostProviders,
          officialModelValues,
          missingNativeSignIn,
        })
      }
    }
    return null
  }, [
    targetAgentId,
    target.provider,
    hostProviderState,
    targetStatus,
    main.kind,
    newSessionConfig,
    bot,
    cachedEntry,
    botChat.activeChat,
    emptyStart,
    threadSession,
    summary,
    pendingSwitch,
  ])

  const isCustomProvider = target.customProvider || activeProvider !== null

  const key = useMemo(() => {
    if (!targetAgentId || isCustomProvider) return null
    if (!targetStatus || isAgentOfficialDisabled(providersByHost, targetHostId, targetStatus)) {
      return null
    }
    const keys = planAccountKeys(shownHosts.flatMap(({ agents }) => agents))
    const account = keys.of(targetStatus)
    return account === null ? ownKey(targetHostId, targetAgentId) : accountCardKey(account)
  }, [targetAgentId, isCustomProvider, targetStatus, providersByHost, targetHostId, shownHosts])

  const model = useMemo<ConfigOption | undefined>(() => {
    if (!targetAgentId) return undefined
    if (activeProvider) {
      return modelOptionForValue(undefined, activeProvider.model)
    }
    if (target.customProvider) return undefined
    const cachedModel = cachedEntry?.config.find((o) => o.category === 'model' && isSelect(o))
    if (main.kind === 'new') {
      return newSessionConfig?.find((o) => o.category === 'model' && isSelect(o)) ?? cachedModel
    }
    if (main.kind === 'bot' && bot && botChat.activeChat && botChat.activeChat.sessionId === null) {
      const resolvedEmpty = resolveBotEmptyStart(bot, emptyStart)
      return resolvedEmpty.model
        ? modelOptionForValue(cachedModel, resolvedEmpty.model)
        : cachedModel
    }
    if (pendingSwitch) {
      const pendingConfig = cachedEntry
        ? startConfig(cachedEntry, pendingSwitch.values, { startMode: true })
        : []
      const pendingModel = pendingConfig.find((o) => o.category === 'model' && isSelect(o))
      if (pendingModel) return pendingModel
      const pickedModel =
        typeof pendingSwitch.values.model === 'string' ? pendingSwitch.values.model : null
      return modelOptionForValue(cachedModel, pickedModel)
    }
    const liveModel = threadSession?.config.find((o) => o.category === 'model' && isSelect(o))
    if (liveModel) {
      const pendingValue =
        typeof liveModel.pending?.value === 'string' ? liveModel.pending.value.trim() : ''
      return pendingValue ? modelOptionForValue(liveModel, pendingValue) : liveModel
    }
    const fallbackModelValue = summary?.model ?? (main.kind === 'bot' ? (bot?.model ?? null) : null)
    return modelOptionForValue(cachedModel, fallbackModelValue)
  }, [
    targetAgentId,
    activeProvider,
    target.customProvider,
    cachedEntry,
    main.kind,
    newSessionConfig,
    bot,
    botChat.activeChat,
    emptyStart,
    pendingSwitch,
    threadSession?.config,
    summary?.model,
  ])

  return { ...target, customProvider: isCustomProvider, provider: activeProvider, key, model }
}

/** Rings that fit 20 px, by how many there are. */
function ringSizes(count: number): { stroke: number; gap: number } {
  if (count <= 1) return { stroke: 2.5, gap: 0 }
  if (count === 2) return { stroke: 2.2, gap: 1.2 }
  if (count === 3) return { stroke: 1.8, gap: 1 }
  const scale = 4 / count
  return { stroke: 1.5 * scale, gap: 0.75 * scale }
}

/** A balance in its currency, or in its own units, such as credits, by their shown name. */
function balanceText(
  balance: Omit<ProviderBalance, 'label'>,
  units: Record<string, string>,
): string {
  return planBalance(balance.amount, balance.currency, units[balance.currency] ?? balance.currency)
}

function sameRingCardRef(a: RingCardRef | null, b: RingCardRef | null): boolean {
  if (a === null || b === null) return a === b
  return (
    a.key === b.key &&
    a.hostId === b.hostId &&
    a.agentId === b.agentId &&
    a.email === b.email &&
    a.accountId === b.accountId &&
    Boolean(a.external) === Boolean(b.external)
  )
}

interface ExternalPopoverSection {
  prefKey: string
  title: string
  inRing: boolean
  autoInRing: boolean
  cards: PlanCard[]
}

/**
 * Combines native subscription cards with external quota sources through global N-to-1
 * deduplication and per-source de-noise / main-ring opt-in rules.
 */
function useReconciledPlanCards(
  now: number,
  focusHost?: string | null,
): {
  nativeCards: PlanCard[]
  ringCards: PlanCard[]
  externalSections: ExternalPopoverSection[]
} {
  const accounts = useAccountsWithLimits(focusHost)
  const windowHosts = useWindowHosts()
  const { byHost } = useHostsExternalQuotas(windowHosts)
  const ringSources = useExternalQuotasStore((s) => s.ringSources)

  return useMemo(() => {
    const rawNative = planCards(accounts, now)
    const emailByKey = new Map<string, string | null>()
    for (const acc of accounts) {
      emailByKey.set(acc.key, acc.agent.account?.email ?? null)
    }

    const nativeInputs: NativeDedupCardInput[] = rawNative.map((card) => ({
      key: card.key,
      harnessId: card.harnessId,
      name: card.name,
      email: card.account?.email ?? emailByKey.get(card.key) ?? null,
      accountId: card.account?.id,
      hostId: card.hostId,
      limits: card.limits,
      balances: card.balances,
      readAt: card.limits.length > 0 ? Math.max(...card.limits.map((l) => l.observedAt)) : null,
    }))

    const externalSources: HostExternalQuotaSource[] = []
    const externalCards: HostExternalQuotaCard[] = []
    for (const id of windowHosts) {
      const snap = byHost[externalQuotaHostKey(id)]?.snapshot
      if (!snap) continue
      for (const source of snap.sources) externalSources.push({ hostId: id, source })
      for (const card of snap.cards) externalCards.push({ hostId: id, card })
    }

    const reconciled = reconcileExternalQuotas({
      nativeCards: nativeInputs,
      externalSources,
      externalCards,
    })

    const nativeCards = rawNative.map((card) => {
      const overlay = reconciled.nativeOverlays.get(card.key)
      return overlay
        ? applyLimitsToPlanCard(
            card,
            overlay.limits,
            overlay.balances,
            now,
            overlay.inheritedRoutes,
          )
        : card
    })

    const hasNative = nativeCards.length > 0
    const externalSections: ExternalPopoverSection[] = []
    const includedExternalRingCards: PlanCard[] = []

    for (const group of reconciled.groups) {
      if (group.hiddenBecauseAllMerged || group.source.state === 'disabled') continue
      const prefKey = externalSourcePrefKey(group.hostId, group.source.sourceKey)
      const inRing = Boolean(ringSources[prefKey])
      const autoInRing = !hasNative

      const sectionCards = group.cards
        .map((entry) => externalPlanCard(entry, now))
        .filter((card): card is PlanCard => card !== null)
      if (sectionCards.length === 0) continue

      externalSections.push({
        prefKey,
        title: group.source.title,
        inRing,
        autoInRing,
        cards: sectionCards,
      })

      if (autoInRing || inRing) {
        const denoisedKeys = new Set(
          selectDenoisedExternalCards(group.cards.map((c) => c.card)).map(
            (c) => `${group.hostId ?? ''}\0${c.key}`,
          ),
        )
        for (const card of sectionCards) {
          if (denoisedKeys.has(card.key)) includedExternalRingCards.push(card)
        }
      }
    }

    const ringCards = hasNative
      ? [...nativeCards, ...includedExternalRingCards]
      : includedExternalRingCards

    return { nativeCards, ringCards, externalSections }
  }, [accounts, windowHosts, byHost, ringSources, now])
}

/**
 * The current account's plan windows or balance, with a popover for all accounts; without either,
 * the way to Usage while the sidebar hides its page.
 */
export function PlanRing({
  placement = 'footer',
  tabIndex,
}: {
  placement?: 'footer' | 'activity-bar'
  tabIndex?: number
} = {}) {
  const inBar = placement === 'activity-bar'
  const { t } = useTranslation(['sidebar', 'composer', 'usage'])
  const now = useNow()
  const shownTarget = useShownPlanTarget()
  const {
    hasAgent,
    key: nativeShownKey,
    agent: shownAgent,
    model: activeModel,
    provider: activeProvider,
  } = shownTarget
  const activeModelValue = typeof activeModel?.value === 'string' ? activeModel.value : null
  const { ringCards: cards } = useReconciledPlanCards(
    now,
    shownAgent ? shownAgent.hostId : undefined,
  )
  const shownKey = useMemo(() => {
    if (activeProvider && shownAgent) {
      return selectPlanRingExternalCardKey({
        cards: cards.map((card) => ({
          key: card.key,
          hostId: card.hostId,
          hostIds: card.hostIds,
          name: card.name,
          externalSourceTitle: card.externalSourceTitle,
          externalPooled: card.externalPooled,
          externalRoutes: card.externalRoutes,
          limits: card.limits,
          hasBalances: balanceTotal(card.balances) !== null,
          hasDisplay: hasRingDisplay(card),
        })),
        hostId: shownAgent.hostId,
        providerId: activeProvider.providerId,
        model: activeModel,
      })
    }
    return nativeShownKey
  }, [activeProvider, shownAgent, cards, activeModel, nativeShownKey])
  const windowHost = useWindowHost()
  const hostName = useHostName()
  const view = useLimitView()
  const [open, setOpen] = useState(false)
  const [hoverOpen, setHoverOpen] = useState(false)
  const [kept, setKept] = useState<RingCardRef | null>(
    () => resolvePlanRingCard(cards, shownKey, null, hasAgent, activeModelValue).kept,
  )
  useOverlayPresence(open, { dismissible: true })

  const { card, kept: nextKept } = resolvePlanRingCard(
    cards,
    shownKey,
    kept,
    hasAgent,
    activeModelValue,
  )
  if (!sameRingCardRef(kept, nextKept)) setKept(nextKept)
  const keptKey = card?.key ?? null

  const expiredKey = expiredWindowKey(card, now)
  const externalSourceKey = card?.externalSourceKey ?? null
  const cardHostId = card?.hostId ?? null
  const cardRefreshable = useAgentsStore((s) =>
    card && !externalSourceKey
      ? card.hostIds.some((hostId) =>
          canRefreshExpiredAgent(agentsOn(s, hostId).byId[card.agentId], hostId),
        )
      : false,
  )
  const lastExpiredRef = useRef<string | null>(null)
  useEffect(() => {
    if (!expiredKey || !keptKey) {
      lastExpiredRef.current = null
      return
    }
    if (lastExpiredRef.current === expiredKey) return
    if (externalSourceKey) {
      lastExpiredRef.current = expiredKey
      void refreshExternalQuotas(cardHostId, { sourceKey: externalSourceKey })
      return
    }
    if (!cardRefreshable) return
    if (refreshExpiredCard(keptKey)) {
      lastExpiredRef.current = expiredKey
    }
  }, [expiredKey, keptKey, cardRefreshable, externalSourceKey, cardHostId])

  const matchesShownAgent =
    card !== null &&
    shownAgent !== null &&
    shownKey !== null &&
    (card.key === shownKey || (!shownKey.includes('\0ext:') && card.key.startsWith(`${shownKey}:`)))
  const activeRingSummary =
    card && matchesShownAgent && activeModel && card.harnessId !== 'opencode'
      ? ringSummaryFor(card.harnessId, card.limits, card.windows, now, activeModel)
      : null
  const activeHolding =
    card && matchesShownAgent && activeModel && card.harnessId !== 'opencode'
      ? limitsForModel(card.limits, activeModel)
      : undefined
  const windows = activeRingSummary?.ringWindows ?? card?.ringWindows ?? []
  const exhaustedSecondary = activeRingSummary?.exhaustedSecondary ?? card?.exhaustedSecondary ?? []
  const secondaryNote = exhaustedSecondaryText(exhaustedSecondary)
  const balance = card && windows.length === 0 ? balanceTotal(card.balances) : null
  const shown = card !== null && (windows.length > 0 || balance !== null)
  const pending = useAgentsStore(
    (s) =>
      shownAgent !== null &&
      !activeProvider &&
      agentsOn(s, shownAgent.hostId).byId[shownAgent.agentId]?.limitsPending === true,
  )
  // With Usage out of the sidebar, the ring's place still leads there. Not before the agents are
  // known, or the button would flash where the ring is about to be.
  const usageHidden = useSettingsStore((s) => s.settings.appearance.sidebarHidden.includes('usage'))
  const agentsLoaded = useAgentsStore((s) => s.loaded)
  if (!shown && open) setOpen(false)
  if (!shown && hoverOpen) setHoverOpen(false)
  if (!shown) {
    // The agent was switched to an account whose limits are not read yet.
    return pending ? (
      <span
        role="status"
        aria-label={t('usage:limits.reading')}
        title={t('usage:limits.reading')}
        className={inBar ? 'kettu-ab-btn kettu-ab-ring' : 'ui-as-icon-btn ui-as-user-action'}
      >
        <Spinner aria-hidden className="size-4" />
      </span>
    ) : usageHidden && agentsLoaded ? (
      <UsageButton placement={placement} tabIndex={tabIndex} />
    ) : null
  }

  const accountLabel =
    windowHost.kind === 'all' && card.hostScoped
      ? `${card.name} · ${hostName(card.hostId)}`
      : card.name
  const units: Record<string, string> = {
    credits: t('usage:limits.units.credits'),
    requests: t('usage:limits.units.premiumRequests'),
  }
  let label: string
  if (balance) {
    const amount = balanceText(balance, units)
    label =
      balance.wallets.length > 1
        ? t('sidebar:account.ringBalanceWallets', {
            account: accountLabel,
            amount,
            wallets: balance.wallets
              .map((w) => `${balanceLabel(w.label)} ${balanceText(w, units)}`)
              .join(' · '),
          })
        : t('sidebar:account.ringBalance', { account: accountLabel, amount })
  } else {
    const base = t('sidebar:account.ring', {
      account: accountLabel,
      windows: windows
        .map((w) =>
          t(view === 'left' ? 'sidebar:account.ringWindowLeft' : 'sidebar:account.ringWindow', {
            window: windowShort({ kind: w.window, count: null, scope: w.model }),
            percent: shownPercent(w.percent, view),
          }),
        )
        .join(' · '),
    })
    label = secondaryNote ? `${base} · ${secondaryNote}` : base
  }

  const toggle = () => {
    if (!open) {
      closeAccountMenu()
      setHoverOpen(false)
    }
    setOpen(!open)
  }

  return (
    <span className={inBar ? 'ui-as-anchor kettu-ab-ring-anchor' : 'kettu-plan-ring'}>
      <HoverCard
        open={hoverOpen && !open}
        onOpenChange={(next) => setHoverOpen(open ? false : next)}
      >
        <HoverCardTrigger
          delay={350}
          closeDelay={120}
          render={
            <button
              type="button"
              data-ab-item={inBar ? 'planRing' : undefined}
              tabIndex={tabIndex}
              aria-label={t('sidebar:account.ringButton', { limit: label })}
              aria-expanded={open}
              aria-haspopup="dialog"
              data-open={inBar && open ? '' : undefined}
              onClick={toggle}
              className={cn(
                inBar
                  ? 'kettu-ab-btn kettu-ab-ring'
                  : 'ui-as-icon-btn ui-as-user-action kettu-plan-ring__button',
                balance && (inBar ? 'kettu-ab-ring--amount' : 'kettu-plan-ring__button--amount'),
              )}
            />
          }
        >
          {balance ? (
            <span className="tabular text-small text-secondary">{balanceText(balance, units)}</span>
          ) : (
            <PlanRings
              rings={[...windows].reverse().map((w) => ({
                id: w.id,
                percent: shownPercent(w.percent, view),
                level: w.level,
              }))}
              size={20}
              {...ringSizes(windows.length)}
              track="neutral"
              className="size-5"
            />
          )}
        </HoverCardTrigger>
        <HoverCardContent
          side={inBar ? 'right' : 'top'}
          align={inBar ? 'end' : 'center'}
          alignOffset={0}
          sideOffset={inBar ? 10 * uiScale() : 8}
          collisionPadding={8}
          className="w-77 max-w-[calc(100vw-16px)] p-3"
        >
          <PlanLimitCardDetails card={card} holding={activeHolding} />
        </HoverCardContent>
      </HoverCard>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        side={inBar ? 'right' : 'top'}
        className={cn(
          'ui-as-user-pop kettu-plan-ring__pop',
          inBar && 'kettu-ab-pop kettu-ab-plan-pop',
        )}
      >
        {open && <PlanPopover currentKey={card.key} close={() => setOpen(false)} />}
      </Popover>
    </span>
  )
}

/** The popover's buttons that arrow keys step through: the cards and Open Usage. */
const NAVIGABLE = 'button:not([role="radio"]):not([role="switch"])'
const PLAN_CARD_SENSORS = [PointerSensor]

/** Every account's plan cards on an inset panel, then Open Usage. */
function PlanPopover({ currentKey, close }: { currentKey: string | null; close: () => void }) {
  const { t } = useTranslation(['sidebar', 'usage'])
  const now = useNow()
  const { nativeCards: cards, externalSections } = useReconciledPlanCards(now)
  const current = cards.find((card) => card.key === currentKey) ?? null
  const order = usePlanCardOrder(useShownHostAgents())
  const [draggedCards, setDraggedCards] = useState<PlanCard[] | null>(null)
  const shown = draggedCards ?? popoverCards(cards, current, order)
  const wide = fullWidthCards(shown)
  const sortable = shown.length > 1
  const sortHint = useId()
  const [announcement, setAnnouncement] = useState('')
  const windowHost = useWindowHost()
  const activeWorkspace = useActiveHostWorkspace()
  const windowHostList = useWindowHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostName = useHostName()
  const shownKey = windowHostList.map((id) => id ?? '').join('\n')
  useEffect(() => {
    readLimits()
    for (const id of windowHostList) {
      void refreshExternalQuotas(id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownKey])
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(NAVIGABLE)?.focus({ preventScroll: true })
  }, [])

  const open = () => {
    close()
    setUsageView('quota')
    openUsage()
  }
  const moveCard = (from: number, to: number) => {
    if (from === to || !shown[from] || !shown[to]) return
    movePlanCard(
      shown.map((card) => card.key),
      from,
      to,
    )
    setAnnouncement(t('account.cardMoved', { name: shown[from].name, position: to + 1 }))
  }
  const finishDrag = (event: DragEndEvent) => {
    setDraggedCards(null)
    const source = event.operation.source
    if (!event.canceled && isSortable(source)) moveCard(source.initialIndex, source.index)
  }
  // Arrow keys move through the cards and the rows under them, in order; the Used / Left switch
  // keeps its own arrow keys.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
    if (!step || draggedCards || (event.target as HTMLElement).closest('[role="radiogroup"]'))
      return
    const buttons = [...(ref.current?.querySelectorAll<HTMLElement>(NAVIGABLE) ?? [])]
    const at = buttons.indexOf(document.activeElement as HTMLElement)
    if (event.altKey) {
      if (!sortable || at < 0 || at >= shown.length) return
      event.preventDefault()
      moveCard(at, at + step)
      const button = buttons[at]
      requestAnimationFrame(() => button.focus())
      return
    }
    const next = buttons[(at + step + buttons.length) % buttons.length]
    if (!next) return
    event.preventDefault()
    next.focus()
  }

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={t('account.limits')}
      onKeyDown={onKeyDown}
      className="kettu-plan-pop"
    >
      <div className="kettu-plan-pop__head">
        <span>{t('account.limits')}</span>
        <span className="kettu-plan-pop__host">
          {windowHost.kind === 'all'
            ? activeWorkspace
              ? activeWorkspace.name
              : t(hostFilter === ONLINE_HOSTS ? 'hosts.online' : 'hosts.all')
            : hostName(windowHost.hostId)}
        </span>
        <LimitViewSwitch />
      </div>
      {sortable && (
        <span id={sortHint} className="sr-only">
          {t('account.reorderCards')}
        </span>
      )}
      <span role="status" className="sr-only">
        {announcement}
      </span>
      <div className="relative overflow-hidden rounded-[calc(var(--radius)*5/3)] scroll-fade-y-overlay [--scroll-fade-bg:var(--menu-well)]">
        <div className="kettu-plan-pop__well [scroll-timeline:--scroll-fade-y_y]">
          {shown.length > 0 && (
            <DragDropProvider
              sensors={PLAN_CARD_SENSORS}
              onDragStart={() => setDraggedCards(shown)}
              onDragEnd={finishDrag}
            >
              <div className="grid grid-cols-2 gap-1">
                {shown.map((card, index) => (
                  <PlanLimitCard
                    key={card.key}
                    card={card}
                    index={index}
                    fullWidth={wide[index]}
                    sortHint={sortable ? sortHint : undefined}
                    dragging={draggedCards !== null}
                    onOpen={open}
                  />
                ))}
              </div>
            </DragDropProvider>
          )}
          {externalSections.map((section) => {
            const extWide = fullWidthCards(section.cards)
            return (
              <div
                key={section.prefKey}
                className={cn(
                  'flex flex-col gap-1',
                  shown.length > 0 && 'mt-2 border-t border-(--border-subtle) pt-2',
                )}
              >
                <div className="flex items-center justify-between gap-2 px-1">
                  <span className="min-w-0 truncate text-badge font-medium text-tertiary">
                    {section.title}
                  </span>
                  {!section.autoInRing && (
                    <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-badge text-tertiary select-none">
                      <span>{t('usage:quota.external.ringShort')}</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={section.inRing}
                        aria-label={t('usage:quota.external.includeInRingAria', {
                          source: section.title,
                        })}
                        className="kettu-plan-pop__switch"
                        onClick={() => toggleExternalSourceInRing(section.prefKey)}
                      />
                    </label>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-1">
                  {section.cards.map((card, index) => (
                    <PlanLimitCard
                      key={card.key}
                      card={card}
                      index={index}
                      fullWidth={extWide[index]}
                      dragging={false}
                      onOpen={open}
                    />
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      </div>
      <button type="button" onClick={open} className="kettu-plan-pop__row">
        <Icon icon={PieChartIcon} size={16} />
        <span className="min-w-0 flex-1 truncate">{t('account.openUsage')}</span>
        <Icon icon={ArrowRight01Icon} size={14} />
      </button>
    </div>
  )
}
