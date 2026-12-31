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
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { Add01Icon, DragDropVerticalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { AgentAccount, AgentStatus } from '@shared/agent-host'
import { reorderAgentOrder, sortAgentIds } from '@shared/agents'
import { sortAgentsForSettingsList } from '@shared/agent-availability'
import { summarizeAgentPlanLimits } from '@shared/plan-limits'
import type { AgentId } from '@shared/thread'
import { AgentTile } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { joinPlanTier } from '@renderer/features/account/model'
import {
  readiness,
  usesModelProviders,
  type AgentReadiness,
} from '@renderer/features/agents/readiness'
import { usePluginName } from '@renderer/features/marketplace/plugin-hooks'
import { exhaustedSecondaryText } from '@renderer/lib/format'
import { newestLimits } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { SortableGroup, SortableList } from '@renderer/features/sidebar/sortable-list'
import { addableHarnesses, usePlanReadings } from '@renderer/stores/agents'
import {
  usableBoundProvidersFor,
  useAgentProviderConfig,
  officialSourceOff,
} from '@renderer/stores/agent-providers'
import { useHostScope } from '@renderer/stores/host-scope'
import { openAgentSettings, openHarnessSettings } from '@renderer/stores/view'
import { ListMeter } from './agent-parts'
import { formatNameList } from './providers/helpers'
import { currentLimits, useAgentReads, useHasOtherAgents } from './agent-helpers'
import { Pill, SetButton } from './controls'
import { useAddAgentRequest, type AddAgentRequest } from './add-agent-request'
import { EmptyRow, ItemRow, RowGroup, RowShell, PendingItemRow } from './rows'
import type { RowDef } from './model'
import { useApply } from './use-apply'
import { useScopedDot } from './use-scoped-dot'
import { lazyPart } from '@renderer/components/lazy-part'
import { sourcesLine } from './agent-sources-line'

const AddAgentDialog = lazyPart(() =>
  import('./add-agent-dialog').then((m) => ({ default: m.AddAgentDialog })),
)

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
  const pluginName = usePluginName(status.plugin?.id ?? '', status.plugin?.name ?? '')
  const hasOthers = useHasOtherAgents(status)
  const now = useNow()
  const ready = readiness(status)
  const officialDisabled = officialSourceOff(sources, status)
  // Without an account it runs on the providers that are on for it, as it does with its own off.
  const usableProviders =
    officialDisabled || ready.kind === 'sign-in'
      ? usableBoundProvidersFor(status.harnessId, providerConfig, hostProviders)
      : []
  const onlyProviders = officialDisabled || usableProviders.length > 0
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
    onlyProviders && !blocked
      ? usableProviders.length > 0
        ? t('agents.modelProviders.onlyApiLine', {
            names: formatNameList(usableProviders.map((u) => u.provider.name)),
          })
        : t(sourcesLine(sources))
      : [status.plugin && t('agents.fromPlugin', { plugin: pluginName }), identity?.text, plan]
          .filter(Boolean)
          .join(' · ')
  const secondaryNote =
    !off && !officialDisabled && ready.kind !== 'sign-in' && !limitSummary.primaryReached
      ? exhaustedSecondaryText(limitSummary.exhaustedSecondary)
      : null
  const end: ReactNode = onlyProviders ? (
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
    <ListMeter
      limits={[]}
      harnessId={status.harnessId}
      now={now}
      reading={reading || status.limitsPending}
    />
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
      {open && (
        <AddAgentDialog
          open
          onOpenChange={onOpenChange}
          harnesses={addable}
          preset={preset}
          finalFocus={trigger}
        />
      )}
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
