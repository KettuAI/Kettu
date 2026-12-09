import { useMemo, useState } from 'react'
import { KeyboardIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { defaultStopShortcut } from '@shared/computer-use'
import {
  CUSTOMIZABLE_SHORTCUTS,
  findAllShortcutConflicts,
  isCustomizedShortcut,
  resetAllShortcuts,
  type CustomizableShortcutId,
  type ShortcutGroupName,
} from '@shared/shortcuts'
import { errorMessage } from '@renderer/lib/host'
import { isWeb, platform } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'
import { ControlError, SetButton } from './controls'
import type { GroupDef, RowDef, SectionDef } from './model'
import { ShortcutRecorderControl } from './shortcuts-rows'

const GROUPS: readonly ShortcutGroupName[] = ['general', 'sessions', 'composer', 'terminal']

/** 「设置 › 快捷键」页面：展示核心可自定义操作，支持点击录制改键、冲突检测与单项/全部恢复默认。 */
export function useShortcutsSection(): SectionDef {
  const { t } = useTranslation('settings')
  const overrides = useSettingsStore((s) => s.settings.shortcuts?.overrides)
  const rawStopShortcut = useSettingsStore((s) => s.settings.computerUse.stopShortcut)
  const [recordingId, setRecordingId] = useState<CustomizableShortcutId | null>(null)
  const [resetError, setResetError] = useState<string | null>(null)
  const [resetting, setResetting] = useState(false)

  const desktop = !isWeb
  const stopShortcut = desktop ? rawStopShortcut || defaultStopShortcut(platform) : undefined

  const visibleDefs = useMemo(
    () => CUSTOMIZABLE_SHORTCUTS.filter((def) => desktop || !def.desktopOnly),
    [desktop],
  )

  const customizedCount = useMemo(
    () => visibleDefs.filter((def) => isCustomizedShortcut(def.id, overrides, platform)).length,
    [visibleDefs, overrides],
  )

  const persistedConflicts = useMemo(
    () => findAllShortcutConflicts(overrides, platform, { desktop, stopShortcut }),
    [overrides, desktop, stopShortcut],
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

  const groupMap = new Map<ShortcutGroupName, GroupDef>()
  for (const name of GROUPS) {
    groupMap.set(name, {
      id: name,
      label: t(`shortcuts.groups.${name}`),
      ...(name === 'general'
        ? {
            description:
              customizedCount > 0
                ? t('shortcuts.customizedCount', { count: customizedCount })
                : t('shortcuts.recordGuide'),
            actions: (
              <div className="flex items-center gap-2">
                <ControlError error={resetError} />
                <SetButton
                  size="sm"
                  disabled={customizedCount === 0 || resetting}
                  onClick={resetAll}
                >
                  {t('shortcuts.resetAll')}
                </SetButton>
              </div>
            ),
          }
        : {}),
    })
  }

  const rows: RowDef[] = visibleDefs.map((def) => ({
    id: `shortcut-${def.id}`,
    setting: `shortcuts.${def.id}`,
    group: groupMap.get(def.group),
    render: () => (
      <ShortcutRecorderControl
        def={def}
        recording={recordingId === def.id}
        persistedConflict={persistedConflicts[def.id]}
        stopShortcut={stopShortcut}
        onRecordingChange={setRecordingId}
      />
    ),
  }))

  return {
    id: 'shortcuts',
    title: t('sections.shortcuts'),
    description: t('pages.shortcuts'),
    icon: KeyboardIcon,
    rows,
  }
}
