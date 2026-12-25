import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'vitest'
import { tempFolder } from '../testing/temp'
import { linkedSkillsOff, ownItemsOff } from './own-items'

it("turns off the user's own skills and plugins by name, and leaves the project's on", async () => {
  const home = await tempFolder('kettu-own-items-')
  const configDir = path.join(home, '.claude')
  const cwd = path.join(home, 'project')
  await mkdir(path.join(configDir, 'skills', 'synced', 'account', 'slides'), { recursive: true })
  await mkdir(path.join(configDir, 'plugins', 'synced', 'account', 'design'), { recursive: true })
  const skills: Record<string, string[]> = {
    [path.join(configDir, 'skills')]: ['mine', 'both'],
    [path.join(home, '.agents', 'skills')]: ['shared'],
    [path.join(cwd, '.claude', 'skills')]: ['both', 'theirs'],
  }
  const off = await ownItemsOff({
    cwd,
    home,
    configDir,
    read: async (from) => ({
      values: {
        enabledPlugins: from.includes('user')
          ? { 'tools@market': true, 'team@market': true, 'dropped@market': true }
          : { 'team@market': true, 'dropped@market': false },
      },
    }),
    skillNames: async (dir) => skills[dir] ?? [],
  })
  expect(off).toEqual({
    skillOverrides: { mine: 'off', shared: 'off', 'anthropic-skills:slides': 'off' },
    enabledPlugins: {
      'tools@market': false,
      'dropped@market': false,
      'design@synced': false,
    },
  })
})

it("turns off the terminal's links by name, but never a name the project has itself", async () => {
  const cwd = path.resolve('/work/app')
  const links = ['pdf', 'both'].map((name) => path.resolve('/home/.claude/skills', name))
  const names = async (dir: string) => (dir === path.join(cwd, '.agents', 'skills') ? ['both'] : [])
  expect(await linkedSkillsOff(cwd, links, names)).toEqual({ skillOverrides: { pdf: 'off' } })
  expect(await linkedSkillsOff(cwd, links.slice(1), names)).toEqual({})
})
