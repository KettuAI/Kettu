import '@renderer/styles/affect/settings-shortcuts.css'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowTurnBackwardIcon, Cancel01Icon, Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  CUSTOMIZABLE_SHORTCUT_MAP,
  customStopSessionBinding,
  eventToShortcut,
  findShortcutConflict,
  formatShortcutForPlatform,
  isCustomizableShortcutId,
  isCustomizedShortcut,
  resolveShortcut,
  sanitizeStopSessionShortcut,
  shortcutKeyCapsForPlatform,
  stopSessionMode,
  tryResetShortcutOverride,
  validateCustomShortcut,
  validateGlobalShortcut,
  withShortcutOverride,
  type CustomizableShortcutDef,
  type CustomizableShortcutId,
  type Shortcut,
  type ShortcutConflict,
  type ShortcutGroupName,
  type StopSessionMode,
  type StopSessionShortcut,
  type GlobalShortcutId,
  type GlobalShortcutStatus,
} from '@shared/shortcuts'
import { Icon } from '@renderer/components/affect/app-shell'
import { Kbd, KbdGroup } from '@renderer/components/ui/kbd'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { keyCaps, shortcutList, shortcutMatches } from '@renderer/features/shell/shortcuts'
import { errorMessage } from '@renderer/lib/host'
import { isMac, isWeb, platform } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useSettingsStore } from '@renderer/stores/settings'
import { openSettingsRow } from '@renderer/stores/view'
import { ControlError, Pill, SetButton, SettingSelect } from './controls'
import { FlashMark, RowGroup } from './rows'

/** Formats a conflict object into a user-facing localized message. */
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
  if (conflict.kind === 'stop-session') {
    return tSettings('shortcuts.errors.conflictStopSession')
  }
  if (conflict.kind === 'toggle-window') {
    return tSettings('shortcuts.errors.conflictToggleWindow')
  }
  if (conflict.kind === 'capture-area') {
    return tSettings('shortcuts.errors.conflictCaptureArea')
  }
  const builtinName =
    conflict.builtinId === 'filesSearch'
      ? tSettings('shortcuts.builtin.filesSearch')
      : conflict.builtinId === 'devTools'
        ? tSettings('shortcuts.builtin.devTools')
        : tShell(`shortcuts.${conflict.builtinId}`)
  return tSettings('shortcuts.errors.conflictBuiltin', { name: builtinName })
}

/** Shared click-to-record button reused by in-app and global shortcut rows and a plugin's. */
export function ShortcutRecorderButton({
  actionId,
  ariaLabel,
  recording,
  conflict,
  customized,
  busy,
  onToggle,
  onCancel,
  onKeyDown,
  children,
}: {
  actionId: string
  ariaLabel: string
  recording: boolean
  conflict?: boolean
  customized?: boolean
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
      data-recording={recording || undefined}
      data-conflict={conflict || undefined}
      data-customized={customized || undefined}
      aria-label={ariaLabel}
      title={recording ? t('shortcuts.recordingHint') : t('shortcuts.clickToRecord')}
      onClick={onToggle}
      onKeyDown={onKeyDown}
      onBlur={() => {
        if (recording) onCancel()
      }}
      className="k-sc-btn"
    >
      {recording ? <span className="k-sc-btn__rec">{t('shortcuts.recording')}</span> : children}
    </button>
  )
}

/** Compact inline filter input for the In-app shortcuts group header. */
export function ShortcutsFilterInput({
  value,
  onChange,
}: {
  value: string
  onChange: (next: string) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <label className="k-sc-filter">
      <Icon icon={Search01Icon} size={13} />
      <input
        type="search"
        value={value}
        placeholder={t('shortcuts.filterPlaceholder')}
        aria-label={t('shortcuts.filterPlaceholder')}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && value) {
            event.preventDefault()
            event.stopPropagation()
            onChange('')
          }
        }}
      />
      {value && (
        <button
          type="button"
          className="k-sc-filter__clear"
          aria-label={t('page.clearSearch')}
          onClick={() => onChange('')}
        >
          <Icon icon={Cancel01Icon} size={10} />
        </button>
      )}
    </label>
  )
}

