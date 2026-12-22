// The versions of a listing that come from its GitHub repository: the ones waiting for its
// publisher, Update from GitHub for a listing that follows a branch, and what it follows.

import { useState } from 'react'
import { Alert02Icon, GithubIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MineListing } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { monthDay } from '@renderer/lib/format'
import { useHostScope } from '@renderer/stores/host-scope'
import { INSTALLATIONS_URL, openPage } from './github-need-model'
import { draftName, useSourceDrafts } from './use-source-drafts'

/** The waiting versions as rows above the listing's own. */
export function SourceDraftRows({ listing }: { listing: MineListing }) {
  const { t } = useTranslation('marketplace')
  const { busy, open, dismiss } = useSourceDrafts(listing)
  const locked = listing.source?.private || listing.source?.authorization === 'revoked'
  return (listing.drafts ?? []).map((draft) => {
    const at = Date.parse(draft.createdAt)
    return (
      <div key={draft.id} className="mx-row" data-plain="">
        <div className="mx-row__text">
          <b>
            <span className="mx-mono">{draftName(draft)}</span>
            <span className="mx-pill">
              <i aria-hidden />
              {t('githubSource.waiting')}
            </span>
          </b>
          <small data-selectable="">
            {[
              Number.isNaN(at) ? null : monthDay(at),
              draft.tag ? t('githubSource.fromRelease') : t('githubSource.fromBranch'),
              draft.commit?.slice(0, 7),
              listing.source?.private ? t('githubSource.privateDraft') : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </small>
        </div>
        <div className="mx-row__end">
          <Button
            size="sm"
            variant="ghost"
            loading={busy === `dismiss:${draft.id}`}
            onClick={() => dismiss(draft)}
          >
            {t('githubSource.dismiss')}
          </Button>
          {!locked && (
            <Button
              size="sm"
              variant="secondary"
              loading={busy === draft.id}
              onClick={() => open(draft)}
            >
              {t('publishFlow.listings.review')}
            </Button>
          )}
        </div>
      </div>
    )
  })
}

/** Kettu can no longer read the repository: what that means, and the way back. */
export function RevokedNote({ listing }: { listing: MineListing }) {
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
    <div className="mx-note" data-tone="warn" role="status">
      <Icon icon={Alert02Icon} size={15} />
      <span className="mx-note__text">
        <b>{t('githubSource.revokedTitle')}</b> {t('githubSource.revokedText')}
      </span>
      <Button size="sm" variant="secondary" loading={busy} onClick={() => void reauthorize()}>
        {t('githubSource.reauthorize')}
      </Button>
    </div>
  )
}

/** The repository a listing follows, and Update from GitHub when it follows a branch. */
export function SourceBox({ listing }: { listing: MineListing }) {
  const { t } = useTranslation('marketplace')
  const { busy, update } = useSourceDrafts(listing)
  const { source } = listing
  if (!source?.follow) return null
  const name = source.repository?.replace('https://github.com/', '')
  const canUpdate =
    source.follow === 'branch' && source.authorization !== 'revoked' && !listing.takenDown
  return (
    <div className="mx-box">
      <h3>{t('githubSource.title')}</h3>
      <div className="mx-pub">
        <span className="mx-icon-tile mx-icon-tile--sm" aria-hidden="true">
          <Icon icon={GithubIcon} size={15} />
        </span>
        <div>
          <b>
            {source.private
              ? t('githubSource.privateRepository')
              : [name, source.folder].filter(Boolean).join('/')}
          </b>
          <small>{t(`githubSource.follows.${source.follow}`)}</small>
        </div>
      </div>
      {canUpdate && !source.private && (
        <Button
          className="pf-source__act"
          size="sm"
          variant="secondary"
          loading={busy === 'update'}
          onClick={update}
        >
          {t('githubSource.update')}
        </Button>
      )}
    </div>
  )
}
