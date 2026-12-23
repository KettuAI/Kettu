// Integration with the `pi-subagents` extension's public RPC contract (`PI_SUBAGENT_ASYNC_JSON`
// v1, `/subagents-inspect-rpc` v1, and `subagent-notify`) plus local standard Pi `.jsonl` session
// files for rich native rendering, fork prefix deduplication, and offline lazy loading.

import { readdir } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { cutToolOutput, type SessionUsage, type ThreadEntry, type ToolEntry } from '@shared/thread'
import {
  addEntry,
  toLf,
  type MapperContext,
  type MapperEffect,
  type MapperOutput,
  type SubagentState,
} from '../session-updates'
import { readPiSessionEntries } from './branches'
import { activeBranch, blockText, isMachineSubagentTitle, PiStoredUsageAccumulator } from './mapper'
import {
  SUBAGENT_NOTIFY_CUSTOM_TYPE,
  type PiEntry,
  type PiMessage,
  type PiUiRequest,
} from './protocol'
import { validateSubagentSessionFile } from './session-files'

export { isMachineSubagentTitle, SUBAGENT_NOTIFY_CUSTOM_TYPE }
export const SUBAGENT_ASYNC_WIDGET_KEY = 'subagent-async'
export const SUBAGENT_INSPECT_WIDGET_KEY = 'subagent-inspect'
export const SUBAGENT_ASYNC_PREFIX = 'PI_SUBAGENT_ASYNC_JSON:'
export const SUBAGENT_INSPECT_PREFIX = 'PI_SUBAGENT_INSPECT_JSON:'
export const SUBAGENT_INSPECT_COMMAND = '/subagents-inspect-rpc'
export const PI_SUBAGENT_ID_PREFIX = 'pi-subagent:'

const MAX_ASYNC_PAYLOAD_BYTES = 64 * 1024
const MAX_INSPECT_PAYLOAD_BYTES = 128 * 1024
const MAX_SNAPSHOT_DEPTH = 4
const MAX_SNAPSHOT_NODES = 200
const MAX_INSPECT_MESSAGES = 250
const MAX_DESCRIPTION_CHARS = 200
const MAX_TITLE_CHARS = 120
const SAFE_RPC_TOKEN = /^[A-Za-z0-9._:@/-]{1,160}$/

const GENERIC_LABELS: ReadonlySet<string> = new Set([
  'subagent',
  'subagents',
  'workflow',
  'step',
  'agent',
  'task',
  'run',
  'worker',
])

const ACTIVE_STATES: ReadonlySet<string> = new Set(['queued', 'running', 'in_progress', 'started'])
const COMPLETE_STATES: ReadonlySet<string> = new Set(['complete', 'completed', 'ok', 'done'])
const CANCELLED_STATES: ReadonlySet<string> = new Set([
  'stopped',
  'cancelled',
  'canceled',
  'aborted',
])
const ERROR_STATES: ReadonlySet<string> = new Set(['failed', 'error', 'rejected', 'partial'])
// Only `args.action` values that start or resume an actual subagent run are tracked; all other
// management/query/control actions (status, list, doctor, guide, models, validate, stop, steer,
// interrupt, append, dismiss, debug.run, etc.) must not create or mutate subagent nodes.
const LAUNCH_SUBAGENT_ACTIONS: ReadonlySet<string> = new Set(['resume'])
const REDACTED_TASK_PLACEHOLDERS: ReadonlySet<string> = new Set(['[prompt redacted]', '[redacted]'])

export type AsyncStatusSnapshotNodeKind = 'subagent' | 'workflow' | 'step' | 'host-step'
export type AsyncStatusSnapshotState =
  'queued' | 'running' | 'complete' | 'failed' | 'partial' | 'paused' | 'stopped' | 'rejected'

export interface AsyncStatusActivity {
  state?: string
  currentTool?: string
  turnCount?: number
  toolCount?: number
  lastActivityAt?: number
  currentToolStartedAt?: number
}

export interface AsyncStatusSnapshotNode {
  id: string
  kind: AsyncStatusSnapshotNodeKind
  label?: string
  state: AsyncStatusSnapshotState
  startedAt?: number
  updatedAt?: number
  endedAt?: number
  agent?: string
  model?: string
  thinking?: string
  progressText?: string
  activity?: AsyncStatusActivity
  hostStep?: { kind?: string; state?: string }
  children: AsyncStatusSnapshotNode[]
}

export interface AsyncStatusSnapshotOmitted {
  runs: number
  children: number
  byteLimitExceeded: boolean
}

export interface AsyncStatusSnapshot {
  kind: 'pi-subagents.async-status-snapshot'
  version: 1
  generatedAt?: number
  omitted?: AsyncStatusSnapshotOmitted
  /** True when the local node/depth parser budget dropped entries from this snapshot. */
  parserTruncated?: boolean
  runs: AsyncStatusSnapshotNode[]
}

export interface InspectMessage {
  role: string
  kind: 'text' | 'toolCall' | 'toolResult' | string
  text: string
  name?: string
  isError?: boolean
}

export interface InspectTruncatedDetails {
  task?: boolean
  messages?: number
  finalOutput?: boolean
}

export interface InspectReply {
  kind: 'pi-subagents.inspect-reply'
  version: 1
  requestId: string
  asyncId: string
  childId?: string
  status?: string
  label?: string
  task?: string
  messages: InspectMessage[]
  finalOutput?: string
  resolvedModel?: { provider?: string; model?: string }
  truncated?: boolean
  truncatedDetails?: InspectTruncatedDetails
  error?: { code: string; message: string }
}

export interface ParsedPiSubagentId {
  parentSessionId: string
  asyncId: string
  childId?: string
  segments: string[]
}

export interface ParsedNotifyChildRun {
  runId: string
  workflowKey?: string
  agent?: string
  status?: string
  sessionValue?: string
  error?: string
}

export interface ParsedNotifyRun {
  runId: string
  workflowRunId?: string
  agent?: string
  label?: string
  status?: string
  source?: string
  taskInfo?: string
  durationMs?: number
  sessionLabel?: string
  sessionValue?: string
  error?: string
  childRuns: ParsedNotifyChildRun[]
}

export interface ParsedToolSubagentRun {
  runId: string
  workflowKey?: string
  agent?: string
  label?: string
  task?: string
  status?: string
  model?: string
  thinking?: string
  progressText?: string
  sessionValue?: string
  error?: string
  async?: boolean
  childRuns: ParsedNotifyChildRun[]
}

export interface ProjectedSubagentNode {
  sessionId: string
  parentSessionId: string
  asyncId: string
  childId?: string
  title: string
  description: string | null
  model: string | null
  state: SubagentState
  isRunning: boolean
  agent?: string
  label?: string
  sessionFile?: string
  childRunId?: string
}

export interface SubagentRecord {
  sessionId: string
  parentSessionId: string
  asyncId: string
  childId?: string
  childRunId?: string
  title: string | null
  description: string | null
  model: string | null
  stateKey: string
  isRunning: boolean
  isAsync: boolean
  seenInSnapshot: boolean
  /** Pi's last full snapshot, taken since the run started, does not have it. */
  missing?: boolean
  agent?: string
  label?: string
  task?: string
  sessionFile?: string
}

export interface SubagentDiffItem {
  parentSessionId: string
  sessionId: string
  effect?: Extract<MapperEffect, { kind: 'subagent' }>
  modelChanged?: string
  transitionedToTerminal: boolean
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function oneLine(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed === '') return ''
  const chars = [...collapsed]
  return chars.length > limit
    ? `${chars
        .slice(0, Math.max(0, limit - 1))
        .join('')
        .trimEnd()}…`
    : collapsed
}

function isGenericLabel(label: string | undefined): boolean {
  if (!label) return true
  return GENERIC_LABELS.has(label.trim().toLowerCase())
}

/** Encodes a stable, self-describing Kettu session ID for a Pi subagent node. */
export function piSubagentSessionId(parentSessionId: string, segments: readonly string[]): string {
  const parts = [parentSessionId, ...segments].map((part) => encodeURIComponent(part))
  return `${PI_SUBAGENT_ID_PREFIX}${parts.join(':')}`
}

/** Decodes a Pi subagent session ID back into its parent session and run/child path. */
export function parsePiSubagentSessionId(sessionId: string): ParsedPiSubagentId | null {
  if (!sessionId.startsWith(PI_SUBAGENT_ID_PREFIX)) return null
  const rawParts = sessionId.slice(PI_SUBAGENT_ID_PREFIX.length).split(':')
  if (rawParts.length < 2) return null
  const decoded: string[] = []
  for (const part of rawParts) {
    if (part === '') return null
    try {
      const value = decodeURIComponent(part)
      if (value === '') return null
      decoded.push(value)
    } catch {
      return null
    }
  }
  const [parentSessionId, ...segments] = decoded
  if (!parentSessionId || segments.length === 0) return null
  return {
    parentSessionId,
    asyncId: segments[0]!,
    ...(segments.length > 1 ? { childId: segments[segments.length - 1]! } : {}),
    segments,
  }
}

function hasPrefixedLine(widgetLines: unknown, prefix: string): boolean {
  if (!Array.isArray(widgetLines)) return false
  return widgetLines.some((line) => typeof line === 'string' && line.startsWith(prefix))
}

function isEmptyWidgetLines(widgetLines: unknown): boolean {
  return (
    widgetLines === undefined ||
    widgetLines === null ||
    (Array.isArray(widgetLines) && widgetLines.length === 0)
  )
}

/**
 * Classifies a Pi `setWidget` UI request as one of `pi-subagents`'s machine-protocol channels so
 * it can be consumed before reaching `PiExtensionUi`'s plain-text 400-char truncation path.
 */
export function classifySubagentWidget(request: PiUiRequest): 'async' | 'inspect' | null {
  if (request.method !== 'setWidget') return null
  if (request.widgetKey === SUBAGENT_ASYNC_WIDGET_KEY) {
    if (
      isEmptyWidgetLines(request.widgetLines) ||
      hasPrefixedLine(request.widgetLines, SUBAGENT_ASYNC_PREFIX)
    ) {
      return 'async'
    }
  }
  if (request.widgetKey === SUBAGENT_INSPECT_WIDGET_KEY) {
    if (
      isEmptyWidgetLines(request.widgetLines) ||
      hasPrefixedLine(request.widgetLines, SUBAGENT_INSPECT_PREFIX)
    ) {
      return 'inspect'
    }
  }
  return null
}

function extractPrefixedJson(
  widgetLines: unknown,
  prefix: string,
  maxBytes: number,
): unknown | null {
  if (!Array.isArray(widgetLines)) return null
  const line = widgetLines.find(
    (item): item is string => typeof item === 'string' && item.startsWith(prefix),
  )
  if (!line) return null
  const body = line.slice(prefix.length)
  if (body === '' || Buffer.byteLength(body, 'utf8') > maxBytes) return null
  try {
    return JSON.parse(body)
  } catch {
    return null
  }
}

function normalizeSnapshotKind(value: unknown): AsyncStatusSnapshotNodeKind {
  if (value === 'workflow' || value === 'step' || value === 'host-step' || value === 'subagent') {
    return value
  }
  return 'subagent'
}

function normalizeSnapshotState(value: unknown): AsyncStatusSnapshotState {
  if (
    value === 'queued' ||
    value === 'running' ||
    value === 'complete' ||
    value === 'failed' ||
    value === 'partial' ||
    value === 'paused' ||
    value === 'stopped' ||
    value === 'rejected'
  ) {
    return value
  }
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if (ACTIVE_STATES.has(lower)) return 'running'
    if (COMPLETE_STATES.has(lower)) return 'complete'
    if (CANCELLED_STATES.has(lower)) return 'stopped'
    if (lower === 'paused') return 'paused'
    if (ERROR_STATES.has(lower)) return 'failed'
  }
  return 'running'
}

