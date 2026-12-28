// The activity bar's Bot view heading: its More menu, New Bot and the folded avatars.

import { useMemo, useState, type ReactNode } from 'react'
import { Add01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { openBotEditor } from '@renderer/stores/view'
import { useBotImportHost, useBotSectionEntries } from './bot-group-hooks'
import { BotFoldAvatars, BotHeadMenuItems, BotHeadMoreButton } from './bot-head'
import { NewBotHostPickerButton } from './new-bot-button'

interface BotViewHead {
  tools: ReactNode
  headerContextMenu: ReactNode
  foldedSummary: ReactNode
  menuOpen: boolean
}

/**
 * What the Bot view's heading carries: on hover More (the same menu as its context menu) then New
 * Bot, which asks for the computer when several are shown; folded, its Bots' avatars.
 */
export function useBotViewHead({
  hosts,
  away,
  merged,
  pickHost,
  hostAway,
  slotShown,
  onUnfold,
}: {
  /** The computers shown, this computer being null. */
  hosts: readonly (string | null)[]
  away: readonly string[]
  /** All shown computers' Bots in one list, in the cross-computer order. */
  merged: boolean
  /** New Bot asks which computer, as several are shown. */
  pickHost: boolean
  /** The one computer shown is offline, so nothing can be made on it. */
  hostAway: boolean
  /** The empty view shows its own New Bot, so the heading leaves its + out. */
  slotShown: boolean
  onUnfold: () => void
}): BotViewHead {
  const { t } = useTranslation('bots')
  const entries = useBotSectionEntries(hosts, away, merged)
  const importHost = useBotImportHost(hosts)
  const botIds = useMemo(() => entries.map((entry) => entry.bot.id), [entries])
  const [moreOpen, setMoreOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const menu = (
    <BotHeadMenuItems importHost={importHost} botIds={botIds} hosts={hosts} merged={merged} />
  )
  const hostId = hosts[0] ?? null

  const tools = (
    <>
      <BotHeadMoreButton
        items={menu}
        className="kettu-ab-tool"
        align="end"
        onOpenChange={setMoreOpen}
      />
      {slotShown ? null : pickHost ? (
        <NewBotHostPickerButton
          hosts={hosts}
          buttonClassName="kettu-ab-tool"
          align="end"
          withTooltip
          onOpenChange={setAddOpen}
        />
      ) : (
        !hostAway && (
          <Tooltip>
            <TooltipTrigger
              delay={400}
              render={
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={t('sidebar.add')}
                  onClick={() => openBotEditor(null, { hostId })}
                  className="kettu-ab-tool"
                />
              }
            >
              <Glyph icon={Add01Icon} size={14} />
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('sidebar.add')}</TooltipContent>
          </Tooltip>
        )
      )}
    </>
  )

  return {
    tools,
    headerContextMenu: menu,
    foldedSummary:
      entries.length > 0 ? (
        <BotFoldAvatars entries={entries} size={24} interactive onMore={onUnfold} />
      ) : null,
    menuOpen: moreOpen || addOpen,
  }
}
