import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { Switch } from '@renderer/components/ui/switch'
import { revealSubagent } from '@renderer/features/session/reveal-subagent'
import { SUBAGENTS_ICON } from '@renderer/features/session/subagent/icon'
import { useSubagentNames } from '@renderer/features/session/subagent/model'
import {
  subagentRunning,
  useLoadSubagent,
  useProgressOf,
  useSubagentDigest,
} from '@renderer/features/session/subagent/progress'
import { SubagentRanText } from '@renderer/features/session/subagent/ran'
import { Glyph } from '@renderer/features/shell/glyph'
import { duration } from '@renderer/lib/format'
import { isMac } from '@renderer/lib/platform'
import { rowGlide } from '@renderer/lib/row-glide'
import { hostOfSession, sessionTitle } from '@renderer/stores/sessions'
import { setShowFinishedSubagents, useViewStore } from '@renderer/stores/view'
import { PartBoundary } from '@renderer/components/part-boundary'
import { SessionMenuItems } from './session-menu-lazy'
import { runSessionMenuAccelerator } from './session-menu-model'
import { SubagentStatus } from './subagent-status'
import { listedSubagents, subagentFailed } from './subagents'

const glideSubagents = rowGlide('li > button', '[data-popup-open]')

const nothing = () => {}

/**
 * The sub-agents of a row's session, or of all the chats a folded Bot's row stands for: how many
 * run, the same number its header shows, and on hover the list, each jumping to its block in its
 * session's thread. Finished ones show only when chosen, and then without a number.
 */
export function SubagentBadge({
  subagents,
  onOpen,
  onPopupOpenChange,
}: {
  subagents: SessionSummary[]
  /** The badge's list opened, taking the place of the row's own card. */
  onOpen: () => void
  /** Reports open/close transitions so the owning row can hold spacing without `:has()`. */
  onPopupOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation('sidebar')
  const showFinished = useViewStore((s) => s.showFinishedSubagents)
  const [mounted, setMounted] = useState(false)
  const listed = listedSubagents(subagents, showFinished)
  if (listed.length === 0) return null
  const running = listed.filter(subagentRunning).length
  const label = running
    ? t('subagents.running', { count: running })
    : t('subagents.count', { count: listed.length })

  return (
    <HoverCard
      onOpenChange={(open) => {
        if (open) {
          setMounted(true)
          onOpen()
        }
        onPopupOpenChange?.(open)
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setMounted(false)
      }}
    >
      <HoverCardTrigger
        delay={300}
        closeDelay={200}
        aria-label={label}
        render={
          // As an image, its label goes into the name of the row's button around it.
          <span
            role="img"
            data-kettu-slot="row-badge"
            data-subagent-badge=""
            className="inline-flex h-[calc(18px*var(--ui-scale))] shrink-0 items-center gap-1 rounded-full bg-subtle pr-[5px] pl-1 text-[calc(11px*var(--ui-scale))] font-medium text-secondary tabular-nums shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)] hover:bg-selected data-popup-open:bg-selected"
          />
        }
      >
        <Glyph
          icon={SUBAGENTS_ICON}
          size={11}
          className="kettu-subagent-badge__icon size-[11px]! text-tertiary"
        />
        {running > 0 && (
          <>
            {running}
            <RingSpinner data-running-mark aria-hidden className="size-[9px] border-[1.25px]" />
          </>
        )}
      </HoverCardTrigger>
      {mounted && (
        <HoverCardContent
          side="bottom"
          align="center"
          sideOffset={12}
          className="w-[calc(360px*var(--ui-scale))] p-[5px]"
        >
          <div className="flex items-center px-2 pt-1.5 pb-1">
            <span className="flex-1 text-small font-medium text-tertiary">
              {t('subagents.title')}
            </span>
            {running > 0 && (
              <span className="text-caption text-tertiary tabular-nums">
                {t('subagents.runningShort', { count: running })}
              </span>
            )}
          </div>
          <ul
            ref={glideSubagents}
            className="relative isolate flex flex-col [--glide-fill-bg:var(--bg-selected)]"
          >
            {listed.map((child) => (
              <li key={child.id}>
                <SubagentItem child={child} />
              </li>
            ))}
          </ul>
          <div role="separator" className="mx-[3px] my-[5px] h-px bg-(--border-subtle)" />
          <label className="flex h-[calc(30px*var(--ui-scale))] items-center gap-[9px] rounded-tile px-2 text-[calc(13.5px*var(--ui-scale))] text-primary">
            <span className="min-w-0 flex-1 truncate">{t('subagents.showFinished')}</span>
            <Switch size="sm" checked={showFinished} onCheckedChange={setShowFinishedSubagents} />
          </label>
        </HoverCardContent>
      )}
    </HoverCard>
  )
}

function SubagentItem({ child }: { child: SessionSummary }) {
  const { t } = useTranslation('sidebar')
  useLoadSubagent(child, true)
  const digest = useSubagentDigest(child.id)
  const progress = useProgressOf(child, digest)
  const parentId = child.parentId ?? child.id
  const names = useSubagentNames(parentId, digest?.ran)
  const running = subagentRunning(child)
  const failed = subagentFailed(child)
  const elapsed = progress.elapsedMs === null ? null : duration(progress.elapsedMs)
  const meta = [
    running
      ? progress.tools === null
        ? null
        : t('subagents.tools', { count: progress.tools })
      : t(failed ? 'subagents.failed' : 'subagents.done'),
    elapsed,
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <button
            type="button"
            onClick={() => revealSubagent(parentId, child.id)}
            className="flex min-h-10 w-full items-center gap-[9px] rounded-lg px-2 py-[5px] text-left outline-none focus-ring data-popup-open:bg-selected"
          />
        }
      >
        <AgentMark agent={child.agentId} size={16} hostId={hostOfSession(child)} />
        <span className="flex min-w-0 flex-1 flex-col leading-[1.3]">
          <span className="truncate text-[calc(13px*var(--ui-scale))] text-primary">
            {sessionTitle(child)}
            {child.description && <span className="text-tertiary"> · {child.description}</span>}
          </span>
          <span className="flex min-w-0 text-caption text-tertiary tabular-nums">
            <SubagentRanText names={names} className="shrink-0" />
            <span className="min-w-0 truncate whitespace-pre">
              {names.model && meta && ' · '}
              {meta}
            </span>
          </span>
        </span>
        <SubagentStatus child={child} />
      </ContextMenuTrigger>
      <ContextMenuContent onKeyDown={(event) => runSessionMenuAccelerator(event, isMac)}>
        <PartBoundary>
          <SessionMenuItems summary={child} onNewSubSession={nothing} onDelete={nothing} />
        </PartBoundary>
      </ContextMenuContent>
    </ContextMenu>
  )
}
