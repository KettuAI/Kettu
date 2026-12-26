// The skills of one project: which of the library's its sessions get, and those its own folder
// brings, which agents find by themselves and Kettu only lists.

import { isForChosenBots } from './bot-tools'
import { skillTitle, type MarketSkill } from './marketplace'
import {
  projectItemState,
  sortedForProject,
  toggledForProject,
  type ProjectItemState,
} from './project-scope'

/** One skill in a project folder's own skill folders (read-only in the project's settings). */
export interface ProjectOwnSkill {
  name: string
  description: string
  /** Its folder relative to the project's, with `/` on every platform, such as `.claude/skills/pdf`. */
  folder: string
  /** Absolute host path of that folder. */
  path: string
}

/** Result of `projects.skills`: the skills the project's own folder brings. */
export interface ProjectSkillOverview {
  skills: ProjectOwnSkill[]
}

export interface ProjectManagedSkillItem extends ProjectItemState {
  skill: MarketSkill
}

export interface ProjectSkillSummary {
  managed: ProjectManagedSkillItem[]
  own: ProjectOwnSkill[]
  /** The library's skills the project's sessions get; those of its folder are not counted. */
  activeCount: number
}

/** Turns a skill on or off for one project; one that is off for everyone is returned as it is. */
export function toggleSkillForProject(
  skill: MarketSkill,
  projectPath: string,
  enabled: boolean,
): MarketSkill {
  return toggledForProject(skill, projectPath, enabled)
}

/**
 * The sorted skills of a project. Skills only chosen Bots carry are left out, since no project
 * decides over those. For `pinnedOrder` see `sortedForProject`.
 */
export function buildProjectSkillSummary(input: {
  skills: readonly MarketSkill[]
  projectPath: string
  own?: readonly ProjectOwnSkill[]
  isPluginDisabled?: (skillId: string) => boolean
  pinnedOrder?: readonly string[]
}): ProjectSkillSummary {
  const { skills, projectPath, own = [], isPluginDisabled, pinnedOrder } = input
  const items = skills
    .filter((skill) => !isForChosenBots(skill))
    .map((skill) => ({
      skill,
      ...projectItemState(skill, projectPath, {
        pluginDisabled: isPluginDisabled?.(skill.id) ?? false,
      }),
    }))
  const managed = sortedForProject(
    items,
    ({ skill }) => ({ id: skill.id, title: skillTitle(skill) }),
    pinnedOrder,
  )
  return {
    managed,
    own: [...own].sort(
      (a, b) =>
        a.name.toLocaleLowerCase().localeCompare(b.name.toLocaleLowerCase()) ||
        a.folder.localeCompare(b.folder),
    ),
    activeCount: managed.filter((item) => item.active).length,
  }
}
