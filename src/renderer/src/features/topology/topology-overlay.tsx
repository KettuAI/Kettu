import { useEffect, useState } from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  Alert02Icon,
  Cancel01Icon,
  DashboardSpeed01Icon,
  Exchange01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  pathChange,
  type PathChange,
  type PathKind,
  type TopoEnd,
  type Topology,
} from '@shared/remote/topology'
import type { RelayChip } from '@shared/remote/topology-relays'
import { Dialog, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
import { isWeb } from '@renderer/lib/platform'
import { scopeOfHost } from '@renderer/stores/host-scope'
import { connectTo, useOtherHosts } from '@renderer/stores/hosts'
import { closeTopology, useTopologyStore, type TopologyScope } from '@renderer/stores/topology'
import { openSettings, openSettingsItem } from '@renderer/stores/view'
import { Segmented, SetButton, SettingSwitch } from '../settings/controls'
import { openHostSettingsItem, openHostSettingsRow } from '../settings/host-sections'
import { useDiscoveredHosts, useRereadDiscovered } from '../settings/use-discovered'
import { otherCenter, pathColor, relayName, remoteOffText, viaName, type T } from './labels'
import { TopologyGraph, TopologyLegend } from './topology-graph'
import { TopologyInspector } from './topology-inspector'
import { useFleetTopology, useLocalTopology } from './use-topology'

const ZOOM_MIN = 0.7
const ZOOM_MAX = 1.4

interface Toast {
  id: number
  kind: PathKind | 'fail'
  icon: typeof Exchange01Icon
  title: string
  text?: string
}

/** Network topology, over the window: the graph, its inspector, legend and zoom. */
export function TopologyOverlay() {
  const open = useTopologyStore((s) => s.open)
  return (
    <Dialog open={open} onOpenChange={(next) => !next && closeTopology()}>
      <DialogContent
        size="viewer"
        className="ui-as topo-sheet max-h-none w-[calc(100vw-48px)] max-w-none gap-0 overflow-hidden p-0 sm:max-w-none"
      >
        {open && <Sheet />}
      </DialogContent>
    </Dialog>
  )
}

function Sheet() {
  const { t, i18n } = useTranslation('settings')
  const hostId = useTopologyStore((s) => s.hostId)
  const scope = useTopologyStore((s) => s.scope)
  const selected = useTopologyStore((s) => s.select)
  const showStandby = useTopologyStore((s) => s.showStandby)
  const others = useOtherHosts()
  const fleet = scope === 'fleet'
  const account = useDiscoveredHosts()
  useRereadDiscovered()
  const local = useLocalTopology(hostId, account)
  const all = useFleetTopology(fleet, account)
  const topology = fleet ? all : local
  const remoteOn = scopeOfHost(hostId).useRemoteStore((s) => s.status?.state === 'on')
  const [zoom, setZoom] = useState(1)
  const [chips, setChips] = useState<RelayChip[]>([])
  const toast = usePathToasts(topology, t, i18n.language)
  const select = (id: string | null): void =>
    useTopologyStore.setState({ select: id && id !== topology.center ? id : null })

  const test = (): void => {
    void scopeOfHost(fleet ? null : hostId)
      .api.remote.measureRelays()
      .catch(() => {})
    if (!isWeb && (fleet || hostId === null))
      void window.kettu.hosts.measureRelays().catch(() => {})
  }
  const openEnd = (end: TopoEnd): void => {
    closeTopology()
    if (end.account) {
      openSettings('hosts')
      const host =
        account?.state === 'ok' && account.hosts.find((entry) => entry.relayId === end.relayId)
      if (host) connectTo(host)
    } else if (end.kind === 'device' && end.deviceId) {
      openHostSettingsItem(end.pairedWith?.[0] ?? null, 'remote', end.deviceId)
    } else if (end.hostId) openSettingsItem('hosts', end.hostId)
  }
  const relaySettings = (): void => {
    closeTopology()
    openHostSettingsRow(fleet ? null : hostId, 'remote', null, 'relay')
  }

  const devicesIn = topology.links.filter((l) => l.to === topology.center).length
  const computersOut = topology.links.filter((l) => l.from === topology.center).length
  const center = topology.ends.find((e) => e.id === topology.center)
  const summary = fleet
    ? [
        t('remote.topology.summary.computers', {
          count: topology.ends.filter((e) => e.kind === 'computer' && !e.account).length,
        }),
        t('remote.topology.summary.devices', {
          count: topology.ends.filter((e) => e.kind === 'device' && e.online).length,
        }),
        t('remote.topology.summary.links', { count: topology.links.length }),
      ]
    : [
        center?.name ?? '',
        t('remote.topology.summary.devicesIn', { count: devicesIn }),
        t('remote.topology.summary.computersOut', { count: computersOut }),
      ]
  const scopes: { value: TopologyScope; label: string }[] = [
    { value: 'local', label: otherCenter(local) ?? t('remote.topology.scope.local') },
    { value: 'fleet', label: t('remote.topology.scope.fleet') },
  ]
  return (
    <div className="topo-sheet__grid">
      <header className="topo-head">
        <DialogTitle className="topo-head__title">{t('remote.topology.title')}</DialogTitle>
        <div className="topo-head__sub">
          <span className="topo-live">{t('remote.topology.live')}</span>
          {summary.filter(Boolean).map((part, index) => (
            <span key={index}>
              <span aria-hidden>·</span> {part}
            </span>
          ))}
        </div>
        <span className="topo-head__spacer" />
        {!isWeb && others.length > 0 && (
          <Segmented
            size="md"
            label={t('remote.topology.scope.label')}
            value={scope}
            options={scopes}
            onChange={(value) => useTopologyStore.setState({ scope: value, select: null })}
          />
        )}
        <label className="topo-check">
          <SettingSwitch
            label={t('remote.topology.showStandby')}
            checked={showStandby}
            onChange={(on) => useTopologyStore.setState({ showStandby: on })}
          />
          <span aria-hidden>{t('remote.topology.showStandby')}</span>
        </label>
        <SetButton
          icon={<HugeiconsIcon icon={DashboardSpeed01Icon} size={14} strokeWidth={1.9} />}
          onClick={test}
        >
          {t('remote.topology.testAll')}
        </SetButton>
        <button
          type="button"
          className="topo-iconbtn"
          aria-label={t('remote.topology.close')}
          onClick={closeTopology}
        >
          <HugeiconsIcon icon={Cancel01Icon} size={16} strokeWidth={1.9} />
        </button>
      </header>
      <div className="topo-main">
        <TopologyGraph
          key={scope}
          topology={topology}
          layout={fleet ? 'fleet' : 'full'}
          selected={selected}
          showStandby={showStandby}
          zoom={zoom}
          onPick={select}
          onChips={setChips}
          remoteOn={remoteOn}
          empty={remoteOn ? undefined : remoteOffText(t, topology)}
        />
        {toast && (
          <div
            className="topo-toast"
            key={toast.id}
            role="status"
            style={{ ['--c' as string]: pathColor(toast.kind) }}
          >
            <HugeiconsIcon icon={toast.icon} size={16} strokeWidth={1.9} aria-hidden />
            <span>
              <b>{toast.title}</b>
              {toast.text && <small>{toast.text}</small>}
            </span>
          </div>
        )}
      </div>
      <aside className="topo-side">
        <TopologyInspector
          topology={topology}
          selected={selected}
          chips={chips}
          onSelect={select}
          fleet={fleet}
          onTest={test}
          onOpenEnd={openEnd}
          onRelaySettings={relaySettings}
        />
      </aside>
      <footer className="topo-foot">
        <TopologyLegend compact={false} />
        <span className="topo-head__spacer" />
        <div className="topo-zoom" role="group" aria-label={t('remote.topology.zoom')}>
          <button
            type="button"
            aria-label={t('remote.topology.zoomOut')}
            onClick={() => setZoom((z) => Math.max(ZOOM_MIN, Math.round((z - 0.1) * 10) / 10))}
          >
            −
          </button>
          <button type="button" className="topo-zoom__v" onClick={() => setZoom(1)}>
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            aria-label={t('remote.topology.zoomIn')}
            onClick={() => setZoom((z) => Math.min(ZOOM_MAX, Math.round((z + 0.1) * 10) / 10))}
          >
            +
          </button>
        </div>
      </footer>
    </div>
  )
}

/**
 * A toast when a link moves to another path, or a relay stops answering and its links fail
 * over: said where it went, the way the connection itself moved.
 */
function usePathToasts(topology: Topology, t: T, language: string): Toast | null {
  const [seen, setSeen] = useState(topology)
  const [toast, setToast] = useState<Toast | null>(null)
  if (seen !== topology) {
    setSeen(topology)
    const change = pathChange(seen, topology)
    if (change) {
      setToast({ ...toastOf(change, topology, t, language), id: (toast?.id ?? 0) + 1 })
    }
  }
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), 8_000)
    return () => clearTimeout(timer)
  }, [toast])
  return toast
}

function toastOf(
  change: PathChange,
  topology: Topology,
  t: T,
  language: string,
): Omit<Toast, 'id'> {
  if (change.kind === 'down') {
    return {
      kind: 'fail',
      icon: Alert02Icon,
      title: t('remote.topology.toast.failing', { relay: relayName(change.relay, language) }),
    }
  }
  const { link, from, to } = change
  const name = topology.ends.find((e) => e.id === link.from)?.name ?? ''
  const path = to ? `${viaName(t, link.via)} · ${relayName(to, language)}` : viaName(t, link.via)
  return from?.state === 'down'
    ? {
        kind: link.path,
        icon: Exchange01Icon,
        title: t('remote.topology.toast.failedOver', { name, path }),
        text: t('remote.topology.toast.failBack', { relay: relayName(from, language) }),
      }
    : {
        kind: link.path,
        icon: Exchange01Icon,
        title: t('remote.topology.toast.switched', { name, path }),
        text: t('remote.topology.toast.makeBeforeBreak'),
      }
}
