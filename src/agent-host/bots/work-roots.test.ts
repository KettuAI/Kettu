// Unit tests for Bot local read/write root resolution and handoff workspace access summaries (#13521).

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Project } from '@shared/agent-host'
import { normalizeBotGrants } from '@shared/bot-grants'
import { DEFAULT_BOT_LIMITS, type Bot } from '@shared/bots'
import {
  computeBotHandoffWorkspaceAccess,
  computeBotReadRoots,
  computeBotWriteRoots,
  isGitDirectoryRoot,
  isWritableNonGitDirectory,
} from './work-roots'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function makeBot(grants: Bot['grants']): Bot {
  return {
    id: 'bot-roots-test',
    name: 'Docs Bot',
    handle: 'docs',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'omp',
    model: null,
    effort: null,
    grants: normalizeBotGrants(grants),
    limits: DEFAULT_BOT_LIMITS,
    paused: false,
    mainSessionId: null,
    createdAt: 1,
    updatedAt: 1,
  }
}

describe('Bot local work roots & non-Git project write access (#13521)', () => {
  it('includes existing non-Git projects granted via project/computer/temporary grants while excluding Git repos', async () => {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-work-roots-')))
    tempDirs.push(base)

    const nonGitProject = path.join(base, 'external-docs')
    const nonGitSub = path.join(nonGitProject, 'reports')
    const nonGitExtraFolder = path.join(base, 'shared-notes')
    const gitProject = path.join(base, 'git-repo')
    const gitSubPackage = path.join(gitProject, 'packages', 'app')
    const multiRepoWorkspace = path.join(base, 'multi-repo')
    const multiRepoChild = path.join(multiRepoWorkspace, 'service-a')
    const missingNonGit = path.join(base, 'unmounted-volume')

    await Promise.all([
      mkdir(nonGitSub, { recursive: true }),
      mkdir(nonGitExtraFolder, { recursive: true }),
      mkdir(path.join(gitProject, '.git'), { recursive: true }),
      mkdir(gitSubPackage, { recursive: true }),
      mkdir(path.join(multiRepoChild, '.git'), { recursive: true }),
    ])
    await writeFile(path.join(nonGitProject, 'image.png'), 'png')

    expect(isGitDirectoryRoot(nonGitProject)).toBe(false)
    expect(isWritableNonGitDirectory(nonGitProject)).toBe(true)
    expect(isGitDirectoryRoot(gitProject)).toBe(true)
    expect(isWritableNonGitDirectory(gitProject)).toBe(false)
    expect(isGitDirectoryRoot(gitSubPackage)).toBe(true)
    expect(isWritableNonGitDirectory(gitSubPackage)).toBe(false)
    expect(isGitDirectoryRoot(multiRepoWorkspace)).toBe(true)
    expect(isWritableNonGitDirectory(multiRepoWorkspace)).toBe(false)
    expect(isWritableNonGitDirectory(missingNonGit)).toBe(false)

    const projects: Project[] = [
      { path: nonGitProject, name: 'external-docs', missing: false, lastOpenedAt: 3 },
      { path: gitProject, name: 'git-repo', missing: false, lastOpenedAt: 2 },
      { path: multiRepoWorkspace, name: 'multi-repo', missing: false, lastOpenedAt: 1 },
    ]

    // 1. Project grant + deduplicated same-path folder grant on non-Git project includes it in writeRoots.
    const projectBot = makeBot([
      { kind: 'project', hostId: null, path: nonGitProject, level: 'full' },
      { kind: 'folder', hostId: null, path: nonGitProject, level: 'full' },
      { kind: 'project', hostId: null, path: gitProject, level: 'full' },
      { kind: 'project', hostId: null, path: multiRepoWorkspace, level: 'full' },
      { kind: 'project', hostId: null, path: missingNonGit, level: 'full' },
    ])
    // normalizeBotGrants collapses the duplicate folder grant into the project grant.
    expect(projectBot.grants.filter((g) => g.kind === 'folder')).toHaveLength(0)

    const projectWriteRoots = computeBotWriteRoots({
      bot: projectBot,
      projects,
      temporaryGrants: [],
      platform: 'darwin',
    })
    expect(projectWriteRoots).toContain(nonGitProject)
    expect(projectWriteRoots).not.toContain(gitProject)
    expect(projectWriteRoots).not.toContain(multiRepoWorkspace)
    expect(projectWriteRoots).not.toContain(missingNonGit)

    const projectReadRoots = computeBotReadRoots({
      bot: projectBot,
      projects,
      temporaryGrants: [],
      platform: 'darwin',
    })
    expect(projectReadRoots).toContain(nonGitProject)
    expect(projectReadRoots).toContain(gitProject)
    expect(projectReadRoots).toContain(multiRepoWorkspace)

    // 2. Computer-only full grant also exposes non-Git registered projects for direct write
    //    while keeping registered Git projects isolated for worktrees.
    const computerBot = makeBot([{ kind: 'computer', hostId: null, level: 'full' }])
    const computerWriteRoots = computeBotWriteRoots({
      bot: computerBot,
      projects,
      temporaryGrants: [],
      platform: 'darwin',
    })
    expect(computerWriteRoots).toContain(nonGitProject)
    expect(computerWriteRoots).not.toContain(gitProject)
    expect(computerWriteRoots).not.toContain(multiRepoWorkspace)

    // 3. Read-only grants never enter writeRoots; explicit subfolder folder grant does.
    const readOnlyBot = makeBot([
      { kind: 'project', hostId: null, path: nonGitProject, level: 'read' },
      { kind: 'folder', hostId: null, path: nonGitExtraFolder, level: 'read' },
    ])
    expect(
      computeBotWriteRoots({
        bot: readOnlyBot,
        projects,
        temporaryGrants: [],
        platform: 'darwin',
      }),
    ).toEqual([])

    // 4. Temporary grants at level >= write expose non-Git projects and extra folders, not Git repos.
    const tempWriteRoots = computeBotWriteRoots({
      bot: makeBot([]),
      projects,
      temporaryGrants: [
        {
          hostId: null,
          projectMode: 'selected_projects',
          projectPaths: [nonGitProject, gitProject],
          folderPaths: [nonGitExtraFolder],
          level: 'write',
        },
      ],
      platform: 'darwin',
    })
    expect(tempWriteRoots).toContain(nonGitProject)
    expect(tempWriteRoots).toContain(nonGitExtraFolder)
    expect(tempWriteRoots).not.toContain(gitProject)
  })

  it('summarizes handoff workspace access by separating non-Git writable directories from Git projects and capping read-only handoffs', async () => {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-handoff-access-')))
    tempDirs.push(base)
    const workspaceDir = path.join(base, 'bot-workspace')
    const nonGitProject = path.join(base, 'external-docs')
    const subFolder = path.join(nonGitProject, 'drafts')
    const gitProject = path.join(base, 'code-repo')
    await Promise.all([
      mkdir(workspaceDir, { recursive: true }),
      mkdir(subFolder, { recursive: true }),
      mkdir(path.join(gitProject, '.git'), { recursive: true }),
    ])

    const projects: Project[] = [
      { path: nonGitProject, name: 'external-docs', missing: false, lastOpenedAt: 2 },
      { path: gitProject, name: 'code-repo', missing: false, lastOpenedAt: 1 },
    ]
    const bot = makeBot([
      { kind: 'computer', hostId: null, level: 'full' },
      { kind: 'project', hostId: null, path: nonGitProject, level: 'full' },
      { kind: 'folder', hostId: null, path: subFolder, level: 'full' },
    ])

    const fullAccess = computeBotHandoffWorkspaceAccess({
      bot,
      workspaceDir,
      projects,
      level: 'full',
      platform: 'darwin',
    })
    expect(fullAccess.writableDirs).toEqual([nonGitProject, subFolder])
    expect(fullAccess.gitProjectDirs).toEqual([gitProject])
    expect(fullAccess.readOnlyDirs).toEqual([])

    const readOnlyAccess = computeBotHandoffWorkspaceAccess({
      bot,
      workspaceDir,
      projects,
      level: 'read',
      platform: 'darwin',
    })
    expect(readOnlyAccess.writableDirs).toEqual([])
    expect(readOnlyAccess.gitProjectDirs).toEqual([])
    expect(readOnlyAccess.readOnlyDirs).toEqual([nonGitProject, gitProject, subFolder])
  })
})
