// Who the host lets merge a pull request, answer/resolve its discussions or comment on an issue or
// pull request: the user's own window or paired device, and no other port.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PortDevice } from '@shared/remote/device'
import type { PullRequest } from '@shared/git'
import type { PullRequestDiscussionComment } from '@shared/git-discussions'
import { isOtherHostMethod } from '@shared/host-sessions'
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
  const discussionWrites: unknown[] = []
  const git = new Proxy({} as GitServiceApi, {
    get: (_, name) => {
      if (name === 'then') return undefined
      if (name === 'mergePullRequest') {
        return async (_path: string, request: unknown) => {
          merges.push(request)
          return { state: 'merged' } as PullRequest
        }
      }
      if (name === 'replyPullRequestDiscussion') {
        return async (_path: string, request: unknown) => {
          discussionWrites.push({ kind: 'reply', request })
          return {
            id: 'c1',
            author: null,
            body: 'ok',
            createdAt: 1,
            url: null,
          } satisfies PullRequestDiscussionComment
        }
      }
      if (name === 'commentOnReference') {
        return async (url: string, body: string) => {
          discussionWrites.push({ kind: 'comment', url, body })
          return { kind: 'comment', id: 'IC_1', author: null, body, createdAt: 1, url: null }
        }
      }
      if (name === 'replyToReferenceThread') {
        return async (url: string, threadId: string, body: string) => {
          discussionWrites.push({ kind: 'thread-reply', url, threadId, body })
          return {
            id: 'PRRC_1',
            author: null,
            body,
            createdAt: 1,
            url: null,
          } satisfies PullRequestDiscussionComment
        }
      }
      if (name === 'resolvePullRequestDiscussion') {
        return async (_path: string, request: unknown) => {
          discussionWrites.push({ kind: 'resolve', request })
          return { id: 't1', resolved: true }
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
  const replyParams = {
    projectPath: started.project,
    url: 'https://github.com/me/app/pull/39',
    threadId: 'PRRT_1',
    body: 'Done.',
  }
  const resolveParams = {
    projectPath: started.project,
    url: 'https://github.com/me/app/pull/39',
    threadId: 'PRRT_1',
    resolved: true,
  }
  return { ...started, merges, discussionWrites, params, replyParams, resolveParams }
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

describe('answering and resolving PR discussions', () => {
  it("is taken from the user's window and from a paired device, with paired-computer rights matching PR creation", async () => {
    expect(isOtherHostMethod('git.pullRequestDiscussions')).toBe(true)
    expect(isOtherHostMethod('git.replyPullRequestDiscussion')).toBe(true)
    expect(isOtherHostMethod('git.resolvePullRequestDiscussion')).toBe(true)

    const { host, project, discussionWrites, replyParams, resolveParams } = await setup()
    const window = new TestPort()
    host.connect(window, null, null, 1)
    await window.request('projects.add', { path: project })
    await expect(
      window.request('git.replyPullRequestDiscussion', replyParams),
    ).resolves.toMatchObject({ id: 'c1' })
    await expect(
      window.request('git.resolvePullRequestDiscussion', resolveParams),
    ).resolves.toEqual({ id: 't1', resolved: true })

    const phone = new TestPort()
    host.connect(phone, DEVICE)
    await expect(
      phone.request('git.replyPullRequestDiscussion', replyParams),
    ).resolves.toMatchObject({ id: 'c1' })
    await expect(phone.request('git.resolvePullRequestDiscussion', resolveParams)).resolves.toEqual(
      { id: 't1', resolved: true },
    )
    expect(discussionWrites).toHaveLength(4)
  })

  it.each([
    ['a local program on the host socket', null, null],
    ["the app's own process", null, -1],
    ['the menu bar panel', ['agent.status'], 1],
  ])('refuses discussion writes from %s', async (_name, events, windowId) => {
    const { host, project, discussionWrites, replyParams, resolveParams } = await setup()
    const window = new TestPort()
    host.connect(window, null, null, 1)
    await window.request('projects.add', { path: project })
    const port = new TestPort()
    host.connect(port, null, events, windowId)
    await expect(port.request('git.replyPullRequestDiscussion', replyParams)).rejects.toMatchObject(
      { code: 'forbidden' },
    )
    await expect(
      port.request('git.resolvePullRequestDiscussion', resolveParams),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(discussionWrites).toEqual([])
  })

  it('is no function of a plugin', () => {
    expect(Object.keys(HOST_FUNCTIONS).filter((name) => /discussion/i.test(name))).toEqual([])
  })
})

describe('commenting on an issue or pull request', () => {
  const comment = {
    url: 'https://github.com/other/lib/issues/7',
    body: 'Same here.',
    account: 'me',
  }

  it("is taken from the user's window and from a paired device", async () => {
    expect(isOtherHostMethod('git.referenceThread')).toBe(true)
    expect(isOtherHostMethod('git.commentOnReference')).toBe(true)
    const { host, discussionWrites } = await setup()
    const window = new TestPort()
    host.connect(window, null, null, 1)
    await expect(window.request('git.commentOnReference', comment)).resolves.toMatchObject({
      id: 'IC_1',
      body: 'Same here.',
    })
    const phone = new TestPort()
    host.connect(phone, DEVICE)
    await expect(phone.request('git.commentOnReference', comment)).resolves.toMatchObject({
      id: 'IC_1',
    })
    expect(discussionWrites).toHaveLength(2)
  })

  it.each([
    ['a local program on the host socket', null, null],
    ["the app's own process", null, -1],
    ['the menu bar panel', ['agent.status'], 1],
  ])('is refused to %s', async (_name, events, windowId) => {
    const { host, discussionWrites } = await setup()
    const port = new TestPort()
    host.connect(port, null, events, windowId)
    await expect(port.request('git.commentOnReference', comment)).rejects.toMatchObject({
      code: 'forbidden',
    })
    expect(discussionWrites).toEqual([])
  })

  it('is no function of a plugin', () => {
    expect(Object.keys(HOST_FUNCTIONS).filter((name) => /comment/i.test(name))).toEqual([])
  })
})

describe("replying to a review thread from a pull request's tab", () => {
  const reply = {
    url: 'https://github.com/other/lib/pull/7',
    threadId: 'PRRT_kwDOAbc',
    body: 'On it.',
    account: 'me',
  }

  it("is taken from the user's window and from a paired device", async () => {
    expect(isOtherHostMethod('git.replyToReferenceThread')).toBe(true)
    const { host, discussionWrites } = await setup()
    const window = new TestPort()
    host.connect(window, null, null, 1)
    await expect(window.request('git.replyToReferenceThread', reply)).resolves.toMatchObject({
      id: 'PRRC_1',
    })
    const phone = new TestPort()
    host.connect(phone, DEVICE)
    await expect(phone.request('git.replyToReferenceThread', reply)).resolves.toMatchObject({
      id: 'PRRC_1',
    })
    expect(discussionWrites).toHaveLength(2)
  })

  it.each([
    ['a local program on the host socket', null, null],
    ["the app's own process", null, -1],
    ['the menu bar panel', ['agent.status'], 1],
  ])('is refused to %s', async (_name, events, windowId) => {
    const { host, discussionWrites } = await setup()
    const port = new TestPort()
    host.connect(port, null, events, windowId)
    await expect(port.request('git.replyToReferenceThread', reply)).rejects.toMatchObject({
      code: 'forbidden',
    })
    expect(discussionWrites).toEqual([])
  })

  it('is no function of a plugin', () => {
    expect(Object.keys(HOST_FUNCTIONS).filter((name) => /reply|thread/i.test(name))).toEqual([])
  })
})