function parseActivity(raw: unknown): AsyncStatusActivity | undefined {
  const obj = asRecord(raw)
  if (!obj) return undefined
  const activity: AsyncStatusActivity = {}
  const state = asNonEmptyString(obj.state)
  const currentTool = asNonEmptyString(obj.currentTool)
  const turnCount = asFiniteNumber(obj.turnCount)
  const toolCount = asFiniteNumber(obj.toolCount)
  const lastActivityAt = asFiniteNumber(obj.lastActivityAt)
  const currentToolStartedAt = asFiniteNumber(obj.currentToolStartedAt)
  if (state !== undefined) activity.state = state
  if (currentTool !== undefined) activity.currentTool = currentTool
  if (turnCount !== undefined) activity.turnCount = turnCount
  if (toolCount !== undefined) activity.toolCount = toolCount
  if (lastActivityAt !== undefined) activity.lastActivityAt = lastActivityAt
  if (currentToolStartedAt !== undefined) activity.currentToolStartedAt = currentToolStartedAt
  return Object.keys(activity).length > 0 ? activity : undefined
}

function parseSnapshotNode(
  raw: unknown,
  depth: number,
  budget: { remaining: number; dropped: boolean },
): AsyncStatusSnapshotNode | null {
  if (depth > MAX_SNAPSHOT_DEPTH || budget.remaining <= 0) {
    budget.dropped = true
    return null
  }
  const obj = asRecord(raw)
  if (!obj) return null
  const id = asNonEmptyString(obj.id)
  if (!id) return null
  budget.remaining--

  const children: AsyncStatusSnapshotNode[] = []
  if (Array.isArray(obj.children)) {
    if (depth >= MAX_SNAPSHOT_DEPTH) {
      if (obj.children.length > 0) budget.dropped = true
    } else {
      for (const childRaw of obj.children) {
        if (budget.remaining <= 0) {
          budget.dropped = true
          break
        }
        const child = parseSnapshotNode(childRaw, depth + 1, budget)
        if (child) children.push(child)
      }
    }
  }

  const hostStepObj = asRecord(obj.hostStep)
  const hostStep = hostStepObj
    ? {
        ...(asNonEmptyString(hostStepObj.kind) ? { kind: asNonEmptyString(hostStepObj.kind) } : {}),
        ...(asNonEmptyString(hostStepObj.state)
          ? { state: asNonEmptyString(hostStepObj.state) }
          : {}),
      }
    : undefined

  return {
    id,
    kind: normalizeSnapshotKind(obj.kind),
    ...(asNonEmptyString(obj.label) ? { label: asNonEmptyString(obj.label) } : {}),
    state: normalizeSnapshotState(obj.state),
    ...(asFiniteNumber(obj.startedAt) !== undefined
      ? { startedAt: asFiniteNumber(obj.startedAt) }
      : {}),
    ...(asFiniteNumber(obj.updatedAt) !== undefined
      ? { updatedAt: asFiniteNumber(obj.updatedAt) }
      : {}),
    ...(asFiniteNumber(obj.endedAt) !== undefined ? { endedAt: asFiniteNumber(obj.endedAt) } : {}),
    ...(asNonEmptyString(obj.agent) ? { agent: asNonEmptyString(obj.agent) } : {}),
    ...(asNonEmptyString(obj.model) ? { model: asNonEmptyString(obj.model) } : {}),
    ...(asNonEmptyString(obj.thinking) ? { thinking: asNonEmptyString(obj.thinking) } : {}),
    ...(asNonEmptyString(obj.progressText)
      ? { progressText: asNonEmptyString(obj.progressText) }
      : {}),
    ...(parseActivity(obj.activity) ? { activity: parseActivity(obj.activity) } : {}),
    ...(hostStep ? { hostStep } : {}),
    children,
  }
}

/** Parses a `PI_SUBAGENT_ASYNC_JSON` v1 widget payload fail-safely. */
export function parseAsyncStatusSnapshot(widgetLines: unknown): AsyncStatusSnapshot | null {
  const parsed = extractPrefixedJson(widgetLines, SUBAGENT_ASYNC_PREFIX, MAX_ASYNC_PAYLOAD_BYTES)
  const obj = asRecord(parsed)
  if (
    !obj ||
    obj.kind !== 'pi-subagents.async-status-snapshot' ||
    obj.version !== 1 ||
    !Array.isArray(obj.runs)
  ) {
    return null
  }
  const budget = { remaining: MAX_SNAPSHOT_NODES, dropped: false }
  const runs: AsyncStatusSnapshotNode[] = []
  for (const raw of obj.runs) {
    const node = parseSnapshotNode(raw, 0, budget)
    if (node) runs.push(node)
  }
  const omittedObj = asRecord(obj.omitted)
  const omitted: AsyncStatusSnapshotOmitted | undefined = omittedObj
    ? {
        runs: Math.max(0, Math.floor(asFiniteNumber(omittedObj.runs) ?? 0)),
        children: Math.max(0, Math.floor(asFiniteNumber(omittedObj.children) ?? 0)),
        byteLimitExceeded: omittedObj.byteLimitExceeded === true,
      }
    : undefined
  return {
    kind: 'pi-subagents.async-status-snapshot',
    version: 1,
    ...(asFiniteNumber(obj.generatedAt) !== undefined
      ? { generatedAt: asFiniteNumber(obj.generatedAt) }
      : {}),
    ...(omitted ? { omitted } : {}),
    ...(budget.dropped ? { parserTruncated: true } : {}),
    runs,
  }
}

/** Parses a `PI_SUBAGENT_INSPECT_JSON` v1 widget payload fail-safely. */
export function parseInspectReply(widgetLines: unknown): InspectReply | null {
  const parsed = extractPrefixedJson(
    widgetLines,
    SUBAGENT_INSPECT_PREFIX,
    MAX_INSPECT_PAYLOAD_BYTES,
  )
  const obj = asRecord(parsed)
  if (!obj || obj.kind !== 'pi-subagents.inspect-reply' || obj.version !== 1) return null
  const requestId = asNonEmptyString(obj.requestId)
  const asyncId = asNonEmptyString(obj.asyncId)
  if (!requestId || !asyncId) return null

  const messages: InspectMessage[] = []
  if (Array.isArray(obj.messages)) {
    for (const raw of obj.messages.slice(0, MAX_INSPECT_MESSAGES)) {
      const m = asRecord(raw)
      if (!m) continue
      const role = asNonEmptyString(m.role) ?? 'assistant'
      const kind = asNonEmptyString(m.kind) ?? 'text'
      const text = typeof m.text === 'string' ? m.text : ''
      const name = asNonEmptyString(m.name)
      messages.push({
        role,
        kind,
        text,
        ...(name ? { name } : {}),
        ...(m.isError === true ? { isError: true } : {}),
      })
    }
  }

  const resolvedObj = asRecord(obj.resolvedModel)
  const resolvedModel = resolvedObj
    ? {
        ...(asNonEmptyString(resolvedObj.provider)
          ? { provider: asNonEmptyString(resolvedObj.provider) }
          : {}),
        ...(asNonEmptyString(resolvedObj.model)
          ? { model: asNonEmptyString(resolvedObj.model) }
          : {}),
      }
    : undefined

  const errObj = asRecord(obj.error)
  const error =
    errObj && asNonEmptyString(errObj.code)
      ? {
          code: asNonEmptyString(errObj.code)!,
          message:
            asNonEmptyString(errObj.message) ??
            `Subagent inspect failed (${asNonEmptyString(errObj.code)!})`,
        }
      : undefined

  const truncObj = asRecord(obj.truncated)
  const truncTask = truncObj?.task === true
  const truncFinalOutput = truncObj?.finalOutput === true
  const truncMessagesRaw = asFiniteNumber(truncObj?.messages)
  const truncMessages =
    truncMessagesRaw !== undefined && truncMessagesRaw > 0 ? Math.floor(truncMessagesRaw) : 0
  const truncated = obj.truncated === true || truncTask || truncFinalOutput || truncMessages > 0
  const truncatedDetails: InspectTruncatedDetails | undefined =
    truncTask || truncFinalOutput || truncMessages > 0
      ? {
          ...(truncTask ? { task: true } : {}),
          ...(truncMessages > 0 ? { messages: truncMessages } : {}),
          ...(truncFinalOutput ? { finalOutput: true } : {}),
        }
      : undefined

  return {
    kind: 'pi-subagents.inspect-reply',
    version: 1,
    requestId,
    asyncId,
    ...(asNonEmptyString(obj.childId) ? { childId: asNonEmptyString(obj.childId) } : {}),
    ...(asNonEmptyString(obj.status) ? { status: asNonEmptyString(obj.status) } : {}),
    ...(asNonEmptyString(obj.label) ? { label: asNonEmptyString(obj.label) } : {}),
    ...(asNonEmptyString(obj.task) ? { task: asNonEmptyString(obj.task) } : {}),
    messages,
    ...(typeof obj.finalOutput === 'string' && obj.finalOutput.trim() !== ''
      ? { finalOutput: obj.finalOutput }
      : {}),
    ...(resolvedModel && (resolvedModel.provider || resolvedModel.model) ? { resolvedModel } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(truncatedDetails ? { truncatedDetails } : {}),
    ...(error ? { error } : {}),
  }
}

/** Returns true if any node at any depth in the snapshot is still `queued` or `running`. */
export function snapshotHasActiveNodes(snapshot: AsyncStatusSnapshot | null): boolean {
  if (!snapshot) return false
  const stack = [...snapshot.runs]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.state === 'queued' || node.state === 'running') return true
    for (const child of node.children) stack.push(child)
  }
  return false
}

/** Maps a `pi-subagents` status string into Kettu's `SubagentState`. */
export function mapSubagentState(
  rawState: string | undefined,
  errorMessage?: string,
): SubagentState {
  const state = (rawState ?? 'complete').trim().toLowerCase()
  if (ACTIVE_STATES.has(state)) return { kind: 'running' }
  if (COMPLETE_STATES.has(state)) {
    return { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null }
  }
  if (CANCELLED_STATES.has(state)) {
    return { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null }
  }
  if (state === 'paused') {
    return { kind: 'idle', stopReason: 'paused', error: null, tokens: null }
  }
  if (ERROR_STATES.has(state)) {
    return {
      kind: 'idle',
      stopReason: 'error',
      error: { message: errorMessage?.trim() || `Subagent ${state}` },
      tokens: null,
    }
  }
  return { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null }
}

function stateSignature(state: SubagentState): string {
  if (state.kind === 'idle') {
    return `idle:${state.stopReason ?? ''}:${state.error?.message ?? ''}`
  }
  return state.kind
}

export function formatSubagentModel(model?: string, thinking?: string): string | null {
  const cleanModel = model?.trim()
  if (!cleanModel) return null
  const cleanThinking = thinking?.trim()
  if (cleanThinking && cleanThinking.toLowerCase() !== 'off') {
    return `${cleanModel} (${cleanThinking})`
  }
  return cleanModel
}

function pickTitle(
  label: string | undefined,
  agent: string | undefined,
  fallbackId: string,
): string {
  const cleanLabel = label && !isMachineSubagentTitle(label) ? label : undefined
  const cleanAgent = agent && !isMachineSubagentTitle(agent) ? agent : undefined
  if (cleanLabel && !isGenericLabel(cleanLabel)) return oneLine(cleanLabel, MAX_TITLE_CHARS)
  if (cleanAgent && !isGenericLabel(cleanAgent)) return oneLine(cleanAgent, MAX_TITLE_CHARS)
  if (cleanLabel) return oneLine(cleanLabel, MAX_TITLE_CHARS)
  if (cleanAgent) return oneLine(cleanAgent, MAX_TITLE_CHARS)
  return fallbackId.slice(0, 24)
}

