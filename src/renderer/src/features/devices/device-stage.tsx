import { useState, type ReactNode } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import {
  Alert02Icon,
  ArrowTurnBackwardIcon,
  DashboardSquare01Icon,
  Home01Icon,
  PlayIcon,
  RefreshIcon,
  RotateClockwiseIcon,
  ShutDownIcon,
  SquareLock02Icon,
  Unlink01Icon,
  VolumeHighIcon,
  VolumeLowIcon,
} from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { DeviceButton, DeviceInfo } from '@shared/device-host'
import type { TabWindowShape } from '@shared/tab-window'
import { Button } from '@renderer/components/affect/button'
import { PillDock } from '@renderer/components/control/pill-dock'
import { SurfacePill } from '@renderer/components/control/surface-pill'
import { useControlAgent } from '@renderer/components/control/use-control-agent'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import { PaneIcon, PaneSpinner, PanelButton } from '@renderer/features/shell/panel-button'
import { hostOfPath } from '@renderer/lib/host-paths'
import {
  controlDevice,
  openDevice,
  pressDeviceButton,
  setDeviceStream,
  useDevicesStore,
} from '@renderer/stores/devices'
import { useSessionsStore } from '@renderer/stores/sessions'
import { DeviceScreen } from './device-screen'
import { DeviceSetup } from './device-setup'

// The hardware buttons in groups: navigation, volume, then turning the device.
const BUTTONS: {
  button: DeviceButton
  platforms: DeviceInfo['platform'][]
  icon: IconSvgElement
}[][] = [
  [
    { button: 'back', platforms: ['android'], icon: ArrowTurnBackwardIcon },
    { button: 'home', platforms: ['ios', 'android'], icon: Home01Icon },
    { button: 'recents', platforms: ['android'], icon: DashboardSquare01Icon },
    { button: 'lock', platforms: ['ios', 'android'], icon: SquareLock02Icon },
  ],
  [
    { button: 'volumeDown', platforms: ['ios', 'android'], icon: VolumeLowIcon },
    { button: 'volumeUp', platforms: ['ios', 'android'], icon: VolumeHighIcon },
  ],
  [{ button: 'rotate', platforms: ['ios', 'android'], icon: RotateClockwiseIcon }],
]

/** The device's screen, or what it waits for in the screen's place. */
export function DeviceShown({
  device,
  sessionId,
  readOnly,
  onShape,
}: {
  device: DeviceInfo
  sessionId: string
  readOnly: boolean
  /** In a window of its own: hears the device's proportions each time they are known anew. */
  onShape?: (shape: TabWindowShape) => void
}) {
  const { t } = useTranslation('devices')
  const environment = useDevicesStore((s) => s.environment)
  const opening = useDevicesStore((s) => s.opening[sessionId])
  const stream = useDevicesStore((s) => s.streams[device.id])
  if (device.problems.length > 0) {
    return (
      <div className="kp-device-scroll">
        <DeviceSetup device={device} environment={environment} />
      </div>
    )
  }
  if (device.state === 'booting' || opening === device.id) {
    // The host refuses to stream a device until it has booted.
    return <DeviceStarting name={device.name} />
  }
  if (device.state === 'shutdown') {
    return (
      <DeviceNotice
        icon={ShutDownIcon}
        title={t('screen.shutdown', { name: device.name })}
        text={t('screen.shutdownHint')}
      >
        {!readOnly && (
          <Button
            variant="secondary"
            size="sm"
            icon={<PaneIcon icon={PlayIcon} size={14} />}
            onClick={() => void openDevice(sessionId, device.id)}
          >
            {t('actions.boot')}
          </Button>
        )}
      </DeviceNotice>
    )
  }
  if (device.state === 'unavailable') {
    return (
      <DeviceNotice
        icon={Unlink01Icon}
        title={t('screen.unavailable', { name: device.name })}
        text={t('screen.unavailableHint')}
      />
    )
  }
  if ((stream?.state === 'error' || stream?.state === 'stopped') && !stream.drawn) {
    return (
      <DeviceNotice
        icon={Alert02Icon}
        title={t('screen.failed', { name: device.name })}
        text={
          stream.error ? (
            <code className="kp-device-reason">{stream.error}</code>
          ) : (
            t('screen.error')
          )
        }
      >
        <Button
          variant="secondary"
          size="sm"
          icon={<PaneIcon icon={RefreshIcon} size={14} />}
          onClick={() => setDeviceStream(device.id, null)}
        >
          {t('actions.retry')}
        </Button>
      </DeviceNotice>
    )
  }
  return <Stage device={device} sessionId={sessionId} readOnly={readOnly} onShape={onShape} />
}

