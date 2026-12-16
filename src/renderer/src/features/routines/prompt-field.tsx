// A routine's prompt inside the Task card: rendered Markdown with height cap and expand/collapse
// when reading an existing routine, and a bounded scrollable editor when editing or creating.

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Copy01Icon,
  Edit02Icon,
  Tick02Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { RoutineSaveOutcome } from '@shared/routine-editing-draft'
import { Icon } from '@renderer/components/affect/app-shell'
import { Markdown } from '@renderer/features/session/markdown'
import { modLabel } from '@renderer/lib/platform'

/** Default collapsed viewport height for rendered Markdown prompts, in pixels. */
const COLLAPSED_HEIGHT = 240
/** Extra height buffer so a prompt barely exceeding the cap is shown in full instead of faded. */
const COLLAPSE_BUFFER = 28

function promptStats(text: string): { lines: number; chars: number } {
  const trimmed = text.trim()
  if (!trimmed) return { lines: 0, chars: 0 }
  return {
    lines: trimmed.split(/\r\n|\r|\n/).length,
    chars: text.length,
  }
}

export interface PromptFieldProps {
  /** Whether this is New routine (starts in edit mode with an optional Preview toggle). */
  isNew: boolean
  /** Current prompt value (saved value or live draft). */
  value: string
  /** Last saved prompt value on an existing routine, used to restore on Cancel. */
  savedValue?: string
  /** Open directly in edit mode when an existing routine already has an unsaved draft. */
  initialEditing?: boolean
  /** Optional ref forwarded to the editor textarea (used by NewRoutine auto-focus). */
  textareaRef?: RefObject<HTMLTextAreaElement | null>
  onChange: (value: string) => void
  /** Called when an existing routine's edit should be saved (Done, Mod+Enter, or outside blur). */
  onCommit?: () => void | RoutineSaveOutcome | Promise<RoutineSaveOutcome>
  /** Called when Cancel discards edits on an existing routine. */
  onRevert?: (previousValue: string) => void
}

