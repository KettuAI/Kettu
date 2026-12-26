// Signing in to a kept MCP server: its dialog, for a click here and for a sign-in asked for
// elsewhere, and first the question to the server whether it signs in through the browser at all.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { MarketServer } from '@shared/marketplace'
import { lazyPart } from '@renderer/components/lazy-part'
import { toast } from '@renderer/components/ui/toast'
import { useHostScope } from '@renderer/stores/host-scope'
import { changeServer } from './actions'
import { useConnectFlow } from './hooks'
import { onSignInRequest, signInRequested, takeSignInRequest } from './sign-in-request'

export const ServerDialog = lazyPart(() =>
  import('./install-dialogs').then((module) => ({ default: module.McpInstallDialog })),
)

export function useSignIn(server: MarketServer): {
  /** Whether there is a sign-in at all; a local server has none. */
  can: boolean
  busy: boolean
  ask: () => void
  dialog: ReactNode
} {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const flow = useConnectFlow(server.id)
  const [open, setOpen] = useState<'ask' | 'start' | null>(null)
  const [asking, setAsking] = useState(false)
  const url = server.spec.type === 'http' ? server.spec.url : null
  const known = server.spec.type === 'http' && server.spec.oauth !== undefined
  // The question under way, if any: one at a time, and one no longer held here has lost its
  // server, host or button, so its answer is dropped.
  const probe = useRef<object | null>(null)

  const detect = async (then: 'ask' | 'start') => {
    if (probe.current || url === null) return
    const own = {}
    probe.current = own
    setAsking(true)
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
    setAsking(false)
    if (found) setOpen(then)
  }

  useEffect(() => {
    if (url === null) return
    const run = () => {
      if (!takeSignInRequest(scope.hostId, server.id)) return
      if (known) setOpen('start')
      else void detect('start')
    }
    if (signInRequested(scope.hostId, server.id)) run()
    return onSignInRequest(scope.hostId, server.id, run)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [known, url, scope.hostId, server.id])
  // Another server or another computer in the same place starts over: what was asked is not its own.
  useEffect(
    () => () => {
      probe.current = null
      setAsking(false)
      setOpen(null)
    },
    [scope.hostId, server.id],
  )

  return {
    can: url !== null,
    busy: asking || (flow !== null && flow.phase !== 'failed'),
    ask: () => (known ? setOpen('ask') : void detect('ask')),
    dialog: open && (
      <ServerDialog
        server={server}
        open
        start={open === 'start'}
        onOpenChange={(next: boolean) => {
          if (!next) setOpen(null)
        }}
      />
    ),
  }
}
