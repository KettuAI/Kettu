import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Projects } from './projects'
import type { JsonFile, ProjectsFile } from './storage'

function memoryFile(initial: ProjectsFile = { version: 1, projects: [] }): JsonFile<ProjectsFile> {
  let state = initial
  return {
    load: async () => state,
    save: (next: ProjectsFile) => {
      state = next
    },
    flush: async () => {},
  } as unknown as JsonFile<ProjectsFile>
}

describe('Projects.resolveDirectory', () => {
  let base: string
  let projectDir: string

  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-projects-')))
    projectDir = path.join(base, 'repo')
    await mkdir(projectDir)
  })

  afterEach(() => rm(base, { recursive: true, force: true }))

  it('coalesces identical in-flight resolveDirectory bursts and re-checks on subsequent calls (#7136)', async () => {
    let realpathCalls = 0
    let isDirCalls = 0
    let releaseRealpath!: () => void
    let gate = new Promise<void>((resolve) => {
      releaseRealpath = resolve
    })

    const projects = new Projects({
      file: memoryFile(),
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      realpath: async (value) => {
        realpathCalls++
        await gate
        return realpath(value)
      },
      isDirectory: async () => {
        isDirCalls++
        return true
      },
    })

    // Fire 10 concurrent resolutions for the same project folder (e.g. during a media.open burst).
    const burst = Array.from({ length: 10 }, () => projects.resolveDirectory(projectDir))
    releaseRealpath()
    const resolved = await Promise.all(burst)

    expect(resolved.every((dir) => dir === projectDir)).toBe(true)
    expect(realpathCalls).toBe(1)
    expect(isDirCalls).toBe(1)

    // A later sequential call after the burst settles re-checks the filesystem freshly.
    gate = Promise.resolve()
    expect(await projects.resolveDirectory(projectDir)).toBe(projectDir)
    expect(realpathCalls).toBe(2)
    expect(isDirCalls).toBe(2)
  })

  it('enforces checkFolder when adding a new project or appending a new folder (#6564)', async () => {
    const blockedDir = path.join(base, 'direct-scratch')
    const extraDir = path.join(base, 'other-ok')
    await mkdir(blockedDir)
    await mkdir(extraDir)

    const projects = new Projects({
      file: memoryFile(),
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      checkFolder: (canonical) => {
        if (canonical === blockedDir) throw new Error('conflicts with direct scratch')
      },
    })
    await projects.load()

    await expect(projects.add(blockedDir)).rejects.toThrow(/conflicts with direct scratch/)
    await projects.add(projectDir)
    const record = projects.matchPrimary(projectDir)
    await expect(projects.update(record, { folders: [projectDir, blockedDir] })).rejects.toThrow(
      /conflicts with direct scratch/,
    )
    await expect(
      projects.update(record, { folders: [projectDir, extraDir] }),
    ).resolves.toMatchObject({ path: projectDir })
  })
})
