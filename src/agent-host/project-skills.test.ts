import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { projectOwnSkills } from './project-skills'
import { tempFolder } from './testing/temp'

async function skillAt(folder: string, text: string): Promise<void> {
  await mkdir(folder, { recursive: true })
  await writeFile(path.join(folder, 'SKILL.md'), text)
}

const LINK = process.platform === 'win32' ? 'junction' : 'dir'

describe("a project's own skills", () => {
  it('lists each once, by its name, with where it is', async () => {
    const root = await tempFolder('kettu-project-skills-')
    const project = path.join(root, 'app')
    const skills = path.join(project, '.agents', 'skills')
    await skillAt(path.join(skills, 'pdf'), '---\nname: PDF tools\ndescription: Reads\n---\n')
    await skillAt(path.join(skills, 'group', 'deploy'), 'No frontmatter.')
    await skillAt(path.join(skills, 'pdf', 'inner'), '---\nname: inner\n---\n')
    await mkdir(path.join(project, '.claude'), { recursive: true })
    await symlink(skills, path.join(project, '.claude', 'skills'), LINK)
    const claude = path.join(project, '.claude', 'skills')
    expect(await projectOwnSkills(project, root)).toEqual([
      {
        name: 'deploy',
        description: '',
        folder: '.claude/skills/group/deploy',
        path: path.join(claude, 'group', 'deploy'),
      },
      {
        name: 'PDF tools',
        description: 'Reads',
        folder: '.claude/skills/pdf',
        path: path.join(claude, 'pdf'),
      },
    ])
  })

  it('reads nothing outside the project, and none of the user’s own skills', async () => {
    const root = await tempFolder('kettu-project-skills-')
    const project = path.join(root, 'app')
    const outside = path.join(root, 'secret')
    await skillAt(outside, '---\nname: secret\n---\n')
    await mkdir(path.join(project, '.claude', 'skills', 'file'), { recursive: true })
    await symlink(outside, path.join(project, '.claude', 'skills', 'folder'), LINK)
    await symlink(root, path.join(project, '.agents'), LINK)
    await skillAt(path.join(root, 'skills', 'mine'), '---\nname: mine\n---\n')
    if (process.platform !== 'win32') {
      await symlink(
        path.join(outside, 'SKILL.md'),
        path.join(project, '.claude', 'skills', 'file', 'SKILL.md'),
      )
    }
    expect(await projectOwnSkills(project, root)).toEqual([])

    await skillAt(path.join(root, '.claude', 'skills', 'mine'), '---\nname: mine\n---\n')
    expect(await projectOwnSkills(root, root)).toEqual([])
    expect(await projectOwnSkills(path.join(root, 'gone'), root)).toEqual([])
  })

  it('stops at 200 skills, and cuts a long name and description', async () => {
    const root = await tempFolder('kettu-project-skills-')
    const project = path.join(root, 'app')
    const long = `---\nname: ${'n'.repeat(500)}\ndescription: ${'d'.repeat(5000)}\n---\n`
    await Promise.all(
      Array.from({ length: 210 }, (_, index) =>
        skillAt(path.join(project, '.claude', 'skills', `s${index}`), long),
      ),
    )
    const listed = await projectOwnSkills(project, root)
    expect(listed).toHaveLength(200)
    expect(listed[0]!.name).toHaveLength(128)
    expect(listed[0]!.description).toHaveLength(1024)
  })
})
