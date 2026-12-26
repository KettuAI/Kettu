// The page of a publish under review: the page of the thing itself, as everyone will see it, with
// every part of it written where it stands. A first publish, a refused one and a new version are
// all this page.

import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { publishFlowSourceLabel } from '@shared/market-publish-flow'
import { ItemFrame, ItemGone } from './item-frame'
import { homeShort } from './model'
import { DraftPage } from './publish-draft'
import { pickPublishCandidate, usePublishFlow, type PublishFlow } from './publish-flow'
import { NoReview } from './publish-nothing'
import { usePublishReview } from './publish-review-state'
import { openPublishOn } from './publish-view'
import './market-publish.css'

export function PublishReviewPage({ id, back }: { id: string; back: () => void }) {
  const { t } = useTranslation('marketplace')
  const flow = usePublishFlow(id)
  if (flow) return <ReviewBody key={flow.id} flow={flow} back={back} />
  return (
    <ItemFrame back={{ label: t('market.publish.title'), onBack: back }}>
      <ItemGone
        icon={Cancel01Icon}
        title={t('publishFlow.review.closedTitle')}
        line={t('publishFlow.review.closedText')}
      />
    </ItemFrame>
  )
}

function ReviewBody({ flow, back }: { flow: PublishFlow; back: () => void }) {
  const { t } = useTranslation('marketplace')
  const review = usePublishReview(flow, {
    leave: back,
    // Where it went is among the works: in review, or out.
    published: () => openPublishOn('works'),
  })
  const { ask } = review
  const source = publishFlowSourceLabel(flow, ask ? (flow.staged ? ask.item.name : ask.folder) : '')
  if (ask && review.text) return <DraftPage review={review} flow={flow} />
  return (
    <NoReview
      review={review}
      source={source}
      back={{ label: t('market.publish.title'), onBack: review.leave }}
      onPick={(candidate) => {
        if (!candidate.path) return
        pickPublishCandidate(flow.id, {
          path: candidate.path,
          subpath: candidate.subpath,
          localLabel: homeShort(candidate.path),
        })
        review.startOver()
      }}
    />
  )
}
