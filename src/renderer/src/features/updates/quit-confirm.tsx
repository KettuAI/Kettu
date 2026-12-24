import { useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import type { QuitRequest } from '@shared/ipc'
import { restartWaitsFor } from '@shared/updates'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import { DialogNote } from '@renderer/components/ui/dialog-parts'
import { Spinner } from '@renderer/components/ui/spinner'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { folderOf, nameOf } from '@renderer/features/files/paths'
import { saveAll } from '@renderer/stores/files'
import { useSettingsStore } from '@renderer/stores/settings'
import { confirmUnsavedGuards } from '@renderer/stores/unsaved-guard'
import { RunningWorkList } from './running-work'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'

export interface QuitConfirmViewProps {
  request: QuitRequest | null
  saving: boolean
  saveFailed: boolean
  remote: boolean
  now: number
  keepRef: RefObject<HTMLButtonElement | null>
  waitRef: RefObject<HTMLButtonElement | null>
  onAnswer: (value: boolean | 'background' | 'when-idle') => void
  onSaveThenAnswer: () => void
}

/**
 * Presentation for the quit/restart confirmation dialog: pins the header and footer actions while
 * letting long running-work and unsaved-file lists scroll inside a viewport-bounded body.
 */
export function QuitConfirmView({
  request,
  saving,
  saveFailed,
  remote,
  now,
  keepRef,
  waitRef,
  onAnswer,
  onSaveThenAnswer,
}: QuitConfirmViewProps) {
  const { t } = useTranslation(['updates', 'common'])
  const open = request !== null
  const reason = request?.reason ?? 'quit'
  const restarts = reason === 'update' || reason === 'restart'
  const sessions = request?.sessions ?? []
  const terminals = request?.terminals ?? []
  const busy = sessions.length + terminals.length > 0
  const unsaved = request?.unsaved ?? []
  const keepRunning = !!request?.keepRunning
  const whenIdle = !!request?.whenIdle && unsaved.length === 0
  // Waiting covers turns and subagents; terminal commands and background tasks still stop.
  const notWaited = terminals.length > 0 || sessions.some((s) => !restartWaitsFor(s))
  const hasBody = busy || unsaved.length > 0 || saveFailed || keepRunning
  const title =
    reason === 'update'
      ? t('quit.titleUpdate')
      : reason === 'restart'
        ? t('quit.titleRestart')
        : reason === 'close'
          ? t('quit.titleClose')
          : t('quit.titleQuit')

  const keepRunningDesc =
    sessions.length > 0
      ? remote
        ? t('quit.keepRunningSessionsRemote', { count: sessions.length })
        : t('quit.keepRunningSessions', { count: sessions.length })
      : t('quit.keepRunningTerminals', { count: terminals.length })

  const protection =
    reason === 'update'
      ? ({ protected: true, surface: 'update' } as const)
      : ({ protected: false } as const)

  return (
    <AlertDialog
      {...protection}
      open={open}
      onOpenChange={(next) => !next && !saving && onAnswer(false)}
    >
      <AlertDialogContent
        initialFocus={keepRunning ? keepRef : whenIdle ? waitRef : true}
        className="flex max-h-[min(calc(100%-64px),var(--dialog-room))] flex-col overflow-hidden"
      >
        <AlertDialogHeader className="shrink-0">
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>
            {keepRunning
              ? keepRunningDesc
              : busy
                ? whenIdle
                  ? t(notWaited ? 'quit.stillWorking' : 'quit.stillWorkingClean')
                  : restarts
                    ? t('quit.stopsUpdate')
                    : t('quit.stopsQuit')
                : t('quit.unsavedFiles')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {hasBody && (
          <div
            data-slot="quit-confirm-body"
            className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"
          >
            {busy && <RunningWorkList sessions={sessions} terminals={terminals} now={now} />}
            {busy && unsaved.length > 0 && (
              <p className="text-control leading-normal text-secondary">{t('quit.unsavedFiles')}</p>
            )}
            {unsaved.length > 0 && (
              <ul className="divide-y divide-border-soft rounded-[8px] border border-border-soft bg-(--dialog-well) text-ui">
                {unsaved.map((file) => (
                  <li
                    key={`${file.projectPath}\0${file.path}`}
                    className="flex min-h-8 shrink-0 items-center gap-2.5 px-3 py-1.5"
                    title={file.path}
                  >
                    <FileTypeIcon path={file.path} className="size-3.5 shrink-0" />
                    <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                      <span className="shrink-0">{nameOf(file.path)}</span>
                      <span className="truncate text-xs text-tertiary">{folderOf(file.path)}</span>
                    </span>
                    <span className="shrink-0 text-xs text-tertiary">{t('quit.unsaved')}</span>
                  </li>
                ))}
              </ul>
            )}
            {saveFailed ? (
              <DialogNote tone="danger">{t('quit.saveFailed')}</DialogNote>
            ) : !keepRunning && busy ? (
              <DialogNote tone="info">
                {whenIdle || restarts ? t('quit.comeBackUpdate') : t('quit.comeBackQuit')}
              </DialogNote>
            ) : null}
          </div>
        )}
        <AlertDialogFooter className="shrink-0">
          {unsaved.length > 0 ? (
            <>
              <Button
                variant="outline"
                size="md"
                className="sm:mr-auto"
                disabled={saving}
                onClick={() => onAnswer(true)}
              >
                {t('quit.dontSave')}
              </Button>
              <AlertDialogCancel disabled={saving} onClick={() => onAnswer(false)}>
                {t('common:actions.cancel')}
              </AlertDialogCancel>
              <AlertDialogAction disabled={saving} onClick={onSaveThenAnswer}>
                {saving && <Spinner />}
                {restarts
                  ? t('quit.saveAndRestart')
                  : reason === 'close'
                    ? t('quit.saveAndClose')
                    : t('quit.saveAndQuit')}
              </AlertDialogAction>
            </>
          ) : keepRunning ? (
            <>
              <Button
                variant="outline"
                size="md"
                className="sm:mr-auto"
                onClick={() => onAnswer(true)}
              >
                {t('quit.stopAndQuit')}
              </Button>
              <AlertDialogCancel disabled={saving} onClick={() => onAnswer(false)}>
                {t('common:actions.cancel')}
              </AlertDialogCancel>
              <AlertDialogAction ref={keepRef} onClick={() => onAnswer('background')}>
                {t('quit.keepRunningAction')}
              </AlertDialogAction>
            </>
          ) : whenIdle ? (
            <>
              <Button
                variant="outline"
                size="md"
                className="sm:mr-auto"
                onClick={() => onAnswer(true)}
              >
                {t('quit.restartNow')}
              </Button>
              <AlertDialogCancel disabled={saving} onClick={() => onAnswer(false)}>
                {t('common:actions.cancel')}
              </AlertDialogCancel>
              <AlertDialogAction ref={waitRef} onClick={() => onAnswer('when-idle')}>
                {t('quit.restartWhenIdle')}
              </AlertDialogAction>
            </>
          ) : (
            <>
              <AlertDialogCancel disabled={saving} onClick={() => onAnswer(false)}>
                {t('common:actions.cancel')}
              </AlertDialogCancel>
              <AlertDialogAction onClick={() => onAnswer(true)}>
                {restarts ? t('quit.restart') : t('quit.quit')}
              </AlertDialogAction>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * Main asks before a quit or an update restart would stop agents or terminal commands, or would
 * lose unsaved files; on macOS, also before closing the window with unsaved files. A quit with
 * work running offers to keep it running in the background, and a restart to update with sessions
 * working offers to wait for them; either is the default, since stopping can lose work.
 */
export function QuitConfirm() {
  const [request, setRequest] = useState<QuitRequest | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const remote = useSettingsStore((s) => s.settings.remote.enabled)
  const keep = useRef<HTMLButtonElement>(null)
  const wait = useRef<HTMLButtonElement>(null)
  const guardPromptRef = useRef<{ id: number; cancel: () => void } | null>(null)
  useEffect(() => {
    const cancelActiveGuardPrompt = (): void => {
      const active = guardPromptRef.current
      if (!active) return
      guardPromptRef.current = null
      active.cancel()
    }
    const offAsk = window.kettu.app.onConfirmQuit((next) => {
      if (next.unsavedGuards?.length) {
        setRequest(null)
        cancelActiveGuardPrompt()
        let settled = false
        const settle = (proceed: boolean): void => {
          if (settled) return
          settled = true
          if (guardPromptRef.current?.id === next.id) {
            guardPromptRef.current = null
          }
          void window.kettu.app.respondQuit(next.id, proceed)
        }
        const handle = confirmUnsavedGuards(['settings', 'main', 'window'], {
          onProceed: () => settle(true),
          onAbort: () => settle(false),
        })
        if (!settled) {
          guardPromptRef.current = {
            id: next.id,
            cancel: () => {
              settled = true
              handle.dismiss()
            },
          }
        }
        return
      }
      cancelActiveGuardPrompt()
      setSaveFailed(false)
      setNow(Date.now())
      setRequest(next)
    })
    const offResolved = window.kettu.app.onConfirmQuitResolved((id) => {
      if (guardPromptRef.current?.id === id) {
        cancelActiveGuardPrompt()
      }
      setRequest((current) => (current?.id === id ? null : current))
    })
    return () => {
      offAsk()
      offResolved()
      cancelActiveGuardPrompt()
    }
  }, [])
  const open = request !== null
  useEffect(() => {
    if (!open) return
    const timer = setBeatInterval(() => setNow(Date.now()), 1000)
    return () => clearBeat(timer)
  }, [open])

  const answer = (value: boolean | 'background' | 'when-idle') => {
    if (!request) return
    void window.kettu.app.respondQuit(request.id, value)
    setRequest(null)
  }

  const saveThenAnswer = async () => {
    setSaving(true)
    const saved = await saveAll()
    setSaving(false)
    if (saved) answer(true)
    else setSaveFailed(true)
  }

  return (
    <QuitConfirmView
      request={request}
      saving={saving}
      saveFailed={saveFailed}
      remote={remote}
      now={now}
      keepRef={keep}
      waitRef={wait}
      onAnswer={answer}
      onSaveThenAnswer={() => void saveThenAnswer()}
    />
  )
}
