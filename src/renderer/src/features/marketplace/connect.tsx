import { McpConfirmation, McpRunPreview } from './mcp-confirmation'
// Connecting a remote server that signs in with OAuth: the Connect button and its popover, which
// picks the agents, then waits while the user signs in at the service; and the connection's state
// with what can be done about it.

import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import {
  Delete02Icon,
  Link04Icon,
  MoreHorizontalIcon,
  RefreshIcon,
  Tick02Icon,
  Unlink04Icon,
  UserMultiple02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CatalogServer, MarketConnection, MarketServer } from '@shared/marketplace'
import { Dropdown, Icon, Popover } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { copyOrTell } from '@renderer/lib/clipboard'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostName } from '@renderer/stores/window-host'
import {
  cancelConnect,
  connectServer,
  dismissConnect,
  openPage,
  opensBrowserOnHost,
  reopenConnect,
  setServerOn,
  type AgentChoice,
} from './actions'
import { AgentsDialog, UninstallDialog } from './dialogs'
import { useSignOut } from './sign-out'
import { useConnectFlow, useConnection } from './hooks'
import { AgentPicker } from './install'
import { oauthFlow } from './model'
import { onSignInRequest, signInRequested, takeSignInRequest } from './sign-in-request'

/** Copies `text`; the button says so for a moment. */
function CopyButton({ text, label }: { text: string; label: string }) {
  const { t } = useTranslation('marketplace')
  const [copied, setCopied] = useState(false)
  return (
    <Button
      size="sm"
      variant="secondary"
      onClick={() => {
        void copyOrTell(text, () => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }}
    >
      {copied ? t('connect.copied') : label}
    </Button>
  )
}

/**
 * The Connect popover: the agents to give the server to, when it is not kept yet, then the wait
 * for the sign-in, a browser page or a code to enter, then why it failed with Retry. It closes
 * once the Connect it started ends connected or is cancelled.
 */
function ConnectPanel({
  server,
  kept,
  onClose,
}: {
  server: CatalogServer | MarketServer
  kept: MarketServer | null
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const hostName = useHostName()
  const flow = useConnectFlow(server.id)
  const [agents, setAgents] = useState<AgentChoice>(() => kept?.agents ?? flow?.agents ?? 'all')
  const [reopening, setReopening] = useState(false)
  // Whether this popover has seen a Connect, so that its end closes it.
  const [seen, setSeen] = useState(flow !== null)
  useEffect(() => {
    if (seen && !flow) onClose()
  }, [seen, flow, onClose])

  const name = server.title
  const hostLabel = hostName(scope.hostId)
  const device = oauthFlow(server.spec) === 'device'
  const remoteBrowser = opensBrowserOnHost(scope, server.spec)
  const start = () => {
    setSeen(true)
    const targetAgents =
      kept?.agents ?? (flow?.phase === 'failed' ? (flow.agents ?? agents) : agents)
    void connectServer(scope, server, targetAgents)
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    start()
  }
  const cancel = () => void cancelConnect(scope, server.id, name)

  if (flow?.phase === 'waiting' && flow.start?.kind === 'browser') {
    const url = flow.start.url
    const onHost = opensBrowserOnHost(scope)
    const openedOnHost = flow.start.openedOnHost === true
    const handleReopen = async () => {
      setReopening(true)
      try {
        await reopenConnect(scope, server.id)
      } finally {
        setReopening(false)
      }
    }
    return (
      <div className="k-mkt-connect" role="status">
        <b>{t('connect.title', { name })}</b>
        <span className="k-mkt-connect__wait">
          <RingSpinner aria-hidden className="size-3.5" />
          {onHost
            ? t('connect.browserWaitingOnHost', { host: hostLabel })
            : t('connect.browserWaiting')}
        </span>
        <small>
          {!onHost
            ? t('connect.browserHint')
            : openedOnHost
              ? t('connect.browserHintOnHost', { host: hostLabel })
              : t('connect.browserFallbackOnHost', { host: hostLabel })}
        </small>
        <div className="k-mkt-connect__actions">
          {(!onHost || openedOnHost) && (
            <Button
              size="sm"
              variant="secondary"
              loading={reopening}
              onClick={() => void handleReopen()}
            >
              {t('connect.openAgain')}
            </Button>
          )}
          <CopyButton text={url} label={t('connect.copyLink')} />
          <Button size="sm" variant="ghost" onClick={cancel}>
            {t('common:actions.cancel')}
          </Button>
        </div>
      </div>
    )
  }
  if (flow?.phase === 'waiting' && flow.start?.kind === 'device') {
    const { userCode, verificationUri } = flow.start
    return (
      <div className="k-mkt-connect" role="status">
        <b>{t('connect.deviceTitle', { service: name })}</b>
        <code className="k-mkt-connect__code" data-selectable="">
          {userCode}
        </code>
        <div className="k-mkt-connect__actions">
          <Button
            size="sm"
            variant="primary"
            icon={<Icon icon={Link04Icon} size={14} />}
            onClick={() => {
              void copyOrTell(userCode)
              openPage(verificationUri)
            }}
          >
            {t('connect.stage.copyAndOpen', { service: name })}
          </Button>
          <CopyButton text={userCode} label={t('connect.copyCode')} />
        </div>
        <span className="k-mkt-connect__wait">
          <RingSpinner aria-hidden className="size-3.5" />
          {t('connect.deviceWaiting', { service: name })}
        </span>
        <div className="k-mkt-connect__actions">
          <Button size="sm" variant="ghost" onClick={cancel}>
            {t('common:actions.cancel')}
          </Button>
        </div>
      </div>
    )
  }
  if (flow?.phase === 'failed') {
    return (
      <div className="k-mkt-connect" role="alert">
        <b>{t('connect.title', { name })}</b>
        <span className="k-mkt-connect__error" data-selectable="">
          {t('connect.failed', { error: flow.error })}
        </span>
        <div className="k-mkt-connect__actions">
          <Button size="sm" icon={<Icon icon={RefreshIcon} size={14} />} onClick={start}>
            {t('common:actions.retry')}
          </Button>
          <Button size="sm" variant="ghost" onClick={onClose}>
            {t('common:actions.close')}
          </Button>
        </div>
      </div>
    )
  }
  return (
    <form className="k-mkt-install" onSubmit={submit}>
      {!kept && <McpRunPreview spec={server.spec} />}
      <b>{t('connect.title', { name })}</b>
      <span>
        {device
          ? t('connect.deviceNote', { service: name })
          : remoteBrowser
            ? t('connect.browserNoteOnHost', { service: name, host: hostLabel })
            : t('connect.browserNote', { service: name })}
      </span>
      {!kept && (
        <div className="k-mkt-install__field">
          <small>{t('install.useIn')}</small>
          <AgentPicker value={agents} onChange={setAgents} label={t('install.useIn')} />
        </div>
      )}
      <Button
        size="sm"
        type="submit"
        // A server that needs no sign-in is connected as soon as the host's event arrives.
        loading={flow?.phase === 'starting' || flow?.start?.kind === 'open'}
      >
        {t('connect.submit')}
      </Button>
    </form>
  )
}

/** The popover around a trigger, which forgets a failed Connect once it closes. */
function ConnectPopover({
  server,
  kept,
  open,
  setOpen,
  children,
}: {
  server: CatalogServer | MarketServer
  kept: MarketServer | null
  open: boolean
  setOpen: (open: boolean) => void
  children: ReactNode
}) {
  const scope = useHostScope()
  const close = () => {
    setOpen(false)
    dismissConnect(scope, server.id)
  }
  return (
    <span className="ui-as-anchor">
      {children}
      <Popover open={open} onClose={close} align="end" className="ui-as-menu k-mkt-install-pop">
        <ConnectPanel server={server} kept={kept} onClose={close} />
      </Popover>
    </span>
  )
}

/**
 * Why the last Connect failed, beside its button while the popover is closed: one that failed
 * after the popover went shows here, and opening it gives Retry.
 */
function ConnectFailure({ serverId }: { serverId: string }) {
  const { t } = useTranslation('marketplace')
  const flow = useConnectFlow(serverId)
  if (flow?.phase !== 'failed') return null
  const text = t('connect.failed', { error: flow.error })
  return (
    <span className="k-mkt-conn" data-state="error" title={text}>
      <span className="truncate">{text}</span>
    </span>
  )
}

/**
 * Connect for a server not kept yet, or for `kept` while it is signed out: in a row, or as the
 * listing's main button.
 */
export function ConnectButton({
  server,
  kept = null,
  big = false,
  label,
  variant,
}: {
  server: CatalogServer | MarketServer
  kept?: MarketServer | null
  big?: boolean
  label?: string
  variant?: 'primary' | 'secondary'
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  // A sign-in asked for elsewhere starts here, in the popover that shows its steps.
  const [open, setOpen] = useState(() => kept !== null && signInRequested(scope.hostId, server.id))
  const flow = useConnectFlow(server.id)
  const busy = flow !== null && flow.phase !== 'failed'
  useEffect(() => {
    if (!kept) return
    if (takeSignInRequest(scope.hostId, server.id)) void connectServer(scope, server, kept.agents)
    return onSignInRequest(scope.hostId, server.id, () => {
      if (!takeSignInRequest(scope.hostId, server.id)) return
      setOpen(true)
      void connectServer(scope, server, kept.agents)
    })
  }, [kept, scope, server])
  if (!kept) {
    const close = () => {
      setOpen(false)
      dismissConnect(scope, server.id)
    }
    return (
      <>
        <Button
          size={big ? 'md' : 'sm'}
          variant={variant ?? (big ? 'primary' : 'secondary')}
          onClick={() => setOpen(true)}
        >
          {busy ? t('row.connecting') : (label ?? t('row.connect'))}
        </Button>
        <McpConfirmation
          open={open}
          onOpenChange={(next) => (next ? setOpen(true) : close())}
          title={t('connect.title', { name: server.title })}
        >
          <div className="kettu-sd__body">
            <ConnectPanel server={server} kept={null} onClose={close} />
          </div>
        </McpConfirmation>
      </>
    )
  }
  return (
    <span className="k-mkt-row-end">
      {!open && <ConnectFailure serverId={server.id} />}
      <ConnectPopover server={server} kept={kept} open={open} setOpen={setOpen}>
        <Button
          size={big ? 'md' : 'sm'}
          variant={variant ?? (big ? 'primary' : 'secondary')}
          aria-label={t('row.action', { action: t('row.connect'), name: server.title })}
          aria-expanded={open}
          icon={busy ? <RingSpinner aria-hidden className="size-3.5" /> : undefined}
          onClick={() => setOpen(!open)}
        >
          {busy ? t('row.connecting') : (label ?? t('row.connect'))}
        </Button>
      </ConnectPopover>
    </span>
  )
}

/** A kept server's connection, in words and the tone of its state. */
export function ConnectionLabel({ connection }: { connection: MarketConnection | null }) {
  const { t } = useTranslation('marketplace')
  if (!connection) return null
  switch (connection.state) {
    case 'connected':
      return (
        <span className="k-mkt-conn" data-state="connected">
          <Icon icon={Tick02Icon} size={13} />
          {connection.account
            ? t('connection.connectedAs', { account: connection.account })
            : t('connection.connected')}
        </span>
      )
    case 'needs-reconnect':
      return (
        <span className="k-mkt-conn" data-state="attention" title={connection.reason}>
          {t('connection.needsReconnect')}
        </span>
      )
    case 'error':
      return (
        <span className="k-mkt-conn" data-state="error" title={connection.message}>
          {t('connection.error', { message: connection.message })}
        </span>
      )
    case 'disconnected':
      return (
        <span className="k-mkt-conn" data-state="off">
          {t('connection.disconnected')}
        </span>
      )
  }
}

/**
 * A kept OAuth server's controls: its state, Connect or Reconnect when it is not connected, its
 * switch, and a menu with Reconnect, Disconnect, Choose agents and Remove. `compact` leaves out
 * the state, which a row's line already says.
 */
export function ConnectionControls({
  server,
  compact = false,
  onRemoved,
}: {
  server: MarketServer
  compact?: boolean
  onRemoved?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const connection = useConnection(server.id)
  const flow = useConnectFlow(server.id)
  const [open, setOpen] = useState(false)
  const [dialog, setDialog] = useState<'agents' | 'remove' | null>(null)
  const busy = flow !== null && flow.phase !== 'failed'
  const connected = connection?.state === 'connected'
  const signOut = useSignOut(server, connected ? connection.account : null)
  const reconnect = () => {
    void connectServer(scope, server, server.agents)
    setOpen(true)
  }
  const close = (next: boolean) => {
    if (!next) setDialog(null)
  }
  return (
    <span className="k-mkt-row-end">
      {flow?.phase === 'failed' && !open ? (
        <ConnectFailure serverId={server.id} />
      ) : (
        !compact && <ConnectionLabel connection={connection} />
      )}
      <ConnectPopover server={server} kept={server} open={open} setOpen={setOpen}>
        {(busy || (connection && !connected)) && (
          <Button
            size="sm"
            variant="secondary"
            className={connection?.state === 'needs-reconnect' ? 'k-mkt-attention' : undefined}
            icon={busy ? <RingSpinner aria-hidden className="size-3.5" /> : undefined}
            aria-expanded={open}
            onClick={() => (busy ? setOpen(!open) : reconnect())}
          >
            {busy
              ? t('row.connecting')
              : connection?.state === 'disconnected'
                ? t('connection.connect')
                : t('connection.reconnect')}
          </Button>
        )}
      </ConnectPopover>
      <SettingSwitch
        label={t('listing.switch', { name: server.title })}
        checked={server.on}
        onChange={(on) => void setServerOn(scope, server.id, on)}
      />
      <Dropdown
        align="end"
        items={[
          {
            label: t('connection.reconnect'),
            icon: RefreshIcon,
            disabled: busy,
            onSelect: reconnect,
          },
          ...(connected
            ? [
                {
                  label: t('get.signOut.action'),
                  icon: Unlink04Icon,
                  onSelect: signOut.ask,
                },
              ]
            : []),
          {
            label: t('listing.chooseAgents'),
            icon: UserMultiple02Icon,
            onSelect: () => setDialog('agents'),
          },
          {
            label: t('connection.remove'),
            icon: Delete02Icon,
            danger: true,
            divider: true,
            onSelect: () => setDialog('remove'),
          },
        ]}
        trigger={({ open: menuOpen, toggle }) => (
          <button
            type="button"
            className="k-mkt-icon-btn"
            aria-label={t('listing.more', { name: server.title })}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={toggle}
          >
            <Icon icon={MoreHorizontalIcon} size={16} />
          </button>
        )}
      />
      <AgentsDialog server={server} open={dialog === 'agents'} onOpenChange={close} />
      <UninstallDialog
        server={server}
        oauth
        open={dialog === 'remove'}
        onOpenChange={close}
        onUninstalled={() => onRemoved?.()}
      />
      {signOut.dialog}
    </span>
  )
}
