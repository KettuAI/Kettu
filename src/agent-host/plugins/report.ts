// A report of an installed plugin to the Kettu Marketplace: of its listing when it has one, and of
// the package itself when it came from GitHub or a folder.

import type { MarketCall } from '@shared/market-publish'
import { repositoryAddress, type PluginReportInput } from '@shared/plugin-recalls'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { invalidParams } from '../errors'
import { t } from '../i18n'

/**
 * The call that reports a plugin. One without a listing is named by its repository and the
 * fingerprint of its package; the folder it was added from stays on this computer.
 */
export function pluginReportCall(
  plugin: Pick<InstalledKettuPlugin, 'source' | 'contents'>,
  fingerprint: string,
  { category, reason, activity }: PluginReportInput,
): Extract<MarketCall, { kind: 'report' | 'plugin-report' }> {
  const { source, contents } = plugin
  if (source.kind === 'git') throw invalidParams(t('plugins.gitReportUnavailable'))
  const attached = activity ? { activity } : {}
  if (source.kind === 'kettu') {
    return { kind: 'report', id: source.id, message: reason, category, ...attached }
  }
  const repository = source.kind === 'github' ? repositoryAddress(source.url) : null
  return {
    kind: 'plugin-report',
    report: {
      source: source.kind,
      ...(repository ? { repository } : {}),
      fingerprint,
      name: contents.name,
      version: contents.version,
      category,
      reason,
      ...attached,
    },
  }
}
