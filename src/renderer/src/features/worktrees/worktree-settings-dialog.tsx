import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_BRANCH_TEMPLATE,
  DEFAULT_PROJECT_NEW_SESSION_WORKSPACE,
  DEFAULT_SETUP_MINUTES,
  SETUP_MINUTES,
  normalizeProjectNewSessionWorkspace,
  type ProjectNewSessionWorkspace,
  type ProjectWorktreeSettings,
  type SetupMinutes,
} from '@shared/git'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { DialogOption } from '@renderer/components/ui/dialog-parts'
import { Input } from '@renderer/components/ui/input'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Switch } from '@renderer/components/ui/switch'
import { Spinner } from '@renderer/components/ui/spinner'
import { Textarea } from '@renderer/components/ui/textarea'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import {
  changedWorktreeSettings,
  closeWorktreeSettings,
  saveWorktreeSettings,
  useWorktreeSettings,
} from './worktree-settings-model'

/**
 * A project's worktree settings: how new worktrees' branches are named and how they are
 * prepared. Mounted once for the window.
 */
export function WorktreeSettingsDialog() {
  const shown = useWorktreeSettings((s) => s.shown)
  // The last project stays drawn while the dialog closes.
  const [drawn, setDrawn] = useState(shown)
  if (shown && shown !== drawn) setDrawn(shown)
  return (
    <Dialog
      open={shown !== null}
      onOpenChange={(open) => {
        if (!open && shown) closeWorktreeSettings(shown.id)
      }}
    >
      <DialogContent showCloseButton={false}>
        {drawn && (
          <SettingsForm
            key={drawn.id}
            dialogId={drawn.id}
            projectPath={drawn.path}
            projectName={drawn.name}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

type Field = 'defaultWorkspace' | 'branch' | 'copy' | 'setup'

/** Which field the host's `invalid_params` error is about: its data, else the name its message starts with. */
function fieldOf(failure: unknown, message: string): Field | null {
  const named = (failure as { data?: { field?: unknown } } | null)?.data?.field
  if (named === 'defaultWorkspace' || named === 'branch' || named === 'copy' || named === 'setup') {
    return named
  }
  if (message.startsWith('defaultWorkspace')) return 'defaultWorkspace'
  if (message.startsWith('copy')) return 'copy'
  if (message.startsWith('setup')) return 'setup'
  if (message.startsWith('branch') || /branch|ref/i.test(message)) return 'branch'
  return null
}

/** The paths of the copy field, one a line. */
function copyPaths(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ]
}

function SettingsForm({
  dialogId,
  projectPath,
  projectName,
}: {
  dialogId: number
  projectPath: string
  projectName: string
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const id = useId()
  const liveRef = useRef(true)
  const [loaded, setLoaded] = useState<ProjectWorktreeSettings | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [unsupported, setUnsupported] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [defaultWorkspace, setDefaultWorkspace] = useState<ProjectNewSessionWorkspace>(
    DEFAULT_PROJECT_NEW_SESSION_WORKSPACE,
  )
  const [template, setTemplate] = useState('')
  const [copy, setCopy] = useState('')
  const [setup, setSetup] = useState('')
  const [minutes, setMinutes] = useState<SetupMinutes>(DEFAULT_SETUP_MINUTES)
  const [wait, setWait] = useState(true)
  const [botsOnBranch, setBotsOnBranch] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<{ field: Field | null; message: string } | null>(null)
  // A paired device changes these only while the host lets it use the terminal.
  const remote = hostOfPath(projectPath) !== null
  const allowed = useTerminalAllowed(projectPath) || !remote

  useEffect(() => {
    liveRef.current = true
    return () => {
      liveRef.current = false
    }
  }, [])

  useEffect(() => {
    let live = true
    host('projects.worktreeSettings', { path: projectPath }).then(
      (settings) => {
        if (!live) return
        setUnsupported(false)
        setLoaded(settings)
        setDefaultWorkspace(normalizeProjectNewSessionWorkspace(settings.defaultWorkspace))
        setTemplate(settings.branchTemplate)
        setCopy(settings.copy.join('\n'))
        setSetup(settings.setup ?? '')
        setMinutes(settings.setupMinutes ?? DEFAULT_SETUP_MINUTES)
        setWait(settings.waitForSetup)
        setBotsOnBranch(settings.botsOnCurrentBranch === true)
      },
      (failure: unknown) => {
        if (!live) return
        if (errorCode(failure) === 'unknown_method') {
          setUnsupported(true)
          setLoadError(null)
          return
        }
        setUnsupported(false)
        setLoadError(errorMessage(failure))
      },
    )
    return () => {
      live = false
    }
  }, [projectPath, attempt])

  const save = async () => {
    if (!loaded || saving) return
    setSaving(true)
    setError(null)
    // Only what the user changed is sent, so what another window saved meanwhile stays.
    const changes = changedWorktreeSettings(
      {
        ...loaded,
        copy: copyPaths(loaded.copy.join('\n')),
        setup: loaded.setup?.trim() || null,
        defaultWorkspace: normalizeProjectNewSessionWorkspace(loaded.defaultWorkspace),
      },
      {
        branchTemplate: template.trim() || DEFAULT_BRANCH_TEMPLATE,
        copy: copyPaths(copy),
        setup: setup.trim() || null,
        waitForSetup: wait,
        defaultWorkspace,
        ...(loaded.botsOnCurrentBranch !== undefined ? { botsOnCurrentBranch: botsOnBranch } : {}),
        ...(loaded.setupMinutes !== undefined ? { setupMinutes: minutes } : {}),
      },
    )
    try {
      await saveWorktreeSettings(dialogId, projectPath, changes)
    } catch (failure) {
      if (!liveRef.current || useWorktreeSettings.getState().shown?.id !== dialogId) return
      const code = errorCode(failure)
      const message = errorMessage(failure)
      setError(
        code === 'forbidden'
          ? { field: null, message: t('worktreeSettings.forbidden') }
          : code === 'invalid_params'
            ? { field: fieldOf(failure, message), message }
            : { field: null, message },
      )
    } finally {
      if (liveRef.current) setSaving(false)
    }
  }

  const fieldError = (field: Field) =>
    error?.field === field && (
      <p role="alert" className="mt-1.5 text-small leading-normal text-danger">
        {error.message}
      </p>
    )
  const disabled = !loaded || !allowed || saving

  return (
    <form
      className="contents"
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        void save()
      }}
    >
      <DialogHeader>
        <DialogTitle className="truncate">
          {t('worktreeSettings.title', { project: projectName })}
        </DialogTitle>
        <DialogDescription>{t('worktreeSettings.description')}</DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-col">
        {unsupported || loadError !== null ? (
          <div className="mt-3 flex items-start gap-3">
            <p
              role="alert"
              className={
                unsupported
                  ? 'flex-1 text-small leading-normal text-secondary'
                  : 'flex-1 text-small leading-normal text-danger'
              }
            >
              {unsupported ? t('worktreeSettings.unsupported') : loadError}
            </p>
            {!unsupported && (
              <Button
                type="button"
                variant="outline"
                size="compact"
                onClick={() => {
                  setLoadError(null)
                  setAttempt((n) => n + 1)
                }}
              >
                {t('common:actions.retry')}
              </Button>
            )}
          </div>
        ) : loaded === null ? (
          <div aria-busy className="flex flex-col gap-2.5 py-3">
            <Skeleton className="h-3.5 w-1/3" />
            <Skeleton className="h-8.5 w-full" />
            <Skeleton className="h-3.5 w-1/4" />
            <Skeleton className="h-8.5 w-full" />
            <Skeleton className="h-3.5 w-1/4" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-3.5 w-1/4" />
            <Skeleton className="h-8.5 w-full" />
          </div>
        ) : (
          <>
            {!allowed && (
              <p className="mt-3 rounded-[10px] bg-(--shell-chip) px-3 py-2.5 text-control leading-normal text-secondary">
                {t('worktreeSettings.forbidden')}
              </p>
            )}
            <span
              id={`${id}-default-workspace`}
              className="mt-4 mb-1.5 text-control font-medium text-primary"
            >
              {t('worktreeSettings.defaultWorkspace')}
            </span>
            <SegmentedControl<ProjectNewSessionWorkspace>
              aria-labelledby={`${id}-default-workspace`}
              variant="tray"
              fullWidth
              disabled={disabled}
              value={defaultWorkspace}
              onChange={setDefaultWorkspace}
              options={[
                { value: 'inherit', label: t('worktreeSettings.defaultWorkspaceInherit') },
                { value: 'local', label: t('worktreeSettings.defaultWorkspaceLocal') },
                { value: 'worktree', label: t('worktreeSettings.defaultWorkspaceWorktree') },
              ]}
            />
            <Hint>{t('worktreeSettings.defaultWorkspaceHint')}</Hint>
            {fieldError('defaultWorkspace')}

            <Label htmlFor={`${id}-branch`}>{t('worktreeSettings.branch')}</Label>
            <Input
              id={`${id}-branch`}
              value={template}
              autoFocus
              disabled={disabled}
              placeholder={DEFAULT_BRANCH_TEMPLATE}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={error?.field === 'branch' || undefined}
              className="h-8.5 font-mono text-code"
              onChange={(event) => setTemplate(event.target.value)}
            />
            <Hint>{t('worktreeSettings.branchHint')}</Hint>
            {fieldError('branch')}

            <Label htmlFor={`${id}-copy`}>{t('worktreeSettings.copy')}</Label>
            <Textarea
              id={`${id}-copy`}
              value={copy}
              rows={3}
              disabled={disabled}
              placeholder=".env"
              spellCheck={false}
              aria-invalid={error?.field === 'copy' || undefined}
              className="max-h-40 min-h-18 resize-none font-mono text-code leading-[1.55]"
              onChange={(event) => setCopy(event.target.value)}
            />
            <Hint>{t('worktreeSettings.copyHint')}</Hint>
            {fieldError('copy')}

            <Label htmlFor={`${id}-setup`}>{t('worktreeSettings.setup')}</Label>
            <Textarea
              id={`${id}-setup`}
              value={setup}
              rows={2}
              disabled={disabled}
              placeholder="pnpm install"
              spellCheck={false}
              aria-invalid={error?.field === 'setup' || undefined}
              className="max-h-32 min-h-13 resize-none font-mono text-code leading-[1.55]"
              onChange={(event) => setSetup(event.target.value)}
            />
            <Hint>{t('worktreeSettings.setupHint')}</Hint>
            {fieldError('setup')}

            {/* Hosts from before the setting do not answer it, and always stop after 10 minutes. */}
            {loaded.setupMinutes !== undefined && (
              <>
                <span
                  id={`${id}-limit`}
                  className="mt-4 mb-1.5 text-control font-medium text-primary"
                >
                  {t('worktreeSettings.limit')}
                </span>
                <SegmentedControl<string>
                  aria-labelledby={`${id}-limit`}
                  variant="tray"
                  fullWidth
                  disabled={disabled}
                  value={String(minutes)}
                  onChange={(value) =>
                    setMinutes(
                      SETUP_MINUTES.find((choice) => String(choice) === value) ??
                        DEFAULT_SETUP_MINUTES,
                    )
                  }
                  options={SETUP_MINUTES.map((choice) => ({
                    value: String(choice),
                    label: t('worktreeSettings.limitMinutes', { minutes: choice }),
                  }))}
                />
                <Hint>{t('worktreeSettings.limitHint')}</Hint>
              </>
            )}

            <DialogOption
              checked={wait}
              disabled={disabled}
              onCheckedChange={setWait}
              label={t('worktreeSettings.wait')}
              hint={t('worktreeSettings.waitHint')}
              className="mt-4"
            />

            {/* Hosts from before the setting do not answer it, and always use a worktree. */}
            {loaded.botsOnCurrentBranch !== undefined && (
              <label
                htmlFor={`${id}-bots`}
                className="mt-4 flex items-start gap-3 rounded-[10px] bg-(--dialog-well) px-3 py-2.5"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-ui leading-5 font-medium text-(--shell-ink)">
                    {t('worktreeSettings.botsOnBranch')}
                  </span>
                  <span
                    id={`${id}-bots-hint`}
                    className="text-hint leading-4.5 text-(--shell-muted)"
                  >
                    {t('worktreeSettings.botsOnBranchHint')}
                  </span>
                </span>
                <Switch
                  id={`${id}-bots`}
                  checked={botsOnBranch}
                  disabled={disabled}
                  aria-describedby={`${id}-bots-hint`}
                  onCheckedChange={setBotsOnBranch}
                />
              </label>
            )}

            {error !== null && error.field === null && (
              <p role="alert" className="mt-3 text-small leading-normal text-danger">
                {error.message}
              </p>
            )}
          </>
        )}
      </div>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" size="md" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <Button type="submit" size="md" disabled={disabled}>
          {saving && <Spinner data-icon="inline-start" />}
          {t('worktreeSettings.save')}
        </Button>
      </DialogFooter>
    </form>
  )
}

function Label({ htmlFor, children }: { htmlFor: string; children: ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="mt-4 mb-1.5 text-control font-medium text-primary">
      {children}
    </label>
  )
}

function Hint({ children }: { children: ReactNode }) {
  return <p className="mt-1.5 text-small leading-normal text-tertiary">{children}</p>
}
