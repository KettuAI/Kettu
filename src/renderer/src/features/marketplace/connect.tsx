// The button that connects a remote MCP server, wherever it stands: for one not kept yet, or for a
// kept one that is signed out. Its dialog has the steps.

import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { CatalogServer, MarketServer } from '@shared/marketplace'
import { Button } from '@renderer/components/affect/button'
import { useConnectFlow } from './hooks'
import { ServerDialog, useSignIn } from './use-sign-in'

function ConnectLook({
  name,
  busy,
  big = false,
  label,
  variant,
  onClick,
}: {
  name: string
  busy: boolean
  big?: boolean
  label?: ReactNode
  variant?: 'primary' | 'secondary'
  onClick: () => void
}) {
  const { t } = useTranslation('marketplace')
  return (
    <Button
      size={big ? 'md' : 'sm'}
      variant={variant ?? (big ? 'primary' : 'secondary')}
      aria-label={t('row.action', { action: label ?? t('row.connect'), name })}
      // The dialog behind it says how far the sign-in is, so it stays open to a click.
      aria-busy={busy || undefined}
      onClick={onClick}
    >
      {busy ? t('row.connecting') : (label ?? t('row.connect'))}
    </Button>
  )
}

interface Looks {
  big?: boolean
  label?: string
  variant?: 'primary' | 'secondary'
}

export function ConnectButton({
  server,
  kept = null,
  ...looks
}: Looks & {
  server: CatalogServer | MarketServer
  kept?: MarketServer | null
}) {
  return kept ? (
    <SignInButton server={kept} {...looks} />
  ) : (
    <NewConnectButton server={server} {...looks} />
  )
}

function NewConnectButton({ server, ...looks }: Looks & { server: CatalogServer | MarketServer }) {
  const [open, setOpen] = useState(false)
  const flow = useConnectFlow(server.id)
  return (
    <>
      <ConnectLook
        {...looks}
        name={server.title}
        busy={flow !== null && flow.phase !== 'failed'}
        onClick={() => setOpen(true)}
      />
      {open && <ServerDialog server={server} open onOpenChange={setOpen} />}
    </>
  )
}

/** Signs in to a kept server again; nothing for a local one, which has no sign-in. */
export function SignInButton({ server, ...looks }: Looks & { server: MarketServer }) {
  const signIn = useSignIn(server)
  if (!signIn.can) return null
  return (
    <>
      <ConnectLook {...looks} name={server.title} busy={signIn.busy} onClick={signIn.ask} />
      {signIn.dialog}
    </>
  )
}
