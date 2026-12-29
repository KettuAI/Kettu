// Shared types and pure helpers for inline `@` agent & model assignment chips:
// token encoding (`[[model:<id>]]`), 8-chip per-message cap, permission mode ceiling clamping,
// deduplicated keyword matching (1 row per `agent × model`), structured prompt serialization so
// the primary agent / Bot can invoke `start_session` with exact coordinates, and lossless
// round-trip splitting for sent-message inline chip rendering and cancel-restore.

import {
  harnessOf,
  isAgentId,
  isFullAccessMode,
  isUnrestrictedSandboxMode,
  type AgentId,
} from './agents'
import {
  toClientHostId,
  toComposerHostId,
  type ComposerHostPerspective,
} from './bot-session-mentions'
import { isHostPlatform } from './host-mentions'
import {
  effectiveModeOf,
  isPlanMode,
  isRankedHarness,
  permissionModeRank,
  resolveInheritedParentMode,
  type ModeRank,
} from './permission-modes'
import type { Platform } from './platform'
import type { ConfigOption } from './thread'

/** Maximum number of inline agent & model assignment chips allowed in a single message. */
export const MODEL_MENTION_LIMIT = 8

const TOKEN_ID_RE = /^[A-Za-z0-9_-]+$/
const MODEL_TOKEN_RE = /\[\[model:([A-Za-z0-9_-]+)\]\]/g

const SINGLE_HEADER =
  'Assigned target agent & model (invoke `start_session` with these exact parameters for the referenced task):'
const PLURAL_HEADER =
  'Assigned target agents & models (invoke `start_session` with these exact parameters for each referenced subtask):'
/** The lines a block of assigned agents and models starts with. */
export const MODEL_MENTION_HEADERS: readonly string[] = [SINGLE_HEADER, PLURAL_HEADER]

/**
 * An inline agent & model assignment reference stored in a composer draft (`[[model:<id>]]`)
 * and rendered as an interactive highlighted chip inside the editor and sent thread message.
 */
export interface ModelMentionRef {
  kind: 'model'
  /** Short draft-local token id referenced by `[[model:<id>]]`. */
  id: string
  /** Target agent id (profile or base harness id) passed to `start_session(agent)`. */
  agentId: AgentId
  /** Display name of the agent (always preserved on the chip). */
  agentName: string
  /** Underlying harness id for icon/capability lookup. */
  harnessId: string
  /** Target model id passed to `start_session(model)` (may be an encoded provider model choice). */
  modelId: string
  /** Human-readable model name shown on the chip. */
  modelName: string
  /** Selected thinking level / effort id passed to `start_session(effort)`. */
  effort?: string | null
  /** Human-readable thinking level label shown on the chip. */
  effortLabel?: string | null
  /** Selected permission mode id passed to `start_session(mode)`; omitted in Bot chats. */
  mode?: string | null
  /** Human-readable permission mode label shown on the chip tail; omitted in Bot chats. */
  modeLabel?: string | null
  /** Optional custom model API provider id when `modelId` targets a custom provider. */
  providerId?: string | null
  /** Optional custom model API provider display name. */
  providerName?: string | null
  /**
   * Optional target host id from the active composer's perspective when targeting another computer
   * (`null` or omitted means the active session/composer's own computer).
   */
  hostId?: string | null
  /** Client-perspective host id for UI lookups (agent icon, edit picker, mode popover). */
  clientHostId?: string | null
  /** Display name of the target computer when targeting another computer. */
  hostName?: string | null
  /** OS platform of the target computer when targeting another computer. */
  hostPlatform?: Platform | null
}

export interface MatchedModelMentionToken {
  from: number
  to: number
  model: ModelMentionRef
  label: string
}

export interface ModelMentionModeChoice {
  id: string
  name: string
}

/** Resolved permission mode list & ceiling info for one target agent. */
export interface TargetAgentModes {
  /** All modes offered by the target agent (for rendering disabled ceiling rows too). */
  allModes: readonly ModelMentionModeChoice[]
  /** Subset of modes permitted by the active session / New session ceiling. */
  allowedModes: readonly ModelMentionModeChoice[]
  /** Default inherited permission mode for this target agent. */
  inheritedMode: ModelMentionModeChoice | null
}