/** Single-line editable shortcut row inside the two-column cheat sheet. */
function EditableShortcutRow({
  def,
  recording,
  persistedConflict,
  stopShortcut,
  stopSessionShortcut,
  toggleWindowShortcut,
  captureAreaShortcut,
  onRecordingChange,
}: {
  def: CustomizableShortcutDef
  recording: boolean
  persistedConflict?: ShortcutConflict
  stopShortcut?: string
  stopSessionShortcut?: StopSessionShortcut
  toggleWindowShortcut?: string
  captureAreaShortcut?: string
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
    stopSessionShortcut: typeof stopSessionShortcut
    toggleWindowShortcut: typeof toggleWindowShortcut
    captureAreaShortcut: typeof captureAreaShortcut
  } | null>(null)
  const [busy, setBusy] = useState(false)

  const message =
    feedback &&
    feedback.overrides === overrides &&
    feedback.stopShortcut === stopShortcut &&
    feedback.stopSessionShortcut === stopSessionShortcut &&
    feedback.toggleWindowShortcut === toggleWindowShortcut &&
    feedback.captureAreaShortcut === captureAreaShortcut
      ? feedback.text
      : null

  const setMessage = (text: string | null) => {
    setFeedback(
      text
        ? {
            text,
            overrides,
            stopShortcut,
            stopSessionShortcut,
            toggleWindowShortcut,
            captureAreaShortcut,
          }
        : null,
    )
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
      stopSessionShortcut,
      toggleWindowShortcut,
      captureAreaShortcut,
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
      stopSessionShortcut,
      toggleWindowShortcut,
      captureAreaShortcut,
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
  const name = t(`shortcuts.items.${def.id}.name`)
  const description = t(`shortcuts.items.${def.id}.description`)

  return (
    <div
      data-setting-row={`shortcut-${def.id}`}
      className="k-row k-sc-item"
      data-conflict={alertText ? '' : undefined}
    >
      <FlashMark id={`shortcut-${def.id}`} />
      <div className="k-sc-row">
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="k-sc-name">
                {customized && <span className="k-sc-dot" aria-hidden />}
                <span className="truncate">{name}</span>
              </span>
            }
          />
          <TooltipContent>{description}</TooltipContent>
        </Tooltip>
        <span className="k-sc-end">
          {customized && !recording && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    disabled={busy}
                    className="k-sc-reset-icon"
                    aria-label={t('shortcuts.resetOneTitle', { shortcut: defaultDisplay })}
                    onClick={resetOne}
                  >
                    <Icon icon={ArrowTurnBackwardIcon} size={13} />
                  </button>
                }
              />
              <TooltipContent>
                {t('shortcuts.resetOneTitle', { shortcut: defaultDisplay })}
              </TooltipContent>
            </Tooltip>
          )}
          <ShortcutRecorderButton
            actionId={def.id}
            ariaLabel={t('shortcuts.change', { name })}
            recording={recording}
            conflict={Boolean(alertText)}
            customized={customized}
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
            <span className="k-sc-cap">{caps.join(isMac ? '' : '+')}</span>
          </ShortcutRecorderButton>
        </span>
      </div>
      {alertText && (
        <div className="k-sc-err" role="alert">
          {alertText}
        </div>
      )}
    </div>
  )
}

/** Single-line read-only fixed shortcut row with muted unbordered key text. */
function FixedShortcutRow({ shortcut }: { shortcut: Shortcut }) {
  const { t } = useTranslation('settings')
  const { t: tShell } = useTranslation('shell')
  const caps = keyCaps(shortcut.keys)
  const label = tShell(`shortcuts.${shortcut.action}`)
  const display = shortcut.keys === 'Esc Esc' ? 'Esc Esc' : caps.join(isMac ? '' : '+')
  const tooltip =
    shortcut.action === 'newBrowserTab'
      ? t('shortcuts.browserPaneOnlyHint')
      : shortcut.action === 'cancelTurn'
        ? t('shortcuts.stopSessionHint')
        : t('shortcuts.fixedHint')

  return (
    <div data-setting-row={`shortcut-${shortcut.action}`} className="k-row k-sc-item">
      <div className="k-sc-row k-sc-row--fixed">
        <span className="k-sc-name k-sc-name--fixed">
          <span className="truncate">{label}</span>
        </span>
        <Tooltip>
          <TooltipTrigger render={<span className="k-sc-fixed">{display}</span>} />
          <TooltipContent>{tooltip}</TooltipContent>
        </Tooltip>
      </div>
    </div>
  )
}

const LEFT_GROUPS: readonly ShortcutGroupName[] = ['general', 'terminal']
const RIGHT_GROUPS: readonly ShortcutGroupName[] = ['sessions', 'composer', 'git']

