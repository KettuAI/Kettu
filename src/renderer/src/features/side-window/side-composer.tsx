// Side chat composer helpers: inline error strip with an optional quick revert action.

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

/** What went wrong with a message, in place of the line under a session's composer. */
export function SideError({
  text,
  onRevert,
}: {
  text: string
  onRevert?: (() => void) | null
}): ReactNode {
  const { t } = useTranslation('session')
  return (
    <p role="alert" title={text} className="ks-side__error">
      <span>{text}</span>
      {onRevert && (
        <button type="button" className="ks-side-cost__back" onClick={onRevert}>
          {t('side.model.revert')}
        </button>
      )}
    </p>
  )
}
