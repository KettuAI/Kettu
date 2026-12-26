import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SkillMetadata } from './protocol'
import { SkillLists } from './skill-lists'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-skill-lists-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function root(name: string): Promise<string> {
  const folder = path.join(dir, name)
  await mkdir(path.join(folder, name), { recursive: true })
  await writeFile(path.join(folder, name, 'SKILL.md'), `---\nname: ${name}\n---\n`)
  return folder
}

const file = (folder: string): string => path.join(folder, path.basename(folder), 'SKILL.md')

const skill = (at: string, scope: SkillMetadata['scope']): SkillMetadata => ({
  name: path.basename(path.dirname(at)),
  description: '',
  path: at,
  enabled: true,
  scope,
})

function lists(installed: SkillMetadata[] = []) {
  const sent: string[][] = []
  const skills = new SkillLists({
    setRoots: async (roots) => void sent.push(roots),
    list: async () => installed,
    isClosed: () => false,
    log: () => {},
  })
  return { skills, sent }
}

describe('SkillLists', () => {
  it('turns off in each thread what app-server holds for the others', async () => {
    const [pdf, exa] = [await root('pdf'), await root('exa')]
    const { skills, sent } = lists()
    const first = await skills.plan('/p', { skillRoots: [pdf] })
    skills.opened('one', '/p', { skillRoots: [pdf] }, first)
    expect(first.off).toEqual([])
    const second = await skills.plan('/p', { skillRoots: [exa] })
    skills.opened('two', '/p', { skillRoots: [exa] }, second)
    expect(sent).toEqual([[pdf], [pdf, exa]])
    expect(second.off).toContain(file(pdf))
    expect(second.off).not.toContain(file(exa))
    const all = [skill(file(pdf), 'user'), skill(file(exa), 'user')]
    expect(skills.visible('one', all).map((s) => s.name)).toEqual(['pdf'])
    expect(skills.visible('two', all).map((s) => s.name)).toEqual(['exa'])
  })

  it('finds an open thread stale once another brings a new folder, and only then', async () => {
    const [pdf, step] = [await root('pdf'), await root('step')]
    const { skills } = lists()
    const open = async (id: string, skillRoots: string[]) =>
      skills.opened(id, '/p', { skillRoots }, await skills.plan('/p', { skillRoots }))
    await open('chat', [pdf])
    await open('same', [pdf])
    expect(skills.stale('chat')).toBeNull()
    await open('workflow', [pdf, step])
    expect(skills.stale('chat')?.options.skillRoots).toEqual([pdf])
    expect(skills.stale('workflow')).toBeNull()
    await open('chat', [pdf])
    expect(skills.stale('chat')).toBeNull()
  })

  it('sets newer folders of others aside while a turn starts, and brings them back', async () => {
    const [pdf, exa] = [await root('pdf'), await root('exa')]
    const { skills, sent } = lists()
    const options = { skillRoots: [pdf] }
    skills.opened('new', '/p', options, await skills.plan('/p', options), false)
    await skills.plan('/p', { skillRoots: [exa] })
    // A folder that comes while the turn starts waits for it.
    let later: Promise<unknown> | null = null
    await skills.startTurn('new', async () => {
      later = skills.plan('/p', { skillRoots: ['/step'] })
      await Promise.resolve()
      sent.push(['turn'])
    })
    await later
    expect(sent.slice(0, 4)).toEqual([[pdf], [pdf, exa], [pdf], ['turn']])
    expect(sent.at(-1)).toEqual([pdf, exa, '/step'])
    expect(skills.stale('new')?.saved).toBe(true)
  })

  it('leaves out what the user installed, but not what the project or Codex brings', async () => {
    const pdf = await root('pdf')
    const { skills } = lists([
      skill('/home/.codex/skills/mine/SKILL.md', 'user'),
      skill('/p/.agents/skills/theirs/SKILL.md', 'repo'),
      skill('/home/.codex/skills/.system/imagegen/SKILL.md', 'system'),
      skill(file(pdf), 'user'),
    ])
    const plan = await skills.plan('/p', { skillRoots: [pdf], leaveOwnOut: true })
    expect(plan.off).toEqual(['/home/.codex/skills/mine/SKILL.md'])
  })

  it("turns off a link of the terminal's that the project is not to get, wherever it leads", async () => {
    const pdf = path.join(await root('pdf'), 'pdf')
    const link = path.join(dir, 'link')
    await symlink(pdf, link, 'junction')
    const { off } = await lists().skills.plan('/p', { skillRoots: [], skillsOff: [link] })
    expect(off).toEqual([path.join(link, 'SKILL.md'), path.join(await realpath(pdf), 'SKILL.md')])
  })
})