export interface DelegateModesHint {
  readonly modes: readonly ModelMentionModeChoice[]
  readonly inheritedMode: ModelMentionModeChoice | null
}

/**
 * Resolves a target agent's selectable permission modes and ceiling under parent-ceiling rules.
 * Prefers authoritative `sessions.delegateAgents` rows when available; otherwise derives the
 * exact same ceiling locally from cached `AgentOptions` + the current composer's active mode.
 */
export function resolveTargetAgentModes(input: {
  targetAgentId: AgentId
  targetConfig?: readonly ConfigOption[] | null
  delegateRow?: DelegateModesHint | null
  parentAgentId: AgentId | null
  parentConfig: readonly ConfigOption[] | null
}): TargetAgentModes {
  const { targetAgentId, targetConfig, delegateRow, parentAgentId, parentConfig } = input
  const targetHarness = harnessOf(targetAgentId)
  const modeOpt = targetConfig?.find(
    (o): o is ConfigOption & { type: 'select'; choices: NonNullable<ConfigOption['choices']> } =>
      o.category === 'mode' && o.type === 'select' && Array.isArray(o.choices),
  )
  // Ranked harnesses never allow starting a child session in a plan mode (matching `startableModes`).
  const allFromOptions: ModelMentionModeChoice[] = (modeOpt?.choices ?? [])
    .filter((c) => !(isRankedHarness(targetHarness) && isPlanMode(targetHarness, c.value)))
    .map((c) => ({
      id: c.value,
      name: c.name,
    }))

  if (delegateRow && delegateRow.modes.length > 0) {
    const allowedModes = delegateRow.modes.map((m) => ({ id: m.id, name: m.name }))
    const inheritedMode = delegateRow.inheritedMode
      ? { id: delegateRow.inheritedMode.id, name: delegateRow.inheritedMode.name }
      : (allowedModes[0] ?? null)
    const allModes = allFromOptions.length > 0 ? allFromOptions : allowedModes
    return { allModes, allowedModes, inheritedMode }
  }

  if (allFromOptions.length === 0) {
    return { allModes: [], allowedModes: [], inheritedMode: null }
  }

  let ceilingRank: ModeRank | null = null
  const parentMode =
    parentAgentId && parentConfig && parentConfig.length > 0
      ? effectiveModeOf(parentAgentId, parentConfig)
      : null
  if (parentAgentId && parentMode) {
    const parentHarness = harnessOf(parentAgentId)
    if (isRankedHarness(parentHarness)) {
      ceilingRank = parentMode.planning
        ? 1
        : (permissionModeRank(parentHarness, parentMode.value) ?? 1)
    }
  }

  const allowedModes = allFromOptions.filter((choice) => {
    if (ceilingRank === null) return true
    if (!isRankedHarness(targetHarness)) {
      return ceilingRank >= 4 || !isFullAccessMode(choice.id, targetAgentId)
    }
    if (isUnrestrictedSandboxMode(choice.id)) {
      return ceilingRank >= 4 || parentMode?.value === choice.id
    }
    const rank = permissionModeRank(targetHarness, choice.id)
    if (rank === null) return !isFullAccessMode(choice.id, targetAgentId)
    return rank <= ceilingRank
  })

  const inheritedRaw =
    parentAgentId && parentConfig && parentConfig.length > 0
      ? resolveInheritedParentMode({
          parentAgentId,
          parentConfig,
          targetAgentId,
          targetConfig: targetConfig ?? undefined,
          allowFullAccess: ceilingRank === null || ceilingRank >= 4,
        })
      : null

  const inheritedChoice = inheritedRaw
    ? (allowedModes.find((m) => m.id === inheritedRaw.value) ?? null)
    : null
  const optValue = modeOpt?.value !== undefined ? String(modeOpt.value) : null
  const optChoice = optValue ? (allowedModes.find((m) => m.id === optValue) ?? null) : null
  const defaultChoice = inheritedChoice ?? optChoice ?? allowedModes[0] ?? null

  return {
    allModes: allFromOptions,
    allowedModes: allowedModes.length > 0 ? allowedModes : allFromOptions,
    inheritedMode: defaultChoice,
  }
}

