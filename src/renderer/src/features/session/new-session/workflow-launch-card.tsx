import { useEffect, useMemo, useState } from 'react'
import {
  Add01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  ComputerIcon,
  Layers01Icon,
  Search01Icon,
  SparklesIcon,
  Store01Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CommunityWorkflow } from '@shared/market-community'
import type { StepPick, Workflow } from '@shared/workflow'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { openMarketplace, openWorkflowEditor } from '@renderer/stores/view'
import { useHostWorkflows, useWorkflowsStore } from '@renderer/stores/workflows'
import { WorkflowBlueprint } from './workflow-blueprint'
import {
  chooseWorkflowSelection,
  resolveWorkflowSelection,
  sortLibraryWorkflows,
  toggleWorkflowAiPref,
  useWorkflowChoice,
} from './workflow-choice'
import { stepChain, WORKFLOW_ICON, workflowBlocked, workflowName } from './workflow-picks'
import { WorkflowSwitcher } from './workflow-switcher'

const CARD_TONES = [
  'bg-[color-mix(in_srgb,var(--control-on)_11%,transparent)] text-(--control-on)',
  'bg-[color-mix(in_srgb,var(--thread-done)_12%,transparent)] text-(--thread-done)',
  'bg-[color-mix(in_srgb,var(--agent-teal)_12%,transparent)] text-(--agent-teal)',
] as const

/**
 * 新建会话页 Workflow 模式下的主承载区（A+B 组合）：
 * - 态①（未选中具体流程）：2×2 场景起手画廊（AI 自动规划 + 最近/常用已编排流程 + 一键呼出全部流程搜索切换器）；
 * - 态②（已选中流程）：直接呈现 P1 精工竖版执行蓝图（每步直显 Harness · Agent · Model · 思考弧盘 · Host，
 *   复杂流程自动启用封顶 Pan/Zoom + [DAG | List] 核对清单 + ⤢ 大图审配）。
 */
