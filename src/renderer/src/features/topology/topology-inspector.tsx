import { useState, type CSSProperties, type ReactNode, type Ref } from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CloudServerIcon,
  DashboardSpeed01Icon,
  RefreshIcon,
  Search01Icon,
  ServerStack01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isRelayVia, type P2pLinkStatus, type P2pNodeDiagnostics } from '@shared/remote/sessions'
import {
  remoteDesktopAllowed,
  type PathKind,
  type RelayPool,
  type TopoEnd,
  type TopoLink,
  type TopoRelay,
  type Topology,
} from '@shared/remote/topology'
import { byRoundTrip, poolNodeId, poolNodes, poolOfNode } from '@shared/remote/topology-relays'
import { isWeb } from '@renderer/lib/platform'
import { useNow, useSeconds } from '@renderer/lib/use-now'
import { rowGlide } from '@renderer/lib/row-glide'
import { Pill, SetButton, SettingSwitch } from '../settings/controls'
import { DeviceIcon, HostIcon } from '../settings/remote-parts'
import { kindLabel } from '../settings/remote-text'
import {
  bytesText,
  directionText,
  otherCenter,
  pathColor,
  poolRelaysText,
  relayName,
  relayStateText,
  rttText,
  sinceText,
  viaName,
  viaShort,
  type T,
} from './labels'
import { DisconnectEnd, DisconnectedNote } from './topology-disconnect'

const glidePicks = rowGlide('.topo-row--pick')

/** The pools as the details list them, the ones with assured quality first. */
const POOLS: readonly RelayPool[] = ['official', 'community', 'own', 'main']
/** How many rows a list shows before the rest are asked for. */
const LINKS_SHOWN = 8
const RELAYS_SHOWN = 10

interface InspectorProps {
  topology: Topology
  selected: string | null
  onSelect: (id: string) => void
  /** Back to the overview. */
  onBack: () => void
  fleet: boolean
  showStandby: boolean
  onShowStandby: (on: boolean) => void
  onTest: () => void
  onRetryP2p?: (hostId?: string | null) => void
  onOpenEnd: (end: TopoEnd) => void
  onRelaySettings: () => void
}

/** The full view's details: an overview, or the selected node's connections. */
export function TopologyInspector(props: InspectorProps) {
  const { topology, selected } = props
  const pool = selected ? poolOfNode(selected) : null
  const relay = selected ? topology.relays.find((r) => r.id === selected) : undefined
  const end =
    selected && selected !== topology.center
      ? topology.ends.find((e) => e.id === selected)
      : undefined
  return (
    <div className="topo-insp" key={selected ?? 'overview'}>
      {pool ? (
        <PoolInspector {...props} pool={pool} />
      ) : relay ? (
        <RelayInspector {...props} relay={relay} />
      ) : end ? (
        <EndInspector {...props} end={end} />
      ) : (
        <Overview {...props} />
      )}
    </div>
  )
}

const tone = (kind: PathKind | 'fail'): CSSProperties =>
  ({ ['--c' as string]: pathColor(kind) }) as CSSProperties

function Section({
  title,
  action,
  ref,
  children,
}: {
  title: string
  action?: ReactNode
  ref?: Ref<HTMLElement>
  children: ReactNode
}) {
  return (
    <section ref={ref} className="topo-sec">
      <h3>
        {title}
        {action}
      </h3>
      {children}
    </section>
  )
}

function Swatch({ kind, dashed }: { kind: PathKind; dashed?: boolean }) {
  return <span className="topo-sw" style={tone(kind)} data-dash={dashed ? '' : undefined} />
}

/** Up one level: to the overview, or from a relay to its pool. */
function Back({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="topo-back" onClick={onClick}>
      <HugeiconsIcon icon={ArrowLeft01Icon} size={14} strokeWidth={1.9} aria-hidden />
      {label}
    </button>
  )
}

function ShowAll({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="topo-all" onClick={onClick}>
      {label}
    </button>
  )
}

