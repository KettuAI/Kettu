// Where a Routine's runs go: a session of their own each time, or one of the user's sessions,
// whose next turn each run's prompt becomes.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert02Icon, BubbleChatIcon, RepeatIcon, Search01Icon } from '@hugeicons/core-free-icons'
import type { SessionSummary } from '@shared/agent-host'
import { harnessOf, type AgentId } from '@shared/agents'
import { scopeLevelOf } from '@shared/bot-grants'
import type { BotGrantLevel } from '@shared/bots'
import {
  takesRoutineRuns,
  type RoutineSendMode,
  type RoutineTargetLost,
} from '@shared/routine-target'
import { askingModeForScope } from '@shared/routines'
import { piPermissionModesEnabled } from '@shared/settings'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from '@renderer/components/ui/combobox'
import { InputGroupAddon } from '@renderer/components/ui/input-group'
import { Glyph } from '@renderer/features/shell/glyph'
import { basename } from '@renderer/lib/format'
import { sessionHost } from '@renderer/lib/host'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { Row, Select } from './kit'

/** The first item: a session of its own for each run. */
const EACH_RUN = '\0each-run'
/** The most sessions the list offers before a search narrows it. */
const LISTED = 200

/**
 * The sessions of `hostId` that take a Routine's runs and match `query`, the latest first, with
 * the bound one kept on top of an unsearched list. The store is read only while the list is open.
 */
function useTargets(
  hostId: string | null,
  keep: string | null,
  query: string,
  open: boolean,
  text: (session: SessionSummary) => string,
): SessionSummary[] {
  const byId = useSessionsStore((s) => (open ? s.byId : null))
  if (!byId) return []
  const needle = query.trim().toLowerCase()
  const listed = Object.values(byId)
    .filter(
      (session) =>
        sessionHost(session.id) === hostId &&
        takesRoutineRuns(session) &&
        (!needle || text(session).toLowerCase().includes(needle)),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, LISTED)
  const kept = keep ? byId[keep] : undefined
  return kept && !needle && !listed.includes(kept) ? [kept, ...listed] : listed
}

/** The name a session goes by here; a Bot's chat goes by its Bot. */
function useSessionName(): (session: SessionSummary | undefined) => string {
  const { t } = useTranslation('routines')
  const bots = useBotsStore((s) => s.byId)
  return (session) => {
    if (!session) return t('target.missing')
    if (session.origin === 'bot_main' && session.bot) {
      const bot = bots[session.bot.botId]
      return t('target.botChat', { name: bot?.name ?? session.bot.botName ?? session.bot.botId })
    }
    return session.title?.trim() || t('target.untitled')
  }
}

/**
 * Why runs at `level` would not start in a session of `agentId`, which no mode of its own holds to
 * that level for a turn; null when one does. Pi's modes are Kettu's, and on only when turned on.
 */
function narrowGap(agentId: AgentId, level: BotGrantLevel, piModes: boolean | null) {
  if (level === 'full') return null
  if (harnessOf(agentId) === 'pi' && piModes === false) return 'cantNarrowPi'
  return askingModeForScope(agentId, scopeLevelOf(level)) === null ? 'cantNarrow' : null
}

