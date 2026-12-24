// Centered Marketplace install sheets:
// - McpInstallDialog: opened only when sign-in or input values are required.
//   Sign-in flows through Confirm -> Code/Browser waiting panel -> Ready (with "Try it").
//   Key/input flows render service-named fields, inline validation with cause, and agent cards
//   for the chosen computer.
// - InstallReadyDialog: standalone Ready confirmation with "Try it" prompt.
// - QuickAgentsHost: handles "Change agents" clicks from one-click install toasts.

import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import {
  Alert02Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  Copy01Icon,
  Globe02Icon,
  InformationCircleIcon,
  Key01Icon,
  Login02Icon,
  Message01Icon,
  RefreshIcon,
  SourceCodeIcon,
  Tick02Icon,
  ViewIcon,
  ViewOffSlashIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CatalogServer, MarketServer } from '@shared/marketplace'
import { formatCatalogPublisher } from '@shared/marketplace-discover'
import {
  cleanItemCopy,
  extractHelpLink,
  formatCountdown,
  formatServiceInputLabel,
  groupMcpInputs,
  stripUrlScheme,
  urlHost,
} from '@shared/marketplace-item'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Dialog } from '@renderer/components/ui/dialog'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'
import { SettingsDialogContent } from '@renderer/features/settings/settings-dialog'
import { errorMessage, host, sessionHost } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useTextFieldLabels } from '@renderer/lib/text-field-labels'
import { agentName } from '@renderer/stores/agents'
import {
  hostScope,
  HostScopeContext,
  LOCAL_SCOPE,
  useHostScope,
  type HostScope,
} from '@renderer/stores/host-scope'
import { useThreadsStore } from '@renderer/stores/threads'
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
import { AgentPicker, MoreOptions } from './install'
import {
  resolveMcpInstallEffectiveStage,
  resolveMcpInstallOAuthView,
  type McpInstallStage,
} from './install-dialog-state'
import { mcpExamplePrompts } from './item-page-model'
import { Group, Line } from './plugin-install'
import { PromptRow } from './item-page-parts'
import { oauthFlow } from './model'
import { useMarketplaceScopeInfo } from './multi-host'
import { subscribeQuickAgents, type QuickAgentsTarget } from './quick-agents'
import { serverSubject } from './tile-art'
import { ItemTile } from './tiles'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'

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

function CopyCodeButton({ text, label }: { text: string; label: string }) {
  const { t } = useTranslation('marketplace')
  const [copied, setCopied] = useState(false)
  return (
    <Button
      size="sm"
      variant="secondary"
      icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />}
      onClick={() => {
        void copyOrTell(text, () => {
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1500)
        })
      }}
    >
      {copied ? t('connect.copied') : label}
    </Button>
  )
}

function SheetHeader({
  server,
  hostLabel,
  onClose,
}: {
  server: CatalogServer
  hostLabel?: string | null
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const subtitle = [
    server.publisher ? formatCatalogPublisher(server.publisher) : null,
    t('kind.mcp'),
    server.version || null,
    hostLabel || null,
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <header className="mx-sheet-head">
      <ItemTile subject={serverSubject(server)} />
      <div className="mx-sheet-head__text">
        <h2 className="mx-sheet-head__title">{t('install.title', { name: server.title })}</h2>
        {subtitle && <p className="mx-sheet-head__sub">{subtitle}</p>}
      </div>
      <button
        type="button"
        className="mx-sheet-head__close"
        aria-label={t('common:actions.close')}
        onClick={onClose}
      >
        <Icon icon={Cancel01Icon} size={16} />
      </button>
    </header>
  )
}

function DeviceExpiryLine({ service, expiresAt }: { service: string; expiresAt: number }) {
  const { t } = useTranslation('marketplace')
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setBeatInterval(() => setNow(Date.now()), 1000)
    return () => clearBeat(timer)
  }, [])
  const remaining = expiresAt - now
  return (
    <span className="mx-codepanel__wait">
      <RingSpinner aria-hidden className="size-3.5" />
      <span>
        {remaining > 0
          ? t('installSheet.waitingExpires', { service, time: formatCountdown(remaining) })
          : t('installSheet.waitingExpired')}
      </span>
    </span>
  )
}

