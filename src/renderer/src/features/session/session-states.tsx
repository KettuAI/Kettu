import { useState, type CSSProperties, type ReactNode, type Ref } from 'react'
import {
  AlertCircleIcon,
  Archive03Icon,
  ArrowUp02Icon,
  Bug01Icon,
  Download04Icon,
  RefreshIcon,
  WifiDisconnected01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { AgentStatus, Project } from '@shared/agent-host'
import type { ReportOrigin } from '@shared/report'
import type { AgentId, UserContent } from '@shared/thread'
import { unarchiveProject, unarchiveSession } from '@renderer/app/actions'
import { ChatComposer } from '@renderer/components/affect/chat-composer'
import { ThemeRegionBackground } from '@renderer/components/theme-region-background'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { openInstall, type MissingCopy } from '@renderer/features/settings/harness-install'
import { connectionText } from '@renderer/features/settings/host-text'
import { HostAwayAction } from '@renderer/features/shell/host-away-action'
import { useSideChat } from '@renderer/features/side-window/side-context'
import { useThemeLayout } from '@renderer/features/theme-components/hooks'
import { errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { composerBoxHeightValue, useComposerHeight } from '@renderer/stores/composer-height'
import type { OtherHost } from '@renderer/stores/hosts'
import { openReport } from '@renderer/stores/report'
import { useSessionsStore } from '@renderer/stores/sessions'
import { TrayStyles } from './composer/affect-styles'
import { contentAttachments } from './composer/attachments'
import { COMPOSER_EDITOR_SIZE } from './composer/box-height'
import { SentAttachments, UserContentView } from './entries/user-content'
import { StatusGlint, TurnDots } from './turn-dots'
import { TurnClock } from './turn-status'

/**
 * The scroller every view of the column but the thread sits in. Like the thread's, it keeps the
 * scrollbar's gutter on its right whether or not it scrolls, so nothing moves sideways when one view
 * replaces another.
 */
export function ColumnScroller({
  className,
  children,
}: {
  className?: string
  children: ReactNode
}) {
  return (
    <div
      className={cn(
        'ks-column-scroller min-h-0 flex-1 overflow-y-auto scrollbar-gutter-stable',
        className,
      )}
    >
      {children}
    </div>
  )
}

/**
 * A thread's shape while it loads: a message and a reply at their real sizes and spacing. It fades
 * in late, so a thread that loads at once shows nothing in between.
 */
export function ThreadSkeleton({ className }: { className?: string }) {
  return (
    <div
      className={cn(
        'ks-thread__column mx-auto flex w-full animate-in flex-col px-8 pt-8 fade-in fill-mode-backwards delay-200 animation-duration-(--duration-slow)',
        className,
      )}
      aria-hidden
    >
      <Skeleton className="ml-auto h-[calc(42px*var(--ui-scale))] w-2/5 rounded-2xl" />
      {/* Bars of 10 px on the prose's 26 px lines, and a folded run's shorter line between. */}
      <div className="flex flex-col gap-4 pt-12">
        <Skeleton className="h-2.5 w-11/12" />
        <Skeleton className="h-2.5 w-4/5" />
      </div>
      <Skeleton className="mt-6 h-2.5 w-44 opacity-60" />
      <div className="flex flex-col gap-4 pt-6">
        <Skeleton className="h-2.5 w-full" />
        <Skeleton className="h-2.5 w-10/12" />
        <Skeleton className="h-2.5 w-3/5" />
      </div>
    </div>
  )
}

const NO_LINES: string[] = []

type SessionT = ReturnType<typeof useTranslation<'session'>>['t']

/** Whether a start's install is Claude Code's SDK, the only one a start installs by itself. */
function useInstallsSdk(agentId: AgentId, hostId: string | null): boolean {
  return useAgentsStore((s) => !!agentsOn(s, hostId).byId[agentId]?.package?.isSdk)
}

/** "Starting Codex...", "Starting session...", or what a start installs: "Installing Claude Agent SDK...". */
function startLine(
  t: SessionT,
  state: AgentStatus['state'] | undefined,
  sdk: boolean,
  agentId: AgentId,
  hostId: string | null,
): string {
  if (state === 'installing' && sdk) return t('agentStart.installingSdk')
  if (state === 'installing') {
    return t('agentStart.installing', { agent: agentName(agentId, hostId) })
  }
  if (state === 'ready') return t('agentStart.startingSession')
  return t('agentStart.starting', { agent: agentName(agentId, hostId) })
}

/** Label carrying the thread's composited glint sweep while work or startup is in flight. */
function StatusGlintLabel({ text, className }: { text: string; className?: string }) {
  return (
    <span
      className={cn('ks-status__label ks-status__label--shimmer min-w-0 truncate', className)}
      data-text={text}
    >
      {text}
      <StatusGlint text={text} />
    </span>
  )
}

/** "Starting Codex…" with the latest lines the agent printed, or "Installing Codex…" with npm's. */
export function StartingAgent({ agentId, hostId }: { agentId: AgentId; hostId: string | null }) {
  const { t } = useTranslation('session')
  const progress = useAgentsStore((s) => agentsOn(s, hostId).byId[agentId]?.progress ?? NO_LINES)
  const state = useAgentsStore((s) => agentsOn(s, hostId).byId[agentId]?.state)
  const sdk = useInstallsSdk(agentId, hostId)
  const label = startLine(t, state, sdk, agentId, hostId)
  return (
    <div className="flex flex-col items-center gap-2 px-6 pt-6 pb-2 text-center" role="status">
      <span className="inline-flex items-center gap-2 text-ui text-muted-foreground">
        <TurnDots phase="working" className={cn(state === 'installing' && 'text-info')} />
        <StatusGlintLabel text={label} />
      </span>
      {progress.length > 0 && (
        <div className="flex max-w-[calc(560px*var(--ui-scale))] flex-col gap-0.5 font-mono text-meta text-tertiary">
          {progress.slice(-3).map((line, i) => (
            <span
              key={`${i}-${line}`}
              className="truncate animate-in fade-in animation-duration-(--duration-base)"
            >
              {line}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Disabled ChatComposer shell shared by `StartingComposer` and `ComposerPlaceholder`, matching the
 * live session composer's card, editor height, tool row, and tray height so nothing shifts when
 * the live composer takes over.
 */
function ComposerFramePlaceholder({
  label,
  field,
  send,
  foot,
}: {
  label: string
  field: ReactNode
  send: ReactNode
  foot?: ReactNode
}) {
  const inSide = useSideChat() !== null
  const fixed = useComposerHeight((s) => (inSide ? null : s.height))
  const footLayout = useThemeLayout('composer.foot')
  const showFoot = !inSide && footLayout?.show !== false && footLayout?.at !== 'window.bottom'
  const editorStyle: CSSProperties = {
    minHeight: COMPOSER_EDITOR_SIZE.minHeight,
    lineHeight: COMPOSER_EDITOR_SIZE.lineHeight,
    ...(fixed !== null ? { height: composerBoxHeightValue(fixed) } : {}),
  }
  return (
    <div className="kettu-composer" data-kettu-region="composer" data-starting="">
      <ThemeRegionBackground region="composer" />
      <ChatComposer
        field={
          <div className="kettu-prompt" data-disabled="">
            <div
              className="kettu-prompt__editor flex items-start text-(length:--thread-prose-size) text-(--ui-ccc-hint)"
              style={editorStyle}
            >
              {field}
            </div>
          </div>
        }
        addSections={[]}
        approvalModes={[]}
        models={[]}
        voice={false}
        send={send}
        labels={{
          composer: label,
          add: '',
          addMenu: '',
          approvalMenu: '',
          selected: () => '',
          voiceInput: '',
          discardRecording: '',
          useRecording: '',
        }}
        foot={
          showFoot ? (
            <div className="ui-as-composer__tray kettu-tray">
              <TrayStyles />
              {foot}
            </div>
          ) : null
        }
      />
    </div>
  )
}

/**
 * The composer's frame while a session opens, saying what it waits for where the prompt goes:
 * "Starting Codex…", or "Loading the conversation…" once the agent runs, with the agent's latest
 * line under it. The composer takes its place without a shift.
 */
export function ComposerPlaceholder({
  agentId,
  hostId,
}: {
  agentId: AgentId
  hostId: string | null
}) {
  const { t } = useTranslation('session')
  const name = agentName(agentId, hostId)
  const progress = useAgentsStore((s) => agentsOn(s, hostId).byId[agentId]?.progress.at(-1))
  const state = useAgentsStore((s) => agentsOn(s, hostId).byId[agentId]?.state)
  const sdk = useInstallsSdk(agentId, hostId)
  const text =
    state === 'ready' ? t('agentStart.loading') : startLine(t, state, sdk, agentId, hostId)
  return (
    <ComposerFramePlaceholder
      label={t('newSession.messageAgent', { agent: name })}
      field={
        <div role="status" className="flex min-w-0 flex-1 items-center text-muted-foreground">
          <span className="flex min-w-0 animate-in items-center gap-2 fade-in fill-mode-backwards delay-200 animation-duration-(--duration-base)">
            <TurnDots phase="working" className={cn(state === 'installing' && 'text-info')} />
            <StatusGlintLabel text={text} />
          </span>
        </div>
      }
      send={
        <button type="button" className="ui-ccc__send" disabled tabIndex={-1} aria-hidden="true">
          <HugeiconsIcon icon={ArrowUp02Icon} strokeWidth={1.9} aria-hidden />
        </button>
      }
      foot={
        progress && (
          <span
            key={progress}
            className="truncate px-1.5 font-mono text-meta text-tertiary animate-in fade-in animation-duration-(--duration-base)"
          >
            {progress}
          </span>
        )
      }
    />
  )
}

/**
 * The last row of a composer whose session is not there yet: empty, or the agent that has to start
 * for it, with the latest line it printed. The conversation itself says when it could not be read.
 */
export function OpeningFoot({
  agentId,
  hostId,
  failed,
  error,
}: {
  agentId: AgentId
  hostId: string | null
  failed: boolean
  error: string | null
}) {
  const { t } = useTranslation('session')
  const layout = useThemeLayout('composer.foot')
  const progress = useAgentsStore((s) => agentsOn(s, hostId).byId[agentId]?.progress.at(-1))
  const state = useAgentsStore((s) => agentsOn(s, hostId).byId[agentId]?.state)
  const sdk = useInstallsSdk(agentId, hostId)
  const starts = state === 'starting' || state === 'installing'
  if (layout?.show === false || layout?.at === 'window.bottom') return null
  return (
    <div className="ui-as-composer__tray kettu-tray">
      <TrayStyles />
      {error ? (
        <p className="kettu-tray__error" role="alert" title={error}>
          {error}
        </p>
      ) : failed ? null : (
        <div role="status" className={cn(!starts && 'sr-only', 'min-w-0 px-1.5 text-meta')}>
          {starts ? (
            <span className="flex min-w-0 animate-in items-center gap-2 text-muted-foreground fade-in fill-mode-backwards delay-200 animation-duration-(--duration-base)">
              <TurnDots phase="working" className={cn(state === 'installing' && 'text-info')} />
              <StatusGlintLabel text={startLine(t, state, sdk, agentId, hostId)} />
              {progress && (
                <span className="min-w-0 truncate font-mono text-tertiary">{progress}</span>
              )}
            </span>
          ) : (
            t('agentStart.loading')
          )}
        </div>
      )}
    </div>
  )
}

/**
 * The first message of a session being created, as its thread will show it, with Kettu's native
 * TurnDots status line and elapsed timer under it so a send shows live progress at once.
 */
export function FirstMessage({
  agentId,
  hostId,
  content,
  startedAt,
  doing,
}: {
  agentId: AgentId
  hostId: string | null
  content: UserContent[]
  startedAt?: number
  /** What goes on until the session shows, where it is not an agent that starts. */
  doing?: string
}) {
  const { t } = useTranslation('session')
  const progress = useAgentsStore((s) => agentsOn(s, hostId).byId[agentId]?.progress ?? NO_LINES)
  const state = useAgentsStore((s) => agentsOn(s, hostId).byId[agentId]?.state)
  const sdk = useInstallsSdk(agentId, hostId)
  const label = doing ?? startLine(t, state, sdk, agentId, hostId)
  const attachments = contentAttachments(content)
  const rest = content.filter((c) => c.type !== 'ref' || c.ref.kind !== 'attachment')
  return (
    <ColumnScroller className="ks-thread">
      <div className="ks-thread__column mx-auto flex w-full flex-col px-8 pt-8">
        {/* As the thread shows a user entry, so nothing moves when the session takes over. */}
        <div className="ks-user">
          {attachments.length > 0 && (
            <div className="flex w-full justify-end pb-1">
              <SentAttachments sessionId={null} entryId={null} attachments={attachments} />
            </div>
          )}
          {rest.length > 0 && (
            <div className="ks-user__bubble">
              <UserContentView content={rest} />
            </div>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <div role="status" className="ks-status" data-after-sent="">
            <TurnDots phase="working" className={cn(state === 'installing' && 'text-info')} />
            {startedAt !== undefined && (
              <>
                <span aria-live="off">
                  <TurnClock since={startedAt} />
                </span>
                <i aria-hidden>·</i>
              </>
            )}
            <StatusGlintLabel text={label} />
          </div>
          {progress.length > 0 && (
            <div className="flex flex-col gap-0.5 pl-5">
              {progress.slice(-3).map((line, i) => (
                <span
                  key={`${i}-${line}`}
                  className="truncate font-mono text-meta text-tertiary animate-in fade-in animation-duration-(--duration-base)"
                >
                  {line}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </ColumnScroller>
  )
}

/**
 * Disabled composer frame shown below a pending first message while the session starts,
 * keeping the exact column width and scrollbar gutter of the live session composer.
 */
export function StartingComposer({
  ref,
  agentId,
  hostId,
  error = false,
  gutter,
}: {
  ref?: Ref<HTMLDivElement>
  agentId: AgentId
  hostId: string | null
  error?: boolean
  gutter: number
}) {
  const { t } = useTranslation('session')
  const name = agentName(agentId, hostId)
  const state = useAgentsStore((s) => agentsOn(s, hostId).byId[agentId]?.state)
  const sdk = useInstallsSdk(agentId, hostId)
  const placeholder = error
    ? t('pending.notRunning', { agent: name })
    : startLine(t, state, sdk, agentId, hostId)
  return (
    <div
      ref={ref}
      className="ks-composer-gutter flex max-h-full min-h-0 shrink flex-col"
      style={{ '--kb-gutter': `${gutter}px` } as CSSProperties}
    >
      <div className="ks-composer-gutter__inner flex min-h-0 flex-col px-8 pb-6">
        <div
          data-thread-column=""
          className="ks-composer-column mx-auto flex min-h-0 w-full max-w-(--thread-column) flex-col gap-2"
        >
          <div className="flex min-h-0 flex-col">
            <ComposerFramePlaceholder
              label={t('newSession.messageAgent', { agent: name })}
              field={<span className="min-w-0 truncate">{placeholder}</span>}
              send={
                <button
                  type="button"
                  className="ui-ccc__send"
                  disabled
                  tabIndex={-1}
                  aria-hidden="true"
                >
                  {error ? (
                    <HugeiconsIcon icon={ArrowUp02Icon} strokeWidth={1.9} aria-hidden />
                  ) : (
                    <TurnDots
                      phase="working"
                      className={cn(state === 'installing' && 'text-info')}
                    />
                  )}
                </button>
              }
            />
          </div>
        </div>
      </div>
    </div>
  )
}

/** The error and its detail, with Retry and Export diagnostics. */
export function FailedState({
  title,
  message,
  note,
  detail,
  onRetry,
  report,
  action,
}: {
  title: string
  message: string
  /** Why it failed and what fixes it, when Kettu knows. */
  note?: string
  detail?: string
  onRetry?: () => void
  /** What the report carries of where it failed, and the host it failed on. */
  report?: { hostId: string | null; sessionId?: string; agentId?: AgentId }
  /** The button that fixes it, before Retry. */
  action?: ReactNode
}) {
  return (
    <div
      className="flex min-w-0 animate-in flex-col gap-2.5 rounded-xl bg-card px-3.5 py-3 shadow-card fade-in animation-duration-(--duration-base)"
      role="alert"
    >
      <div className="flex min-w-0 items-start gap-2">
        <HugeiconsIcon
          icon={AlertCircleIcon}
          strokeWidth={1.9}
          aria-hidden
          className="mt-px size-4 shrink-0 text-danger"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-ui font-medium wrap-anywhere">{title}</span>
          <span className="text-ui wrap-anywhere text-muted-foreground" data-selectable="">
            {message}
          </span>
          {note && <span className="pt-1 text-ui wrap-anywhere">{note}</span>}
        </div>
      </div>
      {detail && (
        <pre
          data-selectable=""
          className="max-h-40 min-w-0 overflow-auto rounded-lg bg-muted px-2.5 py-2 font-mono text-meta leading-relaxed wrap-anywhere whitespace-pre-wrap text-muted-foreground"
        >
          {detail}
        </pre>
      )}
      <FailedActions
        className="pl-6"
        onRetry={onRetry}
        report={report}
        error={detail ? `${message}\n${detail}` : message}
        action={action}
      />
    </div>
  )
}

/** A failure's next steps: Retry, and Report a problem with the error and where it happened. */
export function FailedActions({
  onRetry,
  retrying = false,
  report,
  origin = 'error',
  error,
  className,
  action,
}: {
  onRetry?: () => void
  retrying?: boolean
  report?: { hostId: string | null; sessionId?: string; agentId?: AgentId }
  /** What failed, which the report's description starts from. */
  origin?: ReportOrigin
  error: string
  className?: string
  /** The button that fixes it, which comes first in Retry's place as the main action. */
  action?: ReactNode
}) {
  const { t } = useTranslation(['session', 'common'])
  return (
    <div className={cn('flex flex-wrap items-center gap-1.5', className)}>
      {action}
      {onRetry && (
        <Button
          size="compact"
          variant={action ? 'outline' : undefined}
          disabled={retrying}
          onClick={onRetry}
        >
          {retrying ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <HugeiconsIcon
              icon={RefreshIcon}
              strokeWidth={1.9}
              aria-hidden
              data-icon="inline-start"
            />
          )}
          {t('common:actions.retry')}
        </Button>
      )}
      <Button
        variant="outline"
        size="compact"
        onClick={() =>
          void openReport({
            hostId: report?.hostId ?? null,
            origin,
            context: {
              sessionId: report?.sessionId ?? null,
              agentId: report?.agentId ?? null,
              error,
            },
          })
        }
      >
        <HugeiconsIcon icon={Bug01Icon} strokeWidth={1.9} aria-hidden data-icon="inline-start" />
        {t('failed.reportProblem')}
      </Button>
    </div>
  )
}

/** Install, which opens the install window, or that the install runs. */
export function InstallCopyButton({ missing }: { missing: MissingCopy }) {
  const { t } = useTranslation('session')
  return (
    <Button
      size="compact"
      disabled={missing.installing}
      onClick={() => void openInstall(missing.harness)}
    >
      {missing.installing ? (
        <Spinner data-icon="inline-start" />
      ) : (
        <HugeiconsIcon
          icon={Download04Icon}
          strokeWidth={1.9}
          aria-hidden
          data-icon="inline-start"
        />
      )}
      {t(missing.installing ? 'failed.installing' : 'failed.install')}
    </Button>
  )
}

/** Thin hairline strip inside the thread bottom after an agent posts an Inbox summary and auto-archives. */
export function AutoArchivedThreadBar({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('session')
  const shown = useSessionsStore((s) => {
    const summary = s.byId[sessionId]
    return Boolean(summary && summary.archivedAt != null && summary.autoArchived != null)
  })
  const [restoring, setRestoring] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!shown) return null
  const restore = async () => {
    if (restoring) return
    setRestoring(true)
    setError(null)
    try {
      await unarchiveSession(sessionId)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setRestoring(false)
    }
  }
  return (
    <div
      className="ks-auto-archived-bar mt-6 flex flex-col gap-2 border-t border-border-subtle pt-4"
      data-kettu-region="session-auto-archived-bar"
    >
      <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
        <HugeiconsIcon
          icon={Archive03Icon}
          strokeWidth={1.8}
          aria-hidden
          className="size-4 shrink-0"
        />
        <span className="min-w-0 flex-1">{t('view.autoArchivedLine')}</span>
        <Button
          variant="outline"
          size="sm"
          className="ks-btn shrink-0"
          disabled={restoring}
          onClick={() => void restore()}
        >
          {t('view.restore')}
        </Button>
      </div>
      {error && (
        <p role="alert" className="min-w-0 px-1 text-xs wrap-anywhere text-danger">
          {error}
        </p>
      )}
    </div>
  )
}

/** In place of the composer: an archived session stays readable, and takes no further message. */
export function ArchivedComposer({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('session')
  const botMoved = useSessionsStore((s) => s.byId[sessionId]?.botMoved === true)
  const [restoring, setRestoring] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const restore = async () => {
    setRestoring(true)
    setError(null)
    try {
      await unarchiveSession(sessionId)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setRestoring(false)
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="ks-bar">
        <HugeiconsIcon
          icon={Archive03Icon}
          strokeWidth={1.9}
          aria-hidden
          className="ks-bar__icon size-4 shrink-0"
        />
        <p>{t(botMoved ? 'view.botMovedComposer' : 'view.archivedComposer')}</p>
        {!botMoved && (
          <Button
            variant="outline"
            className="ks-btn"
            disabled={restoring}
            onClick={() => void restore()}
          >
            {t('view.restore')}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="min-w-0 px-1 text-xs wrap-anywhere text-danger">
          {error}
        </p>
      )}
    </div>
  )
}

/** In place of the composer when the session's owning project is archived. */
export function ArchivedProjectComposer({ project }: { project: Project }) {
  const { t } = useTranslation('session')
  const [restoring, setRestoring] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const restore = async () => {
    setRestoring(true)
    setError(null)
    try {
      await unarchiveProject(project.path)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setRestoring(false)
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="ks-bar">
        <HugeiconsIcon
          icon={Archive03Icon}
          strokeWidth={1.9}
          aria-hidden
          className="ks-bar__icon size-4 shrink-0"
        />
        <p>{t('view.archivedProjectComposer', { project: project.name })}</p>
        <Button
          variant="outline"
          className="ks-btn"
          disabled={restoring}
          onClick={() => void restore()}
        >
          {t('view.restoreProject')}
        </Button>
      </div>
      {error && (
        <p role="alert" className="min-w-0 px-1 text-xs wrap-anywhere text-danger">
          {error}
        </p>
      )}
    </div>
  )
}

/**
 * A session whose host is offline: in place of the thread while none was read, or of the composer
 * under the one that was. It opens again by itself once the host is back.
 */
export function HostAway({ host, inline = false }: { host: OtherHost; inline?: boolean }) {
  const { t } = useTranslation('session')
  const { t: ts } = useTranslation('settings')
  const now = useNow()
  const state = connectionText(ts, host, now)
  if (inline) {
    return (
      <div role="status" className="ks-bar">
        <HugeiconsIcon
          icon={WifiDisconnected01Icon}
          strokeWidth={1.9}
          aria-hidden
          className="ks-bar__icon size-4 shrink-0"
        />
        <span className="min-w-0 flex-1 text-pretty">
          {t('host.awayComposer', { name: host.name, state })}
        </span>
        <HostAwayAction
          connection={host.connection}
          hostId={host.id}
          isWsl={host.wsl !== undefined}
          className="ks-btn"
        />
      </div>
    )
  }
  return (
    <div
      role="status"
      className="flex max-w-[calc(24rem*var(--ui-scale))] animate-in flex-col items-center gap-1.5 text-center fade-in animation-duration-(--duration-slow)"
    >
      <HugeiconsIcon
        icon={WifiDisconnected01Icon}
        strokeWidth={1.9}
        aria-hidden
        className="mb-1 size-5 text-icon"
      />
      <span className="text-ui font-medium text-primary">
        {t('host.away', { name: host.name })}
      </span>
      <span className="text-ui text-pretty text-tertiary">{t('host.awayBody', { state })}</span>
      <HostAwayAction
        connection={host.connection}
        hostId={host.id}
        isWsl={host.wsl !== undefined}
        className="mt-2"
      />
    </div>
  )
}
