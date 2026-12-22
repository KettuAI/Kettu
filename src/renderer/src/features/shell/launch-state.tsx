import { useTranslation } from 'react-i18next'
import { retryHostState } from '@renderer/app/bootstrap'
import { FailedState } from '@renderer/features/session/session-states'
import { isWeb } from '@renderer/lib/platform'
import { useProjectsStore } from '@renderer/stores/projects'
import { RefreshCacheFooter } from '@renderer/web/refresh-cache-action'

/** The main area until launch knows what to show: empty under the launch cover, or the failure. */
export function LaunchState() {
  const { t } = useTranslation('shell')
  const error = useProjectsStore((s) => s.error)

  if (!error) return <div data-kettu-region="launch" className="h-full" />
  return (
    <div data-kettu-region="launch" className="flex h-full items-center justify-center px-6 pb-10">
      <div className="w-full max-w-[calc(460px*var(--ui-scale))]">
        <FailedState
          title={t('launch.loadFailed')}
          message={error}
          onRetry={() => void retryHostState()}
          report={{ hostId: null }}
        />
        {isWeb && <RefreshCacheFooter className="mt-3 justify-center" />}
      </div>
    </div>
  )
}
