import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { BROWSER_DIALOG_LIMITS, siteOf, type BrowserJavaScriptDialog } from '@shared/browser'
import { PaneSpinner } from '@renderer/features/shell/panel-button'

/**
 * Non-blocking per-tab bar shown above the native WebContentsView when a webpage opens
 * `window.alert()`, `window.confirm()`, `window.prompt()`, or `beforeunload` during manual
 * browsing. Keeps the rest of Kettu interactive while waiting for the user's response.
 */
export function JavaScriptDialogBar({
  dialog,
  onAnswer,
}: {
  dialog: BrowserJavaScriptDialog
  onAnswer: (accept: boolean, promptText?: string) => void
}) {
  const { t } = useTranslation('browser')
  const titleId = useId()
  const messageId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const primaryRef = useRef<HTMLButtonElement>(null)
  const answeredRef = useRef(false)
  const [promptValue, setPromptValue] = useState(dialog.defaultPrompt)
  const [answering, setAnswering] = useState(false)

  useEffect(() => {
    if (dialog.type === 'prompt') {
      const input = inputRef.current
      if (input) {
        input.focus()
        input.select()
      }
      return
    }
    primaryRef.current?.focus()
  }, [dialog.type])

  const submit = useCallback(
    (accept: boolean) => {
      if (answeredRef.current) return
      answeredRef.current = true
      setAnswering(true)
      if (dialog.type === 'prompt' && accept) {
        onAnswer(true, promptValue)
      } else {
        onAnswer(dialog.type === 'alert' ? true : accept)
      }
    },
    [dialog.type, onAnswer, promptValue],
  )

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        submit(dialog.type === 'alert')
      }
    },
    [dialog.type, submit],
  )

  const site = siteOf(dialog.url) ?? t('dialog.page')
  const isBeforeUnload = dialog.type === 'beforeunload'
  const title = isBeforeUnload
    ? t('dialog.beforeUnloadTitle', { site })
    : t('dialog.says', { site })
  const body = isBeforeUnload ? t('dialog.beforeUnloadBody') : dialog.message
  const hasCancel = dialog.type !== 'alert'
  const cancelLabel = isBeforeUnload ? t('dialog.stay') : t('dialog.cancel')
  const acceptLabel = isBeforeUnload ? t('dialog.leave') : t('dialog.ok')

  return (
    <div
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={titleId}
      aria-describedby={body ? messageId : undefined}
      className="kp-origin kp-jsdialog"
      data-browser-js-dialog={dialog.type}
      onKeyDown={onKeyDown}
    >
      <div className="kp-jsdialog__head">
        <span id={titleId} className="kp-jsdialog__title">
          {title}
        </span>
      </div>
      {body && (
        <p id={messageId} className="kp-jsdialog__message">
          {body}
        </p>
      )}
      {dialog.type === 'prompt' && (
        <input
          ref={inputRef}
          type="text"
          value={promptValue}
          maxLength={BROWSER_DIALOG_LIMITS.promptText}
          placeholder={t('dialog.promptPlaceholder')}
          aria-label={title}
          disabled={answering}
          className="kp-jsdialog__input"
          onChange={(event) => setPromptValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              event.stopPropagation()
              submit(true)
            }
          }}
        />
      )}
      <div className="kp-origin__acts kp-jsdialog__acts">
        {answering ? (
          <PaneSpinner />
        ) : (
          <>
            <span className="kp-origin__gap" />
            {hasCancel && (
              <button type="button" className="kp-btn kp-btn--sm" onClick={() => submit(false)}>
                {cancelLabel}
              </button>
            )}
            <button
              ref={primaryRef}
              type="button"
              className="kp-btn kp-btn--sm kp-btn--solid"
              onClick={() => submit(true)}
            >
              {acceptLabel}
            </button>
          </>
        )}
      </div>
    </div>
  )
}