export interface ModelMentionCandidate {
  agentId: AgentId
  agentName: string
  harnessId: string
  harnessName: string
  modelId: string
  modelName: string
  defaultEffort?: string | null
  defaultEffortLabel?: string | null
  providerId?: string | null
  providerName?: string | null
  /** Optional search aliases (e.g., short names, description keywords). */
  aliases?: readonly string[]
  /** Whether the agent is ready to run (non-ready agents remain searchable or filtered by caller). */
  ready?: boolean
}

export interface MatchedModelMentionCandidate extends ModelMentionCandidate {
  /** True when another visible candidate shares the same `modelName`, prompting source disambiguation. */
  disambiguate: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isOptionalStringOrNull(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string'
}

function singleLineText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function sanitizeCodeValue(raw: string): string {
  return singleLineText(raw).replace(/`/g, "'")
}

function sanitizeMarkerPart(raw: string): string {
  return singleLineText(raw).replace(/[[\]]/g, '').replace(/`/g, "'")
}

export function isModelMentionRef(value: unknown): value is ModelMentionRef {
  return (
    isRecord(value) &&
    value.kind === 'model' &&
    typeof value.id === 'string' &&
    TOKEN_ID_RE.test(value.id) &&
    isAgentId(value.agentId) &&
    typeof value.agentName === 'string' &&
    value.agentName.trim().length > 0 &&
    typeof value.harnessId === 'string' &&
    value.harnessId.trim().length > 0 &&
    typeof value.modelId === 'string' &&
    value.modelId.trim().length > 0 &&
    typeof value.modelName === 'string' &&
    value.modelName.trim().length > 0 &&
    isOptionalStringOrNull(value.effort) &&
    isOptionalStringOrNull(value.effortLabel) &&
    isOptionalStringOrNull(value.mode) &&
    isOptionalStringOrNull(value.modeLabel) &&
    isOptionalStringOrNull(value.providerId) &&
    isOptionalStringOrNull(value.providerName) &&
    isOptionalStringOrNull(value.hostId) &&
    isOptionalStringOrNull(value.clientHostId) &&
    isOptionalStringOrNull(value.hostName) &&
    (value.hostPlatform === undefined ||
      value.hostPlatform === null ||
      isHostPlatform(value.hostPlatform))
  )
}

/** Encodes a draft-local model mention id as its inline editor token. */
export function modelMentionToken(id: string): string {
  return `[[model:${id}]]`
}

/** Human-readable inline label for a model chip (always preserves agent name and remote host when set). */
export function formatModelMentionLabel(
  ref: Pick<
    ModelMentionRef,
    'agentName' | 'modelName' | 'effort' | 'effortLabel' | 'mode' | 'modeLabel' | 'hostName'
  >,
  options?: { includeMode?: boolean },
): string {
  const host = ref.hostName ? sanitizeMarkerPart(ref.hostName) : ''
  const agent = sanitizeMarkerPart(ref.agentName)
  const model = sanitizeMarkerPart(ref.modelName)
  const effort = sanitizeMarkerPart(ref.effortLabel || ref.effort || '')
  const mode =
    options?.includeMode !== false ? sanitizeMarkerPart(ref.modeLabel || ref.mode || '') : ''
  const modelWithEffort = effort ? `${model} ${effort}` : model
  const agentAndModel = agent ? `${agent} · ${modelWithEffort}` : modelWithEffort
  const head = host ? `${host} · ${agentAndModel}` : agentAndModel
  return mode ? `${head} · ${mode}` : head
}

/** Inline marker written into serialized prompts for `[[model:<id>]]`. */
export function formatModelMentionInlineMarker(
  ref: Pick<
    ModelMentionRef,
    'agentName' | 'modelName' | 'effort' | 'effortLabel' | 'mode' | 'modeLabel' | 'hostName'
  >,
  options?: { includeMode?: boolean },
): string {
  return `[@${formatModelMentionLabel(ref, options)}]`
}

/** Finds every resolved inline model assignment token in `text`, in order. */
export function findModelMentionTokens(
  text: string,
  resolve: (id: string) => ModelMentionRef | null,
): MatchedModelMentionToken[] {
  if (!text.includes('[[model:')) return []
  const matches: MatchedModelMentionToken[] = []
  MODEL_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(MODEL_TOKEN_RE)) {
    const id = match[1]!
    const model = resolve(id)
    if (!model) continue
    matches.push({
      from: match.index,
      to: match.index + match[0].length,
      model,
      label: formatModelMentionLabel(model, { includeMode: false }),
    })
  }
  return matches
}

