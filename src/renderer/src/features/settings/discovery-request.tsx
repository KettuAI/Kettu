// A device of the same Kettu account asks to be added, in whatever desktop window is open: to this
// computer's own host, or to another host this computer connects to. Its owner compares the code
// and adds it or not; the first answer anywhere counts. Requests of one batch from hosts this
// computer may all use are asked as one, under the batch's combined code. Web clients never approve
// discovery requests; they only hear when a device joined.

import '@renderer/styles/affect/settings-appearance.css'
import '@renderer/styles/affect/settings-harnesses.css'
import '@renderer/styles/affect/settings-ssh.css'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from 'react'
import { RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { DEVICE_NAME_CHARS } from '@shared/remote/device'
import {
  groupCodeOf,
  type DiscoveryEnd,
  type DiscoveryRequestEvent,
  type PairGroup,
  type PairTranscript,
} from '@shared/remote/discovery'
import type { JoinedDevice } from '@shared/remote/host-admin'
import { hostDisplayName } from '@shared/remote/hosts'
import { Icon } from '@renderer/components/affect/app-shell'
import { css as generalCss } from '@renderer/components/affect/settings-general'
import { css as securityCss } from '@renderer/components/affect/settings-security'
import { Dialog } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { countdown } from '@renderer/lib/format'
import { errorMessage, isWindowRevokedError, reloadAppWindow } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { usePersistentStyles, type PersistentStyleSheet } from '@renderer/lib/persistent-styles'
import { isWeb } from '@renderer/lib/platform'
import { secondsMonotonic, subscribeSeconds } from '@renderer/lib/use-now'
import { useConnectionStore } from '@renderer/stores/connection'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { LoadingDots, SetButton, WindowRevokedNotice } from './controls'
import { askRemoveDevice } from './device-remove'
import {
  graceLeft,
  discoveryDeadline,
  keptDiscovery,
  nextShownDiscovery,
  type DiscoveryEntry,
  type ShownDiscovery,
} from './discovery-queue'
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

/** What this window did with a request, kept past its dialog so the host's end is told rightly. */
interface Handled {
  /** Tells the request from another of the same id, as after the host restarted. */
  startedAt: number
  name: string
  /** Add was sent for it, so the host may add the device. */
  add: boolean
  /** Its dialog closed before the host said how it ended. */
  closed: 'here' | 'gone' | 'expired' | null
  /** The host said how it ended. */
  ended: boolean
}

/** Ends worth a word once the dialog is gone; Add and Don't add were the owner's own. */
type QuietEnd = Exclude<DiscoveryEnd, 'added' | 'rejected'>

const keyOf = (hostId: string | null, requestId: number): string =>
  `${hostId ?? 'local'}:${requestId}`

function answerOn(entry: DiscoveryEntry, add: boolean, name: string): Promise<'gone' | null> {
  const { hostId, requestId } = entry
  if (hostId === null) return window.kettu.remote.answerDiscovery(requestId, add, name)
  return window.kettu.hosts.request(hostId, 'remote.answerDiscovery', {
    requestId,
    add,
    name,
  }) as Promise<'gone' | null>
}

/** Another host's display name as this computer knows it, or null for one it does not. */
function hostNamed(hostId: string): string | null {
  const host = otherHosts(useHostsStore.getState()).find((entry) => entry.id === hostId)
  return host ? hostDisplayName(host) : null
}

/** Mounted once for the window: shows local and remote host discovery requests and device-joined toasts. */
export function DiscoveryRequestDialog() {
  const { t } = useTranslation('settings')
  const [entries, setShownEntries] = useState<DiscoveryEntry[]>([])
  // The same, for the handlers, which read and change it outside a render.
  const held = useRef<DiscoveryEntry[]>([])
  const setEntries = (change: (now: DiscoveryEntry[]) => DiscoveryEntry[]): void => {
    held.current = change(held.current)
    setShownEntries(held.current)
  }
  const handled = useRef(new Map<string, Handled>())
  const handle = (entry: DiscoveryEntry, change: Partial<Handled>): Handled => {
    const { startedAt, device } = entry.request
    const before = handled.current.get(entry.key)
    const now = {
      ...(before ?? { startedAt, name: device.name, add: false, closed: null, ended: false }),
      ...change,
    }
    handled.current.set(entry.key, now)
    return now
  }
  const [approved, setApproved] = useState<ShownDiscovery | null>(null)
  // The dialog itself takes focus, so no button shows a ring nor is pressed by a stray Enter.
  const popup = useRef<HTMLDivElement>(null)
  const hosts = useHostsStore((s) => s.status?.hosts ?? null)
  const relayIds = useMemo(
    () =>
      new Map(
        (hosts ?? []).flatMap((host) => (host.relay ? [[host.id, host.relay.id] as const] : [])),
      ),
    [hosts],
  )

  const drop = (gone: DiscoveryEntry[]): void => {
    const keys = new Set(gone.map((entry) => entry.key))
    setEntries((now) => now.filter((entry) => !keys.has(entry.key)))
  }

  /** The host may add the device although this window's answer was to be taken back. */
  const mayAdd = ({ hostId, request }: DiscoveryEntry): void => {
    const { name } = request.device
    const host = hostId === null ? null : hostNamed(hostId)
    toast(
      host
        ? t('remote.discovery.mayAddOn', { name, host })
        : t('remote.discovery.mayAdd', { name }),
      undefined,
      { tone: 'warning' },
    )
  }

  const answeredElsewhere = (entry: DiscoveryEntry): void => {
    toast(t('remote.discovery.gone', { name: entry.request.device.name }), undefined, {
      tone: 'info',
    })
  }

  /**
   * Don't add, however far the requests are: the dialog closes at once, and each host turns its
   * request down or takes the add back. A host that no longer can says how it ended, or never
   * knew of taking back.
   */
  const leave = (leaving: DiscoveryEntry[], reachable = true): void => {
    drop(leaving)
    for (const entry of leaving) {
      handle(entry, { closed: 'here' })
      const now = (): Handled => handle(entry, {})
      if (!reachable) {
        if (now().add) mayAdd(entry)
        continue
      }
      answerOn(entry, false, '').then(
        (result) => {
          if (result !== 'gone' || now().ended) return
          if (now().add) mayAdd(entry)
          else answeredElsewhere(entry)
        },
        // One never approved here ends on its own when it expires.
        () => {
          if (now().add && !now().ended) mayAdd(entry)
        },
      )
    }
  }

  // A host that never says how a request ended does not keep the dialog up.
  const soonest = Math.min(...entries.map((entry) => entry.deadline))
  useEffect(() => {
    if (!Number.isFinite(soonest)) return
    const timer = setTimeout(() => {
      const over = held.current.filter((entry) => entry.deadline <= soonest)
      drop(over)
      for (const entry of over) handle(entry, { closed: 'expired' })
      for (const name of new Set(over.map((entry) => entry.request.device.name))) {
        toast(t('remote.discovery.ended.expired', { name }), undefined, { tone: 'info' })
      }
    }, graceLeft(soonest))
    return () => clearTimeout(timer)
    // The handlers read refs, and t only words the toast.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [soonest])

  useEffect(() => {
    let live = true
    const take = (hostId: string | null, { requestId, request }: DiscoveryRequestEvent): void => {
      const key = keyOf(hostId, requestId)
      if (request.state === 'confirm') {
        if (handled.current.get(key)?.startedAt !== request.startedAt) handled.current.delete(key)
        // Closed here already: only its end is still of interest.
        if (handled.current.get(key)?.closed) return
        const before = held.current.find(
          (entry) => entry.key === key && entry.request.startedAt === request.startedAt,
        )
        // Approved elsewhere before this window asked, so there is nothing left to ask.
        if (!before && request.approved) return
        const heard = discoveryDeadline(request, performance.now())
        const deadline = before ? Math.min(before.deadline, heard) : heard
        const entry: DiscoveryEntry = { key, hostId, requestId, request, deadline }
        setEntries((now) =>
          now.some((kept) => kept.key === key)
            ? now.map((kept) => (kept.key === key ? entry : kept))
            : [...now, entry],
        )
        return
      }
      const gone = held.current.find((entry) => entry.key === key)
      if (gone) drop([gone])
      const mine = gone ? handle(gone, { ended: true }) : handled.current.get(key)
      if (!mine) return
      mine.ended = true
      const { name } = mine
      const { reason, answeredOn } = request
      const place = answeredOn ?? (hostId === null ? null : hostNamed(hostId))
      if (reason === 'added' && mine.add) {
        // Too late to take back, which must not pass for not added.
        if (mine.closed === 'here') {
          toast(t('remote.discovery.addedAnyway', { name }), undefined, { tone: 'warning' })
        } else toast(t('remote.pair.added', { name }))
      } else if (mine.closed && reason !== 'added') {
        // Turned down here, or told as over already.
      } else if ((reason === 'added' || reason === 'rejected') && place) {
        toast(t(`remote.discovery.answeredOn.${reason}`, { name, place }), undefined, {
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
    // Web clients never approve discovery requests; native desktop windows approve both local and remote hosts.
    const offOwn = isWeb ? () => {} : window.kettu.remote.onDiscovery((event) => take(null, event))
    if (!isWeb) {
      window.kettu.remote
        .pendingDiscovery()
        .then((pending) => {
          if (live && pending) take(null, pending)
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
          discovery: take,
          joined: (hostId, { device }) => joined(hostId, device, hostNamed(hostId) ?? ''),
          opened: (hostId) => {
            const before = held.current.filter((entry) => entry.hostId === hostId)
            window.kettu.hosts
              .request(hostId, 'remote.pendingDiscovery', undefined)
              .then((pending) => {
                if (!live) return
                if (pending) return take(hostId, pending as DiscoveryRequestEvent)
                // They ended while the connection was away, without a word of how.
                const over = before.filter((entry) => held.current.includes(entry))
                drop(over)
                for (const entry of over) {
                  handle(entry, { closed: 'gone' })
                  answeredElsewhere(entry)
                }
              })
              // Older hosts or hosts that disallow desktop approval simply return null or fail quietly.
              .catch(() => {})
          },
          closed: (hostId) => {
            const lost = held.current.filter((entry) => entry.hostId === hostId)
            drop(lost)
            const host = hostNamed(hostId) ?? ''
            for (const { key, request } of lost) {
              if (!handled.current.get(key)?.add) continue
              const { name } = request.device
              toast(t('remote.discovery.lost', { name, host }), undefined, { tone: 'warning' })
            }
          },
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

  const shown = isWeb
    ? null
    : (keptDiscovery(approved, entries) ?? nextShownDiscovery(entries, relayIds))
  // Those of the question whose host did not say how they ended.
  const asking = shown?.entries.filter((entry) => entries.includes(entry)) ?? []
  const shownKey =
    shown?.entries.map((entry) => `${entry.key}:${entry.request.startedAt}`).join(' ') ?? ''
  const hostOf = (entry: DiscoveryEntry): string | null => {
    if (entry.hostId === null) return null
    const found = hosts?.find((host) => host.id === entry.hostId)
    return found ? hostDisplayName(found) : null
  }

  return (
    <Dialog
      protected
      surface="permission"
      open={shown !== null}
      onOpenChange={(next, details) => {
        if (next) return
        // It needs an answer: a click outside keeps it, Esc or the close button is Don't add.
        if (closeRequest(true, details.reason) === 'reject') leave(asking)
      }}
    >
      <SettingsDialogContent ref={popup} initialFocus={popup} className="sm:max-w-110">
        {/* Asked over any screen, so it brings the settings sheets its parts are drawn with. */}
        {shown && <DiscoveryStyles />}
        {shown && (
          <DiscoveryConfirm
            key={shownKey}
            shown={shown}
            asking={asking}
            hosts={shown.entries.map(hostOf)}
            onApprove={(adding) => {
              for (const entry of adding) handle(entry, { add: true })
              setApproved(shown)
            }}
            onGone={(entry) => {
              const before = handled.current.get(entry.key)
              if (before?.ended) return
              handle(entry, { add: false, closed: before?.closed ?? 'gone' })
              // Closed meanwhile, the answer to taking it back says the same.
              if (before?.closed) return
              drop([entry])
              answeredElsewhere(entry)
            }}
            onLeave={(reachable) => leave(asking, reachable)}
          />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}

const DISCOVERY_STYLES: readonly PersistentStyleSheet[] = [
  { id: 'ui-settings-general', css: generalCss },
  { id: 'ui-settings-security', css: securityCss },
]

function DiscoveryStyles() {
  usePersistentStyles(DISCOVERY_STYLES)
  return null
}

function DiscoveryConfirm({
  shown: { entries, group },
  asking,
  hosts,
  onApprove,
  onGone,
  onLeave,
}: {
  shown: ShownDiscovery
  /** The requests of it that did not end yet. */
  asking: DiscoveryEntry[]
  /** Each request's host by display name, null for this computer. */
  hosts: (string | null)[]
  onApprove: (entries: DiscoveryEntry[]) => void
  /** It was answered elsewhere first, or ended. */
  onGone: (entry: DiscoveryEntry) => void
  /** Don't add, which works at any time; `reachable`: whether this window can still tell a host. */
  onLeave: (reachable: boolean) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const first = entries[0]!
  const { device } = first.request
  const [name, setName] = useState(device.name)
  const [sending, setSending] = useState(false)
  // The requests whose host took the add.
  const [taken, setTaken] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const [errorRevoked, setErrorRevoked] = useState(false)
  const connectionRevoked = useConnectionStore((s) => s.agentHost === 'revoked')
  const windowRevoked = errorRevoked || connectionRevoked
  const trimmed = name.trim()
  const valid = trimmed.length > 0 && [...trimmed].length <= DEVICE_NAME_CHARS
  const confirmed = asking.every((entry) => entry.request.deviceConfirmed)
  const answering = sending || (asking.length > 0 && asking.every((entry) => taken.has(entry.key)))
  const code = useGroupCode(group, entries) ?? (group ? null : first.request.code)

  const approve = (): void => {
    if (answering || !valid || code === null) return
    const adding = asking.filter((entry) => !taken.has(entry.key))
    setSending(true)
    setError(null)
    setErrorRevoked(false)
    onApprove(adding)
    void Promise.allSettled(adding.map((entry) => answerOn(entry, true, trimmed))).then(
      (results) => {
        const took = adding.filter((_, index) => {
          const result = results[index]!
          return result.status === 'fulfilled' && result.value !== 'gone'
        })
        setTaken((before) => new Set([...before, ...took.map((entry) => entry.key)]))
        setSending(false)
        results.forEach((result, index) => {
          if (result.status === 'fulfilled' && result.value === 'gone') onGone(adding[index]!)
        })
        const failed = results.find((result) => result.status === 'rejected')
        if (!failed) return
        setError(errorMessage(failed.reason))
        setErrorRevoked(isWindowRevokedError(failed.reason))
      },
    )
  }

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (windowRevoked) {
      reloadAppWindow()
      return
    }
    approve()
  }
  const named = hosts.filter((host): host is string => host !== null)
  const body = group
    ? t('remote.discovery.groupBody', {
        name: device.name,
        hosts: new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(named),
      })
    : named[0]
      ? t('remote.discovery.bodyOn', { name: device.name, host: named[0] })
      : t('remote.discovery.body', { name: device.name })
  return (
    <form className="contents" onSubmit={submit}>
      <SettingsDialogHeader
        title={
          group
            ? t('remote.discovery.groupTitle', { count: entries.length })
            : t('remote.discovery.title')
        }
      >
        {body}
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
          <p className="kettu-sd__hint">
            {group
              ? t('remote.discovery.groupCheck', { name: device.name })
              : t('remote.discovery.check', { name: device.name })}
          </p>
        </div>
        <SettingsField
          label={t('remote.pair.confirm.name')}
          htmlFor="discovery-name"
          hint={
            !windowRevoked && error ? (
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
            disabled={answering || windowRevoked}
            onChange={(event) => setName(event.target.value)}
          />
        </SettingsField>
        {windowRevoked && <WindowRevokedNotice showAction={false} />}
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          answering ? (
            <span role="status" className="kettu-sd__status">
              <LoadingDots decorative className="size-3" />
              {t(confirmed ? 'remote.discovery.adding' : 'remote.discovery.waiting', {
                name: device.name,
              })}
            </span>
          ) : (
            <ExpiresIn
              deadline={Math.min(...(asking.length ? asking : entries).map((e) => e.deadline))}
            />
          )
        }
      >
        {windowRevoked ? (
          <>
            <SetButton size="md" type="button" variant="ghost" onClick={() => onLeave(false)}>
              {t('common:actions.close')}
            </SetButton>
            <SetButton
              size="md"
              variant="primary"
              type="button"
              icon={<Icon icon={RefreshIcon} size={14} />}
              onClick={reloadAppWindow}
            >
              {t('common:errors.reloadWindow')}
            </SetButton>
          </>
        ) : (
          <>
            <SetButton size="md" type="button" variant="ghost" onClick={() => onLeave(true)}>
              {t('remote.discovery.reject')}
            </SetButton>
            <SetButton
              size="md"
              variant="primary"
              type="submit"
              loading={answering}
              disabled={!valid || code === null || answering}
            >
              {t('remote.pair.confirm.add')}
            </SetButton>
          </>
        )}
      </SettingsDialogFooter>
    </form>
  )
}

/** A batch's code from its requests' transcripts, in the batch's order; null until worked out. */
function useGroupCode(group: PairGroup | null, entries: DiscoveryEntry[]): string | null {
  const [code, setCode] = useState<{ of: string; code: string | null } | null>(null)
  const transcripts = useMemo(() => {
    if (!group) return null
    const byRelay = new Map<string, PairTranscript>()
    entries.forEach((entry, index) => byRelay.set(group.hosts[index]!, entry.request.transcript))
    return byRelay
  }, [group, entries])
  const of = group ? `${group.id} ${JSON.stringify([...(transcripts ?? [])])}` : ''
  useEffect(() => {
    if (!group || !transcripts) return
    let live = true
    void groupCodeOf(group.hosts, transcripts).then((worked) => {
      if (live) setCode({ of, code: worked })
    })
    return () => {
      live = false
    }
  }, [group, transcripts, of])
  return code?.of === of ? code.code : null
}

/** How long is left to answer, quietly at the footer's start. */
function ExpiresIn({ deadline }: { deadline: number }) {
  const { t } = useTranslation('settings')
  const read = useCallback(
    () => Math.max(0, Math.ceil((deadline - secondsMonotonic()) / 1000)),
    [deadline],
  )
  const seconds = useSyncExternalStore(subscribeSeconds, read, read)
  return (
    <span className="k-num">{t('remote.pair.expiresIn', { time: countdown(seconds * 1000) })}</span>
  )
}
