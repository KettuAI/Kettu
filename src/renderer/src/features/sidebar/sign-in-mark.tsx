import type { CSSProperties } from 'react'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { cn } from '@renderer/lib/utils'

const STACK = 3
const ONE_MARK = 20
const STACK_MARK = 16
const STACK_DISC = 22

/** An agent's brand mark with a small warning dot at its corner for sign-in notices. */
export function SignInAgentMark({ agentId, size = ONE_MARK }: { agentId: AgentId; size?: number }) {
  return (
    <span className="relative flex shrink-0">
      <AgentMark agent={agentId} size={size} dot={null} />
      <span
        aria-hidden
        className="absolute -right-0.5 -bottom-0.5 size-1.75 rounded-full bg-warning shadow-[0_0_0_1.5px_var(--shell-card)]"
      />
    </span>
  )
}

/**
 * Multiple agents needing sign-in: stacked marks on card-colored discs that fan out when the
 * notice card is hovered or focused, matching the update card's stack.
 */
export function SignInMarkStack({
  agents,
  onOpen,
}: {
  agents: readonly AgentStatus[]
  onOpen?: () => void
}) {
  const hidden = agents.length > STACK ? agents.length - (STACK - 1) : 0
  return (
    <span
      className="pointer-events-auto relative flex shrink-0 items-center"
      style={{ '--disc': `${STACK_DISC}px` } as CSSProperties}
    >
      {agents.map((agent, index) => {
        const folded = hidden > 0 && index >= STACK - 1
        return (
          <Tooltip key={agent.id}>
            <TooltipTrigger
              delay={150}
              onClick={onOpen}
              style={{ zIndex: agents.length - index }}
              render={
                <span
                  className={cn(
                    'relative grid h-(--disc) shrink-0 place-items-center rounded-full bg-(--shell-card) motion-safe:transition-[margin-left,width,opacity,translate] motion-safe:duration-(--duration-slow) motion-safe:ease-standard',
                    folded
                      ? 'w-0 overflow-hidden opacity-0 group-focus-within/notice:ml-0.75 group-focus-within/notice:w-(--disc) group-focus-within/notice:overflow-visible group-focus-within/notice:opacity-100 group-hover/notice:ml-0.75 group-hover/notice:w-(--disc) group-hover/notice:overflow-visible group-hover/notice:opacity-100'
                      : cn(
                          'w-(--disc)',
                          index > 0 &&
                            '-ml-2 group-focus-within/notice:ml-0.75 group-hover/notice:ml-0.75',
                        ),
                    'motion-safe:group-hover/notice:hover:-translate-y-px',
                  )}
                />
              }
            >
              <AgentMark agent={agent.id} size={STACK_MARK} dot={null} />
              {index === 0 && (
                <span
                  aria-hidden
                  className="absolute right-0 bottom-0 size-1.5 rounded-full bg-warning shadow-[0_0_0_1.5px_var(--shell-card)]"
                />
              )}
            </TooltipTrigger>
            <TooltipContent sideOffset={14}>{agent.name}</TooltipContent>
          </Tooltip>
        )
      })}
      {hidden > 0 && (
        <span className="ml-0.5 max-w-6 overflow-hidden text-caption font-semibold text-(--shell-muted) tabular motion-safe:transition-[max-width,margin-left,opacity] motion-safe:duration-(--duration-slow) motion-safe:ease-standard group-focus-within/notice:ml-0 group-focus-within/notice:max-w-0 group-focus-within/notice:opacity-0 group-hover/notice:ml-0 group-hover/notice:max-w-0 group-hover/notice:opacity-0">
          +{hidden}
        </span>
      )}
    </span>
  )
}
