// The works of the account on Publish, grouped by what is to be done and who can see them, each with
// one thing to do and a menu of the rest.

import type { ReactNode } from 'react'
import { Delete02Icon, PencilEdit02Icon, Upload01Icon, ViewIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketIssueSummary } from '@shared/market-people'
import {
  reviewVersions,
  type MarketPublished,
  type MineListing,
  type MineVersion,
  type PublishDraft,
  type SourceDraft,
} from '@shared/market-publish'
import { toast } from '@renderer/components/ui/toast'
import { bytes, monthDay } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { isOpenIssue } from './feedback-words'
import { MoreMenu, type ItemAction } from './market-item'
import { MarketButton, MarketEmpty, Shelf } from './market-ui'
import { glideMarketRows, opens } from './market-rows'
import { homeShort } from './model'
import {
  openNewVersion,
  openPublishFolder,
  openPublishReview,
  openPublishSheet,
  previewFirst,
} from './publish-flow'
import { problemLine } from './publish-review-model'
import { useKindName, useLocalPublishables } from './publish-sources'
import { MineTile, NewTile } from './publish-tile'
import { openPublishOn } from './publish-view'
import {
  openMine,
  useConvertListing,
  usePublishedStore,
  useRelist,
  useUnlist,
} from './published-hooks'
import { publishItem } from './published-keys'
import { firstSentence } from './publish-words'
import { askAgent, folderShown, harnessName, isClosed, mineName } from './published-model'
import { draftName, useSourceDrafts } from './use-source-drafts'

const said = (value: number) => value.toLocaleString(currentLocale())

function Row({
  tile,
  name,
  line,
  warn = false,
  action,
  actions,
  onOpen,
}: {
  tile: ReactNode
  name: string
  line: ReactNode
  /** What went wrong, in red. */
  warn?: boolean
  action?: ReactNode
  actions: readonly (ItemAction | null | false)[]
  onOpen: () => void
}) {
  return (
    <div className="mkt-pubrow" {...opens(onOpen)}>
      {tile}
      <div>
        <b>{name}</b>
        <small
          data-warn={warn ? '' : undefined}
          title={typeof line === 'string' ? line : undefined}
        >
          {line}
        </small>
      </div>
      {action ?? <span />}
      <MoreMenu name={name} actions={actions} />
    </div>
  )
}

function Group({
  title,
  note,
  children,
}: {
  title: string
  note?: ReactNode
  children: readonly ReactNode[]
}) {
  if (children.length === 0) return null
  return (
    <Shelf title={title} note={note}>
      <div ref={glideMarketRows} className="mkt-pub">
        {children}
      </div>
    </Shelf>
  )
}

/** What can be done with a listing whatever it waits for. */
function useMineActions(listing: MineListing): ItemAction[] {
  const { t } = useTranslation('marketplace')
  const unlist = useUnlist()
  return [
    {
      label: t('market.publish.details'),
      icon: PencilEdit02Icon,
      onSelect: () => openMine(listing),
    },
    {
      label: t('market.publish.asOthers'),
      icon: ViewIcon,
      onSelect: () => openMine(listing, true),
    },
    ...(listing.visibility === 'public' && listing.current && !listing.takenDown
      ? [
          {
            label: t('market.publish.unlist'),
            icon: Delete02Icon,
            danger: true,
            divider: true,
            onSelect: () => unlist(listing),
          },
        ]
      : []),
  ]
}

/** A version the Marketplace refused, whose files are fixed where they came from. */
function RefusedRow({
  listing,
  version,
  folder,
}: {
  listing: MineListing
  version: MineVersion
  folder: string | null
}) {
  const { t } = useTranslation('marketplace')
  const actions = useMineActions(listing)
  const { refusal } = version
  const fix = () => {
    if (folder && !isWeb) openPublishFolder({ path: folder, draftId: null })
    else openMine(listing)
  }
  return (
    <Row
      tile={<MineTile listing={listing} />}
      name={mineName(listing)}
      warn
      line={
        refusal
          ? t('market.publish.refusedLine', {
              date: monthDay(Date.parse(refusal.at)),
              reason: firstSentence(refusal.reason),
            })
          : t('published.review.refusedBare', { version: version.version })
      }
      action={
        <MarketButton look="main" onClick={fix}>
          {t('market.publish.fix')}
        </MarketButton>
      }
      actions={actions}
      onOpen={fix}
    />
  )
}

