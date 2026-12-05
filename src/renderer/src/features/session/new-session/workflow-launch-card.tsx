import { useEffect, useMemo, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  ComputerIcon,
  Layers01Icon,
  PencilEdit02Icon,
  PinIcon,
  Search01Icon,
  SparklesIcon,
  Store01Icon,
  Tick02Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CommunityWorkflow } from '@shared/market-community'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentOptions } from '@shared/agent-host'
import { modelHasNoLevels } from '@shared/effort'
import { isLocalHostAlias, type StepPick, type Workflow, type WorkflowStep } from '@shared/workflow'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import type { FlowEdge, FlowMetrics } from '@renderer/features/tasks/flow-layout'
import { outcomeTitle } from '@renderer/features/tasks/model'
import { Phrase } from '@renderer/features/tasks/phrase'
import { SidewaysFlow } from '@renderer/features/tasks/sideways-flow'
import { wrappedLines } from '@renderer/features/tasks/wrapped-lines'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import {
  optionsOn,
  picksOf,
  useAgentOptionsStore,
  type OptionValues,
} from '@renderer/stores/agent-options'
import { agentName } from '@renderer/stores/agents'
import { hostScope, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { useLocalHostLabel, useOtherHosts } from '@renderer/stores/hosts'
import { communityScopeKey } from '@renderer/stores/marketplace'
import { openMarketplace, openWorkflowEditor } from '@renderer/stores/view'
import { useHostWorkflows, useWorkflowsStore } from '@renderer/stores/workflows'
import { AgentMenu } from './agent-menu'
import { startValues } from './start-options'
import {
  chooseWorkflowSelection,
  resolveWorkflowSelection,
  setDraftStepPin,
  toggleWorkflowAiPref,
  useWorkflowChoice,
  type WorkflowSelection,
} from './workflow-choice'
import {
  localStepName,
  pickNames,
  runsSteps,
  stepChain,
  WORKFLOW_ICON,
  workflowBlocked,
  workflowName,
} from './workflow-picks'

const CARD_FLOW_METRICS: FlowMetrics = {
  nodeW: 54,
  nodeH: 148,
  endSize: 20,
  colGap: 14,
  rowGap: 32,
  laneStart: 22,
  laneGap: 16,
  labelRoom: 0,
  slot: 14,
  inset: 18,
  bend: 10,
  pad: 14,
}
const MAX_FLOW_WIDTH = 700
const NAME_TYPE = { size: 12, weight: 560, line: 16 }

function modelOption(entry: AgentOptions | undefined): ConfigOption | undefined {
  return entry?.config.find((o) => o.category === 'model' && o.type === 'select')
}

function levelOption(entry: AgentOptions | undefined, model: string | null) {
  if (modelHasNoLevels(entry?.noLevels, model)) return undefined
  return (
    (model === null ? undefined : entry?.levels[model]) ??
    entry?.config.find((o) => o.category === 'thought_level' && o.type === 'select')
  )
}

function pickFromOptions(
  entry: AgentOptions | undefined,
  agentId: AgentId,
  values: OptionValues,
  hostSpec: string | null,
): StepPick {
  const model = modelOption(entry)
  const chosen = model ? values[model.id] : undefined
  const modelValue =
    typeof chosen === 'string' ? chosen : typeof model?.value === 'string' ? model.value : null
  const level = levelOption(entry, modelValue)
  const effort = level ? values[level.id] : undefined
  return {
    agentId,
    model: modelValue,
    effort:
      typeof effort === 'string' ? effort : typeof level?.value === 'string' ? level.value : null,
    ...(hostSpec ? { host: hostSpec } : {}),
  }
}

function valuesFromPick(entry: AgentOptions | undefined, pick: StepPick): OptionValues {
  const values: OptionValues = {}
  const model = modelOption(entry)
  if (model && pick.model !== null) values[model.id] = pick.model
  const level = levelOption(entry, pick.model)
  if (level && pick.effort !== null) values[level.id] = pick.effort
  return values
}

/**
 * Main surface under New session's composer in Workflow mode: focuses exclusively on the selected
 * workflow's Schema flowchart (no embedded store grid, no manual Pace control). Switching between
 * AI generation, local library workflows and Marketplace templates happens inside the top-left
 * picker popover, and clicking any step node opens an inline model/host override bar.
 */
export function WorkflowLaunchCard({
  hostId,
  projectPath,
  firstAgentId,
  onSelectChange,
}: {
  hostId: string | null
  projectPath: string
  firstAgentId: AgentId | null
  onSelectChange?: () => void
}) {
  const { t } = useTranslation(['session', 'tasks', 'common'])
  const workflows = useHostWorkflows(hostId)
  const storedSelection = useWorkflowChoice((s) => s.selections[projectPath])
  const modelPolicy = useWorkflowChoice((s) => s.modelPolicy)
  const stepPins = useWorkflowChoice((s) => s.stepPins)
  const aiPrefs = useWorkflowChoice((s) => s.aiPrefs)
  const selection = useMemo(
    () => resolveWorkflowSelection(storedSelection, workflows.entries),
    [storedSelection, workflows.entries],
  )

  const [pickerOpen, setPickerOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [approving, setApproving] = useState(false)

  // Lazy-load Marketplace workflow listings only when the picker opens.
  const scope = useMemo(() => (hostId === null ? LOCAL_SCOPE : hostScope(hostId)), [hostId])
  const marketScopeKey = communityScopeKey({ kind: 'workflow' })
  const marketPages = scope.useMarketplaceStore((s) => s.communityPages[marketScopeKey])
  useEffect(() => {
    if (!pickerOpen) return
    void scope.useMarketplaceStore.getState().ensureCommunity({ kind: 'workflow' })
  }, [pickerOpen, scope])

  // Fetch the selected Marketplace template's parsed Schema so the main card draws its flowchart.
  const marketListingId = selection.kind === 'market' ? selection.listingId : null
  const [marketFlowState, setMarketFlowState] = useState<{
    id: string
    flow: CommunityWorkflow | null
    error: string | null
  } | null>(null)
  useEffect(() => {
    if (!marketListingId) return
    let active = true
    hostAt(hostId, 'market.communityWorkflow', { id: marketListingId })
      .then((flow) => {
        if (active) setMarketFlowState({ id: marketListingId, flow, error: null })
      })
      .catch((error: unknown) => {
        if (active)
          setMarketFlowState({ id: marketListingId, flow: null, error: errorMessage(error) })
      })
    return () => {
      active = false
    }
  }, [hostId, marketListingId])

  const libraryEntry =
    selection.kind === 'library'
      ? (workflows.entries.find((e) => e.id === selection.workflowId) ?? null)
      : null
  const marketWorkflow =
    marketListingId && marketFlowState?.id === marketListingId ? marketFlowState.flow : null
  const marketError =
    marketListingId && marketFlowState?.id === marketListingId ? marketFlowState.error : null
  const marketLoading =
    marketListingId !== null && (marketFlowState === null || marketFlowState.id !== marketListingId)

  const activeWorkflow: Workflow | null =
    selection.kind === 'library'
      ? (libraryEntry?.workflow ?? null)
      : selection.kind === 'market'
        ? (marketWorkflow?.workflow ?? null)
        : null

  const effectivePins = useMemo(
    () => ({ ...(libraryEntry?.pins ?? {}), ...stepPins }),
    [libraryEntry?.pins, stepPins],
  )
  const blocked = libraryEntry ? workflowBlocked(libraryEntry) : null

  const triggerLabel =
    selection.kind === 'ai'
      ? t('newSession.workflow.aiGenerateLabel')
      : selection.kind === 'market'
        ? selection.name
        : libraryEntry
          ? workflowName(libraryEntry)
          : t('newSession.workflow.label')

  const sourceMeta =
    selection.kind === 'ai'
      ? t('newSession.workflow.aiGenerateSubtitle')
      : selection.kind === 'market'
        ? t('newSession.workflow.marketAutoAddMeta', { handle: `@${selection.handle}` })
        : libraryEntry
          ? t('newSession.workflow.libraryMeta', {
              count: libraryEntry.workflow?.steps.length ?? 0,
            })
          : ''

  const allTools = useMemo(() => {
    if (!activeWorkflow) return []
    const set = new Set<string>()
    for (const step of activeWorkflow.steps) {
      for (const name of step.tools.mcp) set.add(name)
      for (const name of step.tools.skills) set.add(name)
    }
    return [...set]
  }, [activeWorkflow])

  const selectedStep = useMemo(
    () =>
      activeWorkflow && selectedStepId
        ? (activeWorkflow.steps.find((s) => s.id === selectedStepId) ?? null)
        : null,
    [activeWorkflow, selectedStepId],
  )

  const q = search.trim().toLowerCase()
  const filteredLibrary = useMemo(
    () =>
      workflows.entries.filter((entry) => {
        if (!q) return true
        const hay = `${workflowName(entry)} ${entry.workflow ? stepChain(entry.workflow) : ''}`
        return hay.toLowerCase().includes(q)
      }),
    [workflows.entries, q],
  )
  const installedListingIds = useMemo(() => {
    const ids = new Set<string>()
    for (const entry of workflows.entries) {
      if (entry.origin?.kind === 'community') ids.add(entry.origin.listingId)
    }
    return ids
  }, [workflows.entries])
  const filteredMarket = useMemo(() => {
    const items = marketPages?.items ?? []
    return items.filter((item) => {
      if (installedListingIds.has(item.id)) return false
      if (!q) return true
      return `${item.name} ${item.description} ${item.handle}`.toLowerCase().includes(q)
    })
  }, [marketPages?.items, installedListingIds, q])

  const pickTarget = (next: WorkflowSelection) => {
    chooseWorkflowSelection(projectPath, next)
    setSelectedStepId(null)
    setPickerOpen(false)
    onSelectChange?.()
  }

  const approveLibraryEntry = async () => {
    if (!libraryEntry) return
    setApproving(true)
    try {
      await hostAt(hostId, 'workflows.approve', {
        workflowId: libraryEntry.id,
        hash: libraryEntry.hash,
      })
      await useWorkflowsStore.getState().load(hostId)
      toast(
        t('newSession.workflow.approvedToast', { name: workflowName(libraryEntry) }),
        undefined,
        {
          tone: 'success',
        },
      )
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setApproving(false)
    }
  }

  const flowMetrics = useMemo(() => {
    if (!activeWorkflow) return CARD_FLOW_METRICS
    const maxLines = Math.max(
      1,
      ...activeWorkflow.steps.map((step) =>
        Math.min(
          2,
          wrappedLines(
            localStepName(activeWorkflow, step.id),
            NAME_TYPE.size,
            NAME_TYPE.weight,
            CARD_FLOW_METRICS.nodeH - 36,
          ),
        ),
      ),
    )
    return { ...CARD_FLOW_METRICS, nodeW: Math.max(54, 34 + maxLines * NAME_TYPE.line) }
  }, [activeWorkflow])

  const edgeLabel = (edge: FlowEdge) => {
    if (!activeWorkflow) return null
    if (!edge.back && edge.points.length <= 4) return null
    if (edge.outcomes.length > 0) {
      return edge.outcomes
        .map((o) => outcomeTitle(activeWorkflow, edge.from, o))
        .join(t('tasks:or'))
    }
    return t('tasks:flow.youSendBack')
  }

  const otherHosts = useOtherHosts()
  const hostLabelFor = (spec: string | null | undefined): string | null => {
    if (!spec || isLocalHostAlias(spec)) return null
    return (
      otherHosts.find((h) => h.id === spec || h.name.toLowerCase() === spec.trim().toLowerCase())
        ?.name ?? spec
    )
  }

  return (
    <div className="mt-3.5 w-full rounded-[15px] bg-surface shadow-(--thread-card-shadow)">
      {/* Card top bar: left workflow picker + source subtitle; right quiet Edit button */}
      <div className="flex items-center gap-2.5 border-b border-(--thread-line) px-3 py-2">
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger
            render={
              <button
                type="button"
                className="inline-flex h-7.5 max-w-[300px] items-center gap-1.5 rounded-[8.5px] bg-subtle pr-2.5 pl-2 text-ui font-medium text-primary shadow-[inset_0_0_0_0.5px_var(--border-default)] transition-colors hover:bg-hover focus-visible:ring-[1.5px] focus-visible:ring-(--focus)"
              />
            }
          >
            <Glyph
              icon={selection.kind === 'ai' ? SparklesIcon : WORKFLOW_ICON}
              size={14}
              className={cn(
                'shrink-0',
                selection.kind === 'ai' ? 'text-(--agent-violet)' : 'text-(--control-on)',
              )}
            />
            <span className="truncate">{triggerLabel}</span>
            <Glyph icon={ArrowDown01Icon} size={12} className="shrink-0 text-tertiary" />
          </PopoverTrigger>
          <PopoverContent
            side="bottom"
            align="start"
            sideOffset={6}
            className="w-[440px] max-w-[92vw] overflow-hidden p-0 shadow-(--thread-float-shadow)"
          >
            <div className="flex items-center gap-2 border-b border-(--thread-line) px-3 py-2 text-tertiary">
              <Glyph icon={Search01Icon} size={13} className="shrink-0" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('newSession.workflow.pickerSearch')}
                className="min-w-0 flex-1 bg-transparent text-meta text-primary outline-none placeholder:text-tertiary"
              />
            </div>
            <div className="flex max-h-[340px] flex-col gap-0.5 overflow-y-auto p-1.5">
              {/* Pinned AI workflow generation option */}
              <button
                type="button"
                onClick={() => pickTarget({ kind: 'ai' })}
                className={cn(
                  'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover',
                  selection.kind === 'ai' && 'bg-(--control-on-tint)',
                )}
              >
                <Glyph
                  icon={SparklesIcon}
                  size={14}
                  className="mt-0.5 shrink-0 text-(--agent-violet)"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center justify-between gap-2 text-meta font-medium text-primary">
                    <span>{t('newSession.workflow.aiGenerateOption')}</span>
                    {selection.kind === 'ai' && (
                      <Glyph icon={Tick02Icon} size={13} className="shrink-0 text-(--control-on)" />
                    )}
                  </span>
                  <span className="mt-0.5 block truncate text-small text-secondary">
                    {t('newSession.workflow.aiGenerateOptionHint')}
                  </span>
                </span>
              </button>

              {/* Local library workflows */}
              {filteredLibrary.length > 0 && (
                <>
                  <div className="flex items-center justify-between px-2.5 pt-2 pb-1 text-small font-semibold text-tertiary">
                    <span>{t('newSession.workflow.libraryGroup')}</span>
                    <span className="tabular-nums">{filteredLibrary.length}</span>
                  </div>
                  {filteredLibrary.map((entry) => {
                    const active = selection.kind === 'library' && selection.workflowId === entry.id
                    const entryBlocked = workflowBlocked(entry)
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        onClick={() => pickTarget({ kind: 'library', workflowId: entry.id })}
                        className={cn(
                          'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-hover',
                          active && 'bg-(--control-on-tint)',
                        )}
                      >
                        <Glyph
                          icon={WORKFLOW_ICON}
                          size={14}
                          className={cn(
                            'mt-0.5 shrink-0',
                            active ? 'text-(--control-on)' : 'text-icon',
                          )}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5 text-meta font-medium text-primary">
                            <span className="truncate">{workflowName(entry)}</span>
                            {entryBlocked && (
                              <span
                                className={cn(
                                  'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
                                  entryBlocked === 'unreadable'
                                    ? 'bg-(--danger-tint) text-danger'
                                    : 'bg-(--warning-tint) text-warning',
                                )}
                              >
                                {t(`newSession.workflow.blocked.${entryBlocked}`)}
                              </span>
                            )}
                            {active && (
                              <Glyph
                                icon={Tick02Icon}
                                size={13}
                                className="ml-auto shrink-0 text-(--control-on)"
                              />
                            )}
                          </span>
                          <span className="mt-0.5 block truncate text-small text-secondary">
                            {entry.workflow
                              ? stepChain(entry.workflow)
                              : t('newSession.workflow.unreadableHint')}
                          </span>
                        </span>
                      </button>
                    )
                  })}
                </>
              )}

              {/* Marketplace workflow templates */}
              <div className="flex items-center justify-between px-2.5 pt-2 pb-1 text-small font-semibold text-tertiary">
                <span>{t('newSession.workflow.marketGroup')}</span>
                <span className="font-normal">{t('newSession.workflow.marketGroupHint')}</span>
              </div>
              {marketPages?.loading && filteredMarket.length === 0 ? (
                <div className="flex flex-col gap-1.5 px-2 py-1">
                  <Skeleton className="h-9 w-full rounded-lg" />
                  <Skeleton className="h-9 w-full rounded-lg" />
                </div>
              ) : filteredMarket.length > 0 ? (
                filteredMarket.slice(0, 8).map((item) => {
                  const active = selection.kind === 'market' && selection.listingId === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() =>
                        pickTarget({
                          kind: 'market',
                          listingId: item.id,
                          name: item.name,
                          handle: item.handle,
                          summary: item.description,
                        })
                      }
                      className={cn(
                        'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-hover',
                        active && 'bg-(--control-on-tint)',
                      )}
                    >
                      <Glyph
                        icon={Store01Icon}
                        size={14}
                        className={cn(
                          'mt-0.5 shrink-0',
                          active ? 'text-(--control-on)' : 'text-icon',
                        )}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 text-meta font-medium text-primary">
                          <span className="truncate">{item.name}</span>
                          <span className="shrink-0 text-small font-normal text-tertiary">
                            @{item.handle}
                          </span>
                          {active && (
                            <Glyph
                              icon={Tick02Icon}
                              size={13}
                              className="ml-auto shrink-0 text-(--control-on)"
                            />
                          )}
                        </span>
                        <span className="mt-0.5 block truncate text-small text-secondary">
                          {item.description}
                        </span>
                      </span>
                    </button>
                  )
                })
              ) : (
                <p className="px-2.5 py-1.5 text-small text-tertiary">
                  {marketPages && !marketPages.signedIn
                    ? t('newSession.workflow.marketSignedOut')
                    : t('newSession.workflow.marketEmpty')}
                </p>
              )}
            </div>
            <div className="flex items-center justify-between border-t border-(--thread-line) bg-app px-3 py-1.5 text-small text-secondary">
              <span className="truncate">{t('newSession.workflow.pickerFooter')}</span>
              <button
                type="button"
                onClick={() => {
                  setPickerOpen(false)
                  openMarketplace({ tab: 'workflow', hostId })
                }}
                className="shrink-0 font-medium text-link hover:underline"
              >
                {t('newSession.workflow.browseMarketplace')}
              </button>
            </div>
          </PopoverContent>
        </Popover>

        <span className="min-w-0 truncate text-small text-tertiary">{sourceMeta}</span>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              openWorkflowEditor(selection.kind === 'library' ? selection.workflowId : null, hostId)
            }
          >
            <Glyph icon={PencilEdit02Icon} size={12} />
            <span>{t('newSession.workflow.editSchema')}</span>
          </Button>
        </div>
      </div>

      {/* Main Schema flowchart canvas */}
      <div className="flex flex-col gap-2.5 rounded-b-[15px] bg-(--thread-card) px-4 py-3.5">
        {selection.kind === 'ai' ? (
          <div className="flex flex-col items-center gap-3 py-2 text-center">
            <div className="flex flex-wrap items-center justify-center gap-2 text-tertiary">
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-dashed border-(--border-strong) bg-surface px-2.5 py-1.5 text-small text-secondary">
                <Glyph icon={SparklesIcon} size={12} className="text-(--agent-violet)" />
                {t('newSession.workflow.aiStep1')}
              </span>
              <Glyph icon={ArrowRight01Icon} size={12} />
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-dashed border-(--border-strong) bg-surface px-2.5 py-1.5 text-small text-secondary">
                <Glyph icon={Layers01Icon} size={12} />
                {t('newSession.workflow.aiStep2')}
              </span>
              <Glyph icon={ArrowRight01Icon} size={12} />
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-dashed border-(--border-strong) bg-surface px-2.5 py-1.5 text-small text-secondary">
                <Glyph icon={CheckmarkCircle02Icon} size={12} />
                {t('newSession.workflow.aiStep3')}
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-1.5">
              {(
                [
                  ['preferMarket', Store01Icon, 'newSession.workflow.aiPrefMarket'],
                  ['addReview', CheckmarkCircle02Icon, 'newSession.workflow.aiPrefReview'],
                  ['allowParallel', ComputerIcon, 'newSession.workflow.aiPrefParallel'],
                ] as const
              ).map(([key, icon, labelKey]) => {
                const on = aiPrefs[key]
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => toggleWorkflowAiPref(key)}
                    className={cn(
                      'inline-flex h-6.5 items-center gap-1.5 rounded-full px-2.5 text-small transition-colors',
                      on
                        ? 'bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] font-medium text-(--agent-violet) shadow-[inset_0_0_0_0.5px_color-mix(in_srgb,var(--agent-violet)_32%,transparent)]'
                        : 'bg-surface text-secondary shadow-(--thread-card-shadow) hover:text-primary',
                    )}
                  >
                    <Glyph icon={icon} size={11} />
                    <span>{t(labelKey)}</span>
                  </button>
                )
              })}
            </div>
          </div>
        ) : marketLoading ? (
          <div className="flex items-center justify-center gap-3 py-5">
            <Skeleton className="h-14 w-36 rounded-xl" />
            <Skeleton className="h-14 w-36 rounded-xl" />
            <Skeleton className="h-14 w-36 rounded-xl" />
          </div>
        ) : activeWorkflow ? (
          <>
            <div className="flex justify-center overflow-x-auto py-1">
              <SidewaysFlow
                workflow={activeWorkflow}
                metrics={flowMetrics}
                scale={(width) => MAX_FLOW_WIDTH / width}
                labelOf={edgeLabel}
                labelClassName="text-[10px]"
                step={(step, index) => {
                  const pin = effectivePins[step.id] ?? null
                  const remoteHost = hostLabelFor(pin?.host ?? step.host)
                  const selected = selectedStepId === step.id
                  const name = localStepName(activeWorkflow, step.id)
                  const isFirstManual =
                    index === 0 && modelPolicy === 'manual' && !pin && firstAgentId !== null
                  const pinHostId =
                    pin?.host && !isLocalHostAlias(pin.host)
                      ? (otherHosts.find((h) => h.id === pin.host || h.name === pin.host)?.id ??
                        hostId)
                      : hostId
                  const pinModelLabel = pin
                    ? (pickNames(
                        optionsOn(useAgentOptionsStore.getState(), pinHostId)[pin.agentId],
                        pin,
                      ).model ?? agentName(pin.agentId, pinHostId))
                    : null

                  return (
                    <button
                      type="button"
                      title={step.hint ? `${name} · ${step.hint}` : name}
                      disabled={step.by === 'you'}
                      onClick={() =>
                        step.by === 'agent' &&
                        setSelectedStepId((cur) => (cur === step.id ? null : step.id))
                      }
                      className={cn(
                        'flex size-full flex-col justify-between overflow-hidden rounded-[10px] bg-card px-2.5 py-2 text-left shadow-(--thread-card-shadow) transition-shadow',
                        step.by === 'agent' &&
                          'cursor-pointer hover:shadow-(--thread-float-shadow)',
                        selected &&
                          'ring-[1.5px] ring-(--control-on) ring-offset-0 shadow-[0_0_0_3px_var(--control-on-tint)]',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="shrink-0 text-[10px] font-semibold text-(--thread-faint) tabular-nums">
                          {index + 1}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-meta font-medium text-(--thread-ink)">
                          <Phrase text={name} />
                        </span>
                        {step.youReview && step.by !== 'you' && (
                          <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--attention)_11%,transparent)] px-1.5 py-0.5 text-[9.5px] font-medium text-(--attention)">
                            {t('newSession.workflow.reviewBadge')}
                          </span>
                        )}
                        {step.reviewOf.length > 0 && (
                          <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--agent-violet)_11%,transparent)] px-1.5 py-0.5 text-[9.5px] font-medium text-(--agent-violet)">
                            {t('newSession.workflow.crossReviewBadge')}
                          </span>
                        )}
                      </span>
                      <span className="flex min-w-0 items-center gap-1.5 text-[10.5px]">
                        {step.by === 'you' ? (
                          <span className="inline-flex items-center gap-1 text-(--attention)">
                            <Glyph icon={UserIcon} size={10} />
                            <span className="truncate">{t('newSession.workflow.byYouNode')}</span>
                          </span>
                        ) : pin ? (
                          <span className="inline-flex min-w-0 items-center gap-1 text-secondary">
                            <Glyph icon={PinIcon} size={10} className="shrink-0" />
                            <span className="truncate">{pinModelLabel}</span>
                          </span>
                        ) : isFirstManual ? (
                          <span className="inline-flex min-w-0 items-center gap-1 text-secondary">
                            <AgentMark agent={firstAgentId} size={10} hostId={hostId} />
                            <span className="truncate">{agentName(firstAgentId, hostId)}</span>
                          </span>
                        ) : (
                          <span className="inline-flex min-w-0 items-center gap-1 text-(--agent-violet)">
                            <Glyph icon={SparklesIcon} size={10} className="shrink-0" />
                            <span className="truncate">{t('newSession.workflow.autoNode')}</span>
                          </span>
                        )}
                        {remoteHost && (
                          <span className="ml-auto max-w-16 shrink-0 truncate rounded bg-(--control-on-tint) px-1 py-0.5 text-[9.5px] font-medium text-(--control-on)">
                            {remoteHost}
                          </span>
                        )}
                      </span>
                    </button>
                  )
                }}
                end={(end) => (
                  <span
                    title={t(`tasks:flow.end.${end}`)}
                    className="grid size-full place-items-center rounded-full bg-card text-(--thread-faint) shadow-(--thread-card-shadow)"
                  >
                    {end === 'done' ? (
                      <Glyph icon={Tick02Icon} size={11} className="text-(--thread-done)" />
                    ) : (
                      <span className="size-1.5 rounded-[2px] bg-current" />
                    )}
                  </span>
                )}
              />
            </div>

            {/* Blocked / pending approval inline prompt */}
            {blocked && libraryEntry && (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-(--warning-tint) px-3 py-2 text-small text-warning">
                <span className="min-w-0 truncate">
                  {blocked === 'unreadable'
                    ? (libraryEntry.problems[0]?.message ?? t('newSession.workflow.unreadableHint'))
                    : t('newSession.workflow.needsApprovalHint')}
                </span>
                {blocked !== 'unreadable' && (
                  <Button size="xs" disabled={approving} onClick={() => void approveLibraryEntry()}>
                    {t('newSession.workflow.approveNow')}
                  </Button>
                )}
              </div>
            )}

            {/* Inline per-step model & host override bar when a node is clicked */}
            {selectedStep && selectedStep.by === 'agent' ? (
              <StepOverrideBar
                step={selectedStep}
                stepTitle={localStepName(activeWorkflow, selectedStep.id)}
                hostId={hostId}
                currentPin={effectivePins[selectedStep.id] ?? null}
                onClose={() => setSelectedStepId(null)}
              />
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2 text-small text-tertiary">
                <span>{t('newSession.workflow.nodeClickHint')}</span>
                {allTools.length > 0 && (
                  <span className="inline-flex flex-wrap items-center gap-1">
                    <span>{t('newSession.workflow.toolsLabel')}</span>
                    {allTools.map((tool) => (
                      <code
                        key={tool}
                        className="rounded bg-[color-mix(in_srgb,var(--send)_10%,transparent)] px-1.5 py-0.5 font-mono text-[10.5px] text-(--send)"
                      >
                        {tool}
                      </code>
                    ))}
                  </span>
                )}
              </div>
            )}
          </>
        ) : (
          <p className="py-4 text-center text-meta text-danger">
            {marketError ?? t('newSession.workflow.unreadableHint')}
          </p>
        )}
      </div>
    </div>
  )
}