/**
 * Counts how many active inline model assignment chip occurrences appear in `text`.
 * Enforces the per-message limit (`MODEL_MENTION_LIMIT = 8`) across all chips in the message.
 */
export function countModelMentionTokens(
  text: string,
  resolve?: (id: string) => ModelMentionRef | null,
): number {
  if (!text.includes('[[model:')) return 0
  let count = 0
  MODEL_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(MODEL_TOKEN_RE)) {
    if (!resolve || resolve(match[1]!) !== null) count++
  }
  return count
}

/**
 * Deduplicated list of draft `ModelMentionRef` items referenced by `[[model:<id>]]` tokens in
 * `text`, in order of appearance, bounded by `MODEL_MENTION_LIMIT`.
 */
export function referencedModelMentions(
  text: string,
  refs: readonly ModelMentionRef[],
): ModelMentionRef[] {
  if (refs.length === 0 || !text.includes('[[model:')) return []
  const byId = new Map<string, ModelMentionRef>()
  for (const ref of refs) {
    if (!byId.has(ref.id)) byId.set(ref.id, ref)
  }
  const seen = new Set<string>()
  const out: ModelMentionRef[] = []
  MODEL_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(MODEL_TOKEN_RE)) {
    const id = match[1]!
    if (seen.has(id)) continue
    const ref = byId.get(id)
    if (!ref) continue
    seen.add(id)
    out.push(ref)
    if (out.length >= MODEL_MENTION_LIMIT) break
  }
  return out
}

/**
 * Clamps a requested permission mode against the session's allowed modes ceiling.
 * If the requested mode is permitted, returns it; otherwise falls back to `inheritedMode`
 * (when allowed) or the first allowed mode. Returns `null` when `allowedModes` is empty.
 */
export function clampModelMentionMode(
  requestedMode: string | null | undefined,
  allowedModes: readonly ModelMentionModeChoice[],
  inheritedMode: ModelMentionModeChoice | null | undefined,
): ModelMentionModeChoice | null {
  if (allowedModes.length === 0) return null
  if (requestedMode) {
    const direct = allowedModes.find((m) => m.id === requestedMode)
    if (direct) return direct
  }
  if (inheritedMode) {
    const inherited = allowedModes.find((m) => m.id === inheritedMode.id)
    if (inherited) return inherited
  }
  return allowedModes[0] ?? null
}

function modelCoordKey(ref: ModelMentionRef, includeMode: boolean): string {
  return [
    ref.hostId ?? '',
    ref.agentId,
    ref.modelId,
    ref.effort ?? '',
    includeMode ? (ref.mode ?? '') : '',
    ref.providerId ?? '',
  ].join('\0')
}

function formatModelMentionLine(
  ref: ModelMentionRef,
  marker: string,
  includeMode: boolean,
): string {
  const fields: string[] = []
  if (ref.hostId && singleLineText(ref.hostId)) {
    fields.push(`\`host\`: \`${sanitizeCodeValue(ref.hostId)}\``)
  }
  fields.push(
    `\`agent\`: \`${sanitizeCodeValue(ref.agentId)}\``,
    `\`model\`: \`${sanitizeCodeValue(ref.modelId)}\``,
  )
  if (ref.effort && singleLineText(ref.effort)) {
    fields.push(`\`effort\`: \`${sanitizeCodeValue(ref.effort)}\``)
  }
  if (includeMode && ref.mode && singleLineText(ref.mode)) {
    fields.push(`\`mode\`: \`${sanitizeCodeValue(ref.mode)}\``)
  }
  fields.push(`\`agentName\`: \`${sanitizeCodeValue(ref.agentName)}\``)
  fields.push(`\`modelName\`: \`${sanitizeCodeValue(ref.modelName)}\``)
  fields.push(`\`harness\`: \`${sanitizeCodeValue(ref.harnessId)}\``)
  if (ref.effortLabel && singleLineText(ref.effortLabel)) {
    fields.push(`\`effortLabel\`: \`${sanitizeCodeValue(ref.effortLabel)}\``)
  }
  if (includeMode && ref.modeLabel && singleLineText(ref.modeLabel)) {
    fields.push(`\`modeLabel\`: \`${sanitizeCodeValue(ref.modeLabel)}\``)
  }
  if (ref.providerName && singleLineText(ref.providerName)) {
    fields.push(`\`provider\`: \`${sanitizeCodeValue(ref.providerName)}\``)
  }
  if (ref.hostId && ref.hostName && singleLineText(ref.hostName)) {
    fields.push(`\`hostName\`: \`${sanitizeCodeValue(ref.hostName)}\``)
  }
  if (ref.hostId && ref.hostPlatform && isHostPlatform(ref.hostPlatform)) {
    fields.push(`\`hostPlatform\`: \`${ref.hostPlatform}\``)
  }
  return `- ${marker} (${fields.join(', ')})`
}

