import { SparklesIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isSkillCommand, type AgentId, type SlashCommand } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Glyph } from '@renderer/features/shell/glyph'
import { SWARM_ICON } from '@renderer/features/swarm/swarm-icon'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { commandSourceName } from './command-source'

/**
 * A slash command's row: its name as the box draws it, what it does in the next column, and where
 * it comes from at the row's end: its plugin, Yours, Kettu, or the agent's mark for the agent's own.
 */
export function SlashItem({
  id,
  command,
  displayName,
  agentId,
  hostId,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  command: SlashCommand
  displayName?: string
  agentId: AgentId | null
  hostId: string | null
  highlighted: boolean
  onHighlight: () => void
  onChoose: () => void
}) {
  const { t } = useTranslation('composer')
  const shownName = displayName ?? command.name
  const skill = isSkillCommand(command)
  const lower = shownName.trim().toLowerCase()
  const isSwarmEntry = lower === 'swarm' || lower === 'swarm board'
  const description =
    shownName === command.name && command.aliases?.length
      ? t('slash.withAliases', {
          description: command.description,
          aliases: command.aliases.map((alias) => `/${alias}`).join(', '),
        })
      : command.description
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      data-slash-kind={isSwarmEntry ? 'swarm' : skill ? 'skill' : 'command'}
      // Pressing a row keeps the focus, and with it the caret, in the box.
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={onChoose}
      className="col-span-3 grid h-8 cursor-default grid-cols-subgrid items-center gap-x-5 rounded-md px-2 text-menu outline-none select-none"
    >
      <span className="flex min-w-0 items-center gap-1.5 font-medium text-primary">
        {isSwarmEntry ? (
          <Glyph icon={SWARM_ICON} className="size-3.25 shrink-0 text-control-on" />
        ) : (
          skill && <Glyph icon={SparklesIcon} className="size-3.25 shrink-0 text-control-on" />
        )}
        <span className="truncate">
          <span className="text-tertiary">/</span>
          {shownName}
        </span>
      </span>
      <span className="truncate text-hint text-tertiary">{description}</span>
      <SlashSource command={command} agentId={agentId} hostId={hostId} />
    </div>
  )
}

function SlashSource({
  command,
  agentId,
  hostId,
}: {
  command: SlashCommand
  agentId: AgentId | null
  hostId: string | null
}) {
  const { t } = useTranslation('composer')
  const swarmShortcut = useFormattedShortcut('toggleSwarm')
  const name = commandSourceName(command.source, t)
  const skill = isSkillCommand(command)
  const lower = command.name.trim().toLowerCase()
  const origin =
    name === null ? (
      agentId ? (
        <AgentMark agent={agentId} size={14} hostId={hostId} />
      ) : null
    ) : (
      <span className="max-w-32 truncate text-small text-tertiary">{name}</span>
    )
  if (lower === 'swarm board') {
    return (
      <span className="flex items-center gap-1.5">
        <span className="ksw-badge ksw-badge--sm ksw-badge--accent">
          {t('slash.swarmBoardBadge', { shortcut: swarmShortcut })}
        </span>
      </span>
    )
  }
  if (lower === 'swarm') {
    return (
      <span className="flex items-center gap-1.5">
        <span className="ksw-badge ksw-badge--sm ksw-badge--fox">
          {t('slash.swarmPreviewBadge')}
        </span>
        {origin}
      </span>
    )
  }
  if (!skill) return origin ?? <span />
  return (
    <span className="flex items-center gap-1.5">
      <span className="rounded bg-control-on-tint px-1.25 py-0.5 text-caption leading-none font-medium text-control-on">
        {t('slash.skill')}
      </span>
      {origin}
    </span>
  )
}
