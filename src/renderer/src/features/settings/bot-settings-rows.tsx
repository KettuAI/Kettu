// Inline controls for Settings > Agents > Bots.

import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Add01Icon, PlugSocketIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { sortedBotsForHost } from '@shared/bot-sidebar-dedupe'
import { Icon } from '@renderer/components/affect/app-shell'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { closeSettings, openBot, openBotEditor, openMarketplace } from '@renderer/stores/view'
import { ControlError, SetButton, SetInput, SettingSwitch } from './controls'
import { BlockLine } from './rows'
import { useApply } from './use-apply'

const BOT_CONCURRENT_MIN = 1
const BOT_CONCURRENT_MAX = 50

const isComposing = (event: KeyboardEvent<HTMLInputElement>): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

function parseConcurrent(text: string): number | null {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isInteger(value) && value >= BOT_CONCURRENT_MIN && value <= BOT_CONCURRENT_MAX
    ? value
    : null
}

/** Entry row inside Settings > Bots so users can create, open, or extend Bots on the selected host. */
export function BotManageRow({ text }: { text: ReactNode }) {
  const { t } = useTranslation('bots')
  const { hostId } = useHostScope()
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)

  useEffect(() => {
    if (hostId === null) return
    const state = useBotsStore.getState()
    if (hostId in state.syncedAt) return
    void state.load(hostId)
  }, [hostId])

  const quickBots = useMemo(
    () => sortedBotsForHost({ byId, homes, hostId }).slice(0, 3),
    [byId, homes, hostId],
  )

  return (
    <div className="k-bots-manage">
      <BlockLine text={text}>
        <SetButton
          variant="secondary"
          icon={<Icon icon={PlugSocketIcon} size={14} />}
          onClick={() => {
            closeSettings()
            openMarketplace({ tab: 'plugins', hostId })
          }}
        >
          {t('channels.managePlugins')}
        </SetButton>
        <SetButton
          variant="primary"
          icon={<Icon icon={Add01Icon} size={14} />}
          onClick={() => {
            closeSettings()
            openBotEditor(null, { hostId })
          }}
        >
          {t('newBot')}
        </SetButton>
      </BlockLine>
      {quickBots.length > 0 && (
        <div className="k-bots-manage__list">
          {quickBots.map((bot) => (
            <SetButton
              key={bot.id}
              size="md"
              variant="secondary"
              className="k-bots-manage__bot"
              icon={<BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={16} />}
              onClick={() => {
                closeSettings()
                openBot(bot.id)
              }}
            >
              {bot.name}
            </SetButton>
          ))}
        </div>
      )}
    </div>
  )
}

/** Host-wide maximum concurrent Bot work sessions numeric input (empty = unlimited). */
export function BotMaxConcurrentField({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const { useSettingsStore } = useHostScope()
  const value = useSettingsStore((s) => s.settings.bots.maxConcurrent)
  const [draft, setDraft] = useState<string | null>(null)
  const [apply, error] = useApply()
  const shown = value === null ? '' : String(value)
  const invalid = draft !== null && draft.trim() !== '' && parseConcurrent(draft) === null

  const commit = (): void => {
    if (draft === null) return
    const trimmed = draft.trim()
    if (trimmed === '') {
      setDraft(null)
      if (value !== null) apply({ bots: { maxConcurrent: null } })
      return
    }
    const next = parseConcurrent(trimmed)
    if (next === null) return
    setDraft(null)
    if (next !== value) apply({ bots: { maxConcurrent: next } })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposing(event)) return
    if (event.key === 'Enter') event.currentTarget.blur()
    else if (event.key === 'Escape') {
      event.stopPropagation()
      setDraft(null)
      event.currentTarget.blur()
    }
  }

  return (
    <>
      <ControlError
        error={
          invalid
            ? t('agents.bots.invalid', { min: BOT_CONCURRENT_MIN, max: BOT_CONCURRENT_MAX })
            : error
        }
      />
      <SetInput
        aria-label={label}
        aria-invalid={invalid || undefined}
        value={draft ?? shown}
        placeholder={t('agents.bots.unlimited')}
        inputMode="numeric"
        maxLength={2}
        spellCheck={false}
        autoComplete="off"
        className="k-input--short"
        onFocus={() => setDraft((current) => current ?? shown)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
      />
    </>
  )
}

/** Switch controlling whether regular session agents may invoke handoff_to_bot. */
export function BotAllowHandoffSwitch({ label }: { label: string }) {
  const { useSettingsStore } = useHostScope()
  const checked = useSettingsStore((s) => s.settings.bots.allowAgentHandoff)
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(next) => apply({ bots: { allowAgentHandoff: next } })}
      />
    </>
  )
}
