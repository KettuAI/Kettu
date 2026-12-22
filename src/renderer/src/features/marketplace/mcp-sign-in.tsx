// The sign-in button of a remote MCP server: connects through OAuth when the server has it, and
// otherwise first asks the server whether it signs in that way.

import { useEffect, useRef, useState } from 'react'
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
  // The detection under way, if any: one at a time, and one no longer held here has lost its
  // server, host or button, so its answer is dropped.
  const probe = useRef<object | null>(null)
  const detect = async () => {
    if (probe.current) return
    const own = {}
    probe.current = own
    setBusy(true)
    let found = false
    try {
      const { oauth } = await scope.request('market.detectSignIn', { url, headers: [] })
      if (probe.current !== own) return
      if (oauth) {
        const change = await changeServer(scope, server.id, (current) =>
          current.spec.type === 'http' ? { ...current, spec: { ...current.spec, oauth } } : current,
        )
        found = change.ok
      } else {
        toast(t('mcp.agentSignIn'), undefined, { tone: 'warning' })
      }
    } catch {
      if (probe.current !== own) return
      toast(t('mcp.signInFailed'), undefined, { tone: 'warning' })
    }
    if (probe.current !== own) return
    probe.current = null
    setBusy(false)
    // Once found, the Connect button that replaces this one takes the request.
    if (!found) takeSignInRequest(scope.hostId, server.id)
  }
  useEffect(() => {
    if (!remote || oauth) return
    const run = () => void detect()
    if (signInRequested(scope.hostId, server.id)) run()
    const off = onSignInRequest(scope.hostId, server.id, run)
    return () => {
      off()
      probe.current = null
      setBusy(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remote, oauth, url, scope.hostId, server.id])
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