/** Two-column editable cheat sheet of all in-app shortcuts. */
export function ShortcutsCheatSheet({
  filter,
  recordingId,
  persistedConflicts,
  stopShortcut,
  stopSessionShortcut,
  toggleWindowShortcut,
  captureAreaShortcut,
  onRecordingChange,
}: {
  filter: string
  recordingId: CustomizableShortcutId | null
  persistedConflicts: Partial<Record<CustomizableShortcutId, ShortcutConflict>>
  stopShortcut?: string
  stopSessionShortcut?: StopSessionShortcut
  toggleWindowShortcut?: string
  captureAreaShortcut?: string
  onRecordingChange: (id: CustomizableShortcutId | null) => void
}) {
  const { t } = useTranslation('settings')
  const { t: tShell } = useTranslation('shell')
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const runningSend = useSettingsStore((s) => s.settings.general.runningSend)
  const overrides = useSettingsStore((s) => s.settings.shortcuts?.overrides)
  const stopSession = useSettingsStore((s) =>
    sanitizeStopSessionShortcut(s.settings.shortcuts?.stopSession),
  )

  const rows = useMemo(() => {
    const all = shortcutList(
      sendKey,
      runningSend,
      !isWeb,
      overrides,
      undefined,
      undefined,
      stopSession,
    ).filter((row) => row.action !== 'toggleWindow')
    return all.filter((row) => {
      const name = isCustomizableShortcutId(row.action)
        ? t(`shortcuts.items.${row.action}.name`)
        : tShell(`shortcuts.${row.action}`)
      const desc = isCustomizableShortcutId(row.action)
        ? t(`shortcuts.items.${row.action}.description`)
        : ''
      return shortcutMatches(filter, row.keys, name, desc)
    })
  }, [filter, overrides, runningSend, sendKey, stopSession, t, tShell])

  const renderGroup = (group: ShortcutGroupName) => {
    const mine = rows.filter((row) => row.group === group)
    if (mine.length === 0) return null
    return (
      <div key={group} className="k-sc-group">
        <div className="k-sc-group__title">{t(`shortcuts.groups.${group}`)}</div>
        <div className="k-sc-list">
          {mine.map((shortcut) =>
            isCustomizableShortcutId(shortcut.action) ? (
              <EditableShortcutRow
                key={shortcut.action}
                def={CUSTOMIZABLE_SHORTCUT_MAP[shortcut.action]}
                recording={recordingId === shortcut.action}
                persistedConflict={persistedConflicts[shortcut.action]}
                stopShortcut={stopShortcut}
                stopSessionShortcut={stopSessionShortcut}
                toggleWindowShortcut={toggleWindowShortcut}
                captureAreaShortcut={captureAreaShortcut}
                onRecordingChange={onRecordingChange}
              />
            ) : (
              <FixedShortcutRow key={shortcut.action} shortcut={shortcut} />
            ),
          )}
        </div>
        {group === 'composer' && (
          <p className="k-sc-note">
            <span>{t('shortcuts.sendKeyNote')}</span>{' '}
            <button
              type="button"
              className="k-sc-link"
              onClick={() => openSettingsRow('conversation', null, 'send-key')}
            >
              {t('shortcuts.sendKeyLink')}
            </button>
          </p>
        )}
      </div>
    )
  }

  return (
    <RowGroup>
      {rows.length === 0 ? (
        <p className="ui-ss-empty">{t('shortcuts.noMatch')}</p>
      ) : (
        <div className="k-sc-grid">
          <div className="k-sc-col">{LEFT_GROUPS.map(renderGroup)}</div>
          <div className="k-sc-col">{RIGHT_GROUPS.map(renderGroup)}</div>
        </div>
      )}
    </RowGroup>
  )
}