/** A folder of this computer that was not published yet: refused, put off, or an agent's. */
function DraftRow({ draft, listing }: { draft: PublishDraft; listing: MineListing | null }) {
  const { t } = useTranslation('marketplace')
  const kindName = useKindName()
  const scope = useHostScope()
  const store = usePublishedStore()
  const { manifest, error } = draft
  const [first] = draft.problems
  const reason = first ? problemLine(first) : error
  const agent = harnessName(manifest.agent ?? draft.agentId?.split('~')[0])
  const shown = folderShown(scope.hostId, draft.path).path
  const open = (preview = false) => {
    const id = openPublishReview({ folder: draft.path, label: shown, draftId: draft.id })
    if (preview) previewFirst(publishItem(id))
  }
  const discard = () =>
    void scope.request('market.discardPublishDraft', { id: draft.id }).then(
      () => {
        toast(t('published.toast.discarded', { name: manifest.name }))
        return store.getState().load()
      },
      (failure: unknown) => toast(errorMessage(failure), undefined, { tone: 'warning' }),
    )
  return (
    <Row
      tile={
        listing ? (
          <MineTile listing={listing} />
        ) : (
          <NewTile kind={manifest.kind} slug={manifest.slug} />
        )
      }
      name={manifest.name}
      warn={error !== null}
      line={
        error !== null
          ? t('market.publish.refusedLine', {
              date: monthDay(draft.createdAt),
              reason: firstSentence(reason ?? ''),
            })
          : agent && draft.sessionId
            ? [
                t('publishFlow.listings.asked', { agent, version: manifest.version }),
                draft.sessionTitle ?? shown,
              ].join(' · ')
            : [kindName(manifest.kind), manifest.version, shown].join(' · ')
      }
      action={
        <MarketButton look="main" onClick={() => open()}>
          {t(error !== null ? 'market.publish.fix' : 'market.publish.openDraft')}
        </MarketButton>
      }
      actions={[
        { label: t('market.publish.details'), icon: PencilEdit02Icon, onSelect: () => open() },
        { label: t('market.publish.asOthers'), icon: ViewIcon, onSelect: () => open(true) },
        {
          label: t('published.needs.discard'),
          icon: Delete02Icon,
          danger: true,
          divider: true,
          onSelect: discard,
        },
      ]}
      onOpen={() => open()}
    />
  )
}

/** A version of the listing's repository that waits for its publisher. */
function SourceRow({ listing, draft }: { listing: MineListing; draft: SourceDraft }) {
  const { t } = useTranslation('marketplace')
  const { busy, open, dismiss } = useSourceDrafts(listing)
  // What this computer cannot read opens the listing, which says why.
  const locked = listing.source?.private || listing.source?.authorization === 'revoked'
  const review = () => (locked ? openMine(listing) : open(draft))
  return (
    <Row
      tile={<MineTile listing={listing} />}
      name={mineName(listing)}
      line={[
        t(draft.tag ? 'githubSource.fromRelease' : 'githubSource.fromBranch'),
        draftName(draft),
        t('githubSource.waiting'),
      ].join(' · ')}
      action={
        <MarketButton look="main" busy={busy === draft.id} onClick={review}>
          {t(locked ? 'market.do.view' : 'market.publish.openDraft')}
        </MarketButton>
      }
      actions={[
        {
          label: t('market.publish.details'),
          icon: PencilEdit02Icon,
          onSelect: () => openMine(listing),
        },
        {
          label: t('githubSource.dismiss'),
          icon: Delete02Icon,
          danger: true,
          divider: true,
          onSelect: () => dismiss(draft),
        },
      ]}
      onOpen={review}
    />
  )
}

function TakenDownRow({ listing }: { listing: MineListing }) {
  const { t } = useTranslation('marketplace')
  const actions = useMineActions(listing)
  return (
    <Row
      tile={<MineTile listing={listing} />}
      name={mineName(listing)}
      warn
      line={t('market.publish.takenDownLine', { reason: listing.takenDown?.reason ?? '' })}
      action={<MarketButton onClick={() => openMine(listing)}>{t('market.do.view')}</MarketButton>}
      actions={actions}
      onOpen={() => openMine(listing)}
    />
  )
}

