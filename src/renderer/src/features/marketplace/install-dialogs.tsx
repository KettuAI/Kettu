// Getting an MCP server. One that signs in is connected in the browser, with the wait and what can
// use it afterwards in the same dialog; any other shows first what it runs or the address it
// connects to, with the values it needs. A kept server signs in again in the same dialog.

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { CatalogServer, MarketServer } from '@shared/marketplace'
import { formatServiceInputLabel, groupMcpInputs } from '@shared/marketplace-item'
import {
  hostScope,
  HostScopeContext,
  LOCAL_SCOPE,
  useHostScope,
  type HostScope,
} from '@renderer/stores/host-scope'
import { toast } from '@renderer/components/ui/toast'
import { useHostName } from '@renderer/stores/window-host'
import {
  cancelConnect,
  connectServer,
  dismissConnect,
  installServer,
  opensBrowserOnHost,
} from './actions'
import { ConnectDone, ConnectFailed, ConnectWait } from './connect-steps'
import {
  resolveMcpInstallEffectiveStage,
  resolveMcpInstallOAuthView,
  type McpInstallStage,
} from './install-dialog-state'
import { MarketDialog, MarketDialogBody, MarketDialogFoot, MarketDialogHead } from './market-dialog'
import { serverMaker } from './makers'
import { MarketButton } from './market-ui'
import { useHereWord } from './market-numbers'
import { McpRunPreview } from './mcp-confirmation'
import { catalogEntry, oauthFlow } from './model'
import { useMarketplaceScopeInfo } from './multi-host'
import { tryInNewSession } from './ready'
import { ServerInputs } from './server-inputs'
import { serviceSite } from './service-site'
import { serverSubject } from './tile-art'
import { ItemTile } from './tiles'

export function McpInstallDialog({
  server,
  open,
  onOpenChange,
  initialHostIds,
  start = false,
}: {
  server: CatalogServer | MarketServer
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The target computer when the dialog opens; absent means the chosen computer on the page. */
  initialHostIds?: readonly (string | null)[]
  /** Begins the sign-in at once, for one asked for elsewhere. */
  start?: boolean
}) {
  return (
    <MarketDialog surface="install" width="small" open={open} onOpenChange={onOpenChange}>
      <McpInstallBody
        server={server}
        initialHostIds={initialHostIds}
        start={start}
        onClose={() => onOpenChange(false)}
      />
    </MarketDialog>
  )
}

function McpInstallBody({
  server,
  initialHostIds,
  start,
  onClose,
}: {
  server: CatalogServer | MarketServer
  initialHostIds?: readonly (string | null)[]
  start: boolean
  onClose: () => void
}) {
  const chosen = useHostScope()
  const hostId = initialHostIds?.length ? (initialHostIds[0] ?? null) : chosen.hostId
  const scope: HostScope =
    chosen.forBot || hostId === chosen.hostId
      ? chosen
      : hostId === null
        ? LOCAL_SCOPE
        : hostScope(hostId)
  return (
    <HostScopeContext.Provider value={scope}>
      <McpInstallSteps server={server} scope={scope} start={start} onClose={onClose} />
    </HostScopeContext.Provider>
  )
}

