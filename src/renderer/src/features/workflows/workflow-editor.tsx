import { useEffect, useMemo, useState } from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowLeft02Icon,
  ArrowUp01Icon,
  CheckmarkCircle02Icon,
  CodeIcon,
  ComputerIcon,
  Copy01Icon,
  Delete02Icon,
  FlowIcon,
  MinusSignIcon,
  PlayIcon,
  Shield01Icon,
  SparklesIcon,
  Tick02Icon,
  UndoIcon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useDefaultLayout } from 'react-resizable-panels'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import {
  DEFAULT_SEND_BACK_LIMIT,
  WORKFLOW_FORMAT,
  isLocalHostAlias,
  type HandIn,
  type WireWorkflowEntry,
  type WorkflowProblem,
} from '@shared/workflow'
import { startNewSession } from '@renderer/app/actions'
import { canShow } from '@renderer/app/history'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@renderer/components/ui/resizable'
import { Switch } from '@renderer/components/ui/switch'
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
import { useLocalHostLabel, useOtherHosts } from '@renderer/stores/hosts'
import { activeProjects, useProjectsStore } from '@renderer/stores/projects'
import { useSettingsStore } from '@renderer/stores/settings'
import { goBack, openNewSession, openWorkflowEditor } from '@renderer/stores/view'
import { useWorkflowsStore } from '@renderer/stores/workflows'

interface EditorStep {
  id: string
  name: string
  prompt: string
  by: 'agent' | 'you'
  handIn: HandIn
  youReview: boolean
  hint: string
  reviewOf: string[]
  host: string
  project: string
  backTo: string | null
  backLimit: number
}

interface EditorDraft {
  name: string
  description: string
  sendBackLimit: number
  steps: EditorStep[]
}

function defaultDraft(): EditorDraft {
  return {
    name: 'Feature Delivery Flow',
    description: 'Plan the interface, implement and verify, then review before shipping.',
    sendBackLimit: DEFAULT_SEND_BACK_LIMIT,
    steps: [
      {
        id: 'plan',
        name: 'Design & Contract',
        prompt: 'Analyze the codebase and write a concise implementation plan document.',
        by: 'agent',
        handIn: 'document',
        youReview: true,
        hint: 'Architecture and scope decisions; prefer a strong reasoning model.',
        reviewOf: [],
        host: '',
        project: '',
        backTo: null,
        backLimit: 3,
      },
      {
        id: 'implement',
        name: 'Implement & Test',
        prompt: 'Implement the approved plan cleanly and run unit/type checks.',
        by: 'agent',
        handIn: 'note',
        youReview: false,
        hint: 'Standard implementation and verification; a balanced model works well.',
        reviewOf: [],
        host: '',
        project: '',
        backTo: null,
        backLimit: 3,
      },
      {
        id: 'review',
        name: 'Cross Code Review',
        prompt:
          'Review the diff for regressions, edge cases and tests; send back if issues remain.',
        by: 'agent',
        handIn: 'outcome',
        youReview: false,
        hint: 'Cross-check with a different model or agent than the implementer.',
        reviewOf: ['implement'],
        host: '',
        project: '',
        backTo: 'implement',
        backLimit: 3,
      },
    ],
  }
}