export function TargetSessionField({
  hostId,
  value,
  savedTitle,
  lost,
  sendMode,
  disabled,
  level,
  onChange,
  onSendMode,
}: {
  /** The host the Routine is on, null being this computer. */
  hostId: string | null
  /** How far the Routine's runs may go, which the bound session's agent must hold a turn to. */
  level: BotGrantLevel
  /** The session its runs go into; null for a session of their own each time. */
  value: string | null
  /** The title the host last gave the bound session, for one this window does not list. */
  savedTitle?: string
  lost?: RoutineTargetLost | null
  sendMode: RoutineSendMode
  disabled?: boolean
  onChange: (sessionId: string | null) => void
  onSendMode: (mode: RoutineSendMode) => void
}) {
  const { t } = useTranslation('routines')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const selected = useSessionsStore((s) => (value ? s.byId[value] : undefined))
  const nameOf = useSessionName()
  // This computer's setting; another computer's agent says so itself when a run does not start.
  const piModes = useSettingsStore((s) =>
    hostId === null ? piPermissionModesEnabled(s.settings) : null,
  )
  const gap = selected ? narrowGap(selected.agentId, level, piModes) : null
  const hintOf = (session: SessionSummary | undefined): string | null => {
    if (!session || session.origin === 'bot_main') return null
    return session.scratch ? t('target.noProject') : basename(session.projectPath)
  }
  const targets = useTargets(
    hostId,
    value,
    query,
    open,
    (session) => `${nameOf(session)} ${hintOf(session) ?? ''}`,
  )
  const found = new Map(targets.map((session) => [session.id, session]))
  if (selected) found.set(selected.id, selected)
  const picked = value ?? EACH_RUN
  const ids = targets.map((session) => session.id)
  const items = [EACH_RUN, ...(value && !ids.includes(value) && !query ? [value] : []), ...ids]
  const label = (item: string): string => {
    if (item === EACH_RUN) return t('target.eachRun')
    const session = found.get(item)
    return session ? nameOf(session) : savedTitle?.trim() || t('target.missing')
  }
  const hint = (item: string): string | null => hintOf(found.get(item))

  return (
    <>
      <Row
        title={t('target.title')}
        note={lost ? t(`target.lost.${lost.reason}`) : t('target.description')}
      >
        <Combobox
          items={items}
          value={picked}
          disabled={disabled}
          inputValue={query}
          onInputValueChange={(next, details) => {
            if (details.reason !== 'item-press') setQuery(next)
          }}
          onOpenChange={(next) => {
            setOpen(next)
            if (!next) setQuery('')
          }}
          onValueChange={(next: string | null) => {
            if (next === null || next === picked) return
            onChange(next === EACH_RUN ? null : next)
          }}
          itemToStringLabel={label}
          filter={(item: string, needle: string) =>
            `${label(item)} ${hint(item) ?? ''}`.toLowerCase().includes(needle.toLowerCase())
          }
        >
          <ComboboxTrigger
            render={
              <button
                type="button"
                data-kettu-slot="select"
                className="ui-ss-select ui-spf-lang k-select k-target__select"
                aria-label={t('target.title')}
                data-lost={lost ? true : undefined}
              />
            }
          >
            <Icon icon={value ? BubbleChatIcon : RepeatIcon} size={14} />
            <span className="min-w-0 truncate">{label(picked)}</span>
          </ComboboxTrigger>
          <ComboboxContent sideOffset={6} align="end" className="flex w-80 max-w-96 flex-col">
            <ComboboxInput
              className="shrink-0"
              showTrigger={false}
              placeholder={t('target.search')}
              aria-label={t('target.search')}
              spellCheck={false}
            >
              <InputGroupAddon>
                <Glyph icon={Search01Icon} size={14} />
              </InputGroupAddon>
            </ComboboxInput>
            <ComboboxEmpty>{t('target.none')}</ComboboxEmpty>
            <ComboboxList className="flex min-h-0 max-h-[min(22rem*var(--ui-scale),var(--available-height))] flex-col">
              {(item: string) => (
                <ComboboxItem key={item} value={item}>
                  <Glyph
                    icon={item === EACH_RUN ? RepeatIcon : BubbleChatIcon}
                    className="kettu-menu-mark"
                  />
                  <span className="flex min-w-0 flex-1 items-baseline gap-2">
                    <span className="truncate">{label(item)}</span>
                    {hint(item) && (
                      <span className="min-w-0 shrink-3 truncate text-muted-foreground">
                        {hint(item)}
                      </span>
                    )}
                  </span>
                </ComboboxItem>
              )}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
      </Row>
      {value !== null && (
        <Row title={t('target.whileBusy')} note={t(`target.sendMode.${sendMode}Note`)}>
          <Select
            label={t('target.whileBusy')}
            value={sendMode}
            disabled={disabled}
            options={[
              { value: 'queue', label: t('target.sendMode.queue') },
              { value: 'steer', label: t('target.sendMode.steer') },
            ]}
            onChange={onSendMode}
          />
        </Row>
      )}
      {gap && selected && (
        <div className="k-perm-notice" role="note">
          <Icon icon={Alert02Icon} size={15} />
          <span>{t(`target.${gap}`, { agent: agentName(selected.agentId, hostId) })}</span>
        </div>
      )}
    </>
  )
}
