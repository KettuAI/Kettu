// The account the Marketplace speaks for: whether there is one, how it looks to others, and the
// way to sign in from a dialog that needs one.

import { useTranslation } from 'react-i18next'
import { isWeb } from '@renderer/lib/platform'
import { signIn, useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { openSettings } from '@renderer/stores/view'
import { MarketButton } from './market-ui'

/** Signs in on this computer; elsewhere the account is that computer's own, so nothing shows. */
export function SignInButton() {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const signedIn = useAccountStore((s) => s.status?.state === 'signed-in')
  if (hostId !== null || isWeb) return null
  return (
    <MarketButton
      look="main"
      deed="get"
      onClick={() => (signedIn ? openSettings('account') : void signIn())}
    >
      {t(signedIn ? 'community.openAccount' : 'community.signIn')}
    </MarketButton>
  )
}
