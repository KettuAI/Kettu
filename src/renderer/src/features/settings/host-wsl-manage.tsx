// Management controls for a local WSL 2 host on its detail page: wake/disconnect, startup policy
// (on_launch / on_demand / manual), daemon update with active-work confirmation, and remove with
// optional uninstall.

import { useState, type ReactNode } from 'react'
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
  type HostStatus,
  type WslManageFailure,
  type WslManageResult,
  type WslRoute,
  type WslStartupMode,
} from '@shared/remote/hosts'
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
import { errorMessage } from '@renderer/lib/host'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import { useFleetUpdatesStore } from '@renderer/stores/fleet-updates'
import { dismissWslUpdate, updateWslHost, useHostsStore } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { useUpdatesStore } from '@renderer/stores/updates'
import { Log } from './agent-parts'
import { DangerButton, Segmented, SetButton } from './controls'
import { WorkList } from './host-ssh-manage'
import { readHostWork, useHostWork, type HostWork } from './host-work'
import { Notice, RowFrame, RowText } from './rows'

type WslHost = HostStatus & { wsl: WslRoute }
type Failed = Extract<WslManageResult, { ok: false }>
type Action = 'update' | 'wake' | 'disconnect' | 'startup' | 'uninstall'

const WITH_OUTPUT: ReadonlySet<WslManageFailure> = new Set([
  'wsl_install',
  'wsl_failed',
  'uninstall_failed',
])

const thrown = (error: unknown): Failed => ({
  ok: false,
  reason: 'wsl_failed',
  detail: errorMessage(error),
})

function failureText(
  t: TFunction<'settings'>,
  action: Action,
  failed: Failed,
  host: WslHost,
): ReactNode {
  const { reason, detail } = failed
  const values = { name: hostDisplayName(host), distro: host.wsl.distro }
  switch (reason) {
    case 'wsl_missing':
      return (
        <Trans
          t={t}
          i18nKey="hosts.add.wsl.errors.missing"
          components={{ code: <code className="k-code" /> }}
        />
      )
    case 'wsl_uninitialized':
      return t('hosts.add.wsl.errors.uninitialized', values)
    case 'wsl_unsupported':
      return t('hosts.add.wsl.errors.unsupported', values)
    case 'wsl_install':
      return t('hosts.add.wsl.errors.install', values)
    case 'wsl_not_running':
      return (
        <Trans
          t={t}
          i18nKey="hosts.add.wsl.errors.notRunning"
          values={values}
          components={{ code: <code className="k-code" /> }}
        />
      )
    case 'other_host':
      return t('hosts.page.wsl.otherHost', values)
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
      return t(`hosts.page.wsl.failed.${action}`, values)
  }
}

const outputOf = (failed: Failed): string[] | null =>
  failed.detail && WITH_OUTPUT.has(failed.reason) ? failed.detail.split('\n') : null

/** Wake/connect or disconnect controls on the Route row of a local WSL 2 host page. */
export function WslConnectionActions({ host }: { host: WslHost }) {
  const { t } = useTranslation('settings')
  const [busy, setBusy] = useState<'wake' | 'disconnect' | null>(null)
  const [failed, setFailed] = useState<{ action: 'wake' | 'disconnect'; result: Failed } | null>(
    null,
  )
  const { state } = host.connection
  const isOnlineOrConnecting = state === 'online' || state === 'connecting'

  const wake = async (): Promise<void> => {
    setBusy('wake')
    setFailed(null)
    let result: WslManageResult
    try {
      result = await window.kettu.hosts.wakeWsl(host.id)
    } catch (error) {
      result = thrown(error)
    }
    setBusy(null)
    if (!result.ok) setFailed({ action: 'wake', result })
  }

  const disconnect = async (): Promise<void> => {
    setBusy('disconnect')
    setFailed(null)
    let result: WslManageResult
    try {
      result = await window.kettu.hosts.disconnectWsl(host.id)
    } catch (error) {
      result = thrown(error)
    }
    setBusy(null)
    if (!result.ok) setFailed({ action: 'disconnect', result })
  }

  if (state === 'stopped') return null
  return (
    <div className="flex flex-col items-end gap-1">
      {isOnlineOrConnecting ? (
        <SetButton
          variant="ghost"
          loading={busy === 'disconnect'}
          disabled={busy !== null}
          onClick={() => void disconnect()}
        >
          {t('hosts.page.wsl.disconnect')}
        </SetButton>
      ) : (
        <SetButton loading={busy === 'wake'} disabled={busy !== null} onClick={() => void wake()}>
          {t('hosts.page.wsl.wake')}
        </SetButton>
      )}
      {failed && (
        <p role="alert" className="text-right text-xs text-danger">
          {failureText(t, failed.action, failed.result, host)}
        </p>
      )}
    </div>
  )
}

