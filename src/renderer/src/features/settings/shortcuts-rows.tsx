import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  eventToShortcut,
  findShortcutConflict,
  findToggleWindowConflict,
  formatShortcutForPlatform,
  isCustomizedShortcut,
  resolveShortcut,
  shortcutKeyCapsForPlatform,
  tryResetShortcutOverride,
  validateCustomShortcut,
  validateGlobalShortcut,
  withShortcutOverride,
  type CustomizableShortcutDef,
  type CustomizableShortcutId,
  type ShortcutConflict,
  type ToggleWindowShortcutStatus,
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
  if (conflict.kind === 'toggle-window') {
    return tSettings('shortcuts.errors.conflictToggleWindow')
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

/** Shared click-to-record button reused by in-app and global shortcut rows. */
function ShortcutRecorderButton({
  actionId,
  ariaLabel,
  recording,
  busy,
  onToggle,
  onCancel,
  onKeyDown,
  children,
}: {
  actionId: string
  ariaLabel: string
  recording: boolean
  busy: boolean
  onToggle: () => void
  onCancel: () => void
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
  children: ReactNode
}) {
  const { t } = useTranslation('settings')
  const buttonRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (recording) buttonRef.current?.focus()
  }, [recording])

  return (
    <button
      ref={buttonRef}
      type="button"
      disabled={busy}
      data-shortcut-recorder={recording ? 'recording' : 'idle'}
      data-shortcut-action={actionId}
      aria-label={ariaLabel}
      title={recording ? t('shortcuts.recordingHint') : t('shortcuts.clickToRecord')}
      onClick={onToggle}
      onKeyDown={onKeyDown}
      onBlur={() => {
        if (recording) onCancel()
      }}
      className={cn(
        'flex h-7 items-center rounded-md border border-transparent px-1.5 outline-none transition-colors focus-ring hover:bg-(--bg-hover)',
        recording && 'border-(--control-on) bg-(--bg-selected)',
      )}
    >
      {recording ? (
        <span className="px-1 text-small text-foreground">{t('shortcuts.recording')}</span>
      ) : (
        children
      )}
    </button>
  )
}

/** 单行快捷键录制控件：支持点击录制、合法性校验、冲突检测与单项恢复默认。 */
export function ShortcutRecorderControl({
  def,
  recording,
  persistedConflict,
  stopShortcut,
  toggleWindowShortcut,
  onRecordingChange,
}: {
  def: CustomizableShortcutDef
  recording: boolean
  persistedConflict?: ShortcutConflict
  stopShortcut?: string
  toggleWindowShortcut?: string
  onRecordingChange: (id: CustomizableShortcutId | null) => void
}) {
  const { t } = useTranslation('settings')
  const { t: tShell } = useTranslation('shell')
  const overrides = useSettingsStore((s) => s.settings.shortcuts?.overrides)
  const effective = resolveShortcut(def.id, overrides)
  const customized = isCustomizedShortcut(def.id, overrides, platform)
  const [feedback, setFeedback] = useState<{
    text: string
    overrides: typeof overrides
    stopShortcut: typeof stopShortcut
    toggleWindowShortcut: typeof toggleWindowShortcut
  } | null>(null)
  const [busy, setBusy] = useState(false)

  const message =
    feedback &&
    feedback.overrides === overrides &&
    feedback.stopShortcut === stopShortcut &&
    feedback.toggleWindowShortcut === toggleWindowShortcut
      ? feedback.text
      : null

  const setMessage = (text: string | null) => {
    setFeedback(text ? { text, overrides, stopShortcut, toggleWindowShortcut } : null)
  }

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
      toggleWindowShortcut,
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

  const resetOne = () => {
    onRecordingChange(null)
    const result = tryResetShortcutOverride(overrides, def.id, platform, {
      desktop: !isWeb,
      stopShortcut,
      toggleWindowShortcut,
    })
    if (!result.ok) {
      setMessage(conflictLabel(result.conflict, t, tShell))
      return
    }
    persistOverrides(result.overrides)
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
            onClick={resetOne}
          >
            {t('shortcuts.resetOne')}
          </SetButton>
        )}
        <ShortcutRecorderButton
          actionId={def.id}
          ariaLabel={t('shortcuts.change', {
            name: t(`shortcuts.items.${def.id}.name`),
          })}
          recording={recording}
          busy={busy}
          onToggle={() => {
            setMessage(null)
            onRecordingChange(recording ? null : def.id)
          }}
          onCancel={() => {
            onRecordingChange(null)
            setMessage(null)
          }}
          onKeyDown={onKeyDown}
        >
          <KbdGroup>
            {caps.map((cap, index) => (
              <Kbd key={index}>{cap}</Kbd>
            ))}
          </KbdGroup>
        </ShortcutRecorderButton>
      </div>
      {alertText && <ControlError error={alertText} wrap />}
    </div>
  )
}