/** Every connection with its path, then the relays by pool: a row each, however many there are. */
function Overview({
  topology,
  fleet,
  onSelect,
  showStandby,
  onShowStandby,
  onTest,
  onRelaySettings,
}: InspectorProps) {
  const { t, i18n } = useTranslation('settings')
  const [all, setAll] = useState(false)
  const { links } = topology
  const shown = all ? links : links.slice(0, LINKS_SHOWN)
  const inUse = new Map(poolNodes(topology).map((node) => [node.pool, node.relays]))
  const pools = POOLS.flatMap((pool) => {
    const relays = topology.relays.filter((relay) => relay.pool === pool)
    return relays.length > 0 ? [{ pool, relays, used: inUse.get(pool) }] : []
  })
  return (
    <>
      <Section
        ref={glidePicks}
        title={t('remote.topology.inspector.links')}
        action={
          <span className="topo-sec__aside">
            {t('remote.topology.inspector.count', { count: links.length })}
          </span>
        }
      >
        {links.length === 0 && (
          <p className="topo-note">{t('remote.topology.inspector.noLinks')}</p>
        )}
        {shown.map((link) => (
          <LinkRow
            key={link.id}
            topology={topology}
            link={link}
            fleet={fleet}
            onSelect={onSelect}
          />
        ))}
        {shown.length < links.length && (
          <ShowAll
            label={t('remote.topology.inspector.allLinks', { count: links.length })}
            onClick={() => setAll(true)}
          />
        )}
      </Section>
      <Section
        ref={glidePicks}
        title={t('remote.topology.inspector.relays')}
        action={
          <button type="button" className="topo-link" onClick={onRelaySettings}>
            {t('remote.topology.inspector.relaySettings')}
          </button>
        }
      >
        {pools.length === 0 && <p className="topo-note">{t('remote.topology.noRelays')}</p>}
        {pools.map(({ pool, relays, used }) => (
          <button
            key={pool}
            type="button"
            className="topo-row topo-row--pick"
            onClick={() => onSelect(poolNodeId(pool))}
          >
            <Swatch kind={pool} dashed={!used} />
            <span className="topo-row__text">
              {t(`remote.topology.path.${pool}`)}
              <small>
                {used
                  ? t('remote.topology.inspector.nowThrough', {
                      relays: poolRelaysText(t, used, i18n.language),
                    })
                  : idleText(t, relays)}
              </small>
            </span>
            <span className="topo-row__end">
              {t('remote.topology.inspector.relayCount', { count: relays.length })}
            </span>
            <HugeiconsIcon
              icon={ArrowRight01Icon}
              size={14}
              strokeWidth={1.9}
              className="topo-row__open"
              aria-hidden
            />
          </button>
        ))}
        {topology.relays.length > 1 && (
          <p className="topo-note">{t('remote.topology.inspector.relayNote')}</p>
        )}
      </Section>
      {topology.p2p && <P2pOverviewSection p2p={topology.p2p} t={t} />}
      <label className="topo-check">
        <span aria-hidden>{t('remote.topology.showStandby')}</span>
        <SettingSwitch
          label={t('remote.topology.showStandby')}
          checked={showStandby}
          onChange={onShowStandby}
        />
      </label>
      <div className="topo-actions">
        <SetButton
          icon={<HugeiconsIcon icon={DashboardSpeed01Icon} size={14} strokeWidth={1.9} />}
          onClick={onTest}
        >
          {t('remote.topology.testAll')}
        </SetButton>
      </div>
    </>
  )
}

/** A pool no connection runs through: on standby, with the round trip of its fastest relay. */
function idleText(t: T, relays: readonly TopoRelay[]): string {
  if (relays.every((relay) => relay.state === 'down')) return t('remote.topology.relayState.down')
  const ms = relays.toSorted(byRoundTrip)[0]?.rtt ?? null
  const standby = t('remote.topology.relayState.standby')
  if (ms === null) return standby
  return `${standby} · ${t(relays.length > 1 ? 'remote.topology.inspector.fastest' : 'remote.topology.ms', { ms })}`
}

