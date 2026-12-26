// What can be done with the versions of a listing that wait for its publisher.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { classifySheetPlan, startReviewFailureMessage } from '@shared/market-publish-flow'
import type { MineListing, SourceDraft } from '@shared/market-publish'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { openPublishReview } from './publish-flow'
import { usePublishedStore } from './published-hooks'

/** What a waiting version is of: its release, else its commit. */
export function draftName(draft: SourceDraft): string {
  return draft.tag ?? draft.commit?.slice(0, 7) ?? ''
}

export function useSourceDrafts(
  listing: MineListing,
  /** Called with the publish that opened on a waiting version. */
  onOpened?: (flow: string) => void,
) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const store = usePublishedStore()
  const [busy, setBusy] = useState<string | null>(null)
  const run = async (key: string, work: () => Promise<void>) => {
    if (busy !== null) return
    setBusy(key)
    try {
      await work()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(null)
    }
  }
  /** Reads the version's files at its commit and opens the publish page on them. */
  const review = async (draft: string) => {
    const plan = await scope.request('market.checkSourceDraft', { id: listing.id, draft })
    const action = classifySheetPlan(plan)
    if (action.kind === 'review') onOpened?.(openPublishReview(action.init))
    else {
      const nothing = t('publishFlow.sheet.error.nothingText')
      toast(startReviewFailureMessage(plan, nothing), undefined, { tone: 'warning' })
    }
  }
  return {
    busy,
    open: (draft: SourceDraft) => void run(draft.id, () => review(draft.id)),
    dismiss: (draft: SourceDraft) =>
      void run(`dismiss:${draft.id}`, async () => {
        await scope.request('market.dismissSourceDraft', { id: listing.id, draft: draft.id })
        await store.getState().load()
      }),
    update: () =>
      void run('update', async () => {
        const draft = await scope.request('market.createSourceDraft', { id: listing.id })
        if (!draft) {
          toast(t('githubSource.upToDate', { name: listing.name }))
          return
        }
        void store.getState().load()
        await review(draft.id)
      }),
  }
}
