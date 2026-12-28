// What the Agent and Harness sections of Settings both draw: reading an agent's account and
// usage, its plan meters, sign-in, task logs and the rows of its configuration.

import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  ComputerTerminal01Icon,
  Copy01Icon,
  Delete02Icon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  AgentAuthMethod,
  AgentStatus,
  AgentTask,
  LimitsErrorAction,
  PlanLimit,
} from '@shared/agent-host'
import { updateOffer } from '@shared/agent-update-offer'
import { signsInWithKeyOnly } from '@shared/agents'
import { summarizeAgentPlanLimits } from '@shared/plan-limits'
import { resolveSignInRecovery } from '@shared/sign-in-recovery'
import type { HarnessId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { copyOrTell } from '@renderer/lib/clipboard'
import { FIX_URLS, foundBinary, type ProblemFix } from '@renderer/features/agents/harness-problem'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { codeSpans } from '@renderer/features/session/entries/helpers'
import { planReset } from '@renderer/features/sidebar/plan-usage'
import {
  balanceLabel,
  calendarDate,
  exhaustedSecondaryText,
  limitLabel,
  limitWindowName,
  mediumAgo,
  planAmount,
  planBalance,
} from '@renderer/lib/format'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import { errorMessage } from '@renderer/lib/host'
import { newestLimits } from '@renderer/lib/plan-readings'
import { limitLevel, limitPercent } from '@renderer/lib/plan-limit'
import { useNow } from '@renderer/lib/use-now'
import { openSignInPage, usePlanReadings } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { openHarnessSettings } from '@renderer/stores/view'
import { HarnessUpdateButton } from './harness-update'
import { limitsReadable, percent, useAction } from './agent-helpers'
import {
  CommandLine,
  ControlError,
  IconAction,
  LinkButton,
  LoadingDots,
  Meter,
  SetButton,
} from './controls'
import { GroupLabel, Notice, RowFrame, RowGroup, RowShell, RowText } from './rows'
import { AtLimitRow } from './at-limit-row'
import { openInstall } from './harness-install'

/**
 * A list row's end: the window nearest its limit, named without its model, over a 4 px bar and the
 * percent, in fixed columns so every row's bar lines up. With no limits, an empty bar and a dash:
 * the agent reports its plan usage, which has not been read yet.
 */
export function ListMeter({
  limits,
  harnessId,
  now,
  reading = false,
}: {
  limits: PlanLimit[]
  harnessId?: HarnessId
  now?: number
  reading?: boolean
}) {
  const { t } = useTranslation(['settings', 'composer', 'usage'])
  const view = useLimitView()
  const liveNow = useNow()
  const summary = summarizeAgentPlanLimits(limits, {
    harnessId,
    now: now ?? liveNow,
  })
  if (!summary.primary) {
    const waiting = t(reading ? 'agents.readingUsage' : 'agents.usageOnceRunning')
    return (
      <span className="k-list-meter" title={waiting} role="img" aria-label={waiting}>
        <span />
        <span className="k-meter">
          <span className="k-meter__bar" />
          <span className="k-num k-meter__value">—</span>
        </span>
      </span>
    )
  }
  const limit = summary.primary
  const secondaryNote = !summary.primaryReached
    ? exhaustedSecondaryText(summary.exhaustedSecondary)
    : null
  const title = secondaryNote ? `${limitLabel(limit)} · ${secondaryNote}` : limitLabel(limit)
  return (
    <span className="k-list-meter" title={title}>
      <span className="k-list-meter__label">{limitWindowName(limit)}</span>
      <Meter
        value={limitPercent(limit, view) ?? 0}
        level={limitLevel(limit)}
        text={percent(limit, view)}
        label={t(view === 'left' ? 'composer:usage.limits.left' : 'composer:usage.limits.used', {
          limit: limitLabel(limit),
        })}
      />
    </span>
  )
}

/** A message from the host with its `code` spans set as code. */
export function WithCode({ text }: { text: string }) {
  return codeSpans(text).map((part, i) => (
    <Fragment key={i}>
      {part.code ? <code className="k-code">{part.text}</code> : part.text}
    </Fragment>
  ))
}

/** The small x at a notice's end that puts it away. */
export function DismissButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation('settings')
  return <IconAction label={t('agents.task.dismiss')} icon={Cancel01Icon} onClick={onClick} />
}

