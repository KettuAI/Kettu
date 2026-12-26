// What only its publisher sees on a listing's page: its installs day by day, its versions and what
// was checked, and the repository it follows.

import { useState } from 'react'
import { Delete02Icon, File02Icon, GithubIcon, Message01Icon } from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { MineListing, MineVersion, VersionCheck } from '@shared/market-publish'
import { bytes, count, monthDay } from '@renderer/lib/format'
import { useHostScope } from '@renderer/stores/host-scope'
import { INSTALLATIONS_URL, openPage } from './github-need-model'
import { ItemAlert } from './item-frame'
import { MoreMenu } from './market-item'
import { MarketButton, Shelf, Tray, TrayLine } from './market-ui'
import type { ListingDialog } from './publish-dialogs'
import { StandingTag } from './publish-page'
import { CheckMark } from './publish-parts'
import { FindingsList } from './published-findings'
import { dayAt, harnessName, knownSession, openKnownSession, releaseDays } from './published-model'
import { draftName, useSourceDrafts } from './use-source-drafts'

/** The installs of the last 30 days, a bar for each; the days a version came out have a mark. */
export function InstallsShelf({ listing }: { listing: MineListing }) {
  const { t } = useTranslation('marketplace')
  const [over, setOver] = useState<number | null>(null)
  const { days, total } = listing.installs
  if (days.length === 0) return null
  const last = days.reduce((sum, value) => sum + value, 0)
  // A few installs a day are few, so one alone does not fill the chart.
  const max = Math.max(4, ...days)
  const releases = releaseDays(listing, days.length)
  const dayName = (index: number) =>
    index === days.length - 1 ? t('published.listing.today') : monthDay(dayAt(index, days.length))
  const at = over !== null ? days[over] : undefined
  return (
    <Shelf
      title={t('published.listing.installs')}
      note={
        over !== null && at !== undefined
          ? [dayName(over), count(at), releases.get(over)].filter(Boolean).join(' · ')
          : t('market.publish.last30', { value: count(last), total: count(total) })
      }
    >
      <div
        className="mkt-bars"
        role="img"
        aria-label={t('published.listing.chartLabel')}
        onMouseLeave={() => setOver(null)}
      >
        {days.map((value, index) => (
          <span
            key={index}
            data-release={releases.has(index) ? '' : undefined}
            onMouseEnter={() => setOver(index)}
          >
            <i style={{ height: `${Math.max(3, Math.round((value / max) * 100))}%` }} />
          </span>
        ))}
      </div>
      <div className="mkt-bars__axis" aria-hidden>
        <span>{dayName(0)}</span>
        <span>{dayName(days.length - 1)}</span>
      </div>
    </Shelf>
  )
}

function VersionLine({
  listing,
  version,
  sessionId,
  onDialog,
  onFix,
}: {
  listing: MineListing
  version: MineVersion
  sessionId: string | null
  onDialog: (dialog: ListingDialog) => void
  onFix: () => void
}) {
  const { t } = useTranslation('marketplace')
  const current = version.version === listing.current
  const live = version.status === 'live'
  const held = version.status === 'held'
  const refused = version.status === 'refused'
  const at = Date.parse(version.publishedAt)
  const { source, findings } = version
  // A private repository's name stays off the page, which can be on a shared screen.
  const repository = listing.source?.private ? undefined : source?.repository
  const from =
    source &&
    [
      repository && source.folder ? `${repository}/${source.folder}` : repository,
      source.tag,
      source.commit.slice(0, 7),
    ]
      .filter(Boolean)
      .join(' · ')
  const about = refused
    ? version.refusal?.reason
    : held
      ? t('published.review.heldNote')
      : version.notes || t('published.listing.noNotes')
  const mine = live && listing.visibility === 'private'
  const session = knownSession(sessionId)
  return (
    <TrayLine
      className="mkt-line--top"
      icon={
        <CheckMark
          state={refused ? 'bad' : held ? 'wait' : version.status === 'withdrawn' ? 'info' : 'ok'}
        />
      }
      title={
        <span className="mkt-vers">
          {version.version}
          {current && <StandingTag tone="green">{t('published.listing.current')}</StandingTag>}
          {refused && <StandingTag tone="red">{t('market.publish.refused')}</StandingTag>}
          {held && <StandingTag tone="gray">{t('market.publish.inReview')}</StandingTag>}
          {version.status === 'withdrawn' && (
            <StandingTag tone="gray">{t('published.listing.withdrawn')}</StandingTag>
          )}
        </span>
      }
      line={
        <>
          <span className="block" data-selectable="">
            {[Number.isNaN(at) ? null : monthDay(at), about].filter(Boolean).join(' · ')}
          </span>
          {from && (
            <span className="block" data-selectable="">
              {from}
            </span>
          )}
          {(held || refused || mine) && findings && findings.length > 0 && (
            <>
              {mine && <span className="block">{t('published.review.privateFindingsNote')}</span>}
              <FindingsList findings={findings} />
            </>
          )}
        </>
      }
    >
      <div className="mkt-line__end">
        {refused && <MarketButton onClick={onFix}>{t('market.publish.fix')}</MarketButton>}
        <MoreMenu
          name={version.version}
          actions={[
            live && {
              label: t('published.listing.viewFiles'),
              icon: File02Icon,
              onSelect: () => onDialog({ kind: 'files', listing, version: version.version }),
            },
            session !== null && {
              label: t('published.listing.openSession'),
              icon: Message01Icon,
              onSelect: () => openKnownSession(sessionId),
            },
            ((live && !current && listing.current !== null) || held) && {
              label: t('published.listing.withdraw', { version: version.version }),
              icon: Delete02Icon,
              danger: true,
              divider: true,
              onSelect: () => onDialog({ kind: 'withdraw', listing, version: version.version }),
            },
          ]}
        />
      </div>
    </TrayLine>
  )
}

