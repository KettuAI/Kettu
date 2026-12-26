// Where publishing starts from anywhere in the Marketplace: something new, a listing's new version,
// or Publish on something of this computer. Signed in, it opens the sheet, or the page of a known
// folder or archive; signed out with Kettu cloud on, it opens Publish, where signing in is.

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
import {
  openPublishReview,
  reviewPlan,
  useSheetRequest,
  useVersionRequest,
  type PublishSource,
} from './publish-flow'
import { useCanPublishNow } from './published-hooks'

const PublishSheet = lazyPart(() =>
  import('./publish-sheet').then((module) => ({ default: module.PublishSheet })),
)

const NewVersionHost = lazyPart(() =>
  import('./publish-version').then((module) => ({ default: module.NewVersionHost })),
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

/** Everything publishing opens over a page: the way to publish something new, and a new version. */
export function PublishSheetHost() {
  const asksVersion = useVersionRequest((s) => s.listing !== null)
  return (
    <>
      <NewListing />
      {asksVersion && (
        <PartBoundary>
          <NewVersionHost />
        </PartBoundary>
      )}
    </>
  )
}

/** The sheet or the review of a source while it is asked for; signed out routes to Publish. */
function NewListing() {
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