/** A version that waits for review, which its publisher can take back. */
function HeldRow({
  listing,
  version,
  folder,
}: {
  listing: MineListing
  version: MineVersion
  folder: string | null
}) {
  const { t } = useTranslation('marketplace')
  const kindName = useKindName()
  const scope = useHostScope()
  const store = usePublishedStore()
  const actions = useMineActions(listing).filter((action) => !action.danger)
  const withdraw = async () => {
    try {
      await scope.request('market.withdrawVersion', { id: listing.id, version: version.version })
      toast(
        t('published.toast.withdrawn', { name: mineName(listing), version: version.version }),
        // Its files are still in the folder, so it can go out again.
        folder && !isWeb
          ? {
              label: t('market.publish.again'),
              onClick: () => openPublishFolder({ path: folder, draftId: null }),
            }
          : undefined,
      )
      void store.getState().load()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }
  return (
    <Row
      tile={<MineTile listing={listing} />}
      name={mineName(listing)}
      line={[
        kindName(listing.kind),
        version.version,
        listing.current
          ? t('market.publish.versionWait', { version: listing.current })
          : t('market.publish.firstWait'),
      ].join(' · ')}
      action={
        <MarketButton onClick={() => void withdraw()}>{t('market.publish.withdraw')}</MarketButton>
      }
      actions={actions}
      onOpen={() => openMine(listing)}
    />
  )
}

/** A work that is out for the people its publisher chose. */
function WorkRow({ listing, open }: { listing: MineListing; open: number }) {
  const { t } = useTranslation('marketplace')
  const kindName = useKindName()
  const scope = useHostScope()
  const store = usePublishedStore()
  const relist = useRelist()
  const actions = useMineActions(listing)
  const { convert, converting } = useConvertListing(openPublishFolder)
  const mine = listing.visibility === 'private'
  const makePublic = async () => {
    const show = (visibility: 'public' | 'private') =>
      scope
        .request('market.updateListing', { id: listing.id, change: { visibility } })
        .then((now) => {
          void store.getState().load()
          return now
        })
    try {
      const now = await show('public')
      const held = now.versions.some((version) => version.status === 'held')
      toast(
        t(held ? 'market.publish.sent' : 'published.toast.listed', { name: mineName(listing) }),
        {
          label: t('market.do.undo'),
          onClick: () =>
            void show('private').catch((error: unknown) =>
              toast(errorMessage(error), undefined, { tone: 'warning' }),
            ),
        },
        { tone: 'success' },
      )
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }
  const { total, week } = listing.installs
  const facts = [
    kindName(listing.kind),
    listing.current ?? t('publishFlow.listings.noVersion'),
    mine
      ? t('market.publish.onYours')
      : total === 0
        ? t('market.publish.noInstalls')
        : week > 0
          ? t('market.publish.installsWeek', { count: total, value: said(total), week: said(week) })
          : t('market.count.installs', { count: total, value: said(total) }),
  ].join(' · ')
  return (
    <Row
      tile={<MineTile listing={listing} />}
      name={mineName(listing)}
      line={
        open > 0 ? (
          <>
            <span>{facts}</span>
            {' · '}
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation()
                openPublishOn('talk', listing.id)
              }}
            >
              {t('market.feedback.nOpen', { count: open, value: said(open) })}
            </button>
          </>
        ) : (
          facts
        )
      }
      action={
        isClosed(listing) ? (
          <MarketButton busy={converting} onClick={() => convert(listing)}>
            {t('published.menu.convert')}
          </MarketButton>
        ) : mine ? (
          <MarketButton onClick={() => void makePublic()}>
            {t('market.publish.makePublic')}
          </MarketButton>
        ) : listing.visibility === 'unlisted' ? (
          <MarketButton onClick={() => relist(listing)}>
            {t('published.menu.listAgain')}
          </MarketButton>
        ) : (
          <MarketButton onClick={() => openNewVersion(listing.id)}>
            {t('market.publish.newVersion')}
          </MarketButton>
        )
      }
      actions={
        mine || listing.visibility === 'unlisted'
          ? [
              ...actions,
              !isClosed(listing) && {
                label: t('market.publish.newVersion'),
                icon: Upload01Icon,
                onSelect: () => openNewVersion(listing.id),
              },
            ]
          : actions
      }
      onOpen={() => openMine(listing)}
    />
  )
}

