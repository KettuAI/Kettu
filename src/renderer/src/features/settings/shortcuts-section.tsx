import { useCallback, useEffect, useMemo, useState } from 'react'
import { KeyboardIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { defaultStopShortcut } from '@shared/computer-use'
import {
  CUSTOMIZABLE_SHORTCUTS,
  findAllShortcutConflicts,
  findToggleWindowConflict,
  isCustomizedShortcut,
  resetAllShortcuts,
  type CustomizableShortcutId,
  type ToggleWindowShortcutStatus,
} from '@shared/shortcuts'
import { errorMessage } from '@renderer/lib/host'
import { isWeb, platform } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { ControlError, SetButton } from './controls'
import type { GroupDef, RowDef, SectionDef } from './model'
import { GroupNote } from './rows'
import {
  GlobalToggleShortcutControl,
  ShortcutsCheatSheet,
  ShortcutsFilterInput,
} from './shortcuts-rows'

type RecordingTarget = CustomizableShortcutId | 'toggleWindow' | null

/**
 * Settings › Shortcuts: Global toggle-window shortcut on top, followed by a single two-column
 * searchable cheat sheet of all in-app shortcuts (editable first, fixed muted after).
 */
export function useShortcutsSection(): SectionDef {
  const { t } = useTranslation('settings')
  const overrides = useSettingsStore((s) => s.settings.shortcuts?.overrides)
  const toggleWindow = useSettingsStore((s) => s.settings.shortcuts?.toggleWindow ?? '')
  const rawStopShortcut = useSettingsStore((s) => s.settings.computerUse.stopShortcut)
  const shown = useViewStore((s) => s.settings.open && s.settings.section === 'shortcuts')
  const [recordingId, setRecordingId] = useState<RecordingTarget>(null)
  const [filter, setFilter] = useState('')
  const [resetError, setResetError] = useState<string | null>(null)
  const [resetting, setResetting] = useState(false)
  const [globalStatus, setGlobalStatus] = useState<ToggleWindowShortcutStatus | null>(null)

  const desktop = !isWeb
  const stopShortcut = desktop ? rawStopShortcut || defaultStopShortcut(platform) : undefined
  const activeToggleWindow = desktop && toggleWindow ? toggleWindow : undefined

  const retryGlobal = useCallback(() => {
    if (!desktop) return
    void window.kettu.shortcuts.retryGlobal().then(setGlobalStatus, () => {})
  }, [desktop])

  useEffect(() => {
    if (!desktop) return
    const stop = window.kettu.shortcuts.onGlobalStatusChanged(setGlobalStatus)
    if (shown) {
      void window.kettu.shortcuts.globalStatus().then(setGlobalStatus, () => {})
    }
    return stop
  }, [desktop, shown])

  useEffect(() => {
    if (!desktop || !shown) return
    if (globalStatus?.state !== 'conflict' && globalStatus?.state !== 'error') return
    // Re-try registration when returning from another app or System Settings after freeing the key.
    window.addEventListener('focus', retryGlobal)
    return () => window.removeEventListener('focus', retryGlobal)
  }, [desktop, shown, globalStatus?.state, retryGlobal])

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
        toggleWindowShortcut: activeToggleWindow,
      }),
    [overrides, desktop, stopShortcut, activeToggleWindow],
  )

  const toggleWindowConflict = useMemo(
    () =>
      activeToggleWindow
        ? findToggleWindowConflict(activeToggleWindow, overrides, platform, {
            desktop,
            stopShortcut,
          })
        : null,
    [activeToggleWindow, overrides, desktop, stopShortcut],
  )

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
        recordingId={recordingId === 'toggleWindow' ? null : recordingId}
        persistedConflicts={persistedConflicts}
        stopShortcut={stopShortcut}
        toggleWindowShortcut={activeToggleWindow}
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
              <GlobalToggleShortcutControl
                recording={recordingId === 'toggleWindow'}
                persistedConflict={toggleWindowConflict ?? undefined}
                stopShortcut={stopShortcut}
                status={globalStatus}
                onRecordingChange={(active) => setRecordingId(active ? 'toggleWindow' : null)}
                onRetry={retryGlobal}
              />
            ),
          },
        ] satisfies RowDef[])
      : []),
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
