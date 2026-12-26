// The controls of Notifications.

import { useEffect, useRef, useState } from 'react'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { NotificationToggleKey } from '@shared/attention'
import { IN_APP_TOAST_DURATIONS, type InAppToastDuration } from '@shared/attention-toast'
import { Icon } from '@renderer/components/affect/app-shell'
import { BrandIcon } from '@renderer/components/brand'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { browserDevice } from '@renderer/web/device-name'
import { browserNotifications, notificationsProblem } from '@renderer/web/notifications'
import { pushProblem } from '@renderer/web/push'
import { ControlError, SetButton, SettingSelect, SettingSwitch } from './controls'
import { GroupNote } from './rows'
import { useApply } from './use-apply'
import { useSettings } from './use-settings'

export function NotificationSwitch({
  field,
  label,
}: {
  field: NotificationToggleKey
  label: string
}) {
  const checked = useSettings().notifications[field]
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ notifications: { [field]: v } })}
      />
    </>
  )
}

export function NotificationToastDuration({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useSettings().notifications.toastDuration
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSelect<InAppToastDuration>
        label={label}
        value={value}
        options={IN_APP_TOAST_DURATIONS.map((duration) => ({
          value: duration,
          label: t(`notifications.toastDuration.${duration}`),
        }))}
        onChange={(next) => apply({ notifications: { toastDuration: next } })}
      />
    </>
  )
}

// i18next fills {{command}} with this, so the command can be set in mono around it.
const COMMAND_MARK = '\uE000'

export function NotificationPreview() {
  const { t } = useTranslation('settings')
  const [before = '', after = ''] = t('notifications.previewBody', {
    command: COMMAND_MARK,
  }).split(COMMAND_MARK)
  return (
    <div className="k-notify">
      <div aria-hidden className="k-notify__mock">
        <BrandIcon size={32} />
        <div className="k-notify__text">
          <span className="k-notify__top">
            <b>{t('notifications.previewTitle')}</b>
            <small>{t('notifications.previewTime')}</small>
          </span>
          <small>
            {before}
            pnpm vitest run src/usage
            {after}
          </small>
        </div>
      </div>
      <TestNotification />
    </div>
  )
}

// How long the test button shows that the notification went out.
const SENT_MS = 2000

/** In a browser: why it shows no notifications, if so, and whether a closed page gets them. */
export function WebNotificationsNote() {
  const { t } = useTranslation('web')
  const push = pushProblem()
  // Safari on iPhone and iPad has no notifications in a tab at all, which is no matter of https.
  const problem = push === 'home-screen' ? null : notificationsProblem(browserNotifications())
  const chrome = browserDevice(navigator.userAgent, navigator.maxTouchPoints).browser === 'Chrome'
  return (
    <>
      {problem && <GroupNote>{t(`notifications.${problem}`)}</GroupNote>}
      {push === 'home-screen' && <GroupNote>{t('notifications.homeScreen')}</GroupNote>}
      {push === 'unsupported' && <GroupNote>{t('notifications.openOnly')}</GroupNote>}
      {push === null && <GroupNote>{t('notifications.closed')}</GroupNote>}
      {push === null && chrome && <GroupNote>{t('notifications.chinaChrome')}</GroupNote>}
    </>
  )
}

export function TestNotification() {
  const { t } = useTranslation(['settings', 'web'])
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [unsupported, setUnsupported] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  // A browser says why: the page is on plain http, or its notifications are blocked.
  const unsupportedText = (): string => {
    const problem = isWeb ? notificationsProblem(browserNotifications()) : null
    return problem ? t(`web:notifications.${problem}`) : t('notifications.testUnsupported')
  }
  const run = async () => {
    setBusy(true)
    setSent(false)
    setUnsupported(false)
    setError(null)
    try {
      const shown = await window.kettu.notifications.test()
      setUnsupported(!shown)
      if (shown) {
        setSent(true)
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setSent(false), SENT_MS)
      }
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <span role="status" className="sr-only">
        {sent ? t('notifications.sent') : ''}
      </span>
      <SetButton
        loading={busy}
        icon={sent ? <Icon icon={Tick02Icon} size={14} /> : undefined}
        onClick={() => void run()}
      >
        {t('notifications.test')}
      </SetButton>
      {unsupported && (
        <span role="status" className="k-notify__reason">
          {unsupportedText()}
        </span>
      )}
      {error && (
        <span role="alert" className="k-notify__reason" data-error="">
          {error}
        </span>
      )}
    </>
  )
}