function serializeDraftToYaml(draft: EditorDraft): string {
  const steps = draft.steps.map((step, index) => {
    const next = draft.steps[index + 1]
    const outcomes: Record<string, unknown>[] = []
    if (next) {
      outcomes.push({ name: 'Done', to: next.id })
    } else {
      outcomes.push({ name: 'Done', end: 'done' })
    }
    if (step.backTo && draft.steps.some((s) => s.id === step.backTo)) {
      outcomes.push({
        name: 'Needs changes',
        to: step.backTo,
        ...(step.backLimit !== draft.sendBackLimit ? { limit: step.backLimit } : {}),
      })
    }
    const obj: Record<string, unknown> = {
      id: step.id,
      name: step.name,
      prompt: step.prompt,
    }
    if (step.by === 'you') obj.by = 'you'
    if (step.handIn !== 'note') obj.hand_in = step.handIn
    if (step.youReview && step.by !== 'you') obj.you_review = true
    if (step.by !== 'you' && step.hint.trim()) obj.hint = step.hint.trim()
    if (step.by !== 'you' && step.reviewOf.length > 0) obj.review_of = step.reviewOf
    if (step.by !== 'you' && step.host.trim() && !isLocalHostAlias(step.host)) {
      obj.host = step.host.trim()
      if (step.project.trim()) obj.project = step.project.trim()
    }
    obj.outcomes = outcomes
    return obj
  })

  const doc: Record<string, unknown> = {
    format: WORKFLOW_FORMAT,
    name: draft.name.trim() || 'Untitled Workflow',
    ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
    ...(draft.sendBackLimit !== DEFAULT_SEND_BACK_LIMIT
      ? { send_back_limit: draft.sendBackLimit }
      : {}),
    steps,
  }
  return stringifyYaml(doc, { lineWidth: 100 })
}

function parseYamlToDraft(raw: string): { draft: EditorDraft | null; error: string | null } {
  try {
    const parsed = parseYaml(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { draft: null, error: 'YAML root must be an object' }
    }
    const rawSteps = Array.isArray(parsed.steps) ? parsed.steps : []
    const sendBackLimit =
      typeof parsed.send_back_limit === 'number' && parsed.send_back_limit >= 1
        ? parsed.send_back_limit
        : DEFAULT_SEND_BACK_LIMIT
    const stepIds = rawSteps
      .map((item) =>
        item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string'
          ? String((item as Record<string, unknown>).id)
          : '',
      )
      .filter(Boolean)

    const steps: EditorStep[] = rawSteps.map((item, idx) => {
      const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
      const id = typeof obj.id === 'string' ? obj.id : `step-${idx + 1}`
      const outcomes = Array.isArray(obj.outcomes) ? obj.outcomes : []
      let backTo: string | null = null
      let backLimit = sendBackLimit
      for (const out of outcomes) {
        if (!out || typeof out !== 'object') continue
        const o = out as Record<string, unknown>
        const targets = Array.isArray(o.to)
          ? o.to.filter((t): t is string => typeof t === 'string')
          : typeof o.to === 'string'
            ? [o.to]
            : []
        const backTarget = targets.find((t) => {
          const targetIdx = stepIds.indexOf(t)
          return targetIdx !== -1 && targetIdx <= idx
        })
        if (backTarget) {
          backTo = backTarget
          if (typeof o.limit === 'number' && o.limit >= 1) backLimit = o.limit
          break
        }
      }
      const rawHandIn = obj.hand_in
      const handIn: HandIn =
        rawHandIn === 'document' || rawHandIn === 'outcome' || rawHandIn === 'note'
          ? rawHandIn
          : 'note'
      const rawReviewOf = Array.isArray(obj.review_of)
        ? obj.review_of.filter((v): v is string => typeof v === 'string')
        : typeof obj.review_of === 'string'
          ? [obj.review_of]
          : []
      return {
        id,
        name: typeof obj.name === 'string' ? obj.name : id,
        prompt: typeof obj.prompt === 'string' ? obj.prompt : '',
        by: obj.by === 'you' ? 'you' : 'agent',
        handIn,
        youReview: obj.you_review === true,
        hint: typeof obj.hint === 'string' ? obj.hint : '',
        reviewOf: rawReviewOf,
        host: typeof obj.host === 'string' && !isLocalHostAlias(obj.host) ? obj.host : '',
        project: typeof obj.project === 'string' ? obj.project : '',
        backTo,
        backLimit,
      }
    })

    return {
      draft: {
        name: typeof parsed.name === 'string' ? parsed.name : '',
        description: typeof parsed.description === 'string' ? parsed.description : '',
        sendBackLimit,
        steps: steps.length > 0 ? steps : defaultDraft().steps,
      },
      error: null,
    }
  } catch (error) {
    return { draft: null, error: errorMessage(error) }
  }
}

