// The buttons that settle what waits on Installed, each busy for as long as what it started runs.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { MarketServer } from '@shared/marketplace'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { toast } from '@renderer/components/ui/toast'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostAway } from '@renderer/stores/window-host'
import { connectServer } from './actions'
import { useConnectFlow } from './hooks'
import { MarketButton, MarketRing, type MarketDeed } from './market-ui'
import { oauthFlow } from './model'
import { pluginBusy } from './plugin-actions'
import { requestSignIn } from './sign-in-request'
import type { HereUpdate, InstalledWork } from './installed-work'

/**
 * Signs in to a server where it stands. The browser's answer comes back by itself; a code to enter,
 * or a server that has to be asked how it signs in, needs the room of its page.
 */
export function SignInButton({
  server,
  never = false,
  onOpen,
}: {
  server: MarketServer
  never?: boolean
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const flow = useConnectFlow(server.id)
  const working = flow !== null && flow.phase !== 'failed'
  const verb = t(never ? 'market.do.connect' : 'market.do.reconnect')
  const start = async () => {
    if (oauthFlow(server.spec) !== 'browser') {
      requestSignIn(scope.hostId, server.id)
      onOpen()
      return
    }
    if (await connectServer(scope, server, server.agents)) return
    const failed = scope.useMarketplaceStore.getState().connecting[server.id]
    if (failed?.phase === 'failed' && failed.error) {
      toast(failed.error, undefined, { tone: 'warning' })
    }
  }
  return (
    <MarketButton
      deed={never ? 'link' : 'warn'}
      aria-label={t('row.action', { action: verb, name: server.title })}
      aria-busy={working || undefined}
      disabled={offline}
      // Its page has the rest of a sign-in under way: the page to open again, or a way to stop.
      onClick={() => (working ? onOpen() : void start())}
    >
      {working ? <MarketRing /> : verb}
    </MarketButton>
  )
}

/** The button that puts something right, busy for as long as what it started runs. */
export function FixButton({
  label,
  name,
  deed = 'warn',
  busy = false,
  run,
}: {
  label: string
  name: string
  deed?: MarketDeed
  busy?: boolean
  run: () => void | Promise<unknown>
}) {
  const { t } = useTranslation('marketplace')
  const offline = useHostAway(useHostScope().hostId) !== null
  const [working, setWorking] = useState(false)
  return (
    <MarketButton
      deed={deed}
      busy={busy || working}
      disabled={offline}
      aria-label={t('row.action', { action: label, name })}
      onClick={() => {
        const doing = run()
        if (!doing) return
        setWorking(true)
        void doing.finally(() => setWorking(false))
      }}
    >
      {!busy && !working && label}
    </MarketButton>
  )
}

export function PluginFix({
  plugin,
  name,
  run,
}: {
  plugin: InstalledKettuPlugin
  name: string
  run: () => Promise<unknown>
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const busy = useMarketplaceStore((s) => s.busy.includes(pluginBusy(plugin.id)))
  return <FixButton label={t('market.do.restart')} name={name} busy={busy} run={run} />
}

/** The button of an update, wherever it stands. */
export function UpdateButton({ update, work }: { update: HereUpdate; work: InstalledWork }) {
  const { t } = useTranslation('marketplace')
  const busy = work.busy.has(update.key)
  const verb = t(
    update.act === 'review'
      ? 'market.do.approveVersion'
      : update.act === 'sync'
        ? 'skills.source.sync'
        : 'market.do.update',
  )
  return (
    <MarketButton
      deed="new"
      busy={busy}
      disabled={work.offline}
      aria-label={t('row.action', { action: verb, name: update.thing.name })}
      onClick={() => void update.run()}
    >
      {!busy && verb}
    </MarketButton>
  )
}
