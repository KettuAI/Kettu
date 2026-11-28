import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { createExec } from './git/exec'
import {
  discoverCodeWorkspaceSuggestions,
  discoverRepositories,
  MAX_DISCOVERED_REPOSITORIES,
  normalizeRepositoryPath,
  type WatchFolder,
} from './project-repositories'
import { Projects } from './projects'
import type { JsonFile, ProjectsFile } from './storage'
import { tempFolder } from './testing/temp'

const PLATFORM: Platform = process.platform === 'win32' ? 'win32' : 'darwin'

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
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(notified).toBeGreaterThan(0)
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

    // Projects integrates suggestions and ignoreRepositories on Project, filtering out other projects' folders
    // and never auto-authorizing suggested external folders.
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
    expect(updated.suggestedFolders?.map((item) => item.path)).toEqual([externalDocs, alreadyAdded])
    expect((await projects.matchOpen(externalApi)).path).toBe(projectDir)
    expect(projects.terminalPaths()).toContain(externalApi)
    projects.dispose()
  })
})