/**
 * Hybrid dual-mode workflow editor (Plan A dual SHEET):
 * - Left SHEET: visual top-down flowchart editor <-> live synced `format: 1` YAML editor,
 *   plus bottom AI rewrite bar and one-click Save & Approve (`workflows.save`).
 * - Right SHEET: structured step property form including Auto model selection `hint` and
 *   Phase 2 cross-host `host`/`project` declarations.
 */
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
  const defaultAgent = useSettingsStore((s) => s.settings.general.defaultAgent)

  const [viewMode, setViewMode] = useState<'visual' | 'yaml'>('visual')
  const [draft, setDraft] = useState<EditorDraft>(() => defaultDraft())
  const [yamlText, setYamlText] = useState<string>(() => serializeDraftToYaml(defaultDraft()))
  const [yamlError, setYamlError] = useState<string | null>(null)
  const [serverProblems, setServerProblems] = useState<WorkflowProblem[]>([])
  const [entry, setEntry] = useState<WireWorkflowEntry | null>(null)
  const [selectedStepId, setSelectedStepId] = useState<string>('plan')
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
          const parsed = parseYamlToDraft(res.text)
          if (parsed.draft) {
            setDraft(parsed.draft)
            setSelectedStepId(parsed.draft.steps[0]?.id ?? '')
          }
          setYamlError(parsed.error)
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
    () => draft.steps.find((s) => s.id === selectedStepId) ?? draft.steps[0] ?? null,
    [draft.steps, selectedStepId],
  )

  const localErrors = useMemo(() => {
    const errs: string[] = []
    if (!draft.name.trim()) errs.push('name required')
    const seen = new Set<string>()
    for (const s of draft.steps) {
      if (!s.id.trim()) errs.push('step id required')
      else if (seen.has(s.id)) errs.push(`duplicate step id: ${s.id}`)
      seen.add(s.id)
      if (!s.name.trim()) errs.push(`step ${s.id} missing name`)
    }
    if (yamlError) errs.push(yamlError)
    return errs
  }, [draft, yamlError])

  const totalErrors = localErrors.length + serverProblems.length
  const isPlugin = entry?.origin?.kind === 'plugin'

  const commitDraft = (updater: (prev: EditorDraft) => EditorDraft) => {
    setDraft((prev) => {
      const next = updater(prev)
      setYamlText(serializeDraftToYaml(next))
      setYamlError(null)
      setServerProblems([])
      setDirty(true)
      return next
    })
  }

  const updateSelectedStep = (patch: Partial<EditorStep>) => {
    if (!selectedStep) return
    const targetId = selectedStep.id
    commitDraft((prev) => ({
      ...prev,
      steps: prev.steps.map((s) => (s.id === targetId ? { ...s, ...patch } : s)),
    }))
    if (patch.id && patch.id !== targetId) setSelectedStepId(patch.id)
  }

  const onYamlEdit = (nextText: string) => {
    setYamlText(nextText)
    setDirty(true)
    setServerProblems([])
    const parsed = parseYamlToDraft(nextText)
    setYamlError(parsed.error)
    if (parsed.draft) {
      setDraft(parsed.draft)
      if (!parsed.draft.steps.some((s) => s.id === selectedStepId)) {
        setSelectedStepId(parsed.draft.steps[0]?.id ?? '')
      }
    }
  }

  const moveStep = (stepId: string, dir: -1 | 1) => {
    commitDraft((prev) => {
      const idx = prev.steps.findIndex((s) => s.id === stepId)
      const nextIdx = idx + dir
      if (idx < 0 || nextIdx < 0 || nextIdx >= prev.steps.length) return prev
      const copy = [...prev.steps]
      const [item] = copy.splice(idx, 1)
      copy.splice(nextIdx, 0, item!)
      return { ...prev, steps: copy }
    })
  }

  const removeStep = (stepId: string) => {
    if (draft.steps.length <= 1) {
      toast(t('editor.minStepsToast'), undefined, { tone: 'warning' })
      return
    }
    commitDraft((prev) => {
      const next = prev.steps.filter((s) => s.id !== stepId)
      if (selectedStepId === stepId) setSelectedStepId(next[0]?.id ?? '')
      return { ...prev, steps: next }
    })
  }

  const addStep = (by: 'agent' | 'you') => {
    const n = draft.steps.length + 1
    const id = `${by === 'you' ? 'decision' : 'step'}-${n}`
    const newStep: EditorStep = {
      id,
      name: by === 'you' ? t('editor.addHuman') : `${t('editor.addStep')} ${n}`,
      prompt:
        by === 'you'
          ? 'Review upstream outputs and decide whether to ship or send back.'
          : 'Complete this stage and report the verified result.',
      by,
      handIn: by === 'you' ? 'outcome' : 'note',
      youReview: false,
      hint: by === 'you' ? '' : t('editor.hintPresetBalanced'),
      reviewOf: [],
      host: '',
      project: '',
      backTo: null,
      backLimit: draft.sendBackLimit,
    }
    commitDraft((prev) => ({ ...prev, steps: [...prev.steps, newStep] }))
    setSelectedStepId(id)
  }

  const saveAndApprove = async (): Promise<WireWorkflowEntry | null> => {
    if (yamlError) {
      toast(yamlError, undefined, { tone: 'warning' })
      return null
    }
    setSaving(true)
    try {
      const targetId = isPlugin ? undefined : (entry?.id ?? workflowId ?? undefined)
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

  const copyYaml = () => {
    void navigator.clipboard.writeText(yamlText).then(() => {
      toast(t('editor.copiedYaml'), undefined, { tone: 'success' })
    })
  }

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
            value={draft.name}
            placeholder={t('editor.namePlaceholder')}
            onChange={(e) => commitDraft((prev) => ({ ...prev, name: e.target.value }))}
            className="h-7 w-56 min-w-32 rounded-md bg-transparent px-1.5 text-label font-medium text-primary outline-none hover:bg-hover focus:bg-surface focus:ring-[1.5px] focus:ring-(--focus)"
          />
          {totalErrors > 0 ? (
            <span className="shrink-0 rounded-full bg-(--danger-tint) px-2 py-0.5 text-small font-medium text-danger">
              {t('editor.errorCount', { count: totalErrors })}
            </span>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-(--success-tint) px-2 py-0.5 text-small font-medium text-success">
              <Glyph icon={Tick02Icon} size={11} />
              {t('editor.valid')}
            </span>
          )}
        </NoDrag>
        <span className="flex-1" />
        <NoDrag className="flex shrink-0 items-center gap-1.5">
          <SegmentedControl<'visual' | 'yaml'>
            aria-label={t('editor.modeVisual')}
            variant="tray"
            size="sm"
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: 'visual', label: t('editor.modeVisual') },
              { value: 'yaml', label: t('editor.modeYaml') },
            ]}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={saving || !!yamlError}
            onClick={() => void saveAndApprove()}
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
          value={draft.description}
          placeholder={t('editor.descPlaceholder')}
          onChange={(e) => commitDraft((prev) => ({ ...prev, description: e.target.value }))}
          className="min-w-44 flex-1 rounded-md bg-transparent px-1.5 py-0.5 text-meta text-secondary outline-none hover:bg-hover focus:bg-surface focus:text-primary"
        />
        {entry?.hash && (
          <span className="shrink-0 font-mono text-[10.5px] text-tertiary">
            sha256:{entry.hash.slice(0, 8)}
          </span>
        )}
        <span className="shrink-0 text-small text-tertiary">{t('editor.globalLimit')}</span>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-subtle px-1 py-0.5">
          <button
            type="button"
            onClick={() =>
              commitDraft((prev) => ({
                ...prev,
                sendBackLimit: Math.max(1, prev.sendBackLimit - 1),
              }))
            }
            className="grid size-5 place-items-center rounded hover:bg-hover"
          >
            <Glyph icon={MinusSignIcon} size={11} />
          </button>
          <span className="px-1 text-small font-medium tabular-nums">{draft.sendBackLimit}</span>
          <button
            type="button"
            onClick={() =>
              commitDraft((prev) => ({
                ...prev,
                sendBackLimit: Math.min(20, prev.sendBackLimit + 1),
              }))
            }
            className="grid size-5 place-items-center rounded hover:bg-hover"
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

      {/* Visual canvas or live YAML source */}
      {loading ? (
        <div className="flex flex-1 items-center justify-center text-meta text-tertiary">
          {t('editor.saving')}
        </div>
      ) : viewMode === 'visual' ? (
        <div className="min-h-0 flex-1 overflow-y-auto bg-(--thread-card) px-6 py-6">
          <div className="mx-auto flex max-w-[460px] flex-col items-center">
            {draft.steps.map((step, index) => {
              const selected = selectedStep?.id === step.id
              const remoteHost = step.host && !isLocalHostAlias(step.host) ? step.host : null
              const handLabel =
                step.handIn === 'document'
                  ? 'document'
                  : step.handIn === 'outcome'
                    ? 'outcome'
                    : 'note'
              return (
                <div key={`${step.id}:${index}`} className="flex w-full flex-col items-center">
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedStepId(step.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setSelectedStepId(step.id)
                      }
                    }}
                    className={cn(
                      'flex w-full cursor-pointer flex-col gap-1.5 rounded-xl bg-surface px-3.5 py-3 text-left shadow-(--thread-card-shadow) transition-shadow hover:shadow-(--thread-float-shadow)',
                      selected &&
                        'ring-[1.5px] ring-(--control-on) shadow-[0_0_0_3.5px_var(--control-on-tint)]',
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-subtle px-1.5 text-[10.5px] font-semibold text-secondary tabular-nums">
                        {index + 1}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-ui font-medium text-primary">
                        {step.name || step.id}
                      </span>
                      {step.youReview && step.by !== 'you' && (
                        <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--attention)_11%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-(--attention)">
                          you_review
                        </span>
                      )}
                      {step.by === 'you' && (
                        <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--attention)_11%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-(--attention)">
                          by: you
                        </span>
                      )}
                      <span className="shrink-0 rounded bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-tertiary">
                        {handLabel}
                      </span>
                      {selected && (
                        <span
                          className="inline-flex shrink-0 items-center gap-0.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            title={t('editor.moveUp')}
                            onClick={() => moveStep(step.id, -1)}
                            className="grid size-5 place-items-center rounded hover:bg-hover"
                          >
                            <Glyph icon={ArrowUp01Icon} size={12} />
                          </button>
                          <button
                            type="button"
                            title={t('editor.moveDown')}
                            onClick={() => moveStep(step.id, 1)}
                            className="grid size-5 place-items-center rounded hover:bg-hover"
                          >
                            <Glyph icon={ArrowDown01Icon} size={12} />
                          </button>
                          <button
                            type="button"
                            title={t('editor.removeStep')}
                            onClick={() => removeStep(step.id)}
                            className="grid size-5 place-items-center rounded text-danger hover:bg-(--danger-tint)"
                          >
                            <Glyph icon={Delete02Icon} size={12} />
                          </button>
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 pl-7 text-small">
                      {step.by === 'you' ? (
                        <span className="inline-flex items-center gap-1 text-(--attention)">
                          <Glyph icon={UserIcon} size={11} />
                          <span>{t('flow.you')}</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-(--agent-violet)">
                          <Glyph icon={SparklesIcon} size={11} />
                          <span>{t('editor.modelAutoPill')}</span>
                        </span>
                      )}
                      {remoteHost ? (
                        <span className="inline-flex items-center gap-1 rounded bg-(--control-on-tint) px-1.5 py-0.5 text-[10.5px] font-medium text-(--control-on)">
                          <Glyph icon={ComputerIcon} size={10} />
                          <span>
                            {remoteHost}
                            {step.project ? ` · ${step.project}` : ''}
                          </span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-0.5 text-[10.5px] text-tertiary">
                          {localHostLabel}
                        </span>
                      )}
                      {step.reviewOf.length > 0 && (
                        <span className="rounded bg-[color-mix(in_srgb,var(--agent-violet)_11%,transparent)] px-1.5 py-0.5 text-[10px] text-(--agent-violet)">
                          review_of: {step.reviewOf.join(', ')}
                        </span>
                      )}
                      {step.backTo && (
                        <span className="inline-flex items-center gap-1 rounded bg-(--warning-tint) px-1.5 py-0.5 text-[10px] text-warning">
                          <Glyph icon={UndoIcon} size={10} />
                          <span>
                            → {step.backTo} (≤{step.backLimit})
                          </span>
                        </span>
                      )}
                    </div>

                    <p className="truncate pl-7 text-small text-tertiary">{step.prompt}</p>
                  </div>

                  {index < draft.steps.length - 1 && (
                    <div className="h-5 w-px bg-(--thread-line-strong)" aria-hidden />
                  )}
                </div>
              )
            })}

            <div className="mt-4 flex items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => addStep('agent')}>
                <Glyph icon={Add01Icon} size={12} />
                <span>{t('editor.addStep')}</span>
              </Button>
              <Button size="sm" variant="outline" onClick={() => addStep('you')}>
                <Glyph icon={UserIcon} size={12} />
                <span>{t('editor.addHuman')}</span>
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col bg-(--bg-code,var(--bg-subtle))">
          <div className="flex items-center justify-between border-b border-(--border-subtle) bg-subtle px-4 py-2 text-small text-secondary">
            <span className="inline-flex items-center gap-1.5">
              <Glyph icon={CodeIcon} size={13} />
              <span>{t('editor.yamlSyncHint')}</span>
            </span>
            <Button size="xs" variant="outline" onClick={copyYaml}>
              <Glyph icon={Copy01Icon} size={12} />
              <span>{t('editor.copyYaml')}</span>
            </Button>
          </div>
          <textarea
            value={yamlText}
            spellCheck={false}
            onChange={(e) => onYamlEdit(e.target.value)}
            className="min-h-0 flex-1 resize-none bg-transparent p-4 font-mono text-code leading-relaxed text-primary outline-none"
          />
          {(yamlError || serverProblems.length > 0) && (
            <div className="border-t border-(--border-subtle) bg-(--danger-tint) px-4 py-2 text-small text-danger">
              {yamlError ?? serverProblems.map((p) => `${p.at} ${p.message}`.trim()).join(' · ')}
            </div>
          )}
        </div>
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

  const otherSteps = selectedStep ? draft.steps.filter((s) => s.id !== selectedStep.id) : []

  const rightSheet = selectedStep ? (
    <aside className={cn(SHEET, 'flex h-full min-h-0 flex-col bg-app')}>
      <header className="kp-head flex h-(--top-bar) shrink-0 items-center justify-between gap-2 border-b border-(--border-subtle) px-3.5 app-region-drag">
        <NoDrag className="min-w-0 truncate text-ui font-semibold text-primary">
          {t('editor.propsTitle', { step: selectedStep.name || selectedStep.id })}
        </NoDrag>
        <span className="shrink-0 rounded-full bg-subtle px-2 py-0.5 text-small text-secondary">
          {selectedStep.by === 'you' ? 'by: you' : 'agent'}
        </span>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3.5 py-3.5">
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-small font-medium text-tertiary">{t('editor.stepName')}</span>
            <input
              type="text"
              value={selectedStep.name}
              onChange={(e) => updateSelectedStep({ name: e.target.value })}
              className="h-8 rounded-lg bg-surface px-2.5 text-meta text-primary shadow-(--thread-card-shadow) outline-none focus:ring-[1.5px] focus:ring-(--focus)"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-small font-medium text-tertiary">{t('editor.stepId')}</span>
            <input
              type="text"
              value={selectedStep.id}
              onChange={(e) => updateSelectedStep({ id: e.target.value })}
              className="h-8 rounded-lg bg-surface px-2.5 font-mono text-small text-primary shadow-(--thread-card-shadow) outline-none focus:ring-[1.5px] focus:ring-(--focus)"
            />
          </label>
        </div>

        <label className="flex flex-col gap-1">
          <span className="text-small font-medium text-tertiary">{t('editor.handIn')}</span>
          <select
            value={selectedStep.handIn}
            onChange={(e) => updateSelectedStep({ handIn: e.target.value as HandIn })}
            className="h-8 rounded-lg bg-surface px-2 text-meta text-primary shadow-(--thread-card-shadow) outline-none focus:ring-[1.5px] focus:ring-(--focus)"
          >
            <option value="document">{t('editor.handInDocument')}</option>
            <option value="note">{t('editor.handInNote')}</option>
            <option value="outcome">{t('editor.handInOutcome')}</option>
          </select>
        </label>

        <div className="flex items-center justify-between gap-2 rounded-lg bg-subtle px-3 py-2">
          <div>
            <div className="text-meta font-medium text-primary">{t('editor.byYouToggle')}</div>
            <div className="text-small text-tertiary">{t('editor.byYouDesc')}</div>
          </div>
          <Switch
            size="sm"
            checked={selectedStep.by === 'you'}
            onCheckedChange={(checked) => updateSelectedStep({ by: checked ? 'you' : 'agent' })}
          />
        </div>

        <label className="flex flex-col gap-1">
          <span className="text-small font-medium text-tertiary">{t('editor.promptLabel')}</span>
          <textarea
            rows={4}
            value={selectedStep.prompt}
            onChange={(e) => updateSelectedStep({ prompt: e.target.value })}
            className="resize-y rounded-lg bg-surface p-2.5 text-meta leading-relaxed text-primary shadow-(--thread-card-shadow) outline-none focus:ring-[1.5px] focus:ring-(--focus)"
          />
        </label>

        {/* Auto model strategy + hint synced to YAML */}
        {selectedStep.by !== 'you' && (
          <div className="flex flex-col gap-2 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
            <div className="flex items-center justify-between gap-2">
              <span className="text-small font-semibold text-primary">
                {t('editor.modelCardTitle')}
              </span>
              <span className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] px-2 py-0.5 text-[10px] font-medium text-(--agent-violet)">
                <Glyph icon={SparklesIcon} size={10} />
                {t('editor.modelAutoPill')}
              </span>
            </div>
            <p className="text-small leading-snug text-secondary">{t('editor.modelCardDesc')}</p>
            <label className="flex flex-col gap-1">
              <span className="flex items-center justify-between text-small font-medium text-tertiary">
                <span>{t('editor.hintLabel')}</span>
                <span className="font-normal">{t('editor.hintSyncTag')}</span>
              </span>
              <input
                type="text"
                value={selectedStep.hint}
                placeholder={t('editor.hintPlaceholder')}
                onChange={(e) => updateSelectedStep({ hint: e.target.value })}
                className="h-8 rounded-lg bg-subtle px-2.5 text-meta text-primary outline-none focus:ring-[1.5px] focus:ring-(--focus)"
              />
            </label>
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
                  onClick={() => updateSelectedStep({ hint: t(presetKey) })}
                  className="rounded-full bg-subtle px-2.5 py-0.5 text-small text-secondary transition-colors hover:bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] hover:text-(--agent-violet)"
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Phase 2 cross-host host/project declarations */}
        {selectedStep.by !== 'you' && (
          <div className="flex flex-col gap-2 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
            <div className="flex items-center justify-between gap-2">
              <span className="text-small font-semibold text-primary">
                {t('editor.crossHostTitle')}
              </span>
              {selectedStep.host && (
                <span className="rounded-full bg-(--control-on-tint) px-2 py-0.5 text-[10px] font-medium text-(--control-on)">
                  {t('editor.remoteTag')}
                </span>
              )}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-small text-tertiary">{t('editor.targetHost')}</span>
                <select
                  value={selectedStep.host}
                  onChange={(e) => updateSelectedStep({ host: e.target.value })}
                  className="h-8 rounded-lg bg-subtle px-2 text-small text-primary outline-none focus:ring-[1.5px] focus:ring-(--focus)"
                >
                  <option value="">{localHostLabel}</option>
                  {otherHosts.map((h) => (
                    <option key={h.id} value={h.name}>
                      {h.name}
                    </option>
                  ))}
                  {selectedStep.host &&
                    !otherHosts.some(
                      (h) => h.name === selectedStep.host || h.id === selectedStep.host,
                    ) && <option value={selectedStep.host}>{selectedStep.host}</option>}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-small text-tertiary">{t('editor.remoteProject')}</span>
                <input
                  type="text"
                  value={selectedStep.project}
                  disabled={!selectedStep.host}
                  placeholder={t('editor.remoteProjectPlaceholder')}
                  onChange={(e) => updateSelectedStep({ project: e.target.value })}
                  className="h-8 rounded-lg bg-subtle px-2 font-mono text-small text-primary outline-none disabled:opacity-50 focus:ring-[1.5px] focus:ring-(--focus)"
                />
              </label>
            </div>
          </div>
        )}

        {selectedStep.by !== 'you' && (
          <>
            <div className="flex items-center justify-between gap-2 rounded-lg bg-subtle px-3 py-2">
              <div>
                <div className="text-meta font-medium text-primary">
                  {t('editor.youReviewToggle')}
                </div>
                <div className="text-small text-tertiary">{t('editor.youReviewDesc')}</div>
              </div>
              <Switch
                size="sm"
                checked={selectedStep.youReview}
                onCheckedChange={(checked) => updateSelectedStep({ youReview: checked })}
              />
            </div>

            {otherSteps.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-small font-medium text-tertiary">
                  {t('editor.reviewOfLabel')}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {otherSteps.map((other) => {
                    const on = selectedStep.reviewOf.includes(other.id)
                    return (
                      <button
                        key={other.id}
                        type="button"
                        onClick={() =>
                          updateSelectedStep({
                            reviewOf: on
                              ? selectedStep.reviewOf.filter((id) => id !== other.id)
                              : [...selectedStep.reviewOf, other.id],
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
                        <span>{other.name}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </>
        )}

        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-small font-medium text-tertiary">{t('editor.backToLabel')}</span>
            <select
              value={selectedStep.backTo ?? ''}
              onChange={(e) => updateSelectedStep({ backTo: e.target.value || null })}
              className="h-8 rounded-lg bg-surface px-2 text-small text-primary shadow-(--thread-card-shadow) outline-none focus:ring-[1.5px] focus:ring-(--focus)"
            >
              <option value="">{t('editor.noBackTarget')}</option>
              {otherSteps.map((other) => (
                <option key={other.id} value={other.id}>
                  → {other.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-small font-medium text-tertiary">
              {t('editor.backLimitLabel')}
            </span>
            <select
              value={selectedStep.backLimit}
              onChange={(e) => updateSelectedStep({ backLimit: Number(e.target.value) })}
              className="h-8 rounded-lg bg-surface px-2 text-small text-primary shadow-(--thread-card-shadow) outline-none focus:ring-[1.5px] focus:ring-(--focus)"
            >
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {t('editor.backLimitTimes', { count: n })}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
    </aside>
  ) : null

  if (narrow || !rightSheet) return leftSheet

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
      <ResizableHandle className="w-2 bg-transparent after:hidden" />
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
