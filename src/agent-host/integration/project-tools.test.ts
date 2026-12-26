// Servers and skills set to some projects follow the project a session belongs to, also while it
// works in another folder of that project (#7795).

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { McpProjects } from '@shared/mcp-insight'
import { skillFolder } from '../marketplace/skills'
import { startTestHost } from '../testing/harness'

const server = (projects: McpProjects): MarketServer => ({
  id: 'manual:docs',
  name: 'docs',
  title: 'docs',
  source: 'manual',
  version: null,
  spec: { type: 'http', transport: 'streamable-http', url: 'http://127.0.0.1:9/docs', headers: [] },
  agents: 'all',
  on: true,
  projects,
})

const skill = (name: string, projects: McpProjects): MarketSkill => ({
  id: `github:owner/${name}`,
  name,
  description: name,
  source: 'github',
  origin: 'https://github.com/owner/repo',
  version: null,
  agents: 'all',
  on: true,
  projects,
})

it("gives a session in a project's other folder what the project gets", async () => {
  const extra = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-other-folder-')))
  onTestFinished(() => rm(extra, { recursive: true, force: true }))
  const host = await startTestHost({ fakeAs: ['gemini'] })
  onTestFinished(() => host.stop())
  const window = host.connect()
  const { path: project } = await window.request('projects.add', { path: host.project })
  await window.request('projects.update', { path: project, folders: [project, extra] })
  const inner = host.host as unknown as {
    settings: Parameters<typeof host.host.updateSettings>[0]
    marketSkills: { managedStoreRoot(): string }
  }
  const here: McpProjects = { mode: 'only', paths: [project] }
  const elsewhere: McpProjects = { mode: 'except', paths: [project] }
  const skills = [skill('pdf', here), skill('exa', elsewhere)]
  for (const { id, name } of skills) {
    const folder = path.join(inner.marketSkills.managedStoreRoot(), skillFolder(id), name)
    await mkdir(folder, { recursive: true })
    await writeFile(path.join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: x\n---\n`)
  }
  const save = async (projects: McpProjects) => {
    const settings = structuredClone(inner.settings)
    settings.marketplace.mcp = [server(projects)]
    settings.marketplace.skills = skills
    await host.host.updateSettings(settings)
  }
  await save(here)

  const { id } = await window.request('sessions.create', {
    agentId: 'gemini',
    projectPath: extra,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const servers = await window.request('sessions.mcpServers', { sessionId: id })
  expect(servers).toMatchObject([{ name: 'docs' }])
  await expect
    .poll(() =>
      window
        .thread(id)
        .session.commands.filter((command) => command.kind === 'skill')
        .map((command) => command.name),
    )
    .toEqual(['pdf'])

  await save(elsewhere)
  await window.until(() => window.thread(id).session.restartHint === true)
})
