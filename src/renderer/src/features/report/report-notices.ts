import { useEffect } from 'react'
import { noticeToast, toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { openReport, watchRecording } from '@renderer/stores/report'

async function restartWithoutGraphics(): Promise<void> {
  try {
    await window.kettu.graphics.setAcceleration(false)
    await window.kettu.graphics.restart()
  } catch (error) {
    toast(errorMessage(error))
  }
}

/** Follows the recording of steps, and tells once of an unexpected quit, with Report a problem. */
export function useReportNotices(): void {
  useEffect(() => {
    if (isWeb) return
    const unwatch = watchRecording()
    void Promise.all([
      window.kettu.report.crashNotice(),
      window.kettu.graphics.get().catch(() => null),
    ]).then(([at, graphics]) => {
      const t = i18n.getFixedT(null, 'report')
      // It names the cause and what helps, so it stands in for the notice of the quit itself.
      if (graphics?.crashedLastRun) {
        noticeToast(
          t('graphicsNotice.title'),
          { label: t('graphicsNotice.action'), onClick: () => void restartWithoutGraphics() },
          () => {
            void window.kettu.graphics.dismissNotice()
            if (at !== null) void window.kettu.report.dismissCrashNotice()
          },
        )
        return
      }
      if (at === null) return
      noticeToast(
        t('crashNotice'),
        // The last run's start is all that is known of it; today covers the usual case.
        {
          label: t('reportProblem'),
          onClick: () => void openReport({ origin: 'crash', range: { kind: 'today' } }),
        },
        () => void window.kettu.report.dismissCrashNotice(),
      )
    })
    return unwatch
  }, [])
}
