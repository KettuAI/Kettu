import { execFileSync } from 'node:child_process'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createExec } from '../git/exec'
import { parseSessionsFile, type SessionsFile, type WorktreeRecord } from '../storage'
import { agentCopiesOf } from './agent-copies'
import type { WorktreeGit } from './api'
import { createWorktreeGit } from './git'
import { WorktreeManager } from './manager'
import { countContainerExtraFiles, sharePlainProjectEntries } from './task-folder'

const posix = process.platform !== 'win32'
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_NOSYSTEM: '1',
}

let dir: string
let project: string
let repos: string[]
let worktrees: WorktreeGit

const put = async (file: string, text: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, text)
}
const read = (...parts: string[]): Promise<string> => readFile(path.join(...parts), 'utf8')
const isLink = async (...parts: string[]): Promise<boolean> =>
  (await lstat(path.join(...parts))).isSymbolicLink()

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-agent-copies-')))
  project = path.join(dir, 'shop')
  await put(path.join(project, 'AGENTS.md'), 'guide')
  await put(path.join(project, '.agents', 'rules', 'r.md'), 'rule')
  await put(path.join(project, '.agents', 'skills', 's', 'SKILL.md'), 'skill')
  await put(path.join(project, '.claude', 'skills', 'c', 'SKILL.md'), 'claude')
  repos = ['web', 'api'].map((name) => path.join(project, name))
  for (const repo of repos) {
    await put(path.join(repo, 'init.txt'), 'x')
    for (const args of [
      ['init', '-q', '-b', 'main'],
      ['add', '.'],
      ['commit', '-q', '-m', 'x'],
    ]) {
      execFileSync('git', args, { cwd: repo, env: ENV })
    }
  }
  worktrees = createWorktreeGit({
    exec: createExec(() => ENV).exec,
    platform: process.platform as 'linux',
    homeDir: path.join(dir, 'home'),
  })
})

afterEach(() => rm(dir, { recursive: true, force: true }))

const create = (projectPath = project): Promise<WorktreeRecord> =>
  worktrees.create({
    projectPath,
    projectRoot: project,
    projectRepositories: repos,
    root: null,
    template: 'kettu/{slug}',
    text: 'copies',
  })

const lost = async (record: WorktreeRecord, projectPath = project): Promise<number> =>
  (await worktrees.inspect(projectPath, record)).uncommitted

