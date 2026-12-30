import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  ArrowLeft01Icon,
  Copy01Icon,
  FileViewIcon,
  GithubIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  REPORT_EXTRAS,
  reportIssueUrl,
  type PreparedReport,
  type ReportExtra,
  type ReportFileView,
  type ReportRange,
  type ReportSubmitResult,
} from '@shared/report'
import { createReportFormController } from '@shared/report-dialog'
import type { AgentId } from '@shared/thread'
import { SegmentedControl } from '@renderer/components/segmented-control'
import { Button, buttonVariants } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { DialogNote, DialogOption, DialogOptionGroup } from '@renderer/components/ui/dialog-parts'
import { Spinner } from '@renderer/components/ui/spinner'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { recordAction } from '@renderer/lib/action-log'
import { copyOrTell } from '@renderer/lib/clipboard'
import { glideRef } from '@renderer/lib/row-glide'
import { errorLogSummary, errorMessage, hostAt } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { signIn, useAccountStore } from '@renderer/stores/account'
import { useConnectionStore } from '@renderer/stores/connection'
import { agentName } from '@renderer/stores/agents'
import { useHostCloudOff } from '@renderer/stores/host-scope'
import { useOtherHost } from '@renderer/stores/hosts'
import {
  closeReport,
  isReportDialogActive,
  isReportSaveOnly,
  useReportStore,
  type ReportDialog as Opened,
} from '@renderer/stores/report'
import { useWebHostStore } from '@renderer/stores/web-host'
import { answerReportEntry, NOT_SUBMITTED, prepare, submit } from './report-flow'
import { reportPrefill, type PrefillText } from './report-prefill'

const SENSITIVE: ReadonlySet<ReportExtra> = new Set(['messages', 'verbose', 'dumps'])

/** The agent's draft of the description: on its way, in the box, or not to be had. */
type Draft =
  | { state: 'writing' }
  | { state: 'written'; agent: string | null; fallbackFrom?: string | null }
  | { state: 'unavailable' }

/** Report a problem: what happened, the range, the extras, a look at the files, then save. */
export function ReportDialog() {
  const dialog = useReportStore((s) => s.dialog)
  return (
    <Dialog
      open={dialog !== null}
      onOpenChange={(open) => {
        if (!open && dialog) closeReport(dialog.key)
      }}
    >
      <DialogContent showCloseButton>
        {dialog && <ReportForm key={dialog.key} dialog={dialog} />}
      </DialogContent>
    </Dialog>
  )
}

