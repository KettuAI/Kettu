import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import type { UnsavedPromptAnswer } from '@shared/unsaved-guard'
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
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import {
  answerUnsavedGuard,
  getUnsavedGuardSnapshot,
  hasDirtyUnsavedGuard,
  subscribeUnsavedGuard,
  useUnsavedGuardSnapshot,
} from '@renderer/stores/unsaved-guard'

const MAX_REPORTED_GUARD_NAME_CHARS = 500

export type { UnsavedPromptAnswer }

export interface UnsavedPromptProps {
  open: boolean
  name: string
  onAnswer: (choice: UnsavedPromptAnswer) => void
  /** Disables the Save action when the draft cannot be saved. */
  saveDisabled?: boolean
  /** Reason displayed beneath the description when the draft fails validation. */
  validationError?: string | null
  /** True while an in-flight save triggered by this prompt is running. */
  saving?: boolean
}

/**
 * Shared three-button confirmation dialog ("Don't save" / "Cancel" / "Save") before leaving an
 * editor with unsaved changes.
 */
export function UnsavedPrompt({
  open,
  name,
  onAnswer,
  saveDisabled = false,
  validationError = null,
  saving = false,
}: UnsavedPromptProps) {
  const { t } = useTranslation('common')
  const blocked = saveDisabled || Boolean(validationError) || saving

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving) onAnswer('cancel')
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('unsaved.title', { name })}</AlertDialogTitle>
          <AlertDialogDescription>{t('unsaved.description')}</AlertDialogDescription>
          {validationError && (
            <p
              role="alert"
              className="min-w-0 max-w-full text-hint text-pretty wrap-anywhere text-danger"
            >
              {validationError}
            </p>
          )}
        </AlertDialogHeader>
        {/* As macOS lays it out: Don't Save apart on the left, away from Save. */}
        <AlertDialogFooter>
          <Button
            variant="outline"
            size="md"
            className="sm:mr-auto"
            disabled={saving}
            onClick={() => onAnswer('discard')}
          >
            {t('unsaved.dontSave')}
          </Button>
          <AlertDialogCancel disabled={saving}>{t('actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction disabled={blocked} onClick={() => onAnswer('save')}>
            {saving ? t('unsaved.saving') : t('unsaved.save')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** 6px --control-on dot placed right of an editor title to indicate unsaved changes. */
export function UnsavedDot({ className }: { className?: string }) {
  const { t } = useTranslation('common')
  const label = t('unsaved.indicator')
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-unsaved-dot=""
      className={cn(
        'inline-block h-[6px] w-[6px] shrink-0 rounded-full bg-(--control-on)',
        className,
      )}
    />
  )
}

/**
 * Root host mounted once in App: renders the shared `UnsavedPrompt` when navigation is blocked,
 * registers Web `beforeunload`, and syncs dirty editor summaries to desktop main for close/quit.
 */
export function UnsavedGuardHost() {
  const snapshot = useUnsavedGuardSnapshot()

  useEffect(() => {
    if (!isWeb || !snapshot.hasDirty) return
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (!hasDirtyUnsavedGuard()) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [snapshot.hasDirty])

  useEffect(() => {
    if (isWeb) return
    let reported = ''
    const sync = (): void => {
      const names = getUnsavedGuardSnapshot().dirtyNames.map((name) =>
        name.slice(0, MAX_REPORTED_GUARD_NAME_CHARS),
      )
      const key = JSON.stringify(names)
      if (key === reported) return
      reported = key
      window.kettu.app?.setUnsavedGuards?.(names)
    }
    sync()
    const off = subscribeUnsavedGuard(sync)
    return () => {
      off()
      if (reported !== '[]') window.kettu.app?.setUnsavedGuards?.([])
    }
  }, [])

  const pending = snapshot.pending
  return (
    <UnsavedPrompt
      open={pending !== null}
      name={pending?.name ?? ''}
      saveDisabled={pending?.saveDisabled ?? false}
      validationError={pending?.validationError ?? null}
      saving={pending?.saving ?? false}
      onAnswer={(choice) => void answerUnsavedGuard(choice)}
    />
  )
}
