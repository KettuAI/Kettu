import type { ReactNode } from 'react'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'

export type ListFailedProps = {
  retrying?: boolean
  onRetry: () => void
  children?: ReactNode
} & ({ error: string; text?: string } | { error?: undefined; text: string })

/**
 * Above a list, that it could not be read again and may be out of date, with why and Try again.
 * `text` replaces that message where something else failed; `children` go into detail below it.
 */
export function ListFailed({ error, text, retrying = false, onRetry, children }: ListFailedProps) {
  const { t } = useTranslation('common')
  return (
    <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
      <div className="grid min-w-0 gap-1">
        <div role="alert" className="flex items-start gap-1.5 text-small text-danger">
          <span className="grid h-lh shrink-0 place-items-center" aria-hidden>
            <HugeiconsIcon icon={Alert02Icon} size={13} strokeWidth={1.9} />
          </span>
          <span className="min-w-0 wrap-anywhere">{text ?? t('listFailed.stale', { error })}</span>
        </div>
        {children}
      </div>
      <Button
        variant="outline"
        size="compact"
        disabled={retrying}
        aria-busy={retrying}
        onClick={onRetry}
      >
        {t('listFailed.retry')}
      </Button>
    </div>
  )
}
