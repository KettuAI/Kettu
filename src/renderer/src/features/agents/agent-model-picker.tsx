// Shared unified Agent + Model picker used across New session, Session composer,
// Bot composer, Bot Manage, New Bot and Bot channel entries.
//
// Left rail lists roles (when provided) and agents. Clicking a rail slot only previews
// that agent's card on the right; picking a model switches agent and model together.

import { ChooseModelsRows } from '@renderer/components/providers/choose-models'
import { prefersReducedMotion, useSettingsStore } from '@renderer/stores/settings'
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Add01Icon,
  ArrowLeft01Icon,
  Cancel01Icon,
  FlashIcon,
  Folder01Icon,
  Login03Icon,
  Settings02Icon,
  UserStar01Icon,
  WorkflowSquare01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { MAX_PINNED_MODELS, type AgentStatus, type KettuRole } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import {
  classifyProviderSwitch,
  decodeProviderModelChoice,
  encodeProviderModelChoice,
  formatProviderBalance,
  hasUsableBoundProvider,
  hasUsableEffortChoices,
  isKettuManagedModelChoice,
  isProviderKeyQuota,
  offeredProviderModelsForHarness,
  providerEffortOptionId,
  resolveAgentDefaultProviderView,
  resolveBotActiveProvider,
  resolveBotPickedProviderEffort,
  resolvePickerEffortOption,
  resolveProviderRoute,
  routeUpstreamProtocol,
  supportsModelProviders,
  type AgentProvidersConfig,
  type ProviderSwitchMode,
  type SessionProviderTarget,
} from '@shared/agent-providers'
import { recentFillIds, resolveModelPickerFillList } from '@shared/model-picker-fill'
import {
  defaultProviderModelId,
  providerModelsCleared,
  type ModelProvider,
  type ProviderProtocol,
} from '@shared/providers'
import {
  booleanConfigValue,
  type AgentId,
  type ConfigOption,
  type SessionProviderView,
} from '@shared/thread'
import {
  ModelPicker,
  Swap,
  type PickerModel,
  type PickerSelect,
  type PickerToggle,
} from '@renderer/components/affect/model-picker'
import { ShimmerText } from '@renderer/components/affect/shimmer-loader'
import { AgentDotWrap, AgentMark } from '@renderer/components/agents/agent-mark'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { UltraGradientFloor } from './ultra-gradient-floor'
import { useAgentDot } from '@renderer/components/agents/use-agent-dot'
import { Spinner } from '@renderer/components/ui/spinner'
import { SettingsGlyph } from '@renderer/features/account/avatar'
import { harnessProblem } from '@renderer/features/agents/harness-problem'
import { EffortAmbientGlow, EffortControl } from '@renderer/features/agents/effort-control'
import { effortGlowRank } from '@renderer/features/agents/effort-rank'
import { ModelRefreshButton } from '@renderer/features/agents/model-refresh'
import { effortUnavailableNote } from '@renderer/features/agents/effort-note'
import { useMenuGateway } from '@renderer/features/agents/menu-gateway'
import { useModelNotes } from '@renderer/features/agents/use-model-notes'
import { openHarnessPage } from '@renderer/features/agents/problem-fix'
import { UnifiedHead, type RowSource } from '@renderer/features/agents/agent-picker-head'
import {
  chosenOrigin,
  namedModelText,
  lineOrigin,
  originText,
  providerModelEnds,
  withOrigins,
  type RowFacts,
} from '@renderer/features/agents/model-origins'
import { ModelParts } from '@renderer/features/agents/model-words'
import { NoModelFound } from '@renderer/features/agents/provider-menu'
import {
  isNewInMenu,
  modelSuccessor,
  moreModelsOrder,
  offMenuRows,
  providerTrouble,
  putInMenu,
  retryProvider,
  type BoundProvider,
} from '@renderer/features/agents/provider-menu-rows'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { railKeyDown, usePickerFocus } from '@renderer/features/agents/picker-keys'
import { ThemedModelButton } from '@renderer/features/agents/themed-model-button'
import { useModelLine } from '@renderer/features/agents/model-line'
import { dialStops, type SelectOption } from '@renderer/features/session/composer/levels'
import {
  LEADING_NEW_MODELS,
  MAIN_MODELS,
  modelHaystack,
  modelLists,
  nameParts,
  nameWithUpstream,
  resolveProviderModelName,
  shownValues,
} from '@renderer/features/session/composer/model-list'
import { ProviderModelMark } from '@renderer/features/session/composer/model-mark'
import { levelsTranslate, useLevelName } from '@renderer/features/session/composer/level-name'
import { useOptionNames } from '@renderer/features/session/composer/option-names'
import { isSelect } from '@renderer/features/session/composer/options'
import { pickerModels } from '@renderer/features/session/composer/picker-models'
import { modelRating } from '@renderer/features/session/composer/model-ratings'
import { hostOfEndpoints } from '@renderer/features/settings/providers/helpers'
import {
  isContextWindowSelect,
  isFast,
  isSpeedSelect,
  isStandardSpeedChoice,
  isUltracode,
  isUltrafastChoice,
  lockedNow,
  useSwitchLine,
} from '@renderer/features/session/composer/switch-options'
import {
  pickScopeKey,
  useSelectPick,
  useSelectPicks,
  useSwitchPicks,
  type Select,
} from '@renderer/features/session/composer/use-pick'
import {
  agentPickerRow,
  agentTag,
  type AgentTag,
} from '@renderer/features/session/new-session/agent-tag'
import { suggestedAgent } from '@renderer/features/session/new-session/role-choice'
import {
  agentNeed,
  canStart,
  preparedConfig,
  sameHarnessSwitchFallback,
  startConfig,
} from '@renderer/features/session/new-session/start-options'
import { peerSpeedOptionIds } from '@shared/speed-option'
import { useStartModels } from '@renderer/features/session/new-session/use-start-config'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import {
  ROLE_EDITOR_ITEM_NEW,
  ROLE_STARTER_TEMPLATES,
  roleTemplateItem,
} from '@renderer/features/settings/roles/role-templates'
import { Glyph } from '@renderer/features/shell/glyph'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { confirmCliUpdate } from '@renderer/features/updates/command-confirm-model'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import {
  botPickerLevelsOn,
  ensurePickerHostOptions,
  resolvePickedModelChoice,
  resolveSavedModel,
  resolveTriggerModelName,
  type BotAgentChoice,
} from '@renderer/lib/bot-ui-state'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { newestLimits } from '@renderer/lib/plan-readings'
import { formatShortcut, isWeb } from '@renderer/lib/platform'
import { useClock } from '@renderer/lib/use-now'
import { usePlanReadingsWhen } from '@renderer/features/session/composer/use-agent-plan-limits'
import { cn } from '@renderer/lib/utils'
import {
  agentKey,
  checkAgentOptions,
  optionsLoaded,
  optionsOn,
  picksOf,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import {
  clearedBoundProvidersFor,
  recordRecentMenuModel,
  refreshHostProviderBalances,
  refreshHostProviderModels,
  rememberAgentModelSelection,
  usableBoundProvidersFor,
  useHostModelProviders,
  useRecentMenuModels,
} from '@renderer/stores/agent-providers'
import { agentName as lookupAgentName } from '@renderer/stores/agents'
import { useBackLayer } from '@renderer/stores/back-layers'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { refreshLimits } from '@renderer/stores/usage'
import { askForProviderWith } from '@renderer/stores/provider-search-request'
import { takeModelMenuRequest, useModelMenuRequest } from '@renderer/stores/model-menu-request'
import { openAgentSettings, openSettingsRow } from '@renderer/stores/view'

const HOUR_MS = 60 * 60_000

const REASONING_MODEL_RE = /reasoner|thinking|\br1\b|\bo1\b|\bo3\b|\bo4\b/i
const ROLES_SLOT = '__roles__'
const ROLE_MODEL_PREFIX = 'role:'
const ROLE_EXIT_ID = '__role_exit__'
const EMPTY_PROVIDER_CONFIG: AgentProvidersConfig = { bindings: [] }

type RailSlot = AgentId | typeof ROLES_SLOT

export interface ProviderModelSelection {
  /** Chosen third-party model provider, or null when switching back to official login. */
  provider: ModelProvider | null
  protocol: ProviderProtocol | null
  modelId: string
  modelName: string
  modelOptionId?: string | null
  mode: ProviderSwitchMode
}

export interface UnifiedModelPick {
  agentId: AgentId
  /** Selected model option value, or null when selecting an agent that lists no models. */
  modelValue: string | null
  /** Config option id of the model select when known. */
  modelOptionId: string | null
  /** Option changes (effort, model_config selects, switches) made while previewing another agent. */
  pendingOptions: Record<string, string | boolean>
}

export interface AgentModelPickerProps {
  /** Host whose agents and options this picker shows; null for this computer. */
  hostId: string | null
  /** Owning session id when `surface === 'session'`; isolates optimistic picks per session. */
  sessionId?: string | null
  /** Currently active agent (or pending switch target); null when none is chosen yet. */
  agentId: AgentId | null
  /** Agents shown in the rail. */
  agents: readonly AgentStatus[]
  /** Live config options for `agentId` (New session start config or Session config). */
  config?: readonly ConfigOption[] | null
  /** Bot-mode choice (`{ agentId, model, effort }`) when driven outside full `ConfigOption[]`. */
  botChoice?: BotAgentChoice | null
  /** Whether a turn is currently running (locks idle-only switches and selects). */
  running?: boolean
  /** Disables switching to agents other than `lockedAgentId ?? agentId` (e.g. mid-turn). */
  switchLocked?: boolean
  /** Agent that stays unlocked while `switchLocked` is true. */
  lockedAgentId?: AgentId | null
  /** Controlled open state. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
  className?: string
  /** Show warning dot and label on trigger when current model is out of credit. */
  outOfCredit?: boolean
  /** Whether an agent switch is pending (drives the "stay on X" caption for the original agent). */
  pendingSwitch?: boolean
  /** Session's original agent while a pending switch is active (for "stay on X" caption). */
  originalAgentId?: AgentId | null
  /** Session's live config for `originalAgentId` while a pending switch is active. */
  originalConfig?: readonly ConfigOption[] | null
  /** Surface context for foot captions. */
  surface: 'newSession' | 'session' | 'bot' | 'assign'
  /** Bot name when `surface === 'bot'`. */
  owner?: string
  /** Roles offered on this host (hidden in Workflow mode and Bot surfaces when `onChooseRole` is omitted). */
  roles?: readonly KettuRole[]
  activeRoleRef?: string | null
  /** Fallback `{ name, title }` from `session.role` so deleted or uninstalled roles still appear in the trigger. */
  activeRoleFallback?: { name: string; title: string } | null
  onChooseRole?: (role: KettuRole, suggested: AgentId | null) => void
  /** Called to clear/exit the active role (e.g. from the Roles view exit row). */
  onClearRole?: () => void
  /** Active third-party model provider for `agentId`. */
  activeProvider?: SessionProviderView | null
  /** Underlying live session provider used to classify cross-provider switches. */
  sessionProvider?: SessionProviderView | null
  /** Whether the session already has turns (controls cross-provider handoff notices). */
  hasTurns?: boolean
  /** Called when a standard model (or "Use agent" fallback) is chosen. */
  onPickModel?: (pick: UnifiedModelPick) => void
  /** Called when an option (effort / select / boolean switch) changes on the active agent. */
  onChangeOption?: Select
  /** Called when a model in a provider-grouped menu is chosen. */
  onPickProvider?: (
    agentId: AgentId,
    selection: ProviderModelSelection,
    pendingOptions: Record<string, string | boolean>,
  ) => void
  /** Bot-mode choice update callback. */
  onBotChange?: (next: BotAgentChoice) => void
  /** Additional loading state for the currently active agent (e.g. prepared session opening). */
  readingCurrent?: boolean
  /** Hide the trigger button when opened from `@` or an inline assignment chip. */
  hideTrigger?: boolean
  /** External anchor element when `hideTrigger` is true. */
  anchorRef?: RefObject<HTMLElement | null> | (() => HTMLElement | null)
  /** Keep popover open when single-clicking a model row (Option A two-step confirm in assignment mode). */
  closeOnSelect?: boolean
  /** Optional back-to-`@` button rendered at the top of the left agent rail. */
  onBackToMenu?: () => void
  /** Where the focus goes as a parent opens the picker; without it the focus stays where it is. */
  focusOnOpen?: 'rail' | 'list'
  /** Enter on an agent of the rail, in place of going to its models. */
  onRailEnter?: () => void
  /** Notified whenever the viewed agent slot in the rail changes. */
  onViewedAgentChange?: (agentId: AgentId) => void
  /** Additional setting rows rendered directly beneath Thinking Level (e.g. Permission mode row). */
  extraSettings?: ReactNode | ((side: 'left' | 'right') => ReactNode)
  /** Custom footer action (e.g. Insert / Update button). */
  footerAction?: ReactNode
  /** Side-docked panel beside the picker (mutually exclusive with More models). */
  sidePanel?: ReactNode | ((side: 'left' | 'right') => ReactNode)
  /** Notified when More models opens or closes. */
  onFlyOpenChange?: (open: boolean) => void
  /** Increment to imperatively close More models. */
  closeFlyToken?: number
  /** Intercepts Escape; returning true keeps the picker open. */
  onEscape?: () => boolean
  /** Double-click or Enter confirm callback when `closeOnSelect` is false. */
  onConfirmPick?: (next: BotAgentChoice) => void
  /** Optional footer idle caption override. */
  idleCaptionOverride?: string
}

const isModelOption = (o: ConfigOption): o is SelectOption => o.category === 'model' && isSelect(o)
const isEffortOption = (o: ConfigOption): o is SelectOption =>
  o.category === 'thought_level' && isSelect(o)
const isModelConfigSelect = (o: ConfigOption): o is SelectOption =>
  o.category === 'model_config' && isSelect(o)

function modelHasReasoning(modelId: string | null | undefined, provider?: ModelProvider): boolean {
  if (!modelId) return false
  const listed = provider?.models.find((m) => m.id === modelId)
  if (listed?.reasoning !== undefined) return listed.reasoning === true
  return REASONING_MODEL_RE.test(modelId)
}

function resolveProviderProtocol(
  harnessId: ReturnType<typeof harnessOf>,
  activeProvider: SessionProviderView | null,
  activeProviderRecord: ModelProvider | undefined,
): ProviderProtocol {
  if (activeProvider?.protocol) return activeProvider.protocol
  if (activeProviderRecord) {
    const protocol = routeUpstreamProtocol(resolveProviderRoute(harnessId, activeProviderRecord))
    if (protocol) return protocol
  }
  return 'anthropic'
}

/** Loading placeholder shown while initial agents/options are still being discovered. */
export function ModelMenuLoading() {
  const { t } = useTranslation('composer')
  return (
    <span
      role="status"
      className="inline-flex h-7 animate-in items-center gap-1.5 px-1.5 text-[calc(13px*var(--ui-scale))] font-medium text-muted-foreground fade-in fill-mode-backwards delay-200 animation-duration-(--duration-base)"
    >
      <Spinner aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate shimmer">{t('controls.readingModels')}</span>
    </span>
  )
}

function overlayConfig(
  base: readonly ConfigOption[],
  overrides: Readonly<Record<string, string | boolean>> | undefined,
): ConfigOption[] {
  if (!overrides || Object.keys(overrides).length === 0) return [...base]
  return base.map((opt) => (opt.id in overrides ? { ...opt, value: overrides[opt.id]! } : opt))
}

const NO_PROVIDERS: readonly ModelProvider[] = []
const EMPTY_AGENT_IDS: readonly AgentId[] = []
const EMPTY_TAGS: ReadonlyMap<AgentId, AgentTag | null> = new Map()
// Matches ModelPicker's 240 ms close transition so rail dots and badges stay steady while fading out.
const POPUP_CLOSE_SETTLE_MS = 260

export const AgentModelPicker = memo(function AgentModelPicker({
  hostId,
  sessionId = null,
  agentId,
  agents,
  config,
  botChoice,
  running = false,
  switchLocked = false,
  lockedAgentId,
  open: controlledOpen,
  onOpenChange,
  side = 'top',
  align = 'end',
  className,
  outOfCredit = false,
  pendingSwitch = false,
  originalAgentId = null,
  originalConfig,
  surface,
  owner,
  roles,
  activeRoleRef = null,
  activeRoleFallback = null,
  onChooseRole,
  onClearRole,
  activeProvider = null,
  sessionProvider,
  hasTurns = false,
  onPickModel,
  onChangeOption,
  onPickProvider,
  onBotChange,
  readingCurrent = false,
  hideTrigger = false,
  anchorRef,
  closeOnSelect = true,
  onBackToMenu,
  focusOnOpen,
  onRailEnter,
  onViewedAgentChange,
  extraSettings,
  footerAction,
  sidePanel,
  onFlyOpenChange,
  closeFlyToken,
  onEscape,
  onConfirmPick,
  idleCaptionOverride,
}: AgentModelPickerProps) {
  const { t, i18n } = useTranslation('composer')
  const { t: tSession } = useTranslation('session')
  const { t: tAgents } = useTranslation('agents')
  const { t: tSettings } = useTranslation('settings')
  const names = useOptionNames()
  const levelName = useLevelName()
  const effortStyle = useSettingsStore((s) => s.settings.appearance.effortStyle)
  const effortGlow = useSettingsStore((s) => s.settings.appearance.effortGlow)
  const effortTranslated = useSettingsStore((s) => s.settings.appearance.effortTranslated)

  const isBotMode = botChoice !== undefined && botChoice !== null
  const activeAgentId: AgentId | null = isBotMode ? botChoice.agentId : agentId
  const effectiveLockedId = lockedAgentId !== undefined ? lockedAgentId : activeAgentId
  const hasRoles = Boolean(onChooseRole)

  const [innerOpen, setInnerOpen] = useState(false)
  const isOpen = controlledOpen ?? innerOpen
  const [settlingClose, setSettlingClose] = useState(false)
  const [wasOpenForSettling, setWasOpenForSettling] = useState(isOpen)
  if (wasOpenForSettling !== isOpen) {
    setWasOpenForSettling(isOpen)
    if (isOpen) {
      if (settlingClose) setSettlingClose(false)
    } else if (!prefersReducedMotion()) {
      setSettlingClose(true)
    }
  }
  useEffect(() => {
    if (!settlingClose) return
    const timer = window.setTimeout(() => setSettlingClose(false), POPUP_CLOSE_SETTLE_MS)
    return () => window.clearTimeout(timer)
  }, [settlingClose])
  const popupActive = isOpen || settlingClose
  const defaultViewedSlot = useCallback((): RailSlot => {
    if (activeAgentId && agents.some((a) => a.id === activeAgentId)) return activeAgentId
    const firstStartable = agents.find(canStart)
    if (firstStartable) return firstStartable.id
    if (agents[0]) return agents[0].id
    return activeAgentId ?? ROLES_SLOT
  }, [activeAgentId, agents])

  const [viewed, setViewed] = useState<RailSlot>(defaultViewedSlot)
  const [cardEnter, setCardEnter] = useState<'up' | 'down' | null>(null)
  // Uncommitted option edits while previewing another agent before picking a model on it.
  const [viewOverrides, setViewOverrides] = useState<
    Partial<Record<AgentId, Record<string, string | boolean>>>
  >({})
  const [viewBotEffort, setViewBotEffort] = useState<Partial<Record<AgentId, string | null>>>({})
  const [settledSyncKey, setSettledSyncKey] = useState<string | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const openedAt = useClock((time) => Math.floor(time / HOUR_MS)) * HOUR_MS
  const railRef = useRef<HTMLDivElement>(null)
  const changeOpen = useCallback(
    (next: boolean) => {
      if (next) {
        setViewed(defaultViewedSlot())
        setCardEnter(null)
        setViewOverrides({})
        setViewBotEffort({})
      }
      setInnerOpen(next)
      onOpenChange?.(next)
    },
    [defaultViewedSlot, onOpenChange],
  )

  // Reset viewed slot if parent opens the picker via controlled `open`.
  const wasOpenRef = useRef(isOpen)
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      setViewed(defaultViewedSlot())
      setCardEnter(null)
      setViewOverrides({})
      setViewBotEffort({})
    }
    wasOpenRef.current = isOpen
  }, [isOpen, defaultViewedSlot])

  // Adding a provider in Settings offers its models here.
  const menuAsked = useModelMenuRequest((s) => s.asked)
  const answerMenuRequest = useEffectEvent(() => {
    if (takeModelMenuRequest()) changeOpen(true)
  })
  useEffect(() => {
    if (!menuAsked || surface !== 'newSession') return
    const timer = window.setTimeout(() => answerMenuRequest())
    return () => window.clearTimeout(timer)
  }, [menuAsked, surface])

  useOverlayPresence(isOpen, { dismissible: true })
  useBackLayer(isOpen, () => changeOpen(false))

  const slotOrder = useMemo<RailSlot[]>(
    () => [...(hasRoles ? [ROLES_SLOT as RailSlot] : []), ...agents.map((a): RailSlot => a.id)],
    [hasRoles, agents],
  )

  const { focusListToken, focusRail, focusList } = usePickerFocus({
    rail: railRef,
    viewed,
    slots: slotOrder,
    open: isOpen,
    focusOnOpen,
  })

  const handleViewSlot = useCallback(
    (next: RailSlot) => {
      if (next === viewed) return
      const prevIdx = slotOrder.indexOf(viewed)
      const nextIdx = slotOrder.indexOf(next)
      setCardEnter(prevIdx >= 0 && nextIdx >= 0 ? (nextIdx > prevIdx ? 'down' : 'up') : null)
      setViewed(next)
      if (next !== ROLES_SLOT) onViewedAgentChange?.(next)
    },
    [viewed, slotOrder, onViewedAgentChange],
  )

  const isRolesView = hasRoles && viewed === ROLES_SLOT
  const shownStatus = isRolesView
    ? undefined
    : (agents.find((a) => a.id === viewed) ??
      (activeAgentId ? agents.find((a) => a.id === activeAgentId) : undefined) ??
      agents[0])
  const shownId: AgentId | null = isRolesView ? null : (shownStatus?.id ?? activeAgentId)
  const viewingCurrent = !isRolesView && shownId !== null && shownId === activeAgentId
  const recentMenuModels = useRecentMenuModels(hostId, shownId)

  // Cached agent options & first-read hydration for viewed and active agents.
  const ownOptions = useAgentOptionsStore((s) =>
    activeAgentId ? optionsOn(s, hostId)[activeAgentId] : undefined,
  )
  const shownOptions = useAgentOptionsStore((s) =>
    shownId ? optionsOn(s, hostId)[shownId] : undefined,
  )
  const ownStoredPicks = useAgentOptionsStore((s) =>
    activeAgentId && surface === 'newSession' ? picksOf(s, hostId, activeAgentId) : undefined,
  )
  const shownStoredPicks = useAgentOptionsStore((s) =>
    shownId && surface === 'newSession' ? picksOf(s, hostId, shownId) : undefined,
  )
  const cacheRead = useAgentOptionsStore((s) => optionsLoaded(s, hostId))
  const firstRead = useAgentOptionsStore((s) =>
    shownId ? s.firstReads[agentKey(hostId, shownId)] : undefined,
  )
  const { providers: hostProviders, configs: hostProviderConfigs } = useHostModelProviders(hostId)
  const shownProviderConfig: AgentProvidersConfig =
    (shownId ? hostProviderConfigs[shownId] : undefined) ?? EMPTY_PROVIDER_CONFIG
  const shownHarnessId = shownId ? harnessOf(shownId) : null
  const providerCapable = Boolean(
    !isRolesView && shownHarnessId && supportsModelProviders(shownHarnessId),
  )
  const shownOfficialDisabled = Boolean(
    providerCapable && shownProviderConfig.officialDisabled === true,
  )

  const shownNeed = shownStatus ? agentNeed(shownStatus) : null
  const signInRequired = shownNeed === 'sign-in'
  const syncKey =
    shownId &&
    !shownOfficialDisabled &&
    ((hostId !== null && !cacheRead) ||
      (isOpen &&
        !signInRequired &&
        shownNeed !== 'update' &&
        shownNeed !== 'blocked' &&
        shownNeed !== 'failed' &&
        (!shownOptions || shownOptions.provisional)))
      ? `${hostId ?? ''}\0${shownId}\0${isOpen ? '1' : '0'}\0${shownOptions?.provisional ? 'p' : 'm'}\0${retryNonce}`
      : null
  const syncingOptions = syncKey !== null && settledSyncKey !== syncKey

  useEffect(() => {
    if (!syncKey || !shownId) return
    let cancelled = false
    void ensurePickerHostOptions(hostId, shownId, { open: isOpen, signInRequired }).finally(() => {
      if (!cancelled) setSettledSyncKey(syncKey)
    })
    return () => {
      cancelled = true
    }
  }, [syncKey, isOpen, hostId, shownId, signInRequired])

  useEffect(() => {
    if (isOpen) checkAgentOptions(hostId)
  }, [isOpen, hostId])

  // Refresh plan limits for all ready reporting agents when the picker opens.
  useEffect(() => {
    if (!isOpen) return
    for (const status of agents) {
      if (status.state !== 'ready' || !status.capabilities.reports) continue
      if (
        supportsModelProviders(status.harnessId) &&
        hostProviderConfigs[status.id]?.officialDisabled === true
      ) {
        continue
      }
      refreshLimits(status.id, hostId).catch((error: unknown) =>
        console.warn(`Could not read the plan limits: ${errorMessage(error)}`),
      )
    }
    // Only on opening; statuses update live while open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, hostId])

  // Tags & limits for rail alert dots, tooltips, and head badges (only needed while popup is visible).
  const now = useClock((t) => (popupActive ? t : 0))
  const limitView = useLimitView()
  const readings = usePlanReadingsWhen(popupActive)
  const agentIds = useMemo(
    () => (popupActive ? agents.map((a) => a.id) : EMPTY_AGENT_IDS),
    [popupActive, agents],
  )
  const startModels = useStartModels(hostId, agentIds)
  const tags = useMemo<ReadonlyMap<AgentId, AgentTag | null>>(() => {
    if (!popupActive) return EMPTY_TAGS
    return new Map(
      agents.map((status) => {
        const cfg = hostProviderConfigs[status.id]
        const officialDisabled =
          supportsModelProviders(status.harnessId) && cfg?.officialDisabled === true
        const hasBoundProvider = hasUsableBoundProvider(status.harnessId, cfg, hostProviders)
        return [
          status.id,
          agentTag(status, {
            now,
            view: limitView,
            limits: newestLimits(readings, status),
            model: startModels.get(status.id),
            officialDisabled,
            hasBoundProvider,
          }),
        ]
      }),
    )
  }, [
    popupActive,
    agents,
    now,
    limitView,
    readings,
    startModels,
    hostProviderConfigs,
    hostProviders,
  ])
  const shownTag = shownId ? (tags.get(shownId) ?? null) : null

  const nameOf = useCallback(
    (id: AgentId) => agents.find((a) => a.id === id)?.name ?? lookupAgentName(id, hostId),
    [agents, hostId],
  )

  // ---------- Current agent state (for the trigger — never changes while previewing other agents) ----------

  const activeStatus = activeAgentId ? agents.find((a) => a.id === activeAgentId) : undefined
  const activeDot = useAgentDot(activeAgentId ?? 'claude-code', hostId)
  const activeHarnessId = activeAgentId ? harnessOf(activeAgentId) : null
  const activeProviderConfig = activeAgentId ? hostProviderConfigs[activeAgentId] : undefined
  const activeOfficialDisabled = Boolean(
    activeHarnessId &&
    supportsModelProviders(activeHarnessId) &&
    activeProviderConfig?.officialDisabled === true,
  )
  const activeMissingNativeSignIn = Boolean(
    activeStatus && (activeStatus.signIn === 'required' || activeStatus.account?.kind === 'none'),
  )
  const botChoiceModel = botChoice?.model ?? null
  const ownModelChoices = ownOptions?.config?.find(isModelOption)?.choices
  const effectiveActiveProvider = useMemo<SessionProviderView | null>(() => {
    if (!isBotMode) return activeProvider
    return resolveBotActiveProvider({
      harnessId: activeHarnessId,
      botModel: botChoiceModel,
      providerConfig: activeProviderConfig,
      providers: hostProviders,
      officialModelValues: ownModelChoices?.map((choice) => choice.value),
      missingNativeSignIn: activeMissingNativeSignIn,
    })
  }, [
    isBotMode,
    activeProvider,
    activeHarnessId,
    botChoiceModel,
    activeProviderConfig,
    hostProviders,
    ownModelChoices,
    activeMissingNativeSignIn,
  ])
  const activeProviderRecord = effectiveActiveProvider
    ? hostProviders.find((p) => p.id === effectiveActiveProvider.providerId)
    : undefined

  const currentConfig: readonly ConfigOption[] = useMemo(() => {
    if (isBotMode) return ownOptions?.config ?? []
    if (config && config.length > 0) return config
    return ownOptions?.config ?? []
  }, [isBotMode, config, ownOptions?.config])

  // Bot-mode trigger calculations.
  const botOwnModel =
    isBotMode && !effectiveActiveProvider
      ? resolveSavedModel(ownOptions, botChoice.model)
      : undefined
  const botChoiceEffort = botChoice?.effort ?? undefined
  const activeProviderEffortId = activeHarnessId ? providerEffortOptionId(activeHarnessId) : null
  const ownPickedEffort =
    activeProviderEffortId && typeof ownStoredPicks?.[activeProviderEffortId] === 'string'
      ? (ownStoredPicks[activeProviderEffortId] as string)
      : undefined
  const currentModelOpt = currentConfig.find(isModelOption)
  const rawCurrentEffortOpt = isBotMode
    ? botPickerLevelsOn(ownOptions, botOwnModel)
    : currentConfig.find(isEffortOption)
  const currentEffortOpt = useMemo(
    () =>
      resolvePickerEffortOption({
        isBotMode,
        harnessId: activeHarnessId,
        providerView: effectiveActiveProvider,
        providerRecord: activeProviderRecord,
        knownLevels: ownOptions?.levels,
        fallbackOption: rawCurrentEffortOpt,
        pickedValue: isBotMode ? botChoiceEffort : ownPickedEffort,
        rememberedEfforts: ownOptions?.rememberedEfforts,
        sessionConfig: surface === 'session' && !pendingSwitch ? (config ?? undefined) : undefined,
        officialDisabled:
          activeOfficialDisabled && !effectiveActiveProvider && (isBotMode || !hasTurns),
      }),
    [
      isBotMode,
      activeHarnessId,
      effectiveActiveProvider,
      activeProviderRecord,
      ownOptions?.levels,
      ownOptions?.rememberedEfforts,
      rawCurrentEffortOpt,
      botChoiceEffort,
      ownPickedEffort,
      activeOfficialDisabled,
      hasTurns,
      surface,
      pendingSwitch,
      config,
    ],
  )
  const currentSelectOpts = currentConfig.filter(isModelConfigSelect)
  const currentSwitchOpts = currentConfig.filter((o) => o.type === 'boolean')

  const currentPickScope = pickScopeKey([
    surface,
    hostId,
    sessionId,
    activeAgentId,
    pendingSwitch,
    effectiveActiveProvider?.providerId ?? null,
    effectiveActiveProvider?.model ?? null,
    currentModelOpt?.value != null ? String(currentModelOpt.value) : null,
    owner ?? null,
  ])
  const noopSelect: Select = useCallback(() => Promise.resolve(true), [])
  const currentOptionHandler = onChangeOption ?? noopSelect
  const [curModelVal, pickCurModel] = useSelectPick(currentModelOpt, currentOptionHandler, {
    showPending: true,
    scopeKey: currentPickScope,
  })
  const [curEffortVal, pickCurEffort] = useSelectPick(currentEffortOpt, currentOptionHandler, {
    scopeKey: currentPickScope,
  })
  const curSelectPicks = useSelectPicks(currentOptionHandler, currentPickScope)
  const curSwitchPicks = useSwitchPicks(currentOptionHandler, currentPickScope)

  const botOwnLists = useMemo(
    () =>
      isBotMode
        ? modelLists(ownOptions?.config?.find(isModelOption)?.choices ?? [], botOwnModel)
        : null,
    [isBotMode, ownOptions, botOwnModel],
  )
  const botOwnDial =
    isBotMode && currentEffortOpt
      ? dialStops(
          currentEffortOpt,
          botChoiceEffort ?? (currentEffortOpt.value as string | undefined),
        )
      : null

  // Standard (New session / Session) trigger calculations.
  const currentLists = useMemo(
    () =>
      isBotMode
        ? null
        : modelLists(currentModelOpt?.choices ?? [], curModelVal, {
            pinned: ownOptions?.pinned,
          }),
    [isBotMode, currentModelOpt?.choices, curModelVal, ownOptions?.pinned],
  )
  const currentDial =
    !isBotMode && currentEffortOpt ? dialStops(currentEffortOpt, curEffortVal) : null

  // What the session runs on: its provider or gateway and the upstream there, or the account where
  // the agent has providers too.
  const activeLists = isBotMode ? botOwnLists : currentLists
  const activeOrigin = useMemo(
    () =>
      chosenOrigin({
        view: effectiveActiveProvider,
        providers: hostProviders.filter(
          ({ id }) =>
            id === effectiveActiveProvider?.providerId ||
            activeProviderConfig?.bindings.some((one) => one.providerId === id),
        ),
        account: activeStatus?.account,
        lists: activeLists,
      }),
    [effectiveActiveProvider, hostProviders, activeProviderConfig, activeStatus, activeLists],
  )
  const activeSource =
    activeOrigin ??
    (effectiveActiveProvider
      ? { source: effectiveActiveProvider.providerId, upstream: '' }
      : surface === 'session' && activeProviderConfig?.bindings.length && !activeOfficialDisabled
        ? { source: activeStatus?.account?.label || t('providers.officialGroup'), upstream: '' }
        : null)
  const triggerModelName = (() => {
    if (!activeAgentId) return tSession('newSession.chooseAgentShort')
    if (effectiveActiveProvider) {
      const entry = activeProviderRecord?.models.find((m) => m.id === effectiveActiveProvider.model)
      return resolveProviderModelName(
        effectiveActiveProvider.model,
        entry?.name,
        isBotMode ? botOwnLists?.all : currentLists?.all,
      )
    }
    if (isBotMode && botOwnLists) {
      if (hostProviderConfigs[activeAgentId]?.officialDisabled && !botChoice.model) {
        return activeStatus?.name ?? nameOf(activeAgentId)
      }
      return resolveTriggerModelName(
        botOwnLists.chosen,
        botOwnLists.all,
        botChoice.model,
        activeStatus?.name,
        activeAgentId,
        hostProviders,
      )
    }
    const chosen = currentLists?.chosen
    return (chosen && nameParts(chosen).name) ?? activeStatus?.name ?? nameOf(activeAgentId)
  })()

  const triggerDial = isBotMode ? botOwnDial : currentDial
  const triggerEffortLabel = (() => {
    if (!triggerDial) return null
    const stop = triggerDial.stops.find((s) => s.value === triggerDial.shown)
    return stop && !stop.isDefault ? levelName(stop.value, stop.name) : null
  })()

  const triggerFlags = useMemo(
    () =>
      isBotMode
        ? []
        : currentSwitchOpts
            .filter((o) => isFast(o))
            .map((o) => ({
              id: o.id,
              label: names.option(o),
              on: curSwitchPicks.valueOf(o),
              icon: <Glyph icon={FlashIcon} />,
            })),
    [isBotMode, currentSwitchOpts, curSwitchPicks, names],
  )

  const triggerBadges = useMemo(
    () =>
      isBotMode
        ? []
        : currentSelectOpts.map((o) => {
            const speed = isSpeedSelect(o)
            const contextWindow = isContextWindowSelect(o)
            const val = curSelectPicks.valueOf(o)
            const idx = o.choices.findIndex((c) => c.value === val)
            const choice = idx >= 0 ? o.choices[idx] : undefined
            const activeSpeed = Boolean(choice && speed && !isStandardSpeedChoice(choice.value))
            const intense = Boolean(
              activeSpeed &&
              choice &&
              (isUltrafastChoice(choice.value) || isUltrafastChoice(choice.name)),
            )
            const expandedContext = Boolean(choice && contextWindow && idx > 0)
            return {
              id: o.id,
              active: activeSpeed || expandedContext,
              label: choice ? names.choice(choice.name) : '',
              tone: intense ? ('intense' as const) : ('accent' as const),
              icon: activeSpeed ? <Glyph icon={FlashIcon} size={11} /> : undefined,
            }
          }),
    [isBotMode, currentSelectOpts, curSelectPicks, names],
  )

  const triggerIndicators = useMemo(
    () =>
      isBotMode
        ? []
        : currentSwitchOpts
            .filter((o) => !isFast(o) && !!o.indicator)
            .map((o) => {
              const on = curSwitchPicks.valueOf(o)
              const ultra = isUltracode(o)
              return {
                id: o.id,
                on,
                label: o.name,
                node:
                  on && ultra ? (
                    <ShimmerText className="kettu-ultra-text" duration={2.4}>
                      {o.name}
                    </ShimmerText>
                  ) : (
                    o.name
                  ),
              }
            }),
    [isBotMode, currentSwitchOpts, curSwitchPicks],
  )

  const shownRole = useMemo<{ name: string; title: string } | null>(() => {
    const found = activeRoleRef ? (roles?.find((r) => r.ref === activeRoleRef) ?? null) : null
    if (found) return { name: found.ref, title: found.title }
    if (activeRoleRef && activeRoleFallback?.name === activeRoleRef) return activeRoleFallback
    if (activeRoleRef === null) return null
    return activeRoleFallback ?? null
  }, [activeRoleRef, roles, activeRoleFallback])

  // Blur-in animation for the trigger glyph only when the active agent/provider changes after mount.
  const glyphIdentity = `${activeAgentId ?? ''}:${effectiveActiveProvider?.providerId ?? ''}`
  const prevGlyphIdentityRef = useRef(glyphIdentity)
  const [glyphAnimGen, setGlyphAnimGen] = useState(0)
  useEffect(() => {
    if (prevGlyphIdentityRef.current !== glyphIdentity) {
      prevGlyphIdentityRef.current = glyphIdentity
      setGlyphAnimGen((g) => g + 1)
    }
  }, [glyphIdentity])

  const triggerMorphKey = [
    activeAgentId ?? '',
    effectiveActiveProvider?.providerId ?? '',
    shownRole?.name ?? '',
    shownRole?.title ?? '',
    originText(activeSource),
    triggerModelName,
    triggerEffortLabel ?? '',
    triggerFlags.map((f) => (f.on ? f.id : '')).join(','),
    triggerBadges.map((b) => (b.active ? `${b.id}:${b.label}` : '')).join(','),
    triggerIndicators.map((i) => (i.on ? i.id : '')).join(','),
  ].join('|')

  // ---------- Viewed card state (models, providers, effort, selects, toggles, non-ready cards) ----------

  const shownProviders = hostProviders

  const shownConfig: readonly ConfigOption[] = useMemo(() => {
    if (isRolesView || !shownId) return []
    if (isBotMode) return shownOptions?.config ?? []
    if (viewingCurrent) return currentConfig
    if (shownId === originalAgentId && originalConfig && originalConfig.length > 0) {
      const overrides = viewOverrides[shownId]
      return overrides && Object.keys(overrides).length > 0
        ? preparedConfig(
            originalConfig,
            shownOptions?.levels ?? {},
            overrides,
            shownOptions?.noLevels,
            shownOptions?.speeds,
            shownOptions?.noSpeeds,
            shownOptions?.rememberedEfforts,
          )
        : overlayConfig(originalConfig, overrides)
    }
    if (!shownOptions) return []
    const mergedPicks = { ...(shownStoredPicks ?? {}), ...(viewOverrides[shownId] ?? {}) }
    const fallback = sameHarnessSwitchFallback(originalAgentId, shownId, originalConfig)
    return startConfig(shownOptions, mergedPicks, { startMode: true, fallback })
  }, [
    isRolesView,
    shownId,
    isBotMode,
    shownOptions,
    viewingCurrent,
    currentConfig,
    originalAgentId,
    originalConfig,
    viewOverrides,
    shownStoredPicks,
  ])

  const hasLiveCurrentConfig = Boolean(viewingCurrent && !isBotMode && config && config.length > 0)
  const reading = Boolean(
    !isRolesView &&
    shownId &&
    !shownOfficialDisabled &&
    !signInRequired &&
    shownNeed !== 'update' &&
    shownNeed !== 'blocked' &&
    shownNeed !== 'failed' &&
    (shownNeed === 'installing' ||
      (viewingCurrent && readingCurrent && !hasLiveCurrentConfig) ||
      (!hasLiveCurrentConfig &&
        !shownOptions &&
        (syncingOptions || !cacheRead || !firstRead || firstRead.reading))),
  )

  // On a model provider the session's own list names the provider's model in place of the agent's,
  // so the agent's rows come from what it offers without one.
  const shownModelOpt =
    (viewingCurrent && effectiveActiveProvider
      ? ownOptions?.config.find(isModelOption)
      : undefined) ?? shownConfig.find(isModelOption)
  const rawShownEffortOpt = isBotMode
    ? botPickerLevelsOn(
        shownOptions,
        viewingCurrent ? botOwnModel : resolveSavedModel(shownOptions, null),
      )
    : shownConfig.find(isEffortOption)
  const shownSelectOpts = isBotMode ? [] : shownConfig.filter(isModelConfigSelect)
  const shownSwitchOpts = isBotMode ? [] : shownConfig.filter((o) => o.type === 'boolean')

  const shownModelValue = isBotMode
    ? viewingCurrent
      ? botOwnModel
      : undefined
    : viewingCurrent
      ? curModelVal
      : shownModelOpt
        ? String(shownModelOpt.value)
        : undefined

  const shownLists = useMemo(
    () =>
      modelLists(shownModelOpt?.choices ?? [], shownModelValue, {
        pinned: shownOptions?.pinned,
        ...(isBotMode ? { recent: shownOptions?.recent } : {}),
      }),
    [
      shownModelOpt?.choices,
      shownModelValue,
      shownOptions?.pinned,
      shownOptions?.recent,
      isBotMode,
    ],
  )

  const [shownPins, shownRecent] = useMemo(() => {
    const rowsOf = (values: readonly string[] | undefined) =>
      shownValues(shownModelOpt?.choices ?? [], values ?? [])
    return [rowsOf(shownOptions?.pinned), rowsOf(recentMenuModels)]
  }, [shownModelOpt?.choices, shownOptions?.pinned, recentMenuModels])

  const shownGateway = useMenuGateway(
    hostId,
    isRolesView || shownOfficialDisabled ? undefined : shownStatus,
    isOpen,
  )
  const basePicker = useMemo<ReturnType<typeof pickerModels>>(
    () =>
      shownId
        ? pickerModels(shownLists, shownId, t, shownStatus?.account, shownGateway)
        : { models: [], more: [], byValue: new Map(), facts: new Map() },
    [shownLists, shownId, t, shownStatus?.account, shownGateway],
  )

  const providerById = useMemo(
    () => new Map(shownProviders.map((provider) => [provider.id, provider])),
    [shownProviders],
  )

  const boundProviders = useMemo(() => {
    if (!providerCapable || !shownHarnessId) return []
    const items: BoundProvider[] = []
    for (const binding of shownProviderConfig.bindings) {
      const provider = providerById.get(binding.providerId)
      if (!provider || providerModelsCleared(provider)) continue
      const route = resolveProviderRoute(shownHarnessId, provider, binding)
      const protocol = routeUpstreamProtocol(route)
      if (!protocol) continue
      items.push({
        provider,
        protocol,
        mainModel: binding.mainModel ?? '',
        converts: route.kind === 'convert',
      })
    }
    return items
  }, [providerCapable, shownHarnessId, shownProviderConfig.bindings, providerById])
  const boundItems = useMemo(() => boundProviders.map(({ provider }) => provider), [boundProviders])
  const clearedProviders = useMemo(
    () =>
      providerCapable && shownHarnessId
        ? clearedBoundProvidersFor(shownHarnessId, shownProviderConfig, shownProviders)
        : [],
    [providerCapable, shownHarnessId, shownProviderConfig, shownProviders],
  )

  const shownActiveProvider: SessionProviderView | null = viewingCurrent
    ? effectiveActiveProvider
    : null
  const shownActiveProviderId = shownActiveProvider?.providerId ?? null

  const refreshProviderIdsKey = useMemo(() => {
    const ids = new Set<string>(boundProviders.map((b) => b.provider.id))
    if (shownActiveProviderId) ids.add(shownActiveProviderId)
    return [...ids].join(',')
  }, [boundProviders, shownActiveProviderId])

  useEffect(() => {
    if (!isOpen || !refreshProviderIdsKey) return
    const providerIds = refreshProviderIdsKey.split(',')
    void refreshHostProviderModels(hostId, providerIds)
    refreshHostProviderBalances(hostId, providerIds)
  }, [isOpen, hostId, refreshProviderIdsKey])
  const shownBaseProvider: SessionProviderView | null = isBotMode
    ? shownActiveProvider
    : viewingCurrent
      ? sessionProvider !== undefined
        ? sessionProvider
        : activeProvider
      : shownId === originalAgentId
        ? (sessionProvider ?? null)
        : null

  const useGroupedMenu =
    providerCapable &&
    (shownOfficialDisabled ||
      boundProviders.length > 0 ||
      shownActiveProvider !== null ||
      shownBaseProvider !== null)

  const shownActiveProviderRecord = shownActiveProvider
    ? providerById.get(shownActiveProvider.providerId)
    : undefined
  const shownProviderEffortId = shownHarnessId ? providerEffortOptionId(shownHarnessId) : null
  const shownPickedEffort = (() => {
    if (!shownId) return undefined
    if (isBotMode) {
      return viewingCurrent
        ? (botChoice.effort ?? undefined)
        : (viewBotEffort[shownId] ?? undefined)
    }
    if (!shownProviderEffortId) return undefined
    const over = viewOverrides[shownId]?.[shownProviderEffortId]
    if (typeof over === 'string') return over
    const stored = shownStoredPicks?.[shownProviderEffortId]
    if (typeof stored === 'string') return stored
    return undefined
  })()
  const shownMissingNativeSignIn = Boolean(
    shownStatus && (shownStatus.signIn === 'required' || shownStatus.account?.kind === 'none'),
  )
  const shownPreviewProvider = useMemo<{
    view: SessionProviderView
    record: ModelProvider | undefined
  } | null>(() => {
    if (shownActiveProvider) {
      return { view: shownActiveProvider, record: shownActiveProviderRecord }
    }
    if (!shownHarnessId || boundProviders.length === 0) return null
    const defaultPreview = !viewingCurrent
      ? resolveAgentDefaultProviderView({
          harnessId: shownHarnessId,
          providerConfig: shownProviderConfig,
          providers: shownProviders,
          missingNativeSignIn: shownMissingNativeSignIn,
        })
      : null
    if (defaultPreview) {
      return {
        view: defaultPreview,
        record: providerById.get(defaultPreview.providerId),
      }
    }
    if (
      (!viewingCurrent || shownOfficialDisabled) &&
      (!hasUsableEffortChoices(rawShownEffortOpt) || shownOfficialDisabled)
    ) {
      const first = boundProviders[0]!
      const modelId = first.mainModel || defaultProviderModelId(first.provider)
      if (modelId) {
        return {
          view: { providerId: first.provider.id, protocol: first.protocol, model: modelId },
          record: first.provider,
        }
      }
    }
    return null
  }, [
    shownActiveProvider,
    shownActiveProviderRecord,
    shownHarnessId,
    boundProviders,
    viewingCurrent,
    shownProviderConfig,
    shownProviders,
    shownMissingNativeSignIn,
    providerById,
    shownOfficialDisabled,
    rawShownEffortOpt,
  ])
  const shownEffortOpt = useMemo(() => {
    if (viewingCurrent) return currentEffortOpt
    return resolvePickerEffortOption({
      isBotMode,
      harnessId: shownHarnessId,
      providerView: shownPreviewProvider?.view ?? null,
      providerRecord: shownPreviewProvider?.record,
      knownLevels: shownOptions?.levels,
      fallbackOption: rawShownEffortOpt,
      pickedValue: shownPickedEffort,
      rememberedEfforts: shownOptions?.rememberedEfforts,
      officialDisabled: shownOfficialDisabled,
    })
  }, [
    viewingCurrent,
    currentEffortOpt,
    isBotMode,
    shownHarnessId,
    shownPreviewProvider,
    shownOptions?.levels,
    shownOptions?.rememberedEfforts,
    rawShownEffortOpt,
    shownPickedEffort,
    shownOfficialDisabled,
  ])
  const shownBaseProviderRecord = shownBaseProvider
    ? providerById.get(shownBaseProvider.providerId)
    : undefined

  const currentProviderTarget = useMemo<SessionProviderTarget>(
    () =>
      shownBaseProvider && shownHarnessId
        ? {
            kind: 'provider',
            providerId: shownBaseProvider.providerId,
            protocol: resolveProviderProtocol(
              shownHarnessId,
              shownBaseProvider,
              shownBaseProviderRecord,
            ),
            model: shownBaseProvider.model,
          }
        : { kind: 'official' },
    [shownBaseProvider, shownHarnessId, shownBaseProviderRecord],
  )

  const actualModelChoice = shownModelOpt
    ? shownModelOpt.choices.find((choice) => choice.value === String(shownModelOpt.value))
    : undefined
  const currentReasoning = shownBaseProvider
    ? modelHasReasoning(shownBaseProvider.model, shownBaseProviderRecord)
    : modelHasReasoning(
        actualModelChoice?.modelId ?? (shownModelOpt ? String(shownModelOpt.value) : undefined),
      )
  const officialAccountLabel =
    shownStatus?.account && shownStatus.account.kind !== 'none' ? shownStatus.account.label : null

  const activeMenuSelectionId = useMemo(() => {
    if (isRolesView) return activeRoleRef ? `${ROLE_MODEL_PREFIX}${activeRoleRef}` : ''
    if (!viewingCurrent) return ''
    if (useGroupedMenu && shownActiveProvider) {
      return encodeProviderModelChoice(shownActiveProvider.providerId, shownActiveProvider.model)
    }
    return shownLists.chosen?.value ?? ''
  }, [
    isRolesView,
    activeRoleRef,
    viewingCurrent,
    useGroupedMenu,
    shownActiveProvider,
    shownLists.chosen?.value,
  ])

  const groupedSplit = useMemo<{
    direct: PickerModel[]
    more: PickerModel[]
    sources: ReadonlyMap<string, RowSource>
    order?: readonly string[]
    moreOrder?: readonly string[]
    hasFavorites?: boolean
  }>(() => {
    const isNativeModel = (m: PickerModel): boolean =>
      !isKettuManagedModelChoice(basePicker.byValue.get(m.id)?.choice ?? { value: m.id })
    if (!useGroupedMenu || !shownHarnessId || !shownId) {
      const direct = basePicker.models.filter(isNativeModel)
      const all = [...direct, ...basePicker.more.filter(isNativeModel)]
      const { rows } = withOrigins(all, basePicker.facts)
      return {
        direct: rows.slice(0, direct.length),
        more: rows.slice(direct.length),
        sources: new Map(),
      }
    }
    const allRows: PickerModel[] = []
    const facts = new Map<string, RowFacts>()
    // Where each row's model comes from: told in the card head, not by headings in the list.
    const sources = new Map<string, RowSource>()
    const newIds = new Set<string>()
    const listedLater = new Set<string>()
    const turnsApply = !isBotMode && viewingCurrent && hasTurns
    // Exclude Kettu-managed synthetic providers (`kettu_*`, `custom:kettu:*`, `group: "kettu"`)
    // from the native/official group so stale cached entries never leak or duplicate providers.
    const officialAll = [...basePicker.models, ...basePicker.more].filter(isNativeModel)
    // When official source is disabled, hide all official models except the active model of an
    // existing official session that already has turns, so historical sessions stay identifiable.
    const keepLegacyOfficialCurrent =
      shownOfficialDisabled &&
      viewingCurrent &&
      !isBotMode &&
      !shownActiveProvider &&
      shownBaseProvider === null &&
      hasTurns
    const officialRows = shownOfficialDisabled
      ? keepLegacyOfficialCurrent && activeMenuSelectionId
        ? officialAll.filter((m) => m.id === activeMenuSelectionId)
        : []
      : officialAll

    if (officialRows.length > 0) {
      const officialGroup = t('providers.officialGroup')
      const officialRow = shownStatus ? agentPickerRow(shownStatus) : null
      const officialSource: RowSource = shownGateway
        ? {
            key: '',
            title: shownGateway.title,
            detail: shownGateway.trouble,
            warn: shownGateway.trouble !== null,
          }
        : {
            key: '',
            title: officialRow?.tier || officialGroup,
            detail: officialRow?.account ?? null,
          }
      const down = shownGateway?.down ? (shownGateway.trouble ?? undefined) : undefined
      const officialMode = classifyProviderSwitch({
        harnessId: shownHarnessId,
        hasTurns: turnsApply,
        current: currentProviderTarget,
        next: { kind: 'official' },
        currentHasReasoning: currentReasoning,
      })
      for (const m of officialRows) {
        allRows.push({
          ...m,
          tag: undefined,
          mark: undefined,
          flyDetail: undefined,
          separated: undefined,
          hideUnratedLabel: true,
          ...(down ? { tone: 'bad' as const } : {}),
          ...(officialMode.kind === 'handoff'
            ? {
                caption: t('providers.handoffToOfficialCaption', {
                  plan: officialAccountLabel ?? officialGroup,
                }),
              }
            : {}),
        })
        const own = basePicker.facts.get(m.id)
        if (own) facts.set(m.id, { ...own, down })
        if (m.mark) {
          newIds.add(m.id)
          listedLater.add(m.id)
        }
        // An agent signed in to several providers of its own says which one a model comes from.
        sources.set(
          m.id,
          own?.sourceId
            ? { key: own.sourceId, title: own.sourceName, detail: null }
            : officialSource,
        )
      }
    }

    const seenProviderIds = new Set<string>()
    for (const { provider, protocol, mainModel, converts } of boundProviders) {
      seenProviderIds.add(provider.id)
      const trouble = providerTrouble(tSettings, provider)
      const isDown = trouble?.blocks === true
      const fix = trouble && {
        label: retryingId === provider.id ? t('agentPicker.retrying') : trouble.fixLabel,
        onSelect: () => {
          if (trouble.retry) {
            setRetryingId(provider.id)
            void retryProvider(hostId, provider.id).finally(() => setRetryingId(null))
            return
          }
          changeOpen(false)
          openHostSettingsItem(hostId, 'providers', provider.id)
        },
      }
      const isKeyQuota = isProviderKeyQuota(provider.balance, provider.balanceSpec)
      const balance = formatProviderBalance(provider.balance, t('providers.balanceUnlimited'))
      const providerSource: RowSource = {
        key: provider.id,
        title: provider.name,
        detail: trouble
          ? trouble.label
          : provider.balance?.unlimited
            ? t('providers.balanceUnlimited')
            : balance
              ? t(isKeyQuota ? 'providers.keyQuotaShort' : 'providers.balanceShort', {
                  amount: balance,
                })
              : null,
        converted: converts ? tSettings('agents.modelProviders.convertedBadge') : null,
        balance: !trouble && balance ? provider.balance : null,
        warn: trouble !== null,
      }
      const candidateModels = offeredProviderModelsForHarness(
        shownHarnessId,
        provider,
        shownActiveProvider?.providerId === provider.id ? shownActiveProvider.model : null,
      )
      const ensureIds = [
        shownActiveProvider?.providerId === provider.id ? shownActiveProvider.model : '',
        candidateModels.length === 0 ? mainModel : '',
      ].filter(Boolean)
      for (const id of ensureIds) {
        if (!candidateModels.some((m) => m.id === id)) {
          candidateModels.unshift({
            id,
            name: id,
            contextWindow: null,
            price: null,
            enabled: true,
            source: 'custom',
          })
        }
      }

      for (const entry of candidateModels) {
        const switchMode = classifyProviderSwitch({
          harnessId: shownHarnessId,
          hasTurns: turnsApply,
          current: currentProviderTarget,
          next: {
            kind: 'provider',
            providerId: provider.id,
            protocol,
            model: entry.id,
          },
          currentHasReasoning: currentReasoning,
        })
        const isRouterAuto = provider.isLocal && entry.id.toLowerCase() === 'auto'
        const displayName = resolveProviderModelName(entry.id, entry.name, shownLists.all)
        const rating = isRouterAuto ? null : modelRating({ value: entry.id, name: displayName })
        const ctx = providerModelEnds(entry, shownHarnessId) || null
        const gone = !trouble && entry.missingUpstream === true
        const reason = trouble?.label ?? (gone ? tSettings('providers.models.gone') : null)
        const caption = isDown
          ? entry.id
          : switchMode.kind === 'handoff'
            ? t('providers.handoffToProviderCaption', { info: entry.id })
            : switchMode.kind === 'same-protocol'
              ? t('providers.nextTurnCaption', { info: entry.id })
              : entry.id

        const rowId = encodeProviderModelChoice(provider.id, entry.id)
        const isActiveRow = rowId === activeMenuSelectionId
        const successor = gone && isActiveRow ? modelSuccessor(provider, entry.id) : null
        if (!isDown && !gone && isNewInMenu(provider, entry, openedAt)) newIds.add(rowId)
        if (newIds.has(rowId) && entry.isNew) listedLater.add(rowId)
        allRows.push({
          id: rowId,
          name: displayName,
          ...(reason ? { tone: trouble ? ('bad' as const) : ('gone' as const) } : {}),
          ...(fix ? { action: fix } : {}),
          ...(successor
            ? {
                action: {
                  label: tSettings('providers.models.replaceWith', {
                    model: successor.name || successor.id,
                  }),
                  pick: encodeProviderModelChoice(provider.id, successor.id),
                },
              }
            : {}),
          icon: (
            <ProviderModelMark
              modelId={entry.id}
              modelName={displayName}
              providerName={provider.name}
              providerIcon={provider.icon}
              presetId={provider.presetId}
              isLocal={provider.isLocal}
            />
          ),
          ...(rating ?? {}),
          hideUnratedLabel: true,
          ...(isDown ? { disabled: true } : {}),
          caption,
        })
        facts.set(rowId, {
          modelId: entry.id,
          sourceId: provider.id,
          sourceName: provider.name,
          sourceHint: hostOfEndpoints(provider.endpoints),
          ends: reason ?? ctx ?? undefined,
          gone,
          down: trouble?.label,
          ...(isRouterAuto && !reason
            ? { line: t('providers.routerModelDesc', { name: provider.name }) }
            : {}),
        })
        sources.set(rowId, providerSource)
      }
    }

    if (shownActiveProvider && !seenProviderIds.has(shownActiveProvider.providerId)) {
      const activeName = shownActiveProviderRecord?.name ?? shownActiveProvider.providerId
      const activeEntry = shownActiveProviderRecord?.models.find(
        (m) => m.id === shownActiveProvider.model,
      )
      const activeDisplayName = resolveProviderModelName(
        shownActiveProvider.model,
        activeEntry?.name,
        shownLists.all,
      )
      const rating = modelRating({
        value: shownActiveProvider.model,
        name: activeDisplayName,
      })
      const activeId = encodeProviderModelChoice(
        shownActiveProvider.providerId,
        shownActiveProvider.model,
      )
      sources.set(activeId, {
        key: shownActiveProvider.providerId,
        title: activeName,
        detail: null,
      })
      allRows.push({
        id: activeId,
        name: activeDisplayName,
        icon: (
          <ProviderModelMark
            modelId={shownActiveProvider.model}
            modelName={activeDisplayName}
            providerName={activeName}
            providerIcon={shownActiveProviderRecord?.icon}
            presetId={shownActiveProviderRecord?.presetId}
            isLocal={shownActiveProviderRecord?.isLocal}
          />
        ),
        ...(rating ?? {}),
        hideUnratedLabel: true,
        caption: shownActiveProvider.model,
      })
      const ends = activeEntry && providerModelEnds(activeEntry, shownHarnessId)
      facts.set(activeId, {
        modelId: shownActiveProvider.model,
        sourceId: shownActiveProvider.providerId,
        sourceName: activeName,
        sourceHint: hostOfEndpoints(shownActiveProviderRecord?.endpoints ?? {}),
        ...(ends ? { ends } : {}),
      })
    }

    // A tag on every row would tell nothing.
    if (newIds.size === allRows.length) {
      newIds.clear()
      if (listedLater.size < allRows.length) for (const id of listedLater) newIds.add(id)
    }
    const newTag = tSettings('providers.models.new')
    const told = withOrigins(allRows, facts)
    const rows = told.rows.map((row) => (newIds.has(row.id) ? { ...row, mark: newTag } : row))
    // The agent's own account keeps its plan in the head.
    const viaGateway = shownStatus?.account?.kind === 'gateway'
    for (const [id, source] of sources) {
      const title = originText(told.origins.get(id))
      if (title && (source.key || viaGateway)) sources.set(id, { ...source, title })
    }
    const moreOrder = moreModelsOrder(
      rows.map(({ id, name }) => ({
        id,
        name,
        modelId: facts.get(id)?.modelId || id,
        sourceId: facts.get(id)?.sourceId ?? '',
      })),
      (id) => newIds.has(id),
    )

    // Honor the agent's pinned favorites first when set; otherwise rank by active model,
    // recent use, and healthy sources in turn so every working source is represented.
    const pinnedRows = shownPins
      .map((id) => rows.find((r) => r.id === id))
      .filter((r): r is PickerModel => Boolean(r))
      .slice(0, MAX_PINNED_MODELS)

    if (pinnedRows.length > 0) {
      const direct: PickerModel[] = [...pinnedRows]
      const activeRow = activeMenuSelectionId
        ? rows.find((r) => r.id === activeMenuSelectionId)
        : undefined
      if (activeRow && !direct.includes(activeRow)) {
        direct.push({
          ...activeRow,
          tag: t('controls.currentTag'),
          separated: true,
        })
      }
      const directSet = new Set(direct.map((r) => r.id))
      const more = rows.filter((r) => !directSet.has(r.id))
      return { direct, more, sources, moreOrder, hasFavorites: true }
    }

    const ranked: PickerModel[] = []
    const rank = (row: PickerModel | undefined) => {
      if (row && !ranked.includes(row)) ranked.push(row)
    }
    if (activeMenuSelectionId) rank(rows.find((r) => r.id === activeMenuSelectionId))
    rows
      .filter((row) => newIds.has(row.id))
      .slice(0, LEADING_NEW_MODELS)
      .forEach(rank)
    for (const recentId of shownRecent) {
      rank(rows.find((r) => r.id === recentId && !r.disabled))
    }
    const healthyGroups = new Map<string, PickerModel[]>()
    for (const row of rows) {
      if (row.disabled) continue
      const key = sources.get(row.id)?.key ?? ''
      healthyGroups.set(key, [...(healthyGroups.get(key) ?? []), row])
    }
    const longest = Math.max(0, ...[...healthyGroups.values()].map((list) => list.length))
    for (let round = 0; round < longest; round++) {
      for (const list of healthyGroups.values()) rank(list[round])
    }
    rows.forEach(rank)

    const direct = ranked.slice(0, MAIN_MODELS)
    const more = ranked.slice(MAIN_MODELS)
    // New ones lead; the others keep their source's order (official first, then each provider)
    // whatever the card fills with.
    const order = rows
      .map((r) => r.id)
      .sort((a, b) => Number(newIds.has(b)) - Number(newIds.has(a)))
    return { direct, more, sources, order, moreOrder, hasFavorites: false }
  }, [
    useGroupedMenu,
    isBotMode,
    shownHarnessId,
    shownId,
    shownOfficialDisabled,
    basePicker.models,
    basePicker.more,
    basePicker.byValue,
    basePicker.facts,
    shownLists.all,
    viewingCurrent,
    hasTurns,
    officialAccountLabel,
    shownStatus,
    shownGateway,
    currentProviderTarget,
    currentReasoning,
    boundProviders,
    shownActiveProvider,
    shownActiveProviderRecord,
    shownBaseProvider,
    activeMenuSelectionId,
    shownRecent,
    shownPins,
    retryingId,
    openedAt,
    hostId,
    changeOpen,
    tSettings,
    t,
  ])
  const searchMore = useMemo(
    () =>
      isOpen && useGroupedMenu && shownId
        ? offMenuRows(t, tSettings, [...boundItems, ...clearedProviders])
        : [],
    [isOpen, useGroupedMenu, shownId, boundItems, clearedProviders, t, tSettings],
  )
  const { moreNote, newerNote } = useModelNotes({
    hostId,
    status: shownOfficialDisabled ? undefined : shownStatus,
    providers: useGroupedMenu ? boundItems : NO_PROVIDERS,
    changeOpen,
  })

  const groupedModels = groupedSplit.direct
  const groupedMore = groupedSplit.more
  const rowSources = groupedSplit.sources
  // Room the favorites leave goes to the models used last, never to ones the user has not picked.
  const showsPins = Boolean(shownPins.some((id) => groupedModels.some((row) => row.id === id)))
  const fillOnly = showsPins
    ? recentFillIds([...shownRecent, ...(shownOptions?.recent ?? [])], groupedMore)
    : undefined

  // Roles list (when viewing the top Roles slot in New session or Session).
  const startableAgents = useMemo(() => agents.filter(canStart), [agents])
  const roleRows = useMemo<PickerModel[]>(() => {
    if (!isRolesView || !roles || roles.length === 0) return []
    const rows: PickerModel[] = roles.map((role) => {
      const { agent, model, effort } = role.suggests
      const found = suggestedAgent(startableAgents, agent)
      const suggests = [found ? nameOf(found) : agent, model, effort].filter(Boolean)
      const subtitle =
        suggests.length > 0 ? suggests.join(' · ') : tSession('newSession.role.anyAgent')
      const originTag =
        role.origin.kind === 'plugin' ? role.origin.title : t('agentPicker.roleOriginCustom')
      return {
        id: `${ROLE_MODEL_PREFIX}${role.ref}`,
        name: role.title,
        tag: originTag,
        description: subtitle,
        icon: <Glyph icon={UserStar01Icon} size={16} />,
        caption: role.description || subtitle,
      }
    })
    if (shownRole && onClearRole) {
      rows.push({
        id: ROLE_EXIT_ID,
        name: t('agentPicker.roleExit', { role: shownRole.title }),
        description:
          surface === 'session'
            ? t('agentPicker.roleExitSessionDesc')
            : t('agentPicker.roleExitNewDesc'),
        icon: <Glyph icon={Cancel01Icon} size={15} />,
        separated: true,
        caption:
          surface === 'session'
            ? t('agentPicker.rolesSessionCaption')
            : t('agentPicker.roleExitNewDesc'),
      })
    }
    return rows
  }, [isRolesView, roles, startableAgents, nameOf, tSession, t, shownRole, onClearRole, surface])

  // Effort, selects, switches, actions for the viewed card.
  const shownEffortValue = (() => {
    if (isRolesView || !shownId) return undefined
    if (isBotMode) {
      return viewingCurrent
        ? (botChoice.effort ?? (shownEffortOpt?.value as string | undefined))
        : (viewBotEffort[shownId] ?? (shownEffortOpt?.value as string | undefined))
    }
    if (viewingCurrent) return curEffortVal
    return shownEffortOpt ? String(shownEffortOpt.value) : undefined
  })()
  const shownDial = shownEffortOpt ? dialStops(shownEffortOpt, shownEffortValue) : null
  const shownEfforts =
    !isRolesView && !reading && shownDial
      ? shownDial.stops.map((s) => ({
          id: s.value,
          label: levelName(s.value, s.name),
          ...(s.isDefault ? { trigger: false as const, short: t('controls.choices.default') } : {}),
        }))
      : []

  const effortUnsupported = Boolean(
    !isRolesView &&
    !reading &&
    shownId &&
    !shownEffortOpt &&
    ((shownPreviewProvider && shownHarnessId && providerEffortOptionId(shownHarnessId) !== null) ||
      (shownModelOpt &&
        shownModelOpt.choices.length > 0 &&
        (harnessOf(shownId) === 'claude-code' ||
          Object.keys(shownOptions?.levels ?? {}).length > 0))),
  )
  const effortNote = effortUnsupported
    ? effortUnavailableNote(t, shownHarnessId, shownPreviewProvider, shownOptions)
    : undefined

  const handleEffortChange = (next: string) => {
    if (!shownId) return
    if (isBotMode) {
      const stop = shownDial?.stops.find((s) => s.value === next)
      const effort = !stop || stop.isDefault ? null : next
      if (viewingCurrent) onBotChange?.({ ...botChoice, effort })
      else setViewBotEffort((all) => ({ ...all, [shownId]: effort }))
      return
    }
    if (!shownEffortOpt) return
    if (viewingCurrent) {
      pickCurEffort(next)
    } else {
      setViewOverrides((all) => ({
        ...all,
        [shownId]: { ...(all[shownId] ?? {}), [shownEffortOpt.id]: next },
      }))
    }
  }

  const switchLine = useSwitchLine(shownStatus?.harnessName ?? (shownId ? nameOf(shownId) : ''))
  const shownSelects: PickerSelect[] = isRolesView
    ? []
    : shownSelectOpts.map((o) => {
        const speed = isSpeedSelect(o)
        const contextWindow = isContextWindowSelect(o)
        const value = viewingCurrent ? curSelectPicks.valueOf(o) : String(o.value)
        const disabled = viewingCurrent ? lockedNow(o, running) : false
        return {
          id: o.id,
          label: names.option(o),
          hint: o.description ?? names.option(o),
          value,
          disabled,
          choices: o.choices.map((c, index) => {
            const activeSpeed = speed && !isStandardSpeedChoice(c.value)
            const intense = activeSpeed && (isUltrafastChoice(c.value) || isUltrafastChoice(c.name))
            const expandedContext = contextWindow && index > 0
            return {
              id: c.value,
              label: names.choice(c.name),
              hint: c.description ?? o.description ?? names.choice(c.name),
              ...(activeSpeed
                ? {
                    trigger: true,
                    icon: <Glyph icon={FlashIcon} size={11} />,
                    tone: intense ? ('intense' as const) : ('accent' as const),
                  }
                : expandedContext
                  ? { trigger: true, tone: 'accent' as const }
                  : {}),
            }
          }),
          onChange: (nextVal) => {
            if (!shownId) return
            if (viewingCurrent) curSelectPicks.pick(o, nextVal)
            else {
              setViewOverrides((all) => {
                const next = { ...(all[shownId] ?? {}), [o.id]: nextVal }
                for (const peerId of peerSpeedOptionIds(o.id)) delete next[peerId]
                return { ...all, [shownId]: next }
              })
            }
          },
        }
      })

  const shownToggles: PickerToggle[] = isRolesView
    ? []
    : shownSwitchOpts.map((o) => {
        const ultra = isUltracode(o)
        const on = viewingCurrent ? curSwitchPicks.valueOf(o) : booleanConfigValue(o) === true
        const disabled = viewingCurrent ? lockedNow(o, running) : false
        return {
          id: o.id,
          label: names.option(o),
          icon: (
            <Glyph icon={isFast(o) ? FlashIcon : ultra ? WorkflowSquare01Icon : Settings02Icon} />
          ),
          hint: switchLine(o, viewingCurrent && running) ?? names.option(o),
          on,
          disabled,
          flag: isFast(o),
          indicator: !isFast(o) && !!o.indicator,
          ...(ultra
            ? {
                onLabel: (
                  <ShimmerText className="kettu-ultra-text" duration={2.4}>
                    {o.name}
                  </ShimmerText>
                ),
                effect: <UltraGradientFloor />,
              }
            : {}),
        }
      })

  const chooseModels = (
    <ChooseModelsRows
      providers={clearedProviders}
      hostId={hostId}
      onLeave={() => changeOpen(false)}
      className="mx-0.5 my-1 self-stretch"
    />
  )
  const listFooter = (hasMore: boolean) => (
    <>
      {!hasMore && newerNote('mx-0.5 my-1 h-7 self-stretch px-2 text-small')}
      {chooseModels}
    </>
  )

  // Non-ready or 0-model state card body.
  const hasCardSettings = Boolean(
    shownEfforts.length > 0 ||
    effortUnsupported ||
    shownSelects.length > 0 ||
    shownToggles.length > 0,
  )

  const handleUseWithoutModels = () => {
    if (!shownId) return
    const pendingOpts = viewOverrides[shownId] ?? {}
    if (isBotMode) {
      onBotChange?.({ agentId: shownId, model: null, effort: viewBotEffort[shownId] ?? null })
    } else {
      onPickModel?.({
        agentId: shownId,
        modelValue: null,
        modelOptionId: null,
        pendingOptions: pendingOpts,
      })
    }
    changeOpen(false)
  }

  const hasBoundProviders = useGroupedMenu && boundProviders.length > 0
  const noModelSources = Boolean(providerCapable && shownOfficialDisabled && !hasBoundProviders)
  const signInBlocks = shownNeed === 'sign-in' && !hasBoundProviders && !shownOfficialDisabled

  const openRolesFolder = useCallback(() => {
    if (isWeb || hostId !== null) return
    changeOpen(false)
    void hostAt(hostId, 'roles.listEditable', undefined)
      .then(({ rolesDir }) => {
        if (rolesDir) void window.kettu.shell.showItem(rolesDir)
      })
      .catch((error: unknown) =>
        console.warn(`Could not open roles folder: ${errorMessage(error)}`),
      )
  }, [hostId, changeOpen])

  const cardBody: ReactNode = (() => {
    if (isRolesView) {
      if (roles && roles.length > 0) return undefined
      return (
        <div className="kettu-agent-picker__state kettu-agent-picker__roles-empty">
          <span className="kettu-agent-picker__roles-empty-icon" aria-hidden="true">
            <Glyph icon={UserStar01Icon} size={20} />
          </span>
          <div className="kettu-agent-picker__state-title">{t('agentPicker.rolesEmptyTitle')}</div>
          <div className="kettu-agent-picker__state-desc">{t('agentPicker.rolesEmptyDesc')}</div>
          <div className="kettu-agent-picker__state-actions">
            <button
              type="button"
              className="kettu-agent-picker__state-btn"
              onClick={() => {
                changeOpen(false)
                openHostSettingsItem(hostId, 'roles', ROLE_EDITOR_ITEM_NEW)
              }}
            >
              <Glyph icon={Add01Icon} size={14} />
              <span>{t('agentPicker.rolesEmptyNew')}</span>
            </button>
            {!isWeb && hostId === null && (
              <button
                type="button"
                className="kettu-agent-picker__state-btn kettu-agent-picker__state-btn--quiet"
                onClick={openRolesFolder}
              >
                <Glyph icon={Folder01Icon} size={14} />
                <span>{t('agentPicker.rolesEmptyOpenFolder')}</span>
              </button>
            )}
          </div>
          {shownRole && onClearRole && (
            <button
              type="button"
              className="kettu-agent-picker__roles-exit-btn"
              onClick={() => {
                onClearRole()
                changeOpen(false)
              }}
            >
              <Glyph icon={Cancel01Icon} size={12} />
              <span>{t('agentPicker.roleExit', { role: shownRole.title })}</span>
            </button>
          )}
          <div className="kettu-agent-picker__tpl-wrap">
            <div className="kettu-agent-picker__tpl-label">
              {t('agentPicker.rolesEmptyTemplates')}
            </div>
            <div className="kettu-agent-picker__tpl-chips">
              {ROLE_STARTER_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.key}
                  type="button"
                  className="kettu-agent-picker__tpl-chip"
                  onClick={() => {
                    changeOpen(false)
                    openHostSettingsItem(hostId, 'roles', roleTemplateItem(tpl.key))
                  }}
                >
                  {tSettings(tpl.titleKey)}
                </button>
              ))}
            </div>
          </div>
        </div>
      )
    }
    if (!shownStatus || !shownId) return undefined
    const row = agentPickerRow(shownStatus)
    if (signInBlocks) {
      const modelProviders = usesModelProviders(shownStatus)
      const title = modelProviders
        ? t('agentPicker.noProviderTitle', { agent: shownStatus.name })
        : t('agentPicker.signedOutTitle', { agent: shownStatus.name })
      const desc =
        hostId !== null
          ? t('agentPicker.signedOutRemoteDesc')
          : modelProviders
            ? t('agentPicker.noProviderDesc')
            : row.tier
              ? t('agentPicker.signedOutTierDesc', { tier: row.tier })
              : t('agentPicker.signedOutDesc')
      return (
        <div className="kettu-agent-picker__state">
          <AgentMark agent={shownStatus.id} size={28} hostId={hostId} />
          <div className="kettu-agent-picker__state-title">{title}</div>
          <div className="kettu-agent-picker__state-desc">{desc}</div>
          {chooseModels}
          {hostId === null && (
            <button
              type="button"
              className="kettu-agent-picker__state-btn"
              onClick={() => {
                changeOpen(false)
                openAgentSettings(shownStatus.id)
              }}
            >
              <Glyph icon={Login03Icon} size={14} />
              <span>
                {modelProviders
                  ? tSession('newSession.picker.tag.addProvider')
                  : tSession('newSession.picker.tag.signIn')}
              </span>
            </button>
          )}
        </div>
      )
    }
    if (shownNeed === 'update') {
      const updating = shownStatus.task?.kind === 'update' && shownStatus.task.state === 'running'
      const desc =
        shownTag?.title ??
        tSession('newSession.picker.needsUpdate', { problem: tAgents('problem.tooOld') })
      return (
        <div className="kettu-agent-picker__state">
          <AgentMark agent={shownStatus.id} size={28} hostId={hostId} />
          <div className="kettu-agent-picker__state-title">
            {updating
              ? tSession('newSession.picker.tag.updating')
              : t('agentPicker.updateTitle', { agent: shownStatus.name })}
          </div>
          <div className="kettu-agent-picker__state-desc">{desc}</div>
          {!updating && hostId === null && (
            <button
              type="button"
              className="kettu-agent-picker__state-btn"
              onClick={() => {
                changeOpen(false)
                if (shownStatus.cli?.update) void confirmCliUpdate(shownStatus)
                else openHarnessPage(shownStatus, hostId)
              }}
            >
              <span>{tSession('newSession.picker.tag.update')}</span>
            </button>
          )}
        </div>
      )
    }
    if (shownNeed === 'blocked') {
      const problem = harnessProblem(shownStatus)
      return (
        <div className="kettu-agent-picker__state">
          <AgentMark agent={shownStatus.id} size={28} hostId={hostId} />
          <div className="kettu-agent-picker__state-title">
            {t('agentPicker.blockedTitle', { agent: shownStatus.name })}
          </div>
          <div className="kettu-agent-picker__state-desc">
            {problem?.text ?? shownTag?.title ?? ''}
          </div>
          {hostId === null && (
            <button
              type="button"
              className="kettu-agent-picker__state-btn"
              onClick={() => {
                changeOpen(false)
                openHarnessPage(shownStatus, hostId)
              }}
            >
              <span>{tSession('newSession.picker.tag.fix')}</span>
            </button>
          )}
        </div>
      )
    }
    if (shownNeed === 'failed') {
      return (
        <div className="kettu-agent-picker__state">
          <AgentMark agent={shownStatus.id} size={28} hostId={hostId} />
          <div className="kettu-agent-picker__state-title">
            {t('agentPicker.failedTitle', { agent: shownStatus.name })}
          </div>
          <div className="kettu-agent-picker__state-desc">
            {shownStatus.detail ?? tSession('newSession.picker.failed')}
          </div>
          {hostId === null && (
            <button
              type="button"
              className="kettu-agent-picker__state-btn"
              onClick={() => {
                changeOpen(false)
                openAgentSettings(shownStatus.id)
              }}
            >
              <span>{t('agentPicker.openSettings')}</span>
            </button>
          )}
        </div>
      )
    }
    if (noModelSources && groupedModels.length === 0 && groupedMore.length === 0) {
      return (
        <div className="kettu-agent-picker__state">
          <AgentMark agent={shownStatus.id} size={28} hostId={hostId} />
          <div className="kettu-agent-picker__state-title">
            {t('agentPicker.noModelSourcesTitle', { agent: shownStatus.name })}
          </div>
          <div className="kettu-agent-picker__state-desc">
            {t(
              clearedProviders.length > 0
                ? 'agentPicker.noModelsTickedDesc'
                : 'agentPicker.noModelSourcesDesc',
            )}
          </div>
          {chooseModels}
          {hostId === null && (
            <button
              type="button"
              className="kettu-agent-picker__state-btn"
              onClick={() => {
                changeOpen(false)
                openAgentSettings(shownStatus.id)
              }}
            >
              <Glyph icon={Settings02Icon} size={14} />
              <span>{t('agentPicker.openAgentSettings')}</span>
            </button>
          )}
        </div>
      )
    }
    if (
      !reading &&
      !useGroupedMenu &&
      basePicker.models.length === 0 &&
      !hasCardSettings &&
      (!viewingCurrent || Boolean(firstRead?.error && !shownOptions))
    ) {
      const readError = firstRead?.error && !shownOptions
      return (
        <div className="kettu-agent-picker__state">
          <AgentMark agent={shownStatus.id} size={28} hostId={hostId} />
          <div className="kettu-agent-picker__state-title">
            {readError
              ? t('agentPicker.readFailed', { agent: shownStatus.name })
              : t('controls.noModels')}
          </div>
          <div className="kettu-agent-picker__state-actions">
            {readError && (
              <button
                type="button"
                className="kettu-agent-picker__state-btn kettu-agent-picker__state-btn--quiet"
                onClick={() => setRetryNonce((n) => n + 1)}
              >
                <span>{t('agentPicker.retry')}</span>
              </button>
            )}
            {canStart(shownStatus) && !viewingCurrent && (
              <button
                type="button"
                className="kettu-agent-picker__state-btn"
                onClick={handleUseWithoutModels}
              >
                <span>{t('agentPicker.useAgent', { agent: shownStatus.name })}</span>
              </button>
            )}
          </div>
        </div>
      )
    }
    return undefined
  })()

  const resolveBotModePick = (pickedId: string): BotAgentChoice | null => {
    if (!shownId || !isBotMode) return null
    const wanted = viewingCurrent ? botChoice.effort : (viewBotEffort[shownId] ?? null)
    const decoded = decodeProviderModelChoice(pickedId)
    if (decoded && shownHarnessId) {
      const bound = boundProviders.find((item) => item.provider.id === decoded.providerId)
      const provider = bound?.provider ?? providerById.get(decoded.providerId)
      const nextEffort = resolveBotPickedProviderEffort({
        harnessId: shownHarnessId,
        providerView: {
          providerId: decoded.providerId,
          model: decoded.modelId,
          ...(bound?.protocol ? { protocol: bound.protocol } : {}),
        },
        providerRecord: provider,
        knownLevels: shownOptions?.levels,
        wantedEffort: wanted,
      })
      recordRecentMenuModel(hostId, shownId, pickedId)
      return {
        agentId: shownId,
        model: encodeProviderModelChoice(decoded.providerId, decoded.modelId),
        effort: nextEffort,
      }
    }
    return resolvePickedModelChoice(shownId, pickedId, basePicker.byValue, shownOptions, wanted)
  }

  // Model / Role selection handler.
  const handlePick = (pickedId: string) => {
    if (isRolesView) {
      if (pickedId === ROLE_EXIT_ID) {
        onClearRole?.()
        return
      }
      const ref = pickedId.slice(ROLE_MODEL_PREFIX.length)
      const picked = roles?.find((r) => r.ref === ref)
      if (picked && onChooseRole) {
        onChooseRole(picked, suggestedAgent(startableAgents, picked.suggests.agent))
      }
      return
    }
    if (!shownId) return
    const fromProvider = decodeProviderModelChoice(pickedId)
    const itsProvider = fromProvider && providerById.get(fromProvider.providerId)
    if (itsProvider) putInMenu(hostId, itsProvider, fromProvider.modelId)
    if (isBotMode) {
      const next = resolveBotModePick(pickedId)
      if (next) onBotChange?.(next)
      return
    }
    const pendingOpts = viewingCurrent ? {} : (viewOverrides[shownId] ?? {})
    recordRecentMenuModel(hostId, shownId, pickedId)
    const decoded = decodeProviderModelChoice(pickedId)
    if (decoded && shownHarnessId) {
      const bound = boundProviders.find((item) => item.provider.id === decoded.providerId)
      const provider = bound?.provider ?? providerById.get(decoded.providerId)
      if (!provider) return
      const protocol =
        bound?.protocol ??
        (() => {
          const binding = shownProviderConfig.bindings.find((b) => b.providerId === provider.id)
          const resolved = routeUpstreamProtocol(
            resolveProviderRoute(shownHarnessId, provider, binding),
          )
          return resolved ?? shownActiveProvider?.protocol ?? 'anthropic'
        })()
      const mode = classifyProviderSwitch({
        harnessId: shownHarnessId,
        hasTurns: viewingCurrent && hasTurns,
        current: currentProviderTarget,
        next: {
          kind: 'provider',
          providerId: provider.id,
          protocol,
          model: decoded.modelId,
        },
        currentHasReasoning: currentReasoning,
      })
      const modelEntry = provider.models.find((m) => m.id === decoded.modelId)
      void rememberAgentModelSelection(hostId, shownId, {
        kind: 'provider',
        providerId: provider.id,
        model: decoded.modelId,
      })
      onPickProvider?.(
        shownId,
        {
          provider,
          protocol,
          modelId: decoded.modelId,
          modelName: resolveProviderModelName(decoded.modelId, modelEntry?.name, shownLists.all),
          mode,
        },
        pendingOpts,
      )
      return
    }
    // Remember switching back to official only when this agent already uses providers (preserves zero-intrusion passthrough).
    if (
      shownProviderConfig.defaultSelection?.kind === 'provider' ||
      shownProviderConfig.bindings.length > 0
    ) {
      void rememberAgentModelSelection(hostId, shownId, {
        kind: 'official',
        model: pickedId,
      })
    }
    if (
      viewingCurrent &&
      (shownActiveProvider || shownBaseProvider) &&
      onPickProvider &&
      shownHarnessId
    ) {
      const mode = classifyProviderSwitch({
        harnessId: shownHarnessId,
        hasTurns,
        current: currentProviderTarget,
        next: { kind: 'official' },
        currentHasReasoning: currentReasoning,
      })
      const read = basePicker.byValue.get(pickedId)
      onPickProvider(
        shownId,
        {
          provider: null,
          protocol: null,
          modelId: pickedId,
          modelName: read ? nameWithUpstream(read) : pickedId,
          modelOptionId: shownModelOpt?.id ?? null,
          mode,
        },
        {},
      )
      return
    }
    if (viewingCurrent) {
      pickCurModel(pickedId)
      return
    }
    onPickModel?.({
      agentId: shownId,
      modelValue: pickedId,
      modelOptionId: shownModelOpt?.id ?? null,
      pendingOptions: pendingOpts,
    })
  }

  const idleCaption: string | undefined = (() => {
    if (idleCaptionOverride !== undefined) return idleCaptionOverride
    if (isRolesView) {
      if (!roles || roles.length === 0) return t('agentPicker.rolesEmptyCaption')
      return surface === 'session'
        ? t('agentPicker.rolesSessionCaption')
        : t('agentPicker.rolesCaption')
    }
    if (!shownStatus || !shownId) return undefined
    if (signInBlocks) {
      return usesModelProviders(shownStatus)
        ? t('agentPicker.addProviderCaption', { agent: shownStatus.name })
        : t('agentPicker.signInCaption', { agent: shownStatus.name })
    }
    if (viewingCurrent) return undefined
    if (surface === 'bot') {
      return t('agentPicker.switchBot', { name: owner ?? '', agent: shownStatus.name })
    }
    if (surface === 'session') {
      if (pendingSwitch && originalAgentId && shownId === originalAgentId) {
        return t('agentPicker.stayOnSession', { agent: shownStatus.name })
      }
      if (shownRole) {
        return t('agentPicker.switchSessionKeepRole', {
          agent: shownStatus.name,
          role: shownRole.title,
        })
      }
      return t('agentPicker.switchSession', { agent: shownStatus.name })
    }
    if (surface === 'assign') return undefined
    return t('agentPicker.switchNewSession', { agent: shownStatus.name })
  })()

  const selectedListValue = activeMenuSelectionId

  const busyText = reading
    ? shownNeed === 'installing'
      ? tSession('newSession.picker.tag.installing')
      : t('agentPicker.reading', { agent: shownId ? nameOf(shownId) : '' })
    : undefined

  const triggerFullName = namedModelText({ origin: activeSource, name: triggerModelName })
  const triggerAriaLabel = (() => {
    if (outOfCredit) return t('controls.modelOutOfCredit')
    if (!activeAgentId) return t('agentPicker.labelEmpty')
    const agName = nameOf(activeAgentId)
    const base =
      triggerModelName === agName
        ? t('agentPicker.labelAgentOnly', { agent: agName })
        : t('agentPicker.label', { agent: agName, model: triggerFullName })
    return shownRole ? `${shownRole.title} · ${base}` : base
  })()

  const triggerTitle = (() => {
    if (!activeAgentId) return tSession('newSession.chooseAgentShort')
    if (!triggerEffortLabel) return triggerFullName
    const model = t('controls.modelTriggerTitle', {
      model: triggerModelName,
      effort: triggerEffortLabel,
    })
    return [model, originText(activeSource)].filter(Boolean).join(' · ')
  })()

  const modelLine = useModelLine()
  const buttonTheme = useThemeComponent('composer.model')
  const drawTrigger =
    buttonTheme && !isBotMode && surface !== 'assign'
      ? (button: ReactElement<ComponentProps<'button'>>) => (
          <ThemedModelButton
            of={buttonTheme}
            button={button}
            agentId={activeAgentId}
            dot={activeDot}
            hostId={hostId}
            data={{
              ...(activeAgentId
                ? { agent: activeHarnessId!, agentName: nameOf(activeAgentId) }
                : {}),
              model: triggerModelName,
              ...((activeOrigin || effectiveActiveProvider) && !modelLine.hidden.includes('source')
                ? { provider: lineOrigin(modelLine, activeSource) }
                : {}),
              ...(shownRole ? { role: shownRole.title } : {}),
              ...(triggerEffortLabel && !modelLine.hidden.includes('effort')
                ? { effort: triggerEffortLabel }
                : {}),
              fast: triggerFlags.some((flag) => flag.on),
              badges: triggerBadges
                .filter((badge) => badge.active)
                .map(({ id, label, tone }) => ({ id, label, strong: tone === 'intense' })),
              extras: triggerIndicators.filter((one) => one.on).map((one) => one.label),
              warning: outOfCredit,
              label: triggerAriaLabel,
            }}
          />
        )
      : undefined

  return (
    <AgentMarkHost.Provider value={hostId}>
      <div data-composer-own className={cn('contents', className)}>
        <ModelPicker
          className="kettu-model-picker kettu-agent-picker"
          side={side}
          align={align}
          open={isOpen}
          onOpenChange={changeOpen}
          cardKey={viewed}
          cardEnter={cardEnter}
          cardBody={cardBody}
          fillList={
            (!isRolesView && Boolean(fillOnly?.length)) ||
            resolveModelPickerFillList({
              isRolesView,
              useGroupedMenu,
              groupedHasFavorites: groupedSplit.hasFavorites,
              flatHasFavorites: shownLists.hasFavorites,
            })
          }
          fillOnly={fillOnly}
          order={useGroupedMenu ? groupedSplit.order : undefined}
          allowReselect={isRolesView || !closeOnSelect}
          triggerMorphKey={triggerMorphKey}
          focusListToken={focusListToken}
          onFocusRail={focusRail}
          hideTrigger={hideTrigger}
          anchorRef={anchorRef}
          closeOnSelect={closeOnSelect}
          onDoublePick={
            onConfirmPick && isBotMode
              ? (pickedId) => {
                  const next = resolveBotModePick(pickedId)
                  if (next) onConfirmPick(next)
                }
              : undefined
          }
          onEnterConfirm={
            onConfirmPick && isBotMode
              ? (pickedId) => {
                  const next = resolveBotModePick(pickedId)
                  if (next) onConfirmPick(next)
                }
              : undefined
          }
          extraSettings={extraSettings}
          footerAction={footerAction}
          sidePanel={sidePanel}
          onFlyOpenChange={onFlyOpenChange}
          closeFlyToken={closeFlyToken}
          onEscape={onEscape}
          triggerLead={outOfCredit ? <span aria-hidden className="kettu-model-warn" /> : undefined}
          trigger={
            activeAgentId ? (
              <>
                <span className="ui-mdpc__glyph kettu-agent-picker__glyph" aria-hidden="true">
                  <span
                    key={glyphAnimGen}
                    className={glyphAnimGen > 0 ? 'kettu-agent-picker__glyph-in' : undefined}
                  >
                    <AgentDotWrap color={activeDot} size={14}>
                      <AgentMark agent={activeAgentId} size={14} hostId={hostId} />
                    </AgentDotWrap>
                  </span>
                </span>
                {shownRole && (
                  <>
                    <span className="kettu-agent-picker__role-front" title={shownRole.title}>
                      <Glyph icon={UserStar01Icon} size={12} />
                      <span>{shownRole.title}</span>
                    </span>
                    <span className="kettu-agent-picker__role-dot" aria-hidden="true">
                      ·
                    </span>
                  </>
                )}
                <ModelParts
                  model={
                    <>
                      <span className="ui-mdpc__name" data-accent={outOfCredit ? undefined : ''}>
                        <Swap id={`${activeAgentId}:${triggerModelName}`}>{triggerModelName}</Swap>
                      </span>
                      {triggerFlags.map((flag) => (
                        <span
                          key={flag.id}
                          className="ui-mdpc__flag"
                          data-on={flag.on ? '' : undefined}
                          aria-hidden="true"
                        >
                          <span>{flag.icon}</span>
                        </span>
                      ))}
                      {triggerBadges.map((badge) => (
                        <span
                          key={badge.id}
                          className="ui-mdpc__unfold"
                          data-on={badge.active ? '' : undefined}
                          aria-hidden="true"
                        >
                          <span className="ui-mdpc__unfold-inner">
                            <span className="ui-mdpc__badge" data-tone={badge.tone}>
                              {badge.icon}
                              <span>{badge.label}</span>
                            </span>
                          </span>
                        </span>
                      ))}
                    </>
                  }
                  effort={
                    triggerEffortLabel && (
                      <span className="ui-mdpc__detail">
                        <Swap id={triggerEffortLabel}>{triggerEffortLabel}</Swap>
                      </span>
                    )
                  }
                  extras={triggerIndicators.map((ind) => (
                    <span
                      key={ind.id}
                      className="ui-mdpc__unfold"
                      data-on={ind.on ? '' : undefined}
                      aria-hidden="true"
                    >
                      <span className="ui-mdpc__detail">· {ind.node}</span>
                    </span>
                  ))}
                  origin={activeSource}
                />
              </>
            ) : (
              <span className="ui-mdpc__name">
                <Swap id="choose-agent">{tSession('newSession.chooseAgentShort')}</Swap>
              </span>
            )
          }
          triggerLabel={triggerAriaLabel}
          drawTrigger={drawTrigger}
          triggerTitle={triggerTitle}
          rail={
            <UnifiedRail
              railRef={railRef}
              open={isOpen}
              agents={agents}
              viewed={viewed}
              current={activeAgentId}
              switchLocked={switchLocked}
              lockedAgentId={effectiveLockedId}
              hasRoles={hasRoles}
              activeRoleTitle={shownRole?.title ?? null}
              tags={tags}
              hostId={hostId}
              hostProviders={hostProviders}
              hostProviderConfigs={hostProviderConfigs}
              onBackToMenu={onBackToMenu}
              onView={handleViewSlot}
              onFocusList={focusList}
              onEnter={onRailEnter}
              onManage={() => {
                changeOpen(false)
                if (isRolesView) openHostSettingsItem(hostId, 'roles', null)
                else openHostSettingsItem(hostId, 'agents', shownId)
              }}
            />
          }
          head={(row, pointing, anyRated) => (
            <UnifiedHead
              isRoles={isRolesView}
              roleCount={roles?.length ?? 0}
              onManageRoles={() => {
                changeOpen(false)
                openHostSettingsItem(hostId, 'roles', null)
              }}
              status={shownStatus}
              tag={shownTag}
              showCols={!isRolesView && !cardBody && !reading && Boolean(anyRated)}
              source={row ? rowSources.get(row.id) : undefined}
              gateway={shownGateway}
              aboutRow={pointing}
              hasProvider={hasBoundProviders}
              officialDisabled={shownOfficialDisabled}
              refresh={
                shownStatus && !isRolesView && !cardBody && !shownOfficialDisabled ? (
                  <ModelRefreshButton key={shownStatus.id} hostId={hostId} status={shownStatus} />
                ) : undefined
              }
            />
          )}
          busy={busyText}
          idleCaption={idleCaption}
          models={isRolesView ? roleRows : reading || cardBody ? [] : groupedModels}
          more={isRolesView || reading || cardBody ? [] : groupedMore}
          searchMore={isRolesView || reading || cardBody ? [] : searchMore}
          moreOrder={useGroupedMenu ? groupedSplit.moreOrder : undefined}
          moreNote={moreNote}
          moreEmpty={
            providerCapable
              ? (query) => (
                  <NoModelFound
                    query={query}
                    onFind={() => {
                      changeOpen(false)
                      askForProviderWith(query)
                      openHostSettingsItem(hostId, 'providers', null)
                    }}
                  />
                )
              : undefined
          }
          listFooter={isRolesView ? undefined : listFooter}
          moreFilter={(m, query) => {
            const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
            if (words.length === 0) return true
            const read = basePicker.byValue.get(m.id)
            const source = rowSources.get(m.id)
            const decoded = decodeProviderModelChoice(m.id)
            const hay = [
              source?.title,
              source && !decoded ? t('providers.officialGroup') : '',
              source ? m.group : '',
              m.flyDetail,
              m.caption,
              m.name,
              decoded?.modelId ?? m.id,
              m.description,
              read ? modelHaystack(read) : '',
            ]
              .filter(Boolean)
              .join(' ')
              .toLocaleLowerCase()
            return words.every((word) => hay.includes(word))
          }}
          value={selectedListValue}
          onChange={handlePick}
          efforts={shownEfforts}
          effort={shownDial?.shown ?? ''}
          onEffortChange={handleEffortChange}
          effortLabel={names.effort}
          effortHint={
            isBotMode ? undefined : t('controls.effortHint', { shortcut: formatShortcut('Alt+E') })
          }
          effortUnavailable={effortNote?.text}
          effortUnavailableHint={effortNote?.hint}
          effortSlot={
            !isRolesView &&
            !reading &&
            !cardBody &&
            (shownEfforts.length > 0 || effortUnsupported) ? (
              <EffortControl
                levels={shownEfforts}
                value={shownDial?.shown ?? ''}
                onChange={handleEffortChange}
                label={names.effort}
                style={effortStyle}
                unavailable={effortNote?.text}
                unavailableHint={effortNote?.hint}
                disabled={
                  viewingCurrent && shownEffortOpt ? lockedNow(shownEffortOpt, running) : false
                }
                appearanceMenu={{
                  onStyleChange: (next) => {
                    void useSettingsStore.getState().update({ appearance: { effortStyle: next } })
                  },
                  effortGlow,
                  onGlowChange: (checked) => {
                    void useSettingsStore.getState().update({ appearance: { effortGlow: checked } })
                  },
                  ...(levelsTranslate(i18n.language) && {
                    translated: {
                      on: effortTranslated,
                      onChange: (checked: boolean) =>
                        void useSettingsStore
                          .getState()
                          .update({ appearance: { effortTranslated: checked } }),
                    },
                  }),
                  onOpenSettings: () => {
                    changeOpen(false)
                    openSettingsRow('appearance', null, 'effort-style')
                  },
                }}
              />
            ) : undefined
          }
          ambientEffect={(() => {
            if (
              !effortGlow ||
              isRolesView ||
              reading ||
              Boolean(cardBody) ||
              effortUnsupported ||
              shownEfforts.length === 0
            ) {
              return undefined
            }
            const idx = shownEfforts.findIndex((e) => e.id === (shownDial?.shown ?? ''))
            const rank = effortGlowRank(idx >= 0 ? idx : shownEfforts.length - 1, shownEfforts)
            return rank > 0 ? <EffortAmbientGlow rank={rank} /> : undefined
          })()}
          selects={shownSelects}
          toggles={shownToggles}
          onToggle={(id, on) => {
            if (!shownId) return
            const option = shownSwitchOpts.find((o) => o.id === id)
            if (!option) return
            if (viewingCurrent) curSwitchPicks.pick(option, on)
            else {
              setViewOverrides((all) => {
                const next = { ...(all[shownId] ?? {}), [option.id]: on }
                for (const peerId of peerSpeedOptionIds(option.id)) delete next[peerId]
                return { ...all, [shownId]: next }
              })
            }
          }}
          labels={{
            model: t('controls.model'),
            settings: t('controls.modelSettings'),
            speed: t('controls.speed'),
            quality: t('controls.quality'),
            cost: t('controls.cost'),
            varies: t('controls.varies'),
            moreModels: t('controls.moreModels'),
            searchModels: t('controls.searchModels'),
            noModels:
              firstRead?.error && !shownOptions && shownId
                ? t('agentPicker.readFailed', { agent: nameOf(shownId) })
                : t('controls.noModels'),
            noMatch: t('controls.noModelMatch'),
            choose: t('controls.chooseModel'),
            recent: t('controls.recentModels'),
          }}
        />
      </div>
    </AgentMarkHost.Provider>
  )
})

