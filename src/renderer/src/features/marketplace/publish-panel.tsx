// The last look before a first version goes out: who can see it, the publisher name an account
// takes with its first publish, and the checks that ran. Nothing is sent before its button.

import type { ReactNode } from 'react'
import { GlobeIcon, Link01Icon, LockIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { languageState, sameCode } from '@shared/market-listing-text'
import type { PublishVisibility } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { GithubNeedAction } from './github-need'
import { ItemAlert } from './item-frame'
import {
  DialogPart,
  MarketDialog,
  MarketDialogBody,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, Tray, TrayLine } from './market-ui'
import { listed, spaced } from './publish-words'
import { languageName } from './publish-language'
import { CheckMark, ProblemList } from './publish-parts'
import type { CheckRow } from './publish-review-model'
import type { PublishReview } from './publish-review-state'

/** What went wrong stands below the checks, out of sight in a short window. */
const reveal = (element: HTMLElement | null) => element?.scrollIntoView({ block: 'nearest' })

/** Three cards for who can see a listing. */
export function VisibilityPick({
  value,
  link = true,
  onPick,
}: {
  value: PublishVisibility
  /** Whether the service keeps a listing only its link opens. */
  link?: boolean
  onPick: (next: PublishVisibility) => void
}) {
  const { t } = useTranslation('marketplace')
  const cards = [
    {
      value: 'public',
      icon: GlobeIcon,
      title: t('market.publish.everyone'),
      line: t('market.publish.everyoneLine'),
      more: t('publishPage.panel.publicLine'),
    },
    {
      value: 'link',
      icon: Link01Icon,
      title: t('market.publish.link'),
      line: t('market.publish.linkLine'),
      more: t('publishPage.panel.linkLine'),
    },
    {
      value: 'private',
      icon: LockIcon,
      title: t('market.publish.mine'),
      line: t('market.publish.mineLine'),
      more: t('publishPage.panel.privateLine'),
    },
  ] as const
  const shown = cards.filter((card) => link || card.value !== 'link')
  return (
    <div
      className={shown.length === 3 ? 'mkt-3' : 'mkt-2'}
      role="group"
      aria-label={t('market.publish.who')}
    >
      {shown.map((card) => (
        <button
          key={card.value}
          type="button"
          className="mkt-opt"
          aria-pressed={value === card.value}
          title={card.more}
          onClick={() => onPick(card.value)}
        >
          <Icon icon={card.icon} size={16} />
          <b>{card.title}</b>
          <small>{card.line}</small>
        </button>
      ))}
    </div>
  )
}

/** Why it was not published, with the way on where there is one. */
export function PublishFailure({
  review,
  name,
  onLeave,
}: {
  review: PublishReview
  name: string
  onLeave: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { failure } = review
  if (!failure) return null
  return (
    <div ref={reveal} className="mkt-failure">
      <ItemAlert
        tone="red"
        title={t('publishFlow.review.publishFailed', { name })}
        line={failure.message}
      >
        {failure.need && (
          <GithubNeedAction
            need={failure.need}
            onLeave={onLeave}
            {...(review.fresh
              ? {
                  onOnlyYou: () => {
                    review.pickVisibility('private')
                    review.setFailure(null)
                  },
                }
              : {})}
          />
        )}
      </ItemAlert>
      <ProblemList problems={failure.problems} />
    </div>
  )
}

interface CheckLine {
  key: string
  state: CheckRow['state']
  title: string
  lines?: readonly string[]
  mono?: boolean
}

/** The checks worth a word: what passed in short, and what an install runs or needs in full. */
function useCheckLines(review: PublishReview): CheckLine[] {
  const { t } = useTranslation('marketplace')
  const { rows, ask, text, languages } = review
  const own = text
    ? languages
        .filter((code) => ['original', 'confirmed'].includes(languageState(text, code)))
        // English is the one every listing needs, so it is named first.
        .sort((a, b) => Number(sameCode(b, 'en')) - Number(sameCode(a, 'en')))
        .map(languageName)
    : []
  return [
    ...rows.flatMap((row): CheckLine[] => {
      if (row.id === 'scan') return []
      if (row.state !== 'ok') {
        return [
          { key: row.id, state: row.state, title: row.title, lines: row.lines, mono: row.mono },
        ]
      }
      if (row.id === 'manifest' && ask?.manifest) {
        return [
          {
            key: row.id,
            state: row.state,
            title: t('market.publish.checkFile', { file: ask.manifest }),
          },
        ]
      }
      return row.id === 'secrets'
        ? [{ key: row.id, state: row.state, title: t('market.publish.checkKeys') }]
        : []
    }),
    ...(own.length > 0
      ? [
          {
            key: 'languages',
            state: 'ok' as const,
            title:
              own.length === 1
                ? t('market.publish.checkLanguage', { language: own[0] })
                : spaced(t('market.publish.checkLanguages', { list: listed(own) })),
          },
        ]
      : []),
  ]
}

export function SubmitDialog({
  review,
  tile,
  kindLabel,
}: {
  review: PublishReview
  tile: ReactNode
  kindLabel: string
}) {
  const { t } = useTranslation(['marketplace', 'session'])
  const checks = useCheckLines(review)
  const { ask, text, visibility, busy } = review
  if (!ask || !text) return null
  const name = text.texts[text.original]?.name ?? ask.item.name
  const close = () => review.setPanel(false)
  return (
    <MarketDialog
      open
      onOpenChange={(open) => !open && !busy && close()}
      width="wide"
      surface="publish"
    >
      <MarketDialogHead
        tile={tile}
        title={t('marketplace:publishPage.panel.title', { name })}
        line={[kindLabel, ask.version, t('marketplace:market.publish.first')]
          .filter(Boolean)
          .join(' · ')}
      />
      <MarketDialogBody>
        {/* A listing that exists keeps who may see it, which its own page changes. */}
        {!review.newVersion && (
          <DialogPart label={t('marketplace:market.publish.who')}>
            <VisibilityPick
              value={visibility}
              link={review.textApi || visibility === 'link'}
              onPick={review.pickVisibility}
            />
          </DialogPart>
        )}
        {ask.publisher && (
          <DialogPart label={t('session:marketPublish.publisherName')}>
            <label className="mkt-in" data-invalid={review.handleIssue || undefined}>
              <span aria-hidden>@</span>
              <input
                type="text"
                autoComplete="off"
                spellCheck={false}
                maxLength={32}
                value={review.handle}
                aria-label={t('session:marketPublish.publisherName')}
                aria-invalid={review.handleIssue || undefined}
                onChange={(event) => review.writeHandle(event.target.value.toLowerCase())}
              />
            </label>
            <p className="mkt-help" data-invalid={review.handleIssue || undefined}>
              {review.handleIssue
                ? t('session:marketPublish.handleInvalid')
                : t('marketplace:publishPage.panel.handleHint')}
            </p>
          </DialogPart>
        )}
        <DialogPart label={t('marketplace:market.publish.checks')}>
          <Tray>
            {checks.map((check) => (
              <TrayLine
                key={check.key}
                icon={<CheckMark state={check.state} />}
                title={check.title}
                line={
                  check.lines &&
                  check.lines.length > 0 &&
                  check.lines.slice(0, 3).map((line) => (
                    <span key={line} className="block" data-selectable="">
                      {check.mono ? <code>{line}</code> : line}
                    </span>
                  ))
                }
              />
            ))}
          </Tray>
        </DialogPart>
        <PublishFailure review={review} name={name} onLeave={close} />
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton disabled={busy} onClick={close}>
          {t('marketplace:market.do.cancel')}
        </MarketButton>
        <MarketButton
          look="main"
          busy={busy}
          disabled={review.handleIssue || !review.ready}
          onClick={() => void review.publish()}
        >
          {t(
            visibility === 'private'
              ? 'marketplace:market.publish.title'
              : 'marketplace:market.publish.submit',
          )}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}
