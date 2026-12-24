import { useState } from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import { WifiDisconnected01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { compareVersions } from '@shared/market-publish'
import { disconnectPlan, type TopoEnd, type Topology } from '@shared/remote/topology'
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
import { isWeb } from '@renderer/lib/platform'
import { useOtherHosts } from '@renderer/stores/hosts'
import { noteDropped, useTopologyStore } from '@renderer/stores/topology'
import { useWebHostStore } from '@renderer/stores/web-host'
import { SetButton } from '../settings/controls'

/** The first version whose own window disconnects a device. */
const DISCONNECT_SINCE = '0.1.97'

/** How far the host's clock for a session's end may run after the click that ended it. */
const DROP_SLACK_MS = 10_000

/** Disconnect for the selected end, grayed out with the reason where it cannot be done from here. */
export function DisconnectEnd({ topology, end }: { topology: Topology; end: TopoEnd }) {
  const { t } = useTranslation(['settings', 'common'])
  const others = useOtherHosts()
  const web = useWebHostStore((s) => s.host)
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const plan = disconnectPlan(topology, end)
  const { name } = end

  const reconnect = end.disconnected && end.hostId && (
    <SetButton onClick={() => void window.kettu.hosts.reconnect(end.hostId!)}>
      {t('remote.topology.disconnect.reconnect')}
    </SetButton>
  )
  if (!plan) return reconnect || null

  const blocked = ((): string | null => {
    if (plan.kind === 'self' || (isWeb && end.deviceId && end.deviceId === web?.device.id)) {
      return t('remote.topology.disconnect.self')
    }
    // The web client shows its host as the computer at the center, but is a device of it itself;
    // the others it reaches it lets go of on its own.
    if (plan.kind === 'drop' && (!isWeb || (plan.hostId && !plan.device))) return null
    const at = topology.ends.find((e) => (plan.kind === 'elsewhere' ? e.id === plan.at : e.self))
    const version = isWeb ? web?.version : others.find((host) => host.id === at?.hostId)?.version
    return version && compareVersions(version, DISCONNECT_SINCE) < 0
      ? t('remote.topology.disconnect.old', { name: at?.name, version: DISCONNECT_SINCE })
      : t('remote.topology.disconnect.elsewhere', { name: at?.name })
  })()

  const disconnect = async (): Promise<void> => {
    setOpen(false)
    if (plan.kind !== 'drop') return
    setFailed(false)
    const { device, hostId } = plan
    if (device) noteDropped(device)
    const results = await Promise.all([
      device ? window.kettu.remote.disconnectDevice(device) : null,
      hostId ? window.kettu.hosts.disconnect(hostId) : null,
    ]).catch(() => ['failed'])
    setFailed(results.some((result) => result !== null))
  }

  const toComputer = plan.kind === 'drop' && plan.hostId !== undefined
  return (
    <>
      {reconnect}
      <SetButton
        icon={<HugeiconsIcon icon={WifiDisconnected01Icon} size={14} strokeWidth={1.9} />}
        disabled={blocked !== null}
        onClick={() => setOpen(true)}
      >
        {t('remote.topology.disconnect.button')}
      </SetButton>
      {(blocked || failed) && (
        <p className="topo-note topo-actions__note" role={failed ? 'alert' : undefined}>
          {blocked ?? t('remote.topology.disconnect.failed')}
        </p>
      )}
      <AlertDialog protected surface="confirm" open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t(`remote.topology.disconnect.${toComputer ? 'computerTitle' : 'deviceTitle'}`, {
                name,
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t(`remote.topology.disconnect.${toComputer ? 'computerBody' : 'deviceBody'}`, {
                name,
              })}
            </AlertDialogDescription>
            {toComputer && plan.device && (
              <AlertDialogDescription>
                {t('remote.topology.disconnect.computerAlso')}
              </AlertDialogDescription>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void disconnect()}>
              {t('remote.topology.disconnect.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** That the user disconnected the end, and how it comes back; nothing once it did. */
export function DisconnectedNote({ end }: { end: TopoEnd }) {
  const { t } = useTranslation('settings')
  const at = useTopologyStore((s) => (end.deviceId ? s.dropped[end.deviceId] : undefined))
  const dropped = at !== undefined && (end.lastSeen ?? 0) <= at + DROP_SLACK_MS
  if (!end.disconnected && !dropped) return null
  return (
    <p className="topo-note" role="status">
      {t(`remote.topology.disconnect.${end.disconnected ? 'computerDone' : 'deviceDone'}`)}
    </p>
  )
}
