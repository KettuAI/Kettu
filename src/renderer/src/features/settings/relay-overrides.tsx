// Settings › Remote access › Relay: per-computer outgoing relay overrides and webhook ingress
// relay selector, keeping all relay choices inside the single Relay card.

import { useRef, useState } from 'react'
import { ArrowRight01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { hostDisplayName, type HostRelayRoute, type HostStatus } from '@shared/remote/hosts'
import { WEBHOOKS_FEATURE } from '@shared/remote/relay'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { RadioGroup } from '@renderer/components/ui/radio-group'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostsStore } from '@renderer/stores/hosts'
import { useRemoteStore } from '@renderer/stores/remote'
import { useSettingsStore } from '@renderer/stores/settings'
import { ControlError, Pill, SetButton, SettingSelect } from './controls'
import { changeHost, hostChainItemLabel, hostHasDualRelay, mainRelayOrigin } from './host-text'
import { relayLatencyTier } from './relay-latency'
import {
  buildHostRelayChain,
  hostRelayRouteFromSlot,
  parseHostRelayRouteUi,
  relayHostLabel,
  type HostRelayPreferenceMode,
} from './relay-ui-model'
import { DeviceTile, HostIcon } from './remote-parts'
import { BlockLine, RowGroup, RowLine, RowShell, RowText, Thing } from './rows'
import {
  Choice,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from './settings-dialog'
import { attachRelayNodesGlide } from './settings-glide'

/**
 * Per-computer outgoing relay route summary row inside Settings › Remote access › Relay.
 * Opens a modal to configure per-host `relayRoute` preferences for paired multi-relay computers.
 */
export function RelayOverridesRow() {
  const { t } = useTranslation('settings')
  const hosts = useHostsStore((s) => s.status?.hosts ?? null)
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const mainRelayUrl = mainRelayOrigin(relayNodes)
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)

  const relayHosts = (hosts ?? []).filter((host) => !host.ssh && !host.wsl)
  const multiRelayHosts = relayHosts.filter((host) =>
    hostHasDualRelay(host, mainRelayUrl, relayNodes),
  )
  const overriddenCount = multiRelayHosts.filter(
    (host) => host.relayRoute !== undefined && host.relayRoute !== 'follow',
  ).length

  const emptyReason =
    relayHosts.length > 0
      ? t('remote.relay.overrides.singleRoute')
      : t('remote.relay.overrides.none')
  const description =
    multiRelayHosts.length === 0
      ? emptyReason
      : overriddenCount > 0
        ? multiRelayHosts.length === 1
          ? t('remote.relay.overrides.customizedSingle')
          : t('remote.relay.overrides.customized', {
              count: overriddenCount,
              total: multiRelayHosts.length,
            })
        : multiRelayHosts.length === 1
          ? t('remote.relay.overrides.allFollowSingle')
          : t('remote.relay.overrides.allFollow', { count: multiRelayHosts.length })

  return (
    <>
      <RowLine text={<RowText name={t('remote.relay.overrides.name')} description={description} />}>
        {multiRelayHosts.length > 0 && (
          <SetButton
            ref={trigger}
            size="sm"
            iconRight={<Icon icon={ArrowRight01Icon} size={13} />}
            onClick={() => setOpen(true)}
          >
            {t('remote.relay.overrides.manage', { count: multiRelayHosts.length })}
          </SetButton>
        )}
      </RowLine>
      <Dialog open={open} onOpenChange={setOpen}>
        <SettingsDialogContent finalFocus={trigger}>
          <SettingsDialogHeader title={t('remote.relay.overrides.dialogTitle')}>
            {t('remote.relay.overrides.dialogDescription')}
          </SettingsDialogHeader>
          <SettingsDialogBody>
            {multiRelayHosts.length === 0 ? (
              <p className="k-block-note">{emptyReason}</p>
            ) : (
              <div className="k-groups">
                {multiRelayHosts.map((host) => (
                  <RowGroup key={host.id}>
                    <RowShell>
                      <HostRelayPreferenceBlock host={host} />
                    </RowShell>
                  </RowGroup>
                ))}
              </div>
            )}
          </SettingsDialogBody>
          <SettingsDialogFooter>
            <DialogClose render={<SetButton size="md" variant="primary" />}>
              {t('hosts.add.done')}
            </DialogClose>
          </SettingsDialogFooter>
        </SettingsDialogContent>
      </Dialog>
    </>
  )
}

