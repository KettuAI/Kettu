// Lossless tri-view (`Visual | Split | YAML`) DAG workflow editor.
// Raw YAML text is the single source of truth; every visual or inspector change patches the
// YAML AST via `@shared/workflow-ast`, preserving comments, key order, `locales`, `when`,
// `tools`, `role`, parallel `to: [...]` arrays, multi-outcomes, and cross-host declarations.

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import {
  Add01Icon,
  ArrowLeft02Icon,
  Copy01Icon,
  FlowIcon,
  MinusSignIcon,
  PlayIcon,
  RedoIcon,
  Shield01Icon,
  SlidersHorizontalIcon,
  SparklesIcon,
  Tick02Icon,
  UndoIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useDefaultLayout } from 'react-resizable-panels'
import {
  DEFAULT_SEND_BACK_LIMIT,
  type WireWorkflowEntry,
  type WorkflowProblem,
} from '@shared/workflow'
import {
  addParallelSplit,
  addWorkflowStep,
  connectWorkflowSteps,
  defaultWorkflowYaml,
  inspectWorkflowYaml,
  moveWorkflowStep,
  patchWorkflowMeta,
  patchWorkflowStep,
  removeWorkflowStep,
  type WorkflowAstMetaPatch,
  type WorkflowAstStep,
  type WorkflowAstView,
} from '@shared/workflow-ast'
import { startNewSession } from '@renderer/app/actions'
import { canShow } from '@renderer/app/history'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@renderer/components/ui/resizable'
import { toast } from '@renderer/components/ui/toast'
import { chooseWorkflowSelection } from '@renderer/features/session/new-session/workflow-choice'
import { Glyph } from '@renderer/features/shell/glyph'
import { useNarrowWindow } from '@renderer/features/shell/narrow'
import { SHEET, SHEET_PANEL } from '@renderer/features/shell/sheet'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { layoutStorage } from '@renderer/lib/storage'
import { cn } from '@renderer/lib/utils'
import { agentsOn, usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { useHostDefaultAgent } from '@renderer/stores/host-scope'
import { useLocalHostLabel, useOtherHosts } from '@renderer/stores/hosts'
import { activeProjects, useProjectsStore } from '@renderer/stores/projects'
import { goBack, openNewSession, openWorkflowEditor } from '@renderer/stores/view'
import { useWorkflowsStore } from '@renderer/stores/workflows'
import { EditorDagCanvas } from './editor-dag-canvas'
import { StepInspector } from './step-inspector'
import { YamlPane } from './yaml-pane'

type EditorViewMode = 'visual' | 'split' | 'yaml'

export default function WorkflowEditorPage({
  workflowId,
  hostId,
}: {
  workflowId: string | null
  hostId: string | null
}) {
  const { t } = useTranslation(['tasks', 'common'])
  const narrow = useNarrowWindow()
  const otherHosts = useOtherHosts()
  const localHostLabel = useLocalHostLabel(t('pin.thisComputer'))
  const projects = useProjectsStore((s) => s.projects)
  const { defaultAgent } = useHostDefaultAgent(hostId)

  const [viewMode, setViewMode] = useState<EditorViewMode>('visual')
  const [yamlText, setYamlText] = useState<string>(() => defaultWorkflowYaml())
  const [fallbackView, setFallbackView] = useState<WorkflowAstView | null>(
    () => inspectWorkflowYaml(defaultWorkflowYaml()).view,
  )
  const [serverProblems, setServerProblems] = useState<WorkflowProblem[]>([])
  const [entry, setEntry] = useState<WireWorkflowEntry | null>(null)
  const [selectedStepId, setSelectedStepId] = useState<string>('plan')
  const [narrowInspectorOpen, setNarrowInspectorOpen] = useState(false)
  const [history, setHistory] = useState<{ past: string[]; future: string[] }>({
    past: [],
    future: [],
  })
  const yamlRef = useRef(yamlText)
  useEffect(() => {
    yamlRef.current = yamlText
  }, [yamlText])
  const [dirty, setDirty] = useState(workflowId === null)
  const [saving, setSaving] = useState(false)
  const loadKey = workflowId ? `${hostId ?? ''}:${workflowId}` : null
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const loading = loadKey !== null && loadedKey !== loadKey
  const [aiPrompt, setAiPrompt] = useState('')

  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: 'kettu-workflow-editor',
    storage: layoutStorage,
  })

  const { defaultLayout: splitLayout, onLayoutChanged: onSplitLayoutChanged } = useDefaultLayout({
    id: 'kettu-workflow-editor-split',
    storage: layoutStorage,
  })

  // 延迟同步 YAML 解析与 DAG 布局重算，避免代码编辑击键被同步 AST 解析和流程图重排阻塞。
  const deferredYamlText = useDeferredValue(yamlText)
  const inspection = useMemo(() => inspectWorkflowYaml(deferredYamlText), [deferredYamlText])
  const activeView = inspection.view ?? fallbackView
  const steps = useMemo(() => activeView?.steps ?? [], [activeView])

  useEffect(() => {
    if (!workflowId || !loadKey) return
    let active = true
    hostAt(hostId, 'workflows.read', { workflowId })
      .then((res) => {
        if (!active) return
        setEntry(res.entry)
        setServerProblems(res.entry.problems)
        if (res.text) {
          setYamlText(res.text)
          yamlRef.current = res.text
          setHistory({ past: [], future: [] })
          const parsed = inspectWorkflowYaml(res.text)
          if (parsed.view) {
            setFallbackView(parsed.view)
            setSelectedStepId(parsed.view.steps[0]?.id ?? '')
          }
        }
        setDirty(false)
      })
      .catch((error: unknown) => {
        if (active) toast(errorMessage(error), undefined, { tone: 'warning' })
      })
      .finally(() => {
        if (active) setLoadedKey(loadKey)
      })
    return () => {
      active = false
    }
  }, [workflowId, hostId, loadKey])

  const selectedStep = useMemo(
    () => steps.find((s) => s.id === selectedStepId) ?? steps[0] ?? null,
    [steps, selectedStepId],
  )

  const localProblems = inspection.view?.problems ?? []
  const totalErrors =
    (inspection.syntaxError ? 1 : 0) + localProblems.length + serverProblems.length
  const isPlugin = entry?.origin?.kind === 'plugin'
  const isCommunity = entry?.origin?.kind === 'community'

  const syncParsedSelection = useCallback((nextText: string, nextSelectedStepId?: string) => {
    const parsed = inspectWorkflowYaml(nextText)
    if (parsed.view) {
      setFallbackView(parsed.view)
      if (nextSelectedStepId !== undefined) {
        setSelectedStepId(nextSelectedStepId)
      } else {
        setSelectedStepId((prev) =>
          parsed.view!.steps.some((s) => s.id === prev) ? prev : (parsed.view!.steps[0]?.id ?? ''),
        )
      }
    }
  }, [])

  const applyYaml = useCallback(
    (nextText: string, nextSelectedStepId?: string) => {
      const prevText = yamlRef.current
      if (nextText !== prevText) {
        setHistory((h) => ({
          past: [...h.past.slice(-99), prevText],
          future: [],
        }))
      }
      yamlRef.current = nextText
      setYamlText(nextText)
      setServerProblems([])
      setDirty(true)
      syncParsedSelection(nextText, nextSelectedStepId)
    },
    [syncParsedSelection],
  )

  const handleUndo = useCallback(() => {
    setHistory((h) => {
      if (h.past.length === 0) return h
      const previous = h.past[h.past.length - 1]!
      const current = yamlRef.current
      yamlRef.current = previous
      setYamlText(previous)
      setServerProblems([])
      setDirty(true)
      syncParsedSelection(previous)
      return {
        past: h.past.slice(0, -1),
        future: [current, ...h.future.slice(0, 99)],
      }
    })
  }, [syncParsedSelection])

  const handleRedo = useCallback(() => {
    setHistory((h) => {
      if (h.future.length === 0) return h
      const next = h.future[0]!
      const current = yamlRef.current
      yamlRef.current = next
      setYamlText(next)
      setServerProblems([])
      setDirty(true)
      syncParsedSelection(next)
      return {
        past: [...h.past.slice(-99), current],
        future: h.future.slice(1),
      }
    })
  }, [syncParsedSelection])

  // 全局撤销/重做快捷键与窄屏属性面板 Escape 关闭（不抢占输入框与 CodeMirror 原生编辑栈）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && narrow && narrowInspectorOpen) {
        event.preventDefault()
        setNarrowInspectorOpen(false)
        return
      }
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          target.closest('.cm-editor'))
      ) {
        return
      }
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return
      const key = event.key.toLowerCase()
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault()
        handleUndo()
      } else if ((key === 'z' && event.shiftKey) || key === 'y') {
        event.preventDefault()
        handleRedo()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [narrow, narrowInspectorOpen, handleUndo, handleRedo])

  const handleSelectStep = useCallback(
    (stepId: string) => {
      setSelectedStepId(stepId)
      if (narrow) setNarrowInspectorOpen(true)
    },
    [narrow],
  )

  const handleConnectSteps = useCallback(
    (sourceStepId: string, targetNodeId: string) => {
      const result = connectWorkflowSteps(yamlRef.current, sourceStepId, targetNodeId)
      if (!result.changed) return
      applyYaml(result.yaml, sourceStepId)
      const toastKey =
        result.kind === 'parallel'
          ? 'editor.connectedParallel'
          : result.kind === 'back'
            ? 'editor.connectedBack'
            : result.kind === 'end'
              ? 'editor.connectedEnd'
              : 'editor.connectedForward'
      toast(t(toastKey), undefined, { tone: 'success' })
    },
    [applyYaml, t],
  )

  const updateMeta = useCallback(
    (patch: WorkflowAstMetaPatch) => {
      const next = patchWorkflowMeta(yamlText, patch)
      if (next !== yamlText) applyYaml(next)
    },
    [yamlText, applyYaml],
  )

  const updateSelectedStep = useCallback(
    (patch: Partial<WorkflowAstStep>) => {
      if (!selectedStep) return
      const targetId = selectedStep.id
      const next = patchWorkflowStep(yamlText, targetId, patch)
      if (next !== yamlText) {
        applyYaml(next, patch.id && patch.id !== targetId ? patch.id : targetId)
      }
    },
    [selectedStep, yamlText, applyYaml],
  )

  const moveStep = useCallback(
    (stepId: string, dir: -1 | 1) => {
      const next = moveWorkflowStep(yamlText, stepId, dir)
      if (next !== yamlText) applyYaml(next, stepId)
    },
    [yamlText, applyYaml],
  )

  const removeStep = useCallback(
    (stepId: string) => {
      if (steps.length <= 1) {
        toast(t('editor.minStepsToast'), undefined, { tone: 'warning' })
        return
      }
      const next = removeWorkflowStep(yamlText, stepId)
      if (next !== yamlText) applyYaml(next)
    },
    [steps.length, yamlText, applyYaml, t],
  )

  const addStep = useCallback(
    (by: 'agent' | 'you') => {
      const { yaml: next, stepId } = addWorkflowStep(yamlText, {
        afterStepId: selectedStep?.id ?? null,
        by,
        name: by === 'you' ? t('editor.addHuman') : `${t('editor.addStep')} ${steps.length + 1}`,
        hint: by === 'you' ? '' : t('editor.hintPresetBalanced'),
      })
      if (next !== yamlText && stepId) applyYaml(next, stepId)
    },
    [yamlText, selectedStep, steps.length, applyYaml, t],
  )

  const handleAddParallelSplit = useCallback(() => {
    const anchor = selectedStep?.id ?? steps[0]?.id
    if (!anchor) return
    const { yaml: next, stepId } = addParallelSplit(yamlText, anchor)
    if (next !== yamlText && stepId) applyYaml(next, stepId)
  }, [yamlText, selectedStep, steps, applyYaml])

  const saveAndApprove = async (asCopy = false): Promise<WireWorkflowEntry | null> => {
    if (inspection.syntaxError) {
      toast(inspection.syntaxError, undefined, { tone: 'warning' })
      return null
    }
    setSaving(true)
    try {
      const targetId = isPlugin || asCopy ? undefined : (entry?.id ?? workflowId ?? undefined)
      const res = await hostAt(hostId, 'workflows.save', {
        ...(targetId ? { workflowId: targetId } : {}),
        text: yamlText,
        approve: true,
      })
      setEntry(res.entry)
      setServerProblems(res.problems)
      setDirty(false)
      await useWorkflowsStore.getState().load(hostId)
      if (res.problems.length > 0) {
        toast(res.problems[0]!.message, undefined, { tone: 'warning' })
        return null
      }
      toast(t('editor.savedToast', { name: res.entry.name }), undefined, { tone: 'success' })
      if (!targetId || targetId !== res.entry.id) {
        openWorkflowEditor(res.entry.id, hostId)
      }
      return res.entry
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
      return null
    } finally {
      setSaving(false)
    }
  }

  const runNow = async () => {
    let target = entry
    if (dirty || !target || target.approval !== 'approved') {
      target = await saveAndApprove()
    }
    if (!target) return
    const project = activeProjects(projects).find((p) => !p.missing) ?? null
    if (project) {
      chooseWorkflowSelection(project.path, { kind: 'library', workflowId: target.id })
    }
    openNewSession(project?.path ?? null, null)
  }

  const runAiRewrite = (instruction: string) => {
    const text = instruction.trim()
    if (!text) return
    const project = activeProjects(projects).find((p) => !p.missing) ?? null
    const agentsState = agentsOn(useAgentsStore.getState(), hostId)
    const available = usableAgents(agentsState.order, agentsState.byId).filter((a) => !a.disabled)
    const pickedAgent =
      (defaultAgent && available.find((a) => a.id === defaultAgent)?.id) ?? available[0]?.id ?? null
    if (!pickedAgent) {
      toast('No active agent available for AI rewrite', undefined, { tone: 'warning' })
      return
    }
    const prompt = t('editor.aiRewritePrompt', { instruction: text, yaml: yamlText })
    setAiPrompt('')
    void startNewSession(
      pickedAgent,
      project?.path ?? null,
      [{ type: 'text', text: prompt }],
      null,
      null,
      null,
      null,
      hostId,
    )
  }

  const copyYaml = useCallback(() => {
    void navigator.clipboard.writeText(yamlText).then(() => {
      toast(t('editor.copiedYaml'), undefined, { tone: 'success' })
    })
  }, [yamlText, t])

  const sendBackLimit = activeView?.sendBackLimit ?? DEFAULT_SEND_BACK_LIMIT
  const localesCount = activeView?.localesCount ?? 0
  const hasComments = activeView?.hasComments ?? false

  const dagCanvas = (
    <EditorDagCanvas
      workflow={activeView?.workflow ?? null}
      steps={steps}
      selectedStepId={selectedStep?.id ?? ''}
      localHostLabel={localHostLabel}
      syntaxError={inspection.syntaxError}
      onSelectStep={handleSelectStep}
      onMoveStep={moveStep}
      onRemoveStep={removeStep}
      onAddStep={addStep}
      onAddParallelSplit={handleAddParallelSplit}
      onConnectSteps={handleConnectSteps}
    />
  )

  const yamlPane = (
    <YamlPane
      yamlText={yamlText}
      syntaxError={inspection.syntaxError}
      localProblems={localProblems}
      serverProblems={serverProblems}
      localesCount={localesCount}
      hasComments={hasComments}
      onChange={(next) => applyYaml(next)}
      onCopy={copyYaml}
    />
  )

  const leftSheet = (
    <div className={cn(SHEET, 'flex h-full min-h-0 flex-1 flex-col')}>
      <TopBar>
        <NoDrag className="flex min-w-0 items-center gap-2">
          <Button variant="quiet" size="icon-sm" onClick={() => goBack(canShow)}>
            <Glyph icon={ArrowLeft02Icon} size={15} />
          </Button>
          <Glyph icon={FlowIcon} size={15} className="shrink-0 text-(--control-on)" />
          <input
            type="text"
            value={activeView?.name ?? ''}
            disabled={!!inspection.syntaxError}
            placeholder={t('editor.namePlaceholder')}
            onChange={(e) => updateMeta({ name: e.target.value })}
            className="h-7 w-52 min-w-28 rounded-md bg-transparent px-1.5 text-label font-medium text-primary outline-none hover:bg-hover focus:bg-surface focus:ring-[1.5px] focus:ring-(--focus) disabled:opacity-60"
          />
          {totalErrors > 0 ? (
            <span className="shrink-0 rounded-full bg-(--danger-tint) px-2 py-0.5 text-small font-medium text-danger">
              {t('editor.errorCount', { count: totalErrors })}
            </span>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-(--success-tint) px-2 py-0.5 text-small font-medium text-success">
              <Glyph icon={Tick02Icon} size={11} />
              {t('editor.validLossless')}
            </span>
          )}
        </NoDrag>
        <span className="flex-1" />
        <NoDrag className="flex shrink-0 items-center gap-1.5">
          <div className="inline-flex items-center gap-0.5">
            <Button
              size="icon-sm"
              variant="quiet"
              disabled={history.past.length === 0}
              aria-label={t('editor.undo')}
              title={t('editor.undo')}
              onClick={handleUndo}
            >
              <Glyph icon={UndoIcon} size={14} />
            </Button>
            <Button
              size="icon-sm"
              variant="quiet"
              disabled={history.future.length === 0}
              aria-label={t('editor.redo')}
              title={t('editor.redo')}
              onClick={handleRedo}
            >
              <Glyph icon={RedoIcon} size={14} />
            </Button>
          </div>
          {narrow && selectedStep && (
            <Button
              size="sm"
              variant={narrowInspectorOpen ? 'secondary' : 'outline'}
              aria-label={t('editor.openInspector')}
              title={t('editor.openInspector')}
              onClick={() => setNarrowInspectorOpen((v) => !v)}
            >
              <Glyph icon={SlidersHorizontalIcon} size={13} />
              <span>{t('editor.openInspector')}</span>
            </Button>
          )}
          <SegmentedControl<EditorViewMode>
            aria-label={t('editor.modeVisual')}
            variant="tray"
            size="sm"
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: 'visual', label: t('editor.modeVisual') },
              { value: 'split', label: t('editor.modeSplit') },
              { value: 'yaml', label: t('editor.modeYaml') },
            ]}
          />
          {isCommunity && (
            <Button
              size="sm"
              variant="outline"
              disabled={saving || !!inspection.syntaxError}
              onClick={() => void saveAndApprove(true)}
            >
              <Glyph icon={Copy01Icon} size={12} />
              <span>{t('editor.saveAsCopy')}</span>
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={saving || !!inspection.syntaxError}
            onClick={() => void saveAndApprove(false)}
          >
            <Glyph icon={Shield01Icon} size={12} />
            <span>
              {saving
                ? t('editor.saving')
                : dirty || entry?.approval !== 'approved'
                  ? t('editor.saveApprove')
                  : t('editor.savedApproved')}
            </span>
          </Button>
          <Button size="sm" disabled={saving || totalErrors > 0} onClick={() => void runNow()}>
            <Glyph icon={PlayIcon} size={12} />
            <span>{t('editor.runNow')}</span>
          </Button>
        </NoDrag>
      </TopBar>

      {/* Meta strip */}
      <div className="flex flex-wrap items-center gap-2.5 border-b border-(--border-subtle) bg-app px-4 py-1.5 text-meta">
        <input
          type="text"
          value={activeView?.description ?? ''}
          disabled={!!inspection.syntaxError}
          placeholder={t('editor.descPlaceholder')}
          onChange={(e) => updateMeta({ description: e.target.value })}
          className="min-w-44 flex-1 rounded-md bg-transparent px-1.5 py-0.5 text-meta text-secondary outline-none hover:bg-hover focus:bg-surface focus:text-primary disabled:opacity-60"
        />
        {localesCount > 0 && (
          <span className="shrink-0 rounded-full bg-subtle px-2 py-0.5 text-[10.5px] text-secondary">
            {t('editor.preservedLocales', { count: localesCount })}
          </span>
        )}
        {entry?.hash && (
          <span className="shrink-0 font-mono text-[10.5px] text-tertiary">
            sha256:{entry.hash.slice(0, 8)}
          </span>
        )}
        <span className="shrink-0 text-small text-tertiary">{t('editor.globalLimit')}</span>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-subtle px-1 py-0.5">
          <button
            type="button"
            disabled={!!inspection.syntaxError}
            onClick={() => updateMeta({ sendBackLimit: Math.max(1, sendBackLimit - 1) })}
            className="grid size-5 place-items-center rounded hover:bg-hover disabled:opacity-40"
          >
            <Glyph icon={MinusSignIcon} size={11} />
          </button>
          <span className="px-1 text-small font-medium tabular-nums">{sendBackLimit}</span>
          <button
            type="button"
            disabled={!!inspection.syntaxError}
            onClick={() => updateMeta({ sendBackLimit: Math.min(20, sendBackLimit + 1) })}
            className="grid size-5 place-items-center rounded hover:bg-hover disabled:opacity-40"
          >
            <Glyph icon={Add01Icon} size={11} />
          </button>
        </span>
      </div>

      {isPlugin && (
        <div className="border-b border-(--border-subtle) bg-(--warning-tint) px-4 py-1.5 text-small text-warning">
          {t('editor.readOnlyPlugin')}
        </div>
      )}

      {isCommunity && (
        <div className="border-b border-(--border-subtle) bg-subtle px-4 py-1.5 text-small text-secondary">
          {t('editor.communityEditNote')}
        </div>
      )}

      {/* Main editor surface: Visual DAG | Split (DAG + live YAML) | YAML */}
      {loading ? (
        <div className="flex flex-1 items-center justify-center text-meta text-tertiary">
          {t('editor.saving')}
        </div>
      ) : viewMode === 'visual' ? (
        dagCanvas
      ) : viewMode === 'yaml' ? (
        yamlPane
      ) : (
        <ResizablePanelGroup
          orientation={narrow ? 'vertical' : 'horizontal'}
          defaultLayout={splitLayout}
          onLayoutChanged={onSplitLayoutChanged}
          className="min-h-0 flex-1"
        >
          <ResizablePanel
            id="workflow-editor-split-dag"
            defaultSize="52%"
            minSize="30%"
            className="flex min-h-0 min-w-0 flex-col"
          >
            {dagCanvas}
          </ResizablePanel>
          <ResizableHandle className="app-region-no-drag bg-(--border-subtle) data-[orientation=horizontal]:w-px data-[orientation=vertical]:h-px" />
          <ResizablePanel
            id="workflow-editor-split-yaml"
            defaultSize="48%"
            minSize="28%"
            className="flex min-h-0 min-w-0 flex-col"
          >
            {yamlPane}
          </ResizablePanel>
        </ResizablePanelGroup>
      )}

      {/* Bottom AI natural-language rewrite bar */}
      <div className="flex flex-col gap-2 border-t border-(--border-subtle) bg-app px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5 text-small text-tertiary">
          <span className="inline-flex items-center gap-1">
            <Glyph icon={SparklesIcon} size={12} className="text-(--agent-violet)" />
            <span>{t('editor.aiBarLabel')}</span>
          </span>
          <button
            type="button"
            onClick={() => runAiRewrite(t('editor.aiPresetReview'))}
            className="rounded-full bg-subtle px-2.5 py-0.5 text-secondary transition-colors hover:bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] hover:text-(--agent-violet)"
          >
            {t('editor.aiPresetReview')}
          </button>
          <button
            type="button"
            onClick={() => runAiRewrite(t('editor.aiPresetCross'))}
            className="rounded-full bg-subtle px-2.5 py-0.5 text-secondary transition-colors hover:bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] hover:text-(--agent-violet)"
          >
            {t('editor.aiPresetCross')}
          </button>
        </div>
        <div className="flex items-center gap-2 rounded-xl bg-surface px-2.5 py-1.5 shadow-(--thread-card-shadow)">
          <Glyph icon={SparklesIcon} size={14} className="shrink-0 text-(--agent-violet)" />
          <input
            type="text"
            value={aiPrompt}
            placeholder={t('editor.aiPlaceholder')}
            onChange={(e) => setAiPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter' && aiPrompt.trim()) {
                e.preventDefault()
                runAiRewrite(aiPrompt)
              }
            }}
            className="min-w-0 flex-1 bg-transparent text-meta text-primary outline-none placeholder:text-tertiary"
          />
          <Button size="xs" disabled={!aiPrompt.trim()} onClick={() => runAiRewrite(aiPrompt)}>
            {t('editor.aiSend')}
          </Button>
        </div>
      </div>
    </div>
  )

  const rightSheet = selectedStep ? (
    <StepInspector
      step={selectedStep}
      allSteps={steps}
      workflow={activeView?.workflow ?? null}
      globalSendBackLimit={sendBackLimit}
      otherHosts={otherHosts}
      localHostLabel={localHostLabel}
      disabled={!!inspection.syntaxError}
      onPatchStep={updateSelectedStep}
      onClose={narrow ? () => setNarrowInspectorOpen(false) : undefined}
    />
  ) : null

  if (narrow) {
    return (
      <div className="relative flex h-full min-h-0 flex-1">
        {leftSheet}
        {narrowInspectorOpen && rightSheet && (
          <div className="absolute inset-0 z-20 flex bg-(--bg-desk)">{rightSheet}</div>
        )}
      </div>
    )
  }

  if (!rightSheet) return leftSheet

  return (
    <ResizablePanelGroup
      orientation="horizontal"
      defaultLayout={defaultLayout}
      onLayoutChanged={onLayoutChanged}
      className="h-full min-h-0 flex-1"
    >
      <ResizablePanel
        id="workflow-editor-main"
        minSize={460}
        style={SHEET_PANEL}
        className="flex min-w-0 flex-col"
      >
        {leftSheet}
      </ResizablePanel>
      <ResizableHandle className="app-region-no-drag w-2 bg-transparent after:hidden" />
      <ResizablePanel
        id="workflow-editor-props"
        defaultSize="384px"
        minSize={320}
        maxSize="46%"
        style={SHEET_PANEL}
        className="flex min-w-0 flex-col"
      >
        {rightSheet}
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}