export function WorkflowLaunchCard({
  hostId,
  projectPath,
  sessionPick,
  onSelectChange,
}: {
  hostId: string | null
  projectPath: string
  /** 当前托盘 AgentPicker + 输入框 ModelMenu 选中的实时模型配置。 */
  sessionPick: StepPick | null
  onSelectChange?: () => void
}) {
  const { t } = useTranslation(['session', 'tasks', 'common'])
  const workflows = useHostWorkflows(hostId)
  const storedSelection = useWorkflowChoice((s) => s.selections[projectPath])
  const recentIds = useWorkflowChoice((s) => s.recentIds)
  const draftStepPins = useWorkflowChoice((s) => s.stepPins)
  const aiPrefs = useWorkflowChoice((s) => s.aiPrefs)

  const selection = useMemo(
    () => resolveWorkflowSelection(storedSelection, workflows.entries),
    [storedSelection, workflows.entries],
  )
  const sortedLibrary = useMemo(
    () => sortLibraryWorkflows(workflows.entries, recentIds),
    [workflows.entries, recentIds],
  )

  const [approving, setApproving] = useState(false)

  // 选中 Marketplace 模板时拉取其解析后的 Workflow Schema 用于蓝图展示。
  const marketListingId = selection?.kind === 'market' ? selection.listingId : null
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
    selection?.kind === 'library'
      ? (workflows.entries.find((e) => e.id === selection.workflowId) ?? null)
      : null
  const marketWorkflow =
    marketListingId && marketFlowState?.id === marketListingId ? marketFlowState.flow : null
  const marketError =
    marketListingId && marketFlowState?.id === marketListingId ? marketFlowState.error : null
  const marketLoading =
    marketListingId !== null && (marketFlowState === null || marketFlowState.id !== marketListingId)

  const activeWorkflow: Workflow | null =
    selection?.kind === 'library'
      ? (libraryEntry?.workflow ?? null)
      : selection?.kind === 'market'
        ? (marketWorkflow?.workflow ?? null)
        : null

  const blocked = libraryEntry ? workflowBlocked(libraryEntry) : null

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
        { tone: 'success' },
      )
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setApproving(false)
    }
  }

  // ==================== 态①：场景起手画廊（无厚重白框，2×2 呼吸感精选卡） ====================
  if (selection === null) {
    const featured = sortedLibrary.slice(0, 3)
    const remainingCount = Math.max(0, sortedLibrary.length - featured.length)

    return (
      <div className="mt-5 flex w-full flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2 px-1">
          <span className="text-small font-medium text-tertiary">
            {sortedLibrary.length > 0
              ? t('newSession.workflow.galleryHeading')
              : t('newSession.workflow.galleryHeadingEmpty')}
          </span>
          <div className="flex items-center gap-3 text-small text-tertiary">
            {sortedLibrary.length > 0 && (
              <WorkflowSwitcher
                hostId={hostId}
                projectPath={projectPath}
                selection={null}
                align="end"
                onSelectChange={onSelectChange}
                trigger={
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 transition-colors hover:text-primary"
                  >
                    <Glyph icon={Search01Icon} size={12} />
                    <span>
                      {t('newSession.workflow.allWorkflowsCount', { count: sortedLibrary.length })}
                    </span>
                  </button>
                }
              />
            )}
            <button
              type="button"
              onClick={() => openMarketplace({ tab: 'workflow', hostId })}
              className="inline-flex items-center gap-1 transition-colors hover:text-primary"
            >
              <Glyph icon={Store01Icon} size={12} />
              <span>{t('newSession.workflow.marketplaceShort')}</span>
            </button>
            <button
              type="button"
              onClick={() => openWorkflowEditor(null, hostId)}
              className="inline-flex items-center gap-1 transition-colors hover:text-primary"
            >
              <Glyph icon={Add01Icon} size={12} />
              <span>{t('newSession.workflow.newShort')}</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {/* 格 1：常驻 AI 按需规划卡片 */}
          <button
            type="button"
            onClick={() => {
              chooseWorkflowSelection(projectPath, { kind: 'ai' })
              onSelectChange?.()
            }}
            className="kettu-wf-starter-card flex items-start gap-3 rounded-[13px] bg-surface px-3.5 py-3 text-left shadow-(--thread-card-shadow) transition-all hover:-translate-y-0.5 hover:shadow-(--thread-float-shadow)"
          >
            <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-[9px] bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] text-(--agent-violet)">
              <Glyph icon={SparklesIcon} size={15} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex items-center justify-between gap-2">
                <span className="truncate text-meta font-medium text-primary">
                  {t('newSession.workflow.aiGenerateLabel')}
                </span>
                <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--agent-violet)_11%,transparent)] px-1.5 py-0.5 text-[10.5px] font-medium text-(--agent-violet)">
                  AI
                </span>
              </span>
              <span className="line-clamp-2 text-small leading-snug text-secondary">
                {t('newSession.workflow.aiGenerateOptionHint')}
              </span>
            </span>
          </button>

          {/* 格 2~4：用户最近/常用已编排工作流 */}
          {featured.map((entry, idx) => {
            const count = entry.workflow?.steps.length ?? 0
            const tone = CARD_TONES[idx % CARD_TONES.length]!
            return (
              <button
                key={entry.id}
                type="button"
                onClick={() => {
                  chooseWorkflowSelection(projectPath, { kind: 'library', workflowId: entry.id })
                  onSelectChange?.()
                }}
                className="kettu-wf-starter-card flex items-start gap-3 rounded-[13px] bg-surface px-3.5 py-3 text-left shadow-(--thread-card-shadow) transition-all hover:-translate-y-0.5 hover:shadow-(--thread-float-shadow)"
              >
                <span
                  className={cn(
                    'mt-0.5 grid size-8 shrink-0 place-items-center rounded-[9px]',
                    tone,
                  )}
                >
                  <Glyph icon={WORKFLOW_ICON} size={15} />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate text-meta font-medium text-primary">
                      {workflowName(entry)}
                    </span>
                    {count > 0 && (
                      <span className="shrink-0 rounded-full bg-subtle px-1.5 py-0.5 text-[10.5px] font-medium text-tertiary tabular-nums">
                        {t('newSession.workflow.stepCountShort', { count })}
                      </span>
                    )}
                  </span>
                  <span className="line-clamp-2 text-small leading-snug text-secondary">
                    {entry.workflow
                      ? stepChain(entry.workflow)
                      : t('newSession.workflow.unreadableHint')}
                  </span>
                </span>
              </button>
            )
          })}

          {/* 若本地还没有足够编排流程，柔和补一张引导逛市场卡片 */}
          {featured.length === 0 && (
            <button
              type="button"
              onClick={() => openMarketplace({ tab: 'workflow', hostId })}
              className="kettu-wf-starter-card flex items-start gap-3 rounded-[13px] bg-surface px-3.5 py-3 text-left shadow-(--thread-card-shadow) transition-all hover:-translate-y-0.5 hover:shadow-(--thread-float-shadow)"
            >
              <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-[9px] bg-subtle text-icon">
                <Glyph icon={Store01Icon} size={15} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-meta font-medium text-primary">
                  {t('newSession.workflow.addFromMarketplace')}
                </span>
                <span className="line-clamp-2 text-small leading-snug text-secondary">
                  {t('newSession.workflow.findMore')}
                </span>
              </span>
            </button>
          )}
        </div>

        {/* 超过 3 条已编排工作流时，底部一键呼出搜索切换器 */}
        {remainingCount > 0 && (
          <div className="flex justify-center pt-0.5">
            <WorkflowSwitcher
              hostId={hostId}
              projectPath={projectPath}
              selection={null}
              align="center"
              onSelectChange={onSelectChange}
              trigger={
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-small text-tertiary transition-colors hover:bg-hover hover:text-primary"
                >
                  <span>
                    {t('newSession.workflow.browseAllLibrary', { count: sortedLibrary.length })}
                  </span>
                  <Glyph icon={ArrowRight01Icon} size={12} />
                </button>
              }
            />
          </div>
        )}
      </div>
    )
  }

  // ==================== 态② - AI 自动规划轻面板 ====================
  if (selection.kind === 'ai') {
    const prefItems = [
      { key: 'preferMarket', icon: Store01Icon, labelKey: 'newSession.workflow.aiPrefMarket' },
      { key: 'addReview', icon: UserIcon, labelKey: 'newSession.workflow.aiPrefReview' },
      { key: 'allowParallel', icon: ComputerIcon, labelKey: 'newSession.workflow.aiPrefParallel' },
    ] as const
    return (
      <div className="kettu-wf-blueprint mt-3.5 flex w-full flex-col items-center gap-3 rounded-2xl px-4 py-4 text-center">
        <div className="flex flex-wrap items-center justify-center gap-2 text-tertiary">
          <span className="inline-flex items-center gap-1.5 rounded-xl bg-surface px-3 py-1.5 text-small font-medium text-primary shadow-(--thread-card-shadow)">
            <Glyph icon={SparklesIcon} size={12} className="text-(--agent-violet)" />
            {t('newSession.workflow.aiStep1')}
          </span>
          <Glyph icon={ArrowRight01Icon} size={12} />
          <span className="inline-flex items-center gap-1.5 rounded-xl bg-surface px-3 py-1.5 text-small font-medium text-primary shadow-(--thread-card-shadow)">
            <Glyph icon={Layers01Icon} size={12} className="text-(--control-on)" />
            {t('newSession.workflow.aiStep2')}
          </span>
          <Glyph icon={ArrowRight01Icon} size={12} />
          <span className="inline-flex items-center gap-1.5 rounded-xl border border-dashed border-(--border-strong) bg-surface px-3 py-1.5 text-small font-medium text-primary">
            <Glyph icon={CheckmarkCircle02Icon} size={12} />
            {t('newSession.workflow.aiStep3')}
          </span>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          {prefItems.map(({ key, icon, labelKey }) => {
            const on = aiPrefs[key]
            return (
              <button
                key={key}
                type="button"
                aria-pressed={on}
                onClick={() => toggleWorkflowAiPref(key)}
                className={cn(
                  'inline-flex h-6.5 items-center gap-1.5 rounded-full px-2.5 text-small transition-colors',
                  on
                    ? 'bg-surface font-medium text-primary shadow-(--thread-card-shadow)'
                    : 'bg-transparent text-tertiary hover:bg-hover hover:text-primary',
                )}
              >
                <Glyph icon={icon} size={11} />
                <span>{t(labelKey)}</span>
              </button>
            )
          })}
        </div>
      </div>
    )
  }

  // ==================== 态② - 已选工作流 / 市场模板：P1 精工竖版执行蓝图 ====================
  if (marketLoading) {
    return (
      <div className="kettu-wf-blueprint mt-3.5 flex w-full flex-col items-center gap-3 rounded-2xl p-6">
        <Skeleton className="h-16 w-[360px] max-w-full rounded-xl" />
        <Skeleton className="h-16 w-[360px] max-w-full rounded-xl" />
        <Skeleton className="h-16 w-[360px] max-w-full rounded-xl" />
      </div>
    )
  }

  if (!activeWorkflow) {
    return (
      <div className="mt-3.5 w-full rounded-2xl bg-surface px-4 py-4 text-center text-meta text-danger shadow-(--thread-card-shadow)">
        {marketError ?? t('newSession.workflow.unreadableHint')}
      </div>
    )
  }

  const workflowLabel =
    selection.kind === 'market'
      ? selection.name
      : libraryEntry
        ? workflowName(libraryEntry)
        : activeWorkflow.name

  return (
    <div className="flex w-full flex-col items-center">
      {/* 未审批或有本地修改的提醒横幅 */}
      {blocked && libraryEntry && (
        <div className="mt-3 flex w-full items-center justify-between gap-2 rounded-xl bg-(--warning-tint) px-3.5 py-2 text-small text-warning">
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

      <WorkflowBlueprint
        workflow={activeWorkflow}
        workflowId={selection.kind === 'library' ? selection.workflowId : null}
        workflowLabel={workflowLabel}
        hostId={hostId}
        sessionPick={sessionPick}
        workflowPins={libraryEntry?.pins ?? {}}
        draftPins={draftStepPins}
      />
    </div>
  )
}
