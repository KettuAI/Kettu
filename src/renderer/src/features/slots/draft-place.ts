// What the composer holds, as plugins' actions on it get it. What one answers goes into the draft,
// where the user still reads and sends it.

import type { PromptBoxState } from '@renderer/features/session/composer/use-prompt-box'
import { wholeText, type SlotPlace } from './slot-actions'

export type DraftBox = Pick<
  PromptBoxState,
  'hostId' | 'sessionId' | 'source' | 'editor' | 'update' | 'focus'
>

export function draftPlace({ hostId, sessionId, source, editor, update, focus }: DraftBox) {
  // The editor's own text: keys typed just before the click may not have reached a render.
  const draft = () => editor.current?.text() ?? source.text
  return {
    hostId,
    sessionId,
    subject: () => ({ kind: 'draft', ...wholeText(draft()) }),
    answered: ({ insert, replace }) => {
      // One undo takes back what the plugin wrote and leaves what was typed just before.
      editor.current?.undoMark()
      if (replace !== undefined) update(replace)
      if (insert !== undefined) {
        const text = draft()
        const { from, to } = editor.current?.selection() ?? { from: text.length, to: text.length }
        update(text.slice(0, from) + insert + text.slice(to), from + insert.length)
      }
      editor.current?.undoMark()
      // A menu it was picked from hands the focus back first.
      if (replace !== undefined || insert !== undefined) requestAnimationFrame(focus)
    },
  } satisfies Omit<SlotPlace, 'facts'>
}
