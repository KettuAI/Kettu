// Streamlined install and post-install dialogs:
// - McpInstallDialog: shown only when a sign-in or input is needed (Who can use it, Install on,
//   optional inputs, and next-step notice), transitioning into waiting / ready states.
// - InstallReadyDialog: confirms connection/install with "Try it in a new session".
// - QuickAgentsHost: listens for "Change agents" clicks from one-click install toasts.

import { useEffect, useState, type FormEvent } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  ArrowDown01Icon,
  ComputerIcon,
  Link04Icon,
  Login02Icon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { specInputs, type CatalogServer, type MarketServer } from '@shared/marketplace'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { TextField } from '@renderer/components/affect/text-field'
import { Dialog } from '@renderer/components/ui/dialog'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useTextFieldLabels } from '@renderer/lib/text-field-labels'
import { menuAgents } from '@renderer/stores/agents'
import {
  hostScope,
  HostScopeContext,
  LOCAL_SCOPE,
  useHostScope,
  type HostScope,
} from '@renderer/stores/host-scope'
import { isAway, useOtherHosts } from '@renderer/stores/hosts'
import { openNewSession } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import {
  cancelConnect,
  connectServer,
  dismissConnect,
  installServer,
  openPage,
  opensBrowserOnHost,
  reopenConnect,
  type AgentChoice,
} from './actions'
import { AgentsDialog, SkillAgentsDialog } from './dialogs'
import { useConnection } from './hooks'
import { AgentPicker, InputLabel } from './install'
import { oauthFlow } from './model'
import { subscribeQuickAgents, type QuickAgentsTarget } from './quick-agents'

/** Mounted once inside MarketplacePage so toast actions can open the right Agents dialog. */
export function QuickAgentsHost() {
  const scope = useHostScope()
  const [target, setTarget] = useState<QuickAgentsTarget | null>(null)

  useEffect(() => subscribeQuickAgents(setTarget), [])

  const activeScope = target
    ? target.hostId === null
      ? LOCAL_SCOPE
      : hostScope(target.hostId)
    : scope
  const skill = activeScope.useSettingsStore((s) =>
    target?.kind === 'skill'
      ? (s.settings.marketplace.skills.find((item) => item.id === target.id) ?? null)
      : null,
  )
  const server = activeScope.useSettingsStore((s) =>
    target?.kind === 'mcp'
      ? (s.settings.marketplace.mcp.find((item) => item.id === target.id) ?? null)
      : null,
  )

  if (target?.kind === 'skill' && skill) {
    return (
      <HostScopeContext.Provider value={activeScope}>
        <SkillAgentsDialog
          skill={skill}
          open
          onOpenChange={(open) => {
            if (!open) setTarget(null)
          }}
        />
      </HostScopeContext.Provider>
    )
  }
  if (target?.kind === 'mcp' && server) {
    return (
      <HostScopeContext.Provider value={activeScope}>
        <AgentsDialog
          server={server}
          open
          onOpenChange={(open) => {
            if (!open) setTarget(null)
          }}
        />
      </HostScopeContext.Provider>
    )
  }
  return null
}

/** Extracts the hostname of a remote MCP server URL for plain-language sign-in copy. */
function hostOfUrl(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return null
  }
}

function CopyInlineButton({ text, label }: { text: string; label: string }) {
  const { t } = useTranslation('marketplace')
  const [copied, setCopied] = useState(false)
  return (
    <Button
      size="sm"
      variant="secondary"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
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
 * Unified install dialog for MCP servers that need sign-in or input values.
 * Handles:
 * 1) Choice of "All your agents" vs "Only some agents", target computer, and required inputs.
 * 2) Waiting for browser or device-code OAuth sign-in.
 * 3) Ready confirmation with "Try it in a new session".
 */
