// A theme while another computer's Marketplace is shown: the look belongs to the device in front of
// the user, so its main action puts it on here, wherever it is installed.

import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { GetPill } from './discover-views'
import type { MarketplaceThemeAction } from './theme-hooks'

/** The action of a card or row. */
export function UseHerePill({
  action,
  name,
  onOpen,
}: {
  action: Pick<MarketplaceThemeAction, 'inUse' | 'canUseHere' | 'busy' | 'useTheme'>
  name: string
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  if (action.inUse) {
    return (
      <GetPill
        state="done"
        label={t('themes.inUseHere')}
        ariaLabel={t('mcp.openNamed', { name })}
        onClick={onOpen}
      />
    )
  }
  return (
    <GetPill
      state={action.busy === 'use' ? 'busy' : 'install'}
      label={t('themes.useHere')}
      ariaLabel={t('row.action', { action: t('themes.useHere'), name })}
      disabled={!action.canUseHere || action.busy !== null}
      onClick={() => void action.useTheme()}
    />
  )
}

/** The actions of the theme's page: use it here, and install or update it on that computer. */
export function RemoteThemeActions({
  action,
  installable,
}: {
  action: MarketplaceThemeAction
  /** Whether that computer's Kettu can take the theme. */
  installable: boolean
}) {
  const { t } = useTranslation('marketplace')
  const host = action.hostName ?? ''
  return (
    <>
      {action.updateVersion && (
        <Button
          size="lg"
          variant="primary"
          className="mx-hero-cta"
          loading={action.busy === 'update'}
          onClick={() => void action.install({ update: true })}
        >
          {t('community.update', { version: action.updateVersion })}
        </Button>
      )}
      {action.inUse ? (
        <span className="mx-done mx-done--hero">
          <Icon icon={Tick02Icon} size={14} />
          {t('themes.inUseHere')}
        </span>
      ) : (
        <Button
          size={action.updateVersion ? 'md' : 'lg'}
          variant={action.updateVersion ? 'secondary' : 'primary'}
          className={action.updateVersion ? undefined : 'mx-hero-cta'}
          disabled={!action.canUseHere}
          loading={action.busy === 'use'}
          onClick={() => void action.useTheme()}
        >
          {t('themes.useHere')}
        </Button>
      )}
      {action.installed ? (
        <span className="mx-done mx-done--hero mx-done--host">
          <Icon icon={Tick02Icon} size={14} />
          <span title={host}>{t('themes.installedOnHost', { host })}</span>
        </span>
      ) : (
        installable && (
          <span className="mx-host-act">
            <Button
              size="md"
              variant="secondary"
              disabled={action.cloudOff}
              loading={action.busy === 'install'}
              onClick={() => void action.install()}
            >
              {t('themes.installOnHost', { host })}
            </Button>
          </span>
        )
      )}
    </>
  )
}
