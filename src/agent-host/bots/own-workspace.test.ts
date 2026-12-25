// Which folders are a Bot's own, and which of those listed as projects leave the sidebar.

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { Projects } from '../projects'
import type { ProjectRecord, SessionRecord } from '../storage'
import { projectsFile } from '../storage'
import {
  dropAddedWorkspaces,
  isInBotWorkspace,
  isInBotsRoot,
  resolveBotWorkspaceRoots,
} from './own-workspace'

const PLATFORM = process.platform as Platform
const ADDED = 1_700_000_000_000

let dir: string
beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-own-workspace-')))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const workspaceOf = (bot: string) => path.join(dir, 'bots', bot, 'workspace')

it('knows a folder of a Bot from any other', async () => {
  await mkdir(workspaceOf('bot-a'), { recursive: true })
  const at = (folder: string) => isInBotWorkspace(folder, { userDataPath: dir, platform: PLATFORM })
  expect(await at(workspaceOf('bot-a'))).toBe(true)
  expect(await at(path.join(workspaceOf('bot-a'), 'notes'))).toBe(true)
  expect(await at(path.join(dir, 'bots', 'bot-a'))).toBe(false)
  expect(await at(path.join(dir, 'bots', 'bot-a', 'workspace-2'))).toBe(false)
  expect(await at(path.join(dir, 'workspace'))).toBe(false)
  expect(await isInBotWorkspace(workspaceOf('bot-a'), { platform: PLATFORM })).toBe(false)

  const roots = await resolveBotWorkspaceRoots(dir, PLATFORM)
  expect(roots.length).toBeGreaterThan(0)
  expect(roots.some((root) => isInBotsRoot(workspaceOf('bot-a'), root, PLATFORM))).toBe(true)
  expect(roots.some((root) => isInBotsRoot(path.join(dir, 'workspace'), root, PLATFORM))).toBe(
    false,
  )
})

describe('the folders listed by mistake', () => {
  const work = (bot: string) =>
    ({
      id: `work-${bot}`,
      projectPath: workspaceOf(bot),
      parentId: null,
      origin: 'bot_work',
      createdAt: ADDED - 5_000,
      bot: { botId: bot, role: 'work', homeHostId: null },
    }) as unknown as SessionRecord
  const child = (bot: string, changes: Partial<SessionRecord> = {}) =>
    ({
      id: `child-${bot}`,
      projectPath: workspaceOf(bot),
      parentId: `work-${bot}`,
      startedBy: `work-${bot}`,
      origin: 'user',
      createdAt: ADDED + 200,
      ...changes,
    }) as unknown as SessionRecord

  async function left(
    listed: (Partial<ProjectRecord> & { path: string })[],
    sessions: SessionRecord[],
  ): Promise<string[]> {
    for (const item of listed) await mkdir(item.path, { recursive: true })
    const file = projectsFile(dir, () => {})
    file.save({
      version: 1,
      projects: listed.map((item) => ({
        name: path.basename(item.path),
        addedAt: ADDED,
        lastOpenedAt: ADDED,
        ...item,
      })),
    })
    await file.flush()
    return sorted(sessions)
  }

  /** One start of the app: the projects it lists. */
  async function sorted(sessions: SessionRecord[], add?: string): Promise<string[]> {
    const projects = new Projects({ file: projectsFile(dir, () => {}), platform: PLATFORM })
    await projects.load()
    await dropAddedWorkspaces(projects, { allRecords: () => sessions }, dir, PLATFORM)
    if (add) await projects.add(add)
    await projects.flush()
    return projects.known().map((item) => item.path)
  }

  it('go, and nothing else does', async () => {
    const app = path.join(dir, 'app')
    const lookalike = path.join(dir, 'code', 'bots', 'bot-a', 'workspace')
    const paths = [workspaceOf('bot-a'), app, lookalike, path.join(workspaceOf('bot-a'), 'site')]
    const started = paths.map((projectPath, n) => child('bot-a', { id: `child-${n}`, projectPath }))
    expect(
      await left(
        paths.map((item) => ({ path: item })),
        [work('bot-a'), ...started],
      ),
    ).toEqual(paths.slice(1))
  })

  it('stay when the user added or uses them', async () => {
    const at = (bot: string, changes: Partial<ProjectRecord> = {}) => ({
      path: workspaceOf(bot),
      ...changes,
    })
    const own = { startedBy: undefined, parentId: null }
    const listed = [
      // Added long before anything was started there, or with nothing that shows who added it.
      at('early', { addedAt: ADDED - 3_600_000 }),
      at('unknown'),
      at('named', { name: 'Mine', customName: true }),
      at('pinned', { pinnedAt: ADDED + 9 }),
      at('worked'),
      at('user-started'),
    ]
    const sessions = [
      ...['early', 'named', 'pinned', 'worked'].flatMap((bot) => [work(bot), child(bot)]),
      child('worked', { ...own, id: 'own-worked', createdAt: ADDED + 90_000 }),
      child('user-started', { ...own, id: 'own-start', createdAt: ADDED - 9 }),
      child('user-started', { startedBy: 'own-start', parentId: 'own-start' }),
    ]
    expect(await left(listed, sessions)).toEqual(listed.map((item) => item.path))
  })

  it('are looked for once, so one the user adds later stays', async () => {
    const folder = workspaceOf('bot-a')
    const sessions = [work('bot-a'), child('bot-a')]
    expect(await left([{ path: folder }], sessions)).toEqual([])
    expect(await sorted(sessions, folder)).toEqual([folder])
    const again = [...sessions, child('bot-a', { id: 'later', createdAt: Date.now() + 100 })]
    expect(await sorted(again)).toEqual([folder])
  })
})
