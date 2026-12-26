import { describe, expect, it } from 'vitest'
import type { MarketSkill } from './marketplace'
import { buildProjectSkillSummary, toggleSkillForProject } from './project-skill-view'

const A = '/work/alpha'
const B = '/work/beta'

const skill = (name: string, over: Partial<MarketSkill> = {}): MarketSkill => ({
  id: `github:owner/${name}`,
  name,
  description: name,
  source: 'github',
  origin: 'https://github.com/owner/repo',
  version: null,
  agents: 'all',
  on: true,
  ...over,
})

describe("a project's skills", () => {
  it('changes one project alone, and is back to every project once nothing is left out', () => {
    const everywhere = skill('pdf')
    const offInA = toggleSkillForProject(everywhere, A, false)
    expect(offInA.projects).toEqual({ mode: 'except', paths: [A] })
    expect(toggleSkillForProject(offInA, A, true)).toEqual(everywhere)

    const onlyB = skill('pdf', { projects: { mode: 'only', paths: [B] } })
    const both = toggleSkillForProject(onlyB, A, true)
    expect(both.projects).toEqual({ mode: 'only', paths: [B, A] })
    expect(toggleSkillForProject(both, A, false)).toEqual(onlyB)
  })

  it('never turns on a skill that is off for everyone', () => {
    const off = skill('pdf', { on: false, projects: { mode: 'except', paths: [A] } })
    expect(toggleSkillForProject(off, A, true)).toBe(off)
  })

  it('lists the ones it gets first and then by title, or in the order they were pinned in', () => {
    const skills = [
      skill('zebra'),
      skill('left', { projects: { mode: 'only', paths: [B] } }),
      skill('apple', { projects: { mode: 'only', paths: [A] } }),
      skill('gone', { on: false }),
      skill('for-bots', { agents: [] }),
    ]
    const { managed, activeCount } = buildProjectSkillSummary({ skills, projectPath: A })
    expect(managed.map((item) => [item.skill.name, item.scope, item.canToggle])).toEqual([
      ['apple', 'only-this', true],
      ['zebra', 'global', true],
      ['left', 'disabled-project', true],
      ['gone', 'disabled-global', false],
    ])
    expect(activeCount).toBe(2)

    const pinnedOrder = managed.map((item) => item.skill.id)
    const switched = skills.map((item) =>
      item.name === 'apple' ? toggleSkillForProject(item, A, false) : item,
    )
    const after = buildProjectSkillSummary({ skills: switched, projectPath: A, pinnedOrder })
    expect(after.managed.map((item) => item.skill.id)).toEqual(pinnedOrder)
    expect(after.activeCount).toBe(1)
  })
})
