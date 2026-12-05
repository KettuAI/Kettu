import { create } from 'zustand'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import { usableWorkflow, type StepPick, type WireWorkflowEntry } from '@shared/workflow'
import { readJson, writeJson } from '@renderer/lib/storage'

// New session's launch mode (Chat vs Workflow), remembered workflow selection per project,
// model scheduling policy (Auto vs manual first-step agent), AI generation preferences, and
// one-off step overrides for the task currently being composed.

const KEY = 'workflow-choice'
const MODE_KEY = 'workflow-mode'

export type NewSessionMode = 'chat' | 'workflow'

export type WorkflowSelection =
  | { kind: 'library'; workflowId: string }
  | { kind: 'market'; listingId: string; name: string; handle: string; summary: string }
  | { kind: 'ai' }

export type WorkflowModelPolicy = 'auto' | 'manual'

export interface WorkflowAiPrefs {
  preferMarket: boolean
  addReview: boolean
  allowParallel: boolean
}

const DEFAULT_AI_PREFS: WorkflowAiPrefs = {
  preferMarket: true,
  addReview: true,
  allowParallel: true,
}

function loadRecord(storageKey: string): Record<string, string> {
  const parsed = readJson<unknown>(storageKey, {})
  if (typeof parsed !== 'object' || parsed === null) return {}
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

function loadModes(chosen: Record<string, string>): Record<string, NewSessionMode> {
  const saved = loadRecord(MODE_KEY)
  const modes: Record<string, NewSessionMode> = {}
  for (const [projectPath, workflowId] of Object.entries(chosen)) {
    if (workflowId) modes[projectPath] = 'workflow'
  }
  for (const [projectPath, value] of Object.entries(saved)) {
    if (value === 'chat' || value === 'workflow') modes[projectPath] = value
  }
  return modes
}

interface WorkflowChoiceStore {
  /** Legacy per-project library workflow id kept for continuity across upgrades. */
  chosen: Record<string, string>
  /** Whether New session is in Chat or Workflow mode, per project. */
  modes: Record<string, NewSessionMode>
  /** Active workflow target in Workflow mode, per project (library, marketplace, or AI-generated). */
  selections: Record<string, WorkflowSelection>
  /** Model scheduling policy in Workflow mode: Auto lets agents pick models from the prompt. */
  modelPolicy: WorkflowModelPolicy
  /** One-off permission mode override for the task being composed; null uses the default mode. */
  permissionMode: WorkflowPermissionMode | null
  /** One-off step picks set on the New session flowchart before starting a task. */
  stepPins: Record<string, StepPick>
  /** Lightweight preferences when asking an agent to generate a workflow. */
  aiPrefs: WorkflowAiPrefs
}

const initialChosen = loadRecord(KEY)

export const useWorkflowChoice = create<WorkflowChoiceStore>(() => ({
  chosen: initialChosen,
  modes: loadModes(initialChosen),
  selections: Object.fromEntries(
    Object.entries(initialChosen).map(([projectPath, workflowId]) => [
      projectPath,
      { kind: 'library', workflowId } satisfies WorkflowSelection,
    ]),
  ),
  modelPolicy: 'manual',
  permissionMode: null,
  stepPins: {},
  aiPrefs: { ...DEFAULT_AI_PREFS },
}))

/** Switches New session between Chat and Workflow mode for `projectPath`. */
export function chooseNewSessionMode(projectPath: string, mode: NewSessionMode): void {
  useWorkflowChoice.setState((s) => ({
    modes: { ...s.modes, [projectPath]: mode },
  }))
  writeJson(MODE_KEY, useWorkflowChoice.getState().modes)
}

/** Chooses a library workflow for `projectPath`, or returns to Chat with null. */
export function chooseWorkflow(projectPath: string, workflowId: string | null): void {
  useWorkflowChoice.setState((s) => {
    const chosen = { ...s.chosen }
    const selections = { ...s.selections }
    const modes = { ...s.modes }
    if (workflowId === null) {
      delete chosen[projectPath]
      modes[projectPath] = 'chat'
    } else {
      chosen[projectPath] = workflowId
      selections[projectPath] = { kind: 'library', workflowId }
      modes[projectPath] = 'workflow'
    }
    return { chosen, selections, modes, stepPins: {} }
  })
  writeJson(KEY, useWorkflowChoice.getState().chosen)
  writeJson(MODE_KEY, useWorkflowChoice.getState().modes)
}

/** Chooses any workflow target (library, Marketplace template, or AI generation) in Workflow mode. */
export function chooseWorkflowSelection(projectPath: string, selection: WorkflowSelection): void {
  useWorkflowChoice.setState((s) => {
    const chosen = { ...s.chosen }
    if (selection.kind === 'library') chosen[projectPath] = selection.workflowId
    return {
      chosen,
      modes: { ...s.modes, [projectPath]: 'workflow' },
      selections: { ...s.selections, [projectPath]: selection },
      stepPins: {},
    }
  })
  writeJson(KEY, useWorkflowChoice.getState().chosen)
  writeJson(MODE_KEY, useWorkflowChoice.getState().modes)
}

export function chooseWorkflowModelPolicy(modelPolicy: WorkflowModelPolicy): void {
  useWorkflowChoice.setState({ modelPolicy })
}

export function chooseWorkflowPermissionMode(permissionMode: WorkflowPermissionMode | null): void {
  useWorkflowChoice.setState({ permissionMode })
}

/** Sets or clears a one-off step override for the workflow task being composed. */
export function setDraftStepPin(stepId: string, pick: StepPick | null): void {
  useWorkflowChoice.setState((s) => {
    const stepPins = { ...s.stepPins }
    if (pick === null) delete stepPins[stepId]
    else stepPins[stepId] = pick
    return { stepPins }
  })
}

export function toggleWorkflowAiPref(key: keyof WorkflowAiPrefs): void {
  useWorkflowChoice.setState((s) => ({
    aiPrefs: { ...s.aiPrefs, [key]: !s.aiPrefs[key] },
  }))
}

/** Resets one-off overrides after a workflow task starts. */
export function taskStarted(): void {
  useWorkflowChoice.setState({ permissionMode: null, stepPins: {} })
}

/**
 * Resolves the effective workflow selection for New session's Workflow mode.
 * Falls back to the first usable library workflow when none was chosen, or AI generation when the
 * library has no usable workflow yet.
 */
export function resolveWorkflowSelection(
  stored: WorkflowSelection | undefined,
  entries: readonly WireWorkflowEntry[],
): WorkflowSelection {
  if (stored?.kind === 'ai' || stored?.kind === 'market') return stored
  if (stored?.kind === 'library') {
    if (entries.some((e) => e.id === stored.workflowId)) return stored
  }
  const firstUsable = entries.find((e) => usableWorkflow(e)) ?? entries[0]
  if (firstUsable) return { kind: 'library', workflowId: firstUsable.id }
  return { kind: 'ai' }
}
