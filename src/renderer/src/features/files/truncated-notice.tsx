import { useState } from 'react'
import { Alert02Icon, ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { FILE_LIST_LIMIT } from '@shared/files'
import { PaneIcon } from '@renderer/features/shell/panel-button'

/**
 * Top warning notice shown in the Files tree and file filter when a project exceeds
 * FILE_LIST_LIMIT. Explains that filtering and `@` mentions only cover loaded files, that
 * truncated folders expand on demand, and advises checking `.gitignore`.
 */
export function TruncatedListNotice({
  truncated,
  truncatedRoots,
  defaultOpen = true,
}: {
  truncated: boolean
  /** Optional workspace root labels when shown in a multi-folder project. */
  truncatedRoots?: readonly string[]
  defaultOpen?: boolean
}) {
  const { t } = useTranslation('files')
  const [open, setOpen] = useState(defaultOpen)
  if (!truncated) return null

  return (
    <div
      role="status"
      className="kp-tree__truncated"
      data-truncated-list-notice=""
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className="kp-tree__truncated-toggle"
        aria-expanded={open}
        onClick={() => setOpen((shown) => !shown)}
      >
        <span className="kp-tree__truncated-chev" aria-hidden>
          <PaneIcon icon={ArrowRight01Icon} size={11} />
        </span>
        <PaneIcon icon={Alert02Icon} size={13} />
        <span className="min-w-0 flex-1 truncate">
          {t('tree.truncatedTitle', { limit: FILE_LIST_LIMIT })}
        </span>
      </button>
      {open && (
        <div className="kp-tree__truncated-body">
          <p className="kp-tree__truncated-desc">{t('tree.truncatedHint')}</p>
          {truncatedRoots && truncatedRoots.length > 0 && (
            <p className="kp-tree__truncated-roots">
              {t('tree.truncatedRoots', { roots: truncatedRoots.join(', ') })}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