/**
 * When a server just added works: new sessions have it at once; an open session gets it once it
 * attaches again, which Use now does between turns.
 */
function WhenItWorks({ serverName, hostId }: { serverName: string; hostId: string | null }) {
  const { t } = useTranslation('marketplace')
  const replicas = useThreadsStore((s) => s.replicas)
  const [used, setUsed] = useState<readonly string[]>([])
  const open = Object.entries(replicas).flatMap(([sessionId, replica]) => {
    const session = replica.state?.session
    if (!session || sessionHost(sessionId) !== hostId) return []
    if (!(session.mcpChanged ?? []).includes(serverName)) return []
    return [{ sessionId, title: session.title, agentId: session.agentId }]
  })
  const applyNow = (sessionId: string, title: string) => {
    host('sessions.applyMcp', { sessionId })
      .then(() => setUsed((ids) => [...ids, sessionId]))
      .catch((error: unknown) =>
        toast(t('get.ready.useNowFailed', { name: title, error: errorMessage(error) }), undefined, {
          tone: 'warning',
        }),
      )
  }
  return (
    <div className="mx-install-done__try">
      <Group heading={t('get.ready.whenTitle')}>
        <Line
          icon={Tick02Icon}
          title={t('get.ready.newSessions')}
          note={t('get.ready.newSessionsReady')}
          end={<span className="mx-pill">{t('get.ready.readyTag')}</span>}
        />
        {open.map(({ sessionId, title, agentId }) => {
          const name = title ?? t('get.ready.newSessions')
          return (
            <Line
              key={sessionId}
              icon={Message01Icon}
              title={name}
              note={t('get.ready.openSessionNote', { agent: agentName(agentId, hostId) })}
              end={
                used.includes(sessionId) ? (
                  <span className="mx-pill">{t('get.ready.usedNow')}</span>
                ) : (
                  <Button size="sm" variant="secondary" onClick={() => applyNow(sessionId, name)}>
                    {t('get.ready.useNow')}
                  </Button>
                )
              }
            />
          )
        })}
      </Group>
    </div>
  )
}

function ReadySheetView({
  server,
  account,
  agents,
  targetHostId,
  onClose,
}: {
  server: CatalogServer | MarketServer
  account: string | null
  agents: AgentChoice
  targetHostId: string | null
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common', 'bots'])
  const { forBot } = useHostScope()
  const prompts = mcpExamplePrompts(server.id, server.title, t)
  const samplePrompt = prompts[0] ?? null
  const agentsText =
    agents === 'all'
      ? null
      : new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
          agents.map((id) => agentName(id, targetHostId)),
        )
  const bodyText = forBot
    ? t('bots:tools.onlyFor', { name: forBot.name })
    : account
      ? agentsText
        ? t('installSheet.readySignedInSome', { account, agents: agentsText })
        : t('installSheet.readySignedInAll', { account })
      : agentsText
        ? t('installSheet.readyInstalledSome', { agents: agentsText })
        : t('installSheet.readyInstalledAll')

  return (
    <>
      <div className="mx-install-done">
        <div className="mx-install-done__tile">
          <ItemTile
            subject={serverSubject({
              id: server.id,
              name: server.title,
              brand: 'brand' in server ? server.brand : null,
              spec: server.spec,
              official: 'official' in server ? server.official : false,
            })}
            size="big"
          />
          <span className="mx-install-done__ok" aria-hidden="true">
            <Icon icon={Tick02Icon} size={13} />
          </span>
        </div>
        <h2>{t('redesign.ready.title', { name: server.title })}</h2>
        <p>{bodyText}</p>
      </div>
      {!forBot && <WhenItWorks serverName={server.title} hostId={targetHostId} />}
      {samplePrompt && !forBot && (
        <div className="mx-install-done__try">
          <div className="mx-sheet-lbl">
            <span>{t('itemPage.tryIt')}</span>
          </div>
          <PromptRow prompt={samplePrompt} />
        </div>
      )}
      <div className="mx-sheet-foot">
        <span className="mx-sheet-foot__note" />
        <div className="mx-sheet-foot__acts">
          <Button size="md" variant="ghost" onClick={onClose}>
            {t('common:actions.done')}
          </Button>
          {!forBot && (
            <Button
              size="md"
              variant="primary"
              onClick={() => {
                onClose()
                openNewSession(null, null, false, targetHostId)
              }}
            >
              {t('redesign.ready.tryInSession')}
            </Button>
          )}
        </div>
      </div>
    </>
  )
}

