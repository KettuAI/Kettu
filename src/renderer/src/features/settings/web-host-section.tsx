import { useEffect, useState } from 'react'
import { Add01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { resolveBrowserNameCommit } from '@shared/settings-draft-input'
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
import { Icon } from '@renderer/components/affect/app-shell'
import { errorMessage } from '@renderer/lib/host'
import { isRelayPage } from '@renderer/lib/platform'
import { useLiveLoad, useLoadWatch } from '@renderer/stores/host-load'
import { useWebHostStore, type WebHost } from '@renderer/stores/web-host'
import { RemoteDesktopHostRow } from '@renderer/features/remote-desktop/remote-desktop-row'
import { DialogLedger } from '@renderer/components/ui/dialog-parts'
import { ControlError, DangerButton, LoadingDots, SetButton, SetInput } from './controls'
import { LoadColumns } from './host-load'
import { OnBattery } from './host-menu-load'
import { webHostLine } from './host-text'
import { HostState, OtherAccountHosts } from './hosts-section'
import { DeviceTile, HostIcon } from './remote-parts'
import { ItemLine, Thing } from './rows'
import { useBlurCommitDraft } from './use-blur-commit-draft'

// The parts of Settings > Hosts in the web client: the host it connects to, this browser's name on
// it, forgetting it here, and in the hosted client the account's other hosts.

/** How long a rename waits for the host's answer before the field shows the old name again. */
const RENAME_MS = 5000

/** The host this page connects to: what it runs, where it is reached, and whether it is now. */
export function WebHostRow({ host }: { host: WebHost }) {
  const { t } = useTranslation('settings')
  const online = host.connection.state === 'online'
  useLoadWatch(null, online)
  const live = useLiveLoad(null)
  return (
    <>
      <div className="ui-sg-row k-host-row">
        <Thing
          mark={<DeviceTile icon={<HostIcon platform={host.platform ?? ''} />} />}
          name={
            <>
              <span className="k-name">{host.name}</span>
              {online && live && <OnBattery load={live.load} />}
            </>
          }
        >
          <ItemLine>{webHostLine(t, host)}</ItemLine>
        </Thing>
        <span className="ui-sg-control k-host-end">
          {online && live ? <LoadColumns load={live.load} /> : <HostState host={host} />}
        </span>
      </div>
      <RemoteDesktopHostRow hostId={null} hostName={host.name} online={online} />
    </>
  )
}

/** The hosted client's other hosts of the account, each to open here, and adding one. */
export function OtherWebHosts() {
  const { t } = useTranslation('settings')
  const others = useWebHostStore((s) => s.others)
  const folded = useWebHostStore((s) => s.otherAccount)
  const actions = useWebHostStore((s) => s.actions)
  return (
    <>
      {folded > 0 && <OtherAccountHosts count={folded} />}
      {others.map((other) => (
        <div key={other.id} className="ui-sg-row">
          <Thing
            mark={<DeviceTile icon={<HostIcon platform="" />} />}
            name={<span className="k-name">{other.name}</span>}
          />
          <span className="ui-sg-control">
            <SetButton onClick={() => actions?.open?.(other.id)}>
              {t('hosts.web.others.open')}
            </SetButton>
          </span>
        </div>
      ))}
      <div className="ui-sg-row">
        <Thing
          mark={<DeviceTile icon={<Icon icon={Add01Icon} size={16} />} />}
          name={t('hosts.web.others.add')}
        >
          <ItemLine>
            {t(
              isRelayPage
                ? 'hosts.web.others.addDescriptionRelay'
                : 'hosts.web.others.addDescription',
            )}
          </ItemLine>
        </Thing>
        <span className="ui-sg-control">
          <SetButton onClick={() => actions?.add?.()}>{t('hosts.web.others.add')}</SetButton>
        </span>
      </div>
    </>
  )
}

/** This browser's name on the host, which it renames itself while connected. */
export function BrowserNameField() {
  const { t } = useTranslation('settings')
  const host = useWebHostStore((s) => s.host)
  const rename = useWebHostStore((s) => s.actions?.rename)
  // Shown from the commit until the host's answer comes, or until it stays away too long.
  const [sent, setSent] = useState<string | null>(null)
  const current = host?.device.name ?? ''
  const online = host?.connection.state === 'online'
  useEffect(() => {
    if (sent === null) return
    const timer = setTimeout(() => setSent(null), RENAME_MS)
    return () => clearTimeout(timer)
  }, [sent])
  const [seen, setSeen] = useState(current)
  if (seen !== current) {
    setSeen(current)
    setSent(null)
  }
  const { inputProps } = useBlurCommitDraft({
    value: sent ?? current,
    onCommit: (currentDraft) => {
      const resolved = resolveBrowserNameCommit(currentDraft, current)
      if (resolved.changed && rename) {
        setSent(resolved.value)
        rename(resolved.value)
      }
      return resolved.outcome
    },
  })
  return (
    <>
      {sent !== null && <LoadingDots className="size-3" />}
      <SetInput
        aria-label={t('hosts.web.self', { name: host?.name ?? '' })}
        disabled={!online}
        maxLength={256}
        spellCheck={false}
        autoComplete="off"
        className="k-input--wide"
        {...inputProps}
      />
    </>
  )
}

/** Forget..., after a confirm saying the page goes back to pairing. */
export function ForgetHost() {
  const { t } = useTranslation(['settings', 'common'])
  const name = useWebHostStore((s) => s.host?.name ?? '')
  const forget = useWebHostStore((s) => s.actions?.forget)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (): Promise<void> => {
    if (!forget) return
    setOpen(false)
    setBusy(true)
    setError(null)
    try {
      await forget()
    } catch (e) {
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  return (
    <>
      <ControlError error={open ? null : error} />
      <DangerButton busy={busy} onClick={() => setOpen(true)}>
        {t('hosts.web.forget.button')}
      </DangerButton>
      <AlertDialog protected surface="confirm" open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('hosts.web.forget.title', { name })}</AlertDialogTitle>
            <AlertDialogDescription>{t('hosts.web.forget.body', { name })}</AlertDialogDescription>
          </AlertDialogHeader>
          <DialogLedger
            rows={[
              {
                label: t('common:dialog.stays'),
                items: [
                  t('hosts.page.remove.keepsHost', { name }),
                  t('hosts.web.forget.keepsList', { name }),
                ],
              },
            ]}
          />
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void run()}>
              {t('hosts.web.forget.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
