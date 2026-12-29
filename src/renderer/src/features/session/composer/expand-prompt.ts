// Canonical expansion of composer draft text and inline chip tokens so normal sends, New session,
// Bot chats, `@Bot` handoffs, `/btw` side chat, workflow starts, AI workflow planning, and
// cross-host delegation all produce identical prompt text from one shared path.

import {
  serializeSessionMentionsPrompt,
  type SessionMentionRef,
} from '@shared/bot-session-mentions'
import { parseLeadingBotMention } from '@shared/bots'
import type { BrowserElementAnnotation } from '@shared/browser'
import { serializeHostMentionsPrompt, type HostMentionRef } from '@shared/host-mentions'
import { formatBotHandoffResources, type HandoffWorkspaceResource } from '@shared/mention-menu'
import { serializeModelMentionsPrompt, type ModelMentionRef } from '@shared/model-mentions'
import type { AttachedArtifact, DraftQuote } from '@shared/prompt-stash'
import { parseSideChatCommand, SIDE_CHAT_COMMANDS, type SideChatCommandName } from '@shared/slash'
import { formatAttachedArtifactsPrompt } from './artifact-attachments'
import { formatBrowserAnnotationsPrompt } from './browser-annotations'
import { draftQuotes, serializeComposerQuotes } from './draft-quotes'
import { draftHostMentions } from './host-mentions'
import { draftModelMentions } from './model-mentions'
import { deletedSessionMentionIds, draftSessionMentions } from './session-mentions'

export interface ExpandComposerTokensInput {
  text: string
  quotes?: readonly DraftQuote[]
  modelMentions?: readonly ModelMentionRef[]
  hostMentions?: readonly HostMentionRef[]
  sessionMentions?: readonly SessionMentionRef[]
  /** Whether inline model chips include permission mode labels (omitted in Bot chats). */
  includeModelMode?: boolean
}

export interface ExpandComposerPromptInput extends ExpandComposerTokensInput {
  handoffResources?: readonly HandoffWorkspaceResource[]
  browserAnnotations?: readonly BrowserElementAnnotation[]
  artifacts?: readonly AttachedArtifact[]
}

/** Reads the live inline chip metadata stored for `draft`. */
export function draftInlineRefs(draft: string, includeModelMode = true) {
  return {
    quotes: draftQuotes(draft),
    modelMentions: draftModelMentions(draft),
    hostMentions: draftHostMentions(draft),
    sessionMentions: draftSessionMentions(draft),
    includeModelMode,
  }
}

/**
 * Expands inline composer chip tokens in canonical order:
 * inline quote chips -> inline model mentions -> inline host mentions -> inline session mentions.
 */
export function expandComposerInlineTokens({
  text,
  quotes = [],
  modelMentions = [],
  hostMentions = [],
  sessionMentions = [],
  includeModelMode = true,
}: ExpandComposerTokensInput): string {
  const expandedQuotes = serializeComposerQuotes(text, quotes)
  const withModels = serializeModelMentionsPrompt(expandedQuotes, modelMentions, {
    includeMode: includeModelMode,
  })
  const withHosts = serializeHostMentionsPrompt(withModels, hostMentions)
  return serializeSessionMentionsPrompt(withHosts, sessionMentions, {
    omitSessionIds: deletedSessionMentionIds(sessionMentions),
  })
}

/**
 * Expands a composer draft into its canonical prompt text:
 * inline quote chips -> inline model mentions -> inline session mentions ->
 * optional Bot handoff workspace resources -> browser annotations -> attached artifacts.
 */
export function expandComposerPrompt({
  handoffResources = [],
  browserAnnotations = [],
  artifacts = [],
  ...inline
}: ExpandComposerPromptInput): string {
  const withInline = expandComposerInlineTokens(inline)
  const withResources =
    handoffResources.length > 0
      ? formatBotHandoffResources(withInline, handoffResources)
      : withInline
  const withBrowser = formatBrowserAnnotationsPrompt(withResources, browserAnnotations)
  return formatAttachedArtifactsPrompt(withBrowser, artifacts)
}

export interface ComposerInlineRefs {
  quotes?: readonly DraftQuote[]
  modelMentions?: readonly ModelMentionRef[]
  hostMentions?: readonly HostMentionRef[]
  sessionMentions?: readonly SessionMentionRef[]
  includeModelMode?: boolean
}

/** Parses a leading `@handle` Bot handoff draft and expands its body via `expandComposerPrompt`. */
export function expandBotHandoffDraft(
  raw: string,
  refs: Omit<ComposerInlineRefs, 'includeModelMode'>,
): { handle: string; body: string } | null {
  const parsed = parseLeadingBotMention(raw)
  if (!parsed) return null
  return {
    handle: parsed.handle,
    body: expandComposerPrompt({
      text: parsed.body,
      ...refs,
      includeModelMode: false,
    }),
  }
}

/** The question of a side-chat command draft, empty for the command alone; null for any other text. */
export function sideQuestionOf(
  text: string,
  allowed: readonly SideChatCommandName[] = SIDE_CHAT_COMMANDS,
): string | null {
  return parseSideChatCommand(text, allowed)?.question ?? null
}

/** Parses a side-chat command draft and expands its question via `expandComposerPrompt`. */
export function expandSideChatQuestion(
  raw: string,
  refs: ComposerInlineRefs,
  allowed: readonly SideChatCommandName[] = SIDE_CHAT_COMMANDS,
): string | null {
  const question = sideQuestionOf(raw, allowed)
  if (question === null) return null
  return expandComposerPrompt({ text: question, ...refs }).trim()
}

/** Expands a composer draft into prefilled task text for cross-host delegation. */
export function expandCrossHostTask(raw: string, refs: ComposerInlineRefs): string {
  return expandComposerPrompt({ text: raw, ...refs })
}
