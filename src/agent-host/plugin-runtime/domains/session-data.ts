// What a plugin may read of sessions beyond `sessions.list` and `sessions.read`: one session by its
// id, and where words occur in its conversation.

import { longEnough, queryWords } from '@shared/search-fold'
import type { PluginHostParts } from '../../host/plugin-domains'
import { ID_CHARS } from '../../session-tools/limits'
import { options, text, whole } from '../args'
import type { PluginDomain } from '../call'

const QUERY_CHARS = 200
const SEARCH_DEFAULT = 20
const SEARCH_LIMIT = 100

export function sessionDataDomain(parts: () => PluginHostParts): PluginDomain {
  return {
    calls: {
      'sessions.get': {
        permission: 'sessions.summary',
        run: ({ permissions }, [given]) => {
          const id = text({ id: given }, 'id', ID_CHARS)
          const summary = parts().sessions.pluginSessions.get(id)
          if (!summary) throw new Error(`No session ${id}`)
          return parts().sessionInfos.one(summary, permissions)
        },
      },
      'sessions.search': {
        permission: 'sessions.content',
        run: (_, [input]) => {
          const o = options(input, ['id', 'text', 'limit'])
          const id = text(o, 'id', ID_CHARS)
          const query = text(o, 'text', QUERY_CHARS)
          const limit = whole(o, 'limit', 1, SEARCH_LIMIT, SEARCH_DEFAULT)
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
