import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type FormEvent,
  type Ref,
  type RefObject,
} from 'react'
import {
  AlertCircleIcon,
  CancelCircleIcon,
  Clock01Icon,
  Copy01Icon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { DEVICE_NAME_CHARS } from '@shared/remote/device'
import type { PairingEnd, PairingState } from '@shared/remote/pairing'
import { ShortCodeRequest, type ShortCodeState } from '@shared/remote/short-pairing'
import { DialogSub } from '@renderer/components/ui/dialog-parts'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'
import { countdown } from '@renderer/lib/format'
import { errorMessage, isWindowRevokedError, reloadAppWindow } from '@renderer/lib/host'
import { useHostContext } from '@renderer/lib/host-features'
import { isHosted, isWeb } from '@renderer/lib/platform'
import { useSeconds } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useConnectionStore } from '@renderer/stores/connection'
import { useHostScope } from '@renderer/stores/host-scope'
import { useCloudOffHere } from './use-cloud-off-here'
import { Segmented, SetButton, SettingSelect, WindowRevokedNotice } from './controls'
import { PairCode } from './host-account'
import { closeRequest } from './pair-close'
import { HOSTED_WEB_URL } from '@shared/remote/pairing'
import { browserLinks } from './pair-links'
import { relayHostName } from './relay-text'
import { QrCode } from './qr-code'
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

export type Shown =
  | { kind: 'loading' }
  | { kind: 'failed'; message: string; revoked?: boolean }
  | { kind: 'pairing'; pairing: PairingState }

/** What Add device may do with the question while it is shown. */
export interface ConfirmHandle {
  /** Answers as Reject does, unless it was answered already. */
  reject(): void
}

/**
 * Add device: a code as a QR code and a link while it waits, the question once a device's secret
 * checked out, and why the code is void with a way to a new one. Closing it voids the code.
 */
export function PairDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  // Each opening, and each new code, starts afresh.
  const [opened, setOpened] = useState(open)
  const [round, setRound] = useState(0)
  const confirmRef = useRef<ConfirmHandle>(null)
  if (open !== opened) {
    setOpened(open)
    if (open) setRound((n) => n + 1)
  }
  return (
    <Dialog
      protected
      surface="sign-in"
      open={open}
      onOpenChange={(next, details) => {
        if (next) return onOpenChange(true)
        const action = closeRequest(confirmRef.current !== null, details.reason)
        if (action === 'reject') confirmRef.current?.reject()
        else if (action === 'close') onOpenChange(false)
      }}
    >
      <PairFlow
        key={round}
        open={open}
        confirmRef={confirmRef}
        onNewCode={() => setRound((n) => n + 1)}
        onDone={() => onOpenChange(false)}
      />
    </Dialog>
  )
}