function describeHostSteps(hostSteps: readonly AsyncStatusSnapshotNode[]): string | null {
  if (hostSteps.length === 0) return null
  const parts = hostSteps.slice(0, 3).map((step) => {
    const label = step.label ?? step.id
    const state = step.hostStep?.state ?? step.state
    return `${label} (${state})`
  })
  return oneLine(parts.join(' · '), MAX_DESCRIPTION_CHARS)
}

function describeNode(
  node: AsyncStatusSnapshotNode,
  hostSteps: readonly AsyncStatusSnapshotNode[],
  fallbackTask?: string,
): string | null {
  const pieces: string[] = []
  if (node.progressText) pieces.push(oneLine(node.progressText, MAX_DESCRIPTION_CHARS))
  const hostSummary = describeHostSteps(hostSteps)
  if (hostSummary) pieces.push(hostSummary)
  if (pieces.length === 0) {
    const tool = node.activity?.currentTool
    if (tool) {
      pieces.push(node.agent ? `${node.agent} · ${tool}` : tool)
    } else if (node.state === 'paused') {
      pieces.push(node.agent ? `${node.agent} · paused` : 'Paused')
    } else if (fallbackTask) {
      pieces.push(oneLine(fallbackTask, MAX_DESCRIPTION_CHARS))
    } else if (
      node.agent &&
      node.label &&
      !isMachineSubagentTitle(node.label) &&
      node.label.toLowerCase() !== node.agent.toLowerCase()
    ) {
      pieces.push(node.agent)
    }
  }
  if (pieces.length === 0) return null
  return oneLine(pieces.join(' · '), MAX_DESCRIPTION_CHARS)
}

/**
 * Collapses the single-subagent wrapper emitted by `pi-subagents` (`kind !== 'workflow'` with one
 * matching `step` child carrying the rich `label`/`agent`/`model`/`activity` metadata) into one
 * node so the sidebar never shows a redundant double-nested shell.
 */
function collapseSingleSubagent(node: AsyncStatusSnapshotNode): AsyncStatusSnapshotNode {
  if (
    node.kind !== 'workflow' &&
    node.children.length === 1 &&
    node.children[0]!.kind === 'step' &&
    (node.children[0]!.id === node.id || node.kind === 'subagent')
  ) {
    const step = node.children[0]!
    const stepLabel = step.label && !isMachineSubagentTitle(step.label) ? step.label : undefined
    const nodeLabel = node.label && !isMachineSubagentTitle(node.label) ? node.label : undefined
    const label = !isGenericLabel(stepLabel)
      ? stepLabel
      : !isGenericLabel(nodeLabel)
        ? nodeLabel
        : (stepLabel ?? nodeLabel)
    const updatedAt = Math.max(node.updatedAt ?? 0, step.updatedAt ?? 0) || undefined
    return {
      ...node,
      ...(label ? { label } : {}),
      agent: step.agent ?? node.agent,
      model: step.model ?? node.model,
      thinking: step.thinking ?? node.thinking,
      activity: step.activity ?? node.activity,
      progressText: step.progressText ?? node.progressText,
      state: step.state !== 'queued' ? step.state : node.state,
      startedAt: step.startedAt ?? node.startedAt,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      endedAt: node.endedAt ?? step.endedAt,
      children: step.children,
    }
  }
  return node
}

/**
 * Projects a parsed `AsyncStatusSnapshot` into a flat top-down (parent-before-child) list of
 * subagent nodes, collapsing single-subagent wrappers and folding `host-step` items into their
 * parent workflow's description.
 */
export function projectAsyncSnapshot(
  parentSessionId: string,
  snapshot: AsyncStatusSnapshot,
  taskBySessionId?: ReadonlyMap<string, string>,
): ProjectedSubagentNode[] {
  const out: ProjectedSubagentNode[] = []

  const visit = (
    rawNode: AsyncStatusSnapshotNode,
    parentAcpId: string,
    pathSegments: readonly string[],
  ): void => {
    const node = collapseSingleSubagent(rawNode)
    if (node.kind === 'host-step') return

    const segments = [...pathSegments, node.id]
    const sessionId = piSubagentSessionId(parentSessionId, segments)
    const hostSteps = node.children.filter((child) => child.kind === 'host-step')
    const subChildren = node.children.filter((child) => child.kind !== 'host-step')
    const state = mapSubagentState(node.state)
    const title = pickTitle(node.label, node.agent, node.id)
    const description = describeNode(node, hostSteps, taskBySessionId?.get(sessionId))
    const model = formatSubagentModel(node.model, node.thinking)

    out.push({
      sessionId,
      parentSessionId: parentAcpId,
      asyncId: segments[0]!,
      ...(segments.length > 1 ? { childId: segments[segments.length - 1]! } : {}),
      title,
      description,
      model,
      state,
      isRunning: state.kind === 'running',
      ...(node.agent ? { agent: node.agent } : {}),
      ...(node.label ? { label: node.label } : {}),
    })

    for (const child of subChildren) {
      visit(child, sessionId, segments)
    }
  }

  for (const run of snapshot.runs) {
    visit(run, parentSessionId, [])
  }
  return out
}

function extractSessionFileFromContent(content: string): string | undefined {
  const match = /(?:^|\n)Session file:\s*(.+\.jsonl)\s*(?:$|\n)/i.exec(content)
  return match?.[1]?.trim() || undefined
}

function parseChildRuns(raw: unknown): ParsedNotifyChildRun[] {
  if (!Array.isArray(raw)) return []
  const out: ParsedNotifyChildRun[] = []
  for (const item of raw) {
    const obj = asRecord(item)
    if (!obj) continue
    const runId = asNonEmptyString(obj.runId) ?? asNonEmptyString(obj.id)
    const workflowKey = asNonEmptyString(obj.workflowKey) ?? asNonEmptyString(obj.key)
    if (!runId && !workflowKey) continue
    const sessionValue =
      asNonEmptyString(obj.sessionValue) ??
      asNonEmptyString(obj.sessionFile) ??
      asNonEmptyString(obj.sessionPath)
    out.push({
      runId: runId ?? workflowKey!,
      ...(workflowKey ? { workflowKey } : {}),
      ...(asNonEmptyString(obj.agent) ? { agent: asNonEmptyString(obj.agent) } : {}),
      ...((asNonEmptyString(obj.status) ?? asNonEmptyString(obj.state))
        ? { status: asNonEmptyString(obj.status) ?? asNonEmptyString(obj.state) }
        : {}),
      ...(sessionValue ? { sessionValue } : {}),
    })
  }
  return out
}

/** Extracts structured run records from a `subagent-notify` custom message's `details` and text. */
export function parseSubagentNotifyRuns(details: unknown, content = ''): ParsedNotifyRun[] {
  const obj = asRecord(details)
  const rawRuns = Array.isArray(obj?.runs) ? obj!.runs : []
  const out: ParsedNotifyRun[] = []
  const fallbackSessionFile =
    rawRuns.length === 1 ? extractSessionFileFromContent(content) : undefined

  for (const item of rawRuns) {
    const run = asRecord(item)
    if (!run) continue
    const runId = asNonEmptyString(run.runId) ?? asNonEmptyString(run.workflowRunId)
    if (!runId) continue
    const childRuns = parseChildRuns(run.childRuns)
    // Merge any extra metadata from `childOutputs` if `childRuns` omitted a field.
    for (const extra of parseChildRuns(run.childOutputs)) {
      const match = childRuns.find(
        (existing) =>
          (extra.workflowKey && existing.workflowKey === extra.workflowKey) ||
          existing.runId === extra.runId,
      )
      if (match) {
        match.sessionValue ??= extra.sessionValue
        match.agent ??= extra.agent
        match.status ??= extra.status
      } else {
        childRuns.push(extra)
      }
    }
    const sessionValue =
      asNonEmptyString(run.sessionValue) ??
      asNonEmptyString(run.sessionFile) ??
      asNonEmptyString(run.sessionPath) ??
      fallbackSessionFile
    out.push({
      runId,
      ...(asNonEmptyString(run.workflowRunId)
        ? { workflowRunId: asNonEmptyString(run.workflowRunId) }
        : {}),
      ...(asNonEmptyString(run.agent) ? { agent: asNonEmptyString(run.agent) } : {}),
      ...(asNonEmptyString(run.label) ? { label: asNonEmptyString(run.label) } : {}),
      ...((asNonEmptyString(run.status) ?? asNonEmptyString(run.state))
        ? { status: asNonEmptyString(run.status) ?? asNonEmptyString(run.state) }
        : {}),
      ...(asNonEmptyString(run.source) ? { source: asNonEmptyString(run.source) } : {}),
      ...((asNonEmptyString(run.taskInfo) ?? asNonEmptyString(run.task))
        ? { taskInfo: asNonEmptyString(run.taskInfo) ?? asNonEmptyString(run.task) }
        : {}),
      ...(asFiniteNumber(run.durationMs) !== undefined
        ? { durationMs: asFiniteNumber(run.durationMs) }
        : {}),
      ...(asNonEmptyString(run.sessionLabel)
        ? { sessionLabel: asNonEmptyString(run.sessionLabel) }
        : {}),
      ...(sessionValue ? { sessionValue } : {}),
      ...(asNonEmptyString(run.error) ? { error: asNonEmptyString(run.error) } : {}),
      childRuns,
    })
  }
  return out
}

function asSubagentTaskText(value: unknown): string | undefined {
  const text = asNonEmptyString(value)
  if (!text) return undefined
  if (REDACTED_TASK_PLACEHOLDERS.has(text.toLowerCase())) return undefined
  return text
}

function hasExplicitAsyncHint(obj: Record<string, unknown>): boolean {
  return (
    obj.async === true ||
    obj.background === true ||
    obj.detached === true ||
    asNonEmptyString(obj.asyncId) !== undefined
  )
}

function deriveSingleResultStatus(
  obj: Record<string, unknown>,
  fallback: { isError: boolean; terminal: boolean; isAsync: boolean },
): { status: string; hasTerminalEvidence: boolean; detached: boolean } {
  const explicitStatus = asNonEmptyString(obj.status) ?? asNonEmptyString(obj.state)
  const detached = obj.detached === true
  if (explicitStatus) {
    return {
      status: explicitStatus,
      hasTerminalEvidence: !ACTIVE_STATES.has(explicitStatus.toLowerCase()) && !detached,
      detached,
    }
  }
  if (detached) {
    return { status: 'running', hasTerminalEvidence: false, detached: true }
  }
  if (obj.stopped === true) {
    return { status: 'stopped', hasTerminalEvidence: true, detached: false }
  }
  if (obj.interrupted === true) {
    return { status: 'paused', hasTerminalEvidence: true, detached: false }
  }
  const exitCode = asFiniteNumber(obj.exitCode)
  if (exitCode !== undefined) {
    if (exitCode === 0) return { status: 'complete', hasTerminalEvidence: true, detached: false }
    if (exitCode > 0) return { status: 'failed', hasTerminalEvidence: true, detached: false }
    return { status: 'running', hasTerminalEvidence: false, detached: false }
  }
  const status = fallback.isError
    ? 'failed'
    : fallback.terminal
      ? fallback.isAsync
        ? 'running'
        : 'complete'
      : 'running'
  return { status, hasTerminalEvidence: false, detached: false }
}

