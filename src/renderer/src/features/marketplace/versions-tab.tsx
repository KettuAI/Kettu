// The Versions tab of a work's page: what each version changed, and which feedback it settled.

import { CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { monthDay } from '@renderer/lib/format'
import { openIssue, useHitsWord } from './feedback-words'
import { ItemUnread } from './item-frame'
import type { TalkAbout } from './item-social'
import { usePeople } from './people-data'

/** What a publisher wrote, one change a line, without the marks of a list. */
function changesOf(notes: string): string[] {
  return notes
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim())
    .filter(Boolean)
}

export function VersionsTab({ about }: { about: TalkAbout }) {
  const { t } = useTranslation('marketplace')
  const hits = useHitsWord()
  const { data, error, pending, reload } = usePeople(
    about.listing ? { do: 'history', listing: about.listing } : null,
  )
  if (pending) {
    return (
      <div className="mkt-log mkt-bones" aria-hidden>
        {[46, 62, 38].map((width) => (
          <section key={width}>
            <header>
              <i style={{ width: 44 }} />
            </header>
            <i style={{ width: `${width}%` }} />
          </section>
        ))}
      </div>
    )
  }
  if (error && !data) {
    return <ItemUnread title={t('market.failed.some')} error={error} retry={reload} />
  }
  // A service without a history still knows the version that is listed.
  const versions = data?.versions.length
    ? data.versions
    : about.version
      ? [{ version: about.version, publishedAt: '', notes: '', fixes: [] }]
      : []
  return (
    <div className="mkt-log">
      {versions.map(({ version, publishedAt, notes, fixes }) => {
        const changes = changesOf(notes)
        const at = Date.parse(publishedAt)
        return (
          <section key={version}>
            <header>
              <b>{version}</b>
              {!Number.isNaN(at) && <time dateTime={publishedAt}>{monthDay(at)}</time>}
            </header>
            {changes.length > 0 ? (
              <ul data-selectable="">
                {changes.map((change, index) => (
                  <li key={index}>{change}</li>
                ))}
              </ul>
            ) : (
              <p>{t('market.version.noNotes')}</p>
            )}
            {fixes.map((fix) => (
              <button
                key={fix.id}
                type="button"
                className="mkt-fixed"
                onClick={() => openIssue(fix.id)}
              >
                <Icon icon={CheckmarkCircle02Icon} size={15} />
                <span>{fix.title}</span>
                <em>{hits({ kind: 'bug', hits: fix.hits })}</em>
              </button>
            ))}
          </section>
        )
      })}
    </div>
  )
}