/** Local or scoped pairing flow: QR code + link while waiting, confirmation form once scanned. */
export function PairFlow({
  open,
  confirmRef,
  onNewCode,
  onDone,
}: {
  open: boolean
  confirmRef: RefObject<ConfirmHandle | null>
  onNewCode: () => void
  onDone: () => void
}) {
  const { api } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [shown, setShown] = useState<Shown>({ kind: 'loading' })
  const connectionRevoked = useConnectionStore((s) => s.agentHost === 'revoked')
  // The last link shown, greyed out once its code is void.
  const [link, setLink] = useState<string | null>(null)
  const code = useRef<number | null>(null)

  useEffect(() => {
    if (!open) return
    let live = true
    // Progress of a code main has not named yet, as an event may beat the answer to pair().
    const early = new Map<number, PairingState>()
    const take = (pairing: PairingState): void => {
      if (pairing.state === 'waiting') setLink(pairing.link)
      if (pairing.state === 'added') {
        toast(t('remote.pair.added', { name: pairing.device.name }))
        code.current = null
        onDone()
        return
      }
      setShown({ kind: 'pairing', pairing })
    }
    const off = api.remote.onPairing(({ codeId, pairing }) => {
      if (codeId === code.current) take(pairing)
      else if (code.current === null) early.set(codeId, pairing)
    })
    api.remote
      .pair()
      .then((codeId) => {
        if (!live) {
          if (codeId !== null) void api.remote.closePairing(codeId)
          return
        }
        if (codeId === null) {
          setShown({ kind: 'pairing', pairing: { state: 'void', reason: 'stopped' } })
          return
        }
        code.current = codeId
        const first = early.get(codeId)
        if (first) take(first)
      })
      .catch((error: unknown) => {
        if (live) {
          setShown({
            kind: 'failed',
            message: errorMessage(error),
            revoked: isWindowRevokedError(error),
          })
        }
      })
    return () => {
      live = false
      off()
      const codeId = code.current
      code.current = null
      if (codeId !== null) void api.remote.closePairing(codeId)
    }
    // A code is made once per flow; onDone and t do not change what it asks for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const answer = (add: boolean, name: string, attempt?: string): void => {
    if (code.current !== null) void api.remote.answerPairing(code.current, add, name, attempt)
  }
  const confirm =
    shown.kind === 'pairing' && shown.pairing.state === 'confirm' ? shown.pairing : null
  const ended = shown.kind === 'pairing' && shown.pairing.state === 'void'
  const failedRevoked = shown.kind === 'failed' && (shown.revoked === true || connectionRevoked)
  return (
    <SettingsDialogContent>
      {confirm ? (
        <Confirm
          key={confirm.attempt ?? confirm.code ?? 'confirm'}
          ref={confirmRef}
          pairing={confirm}
          onAnswer={(add, name) => answer(add, name, confirm.attempt)}
        />
      ) : (
        <>
          <PairHeader />
          <CodeBody shown={shown} link={link} revoked={failedRevoked} />
          <SettingsDialogFooter>
            {failedRevoked ? (
              <>
                <DialogClose render={<SetButton size="md" variant="ghost" />}>
                  {t('common:actions.close')}
                </DialogClose>
                <SetButton
                  size="md"
                  variant="primary"
                  icon={<Icon icon={RefreshIcon} size={14} />}
                  onClick={reloadAppWindow}
                >
                  {t('common:errors.reloadWindow')}
                </SetButton>
              </>
            ) : ended ? (
              <>
                <DialogClose render={<SetButton size="md" variant="ghost" />}>
                  {t('common:actions.close')}
                </DialogClose>
                <SetButton
                  size="md"
                  variant="primary"
                  icon={<Icon icon={RefreshIcon} size={14} />}
                  onClick={onNewCode}
                >
                  {t('remote.pair.newCode')}
                </SetButton>
              </>
            ) : (
              <DialogClose render={<SetButton size="md" />}>{t('common:actions.done')}</DialogClose>
            )}
          </SettingsDialogFooter>
        </>
      )}
    </SettingsDialogContent>
  )
}

function PairHeader() {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const onHost = useHostContext()
  const title =
    (hostId !== null || isWeb) && onHost.host
      ? t('remote.pair.titleFor', { host: onHost.host })
      : t('remote.pair.title')
  return (
    <SettingsDialogHeader title={title}>
      {t('remote.pair.description', onHost)}
    </SettingsDialogHeader>
  )
}

/**
 * The QR code and the link beside what to do with them, or why the code is void: for Kettu's apps,
 * or for a browser, which opens the web client at one of this computer's addresses.
 */
export function CodeBody({
  shown,
  link: appLink,
  revoked = false,
}: {
  shown: Shown
  link: string | null
  revoked?: boolean
}) {
  const { useSettingsStore, useRemoteStore } = useHostScope()
  const { t } = useTranslation('settings')
  const pairing = shown.kind === 'pairing' ? shown.pairing : null
  const end = pairing?.state === 'void' ? pairing.reason : null
  const waiting = pairing?.state === 'waiting' ? pairing : null
  const [target, setTarget] = useState<'app' | 'browser'>('app')
  const [chosen, setChosen] = useState<string | null>(null)
  const own = useSettingsStore((s) => s.settings.remote.direct.addresses)
  const directWeb = useSettingsStore((s) => s.settings.remote.direct.web)
  const ownRelay = useRemoteStore((s) => s.status?.relay?.own ?? null)
  const ownRelays = useRemoteStore((s) => s.status?.relay?.ownRelays ?? null)
  const activeOwnRelays =
    ownRelays && ownRelays.length > 0
      ? ownRelays.filter((entry) => entry.enabled !== false)
      : ownRelay
        ? [ownRelay]
        : []
  const cloudOff = useCloudOffHere()
  // Only the hosted web client has the account service that keeps the codes.
  const canShorten = target === 'app' && !cloudOff && (!isWeb || isHosted)
  const [shortCode, askShortCode] = useShortCode(
    canShorten && waiting ? waiting.link : null,
    waiting?.expiresAt ?? null,
  )
  const browsers = browserLinks(appLink, own, !cloudOff, activeOwnRelays, directWeb)
  const browser = browsers.find((b) => b.address === chosen) ?? browsers[0] ?? null
  const browserUnavailable = target === 'browser' && appLink !== null && browsers.length === 0
  const link = target === 'browser' ? (browser?.link ?? null) : appLink
  if (shown.kind === 'failed' && revoked) {
    return (
      <SettingsDialogBody>
        <WindowRevokedNotice showAction={false} />
      </SettingsDialogBody>
    )
  }
  return (
    <div className="kettu-sd__pair">
      {!end && shown.kind !== 'failed' && (browsers.length > 0 || appLink !== null) && (
        <Segmented
          label={t('remote.pair.target')}
          value={target}
          options={[
            { value: 'app', label: t('remote.pair.targets.app') },
            { value: 'browser', label: t('remote.pair.targets.browser') },
          ]}
          onChange={setTarget}
        />
      )}
      {!browserUnavailable && (
        <div className="kettu-sd__qr">
          {link && (
            <QrCode text={link} label={t('remote.pair.qr')} className={cn(end && 'opacity-8')} />
          )}
          {end && (
            <div className="kettu-sd__qr-end">
              <EndIcon end={end} size={20} />
              <span>{t(`remote.pair.ends.${endKey(end)}.short`)}</span>
            </div>
          )}
          {!link && !end && (
            <div className="kettu-sd__qr-end">
              <TurnDots phase="working" className="size-3.5" />
            </div>
          )}
        </div>
      )}
      <div className="kettu-sd__pair-text">
        {shown.kind === 'failed' ? (
          <p className="kettu-sd__error">{t('remote.pair.failed', { message: shown.message })}</p>
        ) : end ? (
          <EndText end={end} />
        ) : browserUnavailable ? (
          <p className="kettu-sd__hint">{t('remote.pair.browserUnavailable')}</p>
        ) : target === 'browser' ? (
          <>
            <p>
              {t('remote.pair.browserScan')}{' '}
              {t(
                browser?.relay
                  ? 'remote.pair.browserHintOwnRelay'
                  : browser?.link.startsWith(HOSTED_WEB_URL)
                    ? 'remote.pair.browserHintHosted'
                    : 'remote.pair.browserHint',
              )}
            </p>
            {browsers.length > 1 && browser && (
              <div className="kettu-sd__inline">
                <span>{t('remote.pair.address')}</span>
                <SettingSelect
                  label={t('remote.pair.address')}
                  value={browser.address}
                  options={browsers.map((b) => ({ value: b.address, label: b.address }))}
                  onChange={setChosen}
                />
              </div>
            )}
          </>
        ) : (
          <p>
            {t('remote.pair.scan')} {t('remote.pair.otherComputer')}
            {activeOwnRelays.length === 1 && (
              <> {t('remote.pair.ownRelay', { host: relayHostName(activeOwnRelays[0]!.url) })}</>
            )}
            {activeOwnRelays.length > 1 && (
              <> {t('remote.pair.ownRelaysMany', { count: activeOwnRelays.length })}</>
            )}
          </p>
        )}
        {link && !end && shown.kind !== 'failed' && (
          <p className="kettu-sd__hint">
            {t(canShorten ? 'remote.pair.linkPrivacyCode' : 'remote.pair.linkPrivacy')}
          </p>
        )}
      </div>
      {canShorten && shortCode.state === 'ready' && (!shortCode.revoked || end) ? (
        <ShortCodeBox code={shortCode.code} disabled={!waiting} />
      ) : canShorten && waiting ? (
        <>
          <SetButton size="md" loading={shortCode.state === 'asking'} onClick={askShortCode}>
            {t('remote.pair.shortCodeMake')}
          </SetButton>
          {shortCode.state === 'failed' && (
            <p role="alert" className="kettu-sd__error">
              {t('remote.pair.shortCodeFailed')}
            </p>
          )}
        </>
      ) : null}
      {!browserUnavailable && <LinkBox link={link} disabled={!waiting} />}
      {waiting && (
        <div className="kettu-sd__waiting">
          <TurnDots phase="working" className="size-3" />
          <span role="status" className="kettu-sd__waiting-text">
            {t('remote.pair.waiting')}
          </span>
          <ExpiresIn expiresAt={waiting.expiresAt} />
        </div>
      )}
    </div>
  )
}

/** The link's 8-character code, made only on `ask`, and revoked once the link stops waiting. */
function useShortCode(link: string | null, expiresAt: number | null): [ShortCodeState, () => void] {
  const { api } = useHostScope()
  const [state, setState] = useState<ShortCodeState>({ state: 'idle' })
  const request = useRef<ShortCodeRequest | null>(null)
  useEffect(() => {
    if (!link || expiresAt === null) return
    const made = new ShortCodeRequest({
      create: () => api.remote.createShortCode(link, expiresAt),
      revoke: (code) => void api.remote.revokeShortCode(code),
      changed: setState,
    })
    request.current = made
    return () => {
      request.current = null
      made.drop()
    }
  }, [api, link, expiresAt])
  return [state, () => void request.current?.ask()]
}

// A closed code is never shown: its dialog is gone.
const endKey = (end: PairingEnd) => (end === 'closed' ? 'expired' : end)

function EndIcon({ end, size }: { end: PairingEnd; size: number }) {
  const icon =
    end === 'attempts' ? AlertCircleIcon : end === 'rejected' ? CancelCircleIcon : Clock01Icon
  return <Icon icon={icon} size={size} />
}

function EndText({ end }: { end: PairingEnd }) {
  const { t } = useTranslation('settings')
  const key = endKey(end)
  return (
    <>
      <p className="kettu-sd__end" data-tone={end === 'attempts' ? 'danger' : undefined}>
        <EndIcon end={end} size={16} />
        {t(`remote.pair.ends.${key}.title`)}
      </p>
      <p className="kettu-sd__hint">{t(`remote.pair.ends.${key}.body`)}</p>
    </>
  )
}

/** The 8-character short pairing code, which copies; greyed out once its code is void. */
function ShortCodeBox({ code, disabled }: { code: string; disabled: boolean }) {
  const { t } = useTranslation('settings')
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <div className="kettu-sd__inline kettu-sd__linkbox">
      <code
        aria-label={t('remote.pair.shortCodeLabel', { code })}
        className="ui-sg-input kettu-sd__input kettu-sd__input--mono kettu-sd__link font-semibold tracking-[0.08em]"
        data-disabled={disabled || undefined}
        data-selectable=""
      >
        {code}
      </code>
      <SetButton
        size="md"
        disabled={disabled}
        icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />}
        onClick={() => {
          void copyOrTell(code, () => setCopied(true))
        }}
      >
        {copied ? t('remote.pair.copied') : t('remote.pair.copyCode')}
      </SetButton>
    </div>
  )
}

