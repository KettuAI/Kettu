import { useCallback, useRef } from 'react'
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
import { AccountMovedAlert } from '@renderer/features/agents/moved-accounts'
import { FixButton, HarnessPageButton } from '@renderer/features/agents/fix-button'
import { foundBinaryAction, harnessAtFault } from '@renderer/features/agents/problem-fix'
import { openHostSettings } from '@renderer/features/settings/host-sections'
import { FloatingBoardStage } from '@renderer/features/board/floating-board-stage'
import { HeaderTools } from '@renderer/features/shell/header-tools'
import { BarGroup, BarRoom, TopBar } from '@renderer/features/shell/top-bar'
import { BAR_TITLE } from '@renderer/features/shell/top-bar-layout'
import { usePane } from '@renderer/features/split/pane-context'
import { useScrollbarGutter } from '@renderer/hooks/use-scrollbar-gutter'
import { routeOf } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { useMissingCopy } from '@renderer/features/settings/harness-install'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import {
  newSessionNoProjectPanel,
  newSessionPanel,
  openHarnessSettings,
} from '@renderer/stores/view'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import {
  ColumnScroller,
  FailedState,
  FirstMessage,
  InstallCopyButton,
  StartingAgent,
  StartingComposer,
  ThreadSkeleton,
} from './session-states'
import { SignIn } from './sign-in'
import { useStartAccessFix } from './use-start-access-fix'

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
  const status = useAgentsStore((s) => agentsOn(s, hostId).byId[pending.agentId])
  const movedTo = status?.movedAccounts?.to
  const movedToName = useAgentsStore(
    (s) => (movedTo && agentsOn(s, hostId).byId[movedTo]?.harnessName) || movedTo,
  )
  const parent = useSessionsStore((s) => (pending.parentId ? s.byId[pending.parentId] : undefined))
  const retry = useCallback(() => retryPendingSession(pending.id), [pending.id])
  const cancel = useCallback(() => cancelPendingSession(pending.id), [pending.id])
  const gutter = useScrollbarGutter()
  const composerGutterRef = useRef<HTMLDivElement>(null)
  const error = pending.error
  const missing = useMissingCopy(pending.agentId, hostId)
  const accessFix = useStartAccessFix(error?.message ?? null, hostId)
  const panel =
    pending.projectPath !== null
      ? newSessionPanel(pending.projectPath)
      : newSessionNoProjectPanel(hostId)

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
    const useFound = fromHarness && foundBinaryAction(fromHarness, hostId)
    body = (
      <ColumnScroller>
        <div className="ks-thread__column mx-auto w-full px-8 pt-8">
          <FailedState
            title={t('pending.couldntStart', { agent: name })}
            message={error.message}
            note={accessFix?.note}
            onRetry={retry}
            action={
              accessFix ? (
                <Button size="compact" onClick={accessFix.run}>
                  {accessFix.label}
                </Button>
              ) : missing ? (
                <InstallCopyButton missing={missing} />
              ) : (
                fromHarness && (
                  <>
                    {useFound && <FixButton action={useFound} size="compact" />}
                    <HarnessPageButton status={fromHarness} hostId={hostId} />
                  </>
                )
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
    body = (
      <FirstMessage
        agentId={pending.agentId}
        hostId={hostId}
        content={pending.prompt}
        startedAt={pending.startedAt}
      />
    )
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
        <BarGroup className={cn('gap-1.5', BAR_TITLE)}>
          {error && (
            <Button
              variant="quiet"
              size="icon-compact"
              aria-label={t('pending.back')}
              onClick={cancel}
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
        </BarGroup>
        <BarRoom />
        <HeaderTools projectPath={pending.projectPath} panel={panel} />
      </TopBar>
      <FloatingBoardStage
        panel={panel}
        projectPath={pending.projectPath}
        enabled={pending.projectPath !== null}
        gutter={gutter}
        composerGutterRef={composerGutterRef}
      >
        <div className="ks-session-stage__main flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="ks-session-stage__body relative flex min-h-0 flex-1 flex-col">{body}</div>
          {/* Leaves the width the column's scrollbar takes, as the session's composer row does. */}
          <StartingComposer
            ref={composerGutterRef}
            agentId={pending.agentId}
            hostId={hostId}
            error={Boolean(error)}
            gutter={gutter}
          />
        </div>
      </FloatingBoardStage>
    </div>
  )
}