function parseWorkflowChildEntry(
  obj: Record<string, unknown>,
  fallback: {
    workflowKey?: string
    runId?: string
    isError: boolean
    terminal: boolean
    isAsync: boolean
    deriveFallbackStatus: boolean
  },
): ParsedNotifyChildRun | null {
  const explicitRunId =
    asNonEmptyString(obj.runId) ?? asNonEmptyString(obj.asyncId) ?? asNonEmptyString(obj.id)
  const runId = explicitRunId ?? fallback.runId
  const workflowKey =
    asNonEmptyString(obj.workflowKey) ??
    asNonEmptyString(obj.key) ??
    asNonEmptyString(obj.stepKey) ??
    (typeof obj.step === 'string' ? asNonEmptyString(obj.step) : undefined) ??
    fallback.workflowKey
  if (!runId && !workflowKey) return null

  const hasStatusSignal =
    asNonEmptyString(obj.status) !== undefined ||
    asNonEmptyString(obj.state) !== undefined ||
    obj.detached === true ||
    obj.stopped === true ||
    obj.interrupted === true ||
    asFiniteNumber(obj.exitCode) !== undefined

  const status = hasStatusSignal
    ? deriveSingleResultStatus(obj, fallback).status
    : fallback.deriveFallbackStatus
      ? fallback.isError
        ? 'failed'
        : fallback.terminal
          ? fallback.isAsync
            ? 'running'
            : 'complete'
          : 'running'
      : undefined

  const sessionValue =
    asNonEmptyString(obj.sessionValue) ??
    asNonEmptyString(obj.sessionFile) ??
    asNonEmptyString(obj.sessionPath)
  const error = asNonEmptyString(obj.error) ?? asNonEmptyString(obj.errorMessage)

  return {
    runId: runId ?? workflowKey!,
    ...(workflowKey ? { workflowKey } : {}),
    ...(asNonEmptyString(obj.agent) ? { agent: asNonEmptyString(obj.agent) } : {}),
    ...(status ? { status } : {}),
    ...(sessionValue ? { sessionValue } : {}),
    ...(error ? { error } : {}),
  }
}

function summarizeWorkflowStatusFromChildren(childRuns: readonly ParsedNotifyChildRun[]): string {
  if (childRuns.some((c) => ACTIVE_STATES.has((c.status ?? '').toLowerCase()))) return 'running'
  if (childRuns.some((c) => ERROR_STATES.has((c.status ?? '').toLowerCase()))) return 'failed'
  if (childRuns.some((c) => CANCELLED_STATES.has((c.status ?? '').toLowerCase()))) return 'stopped'
  if (childRuns.some((c) => (c.status ?? '').toLowerCase() === 'paused')) return 'paused'
  return 'complete'
}

/** Extracts subagent run records from a `subagent` tool call's arguments and result/partial details. */
export function parseSubagentToolDetails(
  args: unknown,
  details: unknown,
  isError: boolean,
  toolCallId: string,
  terminal: boolean,
): ParsedToolSubagentRun[] {
  const input = asRecord(args) ?? {}
  const det = asRecord(details) ?? {}
  const mode = asNonEmptyString(det.mode)?.toLowerCase()
  if (mode === 'management') return []

  const action = asNonEmptyString(input.action)?.toLowerCase()
  if (action && !LAUNCH_SUBAGENT_ACTIONS.has(action)) return []

  const listRaw = Array.isArray(det.runs)
    ? det.runs
    : Array.isArray(det.results)
      ? det.results
      : null

  // Defense-in-depth for `action: "status"` replies when call arguments are unavailable during replay.
  if (
    det.lifecycleStatus !== undefined &&
    asNonEmptyString(det.asyncId) === undefined &&
    (!listRaw || listRaw.length === 0)
  ) {
    return []
  }

  const explicitSync = det.async === false || input.async === false
  const detAsyncHint = hasExplicitAsyncHint(det)

  // Workflows always stay rooted at their parent `runId` with nested `childRuns`, even when
  // synchronous completion returns a populated `results[]` array alongside `workflowChildren`.
  if (mode === 'workflow') {
    const wfChildrenObj = asRecord(det.workflowChildren)
    const anyChildDetached = (listRaw ?? []).some((item) => asRecord(item)?.detached === true)
    const wfAsyncHint = detAsyncHint || anyChildDetached
    const parentRunId =
      asNonEmptyString(det.runId) ??
      asNonEmptyString(det.workflowRunId) ??
      asNonEmptyString(det.asyncId) ??
      asNonEmptyString(det.id) ??
      (explicitSync || (terminal && listRaw && listRaw.length > 0) ? toolCallId : undefined)
    if (!parentRunId) return []

    const childRuns: ParsedNotifyChildRun[] = []
    const rawWfChildren = wfChildrenObj
      ? wfChildrenObj.children
      : Array.isArray(det.workflowChildren)
        ? det.workflowChildren
        : null
    if (Array.isArray(rawWfChildren)) {
      for (const raw of rawWfChildren) {
        const obj = asRecord(raw)
        if (!obj) continue
        const parsed = parseWorkflowChildEntry(obj, {
          isError,
          terminal,
          isAsync: wfAsyncHint,
          deriveFallbackStatus: false,
        })
        if (parsed) childRuns.push(parsed)
      }
    } else {
      const wfChildrenMap = asRecord(rawWfChildren)
      if (wfChildrenMap) {
        for (const [key, raw] of Object.entries(wfChildrenMap)) {
          const obj = asRecord(raw)
          if (!obj) continue
          const parsed = parseWorkflowChildEntry(obj, {
            workflowKey: asNonEmptyString(key),
            isError,
            terminal,
            isAsync: wfAsyncHint,
            deriveFallbackStatus: false,
          })
          if (parsed) childRuns.push(parsed)
        }
      }
    }

    for (const extra of parseChildRuns(det.childRuns)) {
      const match = childRuns.find(
        (existing) =>
          (extra.workflowKey && existing.workflowKey === extra.workflowKey) ||
          existing.runId === extra.runId,
      )
      if (match) {
        match.sessionValue ??= extra.sessionValue
        match.agent ??= extra.agent
        match.status ??= extra.status
        match.error ??= extra.error
      } else {
        childRuns.push(extra)
      }
    }

    if (listRaw && listRaw.length > 0) {
      const matchedIndices = new Set<number>()
      listRaw.forEach((item, index) => {
        const obj = asRecord(item)
        if (!obj) return
        const explicitRunId =
          asNonEmptyString(obj.runId) ?? asNonEmptyString(obj.asyncId) ?? asNonEmptyString(obj.id)
        const explicitKey =
          asNonEmptyString(obj.workflowKey) ??
          asNonEmptyString(obj.key) ??
          asNonEmptyString(obj.stepKey) ??
          (typeof obj.step === 'string' ? asNonEmptyString(obj.step) : undefined)
        const parsed = parseWorkflowChildEntry(obj, {
          runId: !explicitRunId && !explicitKey ? `${parentRunId}-${index}` : undefined,
          isError,
          terminal,
          isAsync: wfAsyncHint,
          deriveFallbackStatus: true,
        })
        if (!parsed) return

        let matchIdx = -1
        if (explicitKey) {
          matchIdx = childRuns.findIndex((existing) => existing.workflowKey === explicitKey)
        }
        if (matchIdx === -1 && explicitRunId) {
          matchIdx = childRuns.findIndex((existing) => existing.runId === explicitRunId)
        }
        if (matchIdx === -1 && !explicitKey && !explicitRunId) {
          const posIdx = asFiniteNumber(obj.index) ?? index
          const atPos = childRuns[posIdx]
          if (
            atPos &&
            !matchedIndices.has(posIdx) &&
            (!parsed.agent || !atPos.agent || atPos.agent === parsed.agent)
          ) {
            matchIdx = posIdx
          } else if (parsed.agent) {
            matchIdx = childRuns.findIndex(
              (existing, idx) => !matchedIndices.has(idx) && existing.agent === parsed.agent,
            )
          }
        }

        if (matchIdx >= 0) {
          matchedIndices.add(matchIdx)
          const existing = childRuns[matchIdx]!
          existing.sessionValue ??= parsed.sessionValue
          existing.agent ??= parsed.agent
          existing.error ??= parsed.error
          if (explicitKey && !existing.workflowKey) existing.workflowKey = explicitKey
          if (explicitRunId && existing.runId === existing.workflowKey) {
            existing.runId = explicitRunId
          }
          const hasResultStatus =
            obj.detached === true ||
            obj.stopped === true ||
            obj.interrupted === true ||
            asFiniteNumber(obj.exitCode) !== undefined ||
            asNonEmptyString(obj.status) !== undefined ||
            asNonEmptyString(obj.state) !== undefined
          if (
            parsed.status &&
            (!existing.status ||
              hasResultStatus ||
              (terminal &&
                ACTIVE_STATES.has(existing.status.toLowerCase()) &&
                !ACTIVE_STATES.has(parsed.status.toLowerCase())))
          ) {
            existing.status = parsed.status
          }
        } else {
          childRuns.push(parsed)
        }
      })
    }

    const wfStateRaw =
      asNonEmptyString(wfChildrenObj?.workflowState) ??
      asNonEmptyString(det.status) ??
      asNonEmptyString(det.state)
    const hasWorkflowTerminalEvidence =
      terminal &&
      !anyChildDetached &&
      ((wfStateRaw !== undefined && !ACTIVE_STATES.has(wfStateRaw.toLowerCase())) ||
        (listRaw !== null && listRaw.length > 0 && !detAsyncHint))
    const isAsync =
      anyChildDetached ||
      (!hasWorkflowTerminalEvidence &&
        (detAsyncHint ||
          (input.async === true &&
            !explicitSync &&
            (!wfStateRaw || ACTIVE_STATES.has(wfStateRaw.toLowerCase())))))
    const status =
      wfStateRaw ??
      (anyChildDetached
        ? 'running'
        : isError
          ? 'failed'
          : !terminal || isAsync
            ? 'running'
            : childRuns.length > 0
              ? summarizeWorkflowStatusFromChildren(childRuns)
              : 'complete')
    const label =
      asNonEmptyString(det.label) ??
      asNonEmptyString(input.label) ??
      asNonEmptyString(det.workflow) ??
      asNonEmptyString(input.workflow)
    const task = asSubagentTaskText(det.task) ?? asSubagentTaskText(input.task)
    const sessionValue =
      asNonEmptyString(det.sessionValue) ??
      asNonEmptyString(det.sessionFile) ??
      asNonEmptyString(det.sessionPath)
    const error = asNonEmptyString(det.error) ?? asNonEmptyString(det.errorMessage)
    return [
      {
        runId: parentRunId,
        ...((asNonEmptyString(det.agent) ?? asNonEmptyString(input.agent))
          ? { agent: asNonEmptyString(det.agent) ?? asNonEmptyString(input.agent) }
          : {}),
        ...(label ? { label } : {}),
        ...(task ? { task } : {}),
        status,
        ...((asNonEmptyString(det.model) ?? asNonEmptyString(input.model))
          ? { model: asNonEmptyString(det.model) ?? asNonEmptyString(input.model) }
          : {}),
        ...(asNonEmptyString(det.thinking) ? { thinking: asNonEmptyString(det.thinking) } : {}),
        ...(asNonEmptyString(det.progressText)
          ? { progressText: asNonEmptyString(det.progressText) }
          : {}),
        ...(sessionValue ? { sessionValue } : {}),
        ...(error ? { error } : {}),
        async: isAsync,
        childRuns,
      },
    ]
  }

  if (listRaw && listRaw.length > 0) {
    const out: ParsedToolSubagentRun[] = []
    const inputItems = Array.isArray(input.tasks)
      ? input.tasks
      : Array.isArray(input.chain)
        ? input.chain
        : null
    listRaw.forEach((item, index) => {
      const obj = asRecord(item)
      if (!obj) return
      const itemIndex = asFiniteNumber(obj.index) ?? index
      const inputItem = inputItems ? asRecord(inputItems[itemIndex] ?? inputItems[index]) : null
      const runId =
        asNonEmptyString(obj.runId) ??
        asNonEmptyString(obj.asyncId) ??
        asNonEmptyString(obj.workflowRunId) ??
        asNonEmptyString(obj.id) ??
        (listRaw.length === 1
          ? (asNonEmptyString(det.runId) ??
            asNonEmptyString(det.asyncId) ??
            asNonEmptyString(det.workflowRunId) ??
            asNonEmptyString(det.id) ??
            toolCallId)
          : `${toolCallId}-${index}`)
      const itemAsyncHint = hasExplicitAsyncHint(obj)
      const fallbackAsync = itemAsyncHint || detAsyncHint || (input.async === true && !explicitSync)
      const derived = deriveSingleResultStatus(obj, {
        isError,
        terminal,
        isAsync: fallbackAsync,
      })
      const isAsync =
        derived.detached ||
        (!derived.hasTerminalEvidence &&
          (itemAsyncHint ||
            detAsyncHint ||
            (input.async === true &&
              !explicitSync &&
              ACTIVE_STATES.has(derived.status.toLowerCase()))))
      const sessionValue =
        asNonEmptyString(obj.sessionValue) ??
        asNonEmptyString(obj.sessionFile) ??
        asNonEmptyString(obj.sessionPath)
      const agent =
        asNonEmptyString(obj.agent) ??
        asNonEmptyString(inputItem?.agent) ??
        asNonEmptyString(input.agent)
      const label =
        asNonEmptyString(obj.label) ??
        asNonEmptyString(inputItem?.label) ??
        (listRaw.length === 1 ? asNonEmptyString(input.label) : undefined)
      const task =
        asSubagentTaskText(obj.task) ??
        asSubagentTaskText(inputItem?.task) ??
        (listRaw.length === 1 ? asSubagentTaskText(input.task) : undefined)
      const model =
        asNonEmptyString(obj.model) ??
        asNonEmptyString(inputItem?.model) ??
        asNonEmptyString(input.model)
      const error = asNonEmptyString(obj.error) ?? asNonEmptyString(obj.errorMessage)
      out.push({
        runId,
        ...(asNonEmptyString(obj.workflowKey)
          ? { workflowKey: asNonEmptyString(obj.workflowKey) }
          : {}),
        ...(agent ? { agent } : {}),
        ...(label ? { label } : {}),
        ...(task ? { task } : {}),
        status: derived.status,
        ...(model ? { model } : {}),
        ...(asNonEmptyString(obj.thinking) ? { thinking: asNonEmptyString(obj.thinking) } : {}),
        ...(asNonEmptyString(obj.progressText)
          ? { progressText: asNonEmptyString(obj.progressText) }
          : {}),
        ...(sessionValue ? { sessionValue } : {}),
        ...(error ? { error } : {}),
        async: isAsync,
        childRuns: parseChildRuns(obj.childRuns),
      })
    })
    return out
  }

  const runId =
    asNonEmptyString(det.runId) ??
    asNonEmptyString(det.asyncId) ??
    asNonEmptyString(det.workflowRunId) ??
    asNonEmptyString(det.id) ??
    (explicitSync ? toolCallId : undefined)
  if (!runId) return []

  const fallbackAsync = detAsyncHint || (input.async === true && !explicitSync)
  const derived = deriveSingleResultStatus(det, {
    isError,
    terminal,
    isAsync: fallbackAsync,
  })
  const isAsync =
    derived.detached ||
    (!derived.hasTerminalEvidence &&
      (detAsyncHint ||
        (input.async === true && !explicitSync && ACTIVE_STATES.has(derived.status.toLowerCase()))))
  const sessionValue =
    asNonEmptyString(det.sessionValue) ??
    asNonEmptyString(det.sessionFile) ??
    asNonEmptyString(det.sessionPath)
  const task = asSubagentTaskText(det.task) ?? asSubagentTaskText(input.task)
  const error = asNonEmptyString(det.error) ?? asNonEmptyString(det.errorMessage)
  return [
    {
      runId,
      ...((asNonEmptyString(det.agent) ?? asNonEmptyString(input.agent))
        ? { agent: asNonEmptyString(det.agent) ?? asNonEmptyString(input.agent) }
        : {}),
      ...((asNonEmptyString(det.label) ?? asNonEmptyString(input.label))
        ? { label: asNonEmptyString(det.label) ?? asNonEmptyString(input.label) }
        : {}),
      ...(task ? { task } : {}),
      status: derived.status,
      ...((asNonEmptyString(det.model) ?? asNonEmptyString(input.model))
        ? { model: asNonEmptyString(det.model) ?? asNonEmptyString(input.model) }
        : {}),
      ...(asNonEmptyString(det.thinking) ? { thinking: asNonEmptyString(det.thinking) } : {}),
      ...(asNonEmptyString(det.progressText)
        ? { progressText: asNonEmptyString(det.progressText) }
        : {}),
      ...(sessionValue ? { sessionValue } : {}),
      ...(error ? { error } : {}),
      async: isAsync,
      childRuns: parseChildRuns(det.childRuns),
    },
  ]
}