function McpInstallSteps({
  server,
  scope,
  start,
  onClose,
}: {
  server: CatalogServer | MarketServer
  scope: HostScope
  start: boolean
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'bots'])
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const hostName = useHostName()
  const here = useHereWord()
  const { hostId, forBot } = scope
  const { id, title: name, spec } = server
  const flow = scope.useMarketplaceStore((s) => s.connecting[id] ?? null)
  const connection = scope.useMarketplaceStore((s) => s.connections?.[id] ?? null)
  const installing = scope.useMarketplaceStore((s) => s.busy.includes(`mcp:${id}`))
  const kept = scope.useSettingsStore((s) =>
    s.settings.marketplace.mcp.find((item) => item.id === id),
  )
  const signIn = oauthFlow(spec)
  // One that is signing in already shows where it is, as after the dialog was closed on the way.
  const [stage, setStage] = useState<McpInstallStage>(flow ? 'oauth' : 'form')
  const [values, setValues] = useState<Record<string, string>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const form = useRef<HTMLFormElement>(null)

  // Only a sign-in that ends while the dialog is closed says so in a toast.
  const shown = useRef(true)
  useEffect(() => {
    shown.current = true
    return () => {
      shown.current = false
      dismissConnect(scope, id)
    }
  }, [scope, id])

  const connect = () => {
    setStage('oauth')
    void connectServer(scope, server, kept?.agents ?? 'all', {
      silentToast: () => shown.current,
    }).then((ok) => {
      if (ok || shown.current) return
      const { [id]: end } = scope.useMarketplaceStore.getState().connecting
      if (end?.phase !== 'failed') return
      toast(`${name}: ${t('connect.failed', { error: end.error })}`, undefined, {
        tone: 'warning',
      })
    })
  }
  const begin = useRef(start && signIn !== null && flow === null)
  useEffect(() => {
    if (!begin.current) return
    begin.current = false
    connect()
  })

  const entry = 'publisher' in server ? server : catalogEntry(scope, id)
  const official = entry?.official ?? false
  const tile = (
    <ItemTile subject={serverSubject({ id, name, brand: entry?.brand ?? null, spec, official })} />
  )
  const computer = hasMultipleComputers || hostId !== null ? hostName(hostId) : null
  const line = (first: string | null | undefined) => [first, computer].filter(Boolean).join(' · ')

  const step = resolveMcpInstallEffectiveStage({
    stage,
    signIn: null,
    signInReady: false,
    flow,
    connection,
  })
  if (step === 'ready') {
    const account = connection?.state === 'connected' ? connection.account : null
    return (
      <ConnectDone
        tile={tile}
        name={name}
        line={
          forBot
            ? t('bots:tools.onlyFor', { name: forBot.name })
            : account
              ? t('market.connect.doneLineAs', { account, computer: here })
              : t('market.connect.doneLine', { computer: here })
        }
        hostId={hostId}
        forBot={Boolean(forBot)}
        onTry={() => {
          onClose()
          tryInNewSession(hostId)
        }}
        onClose={onClose}
      />
    )
  }

  if (signIn) {
    const head = (
      <MarketDialogHead
        tile={tile}
        title={t('market.connect.title', { name })}
        line={line(serviceSite(spec))}
      />
    )
    if (step === 'oauth') {
      return (
        <>
          {head}
          {resolveMcpInstallOAuthView(flow) === 'failed' ? (
            <ConnectFailed
              name={name}
              error={flow?.error ?? ''}
              onRetry={connect}
              onClose={onClose}
            />
          ) : (
            <ConnectWait
              scope={scope}
              serverId={id}
              service={name}
              computer={hostName(hostId)}
              flow={flow}
              onCancel={() => {
                void cancelConnect(scope, id, name)
                onClose()
              }}
            />
          )}
        </>
      )
    }
    return (
      <>
        {head}
        <MarketDialogBody>
          <p>
            {signIn === 'device'
              ? t('market.connect.noteCode', { name })
              : opensBrowserOnHost(scope, spec)
                ? t('market.connect.noteOn', { name, computer: hostName(hostId) })
                : t('market.connect.note', { name })}
          </p>
        </MarketDialogBody>
        <MarketDialogFoot>
          <MarketButton onClick={onClose}>{t('market.do.cancel')}</MarketButton>
          <MarketButton look="main" deed="link" onClick={connect}>
            {t(signIn === 'device' ? 'market.connect.goCode' : 'market.connect.go')}
          </MarketButton>
        </MarketDialogFoot>
      </>
    )
  }

  // What it needs before it can work: only a server not kept yet comes here.
  const far = spec.type === 'http'
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!('publisher' in server)) return onClose()
    const missing = groupMcpInputs(id, spec).main.filter(
      (input) => input.required && !values[input.name]?.trim(),
    )
    setErrors(
      Object.fromEntries(
        missing.map((input) => [
          input.name,
          t(far ? 'market.connect.missing' : 'installSheet.requiredError', {
            label: formatServiceInputLabel(name, input),
            service: name,
          }),
        ]),
      ),
    )
    const [first] = missing
    if (first) {
      form.current?.querySelector<HTMLInputElement>(`[name="${CSS.escape(first.name)}"]`)?.focus()
      return
    }
    const trimmed = Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, value.trim()]),
    )
    if (await installServer(scope, server, 'all', trimmed)) onClose()
  }
  return (
    <form ref={form} onSubmit={(event) => void submit(event)} noValidate>
      <MarketDialogHead
        tile={tile}
        title={t(far ? 'market.connect.title' : 'install.title', { name })}
        line={line([entry && serverMaker(entry)?.name, t('kind.mcp')].filter(Boolean).join(' · '))}
      />
      <MarketDialogBody>
        <McpRunPreview spec={spec} label={t(far ? 'market.get.address' : 'market.get.command')} />
        <ServerInputs
          server={server}
          values={values}
          errors={errors}
          onChange={(key, value) => {
            setValues((all) => ({ ...all, [key]: value }))
            if (errors[key] && value.trim()) {
              setErrors((all) =>
                Object.fromEntries(Object.entries(all).filter(([field]) => field !== key)),
              )
            }
          }}
        />
        <p>
          {forBot
            ? t('bots:tools.onlyFor', { name: forBot.name })
            : t('market.connect.forEvery', { computer: here })}
        </p>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={onClose}>{t('market.do.cancel')}</MarketButton>
        <MarketButton look="main" type="submit" deed={far ? 'link' : 'get'} busy={installing}>
          {installing
            ? t(far ? 'row.connecting' : 'market.is.installing')
            : t(far ? 'market.do.connect' : 'market.do.install')}
        </MarketButton>
      </MarketDialogFoot>
    </form>
  )
}
