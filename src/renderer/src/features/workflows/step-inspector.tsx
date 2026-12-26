// 工作流编排器右侧双 Tab 属性检查器（步骤属性 | 流程设置）。
// - 「步骤属性」：步骤名称、回车/失焦防断链提交的步骤 ID、执行方式与交付物、提示词、
//   分组式出口路由（下一步并行多选 / 退回前置步骤 + 禁止误点空目标）、以及可折叠高级区（模型提示、审阅、工具/角色、跨主机）。
// - 「流程设置」：完整承接原顶栏下方的简介、适用场景 when、全局退回上限、来源与无损多语言保留状态。

import { useImperativeHandle, useState, type ComponentProps, type Ref } from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  CodeIcon,
  Copy01Icon,
  Delete02Icon,
  GitForkIcon,
  MinusSignIcon,
  PlugSocketIcon,
  SparklesIcon,
  Store01Icon,
  UndoIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MAX_STEP_INPUT_CHOICES,
  MAX_TASK_STEPS,
  MAX_WORKFLOW_DURATION_MINUTES,
  MAX_WORKFLOW_PARALLEL,
  MAX_WORKFLOW_ROUNDS,
  STEP_PREFIX_CHARS,
  WORKFLOW_SHORT_NAME_CHARS,
  hostSupportsWorkflowParallel,
  type StepInputConfig,
  type StepMode,
  type StepOutput,
  type TaskEnd,
  type WireWorkflowEntry,
  type Workflow,
} from '@shared/workflow'
import {
  isDraftBackOutcome,
  validateStepIdCandidate,
  type StepIdValidationError,
  type WorkflowAstMetaPatch,
  type WorkflowAstOutcome,
  type WorkflowAstStep,
} from '@shared/workflow-ast'
import { shownFieldText, type TypedText } from '@shared/workflow-editor'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { SHEET } from '@renderer/features/shell/sheet'
import { BarGroup, BarRoom, TopBar } from '@renderer/features/shell/top-bar'
import { cn } from '@renderer/lib/utils'

export type InspectorTab = 'step' | 'workflow'

interface HostChoice {
  id: string
  name: string
}

export interface StepInspectorHandle {
  /** Commits the fields that otherwise wait for Enter or blur. */
  commitDrafts: () => void
  /** True when a blur-committed field holds unsynced user edits. */
  hasPendingDrafts: () => boolean
}

export interface StepInspectorProps {
  ref?: Ref<StepInspectorHandle>
  tab: InspectorTab
  onTabChange: (tab: InspectorTab) => void
  step: WorkflowAstStep | null
  allSteps: WorkflowAstStep[]
  workflow: Workflow | null
  workflowFormat: number | null
  workflowName: string
  workflowShortName: string
  workflowDescription: string
  workflowWhen: string
  globalSendBackLimit: number
  parallelLimit: number
  hostVersion?: string | null
  maxRounds: number | null
  maxDurationMinutes: number | null
  localesCount: number
  hasComments: boolean
  entry: WireWorkflowEntry | null
  isPlugin: boolean
  isCommunity: boolean
  saving: boolean
  otherHosts: readonly HostChoice[]
  localHostLabel: string
  disabled?: boolean
  saveDisabled?: boolean
  onPatchStep: (patch: Partial<WorkflowAstStep>) => void
  onPatchMeta: (patch: WorkflowAstMetaPatch) => void
  onUpgradeToV2?: () => void
  onSaveAsCopy: () => void
  onCopyYaml: () => void
  onClose?: () => void
  /** Whether it lies over the editor instead of beside it, and so takes the window's corner. */
  overlay: boolean
}

function stepModeDescKey(
  mode: StepMode,
):
  | 'editor.modeAutoDesc'
  | 'editor.modeInputDesc'
  | 'editor.modeCollabDesc'
  | 'editor.modeReviewDesc' {
  if (mode === 'input') return 'editor.modeInputDesc'
  if (mode === 'collab') return 'editor.modeCollabDesc'
  if (mode === 'review') return 'editor.modeReviewDesc'
  return 'editor.modeAutoDesc'
}

function stepIdErrorKey(
  err: Exclude<StepIdValidationError, null>,
):
  | 'editor.stepIdErrorEmpty'
  | 'editor.stepIdErrorLength'
  | 'editor.stepIdErrorFormat'
  | 'editor.stepIdErrorDuplicate' {
  if (err === 'empty') return 'editor.stepIdErrorEmpty'
  if (err === 'length') return 'editor.stepIdErrorLength'
  if (err === 'duplicate') return 'editor.stepIdErrorDuplicate'
  return 'editor.stepIdErrorFormat'
}

type TypedFieldProps = {
  /** The step or branch the text belongs to, so one's spaces never show in another. */
  owner: string
  value: string
  onValueChange: (text: string) => void
}

/** Holds a text as typed until blur, while each change goes to a document that trims it. */
function useTypedField({ owner, value, onValueChange }: TypedFieldProps) {
  const [typed, setTyped] = useState<TypedText | null>(null)
  return {
    value: shownFieldText(typed, owner, value),
    onChange: (e: { target: { value: string } }) => {
      setTyped({ owner, text: e.target.value })
      onValueChange(e.target.value)
    },
    onBlur: () => setTyped(null),
  }
}

function TypedInput({
  owner,
  value,
  onValueChange,
  ...props
}: TypedFieldProps & Omit<ComponentProps<'input'>, 'value' | 'onChange' | 'onBlur'>) {
  return <input type="text" {...props} {...useTypedField({ owner, value, onValueChange })} />
}

function TypedTextarea({
  owner,
  value,
  onValueChange,
  ...props
}: TypedFieldProps & Omit<ComponentProps<'textarea'>, 'value' | 'onChange' | 'onBlur'>) {
  return <textarea {...props} {...useTypedField({ owner, value, onValueChange })} />
}

