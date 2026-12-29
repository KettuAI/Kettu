// The page of a card for replies: the card itself as it stands in one, when agents use it and what
// it can and cannot reach.

import { useEffect } from 'react'
import {
  ArrowUp02Icon,
  Delete02Icon,
  File02Icon,
  LayoutTable01Icon,
  SparklesIcon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadCards, setCardEnabled } from '@renderer/stores/market-cards'
import { useHostAway } from '@renderer/stores/window-host'
import { errorMessage } from '@renderer/lib/host'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useGetCard, useListingCard, useRemoveCard } from './card-get'
import { CardSample } from './card-sample'
import { ItemNotice } from './item-frame'
import { listingLinks } from './item-page-facts'
import { NeedsKettuNotice, PreviewButton, UpdateKettu } from './listed-parts'
import type { ListedPageProps } from './listed-page'
import { installsFact, licenseFact, linkFact, versionFact } from './market-facts'
import { ItemButton, ItemPage, MoreMenu } from './market-item'
import { ReadmeShelf, ShotsShelf } from './market-item-parts'
import { MarketButton, MarketStatus, Shelf, Tray, TrayLine } from './market-ui'
import { itemKey } from './model'
import { tryInNewSession } from './ready'
import { cardSubject } from './tile-art'
import { ItemTile } from './tiles'
import { listingAbout, useListedItem } from './use-listed-item'

export function ListedCardPage({
  listing,
  screenshots = [],
  tab,
  back,
  preview = false,
}: ListedPageProps) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const offline = useHostAway(hostId) !== null
  const item = useListedItem(listing, { preview })
  const { name } = item
  const here = useListingCard(listing.id)
  const card = preview ? undefined : here
  const { busy, get } = useGetCard()
  const remove = useRemoveCard()
  useEffect(() => void loadCards(hostId), [hostId])

  const newer = card !== undefined && card.version !== listing.version
  const needs = card && !newer ? null : item.needs
  const says = card ?? listing.card
  const subject = cardSubject(listing.slug)
  const uninstall = async () => {
    if (card && (await remove(card)) && tab === 'installed') back.onBack()
  }
  const turn = (on: boolean) =>
    card &&
    void setCardEnabled(hostId, card.ref, on).catch((error: unknown) =>
      toast(errorMessage(error), undefined, { tone: 'warning' }),
    )

  return (
    <>
      <ItemPage
        item={itemKey({ kind: 'community', id: listing.id })}
        back={back}
        tile={<ItemTile subject={subject} size="big" />}
        name={name}
        kindLabel={t('market.one.card')}
        line={item.line}
        about={listingAbout(listing, {
          name,
          kind: 'card',
          tile: <ItemTile subject={subject} />,
          installed: card !== undefined,
          version: card?.version,
        })}
        action={
          preview ? (
            <PreviewButton>{t('market.do.install')}</PreviewButton>
          ) : needs ? (
            <UpdateKettu />
          ) : card ? (
            <ItemButton deed="own" onClick={() => tryInNewSession(hostId)}>
              {t('market.do.tryNew')}
            </ItemButton>
          ) : (
            <ItemButton
              deed="get"
              busy={busy}
              disabled={offline}
              onClick={() => void get(listing.id)}
            >
              {t(busy ? 'market.is.installing' : 'market.do.install')}
            </ItemButton>
          )
        }
        menu={
          <MoreMenu
            name={name}
            actions={[
              item.share,
              item.report,
              card && {
                label: t('market.do.uninstall'),
                icon: Delete02Icon,
                danger: true,
                divider: true,
                disabled: offline,
                onSelect: () => void uninstall(),
              },
            ]}
          />
        }
        state={
          card && (
            <MarketStatus tone={card.enabled ? 'ok' : 'off'}>
              {t(card.enabled ? 'market.is.on' : 'market.is.off')}
            </MarketStatus>
          )
        }
        toggle={
          card && (
            <SettingSwitch
              label={t('listing.switch', { name })}
              checked={card.enabled}
              disabled={offline}
              onChange={turn}
            />
          )
        }
        facts={[
          installsFact(t, listing.visibility === 'private' ? null : listing.installs),
          { label: t('market.facts.worksWith'), value: t('market.facts.allAgents') },
          versionFact(t, card?.version ?? listing.version),
          licenseFact(t, listing.license),
          linkFact(t, listingLinks(listing)),
        ]}
        notice={
          needs ? (
            <NeedsKettuNotice needs={needs} />
          ) : newer ? (
            <ItemNotice
              icon={ArrowUp02Icon}
              title={t('market.is.updateReady', { version: listing.version })}
            >
              <MarketButton
                deed="new"
                busy={busy}
                disabled={offline}
                onClick={() => void get(listing.id)}
              >
                {t('market.do.update')}
              </MarketButton>
            </ItemNotice>
          ) : null
        }
      >
        {!preview && <CardSample of={listing} />}
        <Shelf title={t('market.item.canDo')}>
          <Tray>
            <TrayLine
              icon={SparklesIcon}
              title={t('cards.needs.uses')}
              line={says ? t('cards.needs.usesDetail', { use: says.use }) : t('cards.where')}
            />
            {says && says.columns.length > 0 && (
              <TrayLine
                icon={LayoutTable01Icon}
                title={t('redesign.adds.columns')}
                line={says.columns.join(', ')}
              />
            )}
            <TrayLine
              icon={WifiDisconnected01Icon}
              title={t('cards.needs.offline')}
              line={t('cards.needs.offlineDetail')}
            />
            <TrayLine
              icon={File02Icon}
              title={t('cards.needs.falls')}
              line={t('cards.needs.fallsDetail')}
            />
          </Tray>
        </Shelf>
        {screenshots.length > 0 && (
          <ShotsShelf
            images={screenshots.map((src, index) => ({
              src,
              alt: t('itemPage.v5.screenshotAlt', { name, count: index + 1 }),
            }))}
          />
        )}
        {item.readme && (
          <ReadmeShelf original={item.readme.original} versions={item.readme.versions} />
        )}
      </ItemPage>
      {item.dialogs}
    </>
  )
}
