import {
  appendSessionMentionTokens,
  splitSessionMentionsPrompt,
  type SessionMentionRef,
} from '@shared/bot-session-mentions'
import type { BrowserElementAnnotation } from '@shared/browser'
import type { HostMentionRef } from '@shared/host-mentions'
import type { ModelMentionRef } from '@shared/model-mentions'
import { splitCardValuesPrompt } from '@shared/reply-cards'
import { stripLegacyBotContext } from '@shared/thread'
import {
  hydrateDraftArtifactAttachments,
  restoreDraftArtifactAttachments,
  setDraftArtifactAttachments,
  splitAttachedArtifactsPrompt,
  type AttachedArtifact,
} from '@renderer/features/session/composer/artifact-attachments'
import {
  hydrateDraftBrowserAnnotations,
  restoreDraftBrowserAnnotations,
  setDraftBrowserAnnotations,
  splitBrowserAnnotationsPrompt,
} from '@renderer/features/session/composer/browser-annotations'
import {
  hydrateDraftQuotes,
  setDraftQuotes,
} from '@renderer/features/session/composer/draft-quotes'
import {
  hydrateDraftHostMentions,
  restoreDraftHostMentions,
  setDraftHostMentions,
  splitEditableHostMentions,
} from '@renderer/features/session/composer/host-mentions'
import {
  hydrateDraftModelMentions,
  restoreDraftModelMentions,
  setDraftModelMentions,
  splitEditableModelMentions,
} from '@renderer/features/session/composer/model-mentions'
import {
  hydrateDraftSessionMentions,
  restoreDraftSessionMentions,
  restoreEditableSessionMentions,
  setDraftSessionMentions,
} from '@renderer/features/session/composer/session-mentions'

export interface RestorablePrompt {
  text: string
  artifacts: AttachedArtifact[]
  browserAnnotations: BrowserElementAnnotation[]
  sessionMentions: SessionMentionRef[]
  hostMentions: HostMentionRef[]
  modelMentions: ModelMentionRef[]
}

/**
 * Strips legacy bot context and trailing serialized reference blocks (artifacts, browser annotations,
 * sessions, computers, and models) back into plain user text plus structured chip metadata for composer restoration.
 */
export function splitRestorablePrompt(raw: string, hostId: string | null = null): RestorablePrompt {
  const cleaned = stripLegacyBotContext(raw)
  const parsedCardValues = splitCardValuesPrompt(cleaned)
  const afterCardValues = parsedCardValues ? parsedCardValues.text : cleaned
  const parsedArtifacts = splitAttachedArtifactsPrompt(afterCardValues)
  const afterArtifacts = parsedArtifacts ? parsedArtifacts.text : afterCardValues
  const parsedBrowser = splitBrowserAnnotationsPrompt(afterArtifacts)
  const afterBrowser = parsedBrowser ? parsedBrowser.text : afterArtifacts
  const parsedSessions = splitSessionMentionsPrompt(afterBrowser)
  const restoredSessions = parsedSessions
    ? restoreEditableSessionMentions(parsedSessions.text, parsedSessions.sessions, hostId)
    : null
  const afterSessions = restoredSessions ? restoredSessions.text : afterBrowser
  const parsedHosts = splitEditableHostMentions(afterSessions, hostId)
  const afterHosts = parsedHosts ? parsedHosts.text : afterSessions
  const parsedModels = splitEditableModelMentions(afterHosts, hostId)
  const text = appendSessionMentionTokens(
    parsedModels ? parsedModels.text : afterHosts,
    restoredSessions?.unplaced ?? [],
  )
  const artifacts = (parsedArtifacts?.artifacts ?? []).map((artifact) =>
    hostId && !artifact.hostId ? { ...artifact, hostId } : artifact,
  )
  return {
    text,
    artifacts,
    browserAnnotations: parsedBrowser?.annotations ?? [],
    sessionMentions: restoredSessions?.refs ?? [],
    hostMentions: parsedHosts?.hosts ?? [],
    modelMentions: parsedModels?.models ?? [],
  }
}

/** Hydrates persisted inline composer chip stores (quotes, sessions, computers, models) for `draft`. */
export function hydrateInlinePromptRefs(draft: string): void {
  hydrateDraftQuotes(draft)
  hydrateDraftSessionMentions(draft)
  hydrateDraftModelMentions(draft)
  hydrateDraftHostMentions(draft)
}

/** Restores parsed artifacts, browser annotations, and inline chip mentions into `draft`. */
export function restoreParsedPromptRefs(
  draft: string,
  parsed: Pick<
    RestorablePrompt,
    'artifacts' | 'browserAnnotations' | 'sessionMentions' | 'hostMentions' | 'modelMentions'
  >,
  options?: { hydrateFirst?: boolean; hydrateArtifactsAndBrowser?: boolean },
): void {
  if (parsed.artifacts.length > 0) {
    if (options?.hydrateArtifactsAndBrowser) hydrateDraftArtifactAttachments(draft)
    restoreDraftArtifactAttachments(draft, parsed.artifacts)
  }
  if (parsed.browserAnnotations.length > 0) {
    if (options?.hydrateArtifactsAndBrowser) hydrateDraftBrowserAnnotations(draft)
    restoreDraftBrowserAnnotations(draft, parsed.browserAnnotations)
  }
  if (parsed.sessionMentions.length > 0) {
    if (options?.hydrateFirst) hydrateDraftSessionMentions(draft)
    restoreDraftSessionMentions(draft, parsed.sessionMentions)
  }
  if (parsed.modelMentions.length > 0) {
    if (options?.hydrateFirst) hydrateDraftModelMentions(draft)
    restoreDraftModelMentions(draft, parsed.modelMentions)
  }
  if (parsed.hostMentions.length > 0) {
    if (options?.hydrateFirst) hydrateDraftHostMentions(draft)
    restoreDraftHostMentions(draft, parsed.hostMentions)
  }
}

/** Clears all auxiliary prompt chip/artifact/browser stores for `draft`. */
export function clearDraftPromptRefs(draft: string): void {
  setDraftArtifactAttachments(draft, [])
  setDraftBrowserAnnotations(draft, [])
  setDraftQuotes(draft, [])
  setDraftModelMentions(draft, [])
  setDraftHostMentions(draft, [])
  setDraftSessionMentions(draft, [])
}
