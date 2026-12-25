import { useTranslation } from 'react-i18next'
import { recheckMissingProjects, useIsRecheckingMissingHost } from '@renderer/app/missing-projects'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'

/** Inline missing-folder error line for New Session, with a one-click Recheck action. */
export function MissingProjectNote({
  projectError,
  projectPath,
}: {
  projectError: string | null
  projectPath: string | null
}) {
  const { t } = useTranslation('session')
  const hostId = projectPath ? hostOfPath(projectPath) : null
  const checking = useIsRecheckingMissingHost(hostId)
  const message = projectError ?? t('newSession.missingLine')
  return (
    <p className="kettu-start__error flex items-center gap-2" title={message}>
      <span className="min-w-0 truncate">{message}</span>
      {!projectError && projectPath && (
        <button
          type="button"
          disabled={checking}
          onClick={() => void recheckMissingProjects(projectPath)}
          className={cn(
            'shrink-0 cursor-pointer whitespace-nowrap bg-transparent p-0 text-(--control-on) hover:underline',
            checking && 'cursor-default opacity-60',
          )}
        >
          {checking ? t('newSession.rechecking') : t('newSession.recheck')}
        </button>
      )}
    </p>
  )
}
