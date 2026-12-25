// One of the account's own listings: < You back link, hero with live/review status pills and
// New version menu, 30-day installs bar chart, Versions list, and right-column Checks + Who can
// find it cards.

import { useEffect, useState } from 'react'
import {
  Alert02Icon,
  Delete02Icon,
  File01Icon,
  Message01Icon,
  MinusSignCircleIcon,
  PencilEdit02Icon,
  Tick02Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import {
  reviewVersions,
  type MarketPublished,
  type MineListing,
  type MineVersion,
  type PublishKind,
  type VersionCheck,
} from '@shared/market-publish'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { EmptyNote } from '@renderer/components/ui/empty'
import { bytes, count, monthDay } from '@renderer/lib/format'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { glideListRows } from './list-glide'
import { ListingDialogs, type ListingDialog } from './publish-dialogs'
import { openPublishFolder } from './publish-flow'
import {
  listingMenu,
  useConvertListing,
  useNewVersionItems,
  usePublishedStore,
  useRelist,
  useUnlist,
} from './published-hooks'
import { ProblemList } from './publish-parts'
import { FindingsList } from './published-findings'
import { previewItem } from './published-keys'
import { MoreMenu } from './published'
import {
  chartScale,
  dayAt,
  folderShown,
  harnessName,
  isClosed,
  knownSession,
  listingSubject,
  openKnownSession,
  refusedDraft,
  releaseDays,
  VISIBILITY_ICON,
} from './published-model'
import { ListingFrame, ListingSkeleton } from './parts'
import { CopyLinkButton } from './share-link'
import { RevokedNote, SourceBox, SourceDraftRows } from './source-drafts'
import { ItemTile } from './tiles'

function kindLabelFor(
  kind: PublishKind,
  t: ReturnType<typeof useTranslation<'marketplace'>>['t'],
): string {
  if (kind === 'skill') return t('kind.skill')
  if (kind === 'workflow') return t('kind.workflow')
  if (kind === 'mcp-server') return t('kind.mcp')
  if (kind === 'theme') return t('kind.theme')
  if (kind === 'avatar-pack') return t('kind.avatarPack')
  if (kind === 'card') return t('kind.card')
  return t('kind.plugin')
}

export function PublishedListingPage({ id, back }: { id: string; back: () => void }) {
  const { t } = useTranslation('marketplace')
  const store = usePublishedStore()
  const published = store((s) => s.published)
  const loading = store((s) => s.loading)
  useEffect(() => {
    if (!store.getState().published) void store.getState().load()
  }, [store])
  const listing = published?.mine?.listings.find((l) => l.id === id) ?? null
  if (!listing || !published) {
    return (
      <ListingFrame back={back} label={t('redesign.you.yourListings')} preserveLabel>
        {loading || !published ? (
          <ListingSkeleton />
        ) : (
          <EmptyNote
            title={t('published.listing.missingTitle')}
            text={t('published.listing.missingText')}
          >
            <Button size="md" variant="secondary" onClick={back}>
              {t('published.listing.backToPublished')}
            </Button>
          </EmptyNote>
        )}
      </ListingFrame>
    )
  }
  return <ListingDetail listing={listing} published={published} back={back} />
}

function ListingDetail({
  listing,
  published,
  back,
}: {
  listing: MineListing
  published: MarketPublished
  back: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const [dialog, setDialog] = useState<ListingDialog | null>(null)
  const relist = useRelist()
  const unlist = useUnlist()
  const versionItems = useNewVersionItems(listing, published, openPublishFolder)
  const { convert, converting } = useConvertListing(openPublishFolder)
  const closed = isClosed(listing)
  const origin = published.origins[listing.id]
  const shownFolder = origin ? folderShown(hostId, origin.path) : null
  const refused = refusedDraft(published.drafts, listing.id)
  const reviews = reviewVersions(listing)
  const refusedVer = reviews.find((v) => v.status === 'refused') ?? null
  const heldVer = reviews.find((v) => v.status === 'held') ?? null
  const current = listing.versions.find((v) => v.version === listing.current) ?? null
  const checksVersion = current ?? listing.versions[0] ?? null
  const counted = listing.visibility !== 'private'
  const menu = listingMenu(
    listing,
    t,
    (next) => setDialog(next.kind === 'delete' ? { ...next, onDeleted: back } : next),
    () => relist(listing),
    () => unlist(listing),
  )

  const visibilityLabel =
    listing.visibility === 'public'
      ? t('redesign.you.visPublic')
      : listing.visibility === 'private'
        ? t('redesign.you.visPrivate')
        : listing.visibility === 'link'
          ? t('published.visibility.link')
          : t('redesign.you.visUnlisted')

  const visibilityDesc =
    listing.visibility === 'public'
      ? t('redesign.listing.visPublicDesc')
      : listing.visibility === 'private'
        ? t('redesign.listing.visPrivateDesc')
        : t('redesign.listing.visUnlistedDesc')

  const openFix = () => {
    if (refused && !isWeb) openPublishFolder({ path: refused.path, draftId: refused.id })
    else if (origin?.path && !isWeb) openPublishFolder({ path: origin.path, draftId: null })
    else setDialog({ kind: 'details', listing })
  }

  return (
    <ListingFrame
      back={back}
      label={t('redesign.you.yourListings')}
      crumb={listing.name}
      preserveLabel
      rise
    >
      <header className="mx-hero">
        <ItemTile
          subject={listingSubject(listing, published.icons?.[listing.id] ?? null)}
          size="big"
        />
        <div className="mx-hero__text">
          <h1>{listing.name}</h1>
          <div className="mx-hero__by">
            <span>{kindLabelFor(listing.kind, t)}</span>
            <span>{visibilityLabel}</span>
            <span className="mx-mono">
              @{listing.handle}/{listing.slug}
            </span>
          </div>
          <div className="mx-hero__state">
            {listing.takenDown ? (
              <span className="mx-pill" data-tone="bad">
                <i aria-hidden />
                {t('published.state.takenDown')}
              </span>
            ) : (
              <>
                {listing.current && (
                  <span className="mx-pill" data-tone="ok">
                    <i aria-hidden />
                    {t('redesign.listing.versionIsLive', { version: listing.current })}
                  </span>
                )}
                {refusedVer && (
                  <span className="mx-pill" data-tone="warn">
                    <i aria-hidden />
                    {t('redesign.listing.versionChangesRequested', { version: refusedVer.version })}
                  </span>
                )}
                {!refusedVer && refused && (
                  <span className="mx-pill" data-tone="warn">
                    <i aria-hidden />
                    {t('redesign.listing.versionChangesRequested', {
                      version: refused.manifest.version,
                    })}
                  </span>
                )}
                {heldVer && (
                  <span className="mx-pill">
                    <i aria-hidden />
                    {t('redesign.listing.versionInReview', { version: heldVer.version })}
                  </span>
                )}
              </>
            )}
          </div>
        </div>
        <div className="mx-hero__act">
          {!listing.takenDown && closed && (
            <Button
              size="sm"
              variant="primary"
              loading={converting}
              onClick={() => convert(listing)}
            >
              {t('published.menu.convert')}
            </Button>
          )}
          {!listing.takenDown && !closed && (
            <Dropdown
              align="end"
              className="k-mkt-add"
              items={versionItems}
              trigger={({ open, toggle }) => (
                <Button
                  size="sm"
                  variant="primary"
                  aria-expanded={open}
                  aria-haspopup="menu"
                  onClick={toggle}
                >
                  {t('published.menu.newVersion')}
                </Button>
              )}
            />
          )}
          {!listing.takenDown && (
            <CopyLinkButton
              url={listing.shareUrl}
              size="sm"
              minKettuVersion={
                listing.kind === 'workflow' ? (listing.minKettuVersion ?? null) : null
              }
            />
          )}
          <MoreMenu label={t('published.table.more', { name: listing.name })} items={menu} />
        </div>
      </header>

      {listing.takenDown && (
        <div className="mx-note" data-tone="warn" role="status">
          <Icon icon={Alert02Icon} size={15} />
          <span className="mx-note__text">
            {t('published.listing.takenDown', { reason: listing.takenDown.reason })}
          </span>
        </div>
      )}

      <RevokedNote listing={listing} />

      {closed && !listing.takenDown && (
        <div className="mx-note" data-tone="warn" role="status">
          <Icon icon={Alert02Icon} size={15} />
          <span className="mx-note__text">{t('published.listing.closed')}</span>
        </div>
      )}

      {heldVer && !listing.takenDown && (heldVer.findings?.length ?? 0) > 0 && (
        <div className="mx-note mx-note--findings" data-tone="warn" role="status">
          <Icon icon={Alert02Icon} size={15} />
          <div className="mx-note__body">
            <span className="mx-note__text">
              {t('published.review.heldFindingsTitle', { version: heldVer.version })}
            </span>
            <FindingsList findings={heldVer.findings!} />
          </div>
        </div>
      )}

      <div className="mx-cols">
        <div className="mx-main">
          {counted && (
            <section>
              <h2>{t('redesign.listing.installs30Days')}</h2>
              <InstallsCard listing={listing} />
            </section>
          )}

          <section>
            <h2>{t('published.listing.versions')}</h2>
            <div ref={glideListRows} className="mx-list">
              <SourceDraftRows listing={listing} />
              {refused && (
                <div className="mx-row" data-plain="">
                  <div className="mx-row__text">
                    <b>
                      <span className="mx-mono">{refused.manifest.version}</span>
                      <span className="mx-pill" data-tone="warn">
                        <i aria-hidden />
                        {t('redesign.you.changesRequested')}
                      </span>
                    </b>
                    {refused.error && <small data-selectable="">{refused.error}</small>}
                    <ProblemList problems={refused.problems} />
                  </div>
                  <div className="mx-row__end">
                    <Button size="sm" variant="secondary" onClick={openFix}>
                      {t('redesign.you.fixAndResend')}
                    </Button>
                  </div>
                </div>
              )}
              {listing.versions.map((version, index) => (
                <ListingVersionRow
                  key={version.version}
                  listing={listing}
                  version={version}
                  replacedBy={index > 0 ? listing.current : null}
                  sessionId={origin?.sessions[version.version] ?? null}
                  onOpenDialog={setDialog}
                  onFix={openFix}
                />
              ))}
            </div>
          </section>
        </div>

        <aside className="mx-side">
          {checksVersion && (
            <div className="mx-box">
              <h3>{t('redesign.listing.checksOn', { version: checksVersion.version })}</h3>
              <ChecksBox listing={listing} version={checksVersion} />
            </div>
          )}

          <SourceBox listing={listing} />

          <div className="mx-box">
            <h3>{t('redesign.listing.whoCanFind')}</h3>
            <div className="mx-pub">
              <span className="mx-icon-tile mx-icon-tile--sm" aria-hidden="true">
                <Icon icon={VISIBILITY_ICON[listing.visibility]} size={15} />
              </span>
              <div>
                <b>{visibilityLabel}</b>
                <small>{visibilityDesc}</small>
              </div>
            </div>
            {shownFolder && (
              <p className="mx-sub mx-mono" data-selectable="">
                {shownFolder.path}
              </p>
            )}
            <div className="mx-links">
              <button type="button" onClick={() => setDialog({ kind: 'details', listing })}>
                <Icon icon={PencilEdit02Icon} size={14} />
                <span>{t('redesign.listing.changeWhoCanFind')}</span>
              </button>
              {listing.visibility !== 'private' && !listing.takenDown && !closed && (
                <button
                  type="button"
                  onClick={() =>
                    openMarketplace({ item: previewItem(listing.id), tab: 'published' })
                  }
                >
                  <Icon icon={ViewIcon} size={14} />
                  <span>{t('redesign.listing.viewAsOthers')}</span>
                </button>
              )}
            </div>
          </div>
        </aside>
      </div>

      <ListingDialogs dialog={dialog} onClose={() => setDialog(null)} />
    </ListingFrame>
  )
}

function InstallsCard({ listing }: { listing: MineListing }) {
  const { t } = useTranslation('marketplace')
  const [hover, setHover] = useState<number | null>(null)
  const days = listing.installs.days
  const length = days.length
  const last30 = days.reduce((sum, n) => sum + n, 0)
  const { max } = chartScale(Math.max(1, ...days))
  const releases = releaseDays(listing, length)
  const currentDayIndex = (() => {
    if (!listing.current) return null
    for (const [idx, ver] of releases.entries()) {
      if (ver === listing.current) return idx
    }
    return null
  })()

  const dayLabel = (i: number) =>
    i === length - 1 ? t('published.listing.today') : monthDay(dayAt(i, length))

  return (
    <div className="mx-box mx-chart-box">
      <div className="mx-chart-stats">
        <div className="mx-stat">
          <b>{count(last30)}</b>
          <small>{t('redesign.listing.last30Days')}</small>
        </div>
        <div className="mx-stat">
          <b>{count(listing.installs.total)}</b>
          <small>{t('redesign.listing.allTime')}</small>
        </div>
        {hover !== null && days[hover] !== undefined && (
          <div className="mx-chart-hover">
            <b>{count(days[hover])}</b>
            <small>{dayLabel(hover)}</small>
          </div>
        )}
      </div>

      <div
        className="mx-chart"
        role="img"
        aria-label={t('published.listing.chartLabel')}
        onMouseLeave={() => setHover(null)}
      >
        {days.map((value, i) => {
          const pct = Math.max(4, Math.round((value / max) * 100))
          const isRelease = releases.has(i)
          return (
            <span
              key={i}
              style={{ height: `${pct}%` }}
              data-ver={isRelease ? '' : undefined}
              data-hover={hover === i ? '' : undefined}
              title={`${dayLabel(i)}: ${count(value)}`}
              onMouseEnter={() => setHover(i)}
            />
          )
        })}
      </div>

      {length > 0 && (
        <div className="mx-axis">
          <span>{dayLabel(0)}</span>
          {currentDayIndex !== null && listing.current && (
            <span>
              {t('redesign.listing.publishedOn', {
                version: listing.current,
                date: dayLabel(currentDayIndex),
              })}
            </span>
          )}
          <span>{dayLabel(length - 1)}</span>
        </div>
      )}
    </div>
  )
}

function ListingVersionRow({
  listing,
  version,
  replacedBy,
  sessionId,
  onOpenDialog,
  onFix,
}: {
  listing: MineListing
  version: MineVersion
  replacedBy: string | null
  sessionId: string | null
  onOpenDialog: (dialog: ListingDialog) => void
  onFix: () => void
}) {
  const { t } = useTranslation('marketplace')
  const isCurrent = version.version === listing.current
  const live = version.status === 'live'
  const held = version.status === 'held'
  const refused = version.status === 'refused'
  const at = Date.parse(version.publishedAt)
  const dateText = Number.isNaN(at) ? '' : monthDay(at)
  const hasSession = knownSession(sessionId)

  const items: MenuItem[] = [
    ...(live
      ? [
          {
            label: t('published.listing.viewFiles'),
            icon: File01Icon,
            onSelect: () => onOpenDialog({ kind: 'files', listing, version: version.version }),
          },
        ]
      : []),
    ...(hasSession
      ? [
          {
            label: t('published.listing.openSession'),
            icon: Message01Icon,
            onSelect: () => openKnownSession(sessionId),
          },
        ]
      : []),
    ...(live && !isCurrent && listing.current
      ? [
          {
            label: t('published.listing.withdraw', { version: version.version }),
            description: t('published.listing.withdrawLine', { current: listing.current }),
            icon: Delete02Icon,
            danger: true,
            divider: true,
            onSelect: () => onOpenDialog({ kind: 'withdraw', listing, version: version.version }),
          },
        ]
      : []),
  ]

  const detailParts: string[] = []
  if (dateText) detailParts.push(dateText)
  if (refused && version.refusal?.reason) {
    detailParts.push(`"${version.refusal.reason}"`)
  } else if (held) {
    detailParts.push(t('published.review.heldNote'))
  } else if (version.session) {
    detailParts.push(t('redesign.listing.publishedFromSession', { session: version.session }))
  } else if (version.notes) {
    detailParts.push(version.notes)
  } else if (!isCurrent && live && replacedBy) {
    detailParts.push(t('redesign.listing.replacedBy', { version: replacedBy }))
  }
  if (version.source) {
    // A private repository's name stays off the page, which can be on a shared screen.
    const { repository, folder, tag, commit } = version.source
    const named = listing.source?.private ? undefined : repository
    detailParts.push(
      [named && folder ? `${named}/${folder}` : named, tag, commit.slice(0, 7)]
        .filter(Boolean)
        .join(' · '),
    )
  }

  const showPrivateFindings =
    live && listing.visibility === 'private' && (version.findings?.length ?? 0) > 0
  const showReviewFindings = (held || refused) && (version.findings?.length ?? 0) > 0

  return (
    <div
      className="mx-row"
      data-plain=""
      data-dim={version.status === 'withdrawn' ? '' : undefined}
    >
      <div className="mx-row__text">
        <b>
          <span className="mx-mono">{version.version}</span>
          {isCurrent && (
            <span className="mx-pill" data-tone="ok">
              <i aria-hidden />
              {t('redesign.you.live')}
            </span>
          )}
          {refused && (
            <span className="mx-pill" data-tone="warn">
              <i aria-hidden />
              {t('redesign.you.changesRequested')}
            </span>
          )}
          {held && (
            <span className="mx-pill">
              <i aria-hidden />
              {t('redesign.you.inReview')}
            </span>
          )}
          {version.status === 'withdrawn' && (
            <span className="mx-pill">{t('published.listing.withdrawn')}</span>
          )}
        </b>
        {detailParts.length > 0 && <small data-selectable="">{detailParts.join(' · ')}</small>}
        {showReviewFindings && <FindingsList findings={version.findings!} compact />}
        {showPrivateFindings && (
          <div className="mx-findings-hint">
            <small>{t('published.review.privateFindingsNote')}</small>
            <FindingsList findings={version.findings!} compact />
          </div>
        )}
      </div>
      <div className="mx-row__end">
        {refused && (
          <Button size="sm" variant="secondary" onClick={onFix}>
            {t('redesign.you.fixAndResend')}
          </Button>
        )}
        {!refused && hasSession && (
          <button
            type="button"
            className="mx-inline-link"
            onClick={() => openKnownSession(sessionId)}
          >
            {t('published.listing.openSession')}
          </button>
        )}
        {items.length > 0 && (
          <MoreMenu
            label={t('published.listing.versionMore', { version: version.version })}
            items={items}
          />
        )}
      </div>
    </div>
  )
}

function checkText(
  check: VersionCheck,
  version: MineVersion,
  listing: MineListing,
  t: TFunction<'marketplace'>,
): { title: string; detail: string } {
  const skipped = check.result === 'skipped' && check.note
  switch (check.check) {
    case 'paths':
      return {
        title: t('published.checks.paths.title'),
        detail: t('published.checks.paths.detail'),
      }
    case 'skill':
      return {
        title: check.target ?? t('published.checks.skill.title'),
        detail: t('published.checks.skill.detail'),
      }
    case 'plugin':
      return {
        title: t('published.checks.plugin.title'),
        detail: t('published.checks.plugin.detail', {
          harness: harnessName(check.target ?? listing.harness) ?? '',
        }),
      }
    case 'secrets':
      return {
        title: t('published.checks.secrets.title'),
        detail:
          version.files === 1
            ? t('published.checks.secrets.detailSingle')
            : t('published.checks.secrets.detail', { count: version.files }),
      }
    case 'package':
    case 'remote':
    case 'scan':
    case 'review':
      return {
        title: t(`published.checks.${check.check}.title`),
        detail: skipped
          ? t('published.checks.skipped', { note: check.note })
          : (check.target ?? ''),
      }
    default:
      return {
        title: check.check,
        detail: skipped
          ? t('published.checks.skipped', { note: check.note })
          : (check.target ?? ''),
      }
  }
}

function ChecksBox({ listing, version }: { listing: MineListing; version: MineVersion }) {
  const { t } = useTranslation('marketplace')
  const { t: ts } = useTranslation('session')
  const rows = [
    ...version.checks.map((check) => ({
      ...checkText(check, version, listing, t),
      skipped: check.result === 'skipped',
    })),
    ...(version.files > 0
      ? [
          {
            title: t('published.checks.size.title'),
            detail: ts('marketPublish.filesSize', {
              count: version.files,
              size: bytes(version.bytes),
            }),
            skipped: false,
          },
        ]
      : []),
  ]

  return (
    <div className="mx-checks">
      {rows.map((row, i) => (
        <div key={i} className="mx-check" data-tone={row.skipped ? undefined : 'ok'}>
          <Icon icon={row.skipped ? MinusSignCircleIcon : Tick02Icon} size={15} />
          <div>
            <span>{row.title}</span>
            {row.detail && <small>{row.detail}</small>}
          </div>
        </div>
      ))}
    </div>
  )
}
