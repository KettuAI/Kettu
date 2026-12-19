import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import {
  Cancel01Icon,
  CloudIcon,
  FileUploadIcon,
  FolderOpenIcon,
  QrCodeIcon,
  Shield01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { addressKey, addressText, parseAddress } from '@shared/remote/address'
import { DEVICE_NAME_CHARS } from '@shared/remote/device'
import {
  hostDisplayName,
  hostOriginalName,
  MAX_HOST_ADDRESSES,
  type HostPairingState,
  type HostRelayRoute,
  type HostStatus,
  type SshAddress,
  type SshRoute,
  type WslRoute,
} from '@shared/remote/hosts'
import { normalizeShortPairingCode, parsePairingLink } from '@shared/remote/pairing'
import type { DirectAddress } from '@shared/remote/protocol'
import { Icon } from '@renderer/components/affect/app-shell'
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
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { monthDay } from '@renderer/lib/format'
import { isWeb } from '@renderer/lib/platform'
import {
  cachedHostScopeOf,
  HostScopeContext,
  hostScope,
  subscribeHostInfo,
} from '@renderer/stores/host-scope'
import { isAway, useHostsStore } from '@renderer/stores/hosts'
import { openSettingsItem } from '@renderer/stores/view'
import { HostFileBrowserDialog } from '@renderer/features/files/host-file-browser'
import { RemoteDesktopHostRow } from '@renderer/features/remote-desktop/remote-desktop-entry'
import { PairedHostKettuRow } from '@renderer/features/updates/remote-host-update'
import { uploadHostFiles } from '@renderer/stores/transfers'
import {
  CONFIRM,
  ControlError,
  DangerButton,
  IconAction,
  Pill,
  Segmented,
  SetButton,
  SetInput,
} from './controls'
import { AddHostBody, AddHostDialog, type AddHostStep } from './host-add'
import {
  ChangeSshAddress,
  KettuRow,
  KettuUpdateFailure,
  ReconnectNow,
  RemoveSshHost,
} from './host-ssh-manage'
import {
  RemoveWslHost,
  WslConnectionActions,
  WslKettuRow,
  WslKettuUpdateFailure,
  WslStartupRow,
} from './host-wsl-manage'
import { openHostSettings } from './host-sections'
import {
  changeHost,
  hostChainItemLabel,
  hostHasDualRelay,
  hostOriginalNameText,
  hostVersionText,
  mainRelayOrigin,
  platformName,
  renameRemoteHost,
  routeName,
  routeText,
} from './host-text'
import { relayLatencyTier } from './relay-latency'
import {
  buildHostRelayChain,
  classifyHostActiveRoute,
  hostRelayRouteFromSlot,
  hostRemoteDesktopPath,
  parseHostRelayRouteUi,
  relayHostLabel,
  type HostRelayPreferenceMode,
} from './relay-ui-model'
import { HostLoadGroup } from './host-load'
import { HostRoutePill, HostState, InlineHostName } from './hosts-section'
import { PairDialog } from './remote-pairing'
import { DeviceTile, HostIcon } from './remote-parts'
import {
  BlockLine,
  GroupLabel,
  GroupNote,
  ItemPageHeader,
  Notice,
  RowFrame,
  RowGroup,
  RowShell,
  RowText,
} from './rows'
import {
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from './settings-dialog'

const back = () => openSettingsItem('hosts', null)

const isComposing = (event: KeyboardEvent<HTMLInputElement>): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

/**
 * A known host's page: whether it is online, how it is reached and at which addresses, this
 * computer's name on it, and forgetting it here.
 */
export function HostPage({ id }: { id: string }) {
  const { t } = useTranslation('settings')
  const host = useHostsStore((s) => s.status?.hosts?.find((entry) => entry.id === id) ?? null)
  // Kept past the host: adding it over SSH/WSL again replaces it with one of a new id.
  const [again, setAgain] = useState<{ ssh?: SshAddress; wsl?: boolean } | null>(null)
  return (
    <>
      {host ? (
        <HostPageBody
          host={host}
          onAddAgain={() => setAgain({ ssh: host.ssh, wsl: host.wsl !== undefined })}
        />
      ) : (
        <>
          <ItemPageHeader
            back={t('sections.remote')}
            onBack={back}
            item={id}
            icon={null}
            title={null}
          />
          <p className="ui-sg-hint">{t('hosts.page.gone')}</p>
        </>
      )}
      <AddHostDialog
        open={again !== null}
        onOpenChange={(open) => {
          if (!open) setAgain(null)
        }}
        ssh={again?.ssh}
        initialTab={again?.wsl ? 'wsl' : undefined}
        onAdded={(added) => openSettingsItem('hosts', added.id)}
      />
    </>
  )
}

function HostPageBody({ host, onAddAgain }: { host: HostStatus; onAddAgain: () => void }) {
  const { t } = useTranslation('settings')
  const name = hostDisplayName(host)
  const original = hostOriginalName(host)
  const online = host.connection.state === 'online'
  const version = useHostsStore((s) => s.status?.self.version ?? null)
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const mainRelayUrl = mainRelayOrigin(relayNodes)
  const sshHost = host.ssh ? (host as HostStatus & { ssh: SshRoute }) : null
  const wslHost = host.wsl ? (host as HostStatus & { wsl: WslRoute }) : null
  const multiRelay = hostHasDualRelay(host, mainRelayUrl, relayNodes)
  const activeRoute = classifyHostActiveRoute(host, relayNodes, mainRelayUrl)
  const rdPath = hostRemoteDesktopPath(host, relayNodes, mainRelayUrl)
  const [browserOpen, setBrowserOpen] = useState(false)
  const saveHostName = (draft: string): Promise<string | null> => renameRemoteHost(t, host, draft)
  return (
    <>
      <ItemPageHeader
        back={t('sections.remote')}
        onBack={back}
        item={host.id}
        icon={<DeviceTile large icon={<HostIcon platform={host.platform} />} />}
        title={
          <InlineHostName
            value={name}
            placeholder={host.systemName || host.name}
            label={
              online ? t('hosts.rename.host', { name }) : t('hosts.failed.not_connected', { name })
            }
            disabled={!online}
            onSave={saveHostName}
          />
        }
        subtitle={[
          platformName(host.platform),
          hostVersionText(t, host.version),
          t('hosts.page.added', { date: monthDay(host.addedAt) }),
          hostOriginalNameText(t, original),
        ]
          .filter((part): part is string => !!part)
          .join(' \u00b7 ')}
      >
        <HostState host={host} />
      </ItemPageHeader>

      <div className="k-groups">
        <StoppedNotice host={host} onAddAgain={onAddAgain} />
        <HostLoadGroup host={host} />
        <section aria-label={t('hosts.page.connection')} className="k-group">
          <GroupLabel group={{ id: 'connection', label: t('hosts.page.connection') }} />
          <RowGroup>
            {sshHost ? (
              // The SSH address has a row of its own, and so does Kettu's version there.
              <>
                <RowFrame
                  text={<RowText name={t('hosts.page.route')} description={routeName(t, host)} />}
                >
                  <ReconnectNow host={sshHost} />
                </RowFrame>
                <RowFrame
                  text={
                    <RowText
                      name={t('hosts.page.sshTarget')}
                      description={
                        <span data-selectable="" className="k-mono">
                          {sshHost.ssh.sshPort === undefined
                            ? sshHost.ssh.target
                            : t('hosts.page.ssh.targetPort', {
                                target: sshHost.ssh.target,
                                port: sshHost.ssh.sshPort,
                              })}
                        </span>
                      }
                    />
                  }
                >
                  <ChangeSshAddress host={sshHost} />
                </RowFrame>
                {version && <KettuRow host={sshHost} version={version} />}
              </>
            ) : wslHost ? (
              <>
                <RowFrame
                  text={
                    <RowText name={t('hosts.page.route')} description={routeText(t, wslHost)} />
                  }
                >
                  <WslConnectionActions host={wslHost} />
                </RowFrame>
                <RowFrame
                  text={
                    <RowText
                      name={t('hosts.page.wsl.distro')}
                      description={
                        <span data-selectable="" className="k-mono">
                          {wslHost.wsl.distro}
                          {' · '}
                          {t(
                            wslHost.wsl.managedRun
                              ? 'hosts.page.wsl.modeDirect'
                              : 'hosts.page.wsl.modeSystemd',
                          )}
                        </span>
                      }
                    />
                  }
                >
                  <Pill tone={online ? 'success' : 'neutral'}>{t('hosts.via.wsl')}</Pill>
                </RowFrame>
                <WslStartupRow host={wslHost} />
                {version && <WslKettuRow host={wslHost} version={version} />}
              </>
            ) : (
              <>
                <RowFrame
                  text={
                    <RowText
                      name={t('hosts.page.route')}
                      description={
                        host.connection.state === 'online' ? (
                          <>
                            {routeText(t, host, mainRelayUrl, relayNodes)}
                            {activeRoute.isFailover && activeRoute.primarySlot && (
                              <>
                                {' · '}
                                {t('hosts.page.failoverFrom', {
                                  primary: hostChainItemLabel(t, activeRoute.primarySlot),
                                })}
                              </>
                            )}
                          </>
                        ) : (
                          t('hosts.page.notConnected')
                        )
                      }
                    />
                  }
                >
                  {host.connection.state === 'online' ? (
                    <span className="ks-inline-actions">
                      {activeRoute.isFailover && (
                        <Pill tone="warning">{t('hosts.page.failoverBadge')}</Pill>
                      )}
                      <HostRoutePill host={host} showDual={false} />
                    </span>
                  ) : (
                    <Pill>{t('hosts.page.notConnected')}</Pill>
                  )}
                </RowFrame>
                <RowFrame
                  text={
                    <RowText
                      name={t('hosts.page.rdPath.name')}
                      description={
                        rdPath.directOrP2pOnly
                          ? t(
                              rdPath.skipsCommunity
                                ? 'hosts.page.rdPath.directOnlySkipCommunity'
                                : 'hosts.page.rdPath.directOnly',
                            )
                          : t(
                              rdPath.skipsCommunity
                                ? 'hosts.page.rdPath.withFallbackSkipCommunity'
                                : 'hosts.page.rdPath.withFallback',
                              {
                                relays: rdPath.relayFallbacks
                                  .map((item) => hostChainItemLabel(t, item))
                                  .join(' → '),
                              },
                            )
                      }
                    />
                  }
                >
                  <Pill tone={rdPath.directOrP2pOnly ? 'neutral' : 'success'}>
                    {t(
                      rdPath.directOrP2pOnly
                        ? 'hosts.page.rdPath.badgeDirectP2p'
                        : 'hosts.page.rdPath.badgeRelayReady',
                    )}
                  </Pill>
                </RowFrame>
                {multiRelay && <HostRelayPreferenceRow host={host} />}
                <RowFrame
                  text={
                    <RowText
                      name={t('hosts.page.relay')}
                      description={<ConfiguredRelayPills host={host} />}
                    />
                  }
                >
                  <UpdateHostRelay host={host} />
                </RowFrame>
                <RowFrame
                  text={
                    <RowText
                      name={t('hosts.page.addresses')}
                      description={
                        host.addresses.length > 0 ? (
                          <span data-selectable="" className="k-mono">
                            {host.addresses.map(addressText).join('　')}
                          </span>
                        ) : (
                          t('hosts.page.noAddresses')
                        )
                      }
                    />
                  }
                >
                  <EditAddresses host={host} />
                </RowFrame>
                {!isWeb && <PairedHostKettuRow host={host} />}
              </>
            )}
          </RowGroup>
          {sshHost && <KettuUpdateFailure host={sshHost} />}
          {wslHost && <WslKettuUpdateFailure host={wslHost} />}
          <GroupNote>
            {host.ssh
              ? t('hosts.page.sshNote', { name, target: host.ssh.target })
              : host.wsl
                ? t('hosts.page.wsl.note', { distro: host.wsl.distro })
                : multiRelay
                  ? `${t('hosts.page.dualRelayNote')} ${t('hosts.page.addressesNote', { name })}`
                  : t('hosts.page.addressesNote', { name })}
          </GroupNote>
        </section>
        <section aria-label={t('hosts.page.self', { name })} className="k-group">
          <GroupLabel group={{ id: 'self', label: t('hosts.page.self', { name }) }} />
          <RowGroup>
            <RowFrame
              text={
                <RowText
                  name={t('hosts.page.name')}
                  description={
                    host.connection.state === 'online'
                      ? t('hosts.page.nameDescription', { name })
                      : t('hosts.page.nameOffline', { name })
                  }
                />
              }
            >
              <DeviceNameField host={host} />
            </RowFrame>
          </RowGroup>
        </section>
        {!isWeb && host.connection.state === 'online' && (
          <PairRemoteDaemonSection key={host.id} host={host} />
        )}
        <section aria-label={t('hostPicker.label')} className="k-group">
          <RowGroup>
            <RemoteDesktopHostRow
              hostId={host.id}
              hostName={name}
              online={!isAway(host.connection)}
            />
            <RowFrame
              text={
                <RowText
                  name={t('hosts.page.files.name', { name })}
                  description={t('hosts.page.files.description', { name })}
                />
              }
            >
              <span className="ks-inline-actions">
                <SetButton
                  variant="secondary"
                  disabled={isAway(host.connection)}
                  icon={<Icon icon={FolderOpenIcon} size={14} />}
                  onClick={() => setBrowserOpen(true)}
                >
                  {t('hosts.page.files.browse')}
                </SetButton>
                {!isWeb && (
                  <SetButton
                    variant="ghost"
                    disabled={isAway(host.connection)}
                    icon={<Icon icon={FileUploadIcon} size={14} />}
                    onClick={() => void uploadHostFiles(host.id)}
                  >
                    {t('hosts.page.files.send')}
                  </SetButton>
                )}
              </span>
            </RowFrame>
            <RowFrame
              text={
                <RowText
                  name={t('hosts.page.settings.name', { name })}
                  description={t('hosts.page.settings.description', { name })}
                />
              }
            >
              <SetButton
                disabled={isAway(host.connection)}
                onClick={() => openHostSettings(host.id)}
              >
                {t('hosts.page.settings.open', { name })}
              </SetButton>
            </RowFrame>
          </RowGroup>
          <HostFileBrowserDialog
            open={browserOpen}
            onOpenChange={setBrowserOpen}
            hostId={host.id}
            hostName={name}
          />
        </section>
        <section aria-label={t('hosts.page.remove.name')} className="k-group">
          <RowGroup>
            <RowFrame
              text={
                <RowText
                  name={t('hosts.page.remove.name')}
                  description={t('hosts.page.remove.description', { name })}
                />
              }
            >
              {sshHost ? (
                <RemoveSshHost host={sshHost} onRemoved={back} />
              ) : wslHost ? (
                <RemoveWslHost host={wslHost} onRemoved={back} />
              ) : (
                <RemoveHost host={host} />
              )}
            </RowFrame>
          </RowGroup>
        </section>
      </div>
    </>
  )
}

/** Direct QR/link pairing action for headless daemons that advertise `remotePair`. */
function PairRemoteDaemonSection({ host }: { host: HostStatus }) {
  const { t } = useTranslation('settings')
  const [canPair, setCanPair] = useState(
    () => cachedHostScopeOf(host.id)?.useInfoStore.getState().info?.remotePair === true,
  )
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let live = true
    const off = subscribeHostInfo(host.id, (info) => {
      if (live) setCanPair(info?.remotePair === true)
    })
    return () => {
      live = false
      off()
    }
  }, [host.id])
  if (!canPair) return null
  const name = hostDisplayName(host)
  return (
    <section aria-label={t('hosts.page.pairDevice.name')} className="k-group">
      <RowGroup>
        <RowFrame
          text={
            <RowText
              name={t('hosts.page.pairDevice.name')}
              description={t('hosts.page.pairDevice.description', { name })}
            />
          }
        >
          <SetButton
            variant="primary"
            icon={<Icon icon={QrCodeIcon} size={14} />}
            onClick={() => setOpen(true)}
          >
            {t('hosts.connectPhone.button')}
          </SetButton>
        </RowFrame>
      </RowGroup>
      {open && (
        <HostScopeContext.Provider value={hostScope(host.id)}>
          <PairDialog open={open} onOpenChange={setOpen} />
        </HostScopeContext.Provider>
      )}
    </section>
  )
}