function LinkRow({
  topology,
  link,
  fleet,
  onSelect,
}: {
  topology: Topology
  link: TopoLink
  fleet: boolean
  onSelect: (id: string) => void
}) {
  const { t, i18n } = useTranslation('settings')
  const from = topology.ends.find((e) => e.id === link.from)
  const to = topology.ends.find((e) => e.id === link.to)
  const end = link.from === topology.center || (fleet && from?.self) ? to : from
  if (!from || !to || !end) return null
  const center = otherCenter(topology)
  // A computer can connect both ways, so the row says which one is the way in.
  const inbound = !fleet && end.kind === 'computer' && link.to === topology.center
  const relay = topology.relays.find((r) => r.id === link.relay)
  const separateDataLane =
    link.dataLane && link.dataLane.via !== link.via
      ? t('remote.topology.inspector.dataVia', { path: viaShort(t, link.dataLane.via) })
      : null
  return (
    <button type="button" className="topo-row topo-row--pick" onClick={() => onSelect(end.id)}>
      <Swatch kind={link.path} />
      <span className="topo-row__text">
        {fleet ? `${from.name} → ${to.name}` : end.name}
        <small>
          {[
            inbound &&
              (center === null
                ? t('remote.topology.tip.in')
                : t('remote.topology.tip.to', { name: center })),
            viaName(t, link.via),
            relay && relayName(relay, i18n.language),
            separateDataLane,
          ]
            .filter(Boolean)
            .join(' · ')}
        </small>
      </span>
      <span className="topo-row__end">{rttText(t, link)}</span>
    </button>
  )
}

function P2pOverviewSection({ p2p, t }: { p2p: P2pNodeDiagnostics; t: T }) {
  const natColor = !p2p.available
    ? 'var(--text-tertiary)'
    : p2p.nat === 'cone'
      ? pathColor('p2p')
      : p2p.nat === 'udp_blocked'
        ? pathColor('fail')
        : p2p.nat === 'symmetric_nat'
          ? 'var(--warning)'
          : undefined
  const natText = !p2p.available
    ? t('remote.topology.inspector.p2pUnavailable')
    : t(`remote.topology.inspector.nat.${p2p.nat}`)
  const stunText =
    p2p.stunCount === 0
      ? t('remote.topology.inspector.stunNone')
      : t('remote.topology.inspector.stunSummary', {
          sources: p2p.stunSources
            .map((s) => t(`remote.topology.inspector.stunSource.${s}`))
            .join(' · '),
          count: p2p.stunCount,
        })
  const noteKey = !p2p.available
    ? 'remote.topology.inspector.p2pNote.unavailable'
    : p2p.stunCount === 0
      ? 'remote.topology.inspector.p2pNote.noStun'
      : p2p.nat === 'symmetric_nat'
        ? 'remote.topology.inspector.p2pNote.symmetric'
        : p2p.nat === 'udp_blocked'
          ? 'remote.topology.inspector.p2pNote.udpBlocked'
          : null
  return (
    <Section title={t('remote.topology.inspector.p2pTitle')}>
      <dl className="topo-kv">
        <div>
          <dt>{t('remote.topology.inspector.p2pNat')}</dt>
          <dd className="topo-kv__small" style={natColor ? { color: natColor } : undefined}>
            {natText}
          </dd>
        </div>
        <div>
          <dt>{t('remote.topology.inspector.p2pStun')}</dt>
          <dd className="topo-kv__small">{stunText}</dd>
        </div>
      </dl>
      {noteKey && <p className="topo-note">{t(noteKey)}</p>}
    </Section>
  )
}

function p2pReasonText(
  t: T,
  status: P2pLinkStatus | undefined,
  nodeP2p: P2pNodeDiagnostics | undefined,
  now: number,
): string {
  if (status?.state === 'punching') {
    return t('remote.topology.inspector.p2pPunching')
  }
  if (status?.state === 'slower_than_relay') {
    const base = t('remote.topology.inspector.p2pSlower', {
      p2pMs: status.p2pRtt ?? '—',
      relayMs: status.relayRtt ?? '—',
    })
    if (status.retryAt && status.retryAt > now) {
      const seconds = Math.max(1, Math.ceil((status.retryAt - now) / 1000))
      return `${base} ${t('remote.topology.inspector.p2pRetryIn', { count: seconds })}`
    }
    return base
  }
  if (status?.state === 'failed') {
    const reason = status.reason ?? 'ice_failed'
    const base = t(`remote.topology.inspector.p2pFail.${reason}`)
    if (status.retryAt && status.retryAt > now) {
      const seconds = Math.max(1, Math.ceil((status.retryAt - now) / 1000))
      return `${base} ${t('remote.topology.inspector.p2pRetryIn', { count: seconds })}`
    }
    return base
  }
  if (nodeP2p && !nodeP2p.available) {
    return t('remote.topology.inspector.p2pNote.unavailable')
  }
  if (nodeP2p && nodeP2p.stunCount === 0) {
    return t('remote.topology.inspector.p2pNote.noStun')
  }
  return t('remote.topology.inspector.p2pPending')
}

