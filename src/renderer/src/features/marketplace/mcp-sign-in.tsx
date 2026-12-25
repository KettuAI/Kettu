// The sign-in button of a remote MCP server that is here already.

import { useTranslation } from 'react-i18next'
import type { MarketServer } from '@shared/marketplace'
import { SignInButton } from './connect'

export function McpSignIn({
  server,
  label,
  variant = 'secondary',
}: {
  server: MarketServer
  label?: string
  variant?: 'primary' | 'secondary'
}) {
  const { t } = useTranslation('marketplace')
  return <SignInButton server={server} label={label ?? t('mcp.signIn')} variant={variant} />
}