/** Why a host is not connected for good, or until one side's Kettu is updated. */
function StoppedNotice({ host, onAddAgain }: { host: HostStatus; onAddAgain: () => void }) {
  const { t } = useTranslation('settings')
  if (host.connection.state !== 'stopped') return null
  const { reason } = host.connection
  const name = hostDisplayName(host)
  return (
    <Notice
      variant="warning"
      title={t(`hosts.page.${reason}.title`, { name })}
      action={
        reason === 'removed' && (
          <SetButton onClick={onAddAgain}>{t('hosts.page.removed.action')}</SetButton>
        )
      }
    >
      {reason === 'removed' && host.ssh
        ? t('hosts.page.removed.sshBody')
        : t(`hosts.page.${reason}.body`, { name })}
    </Notice>
  )
}

/** This computer's name on the host, which changes while the host is online. */
function DeviceNameField({ host }: { host: HostStatus }) {
  const { t } = useTranslation('settings')
  const name = hostDisplayName(host)
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const online = host.connection.state === 'online'
  const commit = (): void => {
    if (draft === null) return
    const next = draft.trim()
    setDraft(null)
    if (next === '' || next === host.deviceName || [...next].length > DEVICE_NAME_CHARS) return
    void changeHost(t, host, () => window.kettu.hosts.rename(host.id, next)).then(setError)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposing(event)) return
    if (event.key === 'Enter') event.currentTarget.blur()
    else if (event.key === 'Escape') {
      event.stopPropagation()
      setDraft(null)
      event.currentTarget.blur()
    }
  }
  return (
    <>
      <ControlError error={error} />
      <SetInput
        aria-label={t('hosts.add.nameLabel', { name })}
        value={draft ?? host.deviceName}
        disabled={!online}
        maxLength={256}
        spellCheck={false}
        autoComplete="off"
        className="k-input--wide"
        onFocus={() => {
          setError(null)
          setDraft(host.deviceName)
        }}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
      />
    </>
  )
}

