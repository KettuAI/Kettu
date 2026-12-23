import { useSyncExternalStore, type ReactNode } from 'react'
import {
  ToolCallCard,
  ToolCallCardOpenContext,
  ToolCallStyles,
  type ToolCallCardProps,
} from '@renderer/components/affect/tool-call-card'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'
import { secondsTime, subscribeSeconds } from '@renderer/lib/use-now'

const never = () => () => {}

/** Seconds a step has run, ticking only while it does, or took. */
function useStepSeconds({
  status,
  startedAt,
  duration,
  time,
}: Pick<ToolCallCardProps, 'status' | 'startedAt' | 'duration' | 'time'>): number | undefined {
  const ticking = time !== false && status === 'running' && startedAt !== undefined
  const now = useSyncExternalStore(
    ticking ? subscribeSeconds : never,
    () => (ticking ? secondsTime() : 0),
    () => 0,
  )
  if (time === false) return undefined
  if (ticking) return Math.max(0, Math.floor((now - startedAt) / 1000))
  return duration === undefined ? undefined : duration / 1000
}

/** What an open step shows, on the ground its diffs and output are made for. */
function StepBody({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div className="k-block ui-tcc-group">
      <ToolCallStyles />
      <div className="ui-tcc__sections">
        <ToolCallCardOpenContext value={open}>{children}</ToolCallCardOpenContext>
      </div>
    </div>
  )
}

/** Says aloud what became of a step, whatever a theme shows of it. */
function Announced({ card: { name, status, labels } }: { card: ToolCallCardProps }) {
  return (
    <span className="sr-only" role="status" aria-live="polite">
      {labels?.announce?.(name, status)}
    </span>
  )
}

/** The facts, the press and the parts a tool call and a thought have in common. */
function useStep(card: ToolCallCardProps, label: string) {
  const { open = false, children, onActivate, onOpenChange, icon } = card
  const seconds = useStepSeconds(card)
  const hasBody = children !== false
  const more = hasBody || onActivate !== undefined
  return {
    data: { open: hasBody && open, more, ...(seconds === undefined ? {} : { seconds }) },
    actions: {
      more: more
        ? press({
            label,
            onPress: () => (hasBody ? onOpenChange?.(!open) : onActivate?.()),
            more: { 'aria-expanded': hasBody ? open : undefined },
          })
        : null,
    },
    parts: {
      icon,
      body: hasBody && open && <StepBody open={open}>{children}</StepBody>,
    },
    root: { 'data-entry-id': card['data-entry-id'], className: card.className },
  }
}

export interface ToolStepProps extends ToolCallCardProps {
  /** What it does, such as `read`, for a theme. */
  kind: string
  /** What it works on and what is said beside it, in words, where `summary` is an element. */
  target?: string
  note?: string
}

/** A tool call or a memory write on its row, which a theme may draw. */
export function ToolStep({ kind, target, note, ...card }: ToolStepProps) {
  const themed = useThemeComponent('thread.tool')
  if (!themed) return <ToolCallCard {...card} />
  return <ThemedTool of={themed} kind={kind} target={target} note={note} {...card} />
}

function ThemedTool({
  of,
  kind,
  target,
  note,
  ...card
}: ToolStepProps & { of: ActiveComponent<'thread.tool'> }) {
  const { name, summary, status, labels, chevron, trail } = card
  const said =
    status === 'error' ? labels?.failed : status === 'cancelled' ? labels?.cancelled : undefined
  const { data, actions, parts, root } = useStep(
    card,
    [name, target, note, said].filter(Boolean).join(', '),
  )
  const drawn = (
    <Themed
      of={of}
      data={{
        ...data,
        kind,
        name,
        ...(target ? { target } : {}),
        ...(note ? { note } : {}),
        status,
        ...(said ? { said } : {}),
        rail: chevron === 'after',
      }}
      actions={actions}
      parts={{ ...parts, summary, pictures: trail }}
      // Find in session looks for its words in all of it.
      root={{ ...root, 'data-search-body': '' }}
      fallback={<ToolCallCard {...card} />}
    />
  )
  return (
    <>
      {drawn}
      <Announced card={card} />
    </>
  )
}

/** A thought on its row, which a theme may draw. */
export function ThoughtStep({ title, ...card }: ToolCallCardProps & { title: string | undefined }) {
  const themed = useThemeComponent('thread.thought')
  if (!themed) return <ToolCallCard {...card} />
  return <ThemedThought of={themed} title={title} {...card} />
}

function ThemedThought({
  of,
  title,
  ...card
}: ToolCallCardProps & { of: ActiveComponent<'thread.thought'>; title: string | undefined }) {
  const { data, actions, parts, root } = useStep(
    card,
    [card.name, title].filter(Boolean).join(', '),
  )
  const drawn = (
    <Themed
      of={of}
      data={{
        ...data,
        label: card.name,
        ...(title ? { title } : {}),
        thinking: card.status === 'running',
        rail: card.chevron === 'after',
      }}
      actions={actions}
      parts={{ ...parts, translate: card.headerActions }}
      root={root}
      fallback={<ToolCallCard {...card} />}
    />
  )
  return (
    <>
      {drawn}
      <Announced card={card} />
    </>
  )
}
