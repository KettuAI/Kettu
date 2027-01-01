// The controls of Appearance: color mode, motion, window and sidebar.

import { useTranslation } from 'react-i18next'
import { shownReduceMotion, type SettingsFile } from '@shared/settings'
import { readSidebarGrouping, SIDEBAR_GROUPINGS } from '@shared/sidebar-grouping'
import { ControlError, Segmented, SettingSwitch } from './controls'
import { useApply } from './use-apply'
import { useSettings } from './use-settings'

export type ColorMode = SettingsFile['appearance']['theme']

const COLOR_MODES: readonly ColorMode[] = ['system', 'light', 'dark']

/** The color mode selector in Settings > Appearance. */
export function ColorMode() {
  const { t } = useTranslation('settings')
  const value = useSettings().appearance.theme
  const [apply, error] = useApply()
  return (
    <span className="k-end">
      <ControlError error={error} />
      <Segmented
        label={t('appearance.colorMode.name')}
        value={value}
        options={COLOR_MODES.map((mode) => ({
          value: mode,
          label: t(`appearance.colorMode.${mode}`),
        }))}
        onChange={(v) => apply({ appearance: { theme: v } })}
      />
    </span>
  )
}

export function PowerSaving({ label }: { label: string }) {
  const checked = useSettings().appearance.powerSaving
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { powerSaving: v } })}
      />
    </>
  )
}

export function ReduceMotion() {
  const { t } = useTranslation('settings')
  const { appearance } = useSettings()
  const value = shownReduceMotion(appearance)
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={t('appearance.reduceMotion.name')}
        value={value}
        options={[
          { value: 'system', label: t('appearance.reduceMotion.system') },
          { value: 'always', label: t('appearance.reduceMotion.always') },
        ]}
        // Power saving decides it then; the user's own choice is back once that is off.
        disabled={appearance.powerSaving}
        onChange={(v) => apply({ appearance: { reduceMotion: v } })}
      />
    </>
  )
}

export function BackgroundMotion({ label }: { label: string }) {
  const { appearance } = useSettings()
  // Nothing moves then, in front or not.
  const still = shownReduceMotion(appearance) === 'always'
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={appearance.backgroundMotion && !appearance.powerSaving}
        disabled={still}
        onChange={(v) => apply({ appearance: { backgroundMotion: v } })}
      />
    </>
  )
}

export function NewSessionGlow({ label }: { label: string }) {
  const checked = useSettings().appearance.newSessionGlow
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { newSessionGlow: v } })}
      />
    </>
  )
}

export function TrustInKettuLook({ label }: { label: string }) {
  const checked = useSettings().appearance.trustInKettuLook
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { trustInKettuLook: v } })}
      />
    </>
  )
}

export function AlwaysOnTop({ label }: { label: string }) {
  const checked = useSettings().appearance.alwaysOnTop
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { alwaysOnTop: v } })}
      />
    </>
  )
}

export function SidebarHover({ label }: { label: string }) {
  const checked = useSettings().appearance.sidebarHover
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { sidebarHover: v } })}
      />
    </>
  )
}

export function SidebarAutoFollow({ label }: { label: string }) {
  const checked = useSettings().appearance.sidebarAutoFollow
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { sidebarAutoFollow: v } })}
      />
    </>
  )
}

export function SidebarActivityTime({ label }: { label: string }) {
  const checked = useSettings().appearance.sidebarActivityTime
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { sidebarActivityTime: v } })}
      />
    </>
  )
}

export function CloseSidePanelWithLastTab({ label }: { label: string }) {
  const checked = useSettings().appearance.closeSidePanelWithLastTab
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { closeSidePanelWithLastTab: v } })}
      />
    </>
  )
}

/** Lists the sidebar's sessions by project or by status, as the sidebar's View menu does. */
export function SidebarGroupingControl() {
  const { t } = useTranslation('settings')
  const value = readSidebarGrouping(useSettings().appearance.sidebarGrouping)
  const [apply, error] = useApply()
  return (
    <span className="k-end">
      <ControlError error={error} />
      <Segmented
        label={t('appearance.sidebarGrouping.name')}
        value={value}
        options={SIDEBAR_GROUPINGS.map((mode) => ({
          value: mode,
          label: t(`appearance.sidebarGrouping.${mode}.name`),
        }))}
        onChange={(v) => apply({ appearance: { sidebarGrouping: v } })}
      />
    </span>
  )
}
