// A value a plugin waits for, asked for right where it is missing.

import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import {
  settingDescription,
  settingTitle,
  type InstalledKettuPlugin,
  type PluginSetting,
} from '@shared/plugins'
import { toast } from '@renderer/components/ui/toast'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { MarketButton } from './market-ui'

/** Asks for the one value it needs, right where the page says so. */
export function MissingValue({
  plugin,
  setting,
}: {
  plugin: InstalledKettuPlugin
  setting: PluginSetting
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const locale = currentLocale()
  const title = settingTitle(setting, locale)
  const secret = setting.type === 'secret'
  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (draft === '' || busy) return
    setBusy(true)
    try {
      const next = secret
        ? await scope.request('plugins.setSecret', {
            pluginId: plugin.id,
            key: setting.key,
            value: draft,
          })
        : await scope.request('plugins.setSetting', {
            pluginId: plugin.id,
            key: setting.key,
            value: draft,
          })
      scope.useMarketplaceStore.getState().putPlugin(next)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }
  const form = (
    <form className="mkt-notice mkt-notice--f" onSubmit={(event) => void save(event)}>
      <div>
        <b>{t('market.is.missing', { what: title })}</b>
        <small>
          {t(secret ? 'market.next.tokenLine' : 'plugin.page.missing', { what: title })}
        </small>
      </div>
      <div className="mkt-f">
        <label className="mkt-in">
          <input
            type={secret ? 'password' : 'text'}
            autoComplete="off"
            spellCheck={false}
            aria-label={title}
            placeholder={settingDescription(setting, locale) || title}
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        <MarketButton type="submit" look="main" deed="warn" busy={busy}>
          {t('market.do.save')}
        </MarketButton>
      </div>
    </form>
  )
  return secret ? (
    <ProtectedSurface surface="secret-entry" scope="settings">
      {form}
    </ProtectedSurface>
  ) : (
    form
  )
}
