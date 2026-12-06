// Right-hand property inspector for WorkflowEditorPage.
// Edits step fields, multi-outcome DAG branches (including parallel `to: [a, b]`),
// send-back limits, tools (MCP/Skills), role, cross-host declarations, and review gates losslessly.

import { useState } from 'react'
import {
  Add01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  GitForkIcon,
  PlugSocketIcon,
  SparklesIcon,
  UndoIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { HandIn, TaskEnd, Workflow } from '@shared/workflow'
import {
  isDraftBackOutcome,
  type WorkflowAstOutcome,
  type WorkflowAstStep,
} from '@shared/workflow-ast'
import { Button } from '@renderer/components/ui/button'
import { Switch } from '@renderer/components/ui/switch'
import { Glyph } from '@renderer/features/shell/glyph'
import { SHEET } from '@renderer/features/shell/sheet'
import { NoDrag } from '@renderer/features/shell/top-bar'
import { cn } from '@renderer/lib/utils'

interface HostChoice {
  id: string
  name: string
}

export interface StepInspectorProps {
  step: WorkflowAstStep
  allSteps: WorkflowAstStep[]
  workflow: Workflow | null
  globalSendBackLimit: number
  otherHosts: readonly HostChoice[]
  localHostLabel: string
  disabled?: boolean
  onPatchStep: (patch: Partial<WorkflowAstStep>) => void
  /** 窄屏覆盖层模式下的关闭回调，存在时在右上角显示返回/关闭按钮。 */
  onClose?: () => void
}

export function StepInspector({
  step,
  allSteps,
  workflow,
  globalSendBackLimit,
  otherHosts,
  localHostLabel,
  disabled = false,
  onPatchStep,
  onClose,
}: StepInspectorProps) {
  const { t } = useTranslation('tasks')
  const [mcpInput, setMcpInput] = useState('')
  const [skillInput, setSkillInput] = useState('')

  const otherSteps = allSteps.filter((s) => s.id !== step.id)
  const stepIndex = allSteps.findIndex((s) => s.id === step.id)

  const updateOutcome = (index: number, patch: Partial<WorkflowAstOutcome>) => {
    const next = step.outcomes.map((o, i) => (i === index ? { ...o, ...patch } : o))
    onPatchStep({ outcomes: next })
  }

  const removeOutcome = (index: number) => {
    if (step.outcomes.length <= 1) return
    onPatchStep({ outcomes: step.outcomes.filter((_, i) => i !== index) })
  }

  const addOutcome = () => {
    const nextTarget = allSteps[stepIndex + 1]?.id ?? allSteps[0]?.id
    const name = `Branch ${step.outcomes.length + 1}`
    const outcome: WorkflowAstOutcome = nextTarget
      ? { name, to: [nextTarget], end: null, limit: null }
      : { name, to: [], end: 'done', limit: null }
    onPatchStep({ outcomes: [...step.outcomes, outcome] })
  }

  const toggleOutcomeTarget = (index: number, targetId: string) => {
    const current = step.outcomes[index]
    if (!current) return
    const targetIdx = allSteps.findIndex((s) => s.id === targetId)
    const isTargetBack = targetIdx !== -1 && targetIdx <= stepIndex
    const has = current.to.includes(targetId)
    let nextTo: string[]
    if (has) {
      nextTo = current.to.filter((id) => id !== targetId)
    } else if (isTargetBack) {
      // Back arrows can only target a single step.
      nextTo = [targetId]
    } else {
      // Forward edges support multi-target parallel fan-out; drop any previous back target.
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
    onPatchStep({
      tools: {
        ...step.tools,
        [kind]: step.tools[kind].filter((x) => x !== val),
      },
    })
  }

  return (
    <aside className={cn(SHEET, 'flex h-full min-h-0 flex-col bg-app')}>
      <header className="kp-head flex h-(--top-bar) shrink-0 items-center justify-between gap-2 border-b border-(--border-subtle) px-3.5 app-region-drag">
        <NoDrag className="min-w-0 truncate text-ui font-semibold text-primary">
          {t('editor.propsTitle', { step: step.name || step.id })}
        </NoDrag>
        <NoDrag className="flex shrink-0 items-center gap-1.5">
          <span className="rounded-full bg-subtle px-2 py-0.5 text-small text-secondary">
            {step.by === 'you' ? 'by: you' : 'agent'}
          </span>
          {onClose && (
            <Button
              size="icon-xs"
              variant="quiet"
              aria-label={t('editor.closeInspector')}
              title={t('editor.closeInspector')}
              onClick={onClose}
            >
              <Glyph icon={Cancel01Icon} size={14} />
            </Button>
          )}
        </NoDrag>
      </header>

      <fieldset
        disabled={disabled}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3.5 py-3.5 disabled:opacity-60"
      >
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-small font-medium text-tertiary">{t('editor.stepName')}</span>
            <input
              type="text"
              value={step.name}
              onChange={(e) => onPatchStep({ name: e.target.value })}
              className="h-8 rounded-lg bg-surface px-2.5 text-meta text-primary shadow-(--thread-card-shadow) outline-none focus:ring-[1.5px] focus:ring-(--focus)"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-small font-medium text-tertiary">{t('editor.stepId')}</span>
            <input
              type="text"
              value={step.id}
              onChange={(e) => onPatchStep({ id: e.target.value })}
              className="h-8 rounded-lg bg-surface px-2.5 font-mono text-small text-primary shadow-(--thread-card-shadow) outline-none focus:ring-[1.5px] focus:ring-(--focus)"
            />
          </label>
        </div>

        <label className="flex flex-col gap-1">
          <span className="text-small font-medium text-tertiary">{t('editor.handIn')}</span>
          <select
            value={step.handIn}
            disabled={step.by === 'you'}
            onChange={(e) => onPatchStep({ handIn: e.target.value as HandIn })}
            className="h-8 rounded-lg bg-surface px-2 text-meta text-primary shadow-(--thread-card-shadow) outline-none disabled:opacity-60 focus:ring-[1.5px] focus:ring-(--focus)"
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
            checked={step.by === 'you'}
            onCheckedChange={(checked) => onPatchStep({ by: checked ? 'you' : 'agent' })}
          />
        </div>

        <label className="flex flex-col gap-1">
          <span className="text-small font-medium text-tertiary">{t('editor.promptLabel')}</span>
          <textarea
            rows={4}
            value={step.prompt}
            onChange={(e) => onPatchStep({ prompt: e.target.value })}
            className="resize-y rounded-lg bg-surface p-2.5 text-meta leading-relaxed text-primary shadow-(--thread-card-shadow) outline-none focus:ring-[1.5px] focus:ring-(--focus)"
          />
        </label>

        {/* Multi-outcome DAG routing (supports parallel `to: [a, b]`, conditional branches, and send-back limits) */}
        <div className="flex flex-col gap-2 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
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
                  className="flex flex-col gap-2 rounded-lg border border-(--border-subtle) bg-app p-2.5"
                >
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={outcome.name}
                      placeholder={t('editor.outcomeNamePlaceholder')}
                      onChange={(e) => updateOutcome(oi, { name: e.target.value })}
                      className="h-7 min-w-0 flex-1 rounded-md bg-surface px-2 text-small font-medium text-primary shadow-(--thread-card-shadow) outline-none focus:ring-[1.5px] focus:ring-(--focus)"
                    />
                    <select
                      value={mode}
                      onChange={(e) => {
                        const val = e.target.value
                        if (val === 'done' || val === 'dropped') {
                          updateOutcome(oi, { end: val, to: [], limit: null })
                        } else {
                          const fallback = allSteps[stepIndex + 1]?.id ?? allSteps[0]?.id
                          updateOutcome(oi, {
                            end: null,
                            to: fallback ? [fallback] : [],
                            limit: null,
                          })
                        }
                      }}
                      className="h-7 rounded-md bg-surface px-1.5 text-small text-secondary shadow-(--thread-card-shadow) outline-none focus:ring-[1.5px] focus:ring-(--focus)"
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
                    <div className="flex flex-col gap-1.5">
                      <div className="flex flex-wrap gap-1">
                        {allSteps.map((candidate, ci) => {
                          const active = outcome.to.includes(candidate.id)
                          const backCandidate = ci <= stepIndex
                          return (
                            <button
                              key={candidate.id}
                              type="button"
                              onClick={() => toggleOutcomeTarget(oi, candidate.id)}
                              className={cn(
                                'inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] transition-colors',
                                active
                                  ? backCandidate
                                    ? 'bg-(--warning-tint) font-medium text-warning'
                                    : 'bg-(--control-on-tint) font-medium text-(--control-on)'
                                  : 'bg-subtle text-secondary hover:text-primary',
                              )}
                            >
                              {backCandidate && <Glyph icon={UndoIcon} size={10} />}
                              <span>{candidate.name || candidate.id}</span>
                            </button>
                          )
                        })}
                      </div>

                      {outcome.to.length > 1 && (
                        <span className="inline-flex items-center gap-1 text-[11px] text-(--control-on)">
                          <Glyph icon={GitForkIcon} size={11} />
                          <span>
                            {t('editor.parallelTargetHint', { count: outcome.to.length })}
                          </span>
                        </span>
                      )}

                      {isBack && (
                        <div className="flex items-center justify-between gap-2 pt-0.5">
                          <span className="inline-flex items-center gap-1 text-[11px] text-warning">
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
                            className="h-6.5 rounded-md bg-surface px-1.5 text-[11px] text-primary shadow-(--thread-card-shadow) outline-none"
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

        {/* Model hint card (portable: never hard-codes personal models into YAML) */}
        {step.by !== 'you' && (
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
                value={step.hint}
                placeholder={t('editor.hintPlaceholder')}
                onChange={(e) => onPatchStep({ hint: e.target.value })}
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
                  onClick={() => onPatchStep({ hint: t(presetKey) })}
                  className="rounded-full bg-subtle px-2.5 py-0.5 text-small text-secondary transition-colors hover:bg-[color-mix(in_srgb,var(--agent-violet)_12%,transparent)] hover:text-(--agent-violet)"
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Tools (MCP & Skills) & Role */}
        {step.by !== 'you' && (
          <div className="flex flex-col gap-2.5 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
            <div className="flex items-center gap-1.5 text-small font-semibold text-primary">
              <Glyph icon={PlugSocketIcon} size={13} className="text-secondary" />
              <span>{t('editor.toolsRoleTitle')}</span>
            </div>

            <label className="flex flex-col gap-1">
              <span className="text-small text-tertiary">{t('editor.roleLabel')}</span>
              <input
                type="text"
                value={step.role}
                placeholder={t('editor.rolePlaceholder')}
                onChange={(e) => onPatchStep({ role: e.target.value })}
                className="h-8 rounded-lg bg-subtle px-2.5 font-mono text-small text-primary outline-none focus:ring-[1.5px] focus:ring-(--focus)"
              />
            </label>

            <div className="flex flex-col gap-1.5">
              <span className="text-small text-tertiary">{t('editor.mcpToolsLabel')}</span>
              {step.tools.mcp.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {step.tools.mcp.map((name) => (
                    <span
                      key={name}
                      className="inline-flex items-center gap-1 rounded-md bg-subtle px-2 py-0.5 font-mono text-[11px] text-primary"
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
              <span className="text-small text-tertiary">{t('editor.skillsToolsLabel')}</span>
              {step.tools.skills.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {step.tools.skills.map((name) => (
                    <span
                      key={name}
                      className="inline-flex items-center gap-1 rounded-md bg-subtle px-2 py-0.5 font-mono text-[11px] text-primary"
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
        )}

        {/* Cross-host declarations */}
        {step.by !== 'you' && (
          <div className="flex flex-col gap-2 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
            <div className="flex items-center justify-between gap-2">
              <span className="text-small font-semibold text-primary">
                {t('editor.crossHostTitle')}
              </span>
              {step.host && (
                <span className="rounded-full bg-(--control-on-tint) px-2 py-0.5 text-[10px] font-medium text-(--control-on)">
                  {t('editor.remoteTag')}
                </span>
              )}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-small text-tertiary">{t('editor.targetHost')}</span>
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
                    !otherHosts.some((h) => h.name === step.host || h.id === step.host) && (
                      <option value={step.host}>{step.host}</option>
                    )}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-small text-tertiary">{t('editor.remoteProject')}</span>
                <input
                  type="text"
                  value={step.project}
                  disabled={!step.host}
                  placeholder={t('editor.remoteProjectPlaceholder')}
                  onChange={(e) => onPatchStep({ project: e.target.value })}
                  className="h-8 rounded-lg bg-subtle px-2 font-mono text-small text-primary outline-none disabled:opacity-50 focus:ring-[1.5px] focus:ring-(--focus)"
                />
              </label>
            </div>
          </div>
        )}

        {/* Review gate & cross-review */}
        {step.by !== 'you' && (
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
                checked={step.youReview}
                onCheckedChange={(checked) => onPatchStep({ youReview: checked })}
              />
            </div>

            {otherSteps.filter((s) => s.by !== 'you').length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-small font-medium text-tertiary">
                  {t('editor.reviewOfLabel')}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {otherSteps
                    .filter((s) => s.by !== 'you')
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
          </>
        )}
      </fieldset>
    </aside>
  )
}
