import { useEffect, type ReactNode } from 'react'
import {
  Alert02Icon,
  Moon02Icon,
  MoreHorizontalIcon,
  RefreshIcon,
  ShutDownIcon,
  SmartPhone01Icon,
  Sun03Icon,
  Unlink01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { DeviceInfo } from '@shared/device-host'
import { Button } from '@renderer/components/affect/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PaneBody, PaneContext, PaneIcon } from '@renderer/features/shell/panel-button'
import { rowGlide } from '@renderer/lib/row-glide'
import { cn } from '@renderer/lib/utils'
import { useSessionBotWorkReadOnly } from '@renderer/stores/bots'
import {
  closeDevice,
  devicesOf,
  loadDevices,
  seenDevices,
  shutDownDevice,
  useDevicePolling,
  useDevicesStore,
} from '@renderer/stores/devices'
import { useAwayTabs } from '@renderer/stores/tab-windows'
import { panelSession } from '@renderer/stores/view'
import { isDeviceRunning } from './capture'
import { CaptureTools } from './capture-tools'
import { disconnectHint, rowOf, systemOf, useAddable } from './device-marks'
import { DeviceRequest } from './device-request'
import { DeviceRow } from './device-row'
import { HostSetup } from './device-setup'
import { DeviceNotice, DeviceShown, DeviceStarting } from './device-stage'
import { useDeviceAppearance } from './use-device-appearance'

const DEVICES_GLIDE = rowGlide('.kp-devrow', ':focus-visible')

/**
 * What a device's tab shows in the side panel: the context bar with the device and its tools,
 * and its screen. With no device selected it lists the ones the session can open.
 */
export function DevicesPane({ panel }: { panel: string }) {
  const { t } = useTranslation('devices')
  const sessionId = panelSession(panel)
  const readOnly = useSessionBotWorkReadOnly(sessionId)
  const devices = useDevicesStore((s) => s.devices)
  const loaded = useDevicesStore((s) => s.loaded)
  const error = useDevicesStore((s) => s.error)
  const opening = useDevicesStore((s) => (sessionId ? s.opening[sessionId] : undefined))
  const selectedId = useDevicesStore((s) => (sessionId ? s.selected[sessionId] : undefined))
  const away = useAwayTabs('devices')
  const held = devicesOf(devices, sessionId).filter((device) => !away.has(device.id))
  const selected = held.find((device) => device.id === selectedId) ?? held[0] ?? null

  useDevicePolling(true)

  useEffect(() => {
    if (sessionId) seenDevices(sessionId)
  }, [sessionId])

  let body: ReactNode
  if (!sessionId) {
    body = <DeviceNotice icon={SmartPhone01Icon} title={t('empty.noSession')} />
  } else if (!loaded) {
    body = null
  } else if (error && devices.length === 0) {
    body = (
      <DeviceNotice icon={Alert02Icon} title={t('empty.failed')} text={error}>
        <Button
          variant="secondary"
          size="sm"
          icon={<PaneIcon icon={RefreshIcon} size={14} />}
          onClick={() => void loadDevices()}
        >
          {t('actions.retry')}
        </Button>
      </DeviceNotice>
    )
  } else if (opening && !selected) {
    body = <DeviceStarting name={devices.find((device) => device.id === opening)?.name ?? null} />
  } else if (!selected) {
    body = <NoDevice sessionId={sessionId} readOnly={readOnly} />
  } else {
    body = <DeviceShown device={selected} sessionId={sessionId} readOnly={readOnly} />
  }

  return (
    <PaneBody data-devices-panel="">
      {selected && (
        <PaneContext
          tools={
            <>
              {sessionId && <CaptureTools device={selected} sessionId={sessionId} />}
              {!readOnly && (
                <MoreMenu
                  key={`${sessionId ?? ''}:${selected.id}`}
                  device={selected}
                  sessionId={sessionId}
                  running={isDeviceRunning(selected)}
                />
              )}
            </>
          }
        >
          <span className="kp-ctx__place" title={selected.name}>
            <b>{selected.name}</b>
            {selected.osVersion && <span>{systemOf(selected)}</span>}
          </span>
        </PaneContext>
      )}
      <div className="kp-body">
        {!readOnly && sessionId && <DeviceRequest sessionId={sessionId} />}
        {body}
      </div>
    </PaneBody>
  )
}

/** The devices a session can add, by system: every one of this host it does not hold yet. */
function MoreMenu({
  device,
  sessionId,
  running,
}: {
  device: DeviceInfo | null
  sessionId: string | null
  running: boolean
}) {
  const { t } = useTranslation('devices')
  const { appearance, onOpenChange, choose } = useDeviceAppearance({
    deviceId: device?.id ?? null,
    sessionId,
    running,
  })
  const usable = device !== null && sessionId !== null
  const virtual = device !== null && device.kind !== 'physical'

  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  aria-label={t('actions.more')}
                  disabled={!usable}
                  className="kp-tool app-region-no-drag"
                />
              }
            />
          }
        >
          <PaneIcon icon={MoreHorizontalIcon} />
        </TooltipTrigger>
        <TooltipContent>{t('actions.more')}</TooltipContent>
      </Tooltip>
      {usable && (
        <DropdownMenuContent align="end" className="min-w-60">
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('more.appearance')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={appearance ?? ''}
              onValueChange={(value) => {
                if (value === 'light' || value === 'dark') choose(value)
              }}
            >
              <DropdownMenuRadioItem value="light" disabled={!appearance} closeOnClick={false}>
                <PaneIcon icon={Sun03Icon} size={16} />
                {t('more.light')}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="dark" disabled={!appearance} closeOnClick={false}>
                <PaneIcon icon={Moon02Icon} size={16} />
                {t('more.dark')}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="h-auto items-start py-1.5"
            onClick={() => void closeDevice(sessionId, device.id)}
          >
            <PaneIcon icon={Unlink01Icon} size={16} className="mt-0.5" />
            <span className="flex min-w-0 flex-col">
              <span>{t('more.disconnect')}</span>
              <span className={cn('text-small text-tertiary')}>{disconnectHint(t, device)}</span>
            </span>
          </DropdownMenuItem>
          {virtual && (
            <DropdownMenuItem
              variant="destructive"
              disabled={device.state === 'shutdown'}
              onClick={() => void shutDownDevice(sessionId, device.id)}
            >
              <PaneIcon icon={ShutDownIcon} size={16} />
              {t('more.shutDown')}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      )}
    </DropdownMenu>
  )
}

