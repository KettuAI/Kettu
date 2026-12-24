// What the Comment and Ask of a previewed file do with the words selected in it, wherever the file
// is previewed: the Files pane of a session, or a Bot's file column.

import { useTranslation } from 'react-i18next'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { fileQuote, type FilePassage } from './file-quote'
import { sendFileSelectionNote, useNoteSendAvailability } from './file-note-send'
import { quoteInComposer, type ComposerDestination } from './mention-lines'

/** Sends comments on the file `path` to `sessionId`, and whether it takes them now. */
export function usePassageComment(sessionId: string | null, path: string) {
  const { t } = useTranslation('files')
  const availability = useNoteSendAvailability(sessionId)
  return {
    canComment: availability.canSend,
    queued: availability.canSend && availability.mode === 'queue',
    onComment: async (passage: FilePassage, note: string): Promise<void> => {
      if (!sessionId) throw new Error(t('note.disabled.noSession'))
      const result = await sendFileSelectionNote({
        sessionId,
        path,
        passage,
        note,
        optimistic: availability.canSend && availability.mode === 'send',
      })
      if (result.outcome === 'queued') toast(t('note.queuedToast'))
    },
  }
}

/** Quotes a passage of the file `path` in the composer of `target`, or says why it could not. */
export function askAboutPassage(
  target: ComposerDestination,
  path: string,
  passage: FilePassage,
): void {
  const missed = quoteInComposer(target, fileQuote(path, passage))
  if (missed === 'no-composer') toast(i18n.t('files:tree.noComposer'))
  else if (missed === 'full') toast(i18n.t('composer:attachments.limit'))
}
