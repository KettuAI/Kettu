// The dialog of a listing's new version: its number, what changed, and the feedback it settles,
// whose reporters hear about it. The files come from where the last version did.

import { useEffect, useRef, useState } from 'react'
import { Folder01Icon, GithubIcon, Message01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { LISTING_NOTES_CHARS, type MineListing } from '@shared/market-publish'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { useHitsWord } from './feedback-words'
import { ItemAlert } from './item-frame'
import {
  DialogPart,
  MarketDialog,
  MarketDialogBody,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, Tray, TrayChoice, TrayLine } from './market-ui'
import { homeShort } from './model'
import {
  startPublishReview,
  updatePublishFlowEdits,
  usePublishFlow,
  useVersionRequest,
  type PublishFlow,
} from './publish-flow'
import { PublishFailure } from './publish-panel'
import { ProblemList } from './publish-parts'
import { usePublishReview, type PublishReview } from './publish-review-state'
import { MineTile } from './publish-tile'
import { usePickFolder, usePublishedStore } from './published-hooks'
import { publishItem } from './published-keys'
import { askAgent, folderShown, listingName, mineName } from './published-model'
import { useSourceDrafts } from './use-source-drafts'

export function VersionDialog({
  review,
  listing,
  folder,
  onClose,
  onPage,
}: {
  review: PublishReview
  listing: MineListing
  /** Where its files are, as people know it; null for a copy made only to publish. */
  folder: string | null
  onClose: () => void
  /** Opens the whole draft; left out where the dialog is already over it. */
  onPage?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const hits = useHitsWord()
  const { ask, versions, version, open, settles, busy, checking } = review
  const told = open
    .filter((issue) => settles.includes(issue.id))
    .reduce((total, issue) => total + issue.hits, 0)
  const files = !ask
    ? checking
      ? t('publishFlow.review.checking')
      : null
    : ask.changes === null
      ? t('publishPage.version.filesUnknown', { count: ask.files.length })
      : ask.changes.length === 0
        ? t('market.version.noChanges')
        : t('market.version.changes', { count: ask.changes.length, value: ask.changes.length })
  const { blocking } = review.left
  const missing = !checking && review.checkError === null && ask === null
  return (
    <MarketDialog
      open
      onOpenChange={(next) => !next && !busy && onClose()}
      width="version"
      surface="publish"
    >
      <MarketDialogHead
        tile={<MineTile listing={listing} />}
        title={t('market.version.title', { name: mineName(listing) })}
        line={
          <>
            {listing.current && t('market.version.now', { version: listing.current })}
            {files && (
              <>
                {listing.current && ' · '}
                {onPage && ask ? (
                  <button
                    type="button"
                    className="mkt-link"
                    title={folder ?? undefined}
                    onClick={onPage}
                  >
                    {files}
                  </button>
                ) : (
                  <span title={folder ?? undefined}>{files}</span>
                )}
              </>
            )}
          </>
        }
      />
      <MarketDialogBody>
        {review.checkError && (
          <ItemAlert
            tone="red"
            title={t('publishFlow.review.checkFailed', { source: folder ?? mineName(listing) })}
            line={review.checkError}
          >
            <MarketButton onClick={review.checkAgain}>
              {t('publishFlow.review.checkAgain')}
            </MarketButton>
          </ItemAlert>
        )}
        {missing && (
          <ItemAlert
            tone="red"
            title={t('published.dialogs.folder.nothing')}
            line={t('published.dialogs.folder.nothingText')}
          >
            {onPage ? (
              // Its page has the way on, such as one of several things to pick.
              <MarketButton onClick={onPage}>{t('market.do.view')}</MarketButton>
            ) : (
              <MarketButton onClick={review.checkAgain}>
                {t('publishFlow.review.checkAgain')}
              </MarketButton>
            )}
          </ItemAlert>
        )}
        {review.problems.length > 0 && (
          <div>
            <ItemAlert
              tone="red"
              title={t('publishFlow.review.problemsTitle', { count: review.problems.length })}
              line={t('market.draft.nothingSent')}
            >
              <MarketButton busy={checking} onClick={review.checkAgain}>
                {t('publishFlow.review.checkAgain')}
              </MarketButton>
              <MarketButton onClick={review.fixWithAgent}>
                {t('market.publish.agentFix')}
              </MarketButton>
            </ItemAlert>
            <ProblemList problems={review.problems} />
          </div>
        )}
        {onPage && ask && review.problems.length === 0 && blocking.length > 0 && (
          <ItemAlert
            title={t('market.publish.left', { count: blocking.length, value: blocking.length })}
            line={t('market.draft.finishFirst')}
          >
            <MarketButton onClick={onPage}>{t('market.publish.openDraft')}</MarketButton>
          </ItemAlert>
        )}
        <DialogPart label={t('market.facts.version')}>
          {versions.length > 1 && version ? (
            <SegmentedControl
              aria-label={t('market.facts.version')}
              variant="tray"
              value={version}
              onChange={review.pickVersion}
              options={versions.map((each) => ({ value: each, label: each }))}
            />
          ) : (
            <p>
              {ask?.manifest
                ? t('market.version.fromFile', { version, file: ask.manifest })
                : version}
            </p>
          )}
        </DialogPart>
        <DialogPart label={t('market.update.changes')}>
          <label className="mkt-in mkt-in--area">
            <textarea
              rows={3}
              maxLength={LISTING_NOTES_CHARS}
              value={review.notes}
              placeholder={t('market.version.placeholder')}
              aria-label={t('market.update.changes')}
              onChange={(event) => review.writeNotes(event.target.value)}
            />
          </label>
        </DialogPart>
        {open.length > 0 && (
          <DialogPart label={t('market.version.fixes')}>
            <Tray>
              {open.map((issue) => {
                const on = settles.includes(issue.id)
                return (
                  <TrayChoice
                    key={issue.id}
                    many
                    on={on}
                    title={issue.title}
                    line={hits(issue)}
                    onSelect={() =>
                      review.pickFixes(
                        on ? settles.filter((id) => id !== issue.id) : [...settles, issue.id],
                      )
                    }
                  />
                )
              })}
            </Tray>
          </DialogPart>
        )}
        <PublishFailure review={review} name={mineName(listing)} onLeave={onClose} />
      </MarketDialogBody>
      <MarketDialogFoot
        start={told > 0 && <em>{t('market.version.tells', { count: told, value: told })}</em>}
      >
        <MarketButton disabled={busy} onClick={onClose}>
          {t('market.do.cancel')}
        </MarketButton>
        <MarketButton
          look="main"
          busy={busy}
          disabled={!review.ready}
          onClick={() => void review.publish()}
        >
          {t('market.version.go', { version: version ?? '' })}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}

/** The dialog over whatever page asked for it, on a folder this computer has. */
function VersionOfFolder({
  flow,
  listing,
  onClose,
}: {
  flow: PublishFlow
  listing: MineListing
  onClose: () => void
}) {
  const review = usePublishReview(flow, { leave: onClose, published: onClose, known: listing })
  return (
    <VersionDialog
      review={review}
      listing={listing}
      folder={flow.label}
      onClose={review.leave}
      onPage={() => {
        onClose()
        openMarketplace({ item: publishItem(flow.id), tab: 'published' })
      }}
    />
  )
}

/** Where a new version's files come from, for a listing this computer never published. */
function VersionSource({
  listing,
  fixes,
  onFolder,
  onClose,
}: {
  listing: MineListing
  fixes: string[] | null
  onFolder: (path: string) => void
  onClose: () => void
}) {
  const { t } = useTranslation('marketplace')
  const pick = usePickFolder()
  const { source } = listing
  const { busy, open, update } = useSourceDrafts(listing, (flow) => {
    if (fixes) updatePublishFlowEdits(flow, { fixes })
    onClose()
  })
  const [waiting] = listing.drafts ?? []
  const revoked = source?.authorization === 'revoked' || source?.private === true
  return (
    <MarketDialog open onOpenChange={(next) => !next && onClose()} surface="publish">
      <MarketDialogHead
        tile={<MineTile listing={listing} />}
        title={t('market.version.title', { name: mineName(listing) })}
        line={listing.current && t('market.version.now', { version: listing.current })}
      />
      <MarketDialogBody>
        <DialogPart label={t('market.version.where')}>
          <Tray>
            {source?.follow && (
              <TrayLine
                icon={GithubIcon}
                title={source.repository?.replace('https://github.com/', '') ?? 'GitHub'}
                line={t(`githubSource.follows.${source.follow}`)}
              >
                {!revoked && (waiting || source.follow === 'branch') && (
                  <MarketButton
                    busy={busy !== null}
                    onClick={() => (waiting ? open(waiting) : update())}
                  >
                    {waiting ? t('market.publish.openDraft') : t('githubSource.update')}
                  </MarketButton>
                )}
              </TrayLine>
            )}
            {!isWeb && (
              <TrayLine
                icon={Folder01Icon}
                title={t('market.version.folder')}
                line={t('published.folderLine')}
              >
                <MarketButton onClick={() => void pick().then((path) => path && onFolder(path))}>
                  {t('publishFlow.sheet.menu.folder')}
                </MarketButton>
              </TrayLine>
            )}
            <TrayLine icon={Message01Icon} title={t('published.ask')} line={t('published.askLine')}>
              <MarketButton
                onClick={() => {
                  onClose()
                  askAgent(
                    t('published.askVersionPromptAnywhere', { name: listingName(listing) }),
                    null,
                  )
                }}
              >
                {t('published.empty.start')}
              </MarketButton>
            </TrayLine>
          </Tray>
        </DialogPart>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={onClose}>{t('market.do.cancel')}</MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}

/** The new version asked for: on the folder the last one came from, or first asking where it is. */
export function NewVersion({
  listing,
  fixes,
  onClose,
}: {
  listing: MineListing
  fixes: string[] | null
  onClose: () => void
}) {
  const { hostId } = useHostScope()
  const store = usePublishedStore()
  const published = store((s) => s.published)
  const [id, setId] = useState<string | null>(null)
  const flow = usePublishFlow(id ?? '')
  const start = (path: string, draftId: string | null = null) => {
    const next = startPublishReview({
      folder: path,
      label: folderShown(hostId, path).path || homeShort(path),
      draftId,
    })
    if (fixes) updatePublishFlowEdits(next, { fixes })
    setId(next)
  }
  // What an agent prepared or was put off goes on; else the folder of the last version.
  const draft = published?.drafts.find((each) => each.listingId === listing.id)
  const folder = listing.source?.follow
    ? null
    : (draft?.path ?? published?.origins[listing.id]?.path ?? null)
  const started = useRef(false)
  useEffect(() => {
    if (started.current || folder === null || isWeb) return
    started.current = true
    start(folder, draft?.id ?? null)
    // Only what was known when it was asked for starts it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folder])
  if (flow) return <VersionOfFolder key={flow.id} flow={flow} listing={listing} onClose={onClose} />
  if (id !== null || (folder !== null && !isWeb)) return null
  return (
    <VersionSource
      listing={listing}
      fixes={fixes}
      onFolder={(path) => start(path)}
      onClose={onClose}
    />
  )
}

/** Shows the dialog of the version that was asked for, over any page of the Marketplace. */
export function NewVersionHost() {
  const { listing: id, fixes, asked } = useVersionRequest()
  const store = usePublishedStore()
  const published = store((s) => s.published)
  const known = published !== null
  useEffect(() => {
    if (id !== null && !known) void store.getState().load()
  }, [id, known, store])
  const listing = id ? published?.mine?.listings.find((each) => each.id === id) : undefined
  if (!listing) return null
  return (
    <NewVersion
      key={asked}
      listing={listing}
      fixes={fixes}
      onClose={() => useVersionRequest.setState({ listing: null, fixes: null })}
    />
  )
}
