import { useEffect, useMemo, useState } from 'react'
import {
  Add01Icon,
  ArrowRight01Icon,
  ComputerIcon,
  PencilEdit02Icon,
  RefreshIcon,
  Search01Icon,
  SparklesIcon,
  Store01Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CommunityWorkflow } from '@shared/market-community'
import type { AgentId } from '@shared/thread'
import type { StepPick, Workflow } from '@shared/workflow'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { TurnDots } from '../turn-dots'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { openMarketplace, openWorkflowEditor } from '@renderer/stores/view'
import { useHostWorkflows, useWorkflowsStore } from '@renderer/stores/workflows'
import { WorkflowBlueprint } from './workflow-blueprint'
import {
  chooseWorkflowSelection,
  resolveWorkflowSelection,
  setAiPlannedDraft,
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
  agentId,
  sessionPick,
  onSelectChange,
}: {
  hostId: string | null
  projectPath: string
  agentId?: AgentId | null
  /** 当前托盘 AgentPicker + 输入框 ModelMenu 选中的实时模型配置。 */
  sessionPick: StepPick | null
  onSelectChange?: () => void
}) {
  const { t, i18n } = useTranslation(['session', 'tasks', 'common'])
  const workflows = useHostWorkflows(hostId)
  const storedSelection = useWorkflowChoice((s) => s.selections[projectPath])
  const recentIds = useWorkflowChoice((s) => s.recentIds)
  const draftStepPins = useWorkflowChoice((s) => s.stepPins)
  const aiPrefs = useWorkflowChoice((s) => s.aiPrefs)
  const aiDraft = useWorkflowChoice((s) => s.aiDraft)
  const [planInput, setPlanInput] = useState('')
  const [refineInput, setRefineInput] = useState('')
  const [planning, setPlanning] = useState(false)
  const [planError, setPlanError] = useState<string | null>(null)
  const [openingEditor, setOpeningEditor] = useState(false)

  const selection = useMemo(
    () => resolveWorkflowSelection(storedSelection, workflows.entries),
    [storedSelection, workflows.entries],
  )
  const sortedLibrary = useMemo(
    () => sortLibraryWorkflows(workflows.entries, recentIds),
    [workflows.entries, recentIds],
  )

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

  const runAiPlan = async (promptText: string, refine: boolean) => {
    const clean = promptText.trim()
    if (!clean || planning) return
    setPlanning(true)
    setPlanError(null)
    try {
      const result = await hostAt(hostId, 'workflows.plan', {
        prompt: clean,
        ...(refine && aiDraft ? { currentYaml: aiDraft.yaml, history: aiDraft.history } : {}),
        prefs: {
          addReview: aiPrefs.addReview,
          allowParallel: aiPrefs.allowParallel,
        },
        language: i18n.language || undefined,
        projectPath,
        ...(agentId ? { agentId } : {}),
      })
      if (!result.workflow || result.problems.length > 0) {
        setPlanError(result.problems[0]?.message ?? t('newSession.workflow.unreadableHint'))
        return
      }
      const nextHistory = [
        ...(refine && aiDraft ? aiDraft.history : []),
        { role: 'user' as const, text: clean },
        ...(result.summary ? [{ role: 'assistant' as const, text: result.summary }] : []),
      ].slice(-12)
      setAiPlannedDraft({
        yaml: result.yaml,
        workflow: result.workflow,
        summary: result.summary,
        history: nextHistory,
      })
      if (refine) setRefineInput('')
      else setPlanInput('')
      onSelectChange?.()
    } catch (error) {
      setPlanError(errorMessage(error))
    } finally {
      setPlanning(false)
    }
  }

  const openAiDraftInEditor = async () => {
    if (!aiDraft || openingEditor) return
    setOpeningEditor(true)
    try {
      const saved = await hostAt(hostId, 'workflows.save', {
        text: aiDraft.yaml,
        approve: true,
      })
      await useWorkflowsStore.getState().load(hostId)
      chooseWorkflowSelection(projectPath, { kind: 'library', workflowId: saved.entry.id })
      openWorkflowEditor(saved.entry.id, hostId)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setOpeningEditor(false)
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

  // ==================== 态② - AI 原地规划 & 持续对话微调 ====================
  if (selection.kind === 'ai') {
    const prefItems = [
      { key: 'addReview', icon: UserIcon, labelKey: 'newSession.workflow.aiPrefReview' },
      { key: 'allowParallel', icon: ComputerIcon, labelKey: 'newSession.workflow.aiPrefParallel' },
    ] as const

    if (aiDraft) {
      return (
        <div className="flex w-full flex-col items-center gap-2.5">
          <div className="kettu-wf-blueprint mt-3.5 flex w-full flex-col gap-2.5 rounded-2xl p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-small text-secondary">
                <Glyph icon={SparklesIcon} size={13} className="shrink-0 text-(--agent-violet)" />
                <span className="truncate">
                  {aiDraft.summary || t('newSession.workflow.aiDraftReadyHint')}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  size="xs"
                  variant="quiet"
                  disabled={openingEditor || planning}
                  onClick={() => void openAiDraftInEditor()}
                >
                  <Glyph icon={PencilEdit02Icon} size={11} />
                  <span>{t('newSession.workflow.aiOpenInEditor')}</span>
                </Button>
                <Button
                  size="xs"
                  variant="quiet"
                  disabled={planning}
                  onClick={() => {
                    setAiPlannedDraft(null)
                    setPlanError(null)
                  }}
                >
                  <Glyph icon={RefreshIcon} size={11} />
                  <span>{t('newSession.workflow.aiRegenerate')}</span>
                </Button>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={refineInput}
                disabled={planning}
                placeholder={t('newSession.workflow.aiRefinePlaceholder')}
                onChange={(e) => setRefineInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void runAiPlan(refineInput, true)
                  }
                }}
                className="h-8 min-w-0 flex-1 rounded-lg border border-(--border-subtle) bg-surface px-2.5 text-small text-primary outline-none placeholder:text-tertiary focus:border-(--focus)"
              />
              <Button
                size="xs"
                variant="secondary"
                disabled={planning || !refineInput.trim()}
                onClick={() => void runAiPlan(refineInput, true)}
              >
                {planning ? <TurnDots phase="working" /> : <Glyph icon={SparklesIcon} size={11} />}
                <span>{t('newSession.workflow.aiRefineButton')}</span>
              </Button>
            </div>
            {planError && <p className="text-small text-danger">{planError}</p>}
          </div>

          <WorkflowBlueprint
            workflow={aiDraft.workflow}
            workflowId={null}
            workflowLabel={aiDraft.workflow.name}
            hostId={hostId}
            sessionPick={sessionPick}
            workflowPins={{}}
            draftPins={draftStepPins}
          />
        </div>
      )
    }

    return (
      <div className="kettu-wf-blueprint mt-3.5 flex w-full flex-col gap-3 rounded-2xl p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-meta font-medium text-primary">
            <Glyph icon={SparklesIcon} size={13} className="text-(--agent-violet)" />
            <span>{t('newSession.workflow.aiPlanTitle')}</span>
          </span>
          <div className="flex flex-wrap items-center gap-1">
            {prefItems.map(({ key, icon, labelKey }) => {
              const on = aiPrefs[key]
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggleWorkflowAiPref(key)}
                  className={cn(
                    'inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11px] transition-colors',
                    on
                      ? 'bg-surface font-medium text-primary shadow-(--thread-card-shadow)'
                      : 'bg-transparent text-tertiary hover:bg-hover hover:text-primary',
                  )}
                >
                  <Glyph icon={icon} size={10.5} />
                  <span>{t(labelKey)}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex items-end gap-2">
          <textarea
            rows={2}
            value={planInput}
            disabled={planning}
            placeholder={t('newSession.workflow.aiPlanInputPlaceholder')}
            onChange={(e) => setPlanInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void runAiPlan(planInput, false)
              }
            }}
            className="min-h-14 min-w-0 flex-1 resize-none rounded-xl border border-(--border-subtle) bg-surface px-3 py-2 text-meta text-primary outline-none placeholder:text-tertiary focus:border-(--focus)"
          />
          <Button
            size="sm"
            disabled={planning || !planInput.trim()}
            onClick={() => void runAiPlan(planInput, false)}
            className="shrink-0"
          >
            {planning ? <TurnDots phase="working" /> : <Glyph icon={SparklesIcon} size={13} />}
            <span>
              {planning
                ? t('newSession.workflow.aiPlanning')
                : t('newSession.workflow.aiPlanButton')}
            </span>
          </Button>
        </div>

        {planError && <p className="text-small text-danger">{planError}</p>}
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
      {/* Only show error banner when the workflow YAML itself cannot be parsed; unapproved/changed
          workflows are approved seamlessly when clicking Start. */}
      {blocked === 'unreadable' && libraryEntry && (
        <div className="mt-3 flex w-full items-center justify-between gap-2 rounded-xl bg-(--danger-tint) px-3.5 py-2 text-small text-danger">
          <span className="min-w-0 truncate">
            {libraryEntry.problems[0]?.message ?? t('newSession.workflow.unreadableHint')}
          </span>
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