function P2pReasonNote({
  status,
  nodeP2p,
}: {
  status: P2pLinkStatus | undefined
  nodeP2p: P2pNodeDiagnostics | undefined
}) {
  const { t } = useTranslation('settings')
  const now = useSeconds()
  return <p className="topo-note">{p2pReasonText(t, status, nodeP2p, now)}</p>
}

function endIcon(end: TopoEnd): ReactNode {
  return end.kind === 'device' ? (
    <DeviceIcon
      device={{ kind: end.type, model: '', platform: end.system ?? '' }}
      className="topo-glyph"
    />
  ) : (
    <HostIcon platform={end.type} className="topo-glyph" />
  )
}

function EndInspector({
  topology,
  end,
  fleet,
  onBack,
  onTest,
  onRetryP2p,
  onOpenEnd,
  onRelaySettings,
}: InspectorProps & { end: TopoEnd }) {
  const { t, i18n } = useTranslation('settings')
  const now = useNow()
  const links = topology.links.filter((l) => l.from === end.id || l.to === end.id)
  const link = links[0]
  const name = (id: string): string => {
    const node = topology.ends.find((e) => e.id === id)
    if (!node) return ''
    return node.self ? t('remote.topology.selfName', { name: node.name }) : node.name
  }
  const head = (
    <>
      <Back label={t('remote.topology.allDetails')} onClick={onBack} />
      <div className="topo-insp__head">
        <span className="topo-node__icon" aria-hidden>
          {endIcon(end)}
          <span className="topo-status" data-off={end.online ? undefined : ''} />
        </span>
        <div className="topo-insp__titles">
          <div className="topo-insp__title">{end.name}</div>
          <div className="topo-insp__sub">
            {end.kind === 'device'
              ? [kindLabel(t, end.type), end.system].filter(Boolean).join(' · ')
              : end.self && !isWeb
                ? t('remote.topology.thisComputer')
                : t(end.account ? 'remote.topology.accountComputer' : 'remote.topology.computer')}
          </div>
        </div>
        <Pill tone={end.account === 'remote_off' ? 'warning' : end.online ? 'success' : 'neutral'}>
          {t(
            end.account === 'remote_off'
              ? 'remote.topology.account.remote_off'
              : end.online
                ? 'remote.devices.online'
                : 'remote.topology.offline',
          )}
        </Pill>
      </div>
    </>
  )
  const linkFrom = link ? topology.ends.find((e) => e.id === link.from) : undefined
  const linkTo = link ? topology.ends.find((e) => e.id === link.to) : undefined
  const retryP2pTarget: string | null | undefined =
    link !== undefined &&
    isRelayVia(link.via) &&
    link.p2p?.state !== 'punching' &&
    linkFrom?.self === true &&
    (link.source === 'client' || isWeb)
      ? (linkTo?.hostId ?? null)
      : undefined
  const canRetryLinkP2p = Boolean(onRetryP2p) && retryP2pTarget !== undefined
  const details = (
    <div className="topo-actions">
      {link && (
        <SetButton
          icon={<HugeiconsIcon icon={DashboardSpeed01Icon} size={14} strokeWidth={1.9} />}
          onClick={onTest}
        >
          {t('remote.topology.inspector.test')}
        </SetButton>
      )}
      {canRetryLinkP2p && (
        <SetButton
          icon={<HugeiconsIcon icon={RefreshIcon} size={14} strokeWidth={1.9} />}
          onClick={() => onRetryP2p?.(retryP2pTarget)}
        >
          {t('remote.topology.inspector.retryP2p')}
        </SetButton>
      )}
      {(end.kind === 'device' || end.hostId) && (
        <SetButton onClick={() => onOpenEnd(end)}>
          {t(
            end.kind === 'device'
              ? 'remote.topology.inspector.deviceDetails'
              : 'remote.topology.inspector.computerDetails',
          )}
        </SetButton>
      )}
      <DisconnectEnd topology={topology} end={end} />
    </div>
  )
  const reportNote =
    fleet && end.kind === 'computer' && end.report && end.report !== 'ok' ? (
      <p className="topo-note">{t(`remote.topology.inspector.report.${end.report}`)}</p>
    ) : null
  if (end.account && end.account !== 'offline') {
    return (
      <>
        {head}
        <p className="topo-note">{t(`remote.topology.inspector.account.${end.account}`)}</p>
        {end.account === 'available' && (
          <div className="topo-actions">
            <SetButton onClick={() => onOpenEnd(end)}>
              {t('remote.topology.inspector.connect')}
            </SetButton>
          </div>
        )}
      </>
    )
  }
  if (!link) {
    const seen = end.lastSeen ? sinceText(t, end.lastSeen, now) : null
    return (
      <>
        {head}
        <Section title={t('remote.topology.inspector.lastSeen')}>
          <p className="topo-note">
            {seen
              ? t('remote.topology.inspector.lastSeenAgo', { time: seen })
              : t('remote.topology.inspector.notConnected')}
          </p>
          <DisconnectedNote end={end} />
          {reportNote}
        </Section>
        {details}
      </>
    )
  }
  const relay = link.relay ? topology.relays.find((r) => r.id === link.relay) : undefined
  const signal = link.signal ? topology.relays.find((r) => r.id === link.signal) : undefined
  const middle =
    relay !== undefined
      ? {
          title: `${t(`remote.topology.path.${relay.pool}`)} · ${relayName(relay, i18n.language)}`,
          sub: t('remote.topology.inspector.ciphertext'),
        }
      : link.via === 'p2p'
        ? {
            title: t('remote.topology.inspector.natPunched'),
            sub: signal
              ? t('remote.topology.inspector.signalVia', {
                  relay: relayName(signal, i18n.language),
                })
              : t('remote.topology.inspector.noRelay'),
          }
        : link.via === 'ssh'
          ? { title: viaName(t, link.via), sub: t('remote.topology.inspector.sshForward') }
          : {
              title: viaName(t, link.via),
              sub: link.address
                ? t('remote.topology.inspector.address', { address: link.address })
                : t('remote.topology.inspector.noRelay'),
            }
  const standbyRelay = link.standby?.relay
    ? topology.relays.find((r) => r.id === link.standby?.relay)
    : undefined
  const dataLaneRelay = link.dataLane?.relay
    ? topology.relays.find((r) => r.id === link.dataLane?.relay)
    : undefined
  const hasDataBytes = (link.dataBytesIn ?? 0) + (link.dataBytesOut ?? 0) > 0
  const rtt = rttText(t, link)
  const since = sinceText(t, link.since, now)
  const current = link.path
  const order: PathKind[] = link.via === 'ssh' ? ['ssh'] : failoverOrder(topology, link)
  return (
    <>
      {head}
      <Section
        title={t('remote.topology.inspector.how')}
        action={
          <span className="topo-sec__aside" title={directionText(t, topology, link)}>
            {directionText(t, topology, link)}
          </span>
        }
      >
        <div className="topo-chaincard" style={tone(link.path)}>
          <ol className="topo-chain">
            <li>
              <span className="topo-chain__dot" />
              <span>
                <b>{name(link.from)}</b>
              </span>
            </li>
            <li>
              <span className="topo-chain__dot" data-fill="" />
              <span>
                <b>{middle.title}</b>
                <small>{middle.sub}</small>
              </span>
            </li>
            <li>
              <span className="topo-chain__dot" />
              <span>
                <b>{name(link.to)}</b>
              </span>
            </li>
          </ol>
        </div>
        <p className="topo-note">{t(`remote.topology.how.${howKey(link)}`)}</p>
      </Section>
      <dl className="topo-kv">
        <div>
          <dt>
            {t(
              link.rttScope === 'relay'
                ? 'remote.topology.inspector.rttRelay'
                : 'remote.topology.inspector.rtt',
            )}
          </dt>
          <dd style={{ color: pathColor(link.path) }}>
            {link.rtt !== null ? t('remote.topology.ms', { ms: link.rtt }) : '—'}
          </dd>
        </div>
        <div>
          <dt>{t('remote.topology.inspector.connected')}</dt>
          <dd>{since ?? '—'}</dd>
        </div>
        <div>
          <dt>{t('remote.topology.inspector.transferred')}</dt>
          <dd>
            {link.bytesIn !== undefined && link.bytesOut !== undefined ? (
              <>
                ↓ {bytesText(link.bytesOut)} <small>↑ {bytesText(link.bytesIn)}</small>
              </>
            ) : (
              '—'
            )}
          </dd>
        </div>
        <div>
          <dt>{t('remote.topology.inspector.encryption')}</dt>
          <dd>
            {t('remote.topology.inspector.e2e')} <small>Noise</small>
          </dd>
        </div>
      </dl>
      {hasDataBytes && (
        <p className="topo-note">
          {t('remote.topology.inspector.dataTransferred', {
            down: bytesText(link.dataBytesOut ?? 0),
            up: bytesText(link.dataBytesIn ?? 0),
          })}
        </p>
      )}
      {rtt === null && <p className="topo-note">{t('remote.topology.inspector.rttPending')}</p>}
      {link.dataLane && (
        <Section title={t('remote.topology.inspector.dataLaneSection')}>
          <div className="topo-row">
            <Swatch kind={link.dataLane.path} />
            {viaName(t, link.dataLane.via)}
            {dataLaneRelay && ` · ${relayName(dataLaneRelay, i18n.language)}`}
            <span className="topo-row__end">
              {link.dataLane.streams > 0
                ? t('remote.topology.inspector.dataStreams', { count: link.dataLane.streams })
                : t('remote.topology.inspector.dataIdle')}
            </span>
          </div>
        </Section>
      )}
      {isRelayVia(link.via) && (
        <Section
          title={t('remote.topology.inspector.p2pDiagSection')}
          action={
            canRetryLinkP2p ? (
              <button
                type="button"
                className="topo-link"
                onClick={() => onRetryP2p?.(retryP2pTarget)}
              >
                {t('remote.topology.inspector.retryP2p')}
              </button>
            ) : undefined
          }
        >
          <P2pReasonNote status={link.p2p} nodeP2p={topology.p2p} />
        </Section>
      )}
      <Section title={t('remote.topology.inspector.standby')}>
        {link.standby ? (
          <div className="topo-row">
            <Swatch kind={link.standby.path} dashed />
            {viaName(t, link.standby.via)}
            {standbyRelay && ` · ${relayName(standbyRelay, i18n.language)}`}
            <span className="topo-row__end">{t('remote.topology.inspector.standbyRow')}</span>
          </div>
        ) : (
          <p className="topo-note">{t('remote.topology.inspector.noStandby')}</p>
        )}
      </Section>
      <Section
        title={t('remote.topology.inspector.failover')}
        action={
          link.via !== 'ssh' ? (
            <button type="button" className="topo-link" onClick={onRelaySettings}>
              {t('remote.topology.inspector.changeOrder')}
            </button>
          ) : undefined
        }
      >
        <div className="topo-chips">
          {order.map((kind, index) => (
            <span key={kind} className="topo-chips__item">
              {index > 0 && <span aria-hidden>→</span>}
              <span
                className="topo-chip"
                style={tone(kind)}
                data-on={kind === current ? '' : undefined}
              >
                {t(`remote.topology.short.${kind}`)}
              </span>
            </span>
          ))}
        </div>
        <p className="topo-note">{t('remote.topology.inspector.failoverNote')}</p>
      </Section>
      <Section title={t('remote.topology.inspector.remoteDesktop')}>
        <div className="topo-row">
          <HugeiconsIcon
            icon={remoteDesktopAllowed(link.via) ? Tick02Icon : Cancel01Icon}
            size={16}
            strokeWidth={1.9}
            className={remoteDesktopAllowed(link.via) ? 'topo-ok' : 'topo-muted'}
            aria-hidden
          />
          {remoteDesktopAllowed(link.via)
            ? t('remote.topology.inspector.rdYes')
            : t('remote.topology.inspector.rdNo', { path: viaName(t, link.via) })}
        </div>
      </Section>
      {reportNote}
      {details}
    </>
  )
}