/**
 * Per-parent-session state machine tracking Pi subagents from live `PI_SUBAGENT_ASYNC_JSON`
 * snapshots, foreground `subagent` tool events, and `subagent-notify` completion records.
 */
export class PiSubagentRegistry {
  private readonly nodes = new Map<string, SubagentRecord>()
  /** Maps an alias (such as a foreground `toolCallId` or `childRunId`) to its canonical subagent ID. */
  private readonly aliases = new Map<string, string>()
  /** The runs each open foreground `subagent` call started, by its `toolCallId`. */
  private readonly calls = new Map<string, Set<string>>()
  /** Runs that ended with their foreground call, which a late snapshot does not start again. */
  private readonly ended = new Set<string>()
  private snapshot: AsyncStatusSnapshot | null = null

  constructor(readonly parentSessionId: string) {}

  get(sessionId: string): SubagentRecord | undefined {
    const resolved = this.aliases.get(sessionId) ?? sessionId
    return this.nodes.get(resolved)
  }

  all(): SubagentRecord[] {
    return [...this.nodes.values()]
  }

  hasRunningAsync(): boolean {
    for (const node of this.nodes.values()) {
      if (node.isAsync && node.isRunning) return true
    }
    return false
  }

  /** Whether Pi's last snapshot has a run at work that did not end with its foreground call. */
  hasActiveSnapshot(): boolean {
    const runs = this.snapshot?.runs.filter((run) => !this.ended.has(run.id)) ?? []
    return snapshotHasActiveNodes(this.snapshot && { ...this.snapshot, runs })
  }

  /** Applies an `AsyncStatusSnapshot` v1 and returns only the diffed updates to deliver. */
  applySnapshot(snapshot: AsyncStatusSnapshot): {
    diffs: SubagentDiffItem[]
    hasActive: boolean
  } {
    this.snapshot = snapshot
    const taskBySessionId = new Map<string, string>()
    for (const [id, rec] of this.nodes) {
      if (rec.task) taskBySessionId.set(id, rec.task)
    }
    const projected = projectAsyncSnapshot(this.parentSessionId, snapshot, taskBySessionId)
    const presentAsyncIds = new Set<string>()
    for (const run of snapshot.runs) presentAsyncIds.add(run.id)
    const diffs: SubagentDiffItem[] = []
    for (const node of projected) {
      presentAsyncIds.add(node.asyncId)
      if (node.isRunning && this.ended.has(node.asyncId)) continue
      const diff = this.upsert({
        sessionId: node.sessionId,
        parentSessionId: node.parentSessionId,
        asyncId: node.asyncId,
        childId: node.childId,
        title: node.title,
        description: node.description,
        model: node.model,
        state: node.state,
        isAsync: true,
        seenInSnapshot: true,
        agent: node.agent,
        label: node.label,
      })
      if (diff) diffs.push(diff)
    }

    // When the snapshot is untruncated at the top-level run list, settle previously
    // snapshot-tracked async nodes that vanished (for example via `action: "dismiss"`).
    const runsComplete =
      !snapshot.parserTruncated &&
      (!snapshot.omitted || (snapshot.omitted.runs === 0 && !snapshot.omitted.byteLimitExceeded))
    if (runsComplete) {
      const absent = (rec: SubagentRecord): boolean =>
        rec.isAsync && !presentAsyncIds.has(rec.asyncId)
      diffs.push(...this.settle((rec) => absent(rec) && rec.seenInSnapshot, 'end_turn'))
      for (const rec of this.nodes.values()) rec.missing = absent(rec)
    }

    return { diffs, hasActive: this.hasActiveSnapshot() }
  }

  /**
   * Reconciles `subagent-notify` completion records (even when `display === false`): records
   * `sessionValue` / `childRuns[]` links and settles terminal states.
   */
  applyNotify(runs: readonly ParsedNotifyRun[]): SubagentDiffItem[] {
    const diffs: SubagentDiffItem[] = []
    for (const run of runs) {
      const topId = piSubagentSessionId(this.parentSessionId, [run.runId])
      const existingTop = this.nodes.get(topId)
      const topState = mapSubagentState(run.status, run.error)
      const topTitle =
        existingTop?.title && !isMachineSubagentTitle(existingTop.title)
          ? existingTop.title
          : pickTitle(run.label, run.agent, run.runId)
      const topDescription =
        existingTop?.description ??
        (run.taskInfo ? oneLine(run.taskInfo, MAX_DESCRIPTION_CHARS) : null)

      const topDiff = this.upsert({
        sessionId: topId,
        parentSessionId: this.parentSessionId,
        asyncId: run.runId,
        title: topTitle,
        description: topDescription,
        model: existingTop?.model ?? null,
        state: topState,
        isAsync: run.source === 'async' || existingTop?.isAsync === true,
        agent: run.agent ?? existingTop?.agent,
        label: run.label ?? existingTop?.label,
        task: run.taskInfo ?? existingTop?.task,
        sessionFile: run.sessionValue ?? existingTop?.sessionFile,
      })
      if (topDiff) diffs.push(topDiff)

      for (const child of run.childRuns) {
        const key = child.workflowKey ?? child.runId
        const rawChildId = piSubagentSessionId(this.parentSessionId, [run.runId, key])
        const childSessionId = this.aliases.get(rawChildId) ?? rawChildId
        const existingChild = this.nodes.get(childSessionId)
        const childState = mapSubagentState(child.status, child.error)
        const childTitle =
          existingChild?.title && !isMachineSubagentTitle(existingChild.title)
            ? existingChild.title
            : pickTitle(child.workflowKey, child.agent, child.runId)
        const childDiff = this.upsert({
          sessionId: childSessionId,
          parentSessionId: topId,
          asyncId: run.runId,
          childId: existingChild?.childId ?? key,
          childRunId: child.runId,
          title: childTitle,
          description: existingChild?.description ?? null,
          model: existingChild?.model ?? null,
          state: childState,
          isAsync: run.source === 'async' || existingChild?.isAsync === true,
          agent: child.agent ?? existingChild?.agent,
          sessionFile: child.sessionValue ?? existingChild?.sessionFile,
        })
        if (childDiff) diffs.push(childDiff)
        if (child.runId !== key) {
          this.aliases.set(
            piSubagentSessionId(this.parentSessionId, [run.runId, child.runId]),
            childSessionId,
          )
        }
      }
    }
    return diffs
  }

