// The pages behind an installed server's own.

import type { MarketServer } from '@shared/marketplace'

export type InsideView = 'calls' | 'logs' | 'settings'

/** Only a command server has logs: a remote one runs elsewhere. */
export function serverViews(server: MarketServer): InsideView[] {
  return server.spec.type === 'stdio' ? ['calls', 'logs', 'settings'] : ['calls', 'settings']
}
