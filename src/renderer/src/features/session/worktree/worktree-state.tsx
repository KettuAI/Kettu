import { useEffect, useState } from 'react'
import {
  AlertCircleIcon,
  ArrowRight01Icon,
  FolderRemoveIcon,
  InformationCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { SessionWorktree, WorktreeFailure } from '@shared/git'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Glyph } from '@renderer/features/shell/glyph'
import { askRemoveWorktree } from '@renderer/features/worktrees/remove-worktree-model'
import { openProjectSettings } from '@renderer/features/project-settings/project-settings-model'
import { errorMessage, host } from '@renderer/lib/host'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { StateDetailText, StateRow, TrayButton } from '../tray-state'
import { TurnDots } from '../turn-dots'
import { WORKTREE_ICON } from './worktree-icon'

// How often the setup output is read while it runs and is shown.
const POLL_MS = 2000
// The failure's last lines Details shows; the rest is in Show output.
const FAILURE_LINES = 6

interface SetupLog {
  log: string | null
  error: string | null
}

/**
 * The setup output, read while `active`, and while `live` every 2 s from where the last read
 * ended, so a long run is not read whole each time.
 */
function useSetupLog(sessionId: string, active: boolean, live: boolean): SetupLog {
  const [state, setState] = useState<SetupLog>({ log: null, error: null })
  useEffect(() => {
    if (!active) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let log: string | null = null
    // Where the output read so far ends; unknown from a host that answers with the whole of it.
    let end: number | undefined
    const read = () => {
      host('worktrees.setupLog', { sessionId, ...(end === undefined ? {} : { from: end }) }).then(
        (read) => {
          if (stopped) return
          log = log !== null && end !== undefined && read.start === end ? log + read.log : read.log
          end = read.end
          setState({ log, error: null })
        },
        (error: unknown) => !stopped && setState((s) => ({ ...s, error: errorMessage(error) })),
      )
      if (live) timer = setTimeout(read, POLL_MS)
    }
    read()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [sessionId, active, live])
  return state
}

function lastLines(text: string, count: number): string {
  return text.trimEnd().split(/\r?\n/).slice(-count).join('\n')
}

/**
 * The tray's row where a session's worktree is not ready: being created or prepared, its
 * preparation failed, or its folder is gone and the next message recreates it.
 */
export function WorktreeState({
  sessionId,
  worktree,
}: {
  sessionId: string
  worktree: SessionWorktree
}) {
  switch (worktree.state) {
    case 'creating':
    case 'setup':
      return <PreparingRow sessionId={sessionId} creating={worktree.state === 'creating'} />
    case 'setup-failed':
      return <SetupFailedRow sessionId={sessionId} failure={worktree.failure} />
    case 'missing':
    case 'removed':
      return <MissingRow branch={worktree.branch} missing={worktree.state === 'missing'} />
    case 'gone':
      return <GoneRow />
    default:
      return null
  }
}

function PreparingRow({ sessionId, creating }: { sessionId: string; creating: boolean }) {
  const { t } = useTranslation('session')
  const [open, setOpen] = useState(false)
  const { log, error } = useSetupLog(sessionId, !creating, !creating)
  const last = log ? lastLines(log, 1).trim() : ''
  const [skipping, setSkipping] = useState(false)
  const [skipError, setSkipError] = useState<string | null>(null)
  // Stops the setup and goes on in the worktree as it is, as Skip does after a failure.
  const skip = () => {
    setSkipping(true)
    setSkipError(null)
    host('worktrees.skipSetup', { sessionId })
      .catch((e: unknown) => setSkipError(errorMessage(e)))
      .finally(() => setSkipping(false))
  }
  const title = t(creating ? 'worktree.creating' : 'worktree.preparing')
  return (
    <>
      <StateRow
        kind="worktree-preparing"
        tone="neutral"
        live
        data-state="worktree-preparing"
        mark={<TurnDots phase="working" slower={1.5} className="ks-row__dots" />}
        title={title}
        note={last ? <span className="ks-row__mono">{last}</span> : undefined}
        said={last}
        busy
        error={skipError}
        hint={skipError ?? (last ? `${title} · ${last}` : title)}
        actions={
          creating
            ? undefined
            : [
                {
                  id: 'skip',
                  label: t('worktree.skip'),
                  variant: 'ghost',
                  disabled: skipping,
                  onPress: skip,
                },
                {
                  id: 'output',
                  label: t('worktree.showOutput'),
                  variant: 'quiet',
                  onPress: () => setOpen(true),
                  trail: <Glyph icon={ArrowRight01Icon} size={12} />,
                },
              ]
        }
      />
      <OutputDialog open={open} onOpenChange={setOpen} log={log} error={error} />
    </>
  )
}

function failureText(
  t: ReturnType<typeof useTranslation<'session'>>['t'],
  failure: WorktreeFailure,
) {
  if (failure.stage === 'copy') return t('worktree.failedCopy')
  return failure.exitCode === null
    ? t('worktree.failedStopped')
    : t('worktree.failedSetup', { code: failure.exitCode })
}

function SetupFailedRow({
  sessionId,
  failure,
}: {
  sessionId: string
  failure: WorktreeFailure | undefined
}) {
  const { t } = useTranslation('session')
  const { t: sidebar } = useTranslation('sidebar')
  const summary = useSessionsStore((s) => s.byId[sessionId])
  const project = useProjectsStore((s) =>
    failure?.timedOut && summary ? findProjectForSession(s.projects, summary) : undefined,
  )
  const [busy, setBusy] = useState<'retry' | 'skip' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const output = useSetupLog(sessionId, open, false)
  const detail = failure?.message ? lastLines(failure.message, FAILURE_LINES) : ''
  // As the title, since the actions leave a note too little room for it.
  const timedOut = failure?.timedOut && failure.minutes !== undefined
  const title = timedOut
    ? t('worktree.failedTimedOut', { minutes: failure.minutes })
    : t('worktree.failedTitle')
  const note = timedOut ? undefined : failure ? failureText(t, failure) : t('worktree.failedWaits')

  const run = (action: 'retry' | 'skip') => {
    setBusy(action)
    setError(null)
    const request =
      action === 'retry'
        ? host('worktrees.retrySetup', { sessionId })
        : host('worktrees.skipSetup', { sessionId })
    request.catch((e: unknown) => setError(errorMessage(e))).finally(() => setBusy(null))
  }

  return (
    <>
      <StateRow
        kind="worktree-failed"
        tone="danger"
        data-state="worktree-failed"
        mark={<Glyph icon={AlertCircleIcon} size={15} />}
        title={title}
        note={note}
        error={error}
        hint={[title, error ?? note].filter(Boolean).join(' · ')}
        busy={busy !== null}
        actions={[
          ...(project
            ? [
                {
                  id: 'limit',
                  label: t('worktree.changeLimit'),
                  variant: 'ghost' as const,
                  onPress: () => openProjectSettings(project, 'worktrees'),
                },
              ]
            : []),
          {
            id: 'skip',
            label: t('worktree.skip'),
            variant: 'ghost',
            disabled: busy !== null,
            onPress: () => run('skip'),
          },
          {
            id: 'retry',
            label: t('worktree.retry'),
            variant: 'ink',
            main: true,
            disabled: busy !== null,
            onPress: () => run('retry'),
            lead: busy === 'retry' && <TurnDots phase="working" className="ks-row__dots" />,
          },
        ]}
        details={
          <>
            {detail && <StateDetailText>{detail}</StateDetailText>}
            <p className="ks-state__note">{t('worktree.failedWaits')}</p>
            <div className="ks-state__actions">
              <TrayButton variant="quiet" onClick={() => setOpen(true)}>
                {t('worktree.showOutput')}
              </TrayButton>
              {summary && (
                <TrayButton
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => void askRemoveWorktree(summary)}
                >
                  <Glyph icon={FolderRemoveIcon} size={13} />
                  {sidebar('worktree.menu')}
                </TrayButton>
              )}
            </div>
          </>
        }
      />
      <OutputDialog open={open} onOpenChange={setOpen} log={output.log} error={output.error} />
    </>
  )
}

