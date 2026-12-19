// Where publishing starts from anywhere in the Marketplace: the Add menu, the account menu, Your
// listings, a listing's New version. It opens the Publish sheet, or the review page of a folder or
// archive that is already known. Signed out, it asks to sign in first.

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { startReviewFailureMessage } from '@shared/market-publish-flow'
import { toast } from '@renderer/components/ui/toast'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import { signIn } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { homeShort } from './model'
import { openPublishReview, reviewPlan, useSheetRequest, type PublishSource } from './publish-flow'
import { useCanPublishNow } from './published-hooks'
import { SignInToPublishDialog } from './sign-in-to-publish'

const PublishSheet = lazy(() =>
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

/** The sheet or the review of a source while it is asked for, or the sign-in before it. */
export function PublishSheetHost() {
  const { open, asked, github, source } = useSheetRequest()
  const { hostId } = useHostScope()
  const cloudOff = useCloudOffHere()
  const canPublish = useCanPublishNow()
  // The asking that went to sign in; the publish follows by itself once the account is there.
  const [signingIn, setSigningIn] = useState<number | null>(null)
  const close = useCallback(() => {
    useSheetRequest.setState({ open: false, source: null })
    setSigningIn(null)
  }, [])

  if (!open) return null
  if (canPublish) {
    if (source) return <StartReview key={asked} source={source} onStarted={close} />
    return (
      <Suspense fallback={null}>
        <PublishSheet key={asked} github={github} onClose={close} />
      </Suspense>
    )
  }
  if (signingIn === asked) return null
  return (
    <SignInToPublishDialog
      open
      onOpenChange={(next) => !next && close()}
      onSignIn={() => {
        if (hostId === null && !cloudOff) {
          setSigningIn(asked)
          void signIn()
          return
        }
        close()
        openMarketplace({ tab: 'published' })
      }}
    />
  )
}
