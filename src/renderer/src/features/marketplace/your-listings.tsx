// Marketplace › Your listings: who publishes, how the listings are doing, what needs the
// publisher, and the listings themselves by who can see them. Publishing starts here too.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  CheckListIcon,
  Clock01Icon,
  Folder01Icon,
  Globe02Icon,
  InformationCircleIcon,
  Link01Icon,
  LockIcon,
  Message01Icon,
  Upload01Icon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  isPublishedReadyForAccount,
  marketAccountIdentity,
  reviewVersions,
  type MarketAccount,
  type MineListing,
  type MineVersion,
  type PublishDraft,
  type PublishKind,
  type ReadyMarketPublished,
  type SourceDraft,
} from '@shared/market-publish'
import { skillTitle } from '@shared/marketplace'
import { LEGACY_OFFICIAL } from '@shared/workflow'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Bar } from '@renderer/components/ui/bar'
import { toast } from '@renderer/components/ui/toast'
import { identityOf, type Identity } from '@renderer/features/account/model'
import { bytes, count, monthDay } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { pageGlide } from '@renderer/lib/row-glide'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useAccountStore } from '@renderer/stores/account'
import { useThemesStore } from '@renderer/stores/themes'
import { openMarketplace } from '@renderer/stores/view'
import { formatShortCalendarDate } from './installed-skills-model'
import { ThemeStackTile } from './installed-themes'
import { MarketPageHead, MarketRailToggleButton } from './market-rail'
import { itemKey } from './model'
import { MarketAway } from './parts'
import { useInstalledPlugins } from './plugin-hooks'
import { isPluginItem, pluginTitle } from './plugin-model'
import { ListingDialogs, type ListingDialog } from './publish-dialogs'
import { openPublishFolder, openPublishReview, openPublishSheet } from './publish-flow'
import { problemLine } from './publish-review-model'
import { usePublishedIcon, usePublishedStore } from './published-hooks'
import { publishedItem } from './published-keys'
import { askAgent, folderShown, harnessName, isHarness, listingSubject } from './published-model'
import { PublishedSignedOut, PublishedSkeleton, ReadFailed } from './published'
import { kettuPluginSubject, skillSubject, workflowSubject } from './tile-art'
import { draftName, useSourceDrafts } from './use-source-drafts'
import { ItemTile } from './tiles'
import { useWorkflows } from './workflow-actions'
import { workflowName } from './workflow-model'
import './publish-flow.css'
import './publish-page.css'

const glideRows = pageGlide('.mk4-r')

function monthYear(at: string): string {
  const time = Date.parse(at)
  if (Number.isNaN(time)) return ''
  return new Intl.DateTimeFormat(currentLocale(), { month: 'short', year: 'numeric' }).format(time)
}

function useIdentity(account: MarketAccount | null | undefined): Identity {
  const { hostId } = useHostScope()
  const local = useAccountStore((s) => s.status)
  if (hostId === null && local?.state === 'signed-in') return identityOf(local)
  return marketAccountIdentity(account)
}

/** The last seven days of installs, summed over the listings, oldest first. */
function weekOf(listings: readonly MineListing[]): number[] {
  const week = Array.from({ length: 7 }, () => 0)
  for (const listing of listings) {
    const days = listing.installs.days.slice(-7)
    days.forEach((value, index) => {
      week[7 - days.length + index] = (week[7 - days.length + index] ?? 0) + value
    })
  }
  return week
}

/** Small bars of a week: the last day, the one that counts now, is the strongest. */
function Spark({ values, label }: { values: readonly number[]; label: string }) {
  const top = Math.max(...values, 1)
  return (
    <span className="pf-spark" role="img" aria-label={label}>
      {values.map((value, index) => (
        <i
          key={index}
          data-last={index === values.length - 1 || undefined}
          style={{ height: `${Math.max(12, Math.round((value / top) * 100))}%` }}
        />
      ))}
    </span>
  )
}

type Tone = 'ok' | 'warn' | 'bad'

