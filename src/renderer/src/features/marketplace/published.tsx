// Marketplace > Your page (D1: opened from the top-right @handle chip) and Signed-out state.
// Layout: profile + stats, Needs you (refused versions & ready drafts, no colored left stripes),
// Your listings with "+ Publish" wizard, and the non-blocking Signed-out showcase.

import { useEffect, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  ChartIncreaseIcon,
  Folder01Icon,
  LockIcon,
  Message01Icon,
  MoreHorizontalIcon,
  RefreshIcon,
  Upload04Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  reviewVersions,
  type MarketAccount,
  type MarketPublished,
  type MineListing,
  type MineVersion,
  type PublishDraft,
  type PublishKind,
} from '@shared/market-publish'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { identityOf, type Identity } from '@renderer/features/account/model'
import { bytes, count, mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { cancelSignIn, signIn, useAccountStore } from '@renderer/stores/account'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { useHostScope } from '@renderer/stores/host-scope'
import type { PublishedStoreHook } from '@renderer/stores/market-published'
import { openMarketplace, openSettingsRow } from '@renderer/stores/view'
import {
  ListingDialogs,
  PublishFolderDialog,
  PublishWizardDialog,
  type ListingDialog,
} from './publish-dialogs'
import {
  usePickFolder,
  usePublishedIcon,
  usePublishedStore,
  type FolderChoice,
} from './published-hooks'
import { publishedItem, publisherItem } from './published-keys'
import {
  askAgent,
  folderShown,
  harnessName,
  knownSession,
  listingSubject,
  openKnownSession,
  refusedDraft,
  VISIBILITY_ICON,
} from './published-model'
import { QuietNote } from './rows'
import { ItemTile } from './tiles'
import './published.css'

/** Toolbar publish dropdown kept exported for any legacy callers. */
export function PublishMenu() {
  const { t } = useTranslation('marketplace')
  const pick = usePickFolder()
  const [folder, setFolder] = useState<FolderChoice | null>(null)
  return (
    <>
      <Dropdown
        align="end"
        className="k-mkt-add"
        items={[
          {
            label: t('published.ask'),
            description: t('published.askLine'),
            icon: Message01Icon,
            onSelect: () => askAgent(t('published.askPrompt'), null),
          },
          ...(isWeb
            ? []
            : [
                {
                  label: t('published.folder'),
                  description: t('published.folderLine'),
                  icon: Folder01Icon,
                  onSelect: () =>
                    void pick().then((path) => path && setFolder({ path, draftId: null })),
                },
              ]),
        ]}
        trigger={({ open, toggle }) => (
          <Button
            size="md"
            icon={<Icon icon={Add01Icon} size={15} />}
            aria-expanded={open}
            aria-haspopup="menu"
            onClick={toggle}
          >
            {t('published.publish')}
          </Button>
        )}
      />
      <PublishFolderDialog choice={folder} onClose={() => setFolder(null)} />
    </>
  )
}

function kindLabelFor(
  kind: PublishKind,
  t: ReturnType<typeof useTranslation<'marketplace'>>['t'],
): string {
  if (kind === 'skill') return t('kind.skill')
  if (kind === 'workflow') return t('kind.workflow')
  if (kind === 'mcp-server') return t('kind.mcp')
  if (kind === 'theme') return t('kind.theme')
  return t('kind.plugin')
}

function monthYear(at: string): string {
  const time = Date.parse(at)
  if (Number.isNaN(time)) return ''
  return new Intl.DateTimeFormat(currentLocale(), { month: 'short', year: 'numeric' }).format(time)
}

function useIdentity(account: MarketAccount): Identity {
  const { hostId } = useHostScope()
  const local = useAccountStore((s) => s.status)
  if (hostId === null && local?.state === 'signed-in') return identityOf(local)
  const name = account.name?.trim() || account.email
  return {
    signedIn: true,
    name,
    email: account.email,
    initial: name.charAt(0).toUpperCase() || null,
    avatar: null,
  }
}

export function PublishedView(_props: { query?: string }) {
  void _props
  const store = usePublishedStore()
  const account = store((s) => s.account)
  const published = store((s) => s.published)
  const error = store((s) => s.error)

  useEffect(() => {
    void store.getState().loadAccount()
  }, [store])
  useEffect(() => {
    if (account) void store.getState().load()
  }, [store, account])

  if (account === null) return <PublishedSignedOut />
  if (!published) {
    return error ? <ReadFailed error={error} store={store} /> : <PublishedSkeleton />
  }

  return <YouContent published={published} error={error} store={store} />
}

function YouContent({
  published,
  error,
  store,
}: {
  published: MarketPublished
  error: string | null
  store: PublishedStoreHook
}) {
  const { t } = useTranslation('marketplace')
  const [editing, setEditing] = useState<ListingDialog | null>(null)
  const [wizardOpen, setWizardOpen] = useState(false)
  const [folderChoice, setFolderChoice] = useState<FolderChoice | null>(null)

  const identity = useIdentity(published.account!)
  const mine = published.mine
  const listings = mine?.listings ?? []
  const drafts = published.drafts
  const refusedReviews = listings.flatMap((listing) =>
    reviewVersions(listing)
      .filter((v) => v.status === 'refused')
      .map((version) => ({ listing, version })),
  )
  const needsCount = refusedReviews.length + drafts.length

  const counted = listings.filter((l) => l.visibility !== 'private')
  const totalInstalls = counted.reduce((sum, l) => sum + l.installs.total, 0)
  const weekInstalls = counted.reduce((sum, l) => sum + l.installs.week, 0)
  const publisher = mine?.publisher ?? null
  const storage = mine?.storage

  return (
    <div className="mx-you">
      {(published.error ?? error) && (
        <ReadFailed error={published.error ?? error!} store={store} quiet />
      )}

      {mine && (
        <>
          <header className="mx-profile">
            <span className="mx-av" data-size="lg" aria-hidden="true">
              {identity.avatar ? (
                <img
                  src={identity.avatar}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                />
              ) : (
                identity.initial || publisher?.handle.charAt(0).toUpperCase() || '?'
              )}
            </span>
            <div className="mx-profile__text">
              <h1>{identity.name}</h1>
              <p>
                {publisher ? (
                  <>
                    <span className="mx-mono">@{publisher.handle}</span>
                    {publisher.since &&
                      ` · ${t('published.me.since', { date: monthYear(publisher.since) })}`}
                  </>
                ) : (
                  t('published.me.noHandle')
                )}
              </p>
              {storage && storage.limit > 0 && storage.bytes > 0 && (
                <p className="mx-you__storage">
                  {t('published.me.storage', {
                    used: bytes(storage.bytes),
                    limit: bytes(storage.limit),
                  })}
                </p>
              )}
            </div>
            <div className="mx-profile__act">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setEditing({ kind: 'profile', handle: publisher?.handle ?? '' })}
              >
                {t('published.me.editProfile')}
              </Button>
              {publisher?.handle && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
                  onClick={() =>
                    openMarketplace({ item: publisherItem(publisher.handle), tab: 'published' })
                  }
                >
                  {t('redesign.you.viewPublicPage')}
                </Button>
              )}
            </div>
          </header>

          <div className="mx-stats">
            <div className="mx-stat">
              <b>{count(listings.length)}</b>
              <small>{t('redesign.you.listings')}</small>
            </div>
            <div className="mx-stat">
              <b>{count(totalInstalls)}</b>
              <small>{t('redesign.you.installsTotal')}</small>
            </div>
            <div className="mx-stat">
              <b>+{count(weekInstalls)}</b>
              <small>{t('redesign.you.thisWeek')}</small>
            </div>
          </div>
        </>
      )}

      {needsCount > 0 && (
        <section className="mx-group">
          <h3>
            {t('published.needs.title')}
            <small>{needsCount}</small>
          </h3>
          <div className="mx-list">
            {refusedReviews.map(({ listing, version }) => (
              <RefusedNeedsRow
                key={`${listing.id}@${version.version}`}
                listing={listing}
                version={version}
                originPath={published.origins[listing.id]?.path ?? null}
                onFixFolder={(path) => setFolderChoice({ path, draftId: null })}
              />
            ))}
            {drafts.map((draft) => (
              <DraftNeedsRow
                key={draft.path}
                draft={draft}
                listing={listings.find((l) => l.id === draft.listingId) ?? null}
                onOpenFolder={(choice) => setFolderChoice(choice)}
              />
            ))}
          </div>
        </section>
      )}

      {mine && (
        <section className="mx-group">
          <div className="mx-group__head">
            <h3>
              {t('redesign.you.yourListings')}
              <small>{listings.length}</small>
            </h3>
            <Button
              size="sm"
              variant="primary"
              icon={<Icon icon={Add01Icon} size={14} />}
              onClick={() => setWizardOpen(true)}
            >
              {t('published.publish')}
            </Button>
          </div>

          {listings.length === 0 ? (
            <div className="mx-empty">
              <span className="mx-av" data-size="lg" data-tone="plain" aria-hidden="true">
                <Icon icon={Upload04Icon} size={22} />
              </span>
              <h2>{t('published.empty.title')}</h2>
              <p>{t('published.empty.text')}</p>
              <div className="mx-empty__acts">
                <Button size="md" variant="primary" onClick={() => setWizardOpen(true)}>
                  {t('published.publish')}
                </Button>
                <Button
                  size="md"
                  variant="secondary"
                  onClick={() => askAgent(t('published.askPrompt'), null)}
                >
                  {t('published.empty.start')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="mx-list">
              {listings.map((listing) => (
                <YouListingRow
                  key={listing.id}
                  listing={listing}
                  refused={refusedDraft(drafts, listing.id)}
                  published={published}
                />
              ))}
            </div>
          )}
        </section>
      )}

      <ListingDialogs dialog={editing} onClose={() => setEditing(null)} />
      <PublishWizardDialog open={wizardOpen} onOpenChange={setWizardOpen} />
      <PublishFolderDialog choice={folderChoice} onClose={() => setFolderChoice(null)} />
    </div>
  )
}

