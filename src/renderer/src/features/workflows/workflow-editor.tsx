// 无损三视图（画布 | 分屏 | YAML）DAG 工作流编排器。
// 原始 YAML 文本为唯一真实来源；表单与顶栏读取即时解析视图（避免 IME 输入跳标与吞字），
// 仅对重型 DAG 画布做延迟渲染；顶栏基于 `@container/top-bar` 渐进降级确保全宽度零撞车。

import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from 'react'
import {
  Alert02Icon,
  ArrowLeft02Icon,
  ArrowUp02Icon,
  CodeIcon,
  Copy01Icon,
  FlowIcon,
  MoreHorizontalIcon,
  PlayIcon,
  RefreshIcon,
  Settings02Icon,
  Shield01Icon,
  SidebarRightIcon,
  SparklesIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { flushSync } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useDefaultLayout } from 'react-resizable-panels'
import {
  DEFAULT_SEND_BACK_LIMIT,
  MAX_TASK_STEPS,
  MAX_WORKFLOW_PARALLEL,
  type StepMode,
  type WireWorkflowEntry,
} from '@shared/workflow'
import {
  addParallelSplit,
  addWorkflowStep,
  connectWorkflowSteps,
  inspectWorkflowYaml,
  moveWorkflowStep,
  planWorkflowStepMove,
  patchWorkflowMeta,
  patchWorkflowStep,
  removeWorkflowStep,
  upgradeWorkflowYamlToV2,
  type WorkflowAstMetaPatch,
  type WorkflowAstStep,
  type WorkflowAstView,
} from '@shared/workflow-ast'
import { workflowYamlMinKettuVersion } from '@shared/workflow-parallel'
import {
  beginWorkflowEditorSave,
  createWorkflowEditorDraftState,
  editWorkflowEditorDraft,
  failWorkflowEditorSave,
  hydrateWorkflowEditorDraft,
  isWorkflowEditorDraftDirty,
  isWorkflowEditorReady,
  mergeWorkflowProblems,
  needsWorkflowEditorSave,
  resolveWorkflowAiPlanProjectPath,
  resolveWorkflowAiRewrite,
  resolveWorkflowAiRewriteApplication,
  resolveWorkflowEditorLoadState,
  resolveWorkflowEditorRead,
  resolveWorkflowEditorReadError,
  resolveWorkflowEditorRunNow,
  resolveWorkflowRunNowTarget,
  resolveWorkflowValidationError,
  settleWorkflowEditorSave,
  type WorkflowEditorDraftState,
  type WorkflowEditorReadRecord,
  type WorkflowEditorSaveSnapshot,
} from '@shared/workflow-editor'
import { canShow } from '@renderer/app/history'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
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
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@renderer/components/ui/resizable'
import { toast } from '@renderer/components/ui/toast'
import { UnsavedDot } from '@renderer/components/unsaved-prompt'
import { copyOrTell } from '@renderer/lib/clipboard'
import { chooseWorkflowSelection } from '@renderer/features/session/new-session/workflow-choice'
import { Glyph } from '@renderer/features/shell/glyph'
import { useNarrowWindow } from '@renderer/features/shell/narrow'
import { RowEndContext } from '@renderer/features/shell/corner'
import { SHEET, SHEET_PANEL } from '@renderer/features/shell/sheet'
import { TITLE_FIELD, TITLE_NAME } from '@renderer/features/shell/title-name'
import { BarGroup, BarRoom, TopBar } from '@renderer/features/shell/top-bar'
import { useProjectHostVersion } from '@renderer/features/sidebar/project-menu-model'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { prepareWorkflowForHostSave } from '@renderer/lib/workflow-host-save'
import { dialogOpen } from '@renderer/lib/overlay-layers'
import { isMod, isWeb } from '@renderer/lib/platform'
import { placeCaret, pressPoint, type CaretPoint } from '@renderer/lib/rename-caret'
import { isShortcutRecordingActive } from '@renderer/lib/shortcuts'
import { layoutStorage } from '@renderer/lib/storage'
import { cn } from '@renderer/lib/utils'
import { agentsOn, usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { useBackLayer } from '@renderer/stores/back-layers'
import { useHostDefaultAgent } from '@renderer/stores/host-scope'
import { useLocalHostLabel, useOtherHosts } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { newWorkflowDraftKey, readFormDraft, useFormDraft } from '@renderer/stores/form-drafts'
import { runWithoutUnsavedGuard, useUnsavedGuard } from '@renderer/stores/unsaved-guard'
import { goBack, openNewSession, openWorkflowEditor } from '@renderer/stores/view'
import { useWorkflowsStore } from '@renderer/stores/workflows'
import { EditorDagCanvas } from './editor-dag-canvas'
import { StepInspector, type InspectorTab, type StepInspectorHandle } from './step-inspector'
import { YamlPane, type YamlPaneFocusRequest } from './yaml-pane'

const INSPECT_CACHE_MAX = 8

// The desktop's bar keeps room to drag the window by, which its buttons make up for when it is short.
const TIGHT_GROUP = isWeb ? undefined : '@max-[45rem]/top-bar:gap-0.5'
const TIGHT_BUTTON = isWeb ? undefined : '@max-[45rem]/top-bar:px-1.5'
const SAVE_WORD = isWeb ? '@max-[36rem]/top-bar:hidden' : '@max-[56rem]/top-bar:hidden'
const inspectCache = new Map<string, ReturnType<typeof inspectWorkflowYaml>>()

function inspectWorkflowYamlCached(text: string): ReturnType<typeof inspectWorkflowYaml> {
  const cached = inspectCache.get(text)
  if (cached) {
    inspectCache.delete(text)
    inspectCache.set(text, cached)
    return cached
  }
  const result = inspectWorkflowYaml(text)
  inspectCache.set(text, result)
  if (inspectCache.size > INSPECT_CACHE_MAX) {
    const oldest = inspectCache.keys().next().value
    if (oldest !== undefined) inspectCache.delete(oldest)
  }
  return result
}

type EditorViewMode = 'visual' | 'split' | 'yaml'

interface HistoryStack {
  past: string[]
  future: string[]
}

/** What a workflow not saved yet keeps while another page shows. */
interface NewWorkflowDraft {
  yaml: string
  selectedStepId: string
  history: HistoryStack
  /** The name in its field, null while it is not being edited. */
  title: string | null
  aiPrompt: string
}

export default function WorkflowEditorPage({
  workflowId,
  hostId,
}: {
  workflowId: string | null
  hostId: string | null
}) {
  const { t, i18n } = useTranslation(['tasks', 'common', 'session'])
  const narrow = useNarrowWindow()
  const otherHosts = useOtherHosts()
  const localHostLabel = useLocalHostLabel(t('pin.thisComputer'))
  const projects = useProjectsStore((s) => s.projects)
  const { defaultAgent } = useHostDefaultAgent(hostId)
  const hostVersion = useProjectHostVersion(hostId)
  const [shareConfirmVersion, setShareConfirmVersion] = useState<string | null>(null)

  const [viewMode, setViewMode] = useState<EditorViewMode>('visual')
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('step')
  // 宽屏在画布模式默认展开属性面板；切分屏/YAML 自动收起以消除 4 列挤压，用户可随时手动开关。
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [narrowInspectorOpen, setNarrowInspectorOpen] = useState(false)
  const draftKey = workflowId === null ? newWorkflowDraftKey(hostId) : null
  const [kept] = useState(() => readFormDraft<NewWorkflowDraft>(draftKey))
  const [draft, setDraft] = useState<WorkflowEditorDraftState>(() => {
    const fresh = createWorkflowEditorDraftState(workflowId)
    return kept ? editWorkflowEditorDraft(fresh, { kind: 'ready' }, kept.yaml) : fresh
  })
  const yamlText = draft.yaml
  const entry = draft.entry
  const serverProblems = useMemo(() => [...draft.serverProblems], [draft.serverProblems])
  const saving = draft.inFlightSaves.length > 0
  const [fallbackView, setFallbackView] = useState<WorkflowAstView | null>(() =>
    workflowId === null ? inspectWorkflowYamlCached(draft.yaml).view : null,
  )
  const [selectedStepId, setSelectedStepId] = useState<string>(() =>
    kept ? kept.selectedStepId : workflowId === null ? 'plan' : '',
  )
  const [history, setHistory] = useState<HistoryStack>(kept?.history ?? { past: [], future: [] })

  const loadKey = workflowId ? `${hostId ?? ''}:${workflowId}` : null
  const [readRecord, setReadRecord] = useState<WorkflowEditorReadRecord | null>(null)
  const [readAttempt, setReadAttempt] = useState(0)
  const loadState = useMemo(
    () => resolveWorkflowEditorLoadState(loadKey, readRecord),
    [loadKey, readRecord],
  )
  const loading = loadState.kind === 'loading'
  const loadError = loadState.kind === 'error' ? loadState : null
  const editorReady = isWorkflowEditorReady(loadState)

  const draftRef = useRef(draft)
  const historyRef = useRef(history)
  const loadStateRef = useRef(loadState)
  const activeSaveRef = useRef<{
    promise: Promise<WireWorkflowEntry | null>
    snapshot: WorkflowEditorSaveSnapshot
    navigateOnIdChange: boolean
  } | null>(null)
  const mountedRef = useRef(true)

  const commitDraft = useCallback((next: WorkflowEditorDraftState) => {
    draftRef.current = next
    setDraft(next)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    loadStateRef.current = loadState
  }, [loadState])
  useEffect(() => {
    historyRef.current = history
  }, [history])

  // 顶栏点击原地编辑标题状态
  const [editingTitle, setEditingTitle] = useState(kept ? kept.title !== null : false)
  const [titleDraft, setTitleDraft] = useState(kept?.title ?? '')
  const titleInputRef = useRef<HTMLInputElement>(null)
  // The title button's width and where it was pressed, for the field that takes its place.
  const [titlePress, setTitlePress] = useState<{ width: number; at: CaretPoint | null }>({
    width: 0,
    at: null,
  })

  // Bottom in-place AI planner state (updates YAML directly with full Undo/Redo support)
  const [aiPrompt, setAiPrompt] = useState(kept?.aiPrompt ?? '')
  const [aiPlanning, setAiPlanning] = useState(false)
  const aiPlanRef = useRef<{
    planId: string
    hostId: string | null
    loadKey: string | null
  } | null>(null)
  const discardDraft = useFormDraft<NewWorkflowDraft>(draftKey, hostId, {
    yaml: yamlText,
    selectedStepId,
    history,
    title: editingTitle ? titleDraft : null,
    aiPrompt,
  })
  const [yamlFocusReq, setYamlFocusReq] = useState<YamlPaneFocusRequest | null>(null)

  useEffect(() => {
    return () => {
      const active = aiPlanRef.current
      if (!active) return
      aiPlanRef.current = null
      void hostAt(active.hostId, 'workflows.cancelPlan', { planId: active.planId }).catch(() => {})
      setAiPlanning(false)
    }
  }, [loadKey])

  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: 'kettu-workflow-editor',
    storage: layoutStorage,
  })

  const { defaultLayout: splitLayout, onLayoutChanged: onSplitLayoutChanged } = useDefaultLayout({
    id: 'kettu-workflow-editor-split',
    storage: layoutStorage,
  })

  // 表单与顶栏始终读取即时 AST 视图，彻底解决中文 IME 与快打跳光标/吞字问题；
  // 仅将昂贵的 DAG 画布渲染数据用 useDeferredValue 延迟。
  const inspection = useMemo(
    () => (editorReady ? inspectWorkflowYamlCached(yamlText) : { view: null, syntaxError: null }),
    [editorReady, yamlText],
  )
  const activeView = editorReady ? (inspection.view ?? fallbackView) : null
  const steps = useMemo(() => activeView?.steps ?? [], [activeView])
  const deferredDagWorkflow = useDeferredValue(activeView?.workflow ?? null)
  const deferredDagSteps = useDeferredValue(steps)

  const retryLoad = useCallback(() => {
    if (!loadKey) return
    loadStateRef.current = { kind: 'loading' }
    setReadRecord(null)
    setReadAttempt((attempt) => attempt + 1)
  }, [loadKey])

  useEffect(() => {
    if (!workflowId || !loadKey) return
    let active = true
    loadStateRef.current = { kind: 'loading' }
    activeSaveRef.current = null
    const markReadError = (reason: 'empty' | 'error', message: string | null) => {
      const emptyHistory: HistoryStack = { past: [], future: [] }
      historyRef.current = emptyHistory
      loadStateRef.current = { kind: 'error', reason, message }
      commitDraft(hydrateWorkflowEditorDraft(draftRef.current, { ok: false, reason, message }))
      setFallbackView(null)
      setSelectedStepId('')
      setHistory(emptyHistory)
      setReadRecord({ key: loadKey, status: 'error', reason, message })
    }
    hostAt(hostId, 'workflows.read', { workflowId })
      .then((res) => {
        if (!active) return
        const outcome = resolveWorkflowEditorRead(res)
        if (!outcome.ok) {
          markReadError(outcome.reason, outcome.message)
          return
        }
        commitDraft(hydrateWorkflowEditorDraft(draftRef.current, outcome))
        const emptyHistory: HistoryStack = { past: [], future: [] }
        historyRef.current = emptyHistory
        setHistory(emptyHistory)
        const parsed = inspectWorkflowYamlCached(outcome.text)
        setFallbackView(parsed.view)
        setSelectedStepId(parsed.view?.steps[0]?.id ?? '')
        loadStateRef.current = { kind: 'ready' }
        setReadRecord({ key: loadKey, status: 'ready' })
      })
      .catch((error: unknown) => {
        if (!active) return
        const outcome = resolveWorkflowEditorReadError(errorMessage(error))
        markReadError(outcome.reason, outcome.message)
      })
    return () => {
      active = false
    }
  }, [commitDraft, workflowId, hostId, loadKey, readAttempt])

  useLayoutEffect(() => {
    if (!editingTitle) return
    const input = titleInputRef.current
    if (!input) return
    input.focus()
    placeCaret(input, titlePress.at)
  }, [editingTitle, titlePress])

  const selectedStep = useMemo(
    () => steps.find((s) => s.id === selectedStepId) ?? steps[0] ?? null,
    [steps, selectedStepId],
  )

  // Checked after typing rather than on each key: it parses the file for each direction.
  const deferredYaml = useDeferredValue(yamlText)
  const movableStepId = selectedStep?.id ?? null
  const [moveUpBlock, moveDownBlock] = useMemo(
    () =>
      movableStepId === null || !editorReady
        ? [null, null]
        : ([-1, 1] as const).map(
            (dir) => planWorkflowStepMove(deferredYaml, movableStepId, dir).block,
          ),
    [deferredYaml, movableStepId, editorReady],
  )

  const localProblems = useMemo(() => inspection.view?.problems ?? [], [inspection.view])
  const allIssues = useMemo(
    () =>
      inspection.syntaxError !== null
        ? [{ at: 'yaml', message: inspection.syntaxError }]
        : mergeWorkflowProblems(localProblems, serverProblems),
    [inspection.syntaxError, localProblems, serverProblems],
  )
  const totalErrors = allIssues.length
  const isPlugin = entry?.origin?.kind === 'plugin'
  const isCommunity = entry?.origin?.kind === 'community'

  const syncParsedSelection = useCallback((nextText: string, nextSelectedStepId?: string) => {
    const parsed = inspectWorkflowYamlCached(nextText)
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
      if (!isWorkflowEditorReady(loadStateRef.current)) return
      const prevText = draftRef.current.yaml
      if (nextText !== prevText) {
        const nextHistory: HistoryStack = {
          past: [...historyRef.current.past.slice(-99), prevText],
          future: [],
        }
        historyRef.current = nextHistory
        setHistory(nextHistory)
      }
      commitDraft(editWorkflowEditorDraft(draftRef.current, loadStateRef.current, nextText))
      syncParsedSelection(nextText, nextSelectedStepId)
    },
    [commitDraft, syncParsedSelection],
  )

  // 纯函数状态迁移撤销/重做，彻底消除 updater 内嵌套 setState 导致的 StrictMode 双重弹出问题。
  const handleUndo = useCallback(() => {
    if (!isWorkflowEditorReady(loadStateRef.current)) return
    const currentHistory = historyRef.current
    if (currentHistory.past.length === 0) return
    const previous = currentHistory.past[currentHistory.past.length - 1]!
    const current = draftRef.current.yaml
    const nextHistory: HistoryStack = {
      past: currentHistory.past.slice(0, -1),
      future: [current, ...currentHistory.future.slice(0, 99)],
    }
    historyRef.current = nextHistory
    setHistory(nextHistory)
    commitDraft(editWorkflowEditorDraft(draftRef.current, loadStateRef.current, previous))
    syncParsedSelection(previous)
  }, [commitDraft, syncParsedSelection])

  const handleRedo = useCallback(() => {
    if (!isWorkflowEditorReady(loadStateRef.current)) return
    const currentHistory = historyRef.current
    if (currentHistory.future.length === 0) return
    const next = currentHistory.future[0]!
    const current = draftRef.current.yaml
    const nextHistory: HistoryStack = {
      past: [...currentHistory.past.slice(-99), current],
      future: currentHistory.future.slice(1),
    }
    historyRef.current = nextHistory
    setHistory(nextHistory)
    commitDraft(editWorkflowEditorDraft(draftRef.current, loadStateRef.current, next))
    syncParsedSelection(next)
  }, [commitDraft, syncParsedSelection])

  const dirty = useMemo(() => isWorkflowEditorDraftDirty(draft, loadState), [draft, loadState])
  const isLiveDirty = useCallback(
    () => isWorkflowEditorDraftDirty(draftRef.current, loadStateRef.current),
    [],
  )
  const validationError = useMemo(
    () => (editorReady ? resolveWorkflowValidationError(inspection, serverProblems) : null),
    [editorReady, inspection, serverProblems],
  )

  const updateMeta = useCallback(
    (patch: WorkflowAstMetaPatch) => {
      const current = draftRef.current.yaml
      const next = patchWorkflowMeta(current, patch)
      if (next !== current) applyYaml(next)
    },
    [applyYaml],
  )

  const commitTitleEdit = useCallback(() => {
    const trimmed = titleDraft.trim()
    if (trimmed && trimmed !== (activeView?.name ?? '')) {
      updateMeta({ name: trimmed })
    }
    setEditingTitle(false)
  }, [activeView?.name, titleDraft, updateMeta])

  const editingTitleRef = useRef(editingTitle)
  const titleDraftRef = useRef(titleDraft)
  const activeViewNameRef = useRef(activeView?.name ?? '')
  const commitTitleEditRef = useRef(commitTitleEdit)
  useLayoutEffect(() => {
    editingTitleRef.current = editingTitle
    titleDraftRef.current = titleDraft
    activeViewNameRef.current = activeView?.name ?? ''
    commitTitleEditRef.current = commitTitleEdit
  }, [editingTitle, titleDraft, activeView?.name, commitTitleEdit])

  // Saving by shortcut or from a guard leaves the focus where it is, so fields that commit on
  // blur hand over their text here. Flushed, so a second call finds nothing left to commit.
  const inspectorRef = useRef<StepInspectorHandle>(null)
  const commitPendingEdits = useCallback(() => {
    flushSync(() => {
      if (editingTitleRef.current) commitTitleEditRef.current()
      inspectorRef.current?.commitDrafts()
    })
  }, [])

  const saveAndApprove = useCallback(
    async (
      asCopy = false,
      options?: { navigateOnIdChange?: boolean },
    ): Promise<WireWorkflowEntry | null> => {
      if (!isWorkflowEditorReady(loadStateRef.current)) return null
      commitPendingEdits()

      while (activeSaveRef.current) {
        if (asCopy) return null
        const inFlight = activeSaveRef.current
        if (options?.navigateOnIdChange === false) {
          inFlight.navigateOnIdChange = false
        }
        if (
          !inFlight.snapshot.asCopy &&
          draftRef.current.canonicalYaml === inFlight.snapshot.canonicalYaml
        ) {
          return inFlight.promise
        }
        await inFlight.promise
        if (!mountedRef.current || !isWorkflowEditorReady(loadStateRef.current)) return null
        if (
          !activeSaveRef.current &&
          !needsWorkflowEditorSave(draftRef.current, loadStateRef.current)
        ) {
          return draftRef.current.entry
        }
      }

      const liveInspection = inspectWorkflowYamlCached(draftRef.current.yaml)
      const liveValidationError = resolveWorkflowValidationError(
        liveInspection,
        draftRef.current.serverProblems,
      )
      if (liveValidationError) {
        toast(liveValidationError, undefined, { tone: 'warning' })
        return null
      }
      const prepared = prepareWorkflowForHostSave(draftRef.current.yaml, hostId)
      if (prepared.invalidParallel) {
        toast(t('editor.parallelLimitRangeError', { max: MAX_WORKFLOW_PARALLEL }), undefined, {
          tone: 'warning',
        })
        return null
      }

      const begun = beginWorkflowEditorSave(draftRef.current, {
        loadState: loadStateRef.current,
        workflowId,
        asCopy,
      })
      if (!begun.allowed) return null

      const { snapshot } = begun
      commitDraft(begun.state)

      let finished = false
      const saveControl = {
        snapshot,
        navigateOnIdChange: options?.navigateOnIdChange ?? true,
      }
      const runSave = async (): Promise<WireWorkflowEntry | null> => {
        try {
          const res = await hostAt(hostId, 'workflows.save', {
            ...(snapshot.targetId ? { workflowId: snapshot.targetId } : {}),
            text: prepared.text,
            approve: true,
          })
          // Saved also when the user has left meanwhile; what they wrote after that stays.
          if (
            res.problems.length === 0 &&
            (mountedRef.current ||
              readFormDraft<NewWorkflowDraft>(draftKey)?.yaml === snapshot.yaml)
          ) {
            discardDraft()
          }
          if (!mountedRef.current) return null
          await useWorkflowsStore.getState().load(hostId)
          if (!mountedRef.current) return null
          const settled = settleWorkflowEditorSave(draftRef.current, {
            loadState: loadStateRef.current,
            snapshot,
            workflowId,
            entry: res.entry,
            problems: res.problems,
            navigateOnIdChange: saveControl.navigateOnIdChange,
            ...(prepared.strippedParallel ? { savedText: prepared.text } : {}),
          })
          commitDraft(settled.state)
          if (prepared.strippedParallel && settled.state.yaml === prepared.text) {
            syncParsedSelection(prepared.text)
          }
          if (!settled.applied) return null
          if (!settled.saved) {
            toast(res.problems[0]!.message, undefined, { tone: 'warning' })
            return null
          }
          toast(t('editor.savedToast', { name: res.entry.name }), undefined, {
            tone: 'success',
            ...(prepared.notice ? { description: prepared.notice } : {}),
          })
          if (settled.shouldNavigateToEntry) {
            runWithoutUnsavedGuard(() => openWorkflowEditor(res.entry.id, hostId))
          }
          return res.entry
        } catch (error) {
          if (mountedRef.current) {
            const failed = failWorkflowEditorSave(draftRef.current, snapshot)
            commitDraft(failed.state)
            toast(errorMessage(error), undefined, { tone: 'warning' })
          }
          return null
        } finally {
          finished = true
          if (activeSaveRef.current?.snapshot.requestId === snapshot.requestId) {
            activeSaveRef.current = null
          }
        }
      }

      const promise = runSave()
      if (!finished) {
        activeSaveRef.current = Object.assign(saveControl, { promise })
      }
      return promise
    },
    [
      commitDraft,
      commitPendingEdits,
      discardDraft,
      draftKey,
      hostId,
      syncParsedSelection,
      t,
      workflowId,
    ],
  )

  // 全局保存、撤销/重做快捷键与窄屏属性面板 Escape 关闭（不抢占输入框与 CodeMirror 原生撤销栈）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (isShortcutRecordingActive() || dialogOpen()) return
      if (event.key === 'Escape' && editorReady && narrow && narrowInspectorOpen) {
        event.preventDefault()
        setNarrowInspectorOpen(false)
        return
      }
      if (isMod(event) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (!isWorkflowEditorReady(loadStateRef.current)) return
        void saveAndApprove(false)
        return
      }
      if (!isWorkflowEditorReady(loadStateRef.current)) return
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
  }, [editorReady, narrow, narrowInspectorOpen, handleUndo, handleRedo, saveAndApprove])

  // 切换三视图时联动右侧属性面板：进入分屏或 YAML 自动收起，回到画布恢复展开。
  const handleViewModeChange = useCallback((next: EditorViewMode) => {
    setViewMode(next)
    setInspectorOpen(next === 'visual')
  }, [])

  const isInspectorShown = narrow ? narrowInspectorOpen : inspectorOpen
  const toggleInspector = useCallback(() => {
    if (!editorReady) return
    if (narrow) setNarrowInspectorOpen((v) => !v)
    else setInspectorOpen((v) => !v)
  }, [editorReady, narrow])

  const openWorkflowSettings = useCallback(() => {
    if (!editorReady) return
    setInspectorTab('workflow')
    if (narrow) setNarrowInspectorOpen(true)
    else setInspectorOpen(true)
  }, [editorReady, narrow])

  const handleSelectStep = useCallback(
    (stepId: string) => {
      setSelectedStepId(stepId)
      setInspectorTab('step')
      if (narrow) setNarrowInspectorOpen(true)
      else if (viewMode === 'visual') setInspectorOpen(true)
    },
    [narrow, viewMode],
  )

  const handleJumpFirstError = useCallback(() => {
    const first = allIssues[0]
    setViewMode('yaml')
    setInspectorOpen(false)
    if (first) {
      setYamlFocusReq({ token: Date.now(), at: first.at })
    }
  }, [allIssues])

  const handleConnectSteps = useCallback(
    (sourceStepId: string, targetNodeId: string) => {
      const result = connectWorkflowSteps(draftRef.current.yaml, sourceStepId, targetNodeId)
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

  const updateSelectedStep = useCallback(
    (patch: Partial<WorkflowAstStep>) => {
      if (!selectedStep) return
      const targetId = selectedStep.id
      const current = draftRef.current.yaml
      const next = patchWorkflowStep(current, targetId, patch)
      if (next !== current) {
        applyYaml(next, patch.id && patch.id !== targetId ? patch.id : targetId)
      }
    },
    [selectedStep, applyYaml],
  )

  const moveStep = useCallback(
    (stepId: string, dir: -1 | 1) => {
      const current = draftRef.current.yaml
      const next = moveWorkflowStep(current, stepId, dir)
      if (next !== current) applyYaml(next, stepId)
    },
    [applyYaml],
  )

  const removeStep = useCallback(
    (stepId: string) => {
      if (steps.length <= 1) {
        toast(t('editor.minStepsToast'), undefined, { tone: 'warning' })
        return
      }
      const current = draftRef.current.yaml
      const next = removeWorkflowStep(current, stepId)
      if (next !== current) applyYaml(next)
    },
    [steps.length, applyYaml, t],
  )

  const addStep = useCallback(
    (mode: StepMode) => {
      const current = draftRef.current.yaml
      const { yaml: next, stepId } = addWorkflowStep(current, {
        afterStepId: selectedStep?.id ?? null,
        mode,
        name:
          mode === 'input' ? t('editor.addHuman') : `${t('editor.addStep')} ${steps.length + 1}`,
        hint: mode === 'input' ? '' : t('editor.hintPresetBalanced'),
      })
      if (next !== current && stepId) applyYaml(next, stepId)
    },
    [selectedStep, steps.length, applyYaml, t],
  )

  const handleUpgradeToV2 = useCallback(() => {
    const current = draftRef.current.yaml
    const upgraded = upgradeWorkflowYamlToV2(current)
    if (upgraded !== current) {
      applyYaml(upgraded)
      toast(t('editor.upgradedToV2Toast'), undefined, { tone: 'success' })
    }
  }, [applyYaml, t])

  const handleAddParallelSplit = useCallback(() => {
    const anchor = selectedStep?.id ?? steps[0]?.id
    if (!anchor) return
    const current = draftRef.current.yaml
    const { yaml: next, stepId } = addParallelSplit(current, anchor)
    if (next !== current && stepId) applyYaml(next, stepId)
  }, [selectedStep, steps, applyYaml])

  const startTitleEdit = (event: MouseEvent<HTMLButtonElement>) => {
    if (!editorReady || inspection.syntaxError) return
    setTitlePress({
      width: event.currentTarget.getBoundingClientRect().width,
      at: pressPoint(event),
    })
    setTitleDraft(activeView?.name ?? '')
    setEditingTitle(true)
  }

  const runNow = async () => {
    if (!isWorkflowEditorReady(loadStateRef.current)) return
    commitPendingEdits()
    let action = resolveWorkflowEditorRunNow(draftRef.current, loadStateRef.current)
    if (action.kind === 'blocked') return
    if (action.kind === 'save-and-run') {
      const saved = await saveAndApprove(false, { navigateOnIdChange: false })
      if (!saved || !mountedRef.current) return
      action = resolveWorkflowEditorRunNow(draftRef.current, loadStateRef.current)
      if (action.kind !== 'run') return
    }
    const runTarget = resolveWorkflowRunNowTarget(useProjectsStore.getState().projects, hostId)
    if (runTarget.projectPath) {
      chooseWorkflowSelection(runTarget.projectPath, {
        kind: 'library',
        workflowId: action.entry.id,
      })
    }
    openNewSession(runTarget.projectPath, null, false, runTarget.hostId)
  }

  // In-place AI workflow update: calls `workflows.plan` and applies the resulting YAML directly
  // into the editor history stack so users never get bounced to a plain chat session.
  const requestAiRewrite = async (instruction: string) => {
    if (!isWorkflowEditorReady(loadState) || !isWorkflowEditorReady(loadStateRef.current)) return
    const text = instruction.trim()
    if (!text || aiPlanning) return
    commitPendingEdits()
    const projectPath = resolveWorkflowAiPlanProjectPath(projects, hostId)
    const agentsState = agentsOn(useAgentsStore.getState(), hostId)
    const available = usableAgents(agentsState.order, agentsState.byId).filter((a) => !a.disabled)
    const pickedAgent =
      (defaultAgent && available.find((a) => a.id === defaultAgent)?.id) ?? available[0]?.id ?? null
    if (!pickedAgent) {
      toast(t('editor.noAgentForAi'), undefined, { tone: 'warning' })
      return
    }
    const snapshot = {
      epoch: draftRef.current.epoch,
      canonicalYaml: draftRef.current.canonicalYaml,
    }
    const planId = `wfedit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    const requestRef = { planId, hostId, loadKey }
    aiPlanRef.current = requestRef
    setAiPlanning(true)
    try {
      const res = await hostAt(hostId, 'workflows.plan', {
        planId,
        prompt: text,
        currentYaml: draftRef.current.yaml,
        language: i18n.language,
        ...(projectPath ? { projectPath } : {}),
        agentId: pickedAgent,
      })
      if (aiPlanRef.current !== requestRef) return
      const outcome = resolveWorkflowAiRewrite(res)
      if (!outcome.ok) {
        toast(outcome.message ?? t('session:newSession.workflow.unreadableHint'), undefined, {
          tone: 'warning',
        })
        return
      }
      const hasPendingLocalEdits =
        (editingTitleRef.current && titleDraftRef.current.trim() !== activeViewNameRef.current) ||
        Boolean(inspectorRef.current?.hasPendingDrafts())
      const decision = resolveWorkflowAiRewriteApplication(
        draftRef.current,
        loadStateRef.current,
        snapshot,
        outcome,
        hasPendingLocalEdits,
      )
      if (decision.kind === 'stale') return
      if (decision.kind === 'conflict') {
        toast(
          t('editor.aiSkippedEditedToast'),
          {
            label: t('editor.aiApplyAnyway'),
            onClick: () => {
              if (!mountedRef.current || !isWorkflowEditorReady(loadStateRef.current)) return
              if (draftRef.current.epoch !== snapshot.epoch) return
              commitPendingEdits()
              applyYaml(decision.yaml)
              setAiPrompt('')
              toast(decision.summary || t('editor.aiUpdatedToast'), undefined, { tone: 'success' })
            },
          },
          {
            tone: 'warning',
            duration: 8000,
            ...(decision.summary ? { description: decision.summary } : {}),
          },
        )
        return
      }
      applyYaml(decision.yaml)
      setAiPrompt('')
      toast(decision.summary || t('editor.aiUpdatedToast'), undefined, { tone: 'success' })
    } catch (error) {
      if (aiPlanRef.current !== requestRef) return
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      if (aiPlanRef.current === requestRef) {
        aiPlanRef.current = null
        setAiPlanning(false)
      }
    }
  }

  const performCopyYaml = useCallback(() => {
    void copyOrTell(draftRef.current.yaml, () => {
      toast(t('editor.copiedYaml'), undefined, { tone: 'success' })
    })
  }, [t])

  const copyYaml = useCallback(() => {
    if (!isWorkflowEditorReady(loadStateRef.current)) return
    const minKettu = workflowYamlMinKettuVersion(draftRef.current.yaml)
    if (minKettu !== null) {
      setShareConfirmVersion(minKettu)
      return
    }
    performCopyYaml()
  }, [performCopyYaml])

  const sendBackLimit = activeView?.sendBackLimit ?? DEFAULT_SEND_BACK_LIMIT
  const parallelLimit = activeView?.parallel ?? MAX_TASK_STEPS
  const localesCount = activeView?.localesCount ?? 0
  const hasComments = activeView?.hasComments ?? false
  const workflowTitle = editorReady
    ? activeView?.name?.trim() || t('editor.newTitle')
    : (workflowId ?? t('editor.newTitle'))
  const needsSave = useMemo(() => needsWorkflowEditorSave(draft, loadState), [draft, loadState])

  const handleGuardSave = useCallback(async (): Promise<boolean> => {
    const saved = await saveAndApprove(false, { navigateOnIdChange: false })
    return saved !== null && !isLiveDirty()
  }, [isLiveDirty, saveAndApprove])

  useUnsavedGuard({
    // A new workflow is kept while another page shows, so only closing the window loses it.
    scope: draftKey !== null && entry === null ? 'window' : 'main',
    dirty,
    isDirty: isLiveDirty,
    name: workflowTitle,
    validationError,
    onSave: handleGuardSave,
  })

  useBackLayer(true, () => goBack(canShow))
  useBackLayer(editorReady && narrow && narrowInspectorOpen, () => setNarrowInspectorOpen(false))

  const originBadge = useMemo(() => {
    const parts: string[] = []
    if (isPlugin) parts.push(t('editor.originPlugin'))
    else if (isCommunity) parts.push(t('editor.originMarketplaceShort'))
    if (localesCount > 0) parts.push(t('editor.preservedLocalesShort', { count: localesCount }))
    return parts.length > 0 ? parts.join(' · ') : null
  }, [isPlugin, isCommunity, localesCount, t])

  const dagCanvas = (
    <EditorDagCanvas
      workflow={deferredDagWorkflow}
      steps={deferredDagSteps}
      selectedStepId={selectedStep?.id ?? ''}
      moveUpBlock={moveUpBlock ?? null}
      moveDownBlock={moveDownBlock ?? null}
      localHostLabel={localHostLabel}
      syntaxError={inspection.syntaxError}
      canUndo={history.past.length > 0}
      canRedo={history.future.length > 0}
      originBadge={originBadge}
      onSelectStep={handleSelectStep}
      onMoveStep={moveStep}
      onRemoveStep={removeStep}
      onAddStep={addStep}
      onAddParallelSplit={handleAddParallelSplit}
      onUndo={handleUndo}
      onRedo={handleRedo}
      onOpenWorkflowSettings={openWorkflowSettings}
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
      focusRequest={yamlFocusReq}
      onChange={(next) => applyYaml(next)}
      onCopy={copyYaml}
    />
  )

  const leftSheet = (
    <div
      data-kettu-region={
        !narrow && (!editorReady || !inspectorOpen) ? 'workflow-editor' : undefined
      }
      className={cn(SHEET, 'flex h-full min-h-0 flex-1 flex-col')}
    >
      {/* 顶栏：左区 overflow-x-clip + 点击编辑自适应标题；右区配合 @container/top-bar 渐进降级零撞车 */}
      <TopBar>
        <BarGroup className="min-w-0 flex-1 gap-1.5 overflow-x-clip">
          <Button
            variant="quiet"
            size="icon-sm"
            aria-label={t('common:actions.back')}
            onClick={() => goBack(canShow)}
            className="shrink-0"
          >
            <Glyph icon={ArrowLeft02Icon} size={15} />
          </Button>
          <Glyph icon={FlowIcon} size={15} className="shrink-0 text-(--control-on)" />
          {editorReady && editingTitle ? (
            <input
              ref={titleInputRef}
              type="text"
              value={titleDraft}
              placeholder={t('editor.namePlaceholder')}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitTitleEdit}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  commitTitleEdit()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setEditingTitle(false)
                }
              }}
              style={{ minWidth: titlePress.width }}
              className={cn(TITLE_FIELD, 'mr-0')}
            />
          ) : (
            <Button
              variant="ghost"
              title={workflowTitle}
              disabled={!editorReady || !!inspection.syntaxError}
              onClick={startTitleEdit}
              className={cn(TITLE_NAME, 'mr-0 min-w-14')}
            >
              <span className="truncate">{workflowTitle}</span>
              {dirty && <UnsavedDot />}
            </Button>
          )}
          {editorReady &&
            (totalErrors > 0 ? (
              <button
                type="button"
                onClick={handleJumpFirstError}
                title={allIssues[0]?.message}
                className="inline-flex h-5.5 shrink-0 items-center gap-1 rounded-full border border-(--danger-border) bg-(--danger-tint) px-2 text-[calc(11px*var(--ui-scale))] font-medium whitespace-nowrap text-danger transition-opacity hover:opacity-85"
              >
                <Glyph icon={Alert02Icon} size={11} />
                <span>{t('editor.errorCount', { count: totalErrors })}</span>
              </button>
            ) : (
              <span
                title={t('editor.validLossless')}
                className="inline-flex h-5.5 shrink-0 items-center gap-1 rounded-full bg-(--success-tint) px-1.75 text-[calc(11px*var(--ui-scale))] font-medium whitespace-nowrap text-success"
              >
                <Glyph icon={Tick02Icon} size={11} />
                <span className="@max-[42rem]/top-bar:hidden">{t('editor.validShort')}</span>
              </span>
            ))}
        </BarGroup>
        {/* The bar's gaps on both sides are part of the room, which this full bar is short of. */}
        <BarRoom fixed={isWeb || narrow} className="-mx-2.5 grow-0" />

        <BarGroup className={cn('flex shrink-0 items-center gap-1.5', TIGHT_GROUP)}>
          <SegmentedControl<EditorViewMode>
            aria-label={t('editor.modeVisual')}
            variant="tray"
            size="sm"
            disabled={!editorReady}
            value={viewMode}
            onChange={handleViewModeChange}
            options={[
              { value: 'visual', label: t('editor.modeVisual') },
              { value: 'split', label: t('editor.modeSplit') },
              { value: 'yaml', label: t('editor.modeYaml') },
            ]}
          />

          <Button
            size="sm"
            variant={needsSave ? 'default' : 'outline'}
            className={TIGHT_BUTTON}
            disabled={saving || !editorReady || totalErrors > 0}
            title={
              saving
                ? t('editor.saving')
                : validationError
                  ? t('editor.saveBlocked', { reason: validationError })
                  : needsSave
                    ? t('editor.saveApprove')
                    : t('editor.savedApproved')
            }
            onClick={() => void saveAndApprove(false)}
          >
            <Glyph icon={Shield01Icon} size={12} />
            <span className={SAVE_WORD}>
              {saving
                ? t('editor.saving')
                : needsSave
                  ? t('editor.saveApprove')
                  : t('editor.savedShort')}
            </span>
          </Button>

          <Button
            size="sm"
            className={TIGHT_BUTTON}
            disabled={saving || !editorReady || totalErrors > 0}
            title={t('editor.runNow')}
            onClick={() => void runNow()}
          >
            <Glyph icon={PlayIcon} size={12} />
            <span className="@max-[31rem]/top-bar:hidden">{t('editor.runShort')}</span>
          </Button>

          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="quiet"
                  size="icon-sm"
                  disabled={!editorReady}
                  aria-label={t('editor.moreActions')}
                  title={t('editor.moreActions')}
                  className="shrink-0"
                />
              }
            >
              <Glyph icon={MoreHorizontalIcon} size={15} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                disabled={saving || !editorReady || totalErrors > 0}
                onClick={() => void saveAndApprove(true)}
              >
                <Glyph icon={Copy01Icon} size={14} />
                <span>{t('editor.saveAsCopy')}</span>
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!editorReady} onClick={copyYaml}>
                <Glyph icon={CodeIcon} size={14} />
                <span>{t('editor.copyYaml')}</span>
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!editorReady} onClick={openWorkflowSettings}>
                <Glyph icon={Settings02Icon} size={14} />
                <span>{t('editor.openWorkflowSettings')}</span>
              </DropdownMenuItem>
              {entry?.hash && (
                <>
                  <DropdownMenuSeparator />
                  <div className="flex items-center justify-between gap-4 px-2 py-1 text-[calc(11px*var(--ui-scale))] text-tertiary">
                    <span>{t('editor.hashLabel')}</span>
                    <span className="font-mono">sha256:{entry.hash.slice(0, 8)}</span>
                  </div>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          <Button
            variant="quiet"
            size="icon-sm"
            disabled={!editorReady}
            aria-label={isInspectorShown ? t('editor.closeInspector') : t('editor.openInspector')}
            title={isInspectorShown ? t('editor.closeInspector') : t('editor.openInspector')}
            aria-pressed={editorReady && isInspectorShown}
            onClick={toggleInspector}
            className={cn(
              'shrink-0',
              editorReady && isInspectorShown && 'bg-hover text-primary',
              // Beside the editor the inspector has a close button of its own.
              !isWeb && !narrow && isInspectorShown && '@max-[36rem]/top-bar:hidden',
            )}
          >
            <Glyph icon={SidebarRightIcon} size={15} />
          </Button>
        </BarGroup>
      </TopBar>

      {/* 主编辑区：画布 | 分屏（DAG + 无损 YAML）| YAML */}
      {loading ? (
        <div className="flex flex-1 items-center justify-center text-meta text-tertiary">
          {t('editor.loading')}
        </div>
      ) : loadError ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Glyph icon={Alert02Icon} size={20} className="text-danger" />
            </EmptyMedia>
            <EmptyTitle>{t('editor.loadFailedTitle')}</EmptyTitle>
            <EmptyDescription>
              {loadError.message ??
                (loadError.reason === 'empty'
                  ? t('editor.loadFailedEmpty')
                  : t('editor.loadFailedDesc'))}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" variant="secondary" onClick={retryLoad}>
              <Glyph icon={RefreshIcon} size={13} />
              <span>{t('common:actions.retry')}</span>
            </Button>
          </EmptyContent>
        </Empty>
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

      {/* 底部单行紧凑 AI 原地改写条 */}
      {editorReady && (
        <div className="@container/ai-bar border-t border-(--border-subtle) bg-app px-3 py-2">
          <div className="flex h-8 items-center gap-2 rounded-xl bg-subtle px-2.5 focus-within:bg-surface focus-within:ring-[1.5px] focus-within:ring-[color-mix(in_srgb,var(--agent-violet)_42%,transparent)]">
            <Glyph icon={SparklesIcon} size={14} className="shrink-0 text-(--agent-violet)" />
            <input
              type="text"
              value={aiPrompt}
              disabled={aiPlanning}
              placeholder={aiPlanning ? t('editor.aiUpdating') : t('editor.aiPlaceholder')}
              onChange={(e) => setAiPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Enter' && aiPrompt.trim() && !aiPlanning) {
                  e.preventDefault()
                  void requestAiRewrite(aiPrompt)
                }
              }}
              className="min-w-0 flex-1 bg-transparent text-meta text-primary outline-none placeholder:text-tertiary disabled:opacity-60"
            />
            <div className="hidden shrink-0 items-center gap-1 @min-[34rem]/ai-bar:flex">
              <button
                type="button"
                disabled={aiPlanning}
                onClick={() => void requestAiRewrite(t('editor.aiPresetReview'))}
                className="h-5.5 rounded-full bg-surface px-2 text-[calc(11px*var(--ui-scale))] font-medium text-secondary shadow-(--thread-card-shadow) transition-colors hover:bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] hover:text-(--agent-violet) disabled:opacity-50"
              >
                {t('editor.aiPresetReviewShort')}
              </button>
              <button
                type="button"
                disabled={aiPlanning}
                onClick={() => void requestAiRewrite(t('editor.aiPresetCross'))}
                className="h-5.5 rounded-full bg-surface px-2 text-[calc(11px*var(--ui-scale))] font-medium text-secondary shadow-(--thread-card-shadow) transition-colors hover:bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] hover:text-(--agent-violet) disabled:opacity-50"
              >
                {t('editor.aiPresetCrossShort')}
              </button>
            </div>
            <Button
              size="xs"
              disabled={!aiPrompt.trim() || aiPlanning}
              onClick={() => void requestAiRewrite(aiPrompt)}
            >
              <Glyph icon={ArrowUp02Icon} size={11} />
              <span>{aiPlanning ? t('editor.aiUpdating') : t('editor.aiSendShort')}</span>
            </Button>
          </div>
        </div>
      )}
    </div>
  )

  const rightSheet = (
    <StepInspector
      ref={inspectorRef}
      overlay={narrow}
      tab={inspectorTab}
      onTabChange={setInspectorTab}
      step={selectedStep}
      allSteps={steps}
      workflow={activeView?.workflow ?? null}
      workflowFormat={activeView?.format ?? null}
      workflowName={activeView?.name ?? ''}
      workflowShortName={activeView?.shortName ?? ''}
      workflowDescription={activeView?.description ?? ''}
      workflowWhen={activeView?.when ?? ''}
      globalSendBackLimit={sendBackLimit}
      parallelLimit={parallelLimit}
      hostVersion={hostVersion}
      maxRounds={activeView?.maxRounds ?? null}
      maxDurationMinutes={activeView?.maxDurationMinutes ?? null}
      localesCount={localesCount}
      hasComments={hasComments}
      entry={entry}
      isPlugin={isPlugin}
      isCommunity={isCommunity}
      saving={saving}
      otherHosts={otherHosts}
      localHostLabel={localHostLabel}
      disabled={!editorReady || !!inspection.syntaxError}
      saveDisabled={totalErrors > 0}
      onPatchStep={updateSelectedStep}
      onPatchMeta={updateMeta}
      onUpgradeToV2={handleUpgradeToV2}
      onSaveAsCopy={() => void saveAndApprove(true)}
      onCopyYaml={copyYaml}
      onClose={() => {
        if (narrow) setNarrowInspectorOpen(false)
        else setInspectorOpen(false)
      }}
    />
  )

  const shareConfirmDialog = (
    <AlertDialog
      open={shareConfirmVersion !== null}
      onOpenChange={(open) => {
        if (!open) setShareConfirmVersion(null)
      }}
    >
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('editor.shareParallelTitle', { version: shareConfirmVersion ?? '' })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t('editor.shareParallelBody', { version: shareConfirmVersion ?? '' })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              setShareConfirmVersion(null)
              performCopyYaml()
            }}
          >
            {t('editor.shareParallelConfirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  if (narrow) {
    return (
      <>
        <div data-kettu-region="workflow-editor" className="relative flex h-full min-h-0 flex-1">
          {leftSheet}
          {editorReady && narrowInspectorOpen && (
            <div className="absolute inset-0 z-20 flex bg-(--bg-desk)">{rightSheet}</div>
          )}
        </div>
        {shareConfirmDialog}
      </>
    )
  }

  if (!editorReady || !inspectorOpen) {
    return (
      <>
        {leftSheet}
        {shareConfirmDialog}
      </>
    )
  }

  return (
    <>
      <ResizablePanelGroup
        data-kettu-region="workflow-editor"
        orientation="horizontal"
        defaultLayout={defaultLayout}
        onLayoutChanged={onLayoutChanged}
        className="h-full min-h-0 flex-1"
      >
        <ResizablePanel
          id="workflow-editor-main"
          minSize={440}
          style={SHEET_PANEL}
          className="flex min-w-0 flex-col"
        >
          <RowEndContext value={false}>{leftSheet}</RowEndContext>
        </ResizablePanel>
        <ResizableHandle className="app-region-no-drag w-2 bg-transparent after:hidden" />
        <ResizablePanel
          id="workflow-editor-props"
          defaultSize="372px"
          minSize={312}
          maxSize="46%"
          style={SHEET_PANEL}
          className="flex min-w-0 flex-col"
        >
          {rightSheet}
        </ResizablePanel>
      </ResizablePanelGroup>
      {shareConfirmDialog}
    </>
  )
}