function ReportForm({ dialog }: { dialog: Opened }) {
  const { t, i18n } = useTranslation(['report', 'common'])
  const other = useOtherHost(dialog.hostId)
  // A description that came with the dialog, such as an agent's own report, is left as it is.
  const supplied = dialog.description !== undefined
  const [prefill] = useState(() =>
    supplied
      ? ''
      : reportPrefill(
          {
            origin: dialog.origin,
            agent: dialog.context?.agentId
              ? agentName(dialog.context.agentId as AgentId, dialog.hostId)
              : null,
            error: dialog.context?.error ?? null,
          },
          // The catalog types each key's own values, which a key picked at run time cannot name.
          t as unknown as PrefillText,
        ),
  )
  // The agent host writes the draft, which one that answers nothing never would.
  const [undrafted] = useState(
    () =>
      supplied || (dialog.hostId === null && useConnectionStore.getState().silentSince !== null),
  )
  const [draft, setDraft] = useState<Draft | null>(undrafted ? null : { state: 'writing' })
  // A screenshot is of this window, and only main can take it.
  const offered = REPORT_EXTRAS.filter(
    (extra) => extra !== 'screenshot' || (dialog.hostId === null && !isWeb),
  )

  const [controller] = useState(() =>
    createReportFormController({
      dialogKey: dialog.key,
      initialDescription: dialog.description ?? prefill,
      initialRange: dialog.range,
      initialExtras: dialog.extras,
      offeredExtras: offered,
      context: dialog.context,
      isDialogActive: isReportDialogActive,
      closeDialog: closeReport,
      prepare: async (request) => {
        const { result, ref } = await prepare(dialog.hostId, request)
        if (!result.ok) return { ok: false, reason: result.reason }
        return { ok: true, report: result.report, ref }
      },
      submit: (bundle) => submit(dialog.hostId, bundle),
      save: (reportId) => window.kettu.report.save(reportId),
      discard: (reportId) => window.kettu.report.discard(reportId),
      onSettle: () => setDraft((now) => (now?.state === 'writing' ? null : now)),
      onAction: (name, files) => recordAction(name, { files }),
      onEntryAnswered: dialog.entry
        ? (outcome) => answerReportEntry(dialog.entry!, outcome)
        : undefined,
      onSaved: (path) => {
        const tr = i18n.getFixedT(null, 'report')
        toast(
          tr('saved'),
          isWeb
            ? undefined
            : {
                label: tr('showFile'),
                onClick: () => void window.kettu.shell.showItem(path).catch(() => {}),
              },
          { tone: 'success' },
        )
      },
    }),
  )
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot)

  // Dropped when the dialog closes; a new one replaces it when the choices change.
  useEffect(() => {
    controller.mount()
    return () => controller.dispose()
  }, [controller])

  useEffect(() => {
    if (undrafted) return
    let live = true
    hostAt(dialog.hostId, 'agents.draftReport', {
      origin: dialog.origin,
      sessionId: dialog.context?.sessionId ?? null,
      agentId: (dialog.context?.agentId ?? null) as AgentId | null,
      error: dialog.context?.error ?? null,
      language: i18n.language,
    }).then(
      (written) => {
        if (!live || controller.isSettled() || !controller.isAlive()) return
        if (written.draft === null) return setDraft(null)
        if (!controller.applyAgentDraft(written.draft)) return
        setDraft({
          state: 'written',
          agent: written.agent,
          fallbackFrom: written.fallbackFrom ?? null,
        })
      },
      (e: unknown) => {
        console.warn(`No draft of the report: ${errorLogSummary(e)}`)
        if (!live || controller.isSettled() || !controller.isAlive()) return
        // With nothing filled in there is nothing to explain: the box is as it always was.
        setDraft(prefill === '' ? null : { state: 'unavailable' })
      },
    )
    return () => {
      live = false
    }
    // Asked once, for the dialog as it opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // This computer's sign-in is known here; another host answers for its own.
  const local = dialog.hostId === null && !isWeb
  const signedIn = useAccountStore((s) => s.status?.state === 'signed-in')
  const signingIn = useAccountStore((s) => s.status?.state === 'signing-in')
  const webHostAccount = useWebHostStore((s) => s.host?.account)
  // When the target host turned Kettu cloud off, reports are only saved: nothing goes to Kettu.
  const cloudOff = useHostCloudOff(dialog.hostId)
  const mustSignIn = local && !signedIn && !cloudOff
  const webSaveOnly =
    isWeb &&
    isReportSaveOnly({
      hostId: dialog.hostId,
      isWeb,
      cloudOff,
      localSignedIn: signedIn,
      webHostAccount,
    })

  if (state.submitted) {
    return <Submitted report={state.submitted} onClose={() => closeReport(dialog.key)} />
  }
  if (state.viewing && state.prepared) {
    return <Contents report={state.prepared.report} onBack={() => controller.setViewing(false)} />
  }

  const ready = state.description.trim() !== ''
  const locked = state.busy !== null
  const selectedExtras = new Set(state.extras)
  const ranges = [
    ...(dialog.range.kind === 'span'
      ? [{ value: 'span', label: t('ranges.span'), disabled: locked }]
      : []),
    { value: 'hour', label: t('ranges.hour'), disabled: locked },
    { value: 'today', label: t('ranges.today'), disabled: locked },
    { value: 'twoDays', label: t('ranges.twoDays'), disabled: locked },
  ]
  const warn = state.extras.some((extra) => SENSITIVE.has(extra))
  const canSubmit = !cloudOff && !webSaveOnly
  const errorText =
    state.error === null
      ? null
      : state.error.kind === 'prepare'
        ? t(state.error.reason === 'too_large' ? 'tooLarge' : 'failed')
        : state.error.kind === 'submit'
          ? t(NOT_SUBMITTED[state.error.reason])
          : errorMessage(state.error.error)
  return (
    <form
      className="contents"
      onSubmit={(event) => {
        event.preventDefault()
        if (canSubmit && !mustSignIn) void controller.run('submit')
        else if (!canSubmit) void controller.run('save')
      }}
    >
      <DialogHeader>
        <DialogTitle className="truncate">
          {other ? t('titleOnHost', { name: other.name }) : t('title')}
        </DialogTitle>
      </DialogHeader>
      <div className="flex min-h-0 flex-col gap-3.5">
        <Field label={t('what')} htmlFor="report-what">
          <Textarea
            id="report-what"
            value={state.description}
            autoFocus
            disabled={locked}
            rows={3}
            maxLength={10_000}
            placeholder={t('whatPlaceholder')}
            className="max-h-50 min-h-20 resize-none text-control leading-[1.55]"
            onChange={(e) => {
              if (controller.setDescription(e.target.value)) setDraft(null)
            }}
          />
          {(draft || dialog.context) && (
            <p className="text-hint text-tertiary">
              {draft && (
                <span role="status">
                  {draft.state === 'writing' && (
                    <Spinner className="mr-1.5 inline size-3 align-[-0.125em]" />
                  )}
                  {draft.state === 'writing'
                    ? t('draft.writing')
                    : draft.state === 'unavailable'
                      ? t('draft.unavailable')
                      : draft.agent
                        ? draft.fallbackFrom
                          ? t('draft.writtenFallback', {
                              agent: draft.agent,
                              from: draft.fallbackFrom,
                            })
                          : t('draft.written', { agent: draft.agent })
                        : t('draft.writtenPlain')}{' '}
                </span>
              )}
              {dialog.context && t('context')}
            </p>
          )}
        </Field>
        <Field label={t('range')}>
          <SegmentedControl
            aria-label={t('range')}
            value={state.range.kind}
            segments={ranges}
            onChange={(value) => {
              controller.setRange(
                value === 'span'
                  ? dialog.range
                  : ({ kind: value as ReportRange['kind'] } as ReportRange),
              )
            }}
          />
        </Field>
        <Field label={t('extras.label')}>
          <DialogOptionGroup>
            {offered.map((extra) => (
              <DialogOption
                key={extra}
                checked={selectedExtras.has(extra)}
                disabled={locked}
                onCheckedChange={(on) => {
                  controller.setExtra(extra, on)
                }}
                label={t(`extras.${extra}`)}
              />
            ))}
          </DialogOptionGroup>
          {warn ? (
            <DialogNote tone="warn">{t('sensitive')}</DialogNote>
          ) : (
            <p className="text-hint text-tertiary">{t('always')}</p>
          )}
        </Field>
        {errorText !== null && <DialogNote tone="danger">{errorText}</DialogNote>}
        {mustSignIn && (
          <p className="flex items-center gap-1.5 text-hint text-tertiary">
            {t('signInToSubmit')}
            <Button
              type="button"
              variant="link"
              size="xs"
              className="px-0"
              disabled={signingIn}
              onClick={() => void signIn()}
            >
              {t('signIn')}
            </Button>
          </p>
        )}
      </div>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          size="md"
          disabled={!ready || locked}
          onClick={() => void controller.run('view')}
        >
          {state.busy === 'view' ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <HugeiconsIcon icon={FileViewIcon} strokeWidth={1.9} data-icon="inline-start" />
          )}
          {t('viewContents')}
        </Button>
        {canSubmit ? (
          <>
            <Button
              type="button"
              variant="outline"
              size="md"
              className="sm:mr-auto"
              disabled={!ready || locked}
              onClick={() => void controller.run('save')}
            >
              {state.busy === 'save' && <Spinner data-icon="inline-start" />}
              {t('save')}
            </Button>
            <Button type="submit" size="md" disabled={!ready || locked || mustSignIn}>
              {state.busy === 'submit' && <Spinner data-icon="inline-start" />}
              {t('submit')}
            </Button>
          </>
        ) : (
          <Button type="submit" size="md" className="sm:ml-auto" disabled={!ready || locked}>
            {state.busy === 'save' && <Spinner data-icon="inline-start" />}
            {t('save')}
          </Button>
        )}
      </DialogFooter>
    </form>
  )
}

