// Settings › Remote access › Relay: unified sortable multi-relay combination and failover card
// (with legacy 2-switch fallback for older remote hosts that do not advertise `multiRelay`).

import { useState, type ReactNode } from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  BookOpen01Icon,
  Delete02Icon,
  DragDropVerticalIcon,
  Edit02Icon,
  Key01Icon,
  MoreHorizontalIcon,
  SquareLock01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MAX_ENABLED_OWN_RELAYS,
  MAX_OWN_RELAY_NAME_CHARS,
  MAX_SAVED_OWN_RELAYS,
  relaysTurnedOn,
  type OwnRelayConfig,
} from '@shared/settings'
import { parseRelayLink, type OwnRelayCheck, type OwnRelayProblem } from '@shared/remote/own-relay'
import type { RelayRoutingMode } from '@shared/remote/relay'
import type { OwnRelayReport, RemoteStatus } from '@shared/remote/status'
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
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { TextField } from '@renderer/components/affect/text-field'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { SortableGroup, SortableList } from '@renderer/features/sidebar/sortable-list'
import { errorMessage } from '@renderer/lib/host'
import { useHostContext, useHostHas } from '@renderer/lib/host-features'
import { isHosted, isWeb } from '@renderer/lib/platform'
import { useTextFieldLabels } from '@renderer/lib/text-field-labels'
import { DialogSub } from '@renderer/components/ui/dialog-parts'
import { toast } from '@renderer/components/ui/toast'
import { useAccountStore } from '@renderer/stores/account'
import { shouldShowSyncRelayPushRow, useConfigSyncStore } from '@renderer/stores/config-sync'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostsStore } from '@renderer/stores/hosts'
import { useWebHostStore } from '@renderer/stores/web-host'
import { ClientRelayNodesSummary, ClientRelayNodesSummaryFromStore } from './client-relay-nodes'
import {
  ControlError,
  IconAction,
  LinkButton,
  Pill,
  Segmented,
  SetButton,
  SettingSwitch,
} from './controls'
import { relayLatencyTier } from './relay-latency'
import { RelayOverridesRow, WebhookRelayRow } from './relay-overrides'
import { RemoteBooleanPill } from './remote-parts'
import { RelayNodeDrawer, RelayRegions, RelaySignIn, RetryRelay } from './remote-relay'
import { RemoteCliGuide, type CliGuideCommand } from './remote-cli-guide'
import { useWebRemoteAdmin } from './remote-web-admin'
import { BlockLine, GroupNote, Notice, RowGroup, RowLine, RowShell, RowText } from './rows'
import { SyncRelayPushRow } from './sync-section'
import { errorGroup, relayHostName } from './relay-text'
import { useApply } from './use-apply'
import {
  buildRelayChainEntries,
  buildRoutePreview,
  moveRelaySlotByDelta,
  moveRelaySlotByIndex,
  moveRelaySlotToTop,
  multiRelayDisableWarning,
  relayDisableWarning,
  relayHostLabel,
  type MultiRelayDisableWarning,
  type RelayChainEntry,
  type RelayDisableWarning,
  type RoutePreviewStep,
} from './relay-ui-model'
import { useCloudOffHere } from './use-cloud-off-here'

/** What the legacy single-own form is for. */
type LegacyFormMode = 'new' | 'change' | 'replace'

/** What the multi-relay inline form is doing. */
type MultiFormState =
  | { kind: 'add' }
  | { kind: 'edit'; entry: OwnRelayConfig; keyEnd: string | null }
  | { kind: 'replace'; entry: OwnRelayConfig; keyEnd: string | null }

/** The problems the access key causes; `invalid_name` belongs to the alias field; rest to address. */
const KEY_PROBLEMS: ReadonlySet<OwnRelayProblem> = new Set(['key', 'key_refused'])
const NAME_PROBLEMS: ReadonlySet<OwnRelayProblem> = new Set(['invalid_name'])

const EMPTY_DEVICES: RemoteStatus['devices'] = []
const EMPTY_ONLINE_IDS: RemoteStatus['online'] = []

/** The own relay report from the host, regardless of whether the official relay is active. */
function useOwnReport(): OwnRelayReport | null {
  const { useRemoteStore } = useHostScope()
  return useRemoteStore((s) => s.status?.relay?.own ?? null)
}

/**
 * The end of the access key the host keeps for its own relay, whichever relay is in use; older
 * hosts report it only while their own relay is.
 */
function useKeptKeyEnd(): string | null {
  const { useRemoteStore } = useHostScope()
  const kept = useRemoteStore((s) => s.status?.ownRelayKeyEnd)
  const own = useOwnReport()
  return kept !== undefined ? kept : (own?.keyEnd ?? null)
}

/** Outgoing relay rows ("When this computer connects to other computers") inside the Relay card. */
function OutgoingRelayRows({ showSubhead }: { showSubhead: boolean }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const cloudOff = useCloudOffHere()
  const desktopNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const webNodes = useWebHostStore((s) => s.relayNodes)
  const setWebRelayPreference = useWebHostStore((s) => s.setRelayPreference)
  const measureWebRelays = useWebHostStore((s) => s.measureRelays)

  const isLocalDesktop = !isWeb && hostId === null
  const showDesktopNodes = isLocalDesktop && !cloudOff && (desktopNodes?.official.length ?? 0) > 0
  const showWebNodes = isWeb && isHosted && webNodes !== null && webNodes.official.length > 0
  if (!isLocalDesktop && !showWebNodes) return null

  return (
    <>
      {showSubhead && (
        <div className="k-relay-subhead">
          {t(isWeb ? 'remote.relay.outgoing.headingWeb' : 'remote.relay.outgoing.heading')}
        </div>
      )}
      {showDesktopNodes && (
        <RowShell id="relay-nodes">
          <ClientRelayNodesSummaryFromStore />
        </RowShell>
      )}
      {showWebNodes && (
        <RowShell id="relay-nodes">
          <ClientRelayNodesSummary
            nodes={webNodes}
            onSelect={(next) => {
              setWebRelayPreference?.(next)
            }}
            onMeasure={measureWebRelays ?? undefined}
          />
        </RowShell>
      )}
      {isLocalDesktop && (
        <RowShell id="relay-overrides">
          <RelayOverridesRow />
        </RowShell>
      )}
    </>
  )
}

/** Extra rows appended inside the unified Relay card: webhook relay, sync push, and outgoing relay. */
function RelayCardExtras({ enabled, showSync }: { enabled: boolean; showSync: boolean }) {
  const { hostId, useSettingsStore } = useHostScope()
  const ownRelays = useSettingsStore((s) => s.settings.remote.ownRelays)
  const webhookRelayId = useSettingsStore((s) => s.settings.remote.webhookRelayId)
  const syncState = useConfigSyncStore((s) => s.state)
  const isLocalDesktop = !isWeb && hostId === null
  const showWebhookRelay =
    enabled && isLocalDesktop && (ownRelays.length >= 2 || webhookRelayId !== null)
  const showSyncPush =
    enabled && isLocalDesktop && showSync && shouldShowSyncRelayPushRow(syncState)

  return (
    <>
      {showWebhookRelay && (
        <RowShell id="webhook-relay">
          <WebhookRelayRow />
        </RowShell>
      )}
      {showSyncPush && (
        <RowShell id="relay-push">
          <SyncRelayPushRow />
        </RowShell>
      )}
      <OutgoingRelayRows showSubhead />
    </>
  )
}

/** Settings › Remote access › Relay card: unified multi-relay chain or legacy fallback for older hosts. */
export function RelayCard({
  enabled = true,
  showSync = false,
}: {
  enabled?: boolean
  showSync?: boolean
}) {
  const multiRelay = useHostHas('multiRelay') !== false
  if (!enabled) {
    return (
      <RowGroup>
        <OutgoingRelayRows showSubhead />
      </RowGroup>
    )
  }
  const extras = <RelayCardExtras enabled={enabled} showSync={showSync} />
  return multiRelay ? <MultiRelayCard extras={extras} /> : <LegacyRelayCard extras={extras} />
}

