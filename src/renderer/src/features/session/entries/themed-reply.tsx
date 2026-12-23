import type { ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { harnessOf } from '@shared/agents'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import type { ActiveComponent, ThemedRoot } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { hostOfSession } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'

/** A message of the agent as the theme draws it, around the words Kettu draws. */
export function ThemedReply({
  of,
  sessionId,
  writing,
  at,
  message,
  root,
  fallback,
}: {
  of: ActiveComponent<'thread.reply'>
  sessionId: string
  writing: boolean
  at: number | undefined
  message: ReactNode
  root: ThemedRoot
  fallback: ReactNode
}) {
  const { agentId, hostId, model } = useThreadsStore(
    useShallow((s) => {
      const session = s.replicas[sessionId]?.state?.session
      const model = session?.config.find((option) => option.category === 'model')?.value
      return {
        agentId: session?.agentId ?? null,
        hostId: session ? hostOfSession(session) : null,
        model: typeof model === 'string' ? model : null,
      }
    }),
  )
  const name = useAgentsStore((s) =>
    agentId ? (agentsOn(s, hostId).byId[agentId]?.name ?? agentId) : '',
  )
  return (
    <Themed
      of={of}
      data={{
        agent: agentId ? harnessOf(agentId) : '',
        agentName: name,
        ...(model ? { model } : {}),
        writing,
        ...(at === undefined ? {} : { at }),
      }}
      parts={{
        message,
        agent: (size = 16) => agentId && <AgentMark agent={agentId} size={size} hostId={hostId} />,
      }}
      root={root}
      fallback={fallback}
    />
  )
}