/** A state in the screen's place: an icon, a title, one line and the next step. */
export function DeviceNotice({
  icon,
  media,
  title,
  text,
  children,
}: {
  icon?: IconSvgElement
  media?: ReactNode
  title: ReactNode
  text?: ReactNode
  children?: ReactNode
}) {
  return (
    <Empty className="kp-device-empty">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          {media ?? (icon && <PaneIcon icon={icon} size={20} />)}
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        {text && <EmptyDescription>{text}</EmptyDescription>}
      </EmptyHeader>
      {children && <EmptyContent>{children}</EmptyContent>}
    </Empty>
  )
}

export function DeviceStarting({ name }: { name: string | null }) {
  const { t } = useTranslation('devices')
  return (
    <DeviceNotice
      media={<PaneSpinner />}
      title={name ? t('empty.starting', { name }) : t('empty.opening')}
      text={t('empty.openingHint')}
    />
  )
}

/**
 * The device on its stage: the screen, and its hardware buttons under it; while a turn uses it,
 * the pill over the buttons says who has it.
 */
function Stage({
  device,
  sessionId,
  readOnly,
  onShape,
}: {
  device: DeviceInfo
  sessionId: string
  readOnly: boolean
  onShape?: (shape: TabWindowShape) => void
}) {
  const { t } = useTranslation('devices')
  const { t: tc } = useTranslation('control')
  const operator = device.operator
  const control = operator?.control ?? null
  const agentId = useSessionsStore((s) =>
    operator?.sessionId ? (s.byId[operator.sessionId]?.agentId ?? null) : null,
  )
  const hostId = useSessionsStore((s) =>
    operator?.sessionId ? hostOfPath(s.byId[operator.sessionId]?.projectPath ?? '') : null,
  )
  const agent = useControlAgent(agentId, hostId)
  const agentName = agent?.name ?? operator?.agentName ?? tc('agent')
  const [nudge, setNudge] = useState(0)
  const held = () => setNudge((n) => n + 1)
  const takeOver = () => {
    if (!readOnly) controlDevice('devices.takeOver', device.id, sessionId)
  }
  const handBack = () => {
    if (!readOnly) controlDevice('devices.handBack', device.id, sessionId)
  }
  return (
    <div className="kp-stage">
      <DeviceScreen
        key={`${sessionId}:${device.id}`}
        device={device}
        sessionId={sessionId}
        control={control}
        agentName={agentName}
        readOnly={readOnly}
        onHeld={held}
        onTakeOver={takeOver}
        onShape={onShape}
      />
      <PillDock kind="device" className="kp-stage__pill">
        <AnimatePresence>
          {control && (
            <SurfacePill
              key="pill"
              control={control}
              agent={agent}
              agentName={agentName}
              scope={tc('scope.device')}
              nudge={nudge}
              readOnly={readOnly}
              onTakeOver={takeOver}
              onHandBack={handBack}
              // No step is asked on a device; Done hands it back all the same.
              onDone={handBack}
            />
          )}
        </AnimatePresence>
      </PillDock>
      {!readOnly && (
        <div
          role="toolbar"
          aria-label={t('buttons.label')}
          className="kp-hw"
          data-held={control?.kind === 'agent' || undefined}
        >
          {BUTTONS.map((group, index) => {
            const shown = group.filter((entry) => entry.platforms.includes(device.platform))
            return (
              shown.length > 0 && (
                <span key={index} className="contents">
                  {index > 0 && <span aria-hidden className="kp-hw__gap" />}
                  {shown.map(({ button, icon }) => (
                    <PanelButton
                      key={button}
                      label={t(`buttons.${button}`)}
                      onClick={() =>
                        control?.kind === 'agent'
                          ? held()
                          : pressDeviceButton(sessionId, device.id, button)
                      }
                    >
                      <PaneIcon icon={icon} />
                    </PanelButton>
                  ))}
                </span>
              )
            )
          })}
        </div>
      )}
    </div>
  )
}
