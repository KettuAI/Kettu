// Reporting something from its page: with its own picture, and the way to its maker for what is
// only broken.

import type { ComponentProps } from 'react'
import type { TalkAbout } from './item-social'
import { ReportDialog } from './report-dialog'
import { useGiveFeedback } from './use-feedback'

type Asked<T> = T extends unknown ? Omit<T, 'tile' | 'onBroken'> : never

export function ItemReport({
  about,
  ...report
}: Asked<ComponentProps<typeof ReportDialog>> & { about: TalkAbout }) {
  const feedback = useGiveFeedback(about)
  return (
    <>
      <ReportDialog
        {...report}
        tile={about.tile}
        onBroken={about.listing || about.repository ? feedback.open : undefined}
      />
      {feedback.dialog}
    </>
  )
}