/** With nothing open yet, the pane lists what can be opened, as the add menu does. */
function NoDevice({ sessionId, readOnly }: { sessionId: string; readOnly: boolean }) {
  const { t } = useTranslation('devices')
  const environment = useDevicesStore((s) => s.environment)
  const groups = useAddable(sessionId)
  if (readOnly) {
    return <DeviceNotice icon={SmartPhone01Icon} title={t('picker.none')} />
  }
  const list = groups.length > 0 && (
    <div ref={DEVICES_GLIDE} className="kp-devlist">
      {groups.map((group) => (
        <section key={group.title}>
          <h3 className="kp-devlist__head">{group.title}</h3>
          {group.devices.map((device) => (
            <button
              key={device.id}
              type="button"
              onClick={() => void rowOf(device).act(sessionId)}
              className={cn('kp-devrow', device.sessionId !== null && 'items-start py-1.5')}
            >
              <DeviceRow device={device} />
            </button>
          ))}
        </section>
      ))}
    </div>
  )
  // A Mac without Xcode, or a computer with neither system's tools, is set up first.
  const setUp =
    environment !== null &&
    !environment.ios &&
    (environment.platform === 'darwin' || !environment.android)
  if (setUp) {
    return (
      <div className="kp-device-scroll">
        <HostSetup environment={environment} />
        {list}
      </div>
    )
  }
  if (!list) {
    return (
      <DeviceNotice icon={SmartPhone01Icon} title={t('picker.none')} text={t('picker.noneHint')} />
    )
  }
  return (
    <div className="kp-device-center">
      <DeviceNotice icon={SmartPhone01Icon} title={t('picker.title')} text={t('picker.hint')} />
      {list}
    </div>
  )
}

export default DevicesPane