/** Startup policy row on a local WSL 2 host page (`on_launch`, `on_demand`, `manual`). */
export function WslStartupRow({ host }: { host: WslHost }) {
  const { t } = useTranslation('settings')
  const [saving, setSaving] = useState(false)
  const change = async (startup: WslStartupMode): Promise<void> => {
    if (startup === host.wsl.startup || saving) return
    setSaving(true)
    try {
      await window.kettu.hosts.setWslStartup(host.id, startup)
    } finally {
      setSaving(false)
    }
  }
  return (
    <RowFrame
      text={
        <RowText
          name={t('hosts.page.wsl.startup.name')}
          description={t(`hosts.page.wsl.startup.hint.${host.wsl.startup}`)}
        />
      }
    >
      <Segmented<WslStartupMode>
        label={t('hosts.page.wsl.startup.name')}
        value={host.wsl.startup}
        onChange={(next) => void change(next)}
        options={[
          { value: 'on_launch', label: t('hosts.page.wsl.startup.on_launch') },
          { value: 'on_demand', label: t('hosts.page.wsl.startup.on_demand') },
          { value: 'manual', label: t('hosts.page.wsl.startup.manual') },
        ]}
      />
    </RowFrame>
  )
}

/** Kettu daemon version & update row for a local WSL 2 host. */
export function WslKettuRow({ host, version }: { host: WslHost; version: string }) {
  const { t } = useTranslation(['settings', 'common'])
  const update = useHostsStore((s) => s.wslUpdates[host.id] ?? null)
  const remoteStatus = useFleetUpdatesStore((s) => s.remoteStatuses[host.id] ?? null)
  const restartSession = useFleetUpdatesStore((s) => s.restartSessions[host.id] ?? null)
  const localError = useFleetUpdatesStore((s) => s.localErrors[host.id] ?? null)
  const localStatus = useUpdatesStore((s) => s.status)
  const localBetaStatus = useUpdatesStore((s) => s.beta?.status ?? null)
  const localChannelSetting = useSettingsStore((s) => s.settings.updates.channel)
  const [asking, setAsking] = useState(false)
  const [confirming, setConfirming] = useState<HostWork | null>(null)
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
  const updatingWsl = update?.state === 'updating'
  const waitingIdle =
    remoteStatus?.phase === 'waiting_for_idle' || (remoteStatus?.restartWhenIdle ?? null) !== null
  const updatingRemote =
    !waitingIdle &&
    !localError &&
    (restartSession !== null ||
      remoteStatus?.phase === 'accepted' ||
      remoteStatus?.phase === 'downloading' ||
      remoteStatus?.phase === 'restarting' ||
      remoteStatus?.state.kind === 'downloading')
  const updating = updatingWsl || updatingRemote
  const activeVersion =
    (updatingWsl ? update.version : null) ??
    restartSession?.targetVersion ??
    targetVersionOf(remoteStatus) ??
    version

  const start = async (): Promise<void> => {
    dismissWslUpdate(host.id)
    if (host.connection.state === 'online') {
      setAsking(true)
      const work = await readHostWork(t, host.id)
      setAsking(false)
      if (
        work.turns.length > 0 ||
        work.terminals.length > 0 ||
        work.backgroundProcesses.length > 0
      ) {
        return setConfirming(work)
      }
    }
    void updateWslHost(host.id, version)
  }

  const description = updating
    ? t('hosts.page.wsl.updating', { version: activeVersion })
    : waitingIdle
      ? t('hosts.page.kettu.waitingIdle', { version: activeVersion })
      : older
        ? t('hosts.page.kettu.older', { version: host.version })
        : host.version

  return (
    <>
      <RowFrame
        text={
          <RowText
            name={t('hosts.page.kettu.name')}
            description={<span aria-live="polite">{description}</span>}
          />
        }
      >
        {updatingRemote && !updatingWsl ? (
          <TurnDots phase="working" />
        ) : (
          (older || updating || waitingIdle) && (
            <span className="inline-flex items-center gap-2">
              {waitingIdle && <BackgroundDots />}
              <SetButton
                loading={asking || updatingWsl}
                disabled={asking || updating}
                onClick={() => void start()}
              >
                {t('hosts.page.kettu.update', { version: activeVersion })}
              </SetButton>
            </span>
          )
        )}
      </RowFrame>
      <AlertDialog
        protected
        surface="update"
        open={confirming !== null}
        onOpenChange={(open) => !open && setConfirming(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('hosts.page.kettu.confirmTitle', { name: hostDisplayName(host), version })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('hosts.page.kettu.confirmBody', { name: hostDisplayName(host), version })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {confirming && (
            <>
              <WorkList
                items={[
                  ...confirming.turns,
                  ...confirming.terminals,
                  ...confirming.backgroundProcesses,
                ]}
              />
              {(confirming.backgroundProcesses.length > 0 || confirming.systemdCgroupKill) && (
                <DialogNote tone="warn">
                  {confirming.systemdCgroupKill
                    ? t('hosts.page.kettu.confirmCgroupWarning')
                    : t('hosts.page.kettu.confirmBackgroundWarning')}
                </DialogNote>
              )}
            </>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(null)
                void updateWslHost(host.id, version)
              }}
            >
              {confirming?.backgroundProcesses.length
                ? t('hosts.page.kettu.confirmTerminate')
                : t('hosts.page.kettu.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** Update failure notice under the Connection group on a local WSL 2 host page. */
export function WslKettuUpdateFailure({ host }: { host: WslHost }) {
  const { t } = useTranslation(['settings', 'common'])
  const update = useHostsStore((s) => s.wslUpdates[host.id] ?? null)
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
        <SetButton variant="ghost" onClick={() => dismissWslUpdate(host.id)}>
          {t('common:actions.dismiss')}
        </SetButton>
      }
      more={output && <Log lines={output} error />}
    >
      {failureText(t, 'update', update.result, host)}
    </Notice>
  )
}

/** Remove dialog for a local WSL 2 host, with optional daemon uninstall & data deletion. */
export function RemoveWslHost({ host, onRemoved }: { host: WslHost; onRemoved: () => void }) {
  const { t } = useTranslation(['settings', 'common'])
  const name = hostDisplayName(host)
  const [open, setOpen] = useState(false)
  const [uninstall, setUninstall] = useState(false)
  const [data, setData] = useState(false)
  const [busy, setBusy] = useState<'remove' | 'uninstall' | null>(null)
  const [failed, setFailed] = useState<Failed | null>(null)
  const [error, setError] = useState<string | null>(null)
  const work = useHostWork(host, open && uninstall)

  const openDialog = (): void => {
    setUninstall(false)
    setData(false)
    setFailed(null)
    setError(null)
    setOpen(true)
  }

  const removeHere = async (): Promise<void> => {
    setBusy('remove')
    setError(null)
    try {
      const problem = await window.kettu.hosts.remove(host.id)
      setBusy(null)
      if (problem) {
        setError(t(`hosts.failed.${problem}`, { name }))
        return
      }
      setOpen(false)
      onRemoved()
    } catch (err) {
      setBusy(null)
      setError(errorMessage(err))
    }
  }

  const uninstallThere = async (): Promise<void> => {
    setBusy('uninstall')
    setFailed(null)
    setError(null)
    let result: WslManageResult
    try {
      result = await window.kettu.hosts.uninstallWsl(host.id, data)
    } catch (err) {
      result = thrown(err)
    }
    setBusy(null)
    if (result.ok) {
      setOpen(false)
      onRemoved()
      return
    }
    setFailed(result)
  }

  const output = failed ? outputOf(failed) : null
  return (
    <>
      <DangerButton onClick={openDialog}>{t('hosts.page.remove.button')}</DangerButton>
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
                  folder: '~/.local/share/kettu',
                })}
              />
            )}
          </DialogOptionGroup>
          {uninstall &&
            work &&
            work.turns.length + work.terminals.length + work.backgroundProcesses.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <p className="text-xs text-secondary">
                  {work.terminals.length === 0 && work.backgroundProcesses.length === 0
                    ? work.turns.length === 1
                      ? t('hosts.page.uninstall.turnsSingle', { name })
                      : t('hosts.page.uninstall.turns', { name, count: work.turns.length })
                    : t('hosts.page.uninstall.activeWork', { name })}
                </p>
                <WorkList items={[...work.turns, ...work.terminals, ...work.backgroundProcesses]} />
                {(work.backgroundProcesses.length > 0 || work.systemdCgroupKill) && (
                  <DialogNote tone="warn">
                    {work.systemdCgroupKill
                      ? t('hosts.page.kettu.confirmCgroupWarning')
                      : t('hosts.page.kettu.confirmBackgroundWarning')}
                  </DialogNote>
                )}
              </div>
            )}
          {failed && (
            <div className="flex flex-col gap-1.5">
              <DialogNote tone="danger">
                <span data-selectable="">{failureText(t, 'uninstall', failed, host)}</span>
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
              disabled={busy !== null}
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
