// The model button of a side chat's composer, which picks the effort alone, since another model
// could not read the cache of the main conversation.

import { useState, type ReactNode } from 'react'
import { ArrowDown01Icon, ArrowUpRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { namedModelText, ownModelName } from '@renderer/features/agents/model-origins'
import { ModelParts } from '@renderer/features/agents/model-words'
import {
  dialStops,
  shownLevel,
  type SelectOption,
} from '@renderer/features/session/composer/levels'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { nameOfModel } from '@renderer/features/session/composer/model-list'
import { useOptionNames } from '@renderer/features/session/composer/option-names'
import { useSelectPick, type Select } from '@renderer/features/session/composer/use-pick'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { agentName } from '@renderer/stores/agents'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { keepSide } from './side-actions'
import { useSideChat } from './side-context'

/** The model of the main conversation, with the effort as all that can be picked. */
export function SideModelSlot({
  model,
  effort,
  scopeKey,
  onSelect,
}: {
  model: SelectOption | undefined
  effort: SelectOption | undefined
  scopeKey: string
  onSelect: Select
}): ReactNode {
  const { t } = useTranslation('session')
  const names = useOptionNames()
  const levelName = useLevelName()
  const chat = useSideChat()
  const [open, setOpen] = useState(false)
  const agent = useSessionsStore(
    useShallow((s) => {
      const summary = chat && s.byId[chat.sideId]
      return summary ? { id: summary.agentId, hostId: hostOfSession(summary) } : null
    }),
  )
  const [value, pick] = useSelectPick(effort, onSelect, { scopeKey })
  if (!chat || !agent) return null
  const named = model ? ownModelName(model.choices, String(model.value)) : null
  const name = named?.name ?? nameOfModel(model) ?? agentName(agent.id, agent.hostId)
  const whole = namedModelText({ origin: named?.origin ?? null, name })
  const level = effort ? shownLevel(effort, value) : null
  const dial = effort ? dialStops(effort, value) : null
  return (
    <div data-composer-own className="contents">
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              className="ui-ccc__model ks-side-model"
              title={whole}
              aria-label={t('side.model.label', { model: whole })}
            />
          }
        >
          <span className="ui-ccc__model-face">
            <span className="ui-ccc__model-logo" aria-hidden="true">
              <AgentMark agent={agent.id} size={14} hostId={agent.hostId} />
            </span>
            <ModelParts
              model={
                <span className="ui-ccc__model-name" dir="auto">
                  {name}
                </span>
              }
              effort={
                level && (
                  <span className="ui-ccc__model-detail">{levelName(level.value, level.name)}</span>
                )
              }
              origin={named?.origin}
            />
          </span>
          <span className="ui-ccc__chevron" aria-hidden="true">
            <Glyph icon={ArrowDown01Icon} size={14} />
          </span>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="end" sideOffset={8} className="w-68">
          {dial && dial.stops.length > 0 && (
            <DropdownMenuGroup>
              <DropdownMenuLabel>{names.effort}</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={dial.shown} onValueChange={pick}>
                {dial.stops.map((stop) => (
                  <DropdownMenuRadioItem key={stop.value} value={stop.value}>
                    {levelName(stop.value, stop.name)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
            </DropdownMenuGroup>
          )}
          <p className="px-2.5 py-1.5 text-hint text-secondary">{t('side.model.same')}</p>
          <DropdownMenuItem onClick={() => void keepSide(chat.mainId, chat.sideId)}>
            <MenuGlyph icon={ArrowUpRight01Icon} />
            {t('side.model.keepToChange')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

/** What went wrong with a message, in place of the line under a session's composer. */
export function SideError({ text }: { text: string }): ReactNode {
  return (
    <p role="alert" title={text} className="ks-side__error">
      {text}
    </p>
  )
}
