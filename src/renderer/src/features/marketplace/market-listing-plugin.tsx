// A plugin's page before it is installed: what it looks like, what it can do and what it may reach.
// Once installed, the same place shows its own page.

import { Download04Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketListing } from '@shared/market-publish'
import { platformName } from '@shared/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostAway } from '@renderer/stores/window-host'
import { itemKey } from './model'
import { ItemAlert, ItemNotice } from './item-frame'
import { listingLinks, listingReadme } from './item-page-facts'
import { NeedsKettuNotice, PreviewButton, UpdateKettu } from './listed-parts'
import { listingAbout, useListedItem } from './use-listed-item'
import type { ListedPageProps } from './listed-page'
import { ItemButton, ItemPage, MoreMenu } from './market-item'
import { AskShelf, ReadmeShelf, ShotsShelf } from './market-item-parts'
import { installsFact, linkFact, updatedFact, versionFact } from './market-facts'
import { useChosenComputerFacts, useMarketplaceScopeInfo } from './multi-host'
import { listingCan } from './plugin-can'
import { PluginHome } from './plugin-home'
import {
  usePluginInstall,
  usePluginOfListing,
  useSourceProgress,
  useSourceReading,
} from './plugin-hooks'
import { CanLines, LinesShelf, ProgramLine } from './plugin-lines'
import { bringsProgram, needsDesktopApp } from './plugin-model'
import { listedProgram, programRows } from './plugin-program-rows'
import { communitySubject } from './tile-art'
import { ItemTile } from './tiles'
import { runsFact } from './plugin-facts'
import { usePluginComputers } from './plugin-computers'

/** A chat with a Bot, for a plugin that adds a place to talk to one. */
function ChatPicture() {
  const { t } = useTranslation('marketplace')
  return (
    <div className="mkt-shot" aria-hidden>
      <div className="mkt-chat">
        <header>Release · Kettu Bot</header>
        <p data-me="">{t('market.item.chat.ask')}</p>
        <p>{t('market.item.chat.start')}</p>
        <p>{t('market.item.chat.look')}</p>
        <p data-me="">{t('market.item.chat.yes')}</p>
      </div>
    </div>
  )
}

/** The publisher's screenshots, or a chat for a Bot channel without any. */
export function PluginPicture({
  listing,
  channels = 0,
}: {
  listing: MarketListing | null
  channels?: number
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const page = useMarketplaceStore((s) =>
    listing ? s.communityListings[listing.id]?.listing : undefined,
  )
  const images = page?.state === 'listed' ? (page.screenshots ?? []) : []
  if (images.length > 0) {
    return (
      <ShotsShelf
        images={images.map((src, index) => ({
          src,
          alt: t('itemPage.v5.screenshotAlt', { name: listing?.name, count: index + 1 }),
        }))}
      />
    )
  }
  return channels > 0 || listing?.category === 'bots' ? <ChatPicture /> : null
}

/** What its publisher wrote about it. */
export function PluginReadme({ listing }: { listing: MarketListing | null }) {
  const readme = listing && listingReadme(listing)
  return readme ? <ReadmeShelf original={readme.original} versions={readme.versions} /> : null
}

/** A plugin's listing, or the plugin itself once it is here. */
export function ListedPluginPage(props: ListedPageProps) {
  const plugin = usePluginOfListing(props.listing.id)
  return plugin && !props.preview ? (
    <PluginHome
      id={plugin.id}
      tab={props.tab}
      back={props.back.onBack}
      backLabel={props.back.label}
    />
  ) : (
    <ListedPlugin {...props} />
  )
}

function ListedPlugin({ listing, icon, tab, back, preview = false }: ListedPageProps) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const computer = useChosenComputerFacts()
  const item = useListedItem(listing, { preview })
  const install = usePluginInstall()
  const source = { kind: 'kettu', id: listing.id } as const
  const reading = useSourceReading(source)
  const progress = useSourceProgress(source)
  const progressNotice =
    reading && progress && progress.total > 0 ? (
      <ItemNotice icon={Download04Icon} title={t('plugin.download.filesRead', progress)} />
    ) : null
  const computers = usePluginComputers(listing, tab, !preview)
  const subject = communitySubject({ ...listing, icon })
  const permissions = listing.adds?.find((group) => group.label === 'script')?.items ?? null
  // Claude Code's and Codex's own plugins, which are listed but not installed.
  const none = listing.kind === 'plugin' || listing.installable === false
  const cannot = !none && needsDesktopApp(listing) && computer.desktop === false
  const links = listingLinks(listing)
  const programs = listing.native
    ? programRows(t, {
        ...listedProgram(listing.native, computer),
        native: listing.native,
        firstStart: 'both',
      })
    : []
  return (
    <>
      <ItemPage
        item={itemKey({ kind: 'community', id: listing.id })}
        back={back}
        tile={<ItemTile subject={subject} size="big" />}
        name={item.name}
        kindLabel={t('market.one.plugin')}
        line={item.line}
        about={listingAbout(listing, {
          name: item.name,
          kind: 'plugin',
          tile: <ItemTile subject={subject} />,
          installed: false,
        })}
        action={
          none || (cannot && hasMultipleComputers) ? null : preview ? (
            <PreviewButton>{t('market.do.install')}</PreviewButton>
          ) : item.needs ? (
            <UpdateKettu />
          ) : (
            <ItemButton
              deed="get"
              busy={reading}
              disabled={offline}
              onClick={() =>
                void install.start(source, {
                  meta: { publisher: listing.handle, official: listing.official },
                })
              }
            >
              {reading && progress && progress.total > 0
                ? t('plugin.download.compact', progress)
                : t(reading ? 'market.is.installing' : 'market.do.install')}
            </ItemButton>
          )
        }
        menu={<MoreMenu name={item.name} actions={[item.share, item.report]} />}
        facts={[
          installsFact(t, listing.visibility === 'private' ? null : listing.installs),
          runsFact(t, permissions !== null, permissions ?? [], bringsProgram(listing.adds)),
          versionFact(t, listing.version),
          updatedFact(t, listing.updatedAt),
          linkFact(t, links),
        ]}
        notice={
          progressNotice ??
          (item.needs ? (
            <NeedsKettuNotice needs={item.needs} />
          ) : cannot && hasMultipleComputers ? (
            <ItemAlert
              title={t('computers.notOnPlatform', { system: platformName(computer.platform) })}
            />
          ) : null)
        }
      >
        <PluginPicture listing={listing} />
        <AskShelf prompts={item.examples} />
        <LinesShelf title={t('market.item.canDo')}>
          <CanLines lines={listingCan(t, listing, item.name)} />
        </LinesShelf>
        {programs.length > 0 && (
          <LinesShelf title={t('plugin.program.heading')}>
            {programs.map((row) => (
              <ProgramLine key={row.key} row={row} />
            ))}
          </LinesShelf>
        )}
        {computers}
        {item.readme && (
          <ReadmeShelf original={item.readme.original} versions={item.readme.versions} />
        )}
      </ItemPage>
      {item.dialogs}
      {install.dialogs}
    </>
  )
}
