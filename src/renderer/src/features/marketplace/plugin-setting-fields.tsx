// The controls of a plugin's settings beyond a switch, a text and a list: a number, several
// lines, several options, a folder or file, an agent, a color, a key combination and a day. Each
// hands what the user set to the host, which checks it again, and shows why it did not take it.

import '@renderer/styles/affect/settings-appearance.css'
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowDown01Icon, Calendar03Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { enUS, zhCN } from 'react-day-picker/locale'
import type { AgentId } from '@shared/agents'
import { PLUGIN_COLOR_START, PLUGIN_TEXT_SETTING_CHARS } from '@shared/plugin-settings'
import { pluginShortcut } from '@shared/plugin-system'
import {
  checkSetting,
  pluginText,
  settingTitle,
  type PluginSetting,
  type PluginSettingValue,
} from '@shared/plugins'
import {
  eventToShortcut,
  shortcutKeyCapsForPlatform,
  validateGlobalShortcut,
} from '@shared/shortcuts'
import { commitHexColorInput, parseLiveHexColor } from '@shared/tray-icon'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { Calendar } from '@renderer/components/ui/calendar'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Kbd, KbdGroup } from '@renderer/components/ui/kbd'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import {
  ControlError,
  IconAction,
  PathText,
  SelectFace,
  SetButton,
  SetInput,
  SettingSelect,
} from '@renderer/features/settings/controls'
import { ShortcutRecorderButton } from '@renderer/features/settings/shortcuts-rows'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isMac, platform } from '@renderer/lib/platform'
import { agentName, menuAgents } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { useShallow } from 'zustand/react/shallow'

export interface FieldProps {
  setting: PluginSetting
  value: PluginSettingValue
  /** Sends the value to the host; why it was not taken, or null. */
  onCommit: (value: PluginSettingValue) => Promise<string | null>
  focus?: boolean
  /** Permissions declared by the owning plugin, used to scope model choices to its APIs. */
  pluginPermissions?: readonly string[]
}

const textOf = (value: PluginSettingValue): string => (typeof value === 'string' ? value : '')

const composing = (event: KeyboardEvent): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

/** A quiet button that empties a field; the place it takes stays when there is nothing to empty. */
function ClearButton({ setting, onClear }: { setting: PluginSetting; onClear: () => void }) {
  const { t } = useTranslation('marketplace')
  return (
    <IconAction
      size="sm"
      icon={Cancel01Icon}
      label={t('plugin.field.clear', { name: settingTitle(setting, currentLocale()) })}
      onClick={onClear}
    />
  )
}

function NotSet() {
  const { t } = useTranslation('marketplace')
  return <span className="k-plug-unset">{t('plugin.field.notSet')}</span>
}

/** A number, with its unit after it; out of its range it stays in the field, which says why. */
export function NumberSetting({ setting, value, onCommit, focus }: FieldProps) {
  const { t } = useTranslation('marketplace')
  const [draft, setDraft] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const held = typeof value === 'number' ? String(value) : ''
  const { min, max, step } = setting
  const why = (typed: number): string => {
    if (!Number.isFinite(typed)) return t('plugin.field.notNumber')
    if ((min !== undefined && typed < min) || (max !== undefined && typed > max)) {
      return min !== undefined && max !== undefined
        ? t('plugin.field.range', { min, max })
        : min !== undefined
          ? t('plugin.field.atLeast', { min })
          : t('plugin.field.atMost', { max })
    }
    return t('plugin.field.step', { step, from: min ?? 0 })
  }
  const commit = (): void => {
    if (draft === null) return
    const typed = draft.trim() === '' ? null : Number(draft)
    if ('error' in checkSetting(setting, typed)) {
      setProblem(why(typed ?? NaN))
      return
    }
    setDraft(null)
    setProblem(null)
    if (typed !== value) void onCommit(typed)
  }
  const unit = setting.units
    ? pluginText(setting.units, setting.unit ?? '', currentLocale())
    : setting.unit
  return (
    <>
      <ControlError error={problem} />
      <SetInput
        aria-label={settingTitle(setting, currentLocale())}
        aria-invalid={problem ? true : undefined}
        inputMode="decimal"
        autoComplete="off"
        autoFocus={focus}
        className="k-input--short"
        value={draft ?? held}
        onChange={(event) => {
          setDraft(event.target.value)
          setProblem(null)
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (composing(event)) return
          if (event.key === 'Enter') commit()
          else if (event.key === 'Escape' && draft !== null) {
            event.stopPropagation()
            setDraft(null)
            setProblem(null)
          }
        }}
      />
      {unit && <span className="k-plug-unit">{unit}</span>}
    </>
  )
}

