// Signing out of an MCP server asks first, then the server shows Not connected.

import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { MarketServer } from '@shared/marketplace'
import { useHostScope } from '@renderer/stores/host-scope'
import { disconnectServer } from './actions'
import { ConfirmDialog, KeptServerTile } from './dialogs'

/**
 * Signing out of a server that signs in asks first: every agent loses it at once, and the server
 * stays, shown as Not connected. `ask` opens the confirmation that `dialog` draws.
 */
export function useSignOut(
  server: MarketServer,
  account?: string | null,
): { ask: () => void; dialog: ReactNode } {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [open, setOpen] = useState(false)
  return {
    ask: () => setOpen(true),
    dialog: (
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        tile={<KeptServerTile server={server} />}
        title={t('market.leave.signOut', { name: server.title })}
        sub={account ?? t('kind.mcp')}
        body={t('market.leave.signOutLine', { name: server.title })}
        confirm={t('market.do.disconnect')}
        surface="sign-in"
        action={() => disconnectServer(scope, server)}
      />
    ),
  }
}
