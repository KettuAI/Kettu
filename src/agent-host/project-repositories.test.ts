import { execFileSync } from 'node:child_process'
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Platform } from '@shared/platform'
import { createExec } from './git/exec'
import {
  DEEP_DISCOVERY_MAX_DEPTH,
  DEEP_DISCOVERY_MAX_DIRS,
  deepDiscoverRepositories,
  discoverCodeWorkspaceSuggestions,
  discoverRepositories,
  MAX_DISCOVERED_REPOSITORIES,
  normalizeRepositoryPath,
  type DeepDiscoverProgress,
  type WatchFolder,
} from './project-repositories'
import { Projects } from './projects'
import { parseProjectsFile, type JsonFile, type ProjectsFile } from './storage'
import { tempFolder } from './testing/temp'

const PLATFORM: Platform = process.platform === 'win32' ? 'win32' : 'darwin'
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
}

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...GIT_ENV },
    encoding: 'utf8',
  })
}

async function initCommittedRepo(dir: string, file = 'init.txt'): Promise<string> {
  await mkdir(dir, { recursive: true })
  runGit(dir, 'init', '-q', '-b', 'main')
  await writeFile(path.join(dir, file), `init ${path.basename(dir)}\n`)
  runGit(dir, 'add', file)
  runGit(dir, 'commit', '-q', '-m', 'init')
  return realpath(dir)
}

function memoryFile(initial: ProjectsFile = { version: 1, projects: [] }): {
  file: JsonFile<ProjectsFile>
  current(): ProjectsFile
} {
  let state = initial
  return {
    file: {
      load: async () => state,
      save: (next: ProjectsFile) => {
        state = next
      },
      flush: async () => {},
    } as unknown as JsonFile<ProjectsFile>,
    current: () => state,
  }
}

async function makeRepo(dir: string): Promise<void> {
  await mkdir(path.join(dir, '.git'), { recursive: true })
}

async function makeGitFileRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, '.git'), 'gitdir: ../main/.git/worktrees/linked\n')
}

describe('normalizeRepositoryPath', () => {
  it('normalizes relative repository paths and rejects unsafe inputs', () => {
    expect(normalizeRepositoryPath('api')).toBe('api')
    expect(normalizeRepositoryPath('./packages/web/')).toBe('packages/web')
    expect(normalizeRepositoryPath('packages\\web\\')).toBe('packages/web')
    expect(normalizeRepositoryPath('')).toBeNull()
    expect(normalizeRepositoryPath('.')).toBeNull()
    expect(normalizeRepositoryPath('/abs/path')).toBeNull()
    expect(normalizeRepositoryPath('C:\\repo')).toBeNull()
    expect(normalizeRepositoryPath('../escape')).toBeNull()
    expect(normalizeRepositoryPath('a/../b')).toBeNull()
    expect(normalizeRepositoryPath('a\0b')).toBeNull()
  })
})

