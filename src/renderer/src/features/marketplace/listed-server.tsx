// The page of an MCP server published on the Kettu Marketplace: a remote one or a command, or a
// bundle whose command is known once it is downloaded.

import { useTranslation } from 'react-i18next'
import { type BundleRef, kettuId } from '@shared/market-community'
import type { MarketServer } from '@shared/marketplace'
import { useHostScope } from '@renderer/stores/host-scope'
import { updateCommunityServer } from './actions'
import { BundleLine } from './bundle-install'
import { useBundleInstall, useBundleUpdate } from './use-bundle'
import { useBusy } from './hooks'
import { NeedsKettuNotice, PreviewButton, UpdateKettu } from './listed-parts'
import { useListedItem } from './use-listed-item'
import type { ListedPageProps } from './listed-page'
import { ReadmeShelf, ShotsShelf } from './market-item-parts'
import { licenseFact, sourceFact, updatedFact, versionFact, websiteFact } from './market-facts'
import { listingLinks } from './item-page-facts'
import { listingMaker } from './makers'
import { itemKey, updateFor } from './model'
import { ServerView, type ServerThing } from './server-view'
import { communitySubject } from './tile-art'
import { ItemTile } from './tiles'
import { busyKey } from '@renderer/stores/marketplace'

type Props = ListedPageProps & {
  kept: MarketServer | null
  bundled?: ServerThing['bundle']
  update?: ServerThing['update']
}

export function ListedServerPage(props: ListedPageProps) {
  const { useSettingsStore } = useHostScope()
  const id = kettuId(props.listing.id)
  const kept = useSettingsStore((s) => s.settings.marketplace.mcp.find((item) => item.id === id))
  const here = props.preview ? null : (kept ?? null)
  if (props.server || !props.bundle) return <ListedServer {...props} kept={here} />
  return here ? (
    <KeptBundle {...props} kept={here} />
  ) : (
    <NewBundle {...props} bundle={props.bundle} kept={null} />
  )
}

function NewBundle(props: Props & { bundle: BundleRef }) {
  const job = useBundleInstall(props.listing, <Tile {...props} />)
  return (
    <ListedServer {...props} bundled={{ ...job, line: <BundleLine bundle={props.bundle} /> }} />
  )
}

function KeptBundle(props: Props & { kept: MarketServer }) {
  const { listing, kept } = props
  const job = useBundleUpdate(kept, <Tile {...props} />)
  const version = newer(listing, kept)
  return (
    <>
      <ListedServer
        {...props}
        update={version ? { version, busy: job.busy !== null, run: job.start } : null}
      />
      {job.dialog}
    </>
  )
}

function newer(listing: ListedPageProps['listing'], kept: MarketServer): string | null {
  return updateFor(
    { state: 'listed', current: listing.version, versions: listing.versions },
    kept.version,
  )
}

function Tile({ listing, icon, size }: ListedPageProps & { size?: 'big' }) {
  return <ItemTile subject={communitySubject({ ...listing, icon })} size={size} />
}

function ListedServer(props: Props) {
  const { listing, server, kept, bundled, preview = false, screenshots = [], tab, back } = props
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const words = useListedItem(listing, { preview })
  const updating = useBusy(busyKey('community', listing.id))
  const links = listingLinks(listing)
  const version = kept && server ? newer(listing, kept) : null
  const installable = listing.installable !== false
  return (
    <ServerView
      tab={tab}
      back={back}
      thing={{
        item: itemKey({ kind: 'community', id: listing.id }),
        id: kettuId(listing.id),
        name: words.name,
        line: words.line,
        tile: (size) => <Tile {...props} size={size === 'big' ? 'big' : undefined} />,
        maker: listingMaker(listing),
        entry: installable && server ? { ...server, title: words.name } : null,
        spec: server?.spec ?? kept?.spec ?? null,
        kept: kept && { ...kept, title: words.name },
        examples: words.examples,
        website: links.homepage,
        repository: links.repository,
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
        bundle: installable ? bundled : undefined,
        instead: preview ? (
          <PreviewButton>
            {t(server?.spec.type === 'http' ? 'market.do.connect' : 'market.do.install')}
          </PreviewButton>
        ) : words.needs && !kept ? (
          <UpdateKettu />
        ) : undefined,
        update:
          props.update ??
          (version && server
            ? {
                version,
                busy: updating,
                run: () => updateCommunityServer(scope, kept!, server),
              }
            : null),
        notice: words.needs && !kept ? <NeedsKettuNotice needs={words.needs} /> : undefined,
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
        dialogs: words.dialogs,
      }}
    />
  )
}