export function PromptField({
  isNew,
  value,
  savedValue,
  initialEditing = false,
  textareaRef,
  onChange,
  onCommit,
  onRevert,
}: PromptFieldProps) {
  const { t } = useTranslation('routines')
  const textareaId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const internalTextareaRef = useRef<HTMLTextAreaElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const beforeEditRef = useRef<string>(savedValue ?? value)
  const cancellingRef = useRef(false)
  const copyTimerRef = useRef<number | null>(null)
  const editSessionRef = useRef(0)
  const mountedRef = useRef(true)

  const [editing, setEditing] = useState(isNew || initialEditing || !value.trim())
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const [copied, setCopied] = useState(false)

  const stats = promptStats(value)
  const hasContent = value.trim().length > 0
  const statsLabel =
    stats.lines > 0
      ? t('routine.promptStats', {
          lines: t('routine.promptLines', { count: stats.lines }),
          chars: t('routine.promptChars', {
            count: stats.chars,
            formatted: stats.chars.toLocaleString(),
          }),
        })
      : null

  const setTextareaEl = useCallback(
    (el: HTMLTextAreaElement | null) => {
      internalTextareaRef.current = el
      if (textareaRef) textareaRef.current = el
    },
    [textareaRef],
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  // Measure rendered Markdown height whenever content loads, changes, or the card resizes.
  useLayoutEffect(() => {
    if (editing || !hasContent) return
    const el = contentRef.current
    if (!el) return
    const measure = () => {
      setOverflows(el.scrollHeight > COLLAPSED_HEIGHT + COLLAPSE_BUFFER)
    }
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure)
      observer.observe(el)
      return () => observer.disconnect()
    }
    const frame = window.requestAnimationFrame(measure)
    return () => window.cancelAnimationFrame(frame)
  }, [editing, hasContent, value])

  const enterEdit = () => {
    editSessionRef.current += 1
    beforeEditRef.current = savedValue ?? value
    cancellingRef.current = false
    setEditing(true)
    window.requestAnimationFrame(() => {
      const el = internalTextareaRef.current
      if (!el) return
      el.focus({ preventScroll: true })
    })
  }

  const finishEdit = () => {
    cancellingRef.current = false
    const session = editSessionRef.current
    const result = onCommit?.()
    if (isNew) return
    if (result === undefined || result === 'saved' || result === 'noop') {
      setEditing(false)
      return
    }
    if (typeof result === 'object' && result !== null && 'then' in result) {
      void result.then((outcome) => {
        if (!mountedRef.current || editSessionRef.current !== session) return
        if (outcome === 'saved' || outcome === 'noop') {
          setEditing(false)
        }
      })
    }
  }

  const cancelEdit = () => {
    editSessionRef.current += 1
    cancellingRef.current = true
    const restore = beforeEditRef.current
    if (onRevert) onRevert(restore)
    else onChange(restore)
    if (!isNew) {
      setEditing(false)
    }
  }

  const copyPrompt = () => {
    if (!hasContent || !navigator.clipboard?.writeText) return
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopied(true)
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600)
      })
      .catch(() => {
        // Clipboard write can fail in unfocused or restricted contexts; fail quietly.
      })
  }

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isNew) return
    if (
      (event.metaKey || event.ctrlKey) &&
      event.key === 'Enter' &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault()
      finishEdit()
    } else if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault()
      event.stopPropagation()
      cancelEdit()
    }
  }

  const handleTextareaBlur = (event: FocusEvent<HTMLTextAreaElement>) => {
    if (isNew || cancellingRef.current) {
      cancellingRef.current = false
      return
    }
    const nextFocus = event.relatedTarget as Node | null
    // Don't double-commit when moving focus to our own Cancel/Done buttons.
    if (nextFocus && rootRef.current?.contains(nextFocus)) return
    void onCommit?.()
  }

  const isOverflowing = !editing && hasContent && overflows
  const collapsed = isOverflowing && !expanded

  return (
    <div ref={rootRef} className="k-prompt" data-editing={editing || undefined}>
      <div className="k-prompt__head">
        {editing ? (
          <label htmlFor={textareaId} className="ui-sg-label">
            <b>{t('routine.prompt')}</b>
            <small>{t('routine.promptDescription')}</small>
          </label>
        ) : (
          <span className="ui-sg-label">
            <b>{t('routine.prompt')}</b>
            <small>{t('routine.promptDescription')}</small>
          </span>
        )}
        <div className="k-prompt__actions">
          {isNew ? (
            hasContent && (
              <button
                type="button"
                className="k-prompt__btn"
                onClick={() => setEditing((current) => !current)}
              >
                <Icon icon={editing ? ViewIcon : Edit02Icon} size={13} />
                <span>{t(editing ? 'routine.previewPrompt' : 'routine.editPrompt')}</span>
              </button>
            )
          ) : editing ? (
            <>
              <button
                type="button"
                className="k-prompt__btn k-prompt__btn--ghost"
                onMouseDown={(event) => event.preventDefault()}
                onClick={cancelEdit}
              >
                {t('routine.cancel')}
              </button>
              <button
                type="button"
                className="k-prompt__btn k-prompt__btn--primary"
                onMouseDown={(event) => event.preventDefault()}
                onClick={finishEdit}
              >
                {t('routine.donePrompt')}
              </button>
            </>
          ) : (
            <>
              {isOverflowing && expanded && (
                <button
                  type="button"
                  className="k-prompt__btn k-prompt__btn--ghost"
                  aria-expanded="true"
                  onClick={() => setExpanded(false)}
                >
                  <Icon icon={ArrowUp01Icon} size={13} />
                  <span>{t('routine.collapsePrompt')}</span>
                </button>
              )}
              {hasContent && (
                <button
                  type="button"
                  className="k-prompt__btn k-prompt__btn--icon"
                  aria-label={t(copied ? 'routine.copiedPrompt' : 'routine.copyPrompt')}
                  title={t(copied ? 'routine.copiedPrompt' : 'routine.copyPrompt')}
                  data-copied={copied || undefined}
                  onClick={copyPrompt}
                >
                  <Icon icon={copied ? Tick02Icon : Copy01Icon} size={13} />
                </button>
              )}
              <button type="button" className="k-prompt__btn" onClick={enterEdit}>
                <Icon icon={Edit02Icon} size={13} />
                <span>{t('routine.editPrompt')}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {editing ? (
        <div className="k-prompt__editor">
          <textarea
            id={textareaId}
            ref={setTextareaEl}
            className="k-prompt__textarea"
            data-new={isNew || undefined}
            value={value}
            placeholder={t('routine.promptPlaceholder')}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={handleTextareaKeyDown}
            onBlur={handleTextareaBlur}
          />
          <div className="k-prompt__foot">
            <span className="k-prompt__hint">
              {isNew
                ? t('routine.promptMarkdownHint')
                : t('routine.promptEditHint', { mod: modLabel })}
            </span>
            {statsLabel && <span className="k-prompt__meta k-num">{statsLabel}</span>}
          </div>
        </div>
      ) : (
        <div className="k-prompt__view" data-selectable="">
          <div className="k-prompt__doc-wrap" data-collapsed={collapsed || undefined}>
            <div ref={contentRef} className="k-prompt__doc">
              <Markdown markdown={value} className="markdown-compact k-prompt__prose" />
            </div>
            {collapsed && <div aria-hidden="true" className="k-prompt__fade" />}
          </div>
          {isOverflowing && (
            <div className="k-prompt__more-bar">
              <button
                type="button"
                className="k-prompt__toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded((current) => !current)}
              >
                <Icon icon={expanded ? ArrowUp01Icon : ArrowDown01Icon} size={13} />
                <span>{t(expanded ? 'routine.collapsePrompt' : 'routine.expandPrompt')}</span>
              </button>
              {statsLabel && <span className="k-prompt__meta k-num">{statsLabel}</span>}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