export function McpInstallDialog({
  server,
  open,
  onOpenChange,
  initialHostId,
}: {
  server: CatalogServer
  open: boolean
  onOpenChange: (open: boolean) => void
  initialHostId?: string | null
}) {
  return (
    <Dialog protected surface="install" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="k-mcp-dialog">
        {open && (
          <McpInstallBody
            server={server}
            initialHostId={initialHostId}
            onClose={() => onOpenChange(false)}
          />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}

function McpInstallBody({
  server,
  initialHostId,
  onClose,
}: {
  server: CatalogServer
  initialHostId?: string | null
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const currentScope = useHostScope()
  const fieldLabels = useTextFieldLabels()
  const others = useOtherHosts()
  const hostName = useHostName()

  const [targetHostId, setTargetHostId] = useState<string | null>(
    initialHostId !== undefined ? initialHostId : currentScope.hostId,
  )
  const targetScope: HostScope = targetHostId === null ? LOCAL_SCOPE : hostScope(targetHostId)

  const agentsList = targetScope.useAgentsStore(useShallow((s) => menuAgents(s.order, s.byId)))
  const [mode, setMode] = useState<'all' | 'some'>('all')
  const [pickedAgents, setPickedAgents] = useState<AgentChoice>('all')
  const [values, setValues] = useState<Record<string, string>>({})
  const [stage, setStage] = useState<'form' | 'oauth' | 'ready'>('form')
  const [reopening, setReopening] = useState(false)

  const oauth = oauthFlow(server.spec)
  const inputs = specInputs(server.spec)
  const flow = targetScope.useMarketplaceStore((s) => s.connecting[server.id] ?? null)
  const connection = targetScope.useMarketplaceStore((s) => s.connections?.[server.id] ?? null)
  const installing = targetScope.useMarketplaceStore((s) => s.busy.includes(`mcp:${server.id}`))

  const effectiveStage =
    stage === 'oauth' && !flow && connection?.state === 'connected' ? 'ready' : stage

  const allAgentsSummary = (() => {
    const names = agentsList.map((a) => a.name)
    if (names.length === 0) return t('redesign.install.allAgentsFallback')
    const formatted = new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
      names.slice(0, 4),
    )
    return t('redesign.install.allAgentsSub', { agents: formatted })
  })()

  const chosenAgents: AgentChoice = mode === 'all' ? 'all' : pickedAgents
  const missingInputs = inputs.some((input) => input.required && !values[input.name]?.trim())
  const remoteBrowser = oauth === 'browser' && opensBrowserOnHost(targetScope, server.spec)
  const targetHostLabel = hostName(targetHostId)

  const currentHostLabel =
    targetHostId === null
      ? isWeb
        ? hostName(null)
        : t('redesign.install.thisComputer', { host: hostName(null) })
      : hostName(targetHostId)

  const onlineOthers = others.filter((h) => !isAway(h.connection))
  const canPickHost = onlineOthers.length > 0

  const siteHost = server.spec.type === 'http' ? hostOfUrl(server.spec.url) : null

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (missingInputs) return
    if (oauth) {
      setStage('oauth')
      void connectServer(targetScope, server, chosenAgents)
      return
    }
    const trimmed = Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, value.trim()]),
    )
    const ok = await installServer(targetScope, server, chosenAgents, trimmed, {
      silentToast: true,
    })
    if (ok) setStage('ready')
  }

  const handleClose = () => {
    if (flow?.phase === 'failed') dismissConnect(targetScope, server.id)
    onClose()
  }

  if (effectiveStage === 'ready') {
    const account = connection?.state === 'connected' ? connection.account : null
    const hostLabel = hostName(targetHostId)
    return (
      <>
        <SettingsDialogHeader title="" />
        <SettingsDialogBody>
          <div className="mx-ready">
            <span className="mx-big-ok" aria-hidden="true">
              <Icon icon={Tick02Icon} size={22} />
            </span>
            <h2>{t('redesign.ready.title', { name: server.title })}</h2>
            <p>
              {account
                ? t('redesign.ready.signedInBody', { account, host: hostLabel })
                : t('redesign.ready.installedBody', { host: hostLabel })}
            </p>
          </div>
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <Button size="md" variant="ghost" onClick={handleClose}>
            {t('common:actions.done')}
          </Button>
          <Button
            size="md"
            variant="primary"
            onClick={() => {
              handleClose()
              openNewSession(null, null, false, targetHostId)
            }}
          >
            {t('redesign.ready.tryInSession')}
          </Button>
        </SettingsDialogFooter>
      </>
    )
  }

  if (effectiveStage === 'oauth') {
    const cancel = () => {
      void cancelConnect(targetScope, server.id, server.title)
      onClose()
    }
    const onHost = opensBrowserOnHost(targetScope)
    const openedOnHost = flow?.start?.kind === 'browser' && flow.start.openedOnHost === true
    const canReopen = !onHost || openedOnHost
    const handleReopen = async () => {
      setReopening(true)
      try {
        await reopenConnect(targetScope, server.id)
      } finally {
        setReopening(false)
      }
    }
    return (
      <>
        <SettingsDialogHeader title={t('install.title', { name: server.title })} />
        <SettingsDialogBody>
          {flow?.phase === 'waiting' && flow.start?.kind === 'browser' ? (
            <div className="k-mkt-connect" role="status">
              <span className="k-mkt-connect__wait">
                <span className="ui-as-spinner" aria-hidden="true" />
                {onHost
                  ? t('connect.browserWaitingOnHost', { host: targetHostLabel })
                  : t('connect.browserWaiting')}
              </span>
              <small>
                {!onHost
                  ? t('connect.browserHint')
                  : openedOnHost
                    ? t('connect.browserHintOnHost', { host: targetHostLabel })
                    : t('connect.browserFallbackOnHost', { host: targetHostLabel })}
              </small>
              <div className="k-mkt-connect__actions">
                <CopyInlineButton text={flow.start.url} label={t('connect.copyLink')} />
                {canReopen && (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={reopening}
                    onClick={() => void handleReopen()}
                  >
                    {t('redesign.install.openAgain')}
                  </Button>
                )}
              </div>
            </div>
          ) : flow?.phase === 'waiting' && flow.start?.kind === 'device' ? (
            <div className="k-mkt-connect" role="status">
              <b>{t('connect.deviceTitle', { service: server.title })}</b>
              <code className="k-mkt-connect__code" data-selectable="">
                {flow.start.userCode}
              </code>
              <div className="k-mkt-connect__actions">
                <CopyInlineButton text={flow.start.userCode} label={t('connect.copyCode')} />
                <Button
                  size="sm"
                  icon={<Icon icon={Link04Icon} size={14} />}
                  onClick={() =>
                    flow.start?.kind === 'device' && openPage(flow.start.verificationUri)
                  }
                >
                  {t('connect.openService', { service: server.title })}
                </Button>
              </div>
              <span className="k-mkt-connect__wait">
                <span className="ui-as-spinner" aria-hidden="true" />
                {t('connect.deviceWaiting', { service: server.title })}
              </span>
            </div>
          ) : flow?.phase === 'failed' ? (
            <div className="k-mkt-connect" role="alert">
              <span className="k-mkt-connect__error" data-selectable="">
                {t('connect.failed', { error: flow.error })}
              </span>
            </div>
          ) : (
            <div className="k-mkt-connect" role="status">
              <span className="k-mkt-connect__wait">
                <span className="ui-as-spinner" aria-hidden="true" />
                {t('row.connecting')}
              </span>
            </div>
          )}
        </SettingsDialogBody>
        <SettingsDialogFooter>
          {flow?.phase === 'failed' ? (
            <>
              <Button size="md" variant="ghost" onClick={handleClose}>
                {t('common:actions.close')}
              </Button>
              <Button
                size="md"
                variant="primary"
                icon={<Icon icon={RefreshIcon} size={14} />}
                onClick={() => void connectServer(targetScope, server, chosenAgents)}
              >
                {t('common:actions.retry')}
              </Button>
            </>
          ) : (
            <Button size="md" variant="ghost" onClick={cancel}>
              {t('common:actions.cancel')}
            </Button>
          )}
        </SettingsDialogFooter>
      </>
    )
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={t('install.title', { name: server.title })} />
      <SettingsDialogBody>
        <div className="mx-field">
          <span className="mx-field__label">{t('redesign.install.whoCanUse')}</span>
          <div role="radiogroup" aria-label={t('redesign.install.whoCanUse')}>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'all'}
              className="mx-opt"
              onClick={() => {
                setMode('all')
                setPickedAgents('all')
              }}
            >
              <span className="mx-radio" aria-hidden="true" />
              <span>
                <b>{t('redesign.install.allYourAgents')}</b>
                <small>{allAgentsSummary}</small>
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'some'}
              className="mx-opt"
              onClick={() => setMode('some')}
            >
              <span className="mx-radio" aria-hidden="true" />
              <span>
                <b>{t('redesign.install.onlySomeAgents')}</b>
                <small>{t('redesign.install.onlySomeAgentsSub')}</small>
              </span>
            </button>
          </div>
          {mode === 'some' && (
            <div className="mx-field">
              <HostScopeContext.Provider value={targetScope}>
                <AgentPicker
                  value={pickedAgents}
                  onChange={setPickedAgents}
                  label={t('redesign.install.whoCanUse')}
                />
              </HostScopeContext.Provider>
            </div>
          )}
        </div>

        <div className="mx-field">
          <span className="mx-field__label">{t('redesign.install.installOn')}</span>
          {canPickHost ? (
            <Dropdown
              align="start"
              items={[
                {
                  label: isWeb
                    ? hostName(null)
                    : t('redesign.install.thisComputer', { host: hostName(null) }),
                  icon: ComputerIcon,
                  checked: targetHostId === null,
                  onSelect: () => setTargetHostId(null),
                },
                ...onlineOthers.map((host) => ({
                  label: host.name,
                  icon: ComputerIcon,
                  checked: targetHostId === host.id,
                  onSelect: () => setTargetHostId(host.id),
                })),
              ]}
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="mx-sel"
                  aria-expanded={open}
                  aria-haspopup="menu"
                  onClick={toggle}
                >
                  <span className="mx-sel__main">
                    <Icon icon={ComputerIcon} size={15} />
                    <span>{currentHostLabel}</span>
                  </span>
                  <Icon icon={ArrowDown01Icon} size={14} />
                </button>
              )}
            />
          ) : (
            <div className="mx-sel">
              <span className="mx-sel__main">
                <Icon icon={ComputerIcon} size={15} />
                <span>{currentHostLabel}</span>
              </span>
            </div>
          )}
        </div>

        {inputs.length > 0 && (
          <div className="mx-field">
            {inputs.map((input, i) => (
              <TextField
                key={input.name}
                size="sm"
                type={input.secret ? 'password' : 'text'}
                labels={fieldLabels}
                autoFocus={i === 0}
                autoComplete="off"
                spellCheck={false}
                prefix={input.prefix}
                label={
                  <InputLabel name={input.name} title={input.title} required={input.required} />
                }
                hint={
                  input.description ||
                  (input.secret ? t('install.secretHint') : t('install.valueHint'))
                }
                value={values[input.name] ?? ''}
                onChange={(event) =>
                  setValues((prev) => ({ ...prev, [input.name]: event.target.value }))
                }
              />
            ))}
          </div>
        )}

        {oauth && (
          <div className="mx-info">
            <Icon icon={Login02Icon} size={15} />
            <span>
              {oauth === 'device'
                ? t('connect.deviceNote', { service: server.title })
                : remoteBrowser
                  ? siteHost
                    ? t('redesign.install.oauthBrowserNextOnHost', {
                        host: siteHost,
                        computer: targetHostLabel,
                      })
                    : t('connect.browserNoteOnHost', {
                        service: server.title,
                        host: targetHostLabel,
                      })
                  : siteHost
                    ? t('redesign.install.oauthBrowserNext', { host: siteHost })
                    : t('connect.browserNote', { service: server.title })}
            </span>
          </div>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <Button size="md" variant="ghost" onClick={handleClose}>
          {t('common:actions.cancel')}
        </Button>
        <Button
          size="md"
          variant="primary"
          type="submit"
          loading={installing}
          disabled={missingInputs}
        >
          {oauth ? t('redesign.install.continueTo', { name: server.title }) : t('row.install')}
        </Button>
      </SettingsDialogFooter>
    </form>
  )
}

