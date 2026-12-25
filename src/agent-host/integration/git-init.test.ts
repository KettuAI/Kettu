// Initializing a git repository in a project folder: same rights and boundaries as a commit.

import { chmod, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isDirectRemoteMethod, isOtherHostMethod } from '@shared/host-sessions'
import { HOST_METHODS_OPEN } from '@shared/plugin-exposure'
import { forbiddenToDevices } from '@shared/remote/allow-list'
import type { PortDevice } from '@shared/remote/device'
import { createGitService } from '../git'
import { startTestHost, TestPort, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const DEVICE: PortDevice = { id: 'b'.repeat(32), name: 'Paired Mac' }

const hosts: TestHost[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  for (const dir of dirs.splice(0)) {
    await chmod(dir, 0o755).catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

async function setup() {
  const started = await startTestHost({
    git: createGitService({ env: process.env, log: () => {} }),
  })
  hosts.push(started)
  const window = started.connect()
  const { path: project } = await window.request('projects.add', { path: started.project })
  return { ...started, window, project }
}

async function hasGitDir(folder: string): Promise<boolean> {
  try {
    await lstat(path.join(folder, '.git'))
    return true
  } catch {
    return false
  }
}

describe('git.init', () => {
  it('initializes a registered project folder and refuses folders outside registered projects', async () => {
    const { window, project } = await setup()
    const outside = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-init-out-')))
    dirs.push(outside)
    const nested = path.join(project, 'sub')
    await mkdir(nested)

    await expect(window.request('git.init', { projectPath: outside })).rejects.toMatchObject({
      code: 'not_found',
    })
    expect(await hasGitDir(outside)).toBe(false)

    await expect(window.request('git.init', { projectPath: nested })).rejects.toMatchObject({
      code: 'not_found',
    })
    expect(await hasGitDir(nested)).toBe(false)

    await expect(
      window.request('git.init', { projectPath: 'relative/path' }),
    ).rejects.toMatchObject({
      code: 'invalid_params',
    })

    const result = await window.request('git.init', { projectPath: project })
    expect(result.status.repo?.root).toBe(project)
    expect(result.status.head.oid).toBeNull()
    expect(result.status.head.branch).toBeTruthy()
    expect(result.status.head.branch).not.toBe('HEAD')
    expect(result.status.head.detached).toBe(false)
    expect(result.status.push).toBeNull()
    expect(await hasGitDir(project)).toBe(true)

    const status = await window.request('git.status', { projectPath: project })
    expect(status.repo?.root).toBe(project)
  })

  it('refuses a folder that is already a repository or sits inside one', async () => {
    const { window, project } = await setup()
    await window.request('git.init', { projectPath: project })

    await expect(window.request('git.init', { projectPath: project })).rejects.toMatchObject({
      code: 'git_error',
    })

    const child = path.join(project, 'packages', 'app')
    await mkdir(child, { recursive: true })
    await window.request('projects.add', { path: child })

    await expect(window.request('git.init', { projectPath: child })).rejects.toMatchObject({
      code: 'git_error',
    })
    expect(await hasGitDir(child)).toBe(false)
  })

  it('shares git.write rights with commits and fails cleanly when the folder is not writable', async () => {
    expect(HOST_METHODS_OPEN['git.write']).toContain('git.init')
    expect(HOST_METHODS_OPEN['git.read']).not.toContain('git.init')

    if (process.platform === 'win32' || process.getuid?.() === 0) return

    const { window } = await setup()
    const locked = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-init-ro-')))
    dirs.push(locked)
    await window.request('projects.add', { path: locked })
    await chmod(locked, 0o555)
    try {
      await expect(window.request('git.init', { projectPath: locked })).rejects.toMatchObject({
        code: 'git_error',
      })
      expect(await hasGitDir(locked)).toBe(false)
      const status = await window.request('git.status', { projectPath: locked })
      expect(status.repo).toBeNull()
    } finally {
      await chmod(locked, 0o755)
    }
  })

  it('works from a paired computer with the same project boundaries', async () => {
    const { host, project } = await setup()
    const outside = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-init-paired-')))
    dirs.push(outside)

    expect(isOtherHostMethod('git.init')).toBe(true)
    expect(isDirectRemoteMethod('git.init')).toBe(true)
    expect(forbiddenToDevices('git.init', { projectPath: project })).toBe(false)

    const peer = new TestPort()
    host.connect(peer, DEVICE)

    await expect(peer.request('git.init', { projectPath: outside })).rejects.toMatchObject({
      code: 'not_found',
    })
    expect(await hasGitDir(outside)).toBe(false)

    const result = await peer.request('git.init', { projectPath: project })
    expect(result.status.repo?.root).toBe(project)
    expect(await hasGitDir(project)).toBe(true)
  })
})
