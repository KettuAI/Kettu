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
import { useTranslation } from 'react-i18next'
import type { ClientRelayNodes } from '@shared/remote/hosts'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useHostsStore } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { ControlError, Pill, SetButton } from './controls'
import { relayLatencyTier } from './relay-latency'
import {
  groupClientCloudRelays,
  officialRegionLabel,
  summarizeOfficialRelay,
} from './relay-ui-model'
import { regionGroupOf } from '@shared/remote/relay-regions'
import { DeviceTile } from './remote-parts'
import { ItemLine, Thing } from './rows'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from './settings-dialog'
import { attachRelayNodesGlide } from './settings-glide'

/** Subscribes to official relay nodes only while the relay summary row is mounted. */
export function ClientRelayNodesSummaryFromStore() {
  const nodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const preference = useSettingsStore((s) => s.settings.remote.relayPreference)
  if (!nodes || nodes.official.length === 0) return null
  return (
    <ClientRelayNodesSummary
      nodes={nodes}
      preference={preference}
      onSelect={async (next) => {
        await window.kettu.settings.update({ remote: { relayPreference: next } })
      }}
      onMeasure={() => window.kettu.hosts.measureRelays()}
    />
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
  const measuredMs =
    tier !== null && activeNode?.rtt != null ? Math.round(activeNode.rtt) || 0 : null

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
          <ItemLine wrap>
            {t(isWeb ? 'hosts.relayNodes.descriptionWeb' : 'hosts.relayNodes.description')}
          </ItemLine>
          {summary.unavailablePreferenceId && (
            <ItemLine wrap>{t('hosts.relayNodes.unavailableNote')}</ItemLine>
          )}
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
          {t(isWeb ? 'hosts.relayNodes.modalDescriptionWeb' : 'hosts.relayNodes.modalDescription')}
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
  const summary = summarizeOfficialRelay(nodes, preference)

  const choose = (next: string): void => {
    // 按持久化偏好去重：仅浏览不改写原偏好，主动点击「自动」时才显式切回自动。
    if (next === summary.persistedPreference) return
    setSelectError(null)
    void Promise.resolve(onSelect(next)).catch((e: unknown) => setSelectError(errorMessage(e)))
  }

  const autoSelected = summary.activePreference === 'auto'
  const grouped = groupClientCloudRelays(summary.orderedNodes)
  const showGroupHeaders = grouped.official.length > 0 && grouped.community.length > 0

  const renderNodeItem = (node: ClientRelayNodes['official'][number]) => {
    const value = `official:${node.id}`
    const selected = summary.activePreference === value
    const tierGroup = regionGroupOf(node)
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
          <span className="k-list__name k-relay-node__title">
            <span>{officialRegionLabel(t, i18n.language, node)}</span>
            {tierGroup === 'official' ? (
              <Pill className="ks-badge-pro">{t('remote.relay.combo.officialShort')}</Pill>
            ) : (
              <Pill>{t('remote.relay.combo.communityBadge')}</Pill>
            )}
          </span>
          <ClientNodePill inUse={node.inUse} rtt={node.rtt} />
        </button>
      </li>
    )
  }

  return (
    <div className="k-block">
      <ControlError error={error ?? selectError} wrap />
      {summary.unavailablePreferenceId && (
        <p className="k-block-note">{t('hosts.relayNodes.unavailableNote')}</p>
      )}
      <ul
        ref={attachRelayNodesGlide}
        className="k-inset k-list k-relay-nodes k-relay-modal-list"
        role="radiogroup"
        aria-label={t(isWeb ? 'hosts.relayNodes.groupWeb' : 'hosts.relayNodes.group')}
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
        {showGroupHeaders ? (
          <>
            <li className="k-relay-node-group" role="presentation">
              <span>{t('hosts.relayNodes.officialGroupLabel')}</span>
              <Pill className="ks-badge-pro">{t('remote.relay.combo.proBadge')}</Pill>
            </li>
            {grouped.official.map(renderNodeItem)}
            <li className="k-relay-node-group" role="presentation">
              <span>{t('hosts.relayNodes.communityGroupLabel')}</span>
              <Pill>{t('remote.relay.combo.freeBadge')}</Pill>
            </li>
            {grouped.community.map(renderNodeItem)}
          </>
        ) : (
          summary.orderedNodes.map(renderNodeItem)
        )}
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
