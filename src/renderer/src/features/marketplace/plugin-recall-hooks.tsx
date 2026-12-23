// What the notice of a recall says of a plugin, and the switch that asks before one runs again.

import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { recallText, type PluginRecallNotice } from '@shared/plugin-recalls'
import type { InstalledKettuPlugin, PluginContents } from '@shared/plugins'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { setPluginOn } from './plugin-actions'
import { permissionRows, pluginTitle, scriptPermissions } from './plugin-model'
import { TurnOnRecalledDialog } from './plugin-recall'

const list = (items: string[]) =>
  new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(items)

/** Whether a package brings programs that run on the computer, beside what its script starts. */
const bringsPrograms = (contents: PluginContents): boolean =>
  contents.hooks ||
  contents.programs !== undefined ||
  contents.servers.some((server) => server.type === 'stdio') ||
  contents.permissions.includes('agents.register')

/** Whether it ran programs, of which one may go on that Kettu cannot find. */
export const mayLeavePrograms = (contents: PluginContents): boolean =>
  bringsPrograms(contents) ||
  contents.permissions.some((each) => each === 'process.run' || each === 'terminal')

/** What a package's script and programs could reach, the most far-reaching first. */
export function useRecallAccess(contents: PluginContents): string {
  const { t } = useTranslation('marketplace')
  const reach = [
    ...(bringsPrograms(contents) ? [t('recall.programs')] : []),
    ...permissionRows(scriptPermissions(contents))
      .reverse()
      .map((row) =>
        row.domain
          ? t('installSheet.plugin.connectDomainTitle', { domain: row.domain })
          : t(row.nameKey as 'plugin.permission.tools.name'),
      ),
  ]
  return reach.length > 0 ? reach.join(' · ') : t('recall.nothing')
}

/** What to do about a recalled plugin: the recall's own advice, and the keys it was given. */
export function useRecallAdvice(recall: PluginRecallNotice, keys: string[] = []): string {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  if (recall.advice) {
    const advice = recallText(recall.advice, locale)
    return keys.length > 0 ? t('recall.adviceAndKeys', { advice, keys: list(keys) }) : advice
  }
  return keys.length > 0 ? t('recall.adviceKeys', { keys: list(keys) }) : t('recall.advice')
}

/** A plugin's switch: turning on one a recall keeps off asks first. `dialog` draws the question. */
export function usePluginSwitch(plugin: InstalledKettuPlugin): {
  setOn: (on: boolean) => void
  dialog: ReactNode
} {
  const scope = useHostScope()
  const [asking, setAsking] = useState(false)
  const recall = plugin.recall?.stopped ? plugin.recall : null
  return {
    setOn: (on) => {
      if (on && recall) setAsking(true)
      else void setPluginOn(scope, plugin, on)
    },
    dialog: recall ? (
      <TurnOnRecalledDialog
        name={pluginTitle(plugin.contents, currentLocale())}
        recall={recall}
        open={asking}
        onOpenChange={setAsking}
        action={() => setPluginOn(scope, plugin, true, recall.id)}
      />
    ) : null,
  }
}
