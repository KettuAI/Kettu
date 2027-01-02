// The parts of an installed plugin that other pages show too: what it holds, the question before it
// is uninstalled, and "From <plugin>" on the things it brought.

import type { ReactNode } from 'react'
import { PuzzleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { resolveHostLabel } from '@renderer/stores/hosts'
import { LeaveDialog } from './leave-dialog'
import { MarketButton } from './market-ui'
import { useMarketplaceScopeInfo } from './multi-host'
import { uninstallPlugin } from './plugin-actions'
import { openPlugin, useInstalledPlugins, usePluginName } from './plugin-hooks'
import { Line, LinesShelf } from './plugin-lines'
import { ITEM_ICON, pluginTitle, type PluginItemRow } from './plugin-model'
import { PluginNeededBy } from './plugin-needs'
import { kettuPluginSubject } from './tile-art'
import { ItemTile } from './tiles'
import { usePluginRemovedRows } from './uninstall-rows'

/** "In this plugin": one row for each item the package holds, clickable when installed. */
export function PluginItemsSection({
  heading,
  rows,
  resolveOpen,
  resolveEnd,
}: {
  /** What it says in place of "In this plugin". */
  heading?: string
  rows: PluginItemRow[]
  resolveOpen?: (row: PluginItemRow) => (() => void) | null
  resolveEnd?: (row: PluginItemRow) => ReactNode
}) {
  const { t } = useTranslation('marketplace')
  if (rows.length === 0) return null
  return (
    <LinesShelf title={heading ?? t('plugin.item.heading')}>
      {rows.map((row, i) => {
        const customEnd = resolveEnd?.(row)
        const open = customEnd ? null : (resolveOpen?.(row) ?? null)
        const filesLabel =
          row.kind === 'template' && row.starterCount && row.starterCount > 0
            ? t('plugin.item.templateFiles', { count: row.starterCount })
            : null
        const templateNote =
          row.kind === 'template'
            ? row.line && filesLabel
              ? t('plugin.item.templateSummaryFiles', { summary: row.line, files: filesLabel })
              : (row.line ?? filesLabel)
            : null
        return (
          <Line
            key={`${row.kind}:${row.title}:${i}`}
            icon={ITEM_ICON[row.kind]}
            title={row.title}
            tag={
              <>
                <i className="mkt-tag">{t(`plugin.item.${row.kind}`)}</i>
                {row.kind === 'template' && row.artifactType && (
                  <i className="mkt-tag">{t(`plugin.item.templateType.${row.artifactType}`)}</i>
                )}
              </>
            }
            note={
              row.runs
                ? 'url' in row.runs
                  ? t('plugin.holds.connectsTo', { host: row.runs.url })
                  : t('plugin.holds.runs', { command: row.runs.command })
                : row.kind === 'template'
                  ? templateNote
                  : row.line
            }
            end={
              customEnd ??
              (open ? (
                <MarketButton look="quiet" onClick={open}>
                  {t('plugin.item.open')}
                </MarketButton>
              ) : undefined)
            }
          />
        )
      })}
    </LinesShelf>
  )
}

/** Asks before an installed plugin is uninstalled, with what goes with it and what needs it. */
export function PluginUninstallDialog({
  plugin,
  open,
  onOpenChange,
  onRemoved,
}: {
  plugin: InstalledKettuPlugin
  open: boolean
  onOpenChange: (open: boolean) => void
  onRemoved: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const { contents } = plugin
  const host = hasMultipleComputers || scope.hostId !== null ? resolveHostLabel(scope.hostId) : null
  return (
    <LeaveDialog
      open={open}
      onOpenChange={onOpenChange}
      tile={<ItemTile subject={kettuPluginSubject({ name: contents.name, icon: contents.icon })} />}
      name={pluginTitle(contents, currentLocale())}
      kindLabel={[t('market.one.plugin'), host].filter(Boolean).join(' · ')}
      extra={<PluginNeededBy plugin={plugin} />}
      rows={usePluginRemovedRows(plugin)}
      action={async () => {
        await uninstallPlugin(scope, plugin, { undoable: true })
        onRemoved()
      }}
    />
  )
}

/** "From <plugin>" button that opens the plugin named by an item's origin. */
export function FromPluginOrigin({
  origin,
  onOpen,
}: {
  origin: { pluginId: string; plugin: string }
  onOpen?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const plugins = useInstalledPlugins()
  const plugin = plugins?.find((item) => item.id === origin.pluginId) ?? null
  const name = usePluginName(origin.pluginId, origin.plugin)
  return (
    <button
      type="button"
      className="k-plug-from"
      disabled={!plugin}
      onClick={() => {
        if (!plugin) return
        onOpen?.()
        openPlugin(plugin.id, 'installed')
      }}
    >
      <Icon icon={PuzzleIcon} size={12} />
      {t('plugin.from.name', { plugin: name })}
    </button>
  )
}
