// Which skills of the library each session is handed: those of its agent, of the project it belongs
// to and of its Bot, with the ones its workflow step or slash command names.

import { carriesTool, type BotToolLibrary } from '@shared/bot-tools'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { AgentId } from '@shared/thread'
import type { CommandNeeds } from '../commands/format'
import type { SessionOptions } from '../connection'
import type { MarketSkillsService, SkillReach } from '../marketplace/skills'
import type { SkillTerminalService } from '../marketplace/skill-terminal'
import type { SessionSkill } from '../marketplace/skill-tools'
import type { CommandSession } from '../sessions/deps'
import { toolProject, type SessionToolSets } from '../sessions/session-tool-sets'
import type { SessionRecord } from '../storage'

export interface SessionSkillsDeps {
  library(): BotToolLibrary
  skills: Pick<MarketSkillsService, 'leftOut' | 'sessionOptions' | 'sessionSkills'>
  toolSets: Pick<SessionToolSets, 'carryOf'>
  terminal: Pick<SkillTerminalService, 'linked'>
  /** The skills the session's workflow step names. */
  stepSkills(record: SessionRecord): readonly string[]
}

export class SessionSkills {
  constructor(private readonly deps: SessionSkillsDeps) {}

  /** What an attach of the session passes, and the terminal's links its project is not to get. */
  async options(
    record: SessionRecord,
    kettu: boolean,
  ): Promise<Pick<SessionOptions, 'skillRoots' | 'localPlugins' | 'skillsOff'>> {
    const reach = this.reachOf(record)
    const left = this.deps.skills.leftOut(record.agentId, reach)
    const [given, skillsOff] = await Promise.all([
      this.deps.skills.sessionOptions(record.agentId, kettu, reach),
      left.length > 0 ? this.deps.terminal.linked(left) : [],
    ])
    return { ...given, ...(skillsOff.length > 0 ? { skillsOff } : {}) }
  }

  /** The skills an agent without skill folders reads with Kettu's tools; null for the others. */
  read(record: SessionRecord): SessionSkill[] | null {
    return this.deps.skills.sessionSkills(record.agentId, this.reachOf(record))
  }

  /** What a slash command or a role names that the session `of` would not get anyway. */
  extra(agentId: AgentId, needs: CommandNeeds, of?: CommandSession | null): CommandNeeds {
    const library = this.deps.library()
    const carry = this.deps.toolSets.carryOf(of)
    const { projectPath, projectOwner } = of ?? {}
    const project =
      projectPath === undefined ? undefined : toolProject({ projectPath, projectOwner })
    const missing = (kind: 'skill' | 'mcp', names: readonly string[]): string[] =>
      names.filter((name) => {
        const list: readonly (MarketSkill | MarketServer)[] =
          kind === 'skill' ? library.skills : library.mcp
        const item = list.find((kept) => kept.name === name || kept.id === name)
        if (!item) return false
        // A session that is still being made has no project here, so any choice of them counts.
        if (project === undefined && item.projects) return true
        return !carriesTool(kind, item, carry, agentId, project)
      })
    return { skills: missing('skill', needs.skills), mcp: missing('mcp', needs.mcp) }
  }

  /**
   * Whether the project switches of the library, as they changed from `before`, give the session
   * other skills. Those are the only changes an open session takes without being asked.
   */
  switchedFor(record: SessionRecord, before: readonly MarketSkill[]): boolean {
    const carry = this.deps.toolSets.carryOf(record)
    const project = toolProject(record)
    const gets = (skill: MarketSkill) => carriesTool('skill', skill, carry, record.agentId, project)
    const was = new Map(before.map((skill) => [skill.id, skill]))
    return this.deps.library().skills.some((skill) => {
      const old = was.get(skill.id)
      return !!old && gets(skill) !== gets({ ...skill, projects: old.projects })
    })
  }

  private reachOf(record: SessionRecord): SkillReach {
    return {
      step: [...this.deps.stepSkills(record), ...(record.commandTools?.skills ?? [])],
      carry: this.deps.toolSets.carryOf(record),
      project: toolProject(record),
    }
  }
}
