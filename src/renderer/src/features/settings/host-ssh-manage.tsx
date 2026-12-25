// What the page of a host added over SSH does to it there, over SSH: update Kettu to this
// computer's version, change the SSH address, reconnect now, and uninstall it while removing it.

import { useMemo, useState, type ReactNode } from 'react'
import { ArrowLeft01Icon, ArrowRight01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import {
  canOfferSelfVersionToHost,
  compareFleetVersions,
  targetVersionOf,
} from '@shared/fleet-updates'
import { isPrereleaseVersion, type UpdateChannel } from '@shared/updates'
import {
  hostDisplayName,
  SSH_IDLE_TIMEOUT_PRESETS,
  sshIdleTimeoutMinutes,
  sshStartupMode,
  type HostStartupMode,
  type HostStatus,
  type SshAddFailure,
  type SshAddress,
  type SshConfigHost,
  type SshConfigHosts,
  type SshManageFailure,
  type SshManageResult,
  type SshRoute,
} from '@shared/remote/hosts'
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
import {
  DialogLedger,
  DialogNote,
  DialogOption,
  DialogOptionGroup,
} from '@renderer/components/ui/dialog-parts'
import { Button } from '@renderer/components/ui/button'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import { useFleetUpdatesStore } from '@renderer/stores/fleet-updates'
import { dismissSshUpdate, useHostsStore } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { useUpdatesStore } from '@renderer/stores/updates'
import { Log } from './agent-parts'
import { DangerButton, FindField, Segmented, SetButton, SettingSelect } from './controls'
import { MachineList, SshAddressFields } from './host-add-ssh'
import { openFleetUpdatesSettings } from './host-sections'
import { useHostWork } from './host-work'
import { Notice, RowFrame, RowText } from './rows'
import { UninstallWork } from './uninstall-work'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from './settings-dialog'
import {
  draftAddress,
  draftOf,
  machineLine,
  matchMachines,
  sshCommand,
  type SshDraft,
} from './ssh-adding'

type Failed = Extract<SshManageResult, { ok: false }>

/** What the action was, for the sentence of a failure that names none of its own. */
type Action =
  'update' | 'address' | 'reconnect' | 'disconnect' | 'startup' | 'idleTimeout' | 'uninstall'

/** A list longer than this gets a filter. */
const FILTER_FROM = 8

/** Failures whose last lines of output say more than the sentence can. */
const WITH_OUTPUT: ReadonlySet<SshManageFailure> = new Set([
  'ssh_unreachable',
  'ssh_install',
  'ssh_failed',
  'uninstall_failed',
])

const thrown = (error: unknown): Failed => ({
  ok: false,
  reason: 'ssh_failed',
  detail: errorMessage(error),
})

type SshErrorKey = SshAddFailure extends `ssh_${infer K}` ? K : never

/** Why an action did not happen, in a sentence, with what to try where there is something. */
function failureText(
  t: TFunction<'settings'>,
  action: Action,
  failed: Failed,
  host: Pick<HostStatus, 'name' | 'displayName'>,
  address: SshAddress,
): ReactNode {
  const { reason, detail } = failed
  const values = {
    name: hostDisplayName(host),
    target: address.target,
    command: sshCommand(address),
  }
  switch (reason) {
    case 'ssh_failed':
      return t(`hosts.page.ssh.failed.${action}`, values)
    case 'ssh_unsupported':
      return detail
        ? t('hosts.add.ssh.errors.unsupported', { ...values, system: detail })
        : t('hosts.add.ssh.errors.noShell', values)
    case 'other_host':
      return t(
        action === 'address' ? 'hosts.page.ssh.otherAddress' : 'hosts.page.ssh.otherHost',
        values,
      )
    case 'unknown_host':
      return t('hosts.failed.unknown_host', values)
    case 'busy':
      return t('hosts.page.ssh.busy', values)
    case 'update_foreground':
      return (
        <Trans
          t={t}
          i18nKey="hosts.page.kettu.foreground"
          values={values}
          components={{ code: <code className="k-code" /> }}
        />
      )
    case 'uninstall_foreign':
      return t('hosts.page.uninstall.foreign', { ...values, path: detail ?? '~/.local/bin/kettu' })
    case 'uninstall_running':
      return t('hosts.page.uninstall.running', values)
    case 'uninstall_failed':
      return t('hosts.page.uninstall.failed', values)
    default:
      return (
        <Trans
          t={t}
          i18nKey={`hosts.add.ssh.errors.${reason.slice(4) as SshErrorKey}`}
          values={values}
          components={{ code: <code className="k-code" /> }}
        />
      )
  }
}

const outputOf = (failed: Failed): string[] | null =>
  failed.detail && WITH_OUTPUT.has(failed.reason) ? failed.detail.split('\n') : null

/**
 * The Connection group's Kettu row: status-only version display with a light link to
 * Settings › Updates whenever the host is behind or has an active update.
 */
export function KettuRow({
  host,
  version,
}: {
  host: HostStatus & { ssh: SshAddress }
  version: string
}) {
  const { t } = useTranslation('settings')
  const update = useHostsStore((s) => s.sshUpdates[host.id] ?? null)
  const legacyWaiting = useFleetUpdatesStore((s) => s.legacySshWaiting[host.id] ?? null)
  const remoteStatus = useFleetUpdatesStore((s) => s.remoteStatuses[host.id] ?? null)
  const restartSession = useFleetUpdatesStore((s) => s.restartSessions[host.id] ?? null)
  const localError = useFleetUpdatesStore((s) => s.localErrors[host.id] ?? null)
  const localStatus = useUpdatesStore((s) => s.status)
  const localBetaStatus = useUpdatesStore((s) => s.beta?.status ?? null)
  const localChannelSetting = useSettingsStore((s) => s.settings.updates.channel)
  const localChannel: UpdateChannel =
    localStatus?.channel === 'beta' || localStatus?.channel === 'stable'
      ? localStatus.channel
      : localChannelSetting === 'beta'
        ? 'beta'
        : 'stable'
  const selfChannel: UpdateChannel =
    localChannel === 'beta' ||
    isPrereleaseVersion(version) ||
    Boolean(
      localBetaStatus?.isActiveBeta && compareFleetVersions(localBetaStatus.version, version) === 0,
    )
      ? 'beta'
      : 'stable'
  const older = canOfferSelfVersionToHost({
    hostVersion: host.version,
    remoteStatus,
    selfVersion: version,
    selfChannel,
  })
  const updatingSsh = update?.state === 'updating'
  const waitingIdle =
    legacyWaiting !== null ||
    remoteStatus?.phase === 'waiting_for_idle' ||
    (remoteStatus?.restartWhenIdle ?? null) !== null
  const updatingRemote =
    !waitingIdle &&
    !localError &&
    (restartSession !== null ||
      remoteStatus?.phase === 'accepted' ||
      remoteStatus?.phase === 'downloading' ||
      remoteStatus?.phase === 'restarting' ||
      remoteStatus?.state.kind === 'downloading')
  const updating = updatingSsh || updatingRemote
  const activeVersion =
    (updatingSsh ? update.version : null) ??
    legacyWaiting?.targetVersion ??
    restartSession?.targetVersion ??
    targetVersionOf(remoteStatus) ??
    version
  const description = updating
    ? t('hosts.page.kettu.updating', { version: activeVersion })
    : waitingIdle
      ? t('hosts.page.kettu.waitingIdle', { version: activeVersion })
      : older
        ? t('hosts.page.kettu.older', { version: host.version })
        : host.version
  return (
    <RowFrame
      text={
        <RowText
          name={t('hosts.page.kettu.name')}
          description={<span aria-live="polite">{description}</span>}
        />
      }
    >
      {updating ? (
        <TurnDots phase="working" />
      ) : waitingIdle ? (
        <span className="inline-flex items-center gap-2">
          <BackgroundDots />
          {!isWeb && (
            <button
              type="button"
              className="k-host-update-link"
              onClick={() => openFleetUpdatesSettings({ hostId: host.id })}
            >
              <span>{t('hosts.goToUpdates')}</span>
              <Icon icon={ArrowRight01Icon} size={12} />
            </button>
          )}
        </span>
      ) : (
        older &&
        !isWeb && (
          <button
            type="button"
            className="k-host-update-link"
            onClick={() => openFleetUpdatesSettings({ hostId: host.id })}
          >
            <span>{t('hosts.goToUpdates')}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </button>
        )
      )}
    </RowFrame>
  )
}

/** How the last update of the host failed, under the Connection group's rows. */
export function KettuUpdateFailure({ host }: { host: HostStatus & { ssh: SshAddress } }) {
  const { t } = useTranslation(['settings', 'common'])
  const update = useHostsStore((s) => s.sshUpdates[host.id] ?? null)
  if (update?.state !== 'failed') return null
  const output = outputOf(update.result)
  return (
    <Notice
      variant="error"
      title={t('hosts.page.kettu.failedTitle', {
        name: hostDisplayName(host),
        version: update.version,
      })}
      action={
        <SetButton variant="ghost" onClick={() => dismissSshUpdate(host.id)}>
          {t('common:actions.dismiss')}
        </SetButton>
      }
      more={output && <Log lines={output} error />}
    >
      {failureText(t, 'update', update.result, host, host.ssh)}
    </Notice>
  )
}

/** Connect/reconnect or disconnect controls on the Route row of a host added over SSH. */
export function SshConnectionActions({ host }: { host: HostStatus & { ssh: SshRoute } }) {
  const { t } = useTranslation('settings')
  const updating = useHostsStore((s) => s.sshUpdates[host.id]?.state === 'updating')
  const [busy, setBusy] = useState<'connect' | 'disconnect' | null>(null)
  const [failed, setFailed] = useState<{
    action: 'reconnect' | 'disconnect'
    result: Failed
  } | null>(null)
  const { state } = host.connection
  if (state === 'stopped') return null
  const isOnlineOrConnecting = state === 'online' || state === 'connecting'
  const retrying = state === 'offline' && host.connection.retrying === true
  const standbyOrDisconnected =
    state === 'offline' && (host.connection.sshPaused === 'idle' || host.connection.disconnected)

  const connect = async (): Promise<void> => {
    setBusy('connect')
    setFailed(null)
    const result = await window.kettu.hosts.reconnect(host.id).catch(thrown)
    setBusy(null)
    if (!result.ok) setFailed({ action: 'reconnect', result })
  }

  const disconnect = async (): Promise<void> => {
    setBusy('disconnect')
    setFailed(null)
    try {
      const failure = await window.kettu.hosts.disconnect(host.id)
      if (failure) setFailed({ action: 'disconnect', result: { ok: false, reason: failure } })
    } catch (error) {
      setFailed({ action: 'disconnect', result: thrown(error) })
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      {failed && (
        <span role="alert" className="k-error" data-wrap="">
          {failureText(t, failed.action, failed.result, host, host.ssh)}
        </span>
      )}
      {isOnlineOrConnecting ? (
        <SetButton
          variant="ghost"
          loading={busy === 'disconnect'}
          disabled={busy !== null || updating}
          onClick={() => void disconnect()}
        >
          {t('hosts.page.ssh.disconnect')}
        </SetButton>
      ) : (
        <SetButton
          loading={busy === 'connect' || retrying}
          disabled={busy !== null || retrying || updating}
          onClick={() => void connect()}
        >
          {t(standbyOrDisconnected ? 'hosts.page.ssh.connect' : 'hosts.page.ssh.reconnect')}
        </SetButton>
      )}
    </>
  )
}

/** Connection mode row on an SSH host page (`on_launch`, `on_demand`, `manual`). */
export function SshStartupRow({ host }: { host: HostStatus & { ssh: SshRoute } }) {
  const { t } = useTranslation('settings')
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState<Failed | null>(null)
  const startup = sshStartupMode(host.ssh)
  const change = async (next: HostStartupMode): Promise<void> => {
    if (next === startup || saving) return
    setSaving(true)
    setFailed(null)
    const result = await window.kettu.hosts.setSshStartup(host.id, next).catch(thrown)
    setSaving(false)
    if (!result.ok) setFailed(result)
  }
  return (
    <RowFrame
      text={
        <RowText
          name={t('hosts.page.ssh.startup.name')}
          description={t(`hosts.page.ssh.startup.hint.${startup}`)}
        />
      }
    >
      {failed && (
        <span role="alert" className="k-error" data-wrap="">
          {failureText(t, 'startup', failed, host, host.ssh)}
        </span>
      )}
      <Segmented<HostStartupMode>
        label={t('hosts.page.ssh.startup.name')}
        value={startup}
        onChange={(next) => void change(next)}
        options={[
          { value: 'on_launch', label: t('hosts.page.ssh.startup.on_launch') },
          { value: 'on_demand', label: t('hosts.page.ssh.startup.on_demand') },
          { value: 'manual', label: t('hosts.page.ssh.startup.manual') },
        ]}
      />
    </RowFrame>
  )
}

/** Idle auto-disconnect timeout row shown for `on_demand` and `manual` SSH hosts. */
export function SshIdleTimeoutRow({ host }: { host: HostStatus & { ssh: SshRoute } }) {
  const { t } = useTranslation('settings')
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState<Failed | null>(null)
  if (sshStartupMode(host.ssh) === 'on_launch') return null
  const minutes = sshIdleTimeoutMinutes(host.ssh)
  const presets: number[] = [...SSH_IDLE_TIMEOUT_PRESETS]
  if (!presets.includes(minutes)) presets.push(minutes)
  presets.sort((a, b) => a - b)

  const change = async (raw: string): Promise<void> => {
    const next = Number(raw)
    if (!Number.isInteger(next) || next === minutes || saving) return
    setSaving(true)
    setFailed(null)
    const result = await window.kettu.hosts.setSshIdleTimeout(host.id, next).catch(thrown)
    setSaving(false)
    if (!result.ok) setFailed(result)
  }

  return (
    <RowFrame
      text={
        <RowText
          name={t('hosts.page.ssh.idleTimeout.name')}
          description={t('hosts.page.ssh.idleTimeout.description')}
        />
      }
    >
      {failed && (
        <span role="alert" className="k-error" data-wrap="">
          {failureText(t, 'idleTimeout', failed, host, host.ssh)}
        </span>
      )}
      <SettingSelect
        label={t('hosts.page.ssh.idleTimeout.name')}
        value={String(minutes)}
        disabled={saving}
        onChange={(next) => void change(next)}
        options={presets.map((preset) => ({
          value: String(preset),
          label:
            preset === 0
              ? t('hosts.page.ssh.idleTimeout.off')
              : t('hosts.page.ssh.idleTimeout.minutes', { count: preset }),
        }))}
      />
    </RowFrame>
  )
}

/** Change… beside the SSH address, and the dialog that moves the host to another address. */
export function ChangeSshAddress({ host }: { host: HostStatus & { ssh: SshAddress } }) {
  const { t } = useTranslation(['settings', 'common'])
  const updating = useHostsStore((s) => s.sshUpdates[host.id]?.state === 'updating')
  const [open, setOpen] = useState(false)
  const [round, setRound] = useState(0)
  return (
    <>
      <SetButton
        disabled={updating}
        onClick={() => {
          setRound((n) => n + 1)
          setOpen(true)
        }}
      >
        {t('hosts.page.ssh.change')}
      </SetButton>
      <Dialog open={open} onOpenChange={setOpen}>
        <SettingsDialogContent>
          <ChangeBody key={round} host={host} onDone={() => setOpen(false)} />
        </SettingsDialogContent>
      </Dialog>
    </>
  )
}

function ChangeBody({
  host,
  onDone,
}: {
  host: HostStatus & { ssh: SshAddress }
  onDone: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const [view, setView] = useState<'form' | 'config'>('form')
  const [draft, setDraftState] = useState<SshDraft>(() => draftOf(host.ssh))
  const [config, setConfig] = useState<SshConfigHosts | null>(null)
  const [saving, setSaving] = useState<SshAddress | null>(null)
  const [failed, setFailed] = useState<{ result: Failed; address: SshAddress } | null>(null)
  const address = draftAddress(draft)
  const unchanged =
    address !== null &&
    address.target === host.ssh.target &&
    address.sshPort === host.ssh.sshPort &&
    address.identityFile === host.ssh.identityFile
  const setDraft = (next: SshDraft): void => {
    setDraftState(next)
    setFailed(null)
  }
  const save = async (): Promise<void> => {
    if (!address || unchanged || saving) return
    setSaving(address)
    setFailed(null)
    const result = await window.kettu.hosts.changeSsh(host.id, address).catch(thrown)
    setSaving(null)
    if (result.ok) onDone()
    else setFailed({ result, address })
  }
  const pickConfig = (): void => {
    setView('config')
    if (config) return
    window.kettu.hosts.sshConfig().then(setConfig, (error: unknown) =>
      setConfig({
        state: 'failed',
        reason: 'unreadable',
        path: '~/.ssh/config',
        detail: errorMessage(error),
      }),
    )
  }
  if (view === 'config') {
    return (
      <ConfigPicker
        host={host}
        config={config}
        onPick={(alias) => {
          setDraft(draftOf({ target: alias }))
          setView('form')
        }}
        onBack={() => setView('form')}
      />
    )
  }
  const output = failed && outputOf(failed.result)
  const name = hostDisplayName(host)
  return (
    <>
      <SettingsDialogHeader title={t('hosts.page.ssh.changeTitle', { name })}>
        {t('hosts.page.ssh.changeBody', { name })}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        <SshAddressFields
          draft={draft}
          onChange={setDraft}
          working={saving !== null}
          onEnter={() => void save()}
        />
        {saving && (
          <p aria-live="polite" className="kettu-sd__hint">
            {t('hosts.page.ssh.checking', { target: saving.target, name })}
          </p>
        )}
        {failed && (
          <div role="alert" className="kettu-sd__stack">
            <p className="kettu-sd__error" data-selectable="">
              {failureText(t, 'address', failed.result, host, failed.address)}
            </p>
            {output && <Log lines={output} error />}
          </div>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          <SetButton variant="ghost" disabled={saving !== null} onClick={pickConfig}>
            {t('hosts.page.ssh.fromConfig')}
          </SetButton>
        }
      >
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <SetButton
          size="md"
          variant="primary"
          loading={saving !== null}
          disabled={!address || unchanged || saving !== null}
          onClick={() => void save()}
        >
          {t('hosts.page.save')}
        </SetButton>
      </SettingsDialogFooter>
    </>
  )
}

/** The machines of the user's SSH config to pick the new address from: the alias fills the form. */
function ConfigPicker({
  host,
  config,
  onPick,
  onBack,
}: {
  host: HostStatus
  config: SshConfigHosts | null
  onPick: (alias: string) => void
  onBack: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const [query, setQuery] = useState('')
  const hosts = useMemo(() => (config?.state === 'ok' ? config.hosts : []), [config])
  const shown = useMemo(() => matchMachines(hosts, query), [hosts, query])
  const name = hostDisplayName(host)
  return (
    <>
      <SettingsDialogHeader title={t('hosts.page.ssh.changeTitle', { name })}>
        {t('hosts.page.ssh.pickBody', { name })}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        {hosts.length > FILTER_FROM && (
          <FindField
            value={query}
            onChange={setQuery}
            label={t('hosts.add.ssh.config.filter')}
            clearLabel={t('hosts.add.ssh.config.clearFilter')}
          />
        )}
        <MachineList
          config={config}
          shown={shown}
          query={query}
          row={(machine) => (
            <PickRow key={machine.alias} machine={machine} hostId={host.id} onPick={onPick} />
          )}
        />
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          <SetButton
            variant="ghost"
            icon={<Icon icon={ArrowLeft01Icon} size={14} />}
            onClick={onBack}
          >
            {t('hosts.page.ssh.backToForm')}
          </SetButton>
        }
      >
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
      </SettingsDialogFooter>
    </>
  )
}

/**
 * One machine of the config: the host's own address marked as it, another host's as added, and
 * any other picked with a click.
 */
function PickRow({
  machine,
  hostId,
  onPick,
}: {
  machine: SshConfigHost
  hostId: string
  onPick: (alias: string) => void
}) {
  const { t } = useTranslation('settings')
  const current = machine.hostId === hostId
  const taken = machine.hostId !== undefined && !current
  const text = (
    <span className="ui-sg-label">
      <b className="k-name">{machine.alias}</b>
      <small className="k-mono" data-selectable="">
        {machineLine(t, machine)}
      </small>
    </span>
  )
  return (
    <li className="kettu-sd__machine" data-state={current ? 'added' : 'idle'}>
      <span className="kettu-sd__machine-line">
        <span aria-hidden className="kettu-sd__machine-mark">
          {current ? (
            <Icon icon={Tick02Icon} size={14} />
          ) : (
            <span className="kettu-sd__step-ring" />
          )}
        </span>
        <span className="kettu-sd__machine-text">{text}</span>
        {current || taken ? (
          <span className="kettu-sd__hint">
            {t(current ? 'hosts.page.ssh.current' : 'hosts.add.ssh.config.added')}
          </span>
        ) : (
          <SetButton
            aria-label={t('hosts.page.ssh.useAlias', { alias: machine.alias })}
            onClick={() => onPick(machine.alias)}
          >
            {t('hosts.page.ssh.use')}
          </SetButton>
        )}
      </span>
    </li>
  )
}

/** Where the daemon keeps its sessions and settings there, as it names the folder by default. */
function dataFolder(platform: string): string {
  return platform === 'darwin'
    ? '~/Library/Application Support/Kettu Daemon'
    : '~/.local/share/kettu'
}

/**
 * Removing a host added over SSH: from this computer alone, or with Kettu uninstalled there and,
 * only then, its sessions and settings deleted too. Uninstalling names the turns it stops and
 * that the other devices lose the host; when it fails, removing without it is offered.
 */
export function RemoveSshHost({
  host,
  onRemoved,
}: {
  host: HostStatus & { ssh: SshAddress }
  onRemoved: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const updating = useHostsStore((s) => s.sshUpdates[host.id]?.state === 'updating')
  const [open, setOpen] = useState(false)
  const [uninstall, setUninstall] = useState(false)
  const [data, setData] = useState(false)
  const [busy, setBusy] = useState<'remove' | 'uninstall' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [failed, setFailed] = useState<Failed | null>(null)
  const work = useHostWork(host.id, open && uninstall)
  const name = hostDisplayName(host)
  const reset = (): void => {
    setUninstall(false)
    setData(false)
    setBusy(null)
    setError(null)
    setFailed(null)
  }
  const removeHere = async (): Promise<void> => {
    setBusy('remove')
    setError(null)
    try {
      const failure = await window.kettu.hosts.remove(host.id)
      if (failure) {
        setError(t(`hosts.failed.${failure}`, { name }))
        return setBusy(null)
      }
    } catch (e) {
      setError(errorMessage(e))
      return setBusy(null)
    }
    setOpen(false)
    onRemoved()
  }
  const uninstallThere = async (): Promise<void> => {
    setBusy('uninstall')
    setError(null)
    setFailed(null)
    const result = await window.kettu.hosts.uninstall(host.id, data).catch(thrown)
    if (!result.ok) {
      setFailed(result)
      return setBusy(null)
    }
    setOpen(false)
    onRemoved()
  }
  const output = failed && outputOf(failed)
  return (
    <>
      <DangerButton
        disabled={updating}
        onClick={() => {
          reset()
          setOpen(true)
        }}
      >
        {t('hosts.page.remove.button')}
      </DangerButton>
      <AlertDialog
        protected
        surface="confirm"
        open={open}
        onOpenChange={(next) => busy === null && setOpen(next)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {uninstall
                ? t('hosts.page.uninstall.title', { name })
                : t('hosts.page.remove.title', { name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {uninstall
                ? t('hosts.page.uninstall.body', { name })
                : t('hosts.page.remove.body', { name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {!uninstall && (
            <DialogLedger
              rows={[
                {
                  label: t('common:dialog.stays'),
                  items: [
                    t('hosts.page.remove.keepsHost', { name }),
                    t('hosts.page.remove.keepsList', { name }),
                  ],
                },
              ]}
            />
          )}
          <DialogOptionGroup>
            <DialogOption
              checked={uninstall}
              disabled={busy !== null}
              onCheckedChange={(on) => {
                setUninstall(on)
                if (!on) setData(false)
                setFailed(null)
              }}
              label={t('hosts.page.uninstall.option', { name })}
              hint={t('hosts.page.uninstall.optionHint')}
            />
            {uninstall && (
              <DialogOption
                checked={data}
                disabled={busy !== null}
                onCheckedChange={(on) => {
                  setData(on)
                  setFailed(null)
                }}
                label={t('hosts.page.uninstall.data')}
                hint={t('hosts.page.uninstall.dataHint', {
                  name,
                  folder: dataFolder(host.platform),
                })}
              />
            )}
          </DialogOptionGroup>
          {uninstall && <UninstallWork check={work} name={name} disabled={busy !== null} />}
          {failed && (
            <div className="flex flex-col gap-1.5">
              <DialogNote tone="danger">
                <span data-selectable="">
                  {failureText(t, 'uninstall', failed, host, host.ssh)}
                </span>
              </DialogNote>
              {output && (
                <pre
                  data-selectable=""
                  aria-label={t('hosts.add.ssh.output')}
                  className="max-h-40 overflow-auto rounded-lg bg-code-block p-2 font-mono text-code leading-4.5 whitespace-pre-wrap text-secondary"
                >
                  {output.join('\n')}
                </pre>
              )}
            </div>
          )}
          {error && <DialogNote tone="danger">{error}</DialogNote>}
          <AlertDialogFooter>
            {failed && (
              <Button
                variant="outline"
                size="md"
                className="sm:mr-auto"
                disabled={busy !== null}
                onClick={() => void removeHere()}
              >
                {t('hosts.page.uninstall.removeOnly')}
              </Button>
            )}
            <AlertDialogCancel disabled={busy !== null}>
              {t('common:actions.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy !== null || (uninstall && work.state === 'checking')}
              onClick={() => void (uninstall ? uninstallThere() : removeHere())}
            >
              {busy === 'uninstall'
                ? t('hosts.page.uninstall.working')
                : failed
                  ? t('hosts.page.uninstall.retry')
                  : uninstall
                    ? t('hosts.page.uninstall.confirm')
                    : t('hosts.page.remove.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
