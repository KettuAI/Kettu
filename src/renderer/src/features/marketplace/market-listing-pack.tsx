// The page of a pack of Bot avatars: its characters, each with the face it makes while its Bot
// works, waits or is done.

import { useEffect, useState } from 'react'
import { Delete02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { resolveAvatarLocalizedName, type AvatarPackState } from '@shared/avatar-packs'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useAvatarPacksStore } from '@renderer/stores/avatar-packs'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostAway } from '@renderer/stores/window-host'
import { listingLinks } from './item-page-facts'
import { NeedsKettuNotice, PreviewButton, UpdateKettu } from './listed-parts'
import { listingAbout, useListedItem } from './use-listed-item'
import type { ListedPageProps } from './listed-page'
import { ItemButton, ItemPage, MoreMenu } from './market-item'
import { ReadmeShelf, ShotsShelf } from './market-item-parts'
import { installsFact, linkFact, versionFact } from './market-facts'
import { packStage } from './look-colors'
import { PackTile } from './market-tiles'
import { MarketStatus } from './market-ui'
import { itemKey } from './model'
import { CommunitySampleThumb, PackAvatarThumb } from './pack-faces'
import { useListingPack } from './use-listing-pack'
import { avatarPackReady, chooseBotAvatar } from './ready'

/** The faces in the order a Bot goes through them. */
const FACES = ['idle', 'working', 'needs', 'done', 'paused'] as const satisfies AvatarPackState[]

const FACE_SIZE = 74

export function ListedPackPage({
  listing,
  avatarPackPreviews,
  screenshots = [],
  tab,
  back,
  preview = false,
}: ListedPageProps) {
  const { t, i18n } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const offline = useHostAway(hostId) !== null
  const item = useListedItem(listing, { preview })
  const { name } = item
  const here = useListingPack(listing.id)
  const pack = preview ? undefined : here
  const users = useBotsStore((s) =>
    pack
      ? Object.values(s.byId).filter(
          ({ avatar }) => avatar.kind === 'pack' && avatar.packId === pack.id,
        ).length
      : 0,
  )
  const hasBots = useBotsStore((s) => Object.keys(s.byId).length > 0)
  const { refresh, installMarketplace, remove } = useAvatarPacksStore.getState()
  const [busy, setBusy] = useState(false)
  const [face, setFace] = useState<AvatarPackState>('idle')
  useEffect(() => {
    void refresh(hostId)
  }, [hostId, refresh])

  const summary = listing.avatarPack
  const looks = { ...listing, avatarPackPreviews }
  const states = pack?.states ?? summary?.states ?? FACES
  const links = listingLinks(listing)
  const needs = pack ? null : item.needs
  const uninstall = async (id: string) => {
    try {
      await remove(id, hostId)
      toast(
        t('market.get.gone', { name }),
        { label: t('market.do.undo'), onClick: () => void install(true) },
        { tone: 'success' },
      )
      if (tab === 'installed') back.onBack()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }
  const install = async (again = false) => {
    setBusy(true)
    try {
      const got = await installMarketplace(listing.id, hostId)
      if (again) toast(t('market.get.back', { name }), undefined, { tone: 'success' })
      else avatarPackReady(name, () => void remove(got.id, hostId).catch(() => {}))
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <ItemPage
        item={itemKey({ kind: 'community', id: listing.id })}
        back={back}
        tile={<PackTile item={looks} pack={pack} size="big" />}
        name={name}
        kindLabel={t('market.one.avatarPack')}
        line={item.line}
        about={listingAbout(listing, {
          name,
          kind: 'avatarPack',
          tile: <PackTile item={looks} pack={pack} />,
          installed: pack !== undefined,
          version: pack?.version,
        })}
        action={
          preview ? (
            <PreviewButton>{t('market.do.install')}</PreviewButton>
          ) : pack ? (
            hasBots && (
              <ItemButton deed="own" onClick={chooseBotAvatar}>
                {t('market.do.giveToBot')}
              </ItemButton>
            )
          ) : needs ? (
            <UpdateKettu />
          ) : (
            <ItemButton deed="get" busy={busy} disabled={offline} onClick={() => void install()}>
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
              pack && {
                label: t('market.do.uninstall'),
                icon: Delete02Icon,
                danger: true,
                divider: true,
                disabled: offline,
                onSelect: () => void uninstall(pack.id),
              },
            ]}
          />
        }
        state={
          pack && (
            <MarketStatus tone={users > 0 ? 'ok' : 'off'}>
              {users > 0
                ? t('market.is.inUseByBot', { count: users, value: users })
                : t('market.is.unused')}
            </MarketStatus>
          )
        }
        facts={[
          installsFact(t, listing.visibility === 'private' ? null : listing.installs),
          {
            label: t('market.facts.characters'),
            value: String(pack?.avatars.length ?? summary?.count ?? ''),
          },
          { label: t('market.facts.expressions'), value: String(states.length) },
          versionFact(t, pack?.version ?? listing.version),
          linkFact(t, links),
        ]}
        notice={needs ? <NeedsKettuNotice needs={needs} /> : null}
      >
        <div className="mkt-stage">
          <div className="mkt-pic__v mkt-cast" style={packStage(listing.id)}>
            {pack
              ? pack.avatars.map((avatar) => (
                  <span
                    key={avatar.id}
                    title={resolveAvatarLocalizedName(avatar.name, avatar.locales, i18n.language)}
                  >
                    <PackAvatarThumb
                      pack={pack}
                      avatar={avatar}
                      state={face}
                      size={FACE_SIZE}
                      hostId={hostId}
                      // A face drawn for the state shows it by itself.
                      showMark={!avatar.states[face]}
                    />
                  </span>
                ))
              : (summary?.sample ?? []).map((sample) => (
                  <span key={sample.id} title={sample.name}>
                    <CommunitySampleThumb
                      sample={sample}
                      previews={avatarPackPreviews?.[sample.id]}
                      state={face}
                      size={FACE_SIZE}
                      hostId={hostId}
                      showMark={!sample.states[face] && !avatarPackPreviews?.[sample.id]?.[face]}
                    />
                  </span>
                ))}
          </div>
          <div className="mkt-stage__f">
            <SegmentedControl
              variant="tray"
              aria-label={t('market.facts.expressions')}
              value={face}
              onChange={setFace}
              options={FACES.filter((state) => states.includes(state)).map((value) => ({
                value,
                label: t(`market.face.${value}`),
              }))}
            />
          </div>
        </div>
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