/** Unified sortable multi-relay combination & failover card. */
function MultiRelayCard({ extras }: { extras?: ReactNode }) {
  const { t } = useTranslation(['settings', 'common'])
  const { api, hostId, useSettingsStore, useRemoteStore } = useHostScope()
  const webRemoteAdmin = useWebRemoteAdmin()
  const remoteSwitch = useHostHas('remoteSwitch')
  const isDaemon = remoteSwitch === false
  const hostKindKnown = remoteSwitch !== null
  const readOnly = hostId !== null || (isWeb && !webRemoteAdmin)
  const cloudOff = useCloudOffHere()
  const onHost = useHostContext()
  const canOwn = useHostHas('ownRelay') !== false

  const relayMode = useSettingsStore((s) => s.settings.remote.relayMode)
  const officialRelay = useSettingsStore((s) => s.settings.remote.officialRelay)
  const communityRelay = useSettingsStore((s) => s.settings.remote.communityRelay)
  const ownRelays = useSettingsStore((s) => s.settings.remote.ownRelays)
  const relayOrder = useSettingsStore((s) => s.settings.remote.relayOrder)

  const relayReport = useRemoteStore((s) => s.status?.relay)
  const devices = useRemoteStore((s) => s.status?.devices ?? EMPTY_DEVICES)
  const onlineIds = useRemoteStore((s) => s.status?.online ?? EMPTY_ONLINE_IDS)
  const account = useAccountStore((s) => s.status)

  const isLocalHost = hostId === null && !isWeb
  const signedIn = isLocalHost
    ? account?.state === 'signed-in'
    : relayReport?.state !== 'signed_out'
  const accountRelayGroups =
    (isLocalHost || isWeb) && account?.state === 'signed-in' ? account.relayGroups : null
  const manageUrl = account?.state === 'signed-in' ? account.manageUrl : null

  const entries = buildRelayChainEntries({
    relayOrder,
    relayMode,
    officialRelay,
    communityRelay,
    ownRelays,
    relayReport,
    cloudOff,
    signedIn,
    accountRelayGroups,
  })
  const slotOrder = entries.map((entry) => entry.slot)
  const enabledEntries = entries.filter((entry) => entry.enabled)
  const enabledSlots = enabledEntries.map((entry) => entry.slot)
  const enabledOwnCount = ownRelays.filter((entry) => entry.enabled).length
  const preview = buildRoutePreview(entries, relayMode)
  const offlineCount = devices.filter((device) => !onlineIds.includes(device.id)).length

  const [apply, applyError] = useApply()
  const [actionError, setActionError] = useState<string | null>(null)
  const [busySlot, setBusySlot] = useState<string | null>(null)
  const [expandedPools, setExpandedPools] = useState<{ official: boolean; community: boolean }>({
    official: false,
    community: false,
  })
  const [formState, setFormState] = useState<MultiFormState | null>(null)
  const [confirmDisable, setConfirmDisable] = useState<MultiRelayDisableWarning | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<{
    entry: OwnRelayConfig
    warning: MultiRelayDisableWarning | null
  } | null>(null)

  const runModeChange = (next: RelayRoutingMode): void => {
    setActionError(null)
    void api.remote.setRelayMode(next).catch((e: unknown) => setActionError(errorMessage(e)))
  }

  const runReorder = (nextOrder: string[] | null): void => {
    if (!nextOrder || readOnly) return
    setActionError(null)
    void api.remote.reorderRelays(nextOrder).catch((e: unknown) => setActionError(errorMessage(e)))
  }

  const relayEntryLabel = (entry: RelayChainEntry): string =>
    entry.kind === 'official'
      ? t('remote.relay.combo.officialShort')
      : entry.kind === 'community'
        ? t('remote.relay.combo.communityShort')
        : entry.name?.trim() || (entry.url ? relayHostLabel(entry.url) : '')

  const notifyRelayDisabled = (entry: RelayChainEntry): void => {
    const name = relayEntryLabel(entry)
    if (!name) return
    toast(
      entry.kind === 'own'
        ? t('remote.relay.combo.disabledOwnToast', { name })
        : t('remote.relay.combo.disabledBuiltinToast', { name }),
      {
        label: t('common:actions.undo'),
        onClick: () => executeToggleSlot(entry, true),
      },
    )
  }

  const executeToggleSlot = (
    entry: RelayChainEntry,
    next: boolean,
    options?: { notifyOnDisable?: boolean },
  ): void => {
    setActionError(null)
    if (entry.kind === 'official') {
      apply({ remote: { officialRelay: next } })
      if (!next && options?.notifyOnDisable) notifyRelayDisabled(entry)
      return
    }
    if (entry.kind === 'community') {
      apply({ remote: { communityRelay: next } })
      if (!next && options?.notifyOnDisable) notifyRelayDisabled(entry)
      return
    }
    setBusySlot(entry.slot)
    void api.remote
      .updateOwnRelay({ id: entry.id, enabled: next })
      .then((res) => {
        if (!res.ok) {
          setActionError(t(`remote.relay.own.problem.${res.problem}`))
        } else if (!next && options?.notifyOnDisable) {
          notifyRelayDisabled(entry)
        }
      })
      .catch((e: unknown) => setActionError(errorMessage(e)))
      .finally(() => setBusySlot((cur) => (cur === entry.slot ? null : cur)))
  }

  const requestToggleSlot = (entry: RelayChainEntry, next: boolean): void => {
    if (readOnly || entry.lockedReason !== null) return
    if (next) {
      executeToggleSlot(entry, true)
      return
    }
    const warning = multiRelayDisableWarning({
      targetSlot: entry.slot,
      action: 'disable',
      enabledSlots,
      devices,
      onlineIds,
    })
    if (warning?.leavesNone) {
      setConfirmDisable(warning)
      return
    }
    executeToggleSlot(entry, false, { notifyOnDisable: enabledSlots.length > 1 })
  }

  const requestRemoveOwn = (entry: OwnRelayConfig): void => {
    const slot = `own:${entry.id}`
    const warning = multiRelayDisableWarning({
      targetSlot: slot,
      action: 'remove',
      enabledSlots,
      devices,
      onlineIds,
    })
    setConfirmRemove({ entry, warning })
  }

  const settleDisable = (proceed: boolean): void => {
    const pending = confirmDisable
    setConfirmDisable(null)
    if (!proceed || !pending) return
    const target = entries.find((entry) => entry.slot === pending.targetSlot)
    if (target) executeToggleSlot(target, false)
  }

  const settleRemove = (proceed: boolean): void => {
    const pending = confirmRemove
    setConfirmRemove(null)
    if (!proceed || !pending) return
    setActionError(null)
    const slot = `own:${pending.entry.id}`
    setBusySlot(slot)
    void api.remote
      .removeOwnRelay(pending.entry.id)
      .then(() => {
        setFormState((cur) =>
          cur && cur.kind !== 'add' && cur.entry.id === pending.entry.id ? null : cur,
        )
      })
      .catch((e: unknown) => setActionError(errorMessage(e)))
      .finally(() => setBusySlot((cur) => (cur === slot ? null : cur)))
  }

  const stepLabel = (step: RoutePreviewStep): string => {
    if (step.kind === 'official') return t('remote.relay.combo.officialShort')
    if (step.kind === 'community') return t('remote.relay.combo.communityShort')
    return step.name?.trim() || (step.url ? relayHostLabel(step.url) : step.id)
  }

  const hostName = onHost.host ?? ''
  const relayFooterSummary = isDaemon
    ? t(
        isWeb
          ? hostName
            ? 'remote.cliGuide.relayWeb'
            : 'remote.cliGuide.relayWebGeneric'
          : hostName
            ? 'remote.cliGuide.relayDaemon'
            : 'remote.cliGuide.relayDaemonGeneric',
        { host: hostName },
      )
    : t(hostName ? 'remote.cliGuide.relayDesktop' : 'remote.cliGuide.relayDesktopGeneric', {
        host: hostName,
      })
  const orderSample = slotOrder.join(' ')
  const relayFooterCommands: CliGuideCommand[] | undefined = isDaemon
    ? [
        ...(isWeb
          ? [{ command: 'kettu web-admin on', label: t('remote.cliGuide.cmdWebAdmin') }]
          : []),
        { command: 'kettu relay list', label: t('remote.cliGuide.cmdRelayList') },
        { command: "kettu relay add '<link>'", label: t('remote.cliGuide.cmdRelayAdd') },
        {
          command: `kettu relay order ${orderSample}`,
          label: t('remote.cliGuide.cmdRelayOrder'),
        },
        {
          command: `kettu relay mode ${relayMode === 'priority' ? 'auto' : 'priority'}`,
          label: t(
            relayMode === 'priority'
              ? 'remote.cliGuide.cmdRelayModeAuto'
              : 'remote.cliGuide.cmdRelayModePriority',
          ),
        },
      ]
    : undefined

  const canAddMore = !readOnly && canOwn && ownRelays.length < MAX_SAVED_OWN_RELAYS
  const combinedError = actionError ?? applyError

  return (
    <>
      <RowGroup>
        {enabledEntries.length >= 2 && (
          <RowShell id="relay-strategy">
            <div className="k-block">
              <BlockLine
                text={
                  <RowText
                    name={t('remote.relay.combo.strategyName')}
                    description={t(
                      relayMode === 'priority'
                        ? 'remote.relay.combo.strategyDescPriority'
                        : 'remote.relay.combo.strategyDescAuto',
                    )}
                  />
                }
              >
                {readOnly ? (
                  <Pill>
                    {t(
                      relayMode === 'priority'
                        ? 'remote.relay.combo.modePriority'
                        : 'remote.relay.combo.modeAuto',
                    )}
                  </Pill>
                ) : (
                  <Segmented<RelayRoutingMode>
                    size="md"
                    label={t('remote.relay.combo.strategyName')}
                    value={relayMode}
                    options={[
                      { value: 'priority', label: t('remote.relay.combo.modePriority') },
                      { value: 'auto', label: t('remote.relay.combo.modeAuto') },
                    ]}
                    onChange={runModeChange}
                  />
                )}
              </BlockLine>
              <div className="k-relay-preview" aria-label={t('remote.relay.combo.previewLabel')}>
                <div className="k-relay-preview__line">
                  <span className="k-relay-preview__tag">
                    {t('remote.relay.combo.previewNormal')}
                  </span>
                  <span className="k-relay-preview__chain">
                    <span className="k-relay-preview__node k-relay-preview__node--base">
                      {t('remote.relay.combo.lanDirect')}
                    </span>
                    {preview.normal.map((step) => (
                      <span key={step.slot} className="k-relay-preview__seg">
                        <span className="k-relay-preview__arrow" aria-hidden>
                          →
                        </span>
                        <span className="k-relay-preview__node">
                          {step.rank !== null && (
                            <span className="k-num k-relay-preview__rank">#{step.rank}</span>
                          )}
                          <span>{stepLabel(step)}</span>
                          {step.bestRtt !== null && (
                            <span className="k-num k-relay-preview__rtt">
                              {t('remote.relay.rtt', { ms: Math.round(step.bestRtt) })}
                            </span>
                          )}
                        </span>
                      </span>
                    ))}
                  </span>
                </div>
                <div className="k-relay-preview__line">
                  <span className="k-relay-preview__tag">{t('remote.relay.combo.previewRd')}</span>
                  <span className="k-relay-preview__chain">
                    <span className="k-relay-preview__node k-relay-preview__node--base">
                      {t('remote.relay.combo.directP2pFirst')}
                    </span>
                    {preview.remoteDesktop.map((step) => (
                      <span key={step.slot} className="k-relay-preview__seg">
                        <span className="k-relay-preview__arrow" aria-hidden>
                          →
                        </span>
                        <span className="k-relay-preview__node">
                          <span>{stepLabel(step)}</span>
                        </span>
                      </span>
                    ))}
                    {preview.skippedCommunityForRd && (
                      <span className="k-relay-preview__skip">
                        {t('remote.relay.combo.rdSkipsCommunity')}
                      </span>
                    )}
                  </span>
                </div>
              </div>
            </div>
          </RowShell>
        )}

        {combinedError && (
          <RowShell>
            <div className="k-block">
              <ControlError error={combinedError} wrap />
            </div>
          </RowShell>
        )}

        <SortableList
          className="k-sort-rows"
          onMove={(from, to) => runReorder(moveRelaySlotByIndex(slotOrder, from, to))}
        >
          {entries.map((entry, index) => {
            const isEditingThis =
              !readOnly &&
              formState !== null &&
              formState.kind !== 'add' &&
              entry.kind === 'own' &&
              formState.entry.id === entry.id
            const drawerOpen =
              entry.kind === 'official'
                ? expandedPools.official
                : entry.kind === 'community'
                  ? expandedPools.community
                  : false
            return (
              <SortableGroup
                key={entry.slot}
                id={entry.slot}
                index={index}
                disabled={readOnly || entries.length < 2}
                className="k-sort-row"
              >
                {(handleRef) => (
                  <RowShell
                    id={
                      entry.kind === 'official'
                        ? 'relay'
                        : entry.kind === 'own' &&
                            index === entries.findIndex((e) => e.kind === 'own')
                          ? 'own-relay'
                          : undefined
                    }
                  >
                    <RelayChainRow
                      entry={entry}
                      index={index}
                      total={entries.length}
                      readOnly={readOnly}
                      busy={busySlot === entry.slot}
                      manageUrl={manageUrl}
                      showSignIn={entry.kind === 'community' && entry.lockedReason === 'signed_out'}
                      drawerOpen={drawerOpen}
                      handleRef={handleRef}
                      onToggleDrawer={() => {
                        if (entry.kind === 'official') {
                          setExpandedPools((prev) => ({ ...prev, official: !prev.official }))
                        } else if (entry.kind === 'community') {
                          setExpandedPools((prev) => ({ ...prev, community: !prev.community }))
                        }
                      }}
                      onMoveDelta={(delta) =>
                        runReorder(moveRelaySlotByDelta(slotOrder, entry.slot, delta))
                      }
                      onMoveTop={() => runReorder(moveRelaySlotToTop(slotOrder, entry.slot))}
                      onToggle={(next) => requestToggleSlot(entry, next)}
                      onEditOwn={(mode) => {
                        if (!entry.ownConfig) return
                        setActionError(null)
                        setFormState({
                          kind: mode,
                          entry: entry.ownConfig,
                          keyEnd: entry.ownReport?.keyEnd ?? null,
                        })
                      }}
                      onRemoveOwn={() => {
                        if (entry.ownConfig) requestRemoveOwn(entry.ownConfig)
                      }}
                    />
                    {drawerOpen && entry.enabled && entry.regions.length > 0 && (
                      <div className="k-relay-row-drawer">
                        <RelayNodeDrawer regions={entry.regions} />
                      </div>
                    )}
                    {isEditingThis && (
                      <div className="k-relay-row-form">
                        <MultiOwnRelayForm
                          state={formState}
                          offlineCount={offlineCount}
                          onCancel={() => setFormState(null)}
                          onDone={() => setFormState(null)}
                        />
                      </div>
                    )}
                  </RowShell>
                )}
              </SortableGroup>
            )
          })}
        </SortableList>

        {!readOnly && canOwn && (
          <RowShell id="add-own-relay">
            {formState?.kind === 'add' ? (
              <MultiOwnRelayForm
                state={formState}
                offlineCount={offlineCount}
                onCancel={() => setFormState(null)}
                onDone={() => setFormState(null)}
              />
            ) : (
              <div className="ui-sg-row k-relay-chain-foot">
                <span className="k-relay-chain-foot__left">
                  <SetButton
                    variant="secondary"
                    size="sm"
                    disabled={!canAddMore}
                    icon={<Icon icon={Add01Icon} size={14} />}
                    onClick={() => {
                      setActionError(null)
                      setFormState({ kind: 'add' })
                    }}
                  >
                    {t('remote.relay.combo.addOwn')}
                  </SetButton>
                  {ownRelays.length >= MAX_SAVED_OWN_RELAYS && (
                    <span className="k-relay-chain-foot__hint">
                      {t('remote.relay.combo.limitReachedHint', { max: MAX_SAVED_OWN_RELAYS })}
                    </span>
                  )}
                </span>
                <span className="k-relay-chain-foot__meta k-num">
                  {ownRelays.length > 0
                    ? t('remote.relay.combo.ownQuota', {
                        saved: ownRelays.length,
                        maxSaved: MAX_SAVED_OWN_RELAYS,
                        enabled: enabledOwnCount,
                        maxEnabled: MAX_ENABLED_OWN_RELAYS,
                      })
                    : t('remote.relay.combo.ownEmptyHint')}
                </span>
              </div>
            )}
          </RowShell>
        )}

        {readOnly && hostKindKnown && (
          <RowShell>
            <RemoteCliGuide summary={relayFooterSummary} commands={relayFooterCommands} />
          </RowShell>
        )}
        {extras}
      </RowGroup>

      {!readOnly && (
        <AlertDialog
          open={confirmDisable !== null}
          onOpenChange={(open) => !open && settleDisable(false)}
        >
          <AlertDialogContent>
            {(() => {
              const target = confirmDisable
                ? entries.find((entry) => entry.slot === confirmDisable.targetSlot)
                : null
              const targetName = target
                ? target.kind === 'official'
                  ? t('remote.relay.combo.officialShort')
                  : target.kind === 'community'
                    ? t('remote.relay.combo.communityShort')
                    : target.name?.trim() || (target.url ? relayHostLabel(target.url) : '')
                : ''
              const sep = t('common:dialog.listSep')
              return (
                <>
                  <AlertDialogHeader>
                    <AlertDialogTitle>
                      {confirmDisable?.leavesNone
                        ? targetName
                          ? t('remote.relay.confirm.offTitle', { name: targetName })
                          : t('remote.relay.confirm.offTitleGeneric')
                        : t('remote.relay.combo.disableOneTitle', { name: targetName })}
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                      {confirmDisable?.leavesNone
                        ? t('remote.relay.confirm.offBody', {
                            count: confirmDisable.affectedCount,
                            ...onHost,
                          })
                        : confirmDisable && confirmDisable.offlineNames.length > 0
                          ? t('remote.relay.combo.disableOneOfflineBody', {
                              count: confirmDisable.affectedCount,
                              names: confirmDisable.offlineNames.slice(0, 2).join(sep),
                            })
                          : t('remote.relay.combo.disableOneBody', {
                              count: confirmDisable?.affectedCount ?? 0,
                              ...onHost,
                            })}
                    </AlertDialogDescription>
                    {confirmDisable?.leavesNone && (
                      <DialogSub>{t('remote.relay.confirm.offSub')}</DialogSub>
                    )}
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
                    <AlertDialogAction onClick={() => settleDisable(true)}>
                      {confirmDisable?.leavesNone
                        ? t('remote.relay.confirm.offConfirm')
                        : t('remote.relay.combo.disableOneConfirm')}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </>
              )
            })()}
          </AlertDialogContent>
        </AlertDialog>
      )}

      {!readOnly && (
        <AlertDialog
          protected
          surface="confirm"
          open={confirmRemove !== null}
          onOpenChange={(open) => !open && settleRemove(false)}
        >
          <AlertDialogContent>
            {(() => {
              const relayName =
                confirmRemove?.entry.name?.trim() ||
                (confirmRemove ? relayHostLabel(confirmRemove.entry.url) : '')
              const sep = t('common:dialog.listSep')
              return (
                <>
                  <AlertDialogHeader>
                    <AlertDialogTitle>
                      {t('remote.relay.combo.removeTitle', { name: relayName })}
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                      {confirmRemove?.warning?.leavesNone
                        ? t('remote.relay.combo.removeLastBody', {
                            count: confirmRemove.warning.affectedCount,
                            ...onHost,
                          })
                        : confirmRemove?.warning && confirmRemove.warning.offlineNames.length > 0
                          ? t('remote.relay.combo.removeOfflineBody', {
                              count: confirmRemove.warning.affectedCount,
                              names: confirmRemove.warning.offlineNames.slice(0, 2).join(sep),
                            })
                          : t('remote.relay.combo.removeBody', { name: relayName })}
                    </AlertDialogDescription>
                    {confirmRemove?.warning?.leavesNone && (
                      <DialogSub>{t('remote.relay.confirm.offSub')}</DialogSub>
                    )}
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
                    <AlertDialogAction variant="destructive" onClick={() => settleRemove(true)}>
                      {t('remote.relay.combo.removeConfirm')}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </>
              )
            })()}
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  )
}

function RelayChainRow({
  entry,
  index,
  total,
  readOnly,
  busy,
  manageUrl,
  showSignIn,
  drawerOpen,
  handleRef,
  onToggleDrawer,
  onMoveDelta,
  onMoveTop,
  onToggle,
  onEditOwn,
  onRemoveOwn,
}: {
  entry: RelayChainEntry
  index: number
  total: number
  readOnly: boolean
  busy: boolean
  manageUrl: string | null
  showSignIn: boolean
  drawerOpen: boolean
  handleRef: (element: Element | null) => void
  onToggleDrawer: () => void
  onMoveDelta: (delta: -1 | 1) => void
  onMoveTop: () => void
  onToggle: (next: boolean) => void
  onEditOwn: (mode: 'edit' | 'replace') => void
  onRemoveOwn: () => void
}) {
  const { t } = useTranslation('settings')
  const title =
    entry.kind === 'official'
      ? t('remote.relay.combo.officialName')
      : entry.kind === 'community'
        ? t('remote.relay.combo.communityName')
        : entry.name?.trim() || (entry.url ? relayHostLabel(entry.url) : entry.id)

  const dragLabel = t('remote.relay.combo.dragLabel', { name: title })
  const locked = entry.lockedReason !== null
  const canExpandDrawer =
    (entry.kind === 'official' || entry.kind === 'community') &&
    entry.enabled &&
    entry.regions.length > 0

  const ownConn = entry.ownReport?.connection
  const ownRefused =
    entry.kind === 'own' &&
    entry.enabled &&
    (!entry.ownReport ||
      ((ownConn?.state === 'refused' || ownConn?.state === 'retrying') &&
        errorGroup(ownConn.error) === 'refused'))
  const ownRetrying =
    entry.kind === 'own' &&
    entry.enabled &&
    !ownRefused &&
    (ownConn?.state === 'retrying' || ownConn?.state === 'conflict')

  return (
    <div
      className="ui-sg-row k-sort-line k-relay-chain-row"
      data-locked={locked || undefined}
      data-off={(!entry.enabled && !locked) || undefined}
    >
      {!readOnly && (
        <button
          ref={handleRef}
          type="button"
          className="k-sort-handle"
          aria-label={dragLabel}
          title={dragLabel}
          disabled={total < 2}
        >
          <Icon icon={DragDropVerticalIcon} size={16} />
        </button>
      )}
      <span className="ui-sg-label k-relay-chain-row__body">
        <b className="k-relay-chain-row__title">
          {entry.rank !== null && (
            <span className="k-relay-rank k-num" data-primary={entry.rank === 1 || undefined}>
              {entry.rank === 1
                ? t('remote.relay.combo.rankPrimary')
                : entry.rank === 2
                  ? t('remote.relay.combo.rankBackup')
                  : `#${entry.rank}`}
            </span>
          )}
          <span className="k-name" title={title}>
            {title}
          </span>
          {entry.kind === 'official' && (
            <Pill className="ks-badge-pro">{t('remote.relay.combo.proBadge')}</Pill>
          )}
          {entry.kind === 'community' && <Pill>{t('remote.relay.combo.freeUnlimitedBadge')}</Pill>}
          {entry.kind === 'own' && (
            <Pill>
              {t(
                entry.ownConfig?.pin || entry.ownReport?.pinned
                  ? 'remote.relay.combo.selfHostedPinnedBadge'
                  : 'remote.relay.combo.selfHostedBadge',
              )}
            </Pill>
          )}
        </b>
        <small className="k-relay-chain-row__meta">
          <RelayEntryStatusPill entry={entry} />
          <RelayEntrySubtitle entry={entry} />
        </small>
      </span>

      <span className="ui-sg-control k-relay-chain-row__controls">
        {!readOnly && total > 1 && (
          <span className="k-relay-reorder-btns">
            <IconAction
              size="sm"
              label={t('remote.relay.combo.moveUp', { name: title })}
              icon={ArrowUp01Icon}
              disabled={index === 0}
              onClick={() => onMoveDelta(-1)}
            />
            <IconAction
              size="sm"
              label={t('remote.relay.combo.moveDown', { name: title })}
              icon={ArrowDown01Icon}
              disabled={index === total - 1}
              onClick={() => onMoveDelta(1)}
            />
          </span>
        )}
        {entry.kind === 'official' &&
          entry.lockedReason === 'pro_required' &&
          !readOnly &&
          manageUrl && (
            <LinkButton href={manageUrl} variant="primary" size="sm">
              {t('remote.relay.combo.upgradePro')}
            </LinkButton>
          )}
        {showSignIn && !readOnly && <RelaySignIn />}
        {canExpandDrawer && (
          <SetButton
            size="sm"
            variant="ghost"
            aria-expanded={drawerOpen}
            iconRight={<Icon icon={drawerOpen ? ArrowUp01Icon : ArrowDown01Icon} size={13} />}
            onClick={onToggleDrawer}
          >
            {t('remote.relay.combo.nodesCount', { count: entry.regions.length })}
          </SetButton>
        )}
        {ownRefused && !readOnly && (
          <SetButton size="sm" variant="primary" onClick={() => onEditOwn('replace')}>
            {t('remote.relay.own.pasteLink')}
          </SetButton>
        )}
        {ownRetrying && <RetryRelay />}
        {entry.kind === 'own' && !readOnly && (
          <Dropdown
            align="end"
            items={[
              {
                label: t('remote.relay.combo.moveToTop'),
                icon: ArrowUp01Icon,
                disabled: index === 0,
                onSelect: onMoveTop,
              },
              {
                label: t('remote.relay.combo.editOwn'),
                icon: Edit02Icon,
                onSelect: () => onEditOwn('edit'),
              },
              {
                label: t('remote.relay.combo.replaceKey'),
                icon: Key01Icon,
                onSelect: () => onEditOwn('replace'),
              },
              {
                label: t('remote.relay.combo.removeOwn'),
                icon: Delete02Icon,
                danger: true,
                divider: true,
                onSelect: onRemoveOwn,
              },
            ]}
            trigger={({ open, toggle }) => (
              <SetButton
                variant="ghost"
                size="sm"
                aria-label={t('remote.relay.combo.moreActions', { name: title })}
                aria-haspopup="menu"
                aria-expanded={open}
                icon={<Icon icon={MoreHorizontalIcon} size={15} />}
                onClick={toggle}
              />
            )}
          />
        )}
        {readOnly ? (
          <RemoteBooleanPill value={entry.enabled} />
        ) : (
          <SettingSwitch
            label={title}
            checked={entry.enabled}
            disabled={locked || busy}
            onChange={onToggle}
          />
        )}
      </span>
    </div>
  )
}

function RelayEntryStatusPill({ entry }: { entry: RelayChainEntry }) {
  const { t } = useTranslation('settings')
  if (entry.lockedReason === 'pro_required') {
    return (
      <Pill>
        <Icon icon={SquareLock01Icon} size={11} />
        {t('remote.relay.combo.lockedPro')}
      </Pill>
    )
  }
  if (entry.lockedReason === 'local') {
    return <Pill>{t('remote.relay.combo.lockedLocal')}</Pill>
  }
  if (entry.lockedReason === 'signed_out') {
    return <Pill>{t('remote.relay.combo.lockedSignedOut')}</Pill>
  }
  if (!entry.enabled) {
    return <Pill>{t('remote.relay.combo.stateOff')}</Pill>
  }
  const tier = relayLatencyTier(entry.bestRtt)
  const ms = tier !== null && entry.bestRtt !== null ? Math.round(entry.bestRtt) || 0 : null

  if (entry.connected) {
    const label =
      entry.kind !== 'own' && entry.connectedRegionCount > 0
        ? t('remote.relay.combo.connectedRegions', { count: entry.connectedRegionCount })
        : t('remote.relay.state.connected')
    return (
      <Pill tone="success">
        <span className="k-relay-node__status">
          {label}
          {ms !== null && tier !== null && (
            <>
              {' '}
              <span className="k-relay-node__sep" aria-hidden="true">
                ·
              </span>{' '}
              <span className="k-num k-relay-node__latency" data-latency-tier={tier}>
                {t('remote.relay.rtt', { ms })}
              </span>
            </>
          )}
        </span>
      </Pill>
    )
  }
  if (entry.connecting) {
    return <Pill>{t('remote.relay.state.connecting')}</Pill>
  }
  if (entry.failed) {
    if (entry.kind === 'own') {
      const conn = entry.ownReport?.connection
      const text = !entry.ownReport
        ? t('remote.relay.own.state.noKey')
        : conn?.state === 'conflict'
          ? t('remote.relay.state.conflict')
          : conn && (conn.state === 'retrying' || conn.state === 'refused')
            ? t(`remote.relay.own.state.${errorGroup(conn.error)}`)
            : t('remote.relay.own.state.unreachable')
      return <Pill tone="warning">{text}</Pill>
    }
    return <Pill tone="warning">{t('remote.relay.state.unreachable')}</Pill>
  }
  return <Pill>{t('remote.relay.state.standby')}</Pill>
}

function RelayEntrySubtitle({ entry }: { entry: RelayChainEntry }) {
  const { t } = useTranslation('settings')
  if (entry.kind === 'official') {
    if (entry.lockedReason === 'local') {
      return <>{t('remote.relay.official.descriptionLocal')}</>
    }
    if (entry.lockedReason === 'signed_out') {
      return <>{t('remote.relay.combo.officialSignedOut')}</>
    }
    if (entry.lockedReason === 'pro_required') {
      return <>{t('remote.relay.combo.officialProNote')}</>
    }
    return <>{t('remote.relay.combo.officialDesc')}</>
  }
  if (entry.kind === 'community') {
    if (entry.lockedReason === 'local') {
      return <>{t('remote.relay.combo.communityLocal')}</>
    }
    if (entry.lockedReason === 'signed_out') {
      return <>{t('remote.relay.combo.communitySignedOut')}</>
    }
    return <>{t('remote.relay.combo.communityDesc')}</>
  }
  const keyEnd = entry.ownReport?.keyEnd ?? null
  return (
    <>
      {entry.url && (
        <span data-selectable="" className="k-mono">
          {relayHostLabel(entry.url)}
        </span>
      )}
      {keyEnd && (
        <>
          <span aria-hidden> · </span>
          <span className="k-mono">krk_••••{keyEnd}</span>
        </>
      )}
      <span aria-hidden> · </span>
      <span>{t('remote.relay.combo.supportsRd')}</span>
    </>
  )
}

type CheckPhase =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'failed'; problem: OwnRelayProblem }
  | { kind: 'error'; message: string }

/** The address with https when none was typed, since an own relay is reached over https. */
function withScheme(text: string): string {
  const trimmed = text.trim()
  return trimmed === '' || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

/** Inline add/edit/replace-key form for a self-hosted relay in the unified multi-relay card. */
function MultiOwnRelayForm({
  state,
  offlineCount,
  onCancel,
  onDone,
}: {
  state: MultiFormState
  offlineCount: number
  onCancel: () => void
  onDone: () => void
}) {
  const { t } = useTranslation('settings')
  const fieldLabels = useTextFieldLabels()
  const { api } = useHostScope()
  const onHost = useHostContext()
  const initialEntry = state.kind === 'add' ? null : state.entry
  const keptEnd = state.kind === 'add' ? null : state.keyEnd

  const [address, setAddress] = useState(initialEntry?.url ?? '')
  const [key, setKey] = useState('')
  const [name, setName] = useState(initialEntry?.name ?? '')
  const [pinned, setPinned] = useState<{ url: string; pin: string } | null>(
    initialEntry?.pin ? { url: initialEntry.url, pin: initialEntry.pin } : null,
  )
  const [phase, setPhase] = useState<CheckPhase>({ kind: 'idle' })

  const url = withScheme(address)
  const pin = pinned && pinned.url === url ? pinned.pin : null
  const keepsKey = state.kind === 'edit' && keptEnd !== null
  const checking = phase.kind === 'checking'
  const addressChanged =
    initialEntry !== null && url !== '' && (url !== initialEntry.url || pin !== initialEntry.pin)
  const warnsOffline = offlineCount > 0 && state.kind === 'edit' && addressChanged

  const take = (text: string, into: 'address' | 'key'): void => {
    setPhase({ kind: 'idle' })
    const link = text.includes('#') ? parseRelayLink(text) : null
    if (link?.key) {
      setAddress(link.url)
      setKey(link.key)
      setPinned(link.pin ? { url: link.url, pin: link.pin } : null)
      return
    }
    if (into === 'address') setAddress(text)
    else setKey(text)
  }

  const submit = (): void => {
    if (checking) return
    if (url === '') return setPhase({ kind: 'failed', problem: 'address' })
    const typedKey = key.trim()
    if (typedKey === '' && !keepsKey) return setPhase({ kind: 'failed', problem: 'key' })
    const trimmedName = name.trim()
    if ([...trimmedName].length > MAX_OWN_RELAY_NAME_CHARS) {
      return setPhase({ kind: 'failed', problem: 'invalid_name' })
    }
    setPhase({ kind: 'checking' })
    const call: Promise<OwnRelayCheck> =
      state.kind === 'add'
        ? api.remote.addOwnRelay({
            url,
            key: typedKey,
            pin,
            name: trimmedName || null,
          })
        : api.remote.updateOwnRelay({
            id: state.entry.id,
            name: trimmedName || null,
            url,
            key: typedKey === '' ? null : typedKey,
            pin,
          })
    call
      .then((result) => {
        if (result.ok) onDone()
        else setPhase({ kind: 'failed', problem: result.problem })
      })
      .catch((e: unknown) => setPhase({ kind: 'error', message: errorMessage(e) }))
  }

  const host = relayHostName(url)
  const port = URL.parse(url)?.port || (url.startsWith('http:') ? '80' : '443')
  const problemText = (problem: OwnRelayProblem): ReactNode =>
    problem === 'key_refused' ? (
      <>
        {t('remote.relay.own.problem.key_refused')} <span className="k-mono">kettu-relay link</span>{' '}
        {t('remote.relay.own.problem.key_refusedEnd')}
      </>
    ) : (
      t(
        problem === 'certificate' && pin
          ? 'remote.relay.own.problem.certificatePinned'
          : `remote.relay.own.problem.${problem}`,
        { host, port },
      )
    )

  const problem = phase.kind === 'failed' ? phase.problem : null
  const keyProblem = problem && KEY_PROBLEMS.has(problem) ? problem : null
  const nameProblem = problem && NAME_PROBLEMS.has(problem) ? problem : null
  const addressProblem = problem && !keyProblem && !nameProblem ? problem : null

  return (
    <ProtectedSurface surface="secret-entry" scope="settings">
      <form
        className="k-block k-relay-form"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <TextField
          label={t('remote.relay.own.address')}
          inputClassName="k-mono"
          value={address}
          placeholder="https://relay.example.com"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          autoFocus={state.kind !== 'replace'}
          readOnly={checking || state.kind === 'replace'}
          hint={pin ? t('remote.relay.own.pinnedHint') : t('remote.relay.own.addressHint')}
          error={addressProblem && problemText(addressProblem)}
          onChange={(event) => take(event.target.value, 'address')}
        />
        <TextField
          label={t('remote.relay.own.key')}
          inputClassName="k-mono"
          type="password"
          labels={fieldLabels}
          value={key}
          placeholder={keepsKey ? `krk_••••${keptEnd}` : 'krk_…'}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          autoFocus={state.kind === 'replace'}
          readOnly={checking}
          hint={
            keepsKey
              ? t('remote.relay.own.keyKept', { end: keptEnd })
              : t('remote.relay.own.keyHint', onHost)
          }
          error={keyProblem && problemText(keyProblem)}
          onChange={(event) => take(event.target.value, 'key')}
        />
        {state.kind !== 'replace' && (
          <TextField
            label={t('remote.relay.combo.aliasLabel')}
            value={name}
            placeholder={host || t('remote.relay.combo.aliasPlaceholder')}
            maxLength={MAX_OWN_RELAY_NAME_CHARS}
            spellCheck={false}
            autoComplete="off"
            readOnly={checking}
            hint={t('remote.relay.combo.aliasHint')}
            error={nameProblem && problemText(nameProblem)}
            onChange={(event) => {
              setPhase({ kind: 'idle' })
              setName(event.target.value)
            }}
          />
        )}
        {warnsOffline && (
          <Notice
            variant="warning"
            title={t('remote.relay.confirm.offlineTitle', { count: offlineCount })}
          >
            {t('remote.relay.confirm.offlineBody', { count: offlineCount, ...onHost })}
          </Notice>
        )}
        {phase.kind === 'error' && <ControlError error={phase.message} wrap />}
        <div className="k-block-foot">
          <a
            className="k-relay-docs"
            href={t('remote.relay.own.docsUrl')}
            target="_blank"
            rel="noreferrer"
          >
            <Icon icon={BookOpen01Icon} size={14} />
            {t('remote.relay.own.docs')}
          </a>
          <span className="k-relay-buttons">
            <SetButton variant="ghost" onClick={onCancel} disabled={checking}>
              {t('remote.relay.own.cancel')}
            </SetButton>
            <SetButton
              variant="primary"
              type="submit"
              disabled={checking}
              icon={checking ? <TurnDots phase="working" className="size-3" /> : undefined}
            >
              {t(
                checking
                  ? 'remote.relay.own.checking'
                  : state.kind === 'add'
                    ? 'remote.relay.combo.addConfirm'
                    : 'remote.relay.combo.saveConfirm',
              )}
            </SetButton>
          </span>
        </div>
      </form>
    </ProtectedSurface>
  )
}

/** What shows under the group: what switching does, what stays, or what Local mode keeps. */
export function RelayNote({ enabled = true }: { enabled?: boolean }) {
  const text = useRelayNote()
  const turnedOn = useRelaysTurnedOn()
  if (!enabled) return null
  return (
    <GroupNote>
      {turnedOn} {text}
    </GroupNote>
  )
}

/** Which relays are switched on by name, or that devices only connect directly. */
function useRelaysTurnedOn(): string {
  const { t, i18n } = useTranslation('settings')
  const { useSettingsStore } = useHostScope()
  const remote = useSettingsStore((s) => s.settings.remote)
  const relays = relaysTurnedOn(remote, !useCloudOffHere())
  if (relays.length === 0) return t('remote.relay.directOnly')
  const names = relays.map((relay) =>
    relay === 'official'
      ? t('remote.relay.combo.officialName')
      : relay === 'community'
        ? t('remote.relay.combo.communityName')
        : relay.name?.trim() || relayHostName(relay.url),
  )
  return t('remote.relay.turnedOn', {
    relays: new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(names),
  })
}

function useRelayNote(): string {
  const { t } = useTranslation('settings')
  const { useSettingsStore, useRemoteStore } = useHostScope()
  const multiRelay = useHostHas('multiRelay') !== false
  const officialEnabled = useSettingsStore(
    (s) =>
      s.settings.remote.officialRelay ||
      s.settings.remote.communityRelay ||
      s.settings.remote.relay,
  )
  const ownEnabled = useSettingsStore((s) =>
    s.settings.remote.ownRelays.length > 0
      ? s.settings.remote.ownRelays.some((entry) => entry.enabled)
      : s.settings.remote.ownRelayEnabled,
  )
  const ownRelays = useRemoteStore((s) => s.status?.relay?.ownRelays ?? null)
  const own = useOwnReport()
  const anyPinned = Boolean(
    ownRelays ? ownRelays.some((entry) => entry.enabled !== false && entry.pinned) : own?.pinned,
  )
  const cloudOff = useCloudOffHere()
  const onHost = useHostContext()
  if (cloudOff) return t('remote.relay.note.local')
  if (multiRelay) {
    const base = t('remote.relay.note.multi', onHost)
    return anyPinned ? `${base} ${t('remote.relay.note.pinned')}` : base
  }
  if (officialEnabled && ownEnabled) {
    return anyPinned
      ? `${t('remote.relay.note.dual', onHost)} ${t('remote.relay.note.pinned')}`
      : t('remote.relay.note.dual', onHost)
  }
  if (ownEnabled) {
    return anyPinned
      ? `${t('remote.relay.note.own', onHost)} ${t('remote.relay.note.pinned')}`
      : t('remote.relay.note.own', onHost)
  }
  return t('remote.relay.note.switch', onHost)
}

/**
 * Legacy 2-switch relay card kept for older remote hosts that do not advertise `multiRelay`.
 */
function LegacyRelayCard({ extras }: { extras?: ReactNode }) {
  const { t } = useTranslation(['settings', 'common'])
  const { hostId, useSettingsStore, useRemoteStore } = useHostScope()
  const webRemoteAdmin = useWebRemoteAdmin()
  const remoteSwitch = useHostHas('remoteSwitch')
  const isDaemon = remoteSwitch === false
  const hostKindKnown = remoteSwitch !== null
  const readOnly = hostId !== null || (isWeb && !webRemoteAdmin)
  const officialSetting = useSettingsStore((s) => s.settings.remote.relay)
  const ownSetting = useSettingsStore((s) => s.settings.remote.ownRelayEnabled)
  const savedOwn = useSettingsStore((s) => s.settings.remote.ownRelay)
  const cloudOff = useCloudOffHere()
  const onHost = useHostContext()
  const canOwn = useHostHas('ownRelay') !== false
  const dualRelay = useHostHas('dualRelay') !== false
  const keptKeyEnd = useKeptKeyEnd()
  const [editing, setEditing] = useState<LegacyFormMode | null>(null)
  const [confirm, setConfirm] = useState<RelayDisableWarning | null>(null)
  const [apply, error] = useApply()
  const devices = useRemoteStore((s) => s.status?.devices ?? EMPTY_DEVICES)
  const onlineIds = useRemoteStore((s) => s.status?.online ?? EMPTY_ONLINE_IDS)
  const offlineCount = devices.filter((device) => !onlineIds.includes(device.id)).length
  const regions = useRemoteStore(
    (s) =>
      s.status?.relay?.state === 'on' &&
      ((s.status.relay.available?.length ?? 0) > 0 || s.status.relay.relays.length > 0),
  )
  const officialChecked = !cloudOff && officialSetting
  const ownChecked = ownSetting || (!readOnly && editing !== null)

  const applyOfficial = (next: boolean): void => {
    if (dualRelay) apply({ remote: { relay: next } })
    else apply({ remote: { relay: next ? 'kettu' : 'off' } })
  }

  const applyOwn = (next: boolean): void => {
    if (dualRelay) apply({ remote: { ownRelayEnabled: next } })
    else apply({ remote: { relay: next ? 'own' : 'off' } })
  }

  const toggleOfficial = (next: boolean): void => {
    if (cloudOff) return
    if (next) {
      applyOfficial(true)
      return
    }
    const warning = relayDisableWarning({
      target: 'official',
      officialEnabled: officialChecked,
      ownEnabled: ownSetting,
      dualRelay,
      devices,
      onlineIds,
    })
    if (warning) {
      setConfirm(warning)
      return
    }
    applyOfficial(false)
  }

  const toggleOwn = (next: boolean): void => {
    if (!canOwn) return
    if (next) {
      if (!savedOwn || !keptKeyEnd) {
        setEditing('new')
        return
      }
      applyOwn(true)
      return
    }
    if (editing !== null && !ownSetting) {
      setEditing(null)
      return
    }
    const warning = relayDisableWarning({
      target: 'own',
      officialEnabled: officialChecked,
      ownEnabled: ownSetting,
      dualRelay,
      devices,
      onlineIds,
    })
    if (warning) {
      setConfirm(warning)
      return
    }
    setEditing(null)
    applyOwn(false)
  }

  const settle = (proceed: boolean): void => {
    const pending = confirm
    setConfirm(null)
    if (!proceed || !pending) return
    if (pending.target === 'official') applyOfficial(false)
    else {
      setEditing(null)
      applyOwn(false)
    }
  }

  const officialDescription = t(
    cloudOff ? 'remote.relay.official.descriptionLocal' : 'remote.relay.official.description',
    onHost,
  )
  const ownBaseDescription = t(
    cloudOff ? 'remote.relay.own.toggleDescriptionLocal' : 'remote.relay.own.toggleDescription',
    onHost,
  )
  const ownDescription = !canOwn
    ? `${ownBaseDescription} ${t('remote.relay.choice.own.older')}`
    : !ownChecked && savedOwn
      ? `${ownBaseDescription} ${t('remote.relay.own.savedAt', { host: relayHostName(savedOwn.url) })}`
      : ownBaseDescription
  const hostName = onHost.host ?? ''
  const relayFooterSummary = isDaemon
    ? t(
        isWeb
          ? hostName
            ? 'remote.cliGuide.relayWeb'
            : 'remote.cliGuide.relayWebGeneric'
          : hostName
            ? 'remote.cliGuide.relayDaemon'
            : 'remote.cliGuide.relayDaemonGeneric',
        { host: hostName },
      )
    : t(hostName ? 'remote.cliGuide.relayDesktop' : 'remote.cliGuide.relayDesktopGeneric', {
        host: hostName,
      })
  const relayFooterCommands = isDaemon
    ? [
        ...(isWeb
          ? [{ command: 'kettu web-admin on', label: t('remote.cliGuide.cmdWebAdmin') }]
          : []),
        { command: "kettu relay use '<link>'", label: t('remote.cliGuide.cmdRelayUse') },
        {
          command: officialSetting ? 'kettu relay kettu off' : 'kettu relay kettu on',
          label: t(
            officialSetting
              ? 'remote.cliGuide.cmdRelayKettuOff'
              : 'remote.cliGuide.cmdRelayKettuOn',
          ),
        },
        ...(savedOwn
          ? [
              {
                command: ownSetting ? 'kettu relay own off' : 'kettu relay own on',
                label: t(
                  ownSetting ? 'remote.cliGuide.cmdRelayOwnOff' : 'remote.cliGuide.cmdRelayOwnOn',
                ),
              },
            ]
          : []),
      ]
    : undefined

  return (
    <>
      <RowGroup>
        <RowShell id="relay">
          <RowLine
            text={
              <RowText name={t('remote.relay.official.name')} description={officialDescription} />
            }
          >
            {readOnly ? (
              <RemoteBooleanPill value={officialChecked} />
            ) : (
              <>
                <ControlError error={error} />
                <SettingSwitch
                  label={t('remote.relay.official.name')}
                  checked={officialChecked}
                  disabled={cloudOff}
                  onChange={toggleOfficial}
                />
              </>
            )}
          </RowLine>
        </RowShell>
        {officialChecked && regions && (
          <RowShell id="relay-regions">
            <div className="k-block">
              <RowText
                name={t('remote.relay.regions')}
                description={t('remote.relay.regionsDescription', onHost)}
              />
              <RelayRegions />
            </div>
          </RowShell>
        )}
        <RowShell id="own-relay">
          <RowLine
            text={<RowText name={t('remote.relay.own.toggleName')} description={ownDescription} />}
          >
            {readOnly ? (
              <RemoteBooleanPill value={ownSetting} />
            ) : (
              <SettingSwitch
                label={t('remote.relay.own.toggleName')}
                checked={ownChecked}
                disabled={!canOwn}
                onChange={toggleOwn}
              />
            )}
          </RowLine>
        </RowShell>
        {!readOnly && editing ? (
          <RowShell>
            <LegacyOwnRelayForm
              mode={editing}
              offlineCount={offlineCount}
              onCancel={() => setEditing(null)}
              onDone={() => setEditing(null)}
            />
          </RowShell>
        ) : (
          ownSetting && <LegacyOwnRelayInUse readOnly={readOnly} onEdit={setEditing} />
        )}
        {readOnly && hostKindKnown && (
          <RowShell>
            <RemoteCliGuide summary={relayFooterSummary} commands={relayFooterCommands} />
          </RowShell>
        )}
        {extras}
      </RowGroup>
      {!readOnly && (
        <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && settle(false)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {confirm?.leavesNone === false
                  ? t(
                      confirm.target === 'own'
                        ? 'remote.relay.confirm.ownOffTitle'
                        : 'remote.relay.confirm.ownOnlyTitle',
                    )
                  : t('remote.relay.confirm.offTitleGeneric')}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {confirm?.leavesNone === false
                  ? t(
                      confirm.target === 'own'
                        ? 'remote.relay.confirm.kettuBody'
                        : 'remote.relay.confirm.ownOnlyBody',
                      {
                        count: confirm.affectedCount,
                        names: confirm.offlineNames.slice(0, 2).join(t('common:dialog.listSep')),
                        ...onHost,
                      },
                    )
                  : t('remote.relay.confirm.offBody', {
                      count: confirm?.affectedCount ?? 0,
                      ...onHost,
                    })}
              </AlertDialogDescription>
              {confirm?.leavesNone !== false && (
                <DialogSub>{t('remote.relay.confirm.offSub')}</DialogSub>
              )}
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
              <AlertDialogAction onClick={() => settle(true)}>
                {confirm?.leavesNone === false
                  ? t(
                      confirm.target === 'own'
                        ? 'remote.relay.confirm.kettuConfirm'
                        : 'remote.relay.confirm.ownOnlyConfirm',
                    )
                  : t('remote.relay.confirm.offConfirm')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  )
}

function LegacyOwnRelayInUse({
  readOnly,
  onEdit,
}: {
  readOnly: boolean
  onEdit: (mode: LegacyFormMode) => void
}) {
  const { t } = useTranslation('settings')
  const { useSettingsStore } = useHostScope()
  const saved = useSettingsStore((s) => s.settings.remote.ownRelay)
  const own = useOwnReport()
  const url = own?.url ?? saved?.url ?? ''
  return (
    <>
      <RowShell>
        <RowLine
          text={
            <RowText
              name={<span className="k-mono">{relayHostName(url)}</span>}
              description={<LegacyOwnRelayState own={own} />}
            />
          }
        >
          <LegacyOwnRelayAction readOnly={readOnly} own={own} onEdit={onEdit} />
        </RowLine>
      </RowShell>
      <RowShell>
        <RowLine
          text={
            <RowText
              name={t('remote.relay.own.key')}
              description={
                own?.keyEnd ? (
                  <span className="k-mono">krk_••••{own.keyEnd}</span>
                ) : (
                  t('remote.relay.own.noKey')
                )
              }
            />
          }
        >
          {!readOnly && (
            <SetButton onClick={() => onEdit('replace')}>{t('remote.relay.own.replace')}</SetButton>
          )}
        </RowLine>
      </RowShell>
    </>
  )
}

function LegacyOwnRelayState({ own }: { own: OwnRelayReport | null }) {
  const { t } = useTranslation('settings')
  const { useRemoteStore } = useHostScope()
  const fallback = useRemoteStore((s) =>
    s.status?.relay?.state === 'on' ? s.status.relay.relays[0]?.connection : undefined,
  )
  const connection = own?.connection ?? fallback
  if (!own) {
    return (
      <>
        <span aria-hidden className="k-dot" data-tone="bad" />
        {t('remote.relay.own.state.noKey')}
      </>
    )
  }
  if (!connection || connection.state === 'connecting') {
    return (
      <>
        <span aria-hidden className="k-dot" />
        {t('remote.relay.own.state.connecting')}
      </>
    )
  }
  if (connection.state === 'connected') {
    const parts = [t('remote.relay.own.state.connected')]
    if (own.rtt !== null) parts.push(t('remote.relay.own.state.rtt', { ms: Math.round(own.rtt) }))
    if (own.pinned) parts.push(t('remote.relay.own.state.pinned'))
    else if (own.version) parts.push(t('remote.relay.own.state.version', { version: own.version }))
    return (
      <>
        <span aria-hidden className="k-dot" data-tone="ok" />
        {parts.join(' · ')}
      </>
    )
  }
  const text =
    connection.state === 'conflict'
      ? t('remote.relay.state.conflict')
      : t(`remote.relay.own.state.${errorGroup(connection.error)}`)
  return (
    <span className="k-relay-bad">
      <span aria-hidden className="k-dot" data-tone="bad" />
      {text}
    </span>
  )
}

function LegacyOwnRelayAction({
  readOnly,
  own,
  onEdit,
}: {
  readOnly: boolean
  own: OwnRelayReport | null
  onEdit: (mode: LegacyFormMode) => void
}) {
  const { t } = useTranslation('settings')
  const { useRemoteStore } = useHostScope()
  const fallback = useRemoteStore((s) =>
    s.status?.relay?.state === 'on' ? s.status.relay.relays[0]?.connection : undefined,
  )
  const connection = own?.connection ?? fallback
  const refused =
    !own ||
    ((connection?.state === 'refused' || connection?.state === 'retrying') &&
      errorGroup(connection.error) === 'refused')
  if (readOnly) {
    if (!refused && (connection?.state === 'retrying' || connection?.state === 'conflict')) {
      return <RetryRelay />
    }
    return null
  }
  if (refused) {
    return (
      <SetButton variant="primary" onClick={() => onEdit('replace')}>
        {t('remote.relay.own.pasteLink')}
      </SetButton>
    )
  }
  if (connection?.state === 'retrying' || connection?.state === 'conflict') return <RetryRelay />
  return <SetButton onClick={() => onEdit('change')}>{t('remote.relay.own.change')}</SetButton>
}

function LegacyOwnRelayForm({
  mode,
  offlineCount,
  onCancel,
  onDone,
}: {
  mode: LegacyFormMode
  offlineCount: number
  onCancel: () => void
  onDone: () => void
}) {
  const { t } = useTranslation('settings')
  const fieldLabels = useTextFieldLabels()
  const { api, useSettingsStore } = useHostScope()
  const saved = useSettingsStore((s) => s.settings.remote.ownRelay)
  const keptEnd = useKeptKeyEnd()
  const onHost = useHostContext()
  const [address, setAddress] = useState(saved?.url ?? '')
  const [key, setKey] = useState('')
  const [pinned, setPinned] = useState<{ url: string; pin: string } | null>(
    saved?.pin ? { url: saved.url, pin: saved.pin } : null,
  )
  const [phase, setPhase] = useState<CheckPhase>({ kind: 'idle' })
  const url = withScheme(address)
  const pin = pinned && pinned.url === url ? pinned.pin : null
  const keepsKey = mode !== 'replace' && keptEnd !== null
  const checking = phase.kind === 'checking'
  const savedUrl = saved?.url ?? ''
  const savedPin = saved?.pin ?? null
  const addressChanged = url !== '' && (url !== savedUrl || pin !== savedPin)
  const warnsOffline = offlineCount > 0 && (mode === 'new' || mode === 'change' || addressChanged)

  const take = (text: string, into: 'address' | 'key'): void => {
    setPhase({ kind: 'idle' })
    const link = text.includes('#') ? parseRelayLink(text) : null
    if (link?.key) {
      setAddress(link.url)
      setKey(link.key)
      setPinned(link.pin ? { url: link.url, pin: link.pin } : null)
      return
    }
    if (into === 'address') setAddress(text)
    else setKey(text)
  }

  const submit = (): void => {
    if (checking) return
    if (url === '') return setPhase({ kind: 'failed', problem: 'address' })
    const typed = key.trim()
    if (typed === '' && !keepsKey) return setPhase({ kind: 'failed', problem: 'key' })
    setPhase({ kind: 'checking' })
    api.remote
      .useOwnRelay({ url, key: typed === '' ? null : typed, pin })
      .then((result: OwnRelayCheck) => {
        if (result.ok) onDone()
        else setPhase({ kind: 'failed', problem: result.problem })
      })
      .catch((e: unknown) => setPhase({ kind: 'error', message: errorMessage(e) }))
  }

  const host = relayHostName(url)
  const port = URL.parse(url)?.port || (url.startsWith('http:') ? '80' : '443')
  const problemText = (problem: OwnRelayProblem): ReactNode =>
    problem === 'key_refused' ? (
      <>
        {t('remote.relay.own.problem.key_refused')} <span className="k-mono">kettu-relay link</span>{' '}
        {t('remote.relay.own.problem.key_refusedEnd')}
      </>
    ) : (
      t(
        problem === 'certificate' && pin
          ? 'remote.relay.own.problem.certificatePinned'
          : `remote.relay.own.problem.${problem}`,
        { host, port },
      )
    )
  const problem = phase.kind === 'failed' ? phase.problem : null
  const keyProblem = problem && KEY_PROBLEMS.has(problem) ? problem : null
  const addressProblem = problem && !keyProblem ? problem : null

  return (
    <ProtectedSurface surface="secret-entry" scope="settings">
      <form
        className="k-block k-relay-form"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <TextField
          label={t('remote.relay.own.address')}
          inputClassName="k-mono"
          value={address}
          placeholder="https://relay.example.com"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          autoFocus={mode !== 'replace'}
          readOnly={checking}
          hint={pin ? t('remote.relay.own.pinnedHint') : t('remote.relay.own.addressHint')}
          error={addressProblem && problemText(addressProblem)}
          onChange={(event) => take(event.target.value, 'address')}
        />
        <TextField
          label={t('remote.relay.own.key')}
          inputClassName="k-mono"
          type="password"
          labels={fieldLabels}
          value={key}
          placeholder={keepsKey ? `krk_••••${keptEnd}` : 'krk_…'}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          autoFocus={mode === 'replace'}
          readOnly={checking}
          hint={
            keepsKey
              ? t('remote.relay.own.keyKept', { end: keptEnd })
              : t('remote.relay.own.keyHint', onHost)
          }
          error={keyProblem && problemText(keyProblem)}
          onChange={(event) => take(event.target.value, 'key')}
        />
        {warnsOffline && (
          <Notice
            variant="warning"
            title={t('remote.relay.confirm.offlineTitle', { count: offlineCount })}
          >
            {t('remote.relay.confirm.offlineBody', { count: offlineCount, ...onHost })}
          </Notice>
        )}
        {phase.kind === 'error' && <ControlError error={phase.message} wrap />}
        <div className="k-block-foot">
          <a
            className="k-relay-docs"
            href={t('remote.relay.own.docsUrl')}
            target="_blank"
            rel="noreferrer"
          >
            <Icon icon={BookOpen01Icon} size={14} />
            {t('remote.relay.own.docs')}
          </a>
          <span className="k-relay-buttons">
            <SetButton variant="ghost" onClick={onCancel} disabled={checking}>
              {t('remote.relay.own.cancel')}
            </SetButton>
            <SetButton
              variant="primary"
              type="submit"
              disabled={checking}
              icon={checking ? <TurnDots phase="working" className="size-3" /> : undefined}
            >
              {t(checking ? 'remote.relay.own.checking' : 'remote.relay.own.use')}
            </SetButton>
          </span>
        </div>
      </form>
    </ProtectedSurface>
  )
}