/**
 * The button that fixes why a harness cannot run, as Settings draws it: a tool's guide opens in
 * the browser, a program is chosen in the system's dialog, an install opens the install window, and
 * an update starts in place, showing its command first, or opens the harness's page when Kettu
 * knows none for the program.
 */
export function ProblemFixButton({
  status,
  fix,
  variant,
}: {
  status: AgentStatus
  fix: ProblemFix
  variant?: 'primary' | 'secondary'
}) {
  const { api, hostId } = useHostScope()
  const { t } = useTranslation('agents')
  const [act, busy, error] = useAction()
  switch (fix) {
    case 'node':
    case 'npm':
    case 'uv':
      return (
        <LinkButton href={FIX_URLS[fix]} icon={<Icon icon={ArrowUpRight01Icon} size={14} />}>
          {t(`problem.fix.${fix}`)}
        </LinkButton>
      )
    case 'choose':
      return (
        <>
          <ControlError error={error} />
          <SetButton
            variant={variant}
            loading={busy}
            onClick={() => act(() => api.dialogs.chooseAgentBinary(status.harnessId))}
          >
            {t('problem.fix.choose')}
          </SetButton>
        </>
      )
    case 'install':
      return (
        <SetButton variant={variant} onClick={() => void openInstall(status.harnessId, hostId)}>
          {t('problem.fix.install')}
        </SetButton>
      )
    case 'update':
      return updateOffer(status) ? (
        <HarnessUpdateButton status={status} variant={variant}>
          {t('problem.fix.update')}
        </HarnessUpdateButton>
      ) : (
        <SetButton variant={variant} onClick={() => openHarnessSettings(status.harnessId)}>
          {t('problem.fix.update')}
        </SetButton>
      )
  }
}

/**
 * The program of the same name found on PATH for a picked one that is gone, and the button that
 * runs it from now on. Nothing when none was found.
 */
export function FoundProgram({ status }: { status: AgentStatus }) {
  const { api } = useHostScope()
  const { t } = useTranslation('agents')
  const [act, busy, error] = useAction()
  const found = foundBinary(status)
  if (!found) return null
  return (
    <span className="k-end k-wrap">
      <span className="k-break" data-selectable="">
        {t('problem.foundOnPath', { path: found })}
      </span>
      <SetButton
        variant="primary"
        loading={busy}
        onClick={() => act(() => api.dialogs.useFoundBinary(status.harnessId, found))}
      >
        {t('problem.fix.useFound')}
      </SetButton>
      <ControlError error={error} />
    </span>
  )
}

/**
 * What an agent that needs a sign-in asks: its command in a terminal, or a way it signs in itself.
 * Without `onTerminal`, as for another host whose terminal this window cannot open, the command is
 * only shown to copy. While the page a sign-in handed over is open here, it says so, with Cancel.
 */
/**
 * Who a harness whose vendor moved some accounts elsewhere is still for, and the way to the harness
 * they went to: on its Harness page always, on an agent's page once it refused its account.
 */
