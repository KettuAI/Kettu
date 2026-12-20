// First section on Marketplace search results: matching installed items rendered as compact
// grouped rows with live switches (and Use / In use for themes).

import { useMemo } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import type { DiscoverKind } from './discover-model'
import { HighlightedText } from './discover-views'
import { cardKeyDown } from './installed-common'
import { useChosenComputerFacts, useMarketplaceScopeInfo } from './multi-host'
import type { InstalledSearchMatches } from './search-installed-hooks'

export function SearchInstalledSection({
  query,
  kind,
  matches,
}: {
  query: string
  kind: DiscoverKind
  matches: InstalledSearchMatches
}) {
  const { t } = useTranslation('marketplace')
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const chosen = useChosenComputerFacts()
  const visible = useMemo(
    () => (kind === 'all' ? matches.items : matches.items.filter((item) => item.kind === kind)),
    [kind, matches.items],
  )
  if (visible.length === 0) return null

  return (
    <section className="mx-dsec" style={{ marginTop: 22 }}>
      <div className="mk4-gh">
        <h2>
          {hasMultipleComputers
            ? t('computers.search.installedOn', { name: chosen.name })
            : t('search.installedHeading')}
        </h2>
        <span className="mk4-gh__n">{visible.length}</span>
        {hasMultipleComputers && (
          <span className="mk4-gh__sub">{t('computers.search.installedSub')}</span>
        )}
      </div>
      <div className="mk4-card">
        {visible.map((item) => (
          <div
            key={item.key}
            className="mk4-r"
            data-off={item.off || undefined}
            role="link"
            tabIndex={0}
            onClick={item.onOpen}
            onKeyDown={cardKeyDown(item.onOpen)}
          >
            {item.tile}
            <div className="mk4-r__body">
              <div className="mk4-r__n">
                <HighlightedText text={item.name} query={query} />
              </div>
              <div className="mk4-r__s">{item.status}</div>
            </div>
            <div
              className="mk4-r__end"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              {item.end}
              <span className="mk4-r__chev" aria-hidden="true">
                <Icon icon={ArrowRight01Icon} size={16} />
              </span>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}
