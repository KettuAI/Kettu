import { HugeiconsIcon } from '@hugeicons/react'
import { ArrowExpand01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useHostScope } from '@renderer/stores/host-scope'
import { openTopology } from '@renderer/stores/topology'
import { SetButton } from '../settings/controls'
import { RowGroup } from '../settings/rows'
import { remoteOffText } from './labels'
import { TopologyGraph, TopologyLegend } from './topology-graph'
import { useLocalTopology } from './use-topology'

/** Settings › Remote control's first card: the computer Settings shows, live, as a graph. */
export function TopologyCard() {
  const { t } = useTranslation('settings')
  const { hostId, useRemoteStore } = useHostScope()
  const topology = useLocalTopology(hostId)
  const remoteOn = useRemoteStore((s) => s.status?.state === 'on')
  const linked = new Set(topology.links.flatMap((link) => [link.from, link.to]))
  const devices = topology.ends.filter((e) => e.kind === 'device' && (e.online || linked.has(e.id)))
  const offline = topology.ends.some((e) => e.kind === 'device' && !e.online && !linked.has(e.id))
  const computers = topology.ends.filter(
    (e) => e.kind === 'computer' && e.id !== topology.center && linked.has(e.id),
  )
  const rows = Math.max(
    Math.min(devices.length, 4) + (devices.length > 4 || offline ? 1 : 0),
    Math.min(computers.length, 5),
    3,
  )
  const height = 104 + rows * 48 + 20
  return (
    <RowGroup rowId="topology" label={t('remote.topology.group')}>
      <div className="topo-card" style={{ ['--topo-card-height' as string]: `${height}px` }}>
        <TopologyGraph
          topology={topology}
          layout="compact"
          remoteOn={remoteOn}
          empty={remoteOn ? undefined : remoteOffText(t, topology)}
          onPick={(id) =>
            openTopology({ hostId, select: id && id !== topology.center ? id : null })
          }
          onRelays={() => openTopology({ hostId, details: true })}
        />
        <div className="topo-card__foot">
          <TopologyLegend topology={topology} />
          <span className="topo-live">{t('remote.topology.live')}</span>
        </div>
      </div>
    </RowGroup>
  )
}

/** Expand at the group's heading: the full view, nothing selected. */
export function ExpandTopology() {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  return (
    <SetButton
      data-topology-expand=""
      icon={<HugeiconsIcon icon={ArrowExpand01Icon} size={14} strokeWidth={1.9} />}
      onClick={() => openTopology({ hostId })}
    >
      {t('remote.topology.expand')}
    </SetButton>
  )
}
