import {
  appendSessionMentionTokens,
  splitSessionMentionsPrompt,
  type SessionMentionRef,
} from '@shared/bot-session-mentions'
import type { BrowserElementAnnotation } from '@shared/browser'
import type { ModelMentionRef } from '@shared/model-mentions'
import { stripLegacyBotContext } from '@shared/thread'
import {
  splitAttachedArtifactsPrompt,
  type AttachedArtifact,
} from '@renderer/features/session/composer/artifact-attachments'
import { splitBrowserAnnotationsPrompt } from '@renderer/features/session/composer/browser-annotations'
import { splitEditableModelMentions } from '@renderer/features/session/composer/model-mentions'
import { restoreEditableSessionMentions } from '@renderer/features/session/composer/session-mentions'

/**
 * Strips legacy bot context and trailing serialized reference blocks (artifacts, browser annotations,
 * sessions and models) back into plain user text plus structured chip metadata for composer restoration.
 */
export function splitRestorablePrompt(
  raw: string,
  hostId: string | null = null,
): {
  text: string
  artifacts: AttachedArtifact[]
  browserAnnotations: BrowserElementAnnotation[]
  sessionMentions: SessionMentionRef[]
  modelMentions: ModelMentionRef[]
} {
  const cleaned = stripLegacyBotContext(raw)
  const parsedArtifacts = splitAttachedArtifactsPrompt(cleaned)
  const afterArtifacts = parsedArtifacts ? parsedArtifacts.text : cleaned
  const parsedBrowser = splitBrowserAnnotationsPrompt(afterArtifacts)
  const afterBrowser = parsedBrowser ? parsedBrowser.text : afterArtifacts
  const parsedSessions = splitSessionMentionsPrompt(afterBrowser)
  const restoredSessions = parsedSessions
    ? restoreEditableSessionMentions(parsedSessions.text, parsedSessions.sessions, hostId)
    : null
  const afterSessions = restoredSessions ? restoredSessions.text : afterBrowser
  const parsedModels = splitEditableModelMentions(afterSessions)
  const text = appendSessionMentionTokens(
    parsedModels ? parsedModels.text : afterSessions,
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
    modelMentions: parsedModels?.models ?? [],
  }
}
