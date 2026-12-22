import type { CSSProperties, ReactNode, Ref } from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  Cancel01Icon,
  CloudServerIcon,
  DashboardSpeed01Icon,
  ServerStack01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  remoteDesktopAllowed,
  type PathKind,
  type RelayPool,
  type TopoEnd,
  type TopoLink,
  type TopoRelay,
  type Topology,
} from '@shared/remote/topology'
import { byRoundTrip, relayChipPool, type RelayChip } from '@shared/remote/topology-relays'
import { useNow } from '@renderer/lib/use-now'
import { rowGlide } from '@renderer/lib/row-glide'
import { Pill, SetButton } from '../settings/controls'
import { DeviceIcon, HostIcon } from '../settings/remote-parts'
import { kindLabel } from '../settings/remote-text'
import {
  bytesText,
  directionText,
  LEGEND_ORDER,
  otherCenter,
  pathColor,
  relayName,
  rttText,
  sinceText,
  viaName,
} from './labels'
import { DisconnectEnd, DisconnectedNote } from './topology-disconnect'

const glideRelays = rowGlide('.topo-row--pick')

interface InspectorProps {
  topology: Topology
  selected: string | null
  /** The chips the graph sums relays up in. */
  chips: RelayChip[]
  onSelect: (id: string) => void
  fleet: boolean
  onTest: () => void
  onOpenEnd: (end: TopoEnd) => void
  onRelaySettings: () => void
}