export function MovedAccountsNotice({ status }: { status: AgentStatus }) {
  const { useAgentsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const moved = status.movedAccounts
  const to = useAgentsStore((s) => (moved && s.byId[moved.to]?.harnessName) || moved?.to)
  if (!moved || !to) return null
  return (
    <Notice
      variant={moved.refused ? 'warning' : 'info'}
      title={
        moved.refused
          ? t('harnesses.movedAccounts.refused', { agent: status.name })
          : t('harnesses.movedAccounts.title', { name: status.harnessName })
      }
      action={
        <SetButton
          variant={moved.refused ? 'primary' : 'secondary'}
          onClick={() => openHarnessSettings(moved.to)}
        >
          {t('harnesses.movedAccounts.open', { name: to })}
        </SetButton>
      }
    >
      {moved.audience}
    </Notice>
  )
}

export function SignInNotice({
  status,
  methods,
  busy,
  page,
  remote,
  credentialsCleared = false,
  onTerminal,
  onAgyLogin,
  onAuthenticate,
  onClearCredentials,
  onCancel,
}: {
  status: AgentStatus
  /** The agent's sign-in methods, in the order to offer them. */
  methods: readonly AgentAuthMethod[]
  busy: boolean
  /** The sign-in page this window opened, while the agent waits for it. */
  page: string | null
  /** This window is a device of the agent's host, which sees no browser the agent opens there. */
  remote: boolean
  /** True after the user cleared local expired credentials and is picking a sign-in method. */
  credentialsCleared?: boolean
  onTerminal?: (command: string) => void
  /** Opens Kettu's in-app Google OAuth login dialog for Google Antigravity. */
  onAgyLogin?: () => void
  onAuthenticate: (methodId: string) => void
  /** Explicitly clears expired local credentials for this agent before re-signing in. */
  onClearCredentials?: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation(['settings', 'session', 'common'])
  if (status.harnessId === 'antigravity' && onAgyLogin) {
    const isolated = status.isolation?.mode === 'file'
    const unsupported = !status.isDefault && status.isolation && !status.isolation.supported
    return (
      <Notice
        variant="warning"
        title={t('agents.signInTitle', { name: status.name })}
        action={
          <SetButton variant="primary" disabled={busy || !!unsupported} onClick={onAgyLogin}>
            {t('agents.antigravity.signInButton')}
          </SetButton>
        }
      >
        {unsupported
          ? t('agents.antigravity.versionTooOld', {
              version: status.version ?? '',
              minVersion: status.isolation!.minVersion,
            })
          : t(
              isolated
                ? 'agents.antigravity.signInHintFile'
                : 'agents.antigravity.signInHintKeychain',
            )}
      </Notice>
    )
  }
  if (page !== null) {
    return (
      <Notice
        variant="info"
        icon={<LoadingDots decorative className="size-4" />}
        title={t('session:signIn.pageOpen')}
        action={
          <>
            <SetButton onClick={() => openSignInPage(page)}>
              {t('session:signIn.openPageAgain')}
            </SetButton>
            <SetButton variant="ghost" onClick={onCancel}>
              {t('common:actions.cancel')}
            </SetButton>
          </>
        }
      >
        {t('session:signIn.pageOpenHint', { agent: status.name })}
      </Notice>
    )
  }
  const inTerminal = methods.filter((m) => m.type === 'terminal' && m.command)
  const first = inTerminal[0]
  // A method that opens a browser where the agent runs cannot be finished from here.
  const elsewhere = methods.find((m) => remote && m.type === 'agent' && !m.delegated)
  // An `env` method is filled in on the agent's page; the agent has nothing to authenticate.
  const others = methods.filter(
    (m) =>
      m !== first &&
      m.type !== 'env' &&
      (onTerminal || m.type !== 'terminal') &&
      !(remote && m.type === 'agent' && !m.delegated),
  )
  const envFallback =
    !first && others.length === 0
      ? methods.find((m) => m.type === 'env' && m.description)
      : undefined
  const modelProviders = usesModelProviders(status)
  const recovery = resolveSignInRecovery({
    status,
    methods,
    remote,
    canRunTerminal: Boolean(onTerminal),
    keyOnly: signsInWithKeyOnly(status.id),
    modelProviders,
  })
  const showClear = recovery.canClearCredentials && Boolean(onClearCredentials)
  return (
    <Notice
      variant="warning"
      title={t(
        recovery.credentialExpired
          ? 'session:signIn.expiredTitle'
          : modelProviders
            ? 'agents.addProviderTitle'
            : 'agents.signInTitle',
        {
          name: status.name,
          agent: status.name,
        },
      )}
      action={
        first?.command &&
        onTerminal && (
          <SetButton
            variant="primary"
            icon={<Icon icon={ComputerTerminal01Icon} size={14} />}
            onClick={() => onTerminal(first.command!)}
          >
            {t(
              modelProviders
                ? 'session:signIn.configureInTerminal'
                : recovery.credentialExpired
                  ? 'session:signIn.reSignInInTerminal'
                  : 'session:signIn.inTerminal',
            )}
          </SetButton>
        )
      }
      more={
        (first?.command || others.length > 0 || showClear) && (
          <>
            {first?.command && <CommandLine command={first.command} />}
            {(others.length > 0 || showClear) && (
              <span className="k-end k-wrap">
                {others.map((method) =>
                  method.type === 'terminal' && method.command ? (
                    <SetButton key={method.id} onClick={() => onTerminal?.(method.command!)}>
                      {method.name}
                    </SetButton>
                  ) : (
                    <SetButton
                      key={method.id}
                      variant={first ? 'secondary' : 'primary'}
                      disabled={busy}
                      title={method.description}
                      onClick={() => onAuthenticate(method.id)}
                    >
                      {method.name}
                    </SetButton>
                  ),
                )}
                {showClear && onClearCredentials && (
                  <SetButton
                    variant="destructive"
                    disabled={busy}
                    icon={<Icon icon={Delete02Icon} size={14} />}
                    onClick={onClearCredentials}
                  >
                    {t('session:signIn.clearCredentialsAndReSignIn')}
                  </SetButton>
                )}
              </span>
            )}
          </>
        )
      }
    >
      {(recovery.credentialExpired ||
        credentialsCleared ||
        first?.description ||
        envFallback?.description ||
        elsewhere) && (
        <>
          {recovery.credentialExpired && (
            <div>
              {t(
                showClear
                  ? 'session:signIn.expiredDescriptionWithClear'
                  : 'session:signIn.expiredDescription',
                { agent: status.name },
              )}
            </div>
          )}
          {credentialsCleared && (
            <div>{t('session:signIn.credentialsClearedHint', { agent: status.name })}</div>
          )}
          {(first?.description || envFallback?.description) && (
            <div>{first?.description ?? envFallback?.description}</div>
          )}
          {elsewhere && (
            <div>{t('agents.signInOnComputer', { method: elsewhere.name, name: status.name })}</div>
          )}
        </>
      )}
    </Notice>
  )
}

export function TaskLog({ task }: { task: AgentTask }) {
  const lines = task.progress.length > 0 ? task.progress : [task.command]
  return <Log lines={lines} error={task.state === 'failed'} />
}

/** A task's output, newest line last and in view: in the text color, or the danger one once failed. */
export function Log({ lines, error }: { lines: string[]; error?: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines])
  return (
    <div ref={box} role="log" data-selectable="" className="k-log">
      {lines.map((line, i) => {
        const last = i === lines.length - 1
        return (
          <span
            key={i}
            data-last={(last && !error) || undefined}
            data-failed={(last && error) || undefined}
            title={line}
          >
            {line}
          </span>
        )
      })}
    </div>
  )
}

export function LogCopyButton({ task }: { task: AgentTask }) {
  const { t } = useTranslation('settings')
  const [copied, setCopied] = useState(false)
  return (
    <SetButton
      variant="ghost"
      icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />}
      onClick={() => {
        const text = [`$ ${task.command}`, ...task.progress, task.error ?? ''].join('\n')
        void copyOrTell(text, () => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }}
    >
      {t('agents.install.copyLog')}
    </SetButton>
  )
}

const GOOGLE_VERIFY_FALLBACK_URL = 'https://myaccount.google.com/security'
const GOOGLE_VERIFY_LEARN_MORE_URL = 'https://support.google.com/accounts?p=al_alert'
const VERIFY_ACCOUNT_ERROR_RE = /\bVALIDATION_REQUIRED\b|verify\s+your\s+account/i

function safeHttpsUrl(url: string | undefined): string | null {
  if (!url) return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null
    return parsed.href
  } catch {
    return null
  }
}

