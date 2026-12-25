// The button of a theme that is on another computer: a look belongs to the device in front of the
// user, so it puts the theme on here, wherever it is installed.

import { useTranslation } from 'react-i18next'
import type { InstalledTheme } from '@shared/themes'
import { CardButton, CardState, MarketButton } from './market-ui'
import { useMarketplaceThemeAction } from './theme-hooks'

export function UseHereButton({
  theme,
  name,
  card = false,
}: {
  theme: InstalledTheme
  name: string
  card?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const action = useMarketplaceThemeAction(theme.marketplace?.listingId ?? null, name)
  if (action.inUse) return card ? <CardState>{t('themes.inUseHere')}</CardState> : null
  const label = t('themes.useHere')
  const common = {
    deed: 'own',
    busy: action.busy === 'use',
    'aria-label': t('row.action', { action: label, name }),
    disabled: !action.canUseHere || action.busy !== null,
    onClick: () => void action.useTheme(),
  } as const
  return (
    <>
      {card ? (
        <CardButton
          deed={common.deed}
          busy={common.busy}
          label={label}
          ariaLabel={common['aria-label']}
          disabled={common.disabled}
          onClick={common.onClick}
        />
      ) : (
        <MarketButton {...common} className="mkt-wide">
          {!common.busy && label}
        </MarketButton>
      )}
      {action.conflictDialog}
    </>
  )
}
