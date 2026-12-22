import { useState, type FormEvent } from 'react'
import { SquareLock02Icon, ViewIcon, ViewOffSlashIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { WebLockTimeoutMinutes } from '@shared/ipc'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { DialogNote } from '@renderer/components/ui/dialog-parts'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { formatShortcut } from '@renderer/lib/platform'
import { triggerWebLock, useWebLockStore } from '@renderer/stores/web-lock'
import {
  MAX_LOCK_PASSWORD_LENGTH,
  MIN_LOCK_PASSWORD_LENGTH,
  WEB_LOCK_TIMEOUTS,
  WebLockError,
} from '@renderer/web/lock'
import { ControlError, DangerButton, FIELD_LABEL, Segmented, SetButton, SetInput } from './controls'

type ModalKind = 'enable' | 'change' | 'disable' | null

function lockErrorText(t: ReturnType<typeof useTranslation<'web'>>['t'], error: unknown): string {
  if (error instanceof WebLockError) {
    if (error.code === 'wrong_password') return t('lock.errors.wrongPassword')
    if (error.code === 'cooldown') {
      return t('lock.errors.cooldown', {
        seconds: Math.max(1, Math.ceil((error.retryAfterMs ?? 5_000) / 1000)),
      })
    }
    if (error.code === 'invalid_password') {
      return t('lock.errors.tooShort', { min: MIN_LOCK_PASSWORD_LENGTH })
    }
  }
  return t('lock.errors.failed')
}

function PasswordInput({
  id,
  value,
  onChange,
  placeholder,
  autoComplete,
  autoFocus,
  disabled,
}: {
  id: string
  value: string
  onChange: (next: string) => void
  placeholder: string
  autoComplete: string
  autoFocus?: boolean
  disabled?: boolean
}) {
  const { t } = useTranslation('web')
  const [shown, setShown] = useState(false)
  return (
    <div className="relative flex w-full items-center">
      <SetInput
        id={id}
        type={shown ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        disabled={disabled}
        maxLength={MAX_LOCK_PASSWORD_LENGTH}
        className="w-full pr-8"
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label={shown ? t('lock.hidePassword') : t('lock.showPassword')}
        onClick={() => setShown((prev) => !prev)}
        className="absolute right-2 rounded p-1 text-secondary transition-colors hover:text-primary"
      >
        <Icon icon={shown ? ViewOffSlashIcon : ViewIcon} size={15} />
      </button>
    </div>
  )
}

/** Browser-local password lock management row in Settings > General (web client only). */
export function WebLockPasswordRow() {
  const { t } = useTranslation('web')
  const { available, enabled, autoLockMinutes } = useWebLockStore()
  const [modal, setModal] = useState<ModalKind>(null)
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [initialTimeout, setInitialTimeout] = useState<WebLockTimeoutMinutes>(autoLockMinutes)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!available) return null

  const openModal = (kind: ModalKind): void => {
    setModal(kind)
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
    setInitialTimeout(autoLockMinutes)
    setError(null)
  }

  const closeModal = (): void => {
    if (busy) return
    setModal(null)
    setError(null)
  }

  async function handleSubmit(event: FormEvent): Promise<void> {
    event.preventDefault()
    const api = window.kettu.webLock
    if (!api || busy || !modal) return
    setError(null)

    if (modal === 'enable' || modal === 'change') {
      if (newPassword.length < MIN_LOCK_PASSWORD_LENGTH) {
        setError(t('lock.errors.tooShort', { min: MIN_LOCK_PASSWORD_LENGTH }))
        return
      }
      if (newPassword !== confirmPassword) {
        setError(t('lock.errors.mismatch'))
        return
      }
    }

    setBusy(true)
    try {
      if (modal === 'enable') {
        await api.enable(newPassword, initialTimeout)
        toast(t('lock.toast.enabled'))
      } else if (modal === 'change') {
        await api.changePassword(currentPassword, newPassword)
        toast(t('lock.toast.changed'))
      } else if (modal === 'disable') {
        await api.disable(currentPassword)
        toast(t('lock.toast.disabled'))
      }
      setModal(null)
    } catch (err) {
      setError(lockErrorText(t, err))
    } finally {
      setBusy(false)
    }
  }

  const lockShortcut = formatShortcut('Mod+Shift+L')

  return (
    <>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {enabled ? (
          <>
            <SetButton
              icon={<Icon icon={SquareLock02Icon} size={14} />}
              title={t('lock.settings.lockNowHint', { shortcut: lockShortcut })}
              onClick={triggerWebLock}
            >
              {t('lock.settings.lockNow')}
            </SetButton>
            <SetButton onClick={() => openModal('change')}>{t('lock.settings.change')}</SetButton>
            <DangerButton onClick={() => openModal('disable')}>
              {t('lock.settings.turnOff')}
            </DangerButton>
          </>
        ) : (
          <SetButton variant="primary" onClick={() => openModal('enable')}>
            {t('lock.settings.setPassword')}
          </SetButton>
        )}
      </div>

      <Dialog
        protected
        surface="secret-entry"
        open={modal !== null}
        onOpenChange={(open) => !open && closeModal()}
      >
        <DialogContent showCloseButton={false}>
          <form onSubmit={(e) => void handleSubmit(e)} className="contents">
            <DialogHeader>
              <DialogTitle>
                {modal === 'enable'
                  ? t('lock.dialogs.enable.title')
                  : modal === 'change'
                    ? t('lock.dialogs.change.title')
                    : t('lock.dialogs.disable.title')}
              </DialogTitle>
              <DialogDescription>
                {modal === 'enable'
                  ? t('lock.dialogs.enable.description')
                  : modal === 'change'
                    ? t('lock.dialogs.change.description')
                    : t('lock.dialogs.disable.description')}
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-3">
              {(modal === 'change' || modal === 'disable') && (
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="web-lock-current" className={FIELD_LABEL}>
                    {t('lock.fields.currentPassword')}
                  </label>
                  <PasswordInput
                    id="web-lock-current"
                    value={currentPassword}
                    onChange={setCurrentPassword}
                    placeholder={t('lock.fields.currentPlaceholder')}
                    autoComplete="current-password"
                    autoFocus
                    disabled={busy}
                  />
                </div>
              )}

              {(modal === 'enable' || modal === 'change') && (
                <>
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="web-lock-new" className={FIELD_LABEL}>
                      {t('lock.fields.newPassword')}
                    </label>
                    <PasswordInput
                      id="web-lock-new"
                      value={newPassword}
                      onChange={setNewPassword}
                      placeholder={t('lock.fields.newPlaceholder', {
                        min: MIN_LOCK_PASSWORD_LENGTH,
                      })}
                      autoComplete="new-password"
                      autoFocus={modal === 'enable'}
                      disabled={busy}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="web-lock-confirm" className={FIELD_LABEL}>
                      {t('lock.fields.confirmPassword')}
                    </label>
                    <PasswordInput
                      id="web-lock-confirm"
                      value={confirmPassword}
                      onChange={setConfirmPassword}
                      placeholder={t('lock.fields.confirmPlaceholder')}
                      autoComplete="new-password"
                      disabled={busy}
                    />
                  </div>
                </>
              )}

              {modal === 'enable' && (
                <div className="flex flex-col gap-1.5 pt-1">
                  <span className={FIELD_LABEL}>{t('lock.settings.autoLockName')}</span>
                  <Segmented<WebLockTimeoutMinutes>
                    label={t('lock.settings.autoLockName')}
                    value={initialTimeout}
                    disabled={busy}
                    fullWidth
                    options={WEB_LOCK_TIMEOUTS.map((minutes) => ({
                      value: minutes,
                      label:
                        minutes === 0
                          ? t('lock.timeouts.off')
                          : t('lock.timeouts.minutes', { count: minutes }),
                    }))}
                    onChange={setInitialTimeout}
                  />
                </div>
              )}

              {error && <DialogNote tone="danger">{error}</DialogNote>}
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                size="md"
                disabled={busy}
                onClick={closeModal}
              >
                {t('pair.cancel')}
              </Button>
              {modal === 'disable' ? (
                <Button type="submit" size="md" disabled={busy || currentPassword.length === 0}>
                  {busy && <Spinner data-icon="inline-start" />}
                  {t('lock.dialogs.disable.confirm')}
                </Button>
              ) : (
                <Button
                  type="submit"
                  size="md"
                  disabled={
                    busy ||
                    (modal === 'change' && currentPassword.length === 0) ||
                    newPassword.length === 0 ||
                    confirmPassword.length === 0
                  }
                >
                  {busy && <Spinner data-icon="inline-start" />}
                  {modal === 'enable'
                    ? t('lock.dialogs.enable.confirm')
                    : t('lock.dialogs.change.confirm')}
                </Button>
              )}
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}

/** Auto-lock inactivity duration selector shown when browser lock is enabled. */
export function WebLockAutoLockRow() {
  const { t } = useTranslation('web')
  const { available, enabled, autoLockMinutes } = useWebLockStore()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!available || !enabled) return null

  const choose = async (minutes: WebLockTimeoutMinutes): Promise<void> => {
    const api = window.kettu.webLock
    if (!api || busy || minutes === autoLockMinutes) return
    setBusy(true)
    setError(null)
    try {
      await api.setAutoLock(minutes)
    } catch (err) {
      setError(lockErrorText(t, err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col items-end gap-1.5">
      <Segmented<WebLockTimeoutMinutes>
        label={t('lock.settings.autoLockName')}
        value={autoLockMinutes}
        disabled={busy}
        options={WEB_LOCK_TIMEOUTS.map((minutes) => ({
          value: minutes,
          label:
            minutes === 0 ? t('lock.timeouts.off') : t('lock.timeouts.minutes', { count: minutes }),
        }))}
        onChange={(next) => void choose(next)}
      />
      <ControlError error={error} />
    </div>
  )
}