describe('discoverRepositories', () => {
  it('discovers first- and second-level git directory repos while skipping git files, dot folders, node_modules and symlinks', async () => {
    const base = await realpath(await tempFolder('kettu-discover-'))
    const project = path.join(base, 'workspace')
    const external = path.join(base, 'external-repo')
    await mkdir(project, { recursive: true })
    await makeRepo(external)

    await makeRepo(path.join(project, 'api'))
    await makeRepo(path.join(project, 'packages', 'web'))
    await makeRepo(path.join(project, 'packages', 'nested', 'too-deep'))
    await makeGitFileRepo(path.join(project, 'linked-wt'))
    await makeGitFileRepo(path.join(project, 'packages', 'submodule'))
    await makeRepo(path.join(project, '.hidden-repo'))
    await makeRepo(path.join(project, 'node_modules', 'dep-repo'))
    await symlink(external, path.join(project, 'symlink-repo'))

    const result = await discoverRepositories(project, { platform: PLATFORM })
    expect(result.inRepository).toBe(false)
    expect(result.repositories).toEqual(['api', 'packages/web'])
    expect(result.truncated).toBe(false)
    expect(result.plainFolders).toEqual([path.join(project, 'packages')])
  })

  it('excludes repositories matched by the root repository .gitignore and ignoreRepositories', async () => {
    const exec = createExec(() => process.env).exec
    const base = await realpath(await tempFolder('kettu-discover-ignore-'))
    const project = path.join(base, 'root-repo')
    await mkdir(project, { recursive: true })
    expect((await exec('git', ['init', '-q'], { cwd: project, timeoutMs: 10_000 })).code).toBe(0)
    await writeFile(path.join(project, '.gitignore'), 'vendor/\nignored-direct/\n')

    await makeRepo(path.join(project, 'vendor', 'lib'))
    await makeRepo(path.join(project, 'ignored-direct'))
    await makeRepo(path.join(project, 'apps', 'admin'))
    await makeRepo(path.join(project, 'apps', 'mobile'))

    const result = await discoverRepositories(project, {
      platform: PLATFORM,
      exec,
      ignore: ['apps/mobile'],
    })
    expect(result.inRepository).toBe(true)
    expect(result.repositories).toEqual(['apps/admin'])
    expect(result.truncated).toBe(false)
  })

  it('truncates discovered repositories at the configured limit', async () => {
    expect(MAX_DISCOVERED_REPOSITORIES).toBe(64)
    const base = await realpath(await tempFolder('kettu-discover-limit-'))
    await mkdir(base, { recursive: true })
    for (const name of ['r1', 'r2', 'r3', 'r4', 'r5']) {
      await makeRepo(path.join(base, name))
    }
    const result = await discoverRepositories(base, { platform: PLATFORM, limit: 3 })
    expect(result.repositories).toEqual(['r1', 'r2', 'r3'])
    expect(result.truncated).toBe(true)
  })

  it('discovers git submodules while skipping linked worktrees and broken submodule pointers (#6393)', async () => {
    const exec = createExec(() => ({ ...process.env, ...GIT_ENV })).exec
    const base = await realpath(await tempFolder('kettu-discover-submodules-'))
    const originA = await initCommittedRepo(path.join(base, 'origin-a'), 'a.txt')
    const originB = await initCommittedRepo(path.join(base, 'origin-b'), 'b.txt')
    const superRepo = await initCommittedRepo(path.join(base, 'super'), 'root.txt')

    runGit(superRepo, '-c', 'protocol.file.allow=always', 'submodule', 'add', originA, 'sub-a')
    runGit(
      superRepo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      originB,
      'packages/sub-b',
    )
    runGit(superRepo, 'commit', '-q', '-m', 'add submodules')

    // Uninitialized submodule mountpoint (empty directory without .git) stays a plain folder.
    await mkdir(path.join(superRepo, 'uninitialized-sub'), { recursive: true })
    // Linked worktree of the superproject placed inside it must be skipped.
    runGit(superRepo, 'worktree', 'add', '-b', 'wt/super-local', path.join(superRepo, 'super-wt'))
    // Linked worktree of a submodule placed inside the superproject must also be skipped.
    runGit(
      path.join(superRepo, 'sub-a'),
      'worktree',
      'add',
      '-b',
      'wt/sub-local',
      path.join(superRepo, 'sub-a-wt'),
    )
    // External linked worktree, broken submodule pointer, and intermediate modules dir pointer must be skipped.
    await makeGitFileRepo(path.join(superRepo, 'external-wt'))
    await mkdir(path.join(superRepo, 'broken-sub'), { recursive: true })
    await writeFile(
      path.join(superRepo, 'broken-sub', '.git'),
      'gitdir: ../.git/modules/does-not-exist\n',
    )
    await mkdir(path.join(superRepo, 'intermediate-dir-sub'), { recursive: true })
    await writeFile(
      path.join(superRepo, 'intermediate-dir-sub', '.git'),
      'gitdir: ../.git/modules/packages\n',
    )

    const result = await discoverRepositories(superRepo, { platform: PLATFORM, exec })
    expect(result.inRepository).toBe(true)
    expect(result.repositories).toEqual(['packages/sub-b', 'sub-a'])
    expect(result.plainFolders).toContain(path.join(superRepo, 'packages'))
    expect(result.plainFolders).toContain(path.join(superRepo, 'uninitialized-sub'))
    expect(result.plainFolders).not.toContain(path.join(superRepo, 'sub-a'))

    // Ignoring one submodule leaves the other discovered.
    const filtered = await discoverRepositories(superRepo, {
      platform: PLATFORM,
      exec,
      ignore: ['packages/sub-b'],
    })
    expect(filtered.repositories).toEqual(['sub-a'])

    // Opening a subdirectory inside the superproject resolves modules from the enclosing repo.
    const subDirResult = await discoverRepositories(path.join(superRepo, 'packages'), {
      platform: PLATFORM,
      exec,
    })
    expect(subDirResult.inRepository).toBe(true)
    expect(subDirResult.repositories).toEqual(['sub-b'])

    // Opening a linked worktree of the superproject with initialized submodules discovers them too.
    const superWorktree = path.join(base, 'super-external-wt')
    runGit(superRepo, 'worktree', 'add', '-b', 'wt/with-subs', superWorktree)
    runGit(superWorktree, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init')
    const wtResult = await discoverRepositories(superWorktree, { platform: PLATFORM, exec })
    expect(wtResult.inRepository).toBe(true)
    expect(wtResult.repositories).toEqual(['packages/sub-b', 'sub-a'])
  })
})

describe('Projects repository index, whitelist and rescan', () => {
  it('lists root, discovered and added folders with git status, deduplicates, and updates on watch/rescan', async () => {
    const base = await realpath(await tempFolder('kettu-projects-repos-'))
    const projectDir = path.join(base, 'workspace')
    const addedRepo = path.join(base, 'sibling-repo')
    const addedPlain = path.join(base, 'sibling-notes')
    await mkdir(projectDir, { recursive: true })
    await makeRepo(path.join(projectDir, 'api'))
    await mkdir(path.join(projectDir, 'packages'), { recursive: true })
    await makeRepo(addedRepo)
    await mkdir(addedPlain, { recursive: true })

    const watchers = new Map<string, () => void>()
    let closedCount = 0
    const watchFolder: WatchFolder = (folder, onEntries) => {
      watchers.set(folder, onEntries)
      return {
        close() {
          closedCount++
        },
      }
    }

    const store = memoryFile()
    const projects = new Projects({
      file: store.file,
      platform: PLATFORM,
      watchFolder,
      rescanDebounceMs: 10,
    })
    await projects.load()
    const created = await projects.add(projectDir)
    expect(created.repositories).toEqual([
      { path: projectDir, name: 'workspace', source: 'root', git: false },
      { path: path.join(projectDir, 'api'), name: 'api', source: 'discovered', git: true },
    ])

    const updated = await projects.update(projects.matchPrimary(projectDir), {
      folders: [projectDir, addedRepo, addedPlain, path.join(projectDir, 'api')],
    })
    // Each folder appears once: discovered api is not duplicated as added.
    expect(updated.repositories).toEqual([
      { path: projectDir, name: 'workspace', source: 'root', git: false },
      { path: path.join(projectDir, 'api'), name: 'api', source: 'discovered', git: true },
      { path: addedRepo, name: 'sibling-repo', source: 'added', git: true },
      { path: addedPlain, name: 'sibling-notes', source: 'added', git: false },
    ])

    // Ignore a discovered repository via projects.update and verify persistence.
    const ignored = await projects.update(projects.matchPrimary(projectDir), {
      ignoreRepositories: ['api'],
    })
    expect(ignored.repositories?.some((r) => r.source === 'discovered')).toBe(false)
    expect(store.current().projects[0]?.ignoreRepositories).toEqual(['api'])

    // Restore and test manual rescan after a new nested repo is created.
    await projects.update(projects.matchPrimary(projectDir), { ignoreRepositories: [] })
    await makeRepo(path.join(projectDir, 'packages', 'web'))
    const rescanned = await projects.rescan(projects.matchPrimary(projectDir))
    expect(rescanned.repositories?.map((r) => [r.path, r.source])).toContainEqual([
      path.join(projectDir, 'packages', 'web'),
      'discovered',
    ])

    // Watch notification triggers debounced rescan and notifies listeners.
    let notified = 0
    projects.onChange(() => {
      notified++
    })
    await makeRepo(path.join(projectDir, 'packages', 'cli'))
    watchers.get(path.join(projectDir, 'packages'))?.()
    await vi.waitFor(() => expect(notified).toBeGreaterThan(0), 10_000)
    const listed = await projects.listScanned()
    expect(listed[0]?.repositories?.map((r) => r.name)).toContain('cli')

    projects.dispose()
    expect(closedCount).toBeGreaterThan(0)
  })

  it('enforces open-folder security boundaries: allows discovered repo roots only', async () => {
    const exec = createExec(() => process.env).exec
    const base = await realpath(await tempFolder('kettu-whitelist-'))
    const projectDir = path.join(base, 'workspace')
    const outsideRepo = path.join(base, 'outside-repo')
    await mkdir(projectDir, { recursive: true })
    expect((await exec('git', ['init', '-q'], { cwd: projectDir, timeoutMs: 10_000 })).code).toBe(0)
    await writeFile(path.join(projectDir, '.gitignore'), 'ignored-repo/\n')

    const apiRepo = path.join(projectDir, 'api')
    const apiSub = path.join(apiRepo, 'src')
    const webRepo = path.join(projectDir, 'packages', 'web')
    const plainDir = path.join(projectDir, 'docs')
    const gitIgnoredRepo = path.join(projectDir, 'ignored-repo')
    const userIgnoredRepo = path.join(projectDir, 'muted')
    const linkedWt = path.join(projectDir, 'wt')
    const linkedOutside = path.join(projectDir, 'escape')

    await makeRepo(apiRepo)
    await mkdir(apiSub, { recursive: true })
    await makeRepo(webRepo)
    await mkdir(plainDir, { recursive: true })
    await makeRepo(gitIgnoredRepo)
    await makeRepo(userIgnoredRepo)
    await makeGitFileRepo(linkedWt)
    await makeRepo(outsideRepo)
    await symlink(outsideRepo, linkedOutside)

    const projects = new Projects({
      file: memoryFile().file,
      platform: PLATFORM,
      exec,
      watchFolder: () => ({ close() {} }),
    })
    await projects.load()
    await projects.add(projectDir)
    await projects.update(projects.matchPrimary(projectDir), { ignoreRepositories: ['muted'] })

    // Allowed: project root, first-level and second-level discovered repo roots.
    expect((await projects.matchOpen(projectDir)).path).toBe(projectDir)
    expect((await projects.matchOpen(apiRepo)).path).toBe(projectDir)
    expect((await projects.matchOpen(webRepo)).path).toBe(projectDir)

    // Refused: paths outside the project, subfolders inside a discovered repo, plain folders,
    // gitignored or user-ignored repos, linked worktrees, and symlinked repos.
    for (const denied of [
      outsideRepo,
      base,
      apiSub,
      plainDir,
      gitIgnoredRepo,
      userIgnoredRepo,
      linkedWt,
      linkedOutside,
    ]) {
      await expect(projects.matchOpen(denied)).rejects.toMatchObject({ code: 'not_found' })
    }

    // Terminal whitelist includes primary folder and discovered repo roots, excluding ignored or outside folders.
    const terminalAllowed = projects.terminalPaths()
    expect(terminalAllowed).toContain(projectDir)
    expect(terminalAllowed).toContain(apiRepo)
    expect(terminalAllowed).toContain(webRepo)
    expect(terminalAllowed).not.toContain(userIgnoredRepo)
    expect(terminalAllowed).not.toContain(outsideRepo)
    expect(terminalAllowed).not.toContain(plainDir)
    expect(terminalAllowed).not.toContain(apiSub)

    projects.dispose()
  })
})

describe('.code-workspace suggestions', () => {
  it('parses JSONC workspace files, filters external existing folders, and never auto-authorizes them', async () => {
    const base = await realpath(await tempFolder('kettu-code-ws-'))
    const projectDir = path.join(base, 'main-project')
    const nestedDir = path.join(projectDir, 'nested')
    const externalApi = path.join(base, 'sibling-api')
    const externalDocs = path.join(base, 'sibling-docs')
    const alreadyAdded = path.join(base, 'already-added')
    const otherProjectDir = path.join(base, 'other-project')
    const externalFile = path.join(base, 'notes.txt')
    await mkdir(nestedDir, { recursive: true })
    await mkdir(externalApi, { recursive: true })
    await mkdir(externalDocs, { recursive: true })
    await mkdir(alreadyAdded, { recursive: true })
    await mkdir(otherProjectDir, { recursive: true })
    await writeFile(externalFile, 'not a directory\n')

    const workspaceJsonc = `{
      // Single-line JSONC comment
      "folders": [
        { "path": "." },
        { "path": "nested" },
        { "path": "../sibling-api", "name": "Cloud API" },
        { "path": "../sibling-docs" },
        { "path": "../sibling-api" }, // duplicate should be deduplicated
        { "path": "../already-added" },
        { "path": "../other-project" },
        { "path": "../does-not-exist" },
        { "path": "../notes.txt" },
      ],
      /* Block comment with trailing comma */
      "settings": {},
    }`
    await writeFile(path.join(projectDir, 'team.code-workspace'), workspaceJsonc)

    const direct = await discoverCodeWorkspaceSuggestions(projectDir, {
      platform: PLATFORM,
      existingFolders: [alreadyAdded],
    })
    expect(direct).toEqual([
      { path: externalApi, name: 'Cloud API' },
      { path: externalDocs, name: 'sibling-docs' },
      { path: otherProjectDir, name: 'other-project' },
    ])

    // Projects integrates suggestions and ignoreRepositories on Project, another project's folder
    // among them, and never auto-authorizes suggested external folders.
    const projects = new Projects({
      file: memoryFile().file,
      platform: PLATFORM,
      watchFolder: () => ({ close() {} }),
    })
    await projects.load()
    await projects.add(otherProjectDir)
    const created = await projects.add(projectDir)
    expect(created.suggestedFolders).toEqual([
      { path: externalApi, name: 'Cloud API' },
      { path: externalDocs, name: 'sibling-docs' },
      { path: alreadyAdded, name: 'already-added' },
      { path: otherProjectDir, name: 'other-project' },
    ])
    // Suggested external folders are NOT authorized until explicitly added by the user.
    await expect(projects.matchOpen(externalApi)).rejects.toMatchObject({ code: 'not_found' })
    expect(projects.terminalPaths()).not.toContain(externalApi)

    // Once added via update, externalApi leaves suggestedFolders and enters allowed paths.
    const updated = await projects.update(projects.matchPrimary(projectDir), {
      folders: [projectDir, externalApi],
      ignoreRepositories: ['nested'],
    })
    expect(updated.ignoreRepositories).toEqual(['nested'])
    expect(updated.suggestedFolders?.map((item) => item.path)).toEqual([
      externalDocs,
      alreadyAdded,
      otherProjectDir,
    ])
    expect((await projects.matchOpen(externalApi)).path).toBe(projectDir)
    expect(projects.terminalPaths()).toContain(externalApi)
    projects.dispose()
  })
})

describe('deepDiscoverRepositories (#3434)', () => {
  it('discovers nested repos up to depth 6 while skipping depth 7, artifact dirs, dot dirs, symlinks, git files, and repos inside repos', async () => {
    expect(DEEP_DISCOVERY_MAX_DEPTH).toBe(6)
    expect(DEEP_DISCOVERY_MAX_DIRS).toBe(500)

    const base = await realpath(await tempFolder('kettu-deep-discover-'))
    const project = path.join(base, 'workspace')
    const external = path.join(base, 'external-repo')
    await mkdir(project, { recursive: true })
    await makeRepo(external)

    // Depth 1, 2, 3, and 6 should be discovered.
    await makeRepo(path.join(project, 'api'))
    await makeRepo(path.join(project, 'packages', 'web'))
    await makeRepo(path.join(project, 'packages', 'nested', 'too-deep'))
    await makeRepo(path.join(project, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6-repo'))
    // Depth 7 exceeds the depth 6 ceiling.
    await makeRepo(path.join(project, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6-plain', 'd7-repo'))
    // Nested repo inside an already discovered repo must not be descended into.
    await makeRepo(path.join(project, 'api', 'fixtures', 'nested-in-repo'))
    // Ignored artifact/dependency directories, dot directories, symlinks, and .git files.
    await makeRepo(path.join(project, 'node_modules', 'dep-repo'))
    await makeRepo(path.join(project, 'dist', 'bundle-repo'))
    await makeRepo(path.join(project, 'build', 'artifact-repo'))
    await makeRepo(path.join(project, 'target', 'rust-repo'))
    await makeRepo(path.join(project, 'vendor', 'lib-repo'))
    await makeRepo(path.join(project, 'coverage', 'cov-repo'))
    await makeRepo(path.join(project, '__pycache__', 'py-repo'))
    await makeRepo(path.join(project, 'Pods', 'ios-pod'))
    await makeRepo(path.join(project, 'DerivedData', 'xcode-repo'))
    await makeRepo(path.join(project, '.hidden', 'secret-repo'))
    await makeGitFileRepo(path.join(project, 'packages', 'nested', 'linked-wt'))
    await symlink(external, path.join(project, 'packages', 'nested', 'symlink-repo'))

    const progress: DeepDiscoverProgress[] = []
    const result = await deepDiscoverRepositories(project, {
      platform: PLATFORM,
      onProgress: (p) => progress.push(p),
    })

    expect(result.cancelled).toBe(false)
    expect(result.truncated).toBe(false)
    expect(result.repositories).toEqual([
      'api',
      'd1/d2/d3/d4/d5/d6-repo',
      'packages/nested/too-deep',
      'packages/web',
    ])
    expect(progress.length).toBeGreaterThanOrEqual(2)
    expect(progress[0]?.scannedDirs).toBe(0)
    expect(progress.at(-1)?.foundCount).toBe(4)
  })

  it('enforces maxDirs cap using breadth-first traversal and reports truncation', async () => {
    const base = await realpath(await tempFolder('kettu-deep-cap-'))
    const project = path.join(base, 'workspace')
    await mkdir(project, { recursive: true })
    // Create 12 first-level directories plus a deeper nested repo; maxDirs = 5 caps traversal.
    for (let i = 1; i <= 12; i++) {
      await mkdir(path.join(project, `dir-${String(i).padStart(2, '0')}`), { recursive: true })
    }
    await makeRepo(path.join(project, 'dir-01', 'nested', 'deep-repo'))

    const result = await deepDiscoverRepositories(project, {
      platform: PLATFORM,
      maxDirs: 5,
    })

    expect(result.cancelled).toBe(false)
    expect(result.scannedDirs).toBe(5)
    expect(result.maxDirs).toBe(5)
    expect(result.truncated).toBe(true)
  })

  it('stops promptly when cancelled via AbortSignal', async () => {
    const base = await realpath(await tempFolder('kettu-deep-cancel-'))
    const project = path.join(base, 'workspace')
    await mkdir(project, { recursive: true })
    for (let i = 0; i < 30; i++) {
      await makeRepo(path.join(project, `g-${String(i).padStart(2, '0')}`, 'sub', 'repo'))
    }

    const controller = new AbortController()
    const result = await deepDiscoverRepositories(project, {
      platform: PLATFORM,
      signal: controller.signal,
      onProgress: (p) => {
        if (p.scannedDirs > 0) controller.abort()
      },
    })

    expect(result.cancelled).toBe(true)
    expect(result.repositories).toEqual([])
    expect(result.scannedDirs).toBeLessThan(90)
  })

  it('discovers deep git submodules while skipping nested submodules inside discovered ones and linked worktrees (#6393)', async () => {
    const exec = createExec(() => ({ ...process.env, ...GIT_ENV })).exec
    const base = await realpath(await tempFolder('kettu-deep-submodules-'))
    const originInner = await initCommittedRepo(path.join(base, 'origin-inner'), 'inner.txt')
    const originOuter = await initCommittedRepo(path.join(base, 'origin-outer'), 'outer.txt')
    runGit(
      originOuter,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      originInner,
      'inner-sub',
    )
    runGit(originOuter, 'commit', '-q', '-m', 'add inner submodule')

    const originDeep = await initCommittedRepo(path.join(base, 'origin-deep'), 'deep.txt')
    const superRepo = await initCommittedRepo(path.join(base, 'super'), 'root.txt')
    runGit(
      superRepo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      originOuter,
      'sub-outer',
    )
    runGit(
      superRepo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      originDeep,
      'groups/tier1/sub-deep',
    )
    runGit(
      superRepo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '--init',
      '--recursive',
    )
    runGit(superRepo, 'commit', '-q', '-m', 'add submodules')

    // Linked worktree of a deep submodule inside the project must still be skipped.
    runGit(
      path.join(superRepo, 'groups', 'tier1', 'sub-deep'),
      'worktree',
      'add',
      '-b',
      'wt/deep-local',
      path.join(superRepo, 'groups', 'tier1', 'sub-deep-wt'),
    )

    const result = await deepDiscoverRepositories(superRepo, { platform: PLATFORM, exec })
    expect(result.inRepository).toBe(true)
    expect(result.cancelled).toBe(false)
    expect(result.repositories).toEqual(['groups/tier1/sub-deep', 'sub-outer'])
  })
})

describe('Projects deep scan, manual repository selection, persistence and boundaries (#3434)', () => {
  it('persists deep-discovered and manually added repositories across reloads without slowing default shallow scans', async () => {
    const base = await realpath(await tempFolder('kettu-deep-persist-'))
    const projectDir = path.join(base, 'workspace')
    const addedFolder = path.join(base, 'sibling-workspace')
    const outsideRepo = path.join(base, 'outside-repo')
    await mkdir(projectDir, { recursive: true })
    await mkdir(addedFolder, { recursive: true })
    await makeRepo(outsideRepo)

    const shallowRepo = path.join(projectDir, 'api')
    const deepRepo = path.join(projectDir, 'packages', 'nested', 'too-deep')
    const deepRepoSub = path.join(deepRepo, 'src')
    const veryDeepRepo = path.join(
      projectDir,
      'l1',
      'l2',
      'l3',
      'l4',
      'l5',
      'l6',
      'l7',
      'manual-only',
    )
    const plainDir = path.join(projectDir, 'packages', 'nested', 'plain')
    const symlinkEscape = path.join(projectDir, 'packages', 'escape')
    const addedDeepRepo = path.join(addedFolder, 'courses', '2026', 'lab-1')

    await makeRepo(shallowRepo)
    await makeRepo(deepRepo)
    await mkdir(deepRepoSub, { recursive: true })
    await makeRepo(veryDeepRepo)
    await mkdir(plainDir, { recursive: true })
    await symlink(outsideRepo, symlinkEscape)
    await makeRepo(addedDeepRepo)

    const store = memoryFile()
    const makeProjects = () =>
      new Projects({
        file: store.file,
        platform: PLATFORM,
        watchFolder: () => ({ close() {} }),
      })

    const projects = makeProjects()
    await projects.load()
    const created = await projects.add(projectDir)
    // Default shallow scan only finds the top 2 levels.
    expect(created.repositories?.map((r) => r.path)).toEqual([projectDir, shallowRepo])
    await expect(projects.matchOpen(deepRepo)).rejects.toMatchObject({ code: 'not_found' })

    // Run on-demand deep scan: discovers depth 3 (but not depth 8) and persists it.
    const progressEvents: number[] = []
    const deepResult = await projects.deepScan(projects.matchPrimary(projectDir), {
      scanId: 'scan-1',
      onProgress: (p) => progressEvents.push(p.scannedDirs),
    })
    expect(deepResult.cancelled).toBe(false)
    expect(deepResult.added).toEqual([deepRepo])
    expect(progressEvents.length).toBeGreaterThanOrEqual(2)
    expect(deepResult.project.repositories?.map((r) => r.path)).toContain(deepRepo)
    expect(deepResult.project.repositories?.map((r) => r.path)).not.toContain(veryDeepRepo)
    expect(store.current().projects[0]?.rememberedRepositories).toEqual([
      'packages/nested/too-deep',
    ])

    // Security boundaries allow the remembered deep repo root, never its subfolder or unremembered repos.
    expect((await projects.matchOpen(deepRepo)).path).toBe(projectDir)
    await expect(projects.matchOpen(deepRepoSub)).rejects.toMatchObject({ code: 'not_found' })
    await expect(projects.matchOpen(veryDeepRepo)).rejects.toMatchObject({ code: 'not_found' })
    expect(projects.terminalPaths()).toContain(deepRepo)
    expect(projects.terminalPaths()).not.toContain(veryDeepRepo)

    // Manually choose the depth-8 repo inside the project.
    const manual = await projects.addRepository(projects.matchPrimary(projectDir), veryDeepRepo)
    expect(manual.alreadyPresent).toBe(false)
    expect(manual.repositoryPath).toBe(veryDeepRepo)
    expect(manual.project.repositories?.map((r) => r.path)).toContain(veryDeepRepo)
    expect((await projects.matchOpen(veryDeepRepo)).path).toBe(projectDir)

    // Re-selecting an existing repo succeeds cleanly with alreadyPresent: true.
    const repeat = await projects.addRepository(projects.matchPrimary(projectDir), veryDeepRepo)
    expect(repeat.alreadyPresent).toBe(true)

    // Reject repos outside the project, symlink escapes, plain non-git folders, and repo subfolders.
    await expect(
      projects.addRepository(projects.matchPrimary(projectDir), outsideRepo),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(
      projects.addRepository(projects.matchPrimary(projectDir), symlinkEscape),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(
      projects.addRepository(projects.matchPrimary(projectDir), plainDir),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(
      projects.addRepository(projects.matchPrimary(projectDir), deepRepoSub),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // Attach an additional source folder and manually add a deep repo inside it.
    await projects.update(projects.matchPrimary(projectDir), {
      folders: [projectDir, addedFolder],
    })
    const inAdded = await projects.addRepository(projects.matchPrimary(projectDir), addedDeepRepo)
    expect(inAdded.alreadyPresent).toBe(false)
    expect(inAdded.repositoryPath).toBe(addedDeepRepo)
    expect(inAdded.project.repositories).toContainEqual({
      path: addedDeepRepo,
      name: 'lab-1',
      source: 'added',
      git: true,
    })
    expect((await projects.matchOpen(addedDeepRepo)).path).toBe(projectDir)
    expect(projects.terminalPaths()).toContain(addedDeepRepo)

    // Round-trip through parseProjectsFile and reload a fresh Projects instance.
    const parsed = parseProjectsFile(
      JSON.parse(JSON.stringify(store.current())) as Record<string, unknown>,
    )
    expect(typeof parsed).not.toBe('string')
    const persistedStore = memoryFile(parsed as ProjectsFile)
    const reloaded = new Projects({
      file: persistedStore.file,
      platform: PLATFORM,
      watchFolder: () => ({ close() {} }),
    })
    await reloaded.load()
    const listed = await reloaded.listScanned()
    expect(listed[0]?.repositories?.map((r) => r.path)).toEqual(
      expect.arrayContaining([projectDir, shallowRepo, deepRepo, veryDeepRepo, addedDeepRepo]),
    )
    expect((await reloaded.matchOpen(deepRepo)).path).toBe(projectDir)
    expect((await reloaded.matchOpen(veryDeepRepo)).path).toBe(projectDir)
    expect((await reloaded.matchOpen(addedDeepRepo)).path).toBe(projectDir)

    // Ignoring a remembered repo hides it and removes open authorization; re-selecting restores it.
    await reloaded.update(reloaded.matchPrimary(projectDir), {
      ignoreRepositories: ['packages/nested/too-deep'],
    })
    await expect(reloaded.matchOpen(deepRepo)).rejects.toMatchObject({ code: 'not_found' })
    const restored = await reloaded.addRepository(reloaded.matchPrimary(projectDir), deepRepo)
    expect(restored.project.ignoreRepositories).toBeUndefined()
    expect((await reloaded.matchOpen(deepRepo)).path).toBe(projectDir)

    // Removing the added folder immediately drops remembered repos scoped under that folder.
    await reloaded.update(reloaded.matchPrimary(projectDir), { folders: [projectDir] })
    await expect(reloaded.matchOpen(addedDeepRepo)).rejects.toMatchObject({ code: 'not_found' })
    expect(persistedStore.current().projects[0]?.rememberedRepositories).not.toContain(
      addedDeepRepo,
    )

    projects.dispose()
    reloaded.dispose()
  })

  it('supports cancelling an active project deepScan without mutating remembered repositories', async () => {
    const base = await realpath(await tempFolder('kettu-projects-cancel-'))
    const projectDir = path.join(base, 'workspace')
    await mkdir(projectDir, { recursive: true })
    for (let i = 0; i < 25; i++) {
      await makeRepo(path.join(projectDir, `group-${String(i).padStart(2, '0')}`, 'nested', 'repo'))
    }

    const store = memoryFile()
    const projects = new Projects({
      file: store.file,
      platform: PLATFORM,
      watchFolder: () => ({ close() {} }),
    })
    await projects.load()
    await projects.add(projectDir)

    const record = projects.matchPrimary(projectDir)
    let triggeredCancel = false
    const result = await projects.deepScan(record, {
      scanId: 'cancel-me',
      onProgress: (p) => {
        if (!p.done && !triggeredCancel && p.scannedDirs > 0) {
          triggeredCancel = true
          expect(projects.cancelDeepScan(record, 'wrong-id')).toEqual({ cancelled: false })
          expect(projects.cancelDeepScan(record, 'cancel-me')).toEqual({ cancelled: true })
        }
      },
    })

    expect(triggeredCancel).toBe(true)
    expect(result.cancelled).toBe(true)
    expect(result.added).toEqual([])
    expect(store.current().projects[0]?.rememberedRepositories).toBeUndefined()
    projects.dispose()
  })

  it('registers discovered git submodules on Projects, authorizes matchOpen/terminalPaths, and avoids duplicate remembered entries (#6393)', async () => {
    const exec = createExec(() => ({ ...process.env, ...GIT_ENV })).exec
    const base = await realpath(await tempFolder('kettu-projects-submodules-'))
    const originA = await initCommittedRepo(path.join(base, 'origin-a'), 'a.txt')
    const originB = await initCommittedRepo(path.join(base, 'origin-b'), 'b.txt')
    const superRepo = await initCommittedRepo(path.join(base, 'super'), 'root.txt')
    runGit(superRepo, '-c', 'protocol.file.allow=always', 'submodule', 'add', originA, 'sub-a')
    runGit(
      superRepo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      originB,
      'packages/sub-b',
    )
    runGit(superRepo, 'commit', '-q', '-m', 'add submodules')

    const subA = path.join(superRepo, 'sub-a')
    const subASrc = path.join(subA, 'src')
    const subB = path.join(superRepo, 'packages', 'sub-b')
    const localWt = path.join(superRepo, 'local-wt')
    await mkdir(subASrc, { recursive: true })
    runGit(superRepo, 'worktree', 'add', '-b', 'wt/local', localWt)

    const store = memoryFile()
    const projects = new Projects({
      file: store.file,
      platform: PLATFORM,
      exec,
      watchFolder: () => ({ close() {} }),
    })
    await projects.load()
    const created = await projects.add(superRepo)

    expect(created.repositories).toEqual([
      { path: superRepo, name: 'super', source: 'root', git: true },
      { path: subB, name: 'sub-b', source: 'discovered', git: true },
      { path: subA, name: 'sub-a', source: 'discovered', git: true },
    ])
    expect((await projects.matchOpen(subA)).path).toBe(superRepo)
    expect((await projects.matchOpen(subB)).path).toBe(superRepo)
    await expect(projects.matchOpen(subASrc)).rejects.toMatchObject({ code: 'not_found' })
    await expect(projects.matchOpen(localWt)).rejects.toMatchObject({ code: 'not_found' })

    const terminalAllowed = projects.terminalPaths()
    expect(terminalAllowed).toContain(superRepo)
    expect(terminalAllowed).toContain(subA)
    expect(terminalAllowed).toContain(subB)
    expect(terminalAllowed).not.toContain(localWt)

    // Re-selecting a shallow-discovered submodule reports alreadyPresent and does not duplicate rememberedRepositories.
    const manual = await projects.addRepository(projects.matchPrimary(superRepo), subA)
    expect(manual.alreadyPresent).toBe(true)
    expect(store.current().projects[0]?.rememberedRepositories).toBeUndefined()

    projects.dispose()
  })
})
