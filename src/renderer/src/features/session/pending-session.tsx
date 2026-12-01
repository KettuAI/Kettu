import { useCallback } from 'react'
import { ArrowLeft02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  cancelPendingSession,
  retryPendingSession,
  type PendingSession,
} from '@renderer/app/actions'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { InputGroup, InputGroupTextarea } from '@renderer/components/ui/input-group'
import { AccountMovedAlert } from '@renderer/features/agents/moved-accounts'
import { HarnessPageButton } from '@renderer/features/agents/fix-button'
import { harnessAtFault } from '@renderer/features/agents/problem-fix'
import { openHostSettings } from '@renderer/features/settings/host-sections'
import { HeaderTools } from '@renderer/features/shell/header-tools'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
import { usePane } from '@renderer/features/split/pane-context'
import { useScrollbarGutter } from '@renderer/hooks/use-scrollbar-gutter'
import { routeOf } from '@renderer/lib/host'
import { useMissingCopy } from '@renderer/features/settings/harness-install'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { newSessionPanel, openHarnessSettings } from '@renderer/stores/view'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import {
  ColumnScroller,
  FailedState,
  FirstMessage,
  InstallCopyButton,
  StartingAgent,
  ThreadSkeleton,
} from './session-states'
import { SignIn } from './sign-in'

/** A session being created: the agent starts, asks you to sign in, or fails. */
export function PendingSessionView({ pending }: { pending: PendingSession }) {
  const { t } = useTranslation('session')
  // The host the create goes to.
  const hostId =
    pending.hostId !== undefined
      ? pending.hostId
      : routeOf('sessions.create', {
          projectPath: pending.projectPath,
          parentId: pending.parentId,
        })
  const name = agentName(pending.agentId, hostId)
  const installing = useAgentsStore(
    (s) => agentsOn(s, hostId).byId[pending.agentId]?.state === 'installing',
  )
  const status = useAgentsStore((s) => agentsOn(s, hostId).byId[pending.agentId])
  const movedTo = status?.movedAccounts?.to
  const movedToName = useAgentsStore(
    (s) => (movedTo && agentsOn(s, hostId).byId[movedTo]?.harnessName) || movedTo,
  )
  const parent = useSessionsStore((s) => (pending.parentId ? s.byId[pending.parentId] : undefined))
  const retry = useCallback(() => retryPendingSession(), [])
  const gutter = useScrollbarGutter()
  const error = pending.error
  const missing = useMissingCopy(pending.agentId, hostId)

  let body
  if (error?.code === 'auth_required') {
    body = (
      <ColumnScroller className="flex items-center justify-center">
        <SignIn
          agentId={pending.agentId}
          hostId={hostId}
          panel={pending.projectPath ? newSessionPanel(pending.projectPath) : null}
          onRetry={retry}
        />
      </ColumnScroller>
    )
  } else if (error && movedTo && status?.movedAccounts?.refused) {
    body = (
      <ColumnScroller>
        <div className="ks-thread__column mx-auto w-full px-8 pt-8">
          <AccountMovedAlert
            agent={name}
            to={movedToName ?? movedTo}
            message={error.message}
            onRetry={retry}
            onOpen={() => {
              openHostSettings(hostId)
              openHarnessSettings(movedTo)
            }}
          />
        </div>
      </ColumnScroller>
    )
  } else if (error) {
    const fromHarness =
      !!status && (error.code === 'agent_unavailable' || harnessAtFault(status)) ? status : null
    body = (
      <ColumnScroller>
        <div className="ks-thread__column mx-auto w-full px-8 pt-8">
          <FailedState
            title={t('pending.couldntStart', { agent: name })}
            message={error.message}
            onRetry={retry}
            action={
              missing ? (
                <InstallCopyButton missing={missing} />
              ) : (
                fromHarness && <HarnessPageButton status={fromHarness} hostId={hostId} />
              )
            }
            report={{
              hostId,
              agentId: pending.agentId,
            }}
          />
        </div>
      </ColumnScroller>
    )
  } else if (pending.prompt) {
    body = <FirstMessage agentId={pending.agentId} hostId={hostId} content={pending.prompt} />
  } else {
    body = (
      <ColumnScroller className="flex flex-col">
        <StartingAgent agentId={pending.agentId} hostId={hostId} />
        <ThreadSkeleton className="opacity-70" />
      </ColumnScroller>
    )
  }

  return (
    <div className="ks-session flex h-full min-h-0 flex-col">
      <TopBar cornered={usePane()?.cornered}>
        <NoDrag className="min-w-0 gap-1.5">
          {error && (
            <Button
              variant="quiet"
              size="icon-compact"
              aria-label={t('pending.back')}
              onClick={cancelPendingSession}
            >
              <HugeiconsIcon icon={ArrowLeft02Icon} strokeWidth={1.9} aria-hidden />
            </Button>
          )}
          <span className="truncate px-1.5 text-ui font-medium">
            {parent
              ? t('pending.newSubSessionOf', { title: sessionTitle(parent) })
              : t('newSession.title')}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <AgentMark agent={pending.agentId} size={12} hostId={hostId} />
            {name}
          </span>
        </NoDrag>
        <span className="flex-1" />
        {pending.projectPath !== null && (
          <HeaderTools
            projectPath={pending.projectPath}
            panel={newSessionPanel(pending.projectPath)}
          />
        )}
      </TopBar>
      <div className="flex min-h-0 flex-1 flex-col">{body}</div>
      {/* Leaves the width the column's scrollbar takes, as the session's composer row does. */}
      <div style={{ paddingRight: gutter }}>
        <div className="px-8 pb-6">
          <div className="mx-auto w-full max-w-(--thread-column)">
            <InputGroup variant="composer" data-disabled>
              <InputGroupTextarea
                rows={1}
                disabled
                aria-label={t('newSession.messageAgent', { agent: name })}
                placeholder={
                  error
                    ? t('pending.notRunning', { agent: name })
                    : installing && status?.package?.isSdk
                      ? t('agentStart.installingSdk')
                      : t(installing ? 'agentStart.installing' : 'agentStart.starting', {
                          agent: name,
                        })
                }
                className="min-h-(--composer-min) py-[15px] pl-4 text-prose leading-[22px] md:text-prose"
              />
            </InputGroup>
            <div className="h-9" />
          </div>
        </div>
      </div>
    </div>
  )
}
