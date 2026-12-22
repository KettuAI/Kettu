// Who the host lets merge a pull request: the user's own window or paired device, and no other port.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PortDevice } from '@shared/remote/device'
import type { PullRequest } from '@shared/git'
import type { GitServiceApi } from '../git/api'
import { HOST_FUNCTIONS } from '../../plugin-host/host-functions'
import { startTestHost, TestPort, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const DEVICE: PortDevice = { id: 'a'.repeat(32), name: 'Phone' }

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

async function setup() {
  const merges: unknown[] = []
  const git = new Proxy({} as GitServiceApi, {
    get: (_, name) => {
      if (name === 'then') return undefined
      if (name === 'mergePullRequest') {
        return async (_path: string, request: unknown) => {
          merges.push(request)
          return { state: 'merged' } as PullRequest
        }
      }
      return name === 'dispose' ? async () => {} : () => () => {}
    },
  })
  const started = await startTestHost({ git })
  hosts.push(started)
  const params = {
    projectPath: started.project,
    url: 'https://github.com/me/app/pull/39',
    headOid: 'a'.repeat(40),
    base: 'main',
    method: 'squash' as const,
  }
  return { ...started, merges, params }
}

describe('merging a pull request', () => {
  it("is taken from the user's window and from a paired device", async () => {
    const { host, project, merges, params } = await setup()
    const window = new TestPort()
    host.connect(window, null, null, 1)
    await window.request('projects.add', { path: project })
    await expect(window.request('git.mergePullRequest', params)).resolves.toMatchObject({
      state: 'merged',
    })
    const phone = new TestPort()
    host.connect(phone, DEVICE)
    await expect(phone.request('git.mergePullRequest', params)).resolves.toMatchObject({
      state: 'merged',
    })
    expect(merges).toHaveLength(2)
  })

  it.each([
    ['a local program on the host socket', null, null],
    ["the app's own process", null, -1],
    ['the menu bar panel', ['agent.status'], 1],
  ])('is refused to %s', async (_name, events, windowId) => {
    const { host, project, merges, params } = await setup()
    const window = new TestPort()
    host.connect(window, null, null, 1)
    await window.request('projects.add', { path: project })
    const port = new TestPort()
    host.connect(port, null, events, windowId)
    await expect(port.request('git.mergePullRequest', params)).rejects.toMatchObject({
      code: 'forbidden',
    })
    expect(merges).toEqual([])
  })

  it('is no function of a plugin', () => {
    expect(Object.keys(HOST_FUNCTIONS).filter((name) => /merge/i.test(name))).toEqual([])
  })
})
