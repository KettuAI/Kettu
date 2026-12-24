// Marketplace > Installed > Themes of another computer: what is installed there, each usable on
// the device in front of the user.

import { useMemo } from 'react'
import { InformationCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { InstalledTheme } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { useHostScope } from '@renderer/stores/host-scope'
import { useResolvedHostLabel } from '@renderer/stores/hosts'
import { openMarketplace } from '@renderer/stores/view'
import { formatPublisherLabel } from './discover-model'
import { ThemeCard } from './installed-themes'
import { itemKey, matchesText } from './model'
import { useMarketplaceThemeAction } from './theme-hooks'
import { UseHerePill } from './theme-use-here'
import { useInstalledText } from './use-item-text'

export function RemoteInstalledThemesSection({
  themes,
  query,
}: {
  themes: readonly InstalledTheme[]
  query: string
}) {
  const { t } = useTranslation('marketplace')
  const host = useResolvedHostLabel(useHostScope().hostId)
  const texts = useInstalledText()
  const filtered = useMemo(() => {
    const q = query.trim()
    if (!q) return themes
    return themes.filter((item) =>
      matchesText(
        [
          texts.theme(item).name,
          item.theme.name,
          item.theme.author,
          item.theme.description,
          item.plugin?.title,
          item.marketplace?.handle,
        ],
        q,
      ),
    )
  }, [themes, query, texts])

  if (filtered.length === 0 && query.trim()) return null
  return (
    <section className="mx-igroup">
      <div className="mx-igroup__head">
        <h2>{t('appearance.subThemes')}</h2>
        <span className="mx-igroup__n">{filtered.length}</span>
      </div>
      {filtered.length === 0 ? (
        <div className="mx-host-group__empty">{t('multiHost.remoteThemes.empty')}</div>
      ) : (
        <>
          <div className="mx-hint">
            <span className="mx-hint__ic" aria-hidden="true">
              <Icon icon={InformationCircleIcon} size={15} />
            </span>
            <span className="mx-hint__text">{t('themes.listOnHost', { host })}</span>
          </div>
          <div className="mk4-themes mk4-themes--installed">
            {filtered.map((item) => (
              <RemoteThemeCard key={item.id} item={item} name={texts.theme(item).name} />
            ))}
          </div>
        </>
      )}
    </section>
  )
}

function RemoteThemeCard({ item, name }: { item: InstalledTheme; name: string }) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const { hostId } = useHostScope()
  const listingId = item.marketplace?.listingId
  const action = useMarketplaceThemeAction(listingId ?? null, name)
  const verified = item.marketplace?.official === true
  const open = () => {
    if (!listingId) return
    openMarketplace({
      item: itemKey({ kind: 'community', id: listingId }),
      tab: 'installed',
      subtab: 'themes',
      hostId,
    })
  }
  return (
    <>
      <ThemeCard
        listingId={listingId}
        name={name}
        theme={item.theme}
        publisherName={
          item.plugin
            ? item.plugin.title
            : item.marketplace?.handle
              ? formatPublisherLabel(item.marketplace.handle, verified)
              : item.github
                ? 'GitHub'
                : t('settings:appearance.theme.file')
        }
        publisherVerified={verified}
        active={false}
        updateVersion={action.updateVersion}
        updating={action.busy === 'update'}
        onOpen={open}
        onUpdate={() => void action.install({ update: true })}
        action={
          // Only the Marketplace's themes can be installed on this device from here.
          listingId ? <UseHerePill action={action} name={name} onOpen={open} /> : null
        }
      />
      {action.conflictDialog}
    </>
  )
}
