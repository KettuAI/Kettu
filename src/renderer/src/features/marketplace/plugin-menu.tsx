// Everything else there is to do with an installed plugin, as its page's menu lists it, with the
// dialogs that ask first.

import { useState, type ReactNode } from 'react'
import {
  ArrowReloadHorizontalIcon,
  Delete02Icon,
  Flag01Icon,
  Notification03Icon,
  RefreshIcon,
  Undo02Icon,
  Upload01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { toHandle, type MarketListing } from '@shared/market-publish'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { toast } from '@renderer/components/ui/toast'
import {
  useCloudOffHere,
  useMarketplaceCatalogOffHere,
} from '@renderer/features/settings/use-cloud-off-here'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostAway } from '@renderer/stores/window-host'
import { useBusy } from './hooks'
import { useShareAction } from './use-listed-item'
import type { ItemAction } from './market-item'
import {
  checkPluginUpdate,
  pluginBusy,
  reloadPlugin,
  restoreSkippedUpdate,
  rollBackPlugin,
} from './plugin-actions'
import { PluginUninstallDialog } from './plugin-ui'
import { updateVersion } from './plugin-model'
import { openPublishFolder } from './publish-flow'
import { usePublishedStore } from './published-hooks'
import { ItemReport } from './item-report'
import type { TalkAbout } from './item-social'

export function usePluginMenu(
  plugin: InstalledKettuPlugin,
  listing: MarketListing | null,
  onRemoved: () => void,
  about: TalkAbout,
): { actions: (ItemAction | null | false)[]; dialogs: ReactNode } {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const cloudOff = useCloudOffHere()
  const catalogOff = useMarketplaceCatalogOffHere()
  const published = usePublishedStore()((s) => s.published)
  const [removing, setRemoving] = useState(false)
  const [reporting, setReporting] = useState(false)
  const busy = useBusy(pluginBusy(plugin.id))
  const off = busy || offline
  const { source, previous, skippedUpdate } = plugin
  const skippedVersion = skippedUpdate && updateVersion(plugin, skippedUpdate)
  const previousVersion = previous && updateVersion(plugin, previous)
  const share = useShareAction(listing?.shareUrl, listing?.minKettuVersion ?? null)
  // One added from a .zip is no plugin its user develops: nothing to publish or load again.
  const folder = source.kind === 'local' && plugin.development ? source.path : null
  const isPublished =
    folder !== null &&
    (Object.values(published?.origins ?? {}).some((origin) => origin.path === folder) ||
      (published?.mine?.listings ?? []).some(
        (own) => own.kind === 'agent-plugin' && own.slug === toHandle(plugin.contents.name),
      ))
  // A host older than recalls reports a listing only.
  const canReport =
    source.kind !== 'git' &&
    !cloudOff &&
    !listing?.mine &&
    (source.kind === 'kettu' || plugin.recall !== undefined)
  return {
    actions: [
      share.action,
      folder !== null &&
        !isWeb &&
        !cloudOff && {
          label: t(isPublished ? 'redesign.publish.newVersionShort' : 'published.publish'),
          icon: Upload01Icon,
          onSelect: () => openPublishFolder({ path: folder, draftId: null }),
        },
      folder !== null && {
        label: t('plugin.menu.reload'),
        icon: ArrowReloadHorizontalIcon,
        disabled: off,
        onSelect: () => void reloadPlugin(scope, plugin),
      },
      source.kind !== 'local' && {
        label: busy ? t('updates.checking') : t('plugin.menu.checkUpdates'),
        icon: RefreshIcon,
        disabled: off,
        onSelect: () => {
          if (source.kind === 'kettu' && catalogOff) {
            toast(t('updates.cloudOff'), undefined, { tone: 'warning' })
          } else {
            void checkPluginUpdate(scope, plugin)
          }
        },
      },
      skippedUpdate != null && {
        label: t('get.update.restore'),
        line: skippedVersion
          ? t('market.is.skipped', { version: skippedVersion })
          : t('get.update.skippedTitleNoVersion'),
        icon: Notification03Icon,
        disabled: off,
        onSelect: () => void restoreSkippedUpdate(scope, plugin),
      },
      previous != null && {
        label: previousVersion
          ? t('plugin.menu.rollBackTo', { version: previousVersion })
          : t('plugin.menu.rollBack'),
        icon: Undo02Icon,
        disabled: off,
        onSelect: () => void rollBackPlugin(scope, plugin),
      },
      canReport && {
        label: t('market.do.report'),
        icon: Flag01Icon,
        disabled: offline,
        onSelect: () => setReporting(true),
      },
      {
        label: t('market.do.uninstall'),
        icon: Delete02Icon,
        danger: true,
        divider: true,
        disabled: offline,
        onSelect: () => setRemoving(true),
      },
    ],
    dialogs: (
      <>
        {share.dialog}
        <ItemReport about={about} plugin={plugin} open={reporting} onOpenChange={setReporting} />
        <PluginUninstallDialog
          plugin={plugin}
          open={removing}
          onOpenChange={setRemoving}
          onRemoved={onRemoved}
        />
      </>
    ),
  }
}