/** Direct first on the same network, then P2P, then the relays in the order the host keeps. */
function failoverOrder(topology: Topology, link: TopoLink): PathKind[] {
  const pools = new Set(topology.relays.map((relay) => relay.pool))
  const relays = (['own', 'official', 'community', 'main'] as const).filter(
    (pool) => pools.has(pool) || link.path === pool,
  )
  return ['direct', 'p2p', ...relays]
}

function howKey(link: TopoLink): Exclude<PathKind, 'direct'> | 'lan' | 'vpn' {
  if (link.via === 'lan-direct') return 'lan'
  if (link.path === 'direct') return 'vpn'
  return link.path
}

/** A pool's relays: the ones in use, then the fastest others, and all of them on request. */
function PoolInspector({
  topology,
  pool,
  onBack,
  onTest,
  onSelect,
  onRelaySettings,
}: InspectorProps & { pool: RelayPool }) {
  const { t, i18n } = useTranslation('settings')
  const [query, setQuery] = useState('')
  const [all, setAll] = useState(false)
  const relays = topology.relays.filter((relay) => relay.pool === pool).sort(byRoundTrip)
  const inUse = new Set(topology.links.map((link) => link.relay))
  const used = relays.filter((relay) => inUse.has(relay.id))
  const idle = relays.filter((relay) => !inUse.has(relay.id))
  const sought = query.trim().toLocaleLowerCase()
  const found = relays.filter((relay) =>
    [relayName(relay, i18n.language), relay.name, relay.origin].some((name) =>
      name?.toLocaleLowerCase().includes(sought),
    ),
  )
  const shown = all ? idle : idle.slice(0, RELAYS_SHOWN)
  const row = (relay: TopoRelay): ReactNode => (
    <button
      key={relay.id}
      type="button"
      className="topo-row topo-row--pick"
      onClick={() => onSelect(relay.id)}
    >
      <Swatch kind={pool} dashed={!inUse.has(relay.id)} />
      <span className="topo-row__text">{relayName(relay, i18n.language)}</span>
      <span className="topo-row__end" data-fail={relay.state === 'down' ? '' : undefined}>
        {relayStateText(t, relay)}
      </span>
    </button>
  )
  return (
    <>
      <Back label={t('remote.topology.allDetails')} onClick={onBack} />
      <div className="topo-insp__head">
        <span className="topo-node__icon" data-relay="" style={tone(pool)} aria-hidden>
          <HugeiconsIcon
            icon={pool === 'own' ? ServerStack01Icon : CloudServerIcon}
            size={19}
            strokeWidth={1.9}
          />
        </span>
        <div className="topo-insp__titles">
          <div className="topo-insp__title">{t(`remote.topology.path.${pool}`)}</div>
          <div className="topo-insp__sub">
            {t('remote.topology.meta.relays', { count: relays.length })}
          </div>
        </div>
      </div>
      <p className="topo-note">
        {t('remote.topology.rule.ciphertext', { rule: t(`remote.topology.rule.${pool}`) })}
      </p>
      {relays.length > RELAYS_SHOWN && (
        <label className="topo-find">
          <HugeiconsIcon icon={Search01Icon} size={14} strokeWidth={1.9} aria-hidden />
          <input
            type="text"
            value={query}
            placeholder={t('remote.topology.inspector.find')}
            aria-label={t('remote.topology.inspector.find')}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      )}
      {sought ? (
        <Section
          ref={glidePicks}
          title={t('remote.topology.inspector.found', { count: found.length })}
        >
          {found.length === 0 && (
            <p className="topo-note">{t('remote.topology.inspector.noneFound')}</p>
          )}
          {found.map(row)}
        </Section>
      ) : (
        <>
          {used.length > 0 && (
            <Section ref={glidePicks} title={t('remote.topology.inspector.inUse')}>
              {used.map(row)}
            </Section>
          )}
          {idle.length > 0 && (
            <Section
              ref={glidePicks}
              title={
                shown.length < idle.length
                  ? t('remote.topology.inspector.fastestOnes', { count: shown.length })
                  : t('remote.topology.inspector.standby')
              }
            >
              {shown.map(row)}
              {shown.length < idle.length && (
                <ShowAll
                  label={t('remote.topology.inspector.allRelays', { count: idle.length })}
                  onClick={() => setAll(true)}
                />
              )}
            </Section>
          )}
        </>
      )}
      <div className="topo-actions">
        <SetButton
          icon={<HugeiconsIcon icon={DashboardSpeed01Icon} size={14} strokeWidth={1.9} />}
          onClick={onTest}
        >
          {t('remote.topology.inspector.test')}
        </SetButton>
        <SetButton onClick={onRelaySettings}>{t('remote.topology.inspector.openRelay')}</SetButton>
      </div>
    </>
  )
}

