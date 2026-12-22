// Where publishing starts from anywhere in the Marketplace: the rail's Publish item, Your
// listings, a listing's New version, or Publish on a local item. Signed in, it opens the Publish
// sheet or the review page of a known folder/archive; signed out with Kettu cloud on, it opens
// Your listings so sign-in happens in one place.

import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { startReviewFailureMessage } from '@shared/market-publish-flow'
import { toast } from '@renderer/components/ui/toast'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { homeShort } from './model'
import { openPublishReview, reviewPlan, useSheetRequest, type PublishSource } from './publish-flow'
import { useCanPublishNow } from './published-hooks'

const PublishSheet = lazyPart(() =>
  import('./publish-sheet').then((module) => ({ default: module.PublishSheet })),
)

/** Starts the review of a source once, and lets go of the request. */
function StartReview({ source, onStarted }: { source: PublishSource; onStarted: () => void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const started = useRef(false)
  useEffect(() => {
    if (started.current) return
    started.current = true
    if (source.kind === 'folder') {
      openPublishReview({
        folder: source.path,
        label: homeShort(source.path),
        draftId: source.draftId,
      })
      onStarted()
      return
    }
    scope
      .request('market.checkZipPublish', {
        fileName: source.fileName,
        dataBase64: source.dataBase64,
      })
      .then(
        (plan) => {
          if (reviewPlan(plan)) return
          if (plan.stagedPath) {
            void scope
              .request('market.discardPublishStaging', { path: plan.stagedPath })
              .catch(() => {})
          }
          toast(
            startReviewFailureMessage(plan, t('publishFlow.sheet.error.nothingText')),
            undefined,
            {
              tone: 'warning',
            },
          )
        },
        (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
      )
      .finally(onStarted)
  }, [scope, source, onStarted, t])
  return null
}

/** The sheet or the review of a source while it is asked for; signed out routes to Your listings. */
export function PublishSheetHost() {
  const { open, asked, github, source } = useSheetRequest()
  const cloudOff = useCloudOffHere()
  const canPublish = useCanPublishNow()
  const close = useCallback(() => {
    useSheetRequest.setState({ open: false, source: null })
  }, [])

  useEffect(() => {
    if (!open || canPublish) return
    close()
    if (!cloudOff) openMarketplace({ tab: 'published' })
  }, [open, canPublish, cloudOff, close])

  if (!open || !canPublish) return null
  if (source) return <StartReview key={asked} source={source} onStarted={close} />
  return (
    <PartBoundary>
      <PublishSheet key={asked} github={github} onClose={close} />
    </PartBoundary>
  )
}