describe.runIf(posix)('.agents in a worktree of several repositories', () => {
  it('is copied, and the folders of other agents stay links', async () => {
    const record = await create()
    expect(await isLink(record.path, '.agents')).toBe(false)
    expect(await read(record.path, '.agents', 'rules', 'r.md')).toBe('rule')
    expect(await read(record.path, '.agents', 'skills', 's', 'SKILL.md')).toBe('skill')
    expect(await isLink(record.path, '.claude')).toBe(true)
    expect(await isLink(record.path, 'AGENTS.md')).toBe(true)
    expect(await lost(record)).toBe(0)

    await writeFile(path.join(record.path, '.agents', 'rules', 'r.md'), 'mine')
    expect(await read(project, '.agents', 'rules', 'r.md')).toBe('rule')
  })

  it('counts only what was changed or added in the copy as lost', async () => {
    const record = await create()
    await writeFile(path.join(record.path, '.agents', 'rules', 'r.md'), 'mine')
    expect(await lost(record)).toBe(1)
    await put(path.join(record.path, '.agents', 'rules', 'new.md'), 'new')
    const seen = await worktrees.inspect(project, record)
    expect(seen.uncommitted).toBe(2)
    await expect(
      worktrees.remove(project, record, { branch: 'keep', expected: seen }),
    ).rejects.toMatchObject({ code: 'conflict' })
    await worktrees.remove(project, record, { branch: 'keep', expected: seen, confirmed: true })
    expect(await read(project, '.agents', 'rules', 'r.md')).toBe('rule')
  })

  it('stays as it is when the project changes, which loses nothing', async () => {
    const record = await create()
    await writeFile(path.join(project, '.agents', 'rules', 'r.md'), 'newer')
    await rm(path.join(project, '.agents', 'skills'), { recursive: true })
    expect(await read(record.path, '.agents', 'rules', 'r.md')).toBe('rule')
    expect(await lost(record)).toBe(0)
    // A record from the disk still knows.
    const file = parseSessionsFile(
      JSON.parse(
        JSON.stringify({
          sessions: [
            {
              id: 's',
              agentId: 'antigravity',
              acpSessionId: 'a',
              projectPath: project,
              title: null,
              createdAt: 1,
              updatedAt: 1,
              lastViewedAt: null,
              parentId: null,
              origin: 'user',
              description: null,
              branch: null,
              worktree: record,
            },
          ],
        }),
      ) as Record<string, unknown>,
    ) as SessionsFile
    expect(await lost(file.sessions[0]!.worktree!)).toBe(0)

    const next = await create()
    expect(await read(next.path, '.agents', 'rules', 'r.md')).toBe('newer')
  })

  it('loses nothing for a session that works in one of the repositories either', async () => {
    const record = await create(repos[0])
    expect(await read(record.path, '.agents', 'rules', 'r.md')).toBe('rule')
    expect(await lost(record, repos[0])).toBe(0)
  })

  it('is copied anew with a worktree that is made again, and noted in its record', async () => {
    const record = await create(repos[0])
    await worktrees.remove(repos[0]!, record, {
      branch: 'keep',
      expected: await worktrees.inspect(repos[0]!, record),
    })
    await writeFile(path.join(project, '.agents', 'rules', 'r.md'), 'newer')
    const manager = new WorktreeManager({
      git: worktrees,
      platform: process.platform as 'linux',
      settings: () => ({ branchTemplate: 'x', copy: [], setup: null, waitForSetup: false }),
      root: () => null,
      env: async () => ENV,
      log: () => {},
      projectRepositories: async () => ({ projectRoot: project, repositories: repos }),
    })
    await manager.recreate(repos[0]!, record)
    expect(await read(record.path, '.agents', 'rules', 'r.md')).toBe('newer')
    await writeFile(path.join(project, '.agents', 'rules', 'r.md'), 'newest')
    expect(await lost(record, repos[0])).toBe(0)
  })

  it('leaves a worktree from before as it is', async () => {
    const record = await create()
    const agents = path.join(record.path, '.agents')
    await rm(agents, { recursive: true })
    await symlink(path.join(project, '.agents'), agents)
    delete record.agentCopies
    await worktrees.recreate(project, record, { projectRoot: project, projectRepositories: repos })
    expect(await isLink(agents)).toBe(true)
    expect(await lost(record)).toBe(0)
  })

  it('is a link when it is over a limit or leads out of the project', async () => {
    const share = async (sourceDir: string, name: string, maxFiles?: number) => {
      const targetDir = path.join(dir, name)
      const result = await sharePlainProjectEntries({
        sourceDir,
        targetDir,
        repositoryRoots: [],
        platform: process.platform as 'linux',
        agentDirCopyLimits: maxFiles === undefined ? {} : { maxFiles },
      })
      expect(result.agentCopies).toEqual([])
      expect(await isLink(targetDir, '.agents')).toBe(true)
      expect(
        await countContainerExtraFiles({
          containerRoot: targetDir,
          repositoryPaths: [],
          platform: process.platform as 'linux',
        }),
      ).toBe(0)
    }
    await share(project, 'over', 1)
    const other = path.join(dir, 'other')
    await mkdir(other)
    await symlink(path.join(project, '.agents'), path.join(other, '.agents'))
    await share(other, 'outside')
  })

  it('keeps links that lead out of the project, and what a file may do', async () => {
    const shared = path.join(dir, 'shared-skill')
    await put(path.join(shared, 'SKILL.md'), 'shared')
    await symlink('../../../shared-skill', path.join(project, '.agents', 'skills', 'shared'))
    const script = path.join(project, '.agents', 'skills', 's', 'run.sh')
    await put(script, '#!/bin/sh')
    await chmod(script, 0o755)

    const record = await create()
    const link = path.join(record.path, '.agents', 'skills', 'shared')
    expect(await readlink(link)).toBe(shared)
    expect(await read(link, 'SKILL.md')).toBe('shared')
    const copied = await stat(path.join(record.path, '.agents', 'skills', 's', 'run.sh'))
    expect(copied.mode & 0o777).toBe(0o755)
    expect(await lost(record)).toBe(0)
    await worktrees.remove(project, record, {
      branch: 'keep',
      expected: await worktrees.inspect(project, record),
    })
    expect(await read(shared, 'SKILL.md')).toBe('shared')
  })
})

it('passes over stored copies that do not read', () => {
  const good = { path: '/w/.agents', source: '/p/.agents', digest: 'd' }
  expect(agentCopiesOf([good, null, 3, { ...good, digest: 1 }])).toEqual({ agentCopies: [good] })
  expect(agentCopiesOf([{}])).toEqual({})
  expect(agentCopiesOf('x')).toEqual({})
})