/** Several lines, saved when the field is left; Esc puts the old text back. */
export function TextSetting({ setting, value, onCommit, focus }: FieldProps) {
  const held = textOf(value)
  const [draft, setDraft] = useState<string | null>(null)
  const commit = async (): Promise<void> => {
    if (draft === null) return
    // A text the host did not take stays, so nothing typed is lost.
    if (draft === held || (await onCommit(draft)) === null) setDraft(null)
  }
  return (
    <textarea
      aria-label={settingTitle(setting, currentLocale())}
      className="ui-sg-input k-input k-plug-text"
      rows={4}
      maxLength={PLUGIN_TEXT_SETTING_CHARS}
      autoFocus={focus}
      value={draft ?? held}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(event) => {
        if (composing(event) || event.key !== 'Escape' || draft === null) return
        event.stopPropagation()
        setDraft(null)
      }}
    />
  )
}

/** Any of the options, from a menu that stays open while they are picked. */
export function MultiSelectSetting({ setting, value, onCommit }: FieldProps) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  // What was just picked, until the host answered: the next pick starts from it.
  const [picking, setPicking] = useState<string[] | null>(null)
  const last = useRef(0)
  const picked = picking ?? (Array.isArray(value) ? value : [])
  const options = setting.options ?? []
  const toggle = (option: string, on: boolean): void => {
    const next = options
      .map((item) => item.value)
      .filter((item) => (item === option ? on : picked.includes(item)))
    const turn = ++last.current
    setPicking(next)
    void onCommit(next).then(() => {
      if (last.current === turn) setPicking(null)
    })
  }
  const names = options
    .filter((option) => picked.includes(option.value))
    .map((option) => settingTitle(option, locale))
  const shown = names.length > 0 ? names.join(locale === 'zh-CN' ? '、' : ', ') : null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="ui-ss-select k-select"
        aria-label={settingTitle(setting, locale)}
        title={shown ?? undefined}
      >
        <SelectFace value={shown ?? t('plugin.field.nonePicked')} placeholder={shown === null} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        {options.map((option) => (
          <DropdownMenuCheckboxItem
            key={option.value}
            checked={picked.includes(option.value)}
            onCheckedChange={(on: boolean) => toggle(option.value, on)}
          >
            <span className="min-w-0 flex-1 truncate">{settingTitle(option, locale)}</span>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A folder or file of the computer the plugin runs on, picked rather than typed. */
export function PathSetting({ setting, value, onCommit }: FieldProps) {
  const { t } = useTranslation('marketplace')
  const { api } = useHostScope()
  const [error, setError] = useState<string | null>(null)
  const held = textOf(value)
  const choose = async (): Promise<void> => {
    setError(null)
    try {
      const path = await api.dialogs.choosePath(
        setting.type === 'file' ? 'file' : 'folder',
        held || null,
      )
      // The one it holds too: a default, or a folder put somewhere else, opens once it is chosen.
      if (path !== null) await onCommit(path)
    } catch (failed) {
      setError(errorMessage(failed))
    }
  }
  return (
    <>
      <ControlError error={error} />
      {held ? (
        <span className="k-plug-path">
          <PathText path={held} />
        </span>
      ) : (
        <NotSet />
      )}
      {held && <ClearButton setting={setting} onClear={() => void onCommit('')} />}
      <SetButton onClick={() => void choose()}>
        {t(held ? 'plugin.field.change' : 'plugin.field.choose')}
      </SetButton>
    </>
  )
}

/** One of the agents that can run on the computer the plugin runs on. */
export function AgentSetting({ setting, value, onCommit }: FieldProps) {
  const { t } = useTranslation('marketplace')
  const { hostId, useAgentsStore } = useHostScope()
  const agents = useAgentsStore(useShallow((s) => menuAgents(s.order, s.byId)))
  const held = textOf(value) as AgentId | ''
  const mark = (agent: AgentId): ReactNode => <AgentMark agent={agent} size={15} hostId={hostId} />
  return (
    <SettingSelect
      label={settingTitle(setting, currentLocale())}
      value={held}
      className={held === '' ? 'k-plug-none' : undefined}
      options={[
        { value: '' as AgentId | '', label: t('plugin.field.notSet') },
        ...agents.map((agent, index) => ({
          value: agent.id,
          label: agent.name,
          icon: mark(agent.id),
          divider: index === 0,
        })),
      ]}
      // One that was turned off or removed since still shows by its name.
      selected={held === '' ? undefined : { label: agentName(held, hostId), icon: mark(held) }}
      onChange={(agent) => void onCommit(agent)}
    />
  )
}

/** How long a color dragged over in the system's picker rests before it is saved. */
const COLOR_REST_MS = 300

/** A color, from the system's picker or typed as hex. */
export function ColorSetting({ setting, value, onCommit }: FieldProps) {
  const { t } = useTranslation('marketplace')
  const held = textOf(value)
  const [draft, setDraft] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const save = (color: string): void => {
    window.clearTimeout(timer.current)
    setProblem(null)
    if (color === held) return setDraft(null)
    void onCommit(color).then(() => setDraft(null))
  }
  const commit = (): void => {
    if (draft === null) return
    const trimmed = draft.trim()
    if (trimmed === '') {
      save('')
      return
    }
    const committed = commitHexColorInput(trimmed)?.toLowerCase()
    if (!committed) {
      setDraft(null)
      setProblem(t('plugin.field.invalidHex'))
      return
    }
    save(committed)
  }
  const typed = draft ?? held
  const liveColor = draft !== null ? parseLiveHexColor(draft) : null
  const savedColor = held ? commitHexColorInput(held) : null
  const previewColor = (liveColor ?? savedColor ?? PLUGIN_COLOR_START).toLowerCase()
  const isEmpty = (draft !== null ? draft.trim() : held) === ''
  const title = settingTitle(setting, currentLocale())
  return (
    <>
      <ControlError error={problem} />
      {held && <ClearButton setting={setting} onClear={() => save('')} />}
      <span className="k-tray-hex-wrap">
        <input
          type="color"
          className="k-tray-color-wheel k-plug-wheel"
          data-empty={isEmpty || undefined}
          value={previewColor}
          aria-label={title}
          onChange={(event) => {
            const color = event.target.value
            setDraft(color)
            setProblem(null)
            window.clearTimeout(timer.current)
            timer.current = window.setTimeout(() => save(color), COLOR_REST_MS)
          }}
        />
        <SetInput
          className="k-input--short k-mono"
          value={typed}
          maxLength={16}
          spellCheck={false}
          autoComplete="off"
          placeholder={t('plugin.field.notSet')}
          aria-label={t('plugin.field.hex', { name: title })}
          aria-invalid={problem !== null || undefined}
          onChange={(event) => {
            setDraft(event.target.value)
            if (problem) setProblem(null)
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (composing(event)) return
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            } else if (event.key === 'Escape' && (draft !== null || problem !== null)) {
              event.preventDefault()
              event.stopPropagation()
              setDraft(null)
              setProblem(null)
            }
          }}
        />
      </span>
    </>
  )
}

/** A key combination, recorded as it is pressed. The script decides what it does with it. */
export function ShortcutSetting({ setting, value, onCommit }: FieldProps) {
  const { t } = useTranslation('settings')
  const [recording, setRecording] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const held = textOf(value)
  const title = settingTitle(setting, currentLocale())
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!recording) return
    event.preventDefault()
    event.stopPropagation()
    const recorded = eventToShortcut(event.nativeEvent, platform)
    if (recorded.kind === 'cancel') return stop()
    if (recorded.kind === 'modifier-only') return
    if (recorded.kind === 'unsupported') {
      return setProblem(
        t(isMac ? 'shortcuts.errors.unsupportedMac' : 'shortcuts.errors.unsupported'),
      )
    }
    const checked = pluginShortcut(recorded.shortcut, platform)
    if ('error' in checked) {
      const known = validateGlobalShortcut(recorded.shortcut, platform)
      return setProblem(
        !known.ok && known.reason === 'reserved-system'
          ? t('shortcuts.errors.reservedSystem')
          : t(isMac ? 'computer.stopShortcut.invalidMac' : 'computer.stopShortcut.invalid'),
      )
    }
    stop()
    if (checked.shortcut !== held) void onCommit(checked.shortcut)
  }
  const stop = (): void => {
    setRecording(false)
    setProblem(null)
  }
  return (
    <>
      <ControlError error={problem} />
      {held && !recording && <ClearButton setting={setting} onClear={() => void onCommit('')} />}
      <ShortcutRecorderButton
        actionId={setting.key}
        ariaLabel={t('shortcuts.change', { name: title })}
        recording={recording}
        conflict={problem !== null}
        busy={false}
        onToggle={() => {
          setProblem(null)
          setRecording(!recording)
        }}
        onCancel={stop}
        onKeyDown={onKeyDown}
      >
        {held ? <Keys shortcut={held} /> : <NotSet />}
      </ShortcutRecorderButton>
    </>
  )
}

