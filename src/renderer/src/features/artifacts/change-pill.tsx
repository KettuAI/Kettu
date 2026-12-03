import { ArrowLeft01Icon, ArrowRight01Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { changeCount, changesLabel } from './change-words'
import type { ChangeWalk } from './use-change-walk'
import { useShell } from './viewer-shell-context'

/**
 * The pill at the top of the content that says what changed, for every kind alike: "4 frames
 * changed in v19", or "9 frames changed since v17" when versions came since the user last saw it,
 * "5 changed" where it is narrow; a workbook counts its cells and names its sheets and versions
 * after them. Its arrows walk the changes. A change newer versions followed
 * says so under it, with a way to see the version it made.
 */
export function ChangePill({
  walk,
  label,
  onStep,
  onSeeThen,
}: {
  walk: ChangeWalk
  /** Said in place of what changed, such as which version a document shows its changes from. */
  label?: string
  onStep: (direction: 1 | -1) => void
  /** Shows the version the change made, as it was before the later ones; null while it shows. */
  onSeeThen: ((version: number) => void) | null
}) {
  const { t } = useTranslation('artifacts')
  const { tier } = useShell()
  const { range, changes, places, at } = walk
  const changed = changesLabel(changes)
  const cells = !label && changes.kind === 'ranges' ? changeCount(changes).count : null
  const sheets =
    changes.kind === 'ranges' ? [...new Set(changes.ranges.map((r) => r.sheet))].join(', ') : ''
  const versions = range.since
    ? t('sheet.sinceVersion', { version: range.from })
    : t('sheet.fromTo', { from: range.from, to: range.to })
  const text =
    label ??
    (cells !== null
      ? tier === 'narrow'
        ? t('sheet.cellsShort', { count: cells })
        : changed
      : tier === 'narrow'
        ? t('sheet.changedShort', { count: changeCount(changes).count })
        : range.since
          ? t('sheet.changedSince', { changes: changed, version: range.from })
          : t('sheet.changedIn', { changes: changed, version: range.to }))
  const sub =
    cells === null ? null : tier === 'narrow' || !sheets ? versions : `${sheets} · ${versions}`
  return (
    <div
      role="status"
      aria-label={
        range.since
          ? t('sheet.changedSince', { changes: changed, version: range.from })
          : t('sheet.changedIn', { changes: changed, version: range.to })
      }
      data-later={range.later !== null || undefined}
      className="avs-pill__in aps-pill"
    >
      <div className="aps-pill__row">
        <span className="avs-pill__dot aps-pill__dot" aria-hidden />
        <span className="avs-pill__text">
          <b>{text}</b>
          {sub && <span className="aps-pill__sub">{sub}</span>}
        </span>
        {walk.steps && (
          <>
            <span aria-hidden className="avs-dock__rule" />
            <button
              type="button"
              aria-label={t('sheet.previousChange')}
              title={t('sheet.previousChange')}
              onClick={() => onStep(-1)}
              className="avs-dock__btn"
            >
              <Icon icon={ArrowLeft01Icon} size={14} />
            </button>
            <span className="aps-pill__count">
              {t('sheet.changeAt', { number: at + 1, count: places.length })}
            </span>
            <button
              type="button"
              aria-label={t('sheet.nextChange')}
              title={t('sheet.nextChange')}
              onClick={() => onStep(1)}
              className="avs-dock__btn"
            >
              <Icon icon={ArrowRight01Icon} size={14} />
            </button>
          </>
        )}
        <button
          type="button"
          aria-label={t('viewer.dismiss')}
          title={t('viewer.dismiss')}
          onClick={walk.dismiss}
          className="avs-dock__btn"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </div>
      {range.later !== null && (
        <p className="aps-pill__later">
          {t('sheet.changedAgain', { version: range.later })}
          {onSeeThen && (
            <>
              {' · '}
              <button type="button" onClick={() => onSeeThen(range.to)} className="aps-pill__then">
                {t('sheet.seeThen', { version: range.to })}
              </button>
            </>
          )}
        </p>
      )}
    </div>
  )
}
