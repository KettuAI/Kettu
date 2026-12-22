// Builds the structured bots.sendMain payload from a PromptBox draft snapshot so text,
// file/image attachments, attached artifacts, and plugin mentions are delivered on the first turn.

import { serializeSessionMentionsPrompt } from '@shared/bot-session-mentions'
import { serializeModelMentionsPrompt } from '@shared/model-mentions'
import type { UserContent } from '@shared/thread'
import { formatAttachedArtifactsPrompt } from '@renderer/features/session/composer/artifact-attachments'
import { attachmentContent } from '@renderer/features/session/composer/attachments'
import { formatBrowserAnnotationsPrompt } from '@renderer/features/session/composer/browser-annotations'
import { mentionResolver, NO_SURFACES, pluginRefs } from '@renderer/features/session/composer/chips'
import { serializeComposerQuotes } from '@renderer/features/session/composer/draft-quotes'
import { deletedSessionMentionIds } from '@renderer/features/session/composer/session-mentions'
import type { Taken } from '@renderer/features/session/composer/use-prompt-box'

const BOT_SEND_TEXT_LIMIT = 4_096

/**
 * Converts a taken PromptBox draft into the `bots.sendMain` / `bots.sendChat` payload:
 * full text, attachment refs, attached artifact refs, browser annotations, referenced project
 * sessions, and plugin mentions live in `content`, while `text` carries a bounded summary within
 * the host RPC limit.
 */
export function buildBotFirstPromptContent(
  taken: Pick<Taken, 'prompt' | 'held' | 'artifacts' | 'mentions'> &
    Partial<Pick<Taken, 'quotes' | 'sessionMentions' | 'modelMentions' | 'browserAnnotations'>>,
): { text: string; content: UserContent[] } {
  const expandedQuotes = serializeComposerQuotes(taken.prompt, taken.quotes ?? [])
  const withModels = serializeModelMentionsPrompt(expandedQuotes, taken.modelMentions ?? [], {
    includeMode: false,
  })
  const sessionMentions = taken.sessionMentions ?? []
  const withSessions = serializeSessionMentionsPrompt(withModels, sessionMentions, {
    omitSessionIds: deletedSessionMentionIds(sessionMentions),
  })
  const withBrowser = formatBrowserAnnotationsPrompt(withSessions, taken.browserAnnotations ?? [])
  const formatted = formatAttachedArtifactsPrompt(withBrowser, taken.artifacts)
  const trimmed = formatted.trim()
  const content: UserContent[] = [
    ...(trimmed ? [{ type: 'text' as const, text: formatted }] : []),
    ...attachmentContent(taken.held),
    ...pluginRefs(taken.prompt, mentionResolver([], null, NO_SURFACES, taken.mentions)).map(
      (ref) => ({ type: 'ref' as const, ref: { kind: 'plugin' as const, ...ref } }),
    ),
  ]
  const text = trimmed ? trimmed.slice(0, BOT_SEND_TEXT_LIMIT) : ''
  return { text, content }
}
