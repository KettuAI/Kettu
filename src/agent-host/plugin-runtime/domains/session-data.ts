// What a plugin may read of sessions beyond `sessions.list` and `sessions.read`: one session by its
// id, its plan, and where words occur in its conversation.

import { longEnough, queryWords } from '@shared/search-fold'
import type { PluginHostParts } from '../../host/plugin-domains'
import { sessions as checks } from '../args'
import type { PluginDomain } from '../call'

export function sessionDataDomain(parts: () => PluginHostParts): PluginDomain {
  return {
    calls: {
      'sessions.get': {
        permission: 'sessions.summary',
        run: ({ permissions }, [given]) => {
          const { id } = checks['sessions.get'](given)
          const summary = parts().sessions.pluginSessions.get(id)
          if (!summary) throw new Error(`No session ${id}`)
          return parts().sessionInfos.one(summary, permissions)
        },
      },
      'sessions.plan': {
        permission: 'sessions.content',
        run: (_, [given]) => {
          const { id } = checks['sessions.plan'](given)
          const { pluginSessions } = parts().sessions
          if (!pluginSessions.knows(id)) throw new Error(`No session ${id}`)
          return pluginSessions.plan(id)
        },
      },
      'sessions.search': {
        permission: 'sessions.content',
        run: (_, [input]) => {
          const { id, query, limit } = checks['sessions.search'](input)
          if (!longEnough(queryWords(query))) {
            throw new Error('text must hold at least 2 characters to look for')
          }
          const { pluginSessions } = parts().sessions
          if (!pluginSessions.knows(id)) throw new Error(`No session ${id}`)
          return pluginSessions.search(id, query, limit)
        },
      },
    },
  }
}
