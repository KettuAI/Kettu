import { AlertCircleIcon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import type { MissingProgram } from '@renderer/features/agents/harness-problem'
import {
  fixAction,
  foundBinaryAction,
  openHarnessPage,
} from '@renderer/features/agents/problem-fix'
import { openInstall, type MissingCopy } from '@renderer/features/settings/harness-install'
import { Glyph } from '@renderer/features/shell/glyph'
import { openReport } from '@renderer/stores/report'
import { StateDetailText, StateRow, TrayButton } from './tray-state'
import { useStartAccessFix } from './use-start-access-fix'

const ALERT = <Glyph icon={AlertCircleIcon} size={15} />

/**
 * The session stopped on an error: its title and Kettu's one line, Retry and Report a problem;
 * Details shows the whole error. A fix the error points at, installing the harness or its page,
 * comes first.
 */
export function FailedRow({
  title,
  message,
  detail,
  error,
  onRetry,
  onStartOver,
  missingCopy,
  harness,
  report,
}: {
  title: string
  message: string
  detail?: string
  error: string | null
  onRetry?: () => void
  /** Goes on in a new conversation, where the agent may no longer have this one. */
  onStartOver?: () => void
  missingCopy: MissingCopy | null
  /** The agent's status when the failure came from its harness, whose page fixes it. */
  harness: { status: AgentStatus; hostId: string | null } | null
  report: { hostId: string | null; sessionId: string; agentId: AgentId }
}) {
  const { t } = useTranslation(['session', 'settings', 'common'])
  const whole = detail ? `${message}\n\n${detail}` : message
  const accessFix = useStartAccessFix(whole, report.hostId)
  const note = accessFix?.note ?? message
  const fix = accessFix ? (
    <TrayButton variant="ink" onClick={accessFix.run}>
      {accessFix.label}
    </TrayButton>
  ) : missingCopy ? (
    <TrayButton
      variant="ink"
      disabled={missingCopy.installing}
      onClick={() => void openInstall(missingCopy.harness)}
    >
      {t(missingCopy.installing ? 'failed.installing' : 'failed.install')}
    </TrayButton>
  ) : harness ? (
    <TrayButton variant="ink" onClick={() => openHarnessPage(harness.status, harness.hostId)}>
      {t('settings:agents.openHarness', { harness: harness.status.harnessName })}
    </TrayButton>
  ) : null
  return (
    <StateRow
      tone="danger"
      data-state="failed"
      mark={ALERT}
      title={title}
      note={note}
      error={error}
      hint={`${title} · ${error ?? note}`}
      actions={
        <>
          {fix}
          {onRetry && (
            <TrayButton variant={fix ? 'quiet' : 'ink'} onClick={onRetry}>
              {t('common:actions.retry')}
            </TrayButton>
          )}
          {onStartOver && (
            <Tooltip>
              <TooltipTrigger render={<TrayButton variant="quiet" onClick={onStartOver} />}>
                {t('failed.startOver')}
              </TooltipTrigger>
              <TooltipContent>{t('failed.startOverHint')}</TooltipContent>
            </Tooltip>
          )}
          <TrayButton
            variant="ghost"
            onClick={() =>
              void openReport({
                hostId: report.hostId,
                origin: 'error',
                context: { sessionId: report.sessionId, agentId: report.agentId, error: whole },
              })
            }
          >
            {t('failed.reportProblem')}
          </TrayButton>
        </>
      }
      details={
        <StateDetailText>{accessFix ? `${accessFix.note}\n\n${whole}` : whole}</StateDetailText>
      }
    />
  )
}

/**
 * The session stopped because the program picked for its harness is no longer there: the one of its
 * name found on PATH, which one click runs instead, or choosing the program again. Details shows
 * both paths.
 */
export function ProgramGoneRow({
  status,
  hostId,
  missing,
  error,
  onRetry,
}: {
  status: AgentStatus
  hostId: string | null
  missing: MissingProgram
  error: string | null
  onRetry?: () => void
}) {
  const { t } = useTranslation(['agents', 'common'])
  const title = t('problem.fileGoneTitle')
  const lost = t('problem.fileGoneAt', { path: missing.path })
  const found = missing.found && t('problem.foundOnPath', { path: missing.found })
  const useFound = foundBinaryAction(status, hostId)
  const choose = fixAction(status, 'choose', hostId)
  return (
    <StateRow
      tone="danger"
      data-state="program-gone"
      mark={ALERT}
      title={title}
      note={found ?? missing.path}
      error={error}
      hint={[lost, found].filter(Boolean).join('\n')}
      actions={
        <>
          {useFound ? (
            <TrayButton variant="ink" onClick={() => useFound.run?.()}>
              {useFound.label}
            </TrayButton>
          ) : (
            onRetry && (
              <TrayButton variant="ghost" onClick={onRetry}>
                {t('common:actions.retry')}
              </TrayButton>
            )
          )}
          <TrayButton variant={useFound ? 'quiet' : 'ink'} onClick={() => choose.run?.()}>
            {choose.label}
          </TrayButton>
        </>
      }
      details={<StateDetailText>{[lost, found].filter(Boolean).join('\n\n')}</StateDetailText>}
    />
  )
}

/** The session stopped on an account the agent's vendor moved to another harness. */
export function AccountMovedRow({
  agent,
  to,
  message,
  error,
  onRetry,
  onOpen,
}: {
  agent: string
  /** The harness the accounts went to, by name. */
  to: string
  message: string
  error: string | null
  onRetry?: () => void
  onOpen: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const title = t('view.accountMoved', { agent })
  return (
    <StateRow
      tone="amber"
      data-state="account-moved"
      mark={ALERT}
      title={title}
      note={message}
      error={error}
      hint={`${title} · ${error ?? message}`}
      actions={
        <>
          {onRetry && (
            <TrayButton variant="ghost" onClick={onRetry}>
              {t('common:actions.retry')}
            </TrayButton>
          )}
          <TrayButton variant="amber" onClick={onOpen}>
            {t('view.openHarness', { name: to })}
          </TrayButton>
        </>
      }
    />
  )
}

/** The agent asks to be signed in again; the history stays. */
export function SignInRow({
  agent,
  providerManaged = false,
  credentialExpired = false,
  error,
  onRetry,
  onSignIn,
}: {
  agent: string
  /** 是否为自行管理底层模型厂商的智能体（如 Pi），用于区分“配置厂商”与“账号登录”文案。 */
  providerManaged?: boolean
  /** True when the agent's cached credentials were rejected with HTTP 401. */
  credentialExpired?: boolean
  error: string | null
  onRetry?: () => void
  onSignIn: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const expired = credentialExpired && !providerManaged
  return (
    <StateRow
      tone="amber"
      data-state="sign-in"
      mark={ALERT}
      title={t(
        providerManaged
          ? 'view.addProviderToContinue'
          : expired
            ? 'view.credentialsExpiredToContinue'
            : 'view.signInToContinue',
        { agent },
      )}
      note={t(expired ? 'stateRow.credentialsExpiredNote' : 'stateRow.signInNote')}
      error={error}
      actions={
        <>
          {onRetry && (
            <TrayButton variant="ghost" onClick={onRetry}>
              {t('common:actions.retry')}
            </TrayButton>
          )}
          <TrayButton variant="amber" onClick={onSignIn}>
            {t(providerManaged ? 'view.addProvider' : expired ? 'view.reSignIn' : 'view.signIn')}
          </TrayButton>
        </>
      }
    />
  )
}

/** The session's agent was removed or turned off; another agent can carry it on. */
export function AgentGoneRow({
  agent,
  removed,
  onOpen,
}: {
  agent: string
  removed: boolean
  onOpen: () => void
}) {
  const { t } = useTranslation('session')
  return (
    <StateRow
      tone="amber"
      data-state={removed ? 'agent-removed' : 'agent-off'}
      mark={ALERT}
      title={t(removed ? 'view.agentRemoved' : 'view.agentTurnedOff', { agent })}
      note={t(removed ? 'stateRow.removedNote' : 'stateRow.offNote')}
      actions={
        <TrayButton variant="amber" onClick={onOpen}>
          {t(removed ? 'view.openAgents' : 'view.openAgent')}
        </TrayButton>
      }
    />
  )
}

/** An action on the session failed while nothing else is shown. */
export function ActionErrorRow({ error, onDismiss }: { error: string; onDismiss: () => void }) {
  const { t } = useTranslation(['session', 'common'])
  return (
    <StateRow
      tone="danger"
      data-state="action-error"
      mark={ALERT}
      title={t('stateRow.actionFailed')}
      error={error}
      hint={error}
      actions={
        <button
          type="button"
          className="ks-ibtn"
          aria-label={t('common:actions.dismiss')}
          onClick={onDismiss}
        >
          <Glyph icon={Cancel01Icon} size={14} />
        </button>
      }
    />
  )
}
