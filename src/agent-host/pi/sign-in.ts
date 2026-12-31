import { t } from '../i18n'

export const PI_SIGN_IN_METHOD = 'pi_terminal_login'

export function piSignInMethod(): {
  id: string
  name: string
  description: string
  type: 'terminal'
} {
  return {
    id: PI_SIGN_IN_METHOD,
    name: t('pi.auth.terminal'),
    description: t('pi.auth.terminalDescription'),
    type: 'terminal',
  }
}
