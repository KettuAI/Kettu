// Shared React hook for inline settings inputs that commit on Enter/blur and revert on Escape.

import { useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import {
  createBlurCommitDraftController,
  type BlurCommitDraftController,
  type DraftCommitOutcome,
} from '@shared/settings-draft-input'

export interface UseBlurCommitDraftOptions {
  /** Committed value shown when no edit draft is active. */
  value: string
  /** Invoked once on Enter or normal blur, never after Escape. Return 'keep' to retain the draft. */
  onCommit: (draft: string) => DraftCommitOutcome | void
  /** Optional callback run right before entering edit mode on focus. */
  onBeforeFocus?: () => void
}

export function useBlurCommitDraft({ value, onCommit, onBeforeFocus }: UseBlurCommitDraftOptions): {
  draft: string | null
  clear: () => void
  inputProps: {
    value: string
    onFocus: () => void
    onChange: (event: ChangeEvent<HTMLInputElement>) => void
    onBlur: () => void
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
  }
} {
  const [draft, setDraft] = useState<string | null>(null)
  const controllerRef = useRef<BlurCommitDraftController | null>(null)
  const getController = (): BlurCommitDraftController =>
    (controllerRef.current ??= createBlurCommitDraftController(setDraft))

  return {
    draft,
    clear: () => getController().clear(),
    inputProps: {
      value: draft ?? value,
      onFocus: () => {
        onBeforeFocus?.()
        getController().focus(value)
      },
      onChange: (event) => getController().change(event.target.value),
      onBlur: () => {
        getController().blur(onCommit)
      },
      onKeyDown: (event) => {
        getController().keyDown({
          key: event.key,
          isComposing: event.nativeEvent.isComposing,
          keyCode: event.keyCode,
          stopPropagation: () => event.stopPropagation(),
          blur: () => event.currentTarget.blur(),
        })
      },
    },
  }
}
