import { LinkSquare02Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ReferenceErrorKind } from '@shared/git'
import { GitButton } from '../parts/button'

/** Why a pull request's files or checks could not be read, with a retry and the way to GitHub. */
export function PullPartFailed({
  title,
  error,
  busy,
  onRetry,
  onOpen,
}: {
  title: string
  error: { message: string; kind: ReferenceErrorKind }
  busy: boolean
  onRetry: () => void
  onOpen: () => void
}) {
  const { t } = useTranslation('git')
  const reason =
    error.kind === 'gh-missing'
      ? t('thread.pull.ghMissing')
      : error.kind === 'gh-signed-out'
        ? t('thread.pull.signedOut')
        : error.kind === 'network'
          ? t('ref.networkFailed')
          : t('ref.unreadable')
  return (
    <div className="flex flex-col items-start gap-2.5 py-2">
      <p className="text-small font-medium text-primary">{title}</p>
      <p className="text-small text-secondary">{reason}</p>
      {error.kind !== 'gh-missing' && error.kind !== 'gh-signed-out' && (
        <p className="font-mono text-meta text-tertiary wrap-anywhere">{error.message}</p>
      )}
      <div className="flex items-center gap-2">
        <GitButton
          inRow
          icon={RefreshIcon}
          busy={busy}
          label={t('thread.failed.retry')}
          onClick={onRetry}
        />
        <GitButton
          inRow
          icon={LinkSquare02Icon}
          label={t('thread.openOnGitHub')}
          onClick={onOpen}
        />
      </div>
    </div>
  )
}
