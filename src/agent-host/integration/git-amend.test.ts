// Amending the latest commit via git.amendCommit: same rights, boundaries, and paired-computer
// rules as git.commitChanges, plus in-lock safety verification before touching any file.

import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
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

const DEVICE: PortDevice = { id: 'c'.repeat(32), name: 'Paired Mac' }
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
}

const hosts: TestHost[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
}

async function setupRepoHost() {
  const started = await startTestHost({
    git: createGitService({ env: GIT_ENV, log: () => {} }),
  })
  hosts.push(started)
  const window = started.connect()
  const { path: project } = await window.request('projects.add', { path: started.project })
  gitSync(project, 'init', '-b', 'main')
  gitSync(project, 'config', 'user.name', 'Test Author')
  gitSync(project, 'config', 'user.email', 'test@example.com')
  gitSync(project, 'config', 'commit.gpgsign', 'false')
  await writeFile(path.join(project, 'a.txt'), 'v1\n')
  gitSync(project, 'add', 'a.txt')
  gitSync(project, 'commit', '-m', 'initial commit')
  return { ...started, window, project }
}

describe('git.amendCommit', () => {
  it('enforces project boundaries, parameter validation, and amends only selected files', async () => {
    const { window, project } = await setupRepoHost()
    const outside = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-amend-out-')))
    dirs.push(outside)
    const head = gitSync(project, 'rev-parse', 'HEAD')

    await writeFile(path.join(project, 'a.txt'), 'v2\n')
    await writeFile(path.join(project, 'b.txt'), 'unselected\n')

    await expect(
      window.request('git.amendCommit', {
        projectPath: outside,
        message: 'amended',
        paths: ['a.txt'],
        expectedHead: head,
      }),
    ).rejects.toMatchObject({ code: 'not_found' })

    await expect(
      window.request('git.amendCommit', {
        projectPath: project,
        message: '   ',
        paths: ['a.txt'],
        expectedHead: head,
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    await expect(
      window.request('git.amendCommit', {
        projectPath: project,
        message: 'amended',
        paths: ['a.txt'],
        expectedHead: 'not-a-full-sha',
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    await expect(
      window.request('git.amendCommit', {
        projectPath: project,
        message: 'amended',
        paths: ['../escape.txt'],
        expectedHead: head,
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    const result = await window.request('git.amendCommit', {
      projectPath: project,
      message: 'initial commit amended',
      paths: ['a.txt'],
      expectedHead: head,
    })
    expect(result.status.head.oid).not.toBe(head)
    expect(result.status.head.pushed).toBe(false)
    expect(gitSync(project, 'log', '-1', '--format=%s')).toBe('initial commit amended')
    expect(gitSync(project, 'show', 'HEAD:a.txt')).toBe('v2')
    expect(gitSync(project, 'rev-list', '--count', 'HEAD')).toBe('1')
    expect(await readFile(path.join(project, 'b.txt'), 'utf8')).toBe('unselected\n')
    expect(gitSync(project, 'status', '--short')).toBe('?? b.txt')
  })

  it('shares git.write permissions and paired-computer boundaries with git.commitChanges', async () => {
    const { host, project } = await setupRepoHost()
    const outside = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-amend-paired-')))
    dirs.push(outside)
    const remote = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-amend-remote-')))
    dirs.push(remote)
    gitSync(remote, 'init', '--bare')
    gitSync(project, 'remote', 'add', 'origin', remote)

    expect(HOST_METHODS_OPEN['git.write']).toContain('git.amendCommit')
    expect(HOST_METHODS_OPEN['git.read']).not.toContain('git.amendCommit')
    expect(isOtherHostMethod('git.amendCommit')).toBe(true)
    expect(isDirectRemoteMethod('git.amendCommit')).toBe(true)
    expect(forbiddenToDevices('git.amendCommit', { projectPath: project })).toBe(false)

    const peer = new TestPort()
    host.connect(peer, DEVICE)
    const head1 = gitSync(project, 'rev-parse', 'HEAD')

    // Refuses outside registered project from paired device.
    await expect(
      peer.request('git.amendCommit', {
        projectPath: outside,
        message: 'amended',
        paths: ['a.txt'],
        expectedHead: head1,
      }),
    ).rejects.toMatchObject({ code: 'not_found' })

    // Succeeds from paired device while HEAD is unpushed.
    await writeFile(path.join(project, 'a.txt'), 'from-peer\n')
    const amended = await peer.request('git.amendCommit', {
      projectPath: project,
      message: 'amended from peer',
      paths: ['a.txt'],
      expectedHead: head1,
    })
    const head2 = amended.status.head.oid!
    expect(head2).not.toBe(head1)
    expect(gitSync(project, 'log', '-1', '--format=%s')).toBe('amended from peer')

    // Once pushed to origin, paired device is refused and working tree files stay untouched.
    gitSync(project, 'push', '-u', 'origin', 'main')
    await writeFile(path.join(project, 'a.txt'), 'after-push\n')
    await expect(
      peer.request('git.amendCommit', {
        projectPath: project,
        message: 'should fail',
        paths: ['a.txt'],
        expectedHead: head2,
      }),
    ).rejects.toMatchObject({ code: 'git_error' })
    expect(gitSync(project, 'rev-parse', 'HEAD')).toBe(head2)
    expect(await readFile(path.join(project, 'a.txt'), 'utf8')).toBe('after-push\n')
    expect(gitSync(project, 'status', '--short')).toBe('M a.txt')
  })
})