export function StepInspector({
  ref,
  tab,
  onTabChange,
  step,
  allSteps,
  workflow,
  workflowFormat,
  workflowName,
  workflowShortName,
  workflowDescription,
  workflowWhen,
  globalSendBackLimit,
  parallelLimit,
  hostVersion,
  maxRounds,
  maxDurationMinutes,
  localesCount,
  hasComments,
  entry,
  isPlugin,
  isCommunity,
  saving,
  otherHosts,
  localHostLabel,
  disabled = false,
  saveDisabled = false,
  onPatchStep,
  onPatchMeta,
  onUpgradeToV2,
  onSaveAsCopy,
  onCopyYaml,
  onClose,
  overlay,
}: StepInspectorProps) {
  const { t } = useTranslation('tasks')
  const [mcpInput, setMcpInput] = useState('')
  const [skillInput, setSkillInput] = useState('')
  const [choiceInput, setChoiceInput] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)

  // 用关联 stepId 的草稿对象替代 useEffect 同步，避免 React 19 effect-setState 警告并防止输入中途断链/吞空格。
  const [idDraftState, setIdDraftState] = useState<{ stepId: string; value: string } | null>(null)
  const [roleDraftState, setRoleDraftState] = useState<{ stepId: string; value: string } | null>(
    null,
  )
  const [projectDraftState, setProjectDraftState] = useState<{
    stepId: string
    value: string
  } | null>(null)

  const activeIdDraft = step && idDraftState?.stepId === step.id ? idDraftState.value : null
  const idInputValue = activeIdDraft !== null ? activeIdDraft : (step?.id ?? '')
  const idValidationError =
    step && activeIdDraft !== null
      ? validateStepIdCandidate(allSteps, step.id, activeIdDraft)
      : null

  const roleInputValue =
    step && roleDraftState?.stepId === step.id ? roleDraftState.value : (step?.role ?? '')
  const projectInputValue =
    step && projectDraftState?.stepId === step.id ? projectDraftState.value : (step?.project ?? '')

  const commitStepId = () => {
    if (!step || activeIdDraft === null) return
    const err = validateStepIdCandidate(allSteps, step.id, activeIdDraft)
    const trimmed = activeIdDraft.trim()
    if (!err && trimmed !== step.id) {
      onPatchStep({ id: trimmed })
      toast(t('editor.stepIdRenamedToast', { id: trimmed }), undefined, { tone: 'success' })
    }
    setIdDraftState(null)
  }

  const commitRole = () => {
    if (!step || roleDraftState?.stepId !== step.id) return
    const trimmed = roleDraftState.value.trim()
    if (trimmed !== step.role) {
      onPatchStep({ role: trimmed })
    }
    setRoleDraftState(null)
  }

  const commitProject = () => {
    if (!step || projectDraftState?.stepId !== step.id) return
    const trimmed = projectDraftState.value.trim()
    if (trimmed !== step.project) {
      onPatchStep({ project: trimmed })
    }
    setProjectDraftState(null)
  }

  // Only one can be pending, since leaving a field commits it. The ID goes last: it renames the
  // step the others are written to.
  useImperativeHandle(ref, () => ({
    commitDrafts: () => {
      commitRole()
      commitProject()
      commitStepId()
    },
    hasPendingDrafts: () => {
      if (!step) return false
      if (idDraftState?.stepId === step.id && idDraftState.value.trim() !== step.id) return true
      if (roleDraftState?.stepId === step.id && roleDraftState.value.trim() !== (step.role ?? '')) {
        return true
      }
      if (
        projectDraftState?.stepId === step.id &&
        projectDraftState.value.trim() !== (step.project ?? '')
      ) {
        return true
      }
      return false
    },
  }))

  const otherSteps = step ? allSteps.filter((s) => s.id !== step.id) : []
  const stepIndex = step ? allSteps.findIndex((s) => s.id === step.id) : -1
  const forwardCandidates = stepIndex >= 0 ? allSteps.filter((_, ci) => ci > stepIndex) : []
  const backCandidates = stepIndex >= 0 ? allSteps.filter((_, ci) => ci < stepIndex) : []

  const updateOutcome = (index: number, patch: Partial<WorkflowAstOutcome>) => {
    if (!step) return
    const next = step.outcomes.map((o, i) => (i === index ? { ...o, ...patch } : o))
    onPatchStep({ outcomes: next })
  }

  const removeOutcome = (index: number) => {
    if (!step || step.outcomes.length <= 1) return
    onPatchStep({ outcomes: step.outcomes.filter((_, i) => i !== index) })
  }

  const addOutcome = () => {
    if (!step) return
    const nextTarget = allSteps[stepIndex + 1]?.id ?? allSteps[0]?.id
    const name = `Branch ${step.outcomes.length + 1}`
    const outcome: WorkflowAstOutcome =
      nextTarget && nextTarget !== step.id
        ? { name, to: [nextTarget], end: null, limit: null }
        : { name, to: [], end: 'done', limit: null }
    onPatchStep({ outcomes: [...step.outcomes, outcome] })
  }

  const toggleOutcomeTarget = (index: number, targetId: string) => {
    if (!step) return
    const current = step.outcomes[index]
    if (!current) return
    const targetIdx = allSteps.findIndex((s) => s.id === targetId)
    const isTargetBack = targetIdx !== -1 && targetIdx <= stepIndex
    const has = current.to.includes(targetId)

    // 拦截取消分支最后一个目标，防止产生非法的 `to: []` 空数组报错
    if (has && current.to.length <= 1) {
      toast(t('editor.outcomeMinTargetToast'), undefined, { tone: 'warning' })
      return
    }

    let nextTo: string[]
    if (has) {
      nextTo = current.to.filter((id) => id !== targetId)
    } else if (isTargetBack) {
      // 退回分支仅允许指向单个前置步骤
      nextTo = [targetId]
    } else {
      // 前向分支支持多选形成并行分叉，同时自动清理先前可能存在的退回目标
      const forwardOnly = current.to.filter((id) => {
        const idx = allSteps.findIndex((s) => s.id === id)
        return idx > stepIndex
      })
      nextTo = [...forwardOnly, targetId]
    }

    const stillBack = nextTo.some((id) => {
      const idx = allSteps.findIndex((s) => s.id === id)
      return idx !== -1 && idx <= stepIndex
    })
    updateOutcome(index, {
      end: null,
      to: nextTo,
      limit: stillBack ? current.limit : null,
    })
  }

  const addToolTag = (kind: 'mcp' | 'skills', raw: string) => {
    if (!step) return
    const val = raw.trim()
    if (!val) return
    const existing = step.tools[kind]
    if (existing.includes(val)) return
    onPatchStep({
      tools: {
        ...step.tools,
        [kind]: [...existing, val],
      },
    })
    if (kind === 'mcp') setMcpInput('')
    else setSkillInput('')
  }

  const removeToolTag = (kind: 'mcp' | 'skills', val: string) => {
    if (!step) return
    onPatchStep({
      tools: {
        ...step.tools,
        [kind]: step.tools[kind].filter((x) => x !== val),
      },
    })
  }

  const patchInputConfig = (patch: Partial<StepInputConfig>) => {
    if (!step) return
    const next: StepInputConfig = {
      ...(step.input ?? {}),
      ...patch,
    }
    onPatchStep({ input: next })
  }

  const addChoiceTag = (raw: string) => {
    if (!step) return
    const val = raw.trim()
    if (!val) return
    const existing = step.input?.choices ?? []
    if (existing.includes(val) || existing.length >= MAX_STEP_INPUT_CHOICES) return
    patchInputConfig({ choices: [...existing, val] })
    setChoiceInput('')
  }

  const removeChoiceTag = (val: string) => {
    if (!step) return
    const next = (step.input?.choices ?? []).filter((x) => x !== val)
    patchInputConfig({ choices: next.length > 0 ? next : undefined })
  }

  const advancedCount = step
    ? (step.hint.trim() ? 1 : 0) +
      (step.reviewOf.length > 0 ? 1 : 0) +
      (step.role.trim() ? 1 : 0) +
      (step.host.trim() ? 1 : 0) +
      step.tools.mcp.length +
      step.tools.skills.length
    : 0

  return (
    <aside className={cn(SHEET, 'flex h-full min-h-0 flex-col')}>
      {/* 与左侧 TopBar 同在标题行：内嵌「步骤属性 | 流程设置」双 Tab 与关闭按钮 */}
      <TopBar cornered={overlay} className="justify-between gap-2 px-3">
        <BarGroup className="min-w-0">
          <SegmentedControl<InspectorTab>
            aria-label={t('editor.inspectorTabsLabel')}
            variant="tray"
            size="sm"
            value={tab}
            onChange={onTabChange}
            options={[
              { value: 'step', label: t('editor.tabStepProps') },
              { value: 'workflow', label: t('editor.tabWorkflowSettings') },
            ]}
          />
        </BarGroup>
        <BarRoom fixed />
        {onClose && (
          <BarGroup className="shrink-0">
            <Button
              size="icon-sm"
              variant="quiet"
              aria-label={t('editor.closeInspector')}
              title={t('editor.closeInspector')}
              onClick={onClose}
            >
              <Glyph icon={Cancel01Icon} size={14} />
            </Button>
          </BarGroup>
        )}
      </TopBar>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <fieldset
          disabled={disabled}
          className="flex min-w-0 flex-col gap-3.5 px-3.5 py-3.5 disabled:opacity-60"
        >
          {tab === 'step' && step ? (
            <>
              {/* 基础信息：步骤名称 + 回车/失焦安全重命名步骤标识 ID */}
              <div className="flex flex-col gap-1.5">
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-small font-medium text-tertiary">
                      {t('editor.stepName')}
                    </span>
                    <input
                      type="text"
                      value={step.name}
                      onChange={(e) => onPatchStep({ name: e.target.value })}
                      className="h-8 rounded-lg border border-(--border-subtle) bg-surface px-2.5 text-meta text-primary shadow-(--thread-card-shadow) outline-none focus:border-(--focus) focus:ring-[2px] focus:ring-(--control-on-tint)"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="flex items-center justify-between text-small font-medium text-tertiary">
                      <span>{t('editor.stepId')}</span>
                      <span className="text-[calc(10px*var(--ui-scale))] font-normal opacity-75">
                        {t('editor.enterToCommit')}
                      </span>
                    </span>
                    <input
                      type="text"
                      value={idInputValue}
                      aria-invalid={Boolean(idValidationError)}
                      onChange={(e) => setIdDraftState({ stepId: step.id, value: e.target.value })}
                      onBlur={commitStepId}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          commitStepId()
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          setIdDraftState(null)
                        }
                      }}
                      className={cn(
                        'h-8 rounded-lg border bg-surface px-2.5 font-mono text-small text-primary shadow-(--thread-card-shadow) outline-none',
                        idValidationError
                          ? 'border-(--danger) ring-[2px] ring-(--danger-tint)'
                          : 'border-(--border-subtle) focus:border-(--focus) focus:ring-[2px] focus:ring-(--control-on-tint)',
                      )}
                    />
                  </label>
                </div>
                {idValidationError ? (
                  <p className="text-[calc(11px*var(--ui-scale))] text-danger">
                    {t(stepIdErrorKey(idValidationError), { id: idInputValue.trim() })}
                  </p>
                ) : activeIdDraft !== null && activeIdDraft.trim() !== step.id ? (
                  <p className="text-[calc(11px*var(--ui-scale))] text-tertiary">
                    {t('editor.stepIdCommitHint')}
                  </p>
                ) : null}
              </div>

              {/* Optional node prefix for sidebar & flat-view headers */}
              <label className="flex flex-col gap-1">
                <span className="text-small font-medium text-tertiary">
                  {t('editor.stepPrefixLabel')}
                </span>
                <TypedInput
                  maxLength={STEP_PREFIX_CHARS}
                  owner={step.id}
                  value={step.prefix}
                  placeholder={t('editor.stepPrefixPlaceholder', {
                    fallback: `${String(stepIndex + 1).padStart(2, '0')} ${step.name || step.id}`,
                  })}
                  onValueChange={(prefix) => onPatchStep({ prefix })}
                  className="h-8 rounded-lg border border-(--border-subtle) bg-surface px-2.5 text-meta text-primary shadow-(--thread-card-shadow) outline-none focus:border-(--focus) focus:ring-[2px] focus:ring-(--control-on-tint)"
                />
              </label>

              {/* Step mode (format: 2 first-class 4-way selector) */}
              <div className="flex flex-col gap-1.5">
                <span className="text-small font-medium text-tertiary">
                  {t('editor.stepModeLabel')}
                </span>
                <SegmentedControl<StepMode>
                  aria-label={t('editor.stepModeLabel')}
                  variant="tray"
                  size="sm"
                  value={step.mode}
                  onChange={(mode) => onPatchStep({ mode })}
                  options={[
                    { value: 'auto', label: t('editor.modeAuto') },
                    { value: 'input', label: t('editor.modeInput') },
                    { value: 'collab', label: t('editor.modeCollab') },
                    { value: 'review', label: t('editor.modeReview') },
                  ]}
                />
                <p className="text-small leading-relaxed text-tertiary">
                  {t(stepModeDescKey(step.mode))}
                </p>
              </div>

              {/* Output kind for agent steps */}
              {step.mode !== 'input' && (
                <label className="flex flex-col gap-1">
                  <span className="text-small font-medium text-tertiary">
                    {t('editor.outputLabel')}
                  </span>
                  <select
                    value={step.output}
                    onChange={(e) => onPatchStep({ output: e.target.value as StepOutput })}
                    className="h-8 rounded-lg border border-(--border-subtle) bg-surface px-2 text-meta text-primary shadow-(--thread-card-shadow) outline-none focus:border-(--focus) focus:ring-[2px] focus:ring-(--control-on-tint)"
                  >
                    <option value="note">{t('editor.outputNote')}</option>
                    <option value="document">{t('editor.outputDocument')}</option>
                  </select>
                </label>
              )}

              {/* User input widget options for `mode: 'input'` */}
              {step.mode === 'input' && (
                <div className="flex flex-col gap-2.5 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
                  <span className="text-small font-semibold text-primary">
                    {t('editor.inputConfigTitle')}
                  </span>
                  <label className="flex flex-col gap-1">
                    <span className="text-small text-tertiary">
                      {t('editor.inputPlaceholderLabel')}
                    </span>
                    <TypedInput
                      owner={step.id}
                      value={step.input?.placeholder ?? ''}
                      placeholder={t('editor.inputPlaceholderHint')}
                      onValueChange={(text) => patchInputConfig({ placeholder: text || undefined })}
                      className="h-8 rounded-lg bg-subtle px-2.5 text-small text-primary outline-none focus:ring-[1.5px] focus:ring-(--focus)"
                    />
                  </label>
                  <div className="flex items-center justify-between gap-2 rounded-lg bg-subtle px-2.5 py-2">
                    <span className="text-small text-primary">
                      {t('editor.inputAllowAttachments')}
                    </span>
                    <Switch
                      size="sm"
                      checked={step.input?.allowAttachments !== false}
                      onCheckedChange={(checked) => patchInputConfig({ allowAttachments: checked })}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-lg bg-subtle px-2.5 py-2">
                    <span className="text-small text-primary">{t('editor.inputRequired')}</span>
                    <Switch
                      size="sm"
                      checked={step.input?.required !== false}
                      onCheckedChange={(checked) => patchInputConfig({ required: checked })}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <span className="text-small text-tertiary">
                      {t('editor.inputChoicesLabel')}
                    </span>
                    {(step.input?.choices?.length ?? 0) > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {step.input?.choices?.map((choice) => (
                          <span
                            key={choice}
                            className="inline-flex items-center gap-1 rounded-md bg-subtle px-2 py-0.5 text-[calc(11px*var(--ui-scale))] text-primary"
                          >
                            <span>{choice}</span>
                            <button
                              type="button"
                              onClick={() => removeChoiceTag(choice)}
                              className="text-tertiary hover:text-danger"
                            >
                              <Glyph icon={Cancel01Icon} size={10} />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        value={choiceInput}
                        placeholder={t('editor.inputChoicesPlaceholder')}
                        onChange={(e) => setChoiceInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            addChoiceTag(choiceInput)
                          }
                        }}
                        className="h-7.5 min-w-0 flex-1 rounded-lg bg-subtle px-2 text-small text-primary outline-none focus:ring-[1.5px] focus:ring-(--focus)"
                      />
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!choiceInput.trim()}
                        onClick={() => addChoiceTag(choiceInput)}
                      >
                        {t('editor.addTag')}
                      </Button>
                    </div>
                  </div>
                </div>
              )}

              {/* 步骤提示词 */}
              <label className="flex flex-col gap-1">
                <span className="text-small font-medium text-tertiary">
                  {step.mode === 'input' ? t('editor.promptLabelHuman') : t('editor.promptLabel')}
                </span>
                <textarea
                  rows={4}
                  value={step.prompt}
                  onChange={(e) => onPatchStep({ prompt: e.target.value })}
                  className="min-h-24 resize-y rounded-lg border border-(--border-subtle) bg-surface p-2.5 text-meta leading-relaxed text-primary shadow-(--thread-card-shadow) outline-none focus:border-(--focus) focus:ring-[2px] focus:ring-(--control-on-tint)"
                />
              </label>

              {/* 出口与流向：分组展示前向并行与退回目标，彻底消除平铺混乱 */}
              <div className="flex flex-col gap-2.5 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-small font-semibold text-primary">
                    {t('editor.outcomesTitle')}
                  </span>
                  <Button size="xs" variant="outline" onClick={addOutcome}>
                    <Glyph icon={Add01Icon} size={11} />
                    <span>{t('editor.addOutcome')}</span>
                  </Button>
                </div>

                <div className="flex flex-col gap-2">
                  {step.outcomes.map((outcome, oi) => {
                    const isBack = isDraftBackOutcome(workflow, step.id, outcome)
                    const mode: 'steps' | TaskEnd = outcome.end ?? 'steps'
                    return (
                      <div
                        key={oi}
                        className={cn(
                          'flex flex-col gap-2 rounded-lg border p-2.5',
                          isBack
                            ? 'border-[color-mix(in_srgb,var(--warning)_24%,transparent)] bg-[color-mix(in_srgb,var(--warning-tint)_60%,var(--bg-app))]'
                            : 'border-(--border-subtle) bg-app',
                        )}
                      >
                        <div className="flex items-center gap-1.5">
                          <TypedInput
                            owner={step.id}
                            value={outcome.name}
                            placeholder={t('editor.outcomeNamePlaceholder')}
                            onValueChange={(name) => updateOutcome(oi, { name })}
                            className="h-7 min-w-0 flex-1 rounded-md border border-(--border-subtle) bg-surface px-2 text-small font-medium text-primary shadow-(--thread-card-shadow) outline-none focus:border-(--focus)"
                          />
                          <select
                            value={mode}
                            onChange={(e) => {
                              const val = e.target.value
                              if (val === 'done' || val === 'dropped') {
                                updateOutcome(oi, { end: val, to: [], limit: null })
                              } else {
                                const fallback =
                                  forwardCandidates[0]?.id ?? backCandidates[0]?.id ?? null
                                updateOutcome(oi, {
                                  end: null,
                                  to: fallback ? [fallback] : [],
                                  limit: null,
                                })
                              }
                            }}
                            className="h-7 rounded-md border border-(--border-subtle) bg-surface px-1.5 text-small text-secondary shadow-(--thread-card-shadow) outline-none focus:border-(--focus)"
                          >
                            <option value="steps">{t('editor.outcomeToSteps')}</option>
                            <option value="done">{t('editor.outcomeEndDone')}</option>
                            <option value="dropped">{t('editor.outcomeEndDropped')}</option>
                          </select>
                          {step.outcomes.length > 1 && (
                            <button
                              type="button"
                              title={t('editor.removeOutcome')}
                              onClick={() => removeOutcome(oi)}
                              className="grid size-7 shrink-0 place-items-center rounded-md text-tertiary hover:bg-(--danger-tint) hover:text-danger"
                            >
                              <Glyph icon={Delete02Icon} size={12} />
                            </button>
                          )}
                        </div>

                        {mode === 'steps' && (
                          <div className="flex flex-col gap-2">
                            {forwardCandidates.length > 0 && (
                              <div className="flex flex-col gap-1">
                                <span className="text-[calc(10.5px*var(--ui-scale))] text-tertiary">
                                  {t('editor.outcomeForwardGroup')}
                                </span>
                                <div className="flex flex-wrap gap-1">
                                  {forwardCandidates.map((candidate) => {
                                    const active = outcome.to.includes(candidate.id)
                                    return (
                                      <button
                                        key={candidate.id}
                                        type="button"
                                        onClick={() => toggleOutcomeTarget(oi, candidate.id)}
                                        className={cn(
                                          'inline-flex h-6 items-center gap-1 rounded-md px-2 text-[calc(11px*var(--ui-scale))] transition-colors',
                                          active
                                            ? 'bg-(--control-on-tint) font-medium text-(--control-on)'
                                            : 'bg-subtle text-secondary hover:text-primary',
                                        )}
                                      >
                                        <span>{candidate.name || candidate.id}</span>
                                      </button>
                                    )
                                  })}
                                </div>
                              </div>
                            )}

                            {backCandidates.length > 0 && (
                              <div className="flex flex-col gap-1">
                                <span className="text-[calc(10.5px*var(--ui-scale))] text-tertiary">
                                  {t('editor.outcomeBackGroup')}
                                </span>
                                <div className="flex flex-wrap gap-1">
                                  {backCandidates.map((candidate) => {
                                    const active = outcome.to.includes(candidate.id)
                                    return (
                                      <button
                                        key={candidate.id}
                                        type="button"
                                        onClick={() => toggleOutcomeTarget(oi, candidate.id)}
                                        className={cn(
                                          'inline-flex h-6 items-center gap-1 rounded-md px-2 text-[calc(11px*var(--ui-scale))] transition-colors',
                                          active
                                            ? 'bg-(--warning-tint) font-medium text-warning ring-[0.5px] ring-[color-mix(in_srgb,var(--warning)_24%,transparent)]'
                                            : 'bg-subtle text-secondary hover:text-primary',
                                        )}
                                      >
                                        <Glyph icon={UndoIcon} size={10} />
                                        <span>{candidate.name || candidate.id}</span>
                                      </button>
                                    )
                                  })}
                                </div>
                              </div>
                            )}

                            {outcome.to.length > 1 && (
                              <span className="inline-flex items-center gap-1 text-[calc(11px*var(--ui-scale))] text-(--control-on)">
                                <Glyph icon={GitForkIcon} size={11} />
                                <span>
                                  {t('editor.parallelTargetHint', { count: outcome.to.length })}
                                </span>
                              </span>
                            )}

                            {isBack && (
                              <div className="flex items-center justify-between gap-2 pt-0.5">
                                <span className="inline-flex items-center gap-1 text-[calc(11px*var(--ui-scale))] text-warning">
                                  <Glyph icon={UndoIcon} size={11} />
                                  <span>{t('editor.backLimitLabel')}</span>
                                </span>
                                <select
                                  value={outcome.limit ?? ''}
                                  onChange={(e) =>
                                    updateOutcome(oi, {
                                      limit: e.target.value ? Number(e.target.value) : null,
                                    })
                                  }
                                  className="h-6.5 rounded-md border border-(--border-subtle) bg-surface px-1.5 text-[calc(11px*var(--ui-scale))] text-primary shadow-(--thread-card-shadow) outline-none"
                                >
                                  <option value="">
                                    {t('editor.inheritGlobalLimit', { count: globalSendBackLimit })}
                                  </option>
                                  {[1, 2, 3, 4, 5, 8, 10].map((n) => (
                                    <option key={n} value={n}>
                                      {t('editor.backLimitTimes', { count: n })}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* 可折叠高级配置区：模型偏好提示、交叉审查、工具/角色、跨主机 */}
              {step.mode !== 'input' && (
                <div className="shrink-0 overflow-hidden rounded-xl bg-surface shadow-(--thread-card-shadow)">
                  <button
                    type="button"
                    onClick={() => setAdvancedOpen((v) => !v)}
                    aria-expanded={advancedOpen}
                    className="flex h-9.5 w-full items-center justify-between gap-2 px-3 text-left text-small font-semibold text-primary transition-colors hover:bg-hover"
                  >
                    <span>{t('editor.advancedSectionTitle')}</span>
                    <span className="inline-flex items-center gap-1.5 text-[calc(11px*var(--ui-scale))] font-normal text-tertiary">
                      {advancedCount > 0 ? (
                        <span className="rounded-md bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] px-1.5 py-0.5 font-medium text-(--agent-violet)">
                          {t('editor.advancedConfiguredCount', { count: advancedCount })}
                        </span>
                      ) : (
                        <span>{t('editor.advancedDefault')}</span>
                      )}
                      <Glyph
                        icon={ArrowDown01Icon}
                        size={13}
                        className={cn('transition-transform', advancedOpen && 'rotate-180')}
                      />
                    </span>
                  </button>

                  {advancedOpen && (
                    <div className="flex flex-col gap-3 border-t border-(--border-subtle) p-3">
                      {/* 模型偏好提示（保持环境无关，不写死具体模型） */}
                      <div className="flex flex-col gap-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-small font-medium text-tertiary">
                            {t('editor.hintLabel')}
                          </span>
                          <span className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] px-2 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium text-(--agent-violet)">
                            <Glyph icon={SparklesIcon} size={10} />
                            {t('editor.modelAutoPill')}
                          </span>
                        </div>
                        <TypedInput
                          owner={step.id}
                          value={step.hint}
                          placeholder={t('editor.hintPlaceholder')}
                          onValueChange={(hint) => onPatchStep({ hint })}
                          className="h-8 rounded-lg bg-subtle px-2.5 text-meta text-primary outline-none focus:ring-[1.5px] focus:ring-(--focus)"
                        />
                        <div className="flex flex-wrap gap-1.5">
                          {(
                            [
                              ['editor.hintStrong', 'editor.hintPresetStrong'],
                              ['editor.hintBalanced', 'editor.hintPresetBalanced'],
                              ['editor.hintFast', 'editor.hintPresetFast'],
                            ] as const
                          ).map(([labelKey, presetKey]) => (
                            <button
                              key={labelKey}
                              type="button"
                              onClick={() => onPatchStep({ hint: t(presetKey) })}
                              className="rounded-full bg-subtle px-2.5 py-0.5 text-small text-secondary transition-colors hover:bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] hover:text-(--agent-violet)"
                            >
                              {t(labelKey)}
                            </button>
                          ))}
                        </div>
                      </div>

                      {/* 交叉审查 */}
                      {otherSteps.filter((s) => s.mode !== 'input').length > 0 && (
                        <div className="flex flex-col gap-1.5 border-t border-(--border-subtle) pt-3">
                          <span className="text-small font-medium text-tertiary">
                            {t('editor.reviewOfLabel')}
                          </span>
                          <div className="flex flex-wrap gap-1.5">
                            {otherSteps
                              .filter((s) => s.mode !== 'input')
                              .map((other) => {
                                const on = step.reviewOf.includes(other.id)
                                return (
                                  <button
                                    key={other.id}
                                    type="button"
                                    onClick={() =>
                                      onPatchStep({
                                        reviewOf: on
                                          ? step.reviewOf.filter((id) => id !== other.id)
                                          : [...step.reviewOf, other.id],
                                      })
                                    }
                                    className={cn(
                                      'inline-flex h-6.5 items-center gap-1 rounded-md px-2 text-small transition-colors',
                                      on
                                        ? 'bg-(--control-on-tint) font-medium text-(--control-on)'
                                        : 'bg-subtle text-secondary hover:text-primary',
                                    )}
                                  >
                                    {on && <Glyph icon={CheckmarkCircle02Icon} size={11} />}
                                    <span>{other.name || other.id}</span>
                                  </button>
                                )
                              })}
                          </div>
                        </div>
                      )}

                      {/* 工具与角色声明 */}
                      <div className="flex flex-col gap-2.5 border-t border-(--border-subtle) pt-3">
                        <div className="flex items-center gap-1.5 text-small font-semibold text-primary">
                          <Glyph icon={PlugSocketIcon} size={13} className="text-secondary" />
                          <span>{t('editor.toolsRoleTitle')}</span>
                        </div>

                        <label className="flex flex-col gap-1">
                          <span className="text-small text-tertiary">{t('editor.roleLabel')}</span>
                          <input
                            type="text"
                            value={roleInputValue}
                            placeholder={t('editor.rolePlaceholder')}
                            onChange={(e) =>
                              setRoleDraftState({ stepId: step.id, value: e.target.value })
                            }
                            onBlur={commitRole}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.keyCode === 229) return
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                commitRole()
                              }
                            }}
                            className="h-8 rounded-lg bg-subtle px-2.5 font-mono text-small text-primary outline-none focus:ring-[1.5px] focus:ring-(--focus)"
                          />
                        </label>

                        <div className="flex flex-col gap-1.5">
                          <span className="text-small text-tertiary">
                            {t('editor.mcpToolsLabel')}
                          </span>
                          {step.tools.mcp.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {step.tools.mcp.map((name) => (
                                <span
                                  key={name}
                                  className="inline-flex items-center gap-1 rounded-md bg-subtle px-2 py-0.5 font-mono text-[calc(11px*var(--ui-scale))] text-primary"
                                >
                                  <span>{name}</span>
                                  <button
                                    type="button"
                                    onClick={() => removeToolTag('mcp', name)}
                                    className="text-tertiary hover:text-danger"
                                  >
                                    <Glyph icon={Cancel01Icon} size={10} />
                                  </button>
                                </span>
                              ))}
                            </div>
                          )}
                          <div className="flex gap-1.5">
                            <input
                              type="text"
                              value={mcpInput}
                              placeholder={t('editor.mcpPlaceholder')}
                              onChange={(e) => setMcpInput(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                                if (e.key === 'Enter') {
                                  e.preventDefault()
                                  addToolTag('mcp', mcpInput)
                                }
                              }}
                              className="h-7.5 min-w-0 flex-1 rounded-lg bg-subtle px-2 font-mono text-small text-primary outline-none focus:ring-[1.5px] focus:ring-(--focus)"
                            />
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={!mcpInput.trim()}
                              onClick={() => addToolTag('mcp', mcpInput)}
                            >
                              {t('editor.addTag')}
                            </Button>
                          </div>
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <span className="text-small text-tertiary">
                            {t('editor.skillsToolsLabel')}
                          </span>
                          {step.tools.skills.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {step.tools.skills.map((name) => (
                                <span
                                  key={name}
                                  className="inline-flex items-center gap-1 rounded-md bg-subtle px-2 py-0.5 font-mono text-[calc(11px*var(--ui-scale))] text-primary"
                                >
                                  <span>{name}</span>
                                  <button
                                    type="button"
                                    onClick={() => removeToolTag('skills', name)}
                                    className="text-tertiary hover:text-danger"
                                  >
                                    <Glyph icon={Cancel01Icon} size={10} />
                                  </button>
                                </span>
                              ))}
                            </div>
                          )}
                          <div className="flex gap-1.5">
                            <input
                              type="text"
                              value={skillInput}
                              placeholder={t('editor.skillsPlaceholder')}
                              onChange={(e) => setSkillInput(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                                if (e.key === 'Enter') {
                                  e.preventDefault()
                                  addToolTag('skills', skillInput)
                                }
                              }}
                              className="h-7.5 min-w-0 flex-1 rounded-lg bg-subtle px-2 font-mono text-small text-primary outline-none focus:ring-[1.5px] focus:ring-(--focus)"
                            />
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={!skillInput.trim()}
                              onClick={() => addToolTag('skills', skillInput)}
                            >
                              {t('editor.addTag')}
                            </Button>
                          </div>
                        </div>
                      </div>

                      {/* 跨主机声明 */}
                      <div className="flex flex-col gap-2 border-t border-(--border-subtle) pt-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-small font-semibold text-primary">
                            {t('editor.crossHostTitle')}
                          </span>
                          {step.host && (
                            <span className="rounded-full bg-(--control-on-tint) px-2 py-0.5 text-[calc(10px*var(--ui-scale))] font-medium text-(--control-on)">
                              {t('editor.remoteTag')}
                            </span>
                          )}
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <label className="flex flex-col gap-1">
                            <span className="text-small text-tertiary">
                              {t('editor.targetHost')}
                            </span>
                            <select
                              value={step.host}
                              onChange={(e) => onPatchStep({ host: e.target.value })}
                              className="h-8 rounded-lg bg-subtle px-2 text-small text-primary outline-none focus:ring-[1.5px] focus:ring-(--focus)"
                            >
                              <option value="">{localHostLabel}</option>
                              {otherHosts.map((h) => (
                                <option key={h.id} value={h.name}>
                                  {h.name}
                                </option>
                              ))}
                              {step.host &&
                                !otherHosts.some(
                                  (h) => h.name === step.host || h.id === step.host,
                                ) && <option value={step.host}>{step.host}</option>}
                            </select>
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-small text-tertiary">
                              {t('editor.remoteProject')}
                            </span>
                            <input
                              type="text"
                              value={projectInputValue}
                              disabled={!step.host}
                              placeholder={t('editor.remoteProjectPlaceholder')}
                              onChange={(e) =>
                                setProjectDraftState({ stepId: step.id, value: e.target.value })
                              }
                              onBlur={commitProject}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                                if (e.key === 'Enter') {
                                  e.preventDefault()
                                  commitProject()
                                }
                              }}
                              className="h-8 rounded-lg bg-subtle px-2 font-mono text-small text-primary outline-none disabled:opacity-50 focus:ring-[1.5px] focus:ring-(--focus)"
                            />
                          </label>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            /* Tab 2：流程设置（完整收纳简介、when、全局退回上限与来源/无损状态，释放画布顶部空间） */
            <>
              <label className="flex flex-col gap-1">
                <span className="text-small font-medium text-tertiary">
                  {t('editor.workflowNameLabel')}
                </span>
                <input
                  type="text"
                  value={workflowName}
                  placeholder={t('editor.namePlaceholder')}
                  onChange={(e) => onPatchMeta({ name: e.target.value })}
                  className="h-8 rounded-lg border border-(--border-subtle) bg-surface px-2.5 text-meta text-primary shadow-(--thread-card-shadow) outline-none focus:border-(--focus) focus:ring-[2px] focus:ring-(--control-on-tint)"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-small font-medium text-tertiary">
                  {t('editor.shortNameLabel')}
                </span>
                <TypedInput
                  maxLength={WORKFLOW_SHORT_NAME_CHARS}
                  owner="workflow"
                  value={workflowShortName}
                  placeholder={t('editor.shortNamePlaceholder')}
                  onValueChange={(shortName) => onPatchMeta({ shortName })}
                  className="h-8 rounded-lg border border-(--border-subtle) bg-surface px-2.5 text-meta text-primary shadow-(--thread-card-shadow) outline-none focus:border-(--focus) focus:ring-[2px] focus:ring-(--control-on-tint)"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-small font-medium text-tertiary">
                  {t('editor.workflowDescLabel')}
                </span>
                <TypedTextarea
                  rows={3}
                  owner="workflow"
                  value={workflowDescription}
                  placeholder={t('editor.descPlaceholder')}
                  onValueChange={(description) => onPatchMeta({ description })}
                  className="min-h-20 resize-y rounded-lg border border-(--border-subtle) bg-surface p-2.5 text-meta leading-relaxed text-primary shadow-(--thread-card-shadow) outline-none focus:border-(--focus) focus:ring-[2px] focus:ring-(--control-on-tint)"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-small font-medium text-tertiary">
                  {t('editor.workflowWhenLabel')}
                </span>
                <TypedInput
                  owner="workflow"
                  value={workflowWhen}
                  placeholder={t('editor.workflowWhenPlaceholder')}
                  onValueChange={(when) => onPatchMeta({ when })}
                  className="h-8 rounded-lg border border-(--border-subtle) bg-surface px-2.5 text-meta text-primary shadow-(--thread-card-shadow) outline-none focus:border-(--focus) focus:ring-[2px] focus:ring-(--control-on-tint)"
                />
              </label>

              <div className="flex items-center justify-between gap-2 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
                <div>
                  <div className="text-meta font-medium text-primary">
                    {t('editor.globalLimit')}
                  </div>
                  <div className="text-small text-tertiary">{t('editor.globalLimitDesc')}</div>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-subtle p-0.5">
                  <button
                    type="button"
                    aria-label={t('editor.globalLimitDecrease')}
                    onClick={() =>
                      onPatchMeta({ sendBackLimit: Math.max(1, globalSendBackLimit - 1) })
                    }
                    className="grid size-6 place-items-center rounded text-secondary hover:bg-hover hover:text-primary disabled:opacity-40"
                  >
                    <Glyph icon={MinusSignIcon} size={11} />
                  </button>
                  <span className="min-w-6 text-center text-small font-semibold tabular-nums">
                    {globalSendBackLimit}
                  </span>
                  <button
                    type="button"
                    aria-label={t('editor.globalLimitIncrease')}
                    onClick={() =>
                      onPatchMeta({ sendBackLimit: Math.min(20, globalSendBackLimit + 1) })
                    }
                    className="grid size-6 place-items-center rounded text-secondary hover:bg-hover hover:text-primary disabled:opacity-40"
                  >
                    <Glyph icon={Add01Icon} size={11} />
                  </button>
                </span>
              </div>

              <div className="flex flex-col gap-2 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-meta font-medium text-primary">
                      {t('editor.parallelLimit')}
                    </div>
                    <div className="text-small text-tertiary">{t('editor.parallelLimitDesc')}</div>
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-subtle p-0.5">
                    <button
                      type="button"
                      disabled={workflowFormat === 1 || parallelLimit <= 1}
                      aria-label={t('editor.parallelLimitDecrease')}
                      onClick={() => onPatchMeta({ parallel: Math.max(1, parallelLimit - 1) })}
                      className="grid size-6 place-items-center rounded text-secondary hover:bg-hover hover:text-primary disabled:opacity-40"
                    >
                      <Glyph icon={MinusSignIcon} size={11} />
                    </button>
                    <span className="min-w-6 text-center text-small font-semibold tabular-nums">
                      {parallelLimit}
                    </span>
                    <button
                      type="button"
                      disabled={workflowFormat === 1 || parallelLimit >= MAX_WORKFLOW_PARALLEL}
                      aria-label={t('editor.parallelLimitIncrease')}
                      onClick={() =>
                        onPatchMeta({
                          parallel: Math.min(MAX_WORKFLOW_PARALLEL, parallelLimit + 1),
                        })
                      }
                      className="grid size-6 place-items-center rounded text-secondary hover:bg-hover hover:text-primary disabled:opacity-40"
                    >
                      <Glyph icon={Add01Icon} size={11} />
                    </button>
                  </span>
                </div>
                {workflowFormat === 1 && (
                  <p className="text-small text-tertiary">{t('editor.parallelLimitV1Hint')}</p>
                )}
                {workflowFormat !== 1 &&
                  parallelLimit !== MAX_TASK_STEPS &&
                  hostVersion &&
                  !hostSupportsWorkflowParallel(hostVersion) && (
                    <p role="status" className="text-small text-warning">
                      {t('editor.parallelLimitOlderHostHint', { version: hostVersion })}
                    </p>
                  )}
              </div>

              <div className="flex flex-col gap-2.5 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-meta font-medium text-primary">
                    {t('editor.circuitBreakerTitle')}
                  </div>
                  <span
                    className={cn(
                      'shrink-0 rounded-full px-2 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium tabular-nums',
                      maxRounds !== null || maxDurationMinutes !== null
                        ? 'bg-(--control-on-tint) text-(--control-on)'
                        : 'bg-subtle text-tertiary',
                    )}
                  >
                    {maxRounds !== null || maxDurationMinutes !== null
                      ? [
                          maxRounds !== null
                            ? t('circuitBreaker.roundsShort', { count: maxRounds })
                            : null,
                          maxDurationMinutes !== null
                            ? t('circuitBreaker.durationShort', { count: maxDurationMinutes })
                            : null,
                        ]
                          .filter(Boolean)
                          .join(t('separator'))
                      : t('editor.circuitBreakerUnlimited')}
                  </span>
                </div>
                <div className="text-small leading-relaxed text-tertiary">
                  {t('editor.circuitBreakerDesc')}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-small text-tertiary">
                      {t('editor.circuitBreakerMaxRounds')}
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={MAX_WORKFLOW_ROUNDS}
                      value={maxRounds ?? ''}
                      placeholder={t('editor.circuitBreakerPlaceholder')}
                      onChange={(e) => {
                        const raw = e.target.value.trim()
                        if (!raw) {
                          onPatchMeta({ maxRounds: null })
                          return
                        }
                        const parsed = Number.parseInt(raw, 10)
                        if (Number.isInteger(parsed) && parsed >= 1) {
                          onPatchMeta({ maxRounds: Math.min(MAX_WORKFLOW_ROUNDS, parsed) })
                        }
                      }}
                      className="h-8 rounded-lg bg-subtle px-2.5 text-small text-primary tabular-nums outline-none placeholder:text-tertiary focus:ring-[1.5px] focus:ring-(--focus)"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-small text-tertiary">
                      {t('editor.circuitBreakerMaxDuration')}
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={MAX_WORKFLOW_DURATION_MINUTES}
                      value={maxDurationMinutes ?? ''}
                      placeholder={t('editor.circuitBreakerPlaceholder')}
                      onChange={(e) => {
                        const raw = e.target.value.trim()
                        if (!raw) {
                          onPatchMeta({ maxDurationMinutes: null })
                          return
                        }
                        const parsed = Number.parseInt(raw, 10)
                        if (Number.isInteger(parsed) && parsed >= 1) {
                          onPatchMeta({
                            maxDurationMinutes: Math.min(MAX_WORKFLOW_DURATION_MINUTES, parsed),
                          })
                        }
                      }}
                      className="h-8 rounded-lg bg-subtle px-2.5 text-small text-primary tabular-nums outline-none placeholder:text-tertiary focus:ring-[1.5px] focus:ring-(--focus)"
                    />
                  </label>
                </div>
              </div>

              <div className="flex flex-col gap-2.5 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-small font-semibold text-primary">
                    <Glyph icon={Store01Icon} size={13} className="text-secondary" />
                    <span>{t('editor.originCardTitle')}</span>
                  </span>
                  <span
                    className={cn(
                      'rounded-full px-2 py-0.5 text-[calc(10.5px*var(--ui-scale))] font-medium',
                      isPlugin
                        ? 'bg-(--warning-tint) text-warning'
                        : isCommunity
                          ? 'bg-(--control-on-tint) text-(--control-on)'
                          : 'bg-subtle text-secondary',
                    )}
                  >
                    {isPlugin
                      ? t('editor.originPlugin')
                      : isCommunity
                        ? t('editor.originMarketplace')
                        : t('editor.originLocal')}
                  </span>
                </div>

                {(isPlugin || isCommunity) && (
                  <p className="text-small leading-relaxed text-secondary">
                    {isPlugin ? t('editor.readOnlyPlugin') : t('editor.communityEditNote')}
                  </p>
                )}

                <div className="flex flex-wrap gap-1.5">
                  {workflowFormat !== null && (
                    <span
                      className={cn(
                        'rounded-md px-2 py-0.5 font-mono text-[calc(11px*var(--ui-scale))]',
                        workflowFormat === 2
                          ? 'bg-(--control-on-tint) font-medium text-(--control-on)'
                          : 'bg-subtle text-secondary',
                      )}
                    >
                      {t('editor.formatBadge', { format: workflowFormat })}
                    </span>
                  )}
                  {localesCount > 0 && (
                    <span className="rounded-md bg-subtle px-2 py-0.5 text-[calc(11px*var(--ui-scale))] text-secondary">
                      {t('editor.preservedLocales', { count: localesCount })}
                    </span>
                  )}
                  {hasComments && (
                    <span className="rounded-md bg-subtle px-2 py-0.5 text-[calc(11px*var(--ui-scale))] text-secondary">
                      {t('editor.preservedComments')}
                    </span>
                  )}
                  {entry?.hash && (
                    <span className="rounded-md bg-subtle px-2 py-0.5 font-mono text-[calc(11px*var(--ui-scale))] text-tertiary">
                      sha256:{entry.hash.slice(0, 8)}
                    </span>
                  )}
                </div>

                {workflowFormat === 1 && onUpgradeToV2 && (
                  <div className="flex flex-col gap-1.5 rounded-lg bg-subtle px-2.5 py-2">
                    <p className="text-[calc(11px*var(--ui-scale))] leading-relaxed text-secondary">
                      {t('editor.upgradeToV2Hint')}
                    </p>
                    <div>
                      <Button size="xs" variant="outline" onClick={onUpgradeToV2}>
                        <Glyph icon={SparklesIcon} size={11} />
                        <span>{t('editor.upgradeToV2')}</span>
                      </Button>
                    </div>
                  </div>
                )}

                <div className="flex items-center gap-2 pt-0.5">
                  <Button
                    size="sm"
                    variant="outline"
                    className="flex-1"
                    disabled={saving || saveDisabled}
                    onClick={onSaveAsCopy}
                  >
                    <Glyph icon={Copy01Icon} size={12} />
                    <span>{t('editor.saveAsCopy')}</span>
                  </Button>
                  <Button size="sm" variant="outline" onClick={onCopyYaml}>
                    <Glyph icon={CodeIcon} size={12} />
                    <span>{t('editor.copyYaml')}</span>
                  </Button>
                </div>
              </div>
            </>
          )}
        </fieldset>
      </div>
    </aside>
  )
}
