import { useCallback, useEffect, useMemo, useState } from 'react'
import { KeyboardIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { defaultStopShortcut } from '@shared/computer-use'
import {
  CUSTOMIZABLE_SHORTCUTS,
  customStopSessionBinding,
  findAllShortcutConflicts,
  findCaptureAreaConflict,
  findStopSessionConflict,
  findToggleWindowConflict,
  isCustomizedShortcut,
  resetAllShortcuts,
  sanitizeStopSessionShortcut,
  type CustomizableShortcutId,
  type GlobalShortcutId,
  type GlobalShortcutStatus,
} from '@shared/shortcuts'
import { errorMessage } from '@renderer/lib/host'
import { isWeb, platform } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { ControlError, SetButton, SettingSwitch } from './controls'
import { systemHas, type GroupDef, type RowDef, type SectionDef } from './model'
import { GroupNote } from './rows'
import {
  GlobalShortcutControl,
  ShortcutsCheatSheet,
  ShortcutsFilterInput,
  StopSessionShortcutControl,
} from './shortcuts-rows'

type RecordingTarget = CustomizableShortcutId | GlobalShortcutId | 'stopSession' | null

const NO_STATUS: Record<GlobalShortcutId, GlobalShortcutStatus | null> = {
  toggleWindow: null,
  captureArea: null,
}

/**
 * Settings › Shortcuts: the global toggle-window shortcut on top and, on macOS, the area capture
 * shortcut under it, followed by a single two-column searchable cheat sheet of all in-app shortcuts (editable first, fixed muted after).
 */
export function useShortcutsSection(): SectionDef {
  const { t } = useTranslation('settings')
  const overrides = useSettingsStore((s) => s.settings.shortcuts?.overrides)
  const toggleWindow = useSettingsStore((s) => s.settings.shortcuts?.toggleWindow ?? '')
  const captureArea = useSettingsStore((s) => s.settings.shortcuts?.captureArea ?? '')
  const captureAreaGlobal = useSettingsStore(
    (s) => s.settings.shortcuts?.captureAreaGlobal ?? false,
  )
  const stopSession = useSettingsStore((s) =>
    sanitizeStopSessionShortcut(s.settings.shortcuts?.stopSession),
  )
  const rawStopShortcut = useSettingsStore((s) => s.settings.computerUse.stopShortcut)
  const shown = useViewStore((s) => s.settings.open && s.settings.section === 'shortcuts')
  const [recordingId, setRecordingId] = useState<RecordingTarget>(null)
  const [filter, setFilter] = useState('')
  const [resetError, setResetError] = useState<string | null>(null)
  const [resetting, setResetting] = useState(false)
  const [switchError, setSwitchError] = useState<string | null>(null)
  const [statuses, setStatuses] = useState(NO_STATUS)
  const globalStatus = statuses.toggleWindow

  const desktop = !isWeb
  const stopShortcut = desktop ? rawStopShortcut || defaultStopShortcut(platform) : undefined
  const activeToggleWindow = desktop && toggleWindow ? toggleWindow : undefined
  const capturesArea = desktop && systemHas('shortcuts.captureArea')
  const activeCaptureArea = capturesArea && captureArea ? captureArea : undefined
  const activeStopSessionCustom = customStopSessionBinding(stopSession) ?? undefined

  const setStatus = useCallback(
    (id: GlobalShortcutId, status: GlobalShortcutStatus) =>
      setStatuses((current) => ({ ...current, [id]: status })),
    [],
  )
  const retryGlobal = useCallback(
    (id: GlobalShortcutId) => {
      if (!desktop) return
      void window.kettu.shortcuts.retryGlobal(id).then(
        (status) => setStatus(id, status),
        () => {},
      )
    },
    [desktop, setStatus],
  )

  useEffect(() => {
    if (!desktop) return
    const stop = window.kettu.shortcuts.onGlobalStatusChanged(({ id, status }) =>
      setStatus(id, status),
    )
    if (shown) {
      for (const id of ['toggleWindow', 'captureArea'] as const) {
        void window.kettu.shortcuts.globalStatus(id).then(
          (status) => setStatus(id, status),
          () => {},
        )
      }
    }
    return stop
  }, [desktop, shown, setStatus])

  const failed = (['toggleWindow', 'captureArea'] as const)
    .filter((id) => statuses[id]?.state === 'conflict' || statuses[id]?.state === 'error')
    .join(' ')

  useEffect(() => {
    if (!desktop || !shown) return
    if (!failed) return
    // Re-try registration when returning from another app or System Settings after freeing the key.
    const retry = () => {
      for (const id of failed.split(' ') as GlobalShortcutId[]) retryGlobal(id)
    }
    window.addEventListener('focus', retry)
    return () => window.removeEventListener('focus', retry)
  }, [desktop, shown, failed, retryGlobal])

  const visibleDefs = useMemo(
    () => CUSTOMIZABLE_SHORTCUTS.filter((def) => desktop || !def.desktopOnly),
    [desktop],
  )

  const customizedCount = useMemo(
    () => visibleDefs.filter((def) => isCustomizedShortcut(def.id, overrides, platform)).length,
    [visibleDefs, overrides],
  )

  const persistedConflicts = useMemo(
    () =>
      findAllShortcutConflicts(overrides, platform, {
        desktop,
        stopShortcut,
        stopSessionShortcut: activeStopSessionCustom,
        toggleWindowShortcut: activeToggleWindow,
        captureAreaShortcut: activeCaptureArea,
      }),
    [
      overrides,
      desktop,
      stopShortcut,
      activeStopSessionCustom,
      activeToggleWindow,
      activeCaptureArea,
    ],
  )

  const toggleWindowConflictOf = (candidate: string) =>
    findToggleWindowConflict(candidate, overrides, platform, {
      desktop,
      stopShortcut,
      stopSessionShortcut: activeStopSessionCustom,
      captureAreaShortcut: activeCaptureArea,
    })
  const captureAreaConflictOf = (candidate: string) =>
    findCaptureAreaConflict(candidate, overrides, platform, {
      stopShortcut,
      stopSessionShortcut: activeStopSessionCustom,
      toggleWindowShortcut: activeToggleWindow,
    })
  const stopSessionConflictOf = (candidate: string) =>
    findStopSessionConflict(candidate, overrides, platform, {
      desktop,
      stopShortcut,
      toggleWindowShortcut: activeToggleWindow,
      captureAreaShortcut: activeCaptureArea,
    })

  const resetAll = () => {
    setRecordingId(null)
    setResetError(null)
    setResetting(true)
    useSettingsStore
      .getState()
      .update({ shortcuts: { overrides: resetAllShortcuts() } })
      .catch((error: unknown) => setResetError(errorMessage(error)))
      .finally(() => setResetting(false))
  }

  const setCaptureAreaGlobal = (next: boolean) => {
    setSwitchError(null)
    useSettingsStore
      .getState()
      .update({ shortcuts: { captureAreaGlobal: next } })
      .catch((error: unknown) => setSwitchError(errorMessage(error)))
  }

  const captureGroup: GroupDef = {
    id: 'capture-area',
    label: t('shortcuts.groups.captureArea'),
  }

  const sessionsGroup: GroupDef = {
    id: 'sessions',
    label: t('shortcuts.groups.sessions'),
  }

  const globalGroup: GroupDef = {
    id: 'global',
    label: t('shortcuts.groups.global'),
    description: t('shortcuts.global.groupDescription'),
    note:
      globalStatus?.wayland && !toggleWindow ? (
        <GroupNote>{t('shortcuts.global.waylandHint')}</GroupNote>
      ) : undefined,
  }

  const inAppGroup: GroupDef = {
    id: 'in-app',
    label: t('shortcuts.groups.inApp'),
    description:
      customizedCount > 0
        ? t('shortcuts.customizedCount', { count: customizedCount })
        : t('shortcuts.recordGuide'),
    actions: (
      <div className="k-sc-head-actions">
        <ControlError error={resetError} />
        <ShortcutsFilterInput value={filter} onChange={setFilter} />
        <SetButton size="sm" disabled={customizedCount === 0 || resetting} onClick={resetAll}>
          {t('shortcuts.resetAll')}
        </SetButton>
      </div>
    ),
    card: () => (
      <ShortcutsCheatSheet
        filter={filter}
        recordingId={
          recordingId === 'toggleWindow' ||
          recordingId === 'captureArea' ||
          recordingId === 'stopSession'
            ? null
            : recordingId
        }
        persistedConflicts={persistedConflicts}
        stopShortcut={stopShortcut}
        stopSessionShortcut={activeStopSessionCustom}
        toggleWindowShortcut={activeToggleWindow}
        captureAreaShortcut={activeCaptureArea}
        onRecordingChange={(next) => setRecordingId(next)}
      />
    ),
  }

  const rows: RowDef[] = [
    ...(desktop
      ? ([
          {
            id: 'shortcut-toggleWindow',
            setting: 'shortcuts.toggleWindow',
            group: globalGroup,
            render: () => (
              <GlobalShortcutControl
                id="toggleWindow"
                clearTitle={t('shortcuts.global.clearTitle')}
                recording={recordingId === 'toggleWindow'}
                persistedConflict={
                  (activeToggleWindow && toggleWindowConflictOf(activeToggleWindow)) || undefined
                }
                findConflict={toggleWindowConflictOf}
                status={globalStatus}
                onRecordingChange={(active) => setRecordingId(active ? 'toggleWindow' : null)}
                onRetry={() => retryGlobal('toggleWindow')}
              />
            ),
          },
        ] satisfies RowDef[])
      : []),
    ...(capturesArea
      ? ([
          {
            id: 'shortcut-captureArea',
            setting: 'shortcuts.captureArea',
            group: captureGroup,
            render: () => (
              <GlobalShortcutControl
                id="captureArea"
                clearTitle={t('shortcuts.captureArea.clearTitle')}
                recording={recordingId === 'captureArea'}
                persistedConflict={
                  (activeCaptureArea && captureAreaConflictOf(activeCaptureArea)) || undefined
                }
                findConflict={captureAreaConflictOf}
                status={statuses.captureArea}
                onRecordingChange={(active) => setRecordingId(active ? 'captureArea' : null)}
                onRetry={() => retryGlobal('captureArea')}
              />
            ),
          },
          {
            id: 'shortcut-captureAreaGlobal',
            setting: 'shortcuts.captureAreaGlobal',
            group: captureGroup,
            render: () => (
              <>
                <ControlError error={switchError} />
                <SettingSwitch
                  label={t('shortcuts.items.captureAreaGlobal.name')}
                  checked={captureAreaGlobal}
                  disabled={!captureArea}
                  onChange={setCaptureAreaGlobal}
                />
              </>
            ),
          },
        ] satisfies RowDef[])
      : []),
    {
      id: 'shortcut-stopSession',
      setting: 'shortcuts.stopSession',
      group: sessionsGroup,
      render: () => (
        <StopSessionShortcutControl
          recording={recordingId === 'stopSession'}
          persistedConflict={
            (activeStopSessionCustom && stopSessionConflictOf(activeStopSessionCustom)) || undefined
          }
          findConflict={stopSessionConflictOf}
          onRecordingChange={(active) => setRecordingId(active ? 'stopSession' : null)}
        />
      ),
    },
    {
      id: 'shortcuts-sheet',
      setting: 'shortcuts.newSession',
      unsearched: true,
      group: inAppGroup,
      render: () => null,
    },
    ...visibleDefs.map((def): RowDef => ({
      id: `shortcut-${def.id}`,
      setting: `shortcuts.${def.id}`,
      group: inAppGroup,
      searchOnly: true,
      render: () => null,
    })),
  ]

  return {
    id: 'shortcuts',
    title: t('sections.shortcuts'),
    description: t('pages.shortcuts'),
    icon: KeyboardIcon,
    rows,
  }
}
