// Builds the structured bots.sendMain payload from a PromptBox draft snapshot so text,
// file/image attachments, attached artifacts, and plugin mentions are delivered on the first turn.

import type { UserContent } from '@shared/thread'
import { attachmentContent } from '@renderer/features/session/composer/attachments'
import { mentionResolver, NO_SURFACES, pluginRefs } from '@renderer/features/session/composer/chips'
import { expandComposerPrompt } from '@renderer/features/session/composer/expand-prompt'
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
    Partial<
      Pick<
        Taken,
        'quotes' | 'sessionMentions' | 'modelMentions' | 'hostMentions' | 'browserAnnotations'
      >
    >,
): { text: string; content: UserContent[] } {
  const formatted = expandComposerPrompt({
    text: taken.prompt,
    quotes: taken.quotes ?? [],
    modelMentions: taken.modelMentions ?? [],
    hostMentions: taken.hostMentions ?? [],
    sessionMentions: taken.sessionMentions ?? [],
    browserAnnotations: taken.browserAnnotations ?? [],
    artifacts: taken.artifacts,
    includeModelMode: false,
  })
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