  /**
   * A `subagent` call ended. What a foreground call started ends with it, whatever its result
   * says of it: a timeout can come as an error alone, which names none of the call's runs.
   */
  applyToolEnd(call: {
    toolCallId: string
    args: unknown
    result: { details?: unknown; content?: PiMessage['content'] } | undefined
    isError: boolean
    replaying: boolean
  }): SubagentDiffItem[] {
    const { toolCallId, args, result, isError, replaying } = call
    const known = this.calls.get(toolCallId)
    const unnamed = piSubagentSessionId(this.parentSessionId, [toolCallId])
    const runs = parseSubagentToolDetails(args, result?.details, isError, toolCallId, true).filter(
      (run) => run.runId !== toolCallId || !known?.size || known.has(unnamed),
    )
    const diffs = this.applyToolRuns(runs, replaying, toolCallId)
    const started = this.calls.get(toolCallId)
    this.calls.delete(toolCallId)
    if (replaying || !started?.size) return diffs
    for (const id of started) this.ended.add(this.nodes.get(id)?.asyncId ?? id)
    const message = oneLine(blockText(result?.content), MAX_DESCRIPTION_CHARS)
    // The runs below one first, while it still counts as at work.
    diffs.push(
      ...this.settle(
        (rec) => !started.has(rec.sessionId) && started.has(this.rootOf(rec)),
        'cancelled',
      ),
      ...this.settle(
        (rec) => started.has(rec.sessionId),
        isError ? 'error' : 'cancelled',
        message || 'Subagent failed',
      ),
    )
    return diffs
  }

  /** The turn is over: only background runs that Pi still has go on. */
  applyTurnEnd(): SubagentDiffItem[] {
    this.calls.clear()
    const inBackground = (rec: SubagentRecord): boolean =>
      rec.isAsync || this.nodes.get(this.rootOf(rec))?.isAsync === true
    return this.settle((rec) => !inBackground(rec) || rec.missing === true, 'cancelled')
  }

  private rootOf(rec: SubagentRecord): string {
    return piSubagentSessionId(this.parentSessionId, [rec.asyncId])
  }

  /** Applies foreground or replayed `subagent` tool progress/result details. */
  applyToolRuns(
    runs: readonly ParsedToolSubagentRun[],
    replaying: boolean,
    toolCallId?: string,
  ): SubagentDiffItem[] {
    const diffs: SubagentDiffItem[] = []
    for (const run of runs) {
      const topId = piSubagentSessionId(this.parentSessionId, [run.runId])
      this.ended.delete(run.runId)
      if (toolCallId !== undefined && !replaying) {
        const started = this.calls.get(toolCallId) ?? new Set()
        if (run.async) started.delete(topId)
        else started.add(topId)
        this.calls.set(toolCallId, started)
      }
      const existing = this.nodes.get(topId)
      // Replayed historical sessions never resurrect stale `running` states.
      const effectiveStatus =
        replaying && ACTIVE_STATES.has((run.status ?? '').toLowerCase()) ? 'complete' : run.status
      const state = mapSubagentState(effectiveStatus, run.error)
      // During live async dispatch, do not downgrade an already-terminal node back to running.
      if (!replaying && existing && !existing.isRunning && state.kind === 'running' && run.async) {
        if (run.task && !existing.task) existing.task = run.task
        if (run.sessionValue && !existing.sessionFile) existing.sessionFile = run.sessionValue
        continue
      }
      const title =
        existing?.title &&
        !isGenericLabel(existing.title) &&
        !isMachineSubagentTitle(existing.title)
          ? existing.title
          : pickTitle(run.label, run.agent, run.runId)
      const description = run.progressText
        ? oneLine(run.progressText, MAX_DESCRIPTION_CHARS)
        : (existing?.description ?? (run.task ? oneLine(run.task, MAX_DESCRIPTION_CHARS) : null))
      const model = formatSubagentModel(run.model, run.thinking) ?? existing?.model ?? null

      const diff = this.upsert({
        sessionId: topId,
        parentSessionId: this.parentSessionId,
        asyncId: run.runId,
        title,
        description,
        model,
        state,
        isAsync: run.async === true || existing?.isAsync === true,
        agent: run.agent ?? existing?.agent,
        label: run.label ?? existing?.label,
        task: run.task ?? existing?.task,
        sessionFile: run.sessionValue ?? existing?.sessionFile,
      })
      if (diff) diffs.push(diff)

      for (const child of run.childRuns) {
        const key = child.workflowKey ?? child.runId
        const rawChildId = piSubagentSessionId(this.parentSessionId, [run.runId, key])
        const childSessionId = this.aliases.get(rawChildId) ?? rawChildId
        const existingChild = this.nodes.get(childSessionId)
        const childStatus =
          replaying && ACTIVE_STATES.has((child.status ?? '').toLowerCase())
            ? 'complete'
            : child.status
        const childState = mapSubagentState(childStatus, child.error)
        const childDiff = this.upsert({
          sessionId: childSessionId,
          parentSessionId: topId,
          asyncId: run.runId,
          childId: existingChild?.childId ?? key,
          childRunId: child.runId,
          title:
            existingChild?.title && !isMachineSubagentTitle(existingChild.title)
              ? existingChild.title
              : pickTitle(child.workflowKey, child.agent, child.runId),
          description: existingChild?.description ?? null,
          model: existingChild?.model ?? null,
          state: childState,
          isAsync: run.async === true || existingChild?.isAsync === true,
          agent: child.agent ?? existingChild?.agent,
          sessionFile: child.sessionValue ?? existingChild?.sessionFile,
        })
        if (childDiff) diffs.push(childDiff)
        if (child.runId !== key) {
          this.aliases.set(
            piSubagentSessionId(this.parentSessionId, [run.runId, child.runId]),
            childSessionId,
          )
        }
      }
    }
    return diffs
  }

  /**
   * Marks currently running subagents as settled (e.g. cancelled on Pi exit, or `end_turn` for
   * async-only nodes when the `subagent-async` widget clears).
   */
  settleAllRunning(
    stopReason: 'cancelled' | 'end_turn' = 'cancelled',
    options?: { asyncOnly?: boolean },
  ): SubagentDiffItem[] {
    return this.settle((rec) => options?.asyncOnly !== true || rec.isAsync, stopReason)
  }

  private settle(
    which: (rec: SubagentRecord) => boolean,
    stopReason: 'cancelled' | 'end_turn' | 'error',
    message = '',
  ): SubagentDiffItem[] {
    const diffs: SubagentDiffItem[] = []
    for (const rec of this.nodes.values()) {
      if (!rec.isRunning || !which(rec)) continue
      const error = stopReason === 'error' ? { message } : null
      const state: SubagentState = { kind: 'idle', stopReason, error, tokens: null }
      rec.isRunning = false
      rec.stateKey = stateSignature(state)
      const { sessionId, parentSessionId } = rec
      diffs.push({
        parentSessionId,
        sessionId,
        effect: { kind: 'subagent', sessionId, canCancel: false, state },
        transitionedToTerminal: true,
      })
    }
    return diffs
  }

  private upsert(input: {
    sessionId: string
    parentSessionId: string
    asyncId: string
    childId?: string
    childRunId?: string
    title: string
    description: string | null
    model: string | null
    state: SubagentState
    isAsync: boolean
    seenInSnapshot?: boolean
    agent?: string
    label?: string
    task?: string
    sessionFile?: string
  }): SubagentDiffItem | null {
    const prev = this.nodes.get(input.sessionId)
    const nextStateKey = stateSignature(input.state)
    const nextIsRunning = input.state.kind === 'running'
    const transitionedToTerminal = prev?.isRunning === true && !nextIsRunning

    if (!prev) {
      this.nodes.set(input.sessionId, {
        sessionId: input.sessionId,
        parentSessionId: input.parentSessionId,
        asyncId: input.asyncId,
        childId: input.childId,
        childRunId: input.childRunId,
        title: input.title,
        description: input.description,
        model: input.model,
        stateKey: nextStateKey,
        isRunning: nextIsRunning,
        isAsync: input.isAsync,
        seenInSnapshot: input.seenInSnapshot === true,
        agent: input.agent,
        label: input.label,
        task: input.task,
        sessionFile: input.sessionFile,
      })
      return {
        parentSessionId: input.parentSessionId,
        sessionId: input.sessionId,
        effect: {
          kind: 'subagent',
          sessionId: input.sessionId,
          title: input.title,
          description: input.description,
          canCancel: false,
          state: input.state,
        },
        ...(input.model ? { modelChanged: input.model } : {}),
        transitionedToTerminal: false,
      }
    }

    if (input.childRunId) prev.childRunId = input.childRunId
    if (input.agent) prev.agent = input.agent
    if (input.label) prev.label = input.label
    if (input.task) prev.task = input.task
    if (input.sessionFile) prev.sessionFile = input.sessionFile
    if (input.isAsync) prev.isAsync = true
    if (input.seenInSnapshot) prev.seenInSnapshot = true

    const titleChanged = prev.title !== input.title
    const descChanged = prev.description !== input.description
    const stateChanged = prev.stateKey !== nextStateKey
    const modelChanged = input.model !== null && prev.model !== input.model

    if (titleChanged) prev.title = input.title
    if (descChanged) prev.description = input.description
    if (stateChanged) {
      prev.stateKey = nextStateKey
      prev.isRunning = nextIsRunning
    }
    if (modelChanged) prev.model = input.model

    if (!titleChanged && !descChanged && !stateChanged && !modelChanged) return null

    const effect: Extract<MapperEffect, { kind: 'subagent' }> | undefined =
      titleChanged || descChanged || stateChanged
        ? {
            kind: 'subagent',
            sessionId: input.sessionId,
            ...(titleChanged ? { title: input.title } : {}),
            ...(descChanged ? { description: input.description } : {}),
            canCancel: false,
            ...(stateChanged ? { state: input.state } : {}),
          }
        : undefined

    return {
      parentSessionId: prev.parentSessionId,
      sessionId: input.sessionId,
      ...(effect ? { effect } : {}),
      ...(modelChanged && input.model ? { modelChanged: input.model } : {}),
      transitionedToTerminal,
    }
  }
}

/**
 * Scans a parent Pi session `.jsonl` file offline to recover recorded `sessionValue` and
 * `childRunId` metadata for a subagent after Kettu restarts without spawning Pi.
 */
