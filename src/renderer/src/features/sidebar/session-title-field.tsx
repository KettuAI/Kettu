import { useRef, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { resolveInlineRenameValue } from '@shared/inline-rename'
import { extractEditableStepSuffix } from '@shared/workflow-step-title'
import { renameSession } from '@renderer/app/actions'
import { errorMessage } from '@renderer/lib/host'
import { useRenameSelection } from '@renderer/lib/rename-selection'
import { cn } from '@renderer/lib/utils'
import { sessionTitle } from '@renderer/stores/sessions'

/**
 * Inline session title editor shared by sidebar rows and the session header.
 * Kept in its own lightweight module so editing a title does not pull the full session context
 * menu and delete confirmation suite into cold-boot startup.
 */
export function SessionTitleField({
  summary,
  onDone,
  className,
  style,
}: {
  summary: Pick<SessionSummary, 'id' | 'title' | 'task' | 'routine'>
  onDone: (restoreFocus: boolean) => void
  className?: string
  style?: CSSProperties
}) {
  const { t } = useTranslation(['sidebar', 'tasks'])
  const current = summary.task ? extractEditableStepSuffix(summary) : sessionTitle(summary)
  const [openedWith] = useState(current)
  const [error, setError] = useState<string | null>(null)
  const field = useRef<HTMLInputElement>(null)
  useRenameSelection(field)
  // Enter, Esc and the blur that follows can all land on one edit; only the first counts.
  const settled = useRef(false)

  const finish = async (value: string | null, restoreFocus: boolean) => {
    if (settled.current) return
    settled.current = true
    const resolved = resolveInlineRenameValue({
      value,
      openedWith,
      current,
      allowEmpty: true,
    })
    if (!resolved.commit) return onDone(restoreFocus)
    try {
      await renameSession(summary.id, resolved.value || null)
      onDone(restoreFocus)
    } catch (err) {
      settled.current = false
      setError(errorMessage(err))
      field.current?.focus()
    }
  }

  return (
    <input
      ref={field}
      autoFocus
      aria-label={t('row.renameTitle')}
      aria-invalid={error !== null}
      title={error ?? (summary.task ? t('tasks:stepTitle.renameSuffixHint') : undefined)}
      placeholder={summary.task ? t('tasks:stepTitle.renameSuffixHint') : undefined}
      defaultValue={openedWith}
      maxLength={200}
      autoComplete="off"
      spellCheck={false}
      className={cn('min-w-0 outline-none', className)}
      style={style}
      onChange={() => setError(null)}
      // Leaving a field that failed to save gives up instead of trying again.
      onBlur={(event) => void finish(error ? null : event.currentTarget.value, false)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'Enter') {
          event.preventDefault()
          void finish(event.currentTarget.value, true)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          void finish(null, true)
        }
      }}
    />
  )
}
