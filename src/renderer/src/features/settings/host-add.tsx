import '@renderer/styles/affect/settings-appearance.css'
import '@renderer/styles/affect/settings-harnesses.css'
import '@renderer/styles/affect/settings-ssh.css'
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react'
import { ArrowUpRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type {
  HostPairingState,
  HostStatus,
  SshAddFailure,
  SshAddress,
  WslAddFailure,
} from '@shared/remote/hosts'
import {
  isShortPairingCode,
  normalizeShortPairingCode,
  parsePairingLink,
} from '@shared/remote/pairing'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { isWindows } from '@renderer/lib/platform'
import { useAccountStore } from '@renderer/stores/account'
import { openSettingsItem } from '@renderer/stores/view'
import { LinkButton, Segmented, SetButton } from './controls'
import { PairCode } from './host-account'
import { Added } from './host-added'
import { SshListBody, SshManualBody } from './host-add-ssh'
import { WslListBody } from './host-add-wsl'
import { closeRequest } from './pair-close'
import {
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from './settings-dialog'
import { useSshAdding, type AddHostFailure } from './ssh-adding'
import { useWslAdding } from './wsl-adding'

export type { AddHostFailure } from './ssh-adding'

/** Why a pasted link or 8-character short code added no host. */
type LinkFailure =
  Exclude<AddHostFailure, SshAddFailure | WslAddFailure> | 'code_not_found' | 'code_rate_limited'

export type AddHostStep =
  | { kind: 'paste'; invalid: boolean }
  | { kind: 'connecting' }
  | { kind: 'confirm'; code?: string }
  | { kind: 'failed'; reason: LinkFailure }
  | { kind: 'added'; host: HostStatus; updated?: boolean }

/** How the machine is reached: a pairing link pasted, over SSH, or a local WSL 2 distro on Windows. */
export type AddHostTab = 'link' | 'ssh' | 'wsl'

const isComposing = (event: KeyboardEvent<HTMLInputElement>): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

/**
 * Add host: a pasted pairing link connects at once, waits for the host's owner and says how it
 * went; once added, this computer's name there can be changed on the spot. Closing it ends a
 * pairing the host has not added.
 */
export function AddHostDialog({
  open,
  onOpenChange,
  ssh,
  initialTab,
  onAdded,
  finalFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Opens on the SSH tab's form with this address, for a machine added over SSH before. */
  ssh?: SshAddress
  /** Optional initial tab when opening (for example `'wsl'` on Windows). */
  initialTab?: AddHostTab
  /** The host added, as the dialog closes on it. */
  onAdded?: (host: HostStatus) => void
  /** Takes focus on close: the dialog's autofocused field is taken for the opener otherwise. */
  finalFocus?: RefObject<HTMLElement | null>
}) {
  // Each opening starts afresh.
  const [opened, setOpened] = useState(open)
  const [round, setRound] = useState(0)
  // While pairing with one of the account's hosts, a click outside keeps the dialog.
  const pairing = useRef(false)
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
        if (!next && closeRequest(pairing.current, details.reason) === 'stay') return
        onOpenChange(next)
      }}
    >
      <AddHostFlow
        key={round}
        open={open}
        ssh={ssh}
        initialTab={initialTab}
        finalFocus={finalFocus}
        pairingRef={pairing}
        onDone={(host) => {
          onOpenChange(false)
          if (host) onAdded?.(host)
        }}
      />
    </Dialog>
  )
}