interface RailTooltipData {
  key: string
  l1: string
  harness?: string
  l2?: string
  l3?: string
}

/** Left rail of roles (optional) + agent marks, with gliding hover wash, viewed fill, in-use bar, and one gliding tooltip. */
function UnifiedRail({
  railRef,
  open,
  agents,
  viewed,
  current,
  switchLocked,
  lockedAgentId,
  hasRoles,
  activeRoleTitle,
  tags,
  hostId,
  hostProviders,
  hostProviderConfigs,
  onBackToMenu,
  onView,
  onFocusList,
  onEnter,
  onManage,
}: {
  railRef: React.RefObject<HTMLDivElement | null>
  open: boolean
  agents: readonly AgentStatus[]
  viewed: RailSlot
  current: AgentId | null
  switchLocked: boolean
  lockedAgentId: AgentId | null
  hasRoles: boolean
  activeRoleTitle: string | null
  tags: ReadonlyMap<AgentId, AgentTag | null>
  hostId: string | null
  hostProviders: readonly ModelProvider[]
  hostProviderConfigs: Partial<Record<AgentId, AgentProvidersConfig>>
  onBackToMenu?: () => void
  onView: (slot: RailSlot) => void
  onFocusList: () => boolean
  onEnter?: () => void
  onManage: () => void
}) {
  const { t } = useTranslation('composer')
  const { t: tSession } = useTranslation('session')

  const listRef = useRef<HTMLDivElement>(null)
  const selRef = useRef<HTMLSpanElement>(null)
  const hoverRef = useRef<HTMLSpanElement>(null)
  const barRef = useRef<HTMLSpanElement>(null)
  const tipRef = useRef<HTMLSpanElement>(null)

  const selShownRef = useRef(false)
  const hoverShownRef = useRef(false)
  const barShownRef = useRef(false)
  const tipShownRef = useRef(false)
  const tipTimerRef = useRef(0)

  const [tipData, setTipData] = useState<RailTooltipData | null>(null)
  const [tipVisible, setTipVisible] = useState(false)
  const [tipGlide, setTipGlide] = useState(false)
  const [railFade, setRailFade] = useState<'top' | 'bottom' | 'both' | undefined>(undefined)
  const [prevOpen, setPrevOpen] = useState(open)
  if (prevOpen !== open) {
    setPrevOpen(open)
    if (!open) setTipVisible(false)
  }
  const tipTargetElRef = useRef<HTMLElement | null>(null)

  const syncRailFade = useCallback(() => {
    const el = listRef.current
    if (!el) return
    if (el.scrollHeight - el.clientHeight <= 1) {
      setRailFade(undefined)
      return
    }
    const above = el.scrollTop > 1
    const below = el.scrollTop + el.clientHeight < el.scrollHeight - 1
    setRailFade(above && below ? 'both' : above ? 'top' : below ? 'bottom' : undefined)
  }, [])

  const scrollSlotIntoView = useCallback(
    (btn: HTMLElement) => {
      const container = listRef.current
      if (!container || container.scrollHeight - container.clientHeight <= 1) return
      const pad = 16
      const top = btn.offsetTop
      const bottom = top + btn.offsetHeight
      if (top < container.scrollTop + pad) {
        container.scrollTop = Math.max(0, top - pad)
      } else if (bottom > container.scrollTop + container.clientHeight - pad) {
        container.scrollTop = Math.min(
          container.scrollHeight - container.clientHeight,
          bottom - container.clientHeight + pad,
        )
      }
      syncRailFade()
    },
    [syncRailFade],
  )

  const hideHover = useCallback(() => {
    const el = hoverRef.current
    if (!el) return
    el.style.opacity = '0'
    hoverShownRef.current = false
  }, [])

  const showHover = useCallback((btn: HTMLElement) => {
    const el = hoverRef.current
    if (!el) return
    el.setAttribute('data-glide', String(hoverShownRef.current && !prefersReducedMotion()))
    el.style.transform = `translate(${btn.offsetLeft}px, ${btn.offsetTop}px)`
    el.style.width = `${btn.offsetWidth}px`
    el.style.height = `${btn.offsetHeight}px`
    el.style.opacity = '1'
    hoverShownRef.current = true
  }, [])

  const showTip = useCallback((btn: HTMLElement, data: RailTooltipData) => {
    window.clearTimeout(tipTimerRef.current)
    tipTargetElRef.current = btn
    if (tipShownRef.current) {
      setTipData(data)
      setTipGlide(true)
      setTipVisible(true)
    } else {
      tipTimerRef.current = window.setTimeout(() => {
        tipShownRef.current = true
        setTipData(data)
        setTipGlide(false)
        setTipVisible(true)
      }, 350)
    }
  }, [])

  const hideTip = useCallback(() => {
    window.clearTimeout(tipTimerRef.current)
    tipTimerRef.current = window.setTimeout(() => {
      tipShownRef.current = false
      setTipVisible(false)
    }, 80)
  }, [])

  const dismissTipNow = useCallback(() => {
    window.clearTimeout(tipTimerRef.current)
    tipShownRef.current = false
    setTipVisible(false)
  }, [])

  useEffect(() => () => window.clearTimeout(tipTimerRef.current), [])

  // Keep edge fade masks in sync when the rail resizes (e.g. short window caps popover height).
  useLayoutEffect(() => {
    const el = listRef.current
    if (!el || !open) return
    syncRailFade()
    const observer = new ResizeObserver(() => syncRailFade())
    observer.observe(el)
    return () => observer.disconnect()
  }, [open, hasRoles, agents.length, syncRailFade])

  // Reset transient hover/tooltip and glide-priming flags whenever the menu closes.
  useEffect(() => {
    if (open) return
    window.clearTimeout(tipTimerRef.current)
    selShownRef.current = false
    hoverShownRef.current = false
    barShownRef.current = false
    tipShownRef.current = false
    hideHover()
  }, [open, hideHover])

  // Position gliding viewed-tile fill and keep the viewed slot scrolled into view.
  useLayoutEffect(() => {
    const el = selRef.current
    const container = listRef.current
    if (!el || !container || !open) return
    const btn = container.querySelector<HTMLElement>(`[data-slot-id="${CSS.escape(viewed)}"]`)
    if (!btn) {
      el.style.opacity = '0'
      selShownRef.current = false
      return
    }
    scrollSlotIntoView(btn)
    el.setAttribute('data-glide', String(selShownRef.current && !prefersReducedMotion()))
    el.style.transform = `translate(${btn.offsetLeft}px, ${btn.offsetTop}px)`
    el.style.width = `${btn.offsetWidth}px`
    el.style.height = `${btn.offsetHeight}px`
    el.style.opacity = '1'
    selShownRef.current = true
  }, [open, viewed, hasRoles, agents.length, scrollSlotIntoView])

  // Position gliding in-use blue bar.
  useLayoutEffect(() => {
    const el = barRef.current
    const container = listRef.current
    if (!el || !container || !open) return
    const btn = current
      ? container.querySelector<HTMLElement>(`[data-slot-id="${CSS.escape(current)}"]`)
      : null
    if (!btn) {
      el.style.opacity = '0'
      barShownRef.current = false
      return
    }
    el.setAttribute('data-glide', String(barShownRef.current && !prefersReducedMotion()))
    el.style.transform = `translateY(${btn.offsetTop + (btn.offsetHeight - 14) / 2}px)`
    el.style.opacity = '1'
    barShownRef.current = true
  }, [open, current, hasRoles, agents.length])

  // Position the single gliding rail tooltip beside the hovered slot (flipping right if near left edge).
  useLayoutEffect(() => {
    const tip = tipRef.current
    const rail = railRef.current
    const btn = tipTargetElRef.current
    if (!tip || !rail || !btn || !tipVisible || !open) return
    const railBox = rail.getBoundingClientRect()
    const btnBox = btn.getBoundingClientRect()
    tip.setAttribute('data-side', railBox.left < 276 ? 'right' : 'left')
    tip.setAttribute('data-glide', String(tipGlide && !prefersReducedMotion()))
    const y = btnBox.top - railBox.top + btnBox.height / 2 - tip.offsetHeight / 2
    tip.style.transform = `translateY(${y}px)`
  }, [tipData, tipVisible, tipGlide, open, railRef])

  const enabledSlots = useMemo<RailSlot[]>(() => {
    const list: RailSlot[] = []
    if (hasRoles && !switchLocked) list.push(ROLES_SLOT)
    for (const a of agents) {
      if (switchLocked && a.id !== lockedAgentId) continue
      list.push(a.id)
    }
    return list
  }, [hasRoles, agents, switchLocked, lockedAgentId])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) =>
    railKeyDown(event, {
      slots: enabledSlots,
      viewed,
      onView: (id) => onView(id as RailSlot),
      onFocusList,
      onEnter,
      onBack: onBackToMenu,
    })

  const tooltipForAgent = (status: AgentStatus, disabled: boolean): RailTooltipData => {
    if (disabled) {
      return {
        key: `disabled:${status.id}`,
        l1: status.name,
        ...(status.name !== status.harnessName ? { harness: status.harnessName } : {}),
        l2: t('agentPicker.switchAfterTurn'),
      }
    }
    const row = agentPickerRow(status)
    const need = agentNeed(status)
    const tag = tags.get(status.id) ?? null
    const cfg = hostProviderConfigs[status.id]
    const officialDisabled =
      supportsModelProviders(status.harnessId) && cfg?.officialDisabled === true
    const usable = usableBoundProvidersFor(status.harnessId, cfg, hostProviders)
    const signedOut = need === 'sign-in' && usable.length === 0 && !officialDisabled
    const l2 = officialDisabled
      ? usable.length > 0
        ? usable.map((u) => u.provider.name).join(' · ')
        : (tag?.title ?? tag?.text)
      : signedOut
        ? usesModelProviders(status)
          ? tSession('newSession.picker.noProvider')
          : tSession('newSession.picker.notSignedIn')
        : [row.tier, row.account].filter(Boolean).join(' · ') || undefined
    const l3 = !signedOut && !officialDisabled && tag ? (tag.title ?? tag.text) : undefined
    return {
      key: `agent:${status.id}`,
      l1: status.name,
      ...(status.name !== status.harnessName ? { harness: status.harnessName } : {}),
      ...(l2 ? { l2 } : {}),
      ...(l3 ? { l3 } : {}),
    }
  }

  return (
    <div
      ref={railRef}
      className="kettu-agent-picker__rail"
      onPointerLeave={() => {
        hideHover()
        hideTip()
      }}
    >
      <span
        ref={tipRef}
        className="kettu-agent-picker__rtip"
        role="tooltip"
        aria-hidden={!tipVisible}
        data-shown={tipVisible ? '' : undefined}
        data-side="left"
      >
        {tipData && (
          <>
            <span className="kettu-agent-picker__tip-l1">
              {tipData.l1}
              {tipData.harness && (
                <span className="kettu-agent-picker__tip-harness">{tipData.harness}</span>
              )}
            </span>
            {tipData.l2 && <span className="kettu-agent-picker__tip-l2">{tipData.l2}</span>}
            {tipData.l3 && <span className="kettu-agent-picker__tip-l3">{tipData.l3}</span>}
          </>
        )}
      </span>
      <div
        ref={listRef}
        role="tablist"
        aria-orientation="vertical"
        aria-label={t('agentPicker.agents')}
        className="kettu-agent-picker__agents no-scrollbar"
        data-fade={railFade}
        onKeyDown={onKeyDown}
        onScroll={() => {
          syncRailFade()
          hideHover()
          dismissTipNow()
        }}
        onFocus={(e) => {
          const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-slot-id]')
          if (btn) scrollSlotIntoView(btn)
        }}
        onPointerLeave={hideHover}
      >
        <span ref={hoverRef} className="kettu-agent-picker__rail-hover" aria-hidden="true" />
        <span ref={selRef} className="kettu-agent-picker__rail-sel" aria-hidden="true" />
        <span ref={barRef} className="kettu-agent-picker__rail-bar" aria-hidden="true" />
        {onBackToMenu && (
          <>
            <button
              type="button"
              aria-label={t('mentions.browseFilesBack')}
              title={t('mentions.browseFilesBack')}
              className="kettu-agent-picker__agent"
              onPointerEnter={(e) => {
                if (e.pointerType !== 'mouse') return
                showHover(e.currentTarget)
                showTip(e.currentTarget, {
                  key: '__back_to_at__',
                  l1: t('mentions.browseFilesBack'),
                })
              }}
              onClick={() => {
                hideHover()
                onBackToMenu()
              }}
            >
              <Glyph icon={ArrowLeft01Icon} size={16} />
            </button>
            <span className="kettu-agent-picker__rail-sep" aria-hidden="true" />
          </>
        )}
        {hasRoles && (
          <>
            <button
              type="button"
              role="tab"
              data-slot-id={ROLES_SLOT}
              aria-selected={viewed === ROLES_SLOT}
              aria-disabled={switchLocked ? 'true' : undefined}
              tabIndex={viewed === ROLES_SLOT ? 0 : -1}
              aria-label={tSession('newSession.role.group')}
              className="kettu-agent-picker__agent"
              onPointerEnter={(e) => {
                if (e.pointerType !== 'mouse') return
                if (!switchLocked && viewed !== ROLES_SLOT) showHover(e.currentTarget)
                else hideHover()
                showTip(
                  e.currentTarget,
                  switchLocked
                    ? {
                        key: `disabled:${ROLES_SLOT}`,
                        l1: tSession('newSession.role.group'),
                        l2: t('agentPicker.switchAfterTurn'),
                      }
                    : {
                        key: ROLES_SLOT,
                        l1: tSession('newSession.role.group'),
                        ...(activeRoleTitle
                          ? { l2: t('agentPicker.roleActiveTooltip', { role: activeRoleTitle }) }
                          : {}),
                      },
                )
              }}
              onClick={() => {
                if (switchLocked) return
                hideHover()
                onView(ROLES_SLOT)
              }}
            >
              <Glyph icon={UserStar01Icon} size={18} />
              {activeRoleTitle && (
                <span
                  aria-hidden
                  className="kettu-agent-picker__alert kettu-agent-picker__alert--role"
                />
              )}
            </button>
            <span className="kettu-agent-picker__rail-sep" aria-hidden="true" />
          </>
        )}
        {agents.map((status) => {
          const tag = tags.get(status.id)
          const disabled = switchLocked && status.id !== lockedAgentId
          return (
            <button
              key={status.id}
              type="button"
              role="tab"
              data-slot-id={status.id}
              data-agent={status.id}
              aria-selected={status.id === viewed}
              aria-disabled={disabled ? 'true' : undefined}
              tabIndex={status.id === viewed ? 0 : -1}
              aria-label={status.name}
              data-current={status.id === current ? '' : undefined}
              className="kettu-agent-picker__agent"
              onPointerEnter={(e) => {
                if (e.pointerType !== 'mouse') return
                if (!disabled && status.id !== viewed) showHover(e.currentTarget)
                else hideHover()
                showTip(e.currentTarget, tooltipForAgent(status, disabled))
              }}
              onClick={() => {
                if (disabled) return
                hideHover()
                onView(status.id)
              }}
            >
              <AgentMark agent={status.id} size={18} hostId={hostId} />
              {tag && tag.tone !== 'muted' && (
                <span aria-hidden className="kettu-agent-picker__alert" data-tone={tag.tone} />
              )}
            </button>
          )
        })}
      </div>
      <button
        type="button"
        aria-label={viewed === ROLES_SLOT ? t('agentPicker.manageRoles') : t('agentPicker.manage')}
        className="kettu-agent-picker__agent kettu-agent-picker__manage"
        onPointerEnter={(e) => {
          if (e.pointerType !== 'mouse') return
          hideHover()
          showTip(e.currentTarget, {
            key: viewed === ROLES_SLOT ? '__manage_roles__' : '__manage__',
            l1: viewed === ROLES_SLOT ? t('agentPicker.manageRoles') : t('agentPicker.manage'),
          })
        }}
        onClick={onManage}
      >
        <SettingsGlyph />
      </button>
    </div>
  )
}