/**
 * Per-host relay preference control for a paired computer that advertises >= 2 relays:
 * Follow that computer's setting / Pick the fastest / Prefer a specific relay.
 */
function HostRelayPreferenceBlock({ host }: { host: HostStatus }) {
  const { t } = useTranslation('settings')
  const name = hostDisplayName(host)
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const mainRelayUrl = mainRelayOrigin(relayNodes)
  const chain = buildHostRelayChain(host, relayNodes, mainRelayUrl)
  const persisted: HostRelayRoute = host.relayRoute ?? 'follow'
  const [optimistic, setOptimistic] = useState<HostRelayRoute | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [seenHost, setSeenHost] = useState(persisted)
  if (seenHost !== persisted) {
    setSeenHost(persisted)
    setOptimistic(null)
  }
  const value = optimistic ?? persisted
  const ui = parseHostRelayRouteUi(value, chain)

  const choose = async (next: HostRelayRoute): Promise<void> => {
    setError(null)
    setOptimistic(next)
    const failed = await changeHost(t, host, () => window.kettu.hosts.setRelayRoute(host.id, next))
    if (failed) {
      setOptimistic(null)
      setError(failed)
    }
  }

  const chooseMode = (nextMode: HostRelayPreferenceMode): void => {
    if (nextMode === 'follow') {
      void choose('follow')
      return
    }
    if (nextMode === 'auto') {
      void choose('auto')
      return
    }
    const defaultSlot = ui.preferredSlot ?? chain[0]?.slot
    if (defaultSlot) void choose(hostRelayRouteFromSlot(defaultSlot))
  }

  const preferredItem = chain.find((item) => item.slot === ui.preferredSlot) ?? null
  const preferDescription =
    ui.mode === 'prefer' && preferredItem
      ? t('hosts.page.relayPreference.notePrefer', {
          name,
          target: hostChainItemLabel(t, preferredItem),
        })
      : t('hosts.page.relayPreference.notePreferGeneric', { name })

  return (
    <div className="k-block">
      <BlockLine
        text={
          <Thing
            mark={<DeviceTile icon={<HostIcon platform={host.platform} />} />}
            name={<span className="k-name">{name}</span>}
          />
        }
      >
        <ControlError error={error} />
      </BlockLine>
      {chain.length < 2 ? (
        <p className="k-block-note">{t('remote.relay.overrides.hostSingleRoute', { name })}</p>
      ) : (
        <RadioGroup
          aria-label={t('hosts.page.relayPreference.name')}
          value={ui.mode}
          onValueChange={(next) => chooseMode(next as HostRelayPreferenceMode)}
          className="kettu-sd__choices"
        >
          <Choice
            value="follow"
            checked={ui.mode === 'follow'}
            title={t('hosts.page.relayPreference.follow')}
            description={t('hosts.page.relayPreference.noteFollow', { name })}
          />
          <Choice
            value="auto"
            checked={ui.mode === 'auto'}
            title={t('hosts.page.relayPreference.auto')}
            description={t('hosts.page.relayPreference.noteAuto')}
          />
          <Choice
            value="prefer"
            checked={ui.mode === 'prefer'}
            title={t('hosts.page.relayPreference.prefer')}
            description={preferDescription}
            extra={
              ui.mode === 'prefer' && chain.length > 0 ? (
                <ul
                  ref={attachRelayNodesGlide}
                  className="k-inset k-list k-relay-nodes"
                  role="radiogroup"
                  aria-label={t('hosts.page.relayPreference.preferList')}
                >
                  {chain.map((item) => {
                    const selected = ui.preferredSlot === item.slot
                    const tier = relayLatencyTier(item.rtt)
                    const ms = tier !== null && item.rtt !== null ? Math.round(item.rtt) || 0 : null
                    const label = hostChainItemLabel(t, item)
                    const sub =
                      item.kind === 'own' && item.origin
                        ? item.pinned
                          ? `${relayHostLabel(item.origin)} · ${t('remote.relay.own.state.pinned')}`
                          : relayHostLabel(item.origin)
                        : item.kind === 'official'
                          ? t('remote.relay.combo.supportsRd')
                          : t('hosts.page.rdPath.communitySkippedShort')
                    return (
                      <li key={item.slot} className="k-relay-node-item">
                        <button
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          className="k-list__row k-relay-node"
                          data-selected={selected || undefined}
                          onClick={() => void choose(hostRelayRouteFromSlot(item.slot))}
                        >
                          <span
                            className="k-relay-node__check k-relay-node__check--radio"
                            aria-hidden
                          >
                            {selected && <Icon icon={Tick02Icon} size={11} />}
                          </span>
                          <span className="k-relay-node__text">
                            <span className="k-list__name k-relay-node__title">
                              <span>{label}</span>
                              {item.kind === 'official' && (
                                <Pill className="ks-badge-pro">
                                  {t('remote.relay.combo.proBadge')}
                                </Pill>
                              )}
                              {item.kind === 'community' && (
                                <Pill>{t('remote.relay.combo.freeBadge')}</Pill>
                              )}
                              {item.kind === 'own' && (
                                <Pill>{t('remote.relay.combo.selfHostedBadge')}</Pill>
                              )}
                            </span>
                            <span className="k-relay-node__sub">{sub}</span>
                          </span>
                          {ms !== null && tier !== null ? (
                            <Pill tone={item.active ? 'success' : undefined}>
                              <span
                                className="k-num k-relay-node__latency"
                                data-latency-tier={tier}
                              >
                                {t('remote.relay.rtt', { ms })}
                              </span>
                            </Pill>
                          ) : item.active ? (
                            <Pill tone="success">{t('hosts.relayNodes.state.inUse')}</Pill>
                          ) : null}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              ) : undefined
            }
          />
        </RadioGroup>
      )}
    </div>
  )
}

/**
 * Webhook ingress relay selector inside Settings › Remote access › Relay when this computer has
 * multiple self-hosted relays or an explicit `webhookRelayId` configured.
 */
export function WebhookRelayRow() {
  const { t } = useTranslation('bots')
  const ownRelays = useSettingsStore((s) => s.settings.remote.ownRelays)
  const webhookRelayId = useSettingsStore((s) => s.settings.remote.webhookRelayId)
  const ownReports = useRemoteStore((s) => s.status?.relay?.ownRelays ?? null)
  if (ownRelays.length < 2 && webhookRelayId === null) return null

  const selectWebhookRelay = (next: string): void => {
    const target = next === '' ? null : next
    void window.kettu.settings
      .update({ remote: { webhookRelayId: target } })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  return (
    <RowLine
      text={
        <RowText name={t('manage.webhookRelayName')} description={t('manage.webhookRelayHint')} />
      }
    >
      <SettingSelect
        label={t('manage.webhookRelayName')}
        value={
          webhookRelayId && ownRelays.some((entry) => entry.id === webhookRelayId)
            ? webhookRelayId
            : ''
        }
        options={[
          {
            value: '',
            label: t('manage.webhookRelayAuto'),
            hint: t('manage.webhookRelayAutoHint'),
          },
          ...ownRelays.map((entry) => {
            const report =
              ownReports?.find((r) => r.id === entry.id) ??
              ownReports?.find((r) => r.url === entry.url)
            const hostLabel = relayHostLabel(entry.url)
            const display = entry.name?.trim() ? `${entry.name.trim()} (${hostLabel})` : hostLabel
            const supportsWebhooks = report?.features?.includes(WEBHOOKS_FEATURE)
            const hint = !entry.enabled
              ? t('manage.webhookRelayDisabled')
              : supportsWebhooks === true
                ? t('manage.webhookRelaySupported')
                : supportsWebhooks === false
                  ? t('manage.webhookRelayUnsupported')
                  : hostLabel
            return {
              value: entry.id,
              label: display,
              hint,
            }
          }),
        ]}
        onChange={selectWebhookRelay}
      />
    </RowLine>
  )
}