export function Works({
  published,
  feedback,
}: {
  published: MarketPublished
  feedback: readonly MarketIssueSummary[]
}) {
  const { t } = useTranslation('marketplace')
  const { drafts, origins, mine } = published
  const listings = mine?.listings ?? []
  const folderOf = (listing: MineListing) => origins[listing.id]?.path ?? null
  const openOn = (listing: MineListing) =>
    feedback.filter((issue) => issue.listing.id === listing.id && isOpenIssue(issue)).length

  const needs: ReactNode[] = []
  const review: ReactNode[] = []
  for (const listing of listings) {
    if (listing.takenDown) {
      needs.push(<TakenDownRow key={listing.id} listing={listing} />)
      continue
    }
    // The folder's own draft says the same with what the check found, and goes on from there.
    const drafted = drafts.some((draft) => draft.listingId === listing.id && draft.error !== null)
    for (const version of reviewVersions(listing)) {
      const key = `${listing.id}@${version.version}`
      if (version.status === 'held') {
        review.push(
          <HeldRow key={key} listing={listing} version={version} folder={folderOf(listing)} />,
        )
      } else if (!drafted) {
        needs.push(
          <RefusedRow key={key} listing={listing} version={version} folder={folderOf(listing)} />,
        )
      }
    }
    for (const draft of listing.drafts ?? []) {
      needs.push(<SourceRow key={draft.id} listing={listing} draft={draft} />)
    }
  }
  for (const draft of [...drafts].sort(
    (a, b) => Number(b.error !== null) - Number(a.error !== null),
  )) {
    const listing = listings.find((each) => each.id === draft.listingId) ?? null
    needs.push(<DraftRow key={draft.id} draft={draft} listing={listing} />)
  }
  // What never came out is only among those that wait.
  const out = listings.filter(
    (listing) => !listing.takenDown && (listing.current || reviewVersions(listing).length === 0),
  )
  const seenBy = (visibility: MineListing['visibility']) =>
    out
      .filter((listing) => listing.visibility === visibility)
      .map((listing) => <WorkRow key={listing.id} listing={listing} open={openOn(listing)} />)

  const storage = mine?.storage
  const full = storage && storage.limit > 0 && storage.bytes / storage.limit > 0.8
  if (listings.length === 0 && needs.length === 0) return <NothingYet />
  return (
    <>
      <Group title={t('market.publish.needsYou')}>{needs}</Group>
      <Group title={t('market.publish.inReview')}>{review}</Group>
      <Group title={t('market.publish.public')}>{seenBy('public')}</Group>
      <Group title={t('market.publish.link')}>{seenBy('link')}</Group>
      <Group
        title={t('market.publish.onlyYou')}
        note={
          full
            ? t('published.me.storage', {
                used: bytes(storage.bytes),
                limit: bytes(storage.limit),
              })
            : null
        }
      >
        {seenBy('private')}
      </Group>
      <Group title={t('published.visibility.unlisted')} note={t('market.publish.unlistedNote')}>
        {seenBy('unlisted')}
      </Group>
    </>
  )
}

/** Before the first publish: what this computer has that could be, or what publishing takes. */
function NothingYet() {
  const { t } = useTranslation('marketplace')
  const kindName = useKindName()
  const local = useLocalPublishables()
  if (local.length === 0 || isWeb) {
    return (
      <MarketEmpty
        icon={Upload01Icon}
        title={t('published.empty.title')}
        line={t('market.publish.emptyLine')}
      >
        <MarketButton onClick={() => askAgent(t('published.askPrompt'), null)}>
          {t('published.ask')}
        </MarketButton>
        <MarketButton look="main" onClick={() => openPublishSheet()}>
          {t('market.publish.new')}
        </MarketButton>
      </MarketEmpty>
    )
  }
  return (
    <Group title={t('yourListings.madeOnThisComputer')} note={t('market.publish.notYet')}>
      {local.map((item) => {
        const open = () => openPublishFolder({ path: item.path, draftId: null })
        return (
          <Row
            key={item.key}
            tile={<NewTile kind={item.kind} slug={item.name} />}
            name={item.name}
            line={`${kindName(item.kind)} · ${homeShort(item.path)}`}
            action={<MarketButton onClick={open}>{t('market.publish.openDraft')}</MarketButton>}
            actions={[]}
            onOpen={open}
          />
        )
      })}
    </Group>
  )
}

/** The works while they are read. */
export function WorksBones() {
  return (
    <section className="mkt-shelf mkt-works-bones" aria-hidden>
      <div className="mkt-pub">
        {[52, 38, 46].map((width) => (
          <div key={width} className="mkt-pubrow mkt-bones">
            <i className="mkt-bones__tile" />
            <div>
              <i style={{ width: `${width / 2}%` }} />
              <i style={{ width: `${width}%`, marginTop: 9 }} />
            </div>
            <span />
            <span />
          </div>
        ))}
      </div>
    </section>
  )
}
