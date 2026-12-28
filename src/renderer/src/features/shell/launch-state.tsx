import { useTranslation } from 'react-i18next'
import { retryHostState } from '@renderer/app/bootstrap'
import { FailedState } from '@renderer/features/session/session-states'
import { TopBar } from '@renderer/features/shell/top-bar'
import { isWeb } from '@renderer/lib/platform'
import { useProjectsStore } from '@renderer/stores/projects'
import { RefreshCacheFooter } from '@renderer/web/refresh-cache-action'

/** The main area until launch knows what to show: empty under the launch cover, or the failure. */
export function LaunchState() {
  const { t } = useTranslation('shell')
  const error = useProjectsStore((s) => s.error)

  if (!error) {
    return (
      <div data-kettu-region="launch" className="flex h-full flex-col">
        <TopBar>{null}</TopBar>
      </div>
    )
  }
  return (
    <div data-kettu-region="launch" className="flex h-full flex-col">
      <TopBar>{null}</TopBar>
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 pb-10">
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
    </div>
  )
}
