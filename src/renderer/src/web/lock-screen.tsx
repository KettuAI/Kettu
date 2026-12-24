import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  AlertCircleIcon,
  SquareLock02Icon,
  ViewIcon,
  ViewOffSlashIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { BrandIcon } from '@renderer/components/brand'
import { Alert, AlertDescription } from '@renderer/components/ui/alert'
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
import { DialogLedger } from '@renderer/components/ui/dialog-parts'
import { Input } from '@renderer/components/ui/input'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { Spinner } from '@renderer/components/ui/spinner'
import { WebLockError, type WebLockManager } from './lock'
import { RefreshCacheFooter } from './refresh-cache-action'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'

/**
 * Full-screen browser lock gate shown before the web client boots or immediately after locking.
 * No host connection or application DOM exists underneath while this screen is mounted.
 */
export function WebLockScreen({
  lockManager,
  onUnlocked,
}: {
  lockManager: WebLockManager
  onUnlocked(): void
}) {
  const { t } = useTranslation(['web', 'common'])
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [errorKind, setErrorKind] = useState<'wrong' | 'generic' | null>(null)
  const [cooldownMs, setCooldownMs] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let active = true
    void lockManager.getCooldownRemainingMs().then((ms) => {
      if (active && ms > 0) setCooldownMs(ms)
    })
    return () => {
      active = false
    }
  }, [lockManager])

  useEffect(() => {
    if (cooldownMs <= 0) return
    const timer = setBeatInterval(() => {
      setCooldownMs((prev) => Math.max(0, prev - 1000))
    }, 1000)
    return () => clearBeat(timer)
  }, [cooldownMs])

  useEffect(() => {
    if (!confirmClear && cooldownMs <= 0) {
      inputRef.current?.focus()
    }
  }, [confirmClear, cooldownMs])

  const cooldownSeconds = Math.ceil(cooldownMs / 1000)
  const lockedOut = cooldownSeconds > 0

  async function handleSubmit(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (busy || lockedOut || !password) return
    setBusy(true)
    setErrorKind(null)
    try {
      await lockManager.unlock(password)
      setPassword('')
      onUnlocked()
    } catch (error) {
      if (error instanceof WebLockError) {
        if (error.code === 'cooldown') {
          setCooldownMs(error.retryAfterMs ?? 5_000)
          setErrorKind(null)
        } else if (error.code === 'wrong_password') {
          setErrorKind('wrong')
        } else {
          setErrorKind('generic')
        }
      } else {
        setErrorKind('generic')
      }
      setPassword('')
      requestAnimationFrame(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      })
    } finally {
      setBusy(false)
    }
  }

  async function handleClearBrowser(): Promise<void> {
    if (clearing) return
    setClearing(true)
    try {
      await lockManager.clearBrowserAndReset()
      location.replace('/')
    } finally {
      setClearing(false)
    }
  }

  const problem = lockedOut
    ? t('lock.errors.cooldown', { seconds: cooldownSeconds })
    : errorKind === 'wrong'
      ? t('lock.errors.wrongPassword')
      : errorKind === 'generic'
        ? t('lock.errors.failed')
        : null

  return (
    <ProtectedSurface surface="secret-entry" elevated>
      <main className="flex min-h-dvh items-center justify-center bg-app px-5 py-10 text-primary">
        <div className="flex w-full max-w-[calc(24rem*var(--ui-scale))] flex-col gap-6">
          <div className="flex flex-col items-start gap-4">
            <div className="flex items-center gap-3">
              <BrandIcon size={44} />
              <span
                aria-hidden
                className="inline-flex size-7 items-center justify-center rounded-full border border-border-subtle bg-surface-subtle text-secondary"
              >
                <HugeiconsIcon icon={SquareLock02Icon} size={15} strokeWidth={1.9} />
              </span>
            </div>
            <h1 className="text-xl font-semibold">{t('lock.screen.title')}</h1>
            <p className="text-sm text-secondary">{t('lock.screen.intro')}</p>
          </div>

          {problem && (
            <Alert variant="warning">
              <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.9} aria-hidden />
              <AlertDescription>{problem}</AlertDescription>
            </Alert>
          )}

          <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
            <div className="relative">
              <Input
                ref={inputRef}
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value)
                  if (errorKind) setErrorKind(null)
                }}
                placeholder={t('lock.screen.placeholder')}
                aria-label={t('lock.screen.placeholder')}
                autoComplete="current-password"
                autoFocus
                disabled={busy || lockedOut || clearing}
                className="pr-9 text-base sm:text-sm"
              />
              <button
                type="button"
                tabIndex={-1}
                aria-label={showPassword ? t('lock.hidePassword') : t('lock.showPassword')}
                onClick={() => setShowPassword((prev) => !prev)}
                className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-secondary transition-colors hover:text-primary"
              >
                <HugeiconsIcon
                  icon={showPassword ? ViewOffSlashIcon : ViewIcon}
                  size={16}
                  strokeWidth={1.8}
                  aria-hidden
                />
              </button>
            </div>

            <Button type="submit" disabled={busy || lockedOut || clearing || password.length === 0}>
              {busy && <Spinner data-icon="inline-start" />}
              {t('lock.screen.unlock')}
            </Button>
          </form>

          <div className="flex items-center justify-between pt-1">
            <button
              type="button"
              onClick={() => setConfirmClear(true)}
              disabled={busy || clearing}
              className="text-xs text-secondary underline-offset-4 transition-colors hover:text-primary hover:underline"
            >
              {t('lock.screen.forgot')}
            </button>
          </div>

          <RefreshCacheFooter />
        </div>

        <AlertDialog protected surface="confirm" open={confirmClear} onOpenChange={setConfirmClear}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t('lock.resetDialog.title')}</AlertDialogTitle>
              <AlertDialogDescription>{t('lock.resetDialog.description')}</AlertDialogDescription>
            </AlertDialogHeader>
            <DialogLedger
              rows={[
                {
                  label: t('common:dialog.cleared'),
                  tone: 'gone',
                  items: [
                    t('lock.resetDialog.goesLock'),
                    t('lock.resetDialog.goesPaired'),
                    t('lock.resetDialog.goesSettings'),
                  ],
                },
                {
                  label: t('common:dialog.unaffected'),
                  items: [t('lock.resetDialog.staysHost')],
                },
              ]}
            />
            <AlertDialogFooter>
              <AlertDialogCancel disabled={clearing}>{t('pair.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={clearing}
                onClick={(event) => {
                  event.preventDefault()
                  void handleClearBrowser()
                }}
              >
                {clearing && <Spinner data-icon="inline-start" />}
                {t('lock.resetDialog.confirm')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </main>
    </ProtectedSurface>
  )
}