function RefusedNeedsRow({
  listing,
  version,
  originPath,
  onFixFolder,
}: {
  listing: MineListing
  version: MineVersion
  originPath: string | null
  onFixFolder: (path: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const icon = usePublishedIcon(listing.id)
  const open = () => openMarketplace({ item: publishedItem(listing.id), tab: 'published' })
  const fix = () => {
    if (originPath && !isWeb) onFixFolder(originPath)
    else open()
  }
  return (
    <div className="mx-row">
      <ItemTile subject={listingSubject(listing, icon)} />
      <button type="button" className="mx-row__btn" onClick={open}>
        <span className="mx-row__text">
          <b>
            {t('redesign.you.notApprovedTitle', { name: listing.name, version: version.version })}
          </b>
          <small data-selectable="">
            <span className="mx-warn">
              <Icon icon={Alert02Icon} size={13} />
              {t('redesign.you.changesRequested')}
            </span>
            {version.refusal?.reason ? ` · "${version.refusal.reason}"` : null}
          </small>
        </span>
      </button>
      <div className="mx-row__end">
        <Button size="sm" variant="secondary" onClick={fix}>
          {t('redesign.you.fixAndResend')}
        </Button>
      </div>
    </div>
  )
}

function DraftNeedsRow({
  draft,
  listing,
  onOpenFolder,
}: {
  draft: PublishDraft
  listing: MineListing | null
  onOpenFolder: (choice: FolderChoice) => void
}) {
  const { t } = useTranslation('marketplace')
  const icon = usePublishedIcon(draft.listingId)
  const scope = useHostScope()
  const store = usePublishedStore()
  const [busy, setBusy] = useState(false)
  const { manifest } = draft
  const refused = draft.error !== null
  const agent = harnessName(manifest.agent ?? draft.agentId?.split('~')[0])
  const review = () => onOpenFolder({ path: draft.path, draftId: draft.id })

  const discard = async () => {
    setBusy(true)
    try {
      await scope.request('market.discardPublishDraft', { id: draft.id })
      toast(t('published.toast.discarded', { name: manifest.name }))
      await store.getState().load()
    } catch (err) {
      toast(errorMessage(err), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  const title = refused
    ? t('redesign.you.notApprovedTitle', { name: manifest.name, version: manifest.version })
    : t('redesign.you.draftReadyTitle')

  const subtitle = refused
    ? draft.error || draft.problems[0]?.text || draft.problems[0]?.message || ''
    : agent && draft.sessionTitle
      ? t('redesign.you.draftPreparedIn', {
          agent,
          name: manifest.name,
          version: manifest.version,
          session: draft.sessionTitle,
        })
      : agent
        ? t('redesign.you.draftPreparedBy', {
            agent,
            name: manifest.name,
            version: manifest.version,
          })
        : t('published.needs.kept', {
            version: manifest.version,
            folder: folderShown(scope.hostId, draft.path).path,
          })

  return (
    <div className="mx-row">
      <ItemTile
        subject={listingSubject(
          { ...manifest, id: draft.listingId, official: listing?.official },
          icon,
        )}
      />
      <button type="button" className="mx-row__btn" onClick={review}>
        <span className="mx-row__text">
          <b>{title}</b>
          <small data-selectable="">
            {refused ? (
              <>
                <span className="mx-warn">
                  <Icon icon={Alert02Icon} size={13} />
                  {t('redesign.you.changesRequested')}
                </span>
                {subtitle ? ` · ${subtitle}` : null}
              </>
            ) : (
              subtitle
            )}
          </small>
        </span>
      </button>
      <div className="mx-row__end">
        <Button size="sm" variant="ghost" loading={busy} onClick={() => void discard()}>
          {t('published.needs.discard')}
        </Button>
        {!isWeb && (
          <Button size="sm" variant="secondary" onClick={review}>
            {refused ? t('redesign.you.fixAndResend') : t('published.needs.review')}
          </Button>
        )}
      </div>
    </div>
  )
}

function YouListingRow({
  listing,
  refused,
  published,
}: {
  listing: MineListing
  refused: PublishDraft | null
  published: MarketPublished
}) {
  const { t } = useTranslation('marketplace')
  const icon = published.icons?.[listing.id] ?? null
  const open = () => openMarketplace({ item: publishedItem(listing.id), tab: 'published' })
  const reviews = reviewVersions(listing)
  const refusedVer = reviews.find((v) => v.status === 'refused') ?? null
  const heldVer = reviews.find((v) => v.status === 'held') ?? null
  const updated = Date.parse(listing.updatedAt)

  const statusPill: { label: string; tone?: 'ok' | 'warn' | 'bad' } = (() => {
    if (listing.takenDown) return { label: t('published.state.takenDown'), tone: 'bad' }
    if (refused || refusedVer) return { label: t('redesign.you.changesRequested'), tone: 'warn' }
    if (heldVer) return { label: t('redesign.you.inReview') }
    return { label: t('redesign.you.live'), tone: 'ok' }
  })()

  const visibilityLabel =
    listing.visibility === 'public'
      ? t('redesign.you.visPublic')
      : listing.visibility === 'private'
        ? t('redesign.you.visPrivate')
        : t('redesign.you.visUnlisted')

  const metaParts: string[] = [kindLabelFor(listing.kind, t)]
  if (refusedVer) {
    metaParts.push(t('redesign.you.verNotApproved', { version: refusedVer.version }))
    if (listing.current) metaParts.push(t('redesign.you.verLive', { version: listing.current }))
  } else if (refused) {
    metaParts.push(t('redesign.you.verNotApproved', { version: refused.manifest.version }))
    if (listing.current) metaParts.push(t('redesign.you.verLive', { version: listing.current }))
  } else if (heldVer) {
    metaParts.push(heldVer.version)
    if (heldVer.findings?.length) {
      const first = heldVer.findings[0]!
      const label = [first.rule, first.path].filter(Boolean).join(' · ')
      metaParts.push(
        label
          ? `${t('published.review.findingsCount', { count: heldVer.findings.length })} (${label})`
          : t('published.review.findingsCount', { count: heldVer.findings.length }),
      )
    } else if (!Number.isNaN(updated)) {
      metaParts.push(t('redesign.you.submittedAgo', { when: mediumAgo(updated) }))
    }
  } else {
    if (listing.current) metaParts.push(listing.current)
    if (listing.visibility === 'private') {
      metaParts.push(t('redesign.you.onlyYouComputers'))
    } else if (listing.visibility === 'unlisted') {
      metaParts.push(t('redesign.you.anyoneWithLink'))
    }
  }

  return (
    <div className="mx-row" data-dim={listing.takenDown ? '' : undefined}>
      <ItemTile subject={listingSubject(listing, icon)} />
      <button type="button" className="mx-row__btn" onClick={open}>
        <span className="mx-row__text">
          <b>
            <span>{listing.name}</span>
            <span className="mx-vis-tag">{visibilityLabel}</span>
          </b>
          <small>{metaParts.join(' · ')}</small>
        </span>
      </button>
      <div className="mx-row__end">
        <span className="mx-you-metric">
          {listing.visibility === 'private' ? (
            <>
              <b className="mx-num">{count(listing.installs.total)}</b>
              <small>{t('redesign.you.installsWord')}</small>
            </>
          ) : (
            <>
              <b className="mx-num">{count(listing.installs.total)}</b>
              {listing.installs.week > 0 ? (
                <small className="mx-up">
                  {t('redesign.you.plusWeek', { count: listing.installs.week })}
                </small>
              ) : (
                <small>{t('redesign.you.installsWord')}</small>
              )}
            </>
          )}
        </span>
        <span className="mx-pill" data-tone={statusPill.tone}>
          <i aria-hidden />
          {statusPill.label}
        </span>
        <button
          type="button"
          className="mx-row__chev-btn"
          aria-label={t('mcp.openNamed', { name: listing.name })}
          onClick={open}
        >
          <Icon icon={ArrowRight01Icon} size={15} />
        </button>
      </div>
    </div>
  )
}

function PublishedSignedOut() {
  const { t } = useTranslation(['marketplace', 'settings'])
  const { hostId } = useHostScope()
  const cloudOff = useCloudOffHere()
  const status = useAccountStore((s) => s.status)
  const here = hostId === null && !isWeb
  const cards = [
    {
      icon: Upload04Icon,
      title: t('marketplace:redesign.signedOut.card1Title'),
      body: t('marketplace:redesign.signedOut.card1Body'),
    },
    {
      icon: LockIcon,
      title: t('marketplace:redesign.signedOut.card2Title'),
      body: t('marketplace:redesign.signedOut.card2Body'),
    },
    {
      icon: ChartIncreaseIcon,
      title: t('marketplace:redesign.signedOut.card3Title'),
      body: t('marketplace:redesign.signedOut.card3Body'),
    },
  ]

  return (
    <div className="mx-empty mx-empty--signedout">
      <span className="mx-av" data-size="lg" data-tone="plain" aria-hidden="true">
        <Icon icon={UserIcon} size={26} />
      </span>
      <h2>{t('marketplace:redesign.signedOut.title')}</h2>
      <p>
        {cloudOff
          ? t('marketplace:community.servicesOff')
          : t('marketplace:redesign.signedOut.body')}
      </p>
      <div className="mx-empty__acts">
        {cloudOff ? (
          here && (
            <Button
              size="md"
              variant="primary"
              onClick={() => openSettingsRow('general', null, 'cloud')}
            >
              {t('marketplace:community.openSettings')}
            </Button>
          )
        ) : here && status?.state === 'signing-in' ? (
          <>
            <Button size="md" variant="primary" onClick={() => void signIn()}>
              {t('marketplace:community.openAgain')}
            </Button>
            <Button size="md" variant="secondary" onClick={() => void cancelSignIn()}>
              {t('settings:account.cancel')}
            </Button>
          </>
        ) : here ? (
          <>
            <Button size="md" variant="primary" onClick={() => void signIn()}>
              {t('marketplace:redesign.account.signIn')}
            </Button>
            <Button size="md" variant="secondary" onClick={() => void signIn()}>
              {t('marketplace:redesign.signedOut.createAccount')}
            </Button>
          </>
        ) : null}
      </div>
      <div className="mx-signin">
        {cards.map((card) => (
          <div key={card.title}>
            <Icon icon={card.icon} size={18} />
            <b>{card.title}</b>
            <small>{card.body}</small>
          </div>
        ))}
      </div>
    </div>
  )
}

function ReadFailed({
  error,
  store,
  quiet,
}: {
  error: string
  store: PublishedStoreHook
  quiet?: boolean
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const [busy, setBusy] = useState(false)
  return (
    <div className={quiet ? 'k-mkt-notes' : 'k-mkt-notes k-pub-failed'}>
      <QuietNote
        action={
          <Button
            size="md"
            variant="ghost"
            loading={busy}
            icon={<Icon icon={RefreshIcon} size={14} />}
            onClick={() => {
              setBusy(true)
              void store
                .getState()
                .load()
                .finally(() => setBusy(false))
            }}
          >
            {t('common:actions.retry')}
          </Button>
        }
      >
        {t('marketplace:published.readFailed', { error })}
      </QuietNote>
    </div>
  )
}

function PublishedSkeleton() {
  return (
    <div aria-busy className="k-pub-skeleton">
      <Skeleton className="k-pub-skeleton__card" />
      <Skeleton className="k-mkt-skeleton__title" />
      <Skeleton className="k-pub-skeleton__table" />
    </div>
  )
}

/** Shared helpers kept exported for published-listing.tsx. */
export function SessionLink({
  sessionId,
  title,
}: {
  sessionId: string | null | undefined
  title: string
}) {
  if (!knownSession(sessionId)) return <span className="k-pub-session">{title}</span>
  return (
    <button type="button" className="k-pub-link" onClick={() => openKnownSession(sessionId)}>
      {title}
    </button>
  )
}

export function ReviewPill({ held }: { held: boolean }) {
  const { t } = useTranslation('marketplace')
  return held ? (
    <StatePill tone="attention">{t('published.review.waiting')}</StatePill>
  ) : (
    <StatePill tone="danger">
      <Icon icon={Alert02Icon} size={12} />
      {t('published.review.refused')}
    </StatePill>
  )
}

export function Visibility({
  listing,
}: {
  listing: Pick<MineListing, 'visibility' | 'takenDown'>
}) {
  const { t } = useTranslation('marketplace')
  if (listing.takenDown) {
    return (
      <span className="k-pub-vis" data-v="taken-down">
        <Icon icon={Alert02Icon} size={13} />
        {t('published.visibility.takenDown')}
      </span>
    )
  }
  return (
    <span className="k-pub-vis" data-v={listing.visibility}>
      <Icon icon={VISIBILITY_ICON[listing.visibility]} size={13} />
      {t(`published.visibility.${listing.visibility}`)}
    </span>
  )
}

export function MoreMenu({ label, items }: { label: string; items: MenuItem[] }) {
  return (
    <Dropdown
      align="end"
      className="k-mkt-add"
      items={items}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="k-mkt-icon-btn"
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        >
          <Icon icon={MoreHorizontalIcon} size={16} />
        </button>
      )}
    />
  )
}

export function StatePill({
  tone,
  children,
}: {
  tone?: 'success' | 'danger' | 'attention'
  children: ReactNode
}) {
  return (
    <span className="k-pub-state" data-tone={tone}>
      {children}
    </span>
  )
}
