import { useEffect, useMemo, useState } from 'react'
import {
  Alert02Icon,
  ComputerTerminal01Icon,
  Delete02Icon,
  Key01Icon,
  Login03Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { AgentAuthMethod } from '@shared/agent-host'
import { signsInWithKeyOnly } from '@shared/agents'
import { orderSignInMethods, resolveSignInRecovery } from '@shared/sign-in-recovery'
import type { AgentId } from '@shared/thread'
import { emitAppEvent, onAppEvent } from '@renderer/app/events'
import { AgentTile } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import { Spinner } from '@renderer/components/ui/spinner'
import { CopyButton } from '@renderer/features/git/branch-popover'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import {
  agentName,
  agentsOn,
  cancelAgentSignIn,
  clearAgentCredentials,
  openSignInPage,
  signInAgent,
  useAgentsStore,
  useSignInPage,
} from '@renderer/stores/agents'
import { hostWslDistroById, useHostPlatformsStore } from '@renderer/stores/host-platforms'

const NO_METHODS: AgentAuthMethod[] = []

/** The agent's sign-in methods, in place of a session that cannot start without them. */
export function SignIn({
  agentId,
  hostId,
  panel,
  onRetry,
}: {
  agentId: AgentId
  /** The host the agent is on, null for this computer. */
  hostId: string | null
  /** The side panel Sign in in terminal opens in; null before a No project session has a folder. */
  panel: string | null
  onRetry: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const agentStatus = useAgentsStore((s) => agentsOn(s, hostId).byId[agentId])
  const declared = agentStatus?.authMethods ?? NO_METHODS
  const modelProviders = usesModelProviders(agentStatus)
  const name = agentName(agentId, hostId)
  // An agent that signs in only with its key declares no method; its key is set on its page.
  const keyOnly = signsInWithKeyOnly(agentId)
  // A device, or this window on another host: an agent method that hands over no page opens its
  // browser on the computer the agent runs on.
  const remote = isWeb || hostId !== null
  const wsl = useHostPlatformsStore((s) => hostWslDistroById(s, hostId) !== null)
  const methods = useMemo<readonly AgentAuthMethod[]>(
    () =>
      keyOnly
        ? [
            {
              id: 'api-key',
              name: t('signIn.apiKey'),
              description: t('signIn.keyOnly', { agent: name }),
              type: 'env',
              envVars: [],
            },
          ]
        : orderSignInMethods(declared, { remote, wsl }),
    [keyOnly, declared, remote, wsl, name, t],
  )
  const [busy, setBusy] = useState<string | null>(null)
  const [clearing, setClearing] = useState(false)
  const [clearedTarget, setClearedTarget] = useState<string | null>(null)
  const [errorState, setErrorState] = useState<{ target: string; message: string } | null>(null)
  const targetKey = `${hostId ?? ''}\n${agentId}`
  const credentialsCleared = clearedTarget === targetKey
  const error = errorState?.target === targetKey ? errorState.message : null
  const setError = (message: string | null) =>
    setErrorState(message === null ? null : { target: targetKey, message })
  const page = useSignInPage(hostId, agentId)
  const listed = page === null ? methods : NO_METHODS
  const recovery = useMemo(
    () =>
      resolveSignInRecovery({
        status: agentStatus,
        methods,
        remote,
        canRunTerminal: panel !== null,
        keyOnly,
        modelProviders,
      }),
    [agentStatus, methods, remote, panel, keyOnly, modelProviders],
  )
  const hasDirectAgentMethods = listed.some(
    (method) => method.type === 'agent' && (!remote || method.delegated),
  )

  useEffect(
    () =>
      onAppEvent((event) => {
        if (
          event.kind === 'sign-in-finished' &&
          event.agentId === agentId &&
          event.hostId === hostId
        ) {
          onRetry()
        }
      }),
    [agentId, hostId, onRetry],
  )

  const authenticate = async (method: AgentAuthMethod) => {
    setBusy(method.id)
    setClearedTarget(null)
    setError(null)
    try {
      if (await signInAgent(hostId, agentId, method.id)) onRetry()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }

  const clearAndReSignIn = async () => {
    setClearing(true)
    setError(null)
    try {
      await clearAgentCredentials(hostId, agentId)
      setClearedTarget(targetKey)
      if (recovery.postClearAction.kind === 'authenticate') {
        await authenticate(recovery.postClearAction.method)
      } else if (recovery.postClearAction.kind === 'terminal' && panel !== null) {
        emitAppEvent({
          kind: 'sign-in-terminal',
          panel,
          command: recovery.postClearAction.command,
          agentId,
        })
      }
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setClearing(false)
    }
  }

  return (
    <ProtectedSurface surface="sign-in" elevated className="w-full">
      <Empty className="animate-in fade-in animation-duration-(--duration-slow)">
        <EmptyHeader>
          <EmptyMedia>
            <AgentTile agent={agentId} hostId={hostId} />
          </EmptyMedia>
          <EmptyTitle>
            {t(
              recovery.credentialExpired
                ? 'signIn.expiredTitle'
                : modelProviders
                  ? 'signIn.providerTitle'
                  : 'signIn.title',
              { agent: name },
            )}
          </EmptyTitle>
          <EmptyDescription>
            {t(
              recovery.credentialExpired
                ? recovery.canClearCredentials
                  ? 'signIn.expiredDescriptionWithClear'
                  : 'signIn.expiredDescription'
                : modelProviders
                  ? 'signIn.providerDescription'
                  : methods.some((method) => method.type === 'env')
                    ? 'signIn.descriptionWithKey'
                    : 'signIn.description',
              { agent: name },
            )}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="max-w-[440px] gap-3">
          {credentialsCleared && page === null && (
            <p className="text-xs text-muted-foreground">
              {t('signIn.credentialsClearedHint', { agent: name })}
            </p>
          )}
          {recovery.credentialExpired && page === null && hasDirectAgentMethods && (
            <p className="text-xs font-medium text-muted-foreground">{t('signIn.reSignIn')}</p>
          )}
          {page !== null && (
            <div className="flex w-full flex-col gap-2 rounded-xl bg-card p-3 text-left shadow-card">
              <div className="flex flex-col gap-0.5">
                <span className="flex items-center gap-1.5 text-ui font-medium">
                  <Spinner className="size-3" />
                  {t('signIn.pageOpen')}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t('signIn.pageOpenHint', { agent: name })}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Button variant="outline" size="compact" onClick={() => openSignInPage(page)}>
                  {t('signIn.openPageAgain')}
                </Button>
                <Button
                  variant="outline"
                  size="compact"
                  onClick={() =>
                    void cancelAgentSignIn(hostId, agentId).catch((e: unknown) =>
                      setError(errorMessage(e)),
                    )
                  }
                >
                  {t('common:actions.cancel')}
                </Button>
              </div>
            </div>
          )}
          {methods.length === 0 && (
            <p className="text-ui text-muted-foreground">
              {t('signIn.noMethods', { agent: name })}
            </p>
          )}
          {listed.map((method) =>
            method.type === 'terminal' && method.command ? (
              <div
                key={method.id}
                className="flex w-full flex-col gap-2 rounded-xl bg-card p-3 text-left shadow-card"
              >
                <div className="flex flex-col gap-0.5">
                  <span className="text-ui font-medium">{method.name}</span>
                  {method.description && (
                    <span className="text-xs text-muted-foreground">{method.description}</span>
                  )}
                </div>
                <div className="flex items-center gap-1 rounded-lg bg-muted py-1 pr-1 pl-2.5">
                  <code
                    className="min-w-0 flex-1 truncate font-mono text-xs"
                    data-selectable=""
                    title={method.command}
                  >
                    {method.command}
                  </code>
                  <CopyButton text={method.command} label={t('signIn.copyCommand')} />
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {panel !== null && (
                    <Button
                      size="compact"
                      onClick={() =>
                        emitAppEvent({
                          kind: 'sign-in-terminal',
                          panel,
                          command: method.command!,
                          agentId,
                        })
                      }
                    >
                      <HugeiconsIcon
                        icon={ComputerTerminal01Icon}
                        strokeWidth={1.9}
                        aria-hidden
                        data-icon="inline-start"
                      />
                      {t(
                        modelProviders
                          ? 'signIn.configureInTerminal'
                          : recovery.credentialExpired
                            ? 'signIn.reSignInInTerminal'
                            : 'signIn.inTerminal',
                      )}
                    </Button>
                  )}
                  <Button variant="outline" size="compact" onClick={onRetry}>
                    <HugeiconsIcon
                      icon={RefreshIcon}
                      strokeWidth={1.9}
                      aria-hidden
                      data-icon="inline-start"
                    />
                    {t(modelProviders ? 'signIn.providerConfigured' : 'signIn.signedIn')}
                  </Button>
                </div>
              </div>
            ) : method.type === 'env' ? (
              // The key is set on the agent's page; the agent has nothing to authenticate.
              <div
                key={method.id}
                className="flex w-full flex-col gap-2 rounded-xl bg-card p-3 text-left shadow-card"
              >
                <div className="flex flex-col gap-0.5">
                  <span className="text-ui font-medium">{method.name}</span>
                  {method.description && (
                    <span className="text-xs text-muted-foreground">{method.description}</span>
                  )}
                  <span className="text-xs text-muted-foreground">
                    {t('signIn.envHint', { agent: name })}
                  </span>
                </div>
                {method.envVars && method.envVars.length > 0 && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-muted px-2.5 py-1.5">
                    {method.envVars.map((variable) => (
                      <span key={variable.name} className="text-xs">
                        <code className="font-mono" data-selectable="">
                          {variable.name}
                        </code>
                        {variable.optional && (
                          <span className="text-muted-foreground"> · {t('signIn.optional')}</span>
                        )}
                      </span>
                    ))}
                  </div>
                )}
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    size="compact"
                    onClick={() => openHostSettingsItem(hostId, 'agents', agentId)}
                  >
                    <HugeiconsIcon
                      icon={Key01Icon}
                      strokeWidth={1.9}
                      aria-hidden
                      data-icon="inline-start"
                    />
                    {t('signIn.inSettings')}
                  </Button>
                  <Button variant="outline" size="compact" onClick={onRetry}>
                    <HugeiconsIcon
                      icon={RefreshIcon}
                      strokeWidth={1.9}
                      aria-hidden
                      data-icon="inline-start"
                    />
                    {t('signIn.keySet')}
                  </Button>
                </div>
              </div>
            ) : method.type === 'agent' && remote && !method.delegated ? (
              <div
                key={method.id}
                className="flex w-full flex-col gap-2 rounded-xl bg-card p-3 text-left shadow-card"
              >
                <div className="flex flex-col gap-0.5">
                  <span className="text-ui font-medium">{method.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {t('signIn.onComputer', { agent: name })}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Button variant="outline" size="compact" onClick={onRetry}>
                    <HugeiconsIcon
                      icon={RefreshIcon}
                      strokeWidth={1.9}
                      aria-hidden
                      data-icon="inline-start"
                    />
                    {t('signIn.signedIn')}
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                key={method.id}
                size="compact"
                disabled={busy !== null || clearing}
                onClick={() => void authenticate(method)}
                title={method.description}
              >
                {busy === method.id ? (
                  <Spinner data-icon="inline-start" className="size-3" />
                ) : (
                  <HugeiconsIcon
                    icon={Login03Icon}
                    strokeWidth={1.9}
                    aria-hidden
                    data-icon="inline-start"
                  />
                )}
                {method.name}
              </Button>
            ),
          )}
          {methods.length === 0 && (
            <Button variant="outline" size="compact" onClick={onRetry}>
              <HugeiconsIcon
                icon={RefreshIcon}
                strokeWidth={1.9}
                aria-hidden
                data-icon="inline-start"
              />
              {t(recovery.credentialExpired ? 'signIn.reSignInRetry' : 'common:actions.retry')}
            </Button>
          )}
          {recovery.canClearCredentials && page === null && (
            <div className="flex w-full flex-col gap-2 rounded-xl bg-card p-3 text-left shadow-card">
              <div className="flex flex-col gap-0.5">
                <span className="flex items-center gap-1.5 text-ui font-medium">
                  <HugeiconsIcon
                    icon={Alert02Icon}
                    strokeWidth={1.9}
                    aria-hidden
                    className="size-4 text-warning"
                  />
                  {t('signIn.clearCredentialsTitle')}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t('signIn.clearCredentialsDescription', { agent: name })}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  variant="destructive-outline"
                  size="compact"
                  disabled={busy !== null || clearing}
                  onClick={() => void clearAndReSignIn()}
                >
                  {clearing ? (
                    <Spinner data-icon="inline-start" className="size-3" />
                  ) : (
                    <HugeiconsIcon
                      icon={Delete02Icon}
                      strokeWidth={1.9}
                      aria-hidden
                      data-icon="inline-start"
                    />
                  )}
                  {t('signIn.clearCredentialsAndReSignIn')}
                </Button>
              </div>
            </div>
          )}
          {error && <p className="text-xs text-danger">{error}</p>}
        </EmptyContent>
      </Empty>
    </ProtectedSurface>
  )
}
