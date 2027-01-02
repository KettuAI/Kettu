import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { Popover } from '@base-ui/react/popover'
import {
  ArrowMoveDownRightIcon,
  Cancel01Icon,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { resolveAgentSourceStatus } from '@shared/agent-availability'
import type {
  DelegateAgentsResult,
  DelegateTargetAgent,
  DelegateUnavailableReason,
} from '@shared/agent-host'
import { isFullAccessMode, isUnrestrictedSandboxMode } from '@shared/agents'
import { resolveDelegatePickerEmptyState } from '@shared/delegation'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { Spinner } from '@renderer/components/ui/spinner'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { errorMessage, host } from '@renderer/lib/host'
import { menuCollisionPadding } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { hostProviderStateOf, useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useBackLayer } from '@renderer/stores/back-layers'
import { useOverlayPresence } from '@renderer/stores/overlays'
import {
  filterDelegateAgents,
  firstSelectableIndex,
  isSelectableDelegateAgent,
  moveSelectableHighlight,
  setDraftDelegateTarget,
  useDraftDelegateTarget,
  type DelegateTarget,
} from './delegation'

const VIEWPORT_BOUNDARY: Element[] = []

type DelegateAgentsLoader = (sessionId: string) => Promise<DelegateAgentsResult>

const defaultLoadDelegateAgents: DelegateAgentsLoader = (sessionId) =>
  host('sessions.delegateAgents', { sessionId })

/**
 * Searchable popover opened from the composer's `+` menu to pick a target agent for manual
 * delegation. Fetches the host's authoritative list of delegatable agents (including #2727
 * inherited permission modes), supports live search filtering and keyboard navigation, and writes
 * the chosen recipient into the session's draft.
 */
export function DelegateAgentPickerPopover({
  open,
  onOpenChange,
  anchor,
  draft,
  sessionId,
  hostId,
  onSelect,
  onPicked,
  loadAgents = defaultLoadDelegateAgents,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  anchor: RefObject<HTMLDivElement | null>
  draft: string
  sessionId: string | null
  hostId: string | null
  onSelect?: (target: DelegateTarget) => void
  onPicked: () => void
  loadAgents?: DelegateAgentsLoader
}) {
  const { t } = useTranslation('composer')
  const currentTarget = useDraftDelegateTarget(draft)
  const [query, setQuery] = useState('')
  const openKey = open ? (sessionId ?? '__open__') : null
  const [prevOpenKey, setPrevOpenKey] = useState(openKey)
  const [fetchState, setFetchState] = useState<{
    loading: boolean
    error: string | null
    canDelegate: boolean
    unavailableReason: DelegateUnavailableReason | null
    agents: DelegateTargetAgent[]
  }>({
    loading: open && sessionId !== null,
    error: null,
    canDelegate: true,
    unavailableReason: null,
    agents: [],
  })
  if (prevOpenKey !== openKey) {
    setPrevOpenKey(openKey)
    if (open) {
      setQuery('')
      setFetchState({
        loading: sessionId !== null,
        error: null,
        canDelegate: true,
        unavailableReason: null,
        agents: [],
      })
    }
  }
  const [highlight, setHighlight] = useState({ key: '', index: -1 })
  const searchInput = useRef<HTMLInputElement>(null)
  const listId = useId()

  useOverlayPresence(open, { dismissible: true })
  useBackLayer(open, () => onOpenChange(false))

  useEffect(() => {
    if (!open || !sessionId) return
    let cancelled = false
    loadAgents(sessionId)
      .then((result) => {
        if (cancelled) return
        setFetchState({
          loading: false,
          error: null,
          canDelegate: result.canDelegate,
          unavailableReason: result.canDelegate ? null : (result.reason ?? null),
          agents: result.canDelegate ? result.agents : [],
        })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setFetchState({
          loading: false,
          error: errorMessage(error) || t('delegation.loadFailed'),
          canDelegate: true,
          unavailableReason: null,
          agents: [],
        })
      })
    return () => {
      cancelled = true
    }
  }, [open, sessionId, loadAgents, t])

  const { loading, error: loadError, canDelegate, unavailableReason, agents } = fetchState
  const hostAgentsById = useAgentsStore((s) => agentsOn(s, hostId).byId)
  const hostProviders = useAgentProvidersStore((s) => hostProviderStateOf(s.byHost, hostId))

  // Focus the search field once the popover opens after the '+' menu closes.
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => searchInput.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [open])

  const rows = useMemo(() => filterDelegateAgents(agents, query), [agents, query])
  const listKey = `${query}\0${rows.map((row) => `${row.id}:${row.status}`).join(',')}`
  if (highlight.key !== listKey) {
    setHighlight({ key: listKey, index: firstSelectableIndex(rows) })
  }
  const active =
    highlight.index >= 0 &&
    highlight.index < rows.length &&
    isSelectableDelegateAgent(rows[highlight.index]!)
      ? highlight.index
      : firstSelectableIndex(rows)
  const optionId = (index: number) => `${listId}-${index}`

  useLayoutEffect(() => {
    if (open && active >= 0) {
      document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [open, active, listId])

  const choose = (agent: DelegateTargetAgent) => {
    if (!isSelectableDelegateAgent(agent)) return
    const target: DelegateTarget = {
      agentId: agent.id,
      name: agent.name,
      ...(hostId ? { hostId } : {}),
    }
    setDraftDelegateTarget(draft, target)
    onSelect?.(target)
    onOpenChange(false)
    onPicked()
  }

  const close = () => {
    onOpenChange(false)
    onPicked()
  }

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (rows.length > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      setHighlight({
        key: listKey,
        index: moveSelectableHighlight(rows, active, event.key),
      })
      return
    }
    if (event.key === 'Enter' && active >= 0 && rows[active]) {
      event.preventDefault()
      choose(rows[active]!)
    }
  }

  const statusText = (agent: DelegateTargetAgent): { label: string; tone: string } | null => {
    if (agent.status === 'needs_sign_in') {
      const liveStatus = hostAgentsById[agent.id]
      const sourceStatus = liveStatus
        ? resolveAgentSourceStatus(liveStatus, hostProviders)
        : 'needs_sign_in'
      if (sourceStatus === 'no_model_source') {
        return { label: t('delegation.statusNoModelSource'), tone: 'text-warning' }
      }
      if (sourceStatus === 'needs_sign_in') {
        return { label: t('delegation.statusSignIn'), tone: 'text-warning' }
      }
    }
    if (agent.status === 'installing') {
      return { label: t('delegation.statusInstalling'), tone: 'text-tertiary' }
    }
    if (agent.status === 'failed') {
      return { label: t('delegation.statusFailed'), tone: 'text-danger' }
    }
    if (agent.inheritedMode) {
      return {
        label: agent.inheritedMode.name,
        tone:
          isFullAccessMode(agent.inheritedMode.id, agent.id) ||
          isUnrestrictedSandboxMode(agent.inheritedMode.id)
            ? 'text-danger'
            : 'text-tertiary',
      }
    }
    return null
  }

  const emptyState = resolveDelegatePickerEmptyState({
    loadError,
    canDelegate,
    unavailableReason,
    query,
  })
  const emptyMessage = emptyState.kind === 'error' ? emptyState.message : t(emptyState.key)

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next)
        if (!next) onPicked()
      }}
    >
      <Popover.Portal>
        <HostPopoverTopLayer>
          <Popover.Positioner
            anchor={anchor}
            side="top"
            align="start"
            sideOffset={10}
            collisionBoundary={VIEWPORT_BOUNDARY}
            collisionPadding={menuCollisionPadding}
            className="isolate z-(--layer-menu) outline-none app-region-no-drag"
          >
            <Popover.Popup
              data-kettu-slot="popover"
              data-overlay-layer=""
              data-delegate-picker=""
              initialFocus={searchInput}
              finalFocus={false}
              className="flex max-h-[min(var(--available-height),340px)] w-(--anchor-width) max-w-(--available-width) origin-(--transform-origin) flex-col overflow-hidden rounded-2xl bg-popover p-1.5 text-popover-foreground shadow-menu outline-none [animation-duration:calc(100ms*var(--motion-scale))] data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95"
            >
              <div className="flex items-center justify-between gap-2 px-2 pt-0.5 pb-1.5">
                <span className="flex min-w-0 items-center gap-1.5 text-small font-medium text-secondary">
                  <HugeiconsIcon
                    aria-hidden
                    icon={ArrowMoveDownRightIcon}
                    strokeWidth={1.9}
                    className="size-3.5 shrink-0 text-tertiary"
                  />
                  <span className="truncate">{t('delegation.pickerTitle')}</span>
                </span>
                <span className="truncate text-caption text-tertiary">
                  {t('delegation.pickerHint')}
                </span>
              </div>

              <div className="relative mb-1.5 flex items-center px-1">
                <HugeiconsIcon
                  aria-hidden
                  icon={Search01Icon}
                  strokeWidth={1.9}
                  className="pointer-events-none absolute left-3 size-3.5 text-tertiary"
                />
                <input
                  ref={searchInput}
                  type="text"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={onSearchKeyDown}
                  placeholder={t('delegation.searchPlaceholder')}
                  aria-label={t('delegation.searchPlaceholder')}
                  aria-controls={listId}
                  aria-activedescendant={active >= 0 ? optionId(active) : undefined}
                  className="h-7.5 w-full rounded-lg bg-subtle pr-7 pl-7.5 text-menu text-primary shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)] outline-none placeholder:text-tertiary focus:shadow-[inset_0_0_0_var(--hairline)_var(--border-strong)]"
                />
                {query && (
                  <button
                    type="button"
                    aria-label={t('delegation.clearSearch')}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => setQuery('')}
                    className="absolute right-2.5 flex size-5 items-center justify-center rounded-sm text-tertiary hover:text-primary"
                  >
                    <HugeiconsIcon
                      aria-hidden
                      icon={Cancel01Icon}
                      strokeWidth={1.9}
                      className="size-3"
                    />
                  </button>
                )}
              </div>

              {loading ? (
                <div className="flex items-center gap-2 px-2.5 py-4 text-small text-tertiary">
                  <Spinner className="size-3.5" />
                  <span>{t('delegation.loading')}</span>
                </div>
              ) : rows.length === 0 ? (
                <div
                  className={cn(
                    'px-2.5 py-5 text-center text-small',
                    loadError ? 'text-danger' : 'text-tertiary',
                  )}
                >
                  {emptyMessage}
                </div>
              ) : (
                <div
                  role="listbox"
                  id={listId}
                  aria-label={t('delegation.pickerTitle')}
                  className="relative isolate min-h-0 flex-1 scroll-fade-y scrollbar-gutter-stable overflow-y-auto overscroll-contain pointer-fine:-mr-1.5"
                >
                  <GlideHighlight className="-z-1" />
                  {rows.map((agent, index) => {
                    const selectable = isSelectableDelegateAgent(agent)
                    const highlighted = index === active && selectable
                    const selected = currentTarget?.agentId === agent.id
                    const trailing = statusText(agent)
                    const subtitle = agent.harnessName !== agent.name ? agent.harnessName : null
                    return (
                      <div
                        key={agent.id}
                        role="option"
                        id={optionId(index)}
                        aria-selected={highlighted}
                        aria-disabled={!selectable || undefined}
                        data-highlighted={highlighted ? '' : undefined}
                        data-disabled={!selectable ? '' : undefined}
                        data-delegate-option={agent.id}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseMove={() => {
                          if (selectable && index !== active) setHighlight({ key: listKey, index })
                        }}
                        onClick={() => choose(agent)}
                        className={cn(
                          'flex min-h-8.5 cursor-default items-center gap-2 rounded-lg px-2 py-1.25 text-menu outline-none select-none',
                          !selectable && 'opacity-50',
                        )}
                      >
                        <AgentMark agent={agent.id} size={16} hostId={hostId} />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate font-medium text-primary">{agent.name}</span>
                            {agent.isCurrent && (
                              <span className="shrink-0 rounded bg-subtle px-1 py-0.5 text-caption leading-none text-tertiary">
                                {t('delegation.current')}
                              </span>
                            )}
                          </span>
                          {subtitle && (
                            <span className="truncate text-caption text-tertiary">{subtitle}</span>
                          )}
                        </span>
                        {trailing && (
                          <span className={cn('shrink-0 text-caption', trailing.tone)}>
                            {trailing.label}
                          </span>
                        )}
                        {selected && (
                          <HugeiconsIcon
                            aria-hidden
                            icon={Tick02Icon}
                            strokeWidth={2}
                            className="size-3.5 shrink-0 text-primary"
                          />
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </HostPopoverTopLayer>
      </Popover.Portal>
    </Popover.Root>
  )
}