/** The id the report was given, to copy, and the way to an issue that names it. */
function Submitted({
  report,
  onClose,
}: {
  report: Extract<ReportSubmitResult, { ok: true }>
  onClose: () => void
}) {
  const { t } = useTranslation(['report', 'common'])
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
    },
    [],
  )
  const copy = (): void => {
    void copyOrTell(report.id, () => {
      setCopied(true)
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => {
        copyTimer.current = null
        setCopied(false)
      }, 1500)
    })
  }
  return (
    <div className="contents">
      <DialogHeader>
        <DialogTitle>{t('submitted.title')}</DialogTitle>
      </DialogHeader>
      <div className="flex flex-col gap-3">
        <p className="text-control text-secondary">{t('submitted.body')}</p>
        <p className="text-hint text-tertiary">{t('submitted.points')}</p>
        <div className="flex items-center gap-2 rounded-lg bg-muted py-1.5 pr-1.5 pl-3">
          <span data-selectable="" className="flex-1 font-mono text-code text-primary">
            {report.id}
          </span>
          <Button type="button" variant="ghost" size="sm" onClick={copy}>
            <HugeiconsIcon
              icon={copied ? Tick02Icon : Copy01Icon}
              strokeWidth={1.9}
              data-icon="inline-start"
            />
            {copied ? t('submitted.copied') : t('submitted.copy')}
          </Button>
        </div>
      </div>
      <DialogFooter>
        <a
          href={reportIssueUrl(report)}
          target="_blank"
          rel="noreferrer"
          className={buttonVariants({ variant: 'outline', size: 'md' })}
        >
          <HugeiconsIcon icon={GithubIcon} strokeWidth={1.9} data-icon="inline-start" />
          {t('submitted.openIssue')}
        </a>
        <Button type="button" size="md" onClick={onClose}>
          {t('common:actions.done')}
        </Button>
      </DialogFooter>
    </div>
  )
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string
  htmlFor?: string
  children: ReactNode
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={htmlFor} className="text-hint font-medium text-secondary">
        {label}
      </label>
      {children}
    </div>
  )
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const attachFilesGlide = glideRef({
  resolve: (target) => target.closest('li > button'),
  ownsFill: (row) => row.matches('[aria-current="true"]'),
})

