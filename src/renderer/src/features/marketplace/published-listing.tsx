// The page of a listing of the user's own: the page others see, with its text written where it
// stands, and under it what only its publisher sees.

import { useEffect, useState } from 'react'
import {
  Clock01Icon,
  Delete02Icon,
  Link01Icon,
  PencilEdit02Icon,
  ViewIcon,
  ViewOffSlashIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { marketplaceShareUrl } from '@shared/marketplace-links'
import {
  LISTING_LINE_CHARS,
  LISTING_NAME_CHARS,
  reviewVersions,
  savesListingText,
  type MarketPublished,
  type MineListing,
} from '@shared/market-publish'
import { isWeb } from '@renderer/lib/platform'
import { openMarketplace } from '@renderer/stores/view'
import { ItemAlert, ItemBones, ItemFrame, ItemGone, ItemNotice, ItemUnread } from './item-frame'
import { useMyMaker } from './use-my-account'
import { CardPreview } from './market-entries'
import { MoreMenu } from './market-item'
import { installsFact, sourceFact, updatedFact, versionFact, websiteFact } from './market-facts'
import { MarketButton, Shelf } from './market-ui'
import { ListingDialogs, type ListingDialog } from './publish-dialogs'
import { AddMore, CategoryPick, ExamplesShelf, LicensePick, WebsiteFact } from './publish-extras'
import { licenseName, splitReason } from './publish-words'
import { openNewVersion, openPublishFolder } from './publish-flow'
import { languageName } from './publish-language'
import {
  DraftArticle,
  DraftBar,
  InPlace,
  LanguagePick,
  PinnedTag,
  SourceTag,
  StandingTag,
} from './publish-page'
import { ProblemList } from './publish-parts'
import { DescriptionShelf } from './publish-readme'
import { ScreenshotsShelf } from './publish-screenshots'
import { useShotPicker } from './publish-shot-picker'
import { useKindName } from './publish-sources'
import { MineTile } from './publish-tile'
import { copyListingLink } from './publish-told'
import { FindingsList } from './published-findings'
import { useConvertListing, usePublishedStore, useRelist, useUnlist } from './published-hooks'
import { previewItem } from './published-keys'
import {
  ChecksShelf,
  InstallsShelf,
  RevokedAlert,
  SourceShelf,
  VersionsShelf,
} from './published-listing-parts'
import { useListingText } from './published-listing-text'
import { isClosed, refusedDraft } from './published-model'
import './market-publish.css'

export function PublishedListingPage({ id, back }: { id: string; back: () => void }) {
  const { t } = useTranslation('marketplace')
  const store = usePublishedStore()
  const published = store((s) => s.published)
  const loading = store((s) => s.loading)
  const error = store((s) => s.error)
  useEffect(() => {
    if (!store.getState().published) void store.getState().load()
  }, [store])
  const listing = published?.mine?.listings.find((each) => each.id === id) ?? null
  if (listing && published)
    return <OwnListing listing={listing} published={published} back={back} />
  return (
    <ItemFrame back={{ label: t('market.publish.title'), onBack: back }}>
      {error && !published ? (
        <ItemUnread
          title={t('market.publish.unread')}
          error={error}
          retry={() => void store.getState().load()}
        />
      ) : loading || !published ? (
        <ItemBones />
      ) : (
        <ItemGone
          title={t('published.listing.missingTitle')}
          line={t('published.listing.missingText')}
        />
      )}
    </ItemFrame>
  )
}

function OwnListing({
  listing,
  published,
  back,
}: {
  listing: MineListing
  published: MarketPublished
  back: () => void
}) {
  const { t } = useTranslation('marketplace')
  const kindName = useKindName()
  const maker = useMyMaker()
  const relist = useRelist()
  const unlist = useUnlist()
  const { convert, converting } = useConvertListing(openPublishFolder)
  const textApi = savesListingText(published.mine)
  const text = useListingText(listing, textApi)
  const [dialog, setDialog] = useState<ListingDialog | null>(null)
  const [categoryOpen, setCategoryOpen] = useState(false)
  const [licenseOpen, setLicenseOpen] = useState(false)
  const [websiteOpen, setWebsiteOpen] = useState(false)
  const [exampleAt, setExampleAt] = useState<number | null>(null)
  const picker = useShotPicker(textApi ? text.shots.add : null)

  const { now, mode } = text
  const edit = mode === 'edit'
  const closed = isClosed(listing)
  const { takenDown, visibility, current } = listing
  const origin = published.origins[listing.id]
  const reviews = reviewVersions(listing)
  const held = reviews.find((version) => version.status === 'held') ?? null
  const refused = reviews.find((version) => version.status === 'refused') ?? null
  const draft = refusedDraft(published.drafts, listing.id)
  const live = listing.versions.find((version) => version.version === current) ?? null
  const checked = live ?? listing.versions[0] ?? null
  const reason = draft?.error ?? refused?.refusal?.reason ?? null
  const said = reason ? splitReason(reason) : null
  const shareUrl = takenDown ? null : marketplaceShareUrl(listing.shareUrl)
  const minKettu = listing.kind === 'workflow' ? listing.minKettuVersion : null
  const others = visibility !== 'private' && current !== null && !closed && !takenDown
  const kindLabel = kindName(listing.kind)

  const fix = () => {
    if (draft && !isWeb) openPublishFolder({ path: draft.path, draftId: draft.id })
    else if (origin?.path && !isWeb) openPublishFolder({ path: origin.path, draftId: null })
    else openNewVersion(listing.id)
  }
  const field = (what: 'name' | 'line' | 'readme') => text.open?.field === what
  const pathOf = (what: 'name' | 'description' | 'readme') =>
    text.isOriginal ? what : `locales.${text.language}.${what}`
  const pinned = (path: string) =>
    edit && text.pins.includes(path) ? (
      <PinnedTag busy={false} onUnpin={() => text.unpin(path)} />
    ) : null

  const standing = takenDown ? (
    <StandingTag tone="red">{t('published.state.takenDown')}</StandingTag>
  ) : current === null && refused ? (
    <StandingTag tone="red">{t('market.publish.refused')}</StandingTag>
  ) : current === null && held ? (
    <StandingTag tone="gray">{t('market.publish.inReview')}</StandingTag>
  ) : visibility === 'public' ? (
    <StandingTag tone="green">{t('market.publish.public')}</StandingTag>
  ) : (
    <StandingTag tone="gray">
      {t(
        visibility === 'link'
          ? 'market.publish.link'
          : visibility === 'private'
            ? 'market.publish.onlyYou'
            : 'published.visibility.unlisted',
      )}
    </StandingTag>
  )
  const seenBy =
    visibility === 'public'
      ? t('market.publish.everyone')
      : visibility === 'link'
        ? t('market.publish.link')
        : visibility === 'private'
          ? t('market.publish.mine')
          : t('published.visibility.unlisted')

  const facts = [
    live && {
      label: t('market.facts.contains'),
      value:
        listing.kind === 'skill' && live.files === 1
          ? t('market.facts.textOnly')
          : t('market.publish.files', { count: live.files, value: live.files }),
      onClick: () => setDialog({ kind: 'files', listing, version: live.version }),
    },
    versionFact(t, current ?? held?.version ?? refused?.version),
    updatedFact(t, listing.updatedAt),
    visibility !== 'private' && installsFact(t, listing.installs.total),
    textApi &&
      (edit
        ? {
            label: t('market.facts.license'),
            value: (
              <LicensePick
                value={now.license ?? null}
                needed={false}
                open={licenseOpen}
                onOpenChange={setLicenseOpen}
                onChange={(license) => text.change({ license })}
              />
            ),
          }
        : now.license
          ? { label: t('market.facts.license'), value: licenseName(now.license) }
          : null),
    edit && {
      label: t('publishPage.block.category'),
      value: (
        <CategoryPick
          value={text.categories}
          max={text.maxCategories}
          open={categoryOpen}
          onOpenChange={setCategoryOpen}
          onChange={text.setCategories}
        />
      ),
    },
    textApi &&
      (!!now.homepage || websiteOpen) &&
      (edit
        ? {
            label: t('market.facts.website'),
            value: (
              <WebsiteFact
                value={now.homepage ?? null}
                writing={websiteOpen}
                onWriting={setWebsiteOpen}
                onChange={(homepage) => text.change({ homepage })}
              />
            ),
          }
        : websiteFact(t, now.homepage)),
    sourceFact(t, listing.source?.private ? null : listing.source?.repository),
    edit &&
      !takenDown &&
      !closed && {
        label: t('market.publish.who'),
        value: seenBy,
        onClick: () => setDialog({ kind: 'visibility', listing }),
      },
  ]
  const pinnedFacts = (
    [
      ['license', t('market.facts.license')],
      ['category', t('publishPage.block.category')],
      ['homepage', t('market.facts.website')],
    ] as const
  ).filter(([path]) => pinned(path) !== null)

  return (
    <>
      <DraftBar
        onBack={back}
        standing={standing}
        mode={mode}
        onMode={(next) => {
          text.setMode(next)
          setExampleAt(null)
          setWebsiteOpen(false)
        }}
        language={
          text.languages.length > 1 && (
            <LanguagePick
              listing={text.text}
              languages={text.languages}
              current={text.language}
              manifest={null}
              onPick={text.setLanguage}
            />
          )
        }
      >
        {takenDown ? null : closed ? (
          <MarketButton look="main" busy={converting} onClick={() => convert(listing)}>
            {t('published.menu.convert')}
          </MarketButton>
        ) : said ? (
          <MarketButton look="main" onClick={fix}>
            {t('market.publish.fix')}
          </MarketButton>
        ) : visibility === 'unlisted' ? (
          <MarketButton look="main" onClick={() => relist(listing)}>
            {t('published.menu.listAgain')}
          </MarketButton>
        ) : (
          <MarketButton look="main" onClick={() => openNewVersion(listing.id)}>
            {t('market.publish.newVersion')}
          </MarketButton>
        )}
        <MoreMenu
          name={listing.name}
          actions={[
            shareUrl !== null &&
              others && {
                label: t('market.do.copyLink'),
                icon: Link01Icon,
                line: minKettu
                  ? t('share.workflowMinKettuInline', { version: minKettu })
                  : undefined,
                onSelect: () => copyListingLink(t, shareUrl),
              },
            others && {
              label: t('market.publish.asOthers'),
              icon: ViewIcon,
              onSelect: () => openMarketplace({ item: previewItem(listing.id), tab: 'published' }),
            },
            !takenDown &&
              !closed && {
                label: t('market.publish.changeWho'),
                icon: PencilEdit02Icon,
                onSelect: () => setDialog({ kind: 'visibility', listing }),
              },
            visibility === 'unlisted' &&
              said !== null && {
                label: t('published.menu.listAgain'),
                icon: ViewIcon,
                onSelect: () => relist(listing),
              },
            visibility === 'public' &&
              current !== null &&
              !takenDown && {
                label: t('market.publish.unlist'),
                icon: ViewOffSlashIcon,
                divider: true,
                onSelect: () => unlist(listing),
              },
            {
              label: t('published.menu.delete'),
              icon: Delete02Icon,
              danger: true,
              divider: visibility !== 'public' || takenDown !== null,
              onSelect: () => setDialog({ kind: 'delete', listing }),
            },
          ]}
        />
      </DraftBar>

      <DraftArticle
        mode={mode}
        tile={<MineTile listing={listing} size="big" />}
        title={
          <>
            <InPlace
              mode={mode}
              editing={field('name')}
              label={t('publishPage.block.name')}
              value={text.open?.value ?? ''}
              max={LISTING_NAME_CHARS}
              invalid={text.invalid}
              onOpen={() => text.openField('name')}
              onChange={text.write}
              onDone={text.done}
              onCancel={text.cancel}
            >
              {text.name}
            </InPlace>
            {!field('name') && pinned(pathOf('name'))}
          </>
        }
        maker={maker}
        kindLabel={kindLabel}
        line={
          <>
            <InPlace
              mode={mode}
              editing={field('line')}
              label={t('publishPage.block.line')}
              value={text.open?.value ?? ''}
              max={LISTING_LINE_CHARS}
              invalid={text.invalid}
              note={text.isOriginal ? null : t('publishPage.originalIs', { text: now.description })}
              onOpen={() => text.openField('line')}
              onChange={text.write}
              onDone={text.done}
              onCancel={text.cancel}
            >
              {text.line.trim() ||
                (edit ? (
                  <span className="mkt-unsaid">
                    {t('publishPage.line.emptyIn', { language: languageName(text.language) })}
                  </span>
                ) : (
                  text.fallbackLine
                ))}
            </InPlace>
            {edit && !field('line') && text.machine && (
              <SourceTag kind="machine">
                {t('publishPage.lang.machineShort')}
                <button type="button" onClick={text.confirm}>
                  {t('publishPage.confirm')}
                </button>
              </SourceTag>
            )}
            {!field('line') && pinned(pathOf('description'))}
          </>
        }
        facts={facts}
        side={
          pinnedFacts.length > 0 && (
            <div className="mkt-pinned">
              {pinnedFacts.map(([path, label]) => (
                <div key={path}>
                  <b>{label}</b>
                  {pinned(path)}
                </div>
              ))}
            </div>
          )
        }
      >
        {edit && takenDown && (
          <ItemAlert
            tone="red"
            title={t('published.state.takenDown')}
            line={t('published.listing.takenDown', { reason: takenDown.reason })}
          />
        )}
        {edit && closed && !takenDown && (
          <ItemAlert title={t('market.publish.closed')} line={t('published.listing.closed')} />
        )}
        {edit && <RevokedAlert listing={listing} />}
        {edit && said && (
          <>
            <ItemAlert tone="red" title={said.title} line={said.line}>
              <MarketButton onClick={fix}>{t('market.publish.fix')}</MarketButton>
            </ItemAlert>
            <ProblemList problems={draft?.problems ?? []} />
            <FindingsList findings={refused?.findings ?? []} />
          </>
        )}
        {edit && held && (
          <>
            <ItemNotice
              icon={Clock01Icon}
              title={t('market.publish.heldTitle', { version: held.version })}
              line={
                current
                  ? t('market.publish.versionWait', { version: current })
                  : t('publishPage.list.reviewWait')
              }
            >
              <MarketButton
                onClick={() => setDialog({ kind: 'withdraw', listing, version: held.version })}
              >
                {t('market.publish.withdraw')}
              </MarketButton>
            </ItemNotice>
            <FindingsList findings={held.findings ?? []} />
          </>
        )}

        {textApi && (
          <ScreenshotsShelf
            mode={mode}
            shots={text.shots}
            changes
            picker={picker}
            tag={pinned('screenshots')}
          />
        )}
        {textApi && (
          <ExamplesShelf
            mode={mode}
            examples={now.examples ?? []}
            tag={pinned('examples')}
            at={exampleAt}
            onAt={setExampleAt}
            onChange={(examples) => text.change({ examples })}
          />
        )}
        <DescriptionShelf
          mode={mode}
          text={field('readme') ? (text.open?.value ?? '') : text.about}
          editing={field('readme')}
          locked={false}
          tag={pinned(pathOf('readme'))}
          written={null}
          rewriting={false}
          onOpen={() => text.openField('readme')}
          onChange={text.write}
          onDone={text.done}
        />
        {edit && (
          <AddMore
            busy={false}
            items={[
              textApi &&
                (now.examples ?? []).length === 0 &&
                exampleAt === null && {
                  label: t('publishPage.block.examples'),
                  run: () => setExampleAt(0),
                },
              textApi &&
                text.shots.shown.length === 0 && {
                  label: t('publishPage.block.screenshots'),
                  run: picker.pick,
                },
              textApi &&
                !now.homepage &&
                !websiteOpen && {
                  label: t('market.facts.website'),
                  run: () => setWebsiteOpen(true),
                },
              text.about.trim() === '' &&
                !field('readme') && {
                  label: t('publishPage.block.readme'),
                  run: () => text.openField('readme'),
                },
            ]}
          />
        )}
        {picker.input}

        {edit ? (
          <>
            {visibility !== 'private' && (current !== null || listing.installs.total > 0) && (
              <InstallsShelf listing={listing} />
            )}
            <VersionsShelf
              listing={listing}
              sessions={origin?.sessions ?? {}}
              onDialog={setDialog}
              onFix={fix}
            />
            <SourceShelf listing={listing} />
            {checked && <ChecksShelf listing={listing} version={checked} />}
          </>
        ) : (
          <Shelf title={t('publishPage.inDiscover')}>
            <div className="mkt-card-alone">
              <CardPreview
                kind={listing.kind}
                tile={<MineTile listing={listing} />}
                name={text.name}
                maker={maker}
                description={text.line || text.fallbackLine}
              />
            </div>
          </Shelf>
        )}
      </DraftArticle>
      <ListingDialogs dialog={dialog} onClose={() => setDialog(null)} onDeleted={back} />
    </>
  )
}