function resolveLimitsErrorAction(
  status: AgentStatus,
  readError: string | null,
  localError: string | null,
): LimitsErrorAction | null {
  if (!readError) return null
  if (status.limitsErrorAction && (!localError || status.limitsError === localError)) {
    return status.limitsErrorAction
  }
  if (VERIFY_ACCOUNT_ERROR_RE.test(readError)) {
    return {
      kind: 'verify-account',
      ...(status.harnessId === 'antigravity'
        ? {
            url: GOOGLE_VERIFY_FALLBACK_URL,
            learnMoreUrl: GOOGLE_VERIFY_LEARN_MORE_URL,
          }
        : {}),
    }
  }
  return null
}

function LimitsVerifyNotice({
  status,
  action,
  error,
}: {
  status: AgentStatus
  action: LimitsErrorAction
  error: string
}) {
  const { t } = useTranslation('settings')
  const isAntigravity = status.harnessId === 'antigravity'
  const verifyUrl = safeHttpsUrl(action.url) ?? (isAntigravity ? GOOGLE_VERIFY_FALLBACK_URL : null)
  const isFallbackVerify = isAntigravity && verifyUrl === GOOGLE_VERIFY_FALLBACK_URL
  const learnMoreUrl = safeHttpsUrl(action.learnMoreUrl)
  return (
    <Notice
      variant="warning"
      title={t(
        isAntigravity ? 'agents.verifyAccount.antigravityTitle' : 'agents.verifyAccount.title',
      )}
      action={
        verifyUrl ? (
          <LinkButton
            href={verifyUrl}
            variant="primary"
            icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
          >
            {t('agents.verifyAccount.verify')}
          </LinkButton>
        ) : learnMoreUrl ? (
          <LinkButton
            href={learnMoreUrl}
            variant="secondary"
            icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
          >
            {t('agents.verifyAccount.learnMore')}
          </LinkButton>
        ) : undefined
      }
      more={
        <p role="alert" className="k-error" data-wrap="" data-selectable="">
          {error}
        </p>
      }
    >
      <WithCode
        text={t(
          isAntigravity
            ? isFallbackVerify
              ? 'agents.verifyAccount.antigravityFallbackBody'
              : 'agents.verifyAccount.antigravityBody'
            : 'agents.verifyAccount.body',
        )}
      />
      {verifyUrl && learnMoreUrl && (
        <>
          {' '}
          <a href={learnMoreUrl} target="_blank" rel="noreferrer" className="k-link">
            {t('agents.verifyAccount.learnMore')}
          </a>
        </>
      )}
    </Notice>
  )
}

