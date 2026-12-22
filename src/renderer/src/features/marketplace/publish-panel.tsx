// The centred panel Publish opens: who can see it, the publisher name on a first publish, and the
// checks that ran. A person clicks its button every time; nothing publishes without it.

import type { ReactNode } from 'react'
import { Cancel01Icon, InformationCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketProblem, PublishVisibility } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Dialog } from '@renderer/components/ui/dialog'
import { SettingsDialogContent } from '@renderer/features/settings/settings-dialog'
import { VisibilityCards, type VisibilityCard } from './publish-page'
import { CheckIcon, FlowError } from './publish-parts'
import type { CheckRow } from './publish-review-model'

/** What went wrong stands below the checks, out of sight in a short window. */
const reveal = (element: HTMLElement | null) => element?.scrollIntoView({ block: 'nearest' })

export function PublishPanel({
  tile,
  name,
  sub,
  visibility,
  cards,
  onVisibility,
  handle,
  onHandle,
  handleInvalid,
  checks,
  languages,
  busy,
  failure,
  submitLabel,
  onCancel,
  onSubmit,
}: {
  tile: ReactNode
  name: string
  sub: string
  visibility: PublishVisibility
  /** The visibilities to pick from; none on a new version, which keeps its listing's. */
  cards: VisibilityCard[]
  onVisibility: (value: PublishVisibility) => void
  /** The publisher name, asked only on the account's first publish. */
  handle: string | null
  onHandle: (value: string) => void
  handleInvalid: boolean
  checks: CheckRow[]
  /** The line on languages: which are the publisher's and which machine translations. */
  languages: { title: string; line: string } | null
  busy: boolean
  failure: { message: string; problems: MarketProblem[]; action?: ReactNode } | null
  submitLabel: string
  onCancel: () => void
  onSubmit: () => void
}) {
  const { t } = useTranslation(['marketplace', 'session', 'common'])
  return (
    <Dialog protected surface="publish" open onOpenChange={(open) => !open && !busy && onCancel()}>
      <SettingsDialogContent className="mx-sheet-dialog pp-panel">
        <header className="mx-sheet-head">
          <span className="pp-panel__tile">{tile}</span>
          <div className="mx-sheet-head__text">
            <h2 className="mx-sheet-head__title">
              {t('marketplace:publishPage.panel.title', { name })}
            </h2>
            <p className="mx-sheet-head__sub">{sub}</p>
          </div>
          <button
            type="button"
            className="mx-sheet-head__close"
            aria-label={t('common:actions.close')}
            disabled={busy}
            onClick={onCancel}
          >
            <Icon icon={Cancel01Icon} size={16} />
          </button>
        </header>

        <div className="mx-sheet-body pp-panel__body">
          {cards.length > 0 && (
            <section>
              <div className="pp-lbl">{t('marketplace:publishPage.panel.who')}</div>
              <VisibilityCards
                cards={cards}
                value={visibility}
                onChange={onVisibility}
                label={t('marketplace:publishPage.panel.who')}
              />
            </section>
          )}

          {handle !== null && (
            <section>
              <div className="pp-lbl">
                <label htmlFor="pp-handle">{t('session:marketPublish.publisherName')}</label>
                <small>{t('marketplace:publishPage.panel.handleOnce')}</small>
              </div>
              <span className="pf-input pf-input--handle" data-invalid={handleInvalid || undefined}>
                <span aria-hidden="true">@</span>
                <input
                  id="pp-handle"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={32}
                  value={handle}
                  aria-invalid={handleInvalid}
                  onChange={(event) => onHandle(event.target.value.toLowerCase())}
                />
              </span>
              <p className="pp-help" data-invalid={handleInvalid || undefined}>
                {handleInvalid
                  ? t('session:marketPublish.handleInvalid')
                  : t('marketplace:publishPage.panel.handleHint')}
              </p>
            </section>
          )}

          <section>
            <div className="pp-lbl">{t('marketplace:publishPage.panel.checks')}</div>
            <ul className="pp-checks">
              {checks
                .filter((row) => row.id !== 'scan')
                .map((row) => (
                  <li key={row.id} data-state={row.state}>
                    <CheckIcon state={row.state} />
                    <span>
                      <b>{row.title}</b>
                      {row.lines.slice(0, 3).map((line) => (
                        <small key={line} data-mono={row.mono || undefined} data-selectable="">
                          {line}
                        </small>
                      ))}
                    </span>
                  </li>
                ))}
              {languages && (
                <li data-state="ok">
                  <CheckIcon state="ok" />
                  <span>
                    <b>{languages.title}</b>
                    <small>{languages.line}</small>
                  </span>
                </li>
              )}
            </ul>
          </section>

          {failure && (
            <div ref={reveal}>
              <FlowError
                title={t('marketplace:publishFlow.review.publishFailed', { name })}
                message={failure.message}
                problems={failure.problems}
                action={failure.action}
              />
            </div>
          )}
        </div>

        <div className="mx-sheet-foot">
          <span className="mx-sheet-foot__note">
            <Icon icon={InformationCircleIcon} size={14} />
            {visibility === 'private'
              ? t('marketplace:publishPage.panel.notePrivate')
              : t('marketplace:publishPage.panel.note')}
          </span>
          <div className="mx-sheet-foot__acts">
            <Button size="md" variant="secondary" disabled={busy} onClick={onCancel}>
              {t('common:actions.cancel')}
            </Button>
            <Button
              size="md"
              variant="primary"
              loading={busy}
              disabled={handleInvalid}
              onClick={onSubmit}
            >
              {submitLabel}
            </Button>
          </div>
        </div>
      </SettingsDialogContent>
    </Dialog>
  )
}
