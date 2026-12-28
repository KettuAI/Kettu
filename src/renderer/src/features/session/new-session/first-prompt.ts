// Composes a New session composer draft into the first-turn message payload and canonical text
// used both when submitting `sessions.create` and when matching/recovering the submitted draft.

import type { SessionMentionRef } from '@shared/bot-session-mentions'
import type { BrowserElementAnnotation } from '@shared/browser'
import type { HostMentionRef } from '@shared/host-mentions'
import type { ModelMentionRef } from '@shared/model-mentions'
import type { PluginMentionRef } from '@shared/plugin-refs'
import type { AttachedArtifact, DraftQuote } from '@shared/prompt-stash'
import type { UserContent } from '@shared/thread'
import type { DraftAttachment } from '@renderer/stores/attachments'
import { attachmentContent } from '../composer/attachments'
import {
  mentionResolver,
  NO_SURFACES,
  pluginRefs,
  surfaceRefs,
  type MentionSurfaces,
} from '../composer/chips'
import { expandComposerPrompt } from '../composer/expand-prompt'

export interface NewSessionDraftTextInput {
  text: string
  quotes: readonly DraftQuote[]
  sessionMentions?: readonly SessionMentionRef[]
  modelMentions: readonly ModelMentionRef[]
  hostMentions?: readonly HostMentionRef[]
  browserAnnotations: readonly BrowserElementAnnotation[]
  artifacts: readonly AttachedArtifact[]
}

/**
 * Serializes a New session draft's raw text and inline metadata in canonical order:
 * inline quote chips -> inline model mentions -> inline host mentions -> inline session mentions ->
 * browser annotations -> attached artifacts.
 */
export function composeNewSessionDraftText({
  text,
  quotes,
  sessionMentions = [],
  modelMentions,
  hostMentions = [],
  browserAnnotations,
  artifacts,
}: NewSessionDraftTextInput): string {
  return expandComposerPrompt({
    text,
    quotes,
    modelMentions,
    hostMentions,
    sessionMentions,
    browserAnnotations,
    artifacts,
    includeModelMode: true,
  })
}

export interface BuildNewSessionFirstPromptInput {
  rawText: string
  quotes: readonly DraftQuote[]
  sessionMentions?: readonly SessionMentionRef[]
  modelMentions: readonly ModelMentionRef[]
  hostMentions?: readonly HostMentionRef[]
  browserAnnotations: readonly BrowserElementAnnotation[]
  artifacts: readonly AttachedArtifact[]
  attachments: readonly DraftAttachment[]
  surfaces: MentionSurfaces
  pluginMentions: readonly PluginMentionRef[]
  /** Optional header lines prepended in AI workflow-generation mode (omitted from `baseText`). */
  aiGenerateHeaderLines?: readonly string[] | null
}

/**
 * Builds the `UserContent[]` first message for `sessions.create` alongside the expanded
 * `baseText` used for submitted-draft matching and failure recovery. Surface and plugin mention
 * refs are extracted from `rawText` so quoted passages never trigger spurious mentions.
 */
export function buildNewSessionFirstPrompt({
  rawText,
  quotes,
  sessionMentions = [],
  modelMentions,
  hostMentions = [],
  browserAnnotations,
  artifacts,
  attachments,
  surfaces,
  pluginMentions,
  aiGenerateHeaderLines = null,
}: BuildNewSessionFirstPromptInput): { baseText: string; text: string; content: UserContent[] } {
  const baseText = composeNewSessionDraftText({
    text: rawText,
    quotes,
    sessionMentions,
    modelMentions,
    hostMentions,
    browserAnnotations,
    artifacts,
  })
  const text =
    aiGenerateHeaderLines && aiGenerateHeaderLines.length > 0
      ? [...aiGenerateHeaderLines, '', baseText].join('\n')
      : baseText
  const content: UserContent[] = [
    ...(text.trim() ? [{ type: 'text' as const, text }] : []),
    ...attachmentContent(attachments),
    ...surfaceRefs(rawText, mentionResolver([], null, surfaces)).map((ref) => ({
      type: 'ref' as const,
      ref,
    })),
    ...pluginRefs(rawText, mentionResolver([], null, NO_SURFACES, pluginMentions)).map((ref) => ({
      type: 'ref' as const,
      ref: { kind: 'plugin' as const, ...ref },
    })),
  ]
  return { baseText, text, content }
}