export async function scanParentFileForSubagentMeta(
  parentFile: string,
  asyncId: string,
  childId?: string,
): Promise<{
  sessionFile?: string
  childRunId?: string
  title?: string
  model?: string
  parentEntryIds: Set<string>
}> {
  const parentEntryIds = new Set<string>()
  let sessionFile: string | undefined
  let childRunId: string | undefined
  let title: string | undefined
  let model: string | undefined

  const snapshot = await readPiSessionEntries(parentFile).catch(() => null)
  if (!snapshot) return { parentEntryIds }

  const cleanTitle = (
    primary: string | undefined,
    secondary: string | undefined,
  ): string | undefined => {
    if (primary && !isMachineSubagentTitle(primary)) return primary
    if (secondary && !isMachineSubagentTitle(secondary)) return secondary
    return undefined
  }

  const callsById = new Map<string, { name: string; args: unknown }>()
  for (const entry of snapshot.entries) {
    parentEntryIds.add(entry.id)
    if (entry.type === 'message' && entry.message?.role === 'assistant') {
      const content = Array.isArray(entry.message.content) ? entry.message.content : []
      for (const block of content) {
        if (block.type === 'toolCall') {
          callsById.set(block.id, { name: block.name, args: block.arguments })
        }
      }
    } else if (entry.type === 'message' && entry.message?.role === 'toolResult') {
      const call = entry.message.toolCallId ? callsById.get(entry.message.toolCallId) : undefined
      const toolName = call?.name ?? entry.message.toolName ?? ''
      if (toolName !== 'subagent') continue
      const parsed = parseSubagentToolDetails(
        call?.args,
        entry.message.details,
        entry.message.isError === true,
        entry.message.toolCallId ?? entry.id,
        true,
      )
      for (const run of parsed) {
        if (run.runId !== asyncId) continue
        if (!childId) {
          sessionFile = run.sessionValue ?? sessionFile
          title = cleanTitle(run.label, run.agent) ?? title
          model = formatSubagentModel(run.model, run.thinking) ?? model
        } else {
          const child = run.childRuns.find((c) => c.workflowKey === childId || c.runId === childId)
          if (child) {
            childRunId = child.runId
            sessionFile = child.sessionValue ?? sessionFile
            title = cleanTitle(child.workflowKey, child.agent) ?? title
          }
        }
      }
    } else if (
      (entry.type === 'custom_message' && entry.customType === SUBAGENT_NOTIFY_CUSTOM_TYPE) ||
      (entry.type === 'message' &&
        entry.message?.role === 'custom' &&
        entry.message.customType === SUBAGENT_NOTIFY_CUSTOM_TYPE)
    ) {
      const content = blockText(
        entry.type === 'custom_message' ? entry.content : entry.message?.content,
      )
      const details = entry.type === 'custom_message' ? entry.details : entry.message?.details
      for (const run of parseSubagentNotifyRuns(details, content)) {
        if (run.runId !== asyncId && run.workflowRunId !== asyncId) continue
        if (!childId) {
          sessionFile = run.sessionValue ?? sessionFile
          title = cleanTitle(run.label, run.agent) ?? title
        } else {
          const child = run.childRuns.find((c) => c.workflowKey === childId || c.runId === childId)
          if (child) {
            childRunId = child.runId
            sessionFile = child.sessionValue ?? sessionFile
            title = cleanTitle(child.workflowKey, child.agent) ?? title
          }
        }
      }
    }
  }

  return {
    ...(sessionFile ? { sessionFile } : {}),
    ...(childRunId ? { childRunId } : {}),
    ...(title ? { title } : {}),
    ...(model ? { model } : {}),
    parentEntryIds,
  }
}

async function listJsonlInDir(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => path.join(dir, entry.name))
      .sort()
  } catch {
    return []
  }
}

/**
 * Resolves and security-validates the local `.jsonl` session file of a Pi subagent:
 * 1. Explicit `knownSessionFile` (from `subagent-notify` `sessionValue` or tool result details)
 * 2. Deterministic fresh layout (`<parentBase>/<runId>/run-<idx>/session.jsonl`)
 * 3. Deterministic fork layout (`<parentBase>/forks/<runDirName>/*.jsonl`)
 *
 * Every candidate is verified with `realpath` containment against `trustedRoots` and a valid Pi
 * `session` header (plus `parentSession` ownership when present).
 */
export async function resolveSubagentSessionFile(options: {
  parentFile: string | null
  trustedRoots: readonly string[]
  platform: Platform
  knownSessionFile?: string | null
  asyncId: string
  childId?: string
  childRunId?: string
  segments?: readonly string[]
}): Promise<{ realFile: string; isFork: boolean } | null> {
  const { parentFile, platform, knownSessionFile, asyncId, childId, childRunId, segments } = options
  const parentBase =
    parentFile && parentFile.endsWith('.jsonl') ? parentFile.slice(0, -'.jsonl'.length) : null
  const roots = [...new Set([...options.trustedRoots, ...(parentBase ? [parentBase] : [])])]

  const check = async (
    candidate: string,
  ): Promise<{ realFile: string; isFork: boolean } | null> => {
    const validated = await validateSubagentSessionFile(candidate, roots, platform, parentFile)
    if (!validated) return null
    const normalized = validated.realFile.replaceAll('\\', '/')
    const isFork = normalized.includes('/forks/')
    return { realFile: validated.realFile, isFork }
  }

  const checkRunDir = async (
    runDir: string,
  ): Promise<{ realFile: string; isFork: boolean } | null> => {
    const direct = path.join(runDir, 'run-0', 'session.jsonl')
    const hit = await check(direct)
    if (hit) return hit

    // Check additional `run-*` subdirs or direct `.jsonl` files.
    const dirEntries = await readdir(runDir, { withFileTypes: true }).catch(() => [])
    for (const entry of dirEntries) {
      if (entry.isDirectory() && entry.name.startsWith('run-') && entry.name !== 'run-0') {
        const subHit = await check(path.join(runDir, entry.name, 'session.jsonl'))
        if (subHit) return subHit
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const fileHit = await check(path.join(runDir, entry.name))
        if (fileHit) return fileHit
      }
    }
    return null
  }

  const checkForksDir = async (
    forksDir: string,
    ids: readonly string[],
  ): Promise<{ realFile: string; isFork: boolean } | null> => {
    for (const id of ids) {
      for (const file of await listJsonlInDir(path.join(forksDir, id))) {
        const hit = await check(file)
        if (hit) return { realFile: hit.realFile, isFork: true }
      }
    }

    const forkEntries = await readdir(forksDir, { withFileTypes: true }).catch(() => [])
    for (const entry of forkEntries) {
      if (!entry.isDirectory()) continue
      if (!ids.some((id) => entry.name === id || entry.name.includes(id))) continue
      for (const file of await listJsonlInDir(path.join(forksDir, entry.name))) {
        const hit = await check(file)
        if (hit) return { realFile: hit.realFile, isFork: true }
      }
    }
    return null
  }

  // 1. Explicit session path recorded by `subagent-notify` or tool details.
  if (knownSessionFile) {
    const hit = await check(knownSessionFile)
    if (hit) return hit
  }

  if (!parentBase) return null

  // For nested subagents (`childId` set), prioritize nested paths and the child's own run IDs and
  // never fall back to the outer task's `asyncId` directory, which holds the outer transcript.
  if (childId) {
    const childIds = [...new Set([childRunId, childId].filter((id): id is string => Boolean(id)))]
    const nestedDirs = new Set<string>()
    if (segments && segments.length > 2) {
      nestedDirs.add(path.join(parentBase, ...segments))
    }
    for (const id of childIds) {
      nestedDirs.add(path.join(parentBase, asyncId, id))
    }

    // 2a. Nested fresh layout: `<parentBase>/<asyncId>/<childId>/run-0/session.jsonl` (and `run-*`).
    for (const dir of nestedDirs) {
      const hit = await checkRunDir(dir)
      if (hit) return hit
    }

    // 2b. Child's own run directory directly under `<parentBase>/<childRunId|childId>/...`.
    for (const id of childIds) {
      const hit = await checkRunDir(path.join(parentBase, id))
      if (hit) return hit
    }

    // 3. Fork layout matching only the child's own IDs.
    const nestedForkHit = await checkForksDir(path.join(parentBase, asyncId, 'forks'), childIds)
    if (nestedForkHit) return nestedForkHit
    return checkForksDir(path.join(parentBase, 'forks'), childIds)
  }

  const runIds = [...new Set([childRunId, asyncId].filter((id): id is string => Boolean(id)))]

  // 2. Fresh subagent deterministic layout: `<parentBase>/<id>/run-0/session.jsonl` (and `run-*`).
  for (const id of runIds) {
    const hit = await checkRunDir(path.join(parentBase, id))
    if (hit) return hit
  }

  // 3. Fork subagent deterministic layout: `<parentBase>/forks/<runDirName>/*.jsonl`.
  return checkForksDir(path.join(parentBase, 'forks'), runIds)
}

function isSubagentInstructionEntry(entry: PiEntry): boolean {
  if (entry.type !== 'message' || !entry.message) return false
  const msg = entry.message as unknown as Record<string, unknown>
  if (entry.message.role === 'system') {
    const sections = asRecord(msg.sections)
    if (sections && 'subagent_instructions' in sections) return true
  }
  const text = blockText(entry.message.content)
  return text.includes('<subagent_instructions>')
}

function stripSubagentSessionInfo(entries: readonly PiEntry[]): PiEntry[] {
  return entries.filter((entry) => entry.type !== 'session_info')
}

/**
 * Deduplicates the inherited parent-session prefix copied into a `context: "fork"` subagent's
 * `.jsonl` file (which preserves the parent's `entry.id` values to reuse prompt cache), strips
 * internal `session_info` entries, and returns only the entries produced for and by the subagent.
 */
export function filterForkedSubagentEntries(
  entries: readonly PiEntry[],
  parentEntryIds: ReadonlySet<string>,
  isForkHint = false,
): { entries: PiEntry[]; skippedParentCount: number } {
  if (entries.length === 0) return { entries: [], skippedParentCount: 0 }

  // 1. Authoritative: skip leading entries whose `entry.id` exists in the parent session.
  if (parentEntryIds.size > 0) {
    let split = 0
    while (split < entries.length && parentEntryIds.has(entries[split]!.id)) {
      split++
    }
    if (split > 0) {
      return { entries: stripSubagentSessionInfo(entries.slice(split)), skippedParentCount: split }
    }
  }

  // 2. Fallback when parent entry IDs are unavailable: locate the injected subagent instruction
  // block (`role: "system"` with `sections.subagent_instructions` or `<subagent_instructions>`).
  if (isForkHint || entries.some(isSubagentInstructionEntry)) {
    const markerIdx = entries.findIndex(isSubagentInstructionEntry)
    if (markerIdx > 0) {
      return {
        entries: stripSubagentSessionInfo(entries.slice(markerIdx)),
        skippedParentCount: markerIdx,
      }
    }
  }

  return { entries: stripSubagentSessionInfo(entries), skippedParentCount: 0 }
}

/** Extracts the active branch of a local subagent `.jsonl` and strips any forked parent prefix. */
export function prepareSubagentBranchEntries(
  entries: readonly PiEntry[],
  leafId: string | null,
  parentEntryIds: ReadonlySet<string>,
  isForkHint = false,
): { entries: PiEntry[]; skippedParentCount: number; model: string | null } {
  const branch = activeBranch(entries, leafId)
  const { entries: own, skippedParentCount } = filterForkedSubagentEntries(
    branch,
    parentEntryIds,
    isForkHint,
  )
  const model = extractModelFromEntries(own) ?? extractModelFromEntries(branch)
  return { entries: own, skippedParentCount, model }
}

/**
 * Summarizes cumulative token/cost usage across a Pi subagent's active branch entries (after fork
 * prefix deduplication) without building thread entries in memory.
 */
export function summarizeSubagentUsage(
  entries: readonly PiEntry[],
  fallbackModel?: string | null,
): SessionUsage | null {
  const accumulator = new PiStoredUsageAccumulator(fallbackModel)
  for (const entry of entries) {
    accumulator.observeEntry(entry)
  }
  return accumulator.usage(0)
}

/** Reads the latest provider/model (and thinking level) declared in a list of Pi entries. */
export function extractModelFromEntries(entries: readonly PiEntry[]): string | null {
  let model: string | undefined
  let thinking: string | undefined
  for (const entry of entries) {
    const rec = entry as unknown as Record<string, unknown>
    if (entry.type === 'model_change') {
      const provider = asNonEmptyString(rec.provider)
      const modelId = asNonEmptyString(rec.modelId)
      if (provider && modelId) model = `${provider}/${modelId}`
      else if (modelId) model = modelId
    } else if (entry.type === 'thinking_level_change') {
      const level = asNonEmptyString(rec.thinkingLevel)
      if (level) thinking = level
    } else if (entry.type === 'message' && entry.message?.role === 'assistant') {
      if (entry.message.provider && entry.message.model) {
        model = `${entry.message.provider}/${entry.message.model}`
      } else if (entry.message.model) {
        model = entry.message.model
      }
    }
  }
  return formatSubagentModel(model, thinking)
}