/** Recorder control for an optional shortcut of the desktop app that starts unset. */
export function GlobalShortcutControl({
  id,
  clearTitle,
  recording,
  persistedConflict,
  findConflict,
  status,
  onRecordingChange,
  onRetry,
}: {
  id: GlobalShortcutId
  clearTitle: string
  recording: boolean
  persistedConflict?: ShortcutConflict
  findConflict: (candidate: string) => ShortcutConflict | null
  status: GlobalShortcutStatus | null
  onRecordingChange: (recording: boolean) => void
  onRetry: () => void
}) {
  const { t } = useTranslation('settings')
  const { t: tShell } = useTranslation('shell')
  const saved = useSettingsStore((s) => s.settings.shortcuts?.[id] ?? '')
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const persist = (next: string) => {
    setBusy(true)
    setMessage(null)
    useSettingsStore
      .getState()
      .update({ shortcuts: { [id]: next } })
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

    const conflict = findConflict(checked.normalized)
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
    persist(checked.normalized)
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
            title={clearTitle}
            onClick={() => {
              onRecordingChange(false)
              persist('')
            }}
          >
            {t('shortcuts.global.clear')}
          </SetButton>
        )}
        <ShortcutRecorderButton
          actionId={id}
          ariaLabel={t('shortcuts.change', {
            name: t(`shortcuts.items.${id}.name`),
          })}
          recording={recording}
          conflict={Boolean(alertText)}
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
            <span className={cn('px-1 text-small text-tertiary')}>
              {t('shortcuts.global.notSet')}
            </span>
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

/** Control for `shortcuts.stopSession`: single Esc (default), double Esc, custom shortcut, or off. */
export function StopSessionShortcutControl({
  recording,
  persistedConflict,
  findConflict,
  onRecordingChange,
}: {
  recording: boolean
  persistedConflict?: ShortcutConflict
  findConflict: (candidate: string) => ShortcutConflict | null
  onRecordingChange: (recording: boolean) => void
}) {
  const { t } = useTranslation('settings')
  const { t: tShell } = useTranslation('shell')
  const saved = useSettingsStore((s) =>
    sanitizeStopSessionShortcut(s.settings.shortcuts?.stopSession),
  )
  const savedMode = stopSessionMode(saved)
  const customBinding = customStopSessionBinding(saved)
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const persist = (next: StopSessionShortcut) => {
    setBusy(true)
    setMessage(null)
    useSettingsStore
      .getState()
      .update({ shortcuts: { stopSession: next } })
      .catch((error: unknown) => setMessage(errorMessage(error)))
      .finally(() => setBusy(false))
  }

  const onModeChange = (next: StopSessionMode) => {
    setMessage(null)
    if (next === 'custom') {
      onRecordingChange(true)
      return
    }
    onRecordingChange(false)
    if (next !== saved) persist(next)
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

    const conflict = findConflict(checked.normalized)
    if (conflict) {
      setMessage(conflictLabel(conflict, t, tShell))
      return
    }

    onRecordingChange(false)
    setMessage(null)
    if (checked.normalized !== saved) persist(checked.normalized)
  }

  const caps = customBinding ? shortcutKeyCapsForPlatform(customBinding, platform) : []
  const alertText =
    message ?? (persistedConflict ? conflictLabel(persistedConflict, t, tShell) : null)
  const selectValue: StopSessionMode = recording ? 'custom' : savedMode

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {!recording && persistedConflict && (
          <Pill tone="warning">{t('shortcuts.conflictBadge')}</Pill>
        )}
        {(recording || customBinding !== null) && (
          <ShortcutRecorderButton
            actionId="stopSession"
            ariaLabel={t('shortcuts.change', {
              name: t('shortcuts.items.stopSession.name'),
            })}
            recording={recording}
            conflict={Boolean(alertText)}
            customized={customBinding !== null}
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
            {customBinding ? (
              <KbdGroup>
                {caps.map((cap, index) => (
                  <Kbd key={index}>{cap}</Kbd>
                ))}
              </KbdGroup>
            ) : (
              <span className={cn('px-1 text-small text-tertiary')}>
                {t('shortcuts.global.notSet')}
              </span>
            )}
          </ShortcutRecorderButton>
        )}
        <SettingSelect<StopSessionMode>
          label={t('shortcuts.items.stopSession.name')}
          value={selectValue}
          disabled={busy}
          options={[
            {
              value: 'esc',
              label: t('shortcuts.stopSession.modes.esc'),
              hint: t('shortcuts.stopSession.modes.escHint'),
            },
            {
              value: 'double-esc',
              label: t('shortcuts.stopSession.modes.doubleEsc'),
              hint: t('shortcuts.stopSession.modes.doubleEscHint'),
            },
            {
              value: 'custom',
              label: t('shortcuts.stopSession.modes.custom'),
              hint: t('shortcuts.stopSession.modes.customHint'),
            },
            {
              value: 'off',
              label: t('shortcuts.stopSession.modes.off'),
              hint: t('shortcuts.stopSession.modes.offHint'),
            },
          ]}
          onChange={onModeChange}
        />
      </div>
      {alertText && <ControlError error={alertText} wrap />}
    </div>
  )
}