/**
 * Per-host relay preference override shown whenever a non-SSH host advertises >= 2 relays:
 * Follow host policy / Auto (fastest) / Prefer a specific relay in the host's configured chain.
 */
function HostRelayPreferenceRow({ host }: { host: HostStatus }) {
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
  const explain =
    ui.mode === 'follow'
      ? t('hosts.page.relayPreference.noteFollow', { name })
      : ui.mode === 'auto'
        ? t('hosts.page.relayPreference.noteAuto')
        : preferredItem
          ? t('hosts.page.relayPreference.notePrefer', {
              name,
              target: hostChainItemLabel(t, preferredItem),
            })
          : t('hosts.page.relayPreference.noteAuto')

  return (
    <RowShell id="relay-route">
      <div className="k-block">
        <BlockLine
          text={
            <RowText
              name={t('hosts.page.relayPreference.name')}
              description={t('hosts.page.relayPreference.descriptionMulti')}
            />
          }
        >
          <ControlError error={error} />
          <Segmented<HostRelayPreferenceMode>
            size="md"
            label={t('hosts.page.relayPreference.name')}
            value={ui.mode}
            options={[
              { value: 'follow', label: t('hosts.page.relayPreference.follow') },
              { value: 'auto', label: t('hosts.page.relayPreference.auto') },
              { value: 'prefer', label: t('hosts.page.relayPreference.prefer') },
            ]}
            onChange={chooseMode}
          />
        </BlockLine>
        {ui.mode === 'prefer' && chain.length > 0 && (
          <ul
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
                    <span className="k-relay-node__check k-relay-node__check--radio" aria-hidden>
                      {selected && <Icon icon={Tick02Icon} size={11} />}
                    </span>
                    <span className="k-relay-node__text">
                      <span className="k-list__name k-relay-node__title">
                        <span>{label}</span>
                        {item.kind === 'official' && (
                          <Pill className="ks-badge-pro">{t('remote.relay.combo.proBadge')}</Pill>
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
                        <span className="k-num k-relay-node__latency" data-latency-tier={tier}>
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
        )}
        <div className="k-inset k-inset--callout k-inset--info">
          <Icon icon={Shield01Icon} size={15} />
          <span>{explain}</span>
        </div>
      </div>
    </RowShell>
  )
}

/** Synced host relay chain summary pills in host priority order; never leaks cloud relay hostnames. */
function ConfiguredRelayPills({ host }: { host: HostStatus }) {
  const { t } = useTranslation('settings')
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const mainRelayUrl = mainRelayOrigin(relayNodes)
  const chain = buildHostRelayChain(host, relayNodes, mainRelayUrl)
  if (chain.length === 0) return t('hosts.via.noRelay')
  const mode = host.relay?.policy?.mode
  return (
    <span className="k-relay-channels">
      {chain.map((item) => {
        const label =
          item.kind === 'official'
            ? t('hosts.page.channelOfficialPro')
            : item.kind === 'community'
              ? t('hosts.page.channelCommunity')
              : t(item.pinned ? 'hosts.page.channelOwnPinned' : 'hosts.page.channelOwn', {
                  host: hostChainItemLabel(t, item),
                })
        return (
          <Pill
            key={item.slot}
            tone={item.active ? 'success' : item.kind === 'own' ? 'primary' : 'neutral'}
          >
            <Icon icon={item.kind === 'own' ? Shield01Icon : CloudIcon} size={12} />
            {item.rank !== null && <span className="k-num">#{item.rank}</span>}
            <span>{label}</span>
          </Pill>
        )
      })}
      {mode && chain.length >= 2 && (
        <Pill>
          {t(
            mode === 'priority' ? 'remote.relay.combo.modePriority' : 'remote.relay.combo.modeAuto',
          )}
        </Pill>
      )}
    </span>
  )
}

/** Update… beside Relay: pastes a new pairing link from this host to refresh its relay and addresses. */
function UpdateHostRelay({ host }: { host: HostStatus }) {
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(false)
  const [round, setRound] = useState(0)
  const trigger = useRef<HTMLButtonElement>(null)
  const onOpenChange = (next: boolean): void => {
    if (next) setRound((n) => n + 1)
    setOpen(next)
  }
  return (
    <>
      <SetButton ref={trigger} onClick={() => onOpenChange(true)}>
        {t('hosts.page.updateRelay.button')}
      </SetButton>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <SettingsDialogContent finalFocus={trigger}>
          <UpdateHostRelayFlow key={round} host={host} open={open} onDone={() => setOpen(false)} />
        </SettingsDialogContent>
      </Dialog>
    </>
  )
}

function UpdateHostRelayFlow({
  host,
  open,
  onDone,
}: {
  host: HostStatus
  open: boolean
  onDone: () => void
}) {
  const { t } = useTranslation('settings')
  const [step, setStep] = useState<AddHostStep>({ kind: 'paste', invalid: false })
  const [draft, setDraft] = useState('')
  const [link, setLink] = useState('')
  const pairRef = useRef<number | null>(null)
  const attempt = useRef(0)
  const early = useRef(new Map<number, HostPairingState[]>())
  const input = useRef<HTMLInputElement>(null)

  const take = (state: HostPairingState): void => {
    if (state.state === 'added' || state.state === 'failed') pairRef.current = null
    if (state.state === 'added') {
      setStep({ kind: 'added', host: state.host, updated: state.updated })
    } else if (state.state === 'failed') {
      const reason = state.reason.startsWith('ssh_') ? 'unreachable' : state.reason
      setStep({
        kind: 'failed',
        reason: reason as Extract<AddHostStep, { kind: 'failed' }>['reason'],
      })
    } else if (state.state === 'connecting') {
      setStep({ kind: 'connecting' })
    } else if (state.state === 'confirm') {
      setStep({ kind: 'confirm', ...(state.code ? { code: state.code } : {}) })
    }
  }

  const closeCurrent = (): void => {
    const pairId = pairRef.current
    pairRef.current = null
    if (pairId !== null) void window.kettu.hosts.closePairing(pairId)
  }

  useEffect(() => {
    if (!open) return
    const off = window.kettu.hosts.onPairing(({ pairId, pairing: state }) => {
      if (pairId === pairRef.current) take(state)
      else early.current.set(pairId, [...(early.current.get(pairId) ?? []), state])
    })
    return () => {
      off()
      // A counter, not a node: the cleanup is meant to bump its latest value.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      attempt.current++
      closeCurrent()
    }
    // One subscription for each opening.
  }, [open])

  const start = (text: string): void => {
    const trimmed = text.trim()
    const directLink = parsePairingLink(trimmed) ? trimmed : null
    const shortCode = directLink ? null : normalizeShortPairingCode(trimmed)
    if (!directLink && !shortCode) {
      setStep({ kind: 'paste', invalid: true })
      return
    }
    closeCurrent()
    const run = ++attempt.current
    setLink(shortCode ?? trimmed)
    setStep({ kind: 'connecting' })
    const startPair = (resolvedLink: string): void => {
      window.kettu.hosts.pair(resolvedLink, host.id).then(
        (started) => {
          if (run !== attempt.current) {
            if (started.kind === 'pairing') void window.kettu.hosts.closePairing(started.pairId)
            return
          }
          if (started.kind === 'invalid') return setStep({ kind: 'paste', invalid: true })
          if (started.kind !== 'pairing') return setStep({ kind: 'failed', reason: started.kind })
          pairRef.current = started.pairId
          const waiting = early.current.get(started.pairId) ?? []
          early.current.delete(started.pairId)
          for (const state of waiting) take(state)
        },
        () => {
          if (run === attempt.current) setStep({ kind: 'failed', reason: 'unreachable' })
        },
      )
    }
    if (directLink) {
      startPair(directLink)
      return
    }
    window.kettu.remote.redeemShortCode(shortCode!).then(
      (redeemed) => {
        if (run !== attempt.current) return
        if (!redeemed.ok) {
          if (redeemed.reason === 'invalid') return setStep({ kind: 'paste', invalid: true })
          if (redeemed.reason === 'not_found') {
            return setStep({ kind: 'failed', reason: 'code_not_found' })
          }
          if (redeemed.reason === 'rate_limited') {
            return setStep({ kind: 'failed', reason: 'code_rate_limited' })
          }
          return setStep({ kind: 'failed', reason: 'unreachable' })
        }
        startPair(redeemed.link)
      },
      () => {
        if (run === attempt.current) setStep({ kind: 'failed', reason: 'unreachable' })
      },
    )
  }

  const again = (): void => {
    attempt.current++
    setDraft('')
    setStep({ kind: 'paste', invalid: false })
    requestAnimationFrame(() => input.current?.focus())
  }

  const name = hostDisplayName(host)

  return (
    <AddHostBody
      step={step}
      draft={draft}
      link={link}
      inputRef={input}
      title={t('hosts.page.updateRelay.title', { name })}
      hint={
        <Trans
          t={t}
          i18nKey="hosts.page.updateRelay.hint"
          values={{ name }}
          components={{ code: <code className="k-code" /> }}
        />
      }
      submitLabel={t('hosts.page.updateRelay.submit')}
      targetName={name}
      onDraft={(text) => {
        setDraft(text)
        if (step.kind === 'paste' && step.invalid) setStep({ kind: 'paste', invalid: false })
      }}
      onSubmit={start}
      onRetry={() => start(link)}
      onAgain={again}
      onDone={onDone}
    />
  )
}

/** Edit… beside the addresses, and the dialog that edits them with the checks of own addresses. */
function EditAddresses({ host }: { host: HostStatus }) {
  const { t } = useTranslation(['settings', 'common'])
  const [open, setOpen] = useState(false)
  const [list, setList] = useState<DirectAddress[]>(host.addresses)
  const [draft, setDraft] = useState('')
  const [problem, setProblem] = useState<'format' | 'repeat' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const errorId = useId()
  const full = list.length >= MAX_HOST_ADDRESSES
  const unchanged =
    JSON.stringify(list.map(addressKey)) === JSON.stringify(host.addresses.map(addressKey))
  const add = (event: FormEvent): void => {
    event.preventDefault()
    if (draft.trim() === '' || full) return
    const address = parseAddress(draft)
    if (!address) return setProblem('format')
    if (list.some((kept) => addressKey(kept) === addressKey(address))) return setProblem('repeat')
    setList([...list, address])
    setDraft('')
    setProblem(null)
  }
  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    const failed = await changeHost(t, host, () => window.kettu.hosts.setAddresses(host.id, list))
    setBusy(false)
    if (failed) setError(failed)
    else setOpen(false)
  }
  return (
    <>
      <SetButton onClick={() => setOpen(true)}>{t('hosts.page.edit')}</SetButton>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (next) {
            setList(host.addresses)
            setDraft('')
            setProblem(null)
            setError(null)
          }
          setOpen(next)
        }}
      >
        <SettingsDialogContent>
          <SettingsDialogHeader title={t('hosts.page.editTitle', { name: hostDisplayName(host) })}>
            {t('hosts.page.editBody')}
          </SettingsDialogHeader>
          <SettingsDialogBody>
            {list.length > 0 && (
              <ul className="kettu-sd__list">
                {list.map((address) => {
                  const shown = addressText(address)
                  return (
                    <li key={addressKey(address)} className="kettu-sd__address">
                      <span data-selectable="" className="k-mono k-name">
                        {shown}
                      </span>
                      <IconAction
                        label={t('remote.direct.own.remove', { address: shown })}
                        icon={Cancel01Icon}
                        onClick={() => setList(list.filter((kept) => kept !== address))}
                      />
                    </li>
                  )
                })}
              </ul>
            )}
            {!full && (
              <form className="kettu-sd__inline" onSubmit={add}>
                <input
                  value={draft}
                  autoFocus
                  aria-label={t('remote.direct.own.label')}
                  aria-invalid={problem !== null || undefined}
                  aria-describedby={problem ? errorId : undefined}
                  placeholder={t('remote.direct.own.placeholder')}
                  spellCheck={false}
                  autoComplete="off"
                  maxLength={300}
                  className={DIALOG_MONO_FIELD}
                  onChange={(event) => {
                    setDraft(event.target.value)
                    setProblem(null)
                  }}
                />
                <SetButton size="md" type="submit" disabled={draft.trim() === ''}>
                  {t('remote.direct.own.add')}
                </SetButton>
              </form>
            )}
            {problem && (
              <p id={errorId} className="kettu-sd__error">
                {problem === 'repeat' ? (
                  t('remote.direct.own.repeat')
                ) : (
                  <Trans
                    t={t}
                    i18nKey="remote.direct.own.invalid"
                    components={{
                      strong: <span />,
                      code: <span className="k-mono" />,
                    }}
                  />
                )}
              </p>
            )}
            {error && <p className="kettu-sd__error">{error}</p>}
          </SettingsDialogBody>
          <SettingsDialogFooter>
            <DialogClose render={<SetButton size="md" variant="ghost" />}>
              {t('common:actions.cancel')}
            </DialogClose>
            <SetButton
              size="md"
              variant="primary"
              loading={busy}
              disabled={unchanged || list.length === 0}
              onClick={() => void save()}
            >
              {t('hosts.page.save')}
            </SetButton>
          </SettingsDialogFooter>
        </SettingsDialogContent>
      </Dialog>
    </>
  )
}

function RemoveHost({ host }: { host: HostStatus }) {
  const { t } = useTranslation(['settings', 'common'])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const remove = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    const failed = await changeHost(t, host, () => window.kettu.hosts.remove(host.id))
    if (failed) {
      setError(failed)
      setBusy(false)
      return
    }
    setOpen(false)
    back()
  }
  return (
    <>
      <ControlError error={open ? null : error} />
      <DangerButton onClick={() => setOpen(true)}>{t('hosts.page.remove.button')}</DangerButton>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent className={CONFIRM}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('hosts.page.remove.title', { name: hostDisplayName(host) })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('hosts.page.remove.body', { name: hostDisplayName(host) })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && <p className="text-xs text-danger">{error}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void remove()}>
              {t('hosts.page.remove.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
