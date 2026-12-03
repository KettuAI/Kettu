// Official relay routing summary and region picker modal for Settings › Computers (desktop and
// hosted web). Strictly displays official Kettu regions with localized names and never mixes in
// per-host own relays or exposes underlying official domains, IPs, or ports.

import { useRef, useState } from 'react'
import {
  ArrowRight01Icon,
  CloudIcon,
  InformationCircleIcon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { ClientRelayNodes, ClientRelayOfficialNode } from '@shared/remote/hosts'
import {
  localizedRegionName,
  parseRelayPreference,
  serializeRelayPreference,
} from '@shared/remote/relay-regions'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { errorMessage } from '@renderer/lib/host'
import { ControlError, Pill, SetButton } from './controls'
import { relayLatencyTier } from './relay-latency'
import { DeviceTile } from './remote-parts'
import { ItemLine, Thing } from './rows'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from './settings-dialog'

/**
 * Normalizes a persisted global relay preference for the official-only routing UI.
 * Any legacy `own:...` preference falls back to `'auto'` because per-host own relay preference
 * is configured individually on each computer's detail page.
 */
export function officialRelayPreference(preference: string): string {
  const parsed = parseRelayPreference(preference)
  if (parsed.kind === 'official') return serializeRelayPreference(parsed)
  return 'auto'
}

export interface OfficialRelaySummaryInfo {
  mode: 'auto' | 'manual'
  activePreference: string
  activeNode: ClientRelayOfficialNode | null
}

/**
 * Computes the summary row state for official relay routing: whether automatic or pinned to a
 * specific official region, and the best active/fastest official node to display.
 */
export function summarizeOfficialRelay(
  nodes: ClientRelayNodes,
  preference?: string,
): OfficialRelaySummaryInfo {
  const activePreference = officialRelayPreference(preference ?? nodes.preference)
  const parsed = parseRelayPreference(activePreference)
  if (parsed.kind === 'official') {
    const matched = nodes.official.find((node) => node.id === parsed.id) ?? null
    if (matched) return { mode: 'manual', activePreference, activeNode: matched }
  }
  const inUse = nodes.official.find((node) => node.inUse) ?? null
  if (inUse) return { mode: 'auto', activePreference: 'auto', activeNode: inUse }
  let fastest: ClientRelayOfficialNode | null = null
  for (const node of nodes.official) {
    if (relayLatencyTier(node.rtt) === null || node.rtt === null) continue
    if (fastest === null || (fastest.rtt !== null && node.rtt < fastest.rtt)) fastest = node
  }
  return {
    mode: 'auto',
    activePreference: 'auto',
    activeNode: fastest ?? nodes.official[0] ?? null,
  }
}

/** Localized label for an official relay region; never falls back to hostnames or IPs. */
export function officialRegionLabel(
  t: TFunction<'settings'>,
  language: string,
  node: ClientRelayOfficialNode,
): string {
  if (node.id === 'main') return t('remote.relay.regionMain')
  return (
    localizedRegionName(node.name, node.names, language) ??
    t('remote.relay.region', { id: node.id.toUpperCase() })
  )
}

/** Probe button using Kettu's native 3x3 TurnDots while measuring official relay latency. */
export function ClientRelayNodesMeasureButton({
  onMeasure,
  label,
}: {
  onMeasure: () => Promise<void>
  label?: string
}) {
  const { t } = useTranslation('settings')
  const refresh = useRefresh()
  const [error, setError] = useState<string | null>(null)
  const probing = refresh.phase === 'turning'
  return (
    <>
      <ControlError error={error} />
      <SetButton
        size="sm"
        disabled={probing}
        icon={
          probing ? (
            <TurnDots phase="working" className="size-3" />
          ) : (
            <Icon icon={refresh.phase === 'done' ? Tick02Icon : RefreshIcon} size={13} />
          )
        }
        onClick={() => {
          setError(null)
          void refresh.run(() => onMeasure()).catch((e: unknown) => setError(errorMessage(e)))
        }}
      >
        {probing ? t('hosts.relayNodes.probing') : (label ?? t('remote.relay.measure'))}
      </SetButton>
    </>
  )
}

/**
 * Compact 1-row summary for Official relay routing in Settings › Computers (and hosted web).
 * Shows current mode, active/fastest official region + RTT, Probe button, and Change region…
 * trigger that opens the official-only region picker modal.
 */
export function ClientRelayNodesSummary({
  nodes,
  preference,
  onSelect,
  onMeasure,
}: {
  nodes: ClientRelayNodes
  preference?: string
  onSelect: (preference: string) => void | Promise<void>
  onMeasure?: () => Promise<void>
}) {
  const { t, i18n } = useTranslation('settings')
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const summary = summarizeOfficialRelay(nodes, preference)
  const activeNode = summary.activeNode
  const activeRegion = activeNode ? officialRegionLabel(t, i18n.language, activeNode) : null
  const tier = activeNode ? relayLatencyTier(activeNode.rtt) : null
  const measuredMs = tier !== null && activeNode?.rtt != null ? Math.round(activeNode.rtt) || 0 : null

  return (
    <>
      <div className="ui-sg-row">
        <Thing
          mark={<DeviceTile icon={<Icon icon={CloudIcon} size={18} />} />}
          name={
            <>
              <span className="k-name">
                {summary.mode === 'manual' && activeRegion
                  ? activeRegion
                  : t('hosts.relayNodes.auto.summaryTitle')}
              </span>
              {activeRegion && (
                <Pill tone={summary.mode === 'auto' || activeNode?.inUse ? 'success' : 'primary'}>
                  <span className="k-relay-node__status">
                    {summary.mode === 'manual' ? t('hosts.relayNodes.manualMode') : activeRegion}
                    {measuredMs !== null && tier !== null && (
                      <>
                        {' '}
                        <span className="k-relay-node__sep" aria-hidden="true">
                          ·
                        </span>{' '}
                        <span className="k-num k-relay-node__latency" data-latency-tier={tier}>
                          {t('remote.relay.rtt', { ms: measuredMs })}
                        </span>
                      </>
                    )}
                  </span>
                </Pill>
              )}
            </>
          }
        >
          <ItemLine>{t('hosts.relayNodes.description')}</ItemLine>
        </Thing>
        <span className="k-relay-summary-end">
          {onMeasure && <ClientRelayNodesMeasureButton onMeasure={onMeasure} />}
          <SetButton
            ref={trigger}
            size="sm"
            iconRight={<Icon icon={ArrowRight01Icon} size={13} />}
            onClick={() => setOpen(true)}
          >
            {t('hosts.relayNodes.changeRegion')}
          </SetButton>
        </span>
      </div>
      <OfficialRelayPickerDialog
        open={open}
        onOpenChange={setOpen}
        nodes={nodes}
        preference={preference}
        onSelect={onSelect}
        onMeasure={onMeasure}
        finalFocus={trigger}
      />
    </>
  )
}

/** Modal picker opened from the 1-row summary: strictly Automatic + official Kettu regions. */
export function OfficialRelayPickerDialog({
  open,
  onOpenChange,
  nodes,
  preference,
  onSelect,
  onMeasure,
  finalFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  nodes: ClientRelayNodes
  preference?: string
  onSelect: (preference: string) => void | Promise<void>
  onMeasure?: () => Promise<void>
  finalFocus?: React.RefObject<HTMLElement | null>
}) {
  const { t } = useTranslation('settings')
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent finalFocus={finalFocus}>
        <SettingsDialogHeader
          title={t('hosts.relayNodes.modalTitle')}
          actions={
            onMeasure ? (
              <ClientRelayNodesMeasureButton
                onMeasure={onMeasure}
                label={t('hosts.relayNodes.reprobe')}
              />
            ) : undefined
          }
        >
          {t('hosts.relayNodes.modalDescription')}
        </SettingsDialogHeader>
        <SettingsDialogBody>
          <ClientRelayNodesCard nodes={nodes} preference={preference} onSelect={onSelect} />
          <div className="k-inset k-inset--callout">
            <Icon icon={InformationCircleIcon} size={15} />
            <span>{t('hosts.relayNodes.modalPerHostNote')}</span>
          </div>
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <DialogClose render={<SetButton size="md" variant="primary" />}>
            {t('hosts.add.done')}
          </DialogClose>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}

/**
 * Official-only radio list: Automatic (recommended) + official Kettu relay regions with live
 * in-use/standby status and measured RTT. Never renders any host's self-hosted own relay.
 */
export function ClientRelayNodesCard({
  nodes,
  preference,
  onSelect,
  error,
}: {
  nodes: ClientRelayNodes
  /** Optional override for immediate optimistic selection state (e.g. desktop settings store). */
  preference?: string
  onSelect: (preference: string) => void | Promise<void>
  error?: string | null
}) {
  const { t, i18n } = useTranslation('settings')
  const [selectError, setSelectError] = useState<string | null>(null)
  const activePreference = officialRelayPreference(preference ?? nodes.preference)

  const choose = (next: string): void => {
    if (next === activePreference) return
    setSelectError(null)
    void Promise.resolve(onSelect(next)).catch((e: unknown) => setSelectError(errorMessage(e)))
  }

  const autoSelected = activePreference === 'auto'

  return (
    <div className="k-block">
      <ControlError error={error ?? selectError} wrap />
      <ul
        className="k-inset k-list k-relay-nodes k-relay-modal-list"
        role="radiogroup"
        aria-label={t('hosts.relayNodes.group')}
      >
        <li className="k-relay-node-item">
          <button
            type="button"
            role="radio"
            aria-checked={autoSelected}
            className="k-list__row k-relay-node"
            data-selected={autoSelected || undefined}
            onClick={() => choose('auto')}
          >
            <span className="k-relay-node__check k-relay-node__check--radio" aria-hidden>
              {autoSelected && <Icon icon={Tick02Icon} size={11} />}
            </span>
            <span className="k-relay-node__text">
              <span className="k-list__name">{t('hosts.relayNodes.auto.name')}</span>
              <span className="k-relay-node__sub">{t('hosts.relayNodes.auto.description')}</span>
            </span>
            <Pill tone="primary">{t('hosts.relayNodes.recommended')}</Pill>
          </button>
        </li>
        {nodes.official.map((node) => {
          const value = `official:${node.id}`
          const selected = activePreference === value
          return (
            <li key={node.url} className="k-relay-node-item">
              <button
                type="button"
                role="radio"
                aria-checked={selected}
                className="k-list__row k-relay-node"
                data-selected={selected || undefined}
                onClick={() => choose(value)}
              >
                <span className="k-relay-node__check k-relay-node__check--radio" aria-hidden>
                  {selected && <Icon icon={Tick02Icon} size={11} />}
                </span>
                <span className="k-list__name">
                  {officialRegionLabel(t, i18n.language, node)}
                </span>
                <ClientNodePill inUse={node.inUse} rtt={node.rtt} />
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function ClientNodePill({ inUse, rtt }: { inUse: boolean; rtt: number | null }) {
  const { t } = useTranslation('settings')
  const state = t(inUse ? 'hosts.relayNodes.state.inUse' : 'hosts.relayNodes.state.standby')
  const tier = relayLatencyTier(rtt)
  const measuredMs = tier !== null && rtt !== null ? Math.round(rtt) || 0 : null

  return (
    <Pill tone={inUse ? 'success' : undefined}>
      {measuredMs !== null && tier !== null ? (
        <span className="k-relay-node__status">
          {state}{' '}
          <span className="k-relay-node__sep" aria-hidden="true">
            ·
          </span>{' '}
          <span className="k-num k-relay-node__latency" data-latency-tier={tier}>
            {t('remote.relay.rtt', { ms: measuredMs })}
          </span>
        </span>
      ) : (
        state
      )}
    </Pill>
  )
}