/**
 * Expands inline `[[model:<id>]]` tokens into readable inline markers (`[@Agent · Model ...]`)
 * and appends a structured target-coordinate block so the primary agent / Bot can invoke
 * `start_session` with exact `agent`, `model`, `effort`, and optional `mode` parameters.
 */
export function serializeModelMentionsPrompt(
  text: string,
  refs: readonly ModelMentionRef[],
  options?: { includeMode?: boolean },
): string {
  if (refs.length === 0 || !text.includes('[[model:')) return text
  const includeMode = options?.includeMode !== false
  const byId = new Map(refs.map((ref) => [ref.id, ref]))
  const tokens = findModelMentionTokens(text, (id) => byId.get(id) ?? null)
  if (tokens.length === 0) return text

  // Assign a unique readable inline marker per distinct target tuple so multiple chips with
  // identical display labels but different backend ids never collide during round-trip parsing.
  const coordToMarker = new Map<string, string>()
  const usedMarkers = new Set<string>()
  const uniqueEntries: { ref: ModelMentionRef; marker: string }[] = []

  const markerFor = (ref: ModelMentionRef): string => {
    const key = modelCoordKey(ref, includeMode)
    const existing = coordToMarker.get(key)
    if (existing) return existing

    const baseLabel = formatModelMentionLabel(ref, { includeMode })
    let candidate = `[@${baseLabel}]`
    if (usedMarkers.has(candidate)) {
      let n = 2
      while (usedMarkers.has(`[@${baseLabel} #${n}]`)) n++
      candidate = `[@${baseLabel} #${n}]`
    }
    usedMarkers.add(candidate)
    coordToMarker.set(key, candidate)
    uniqueEntries.push({ ref, marker: candidate })
    return candidate
  }

  let cursor = 0
  let body = ''
  for (const token of tokens) {
    body += text.slice(cursor, token.from)
    body += markerFor(token.model)
    cursor = token.to
  }
  body += text.slice(cursor)

  const header = uniqueEntries.length === 1 ? SINGLE_HEADER : PLURAL_HEADER
  const block = [
    header,
    ...uniqueEntries.map(({ ref, marker }) => formatModelMentionLine(ref, marker, includeMode)),
  ].join('\n')
  const trimmedBody = body.trimEnd()
  return trimmedBody.trim().length > 0 ? `${trimmedBody}\n\n${block}` : block
}

export interface ParsedModelMentionsPrompt {
  /** Message body with inline markers restored to `[[model:<id>]]` tokens for chip rendering. */
  text: string
  /** Structured model assignments parsed from the trailing reference block. */
  models: ModelMentionRef[]
}