/** Shows the ready dialog for a server that finished connecting outside McpInstallDialog. */
export function InstallReadyDialog({
  server,
  open,
  onOpenChange,
}: {
  server: MarketServer | CatalogServer
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const hostName = useHostName()
  const connection = useConnection(server.id)
  const account = connection?.state === 'connected' ? connection.account : null
  return (
    <Dialog protected surface="install" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="k-mcp-dialog">
        <SettingsDialogHeader title="" />
        <SettingsDialogBody>
          <div className="mx-ready">
            <span className="mx-big-ok" aria-hidden="true">
              <Icon icon={Tick02Icon} size={22} />
            </span>
            <h2>{t('redesign.ready.title', { name: server.title })}</h2>
            <p>
              {account
                ? t('redesign.ready.signedInBody', { account, host: hostName(scope.hostId) })
                : t('redesign.ready.installedBody', { host: hostName(scope.hostId) })}
            </p>
          </div>
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <Button size="md" variant="ghost" onClick={() => onOpenChange(false)}>
            {t('common:actions.done')}
          </Button>
          <Button
            size="md"
            variant="primary"
            onClick={() => {
              onOpenChange(false)
              openNewSession(null, null, false, scope.hostId)
            }}
          >
            {t('redesign.ready.tryInSession')}
          </Button>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}