/** One listing's card: its tile, its state in a line, and how its week went. */
function ListingCard({
  listing,
  icon,
  line,
  withBars,
}: {
  listing: MineListing
  icon: string | null
  line: ReactNode
  withBars: boolean
}) {
  const { t } = useTranslation('marketplace')
  const open = () => openMarketplace({ item: publishedItem(listing.id), tab: 'published' })
  return (
    <button
      type="button"
      className="pf-lcard"
      data-dim={listing.takenDown ? '' : undefined}
      aria-label={t('mcp.openNamed', { name: listing.name })}
      onClick={open}
    >
      <ItemTile subject={listingSubject(listing, icon)} />
      <span className="pf-lcard__text">
        <b>{listing.name}</b>
        <span className="pf-status">{line}</span>
      </span>
      {withBars && <Spark values={weekOf([listing])} label={t('publishFlow.listings.weekBars')} />}
      <Icon icon={ArrowRight01Icon} size={15} />
    </button>
  )
}

/** What a listing's card says of it: the version, how many have it and how this week went. */
function StatusLine({ listing, drafts }: { listing: MineListing; drafts: PublishDraft[] }) {
  const { t } = useTranslation('marketplace')
  const reviews = reviewVersions(listing)
  const held = reviews.find((version) => version.status === 'held') ?? null
  const refused = reviews.find((version) => version.status === 'refused') ?? null
  const refusedDraft = drafts.find(
    (draft) => draft.listingId === listing.id && draft.error !== null,
  )
  const current = listing.current
  const dot = (tone: Tone | undefined) => (
    <i className="pf-dot" data-tone={tone} aria-hidden="true" />
  )

  if (listing.takenDown) {
    return (
      <>
        {dot('bad')}
        {t('published.state.takenDown')}
      </>
    )
  }
  if (refused || refusedDraft) {
    const version = refused?.version ?? refusedDraft!.manifest.version
    return (
      <>
        {dot('warn')}
        {[
          t('redesign.you.verNotApproved', { version }),
          current ? t('publishFlow.listings.listed', { version: current }) : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </>
    )
  }
  if (held) {
    return (
      <>
        {dot('warn')}
        {[
          t('publishFlow.listings.inReview', { version: held.version }),
          current ? t('publishFlow.listings.listed', { version: current }) : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </>
    )
  }
  if (listing.visibility === 'private') {
    return (
      <>
        <Icon icon={LockIcon} size={13} />
        {[
          current,
          listing.installs.total > 0
            ? t('publishFlow.listings.onComputers', { count: listing.installs.total })
            : t('publishFlow.listings.onNone'),
        ]
          .filter(Boolean)
          .join(' · ')}
      </>
    )
  }
  return (
    <>
      {dot('ok')}
      {[
        current ?? t('publishFlow.listings.noVersion'),
        listing.visibility === 'unlisted' ? t('publishFlow.listings.unlistedWord') : null,
        t('publishFlow.listings.installs', { count: listing.installs.total }),
        listing.installs.week > 0
          ? t('redesign.you.plusWeek', { count: listing.installs.week })
          : null,
      ]
        .filter(Boolean)
        .join(' · ')}
    </>
  )
}

/** A kind's word in a row's line. */
function kindWord(kind: PublishKind, t: TFunction<'marketplace'>): string {
  return kind === 'skill'
    ? t('kind.skill')
    : kind === 'workflow'
      ? t('kind.workflow')
      : kind === 'mcp-server'
        ? t('kind.mcp')
        : kind === 'theme'
          ? t('kind.theme')
          : t('kind.plugin')
}

/** One listing as a row of the Publish page: its tile and state, and the one thing to do next. */
function ListingRow({
  listing,
  icon,
  line,
  end,
}: {
  listing: MineListing
  icon: string | null
  line: string
  end: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="mk4-r pp-row">
      <button
        type="button"
        className="pp-row__main"
        aria-label={t('mcp.openNamed', { name: listing.name })}
        onClick={() => openMarketplace({ item: publishedItem(listing.id), tab: 'published' })}
      >
        <ItemTile subject={listingSubject(listing, icon)} />
        <span className="mk4-r__body">
          <span className="mk4-r__n">{listing.name}</span>
          <span className="mk4-r__s">{line}</span>
        </span>
      </button>
      <span className="mk4-r__end">{end}</span>
    </div>
  )
}

/** A group of rows under a heading that counts them. */
function RowGroup({
  title,
  total,
  children,
}: {
  title: string
  total: number
  children: ReactNode
}) {
  return (
    <section className="pf-yl__sec">
      <div className="pf-h">
        <h2>
          {title} <span>{total}</span>
        </h2>
      </div>
      <div className="mk4-card">{children}</div>
    </section>
  )
}

/** What waits for the publisher: a version that was not approved, or one an agent prepared. */
function NeedsCard({
  tile,
  title,
  status,
  detail,
  tone,
  action,
  onOpen,
}: {
  tile: ReactNode
  title: string
  status: ReactNode
  detail?: string | null
  tone?: Tone
  action: ReactNode
  onOpen: () => void
}) {
  return (
    <div className="pf-need">
      <button type="button" className="pf-need__main" onClick={onOpen}>
        {tile}
        <span className="pf-need__text">
          <b>{title}</b>
          <span className="pf-status" data-tone={tone}>
            {status}
          </span>
          {detail && <small data-selectable="">{detail}</small>}
        </span>
      </button>
      <span className="pf-need__act">{action}</span>
    </div>
  )
}

function RefusedVersionCard({
  listing,
  version,
  originPath,
}: {
  listing: MineListing
  version: MineVersion
  originPath: string | null
}) {
  const { t } = useTranslation('marketplace')
  const icon = usePublishedIcon(listing.id)
  const open = () => openMarketplace({ item: publishedItem(listing.id), tab: 'published' })
  // The same publish page, from the folder it was published from; without one, its listing.
  const fix = () => {
    if (originPath && !isWeb) openPublishFolder({ path: originPath, draftId: null })
    else open()
  }
  return (
    <NeedsCard
      tile={<ItemTile subject={listingSubject(listing, icon)} />}
      title={listing.name}
      tone="bad"
      status={
        <>
          <Icon icon={Alert02Icon} size={14} />
          {t('publishPage.list.refused', {
            kind: kindWord(listing.kind, t),
            version: version.version,
            date: version.refusal ? monthDay(Date.parse(version.refusal.at)) : '',
          })}
        </>
      }
      detail={
        version.refusal?.reason
          ? t('publishPage.list.reason', { reason: version.refusal.reason })
          : null
      }
      action={
        <Button size="sm" variant="primary" onClick={fix}>
          {t('publishPage.left.fix')}
        </Button>
      }
      onOpen={fix}
    />
  )
}

/** A version of the listing's repository that waits for its publisher. */
function SourceDraftCard({ listing, draft }: { listing: MineListing; draft: SourceDraft }) {
  const { t } = useTranslation('marketplace')
  const icon = usePublishedIcon(listing.id)
  const { busy, open } = useSourceDrafts(listing)
  // What this computer cannot check opens the listing, which says why.
  const review = () =>
    listing.source?.private || listing.source?.authorization === 'revoked'
      ? openMarketplace({ item: publishedItem(listing.id), tab: 'published' })
      : open(draft)
  return (
    <NeedsCard
      tile={<ItemTile subject={listingSubject(listing, icon)} />}
      title={listing.name}
      status={t('publishFlow.listings.ready', { version: draftName(draft) })}
      detail={draft.tag ? t('githubSource.fromRelease') : t('githubSource.fromBranch')}
      action={
        <Button size="sm" variant="primary" loading={busy === draft.id} onClick={review}>
          {t('publishFlow.listings.review')}
        </Button>
      }
      onOpen={review}
    />
  )
}

function DraftCard({ draft, listing }: { draft: PublishDraft; listing: MineListing | null }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const icon = usePublishedIcon(draft.listingId)
  const { manifest } = draft
  const refused = draft.error !== null
  const [first, ...others] = draft.problems
  const reason = first ? problemLine(first) : draft.error
  const agentId = manifest.agent ?? draft.agentId?.split('~')[0]
  const agent = harnessName(agentId)
  const shown = folderShown(hostId, draft.path)
  const review = () =>
    openPublishReview({ folder: draft.path, label: shown.path, draftId: draft.id })
  const tile = (
    <ItemTile
      subject={listingSubject(
        { ...manifest, id: draft.listingId, official: listing?.official },
        icon,
      )}
    />
  )
  return refused ? (
    <NeedsCard
      tile={tile}
      title={manifest.name}
      tone="bad"
      status={
        <>
          <Icon icon={Alert02Icon} size={14} />
          {t('publishFlow.listings.notApproved', { version: manifest.version })}
        </>
      }
      detail={
        others.length > 0
          ? t('publishPage.list.reasons', { reason, count: others.length })
          : reason && t('publishPage.list.reason', { reason })
      }
      action={
        <Button size="sm" variant="primary" onClick={review}>
          {t('publishPage.left.fix')}
        </Button>
      }
      onOpen={review}
    />
  ) : (
    <NeedsCard
      tile={tile}
      title={manifest.name}
      status={
        agent ? (
          <>
            {isHarness(agentId) && <AgentMark agent={agentId} size={14} dot={null} />}
            {t('publishFlow.listings.asked', { agent, version: manifest.version })}
          </>
        ) : (
          t('publishFlow.listings.ready', { version: manifest.version })
        )
      }
      detail={
        draft.sessionTitle
          ? t('publishFlow.listings.inSession', { session: draft.sessionTitle })
          : shown.path
      }
      action={
        <Button size="sm" variant="primary" onClick={review}>
          {t('publishFlow.listings.review')}
        </Button>
      }
      onOpen={review}
    />
  )
}

function Stat({
  label,
  children,
  end,
  below,
}: {
  label: string
  children: ReactNode
  end?: ReactNode
  below?: ReactNode
}) {
  return (
    <div className="pf-stat">
      <small>{label}</small>
      <div className="pf-stat__v">
        <b>{children}</b>
        {end}
      </div>
      {below}
    </div>
  )
}

/** A group of cards under a heading that counts them and says who sees them. */
function Group({
  title,
  total,
  caption,
  children,
}: {
  title: string
  total: number
  caption: string
  children: ReactNode
}) {
  return (
    <section className="pf-yl__sec">
      <div className="pf-h">
        <h2>
          {title} <span>{total}</span>
        </h2>
        <small>{caption}</small>
      </div>
      <div className="pf-lgrid">{children}</div>
    </section>
  )
}

export function YourListingsPage() {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const localAccountKey = useAccountStore((s) =>
    s.status?.state === 'signed-in'
      ? `${s.status.state}:${s.status.account.id}:${s.status.account.email}`
      : (s.status?.state ?? null),
  )
  const store = usePublishedStore()
  const account = store((s) => s.account)
  const published = store((s) => s.published)
  const error = store((s) => s.error)

  const reloadAccountKey = hostId === null ? localAccountKey : null
  useEffect(() => {
    void store.getState().loadAccount()
  }, [store, reloadAccountKey])
  useEffect(() => {
    if (account) void store.getState().load()
  }, [store, account])

  const readyPublished = isPublishedReadyForAccount(account, published) ? published : null

  return (
    <div className="ui-as-integrations k-mkt mx">
      <MarketAway>
        {account === null ? (
          <>
            <MarketPageHead
              title={t('publishPage.list.title')}
              subtitle={t('yourListings.signedOutSubtitle')}
            />
            <PublishedSignedOut />
          </>
        ) : !readyPublished ? (
          <>
            <MarketPageHead title={t('publishPage.list.title')} />
            {error ? <ReadFailed error={error} store={store} /> : <PublishedSkeleton />}
          </>
        ) : (
          <Listings published={readyPublished} error={error} />
        )}
      </MarketAway>
    </div>
  )
}

function parentFolderOf(filePath: string): string {
  const sep = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return sep > 0 ? filePath.slice(0, sep) : filePath
}

interface LocalPublishCandidate {
  key: string
  tile: ReactNode
  name: string
  subtitle: string
  onPublish: () => void
}

function useLocalPublishCandidates(): LocalPublishCandidate[] {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const keptSkills = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const skillUsage = scope.useMarketplaceStore((s) => s.skillUsage)
  const { entries: workflows } = useWorkflows()
  const installedPlugins = useInstalledPlugins()
  const themesState = useThemesStore((s) => s.state)
  const [now] = useState(() => Date.now())
  const locale = i18n.language

  return useMemo(() => {
    if (isWeb) return []
    const items: LocalPublishCandidate[] = []

    for (const skill of keptSkills) {
      if (isPluginItem(skill.id) || skill.source !== 'local' || !skill.origin) continue
      const lastUsedAt = skillUsage?.usage[skill.id]?.lastUsedAt ?? null
      const usedPart =
        lastUsedAt !== null
          ? t('yourListings.usedAt', {
              when: formatShortCalendarDate(
                lastUsedAt,
                now,
                locale,
                t('yourListings.todayLower'),
                t('yourListings.yesterdayLower'),
              ),
            })
          : null
      items.push({
        key: `skill:${skill.id}`,
        tile: <ItemTile subject={skillSubject(skill.name)} />,
        name: skillTitle(skill),
        subtitle: [t('yourListings.kindSkill'), t('yourListings.youMadeIt'), usedPart]
          .filter(Boolean)
          .join(' · '),
        onPublish: () => openPublishFolder({ path: skill.origin, draftId: null }),
      })
    }

    if (scope.hostId === null) {
      for (const theme of themesState.installed) {
        if (theme.plugin || theme.marketplace || theme.github) continue
        items.push({
          key: `theme:${theme.id}`,
          tile: <ThemeStackTile theme={theme.theme} />,
          name: theme.theme.name,
          subtitle: `${t('yourListings.kindTheme')} · ${t('yourListings.madeInThemeHome')}`,
          onPublish: () => {
            void scope
              .request('market.localThemes', undefined)
              .then(({ themes }) => {
                const found = themes.find((entry) => entry.id === theme.id)
                if (found?.path) {
                  openPublishFolder({ path: found.path, draftId: null })
                } else {
                  openMarketplace({
                    item: itemKey({ kind: 'theme', id: theme.id }),
                    tab: 'published',
                  })
                }
              })
              .catch(() => {
                openMarketplace({
                  item: itemKey({ kind: 'theme', id: theme.id }),
                  tab: 'published',
                })
              })
          },
        })
      }
    }

    for (const entry of workflows) {
      if (
        entry.source === LEGACY_OFFICIAL ||
        !entry.file ||
        entry.origin?.kind === 'community' ||
        entry.origin?.kind === 'plugin' ||
        entry.origin?.kind === 'github'
      ) {
        continue
      }
      const name = workflowName(entry, locale)
      const stepCount = entry.workflow?.steps.length ?? 0
      items.push({
        key: `workflow:${entry.id}`,
        tile: <ItemTile subject={workflowSubject(entry)} />,
        name,
        subtitle: [
          t('yourListings.kindWorkflow'),
          stepCount > 0 ? t('installedView.workflowSteps', { count: stepCount }) : null,
        ]
          .filter(Boolean)
          .join(' · '),
        onPublish: () => openPublishFolder({ path: parentFolderOf(entry.file!), draftId: null }),
      })
    }

    for (const plugin of installedPlugins ?? []) {
      if (!plugin.development || plugin.source.kind !== 'local') continue
      const name = pluginTitle(plugin.contents, locale)
      const localPath = plugin.source.path
      items.push({
        key: `plugin:${plugin.id}`,
        tile: <ItemTile subject={kettuPluginSubject({ name })} />,
        name,
        subtitle: `${t('yourListings.kindPlugin')} · ${t('yourListings.youMadeIt')}`,
        onPublish: () => openPublishFolder({ path: localPath, draftId: null }),
      })
    }

    return items
  }, [
    keptSkills,
    skillUsage,
    workflows,
    installedPlugins,
    themesState.installed,
    scope,
    now,
    locale,
    t,
  ])
}

function Listings({ published, error }: { published: ReadyMarketPublished; error: string | null }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const store = usePublishedStore()
  const [editing, setEditing] = useState<ListingDialog | null>(null)
  const identity = useIdentity(published.account)
  const signedInAt = useAccountStore((s) => s.signedInAt)
  const justSignedIn = hostId === null && signedInAt !== null
  const localCandidates = useLocalPublishCandidates()
  const mine = published.mine
  const listings = mine?.listings ?? []
  const drafts = published.drafts
  const publisher = mine?.publisher ?? null
  const storage = mine?.storage

  const refusedVersions = listings.flatMap((listing) =>
    reviewVersions(listing)
      .filter((version) => version.status === 'refused')
      .map((version) => ({ listing, version })),
  )
  const sourceDrafts = listings.flatMap((listing) =>
    (listing.drafts ?? []).map((draft) => ({ listing, draft })),
  )
  const needs = refusedVersions.length + sourceDrafts.length + drafts.length
  const inReview = listings.flatMap((listing) => {
    const held = reviewVersions(listing).find((version) => version.status === 'held')
    return held ? [{ listing, version: held }] : []
  })
  const reviewing = new Set(inReview.map(({ listing }) => listing.id))
  const everyone = listings.filter(
    (listing) => listing.visibility === 'public' && !reviewing.has(listing.id),
  )
  const withLink = listings.filter(
    (listing) => listing.visibility === 'link' && !reviewing.has(listing.id),
  )
  const onlyMe = listings.filter(
    (listing) => listing.visibility === 'private' && !reviewing.has(listing.id),
  )

  const scope = useHostScope()
  const withdraw = async (listing: MineListing, version: string) => {
    try {
      await scope.request('market.withdrawVersion', { id: listing.id, version })
      toast(t('publishPage.list.withdrawn', { name: listing.name, version }))
      void store.getState().load()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }
  const makePublic = async (listing: MineListing) => {
    try {
      await scope.request('market.updateListing', {
        id: listing.id,
        change: { visibility: 'public' },
      })
      toast(t('publishPage.list.madePublic', { name: listing.name }))
      void store.getState().load()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }
  // A new version opens the publish page of the folder it was last published from.
  const newVersion = (listing: MineListing) => {
    const origin = published.origins[listing.id]?.path
    if (origin && !isWeb) openPublishFolder({ path: origin, draftId: null })
    else openMarketplace({ item: publishedItem(listing.id), tab: 'published' })
  }
  const unlisted = listings.filter((listing) => listing.visibility === 'unlisted')

  const counted = listings.filter((listing) => listing.visibility !== 'private')
  const installs = counted.reduce((sum, listing) => sum + listing.installs.total, 0)
  const week = counted.reduce((sum, listing) => sum + listing.installs.week, 0)
  const weekBars = weekOf(counted)
  const empty = mine !== null && listings.length === 0 && needs === 0

  const ask = () => askAgent(t('published.askPrompt'), null)
  const card = (listing: MineListing, withBars: boolean) => (
    <ListingCard
      key={listing.id}
      listing={listing}
      icon={published.icons?.[listing.id] ?? null}
      line={<StatusLine listing={listing} drafts={drafts} />}
      withBars={withBars}
    />
  )

  return (
    <div className="pf-yl">
      {(published.error ?? error) && (
        <ReadFailed error={(published.error ?? error)!} store={store} quiet />
      )}

      {mine !== null && empty ? (
        <>
          <MarketPageHead
            title={t('publishPage.list.title')}
            end={
              <Button
                size="md"
                variant="primary"
                icon={<Icon icon={Upload01Icon} size={15} />}
                onClick={() => openPublishSheet()}
              >
                {t('publishPage.list.publishNew')}
              </Button>
            }
          />
          <div className="mk4-prof">
            <span className="mk4-prof__av" aria-hidden="true">
              {identity.avatar ? (
                <img src={identity.avatar} alt="" draggable={false} />
              ) : (
                identity.initial || publisher?.handle.charAt(0).toUpperCase() || '?'
              )}
            </span>
            <span>
              {[
                identity.name,
                publisher ? `@${publisher.handle}` : null,
                justSignedIn
                  ? t('yourListings.signedInJustNow')
                  : publisher?.since
                    ? t('published.me.since', { date: monthYear(publisher.since) })
                    : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
            {publisher && (
              <button
                type="button"
                className="mk4-prof__link"
                onClick={() => setEditing({ kind: 'profile', handle: publisher.handle })}
              >
                {t('published.me.editProfile')}
              </button>
            )}
          </div>

          {localCandidates.length > 0 ? (
            <section className="mk4-made-sec">
              <div className="mk4-gh">
                <h2>{t('yourListings.madeOnThisComputer')}</h2>
                <span className="mk4-gh__n">{localCandidates.length}</span>
                <span className="mk4-gh__end">{t('yourListings.notPublishedYet')}</span>
              </div>
              <div ref={glideRows} className="mk4-card">
                {localCandidates.map((item) => (
                  <div key={item.key} className="mk4-r">
                    {item.tile}
                    <div className="mk4-r__body">
                      <div className="mk4-r__n">{item.name}</div>
                      <div className="mk4-r__s">{item.subtitle}</div>
                    </div>
                    <div className="mk4-r__end">
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<Icon icon={Upload04Icon} size={14} />}
                        onClick={item.onPublish}
                      >
                        {t('published.publish')}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : (
            <section className="mk4-steps-sec">
              <div className="mk4-gh">
                <h2>{t('yourListings.howTitle')}</h2>
              </div>
              <div className="mk4-steps">
                {[
                  {
                    icon: Folder01Icon,
                    title: t('yourListings.step1Title'),
                    body: t('yourListings.step1Body'),
                  },
                  {
                    icon: CheckListIcon,
                    title: t('yourListings.step2Title'),
                    body: t('yourListings.step2Body'),
                  },
                  {
                    icon: Globe02Icon,
                    title: t('yourListings.step3Title'),
                    body: t('yourListings.step3Body'),
                  },
                ].map((step) => (
                  <div key={step.title} className="mk4-step">
                    <span className="mk4-step__ic" aria-hidden="true">
                      <Icon icon={step.icon} size={15} />
                    </span>
                    <b>{step.title}</b>
                    <p>{step.body}</p>
                  </div>
                ))}
              </div>
            </section>
          )}

          <p className="mk4-note">
            <Icon icon={InformationCircleIcon} size={13} />
            <span>{t('yourListings.anythingElseNote')}</span>
          </p>
        </>
      ) : (
        <>
          <header className="pf-yl__head">
            <div className="pf-yl__title">
              <div className="mk4-head__title-row">
                <MarketRailToggleButton />
                <h1 className="ui-as-page-title">{t('publishPage.list.title')}</h1>
              </div>
              <p className="pf-yl__sub">{t('publishPage.list.subtitle')}</p>
              <p className="pf-yl__by">
                {publisher ? (
                  <>
                    <span className="pf-yl__who">
                      <span className="mx-av" data-size="sm" aria-hidden="true">
                        {identity.avatar ? (
                          <img src={identity.avatar} alt="" draggable={false} />
                        ) : (
                          identity.initial || publisher.handle.charAt(0).toUpperCase()
                        )}
                      </span>
                      <b>@{publisher.handle}</b>
                    </span>
                    {publisher.since && (
                      <>
                        <span className="pf-yl__sep" aria-hidden="true">
                          ·
                        </span>
                        <span>{t('published.me.since', { date: monthYear(publisher.since) })}</span>
                      </>
                    )}
                    <span className="pf-yl__sep" aria-hidden="true">
                      ·
                    </span>
                    <button
                      type="button"
                      className="pf-link pf-link--under"
                      onClick={() => setEditing({ kind: 'profile', handle: publisher.handle })}
                    >
                      {t('published.me.editProfile')}
                    </button>
                  </>
                ) : (
                  <span>{t('publishFlow.listings.noHandle')}</span>
                )}
              </p>
            </div>
            {mine !== null && (
              <div className="pf-yl__act">
                <Button
                  size="md"
                  variant="secondary"
                  icon={<Icon icon={Message01Icon} size={15} />}
                  onClick={ask}
                >
                  {t('publishFlow.listings.ask')}
                </Button>
                <Button
                  size="md"
                  variant="primary"
                  icon={<Icon icon={Upload01Icon} size={15} />}
                  onClick={() => openPublishSheet()}
                >
                  {t('publishPage.list.publishNew')}
                </Button>
              </div>
            )}
          </header>

          {mine === null ? null : (
            <>
              <div className="pf-stats">
                <Stat label={t('redesign.you.listings')}>{count(listings.length)}</Stat>
                <Stat label={t('publishFlow.listings.installsTotal')}>{count(installs)}</Stat>
                <Stat
                  label={t('published.me.week')}
                  end={<Spark values={weekBars} label={t('publishFlow.listings.weekBars')} />}
                >
                  +{count(week)}
                </Stat>
                {storage && storage.limit > 0 && (
                  <Stat
                    label={t('publishFlow.listings.storage')}
                    below={
                      <Bar
                        className="pf-meter"
                        value={(storage.bytes / storage.limit) * 100}
                        least={2}
                      />
                    }
                  >
                    {bytes(storage.bytes)}{' '}
                    <span>
                      {t('publishFlow.listings.storageOf', { limit: bytes(storage.limit) })}
                    </span>
                  </Stat>
                )}
              </div>

              {needs > 0 && (
                <section className="pf-yl__sec">
                  <div className="pf-h" data-tone="attention">
                    <h2>
                      {t('publishPage.list.needs')} <span>{needs}</span>
                    </h2>
                  </div>
                  <div className="pf-lgrid">
                    {refusedVersions.map(({ listing, version }) => (
                      <RefusedVersionCard
                        key={`${listing.id}@${version.version}`}
                        listing={listing}
                        version={version}
                        originPath={published.origins[listing.id]?.path ?? null}
                      />
                    ))}
                    {sourceDrafts.map(({ listing, draft }) => (
                      <SourceDraftCard key={draft.id} listing={listing} draft={draft} />
                    ))}
                    {[...drafts]
                      .sort((a, b) => Number(b.error !== null) - Number(a.error !== null))
                      .map((draft) => (
                        <DraftCard
                          key={draft.id}
                          draft={draft}
                          listing={
                            listings.find((listing) => listing.id === draft.listingId) ?? null
                          }
                        />
                      ))}
                  </div>
                </section>
              )}

              {inReview.length > 0 && (
                <RowGroup title={t('publishPage.list.inReview')} total={inReview.length}>
                  {inReview.map(({ listing, version }) => (
                    <ListingRow
                      key={listing.id}
                      listing={listing}
                      icon={published.icons?.[listing.id] ?? null}
                      line={[
                        kindWord(listing.kind, t),
                        version.version,
                        listing.current
                          ? t('publishFlow.listings.listed', { version: listing.current })
                          : t('publishPage.panel.first'),
                        t('publishPage.list.reviewWait'),
                      ].join(' · ')}
                      end={
                        <>
                          <span className="pp-rowstate">
                            <Icon icon={Clock01Icon} size={13} />
                            {t('publishPage.state.held')}
                          </span>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void withdraw(listing, version.version)}
                          >
                            {t('publishPage.list.withdraw')}
                          </Button>
                        </>
                      }
                    />
                  ))}
                </RowGroup>
              )}

              {everyone.length > 0 && (
                <RowGroup title={t('publishPage.list.everyone')} total={everyone.length}>
                  {everyone.map((listing) => (
                    <ListingRow
                      key={listing.id}
                      listing={listing}
                      icon={published.icons?.[listing.id] ?? null}
                      line={[
                        kindWord(listing.kind, t),
                        listing.current ?? t('publishFlow.listings.noVersion'),
                        t('publishFlow.listings.installs', { count: listing.installs.total }),
                        listing.installs.week > 0
                          ? t('publishPage.list.week', { count: listing.installs.week })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                      end={
                        <Button size="sm" variant="ghost" onClick={() => newVersion(listing)}>
                          {t('publishPage.list.newVersion')}
                        </Button>
                      }
                    />
                  ))}
                </RowGroup>
              )}
              {withLink.length > 0 && (
                <RowGroup title={t('publishPage.list.withLink')} total={withLink.length}>
                  {withLink.map((listing) => (
                    <ListingRow
                      key={listing.id}
                      listing={listing}
                      icon={published.icons?.[listing.id] ?? null}
                      line={[
                        kindWord(listing.kind, t),
                        listing.current ?? t('publishFlow.listings.noVersion'),
                        t('publishFlow.listings.installs', { count: listing.installs.total }),
                      ].join(' · ')}
                      end={
                        <>
                          <span className="pp-rowstate">
                            <Icon icon={Link01Icon} size={13} />
                            {t('publishPage.panel.link')}
                          </span>
                          <Button size="sm" variant="ghost" onClick={() => newVersion(listing)}>
                            {t('publishPage.list.newVersion')}
                          </Button>
                        </>
                      }
                    />
                  ))}
                </RowGroup>
              )}
              {onlyMe.length > 0 && (
                <RowGroup title={t('publishPage.list.onlyYou')} total={onlyMe.length}>
                  {onlyMe.map((listing) => (
                    <ListingRow
                      key={listing.id}
                      listing={listing}
                      icon={published.icons?.[listing.id] ?? null}
                      line={[
                        kindWord(listing.kind, t),
                        listing.current ?? t('publishFlow.listings.noVersion'),
                        t('publishPage.list.onYourComputers'),
                      ].join(' · ')}
                      end={
                        <>
                          <span className="pp-rowstate">
                            <Icon icon={LockIcon} size={13} />
                            {t('publishPage.panel.private')}
                          </span>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void makePublic(listing)}
                          >
                            {t('publishPage.list.makePublic')}
                          </Button>
                        </>
                      }
                    />
                  ))}
                </RowGroup>
              )}
              {unlisted.length > 0 && (
                <Group
                  title={t('published.visibility.unlisted')}
                  total={unlisted.length}
                  caption={t('publishFlow.listings.unlistedCaption')}
                >
                  {unlisted.map((listing) => card(listing, true))}
                </Group>
              )}
            </>
          )}
        </>
      )}

      {!empty && (
        <footer className="pf-yl__foot">
          <span>
            <Icon icon={InformationCircleIcon} size={15} />
            {t('publishFlow.listings.foot')}
          </span>
          <button
            type="button"
            className="pf-link"
            onClick={() => openMarketplace({ tab: 'installed', subtab: 'builtin' })}
          >
            {t('published.seeTools')}
            <Icon icon={ArrowUpRight01Icon} size={13} />
          </button>
        </footer>
      )}

      <ListingDialogs dialog={editing} onClose={() => setEditing(null)} />
    </div>
  )
}