/** A combination as keycaps. */
export function Keys({ shortcut }: { shortcut: string }) {
  return (
    <KbdGroup>
      {shortcutKeyCapsForPlatform(shortcut, platform).map((cap, index) => (
        <Kbd key={index}>{cap}</Kbd>
      ))}
    </KbdGroup>
  )
}

const two = (part: number): string => String(part).padStart(2, '0')

/** A day, kept as `2026-12-31` whatever the time zone. */
export function DateSetting({ setting, value, onCommit }: FieldProps) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  const held = textOf(value)
  const [year, month, date] = held.split('-').map(Number)
  const day = held ? new Date(year!, month! - 1, date) : undefined
  const locale = currentLocale()
  return (
    <>
      {held && <ClearButton setting={setting} onClear={() => void onCommit('')} />}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="ui-ss-select k-select k-plug-date"
              aria-label={settingTitle(setting, locale)}
            />
          }
        >
          <Icon icon={Calendar03Icon} size={14} />
          {day ? (
            <span className="k-select__value k-num">
              {day.toLocaleDateString(locale, { dateStyle: 'medium' })}
            </span>
          ) : (
            <span className="k-select__value k-select__value--placeholder">
              {t('plugin.field.notSet')}
            </span>
          )}
          <Icon icon={ArrowDown01Icon} size={14} />
        </PopoverTrigger>
        <PopoverContent align="end" className="w-auto p-0">
          <Calendar
            mode="single"
            required
            selected={day}
            defaultMonth={day}
            locale={locale === 'zh-CN' ? zhCN : enUS}
            onSelect={(picked: Date) => {
              setOpen(false)
              void onCommit(
                `${picked.getFullYear()}-${two(picked.getMonth() + 1)}-${two(picked.getDate())}`,
              )
            }}
          />
        </PopoverContent>
      </Popover>
    </>
  )
}