function MissingRow({ branch, missing }: { branch: string; missing: boolean }) {
  const { t } = useTranslation('session')
  const title = t(missing ? 'worktree.missingTitle' : 'worktree.removedTitle')
  const said = t('worktree.recreate', { branch }).replace('<branch/>', branch)
  return (
    <StateRow
      kind="worktree-missing"
      tone="neutral"
      live
      data-state="worktree-missing"
      mark={<Glyph icon={InformationCircleIcon} size={15} />}
      title={title}
      note={
        <Trans
          t={t}
          i18nKey="worktree.recreate"
          components={{ branch: <span className="ks-row__mono ks-row__branch">{branch}</span> }}
        />
      }
      said={said}
      hint={`${title} · ${said}`}
    />
  )
}

function GoneRow() {
  const { t } = useTranslation('session')
  const title = t('worktree.goneTitle')
  const note = t('worktree.goneRecreate')
  return (
    <StateRow
      kind="worktree-gone"
      tone="neutral"
      live
      data-state="worktree-gone"
      mark={<Glyph icon={InformationCircleIcon} size={15} />}
      title={title}
      note={note}
      hint={`${title} · ${note}`}
    />
  )
}

/** The setup command's whole output, in mono on the code surface. */
function OutputDialog({
  open,
  onOpenChange,
  log,
  error,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  log: string | null
  error: string | null
}) {
  const { t } = useTranslation('session')
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="wide" showCloseButton>
        <DialogHeader>
          <DialogTitle>{t('worktree.outputTitle')}</DialogTitle>
        </DialogHeader>
        {error ? (
          <p className="text-ui text-danger">{t('worktree.outputFailed', { message: error })}</p>
        ) : log === null ? (
          <Skeleton className="h-64 w-full rounded-lg" />
        ) : (
          <pre
            data-selectable=""
            className="max-h-[calc(85vh-9rem)] min-h-24 overflow-auto rounded-lg bg-code-block px-3 py-2.5 font-mono text-code whitespace-pre-wrap shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)] [overflow-wrap:anywhere]"
          >
            {log.trim() === '' ? (
              <span className="font-sans text-tertiary">{t('worktree.noOutput')}</span>
            ) : (
              log
            )}
          </pre>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** In place of the composer once the session's worktree and branch are both gone. */
export function WorktreeGoneComposer() {
  const { t } = useTranslation('session')
  return (
    <div className="ks-bar">
      <Glyph icon={WORKTREE_ICON} className="ks-bar__icon size-4 shrink-0" />
      <p>{t('worktree.gone')}</p>
    </div>
  )
}
