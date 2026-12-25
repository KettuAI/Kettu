// The writing area of an external Bot's composer. What is written goes to an account at another
// service as it stands, so nothing in it is a command, a mention or a reference of Kettu's.

import { useRef, useState } from 'react'
import { backspaceAttachmentStep } from '@shared/composer-attachments'
import { AttachmentTray } from '@renderer/features/session/composer/attachment-tray'
import { COMPOSER_EDITOR_SIZE } from '@renderer/features/session/composer/box-height'
import { ComposerEditor } from '@renderer/features/session/composer/editor'
import type { ChipHooks } from '@renderer/features/session/composer/editor-chips'
import { ResizeGrip } from '@renderer/features/session/composer/resize-grip'
import { useAttachmentRemoval } from '@renderer/features/session/composer/use-attachment-removal'
import type { PromptBoxState } from '@renderer/features/session/composer/use-prompt-box'
import {
  TextDialog,
  type TextDialogTarget,
} from '@renderer/features/session/attachments/text-dialog'
import { draftAttachments } from '@renderer/stores/attachments'

const NO_CHIPS: ChipHooks = { commands: [], resolve: () => null }

const NONE_HIDDEN: ReadonlySet<string> = new Set()

export function PlainPrompt({
  box,
  name,
  label,
  placeholder,
  onKeyDown,
}: {
  box: PromptBoxState
  name: string
  label: string
  placeholder: string
  onKeyDown: (event: KeyboardEvent) => void
}) {
  const { draft, disabled, editor, source } = box
  const [viewing, setViewing] = useState<TextDialogTarget | null>(null)
  const composing = useRef(false)
  const removal = useAttachmentRemoval(draft, editor, box.setError)

  const keyDown = (event: KeyboardEvent): boolean => {
    if (removal.removalKey.holds(event)) {
      event.preventDefault()
      return true
    }
    if (removal.selected !== null && event.key !== 'Backspace') {
      removal.clear()
      if (event.key === 'Escape') {
        event.preventDefault()
        return true
      }
    }
    if (event.isComposing || event.keyCode === 229) return false
    if (!event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      if (event.key === 'Escape' && box.leaveHistory()) return true
      if (
        (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
        box.moveHistory(event.key === 'ArrowDown')
      ) {
        return true
      }
    }
    const step = backspaceAttachmentStep({
      event,
      selected: removal.selectedNow(),
      text: editor.current?.text() ?? source.text,
      selection: editor.current?.selection() ?? null,
      disabled,
      popoverOpen: viewing !== null,
      composing: composing.current,
      attachments: draftAttachments(draft),
      hidden: NONE_HIDDEN,
    })
    if (step.kind !== 'clear') {
      event.preventDefault()
      if (step.kind === 'select') removal.select(step.attachment)
      else if (step.kind === 'remove') removal.remove(step.attachment)
      return true
    }
    removal.clear()
    onKeyDown(event)
    return event.defaultPrevented
  }

  // A long text stays text, since only pictures can go along with one.
  const onPaste = (event: ClipboardEvent): boolean =>
    (event.clipboardData?.files.length ?? 0) > 0 && box.onPaste(event)

  return (
    <div
      className="kettu-prompt"
      data-disabled={disabled || undefined}
      data-prompt-draft={draft}
      data-prompt-session={box.sessionId ?? undefined}
    >
      <ResizeGrip editor={editor} />
      <AttachmentTray
        draft={draft}
        sessionId={box.sessionId}
        agentId={null}
        hostId={box.hostId}
        agentName={name}
        projectPath={null}
        onOpen={setViewing}
        onPasteAsText={box.pasteAsText}
        onError={box.setError}
        onRemove={removal.remove}
        onUndo={removal.undoLast}
        removalKey={removal.removalKey}
        onLeave={box.focus}
        selected={removal.selected}
      />
      <span className="sr-only" aria-live="polite">
        {removal.notice}
      </span>
      <div className="kettu-prompt__editor flex min-h-0 min-w-0 shrink flex-col">
        <ComposerEditor
          ref={editor}
          initialText={source.text}
          label={label}
          placeholder={placeholder}
          disabled={disabled}
          chipContext={NO_CHIPS}
          size={COMPOSER_EDITOR_SIZE}
          popover={null}
          onChange={(next, caret) => {
            removal.clear()
            box.changed(next, caret)
          }}
          onCaret={box.setCaret}
          onKeyDown={keyDown}
          onUndo={(depth) =>
            removal.undo(depth) || (box.historyPosition !== null && box.leaveHistory())
          }
          onPaste={onPaste}
          onFocus={() => box.onActivity?.()}
          onBlur={removal.clear}
          onCompositionStart={() => {
            composing.current = true
            box.cancelHistory()
          }}
          onCompositionEnd={() => {
            composing.current = false
          }}
        />
      </div>
      <TextDialog target={viewing} onClose={() => setViewing(null)} />
    </div>
  )
}