const MODEL_LINE_RE = /^- (\[@[^\]]+\]) \((.+)\)$/
const FIELD_RE = /`([A-Za-z]+)`:\s*`([^`]*)`/g

function parseModelMentionLine(
  line: string,
  id: string,
  perspective?: ComposerHostPerspective,
): { marker: string; ref: ModelMentionRef } | null {
  const match = MODEL_LINE_RE.exec(line)
  if (!match) return null
  const marker = match[1]!
  const body = match[2]!
  const fields = new Map<string, string>()
  let consumed = 0
  FIELD_RE.lastIndex = 0
  let fieldMatch: RegExpExecArray | null
  while ((fieldMatch = FIELD_RE.exec(body)) !== null) {
    const between = body.slice(consumed, fieldMatch.index)
    if (consumed > 0 && between !== ', ') return null
    if (consumed === 0 && between !== '') return null
    fields.set(fieldMatch[1]!, fieldMatch[2]!)
    consumed = fieldMatch.index + fieldMatch[0].length
  }
  if (consumed !== body.length) return null

  const agentId = fields.get('agent')
  const modelId = fields.get('model')
  if (!agentId || !isAgentId(agentId) || !modelId) return null

  const agentName = fields.get('agentName') || agentId
  const modelName = fields.get('modelName') || modelId
  const harnessId = fields.get('harness') || agentId.split('~')[0] || agentId
  const effort = fields.get('effort') ?? null
  const effortLabel = fields.get('effortLabel') ?? effort
  const mode = fields.get('mode') ?? null
  const modeLabel = fields.get('modeLabel') ?? mode
  const providerName = fields.get('provider') ?? null
  const hostId = fields.get('host') ?? null
  const hostName = fields.get('hostName') ?? null
  const rawHostPlatform = fields.get('hostPlatform')
  const hostPlatform =
    rawHostPlatform && isHostPlatform(rawHostPlatform) ? rawHostPlatform : undefined
  const clientHostId = hostId && perspective ? toClientHostId(hostId, perspective) : undefined

  return {
    marker,
    ref: {
      kind: 'model',
      id,
      agentId,
      agentName,
      harnessId,
      modelId,
      modelName,
      ...(effort ? { effort } : {}),
      ...(effortLabel ? { effortLabel } : {}),
      ...(mode ? { mode } : {}),
      ...(modeLabel ? { modeLabel } : {}),
      ...(providerName ? { providerName } : {}),
      ...(hostId ? { hostId } : {}),
      ...(clientHostId !== undefined ? { clientHostId } : {}),
      ...(hostName ? { hostName } : {}),
      ...(hostPlatform ? { hostPlatform } : {}),
    },
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Splits a prompt produced by `serializeModelMentionsPrompt` back into the user's message text
 * (with inline markers restored to `[[model:<id>]]` tokens so `SentText` renders them as inline
 * read-only chips) and the parsed `ModelMentionRef[]`. Returns null when the prompt does not end
 * with a valid assigned-model block. The ids are `idPrefix` and a number from 1, so text that joins
 * other chips needs a prefix of its own.
 */
export function splitModelMentionsPrompt(
  text: string,
  idPrefix = 'm',
  perspective?: ComposerHostPerspective,
): ParsedModelMentionsPrompt | null {
  const normalized = text.replace(/\r\n/g, '\n')
  const trimmedEnd = normalized.trimEnd()
  const lines = trimmedEnd.split('\n')

  let headerIndex = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (line === SINGLE_HEADER || line === PLURAL_HEADER) {
      headerIndex = i
      break
    }
  }
  if (headerIndex < 0) return null
  if (headerIndex > 0 && lines[headerIndex - 1] !== '') return null

  const itemLines = lines.slice(headerIndex + 1)
  if (itemLines.length === 0) return null

  const parsed: { marker: string; ref: ModelMentionRef }[] = []
  for (let i = 0; i < itemLines.length; i++) {
    const entry = parseModelMentionLine(itemLines[i]!, `${idPrefix}${i + 1}`, perspective)
    if (!entry) return null
    parsed.push(entry)
  }

  let body = lines.slice(0, headerIndex).join('\n').trimEnd()
  if (body.length > 0 && parsed.length > 0) {
    // Longest marker first prevents prefix collisions during replacement.
    const byMarker = new Map<string, string>()
    const markers = [...parsed]
      .sort((a, b) => b.marker.length - a.marker.length)
      .map((entry) => {
        byMarker.set(entry.marker, modelMentionToken(entry.ref.id))
        return escapeRegExp(entry.marker)
      })
    const markerRe = new RegExp(markers.join('|'), 'g')
    body = body.replace(markerRe, (hit) => byMarker.get(hit) ?? hit)
  }

  return {
    text: body,
    models: parsed.map((entry) => entry.ref),
  }
}

/**
 * Rebases draft `ModelMentionRef` target host fields when moving a draft from one composer host
 * perspective to another. Model chips without an explicit target host follow the new composer host
 * unchanged; explicit remote targets become local (omitted) when the draft moves to that computer.
 */
export function rebaseModelMentions(
  text: string,
  refs: readonly ModelMentionRef[],
  from: ComposerHostPerspective,
  to: ComposerHostPerspective,
): { text: string; refs: ModelMentionRef[] } {
  if (refs.length === 0) return { text, refs: [] }
  const rebased: ModelMentionRef[] = []
  const droppedIds = new Set<string>()
  for (const ref of refs) {
    if (!ref.hostId && ref.clientHostId === undefined) {
      rebased.push(ref)
      continue
    }
    const clientHostId =
      ref.clientHostId !== undefined ? ref.clientHostId : toClientHostId(ref.hostId ?? null, from)
    const nextHostId = toComposerHostId(clientHostId, to)
    if (nextHostId === undefined) {
      droppedIds.add(ref.id)
      continue
    }
    if (nextHostId === null) {
      const localRef: ModelMentionRef = { ...ref }
      delete localRef.hostId
      delete localRef.clientHostId
      delete localRef.hostName
      delete localRef.hostPlatform
      rebased.push(localRef)
    } else {
      rebased.push({
        ...ref,
        hostId: nextHostId,
        clientHostId,
      })
    }
  }
  if (droppedIds.size === 0) return { text, refs: rebased }
  const nextText = text.replace(MODEL_TOKEN_RE, (full, id: string) =>
    droppedIds.has(id) ? '' : full,
  )
  return { text: nextText, refs: rebased }
}

function foldSearch(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

function candidateMatchScore(candidate: ModelMentionCandidate, terms: readonly string[]): number {
  const fields = [
    { text: foldSearch(candidate.modelName), weight: 40 },
    { text: foldSearch(candidate.modelId), weight: 32 },
    { text: foldSearch(candidate.agentName), weight: 28 },
    { text: foldSearch(candidate.agentId), weight: 24 },
    { text: foldSearch(candidate.harnessName), weight: 20 },
    { text: foldSearch(candidate.providerName ?? ''), weight: 18 },
    ...(candidate.aliases ?? []).map((alias) => ({ text: foldSearch(alias), weight: 16 })),
  ].filter((field) => field.text.length > 0)

  let total = 0
  for (const term of terms) {
    let best = 0
    for (const field of fields) {
      if (field.text === term) {
        best = Math.max(best, field.weight + 30)
      } else if (field.text.startsWith(term)) {
        best = Math.max(best, field.weight + 16)
      } else if (field.text.includes(term)) {
        best = Math.max(best, field.weight)
      }
    }
    if (best === 0) return 0
    total += best
  }
  return total
}

/**
 * Matches non-empty `@query` keywords against enabled `agent × model` candidates.
 * Always deduplicates to 1 row per `(agentId, modelId)` (never expanding effort levels),
 * sorts by match quality, and flags colliding model names for source disambiguation.
 */
export function matchModelMentionCandidates(
  candidates: readonly ModelMentionCandidate[],
  query: string,
  limit = 12,
): MatchedModelMentionCandidate[] {
  const folded = foldSearch(query)
  if (!folded || limit <= 0) return []
  const terms = folded.split(/\s+/).filter(Boolean)
  if (terms.length === 0) return []

  const seenKeys = new Set<string>()
  const scored: { candidate: ModelMentionCandidate; score: number; index: number }[] = []

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!
    const key = `${candidate.agentId}\0${candidate.modelId}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)

    const score = candidateMatchScore(candidate, terms)
    if (score <= 0) continue
    scored.push({ candidate, score, index: i })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if ((b.candidate.ready !== false ? 1 : 0) !== (a.candidate.ready !== false ? 1 : 0)) {
      return (b.candidate.ready !== false ? 1 : 0) - (a.candidate.ready !== false ? 1 : 0)
    }
    return a.index - b.index
  })

  const sliced = scored.slice(0, limit).map((entry) => entry.candidate)
  const nameCounts = new Map<string, number>()
  for (const item of sliced) {
    const norm = foldSearch(item.modelName)
    nameCounts.set(norm, (nameCounts.get(norm) ?? 0) + 1)
  }

  return sliced.map((item) => ({
    ...item,
    disambiguate: (nameCounts.get(foldSearch(item.modelName)) ?? 0) > 1,
  }))
}
