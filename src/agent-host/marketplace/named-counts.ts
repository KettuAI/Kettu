// When a server of the MCP Registry or a skill of the public catalog counts as got: a skill or a
// local server once Kettu keeps it, a remote server the first time it answers. Nothing the user
// added on their own is ever named, and an update, a new sign-in or a switch does not count.

import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { MarketCountKind } from '@shared/market-people'

interface Library {
  mcp: readonly Pick<MarketServer, 'id' | 'source' | 'spec'>[]
  skills: readonly Pick<MarketSkill, 'id' | 'source'>[]
}

export class NamedCounts {
  /** Remote servers kept since the app started that have not answered yet. */
  private readonly waiting = new Set<string>()

  constructor(
    private readonly count: (
      kind: MarketCountKind,
      name: string,
      how: 'connect' | 'install',
    ) => void,
  ) {}

  libraryChanged(previous: Library, next: Library): void {
    const had = new Set(previous.mcp.map((server) => server.id))
    const here = new Set(next.mcp.map((server) => server.id))
    for (const id of this.waiting) if (!here.has(id)) this.waiting.delete(id)
    for (const server of next.mcp) {
      if (server.source !== 'registry' || had.has(server.id)) continue
      if (server.spec.type === 'http') this.waiting.add(server.id)
      else this.count('mcp-server', server.id, 'install')
    }
    const hadSkills = new Set(previous.skills.map((skill) => skill.id))
    for (const skill of next.skills) {
      if (skill.source === 'catalog' && !hadSkills.has(skill.id)) {
        this.count('skill', skill.id, 'install')
      }
    }
  }

  /** A server answered: it is signed in, or a check listed its tools. */
  answered(serverId: string): void {
    if (this.waiting.delete(serverId)) this.count('mcp-server', serverId, 'connect')
  }
}