function RelayInspector({
  topology,
  relay,
  onSelect,
  onTest,
  onRelaySettings,
}: InspectorProps & { relay: TopoRelay }) {
  const { t, i18n } = useTranslation('settings')
  const center = otherCenter(topology)
  const name = (id: string): string => topology.ends.find((e) => e.id === id)?.name ?? ''
  const through = topology.links.filter((l) => l.relay === relay.id)
  const dataThrough = topology.links.filter(
    (l) => l.dataLane?.relay === relay.id && l.relay !== relay.id,
  )
  const standby = topology.links.filter((l) => l.standby?.relay === relay.id)
  const signals = topology.links.filter(
    (l) => l.signal === relay.id && l.standby?.relay !== relay.id,
  )
  const down = relay.state === 'down'
  return (
    <>
      <Back
        label={t(`remote.topology.path.${relay.pool}`)}
        onClick={() => onSelect(poolNodeId(relay.pool))}
      />
      <div className="topo-insp__head">
        <span className="topo-node__icon" data-relay="" style={tone(relay.pool)} aria-hidden>
          <HugeiconsIcon
            icon={relay.pool === 'own' ? ServerStack01Icon : CloudServerIcon}
            size={19}
            strokeWidth={1.9}
          />
        </span>
        <div className="topo-insp__titles">
          <div className="topo-insp__title">{relayName(relay, i18n.language)}</div>
          <div className="topo-insp__sub">{t(`remote.topology.path.${relay.pool}`)}</div>
        </div>
        <Pill tone={down ? 'attention' : relay.state === 'connected' ? 'success' : 'neutral'}>
          {t(`remote.topology.relayState.${relay.state}`)}
        </Pill>
      </div>
      <dl className="topo-kv">
        <div>
          <dt>
            {center === null
              ? t('remote.topology.inspector.fromHere')
              : t('remote.topology.inspector.fromOther', { name: center })}
          </dt>
          <dd style={{ color: pathColor(relay.pool) }}>
            {relay.rtt !== null ? t('remote.topology.ms', { ms: relay.rtt }) : '—'}
          </dd>
        </div>
        <div>
          <dt>{t('remote.topology.inspector.through')}</dt>
          <dd>{through.length}</dd>
        </div>
        <div>
          <dt>{t('remote.topology.inspector.signedIn')}</dt>
          <dd>{relay.signedIn.length}</dd>
        </div>
        <div>
          <dt>{t('remote.topology.inspector.signIn')}</dt>
          <dd className="topo-kv__small">{t(`remote.topology.signIn.${relay.pool}`)}</dd>
        </div>
      </dl>
      <Section title={t('remote.topology.inspector.throughIt')}>
        {through.length + dataThrough.length + standby.length + signals.length === 0 ? (
          <p className="topo-note">
            {center === null
              ? t('remote.topology.inspector.relayIdle')
              : t('remote.topology.inspector.relayIdleOther', { name: center })}
          </p>
        ) : (
          <>
            {through.map((link) => (
              <div key={link.id} className="topo-row">
                <Swatch kind={relay.pool} />
                {name(link.from)} → {name(link.to)}
                <span className="topo-row__end">{rttText(t, link) ?? ''}</span>
              </div>
            ))}
            {dataThrough.map((link) => (
              <div key={`${link.id}:data`} className="topo-row">
                <Swatch kind={relay.pool} />
                {name(link.from)} → {name(link.to)}
                <span className="topo-row__end">
                  {t('remote.topology.inspector.dataLaneBadge')}
                </span>
              </div>
            ))}
            {signals.map((link) => (
              <div key={`${link.id}:signal`} className="topo-row">
                <Swatch kind={relay.pool} dashed />
                {t('remote.topology.inspector.signalOf', { name: name(link.from) })}
              </div>
            ))}
            {standby.map((link) => (
              <div key={`${link.id}:standby`} className="topo-row">
                <Swatch kind={relay.pool} dashed />
                {name(link.from)} → {name(link.to)}
                <span className="topo-row__end">
                  {t(
                    link.signal === relay.id
                      ? 'remote.topology.inspector.signalStandby'
                      : 'remote.topology.standby',
                  )}
                </span>
              </div>
            ))}
          </>
        )}
      </Section>
      <Section title={t('remote.topology.inspector.rules')}>
        <p className="topo-note">
          {t('remote.topology.rule.ciphertext', { rule: t(`remote.topology.rule.${relay.pool}`) })}
        </p>
      </Section>
      <div className="topo-actions">
        <SetButton
          icon={<HugeiconsIcon icon={DashboardSpeed01Icon} size={14} strokeWidth={1.9} />}
          onClick={onTest}
        >
          {t('remote.topology.inspector.test')}
        </SetButton>
        <SetButton onClick={onRelaySettings}>{t('remote.topology.inspector.openRelay')}</SetButton>
      </div>
    </>
  )
}
