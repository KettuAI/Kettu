// The page of a skill published on the Kettu Marketplace.

import { useTranslation } from 'react-i18next'
import { kettuId } from '@shared/market-community'
import type { MarketSkill } from '@shared/marketplace'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { updateCommunitySkill } from './actions'
import { useBusy } from './hooks'
import { ItemAlert } from './item-frame'
import { listingLinks } from './item-page-facts'
import { NeedsKettuNotice, PreviewButton, UpdateKettu } from './listed-parts'
import { useListedItem } from './use-listed-item'
import type { ListedPageProps } from './listed-page'
import { ReadmeShelf, ShotsShelf } from './market-item-parts'
import { licenseFact, sourceFact, updatedFact, versionFact, websiteFact } from './market-facts'
import { listingMaker } from './makers'
import { itemKey, updateFor } from './model'
import { getSkill, listingSkillGet } from './skill-get'
import { SkillComputers } from './skill-page'
import { useSameName } from './use-same-name'
import { useSkillFiles } from './skill-files'
import { SkillView } from './skill-view'
import { communitySubject } from './tile-art'
import { ItemTile } from './tiles'

/** What the version here is behind; null when it is the newest, or not here. */
function newerThan(listing: ListedPageProps['listing'], kept: MarketSkill | null): string | null {
  if (!kept) return null
  return updateFor(
    { state: 'listed', current: listing.version, versions: listing.versions },
    kept.version,
  )
}

export function ListedSkillPage(props: ListedPageProps) {
  const { listing, icon, preview = false, screenshots = [], tab, back } = props
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const words = useListedItem(listing, { preview })
  const id = kettuId(listing.id)
  const found = scope.useSettingsStore((s) =>
    s.settings.marketplace.skills.find((item) => item.id === id),
  )
  const kept = preview ? null : (found ?? null)
  const updating = useBusy(busyKey('community', listing.id))
  const same = useSameName(id, preview ? undefined : listing.slug)
  const files = useSkillFiles(id, kept ? 'installed' : null, kept?.version ?? null)
  const links = listingLinks(listing)
  const version = newerThan(listing, kept)
  const installable = listing.installable !== false && !words.needs && !same
  const subject = communitySubject({ ...listing, icon })
  const get = listingSkillGet(listing)
  return (
    <SkillView
      back={back}
      thing={{
        item: itemKey({ kind: 'community', id: listing.id }),
        id,
        name: words.name,
        slug: kept?.name ?? listing.slug,
        line: words.line,
        tile: (size) => <ItemTile subject={subject} size={size === 'big' ? 'big' : undefined} />,
        maker: listingMaker(listing),
        kept,
        files,
        examples: words.examples,
        tools: get.tools,
        repository: links.repository,
        website: links.homepage,
        listed: {
          listing: listing.id,
          mine: listing.mine,
          version: kept?.version ?? listing.version,
          issues: listing.issues ?? null,
          tips: listing.tips ?? null,
        },
        got: listing.installs,
        facts: [
          versionFact(t, kept?.version ?? listing.version),
          updatedFact(t, listing.updatedAt),
          licenseFact(t, listing.license),
          sourceFact(t, links.repository),
          websiteFact(t, links.homepage),
        ],
        get: installable ? () => void getSkill(scope, get) : null,
        instead: preview ? (
          <PreviewButton>{t('market.do.install')}</PreviewButton>
        ) : words.needs && !kept ? (
          <UpdateKettu />
        ) : undefined,
        update:
          version && kept && !words.needs
            ? { version, busy: updating, run: () => void updateCommunitySkill(scope, kept) }
            : null,
        notice:
          words.needs && !kept ? (
            <NeedsKettuNotice needs={words.needs} />
          ) : same && !kept ? (
            <ItemAlert title={t('skill.nameTaken', same)} />
          ) : undefined,
        menu: [words.share, words.report],
        shelves: (
          <>
            <ShotsShelf
              images={screenshots.map((src, i) => ({
                src,
                alt: t('itemPage.v5.screenshotAlt', { name: words.name, count: i + 1 }),
              }))}
            />
            {words.readme && <ReadmeShelf {...words.readme} />}
          </>
        ),
        computers: installable && !preview && (
          <SkillComputers
            id={id}
            name={listing.slug}
            tab={tab}
            onInstall={(on) => void getSkill(on, get)}
          />
        ),
        dialogs: words.dialogs,
      }}
    />
  )
}
