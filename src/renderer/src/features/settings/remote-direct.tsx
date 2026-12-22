import { Fragment, useEffect, useId, useState, type FormEvent, type ReactNode } from 'react'
import { Cancel01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import {
  addressKey,
  addressText,
  MAX_OWN_ADDRESSES,
  parseAddress,
  parsePort,
} from '@shared/remote/address'
import { resolveDirectPortCommit } from '@shared/settings-draft-input'
import type { DirectUnavailable } from '@shared/host-control'
import {
  canonicalIp,
  listenText,
  MAX_LISTEN_TARGETS,
  type DirectListenTarget,
  type ListenChoice,
} from '@shared/remote/listen'
import type { DirectAddress } from '@shared/remote/protocol'
import { Icon } from '@renderer/components/affect/app-shell'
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
import { useHostContext } from '@renderer/lib/host-features'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useOtherHost } from '@renderer/stores/hosts'
import { ControlError, IconAction, Pill, Segmented, SetButton, SetInput } from './controls'
import { BlockLine } from './rows'
import { DIRECT_PORT_FIELD } from './remote-text'
import { attachListenGlide } from './settings-glide'
import { useApply } from './use-apply'
import { useBlurCommitDraft } from './use-blur-commit-draft'

/** The direct connections' port; a new one takes effect after a warning. */
export function DirectPortField({ label }: { label: string }) {
  const { hostId, useSettingsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const readOnly = isWeb || hostId !== null
  const onHost = useHostContext()
  // A host added over SSH is reached through it alone, whatever its direct port.
  const direct = useOtherHost(hostId)?.ssh === undefined
  const port = useSettingsStore((s) => s.settings.remote.direct.port)
  const [asking, setAsking] = useState<number | null>(null)
  const [apply, error] = useApply()
  const shown = port === null ? '' : String(port)
  const { draft, clear, inputProps } = useBlurCommitDraft({
    value: shown,
    onCommit: (currentDraft) => {
      const resolved = resolveDirectPortCommit(currentDraft, port)
      if (resolved.askPort !== null) setAsking(resolved.askPort)
      return resolved.outcome
    },
  })
  if (readOnly) {
    return (
      <span data-selectable="" className={shown ? 'k-value k-mono' : 'k-value'}>
        {shown || t('remote.direct.port.unset')}
      </span>
    )
  }
  const invalid = draft !== null && draft.trim() !== '' && parsePort(draft) === null
  const settle = (change: boolean): void => {
    if (change && asking !== null) apply({ remote: { direct: { port: asking } } })
    setAsking(null)
    clear()
  }
  return (
    <>
      <ControlError error={invalid ? t('remote.direct.port.invalid') : error} />
      <SetInput
        id={DIRECT_PORT_FIELD}
        aria-label={label}
        aria-invalid={invalid || undefined}
        inputMode="numeric"
        maxLength={5}
        spellCheck={false}
        autoComplete="off"
        className="k-input--short"
        {...inputProps}
      />
      <AlertDialog open={asking !== null} onOpenChange={(open) => !open && settle(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('remote.direct.port.confirmTitle', { port: asking ?? '' })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('remote.direct.port.confirmBody')}
              {isWeb && ` ${t('remote.web.portBody')}`}
              {hostId !== null && direct && ` ${t('remote.other.portBody', onHost)}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => settle(true)}>
              {t('remote.direct.port.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** How often the interfaces are read again while they are shown to pick from. */
const READ_CHOICES_MS = 5_000

const NONE_UNAVAILABLE: DirectUnavailable[] = []

/** What direct connections listen on: every address, or the interfaces and addresses picked. */
export function ListenPlaces({ text }: { text: ReactNode }) {
  const { api, hostId, useSettingsStore, useRemoteStore } = useHostScope()
  const { t } = useTranslation('settings')
  const readOnly = isWeb || hostId !== null
  const listen = useSettingsStore((s) => s.settings.remote.direct.listen ?? null)
  const unavailable = useRemoteStore((s) => {
    const direct = s.status?.direct
    return (direct && 'unavailable' in direct && direct.unavailable) || NONE_UNAVAILABLE
  })
  // Picking starts with nothing picked, which changes nothing until something is.
  const [picking, setPicking] = useState(false)
  const [note, setNote] = useState<'keepOne' | 'full' | null>(null)
  const [choices, setChoices] = useState<ListenChoice[] | null>(null)
  const [apply, error] = useApply()
  const picked = listen !== null || picking
  const reading = picked && !readOnly
  useEffect(() => {
    if (!reading) return
    let live = true
    const read = (): void =>
      void api.remote.listenChoices().then(
        (next) => {
          if (live) setChoices(next)
        },
        () => {
          if (live) setChoices((had) => had ?? [])
        },
      )
    read()
    const timer = setInterval(read, READ_CHOICES_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [api, reading])

  const targets = listen ?? []
  const problemOf = (target: string): DirectUnavailable['reason'] | null =>
    unavailable.find((entry) => entry.target === target)?.reason ?? null
  const problemPill = (target: string): ReactNode => {
    const reason = problemOf(target)
    return reason && <Pill tone="warning">{t(`remote.direct.listen.unavailable.${reason}`)}</Pill>
  }
  if (readOnly) {
    return (
      <>
        <BlockLine text={text}>
          {listen === null && <span className="k-value">{t('remote.direct.listen.all')}</span>}
        </BlockLine>
        {targets.length > 0 && (
          <AddressList>
            {targets.map((target) => (
              <li key={listenText(target)} className="k-list__row">
                <span data-selectable="" className="k-list__name k-mono">
                  {listenText(target)}
                </span>
                {problemPill(listenText(target))}
              </li>
            ))}
          </AddressList>
        )}
        {listen?.length === 0 && <p className="k-block-note">{t('remote.direct.listen.none')}</p>}
      </>
    )
  }
  const keys = new Set(targets.map(listenText))
  const toggle = (target: DirectListenTarget): void => {
    const key = listenText(target)
    if (!keys.has(key)) {
      if (targets.length >= MAX_LISTEN_TARGETS) return setNote('full')
      setNote(null)
      void apply({ remote: { direct: { listen: [...targets, target] } } })
      return
    }
    if (targets.length === 1) return setNote('keepOne')
    setNote(null)
    void apply({
      remote: { direct: { listen: targets.filter((kept) => listenText(kept) !== key) } },
    })
  }
  const offered = new Set(
    (choices ?? []).flatMap((choice) => [choice.name, ...choice.addresses.map(offeredKey)]),
  )
  const row = (target: DirectListenTarget, name: ReactNode, covered = false): ReactNode => {
    const key = listenText(target)
    const selected = covered || keys.has(key)
    return (
      <li key={key}>
        <button
          type="button"
          className="k-list__row k-listen__row"
          aria-pressed={selected}
          disabled={covered}
          data-selected={selected || undefined}
          onClick={() => toggle(target)}
        >
          {name}
          {problemPill(key)}
          {selected && <Icon icon={Tick02Icon} size={14} />}
        </button>
      </li>
    )
  }
  const mono = (label: string): ReactNode => <span className="k-list__name k-mono">{label}</span>
  return (
    <>
      <BlockLine text={text}>
        <Segmented
          label={t('remote.direct.listen.name')}
          value={picked ? 'picked' : 'all'}
          options={[
            { value: 'all', label: t('remote.direct.listen.all') },
            { value: 'picked', label: t('remote.direct.listen.picked') },
          ]}
          onChange={(next) => {
            setNote(null)
            setPicking(next === 'picked')
            if (next === 'all' && listen !== null) {
              void apply({ remote: { direct: { listen: null } } })
            }
          }}
        />
      </BlockLine>
      {picked && choices && (
        <ul ref={attachListenGlide} className="k-inset k-list k-listen">
          {targets
            .filter((target) => !offered.has(listenText(target)))
            .map((target) => row(target, mono(listenText(target))))}
          {choices.map((choice) => (
            <Fragment key={choice.name}>
              {row(
                { interface: choice.name },
                <>
                  <span className="k-list__name">{choice.name}</span>
                  <span className="k-block-note">{t('remote.direct.listen.whole')}</span>
                </>,
              )}
              {choice.addresses.map((address) =>
                row({ address: offeredKey(address) }, mono(address), keys.has(choice.name)),
              )}
            </Fragment>
          ))}
          {choices.length === 0 && targets.length === 0 && (
            <li className="k-block-note">{t('remote.direct.listen.noChoices')}</li>
          )}
        </ul>
      )}
      {picked && (
        <p className="k-block-note" role="status">
          {note
            ? t(`remote.direct.listen.${note}`, { count: MAX_LISTEN_TARGETS })
            : listen === null
              ? t('remote.direct.listen.pick')
              : listen.length === 0
                ? t('remote.direct.listen.none')
                : t('remote.direct.listen.waiting')}
        </p>
      )}
      <ControlError error={error} wrap />
    </>
  )
}

/** An address the system lists, in the one spelling a picked address is kept in. */
function offeredKey(address: string): string {
  return canonicalIp(address) ?? address
}

function AddressList({ children }: { children: ReactNode }) {
  return <ul className="k-inset k-list k-addresses">{children}</ul>
}

function AddressLine({ address, children }: { address: DirectAddress; children?: ReactNode }) {
  return (
    <li className="k-list__row">
      <span data-selectable="" className="k-list__name k-mono">
        {addressText(address)}
      </span>
      {children}
    </li>
  )
}

/** The addresses the computer found for itself, which every code and welcome carry. */
export function FoundAddresses({ text }: { text: ReactNode }) {
  const { useSettingsStore, useRemoteStore } = useHostScope()
  const { t } = useTranslation('settings')
  const direct = useRemoteStore((s) => s.status?.direct)
  const own = useSettingsStore((s) => s.settings.remote.direct.addresses)
  const ownKeys = new Set(own.map(addressKey))
  const found =
    direct?.state === 'listening'
      ? direct.addresses.filter((address) => !ownKeys.has(addressKey(address)))
      : []
  return (
    <>
      {text}
      {found.length > 0 ? (
        <AddressList>
          {found.map((address) => (
            <AddressLine key={addressKey(address)} address={address} />
          ))}
        </AddressList>
      ) : (
        <p className="k-block-note">
          {direct?.state === 'listening'
            ? t('remote.direct.found.none')
            : t('remote.direct.found.notListening')}
        </p>
      )}
    </>
  )
}

/** The owner's own addresses, such as a forwarded port, with a field to add one. */
export function OwnAddresses({ text }: { text: ReactNode }) {
  const { hostId, useSettingsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const readOnly = isWeb || hostId !== null
  const own = useSettingsStore((s) => s.settings.remote.direct.addresses)
  const [draft, setDraft] = useState('')
  const [problem, setProblem] = useState<'format' | 'repeat' | null>(null)
  const [apply, error] = useApply()
  const errorId = useId()
  if (readOnly) {
    return (
      <>
        <BlockLine text={text} />
        {own.length > 0 ? (
          <AddressList>
            {own.map((address) => (
              <AddressLine key={addressKey(address)} address={address} />
            ))}
          </AddressList>
        ) : (
          <p className="k-block-note">{t('remote.direct.own.none')}</p>
        )}
      </>
    )
  }
  const full = own.length >= MAX_OWN_ADDRESSES
  const add = (event: FormEvent): void => {
    event.preventDefault()
    if (draft.trim() === '' || full) return
    const address = parseAddress(draft)
    if (!address) return setProblem('format')
    if (own.some((kept) => addressKey(kept) === addressKey(address))) return setProblem('repeat')
    apply({ remote: { direct: { addresses: [...own, address] } } })
    setDraft('')
    setProblem(null)
  }
  const remove = (address: DirectAddress): void => {
    void apply({
      remote: {
        direct: { addresses: own.filter((kept) => addressKey(kept) !== addressKey(address)) },
      },
    })
  }
  const form = full ? (
    <span className="k-block-note">
      {t('remote.direct.own.full', { count: MAX_OWN_ADDRESSES })}
    </span>
  ) : (
    <form className="k-end" onSubmit={add}>
      <SetInput
        value={draft}
        aria-label={t('remote.direct.own.label')}
        aria-invalid={problem !== null || undefined}
        aria-describedby={problem ? errorId : undefined}
        placeholder={t('remote.direct.own.placeholder')}
        spellCheck={false}
        autoComplete="off"
        maxLength={300}
        className="k-input--wide k-mono"
        onChange={(event) => {
          setDraft(event.target.value)
          setProblem(null)
        }}
      />
      <SetButton type="submit" disabled={draft.trim() === ''}>
        {t('remote.direct.own.add')}
      </SetButton>
    </form>
  )
  return (
    <>
      <BlockLine text={text}>{form}</BlockLine>
      {own.length > 0 && (
        <AddressList>
          {own.map((address) => {
            const shown = addressText(address)
            return (
              <AddressLine key={addressKey(address)} address={address}>
                <IconAction
                  label={t('remote.direct.own.remove', { address: shown })}
                  icon={Cancel01Icon}
                  onClick={() => remove(address)}
                />
              </AddressLine>
            )
          })}
        </AddressList>
      )}
      {problem && (
        <p id={errorId} className="k-error" data-wrap="">
          {problem === 'repeat' ? (
            t('remote.direct.own.repeat')
          ) : (
            <Trans
              t={t}
              i18nKey="remote.direct.own.invalid"
              components={{
                strong: <span />,
                code: <span className="k-mono" />,
              }}
            />
          )}
        </p>
      )}
      {error && (
        <p className="k-error" data-wrap="">
          {error}
        </p>
      )}
    </>
  )
}