/** Recorder control for the optional desktop global show/hide main window shortcut. */
export function GlobalToggleShortcutControl({
  recording,
  persistedConflict,
  stopShortcut,
  status,
  onRecordingChange,
  onRetry,
}: {
  recording: boolean
  persistedConflict?: ShortcutConflict
  stopShortcut?: string
  status: ToggleWindowShortcutStatus | null
  onRecordingChange: (recording: boolean) => void
  onRetry: () => void
}) {
  const { t } = useTranslation('settings')
  const { t: tShell } = useTranslation('shell')
  const saved = useSettingsStore((s) => s.settings.shortcuts?.toggleWindow ?? '')
  const overrides = useSettingsStore((s) => s.settings.shortcuts?.overrides)
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const persistToggleWindow = (next: string) => {
    setBusy(true)
    setMessage(null)
    useSettingsStore
      .getState()
      .update({ shortcuts: { toggleWindow: next } })
      .catch((error: unknown) => setMessage(errorMessage(error)))
      .finally(() => setBusy(false))
  }

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return
    event.preventDefault()
    event.stopPropagation()

    const recorded = eventToShortcut(event.nativeEvent, platform)
    if (recorded.kind === 'cancel') {
      onRecordingChange(false)
      setMessage(null)
      return
    }
    if (recorded.kind === 'modifier-only') return
    if (recorded.kind === 'unsupported') {
      setMessage(t(isMac ? 'shortcuts.errors.unsupportedMac' : 'shortcuts.errors.unsupported'))
      return
    }

    const checked = validateGlobalShortcut(recorded.shortcut, platform)
    if (!checked.ok) {
      if (checked.reason === 'missing-modifier') {
        setMessage(
          t(
            isMac
              ? 'shortcuts.errors.globalMissingModifierMac'
              : 'shortcuts.errors.globalMissingModifier',
          ),
        )
      } else if (checked.reason === 'reserved-system') {
        setMessage(t('shortcuts.errors.reservedSystem'))
      } else {
        setMessage(t('shortcuts.errors.invalid'))
      }
      return
    }

    const conflict = findToggleWindowConflict(checked.normalized, overrides, platform, {
      desktop: !isWeb,
      stopShortcut,
    })
    if (conflict) {
      setMessage(conflictLabel(conflict, t, tShell))
      return
    }

    onRecordingChange(false)
    setMessage(null)
    if (checked.normalized === saved) {
      if (status?.state === 'conflict' || status?.state === 'error') onRetry()
      return
    }
    persistToggleWindow(checked.normalized)
  }

  const caps = saved ? shortcutKeyCapsForPlatform(saved, platform) : []
  const statusMatches = Boolean(saved) && status?.shortcut === saved
  const registrationFailed =
    statusMatches && (status?.state === 'conflict' || status?.state === 'error')
  const waylandLimited = statusMatches && status?.state === 'registered' && status.wayland

  const registrationError = !registrationFailed
    ? null
    : status?.state === 'conflict'
      ? t(status.wayland ? 'shortcuts.global.conflictWayland' : 'shortcuts.global.conflict')
      : t(status?.wayland ? 'shortcuts.global.conflictWayland' : 'shortcuts.global.error')

  const alertText =
    message ??
    (persistedConflict ? conflictLabel(persistedConflict, t, tShell) : null) ??
    registrationError

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-2">
        {!recording && persistedConflict && (
          <Pill tone="warning">{t('shortcuts.conflictBadge')}</Pill>
        )}
        {!recording && !persistedConflict && statusMatches && status?.state === 'conflict' && (
          <Pill tone="warning">{t('shortcuts.global.conflictBadge')}</Pill>
        )}
        {!recording && !persistedConflict && statusMatches && status?.state === 'error' && (
          <Pill tone="warning">{t('shortcuts.global.unavailableBadge')}</Pill>
        )}
        {!recording && !persistedConflict && waylandLimited && (
          <Pill tone="attention">{t('shortcuts.global.waylandBadge')}</Pill>
        )}
        {!recording && registrationFailed && (
          <SetButton variant="ghost" size="sm" disabled={busy} onClick={onRetry}>
            {t('shortcuts.global.retry')}
          </SetButton>
        )}
        {Boolean(saved) && !recording && (
          <SetButton
            variant="ghost"
            size="sm"
            disabled={busy}
            title={t('shortcuts.global.clearTitle')}
            onClick={() => {
              onRecordingChange(false)
              persistToggleWindow('')
            }}
          >
            {t('shortcuts.global.clear')}
          </SetButton>
        )}
        <ShortcutRecorderButton
          actionId="toggleWindow"
          ariaLabel={t('shortcuts.change', {
            name: t('shortcuts.items.toggleWindow.name'),
          })}
          recording={recording}
          busy={busy}
          onToggle={() => {
            setMessage(null)
            onRecordingChange(!recording)
          }}
          onCancel={() => {
            onRecordingChange(false)
            setMessage(null)
          }}
          onKeyDown={onKeyDown}
        >
          {saved ? (
            <KbdGroup>
              {caps.map((cap, index) => (
                <Kbd key={index}>{cap}</Kbd>
              ))}
            </KbdGroup>
          ) : (
            <span className="px-1 text-small text-tertiary">{t('shortcuts.global.notSet')}</span>
          )}
        </ShortcutRecorderButton>
      </div>
      {alertText && <ControlError error={alertText} wrap />}
      {!alertText && waylandLimited && (
        <span className="max-w-72 text-right text-small text-secondary">
          {t('shortcuts.global.waylandLimited')}
        </span>
      )}
    </div>
  )
}
