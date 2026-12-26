// What stands in a draft's place while there is none: its folder is checked, could not be, holds
// several things to pick from or a plugin of another tool to convert, or nothing to publish.

import { Alert02Icon, PlugSocketIcon, Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishCandidate } from '@shared/market-inspect'
import { ItemBones, ItemFrame, ItemGone, type ItemBack } from './item-frame'
import { MarketDialogError } from './market-dialog'
import { MarketButton, PageHeading } from './market-ui'
import { glideMarketRows, opens } from './market-rows'
import { ProblemList } from './publish-parts'
import type { PublishReview } from './publish-review-state'
import { NewTile } from './publish-tile'
import { useKindName } from './publish-sources'

export function NoReview({
  review,
  source,
  back,
  onPick,
}: {
  review: PublishReview
  /** The folder or the repository, as people know it. */
  source: string
  back: ItemBack
  onPick: (candidate: PublishCandidate) => void
}) {
  const { t } = useTranslation(['marketplace', 'session'])
  const kindName = useKindName()
  const { plan, checking, checkError, checkAgain, fixWithAgent, failure } = review
  if (checkError) {
    return (
      <ItemFrame back={back}>
        <ItemGone
          icon={Alert02Icon}
          title={t('marketplace:publishFlow.review.checkFailed', { source })}
          line={checkError}
        >
          <MarketButton onClick={checkAgain}>
            {t('marketplace:publishFlow.review.checkAgain')}
          </MarketButton>
        </ItemGone>
      </ItemFrame>
    )
  }
  if (checking || !plan) {
    return (
      <ItemFrame back={back}>
        <p className="sr-only" role="status">
          {t('marketplace:published.dialogs.folder.checking', { folder: source })}
        </p>
        <ItemBones />
      </ItemFrame>
    )
  }
  if (plan.candidates && plan.candidates.length > 0) {
    return (
      <ItemFrame back={back}>
        <PageHeading title={t('marketplace:market.publish.which')} line={source} />
        <div ref={glideMarketRows} className="mkt-pub mkt-pub--pick">
          {plan.candidates.map((candidate) => (
            <div
              key={`${candidate.kind}:${candidate.subpath}`}
              className="mkt-pubrow"
              {...opens(() => candidate.path && onPick(candidate))}
              aria-disabled={!candidate.path || undefined}
            >
              <NewTile kind={candidate.kind} slug={candidate.slug ?? candidate.subpath} />
              <div>
                <b>{candidate.name}</b>
                <small>
                  {[kindName(candidate.kind), candidate.version].filter(Boolean).join(' · ')}
                </small>
              </div>
              <MarketButton disabled={!candidate.path} onClick={() => onPick(candidate)}>
                {t('marketplace:market.publish.openDraft')}
              </MarketButton>
            </div>
          ))}
        </div>
      </ItemFrame>
    )
  }
  if (plan.convertible) {
    return (
      <ItemFrame back={back}>
        <ItemGone
          icon={PlugSocketIcon}
          title={t('marketplace:published.dialogs.folder.convertTitle', {
            harness: t(`session:marketPublish.harness.${plan.convertible}`),
          })}
          line={t('marketplace:published.dialogs.folder.convertText')}
        >
          <MarketButton look="main" busy={review.converting} onClick={() => void review.convert()}>
            {t('marketplace:published.dialogs.folder.convert')}
          </MarketButton>
        </ItemGone>
        <MarketDialogError>{failure?.message ?? null}</MarketDialogError>
      </ItemFrame>
    )
  }
  return (
    <ItemFrame back={back}>
      <ItemGone
        icon={Search01Icon}
        title={t('marketplace:published.dialogs.folder.nothing')}
        line={t('marketplace:published.dialogs.folder.nothingText')}
      >
        <MarketButton onClick={checkAgain}>
          {t('marketplace:publishFlow.review.checkAgain')}
        </MarketButton>
        <MarketButton look="main" onClick={fixWithAgent}>
          {t('marketplace:market.publish.agentFix')}
        </MarketButton>
      </ItemGone>
      <ProblemList problems={plan.problems} />
    </ItemFrame>
  )
}
