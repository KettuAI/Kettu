// The agent marks of the used-up quota card and of a takeover's details. They only decorate: the
// names stand in the text beside them.

import type { ReactNode } from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  Clock01Icon,
  PauseCircleIcon,
} from '@hugeicons/core-free-icons'
import { harnessOf, type AgentId } from '@shared/agents'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Glyph } from '@renderer/features/shell/glyph'
import { useReadyAgents } from './at-limit-next'

const MAX_READY_MARKS = 3

/** The agent a held session waits for, or stopped with, and which of the two it is. */
export function HoldMark({
  agentId,
  hostId,
  waiting,
}: {
  agentId: AgentId
  hostId: string | null
  waiting: boolean
}) {
  return (
    <span className="ks-limit-hold__mark" aria-hidden="true">
      {/* The badge takes the corner of an added agent's dot; the card names the agent. */}
      <AgentMark agent={agentId} size={24} hostId={hostId} dot={null} />
      <span className="ks-limit-hold__badge">
        <Glyph icon={waiting ? Clock01Icon : PauseCircleIcon} size={12} strokeWidth={2.5} />
      </span>
    </span>
  )
}

function ButtonMarks({ children }: { children: ReactNode }) {
  return (
    <span className="ks-limit-faces" aria-hidden="true" data-icon="inline-start">
      {children}
    </span>
  )
}

/** The agent a button hands the session to. */
export function ButtonAgentMark({ agentId, hostId }: { agentId: AgentId; hostId: string | null }) {
  return (
    <ButtonMarks>
      <AgentMark agent={agentId} size={15} hostId={hostId} />
    </ButtonMarks>
  )
}

/** Who a button that switches the agent leads to: those that can take over now, or its arrows. */
export function ReadyAgentMarks({
  hostId,
  agentId,
  exceptHarnessOf,
}: {
  hostId: string | null
  /** The agent that has the session. */
  agentId: AgentId
  /** An agent whose mark the button beside this one shows already. */
  exceptHarnessOf?: AgentId | null
}) {
  const ready = useReadyAgents(hostId, agentId)
  const shown = ready
    .filter((id) => !exceptHarnessOf || harnessOf(id) !== harnessOf(exceptHarnessOf))
    .slice(0, MAX_READY_MARKS)
  if (shown.length === 0) {
    return <Glyph icon={ArrowDataTransferHorizontalIcon} size={14} data-icon="inline-start" />
  }
  return (
    <ButtonMarks>
      {shown.map((id) => (
        <AgentMark key={id} agent={id} size={15} hostId={hostId} dot={null} />
      ))}
    </ButtonMarks>
  )
}
