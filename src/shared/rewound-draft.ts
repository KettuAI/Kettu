// Lossless round-trip encoding for composer-only draft metadata stashed inside `sessions.rewind`
// and restored by `sessions.putBack` (inline passage quotes, inline agent/model and Bot session
// chips, and manual delegation target) without changing the host `UserContent[]` wire contract.

import { isSessionMentionRef, type SessionMentionRef } from './bot-session-mentions'
import { isHostMentionRef, referencedHostMentions, type HostMentionRef } from './host-mentions'
import { isModelMentionRef, referencedModelMentions, type ModelMentionRef } from './model-mentions'
import {
  isDelegateTarget,
  isDraftQuote,
  quoteSource,
  referencedDraftQuotes,
  referencedDraftSessionMentions,
  type DelegateTarget,
  type DraftQuote,
} from './prompt-stash'

const OPEN_TAG = '<kettu-rewound-draft>'
const CLOSE_TAG = '</kettu-rewound-draft>'

/** Composer-only draft metadata preserved across an Edit-from-here -> Put-back round trip. */
export interface RewoundDraftMetadata {
  quotes: readonly DraftQuote[]
  modelMentions: readonly ModelMentionRef[]
  hostMentions: readonly HostMentionRef[]
  sessionMentions: readonly SessionMentionRef[]
  delegateTarget: DelegateTarget | null
}

export interface ParsedRewoundDraftMetadata extends RewoundDraftMetadata {
  /** Draft prompt text with the trailing rewound metadata block removed. */
  text: string
}

interface SerializedRewoundDraftMetadata {
  v: 1
  quotes?: DraftQuote[]
  modelMentions?: ModelMentionRef[]
  hostMentions?: HostMentionRef[]
  sessionMentions?: SessionMentionRef[]
  delegateTarget?: DelegateTarget
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function normalizeLineBreaks(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
}

function cloneDraftQuote(quote: DraftQuote): DraftQuote {
  return { id: quote.id, text: normalizeLineBreaks(quote.text), ...quoteSource(quote) }
}

function cloneModelMentionRef(ref: ModelMentionRef): ModelMentionRef {
  return {
    kind: 'model',
    id: ref.id,
    agentId: ref.agentId,
    agentName: ref.agentName,
    harnessId: ref.harnessId,
    modelId: ref.modelId,
    modelName: ref.modelName,
    ...(ref.effort !== undefined ? { effort: ref.effort } : {}),
    ...(ref.effortLabel !== undefined ? { effortLabel: ref.effortLabel } : {}),
    ...(ref.mode !== undefined ? { mode: ref.mode } : {}),
    ...(ref.modeLabel !== undefined ? { modeLabel: ref.modeLabel } : {}),
    ...(ref.providerId !== undefined ? { providerId: ref.providerId } : {}),
    ...(ref.providerName !== undefined ? { providerName: ref.providerName } : {}),
    ...(ref.hostId !== undefined ? { hostId: ref.hostId } : {}),
    ...(ref.clientHostId !== undefined ? { clientHostId: ref.clientHostId } : {}),
    ...(ref.hostName !== undefined ? { hostName: ref.hostName } : {}),
    ...(ref.hostPlatform !== undefined ? { hostPlatform: ref.hostPlatform } : {}),
  }
}

function cloneHostMentionRef(ref: HostMentionRef): HostMentionRef {
  return {
    kind: 'host',
    id: ref.id,
    hostId: ref.hostId,
    ...(ref.clientHostId !== undefined ? { clientHostId: ref.clientHostId } : {}),
    name: ref.name,
    platform: ref.platform,
    ...(ref.hostName !== undefined ? { hostName: ref.hostName } : {}),
    ...(ref.status !== undefined ? { status: ref.status } : {}),
  }
}

function cloneSessionMentionRef(ref: SessionMentionRef): SessionMentionRef {
  return {
    kind: 'session',
    id: ref.id,
    sessionId: ref.sessionId,
    hostId: ref.hostId,
    ...(ref.clientHostId !== undefined ? { clientHostId: ref.clientHostId } : {}),
    ...(ref.hostName !== undefined ? { hostName: ref.hostName } : {}),
    projectPath: ref.projectPath,
    projectName: ref.projectName,
    title: ref.title,
  }
}

function cloneDelegateTarget(target: DelegateTarget): DelegateTarget {
  return {
    agentId: target.agentId,
    name: target.name,
    ...(target.hostId !== undefined ? { hostId: target.hostId } : {}),
  }
}

/**
 * Appends a single-line `<kettu-rewound-draft>` metadata footer to `text` when the draft holds
 * referenced inline quotes, inline model/session chips, or a delegation target. Returns `text`
 * verbatim when none of those fields are present.
 *
 * Pass the raw composer text as `tokenSourceText` when `text` already has trailing serialized
 * blocks (such as browser annotations or attached artifacts) so only tokens present in the
 * user's draft text are retained.
 */
export function formatRewoundDraftMetadata(
  text: string,
  metadata: Partial<RewoundDraftMetadata>,
  tokenSourceText: string = text,
): string {
  const quotes = referencedDraftQuotes(
    tokenSourceText,
    (metadata.quotes ?? []).filter(isDraftQuote),
  ).map(cloneDraftQuote)
  const modelMentions = referencedModelMentions(
    tokenSourceText,
    (metadata.modelMentions ?? []).filter(isModelMentionRef),
  ).map(cloneModelMentionRef)
  const hostMentions = referencedHostMentions(
    tokenSourceText,
    (metadata.hostMentions ?? []).filter(isHostMentionRef),
  ).map(cloneHostMentionRef)
  const sessionMentions = referencedDraftSessionMentions(
    tokenSourceText,
    (metadata.sessionMentions ?? []).filter(isSessionMentionRef),
  ).map(cloneSessionMentionRef)
  const delegateTarget = isDelegateTarget(metadata.delegateTarget)
    ? cloneDelegateTarget(metadata.delegateTarget)
    : null

  if (
    quotes.length === 0 &&
    modelMentions.length === 0 &&
    hostMentions.length === 0 &&
    sessionMentions.length === 0 &&
    delegateTarget === null
  ) {
    return text
  }

  const payload: SerializedRewoundDraftMetadata = {
    v: 1,
    ...(quotes.length > 0 ? { quotes } : {}),
    ...(modelMentions.length > 0 ? { modelMentions } : {}),
    ...(hostMentions.length > 0 ? { hostMentions } : {}),
    ...(sessionMentions.length > 0 ? { sessionMentions } : {}),
    ...(delegateTarget !== null ? { delegateTarget } : {}),
  }
  const encoded = JSON.stringify(payload).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
  const marker = `${OPEN_TAG}${encoded}${CLOSE_TAG}`
  return text.length > 0 ? `${text}\n\n${marker}` : marker
}

/**
 * Parses and removes a trailing `<kettu-rewound-draft>` metadata footer produced by
 * `formatRewoundDraftMetadata`. Returns `null` when absent, malformed, or empty so ordinary text
 * is never altered.
 */
export function splitRewoundDraftMetadata(raw: string): ParsedRewoundDraftMetadata | null {
  const normalized = normalizeLineBreaks(raw)
  if (!normalized.endsWith(CLOSE_TAG)) return null

  const lastNewline = normalized.lastIndexOf('\n')
  const tailLine = normalized.slice(lastNewline + 1)
  if (!tailLine.startsWith(OPEN_TAG) || !tailLine.endsWith(CLOSE_TAG)) return null

  let body: string
  if (lastNewline < 0) {
    body = ''
  } else {
    if (lastNewline < 1 || normalized[lastNewline - 1] !== '\n') return null
    body = normalized.slice(0, lastNewline - 1)
  }

  const jsonText = tailLine.slice(OPEN_TAG.length, tailLine.length - CLOSE_TAG.length)
  if (!jsonText) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.v !== 1) return null