function AddHostFlow({
  open,
  ssh: sshTarget,
  initialTab,
  finalFocus,
  pairingRef,
  onDone,
}: {
  open: boolean
  ssh?: SshAddress
  initialTab?: AddHostTab
  finalFocus?: RefObject<HTMLElement | null>
  pairingRef: RefObject<boolean>
  onDone: (added: HostStatus | null) => void
}) {
  const [tab, setTab] = useState<AddHostTab>(() => {
    if (sshTarget) return 'ssh'
    if (initialTab === 'wsl' && isWindows) return 'wsl'
    return initialTab === 'ssh' ? 'ssh' : 'link'
  })
  const [step, setStep] = useState<AddHostStep>({ kind: 'paste', invalid: false })
  const [draft, setDraft] = useState('')
  const [link, setLink] = useState('')
  // Each way has pairings of its own, so switching tabs leaves the other one going.
  const linkPairing = useRef<number | null>(null)
  const linkAttempt = useRef(0)
  // Progress of a pairing main has not named yet, as an event may beat the answer to pair().
  const early = useRef(new Map<number, HostPairingState[]>())
  const input = useRef<HTMLInputElement>(null)
  const ssh = useSshAdding({ active: open && tab === 'ssh', prefill: sshTarget, early })
  const wsl = useWslAdding({ active: open && tab === 'wsl' && isWindows, early })
  const { take: takeSsh, abandon: abandonSsh } = ssh
  const { take: takeWsl, abandon: abandonWsl } = wsl

  const takeLink = (state: HostPairingState): void => {
    if (state.state === 'added' || state.state === 'failed') linkPairing.current = null
    if (state.state === 'added') {
      setStep({ kind: 'added', host: state.host, updated: state.updated })
    } else if (state.state === 'failed') {
      // Only adding over SSH or WSL fails for ssh_/wsl_.
      const reason =
        state.reason.startsWith('ssh_') || state.reason.startsWith('wsl_')
          ? 'unreachable'
          : state.reason
      setStep({ kind: 'failed', reason: reason as LinkFailure })
    } else if (state.state === 'connecting') {
      setStep({ kind: 'connecting' })
    } else if (state.state === 'confirm') {
      setStep({ kind: 'confirm', ...(state.code ? { code: state.code } : {}) })
    }
  }

  const closeLink = (): void => {
    const pairId = linkPairing.current
    linkPairing.current = null
    if (pairId !== null) void window.kettu.hosts.closePairing(pairId)
  }

  /** Add host closed: its pairings end, and an answer still on its way to main is let go. */
  const abandon = (): void => {
    linkAttempt.current++
    closeLink()
    abandonSsh()
    abandonWsl()
  }

  useEffect(() => {
    if (!open) return
    const off = window.kettu.hosts.onPairing(({ pairId, pairing: state }) => {
      if (pairId === linkPairing.current) takeLink(state)
      else if (!takeSsh(pairId, state) && !takeWsl(pairId, state)) {
        early.current.set(pairId, [...(early.current.get(pairId) ?? []), state])
      }
    })
    return () => {
      off()
      abandon()
    }
    // One subscription for each opening; the handlers reach only refs, state setters and the SSH
    // tab's handlers, which last as long.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  /** The progress that came before main named the pairing. */
  const caughtUp = (pairId: number, take: (state: HostPairingState) => void): void => {
    const waiting = early.current.get(pairId) ?? []
    early.current.delete(pairId)
    for (const state of waiting) take(state)
  }

  const start = (text: string): void => {
    const trimmed = text.trim()
    const directLink = parsePairingLink(trimmed) ? trimmed : null
    const shortCode = directLink ? null : normalizeShortPairingCode(trimmed)
    if (!directLink && !shortCode) {
      setStep({ kind: 'paste', invalid: true })
      return
    }
    closeLink()
    const run = ++linkAttempt.current
    setLink(shortCode ?? trimmed)
    setStep({ kind: 'connecting' })
    const startPair = (resolvedLink: string): void => {
      window.kettu.hosts.pair(resolvedLink).then(
        (started) => {
          if (run !== linkAttempt.current) {
            if (started.kind === 'pairing') void window.kettu.hosts.closePairing(started.pairId)
            return
          }
          if (started.kind === 'invalid') return setStep({ kind: 'paste', invalid: true })
          if (started.kind !== 'pairing') return setStep({ kind: 'failed', reason: started.kind })
          linkPairing.current = started.pairId
          caughtUp(started.pairId, takeLink)
        },
        () => {
          if (run === linkAttempt.current) setStep({ kind: 'failed', reason: 'unreachable' })
        },
      )
    }
    if (directLink) {
      startPair(directLink)
      return
    }
    window.kettu.remote.redeemShortCode(shortCode!).then(
      (redeemed) => {
        if (run !== linkAttempt.current) return
        if (!redeemed.ok) {
          if (redeemed.reason === 'invalid') return setStep({ kind: 'paste', invalid: true })
          if (redeemed.reason === 'not_found') {
            return setStep({ kind: 'failed', reason: 'code_not_found' })
          }
          if (redeemed.reason === 'rate_limited') {
            return setStep({ kind: 'failed', reason: 'code_rate_limited' })
          }
          return setStep({ kind: 'failed', reason: 'unreachable' })
        }
        startPair(redeemed.link)
      },
      () => {
        if (run === linkAttempt.current) setStep({ kind: 'failed', reason: 'unreachable' })
      },
    )
  }

  const again = (): void => {
    linkAttempt.current++
    setDraft('')
    setStep({ kind: 'paste', invalid: false })
    // The field is back once this render is drawn.
    requestAnimationFrame(() => input.current?.focus())
  }

  // While machines are being added over SSH or WSL, a click outside keeps the dialog.
  useEffect(() => {
    pairingRef.current = ssh.busy || wsl.busy
  }, [ssh.busy, wsl.busy, pairingRef])

  // Account-discovered computers live directly on Settings › Computers; this dialog handles
  // pairing links, SSH, and (on Windows) local WSL 2 distributions.
  const tabs = <AddHostTabs tab={tab} onTab={setTab} />
  return (
    <SettingsDialogContent finalFocus={finalFocus}>
      {ssh.manual.kind === 'added' ? (
        <Added
          host={ssh.manual.host}
          onDone={() => onDone(ssh.manual.kind === 'added' ? ssh.manual.host : null)}
        />
      ) : tab === 'wsl' && isWindows ? (
        <WslListBody
          adding={wsl}
          tabs={tabs}
          onOpenHost={(id) => {
            onDone(null)
            openSettingsItem('hosts', id)
          }}
        />
      ) : tab === 'ssh' && ssh.view === 'manual' ? (
        <SshManualBody adding={ssh} tabs={tabs} />
      ) : tab === 'ssh' ? (
        <SshListBody
          adding={ssh}
          tabs={tabs}
          onOpenHost={(id) => {
            onDone(null)
            openSettingsItem('hosts', id)
          }}
        />
      ) : (
        <AddHostBody
          step={step}
          draft={draft}
          link={link}
          inputRef={input}
          tabs={tabs}
          onDraft={(text) => {
            setDraft(text)
            if (step.kind === 'paste' && step.invalid) setStep({ kind: 'paste', invalid: false })
          }}
          onSubmit={start}
          onRetry={() => start(link)}
          onAgain={again}
          onDone={() => onDone(step.kind === 'added' ? step.host : null)}
        />
      )}
    </SettingsDialogContent>
  )
}

/** The two ways to reach a machine, over the dialog's body. */
function AddHostTabs({ tab, onTab }: { tab: AddHostTab; onTab: (tab: AddHostTab) => void }) {
  const { t } = useTranslation('settings')
  return (
    <div className="kettu-sd__tabs">
      <Segmented
        label={t('hosts.add.tabs.label')}
        value={tab}
        onChange={onTab}
        options={[
          { value: 'link', label: t('hosts.add.tabs.link') },
          { value: 'ssh', label: t('hosts.add.tabs.ssh') },
          ...(isWindows ? [{ value: 'wsl' as const, label: t('hosts.add.tabs.wsl') }] : []),
        ]}
      />
    </div>
  )
}

/** The dialog's content in each step, apart from what talks to main. */
export function AddHostBody({
  step,
  draft,
  link,
  inputRef,
  onDraft,
  onSubmit,
  onRetry,
  onAgain,
  onDone,
  tabs,
  title,
  hint,
  submitLabel,
  targetName,
}: {
  step: AddHostStep
  draft: string
  link: string
  inputRef?: Ref<HTMLInputElement>
  onDraft: (text: string) => void
  onSubmit: (text: string) => void
  onRetry: () => void
  onAgain: () => void
  onDone: () => void
  /** The ways to reach a machine, over the body. */
  tabs?: ReactNode
  /** Custom dialog title when updating a specific host's relay rather than adding any host. */
  title?: string
  /** Custom hint paragraph above the link input. */
  hint?: ReactNode
  /** Custom primary button label for submitting a pasted link. */
  submitLabel?: string
  /** Target host name, used in mismatch error messages. */
  targetName?: string
}) {
  const { t } = useTranslation(['settings', 'common'])
  const accountStatus = useAccountStore((s) => s.status)
  const devicesUrl =
    accountStatus?.state === 'signed-in' ? `${accountStatus.manageUrl}devices/` : null
  const errorId = useId()
  if (step.kind === 'added') {
    return <Added host={step.host} updated={step.updated} title={title} onDone={onDone} />
  }
  const pasting = step.kind === 'paste'
  const invalid = pasting && step.invalid
  const failure = step.kind === 'failed' ? step.reason : null
  const problem = invalid ? 'invalid' : failure
  const onPaste = (event: ClipboardEvent<HTMLInputElement>): void => {
    const text = event.clipboardData.getData('text')
    if (!text) return
    event.preventDefault()
    onDraft(text.trim())
    onSubmit(text)
  }
  return (
    <>
      <SettingsDialogHeader title={title ?? t('hosts.add.title')} />
      <SettingsDialogBody>
        {tabs}
        <p className="kettu-sd__text">
          {hint ?? (
            <Trans
              t={t}
              i18nKey="hosts.add.hint"
              components={{
                code: <code className="k-code" />,
              }}
            />
          )}
        </p>
        <input
          ref={inputRef}
          value={pasting ? draft : link}
          readOnly={!pasting}
          autoFocus
          aria-label={t('hosts.add.label')}
          aria-invalid={invalid || undefined}
          aria-describedby={problem ? errorId : undefined}
          placeholder={t('hosts.add.placeholder')}
          spellCheck={false}
          autoComplete="off"
          className={DIALOG_MONO_FIELD}
          onChange={(event) => onDraft(event.target.value)}
          onPaste={pasting ? onPaste : undefined}
          onKeyDown={(event) => {
            if (!pasting || isComposing(event) || event.key !== 'Enter') return
            event.preventDefault()
            onSubmit(draft)
          }}
        />
        {problem && (
          <div id={errorId} role="alert" className="kettu-sd__stack">
            <p className="kettu-sd__error">
              {problem === 'unavailable'
                ? t('hosts.keyFailed')
                : t(`hosts.add.${problem}`, targetName ? { name: targetName } : undefined)}
            </p>
            {problem === 'device_limit' && devicesUrl && (
              <div>
                <LinkButton href={devicesUrl} icon={<Icon icon={ArrowUpRight01Icon} size={14} />}>
                  {t('account.devices.manage')}
                </LinkButton>
              </div>
            )}
          </div>
        )}
        {step.kind === 'confirm' && (
          <div className="kettu-sd__stack kettu-sd__compare">
            {step.code && <PairCode code={step.code} />}
            <div className="k-inset">
              <b>{t('hosts.add.confirmTitle')}</b>
              <div className="kettu-sd__hint">
                {t(step.code ? 'hosts.add.confirmBodyCode' : 'hosts.add.confirmBody')}
              </div>
            </div>
          </div>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          (step.kind === 'connecting' || step.kind === 'confirm') && (
            <span role="status" className="kettu-sd__status">
              <TurnDots phase="working" className="size-3" />
              {t(step.kind === 'connecting' ? 'hosts.add.connecting' : 'hosts.add.waiting')}
            </span>
          )
        }
      >
        {failure ? (
          <>
            <DialogClose render={<SetButton size="md" variant="ghost" />}>
              {t('common:actions.close')}
            </DialogClose>
            {failure === 'unreachable' ||
            failure === 'device_limit' ||
            failure === 'code_rate_limited' ? (
              <SetButton size="md" variant="primary" onClick={onRetry}>
                {t('hosts.add.retry')}
              </SetButton>
            ) : (
              <SetButton size="md" variant="primary" onClick={onAgain}>
                {t('hosts.add.newLink')}
              </SetButton>
            )}
          </>
        ) : (
          <>
            <DialogClose render={<SetButton size="md" variant="ghost" />}>
              {t('common:actions.cancel')}
            </DialogClose>
            {pasting && (
              <SetButton
                size="md"
                variant="primary"
                disabled={!parsePairingLink(draft.trim()) && !isShortPairingCode(draft.trim())}
                onClick={() => onSubmit(draft)}
              >
                {submitLabel ?? t('hosts.add.add')}
              </SetButton>
            )}
          </>
        )}
      </SettingsDialogFooter>
    </>
  )
}
