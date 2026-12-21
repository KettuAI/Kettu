// The sign-in button of a remote MCP server: connects through OAuth when the server has it, and
// otherwise first asks the server whether it signs in that way.

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { MarketServer } from '@shared/marketplace'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { useHostScope } from '@renderer/stores/host-scope'
import { changeServer } from './actions'
import { ConnectButton } from './connect'
import { onSignInRequest, signInRequested, takeSignInRequest } from './sign-in-request'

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
  const scope = useHostScope()
  const [busy, setBusy] = useState(false)
  const remote = server.spec.type === 'http'
  const oauth = server.spec.type === 'http' && server.spec.oauth !== undefined
  const url = server.spec.type === 'http' ? server.spec.url : ''
  const findOAuth = async (): Promise<boolean> => {
    try {
      const { oauth } = await scope.request('market.detectSignIn', { url, headers: [] })
      if (!oauth) {
        toast(t('mcp.agentSignIn'), undefined, { tone: 'warning' })
        return false
      }
      return (
        await changeServer(scope, server.id, (current) =>
          current.spec.type === 'http' ? { ...current, spec: { ...current.spec, oauth } } : current,
        )
      ).ok
    } catch {
      toast(t('mcp.signInFailed'), undefined, { tone: 'warning' })
      return false
    }
  }
  const detect = async () => {
    setBusy(true)
    await findOAuth()
    setBusy(false)
  }
  useEffect(() => {
    if (!remote || oauth) return
    const run = () =>
      void findOAuth().then((found) => {
        if (!found) takeSignInRequest(scope.hostId, server.id)
      })
    if (signInRequested(scope.hostId, server.id)) run()
    return onSignInRequest(scope.hostId, server.id, run)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remote, oauth, scope.hostId, server.id])
  if (!remote) return null
  if (oauth) {
    return (
      <ConnectButton
        server={server}
        kept={server}
        label={label ?? t('mcp.signIn')}
        variant={variant}
      />
    )
  }
  return (
    <Button size="sm" variant={variant} loading={busy} onClick={() => void detect()}>
      {label ?? t('mcp.signIn')}
    </Button>
  )
}
