// Top-bar terminal toggle button for Bot conversations (#13185).

import { ComputerTerminal01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { resolveBotTerminalButtonState } from '@shared/bot-open-targets'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { showTerminal, terminalsOf, useTerminalsStore } from '@renderer/stores/terminals'
import { toggleTerminal } from '@renderer/stores/view'

/** Live top-bar button revealing or hiding the current Bot chat's bottom terminal dock. */
export function BotTopBarTerminalButton({
  panel,
  sessionId,
  allowed,
  open,
}: {
  panel: string
  sessionId: string
  allowed: boolean
  open: boolean
}) {
  const { t } = useTranslation('bots')
  const list = useTerminalsStore(useShallow((s) => terminalsOf(s.byId, panel, s.order[panel])))
  const controls = useTerminalsStore((s) => s.controls)
  const state = resolveBotTerminalButtonState({
    allowed,
    sessionId,
    open,
    terminals: list.map((terminal) => ({
      stale: terminal.stale,
      busy: terminal.busy,
      exitCode: terminal.exitCode,
      activity: terminal.activity,
      waiting: terminal.waiting,
      controlKind: controls[terminal.id]?.kind ?? terminal.control.kind,
    })),
  })
  if (!state.visible) return null

  const label = state.needsPassword ? t('terminal.needsPassword') : t('terminal.button')
  const tooltip = state.open ? t('terminal.close') : t('terminal.open')
  const onToggle = () => {
    if (state.open) {
      toggleTerminal(panel, false)
      return
    }
    const waiting = list.find((terminal) => !terminal.stale && terminal.waiting === 'password')
    const target = waiting ?? list[0]
    toggleTerminal(panel, true)
    if (target) showTerminal(panel, target.id)
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-bot-terminal-toggle=""
            aria-label={tooltip}
            aria-pressed={state.open}
            data-tone={state.needsPassword ? 'fox' : undefined}
            className={cn(
              'kbw-bar-btn kbp-bar-browser',
              state.open && !state.needsPassword && 'bg-selected text-foreground',
            )}
            onClick={onToggle}
          />
        }
      >
        {state.needsPassword ? (
          <span className="kbp-fdot" aria-hidden />
        ) : state.agentActive ? (
          <TurnDots phase="working" className="text-(--thread-fox)" />
        ) : (
          <Glyph icon={ComputerTerminal01Icon} size={14} />
        )}
        <span className="@max-[520px]/top-bar:hidden">{label}</span>
        {state.tabCount > 1 && <span className="kbw-bar-count">{state.tabCount}</span>}
        {state.unseen && <span className="kbw-bar-dot" aria-hidden />}
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  )
}
