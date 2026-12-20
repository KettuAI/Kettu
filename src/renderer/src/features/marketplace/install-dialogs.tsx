// Centered Marketplace install sheets:
// - McpInstallDialog: opened only when sign-in or input values are required.
//   Sign-in flows through Confirm -> Code/Browser waiting panel -> Ready (with "Try it").
//   Key/input flows render service-named fields, inline validation with cause, agent cards,
//   and hide "Install on" when only a single computer is paired.
// - InstallReadyDialog: standalone Ready confirmation with "Try it" prompt.
// - QuickAgentsHost: handles "Change agents" clicks from one-click install toasts.

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import {
  Alert02Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  Copy01Icon,
  Globe02Icon,
  InformationCircleIcon,
  Key01Icon,
  Login02Icon,
  RefreshIcon,
  SourceCodeIcon,
  Tick02Icon,
  ViewIcon,
  ViewOffSlashIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { specInputs, type CatalogServer, type MarketServer } from '@shared/marketplace'
import { formatCatalogPublisher } from '@shared/marketplace-discover'
import {
  cleanItemCopy,
  extractHelpLink,
  formatCountdown,
  formatServiceInputLabel,
  stripUrlScheme,
  urlHost,
} from '@shared/marketplace-item'
import { resolveComputerChoices, thingKey, type ComputerFacts } from '@shared/marketplace-computers'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Dialog } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { SettingsDialogContent } from '@renderer/features/settings/settings-dialog'
import { currentLocale } from '@renderer/lib/i18n'
import { useTextFieldLabels } from '@renderer/lib/text-field-labels'
import { agentName } from '@renderer/stores/agents'
import {
  hostScope,
  HostScopeContext,
  LOCAL_SCOPE,
  scopeOfHost,
  useHostScope,
  type HostScope,
} from '@renderer/stores/host-scope'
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
import { ComputerCard } from './computers'
import { AgentsDialog, SkillAgentsDialog } from './dialogs'
import { useConnection } from './hooks'
import { AgentPicker } from './install'
import {
  mcpInstallHostKey as hostKey,
  resolveMcpInstallAgents,
  resolveMcpInstallBatchReady,
  resolveMcpInstallEffectiveStage,
  resolveMcpInstallOAuthView,
  resolveMcpInstallSignInReady,
  resolveMcpInstallTargetHostId,
  type McpInstallReadySummary,
  type McpInstallSignInState,
  type McpInstallStage,
  type SignInOutcome,
} from './install-dialog-state'
import { usePickedComputers } from './computer-picks'
import { AgentsNote, SheetComputers } from './install-picker'
import { mcpExamplePrompts } from './item-page-model'
import { PromptRow } from './item-page-parts'
import { oauthFlow } from './model'
import {
  formatHostList,
  runBatchHostInstall,
  useComputerFacts,
  useMarketplaceScopeInfo,
  useMultiHostMcpStatus,
} from './multi-host'
import { subscribeQuickAgents, type QuickAgentsTarget } from './quick-agents'
import { serverSubject } from './tile-art'
import { ItemTile } from './tiles'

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
        void navigator.clipboard.writeText(text).then(() => {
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
  onClose,
  progress,
}: {
  server: CatalogServer
  onClose: () => void
  /** Replaces the line under the title, such as how far several sign-ins have come. */
  progress?: string
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const subtitle =
    progress ??
    [
      server.publisher ? formatCatalogPublisher(server.publisher) : null,
      t('kind.mcp'),
      server.version || null,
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
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const remaining = expiresAt - now
  return (
    <span className="mx-codepanel__wait">
      <span className="ui-as-spinner" aria-hidden="true" />
      <span>
        {remaining > 0
          ? t('installSheet.waitingExpires', { service, time: formatCountdown(remaining) })
          : t('installSheet.waitingExpired')}
      </span>
    </span>
  )
}

function ReadySheetView({
  server,
  account,
  agents,
  targetHostId,
  onClose,
  several,
}: {
  server: CatalogServer | MarketServer
  account: string | null
  agents: AgentChoice
  targetHostId: string | null
  onClose: () => void
  /** The names of the computers it is ready on, and of those it could not be put on. */
  several?: { ready: string[]; failed: string[] }
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const prompts = mcpExamplePrompts(server.id, server.title, t)
  const samplePrompt = prompts[0] ?? null
  const agentsText =
    agents === 'all'
      ? null
      : new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
          agents.map((id) => agentName(id, targetHostId)),
        )
  const bodyText = several
    ? t('computers.sheet.readyOn', { hosts: formatHostList(several.ready) })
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
        {several && several.failed.length > 0 && (
          <p className="mx-install-done__warn">
            {t('computers.sheet.notOn', { hosts: formatHostList(several.failed) })}
          </p>
        )}
      </div>
      {samplePrompt && (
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
        </div>
      </div>
    </>
  )
}

/** Signing in on several computers, one after another: who is done, who is up, who is next. */
function SignInSteps({
  computers,
  order,
  outcome,
  nowId,
  failed,
}: {
  computers: readonly ComputerFacts[]
  order: readonly (string | null)[]
  outcome: Record<string, SignInOutcome>
  nowId: string | null | undefined
  failed: boolean
}) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="mx-pcards" data-cols={order.length >= 3 ? '3' : undefined}>
      {order.map((id) => {
        const facts = computers.find((computer) => computer.id === id)
        if (!facts) return null
        const step =
          outcome[hostKey(id)] ?? (id === nowId ? (failed ? 'failed' : 'now') : ('next' as const))
        return (
          <ComputerCard
            key={hostKey(id)}
            facts={facts}
            picked={false}
            step={step}
            subtitle={t(`computers.step.${step}`)}
          />
        )
      })}
    </div>
  )
}

/**
 * Centered install sheet for MCP servers that require sign-in or input values.
 * Sign-in flows through confirm -> code/browser waiting -> ready; key/input flows validate
 * inline with causes under missing required fields. With several computers, the keys are typed
 * once and kept on each, and a sign-in is made on one computer after another.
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
  /** The computers picked when the sheet opens; absent means the one the page shows. */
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
  const fieldLabels = useTextFieldLabels()
  const hostName = useHostName()
  const idPrefix = useId()
  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({})

  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
  const computers = useComputerFacts()
  const status = useMultiHostMcpStatus(server.id, server.spec, isMultiHost)
  const choices = resolveComputerChoices(computers, {}, new Set(status.summary.installedHostIds))
  const { picked, toggle, pickAll, pickableCount } = usePickedComputers(choices, initialHostIds)
  // Where it goes: the computers picked, in the order shown; the one the page shows when only
  // one computer is on view.
  const ownHostId = initialHostIds?.length ? (initialHostIds[0] ?? null) : currentScope.hostId
  const targets: (string | null)[] = isMultiHost
    ? computers.map((computer) => computer.id).filter((id) => picked.has(id))
    : [ownHostId]

  const [chosenAgents, setAgents] = useState<AgentChoice>('all')
  const [values, setValues] = useState<Record<string, string>>({})
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [stage, setStage] = useState<McpInstallStage>('form')
  const [reopening, setReopening] = useState(false)
  // Pins the picked hosts while a multi-host batch install runs so hosts that finish first do
  // not shrink `targets` and flip the form back to single-host layout mid-flight.
  const [batchTargets, setBatchTargets] = useState<(string | null)[] | null>(null)
  // Pins the target host of a single-computer submit so marking it installed in multi-host mode
  // does not drop it from `targets` and flip `targetScope` back to LOCAL_SCOPE mid-install,
  // mid-OAuth, or on Ready.
  const [submittedHostId, setSubmittedHostId] = useState<string | null | undefined>(undefined)
  // Several computers: the order they sign in, and what became of each.
  const [signIn, setSignIn] = useState<McpInstallSignInState | null>(null)
  const started = useRef(new Set<string>())
  // What several computers installed at once came to, when no sign-in is involved.
  const [batchReady, setBatchReady] = useState<McpInstallReadySummary | null>(null)

  const installingMany = batchTargets !== null
  const activeTargets = batchTargets ?? targets
  const several = activeTargets.length > 1
  // Agent ids belong to one computer, so a choice only counts while one computer is picked.
  const agents: AgentChoice = resolveMcpInstallAgents({
    several,
    signIn,
    batchReady: batchReady !== null,
    installingMany,
    chosenAgents,
  })

  // Every computer settled: the ready sheet for those that signed in, or nothing left to show.
  const nowId = signIn?.order.find((id) => !signIn.outcome[hostKey(id)])
  const { ready: signInReady, nothingReady } = resolveMcpInstallSignInReady(signIn, hostName)
  const readyOn = signInReady ?? batchReady

  // The computer the sheet works with now: the next one to sign in, the succeeded ready host,
  // the pinned submit/batch target, or the first currently picked target.
  const targetHostId = resolveMcpInstallTargetHostId({
    signIn,
    nowId,
    submittedHostId,
    targets,
    batchTargets,
    readyHostId: readyOn ? readyOn.targetHostId : undefined,
  })
  const targetScope: HostScope = targetHostId === null ? LOCAL_SCOPE : hostScope(targetHostId)

  const oauth = oauthFlow(server.spec)
  const inputs = specInputs(server.spec)
  const flow = targetScope.useMarketplaceStore((s) => s.connecting[server.id] ?? null)
  const connection = targetScope.useMarketplaceStore((s) => s.connections?.[server.id] ?? null)
  const installingHere = targetScope.useMarketplaceStore((s) => s.busy.includes(`mcp:${server.id}`))
  const installing = installingHere || installingMany

  const effectiveStage = resolveMcpInstallEffectiveStage({
    stage,
    signIn,
    signInReady: signInReady !== null,
    flow,
    connection,
  })

  const remoteBrowser = oauth === 'browser' && opensBrowserOnHost(targetScope, server.spec)
  const targetHostLabel = hostName(targetHostId)
  const siteHost = server.spec.type === 'http' ? urlHost(server.spec.url) : null

  // One computer's sign-in under way: it ends done, or leaves a failure the sheet shows.
  const signInOn = useCallback(
    (id: string | null) => {
      const scope = scopeOfHost(id)
      void connectServer(scope, server, agents, { silentToast: true }).then((connected) => {
        if (!connected) return
        setSignIn((prev) =>
          prev && !prev.outcome[hostKey(id)]
            ? { ...prev, outcome: { ...prev.outcome, [hostKey(id)]: 'done' } }
            : prev,
        )
      })
    },
    [server, agents],
  )
  useEffect(() => {
    if (!signIn || nowId === undefined || started.current.has(hostKey(nowId))) return
    started.current.add(hostKey(nowId))
    signInOn(nowId)
  }, [signIn, nowId, signInOn])
  useEffect(() => {
    if (nothingReady) onClose()
  }, [nothingReady, onClose])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (installing) return
    const nextErrors: Record<string, string> = {}
    let firstMissing: string | null = null
    for (const input of inputs) {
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
    if (targets.length === 0) {
      setFormError(t('computers.sheet.pickOne'))
      return
    }
    setFormError(null)

    if (oauth) {
      setStage('oauth')
      if (several) setSignIn({ order: targets, outcome: {} })
      else {
        setSubmittedHostId(targetHostId)
        void connectServer(targetScope, server, agents)
      }
      return
    }
    const trimmed = Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, value.trim()]),
    )
    if (!several) {
      const submitted = targetHostId
      setSubmittedHostId(submitted)
      let ok = false
      try {
        ok = await installServer(targetScope, server, agents, trimmed, {
          silentToast: true,
        })
      } finally {
        if (!ok) setSubmittedHostId(undefined)
      }
      if (ok) setStage('ready')
      return
    }
    const batch = [...targets]
    setBatchTargets(batch)
    let results: Awaited<ReturnType<typeof runBatchHostInstall>>
    try {
      results = await runBatchHostInstall(
        server.title,
        targetHosts,
        batch,
        (scope, _host, fail) =>
          installServer(scope, server, 'all', trimmed, {
            silentToast: true,
            silentError: true,
            onError: fail,
          }),
        { key: thingKey('mcp', server.id), kind: 'mcp' },
        { silentToast: true },
      )
    } finally {
      setBatchTargets(null)
    }
    const nextBatchReady = resolveMcpInstallBatchReady(results)
    if (!nextBatchReady) {
      setFormError(
        t('computers.sheet.noneInstalled', {
          hosts: formatHostList(results.map((result) => result.hostName)),
          error: results.find((result) => result.error)?.error ?? '',
        }),
      )
      return
    }
    setBatchReady(nextBatchReady)
    setStage('ready')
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

  // Finishing later keeps the computers already signed in, says which they are, and closes.
  const finishLater = () => {
    if (nowId !== undefined) void cancelConnect(scopeOfHost(nowId), server.id, server.title)
    const ready = signIn?.order.filter((id) => signIn.outcome[hostKey(id)] === 'done') ?? []
    if (ready.length > 0) {
      toast(
        t('computers.toast.ready', {
          name: server.title,
          hosts: formatHostList(ready.map((id) => hostName(id))),
        }),
        undefined,
        { tone: 'success' },
      )
    }
    onClose()
  }

  // Skipping a computer lets its sign-in go and moves on to the next one.
  const skipNow = () => {
    if (nowId === undefined) return
    void cancelConnect(scopeOfHost(nowId), server.id, server.title)
    setSignIn((prev) =>
      prev ? { ...prev, outcome: { ...prev.outcome, [hostKey(nowId)]: 'skipped' } } : prev,
    )
  }

  if (effectiveStage === 'ready') {
    const account = connection?.state === 'connected' ? connection.account : null
    return (
      <ReadySheetView
        server={server}
        account={account}
        agents={agents}
        targetHostId={readyOn ? readyOn.targetHostId : targetHostId}
        several={readyOn ?? undefined}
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
          onClose={signIn ? finishLater : flow?.phase === 'failed' ? handleClose : cancelOAuth}
          progress={
            signIn
              ? t('computers.signIn.progress', {
                  count: signIn.order.length,
                  done: signIn.order.filter((id) => signIn.outcome[hostKey(id)]).length,
                })
              : undefined
          }
        />
        <div className="mx-sheet-body">
          {signIn && (
            <SignInSteps
              computers={computers}
              order={signIn.order}
              outcome={signIn.outcome}
              nowId={nowId}
              failed={flow?.phase === 'failed'}
            />
          )}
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
                    void navigator.clipboard.writeText(flow.start.userCode).catch(() => {})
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
                <span className="ui-as-spinner" aria-hidden="true" />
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
                <b>
                  {signIn
                    ? t('computers.signIn.failedOn', {
                        name: server.title,
                        computer: targetHostLabel,
                      })
                    : t('installSheet.signInFailedTitle', { name: server.title })}
                </b>
                <p data-selectable="">{flow.error}</p>
              </div>
            </div>
          ) : (
            <div className="mx-codepanel" role="status">
              <span className="mx-codepanel__wait">
                <span className="ui-as-spinner" aria-hidden="true" />
                <span>{t('row.connecting')}</span>
              </span>
            </div>
          )}
        </div>
        <div className="mx-sheet-foot">
          <span className="mx-sheet-foot__note">
            <Icon icon={InformationCircleIcon} size={14} />
            <span>{signIn ? t('computers.signIn.each') : t('installSheet.kettuKeepsSignIn')}</span>
          </span>
          <div className="mx-sheet-foot__acts">
            {signIn ? (
              <>
                <Button size="md" variant="ghost" onClick={skipNow}>
                  {t('computers.signIn.skip', { computer: targetHostLabel })}
                </Button>
                <Button size="md" variant="secondary" onClick={finishLater}>
                  {t('computers.signIn.finishLater')}
                </Button>
                {flow?.phase === 'failed' && (
                  <Button
                    size="md"
                    variant="primary"
                    icon={<Icon icon={RefreshIcon} size={14} />}
                    onClick={() => signInOn(targetHostId)}
                  >
                    {t('common:actions.retry')}
                  </Button>
                )}
              </>
            ) : oauthView === 'failed' && flow?.phase === 'failed' ? (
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

  return (
    <form onSubmit={(event) => void submit(event)} noValidate>
      <SheetHeader server={server} onClose={handleClose} />
      <div className="mx-sheet-body">
        {isMultiHost && (
          <SheetComputers
            computers={computers}
            choices={choices}
            picked={picked}
            pickableCount={pickableCount}
            onToggle={toggle}
            onPickAll={pickAll}
          />
        )}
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
                    {several
                      ? t('computers.sheet.signInEachTitle', { name: server.title })
                      : oauth === 'device'
                        ? t('installSheet.deviceStepTitle', { name: server.title })
                        : t('installSheet.browserStepTitle', { name: server.title })}
                  </div>
                  <div className="mx-sheet-li__s">
                    {several
                      ? oauth === 'device'
                        ? t('computers.sheet.signInEachDevice')
                        : t('computers.sheet.signInEachBrowser')
                      : oauth === 'device'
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
                    {several
                      ? t('computers.sheet.nothingRunsTitle')
                      : t('installSheet.remoteThroughKettu', { name: server.title })}
                  </div>
                  <div className="mx-sheet-li__s">
                    {several
                      ? t('computers.sheet.nothingRunsDetail', { name: server.title })
                      : t('installSheet.remoteThroughKettuDetail')}
                  </div>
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
                    : several
                      ? t('computers.sheet.runsOnEach')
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
                    ? several
                      ? t('computers.sheet.nothingRunsThese')
                      : t('installSheet.nothingRunsHere')
                    : [server.spec.command, ...server.spec.args].join(' ')}
                </div>
              </div>
            </div>
          </div>
        )}

        {inputs.map((input, idx) => {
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
                  autoFocus={idx === 0}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={errorText ? true : undefined}
                  placeholder={t(
                    input.secret
                      ? 'installSheet.placeholderSecret'
                      : 'installSheet.placeholderValue',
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
                    onClick={() =>
                      setRevealed((prev) => ({ ...prev, [input.name]: !prev[input.name] }))
                    }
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
        })}

        {several ? (
          !oauth && (
            <p className="mx-field-help">
              <span>{t('computers.sheet.keysEach')}</span>
            </p>
          )
        ) : (
          <HostScopeContext.Provider value={targetScope}>
            <AgentPicker
              value={agents}
              onChange={setAgents}
              label={t('redesign.install.whoCanUse')}
              showHeader
            />
          </HostScopeContext.Provider>
        )}

        {formError && (
          <div className="mx-errbox" role="alert">
            <span className="mx-errbox__ic" aria-hidden="true">
              <Icon icon={Alert02Icon} size={16} />
            </span>
            <div className="mx-errbox__body">
              <p data-selectable="">{formError}</p>
            </div>
          </div>
        )}
      </div>

      <div className="mx-sheet-foot">
        {several ? (
          <AgentsNote label={t('computers.sheet.allAgents')} max={3} />
        ) : (
          <span className="mx-sheet-foot__note">
            <Icon icon={oauth ? InformationCircleIcon : Key01Icon} size={14} />
            <span>
              {oauth
                ? t('installSheet.nothingAddedUntilSignIn')
                : t('installSheet.keysGoToKeychain')}
            </span>
          </span>
        )}
        <div className="mx-sheet-foot__acts">
          <Button size="md" variant="ghost" onClick={handleClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button
            size="md"
            variant="primary"
            type="submit"
            loading={installing}
            iconRight={oauth && !several ? <Icon icon={ArrowUpRight01Icon} size={14} /> : undefined}
          >
            {oauth
              ? several
                ? t('computers.sheet.continueMany', { count: activeTargets.length })
                : t('redesign.install.continueTo', { name: server.title })
              : several
                ? t('computers.picker.installOn', { count: activeTargets.length })
                : t('row.install')}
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
