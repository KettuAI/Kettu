import { Download01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { useHostScope } from '@renderer/stores/host-scope'
import { useBusy } from './hooks'
import { updateFor } from './model'
import { checkPluginUpdate, pluginBusy } from './plugin-actions'
import { useInstalledLine, useSourceListing } from './share-hooks'

/**
 * The newer version a plugin's listing shows before the host's own check has found it. Update runs
 * that check, which asks about new permissions as it always does.
 */
export function ListedPluginUpdate({
  plugin,
  listingId,
}: {
  plugin: InstalledKettuPlugin
  listingId: string
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const listing = useSourceListing(listingId)
  const busy = useBusy(pluginBusy(plugin.id))
  const line = useInstalledLine()
  const version = plugin.contents.version ?? null
  if (!listing) return null
  const update = updateFor(
    { state: 'listed', current: listing.version, versions: listing.versions },
    version,
  )
  if (!update) return null
  return (
    <div className="k-plug-banner" role="status">
      <Icon icon={Download01Icon} size={16} />
      <span>
        <b>{t('updates.availableVersionTitle', { version: update })}</b>
        <small>{line(version, update)}</small>
      </span>
      <Button
        size="md"
        variant="primary"
        loading={busy}
        onClick={() => void checkPluginUpdate(scope, plugin)}
      >
        {t('workflow.update.button')}
      </Button>
    </div>
  )
}