/** Every version, newest first, over it the ones of its repository that wait to be published. */
export function VersionsShelf({
  listing,
  sessions,
  onDialog,
  onFix,
}: {
  listing: MineListing
  sessions: Record<string, string>
  onDialog: (dialog: ListingDialog) => void
  onFix: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { busy, open, dismiss } = useSourceDrafts(listing)
  const locked = listing.source?.private || listing.source?.authorization === 'revoked'
  return (
    <Shelf title={t('published.listing.versions')}>
      <Tray>
        {(listing.drafts ?? []).map((draft) => {
          const at = Date.parse(draft.createdAt)
          return (
            <TrayLine
              key={draft.id}
              icon={GithubIcon}
              title={
                <span className="mkt-vers">
                  {draftName(draft)}
                  <StandingTag>{t('githubSource.waiting')}</StandingTag>
                </span>
              }
              line={[
                Number.isNaN(at) ? null : monthDay(at),
                t(draft.tag ? 'githubSource.fromRelease' : 'githubSource.fromBranch'),
                draft.commit?.slice(0, 7),
                listing.source?.private ? t('githubSource.privateDraft') : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            >
              <div className="mkt-line__end">
                <MarketButton
                  look="quiet"
                  busy={busy === `dismiss:${draft.id}`}
                  onClick={() => dismiss(draft)}
                >
                  {t('githubSource.dismiss')}
                </MarketButton>
                {!locked && (
                  <MarketButton busy={busy === draft.id} onClick={() => open(draft)}>
                    {t('market.publish.openDraft')}
                  </MarketButton>
                )}
              </div>
            </TrayLine>
          )
        })}
        {listing.versions.map((version) => (
          <VersionLine
            key={version.version}
            listing={listing}
            version={version}
            sessionId={sessions[version.version] ?? null}
            onDialog={onDialog}
            onFix={onFix}
          />
        ))}
      </Tray>
    </Shelf>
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

/** What was checked before a version came out. */
export function ChecksShelf({ listing, version }: { listing: MineListing; version: MineVersion }) {
  const { t } = useTranslation(['marketplace', 'session'])
  if (version.checks.length === 0) return null
  return (
    <Shelf title={t('marketplace:published.listing.checks', { version: version.version })}>
      <Tray>
        {version.checks.map((check, index) => {
          const { title, detail } = checkText(check, version, listing, t)
          return (
            <TrayLine
              key={index}
              icon={<CheckMark state={check.result === 'skipped' ? 'wait' : 'ok'} />}
              title={title}
              line={detail}
            />
          )
        })}
        {version.files > 0 && (
          <TrayLine
            icon={<CheckMark state="ok" />}
            title={t('marketplace:published.checks.size.title')}
            line={t('session:marketPublish.filesSize', {
              count: version.files,
              size: bytes(version.bytes),
            })}
          />
        )}
      </Tray>
    </Shelf>
  )
}

/** Kettu can no longer read the repository: what that means, and the way back. */
export function RevokedAlert({ listing }: { listing: MineListing }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [busy, setBusy] = useState(false)
  const { source } = listing
  if (source?.authorization !== 'revoked') return null
  const repository = source.repository?.replace('https://github.com/', '')
  // Only the service knows the App's own page; without it, GitHub's list of apps opens.
  const reauthorize = async () => {
    setBusy(true)
    const access = repository
      ? await scope.request('market.githubAccess', { repository }).catch(() => null)
      : null
    setBusy(false)
    openPage(access?.installUrl ?? INSTALLATIONS_URL)
  }
  return (
    <ItemAlert title={t('githubSource.revokedTitle')} line={t('githubSource.revokedText')}>
      <MarketButton busy={busy} onClick={() => void reauthorize()}>
        {t('githubSource.reauthorize')}
      </MarketButton>
    </ItemAlert>
  )
}

/** The repository new versions come from, and the way to bring one from a branch. */
export function SourceShelf({ listing }: { listing: MineListing }) {
  const { t } = useTranslation('marketplace')
  const { busy, update } = useSourceDrafts(listing)
  const { source } = listing
  if (!source?.follow) return null
  const name = source.repository?.replace('https://github.com/', '')
  const updates =
    source.follow === 'branch' &&
    source.authorization !== 'revoked' &&
    !source.private &&
    !listing.takenDown
  return (
    <Shelf title={t('githubSource.title')}>
      <Tray>
        <TrayLine
          icon={GithubIcon}
          title={
            source.private
              ? t('githubSource.privateRepository')
              : [name, source.folder].filter(Boolean).join('/')
          }
          line={t(`githubSource.follows.${source.follow}`)}
        >
          {updates && (
            <MarketButton busy={busy === 'update'} onClick={update}>
              {t('githubSource.update')}
            </MarketButton>
          )}
        </TrayLine>
      </Tray>
    </Shelf>
  )
}