/** Plan usage, one row per window, read afresh while the page shows. */
export function UsageGroup({
  status,
  reading: asked,
  running,
}: {
  status: AgentStatus
  reading: boolean
  running: boolean
}) {
  const reading = asked || status.limitsPending === true
  const { request, useSettingsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'composer', 'usage'])
  const showAtLimit = useSettingsStore((s) => s.settings.atLimit !== undefined)
  const view = useLimitView()
  const now = useNow()
  const [checkingFor, setCheckingFor] = useState<string | null>(null)
  const [actionFailure, setActionFailure] = useState<{
    agentId: string
    error: string
    observed: number | null
  } | null>(null)
  const [expiredRefreshing, setExpiredRefreshing] = useState(false)
  const refresh = useRefresh({ busy: reading || expiredRefreshing })
  const [refreshFailure, setRefreshFailure] = useState<{
    agentId: string
    error: string
    observed: number | null
  } | null>(null)
  const readings = usePlanReadings()
  // The account's newest reading, which may be another host's.
  const limits = newestLimits(readings, status)
  const balances = status.balances ?? []
  const hasUsage = limits.length > 0 || balances.length > 0
  const observed = Math.max(0, ...limits.map((l) => l.observedAt)) || null
  const readable = limitsReadable(status)
  // 识别重置时刻已过但仍停留在旧快照的窗口，停留页面或刚进入页面时立刻自动补刷。
  const expiredKey = limits
    .filter((l) => l.resetsAt !== null && l.resetsAt <= now && l.observedAt < l.resetsAt)
    .map((l) => `${l.window}@${l.resetsAt}`)
    .join(',')
  const lastExpiredRef = useRef<string | null>(null)
  useEffect(() => {
    if (!expiredKey) {
      lastExpiredRef.current = null
      return
    }
    if (!readable || reading) return
    const key = `${status.id}\n${expiredKey}`
    if (lastExpiredRef.current === key) return
    lastExpiredRef.current = key
    let active = true
    setExpiredRefreshing(true)
    const targetId = status.id
    const snapshotObserved = observed
    void request('agents.refreshLimits', { agentId: targetId })
      .catch((e: unknown) => {
        if (active) {
          setRefreshFailure({
            agentId: targetId,
            error: errorMessage(e),
            observed: snapshotObserved,
          })
        }
      })
      .finally(() => {
        if (active) setExpiredRefreshing(false)
      })
    return () => {
      active = false
    }
  }, [expiredKey, observed, readable, reading, request, status.id])
  const limitsReason = status.limitsReason
    ? t(`agents.usageReasons.${status.limitsReason}` as 'agents.usageReasons.vendor-disallows')
    : null
  const busy = checkingFor === status.id
  const actionError =
    actionFailure &&
    actionFailure.agentId === status.id &&
    (status.limitsError || observed === actionFailure.observed)
      ? actionFailure.error
      : null
  const refreshError =
    refreshFailure &&
    refreshFailure.agentId === status.id &&
    (status.limitsError || observed === refreshFailure.observed)
      ? refreshFailure.error
      : null
  const localError = actionError ?? refreshError
  // A read this page asked for, else the host's record of the last read, whoever asked for it.
  const readError = localError ?? status.limitsError ?? null
  const verifyAction = resolveLimitsErrorAction(status, readError, localError)
  const actions =
    hasUsage && readable ? (
      <>
        {observed && (
          <span className="k-muted">
            {t('agents.usageUpdated', { ago: mediumAgo(observed, now) })}
          </span>
        )}
        <IconAction
          label={t('agents.refreshUsage')}
          icon={RefreshIcon}
          busy={refresh.phase === 'turning'}
          onClick={() => {
            const targetId = status.id
            const snapshotObserved = observed
            setActionFailure(null)
            setRefreshFailure(null)
            void refresh
              .run(() => request('agents.refreshLimits', { agentId: targetId, force: true }))
              .catch((e: unknown) =>
                setRefreshFailure({
                  agentId: targetId,
                  error: errorMessage(e),
                  observed: snapshotObserved,
                }),
              )
          }}
        />
      </>
    ) : null

  const limitRows = limits.map((limit) => {
    // 窗口重置时间已过时直接按已归零态渲染，并隐藏已过去的重置时刻，避免误示过期红条与旧时间。
    const stale = limit.resetsAt !== null && limit.resetsAt <= now
    const shownLimit = stale ? { ...limit, usedPercent: 0, state: 'ok' as const } : limit
    const level = stale ? 'ok' : limitLevel(limit)
    const resetText =
      !stale && limit.resetsAt !== null ? (planReset(limit.resetsAt, now) ?? undefined) : undefined
    const unit =
      limit.amount?.unit === 'credits'
        ? t('usage:limits.units.credits')
        : limit.amount?.unit === 'requests'
          ? t('usage:limits.units.premiumRequests')
          : limit.amount?.unit
    const amountText = limit.amount
      ? planAmount(
          limit.amount.used,
          limit.amount.total,
          limit.amount.unit,
          unit ?? limit.amount.unit,
        )
      : undefined
    const description = [amountText, resetText].filter(Boolean).join(' · ') || undefined
    return (
      <RowFrame
        key={limit.window}
        text={<RowText name={limitLabel(limit)} description={description} />}
      >
        <Meter
          long
          value={limitPercent(shownLimit, view) ?? 0}
          level={level}
          text={percent(shownLimit, view)}
          label={t(view === 'left' ? 'composer:usage.limits.left' : 'composer:usage.limits.used', {
            limit: limitLabel(limit),
          })}
        />
      </RowFrame>
    )
  })

  const balanceRows = balances.map((item) => {
    const expiresText =
      item.expiresAt != null && item.expiresAt > 0
        ? t(item.expiresAt <= now ? 'usage:limits.expiredOn' : 'usage:limits.expiresOn', {
            date: calendarDate(item.expiresAt),
          })
        : undefined
    return (
      <Fact
        key={`balance:${item.label}/${item.currency}`}
        name={balanceLabel(item.label)}
        description={expiresText}
        mono
      >
        {planBalance(
          item.amount,
          item.currency,
          item.currency === 'credits'
            ? t('usage:limits.units.credits')
            : item.currency === 'requests'
              ? t('usage:limits.units.premiumRequests')
              : item.currency,
        )}
      </Fact>
    )
  })

  const checkRow = (
    <RowFrame text={<RowText name={t('agents.planLimits')} />}>
      <SetButton
        loading={busy}
        onClick={() => {
          const targetId = status.id
          const snapshotObserved = observed
          setCheckingFor(targetId)
          setActionFailure(null)
          setRefreshFailure(null)
          void request('agents.refreshLimits', { agentId: targetId, force: true })
            .catch((e: unknown) =>
              setActionFailure({
                agentId: targetId,
                error: errorMessage(e),
                observed: snapshotObserved,
              }),
            )
            .finally(() => setCheckingFor((current) => (current === targetId ? null : current)))
        }}
      >
        {t('agents.checkLimits')}
      </SetButton>
    </RowFrame>
  )

  const showCheckRow =
    !hasUsage &&
    !limitsReason &&
    !(reading && status.capabilities.reports) &&
    !(status.signIn === 'required' && status.capabilities.reports) &&
    limitsReadable(status) &&
    (!running || Boolean(readError) || status.limitsAwaitRun === true)
  const showReadError = Boolean(readError) && (hasUsage || showCheckRow)

  return (
    <section className="k-group" aria-label={t('agents.usage')}>
      <GroupLabel group={{ id: 'usage', label: t('agents.usage'), actions }} />
      {hasUsage ? (
        <RowGroup>
          {limitRows}
          {balanceRows}
          {showAtLimit && <AtLimitRow status={status} />}
        </RowGroup>
      ) : limitsReason ? (
        <>
          <p className="k-reading">{limitsReason}</p>
          {showAtLimit && (
            <RowGroup>
              <AtLimitRow status={status} />
            </RowGroup>
          )}
        </>
      ) : reading && status.capabilities.reports ? (
        <>
          <p className="k-reading">
            <span className="k-end">
              <LoadingDots decorative className="size-3" />
              {t('agents.readingUsage')}
            </span>
          </p>
          {showAtLimit && (
            <RowGroup>
              <AtLimitRow status={status} />
            </RowGroup>
          )}
        </>
      ) : status.signIn === 'required' && status.capabilities.reports ? (
        <>
          <p className="k-reading">{t('agents.usageAfterSignIn', { name: status.name })}</p>
          {showAtLimit && (
            <RowGroup>
              <AtLimitRow status={status} />
            </RowGroup>
          )}
        </>
      ) : showCheckRow ? (
        <RowGroup>
          {checkRow}
          {showAtLimit && <AtLimitRow status={status} />}
        </RowGroup>
      ) : (
        <>
          <p className="k-reading">{t('agents.usageNotReported', { name: status.name })}</p>
          {showAtLimit && (
            <RowGroup>
              <AtLimitRow status={status} />
            </RowGroup>
          )}
        </>
      )}
      {showReadError &&
        readError &&
        (verifyAction ? (
          <LimitsVerifyNotice status={status} action={verifyAction} error={readError} />
        ) : (
          <p role="alert" className="ui-sg-hint k-error" data-wrap="" data-selectable="">
            {readError}
          </p>
        ))}
      {status.limitsAwaitRun && !readError && !reading && (hasUsage || showCheckRow) && (
        <p className="ui-sg-hint">{t('usage:limits.awaitsRun', { name: status.name })}</p>
      )}
    </section>
  )
}

/** A name and its value; "Not reported" while the agent has not said. */
export function Fact({
  name,
  description,
  mono,
  children,
}: {
  name: string
  description?: ReactNode
  mono?: boolean
  children: ReactNode
}) {
  const { t } = useTranslation('settings')
  return (
    <RowFrame text={<RowText name={name} description={description} />}>
      {children ? (
        // A mask's box reaches past the column, so its blur ends where the text above does.
        <span
          className={mono ? 'k-fact k-mono k-mask-pad' : 'k-fact k-mask-pad'}
          data-selectable=""
        >
          {children}
        </span>
      ) : (
        <span className="k-fact k-muted">{t('agents.notReported')}</span>
      )}
    </RowFrame>
  )
}

/** A row of the Configuration group: its name and line, then its place and notes under them. */
export function ConfigFrame({
  name,
  description,
  control,
  children,
}: {
  name: string
  description?: ReactNode
  control?: ReactNode
  children?: ReactNode
}) {
  return (
    <RowShell>
      <div className="k-block">
        <div className="k-line">
          <RowText name={name} description={description} />
          {control && <span className="ui-sg-control">{control}</span>}
        </div>
        {children}
      </div>
    </RowShell>
  )
}
