// What a plugin may read of sessions beyond `sessions.list` and `sessions.read`: one session by its
// id, and where words occur in its conversation.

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
      'sessions.usage': {
        permission: 'usage.read',
        run: ({ permissions }, [given]) => {
          if (!permissions.includes('sessions.summary')) {
            throw new Error('sessions.usage also needs the permission "sessions.summary"')
          }
          const { id } = checks['sessions.get'](given)
          return parts().sessions.pluginSessions.usage(id)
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