/**
 * Centered install sheet for MCP servers that require sign-in or input values.
 * Sign-in flows through confirm -> code/browser waiting -> ready; key/input flows validate
 * inline with causes under missing required fields. Installs onto the chosen computer.
 */
export function McpInstallDialog({
  server,
  open,
  onOpenChange,
  initialHostIds,
}: {
  server: CatalogServer
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The target computer when the sheet opens; absent means the chosen computer on the page. */
  initialHostIds?: readonly (string | null)[]
}) {
  return (
    <Dialog protected surface="install" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="mx-sheet-dialog">
        {open && (
          <McpInstallBody
            server={server}
            initialHostIds={initialHostIds}
            onClose={() => onOpenChange(false)}
          />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}

function McpInstallBody({
  server,
  initialHostIds,
  onClose,
}: {
  server: CatalogServer
  initialHostIds?: readonly (string | null)[]
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const currentScope = useHostScope()
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const fieldLabels = useTextFieldLabels()
  const hostName = useHostName()
  const idPrefix = useId()
  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({})

  const targetHostId = initialHostIds?.length ? (initialHostIds[0] ?? null) : currentScope.hostId
  const targetScope: HostScope = currentScope.forBot
    ? currentScope
    : targetHostId === null
      ? LOCAL_SCOPE
      : hostScope(targetHostId)

  const [agents, setAgents] = useState<AgentChoice>('all')
  const [values, setValues] = useState<Record<string, string>>({})
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [stage, setStage] = useState<McpInstallStage>('form')
  const [reopening, setReopening] = useState(false)

  const oauth = oauthFlow(server.spec)
  const { main, more } = groupMcpInputs(server.id, server.spec)
  const flow = targetScope.useMarketplaceStore((s) => s.connecting[server.id] ?? null)
  const connection = targetScope.useMarketplaceStore((s) => s.connections?.[server.id] ?? null)
  const installing = targetScope.useMarketplaceStore((s) => s.busy.includes(`mcp:${server.id}`))

  const effectiveStage = resolveMcpInstallEffectiveStage({
    stage,
    signIn: null,
    signInReady: false,
    flow,
    connection,
  })

  const remoteBrowser = oauth === 'browser' && opensBrowserOnHost(targetScope, server.spec)
  const targetHostLabel = hostName(targetHostId)
  const headerHostLabel = hasMultipleComputers || targetHostId !== null ? targetHostLabel : null
  const siteHost = server.spec.type === 'http' ? urlHost(server.spec.url) : null

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const nextErrors: Record<string, string> = {}
    let firstMissing: string | null = null
    for (const input of main) {
      if (input.required && !values[input.name]?.trim()) {
        const label = formatServiceInputLabel(server.title, input)
        nextErrors[input.name] = t('installSheet.requiredError', {
          label,
          service: server.title,
        })
        if (!firstMissing) firstMissing = input.name
      }
    }
    if (firstMissing) {
      setFieldErrors(nextErrors)
      inputRefs.current[firstMissing]?.focus()
      return
    }
    setFieldErrors({})

    if (oauth) {
      setStage('oauth')
      void connectServer(targetScope, server, agents)
      return
    }
    const trimmed = Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, value.trim()]),
    )
    const ok = await installServer(targetScope, server, agents, trimmed, {
      silentToast: true,
    })
    if (ok) setStage('ready')
  }

  // Closing leaves no half-made sign-in behind on the computer it was waiting on.
  const handleClose = () => {
    if (flow?.phase === 'failed') dismissConnect(targetScope, server.id)
    onClose()
  }

  const cancelOAuth = () => {
    void cancelConnect(targetScope, server.id, server.title)
    onClose()
  }

  if (effectiveStage === 'ready') {
    const account = connection?.state === 'connected' ? connection.account : null
    return (
      <ReadySheetView
        server={server}
        account={account}
        agents={agents}
        targetHostId={targetHostId}
        onClose={handleClose}
      />
    )
  }

  if (effectiveStage === 'oauth') {
    const oauthView = resolveMcpInstallOAuthView(flow)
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
        <SheetHeader
          server={server}
          hostLabel={headerHostLabel}
          onClose={flow?.phase === 'failed' ? handleClose : cancelOAuth}
        />
        <div className="mx-sheet-body">
          {oauthView === 'device' && flow?.start?.kind === 'device' ? (
            <div className="mx-codepanel" role="status">
              <span className="mx-codepanel__lbl">
                {t('installSheet.enterCodeAt')} <b>{stripUrlScheme(flow.start.verificationUri)}</b>
              </span>
              <code className="mx-codepanel__code" data-selectable="">
                {flow.start.userCode}
              </code>
              <div className="mx-codepanel__acts">
                <Button
                  size="sm"
                  variant="primary"
                  icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
                  onClick={() => {
                    if (flow.start?.kind !== 'device') return
                    void copyOrTell(flow.start.userCode)
                    openPage(flow.start.verificationUri)
                  }}
                >
                  {t('connect.stage.copyAndOpen', { service: server.title })}
                </Button>
                <CopyCodeButton text={flow.start.userCode} label={t('connect.copyCode')} />
              </div>
              <DeviceExpiryLine service={server.title} expiresAt={flow.start.expiresAt} />
            </div>
          ) : oauthView === 'browser' && flow?.start?.kind === 'browser' ? (
            <div className="mx-codepanel" role="status">
              <span className="mx-codepanel__wait">
                <RingSpinner aria-hidden className="size-3.5" />
                <span>
                  {onHost
                    ? t('connect.browserWaitingOnHost', { host: targetHostLabel })
                    : t('connect.browserWaiting')}
                </span>
              </span>
              <span className="mx-codepanel__lbl">
                {!onHost
                  ? t('connect.browserHint')
                  : openedOnHost
                    ? t('connect.browserHintOnHost', { host: targetHostLabel })
                    : t('connect.browserFallbackOnHost', { host: targetHostLabel })}
              </span>
              <div className="mx-codepanel__acts">
                <CopyCodeButton text={flow.start.url} label={t('connect.copyLink')} />
                {canReopen && (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
                    loading={reopening}
                    onClick={() => void handleReopen()}
                  >
                    {t('redesign.install.openAgain')}
                  </Button>
                )}
              </div>
            </div>
          ) : oauthView === 'failed' && flow?.phase === 'failed' ? (
            <div className="mx-errbox" role="alert">
              <span className="mx-errbox__ic" aria-hidden="true">
                <Icon icon={Alert02Icon} size={16} />
              </span>
              <div className="mx-errbox__body">
                <b>{t('installSheet.signInFailedTitle', { name: server.title })}</b>
                <p data-selectable="">{flow.error}</p>
              </div>
            </div>
          ) : (
            <div className="mx-codepanel" role="status">
              <span className="mx-codepanel__wait">
                <RingSpinner aria-hidden className="size-3.5" />
                <span>{t('row.connecting')}</span>
              </span>
            </div>
          )}
        </div>
        <div className="mx-sheet-foot">
          <span className="mx-sheet-foot__note">
            <Icon icon={InformationCircleIcon} size={14} />
            <span>{t('installSheet.kettuKeepsSignIn')}</span>
          </span>
          <div className="mx-sheet-foot__acts">
            {oauthView === 'failed' && flow?.phase === 'failed' ? (
              <>
                <Button size="md" variant="ghost" onClick={handleClose}>
                  {t('common:actions.close')}
                </Button>
                <Button
                  size="md"
                  variant="primary"
                  icon={<Icon icon={RefreshIcon} size={14} />}
                  onClick={() => void connectServer(targetScope, server, agents)}
                >
                  {t('common:actions.retry')}
                </Button>
              </>
            ) : (
              <Button size="md" variant="ghost" onClick={cancelOAuth}>
                {t('common:actions.cancel')}
              </Button>
            )}
          </div>
        </div>
      </>
    )
  }

  const deviceVerifyHint =
    server.id === 'io.github.github/github-mcp-server' ? 'github.com/login/device' : null

  const field = (input: (typeof main)[number], autoFocus: boolean) => {
    const inputId = `${idPrefix}-${input.name}`
    const label = formatServiceInputLabel(server.title, input)
    const errorText = fieldErrors[input.name] ?? null
    const isShown = Boolean(revealed[input.name])
    const helpLink = extractHelpLink(input.description, input.secret ? server.website : null)
    const cleanedDesc = cleanItemCopy(
      input.description?.replace(/https:\/\/[^\s<>)"'`]+/gi, '').trim(),
    )
    const linkText = helpLink
      ? t(/token/i.test(label) ? 'installSheet.createTokenAt' : 'installSheet.getKeyAt', {
          host: helpLink.host,
        })
      : null

    return (
      <div key={input.name} className="mx-sheet-sec">
        <label className="mx-sheet-lbl" htmlFor={inputId}>
          <span>
            {label}
            {!input.required && (
              <span className="mx-sheet-lbl__opt"> · {t('installSheet.optionalTag')}</span>
            )}
          </span>
        </label>
        <div className="mx-key-input" data-error={errorText ? '' : undefined}>
          {input.prefix && <span className="mx-key-input__prefix">{input.prefix}</span>}
          <input
            ref={(el) => {
              inputRefs.current[input.name] = el
            }}
            id={inputId}
            type={input.secret && !isShown ? 'password' : 'text'}
            autoFocus={autoFocus}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={errorText ? true : undefined}
            placeholder={t(
              input.secret ? 'installSheet.placeholderSecret' : 'installSheet.placeholderValue',
              { label },
            )}
            value={values[input.name] ?? ''}
            onChange={(event) => {
              const nextVal = event.target.value
              setValues((prev) => ({ ...prev, [input.name]: nextVal }))
              if (fieldErrors[input.name] && nextVal.trim()) {
                setFieldErrors((prev) => {
                  const rest = { ...prev }
                  delete rest[input.name]
                  return rest
                })
              }
            }}
          />
          {input.secret && (
            <button
              type="button"
              className="mx-key-input__eye"
              aria-label={isShown ? fieldLabels.hidePassword : fieldLabels.showPassword}
              onClick={() => setRevealed((prev) => ({ ...prev, [input.name]: !prev[input.name] }))}
            >
              <Icon icon={isShown ? ViewOffSlashIcon : ViewIcon} size={15} />
            </button>
          )}
        </div>
        {errorText && (
          <p className="mx-field-err" role="alert">
            <Icon icon={Alert02Icon} size={13} />
            <span>{errorText}</span>
          </p>
        )}
        {(cleanedDesc || helpLink) && (
          <p className="mx-field-help">
            {cleanedDesc && <span>{cleanedDesc} </span>}
            {helpLink && linkText && (
              <a href={helpLink.url} target="_blank" rel="noreferrer">
                <span>{linkText}</span>
                <Icon icon={ArrowUpRight01Icon} size={12} />
              </a>
            )}
          </p>
        )}
      </div>
    )
  }

  return (
    <form onSubmit={(event) => void submit(event)} noValidate>
      <SheetHeader server={server} hostLabel={headerHostLabel} onClose={handleClose} />
      <div className="mx-sheet-body">
        {oauth ? (
          <div className="mx-sheet-sec">
            <div className="mx-sheet-lbl">
              <span>{t('installSheet.whatHappensNext')}</span>
            </div>
            <div className="mx-sheet-list">
              <div className="mx-sheet-li">
                <span className="mx-sheet-li__ic" aria-hidden="true">
                  <Icon icon={Login02Icon} size={15} />
                </span>
                <div>
                  <div className="mx-sheet-li__t">
                    {oauth === 'device'
                      ? t('installSheet.deviceStepTitle', { name: server.title })
                      : t('installSheet.browserStepTitle', { name: server.title })}
                  </div>
                  <div className="mx-sheet-li__s">
                    {oauth === 'device'
                      ? deviceVerifyHint
                        ? t('installSheet.deviceStepDetail', { url: deviceVerifyHint })
                        : t('installSheet.deviceStepDetailGeneric')
                      : remoteBrowser
                        ? t('installSheet.browserStepDetailOnHost', {
                            host: siteHost ?? server.title,
                            computer: targetHostLabel,
                          })
                        : t('installSheet.browserStepDetail', {
                            host: siteHost ?? server.title,
                          })}
                  </div>
                </div>
              </div>
              <div className="mx-sheet-li">
                <span className="mx-sheet-li__ic" aria-hidden="true">
                  <Icon icon={Globe02Icon} size={15} />
                </span>
                <div>
                  <div className="mx-sheet-li__t">
                    {t('installSheet.remoteThroughKettu', { name: server.title })}
                  </div>
                  <div className="mx-sheet-li__s">{t('installSheet.remoteThroughKettuDetail')}</div>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="mx-sheet-list">
            <div className="mx-sheet-li">
              <span className="mx-sheet-li__ic" aria-hidden="true">
                <Icon icon={server.spec.type === 'http' ? Globe02Icon : SourceCodeIcon} size={15} />
              </span>
              <div>
                <div className="mx-sheet-li__t">
                  {server.spec.type === 'http'
                    ? t('installSheet.connectsToHost', { host: siteHost ?? server.spec.url })
                    : t('installSheet.localThroughKettu')}
                </div>
                <div
                  className={
                    server.spec.type === 'stdio'
                      ? 'mx-sheet-li__s mx-sheet-li__s--mono'
                      : 'mx-sheet-li__s'
                  }
                >
                  {server.spec.type === 'http'
                    ? t('installSheet.nothingRunsHere')
                    : [server.spec.command, ...server.spec.args].join(' ')}
                </div>
              </div>
            </div>
          </div>
        )}

        {main.map((input, idx) => field(input, idx === 0))}
        {more.length > 0 && <MoreOptions>{more.map((input) => field(input, false))}</MoreOptions>}

        {!targetScope.forBot && (
          <HostScopeContext.Provider value={targetScope}>
            <AgentPicker
              value={agents}
              onChange={setAgents}
              label={t('redesign.install.whoCanUse')}
              showHeader
            />
          </HostScopeContext.Provider>
        )}
      </div>

      <div className="mx-sheet-foot">
        <span className="mx-sheet-foot__note">
          <Icon icon={oauth ? InformationCircleIcon : Key01Icon} size={14} />
          <span>
            {oauth ? t('installSheet.nothingAddedUntilSignIn') : t('installSheet.keysGoToKeychain')}
          </span>
        </span>
        <div className="mx-sheet-foot__acts">
          <Button size="md" variant="ghost" onClick={handleClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button
            size="md"
            variant="primary"
            type="submit"
            loading={installing}
            iconRight={oauth ? <Icon icon={ArrowUpRight01Icon} size={14} /> : undefined}
          >
            {oauth ? t('get.verb.connect') : t('get.verb.install')}
          </Button>
        </div>
      </div>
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
  const scope = useHostScope()
  const connection = useConnection(server.id)
  const account = connection?.state === 'connected' ? connection.account : null
  const agents: AgentChoice = 'agents' in server ? server.agents : 'all'
  return (
    <Dialog protected surface="install" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="mx-sheet-dialog">
        {open && (
          <ReadySheetView
            server={server}
            account={account}
            agents={agents}
            targetHostId={scope.hostId}
            onClose={() => onOpenChange(false)}
          />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}
