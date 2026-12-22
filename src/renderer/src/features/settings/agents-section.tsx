// Settings > Agents: the agents a user picks to work with, each a harness with a configuration
// folder and a name, with its account, sign-in, API key, usage and configuration. Installs and
// updates are Settings > Harnesses'.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Add01Icon,
  Alert02Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  ComputerTerminal01Icon,
  DragDropVerticalIcon,
  Edit02Icon,
  Exchange01Icon,
  FolderOpenIcon,
  Link01Icon,
  RefreshIcon,
  Shield01Icon,
  SquareLock02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { useShallow } from 'zustand/react/shallow'
import type { AgentAccount, AgentStatus, AgyFolderProbe } from '@shared/agent-host'
import {
  addAgentPartialFailureMessageKey,
  INITIAL_ADD_AGENT_FLOW_STATE,
  rollbackAddAgentCheckpoint,
  runAddAgentFlow,
  type AddAgentFlowState,
  type AddAgentPlan,
} from '@shared/add-agent-flow'
import {
  formatProviderBalance,
  isProviderKeyQuota,
  resolveProviderRoute,
  supportsModelProviders,
} from '@shared/agent-providers'
import {
  CODEBUDDY_SITES,
  isFullAccessMode,
  isUnrestrictedSandboxMode,
  KEY_ONLY_ADDED_HARNESSES,
  reorderAgentOrder,
  signsInWithKeyOnly,
  sortAgentIds,
  takesClaudeSettings,
  takesCodebuddySettings,
  takesOptionalPermissionModes,
  takesStartMode,
  type CodebuddySite,
} from '@shared/agents'
import { sortAgentsForSettingsList } from '@shared/agent-availability'
import { summarizeAgentPlanLimits } from '@shared/plan-limits'
import { providerModelsCleared } from '@shared/providers'
import {
  AGENT_COLORS,
  AGENT_NAME_CHARS,
  agentColor,
  checkCustomProxyUrl,
  DEFAULT_SETTINGS,
  isAgentColor,
  piPermissionModesEnabled,
  type AgentColor,
  type AgentProxyMode,
  type AgentProxySettings,
} from '@shared/settings'
import { redactProxyCredentials } from '@shared/settings-catalog'
import { MULTI_AGENT_HARNESSES, type AgentId, type HarnessId } from '@shared/thread'
import { AgentMark, AgentTile } from '@renderer/components/agents/agent-mark'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { joinPlanTier } from '@renderer/features/account/model'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Dialog, DialogClose, DialogDescription, DialogTitle } from '@renderer/components/ui/dialog'
import { DialogLedger, DialogNote, DialogOption } from '@renderer/components/ui/dialog-parts'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { RadioGroup, RadioGroupItem } from '@renderer/components/ui/radio-group'
import { AgentStateLine } from '@renderer/features/agents/agent-state'
import { programCopy } from '@renderer/features/agents/harness-problem'
import {
  readiness,
  usesModelProviders,
  type AgentReadiness,
} from '@renderer/features/agents/readiness'
import { signInTerminal } from '@renderer/features/agents/sign-in-terminal'
import { exhaustedSecondaryText } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { newestLimits } from '@renderer/lib/plan-readings'
import { isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { SortableGroup, SortableList } from '@renderer/features/sidebar/sortable-list'
import { clearFirstRead, readFirstOptions } from '@renderer/features/session/new-session/prepared'
import {
  optionsFailed,
  optionsLoaded,
  optionsOn,
  readHostAgentOptions,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { orderSignInMethods, resolveSignInRecovery } from '@shared/sign-in-recovery'
import {
  addableHarnesses,
  cancelAgentSignIn,
  clearAgentCredentials,
  signInAgent,
  usePlanReadings,
  useSignInPage,
  type AgentsStoreHook,
} from '@renderer/stores/agents'
import {
  setAgentOfficialDisabled,
  setAgentProviderConfig,
  usableBoundProvidersFor,
  useAgentProviderConfig,
  officialSourceOff,
  useHostModelProviders,
  type HostProviderState,
} from '@renderer/stores/agent-providers'
import { hostWslDistroById, useHostPlatformsStore } from '@renderer/stores/host-platforms'
import { useHostScope } from '@renderer/stores/host-scope'
import { ensureProtocolBridge } from '@renderer/stores/protocol-bridge'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import {
  openAgentSettings,
  openHarnessSettings,
  openMarketplace,
  resetNewSessionDefaultAgent,
} from '@renderer/stores/view'
import {
  Fact,
  ListMeter,
  MovedAccountsNotice,
  ProblemFixButton,
  SignInNotice,
  UsageGroup,
  WithCode,
} from './agent-parts'
import { AgentProviders, ModelProviders, ProviderBalances } from './agent-providers'
import { AgentModelProvidersSection } from './agent-model-providers'
import { enabledModelsCount, formatNameList } from './providers/helpers'
import { ProviderStatusDot } from './providers/providers-rows'
import {
  currentLimits,
  FOLLOW_AGENT,
  harnessVersion,
  startModeView,
  useAction,
  useAgentOptionsRead,
  useAgentReads,
  useHasOtherAgents,
  VENDORS,
} from './agent-helpers'
import {
  CommandLine,
  ControlError,
  DangerButton,
  IconAction,
  LoadingDots,
  PathText,
  Pill,
  Segmented,
  SetButton,
  SetInput,
  SettingSelect,
  SettingSwitch,
  Skel,
} from './controls'
import { useAddAgentRequest, type AddAgentRequest } from './add-agent-request'
import { AntigravityLoginDialog } from './antigravity-login-dialog'
import { consumePendingAgyLogin, requestAgyLoginDialog } from './antigravity-login-state'
import { AgentCapabilitiesGroup } from './agent-capabilities'
import { AgentProxyRow } from './agent-proxy-row'
import { ClaudeSettingsRows } from './claude-settings-rows'
import { CodebuddySettingsRows } from './codebuddy-settings-rows'
import { FavoriteModelsGroup } from './favorite-models'
import { PlaceRow } from './places'
import {
  Choice,
  DIALOG_FIELD,
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from './settings-dialog'
import {
  BlockLine,
  EmptyRow,
  GroupLabel,
  ItemPageHeader,
  ItemRow,
  RowFrame,
  RowGroup,
  RowLine,
  RowShell,
  RowText,
  PendingItemRow,
} from './rows'
import { entryText, type RowDef } from './model'
import { useApply } from './use-apply'

/** How long the dialog waits for the host to list an agent it just added, before giving up. */
const ADDED_WAIT_MS = 10_000

/** Resolves once the host lists the agent, which follows the settings change that added it. */
function listed(agents: AgentsStoreHook, agentId: AgentId): Promise<void> {
  return new Promise((resolve, reject) => {
    const known = agents.getState().byId[agentId]
    if (known && known.registered !== false) return resolve()
    const timer = setTimeout(() => {
      stop()
      reject(new Error(`${agentId} did not appear`))
    }, ADDED_WAIT_MS)
    const stop = agents.subscribe((state) => {
      const status = state.byId[agentId]
      if (!status || status.registered === false) return
      clearTimeout(timer)
      stop()
      resolve()
    })
  })
}

function useAddable(): AgentStatus[] {
  const { useAgentsStore } = useHostScope()
  return useAgentsStore(useShallow((s) => addableHarnesses(s.order, s.byId)))
}

/**
 * What the account line says. A missing program or a failed start comes first. An email is shown
 * as itself; an account without one is named by how it signs in or its plan, and an agent that
 * signs in to each provider itself by those providers. Null when Kettu knows none of these.
 */
function accountIdentity(
  status: AgentStatus,
  account: AgentAccount | null,
  ready: AgentReadiness,
  reading: boolean,
  text: (
    key: 'agents.needsSignInLine' | 'agents.needsProviderLine' | 'agents.readingAccount',
  ) => string,
): { tone: 'clear' | 'quiet' | 'failed'; text: string } | null {
  if (ready.kind === 'failed') return { tone: 'failed', text: ready.message }
  if (ready.kind === 'missing') return { tone: 'clear', text: ready.message }
  const email = account?.email?.trim()
  if (email) return { tone: 'clear', text: email }
  const label = account?.label.trim()
  if (label) return { tone: 'clear', text: joinPlanTier(label, account?.tier) }
  if (ready.kind === 'sign-in') {
    return {
      tone: 'quiet',
      text: text(
        usesModelProviders(status) ? 'agents.needsProviderLine' : 'agents.needsSignInLine',
      ),
    }
  }
  const providers = status.modelProviders?.map((provider) => provider.id) ?? []
  if (providers.length > 0) return { tone: 'clear', text: providers.join(' · ') }
  if (reading && status.capabilities.account)
    return { tone: 'quiet', text: text('agents.readingAccount') }
  return null
}

/** The line of an agent on model providers alone when none of them can be named. */
function sourcesLine(sources: Pick<HostProviderState, 'loaded' | 'error'>) {
  if (sources.loaded) return 'agents.modelProviders.noSourcesLine'
  return sources.error ? 'agents.modelProviders.readFailed.title' : 'agents.modelProviders.reading'
}

/** Subscribes to a single agent's status only while the Agents list row is mounted. */
export function AgentListItemById({
  agentId,
  dragHandleRef,
  canReorder,
  onKeyDown,
}: {
  agentId: AgentStatus['id']
  dragHandleRef?: (element: Element | null) => void
  canReorder?: boolean
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
}) {
  const { useAgentsStore } = useHostScope()
  const status = useAgentsStore((s) => s.byId[agentId])
  return status ? (
    <AgentListItem
      status={status}
      dragHandleRef={dragHandleRef}
      canReorder={canReorder}
      onKeyDown={onKeyDown}
    />
  ) : null
}

/** One agent in the list: its name, then its account and plan, and its plan usage at the end. */
export function AgentListItem({
  status,
  dragHandleRef,
  canReorder = false,
  onKeyDown,
}: {
  status: AgentStatus
  dragHandleRef?: (element: Element | null) => void
  canReorder?: boolean
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
}) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const sources = useAgentProviderConfig(hostId, status.id)
  const { providers: hostProviders, config: providerConfig } = sources
  const dot = useScopedDot(status)
  const hasOthers = useHasOtherAgents(status)
  const now = useNow()
  const ready = readiness(status)
  const officialDisabled = officialSourceOff(sources, status)
  const usableProviders = officialDisabled
    ? usableBoundProvidersFor(status.harnessId, providerConfig, hostProviders)
    : []
  const reading = useAgentReads(status, { skipAccount: officialDisabled })
  const account = status.account?.kind === 'none' ? null : status.account
  const planReadings = usePlanReadings()
  const limits = officialDisabled ? [] : currentLimits(newestLimits(planReadings, status), now)
  const limitSummary = summarizeAgentPlanLimits(limits, {
    harnessId: status.harnessId,
    now,
  })
  const off = status.disabled === true
  const identity = accountIdentity(status, account, ready, reading, (key) => t(key))
  const blocked = ready.kind === 'missing' || ready.kind === 'failed'
  const email = account?.email?.trim() ?? ''
  const label = account?.label.trim() ?? ''
  // The plan follows the email; without one, the plan or sign-in method is the account itself.
  const plan = !blocked && email && label ? joinPlanTier(label, account?.tier) : ''
  const line =
    officialDisabled && !blocked
      ? usableProviders.length > 0
        ? t('agents.modelProviders.onlyApiLine', {
            names: formatNameList(usableProviders.map((u) => u.provider.name)),
          })
        : t(sourcesLine(sources))
      : [identity?.text, plan].filter(Boolean).join(' · ')
  const secondaryNote =
    !off && !officialDisabled && ready.kind !== 'sign-in' && !limitSummary.primaryReached
      ? exhaustedSecondaryText(limitSummary.exhaustedSecondary)
      : null
  const end: ReactNode = officialDisabled ? (
    sources.loaded && usableProviders.length === 0 && !blocked ? (
      <Pill tone="attention">{t('agents.modelProviders.noSourcesPill')}</Pill>
    ) : null
  ) : ready.kind === 'sign-in' ? (
    <Pill tone="attention">
      {t(usesModelProviders(status) ? 'agents.addProviderPill' : 'agents.signInPill')}
    </Pill>
  ) : limitSummary.primary ? (
    <ListMeter limits={limits} harnessId={status.harnessId} now={now} />
  ) : status.capabilities.reports ? (
    <ListMeter limits={[]} harnessId={status.harnessId} now={now} reading={reading} />
  ) : null
  const moveLabel = t('agents.order.move', { name: status.name })
  const lead =
    dragHandleRef !== undefined ? (
      <span className="k-agent-sort-lead">
        {canReorder ? (
          <button
            ref={dragHandleRef}
            type="button"
            className="k-agent-sort-handle"
            data-agent-sort-handle={status.id}
            aria-label={moveLabel}
            aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
            title={moveLabel}
            onClick={(event) => event.stopPropagation()}
          >
            <Icon icon={DragDropVerticalIcon} size={12} />
          </button>
        ) : null}
      </span>
    ) : undefined
  return (
    <ItemRow
      item={status.id}
      label={status.name}
      lead={lead}
      className={dragHandleRef !== undefined ? 'k-item--sortable' : undefined}
      onOpen={() => openAgentSettings(status.id)}
      onKeyDown={onKeyDown}
      tile={
        <span className={cn('k-agent-mark', off && 'k-off')}>
          <AgentTile agent={status.id} size={32} dot={dot} />
        </span>
      }
      name={
        <>
          <span className="k-name">{status.name}</span>
          {status.isDefault && hasOthers && <Pill>{t('agents.default')}</Pill>}
          {off && <Pill>{t('agents.turnedOff')}</Pill>}
        </>
      }
      right={off ? null : end}
    >
      {line && (
        <small title={line} className={identity?.tone === 'failed' ? 'k-error' : undefined}>
          {line}
        </small>
      )}
      {secondaryNote && (
        <small title={secondaryNote} className="k-pool-note">
          {secondaryNote}
        </small>
      )}
    </ItemRow>
  )
}

/**
 * Settings > Agents list card: drag handles (visible on hover/focus) and Alt+Up/Down keyboard
 * reordering persisted per host in `agentOrder`.
 */
export function AgentsSortableCard({ rows }: { rows: RowDef[] }) {
  const { hostId, useAgentsStore, useSettingsStore } = useHostScope()
  const storedOrder = useSettingsStore((s) => s.settings.agentOrder)
  const [apply, error] = useApply()
  const cardRef = useRef<HTMLDivElement>(null)
  const pendingFocusRef = useRef<{ agentId: AgentId; control: 'handle' | 'row' } | null>(null)
  const [sent, setSent] = useState<{
    hostId: string | null
    over: readonly AgentId[]
    next: AgentId[]
  } | null>(null)
  const activeOrder =
    sent && sent.hostId === hostId && sent.over === storedOrder ? sent.next : storedOrder

  // Encode row id + disabled state as a primitive string so Zustand's snapshot comparison
  // remains stable (returning freshly allocated objects inside `useShallow` loops infinitely).
  const statusMetaKey = useAgentsStore((s) =>
    rows
      .map((row) => `${row.id}\0${s.byId[row.id as AgentId]?.disabled === true ? '1' : '0'}`)
      .join('\n'),
  )

  const orderedItems = useMemo(() => {
    const entries = statusMetaKey
      ? statusMetaKey.split('\n').map((line) => {
          const sep = line.indexOf('\0')
          const id = line.slice(0, sep) as AgentId
          return { id, disabled: line.slice(sep + 1) === '1' }
        })
      : []
    const disabledById = new Map(entries.map((item) => [item.id, item.disabled]))
    const sortedIds = sortAgentIds(
      entries.map((item) => item.id),
      activeOrder,
    )
    return sortAgentsForSettingsList(
      sortedIds.map((id) => ({ id, disabled: disabledById.get(id) === true })),
    )
  }, [statusMetaKey, activeOrder])

  const enabledCount = orderedItems.reduce((count, item) => count + (item.disabled ? 0 : 1), 0)
  const disabledCount = orderedItems.length - enabledCount
  const showLeadingGutter = enabledCount > 1 || disabledCount > 1

  const orderedRef = useRef(orderedItems)
  const activeOrderRef = useRef(activeOrder)
  const storedOrderRef = useRef(storedOrder)
  useLayoutEffect(() => {
    orderedRef.current = orderedItems
    activeOrderRef.current = activeOrder
    storedOrderRef.current = storedOrder
  }, [orderedItems, activeOrder, storedOrder])

  useLayoutEffect(() => {
    const target = pendingFocusRef.current
    if (!target) return
    pendingFocusRef.current = null
    const container = cardRef.current
    if (!container) return
    const selector =
      target.control === 'handle'
        ? `[data-agent-sort-handle="${CSS.escape(target.agentId)}"]`
        : `[data-item-row="${CSS.escape(target.agentId)}"]`
    container.querySelector<HTMLElement>(selector)?.focus()
  }, [orderedItems])

  const commitMove = useCallback(
    (
      from: number,
      to: number,
      focusTarget?: { agentId: AgentId; control: 'handle' | 'row' },
    ): boolean => {
      const nextOrder = reorderAgentOrder({
        visible: orderedRef.current,
        from,
        to,
        currentOrder: activeOrderRef.current,
      })
      if (!nextOrder) return false
      const over = storedOrderRef.current
      if (focusTarget) pendingFocusRef.current = focusTarget
      setSent({ hostId, over, next: nextOrder })
      void apply({ agentOrder: nextOrder }).then((ok) => {
        if (!ok) {
          setSent((prev) => (prev?.next === nextOrder ? null : prev))
        }
      })
      return true
    },
    [apply, hostId],
  )

  const handleDragMove = useCallback(
    (from: number, to: number) => {
      commitMove(from, to)
    },
    [commitMove],
  )

  const handleRowKeyDown = useCallback(
    (index: number, agentId: AgentId, event: KeyboardEvent<HTMLDivElement>) => {
      if (
        !event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.nativeEvent.isComposing ||
        (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
      ) {
        return
      }
      const to = index + (event.key === 'ArrowUp' ? -1 : 1)
      const targetEl = event.target as HTMLElement | null
      const control = targetEl?.closest('[data-agent-sort-handle]') ? 'handle' : 'row'
      if (commitMove(index, to, { agentId, control })) {
        event.preventDefault()
        event.stopPropagation()
      }
    },
    [commitMove],
  )

  return (
    <>
      <RowGroup ref={cardRef} rowId="agent-order">
        <SortableList className="k-sort-rows" onMove={handleDragMove}>
          {orderedItems.map((item, index) => {
            const partitionSize = item.disabled ? disabledCount : enabledCount
            const canReorder = partitionSize > 1
            return (
              <SortableGroup
                key={item.id}
                id={item.id}
                index={index}
                disabled={!canReorder}
                className="k-sort-row k-agent-sort-row"
              >
                {(handleRef) => (
                  <RowShell id={item.id}>
                    <AgentListItemById
                      agentId={item.id}
                      dragHandleRef={showLeadingGutter ? handleRef : undefined}
                      canReorder={canReorder}
                      onKeyDown={
                        canReorder ? (event) => handleRowKeyDown(index, item.id, event) : undefined
                      }
                    />
                  </RowShell>
                )}
              </SortableGroup>
            )
          })}
        </SortableList>
      </RowGroup>
      {error && (
        <p role="alert" className="ui-sg-hint k-error" data-wrap="">
          {error}
        </p>
      )}
    </>
  )
}

/** The list's own action: add an agent. */
export function AgentsGroupActions() {
  return <AddAgentButton primary />
}

/** Adding stays discoverable before the first harness is installed. */
function AddAgentButton({ primary = false }: { primary?: boolean }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const addable = useAddable()
  const request = useAddAgentRequest((s) => (s.request?.hostId === hostId ? s.request : null))
  const [preset, setPreset] = useState<AddAgentRequest | null>(null)
  if (request && request !== preset) {
    setPreset(request)
    setOpen(true)
  }
  // Taken over above, so the list does not open the dialog again when it next shows.
  useEffect(() => {
    if (request) useAddAgentRequest.setState({ request: null })
  }, [request])
  const onOpenChange = (next: boolean): void => {
    setOpen(next)
    if (!next) setPreset(null)
  }
  const add = (): void => {
    if (addable.length === 0) openHarnessSettings(null)
    else setOpen(true)
  }
  return (
    <>
      <SetButton
        ref={trigger}
        variant={primary ? 'primary' : 'ghost'}
        icon={<Icon icon={Add01Icon} size={14} />}
        onClick={add}
      >
        {t('agents.add.button')}
      </SetButton>
      <AddAgentDialog
        open={open}
        onOpenChange={onOpenChange}
        harnesses={addable}
        preset={preset}
        finalFocus={trigger}
      />
    </>
  )
}

export function NoAgents() {
  const { t } = useTranslation(['settings', 'common'])
  const addable = useAddable()
  const { useAgentsStore } = useHostScope()
  const loaded = useAgentsStore((s) => s.loaded)
  const loadError = useAgentsStore((s) => s.loadError)
  // A host that has not listed its agents yet may well have some.
  if (!loaded && loadError === null) return <PendingItemRow label={t('agents.readingList')} />
  if (!loaded) {
    return (
      <EmptyRow
        title={t('agents.listUnread')}
        hint={loadError}
        action={
          <SetButton
            onClick={() => {
              // The row shows why it failed again.
              void useAgentsStore
                .getState()
                .refresh()
                .catch(() => {})
            }}
          >
            {t('common:actions.retry')}
          </SetButton>
        }
      />
    )
  }
  return (
    <EmptyRow
      title={t('agents.empty.title')}
      hint={t(addable.length > 0 ? 'agents.empty.installed' : 'agents.empty.description')}
      action={<AddAgentButton primary />}
    />
  )
}

/** Under the list: installation and registration are separate choices. */
export function AgentsFooter() {
  const { t } = useTranslation('settings')
  return (
    <p className="ui-sg-hint">
      {t('agents.footerBefore')}
      <button type="button" onClick={() => openHarnessSettings(null)} className="k-link">
        {t('sections.harnesses')}
      </button>
      {t('agents.footerAfter')}
      <span className="block">{t('agents.registrationNote')}</span>
    </p>
  )
}

type Login = 'terminal' | 'api-key'
type AgyConfigMode = 'isolated' | 'shared'

function agySlugPreview(rawName: string): string {
  const slug = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return `~/.kettu/agents/antigravity~${slug || 'account'}`
}

/**
 * Adding an agent: its harness, its name and accent dot, its folder (managed or existing), and
 * how it signs in. Follows the finalized B+ layout for Antigravity multi-account isolation.
 */
function AddAgentDialog({
  open,
  onOpenChange,
  harnesses,
  preset,
  finalFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  harnesses: AgentStatus[]
  /** Fills the form in for a separate agent of a harness; null for an empty one. */
  preset: AddAgentRequest | null
  /** Takes focus on close: the dialog's autofocused field is taken for the opener otherwise. */
  finalFocus: RefObject<HTMLElement | null>
}) {
  const { api, hostId, request, useAgentsStore, useSettingsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [harness, setHarness] = useState<HarnessId>(harnesses[0]?.harnessId ?? 'claude-code')
  const [name, setName] = useState('')
  const [pickedColor, setPickedColor] = useState<AgentColor>('teal')
  const [colorTouched, setColorTouched] = useState(false)
  const [folder, setFolder] = useState<'default' | 'new' | 'existing'>('default')
  const [picked, setPicked] = useState<string | null>(null)
  const [login, setLogin] = useState<Login>('terminal')
  const [site, setSite] = useState<CodebuddySite>('international')
  const [key, setKey] = useState<KeyValue>({ key: '' })
  const [agyConfigMode, setAgyConfigMode] = useState<AgyConfigMode>('isolated')
  const [proxyMode, setProxyMode] = useState<AgentProxyMode>('follow')
  const [proxyUrl, setProxyUrl] = useState('')
  const [proxyNoProxy, setProxyNoProxy] = useState('')
  const [proxyTouched, setProxyTouched] = useState(false)
  const [folderProbe, setFolderProbe] = useState<AgyFolderProbe | null>(null)
  const [probingFolder, setProbingFolder] = useState(false)
  const [officialEnabled, setOfficialEnabled] = useState(true)
  const [selectedProviderIds, setSelectedProviderIds] = useState<string[]>([])
  const [flowState, setFlowState] = useState<AddAgentFlowState>(INITIAL_ADD_AGENT_FLOW_STATE)
  const [busy, setBusy] = useState(false)
  const [rollingBack, setRollingBack] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const folderProbeSeq = useRef(0)
  const activeTokenRef = useRef({ active: true })
  const flowStateRef = useRef<AddAgentFlowState>(INITIAL_ADD_AGENT_FLOW_STATE)
  const busyRef = useRef(false)
  const rollingBackRef = useRef(false)
  const hostSources = useHostModelProviders(hostId)
  const { providers: hostProviders } = hostSources
  const globalProxy = useSettingsStore((s) => s.settings.proxy ?? DEFAULT_SETTINGS.proxy)
  const checkpoint = flowState.checkpoint
  const hasPartialFailure = checkpoint !== null && flowState.lastErrorPhase !== null
  const creationLocked = checkpoint !== null
  const lockedIdentity = checkpoint?.identity ?? null
  const lockedHarnessStatus = useAgentsStore((s) =>
    lockedIdentity ? s.byId[lockedIdentity.harnessId] : undefined,
  )
  const createdAgentStatus = useAgentsStore((s) =>
    checkpoint ? s.byId[checkpoint.agentId] : undefined,
  )
  const canOpenCreated = Boolean(
    checkpoint && createdAgentStatus && createdAgentStatus.registered !== false,
  )
  const chosen = lockedIdentity
    ? (harnesses.find((h) => h.harnessId === lockedIdentity.harnessId) ??
      lockedHarnessStatus ??
      harnesses[0])
    : (harnesses.find((h) => h.harnessId === harness) ?? harnesses[0])
  const harnessOptions =
    chosen && !harnesses.some((h) => h.harnessId === chosen.harnessId)
      ? [chosen, ...harnesses]
      : harnesses
  const canUseDefault = lockedIdentity ? lockedIdentity.useDefault : chosen?.registered === false
  const multiple = !!chosen && MULTI_AGENT_HARNESSES.includes(chosen.harnessId)
  const selectedFolder = lockedIdentity
    ? lockedIdentity.folder
    : folder === 'default' && !canUseDefault
      ? 'new'
      : folder
  const useDefault = lockedIdentity ? lockedIdentity.useDefault : selectedFolder === 'default'
  const isAddedAgy = !useDefault && chosen?.harnessId === 'antigravity'
  const agyTooOld = isAddedAgy && !!chosen?.isolation && !chosen.isolation.supported
  const existingFolderPath = lockedIdentity ? lockedIdentity.existingFolder : picked
  const existingHasUsableToken =
    isAddedAgy &&
    selectedFolder === 'existing' &&
    existingFolderPath !== null &&
    folderProbe?.usable === true
  const trimmed = lockedIdentity
    ? lockedIdentity.name
    : useDefault
      ? (chosen?.harnessName ?? '')
      : name.trim()
  const tooLong = [...trimmed].length > AGENT_NAME_CHARS
  const supportsProviders = !!chosen && supportsModelProviders(chosen.harnessId)
  const usableSelectedProviderIds = supportsProviders
    ? selectedProviderIds.filter((providerId) => {
        const provider = hostProviders.find((p) => p.id === providerId)
        return (
          provider !== undefined &&
          resolveProviderRoute(chosen.harnessId, provider, null).kind !== 'unavailable'
        )
      })
    : []
  const deepseekSkipApiKey =
    chosen?.harnessId === 'deepseek' && (!officialEnabled || usableSelectedProviderIds.length > 0)
  // An added agent of such a harness has no other sign-in, and picks the site its key is from.
  const keyOnly = !useDefault && !!chosen && KEY_ONLY_ADDED_HARNESSES.includes(chosen.harnessId)
  // A harness Kettu hands no key to, such as Google Antigravity, signs in on the agent's page.
  const takesKey = !!chosen?.apiKey
  const loginMode: Login = keyOnly ? 'api-key' : takesKey ? login : 'terminal'
  const showLoginField =
    !useDefault && (takesKey || keyOnly) && (!supportsProviders || officialEnabled)
  const trimmedProxyUrl = proxyUrl.trim()
  const proxyUrlIssue = proxyMode === 'custom' ? checkCustomProxyUrl(trimmedProxyUrl) : null
  const shownProxyIssue =
    proxyUrlIssue === 'socks-credentials'
      ? 'socks-credentials'
      : proxyTouched
        ? proxyUrlIssue
        : null
  const valid =
    !!chosen &&
    !agyTooOld &&
    trimmed.length > 0 &&
    !tooLong &&
    (useDefault || multiple) &&
    (selectedFolder !== 'existing' || existingFolderPath !== null) &&
    (useDefault ||
      !showLoginField ||
      loginMode === 'terminal' ||
      deepseekSkipApiKey ||
      key.key.trim().length > 0) &&
    (proxyMode !== 'custom' || proxyUrlIssue === null)

  const resetFormState = (): void => {
    setName('')
    setPickedColor('teal')
    setColorTouched(false)
    setFolder('default')
    setPicked(null)
    setLogin('terminal')
    setSite('international')
    setKey({ key: '' })
    setAgyConfigMode('isolated')
    setProxyMode('follow')
    setProxyUrl('')
    setProxyNoProxy('')
    setProxyTouched(false)
    setFolderProbe(null)
    setProbingFolder(false)
    setOfficialEnabled(true)
    setSelectedProviderIds([])
    setFlowState(INITIAL_ADD_AGENT_FLOW_STATE)
    setRollingBack(false)
    setError(null)
    setBusy(false)
  }

  const hostScopeKey = hostId ?? '__local__'
  const scopeKey = `${open ? 'open' : 'closed'}:${hostScopeKey}`
  const [seenScopeKey, setSeenScopeKey] = useState(`closed:${hostScopeKey}`)
  const ofPreset = useAgentsStore((s) =>
    preset ? s.order.filter((id) => s.byId[id]?.harnessId === preset.harnessId).length : 0,
  )
  if (seenScopeKey !== scopeKey) {
    setSeenScopeKey(scopeKey)
    const prevHostKey = seenScopeKey.slice(seenScopeKey.indexOf(':') + 1)
    if (!open || prevHostKey !== hostScopeKey) {
      resetFormState()
    }
    const presetHarness = harnesses.find((h) => h.harnessId === preset?.harnessId)
    if (open && presetHarness) {
      setHarness(presetHarness.harnessId)
      setName(`${presetHarness.harnessName} ${ofPreset + 1}`)
      setFolder('new')
      setAgyConfigMode('shared')
    }
  }

  useEffect(() => {
    const token = { active: true }
    activeTokenRef.current.active = false
    activeTokenRef.current = token
    flowStateRef.current = INITIAL_ADD_AGENT_FLOW_STATE
    busyRef.current = false
    rollingBackRef.current = false
    return () => {
      token.active = false
    }
  }, [open, hostId])

  const updateFlowState = (next: AddAgentFlowState): void => {
    flowStateRef.current = next
    setFlowState(next)
  }

  const runFolderProbe = (folderPath: string): void => {
    const token = activeTokenRef.current
    const seq = ++folderProbeSeq.current
    setFolderProbe(null)
    setProbingFolder(true)
    void request('agents.probeAgyFolder', { folder: folderPath })
      .then((result) => {
        if (token.active && folderProbeSeq.current === seq) setFolderProbe(result)
      })
      .catch(() => {
        if (token.active && folderProbeSeq.current === seq) setFolderProbe(null)
      })
      .finally(() => {
        if (token.active && folderProbeSeq.current === seq) setProbingFolder(false)
      })
  }

  const reset = (): void => {
    activeTokenRef.current.active = false
    activeTokenRef.current = { active: true }
    folderProbeSeq.current++
    flowStateRef.current = INITIAL_ADD_AGENT_FLOW_STATE
    busyRef.current = false
    rollingBackRef.current = false
    resetFormState()
  }

  const toggleProviderSelection = (providerId: string, nextOn: boolean): void => {
    setSelectedProviderIds((prev) => {
      if (nextOn) return prev.includes(providerId) ? prev : [...prev, providerId]
      return prev.filter((id) => id !== providerId)
    })
  }

  const pick = async (): Promise<void> => {
    if (creationLocked || busyRef.current || rollingBackRef.current) return
    const token = activeTokenRef.current
    try {
      const path = await api.dialogs.chooseAgentFolder()
      if (!token.active || flowStateRef.current.checkpoint !== null) return
      if (path) {
        setPicked(path)
        setFolder('existing')
        if (chosen?.harnessId === 'antigravity') runFolderProbe(path)
      }
    } catch (e) {
      if (token.active) setError(errorMessage(e))
    }
  }

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!valid || busyRef.current || rollingBackRef.current || !chosen) return
    const token = activeTokenRef.current
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      const agentProxy: AgentProxySettings | null =
        proxyMode === 'direct'
          ? { mode: 'direct' }
          : proxyMode === 'custom'
            ? { mode: 'custom', url: trimmedProxyUrl, noProxy: proxyNoProxy.trim() }
            : null
      const identity = lockedIdentity ?? {
        hostId,
        harnessId: chosen.harnessId,
        useDefault,
        name: trimmed,
        folder: selectedFolder,
        existingFolder: selectedFolder === 'existing' ? picked : null,
        agySharedConfig: isAddedAgy && agyConfigMode === 'shared',
      }
      const plan: AddAgentPlan = {
        identity,
        config: {
          agentProxy,
          color: !identity.useDefault && colorTouched ? pickedColor : null,
          supportsProviders,
          selectedProviderIds: usableSelectedProviderIds,
          officialEnabled,
          codebuddySite: keyOnly ? site : null,
          apiKey:
            !identity.useDefault &&
            showLoginField &&
            loginMode === 'api-key' &&
            key.key.trim().length > 0
              ? key.key.trim()
              : null,
        },
      }
      const outcome = await runAddAgentFlow(flowStateRef.current, plan, {
        addAgent: ({ harnessId, name: agentLabel, folder: targetFolder, sharedConfig }) =>
          api.settings.addAgent(
            harnessId,
            agentLabel,
            targetFolder,
            sharedConfig !== undefined ? { sharedConfig } : undefined,
          ),
        enableDefaultAgent: (harnessId, proxy) =>
          useSettingsStore.getState().update({
            agents: { [harnessId]: { enabled: true, hidden: false } },
            ...(proxy ? { agentProxies: { [harnessId]: proxy } } : {}),
          }),
        setAgentProxy: (agentId, proxy) =>
          useSettingsStore.getState().update({
            agentProxies: { [agentId]: proxy },
          }),
        setAgentColor: (agentId, color) => api.settings.setAgentColor(agentId, color),
        waitForListed: (agentId) => listed(useAgentsStore, agentId),
        bindProviders: async (agentId, providerIds) => {
          const nextCfg = await request('agentProviders.setSelected', {
            agentId,
            selections: providerIds.map((providerId) => ({ providerId })),
          })
          setAgentProviderConfig(hostId, agentId, nextCfg)
          const needsBridge = providerIds.some((providerId) => {
            const provider = hostProviders.find((p) => p.id === providerId)
            if (!provider) return false
            const binding = nextCfg.bindings.find((b) => b.providerId === providerId) ?? null
            return resolveProviderRoute(identity.harnessId, provider, binding).kind === 'convert'
          })
          if (needsBridge) ensureProtocolBridge(hostId)
        },
        setOfficialDisabled: (agentId, disabled) =>
          setAgentOfficialDisabled(hostId, agentId, disabled),
        setCodebuddySite: (agentId, nextSite) =>
          request('agents.setCodebuddySite', { agentId, change: { site: nextSite } }),
        setApiKey: (agentId, apiKeyValue) =>
          request('agents.setApiKey', { agentId, key: apiKeyValue }),
        onCheckpoint: (nextCheckpoint) => {
          if (!token.active) return
          updateFlowState({
            checkpoint: nextCheckpoint,
            lastErrorPhase: flowStateRef.current.lastErrorPhase,
          })
        },
      })
      if (!token.active) return
      if (outcome.kind === 'completed') {
        updateFlowState(outcome.state)
        if (isAddedAgy && !existingHasUsableToken) {
          requestAgyLoginDialog(outcome.agentId)
        }
        clearFirstRead(hostId, outcome.agentId)
        busyRef.current = false
        onOpenChange(false)
        reset()
        openAgentSettings(outcome.agentId)
        return
      }
      updateFlowState(outcome.state)
      if (outcome.kind === 'create_failed') {
        setError(errorMessage(outcome.error))
      } else if (outcome.kind === 'partial_failure') {
        const messageKey = addAgentPartialFailureMessageKey(
          outcome.phase,
          usesModelProviders(chosen),
        )
        setError(t(messageKey, { error: errorMessage(outcome.error) }))
      } else {
        setError(t('agents.add.partialCreatedHint'))
      }
    } finally {
      if (token.active) {
        busyRef.current = false
        setBusy(false)
      }
    }
  }

  const rollbackCreated = async (): Promise<void> => {
    const activeCheckpoint = flowStateRef.current.checkpoint
    if (!activeCheckpoint || busyRef.current || rollingBackRef.current) return
    const token = activeTokenRef.current
    rollingBackRef.current = true
    setRollingBack(true)
    setError(null)
    try {
      const outcome = await rollbackAddAgentCheckpoint(flowStateRef.current, {
        removeAgent: (agentId, trash) => api.settings.removeAgent(agentId, trash),
      })
      if (!token.active) return
      updateFlowState(outcome.state)
      if (outcome.kind === 'rollback_failed') {
        setError(
          t('agents.add.removeCreatedFailed', {
            name: activeCheckpoint.identity.name,
            error: errorMessage(outcome.error),
          }),
        )
      }
    } finally {
      if (token.active) {
        rollingBackRef.current = false
        setRollingBack(false)
      }
    }
  }

  const openCreatedAgent = (): void => {
    const activeCheckpoint = flowStateRef.current.checkpoint
    if (!activeCheckpoint || busyRef.current || rollingBackRef.current) return
    clearFirstRead(hostId, activeCheckpoint.agentId)
    onOpenChange(false)
    reset()
    openAgentSettings(activeCheckpoint.agentId)
  }

  const controlsBusy = busy || rollingBack
  const identityDisabled = creationLocked || controlsBusy

  const submitLabel = hasPartialFailure
    ? t('agents.add.retrySetup')
    : isAddedAgy
      ? existingHasUsableToken
        ? t('agents.add.submit')
        : t('agents.antigravity.submitAndSignIn')
      : t('agents.add.submit')

  return (
    <Dialog
      protected
      surface="secret-entry"
      open={open}
      onOpenChange={(next) => {
        if (!next && (busyRef.current || rollingBackRef.current)) return
        onOpenChange(next)
        if (!next) reset()
      }}
    >
      <SettingsDialogContent
        className="flex flex-col overflow-hidden sm:max-w-138"
        finalFocus={finalFocus}
      >
        <form className="contents" onSubmit={(event) => void submit(event)}>
          <div className="k-agy-head">
            <div className="k-agy-head__row">
              <div className="k-agy-head__lead">
                {chosen && (
                  <AgentTile
                    agent={chosen.harnessId}
                    size={36}
                    dot={useDefault ? null : pickedColor}
                  />
                )}
                <div className="k-agy-head__text">
                  <DialogTitle className="kettu-sd__title">{t('agents.add.title')}</DialogTitle>
                  <DialogDescription className="k-agy-head__desc">
                    {isAddedAgy
                      ? t('agents.antigravity.addDescription')
                      : t('agents.add.description')}
                  </DialogDescription>
                </div>
              </div>
              <DialogClose
                render={
                  <button
                    type="button"
                    className="ui-as-icon-btn"
                    disabled={controlsBusy}
                    aria-label={t('common:actions.close')}
                  />
                }
              >
                <Icon icon={Cancel01Icon} size={16} />
              </DialogClose>
            </div>
          </div>

          <div className="k-agy-body min-h-0 flex-1 overflow-y-auto">
            <div className="kettu-sd__field">
              <div className="k-agy-field-head">
                <span className="k-agy-field-head__label">{t('agents.add.harness')}</span>
              </div>
              <SettingSelect
                label={t('agents.add.harness')}
                fullWidth
                disabled={identityDisabled}
                value={chosen?.harnessId ?? harness}
                options={harnessOptions.map((h) => {
                  const ver = harnessVersion(h)
                  return {
                    value: h.harnessId,
                    label: h.harnessName,
                    icon: <AgentMark agent={h.harnessId} size={16} />,
                    meta: ver ? `v${ver}` : undefined,
                    hint:
                      h.harnessId === 'antigravity'
                        ? t('agents.antigravity.harnessMenuHint')
                        : MULTI_AGENT_HARNESSES.includes(h.harnessId)
                          ? t('agents.add.harnessMultiHint')
                          : undefined,
                  }
                })}
                onChange={(next) => {
                  if (creationLocked) return
                  setHarness(next)
                  setPicked(null)
                  setFolder('default')
                  setAgyConfigMode('isolated')
                  setFolderProbe(null)
                  if (!supportsModelProviders(next)) {
                    setOfficialEnabled(true)
                    setSelectedProviderIds([])
                  } else {
                    setSelectedProviderIds((prev) =>
                      prev.filter((providerId) => {
                        const provider = hostProviders.find((p) => p.id === providerId)
                        return (
                          provider !== undefined &&
                          resolveProviderRoute(next, provider, null).kind !== 'unavailable'
                        )
                      }),
                    )
                  }
                  setError(null)
                }}
              />
            </div>

            {!useDefault && (
              <div className="kettu-sd__field">
                <div className="k-agy-field-head">
                  <label htmlFor="agent-name">{t('agents.add.nameAndColor')}</label>
                  <span className="k-agy-field-head__aux">{t('agents.add.nameAndColorHint')}</span>
                </div>
                <div className="k-agy-name-row">
                  <input
                    id="agent-name"
                    value={lockedIdentity ? lockedIdentity.name : name}
                    autoFocus
                    autoComplete="off"
                    spellCheck={false}
                    disabled={identityDisabled}
                    placeholder={t('agents.add.namePlaceholder')}
                    aria-invalid={tooLong || undefined}
                    className="ui-sg-input k-agy-input"
                    onChange={(event) => {
                      if (!creationLocked) setName(event.target.value)
                    }}
                  />
                  <RadioGroup
                    aria-label={t('agents.color.name')}
                    value={pickedColor}
                    disabled={controlsBusy}
                    onValueChange={(next) => {
                      if (isAgentColor(next)) {
                        setPickedColor(next)
                        setColorTouched(true)
                      }
                    }}
                    className="k-agy-swatches"
                  >
                    {AGENT_COLORS.map((option) => (
                      <RadioGroupItem
                        key={option}
                        value={option}
                        aria-label={t(`agents.color.${option}`)}
                        title={t(`agents.color.${option}`)}
                        style={{ backgroundColor: `var(--agent-${option})` }}
                        className="size-4 shadow-none data-checked:border-0 data-checked:shadow-[0_0_0_2px_var(--bg-surface),0_0_0_3.5px_var(--control-on)]"
                      />
                    ))}
                  </RadioGroup>
                </div>
                {tooLong && (
                  <span className="kettu-sd__error">
                    {t('agents.add.nameTooLong', { count: AGENT_NAME_CHARS })}
                  </span>
                )}
              </div>
            )}

            {isAddedAgy ? (
              <>
                {agyTooOld && chosen?.isolation ? (
                  <div className="k-agy-slot flex-col items-stretch gap-3" data-tone="warn">
                    <div className="k-agy-slot__lead items-start">
                      <span className="mt-0.5 text-warning">
                        <Icon icon={Alert02Icon} size={15} />
                      </span>
                      <div className="k-agy-slot__text">
                        <span className="k-agy-slot__title">
                          {t('agents.antigravity.versionTooOldTitle', {
                            version: chosen.version ?? '',
                          })}
                        </span>
                        <span className="k-agy-slot__sub">
                          {t('agents.antigravity.versionTooOld', {
                            version: chosen.version ?? '',
                            minVersion: chosen.isolation.minVersion,
                          })}
                        </span>
                      </div>
                    </div>
                    <div className="flex justify-end">
                      <SetButton
                        size="sm"
                        variant="primary"
                        onClick={() => {
                          onOpenChange(false)
                          openHarnessSettings(chosen.harnessId)
                        }}
                      >
                        {t('agents.antigravity.updateHarnessButton')}
                      </SetButton>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="kettu-sd__field">
                      <div className="k-agy-field-head">
                        <span className="k-agy-field-head__label">
                          {t('agents.antigravity.configModeLabel')}
                        </span>
                        <span className="k-agy-field-head__aux">
                          {t('agents.antigravity.configModeAux')}
                        </span>
                      </div>
                      <div
                        role="radiogroup"
                        aria-label={t('agents.antigravity.configModeLabel')}
                        className="k-agy-cards-2"
                      >
                        <button
                          type="button"
                          role="radio"
                          aria-checked={agyConfigMode === 'isolated'}
                          data-active={agyConfigMode === 'isolated' || undefined}
                          disabled={identityDisabled}
                          className="k-agy-card"
                          onClick={() => {
                            if (!creationLocked) setAgyConfigMode('isolated')
                          }}
                        >
                          <span className="k-agy-card__top">
                            <span className="k-agy-card__title">
                              <Icon icon={Shield01Icon} size={14} />
                              {t('agents.antigravity.configIsolatedTitle')}
                            </span>
                            <span className="k-agy-radio" aria-hidden="true" />
                          </span>
                          <span className="k-agy-card__desc">
                            {t('agents.antigravity.configIsolatedHint')}
                          </span>
                        </button>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={agyConfigMode === 'shared'}
                          data-active={agyConfigMode === 'shared' || undefined}
                          disabled={identityDisabled}
                          className="k-agy-card"
                          onClick={() => {
                            if (!creationLocked) setAgyConfigMode('shared')
                          }}
                        >
                          <span className="k-agy-card__top">
                            <span className="k-agy-card__title">
                              <Icon icon={Link01Icon} size={14} />
                              {t('agents.antigravity.configSharedTitle')}
                            </span>
                            <span className="k-agy-radio" aria-hidden="true" />
                          </span>
                          <span className="k-agy-card__desc">
                            {t('agents.antigravity.configSharedHint')}
                          </span>
                        </button>
                      </div>
                    </div>

                    <div className="kettu-sd__field">
                      <div className="k-agy-field-head">
                        <span className="k-agy-field-head__label">
                          {t('agents.antigravity.storageLabel')}
                        </span>
                        <div className="flex items-center gap-2">
                          {canUseDefault && !creationLocked && (
                            <button
                              type="button"
                              className="k-agy-link-btn"
                              disabled={identityDisabled}
                              onClick={() => {
                                if (creationLocked) return
                                setFolder('default')
                                setPicked(null)
                                setFolderProbe(null)
                              }}
                            >
                              {t('agents.add.folderDefault')}
                            </button>
                          )}
                          <button
                            type="button"
                            className="k-agy-link-btn"
                            disabled={identityDisabled}
                            onClick={() => {
                              if (creationLocked) return
                              if (selectedFolder === 'existing') {
                                setFolder('new')
                                setPicked(null)
                                setFolderProbe(null)
                              } else {
                                void pick()
                              }
                            }}
                          >
                            {selectedFolder === 'existing'
                              ? t('agents.antigravity.restoreAutoFolder')
                              : t('agents.antigravity.switchExistingFolder')}
                          </button>
                        </div>
                      </div>

                      {selectedFolder === 'existing' && existingFolderPath ? (
                        <div
                          className="k-agy-slot"
                          data-tone={folderProbe?.usable ? 'ok' : undefined}
                        >
                          <div className="k-agy-slot__lead">
                            {probingFolder ? (
                              <LoadingDots decorative className="size-3.5" />
                            ) : folderProbe?.usable ? (
                              <Icon icon={CheckmarkCircle02Icon} size={15} />
                            ) : (
                              <Icon icon={FolderOpenIcon} size={15} />
                            )}
                            <div className="k-agy-slot__text">
                              <span className="k-agy-slot__title">
                                {probingFolder
                                  ? t('agents.antigravity.folderProbing')
                                  : folderProbe?.usable
                                    ? folderProbe.email
                                      ? t('agents.antigravity.folderHasToken', {
                                          email: folderProbe.email,
                                        })
                                      : t('agents.antigravity.folderHasTokenUnknown')
                                    : t('agents.antigravity.folderEmpty')}
                              </span>
                              <span className="k-agy-slot__sub k-mono">{existingFolderPath}</span>
                            </div>
                          </div>
                          <SetButton
                            size="sm"
                            disabled={identityDisabled}
                            onClick={() => void pick()}
                          >
                            {t('agents.antigravity.changeFolder')}
                          </SetButton>
                        </div>
                      ) : (
                        <div className="k-agy-slot">
                          <div className="k-agy-slot__lead">
                            <Icon icon={FolderOpenIcon} size={15} />
                            <span className="k-agy-slot__title k-mono font-normal text-secondary">
                              {agySlugPreview(trimmed)}
                            </span>
                          </div>
                          <span className="k-agy-tag">{t('agents.antigravity.autoManaged')}</span>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </>
            ) : (
              <SettingsField label={t('agents.add.folder')}>
                <RadioGroup
                  aria-label={t('agents.add.folder')}
                  value={selectedFolder}
                  disabled={identityDisabled}
                  onValueChange={(next) => {
                    if (!creationLocked) setFolder(next as typeof folder)
                  }}
                  className="kettu-sd__choices"
                >
                  {canUseDefault && (
                    <Choice
                      value="default"
                      checked={useDefault}
                      title={t('agents.add.folderDefault')}
                      description={t('agents.add.folderDefaultHint', {
                        name: chosen?.harnessName ?? '',
                      })}
                    />
                  )}
                  {multiple && (
                    <>
                      <Choice
                        value="new"
                        checked={selectedFolder === 'new'}
                        title={t('agents.add.folderNew')}
                        description={t('agents.add.folderNewHint')}
                      />
                      <Choice
                        value="existing"
                        checked={selectedFolder === 'existing'}
                        title={t('agents.add.folderExisting')}
                        description={t('agents.add.folderExistingHint')}
                        extra={
                          selectedFolder === 'existing' && (
                            <span className="k-end k-shrink">
                              {existingFolderPath && <PathText path={existingFolderPath} />}
                              <SetButton
                                icon={<Icon icon={FolderOpenIcon} size={14} />}
                                disabled={identityDisabled}
                                onClick={() => void pick()}
                              >
                                {t('agents.add.choose')}
                              </SetButton>
                            </span>
                          )
                        }
                      />
                    </>
                  )}
                </RadioGroup>
              </SettingsField>
            )}

            {supportsProviders &&
              chosen &&
              (() => {
                const isNativeProviders = usesModelProviders(chosen)
                const officialTitle = t(
                  isNativeProviders
                    ? 'agents.modelProviders.officialRow.nativeTitle'
                    : 'agents.modelProviders.officialRow.officialTitle',
                )
                const officialBadge = t(
                  isNativeProviders
                    ? 'agents.modelProviders.officialRow.nativeBadge'
                    : 'agents.modelProviders.officialRow.officialBadge',
                )
                const officialSubtitle = officialEnabled
                  ? t(
                      isNativeProviders
                        ? 'agents.add.modelSources.nativeEnabledHint'
                        : 'agents.add.modelSources.officialEnabledHint',
                    )
                  : t(
                      isNativeProviders
                        ? 'agents.modelProviders.officialRow.disabledNativeSubtitle'
                        : 'agents.modelProviders.officialRow.disabledSubtitle',
                    )
                const effectHint =
                  !officialEnabled && usableSelectedProviderIds.length > 0
                    ? t('agents.add.modelSources.effectProviderOnly', {
                        count: usableSelectedProviderIds.length,
                      })
                    : !officialEnabled
                      ? t('agents.add.modelSources.effectNone')
                      : usableSelectedProviderIds.length > 0
                        ? t('agents.add.modelSources.effectBoth', {
                            count: usableSelectedProviderIds.length,
                          })
                        : undefined
                return (
                  <SettingsField label={t('agents.add.modelSources.label')} hint={effectHint}>
                    <div className="kmp-card">
                      <div className="kmp-arow" data-off={!officialEnabled ? '' : undefined}>
                        <div className="kmp-arow__main kmp-arow__main--compact">
                          <span className="kmp-arow__mark" aria-hidden="true">
                            <AgentMark agent={chosen.harnessId} size={18} hostId={hostId} />
                          </span>
                          <b>{officialTitle}</b>
                          <span className="kmp-tag">{officialBadge}</span>
                          <span className="kmp-arow__models" title={officialSubtitle}>
                            {officialSubtitle}
                          </span>
                          <span className="kmp-arow__end">
                            <SettingSwitch
                              label={officialTitle}
                              checked={officialEnabled}
                              disabled={controlsBusy}
                              onChange={setOfficialEnabled}
                            />
                          </span>
                        </div>
                      </div>
                      {hostProviders.length === 0 ? (
                        <p className="kmp-add-sources-empty">
                          {t(
                            hostSources.loaded
                              ? 'agents.add.modelSources.emptyProvidersHint'
                              : sourcesLine(hostSources),
                          )}
                        </p>
                      ) : (
                        hostProviders.map((provider) => {
                          const route = resolveProviderRoute(chosen.harnessId, provider, null)
                          const needsConvert = route.kind === 'convert'
                          const isUnavailable = route.kind === 'unavailable'
                          const checked =
                            !isUnavailable && selectedProviderIds.includes(provider.id)
                          const enabledCount =
                            enabledModelsCount(provider.models) || provider.models.length
                          const modelsSummary =
                            provider.models.length === 0
                              ? t('agents.modelProviders.noModelsHint')
                              : providerModelsCleared(provider)
                                ? t('agents.modelProviders.noneTicked')
                                : t('agents.modelProviders.modelCount', { count: enabledCount })
                          const balance = provider.isLocal
                            ? null
                            : formatProviderBalance(
                                provider.balance,
                                t('providers.detail.balance.unlimited'),
                              )
                          const balanceTitle =
                            !provider.isLocal && provider.balance && !provider.balance.error
                              ? provider.balance.unlimited
                                ? t('providers.detail.balance.keyUnlimitedTooltip')
                                : isProviderKeyQuota(provider.balance, provider.balanceSpec)
                                  ? t('providers.detail.balance.keyQuotaGroup')
                                  : undefined
                              : undefined
                          const hasIssue =
                            provider.status.state === 'auth_error' ||
                            provider.status.state === 'unreachable' ||
                            provider.status.state === 'error'
                          return (
                            <div
                              key={provider.id}
                              className="kmp-arow shrink-0 [contain-intrinsic-size:auto_40px] [content-visibility:auto] focus-within:[content-visibility:visible] hover:[content-visibility:visible]"
                              data-unavail={isUnavailable ? '' : undefined}
                            >
                              <div className="kmp-arow__main kmp-arow__main--compact">
                                <ProviderMark
                                  id={provider.icon || provider.presetId || provider.id}
                                  name={provider.name}
                                  isLocal={provider.isLocal}
                                  size={18}
                                  boxSize={18}
                                />
                                <b>{provider.name}</b>
                                {needsConvert && (
                                  <span className="kmp-via">
                                    <Icon icon={Exchange01Icon} size={11} />
                                    {t('agents.modelProviders.convertedBadge')}
                                  </span>
                                )}
                                <span className="kmp-arow__models" title={modelsSummary}>
                                  {modelsSummary}
                                </span>
                                <span className="kmp-arow__end">
                                  {hasIssue ? (
                                    <ProviderStatusDot provider={provider} />
                                  ) : balance ? (
                                    <span className="kmp-num kmp-muted" title={balanceTitle}>
                                      {balance}
                                    </span>
                                  ) : null}
                                  <SettingSwitch
                                    label={provider.name}
                                    checked={checked}
                                    disabled={isUnavailable || controlsBusy}
                                    onChange={(next) => toggleProviderSelection(provider.id, next)}
                                  />
                                </span>
                              </div>
                            </div>
                          )
                        })
                      )}
                    </div>
                  </SettingsField>
                )
              })()}

            {keyOnly && (
              <SettingsField label={t('agents.add.site')} hint={t('agents.add.siteHint')}>
                <SettingSelect
                  label={t('agents.add.site')}
                  fullWidth
                  disabled={controlsBusy}
                  value={site}
                  options={CODEBUDDY_SITES.map((value) => ({
                    value,
                    label: t(`agents.codebuddy.site.${value}`),
                  }))}
                  onChange={setSite}
                />
              </SettingsField>
            )}

            {showLoginField && (
              <SettingsField
                label={t('agents.add.login')}
                hint={keyOnly && t('agents.keyOnly.note', { name: chosen?.harnessName ?? '' })}
              >
                <RadioGroup
                  aria-label={t('agents.add.login')}
                  value={loginMode}
                  disabled={controlsBusy}
                  onValueChange={(next) => setLogin(next as Login)}
                  className="kettu-sd__choices"
                >
                  {!keyOnly && (
                    <Choice
                      value="terminal"
                      checked={loginMode === 'terminal'}
                      title={t('agents.add.loginTerminal')}
                      description={t('agents.add.loginTerminalHint', {
                        name: chosen?.harnessName ?? '',
                      })}
                    />
                  )}
                  <Choice
                    value="api-key"
                    checked={loginMode === 'api-key'}
                    title={t('agents.add.loginKey')}
                    description={t(
                      chosen?.harnessId === 'deepseek'
                        ? 'agents.add.loginKeyHintDeepSeek'
                        : chosen?.harnessId === 'codebuddy'
                          ? 'agents.add.loginKeyHintCodebuddy'
                          : chosen?.harnessId === 'glm'
                            ? 'agents.add.loginKeyHintGlm'
                            : 'agents.add.loginKeyHintOpenAi',
                    )}
                    extra={
                      loginMode === 'api-key' &&
                      chosen && (
                        <ApiKeyFields
                          status={chosen}
                          value={key}
                          disabled={controlsBusy}
                          onChange={setKey}
                        />
                      )
                    }
                  />
                </RadioGroup>
              </SettingsField>
            )}

            {!agyTooOld && (
              <SettingsField
                label={t('agents.proxy.name')}
                hint={
                  shownProxyIssue ? (
                    <span className="kettu-sd__error">
                      {t(
                        shownProxyIssue === 'socks-credentials'
                          ? 'agents.proxy.socksCredentials'
                          : 'agents.proxy.invalid',
                      )}
                    </span>
                  ) : proxyMode === 'follow' ? (
                    globalProxy.mode === 'custom' ? (
                      t('agents.proxy.addFollowCustomHint', {
                        url: redactProxyCredentials(globalProxy.url),
                      })
                    ) : (
                      t('agents.proxy.addFollowEnvironmentHint')
                    )
                  ) : proxyMode === 'direct' ? (
                    t('agents.proxy.addDirectHint')
                  ) : (
                    t('agents.proxy.addCustomHint')
                  )
                }
              >
                <div className="kettu-sd__stack">
                  <Segmented<AgentProxyMode>
                    label={t('agents.proxy.name')}
                    value={proxyMode}
                    disabled={controlsBusy}
                    options={[
                      { value: 'follow', label: t('agents.proxy.follow') },
                      { value: 'direct', label: t('agents.proxy.direct') },
                      { value: 'custom', label: t('agents.proxy.custom') },
                    ]}
                    onChange={(next) => {
                      setProxyMode(next)
                      setProxyTouched(false)
                    }}
                  />
                  {proxyMode === 'custom' && (
                    <>
                      <input
                        value={proxyUrl}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={controlsBusy}
                        aria-label={t('agents.proxy.url')}
                        aria-invalid={shownProxyIssue !== null || undefined}
                        placeholder="http://proxy.example.com:8080"
                        className={DIALOG_MONO_FIELD}
                        onChange={(event) => setProxyUrl(event.target.value)}
                        onBlur={() => setProxyTouched(true)}
                      />
                      <input
                        value={proxyNoProxy}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={controlsBusy}
                        aria-label={t('agents.proxy.noProxyFor')}
                        placeholder="localhost, 127.0.0.1, .internal"
                        className={DIALOG_MONO_FIELD}
                        onChange={(event) => setProxyNoProxy(event.target.value)}
                      />
                    </>
                  )}
                </div>
              </SettingsField>
            )}

            {hasPartialFailure ? (
              <div
                className="k-agy-slot flex-col items-stretch gap-3"
                data-tone="warn"
                role="alert"
              >
                <div className="k-agy-slot__lead items-start">
                  <span className="mt-0.5 text-warning">
                    <Icon icon={Alert02Icon} size={15} />
                  </span>
                  <div className="k-agy-slot__text">
                    <span className="k-agy-slot__title whitespace-normal">
                      {t(
                        checkpoint.identity.useDefault
                          ? 'agents.add.partialAddedTitle'
                          : 'agents.add.partialCreatedTitle',
                        { name: checkpoint.identity.name },
                      )}
                    </span>
                    {error && <span className="k-agy-slot__sub text-danger">{error}</span>}
                    <span className="k-agy-slot__sub">{t('agents.add.partialCreatedHint')}</span>
                  </div>
                </div>
                <div className="flex flex-wrap justify-end gap-2">
                  {canOpenCreated && (
                    <SetButton
                      size="sm"
                      variant="secondary"
                      disabled={controlsBusy}
                      onClick={openCreatedAgent}
                    >
                      {t('agents.add.openCreated')}
                    </SetButton>
                  )}
                  <SetButton
                    size="sm"
                    variant="destructive"
                    loading={rollingBack}
                    disabled={busy}
                    onClick={() => void rollbackCreated()}
                  >
                    {t('agents.add.removeCreated')}
                  </SetButton>
                </div>
              </div>
            ) : (
              error && <p className="kettu-sd__error">{error}</p>
            )}
          </div>

          <div className="k-agy-foot">
            <div className="k-agy-foot__meta">
              {isAddedAgy && (
                <>
                  <Icon icon={SquareLock02Icon} size={13} />
                  <span>{t('agents.antigravity.addFooterGuarantee')}</span>
                </>
              )}
            </div>
            <div className="k-agy-foot__actions">
              <DialogClose
                render={<SetButton size="md" variant="secondary" disabled={controlsBusy} />}
              >
                {hasPartialFailure ? t('common:actions.close') : t('common:actions.cancel')}
              </DialogClose>
              <SetButton
                size="md"
                variant="primary"
                type="submit"
                loading={busy}
                disabled={(!valid && !busy) || rollingBack}
              >
                {submitLabel}
              </SetButton>
            </div>
          </div>
        </form>
      </SettingsDialogContent>
    </Dialog>
  )
}

interface KeyValue {
  key: string
}

/** 仅支持厂商自有 API 密钥直接登录的智能体输入框。 */
function ApiKeyFields({
  status,
  value,
  disabled,
  onChange,
}: {
  status: AgentStatus
  value: KeyValue
  disabled?: boolean
  onChange: (value: KeyValue) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <div className="kettu-sd__stack">
      <input
        id="agent-key"
        type="password"
        value={value.key}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        aria-label={t('agents.key.key')}
        placeholder={t('agents.key.key')}
        className={DIALOG_MONO_FIELD}
        onChange={(event) => onChange({ key: event.target.value })}
      />
      <p className="kettu-sd__hint">
        {t(
          status.harnessId === 'codebuddy'
            ? 'agents.key.noteCodebuddy'
            : status.harnessId === 'glm'
              ? 'agents.key.noteGlm'
              : 'agents.key.noteDeepSeek',
          { command: status.cli?.command ?? '' },
        )}
      </p>
    </div>
  )
}

/** An agent's own page: its account, API key, usage and configuration. */
export function AgentPage({ agentId }: { agentId: AgentId }) {
  const { useAgentsStore } = useHostScope()
  const status = useAgentsStore((s) => s.byId[agentId])
  if (!status) return <AgentPageHeader status={null} />
  return <AgentPageBody key={status.id} status={status} />
}

/** The page's header, without an agent once it is gone from the list. */
function AgentPageHeader({ status, actions }: { status: AgentStatus | null; actions?: ReactNode }) {
  const { t } = useTranslation('settings')
  const dot = useScopedDot(status ?? null)
  const account = status?.account?.kind === 'none' ? null : status?.account
  // 仅当已自定义改名或存在账号标签时展示副标题行，避免空行占位。
  const subtitle = status
    ? [status.name === status.harnessName ? '' : status.harnessName, account?.label ?? '']
        .filter(Boolean)
        .join(' · ')
    : ''
  return (
    <ItemPageHeader
      back={t('sections.agents')}
      onBack={() => openAgentSettings(null)}
      item={status?.id ?? 'agent'}
      icon={status && <AgentTile agent={status.id} size={42} dot={dot} />}
      title={status ? <AgentTitle status={status} /> : null}
      subtitle={subtitle && <span className="k-name">{subtitle}</span>}
      actions={actions}
    >
      {status && <AgentPageLine status={status} />}
    </ItemPageHeader>
  )
}

/** 标题行：智能体名称、默认实例徽章（存在多实例时）以及重命名按钮。 */
function AgentTitle({ status }: { status: AgentStatus }) {
  const { t } = useTranslation('settings')
  const hasOthers = useHasOtherAgents(status)
  const [renaming, setRenaming] = useState(false)
  return (
    <span className="k-title-edit">
      <span className="k-name">{status.name}</span>
      {status.isDefault && hasOthers && <Pill>{t('agents.default')}</Pill>}
      <IconAction
        label={t('agents.rename.button')}
        icon={Edit02Icon}
        onClick={() => setRenaming(true)}
      />
      <RenameDialog status={status} open={renaming} onOpenChange={setRenaming} />
    </span>
  )
}

/** The line under it: the agent's state and the harness it runs on. */
function AgentPageLine({ status }: { status: AgentStatus }) {
  const { t } = useTranslation(['settings', 'agents'])
  const { hostId } = useHostScope()
  const sources = useAgentProviderConfig(hostId, status.id)
  const { providers: hostProviders, config: providerConfig } = sources
  const r = readiness(status)
  const ready = r.kind === 'ready'
  const officialDisabled = officialSourceOff(sources, status)
  const usableProviders = officialDisabled
    ? usableBoundProvidersFor(status.harnessId, providerConfig, hostProviders)
    : []
  const version = harnessVersion(status)
  const copy = programCopy(status)
  const harness = [
    t('agents.onHarness', {
      harness: version ? `${status.harnessName} ${version}` : status.harnessName,
    }),
    copy,
  ]
    .filter(Boolean)
    .join(' · ')
  if (status.disabled) {
    return (
      <>
        <span aria-hidden className="k-dot" />
        <span className="k-name">
          {t('agents.turnedOff')} · {harness}
        </span>
      </>
    )
  }
  if (officialDisabled && r.kind !== 'missing' && r.kind !== 'failed') {
    if (usableProviders.length > 0) {
      return (
        <>
          <span aria-hidden className="k-dot" data-tone="ok" />
          <span className="k-name">
            {t('agents.modelProviders.onlyApiLine', {
              names: formatNameList(usableProviders.map((u) => u.provider.name)),
            })}{' '}
            · {harness}
          </span>
        </>
      )
    }
    return (
      <>
        <span aria-hidden className="k-dot" data-tone={sources.loaded ? 'attention' : undefined} />
        <span className="k-name">
          {t(sourcesLine(sources))} · {harness}
        </span>
      </>
    )
  }
  return ready ? (
    <>
      <span aria-hidden className="k-dot" data-tone="ok" />
      <span className="k-name">
        {t('agents:state.ready')} · {harness}
      </span>
    </>
  ) : (
    <>
      <AgentStateLine status={status} />
      <span className="k-name">· {harness}</span>
    </>
  )
}

function AgentEnvKeyRow({
  agentId,
  agentName,
  variable,
}: {
  agentId: AgentId
  agentName: string
  variable: { name: string; optional: boolean; set: boolean }
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { api } = useHostScope()
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = async (next: string | null): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await api.setAgentEnv(agentId, variable.name, next)
      setValue('')
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <ProtectedSurface surface="secret-entry" scope="settings">
      <RowFrame
        text={
          <RowText
            name={variable.name}
            description={variable.set ? t('agents.key.envSet', { name: agentName }) : ''}
          />
        }
      >
        <ControlError error={error} />
        <SetInput
          type="password"
          value={value}
          autoComplete="off"
          spellCheck={false}
          aria-label={variable.name}
          placeholder={variable.name}
          className="k-mono"
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && value.trim() && !busy) {
              void save(value)
            }
          }}
        />
        <SetButton loading={busy} disabled={busy || !value.trim()} onClick={() => void save(value)}>
          {t('agents.key.save')}
        </SetButton>
        {variable.set && (
          <SetButton variant="ghost" disabled={busy} onClick={() => void save(null)}>
            {t('agents.key.clear')}
          </SetButton>
        )}
      </RowFrame>
    </ProtectedSurface>
  )
}

function AgentPageBody({ status }: { status: AgentStatus }) {
  const { hostId, request } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [act, busy, error] = useAction()
  const officialDisabled = officialSourceOff(useAgentProviderConfig(hostId, status.id), status)
  const [expandedAccountFor, setExpandedAccountFor] = useState<AgentId | null>(null)
  const accountExpanded = officialDisabled && expandedAccountFor === status.id
  const r = readiness(status)
  const reading = useAgentReads(status, {
    force: !officialDisabled && status.signIn === 'required',
    skipAccount: officialDisabled,
  })
  const refreshAccount = useRefresh()
  const [accountError, setAccountError] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  const [credentialsClearedFor, setCredentialsClearedFor] = useState<AgentId | null>(null)
  const isAntigravity = status.harnessId === 'antigravity'
  const [agyLoginOpen, setAgyLoginOpen] = useState(
    () => isAntigravity && consumePendingAgyLogin(status.id),
  )
  useAgentOptionsRead(status, { paused: agyLoginOpen || officialDisabled })
  const signOut = () => act(() => request('agents.logout', { agentId: status.id }))
  const running = status.state === 'ready'
  const providerMode = status.providers !== undefined
  const modelProviderMode = status.modelProviders !== undefined
  // A DeepSeek account is billed by use like an API key, with no plan limits.
  const dshAccount = status.harnessId === 'deepseek' && status.account?.kind === 'account'
  const remote = isWeb || hostId !== null
  const wsl = useHostPlatformsStore((s) => hostWslDistroById(s, hostId) !== null)
  const signInMethods = orderSignInMethods(status.authMethods, { remote, wsl })
  const terminalSignIn = signInMethods.find((m) => m.type === 'terminal' && m.command)
  // Only what the agent reported: the group goes when none of its rows has anything to show.
  const accountLabel = status.account?.kind === 'none' ? '' : (status.account?.label ?? '')
  const hasAccountRows =
    !!accountLabel ||
    !!status.account?.email ||
    !!status.apiKey ||
    !!status.isolation ||
    status.authMethods.some((m) => m.type === 'env' && (m.envVars?.length ?? 0) > 0) ||
    (!!terminalSignIn && hostId === null) ||
    (status.canLogout && status.signIn === 'signed-in')
  const signInPage = useSignInPage(hostId, status.id)

  const actions = (
    <>
      {r.kind === 'failed' && (
        <SetButton
          loading={busy}
          icon={<Icon icon={RefreshIcon} size={14} />}
          onClick={() => act(() => request('agents.retry', { agentId: status.id }))}
        >
          {t('common:actions.retry')}
        </SetButton>
      )}
      {r.kind === 'missing' && r.problem.fix && (
        <ProblemFixButton status={status} fix={r.problem.fix} />
      )}
    </>
  )

  return (
    <div>
      <AgentPageHeader status={status} actions={actions} />

      <div>
        <EnableGroup status={status} />
        {(r.kind === 'failed' || r.kind === 'missing') && (
          <p
            className={r.kind === 'failed' ? 'ui-sg-hint k-error' : 'ui-sg-hint'}
            data-wrap=""
            data-selectable=""
          >
            <WithCode text={r.message} />{' '}
            {r.kind === 'missing' && (
              <button
                type="button"
                onClick={() => openHarnessSettings(status.harnessId)}
                className="k-link"
              >
                {t('agents.openHarness', { harness: status.harnessName })}
              </button>
            )}
          </p>
        )}
        {(!officialDisabled || accountExpanded) && status.movedAccounts?.refused && (
          <MovedAccountsNotice status={status} />
        )}
        {(!officialDisabled || accountExpanded) && signsInWithKeyOnly(status.id) && (
          <p className="ui-sg-hint" data-wrap="">
            {t('agents.keyOnly.note', { name: status.harnessName })}
          </p>
        )}
        {(!officialDisabled || accountExpanded) &&
          !providerMode &&
          r.kind === 'sign-in' &&
          (status.authMethods.length > 0 || isAntigravity || status.credentialExpired) && (
            <div>
              <SignInNotice
                status={status}
                methods={signInMethods}
                busy={busy}
                page={signInPage}
                remote={remote}
                credentialsCleared={credentialsClearedFor === status.id}
                {...(hostId === null && {
                  onTerminal: (command: string) => signInTerminal(status, command),
                })}
                {...(isAntigravity && {
                  onAgyLogin: () => setAgyLoginOpen(true),
                })}
                onAuthenticate={(methodId) =>
                  act(async () => {
                    setCredentialsClearedFor(null)
                    await signInAgent(hostId, status.id, methodId)
                  })
                }
                {...(status.canClearCredentials && {
                  onClearCredentials: () =>
                    act(async () => {
                      const recovery = resolveSignInRecovery({
                        status,
                        methods: status.authMethods,
                        remote,
                        canRunTerminal: hostId === null,
                        keyOnly: signsInWithKeyOnly(status.id),
                        modelProviders: modelProviderMode,
                      })
                      await clearAgentCredentials(hostId, status.id)
                      setCredentialsClearedFor(status.id)
                      if (recovery.postClearAction.kind === 'authenticate') {
                        await signInAgent(hostId, status.id, recovery.postClearAction.method.id)
                      } else if (recovery.postClearAction.kind === 'terminal' && hostId === null) {
                        signInTerminal(status, recovery.postClearAction.command)
                      }
                    }),
                })}
                onCancel={() => act(() => cancelAgentSignIn(hostId, status.id))}
              />
            </div>
          )}
        {error && (
          <p className="ui-sg-hint k-error" data-wrap="">
            {error}
          </p>
        )}

        {officialDisabled && !accountExpanded ? (
          <section className="k-group" aria-label={t('agents.account')}>
            <GroupLabel
              group={{
                id: 'account',
                label: t('agents.account'),
                actions: (
                  <SetButton
                    variant="ghost"
                    size="sm"
                    onClick={() => setExpandedAccountFor(status.id)}
                  >
                    {t('agents.modelProviders.expandAccount')}
                  </SetButton>
                ),
              }}
            />
            <RowGroup>
              <RowFrame
                text={
                  <RowText
                    name={t('agents.modelProviders.accountBypassedTitle')}
                    description={t('agents.modelProviders.accountBypassedDesc')}
                  />
                }
              >
                <Pill>{t('agents.modelProviders.officialDisabledPill')}</Pill>
              </RowFrame>
            </RowGroup>
          </section>
        ) : (
          <>
            {officialDisabled && accountExpanded && (
              <div className="mb-1 flex justify-end">
                <SetButton variant="ghost" size="sm" onClick={() => setExpandedAccountFor(null)}>
                  {t('agents.modelProviders.collapseAccount')}
                </SetButton>
              </div>
            )}
            {providerMode ? (
              <AgentProviders
                status={status}
                reading={reading}
                running={running}
                onSignIn={(command) => signInTerminal(status, command)}
              />
            ) : modelProviderMode ? (
              <ModelProviders
                status={status}
                reading={reading}
                onSignIn={hostId === null ? (command) => signInTerminal(status, command) : null}
              />
            ) : hasAccountRows ? (
              <section className="k-group" aria-label={t('agents.account')}>
                <GroupLabel
                  group={{
                    id: 'account',
                    label: t('agents.account'),
                    actions: status.capabilities.account ? (
                      <IconAction
                        label={t('agents.refreshAccount')}
                        icon={RefreshIcon}
                        busy={refreshAccount.phase === 'turning'}
                        onClick={() => {
                          setAccountError(null)
                          void refreshAccount
                            .run(() =>
                              request('agents.refreshAccount', { agentId: status.id, force: true }),
                            )
                            .catch((e: unknown) => setAccountError(errorMessage(e)))
                        }}
                      />
                    ) : undefined,
                  }}
                />
                {accountError && (
                  <p className="ui-sg-hint k-error" data-wrap="">
                    {accountError}
                  </p>
                )}
                {/* A balance read that failed before any balance was shown, as an expired sign-in. */}
                {!status.disabled &&
                  status.balance?.state === 'error' &&
                  status.balance.balances.length === 0 &&
                  status.balance.error && (
                    <p className="ui-sg-hint k-error" data-wrap="">
                      {status.balance.error}
                    </p>
                  )}
                <RowGroup>
                  {/* A subscription's label is its plan; the other kinds, and a DeepSeek account,
                      which has none, name how the agent signs in. */}
                  {accountLabel && (
                    <Fact
                      name={t(
                        status.account?.kind === 'account' && !dshAccount
                          ? 'agents.plan'
                          : 'agents.loginMethod',
                      )}
                    >
                      {accountLabel}
                    </Fact>
                  )}
                  {status.account?.email && (
                    <Fact name={t('agents.email')}>{status.account.email}</Fact>
                  )}
                  {status.isolation && (
                    <RowFrame
                      text={
                        <RowText
                          name={t('agents.antigravity.isolationRow')}
                          description={t(
                            status.isolation.mode === 'file'
                              ? 'agents.antigravity.isolationFileHint'
                              : 'agents.antigravity.isolationKeychainHint',
                          )}
                        />
                      }
                    >
                      <span
                        className="k-agy-tag"
                        data-tone={status.isolation.mode === 'file' ? 'ok' : undefined}
                      >
                        {status.isolation.mode === 'file' && (
                          <Icon icon={SquareLock02Icon} size={11} />
                        )}
                        {t(
                          status.isolation.mode === 'file'
                            ? 'agents.antigravity.isolationBadgeFile'
                            : 'agents.antigravity.isolationBadgeKeychain',
                        )}
                      </span>
                    </RowFrame>
                  )}
                  {status.apiKey && <ApiKeyRow status={status} />}
                  {status.authMethods
                    .filter((method) => method.type === 'env')
                    .flatMap((method) =>
                      (method.envVars ?? []).map((variable) => (
                        <AgentEnvKeyRow
                          key={`${method.id}:${variable.name}`}
                          agentId={status.id}
                          agentName={status.name}
                          variable={variable}
                        />
                      )),
                    )}
                  {(isAntigravity ||
                    (terminalSignIn && hostId === null) ||
                    (status.canLogout && status.signIn === 'signed-in')) && (
                    <RowFrame
                      text={
                        <RowText
                          name={t('agents.signInRow')}
                          description={
                            isAntigravity
                              ? t(
                                  status.isolation?.mode === 'file'
                                    ? 'agents.antigravity.signInHintFile'
                                    : 'agents.antigravity.signInHintKeychain',
                                )
                              : t('agents.signInRowHint')
                          }
                        />
                      }
                    >
                      {status.canLogout && status.signIn === 'signed-in' && !status.disabled && (
                        <SetButton
                          variant="destructive"
                          disabled={busy}
                          onClick={() => (status.sharesSignIn ? setSigningOut(true) : signOut())}
                        >
                          {t('agents.signOut')}
                        </SetButton>
                      )}
                      {isAntigravity ? (
                        <SetButton
                          variant={status.signIn === 'required' ? 'primary' : 'secondary'}
                          disabled={
                            busy ||
                            status.disabled ||
                            (!status.isDefault && !!status.isolation && !status.isolation.supported)
                          }
                          onClick={() => setAgyLoginOpen(true)}
                        >
                          {t(
                            status.signIn === 'signed-in'
                              ? 'agents.antigravity.switchAccountButton'
                              : 'agents.antigravity.signInButton',
                          )}
                        </SetButton>
                      ) : (
                        terminalSignIn?.command &&
                        hostId === null && (
                          <SetButton
                            icon={<Icon icon={ComputerTerminal01Icon} size={14} />}
                            onClick={() => signInTerminal(status, terminalSignIn.command!)}
                          >
                            {t('agents.signInAgain')}
                          </SetButton>
                        )
                      )}
                    </RowFrame>
                  )}
                </RowGroup>
              </section>
            ) : null}
          </>
        )}

        {!officialDisabled && status.balance && !status.disabled && (
          <ProviderBalances
            providers={[
              {
                id: status.harnessId,
                name: VENDORS[status.harnessId] ?? status.harnessName,
                methods: [],
                accounts: [],
                loginCommand: '',
                usage: status.balance,
              },
            ]}
          />
        )}

        <AgentModelProvidersSection status={status} />

        {/* Spending is a usage statistic, shown on the Usage page; what is billed by use, as an
            API key, a gateway, a provider or a DeepSeek account, has no plan limits to show here. */}
        {status.disabled ||
        officialDisabled ||
        providerMode ||
        modelProviderMode ||
        status.account?.kind === 'api_key' ||
        status.account?.kind === 'gateway' ||
        dshAccount ? null : (
          <UsageGroup status={status} reading={reading} running={running} />
        )}

        <FavoriteModelsGroup key={status.id} status={status} />

        <RunGroup status={status} />

        <FilesAndServersGroup status={status} />

        <AgentCapabilitiesGroup status={status} />

        <DangerGroup status={status} />
      </div>
      {isAntigravity && (
        <AntigravityLoginDialog
          status={status}
          open={agyLoginOpen}
          onOpenChange={setAgyLoginOpen}
        />
      )}
      {/* Signing out of an agent that shares its sign-in signs its vendor's own apps out too. */}
      <AlertDialog protected surface="sign-in" open={signingOut} onOpenChange={setSigningOut}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('agents.signOutShared.title', { name: status.name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('agents.signOutShared.body', { name: status.name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setSigningOut(false)
                signOut()
              }}
            >
              {t('agents.signOutShared.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

/** Turns the agent off and on: off, it never starts and nothing offers it, and nothing is lost. */
function EnableGroup({ status }: { status: AgentStatus }) {
  const { hostId, useSettingsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [apply, error] = useApply()
  const [confirming, setConfirming] = useState(false)
  const stored = useSettingsStore((s) => s.settings.disabledAgents)
  const running = useSessionsStore(
    (s) =>
      Object.values(s.byId).filter(
        (session) =>
          hostOfSession(session) === hostId &&
          session.agentId === status.id &&
          (session.status === 'running' || session.status === 'awaiting_permission'),
      ).length,
  )
  // An older host reports nothing about it and takes no such setting.
  if (status.disabled === undefined) return null
  const off = stored ? stored.includes(status.id) : status.disabled
  const set = (disabled: boolean) => {
    const others = (stored ?? []).filter((id) => id !== status.id)
    apply({ disabledAgents: disabled ? [...others, status.id] : others })
    if (
      hostId !== null &&
      useSettingsStore.getState().settings.general.defaultAgent === status.id
    ) {
      resetNewSessionDefaultAgent(hostId)
    }
  }
  return (
    <section className="k-group">
      <RowGroup>
        <RowShell id="enabled">
          <RowLine
            text={
              <RowText
                name={entryText('agents.enabled').name}
                description={t(off ? 'agents.enable.off' : 'agents.enable.on')}
              />
            }
          >
            <SettingSwitch
              label={t('agents.enable.switch', { name: status.name })}
              checked={!off}
              onChange={(on) => (on || running === 0 ? set(!on) : setConfirming(true))}
            />
          </RowLine>
          {error && (
            <p role="status" className="k-row-note k-error" data-wrap="">
              {error}
            </p>
          )}
        </RowShell>
      </RowGroup>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('agents.enable.confirmTitle', { name: status.name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('agents.enable.confirmBody', { count: running })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(false)
                set(true)
              }}
            >
              {t('agents.enable.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

/** Whether Kettu handed the harness a key, and setting, replacing or clearing it. */
function ApiKeyRow({ status }: { status: AgentStatus }) {
  const { request } = useHostScope()
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(false)
  const [act, busy, error] = useAction()
  const set = !!status.apiKey?.set
  return (
    <RowFrame
      id="api-key"
      text={
        <RowText
          name={t('agents.key.row')}
          description={
            set
              ? t('agents.key.set', { name: status.harnessName })
              : t(
                  status.apiKey?.providers
                    ? 'agents.key.notSet'
                    : status.harnessId === 'deepseek'
                      ? 'agents.key.notSetDeepSeek'
                      : status.harnessId === 'codebuddy'
                        ? 'agents.key.notSetCodebuddy'
                        : status.harnessId === 'glm'
                          ? 'agents.key.notSetGlm'
                          : 'agents.key.notSetOpenAi',
                )
          }
        />
      }
    >
      <ControlError error={error} />
      <SetButton onClick={() => setOpen(true)}>
        {t(set ? 'agents.key.replace' : 'agents.key.setButton')}
      </SetButton>
      {set && (
        <SetButton
          variant="ghost"
          disabled={busy}
          onClick={() => act(() => request('agents.clearApiKey', { agentId: status.id }))}
        >
          {t('agents.key.clear')}
        </SetButton>
      )}
      <ApiKeyDialog status={status} open={open} onOpenChange={setOpen} />
    </RowFrame>
  )
}

function ApiKeyDialog({
  status,
  open,
  onOpenChange,
}: {
  status: AgentStatus
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { hostId, request } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [value, setValue] = useState<KeyValue>({ key: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const close = (): void => {
    onOpenChange(false)
    setValue({ key: '' })
    setError(null)
    setBusy(false)
  }
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!value.key.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      await request('agents.setApiKey', {
        agentId: status.id,
        key: value.key.trim(),
      })
      clearFirstRead(hostId, status.id)
      void readFirstOptions(hostId, status.id, true)
      close()
    } catch (e) {
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  return (
    <Dialog
      protected
      surface="secret-entry"
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
    >
      <SettingsDialogContent>
        <form className="contents" onSubmit={(event) => void submit(event)}>
          <SettingsDialogHeader title={t('agents.key.title', { name: status.name })}>
            {status.isDefault &&
              (status.cli?.command
                ? t('agents.key.defaultWarning', {
                    name: status.harnessName,
                    command: status.cli.command,
                  })
                : t('agents.key.defaultWarningShared', { name: status.harnessName }))}
          </SettingsDialogHeader>
          <SettingsDialogBody>
            <ApiKeyFields status={status} value={value} onChange={setValue} />
            {error && <p className="kettu-sd__error">{error}</p>}
          </SettingsDialogBody>
          <SettingsDialogFooter>
            <DialogClose render={<SetButton size="md" variant="ghost" />}>
              {t('common:actions.cancel')}
            </DialogClose>
            <SetButton
              size="md"
              variant="primary"
              type="submit"
              loading={busy}
              disabled={!value.key.trim() && !busy}
            >
              {t('agents.key.save')}
            </SetButton>
          </SettingsDialogFooter>
        </form>
      </SettingsDialogContent>
    </Dialog>
  )
}

/** Settings › Agents › [Agent] › Run: harness link, start mode, proxy, and harness runtime options. */
function RunGroup({ status }: { status: AgentStatus }) {
  const { useSettingsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const piModesEnabled = useSettingsStore((s) => piPermissionModesEnabled(s.settings))
  const version = harnessVersion(status)
  const optionalModes = takesOptionalPermissionModes(status.id)
  const showStartMode = takesStartMode(status.id) && (!optionalModes || piModesEnabled)
  return (
    <section className="k-group" aria-label={t('agents.runGroup')}>
      <GroupLabel group={{ id: 'run', label: t('agents.runGroup') }} />
      <RowGroup>
        <RowFrame text={<RowText name={t('agents.harness')} />}>
          <span className="k-fact">
            {version ? `${status.harnessName} ${version}` : status.harnessName}
          </span>
          <SetButton variant="ghost" onClick={() => openHarnessSettings(status.harnessId)}>
            {t('agents.openHarnessButton')}
          </SetButton>
        </RowFrame>
        {optionalModes && (
          <PiPermissionModesRow key={`pi-permission-modes-${status.id}`} status={status} />
        )}
        {showStartMode && <StartModeRow key={`start-mode-${status.id}`} status={status} />}
        <AgentProxyRow key={`proxy-${status.id}`} status={status} />
        {takesClaudeSettings(status.id) && (
          <ClaudeSettingsRows key={`claude-settings-${status.id}`} status={status} />
        )}
        {takesCodebuddySettings(status.id) && (
          <CodebuddySettingsRows key={`codebuddy-settings-${status.id}`} status={status} />
        )}
        {!status.isDefault && status.harnessId === 'antigravity' && status.isolation && (
          <AntigravityIsolationRows key={`agy-isolation-${status.id}`} status={status} />
        )}
      </RowGroup>
    </section>
  )
}

/** Settings › Agents › [Agent] › Files & servers: config folder/files and MCP servers. */
function FilesAndServersGroup({ status }: { status: AgentStatus }) {
  const { hostId, useAgentsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const details = useAgentsStore((s) => s.details[status.id])
  return (
    <section className="k-group" aria-label={t('agents.filesAndServersGroup')}>
      <GroupLabel group={{ id: 'files-and-servers', label: t('agents.filesAndServersGroup') }} />
      <RowGroup>
        {details?.config.map((item) => (
          <PlaceRow
            key={item.id}
            name={t(`agents.config.${item.id}`)}
            item={item}
            note={item.id === 'folder' && status.configDir?.created && t('agents.createdByKettu')}
          />
        ))}
        <RowFrame
          id="mcp-servers"
          text={
            <RowText
              name={t('agents.mcpServers.name')}
              description={t('agents.mcpServers.description')}
            />
          }
        >
          <SetButton
            variant="ghost"
            onClick={() => openMarketplace({ tab: 'installed', subtab: 'mcp', hostId })}
          >
            {t('agents.mcpServers.open')}
          </SetButton>
        </RowFrame>
      </RowGroup>
    </section>
  )
}

/** Per-account config isolation toggle and isolated external terminal command for Antigravity. */
function AntigravityIsolationRows({ status }: { status: AgentStatus }) {
  const { api, hostId } = useHostScope()
  const { t } = useTranslation('settings')
  const [act, busy, error] = useAction()
  const isolation = status.isolation
  if (!isolation) return null
  const mode: AgyConfigMode = isolation.sharedConfig ? 'shared' : 'isolated'
  return (
    <>
      <RowShell>
        <RowLine
          text={
            <RowText
              name={t('agents.antigravity.configModeRow')}
              description={t(
                mode === 'shared'
                  ? 'agents.antigravity.configSharedHint'
                  : 'agents.antigravity.configIsolatedHint',
              )}
            />
          }
        >
          <Segmented<AgyConfigMode>
            size="md"
            className="k-agy-seg"
            label={t('agents.antigravity.configModeRow')}
            value={mode}
            disabled={busy}
            options={[
              {
                value: 'isolated',
                label: t('agents.antigravity.configIsolatedShort'),
                icon: <Icon icon={Shield01Icon} size={13} />,
              },
              {
                value: 'shared',
                label: t('agents.antigravity.configSharedShort'),
                icon: <Icon icon={Link01Icon} size={13} />,
              },
            ]}
            onChange={(next) =>
              act(() => api.settings.setAgentSharedConfig(status.id, next === 'shared'))
            }
          />
        </RowLine>
        {error && (
          <p role="status" className="k-row-note k-error" data-wrap="">
            {error}
          </p>
        )}
      </RowShell>
      {isolation.terminalCommand && (
        <RowShell>
          <div className="k-block">
            <BlockLine
              text={
                <RowText
                  name={t('agents.antigravity.terminalRow')}
                  description={t('agents.antigravity.terminalRowHint')}
                />
              }
            >
              {hostId === null && (
                <SetButton
                  size="sm"
                  icon={<Icon icon={ComputerTerminal01Icon} size={13} />}
                  onClick={() => signInTerminal(status, isolation.terminalCommand!)}
                >
                  {t('agents.antigravity.openTerminalButton')}
                </SetButton>
              )}
            </BlockLine>
            <CommandLine command={isolation.terminalCommand} />
          </div>
        </RowShell>
      )}
    </>
  )
}

/** Opt-in toggle for Kettu-managed permission modes on Pi (off by default to keep Pi native). */
function PiPermissionModesRow({ status }: { status: AgentStatus }) {
  const { useSettingsStore } = useHostScope()
  const enabled = useSettingsStore((s) => piPermissionModesEnabled(s.settings))
  const [apply, error] = useApply()
  const { name, description } = entryText('agents.pi-permission-modes')
  return (
    <RowShell id="pi-permission-modes">
      <RowLine text={<RowText name={name} description={description} />}>
        <SettingSwitch
          label={name}
          checked={enabled}
          disabled={status.disabled}
          onChange={(on) => apply({ agents: { pi: { permissionModes: on } } })}
        />
      </RowLine>
      {error && (
        <p role="status" className="k-row-note k-error" data-wrap="">
          {error}
        </p>
      )}
    </RowShell>
  )
}

/** The permission mode the agent's new sessions start in, for the agents that take one. */
function StartModeRow({ status }: { status: AgentStatus }) {
  const { hostId, useSettingsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const entry = useAgentOptionsStore((s) => optionsOn(s, hostId)[status.id])
  const loaded = useAgentOptionsStore((s) => optionsLoaded(s, hostId))
  const loadFailed = useAgentOptionsStore((s) => optionsFailed(s, hostId))
  // An older host sends no start modes.
  const stored = useSettingsStore((s) => s.settings.startModes?.[status.id])
  const [apply, error] = useApply()
  // Another host's options are read when a connection to it opens; Settings may come before.
  useEffect(() => {
    if (hostId === null || loaded) return
    // The row says that it failed.
    readHostAgentOptions(hostId).catch(() => {})
  }, [hostId, loaded])
  const view = startModeView({
    agentId: status.id,
    entry,
    loaded,
    failed: loadFailed,
    stored,
  })
  const note =
    error ??
    (view.state === 'unused'
      ? t('agents.startMode.unused')
      : view.state === 'failed'
        ? t('agents.startMode.readFailed')
        : null)
  const { name, description } = entryText('agents.start-mode')
  return (
    <RowShell id="start-mode">
      <RowLine text={<RowText name={name} description={description} />}>
        {view.state === 'loading' ? (
          <Skel width={210} shape="field" />
        ) : (
          <SettingSelect
            label={name}
            value={view.value}
            disabled={view.state !== 'ready'}
            options={[
              {
                value: FOLLOW_AGENT,
                label:
                  status.harnessId === 'claude-code' ||
                  status.harnessId === 'codex' ||
                  status.harnessId === 'deepseek' ||
                  status.harnessId === 'antigravity' ||
                  status.harnessId === 'grok' ||
                  status.harnessId === 'pi' ||
                  status.harnessId === 'omp'
                    ? t(`agents.startMode.follow.${status.harnessId}`)
                    : t('agentSettings.agent.followAgent'),
              },
              ...view.choices.map((choice) => ({
                value: choice.value,
                label: choice.offered
                  ? choice.name
                  : t('agents.startMode.unoffered', { mode: choice.name }),
                danger: isFullAccessMode(choice.value) || isUnrestrictedSandboxMode(choice.value),
              })),
            ]}
            onChange={(next) =>
              apply({ startModes: { [status.id]: next === FOLLOW_AGENT ? null : next } })
            }
          />
        )}
      </RowLine>
      {note && (
        <p role="status" className={error ? 'k-row-note k-error' : 'k-row-note'} data-wrap="">
          {note}
        </p>
      )}
    </RowShell>
  )
}

/** Remove an agent; a default one simply stops being registered. */
function DangerGroup({ status }: { status: AgentStatus }) {
  const { api } = useHostScope()
  const { t } = useTranslation('settings')
  const [removing, setRemoving] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const remove = async (trashFolder: boolean): Promise<void> => {
    if (busy) return
    setRemoving(false)
    setBusy(true)
    setError(null)
    try {
      await api.settings.removeAgent(status.id, trashFolder)
      openAgentSettings(null)
    } catch (e) {
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  return (
    <section className="k-group">
      <RowGroup>
        {status.color && <ColorRow status={status} />}
        <RowFrame
          text={
            <RowText name={t('agents.remove.name')} description={t('agents.remove.description')} />
          }
        >
          <ControlError error={error} />
          <DangerButton busy={busy} onClick={() => setRemoving(true)}>
            {t('agents.remove.buttonEllipsis')}
          </DangerButton>
        </RowFrame>
      </RowGroup>
      <RemoveDialog
        status={status}
        open={removing}
        onOpenChange={setRemoving}
        onConfirm={(trashFolder) => void remove(trashFolder)}
      />
    </section>
  )
}

/** The dot an added agent's mark carries, chosen from the palette. */
function ColorRow({ status }: { status: AgentStatus }) {
  const { api } = useHostScope()
  const { t } = useTranslation('settings')
  const color = useScopedDot(status)
  const [act, busy, error] = useAction()
  return (
    <RowFrame
      text={<RowText name={t('agents.color.name')} description={t('agents.color.description')} />}
    >
      <ControlError error={error} />
      <RadioGroup
        aria-label={t('agents.color.name')}
        value={color}
        disabled={busy}
        onValueChange={(next) => {
          if (isAgentColor(next)) act(() => api.settings.setAgentColor(status.id, next))
        }}
        className="k-swatches"
      >
        {AGENT_COLORS.map((option) => (
          <RadioGroupItem
            key={option}
            value={option}
            aria-label={t(`agents.color.${option}`)}
            title={t(`agents.color.${option}`)}
            style={{ backgroundColor: `var(--agent-${option})` }}
            className="size-4.5 shadow-none data-checked:border-0 data-checked:shadow-[0_0_0_2px_var(--bg-surface),0_0_0_3.5px_var(--control-on)]"
          />
        ))}
      </RadioGroup>
    </RowFrame>
  )
}

/**
 * An added agent's dot as the scoped host's settings have it, so a choice shows at once. A host
 * from before colors reports none and has no dot to choose.
 */
function useScopedDot(status: AgentStatus | null): AgentColor | null {
  const { useSettingsStore } = useHostScope()
  const id = status?.color ? status.id : null
  return useSettingsStore((s) => (id ? agentColor(s.settings.addedAgents, id) : null))
}

function RemoveDialog({
  status,
  open,
  onOpenChange,
  onConfirm,
}: {
  status: AgentStatus
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (trashFolder: boolean) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const created = !!status.configDir?.created
  const [trash, setTrash] = useState(false)
  return (
    <AlertDialog protected surface="confirm" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('agents.remove.title', { name: status.name })}</AlertDialogTitle>
          <AlertDialogDescription>
            {created ? t('agents.remove.bodyCreated') : t('agents.remove.body')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {created ? (
          <div className="flex flex-col gap-2">
            <DialogOption
              checked={trash}
              onCheckedChange={setTrash}
              label={t('agents.remove.trash')}
              hint={t('agents.remove.trashHint')}
            />
            {status.harnessId === 'antigravity' && !status.isDefault && trash && (
              <DialogNote tone="info">
                <Trans
                  t={t}
                  i18nKey="agents.antigravity.removeSafeHint"
                  components={{ code: <code className="font-mono text-code" /> }}
                />
              </DialogNote>
            )}
          </div>
        ) : (
          <DialogLedger
            rows={[
              {
                label: t('common:dialog.stays'),
                items: status.isDefault
                  ? [
                      t('agents.remove.keepsSessions'),
                      t('agents.remove.keepsDefaultConfig', { name: status.harnessName }),
                      t('agents.remove.keepsDefaultProgram', { name: status.harnessName }),
                    ]
                  : [t('agents.remove.keepsSessions'), t('agents.remove.keepsOwnFolder')],
              },
            ]}
          />
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => onConfirm(created && trash)}>
            {t('agents.remove.button')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function RenameDialog({
  status,
  open,
  onOpenChange,
}: {
  status: AgentStatus
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { api } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [name, setName] = useState(status.name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const trimmed = name.trim()
  const tooLong = [...trimmed].length > AGENT_NAME_CHARS
  const valid = trimmed.length > 0 && !tooLong
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!valid || busy) return
    if (trimmed === status.name) return onOpenChange(false)
    setBusy(true)
    try {
      await api.settings.renameAgent(status.id, trimmed)
      onOpenChange(false)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setName(status.name)
        setError(null)
        onOpenChange(next)
      }}
    >
      <SettingsDialogContent className="sm:max-w-110">
        <form className="contents" onSubmit={(event) => void submit(event)}>
          <SettingsDialogHeader title={t('agents.rename.title')} />
          <SettingsDialogBody>
            <SettingsField
              label={t('agents.add.name')}
              htmlFor="agent-rename"
              hint={
                (tooLong || error) && (
                  <span className="kettu-sd__error">
                    {tooLong ? t('agents.add.nameTooLong', { count: AGENT_NAME_CHARS }) : error}
                  </span>
                )
              }
            >
              <input
                id="agent-rename"
                value={name}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                className={DIALOG_FIELD}
                aria-invalid={tooLong || error !== null || undefined}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => {
                  setName(event.target.value)
                  setError(null)
                }}
              />
            </SettingsField>
          </SettingsDialogBody>
          <SettingsDialogFooter>
            <DialogClose render={<SetButton size="md" variant="ghost" />}>
              {t('common:actions.cancel')}
            </DialogClose>
            <SetButton size="md" variant="primary" type="submit" disabled={!valid || busy}>
              {t('agents.rename.save')}
            </SetButton>
          </SettingsDialogFooter>
        </form>
      </SettingsDialogContent>
    </Dialog>
  )
}
