// `sessions.control`: what a plugin may do with a session the user has, beyond messaging it. Every
// call names one session, and only one the sidebar lists as the user's is found.

import { isAgentId } from '@shared/agents'
import type { AgentId } from '@shared/thread'
import type { PluginHostParts } from '../../host/plugin-domains'
import { ID_CHARS, OPTION_CHARS, TITLE_CHARS } from '../../session-tools/limits'
import { toolAgentStatus } from '../../session-tools/status'
import { pickedValues } from '../../started-options'
import { flag, options, optionalText, text, texts, type Args } from '../args'
import type { PluginApiCall, PluginCallContext, PluginDomain } from '../call'
import type { PluginSessionInfo } from '../session-info'
import { sessionTarget } from '../sessions-api'

const CONTROL = 'sessions.control'
/** How many queued messages one call may name. */
const QUEUE_IDS = 200

export function sessionControlDomain(parts: () => PluginHostParts): PluginDomain {
  /** A call on the one session its `id` names, which is in the plugin's activity afterwards. */
  const onSession = (
    allowed: readonly string[],
    run: (id: string, o: Args, context: PluginCallContext) => unknown,
  ): PluginApiCall => ({
    permission: CONTROL,
    run: async (context, [input]) => {
      const o = options(input, ['id', ...allowed])
      const id = text(o, 'id', ID_CHARS)
      const { projectRefs, sessions } = parts()
      const target = sessionTarget(sessions.steering.reach(id), projectRefs)
      const result = await run(id, o, context)
      context.record?.({ kind: 'session', target })
      return result
    },
  })
  const info = (id: string, { permissions }: PluginCallContext): Promise<PluginSessionInfo> =>
    parts().sessionInfos.one(parts().sessions.summary(id), permissions)

  return {
    calls: {
      'sessions.stop': onSession([], async (id, _, { pluginId }) => ({
        id,
        stopped: await parts().sessions.steering.stop(pluginId, id),
      })),
      'sessions.resume': onSession([], async (id) => ({
        id,
        resumed: await parts().sessions.steering.resume(id),
      })),
      'sessions.archive': onSession([], async (id, _, context) => {
        const { sessions } = parts()
        if (sessions.runningWork([id]).length > 0) {
          throw new Error('The session is working; stop it first with sessions.stop')
        }
        await sessions.archive(id)
        return info(id, context)
      }),
      'sessions.unarchive': onSession([], async (id, _, context) => {
        await parts().sessions.unarchive(id)
        return info(id, context)
      }),
      'sessions.rename': onSession(['title'], (id, o, context) => {
        parts().sessions.rename(id, o.title === null ? null : text(o, 'title', TITLE_CHARS))
        return info(id, context)
      }),
      'sessions.pin': onSession(['pinned'], (id, o, context) => {
        const { sessions } = parts()
        if (sessions.summary(id).parentId !== null) {
          throw new Error('A sub-session cannot be pinned; pin the session it belongs to')
        }
        sessions.pin(id, o.pinned === undefined || flag(o, 'pinned'))
        return info(id, context)
      }),
      'sessions.setAgent': onSession(
        ['agent', 'model', 'effort', 'mode'],
        async (id, o, { pluginId, permissions }) => {
          const { sessions, sessionInfos } = parts()
          const summary = sessions.summary(id)
          if (summary.archivedAt !== null) {
            throw new Error('The session is archived; bring it back with sessions.unarchive')
          }
          const agentId = agentOf(o.agent, parts()) ?? summary.agentId
          const mode = optionalText(o, 'mode', OPTION_CHARS)
          const model = optionalText(o, 'model', OPTION_CHARS)
          const effort = optionalText(o, 'effort', OPTION_CHARS)
          if (![o.agent, mode, model, effort].some((value) => value !== undefined)) {
            throw new Error('Name what to change: agent, model, effort or mode')
          }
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
      'sessions.queue': onSession([], (id, _, { pluginId, permissions }) =>
        parts().sessions.steering.queue(pluginId, id, permissions.includes('sessions.content')),
      ),
      'sessions.clearQueue': onSession(['items'], async (id, o, { pluginId }) => ({
        id,
        cleared: await parts().sessions.steering.clearQueue(
          pluginId,
          id,
          texts(o, 'items', QUEUE_IDS, ID_CHARS),
        ),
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
