import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { BotToolFields, BotToolItem } from '@shared/bot-tools'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { toggleSkillForProject } from '@shared/project-skill-view'
import type { AgentId } from '@shared/thread'
import { MarketSkillsService, skillFolder, skillsCatalogFile } from '../marketplace/skills'
import { SkillTerminalService, skillTerminalLedgerFile } from '../marketplace/skill-terminal'
import { SessionToolSets } from '../sessions/session-tool-sets'
import type { SessionRecord } from '../storage'
import { tempFolder } from '../testing/temp'
import { SessionSkills } from './session-skills'

const A = path.resolve('/work/alpha')
const B = path.resolve('/work/beta')
const platform = process.platform === 'win32' ? 'win32' : 'darwin'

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

const server = (name: string, over: Partial<MarketServer> = {}): MarketServer => ({
  id: name,
  name,
  title: name,
  source: 'manual',
  version: null,
  spec: { type: 'stdio', command: name, args: [], env: [] },
  agents: 'all',
  on: true,
  ...over,
})

const session = (agentId: AgentId, projectPath: string, over: Partial<SessionRecord> = {}) =>
  ({ id: 's', agentId, projectPath, parentId: null, origin: 'user', ...over }) as SessionRecord

const listed = (name: string): BotToolItem => ({
  kind: 'skill',
  id: `github:owner/${name}`,
  name,
  source: 'github',
})

let root: string
let library: { skills: MarketSkill[]; mcp: MarketServer[] }
let bot: BotToolFields | undefined
let service: MarketSkillsService
let terminal: SkillTerminalService
let skills: SessionSkills

beforeEach(async () => {
  root = await tempFolder('kettu-session-skills-')
  library = {
    skills: [skill('pdf', { projects: { mode: 'except', paths: [A] } }), skill('exa')],
    mcp: [server('files', { projects: { mode: 'only', paths: [A] } })],
  }
  bot = undefined
  const log = () => {}
  service = new MarketSkillsService({
    userDataPath: root,
    file: skillsCatalogFile(root, log),
    log,
    platform,
    home: root,
    settings: () => library.skills,
    agents: () => ['claude-code', 'codex', 'pi'],
    configFolder: () => null,
    codexSkills: () => Promise.resolve(null),
    kettu: () => Promise.reject(new Error('not used')),
  })
  for (const { id, name } of library.skills) {
    const folder = path.join(service.managedStoreRoot(), skillFolder(id), name)
    await mkdir(folder, { recursive: true })
    await writeFile(path.join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: x\n---\n`)
  }
  terminal = new SkillTerminalService({
    log,
    ledger: skillTerminalLedgerFile(root, log),
    platform,
    home: root,
    storeRoot: service.managedStoreRoot(),
    agents: () => ['claude-code', 'codex'],
    configFolder: () => null,
    skills: () => library.skills,
    skillDir: (item) => service.managedSkillDir(item),
  })
  await service.sync()
  skills = new SessionSkills({
    library: () => library,
    skills: service,
    terminal,
    toolSets: new SessionToolSets({
      library: () => library,
      bot: () => bot,
      botAbove: (record) => (record.bot ? (record as SessionRecord) : null),
      ready: () => '',
    }),
    stepSkills: ({ task }) => (task ? ['pdf'] : []),
  })
})

/** The names of the skills a session's agent is handed, whichever way it reads them. */
async function given(record: SessionRecord): Promise<string[]> {
  const tools = skills.read(record)
  if (tools) return tools.map((item) => item.name).sort()
  const { skillRoots = [], localPlugins = [] } = await skills.options(record, false)
  const folders = [...skillRoots, ...localPlugins.map((folder) => path.join(folder, 'skills'))]
  return (await Promise.all(folders.map((folder) => readdir(folder)))).flat().sort()
}

describe('the skills of a session', () => {
  it.each(['claude-code', 'codex', 'pi', 'gemini'] as const)(
    'leaves out for %s what its project turned off, and nothing in another one',
    async (agentId) => {
      expect(await given(session(agentId, A))).toEqual(['exa'])
      expect(await given(session(agentId, B))).toEqual(['exa', 'pdf'])
    },
  )

  it('leaves the plugin of a running session alone as the switch changes', async () => {
    const before = (await skills.options(session('claude-code', A), false)).localPlugins![0]!
    library.skills = library.skills.map((item) => toggleSkillForProject(item, A, true))
    await service.sync()
    expect(await readdir(path.join(before, 'skills'))).toEqual(['exa'])
    expect(await given(session('claude-code', A))).toEqual(['exa', 'pdf'])
  })

  it('follows the project a session belongs to while it works in another folder of it', async () => {
    const extra = session('codex', B, { projectOwner: A })
    expect(await given(extra)).toEqual(['exa'])
    const needs = { skills: ['pdf', 'exa'], mcp: ['files'] }
    expect(skills.extra('codex', needs, extra)).toEqual({ skills: ['pdf'], mcp: [] })
    expect(skills.extra('codex', needs, session('codex', B))).toEqual({
      skills: [],
      mcp: ['files'],
    })
  })

  it('carries what a Bot lists in every project, while the rest follows the project', async () => {
    const record = session('claude-code', A, { bot: { botId: 'b' } as SessionRecord['bot'] })
    bot = { ownTools: [listed('pdf')] }
    expect(await given(record)).toEqual(['exa', 'pdf'])
    bot = { ownTools: [listed('exa')] }
    expect(await given(record)).toEqual(['exa'])
  })

  it('still gives a workflow step the skill it names', async () => {
    const task = { taskId: 't', stepId: 's' } as unknown as SessionRecord['task']
    expect(await given(session('claude-code', A, { task }))).toEqual(['exa', 'pdf'])
    expect(await given(session('gemini', A, { task }))).toEqual(['exa', 'pdf'])
  })

  it("names the terminal's links to what the project turned off, and never the user's own", async () => {
    const own = path.join(root, '.agents', 'skills')
    await mkdir(own, { recursive: true })
    await mkdir(path.join(root, 'mine'))
    await symlink(path.join(root, 'mine'), path.join(own, 'pdf'), 'junction')
    await terminal.setEnabled('claude-code', true)
    await terminal.setEnabled('codex', true)
    const off = [path.join(root, '.claude', 'skills', 'pdf')]
    expect((await skills.options(session('claude-code', A), false)).skillsOff).toEqual(off)
    expect(await skills.options(session('claude-code', B), false)).not.toHaveProperty('skillsOff')
  })

  it('tells only the sessions of the project whose switch was used', () => {
    const before = library.skills
    library.skills = before.map((item) => toggleSkillForProject(item, B, false))
    expect(skills.switchedFor(session('codex', B), before)).toBe(true)
    expect(skills.switchedFor(session('codex', A), before)).toBe(false)
    library.skills = before.map((item) => ({ ...item, on: false }))
    expect(skills.switchedFor(session('codex', B), before)).toBe(false)
  })
})
