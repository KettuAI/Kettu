// A device of the same Kettu account asks to be added to this computer: its owner compares the
// code and adds it or not on the host computer itself. Paired devices do not approve discovery
// requests for remote hosts; they only hear when a device joined.

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { DEVICE_NAME_CHARS } from '@shared/remote/device'
import type {
  DiscoveryEnd,
  DiscoveryRequestEvent,
  DiscoveryRequestState,
} from '@shared/remote/discovery'
import type { JoinedDevice } from '@shared/remote/host-admin'
import { css as generalCss } from '@renderer/components/affect/settings-general'
import { css as securityCss } from '@renderer/components/affect/settings-security'
import { Dialog } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { countdown } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useSeconds } from '@renderer/lib/use-now'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { LoadingDots, SetButton } from './controls'
import { askRemoveDevice } from './device-remove'
import { PairCode } from './host-account'
import { onHostRequests } from './host-requests'
import { closeRequest } from './pair-close'
import { DeviceIcon, DeviceTile } from './remote-parts'
import { deviceLine } from './remote-text'
import {
  DIALOG_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from './settings-dialog'

type Asking = Extract<DiscoveryRequestState, { state: 'confirm' }>

/** A discovery request waiting on this computer's own host. */
interface Entry {
  key: string
  requestId: number
  request: Asking
}

/** Ends worth a word once the dialog is gone; Add and Don't add were the owner's own. */
type QuietEnd = Exclude<DiscoveryEnd, 'added' | 'rejected'>

const keyOf = (requestId: number): string => `local:${requestId}`

/** Another host's name as this computer knows it, or null for one it does not. */
function hostNamed(hostId: string): string | null {
  return otherHosts(useHostsStore.getState()).find((host) => host.id === hostId)?.name ?? null
}

/** Mounted once for the window: shows local host discovery requests and device-joined toasts. */
export function DiscoveryRequestDialog() {
  const { t } = useTranslation('settings')
  const [entries, setShownEntries] = useState<Entry[]>([])
  // The same, for the handlers, which read and change it outside a render.
  const held = useRef<Entry[]>([])
  const setEntries = (change: (now: Entry[]) => Entry[]): void => {
    held.current = change(held.current)
    setShownEntries(held.current)
  }
  // The requests answered here, whose end needs no word of where they were answered.
  const answered = useRef(new Map<string, 'add' | 'reject'>())
  const answerRef = useRef<((add: boolean) => void) | null>(null)
  // The dialog itself takes focus, so no button shows a ring nor is pressed by a stray Enter.
  const popup = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let live = true
    const takeLocal = ({ requestId, request }: DiscoveryRequestEvent): void => {
      const key = keyOf(requestId)
      if (request.state === 'confirm') {
        setEntries((now) => {
          const at = now.findIndex((entry) => entry.key === key)
          const entry = { key, requestId, request }
          if (at < 0) return [...now, entry]
          return now.map((kept, index) => (index === at ? entry : kept))
        })
        return
      }
      const gone = held.current.find((entry) => entry.key === key)
      if (!gone) return
      setEntries((now) => now.filter((entry) => entry.key !== key))
      const mine = answered.current.get(key)
      answered.current.delete(key)
      const name = gone.request.device.name
      const { reason, answeredOn } = request
      if (mine === 'add' && reason === 'added') {
        toast(t('remote.pair.added', { name }))
      } else if (mine) {
        // Turned down here, or ended while the answer was on its way.
        if (reason !== 'added' && reason !== 'rejected') quietEnd(reason, name)
      } else if ((reason === 'added' || reason === 'rejected') && answeredOn) {
        toast(t(`remote.discovery.answeredOn.${reason}`, { name, place: answeredOn }), undefined, {
          tone: 'info',
        })
      } else if (reason !== 'added' && reason !== 'rejected') {
        quietEnd(reason, name)
      }
    }
    const quietEnd = (reason: QuietEnd, name: string): void => {
      toast(t(`remote.discovery.ended.${reason}`, { name }), undefined, { tone: 'info' })
    }
    const joined = (hostId: string | null, device: JoinedDevice, host: string): void => {
      // Only the local desktop host can remove another device directly from a toast action.
      const action =
        !isWeb && hostId === null
          ? { label: t('remote.joined.remove'), onClick: () => askRemoveDevice(null, device.id) }
          : undefined
      toast(t('remote.joined.toast', { name: device.name, host }), action, { duration: 10_000 })
    }
    // Only the local desktop host accepts discovery approval; web and remote host scopes never do.
    const offOwn = isWeb ? () => {} : window.kettu.remote.onDiscovery(takeLocal)
    if (!isWeb) {
      window.kettu.remote
        .pendingDiscovery()
        .then((pending) => {
          if (live && pending) takeLocal(pending)
        })
        .catch((error: unknown) => console.error('Could not read the discovery request', error))
    }
    let ownHostName: string | null = null
    if (isWeb) {
      window.kettu.remote
        .status()
        .then((status) => {
          if (!live) return
          ownHostName = status.hostName
        })
        .catch(() => {})
    }
    const offJoined = window.kettu.remote.onDeviceJoined(({ device }) =>
      joined(null, device, ownHostName ?? ''),
    )
    const offHosts = isWeb
      ? () => {}
      : onHostRequests({
          // Remote host discovery requests are approved on that host itself, never remotely.
          discovery: () => {},
          joined: (hostId, { device }) => joined(hostId, device, hostNamed(hostId) ?? ''),
          opened: () => {},
          closed: () => {},
        })
    return () => {
      live = false
      offOwn()
      offJoined()
      offHosts()
    }
    // One subscription for the window; t only words the toasts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const shown = isWeb ? null : (entries[0] ?? null)

  return (
    <Dialog
      open={shown !== null}
      onOpenChange={(next, details) => {
        if (next) return
        // It needs an answer: a click outside keeps it, Esc or the close button is Don't add.
        if (closeRequest(true, details.reason) === 'reject') answerRef.current?.(false)
      }}
    >
      <SettingsDialogContent ref={popup} initialFocus={popup} className="sm:max-w-110">
        {/* Asked over any screen, so it brings the settings sheets its parts are drawn with. */}
        <style href="ui-settings-general" precedence="default">
          {generalCss}
        </style>
        <style href="ui-settings-security" precedence="default">
          {securityCss}
        </style>
        {shown && (
          <DiscoveryConfirm
            key={shown.key}
            entry={shown}
            answerRef={answerRef}
            onAnswered={(entry, add) => answered.current.set(entry.key, add ? 'add' : 'reject')}
            onGone={(entry) => {
              answered.current.delete(entry.key)
              setEntries((now) => now.filter((kept) => kept.key !== entry.key))
            }}
            onRejected={(gone) => {
              setEntries((now) => now.filter((kept) => kept.key !== gone.key))
            }}
          />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}

function DiscoveryConfirm({
  entry,
  answerRef,
  onAnswered,
  onGone,
  onRejected,
}: {
  entry: Entry
  answerRef: { current: ((add: boolean) => void) | null }
  onAnswered: (entry: Entry, add: boolean) => void
  /** It was answered elsewhere first, or ended. */
  onGone: (entry: Entry) => void
  /** Turned down here: the dialog moves on without waiting for the host. */
  onRejected: (entry: Entry) => void
}) {
  const { t } = useTranslation('settings')
  const { device, expiresAt, deviceConfirmed: confirmed, code } = entry.request
  const [name, setName] = useState(device.name)
  const [answering, setAnswering] = useState(false)
  const [approved, setApproved] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const trimmed = name.trim()
  const valid = trimmed.length > 0 && [...trimmed].length <= DEVICE_NAME_CHARS

  const answer = (add: boolean): void => {
    if (answering || (add && !valid)) return
    setAnswering(true)
    setError(null)
    const named = add ? trimmed : ''
    onAnswered(entry, add)
    if (!add) onRejected(entry)
    void window.kettu.remote
      .answerDiscovery(entry.requestId, add, named)
      .then((result) => {
        if (result === 'gone') {
          onGone(entry)
          toast(t('remote.discovery.gone', { name: device.name }), undefined, { tone: 'info' })
          return
        }
        if (add) setApproved(true)
      })
      .catch((reason: unknown) => {
        // Don't add closed the dialog already; a request ends on its own when it expires.
        if (!add) return
        setAnswering(false)
        setError(errorMessage(reason))
      })
  }
  useEffect(() => {
    answerRef.current = answer
    return () => {
      answerRef.current = null
    }
  })

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    answer(true)
  }
  return (
    <form className="contents" onSubmit={submit}>
      <SettingsDialogHeader title={t('remote.discovery.title')}>
        {t('remote.discovery.body', { name: device.name })}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        <div className="k-inset kettu-sd__row kettu-sd__device">
          <DeviceTile large icon={<DeviceIcon device={device} />} />
          <span className="ui-sg-label">
            <b className="k-name">{device.name}</b>
            <small>
              {device.known
                ? `${deviceLine(t, device)} · ${t('remote.discovery.known')}`
                : deviceLine(t, device)}
            </small>
          </span>
        </div>
        <div className="kettu-sd__stack kettu-sd__compare">
          <PairCode code={code} />
          <p className="kettu-sd__hint">{t('remote.discovery.check')}</p>
        </div>
        <SettingsField
          label={t('remote.pair.confirm.name')}
          htmlFor="discovery-name"
          hint={
            error ? (
              <span role="alert" className="kettu-sd__error">
                {error}
              </span>
            ) : (
              t('remote.pair.confirm.nameHint')
            )
          }
        >
          <input
            id="discovery-name"
            value={name}
            autoComplete="off"
            spellCheck={false}
            className={DIALOG_FIELD}
            aria-invalid={!valid || undefined}
            disabled={answering}
            onChange={(event) => setName(event.target.value)}
          />
        </SettingsField>
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          (approved || answering) && !confirmed ? (
            // Owner approved first: wait until the device confirms the verification code.
            <span role="status" className="kettu-sd__status">
              <LoadingDots decorative className="size-3" />
              {t('remote.discovery.waiting', { name: device.name })}
            </span>
          ) : (
            <ExpiresIn expiresAt={expiresAt} />
          )
        }
      >
        <SetButton
          size="md"
          type="button"
          variant="ghost"
          disabled={answering}
          onClick={() => answer(false)}
        >
          {t('remote.discovery.reject')}
        </SetButton>
        <SetButton
          size="md"
          variant="primary"
          type="submit"
          loading={answering}
          disabled={!valid || answering}
        >
          {t('remote.pair.confirm.add')}
        </SetButton>
      </SettingsDialogFooter>
    </form>
  )
}

/** How long is left to answer, quietly at the footer's start. */
function ExpiresIn({ expiresAt }: { expiresAt: number }) {
  const { t } = useTranslation('settings')
  const now = useSeconds()
  return (
    <span className="k-num">
      {t('remote.pair.expiresIn', { time: countdown(expiresAt - now) })}
    </span>
  )
}