/** Every file of the bundle, each opened as it will be handed over. */
function Contents({ report, onBack }: { report: PreparedReport; onBack: () => void }) {
  const { t } = useTranslation('report')
  const [shown, setShown] = useState(report.files[0]?.path ?? null)
  // Kept with the file it shows, so another file shows nothing until its own comes.
  const [opened, setOpened] = useState<{
    path: string
    view: ReportFileView | { error: string }
  } | null>(null)
  const view = opened?.path === shown ? opened.view : null
  useEffect(() => {
    if (shown === null) return
    let live = true
    window.kettu.report.view(report.id, shown).then(
      (next) => live && setOpened({ path: shown, view: next }),
      (e: unknown) => live && setOpened({ path: shown, view: { error: errorMessage(e) } }),
    )
    return () => {
      live = false
    }
  }, [report.id, shown])
  return (
    <div className="contents">
      <DialogHeader className="flex-row items-center gap-1.5 pr-8">
        <Button variant="ghost" size="icon-sm" aria-label={t('back')} onClick={onBack}>
          <HugeiconsIcon icon={ArrowLeft01Icon} strokeWidth={1.9} />
        </Button>
        <DialogTitle className="truncate">{t('viewContents')}</DialogTitle>
        <span className="ml-auto text-hint text-tertiary tabular">
          {t('files', { count: report.files.length })} · {size(report.size)}
        </span>
      </DialogHeader>
      <div className="-mx-6 -mb-5 grid h-100 grid-cols-[minmax(0,13rem)_minmax(0,1fr)] overflow-hidden rounded-b-dialog border-t border-subtle">
        <ul
          ref={attachFilesGlide}
          className="relative isolate overflow-y-auto border-r border-subtle py-1.5 [--glide-fill-bg:var(--bg-subtle)]"
          aria-label={t('viewContents')}
        >
          {report.files.map((file) => (
            <li key={file.path}>
              <button
                type="button"
                aria-current={file.path === shown}
                onClick={() => setShown(file.path)}
                className={cn(
                  'flex w-full items-baseline gap-2 px-3 py-1 text-left text-control focus-visible:-outline-offset-2',
                  file.path === shown && 'bg-selected',
                )}
              >
                <span className="min-w-0 flex-1 truncate font-mono text-code">{file.path}</span>
                <span className="shrink-0 text-hint text-tertiary tabular">{size(file.size)}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="min-w-0 overflow-auto">
          {view === null ? (
            <div className="flex h-full items-center justify-center">
              <Spinner />
            </div>
          ) : 'error' in view ? (
            <p role="alert" className="p-3 text-hint text-danger">
              {view.error}
            </p>
          ) : view.kind === 'text' ? (
            <>
              {view.truncated && (
                <p className="px-3 pt-2 text-hint text-tertiary">{t('truncated')}</p>
              )}
              <pre
                data-selectable=""
                className="p-3 font-mono text-meta leading-relaxed whitespace-pre-wrap text-secondary"
              >
                {view.text}
              </pre>
            </>
          ) : view.kind === 'image' ? (
            <img
              src={view.dataUrl}
              alt={shown ?? ''}
              className="m-3 max-w-[calc(100%-1.5rem)] rounded-lg"
            />
          ) : (
            <p className="p-3 text-hint text-tertiary">{t('binary')}</p>
          )}
        </div>
      </div>
    </div>
  )
}