/** The link, which copies; greyed out once its code is void. */
function LinkBox({ link, disabled }: { link: string | null; disabled: boolean }) {
  const { t } = useTranslation('settings')
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <div className="kettu-sd__inline kettu-sd__linkbox">
      <code
        className="ui-sg-input kettu-sd__input kettu-sd__input--mono kettu-sd__link"
        data-disabled={disabled || undefined}
        data-selectable=""
      >
        {link ?? ' '}
      </code>
      <SetButton
        size="md"
        disabled={disabled || !link}
        icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />}
        onClick={() => {
          if (!link) return
          void copyOrTell(link, () => setCopied(true))
        }}
      >
        {copied ? t('remote.pair.copied') : t('remote.pair.copy')}
      </SetButton>
    </div>
  )
}

function ExpiresIn({ expiresAt }: { expiresAt: number }) {
  const { t } = useTranslation('settings')
  const now = useSeconds()
  return (
    <span className="k-num">
      {t('remote.pair.expiresIn', { time: countdown(expiresAt - now) })}
    </span>
  )
}

/** Whether to add the device whose secret checked out, under a name the owner may change. */
export function Confirm({
  pairing,
  onAnswer,
  ref,
}: {
  pairing: Extract<PairingState, { state: 'confirm' }>
  onAnswer: (add: boolean, name: string) => void
  ref?: Ref<ConfirmHandle>
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { hostId } = useHostScope()
  const onHost = useHostContext()
  const connectionRevoked = useConnectionStore((s) => s.agentHost === 'revoked')
  const { device } = pairing
  const [name, setName] = useState(device.name)
  const [answered, setAnswered] = useState(false)
  const trimmed = name.trim()
  const valid = trimmed.length > 0 && [...trimmed].length <= DEVICE_NAME_CHARS
  const answer = (add: boolean): void => {
    if (answered || (add && !valid)) return
    setAnswered(true)
    onAnswer(add, add ? trimmed : '')
  }
  useImperativeHandle(ref, () => ({ reject: () => answer(false) }))
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (connectionRevoked) {
      reloadAppWindow()
      return
    }
    answer(true)
  }
  const line = [
    deviceLine(t, device),
    device.known ? t('remote.pair.confirm.again') : t('remote.pair.confirm.justNow'),
  ]
    .filter(Boolean)
    .join(' · ')
  const title =
    (hostId !== null || isWeb) && onHost.host
      ? t('remote.pair.confirm.titleFor', { host: onHost.host })
      : t('remote.pair.confirm.title')
  const body =
    (hostId !== null || isWeb) && onHost.host
      ? t('remote.pair.confirm.bodyFor', { host: onHost.host })
      : t('remote.pair.confirm.body')
  return (
    <form className="contents" onSubmit={submit}>
      <SettingsDialogHeader title={title} showCloseButton={false}>
        {body}
        <DialogSub className="mt-1 block">{t('remote.pair.confirm.rejectNote')}</DialogSub>
      </SettingsDialogHeader>
      <SettingsDialogBody>
        <div className="k-inset kettu-sd__row">
          <DeviceTile large icon={<DeviceIcon device={device} />} />
          <span className="ui-sg-label">
            <b>{device.name}</b>
            <small>{line}</small>
          </span>
        </div>
        {pairing.code && (
          <div className="kettu-sd__stack kettu-sd__compare">
            <PairCode code={pairing.code} />
            <p className="kettu-sd__hint">{t('remote.pair.confirm.codeHint')}</p>
          </div>
        )}
        <SettingsField
          label={t('remote.pair.confirm.name')}
          htmlFor="pair-name"
          hint={t('remote.pair.confirm.nameHint')}
        >
          <input
            id="pair-name"
            value={name}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            className={DIALOG_FIELD}
            aria-invalid={!valid || undefined}
            disabled={connectionRevoked}
            onChange={(event) => setName(event.target.value)}
          />
        </SettingsField>
        {connectionRevoked && <WindowRevokedNotice showAction={false} />}
      </SettingsDialogBody>
      <SettingsDialogFooter>
        {connectionRevoked ? (
          <>
            <DialogClose render={<SetButton size="md" variant="ghost" />}>
              {t('common:actions.close')}
            </DialogClose>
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
            <SetButton
              size="md"
              type="button"
              variant="secondary"
              disabled={answered}
              onClick={() => answer(false)}
            >
              {t('remote.pair.confirm.reject')}
            </SetButton>
            <SetButton
              size="md"
              variant="primary"
              type="submit"
              loading={answered}
              disabled={!valid}
            >
              {t('remote.pair.confirm.add')}
            </SetButton>
          </>
        )}
      </SettingsDialogFooter>
    </form>
  )
}
