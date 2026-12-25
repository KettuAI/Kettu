// Tips on a work's page: a painting whose mug holds the coins the work was given, with the last
// words someone left and what this account gave. Its own maker sees what came in instead.

import { useState } from 'react'
import { ArrowRight01Icon, FavouriteIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketListingTips } from '@shared/market-people'
import { Icon } from '@renderer/components/affect/app-shell'
import type { TalkAbout } from './item-social'
import { MarketButton } from './market-ui'
import { usePeople } from './people-data'
import { openPublishOn } from './publish-view'
import { TipCoin } from './tip-coin'
import { TipDialog, TippersDialog } from './tip-dialog'
import { usePointsWord } from './tip-words'
import { useTipMug } from './use-tip-mug'

export function TipBox({ about }: { about: TalkAbout }) {
  const { listing, tips } = about
  // Kettu's own works, and services and skills whose makers are not on Kettu, take no tips.
  if (!listing || !tips?.accepts || about.maker?.kettu) return null
  return <TipPainting key={listing} listing={listing} about={about} />
}

function TipPainting({ listing, about }: { listing: string; about: TalkAbout }) {
  const { t } = useTranslation('marketplace')
  const points = usePointsWord()
  const { data } = usePeople({ do: 'tips', listing })
  const [open, setOpen] = useState<'tip' | 'who' | null>(null)
  const sum = data?.sum ?? about.tips?.sum ?? 0
  const people = data?.people ?? about.tips?.people ?? 0
  const { host, canvas, count, wakes } = useTipMug('card', sum)
  const yours = data?.yours ?? null
  const words = lastWords(data)
  const who = about.maker?.name ?? ''
  return (
    <>
      <section ref={host} className="mkt-tip-box" aria-label={t('market.tips.title')} {...wakes}>
        <div className="mkt-tip-pic">
          <div className="mkt-tip-mug" aria-hidden>
            <canvas ref={canvas} />
          </div>
          <div className="mkt-tip-sky">
            {sum > 0 ? (
              <button type="button" className="mkt-tip-sum" onClick={() => setOpen('who')}>
                <span>
                  <TipCoin />
                  <b ref={count} />
                </span>
                <small>
                  {t('market.tips.people', { count: people, value: people })}
                  <Icon icon={ArrowRight01Icon} size={12} />
                </small>
              </button>
            ) : (
              <p className="mkt-tip-first">{t('market.tips.first')}</p>
            )}
          </div>
          {about.mine ? (
            <MarketButton className="mkt-tip-go" onClick={() => openPublishOn('tips')}>
              {t('market.tips.seeMine')}
            </MarketButton>
          ) : (
            <MarketButton className="mkt-tip-go" onClick={() => setOpen('tip')}>
              <TipCoin />
              {t(yours ? 'market.tips.again' : 'market.tips.tip')}
            </MarketButton>
          )}
        </div>
        {words || yours ? (
          <div className="mkt-tip-notes">
            {words && (
              <p className="mkt-tip-quote" title={words.said} data-selectable="">
                {t('market.tips.quote', { words: words.said })}
                <small>{words.by || t('market.person.anonymous')}</small>
              </p>
            )}
            {yours && (
              <p className="mkt-tip-gave">
                <Icon icon={yours.thanked ? FavouriteIcon : Tick02Icon} size={14} />
                <span>
                  {t(yours.thanked ? 'market.tips.thanked' : 'market.tips.gave', {
                    amount: points(yours.sum),
                    who,
                  })}
                </span>
              </p>
            )}
          </div>
        ) : (
          !about.mine && (
            <div className="mkt-tip-notes mkt-tip-notes--n">
              <p className="mkt-tip-quote">{t('market.tips.eachCoin')}</p>
            </div>
          )
        )}
      </section>
      <TipDialog
        open={open === 'tip'}
        onOpenChange={(next) => setOpen(next ? 'tip' : null)}
        about={about}
        listing={listing}
      />
      <TippersDialog
        open={open === 'who'}
        onOpenChange={(next) => setOpen(next ? 'who' : null)}
        onTip={about.mine ? null : () => setOpen('tip')}
        about={about}
        tips={data}
        sum={sum}
        people={people}
      />
    </>
  )
}

/** The newest words anyone left with a tip. */
function lastWords(tips: MarketListingTips | null): { said: string; by: string } | null {
  for (const giver of tips?.items ?? []) {
    const said = giver.said[0]
    if (said) return { said, by: giver.by?.name || giver.by?.handle || '' }
  }
  return null
}
