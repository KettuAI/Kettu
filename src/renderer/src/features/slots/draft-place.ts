// What the composer holds, as plugins' actions on it get it. What one answers goes into the draft,
// where the user still reads and sends it.

import type { PluginSlotRunResult } from '@shared/plugin-slot-content'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import type { PromptBoxState } from '@renderer/features/session/composer/use-prompt-box'
import { hostPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { wholeText, type SlotPlace } from './slot-actions'

export type DraftBox = Pick<
  PromptBoxState,
  | 'draft'
  | 'hostId'
  | 'sessionId'
  | 'projectPath'
  | 'noProject'
  | 'source'
  | 'editor'
  | 'shows'
  | 'update'
  | 'focus'
>

type DraftAnswer = Pick<Extract<PluginSlotRunResult, { ok: true }>, 'insert' | 'replace'>

/** How long the offer to replace a draft stays: the answer is gone with it. */
const OFFER_MS = 20_000

export function draftPlace(box: DraftBox) {
  const { draft, hostId, sessionId, projectPath, noProject, source, editor, shows, update, focus } =
    box
  // New session has no session id yet; send its chosen project on click so composer actions know it.
  const draftProjectPath =
    sessionId === null && !noProject && projectPath ? hostPath(projectPath) : undefined
  // The editor's own text: keys typed just before the click may not have reached a render.
  const inBox = () => editor.current?.text() ?? source.text

  /** Writes the draft in its box, or as it is kept when its box has gone or shows another one. */
  const write = (next: string, caret: number, boxed: boolean) => {
    if (!boxed) {
      writeDraft(draft, next)
      emitAppEvent({ kind: 'draft-written', draft })
      return
    }
    // One undo takes back what the plugin wrote and leaves what was typed just before.
    editor.current?.undoMark()
    update(next, caret)
    editor.current?.undoMark()
    // A menu it was picked from hands the focus back first.
    requestAnimationFrame(focus)
  }

  const put = ({ insert = '', replace }: DraftAnswer, boxed: boolean) => {
    const text = replace ?? (boxed ? inBox() : readDraft(draft))
    const end = { from: text.length, to: text.length }
    const at = (replace === undefined && boxed && editor.current?.selection()) || end
    write(text.slice(0, at.from) + insert + text.slice(at.to), at.from + insert.length, boxed)
  }

  /** Replaces a draft the user went on writing, once they ask for it. */
  const replaceChanged = (answer: DraftAnswer) => {
    const boxed = shows(draft)
    const before = readDraft(draft)
    put(answer, boxed)
    if (boxed) return
    // Out of view no editor may be there to undo it.
    const after = readDraft(draft)
    toast(i18n.t('plugin-views:slots.draftReplaced'), {
      label: i18n.t('common:actions.undo'),
      onClick: () => {
        if (readDraft(draft) === after) write(before, before.length, shows(draft))
      },
    })
  }

  return {
    hostId,
    sessionId,
    subject: () => ({
      kind: 'draft',
      ...wholeText(inBox()),
      ...(draftProjectPath !== undefined ? { projectPath: draftProjectPath } : {}),
    }),
    answering: (label) => {
      const asked = inBox()
      return ({ insert, replace }) => {
        if (insert === undefined && replace === undefined) return
        const answer = { insert, replace }
        // New session takes a draft along when its project changes.
        const moved = asked.trim() !== '' && editor.current?.text() === asked
        const boxed = shows(draft) || moved
        if (replace === undefined || (boxed ? inBox() : readDraft(draft)) === asked) {
          return put(answer, boxed)
        }
        toast(
          i18n.t('plugin-views:slots.draftChanged', { label }),
          {
            label: i18n.t('plugin-views:slots.replaceDraft'),
            onClick: () => replaceChanged(answer),
          },
          { description: i18n.t('plugin-views:slots.draftKept'), duration: OFFER_MS },
        )
      }
    },
  } satisfies Omit<SlotPlace, 'facts'>
}
