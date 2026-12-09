import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import {
  eventToShortcut,
  findShortcutConflict,
  formatShortcutForPlatform,
  isCustomizedShortcut,
  resetShortcutOverride,
  resolveShortcut,
  shortcutKeyCapsForPlatform,
  validateCustomShortcut,
  withShortcutOverride,
  type CustomizableShortcutDef,
  type CustomizableShortcutId,
  type ShortcutConflict,
} from '@shared/shortcuts'
import { Kbd, KbdGroup } from '@renderer/components/ui/kbd'
import { errorMessage } from '@renderer/lib/host'
import { isMac, isWeb, platform } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useSettingsStore } from '@renderer/stores/settings'
import { ControlError, Pill, SetButton } from './controls'

/** 将冲突对象格式化为面向用户的清晰双语提示。 */
function conflictLabel(
  conflict: ShortcutConflict,
  tSettings: ReturnType<typeof useTranslation<'settings'>>['t'],
  tShell: ReturnType<typeof useTranslation<'shell'>>['t'],
): string {
  if (conflict.kind === 'custom') {
    const name = tSettings(`shortcuts.items.${conflict.actionId}.name`)
    return tSettings('shortcuts.errors.conflictCustom', { name })
  }
  if (conflict.kind === 'stop-shortcut') {
    return tSettings('shortcuts.errors.conflictStopShortcut')
  }
  const builtinName =
    conflict.builtinId === 'filesSearch'
      ? tSettings('shortcuts.builtin.filesSearch')
      : conflict.builtinId === 'devTools'
        ? tSettings('shortcuts.builtin.devTools')
        : conflict.builtinId === 'newBrowserTab'
          ? tSettings('shortcuts.builtin.newBrowserTab')
          : tShell(`shortcuts.${conflict.builtinId}`)
  return tSettings('shortcuts.errors.conflictBuiltin', { name: builtinName })
}

/** 单行快捷键录制控件：支持点击录制、合法性校验、冲突检测与单项恢复默认。 */
export function ShortcutRecorderControl({
  def,
  recording,
  persistedConflict,
  stopShortcut,
  onRecordingChange,
}: {
  def: CustomizableShortcutDef
  recording: boolean
  persistedConflict?: ShortcutConflict
  stopShortcut?: string
  onRecordingChange: (id: CustomizableShortcutId | null) => void
}) {
  const { t } = useTranslation('settings')
  const { t: tShell } = useTranslation('shell')
  const overrides = useSettingsStore((s) => s.settings.shortcuts?.overrides)
  const effective = resolveShortcut(def.id, overrides)
  const customized = isCustomizedShortcut(def.id, overrides, platform)
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (recording) buttonRef.current?.focus()
  }, [recording])

  const persistOverrides = (next: ReturnType<typeof withShortcutOverride>) => {
    setBusy(true)
    setMessage(null)
    useSettingsStore
      .getState()
      .update({ shortcuts: { overrides: next } })
      .catch((error: unknown) => setMessage(errorMessage(error)))
      .finally(() => setBusy(false))
  }

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return
    event.preventDefault()
    event.stopPropagation()

    const recorded = eventToShortcut(event.nativeEvent, platform)
    if (recorded.kind === 'cancel') {
      onRecordingChange(null)
      setMessage(null)
      return
    }
    if (recorded.kind === 'modifier-only') return
    if (recorded.kind === 'unsupported') {
      setMessage(t(isMac ? 'shortcuts.errors.unsupportedMac' : 'shortcuts.errors.unsupported'))
      return
    }

    const checked = validateCustomShortcut(recorded.shortcut, platform)
    if (!checked.ok) {
      if (checked.reason === 'missing-modifier') {
        setMessage(
          t(isMac ? 'shortcuts.errors.missingModifierMac' : 'shortcuts.errors.missingModifier'),
        )
      } else if (checked.reason === 'reserved-system') {
        setMessage(t('shortcuts.errors.reservedSystem'))
      } else {
        setMessage(t('shortcuts.errors.invalid'))
      }
      return
    }

    const conflict = findShortcutConflict(def.id, checked.normalized, overrides, platform, {
      desktop: !isWeb,
      stopShortcut,
    })
    if (conflict) {
      setMessage(conflictLabel(conflict, t, tShell))
      return
    }

    onRecordingChange(null)
    setMessage(null)
    const next = withShortcutOverride(overrides, def.id, checked.normalized, platform)
    persistOverrides(next)
  }

  const caps = shortcutKeyCapsForPlatform(effective, platform)
  const defaultDisplay = formatShortcutForPlatform(def.defaultKeys, platform)
  const alertText =
    message ?? (persistedConflict ? conflictLabel(persistedConflict, t, tShell) : null)

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-2">
        {persistedConflict && !recording && (
          <Pill tone="warning">{t('shortcuts.conflictBadge')}</Pill>
        )}
        {customized && !recording && (
          <SetButton
            variant="ghost"
            size="sm"
            disabled={busy}
            title={t('shortcuts.resetOneTitle', { shortcut: defaultDisplay })}
            onClick={() => {
              onRecordingChange(null)
              persistOverrides(resetShortcutOverride(overrides, def.id))
            }}
          >
            {t('shortcuts.resetOne')}
          </SetButton>
        )}
        <button
          ref={buttonRef}
          type="button"
          disabled={busy}
          data-shortcut-recorder={recording ? 'recording' : 'idle'}
          data-shortcut-action={def.id}
          aria-label={t('shortcuts.change', {
            name: t(`shortcuts.items.${def.id}.name`),
          })}
          title={recording ? t('shortcuts.recordingHint') : t('shortcuts.clickToRecord')}
          onClick={() => {
            setMessage(null)
            onRecordingChange(recording ? null : def.id)
          }}
          onKeyDown={onKeyDown}
          onBlur={() => {
            if (recording) {
              onRecordingChange(null)
              setMessage(null)
            }
          }}
          className={cn(
            'flex h-7 items-center rounded-md border border-transparent px-1.5 outline-none transition-colors focus-ring hover:bg-(--bg-hover)',
            recording && 'border-(--control-on) bg-(--bg-selected)',
          )}
        >
          {recording ? (
            <span className="px-1 text-small text-foreground">{t('shortcuts.recording')}</span>
          ) : (
            <KbdGroup>
              {caps.map((cap, index) => (
                <Kbd key={index}>{cap}</Kbd>
              ))}
            </KbdGroup>
          )}
        </button>
      </div>
      {alertText && <ControlError error={alertText} wrap />}
    </div>
  )
}