  if (parsed.quotes !== undefined && !Array.isArray(parsed.quotes)) return null
  if (parsed.modelMentions !== undefined && !Array.isArray(parsed.modelMentions)) return null
  if (parsed.hostMentions !== undefined && !Array.isArray(parsed.hostMentions)) return null
  if (parsed.sessionMentions !== undefined && !Array.isArray(parsed.sessionMentions)) return null
  if (
    parsed.delegateTarget !== undefined &&
    parsed.delegateTarget !== null &&
    !isDelegateTarget(parsed.delegateTarget)
  ) {
    return null
  }

  const quotes = Array.isArray(parsed.quotes)
    ? referencedDraftQuotes(body, parsed.quotes.filter(isDraftQuote)).map(cloneDraftQuote)
    : []
  const modelMentions = Array.isArray(parsed.modelMentions)
    ? referencedModelMentions(body, parsed.modelMentions.filter(isModelMentionRef)).map(
        cloneModelMentionRef,
      )
    : []
  const hostMentions = Array.isArray(parsed.hostMentions)
    ? referencedHostMentions(body, parsed.hostMentions.filter(isHostMentionRef)).map(
        cloneHostMentionRef,
      )
    : []
  const sessionMentions = Array.isArray(parsed.sessionMentions)
    ? referencedDraftSessionMentions(body, parsed.sessionMentions.filter(isSessionMentionRef)).map(
        cloneSessionMentionRef,
      )
    : []
  const delegateTarget = isDelegateTarget(parsed.delegateTarget)
    ? cloneDelegateTarget(parsed.delegateTarget)
    : null

  if (
    quotes.length === 0 &&
    modelMentions.length === 0 &&
    hostMentions.length === 0 &&
    sessionMentions.length === 0 &&
    delegateTarget === null
  ) {
    return null
  }

  return {
    text: body,
    quotes,
    modelMentions,
    hostMentions,
    sessionMentions,
    delegateTarget,
  }
}
