// `sessions.control`: what a plugin may do with a session the user has, beyond messaging it. Every
// call names one session, and only one the sidebar lists as the user's is found.

import { isAgentId } from '@shared/agents'
import type { AgentId } from '@shared/thread'
import type { PluginHostParts } from '../../host/plugin-domains'
import { toolAgentStatus } from '../../session-tools/status'
import { pickedValues } from '../../started-options'
import { sessions as checks } from '../args'
import type { PluginApiCall, PluginCallContext, PluginDomain } from '../call'
import type { PluginSessionInfo } from '../session-info'
import { sessionTarget } from '../sessions-api'

const CONTROL = 'sessions.control'

type ControlCall = Exclude<
  keyof typeof checks,
  `sessions.${'list' | 'get' | 'read' | 'search' | 'start' | 'send' | 'fork'}`
>
type Asked<K extends ControlCall> = ReturnType<(typeof checks)[K]>

export function sessionControlDomain(parts: () => PluginHostParts): PluginDomain {
  /** A call on the one session its `id` names, which is in the plugin's activity afterwards. */
  const onSession = <K extends ControlCall>(
    name: K,
    run: (id: string, asked: Asked<K>, context: PluginCallContext) => unknown,
  ): Record<string, PluginApiCall> => ({
    [name]: {
      permission: CONTROL,
      run: async (context, [input]) => {
        const asked = checks[name](input) as Asked<K>
        const { id } = asked
        const { projectRefs, sessions } = parts()
        const target = sessionTarget(sessions.steering.reach(id), projectRefs)
        const result = await run(id, asked, context)
        context.record?.({ kind: 'session', target })
        return result
      },
    },
  })
  const info = (id: string, { permissions }: PluginCallContext): Promise<PluginSessionInfo> =>
    parts().sessionInfos.one(parts().sessions.summary(id), permissions)

  return {
    calls: {
      ...onSession('sessions.stop', async (id, _, { pluginId }) => ({
        id,
        stopped: await parts().sessions.steering.stop(pluginId, id),
      })),
      ...onSession('sessions.resume', async (id) => ({
        id,
        resumed: await parts().sessions.steering.resume(id),
      })),
      ...onSession('sessions.archive', async (id, _, context) => {
        const { sessions } = parts()
        if (sessions.runningWork([id]).length > 0) {
          throw new Error('The session is working; stop it first with sessions.stop')
        }
        await sessions.archive(id)
        return info(id, context)
      }),
      ...onSession('sessions.unarchive', async (id, _, context) => {
        await parts().sessions.unarchive(id)
        return info(id, context)
      }),
      ...onSession('sessions.rename', (id, { title }, context) => {
        parts().sessions.rename(id, title)
        return info(id, context)
      }),
      ...onSession('sessions.pin', (id, { pinned }, context) => {
        const { sessions } = parts()
        if (sessions.summary(id).parentId !== null) {
          throw new Error('A sub-session cannot be pinned; pin the session it belongs to')
        }
        sessions.pin(id, pinned)
        return info(id, context)
      }),
      ...onSession(
        'sessions.setAgent',
        async (id, { agent, mode, model, effort }, { pluginId, permissions }) => {
          const { sessions, sessionInfos } = parts()
          const summary = sessions.summary(id)
          if (summary.archivedAt !== null) {
            throw new Error('The session is archived; bring it back with sessions.unarchive')
          }
          const agentId = agentOf(agent, parts()) ?? summary.agentId
          const changed = await sessions.steering.setAgent(pluginId, id, {
            agentId,
            ...(mode === undefined ? {} : { mode }),
            options:
              model === undefined && effort === undefined
                ? {}
                : await picked(
                    parts(),
                    agentId,
                    {
                      ...(model === undefined ? {} : { model }),
                      ...(effort === undefined ? {} : { effort }),
                    },
                    // The efforts an agent has depend on the model it is on.
                    agentId === summary.agentId
                      ? (await sessions.toolChoices(id)).model?.id
                      : undefined,
                  ),
          })
          return {
            ...(await sessionInfos.one(changed.summary, permissions)),
            mode: changed.mode?.id ?? null,
            model: changed.choices.model?.id ?? null,
            effort: changed.choices.effort?.id ?? null,
          }
        },
      ),
      ...onSession('sessions.queue', (id, _, { pluginId, permissions }) =>
        parts().sessions.steering.queue(pluginId, id, permissions.includes('sessions.content')),
      ),
      ...onSession('sessions.clearQueue', async (id, { items }, { pluginId }) => ({
        id,
        cleared: await parts().sessions.steering.clearQueue(pluginId, id, items),
      })),
    },
  }
}

/** The agent named, which must be one a session can go to now. */
function agentOf(value: unknown, { agents }: PluginHostParts): AgentId | undefined {
  if (value === undefined) return undefined
  if (!isAgentId(value)) throw new Error('agent must be an agent id')
  const status = agents.statuses().find((item) => item.id === value)
  const state = status ? toolAgentStatus(status) : null
  if (!status || !state) throw new Error(`There is no agent ${value} here`)
  if (state === 'not_installed') {
    throw new Error(`${status.name} is not installed on this computer`)
  }
  return value
}

/** A model and an effort as the agent's own options hold them; throws for one it does not have. */
async function picked(
  { agents, agentOptions }: PluginHostParts,
  agentId: AgentId,
  pick: { model?: string; effort?: string },
  onModel: string | undefined,
): Promise<Record<string, string | boolean>> {
  const name = agents.statuses().find((item) => item.id === agentId)?.name ?? agentId
  const known = agentOptions.of(agentId) ?? (await agentOptions.read(agentId))
  if (!known) {
    throw new Error(`Kettu does not know the models of ${name} yet; leave model and effort out`)
  }
  const modelId = known.config.find((option) => option.category === 'model')?.id
  const carried = modelId && onModel ? { [modelId]: onModel } : {}
  const out = pickedValues(known, carried, pick, { id: agentId, name })
  if ('error' in out) throw new Error(out.error)
  if (pick.model !== undefined || !modelId) return out.values
  return Object.fromEntries(Object.entries(out.values).filter(([id]) => id !== modelId))
}