/** The full view's right column: an overview, or the selected node's connections. */
export function TopologyInspector(props: InspectorProps) {
  const { topology, selected } = props
  const pool = selected ? relayChipPool(selected) : null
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

function Overview({ topology, fleet, onRelaySettings }: InspectorProps) {
  const { t, i18n } = useTranslation('settings')
  const center = otherCenter(topology)
  const links = topology.links
  const devices = topology.ends.filter((e) => e.kind === 'device' && e.online).length
  const computers = topology.ends.filter(
    (e) => e.kind === 'computer' && e.online && !e.account && (fleet || e.id !== topology.center),
  ).length
  const counts = new Map<PathKind, number>()
  for (const link of links) counts.set(link.path, (counts.get(link.path) ?? 0) + 1)
  const kinds = LEGEND_ORDER.filter((kind) => counts.has(kind))
  const relays = [...topology.relays].sort(
    (a, b) => use(topology, b.id) - use(topology, a.id) || (a.rtt ?? 1e9) - (b.rtt ?? 1e9),
  )
  return (
    <>
      <div className="topo-stats">
        <Stat value={devices} label={t('remote.topology.stats.devices', { count: devices })} />
        <Stat
          value={computers}
          label={t('remote.topology.stats.computers', { count: computers })}
        />
        <Stat
          value={links.length}
          label={t('remote.topology.stats.links', { count: links.length })}
        />
      </div>
      <Section title={t('remote.topology.inspector.byPath')}>
        {kinds.length === 0 ? (
          <p className="topo-note">{t('remote.topology.inspector.noLinks')}</p>
        ) : (
          <>
            <div className="topo-bar">
              {kinds.map((kind) => (
                <span key={kind} style={{ ...tone(kind), flex: counts.get(kind) }} />
              ))}
            </div>
            {kinds.map((kind) => (
              <div key={kind} className="topo-row">
                <Swatch kind={kind} dashed={kind === 'p2p'} />
                {t(`remote.topology.breakdown.${kind}`)}
                <span className="topo-row__end">
                  {t('remote.topology.inspector.count', { count: counts.get(kind) })}
                </span>
              </div>
            ))}
          </>
        )}
      </Section>
      <Section
        title={
          fleet
            ? t('remote.topology.inspector.relaysFleet')
            : center === null
              ? t('remote.topology.inspector.relays')
              : t('remote.topology.inspector.relaysOther', { name: center })
        }
        action={
          <button type="button" className="topo-link" onClick={onRelaySettings}>
            {t('remote.topology.inspector.relaySettings')}
          </button>
        }
      >
        {relays.length === 0 ? (
          <p className="topo-note">{t('remote.topology.noRelays')}</p>
        ) : (
          relays.map((relay) => {
            const count = use(topology, relay.id)
            const ms = relay.rtt !== null ? t('remote.topology.ms', { ms: relay.rtt }) : null
            return (
              <div key={relay.id} className="topo-row">
                <Swatch kind={relay.pool} />
                {t(`remote.topology.pool.${relay.pool}`)} · {relayName(relay, i18n.language)}
                <span className="topo-row__end" data-fail={relay.state === 'down' ? '' : undefined}>
                  {relay.state === 'down'
                    ? t('remote.topology.relayState.down')
                    : [
                        count > 0
                          ? t('remote.topology.inspector.count', { count })
                          : t('remote.topology.relayState.standby'),
                        ms,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                </span>
              </div>
            )
          })
        )}
        {relays.length > 1 && (
          <p className="topo-note">
            {center === null
              ? t('remote.topology.inspector.relayNote')
              : t('remote.topology.inspector.relayNoteOther', { name: center })}
          </p>
        )}
      </Section>
      <Section title={t('remote.topology.inspector.howTo')}>
        <p className="topo-note">{t('remote.topology.inspector.howToText')}</p>
      </Section>
    </>
  )
}

const use = (topology: Topology, relay: string): number =>
  topology.links.filter((link) => link.relay === relay).length

function Stat({ value, label }: { value: number; label: string }) {
  return (
    <div className="topo-stat">
      <b>{value}</b>
      <span>{label}</span>
    </div>
  )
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
  onTest,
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
            : end.self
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
  )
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
      {rtt === null && <p className="topo-note">{t('remote.topology.inspector.rttPending')}</p>}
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

/** The relays a chip stands for, or the pool's when the graph has room to draw them all. */
function PoolInspector({
  topology,
  chips,
  pool,
  onTest,
  onSelect,
  onRelaySettings,
}: InspectorProps & { pool: RelayPool }) {
  const { t, i18n } = useTranslation('settings')
  const relays =
    chips.find((chip) => chip.pool === pool)?.relays ??
    topology.relays.filter((relay) => relay.pool === pool).sort(byRoundTrip)
  return (
    <>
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
      <Section ref={glideRelays} title={t('remote.topology.inspector.fastestFirst')}>
        {relays.map((relay) => (
          <button
            key={relay.id}
            type="button"
            className="topo-row topo-row--pick"
            onClick={() => onSelect(relay.id)}
          >
            <Swatch kind={pool} />
            {relayName(relay, i18n.language)}
            <span className="topo-row__end" data-fail={relay.state === 'down' ? '' : undefined}>
              {[
                t(`remote.topology.relayState.${relay.state}`),
                relay.rtt !== null ? t('remote.topology.ms', { ms: relay.rtt }) : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </button>
        ))}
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

function RelayInspector({
  topology,
  relay,
  onTest,
  onRelaySettings,
}: InspectorProps & { relay: TopoRelay }) {
  const { t, i18n } = useTranslation('settings')
  const center = otherCenter(topology)
  const name = (id: string): string => topology.ends.find((e) => e.id === id)?.name ?? ''
  const through = topology.links.filter((l) => l.relay === relay.id)
  const standby = topology.links.filter((l) => l.standby?.relay === relay.id)
  const signals = topology.links.filter((l) => l.signal === relay.id)
  const down = relay.state === 'down'
  return (
    <>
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
        {through.length + standby.length + signals.length === 0 ? (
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
                <span className="topo-row__end">{t('remote.topology.standby')}</span>
              </div>
            ))}
          </>
        )}
      </Section>
      <Section title={t('remote.topology.inspector.rules')}>
        <p className="topo-note">
          {t(`remote.topology.rule.${relay.pool}`)} {t('remote.topology.rule.ciphertext')}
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