function StepOverrideBar({
  step,
  stepTitle,
  hostId,
  currentPin,
  onClose,
}: {
  step: WorkflowStep
  stepTitle: string
  hostId: string | null
  currentPin: StepPick | null
  onClose: () => void
}) {
  const { t } = useTranslation(['session', 'tasks', 'common'])
  const otherHosts = useOtherHosts()
  const localHostLabel = useLocalHostLabel(t('tasks:pin.thisComputer'))
  const initialHostSpec = currentPin?.host ?? step.host ?? null
  const matchedInitialHost =
    initialHostSpec && !isLocalHostAlias(initialHostSpec)
      ? (otherHosts.find(
          (h) =>
            h.id === initialHostSpec ||
            h.name.toLowerCase() === initialHostSpec.trim().toLowerCase(),
        )?.id ?? initialHostSpec)
      : ''

  const [mode, setMode] = useState<'auto' | 'fixed'>(currentPin ? 'fixed' : 'auto')
  const [targetHost, setTargetHost] = useState(matchedInitialHost)
  const effectiveHostId =
    targetHost === '' ? hostId : otherHosts.some((h) => h.id === targetHost) ? targetHost : hostId
  const [agentId, setAgentId] = useState<AgentId | null>(currentPin?.agentId ?? null)
  const [values, setValues] = useState<OptionValues>(() =>
    currentPin
      ? valuesFromPick(
          optionsOn(useAgentOptionsStore.getState(), effectiveHostId)[currentPin.agentId],
          currentPin,
        )
      : {},
  )

  const showHostPicker =
    hostId === null && (otherHosts.length > 0 || Boolean(step.host && !isLocalHostAlias(step.host)))

  const applyPin = (nextAgentId: AgentId | null, nextValues: OptionValues, nextHost: string) => {
    if (!nextAgentId) {
      setDraftStepPin(step.id, null)
      return
    }
    const entry = optionsOn(useAgentOptionsStore.getState(), effectiveHostId)[nextAgentId]
    const hostSpec =
      nextHost !== '' ? nextHost : step.host && !isLocalHostAlias(step.host) ? 'local' : null
    setDraftStepPin(step.id, pickFromOptions(entry, nextAgentId, nextValues, hostSpec))
  }

  return (
    <div className="flex flex-col gap-2 rounded-xl bg-surface px-3 py-2.5 shadow-(--thread-card-shadow)">
      <div className="flex flex-wrap items-center gap-2 text-meta">
        <span className="font-medium text-primary">
          {t('newSession.workflow.stepStrategyLabel', { step: stepTitle })}
        </span>
        <div className="inline-flex rounded-lg bg-subtle p-0.5 shadow-[inset_0_0_0_0.5px_var(--border-subtle)]">
          <button
            type="button"
            onClick={() => {
              setMode('auto')
              setDraftStepPin(step.id, null)
            }}
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded-md px-2 text-small transition-colors',
              mode === 'auto'
                ? 'bg-surface font-medium text-primary shadow-xs'
                : 'text-secondary hover:text-primary',
            )}
          >
            <Glyph icon={SparklesIcon} size={11} className="text-(--agent-violet)" />
            <span>{t('newSession.workflow.stepAutoOption')}</span>
          </button>
          <button
            type="button"
            onClick={() => setMode('fixed')}
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded-md px-2 text-small transition-colors',
              mode === 'fixed'
                ? 'bg-surface font-medium text-primary shadow-xs'
                : 'text-secondary hover:text-primary',
            )}
          >
            <Glyph icon={PinIcon} size={11} />
            <span>{t('newSession.workflow.stepFixedOption')}</span>
          </button>
        </div>

        {showHostPicker && (
          <div className="ml-auto flex items-center gap-1.5">
            <span className="text-small text-tertiary">{t('tasks:pin.host')}</span>
            <select
              aria-label={t('tasks:pin.host')}
              value={targetHost}
              onChange={(e) => {
                const nextHost = e.target.value
                setTargetHost(nextHost)
                if (mode === 'fixed' && agentId) applyPin(agentId, values, nextHost)
              }}
              className="h-6.5 max-w-40 truncate rounded-md bg-subtle px-2 text-small text-primary outline-none focus-visible:ring-[1.5px] focus-visible:ring-(--focus)"
            >
              <option value="">{localHostLabel}</option>
              {otherHosts.map((other) => (
                <option key={other.id} value={other.id}>
                  {other.name}
                </option>
              ))}
            </select>
          </div>
        )}

        <button
          type="button"
          aria-label={t('common:actions.close')}
          onClick={onClose}
          className={cn(
            'grid size-6 place-items-center rounded-md text-tertiary hover:bg-hover hover:text-primary',
            !showHostPicker && 'ml-auto',
          )}
        >
          <Glyph icon={Cancel01Icon} size={12} />
        </button>
      </div>

      {mode === 'auto' ? (
        <div className="flex items-center gap-1.5 text-small text-secondary">
          <Glyph icon={SparklesIcon} size={12} className="shrink-0 text-(--agent-violet)" />
          <span>
            {step.hint
              ? t('newSession.workflow.stepAutoWithHint', { hint: step.hint })
              : t('newSession.workflow.stepAutoNoHint')}
          </span>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 text-small">
          <span className="text-tertiary">{t('newSession.workflow.stepFixedAgentLabel')}</span>
          <span className="inline-flex items-center rounded-lg bg-subtle">
            <AgentMenu
              only={runsSteps}
              agentId={agentId}
              values={values}
              hostId={effectiveHostId}
              onChoose={(id, model) => {
                setAgentId(id)
                const entry = optionsOn(useAgentOptionsStore.getState(), effectiveHostId)[id]
                const next = {
                  ...(picksOf(useAgentOptionsStore.getState(), effectiveHostId, id) ?? {}),
                }
                const option = modelOption(entry)
                if (option) {
                  if (model === null) delete next[option.id]
                  else next[option.id] = model
                }
                const settled = entry ? startValues(entry, next) : next
                setValues(settled)
                applyPin(id, settled, targetHost)
              }}
              onValues={(optionId, value) => {
                const next = { ...values, [optionId]: value }
                setValues(next)
                applyPin(agentId, next, targetHost)
              }}
            />
          </span>
        </div>
      )}
    </div>
  )
}