/** Builds a safe `/subagents-inspect-rpc` command line, or null if any token is unsafe. */
export function buildInspectRpcCommand(
  requestId: string,
  asyncId: string,
  childId?: string,
  lines = 200,
): string | null {
  if (!SAFE_RPC_TOKEN.test(requestId) || !SAFE_RPC_TOKEN.test(asyncId)) return null
  if (childId !== undefined && !SAFE_RPC_TOKEN.test(childId)) return null
  const clampedLines = Math.max(1, Math.min(200, Math.floor(lines)))
  return childId !== undefined
    ? `${SUBAGENT_INSPECT_COMMAND} ${requestId} ${asyncId} ${childId} --lines ${clampedLines}`
    : `${SUBAGENT_INSPECT_COMMAND} ${requestId} ${asyncId} --lines ${clampedLines}`
}

/** Produces a `session.update` patch setting `SubagentInfo.model` on the subagent's own session. */
export function subagentModelPatch(ctx: MapperContext, model: string): MapperOutput {
  const info = ctx.thread.session.subagent
  if (!info || info.model === model) return { patches: [], effects: [] }
  return {
    patches: [{ op: 'session.update', changes: { subagent: { ...info, model } } }],
    effects: [],
  }
}

/**
 * Replaces a previously persisted machine-generated `subagent-<agent>-<uuid>` title with a clean
 * fallback title from the registry or parent transcript.
 */
export function subagentTitleRepairPatch(
  ctx: MapperContext,
  fallbackTitle: string | null | undefined,
): MapperOutput {
  if (!isMachineSubagentTitle(ctx.thread.session.title)) return { patches: [], effects: [] }
  const clean = fallbackTitle?.trim()
  if (!clean || isMachineSubagentTitle(clean)) return { patches: [], effects: [] }
  return {
    patches: [{ op: 'session.update', changes: { title: clean } }],
    effects: [],
  }
}

/** Emits an idempotent fallback notice entry when subagent details cannot be retrieved. */
export function subagentFallbackNoticeOutput(
  ctx: MapperContext,
  subagentId: string,
  title: string,
  description: string,
): MapperOutput {
  const out: MapperOutput = { patches: [], effects: [] }
  const id = `pi-subagent-notice:${subagentId}`
  const existing = ctx.thread.byId[id]
  if (existing?.kind === 'notice') {
    if (existing.title !== title || existing.description !== description) {
      out.patches.push({ op: 'entry.update', id, changes: { title, description } })
    }
    return out
  }
  addEntry(ctx, out, {
    kind: 'notice',
    id,
    severity: 'info',
    title,
    description,
  })
  return out
}

function upsertEntry(ctx: MapperContext, out: MapperOutput, entry: ThreadEntry): void {
  const existing = ctx.thread.byId[entry.id]
  if (!existing) {
    addEntry(ctx, out, entry)
    return
  }
  if (existing.kind !== entry.kind) return
  if (existing.kind === 'agent' && entry.kind === 'agent') {
    if (existing.markdown !== entry.markdown) {
      out.patches.push({ op: 'entry.update', id: entry.id, changes: { markdown: entry.markdown } })
    }
  } else if (existing.kind === 'tool' && entry.kind === 'tool') {
    out.patches.push({
      op: 'entry.update',
      id: entry.id,
      changes: {
        title: entry.title,
        status: entry.status,
        content: entry.content,
        ...(entry.rawInput !== undefined ? { rawInput: entry.rawInput } : {}),
      },
    })
  } else if (existing.kind === 'notice' && entry.kind === 'notice') {
    if (existing.title !== entry.title || existing.description !== entry.description) {
      out.patches.push({
        op: 'entry.update',
        id: entry.id,
        changes: { title: entry.title, description: entry.description },
      })
    }
  }
}

const WORKFLOW_SUMMARY_HEAD =
  /^Workflow\b[^\n]*(?:\bchild runs?\b|\bchild run\(s\)|\b(?:completed|failed|stopped|canceled|cancelled|aborted|paused|partial|finished|ended|succeeded)\b)/i
const WORKFLOW_RETURN_LABEL = /(?:[ \t]+|\n+[ \t]*)Return:\s*(?=[{[])/
const WORKFLOW_TRAILING_SECTION = /^\s+(?:Emitted|Trace):/i

function fencedJson(value: unknown): string {
  const body = JSON.stringify(value, null, 2)
  let fence = '```'
  for (const [run] of body.matchAll(/`{3,}/g)) {
    while (run.length >= fence.length) fence += '`'
  }
  return `${fence}json\n${body}\n${fence}`
}

/** Scans from an opening `{` or `[` to the exclusive index past its matching closing token. */
function scanJsonValueEnd(text: string, start: number): number {
  const open = text[start]
  if (open !== '{' && open !== '[') return -1
  const stack: string[] = []
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      stack.push('}')
    } else if (ch === '[') {
      stack.push(']')
    } else if (ch === '}' || ch === ']') {
      if (stack.length === 0 || stack.pop() !== ch) return -1
      if (stack.length === 0) return i + 1
    }
  }
  return -1
}

/**
 * Formats raw JSON payloads in `InspectReply.finalOutput` as pretty-printed fenced `json` code
 * blocks (both standalone JSON objects/arrays and `pi-subagents` workflow `Return: <JSON>`
 * summaries), falling back to the original LF-normalized text when parsing fails or for ordinary
 * Markdown.
 */
export function formatInspectFinalOutput(raw: string): string {
  const text = toLf(raw)
  const trimmed = text.trim()
  if (trimmed === '') return text

  // 1. Standalone JSON object or array.
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'object' && parsed !== null) {
        return fencedJson(parsed)
      }
    } catch {
      return text
    }
  }

  // 2. `pi-subagents` workflow summary (`Workflow ... Return: <JSON>` + optional `Emitted:` / `Trace:`).
  if (!WORKFLOW_SUMMARY_HEAD.test(trimmed)) return text
  const match = WORKFLOW_RETURN_LABEL.exec(trimmed)
  if (!match || match.index === undefined) return text
  const prefix = trimmed.slice(0, match.index).trim()
  if (prefix === '' || prefix.includes('```')) return text

  const jsonStart = match.index + match[0].length
  const jsonEnd = scanJsonValueEnd(trimmed, jsonStart)
  if (jsonEnd === -1) return text

  const rest = trimmed.slice(jsonEnd)
  if (rest.trim() !== '' && !WORKFLOW_TRAILING_SECTION.test(rest)) return text

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd))
  } catch {
    return text
  }
  if (typeof parsed !== 'object' || parsed === null) return text

  const parts = [prefix, 'Return:', fencedJson(parsed)]
  const tail = rest.trim()
  if (tail !== '') parts.push(tail)
  return parts.join('\n\n')
}

/**
 * Maps an `InspectReply` v1 payload from `/subagents-inspect-rpc` into idempotent Kettu thread
 * entries so remote/external-CLI subagents render cleanly and can refresh without duplication.
 */
export function mapInspectReplyToOutput(
  ctx: MapperContext,
  subagentId: string,
  reply: InspectReply,
): { output: MapperOutput; model: string | null } {
  const out: MapperOutput = { patches: [], effects: [] }
  const model = reply.resolvedModel?.model
    ? reply.resolvedModel.provider
      ? `${reply.resolvedModel.provider}/${reply.resolvedModel.model}`
      : reply.resolvedModel.model
    : null

  if (model) {
    const info = ctx.thread.session.subagent
    if (info && info.model !== model) {
      out.patches.push({ op: 'session.update', changes: { subagent: { ...info, model } } })
    }
  }

  if (reply.error) {
    upsertEntry(ctx, out, {
      kind: 'notice',
      id: `pi-inspect-err:${subagentId}`,
      severity: 'warning',
      title: reply.label
        ? `${reply.label} (${reply.error.code})`
        : `Subagent details (${reply.error.code})`,
      description: reply.error.message,
    })
    return { output: out, model }
  }

  const firstUserText = reply.messages.find((m) => m.kind === 'text' && m.role === 'user')?.text
  if (reply.task && reply.task.trim() !== '' && reply.task.trim() !== firstUserText?.trim()) {
    upsertEntry(ctx, out, {
      kind: 'user',
      id: `pi-inspect-task:${subagentId}`,
      content: [{ type: 'text', text: toLf(reply.task) }],
    })
  }

  let lastToolEntry: ToolEntry | null = null
  let lastToolAddedInBatch = false
  let lastAgentText = ''
  reply.messages.forEach((msg, index) => {
    const text = toLf(msg.text)
    if (msg.kind === 'text') {
      lastToolEntry = null
      lastToolAddedInBatch = false
      if (text.trim() === '') return
      if (msg.role === 'user') {
        upsertEntry(ctx, out, {
          kind: 'user',
          id: `pi-inspect-m:${subagentId}:${index}`,
          content: [{ type: 'text', text }],
        })
      } else {
        lastAgentText = text.trim()
        upsertEntry(ctx, out, {
          kind: 'agent',
          id: `pi-inspect-m:${subagentId}:${index}`,
          markdown: text,
          attachments: [],
          streaming: false,
        })
      }
      return
    }
    if (msg.kind === 'toolCall') {
      const id = `pi-inspect-t:${subagentId}:${index}`
      const entry: ToolEntry = {
        kind: 'tool',
        id,
        title: msg.name ?? 'Tool',
        toolKind: 'other',
        status: 'completed',
        content: [],
        locations: [],
        permission: null,
        permissionResult: null,
        ...(text.trim() !== '' ? { rawInput: text } : {}),
      }
      lastToolAddedInBatch = !ctx.thread.byId[id]
      lastToolEntry = entry
      upsertEntry(ctx, out, entry)
      return
    }
    if (msg.kind === 'toolResult') {
      const status = msg.isError === true ? 'failed' : 'completed'
      const content =
        text.trim() !== '' ? [{ type: 'markdown' as const, markdown: cutToolOutput(text) }] : []
      if (lastToolEntry && (!msg.name || lastToolEntry.title === msg.name)) {
        lastToolEntry.status = status
        lastToolEntry.content = content
        if (!lastToolAddedInBatch) {
          upsertEntry(ctx, out, lastToolEntry)
        }
        lastToolEntry = null
        lastToolAddedInBatch = false
      } else {
        upsertEntry(ctx, out, {
          kind: 'tool',
          id: `pi-inspect-t:${subagentId}:${index}`,
          title: msg.name ?? 'Tool result',
          toolKind: 'other',
          status,
          content,
          locations: [],
          permission: null,
          permissionResult: null,
        })
      }
    }
  })

  if (
    reply.finalOutput &&
    reply.finalOutput.trim() !== '' &&
    toLf(reply.finalOutput).trim() !== lastAgentText
  ) {
    upsertEntry(ctx, out, {
      kind: 'agent',
      id: `pi-inspect-final:${subagentId}`,
      markdown: formatInspectFinalOutput(reply.finalOutput),
      attachments: [],
      streaming: false,
    })
  }

  if (reply.truncated) {
    const parts: string[] = []
    if (reply.truncatedDetails?.messages) {
      const count = reply.truncatedDetails.messages
      parts.push(`${count} earlier ${count === 1 ? 'message' : 'messages'} omitted`)
    }
    if (reply.truncatedDetails?.task) parts.push('task prompt truncated')
    if (reply.truncatedDetails?.finalOutput) parts.push('final output truncated')
    const description =
      parts.length > 0
        ? `Earlier subagent output was truncated to stay within the inspect limit (${parts.join(', ')}).`
        : 'Earlier subagent messages were omitted to stay within the inspect limit.'
    upsertEntry(ctx, out, {
      kind: 'notice',
      id: `pi-inspect-trunc:${subagentId}`,
      severity: 'info',
      title: 'Output truncated',
      description,
    })
  }

  return { output: out, model }
}
