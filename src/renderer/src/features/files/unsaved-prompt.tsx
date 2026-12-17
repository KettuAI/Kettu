import {
  UnsavedPrompt as SharedUnsavedPrompt,
  type UnsavedPromptAnswer,
} from '@renderer/components/unsaved-prompt'
import { answerPending, useFilesStore } from '@renderer/stores/files'
import { nameOf } from './paths'

/**
 * "Save changes?" before a file tab of the panel with unsaved edits closes; `onClose` closes the
 * tab once the answer lets it.
 */
export function UnsavedPrompt({
  panel,
  onClose,
}: {
  panel: string
  onClose: (path: string) => void
}) {
  const path = useFilesStore((s) => (s.pending?.panel === panel ? s.pending.path : null))
  const answer = (choice: UnsavedPromptAnswer): void =>
    void answerPending(choice).then((closing) => closing && onClose(closing.path))
  return <SharedUnsavedPrompt open={path !== null} name={nameOf(path ?? '')} onAnswer={answer} />
}
