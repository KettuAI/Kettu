// 端到端集成测试：验证 start_session 续用已有 Git linked worktree 时保留逻辑项目归属、
// 不意外新增项目、正确绑定工作目录与分支、保留未提交改动，以及冲突/失效/跨机边界（#4259）。

import { execFileSync } from 'node:child_process'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent, HostMethod, HostParams } from '@shared/agent-host'
import type { HostBridgeCall } from '@shared/host-dispatch'
import type { FromPort } from '@shared/port-rpc'
import type { HostStatus } from '@shared/remote/hosts'
import { handleHostBridgeCall } from '../../main/host-bridge'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

async function initGitRepo(repoDir: string, initialFile = 'README.md'): Promise<string> {
  await mkdir(repoDir, { recursive: true })
  runGit(repoDir, ['init', '-b', 'main'])
  runGit(repoDir, ['config', 'user.name', 'Test User'])
  runGit(repoDir, ['config', 'user.email', 'test@example.com'])
  await writeFile(path.join(repoDir, initialFile), '# init\n')
  runGit(repoDir, ['add', '.'])
  runGit(repoDir, ['commit', '-m', 'init'])
  return realpath(repoDir)
}

/** 通过真实 MCP HTTP 端点以指定会话身份调用内置 session 工具。 */
async function callSessionMcpTool(
  host: TestHost,
  sessionId: string,
  projectPath: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<CallToolResult> {
  const [server] = host.host.artifactService.servers(sessionId, projectPath, 'all')
  if (!server || server.type !== 'http') throw new Error('Expected HTTP MCP server')
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      ...Object.fromEntries(server.headers.map((header) => [header.name, header.value])),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const payload = (await response.json()) as {
    result?: CallToolResult
    error?: { message: string }
  }
  if (payload.error) throw new Error(payload.error.message)
  if (!payload.result) throw new Error('Missing MCP tool result')
  return payload.result
}

describe('start_session existing linked worktree ownership (#4259)', () => {
  it('keeps logical project A, binds existing worktree W without adding a project, preserves uncommitted changes, and survives host restart', async () => {
    const firstHost = await startTestHost()
    hosts.push(firstHost)
    const userDataPath = firstHost.dir
    tempDirs.push(userDataPath)
    const projectA = await initGitRepo(firstHost.project)

    const port = firstHost.connect()
    await port.request('projects.add', { path: projectA })

    // 1. 在项目 A 下创建带 worktree W 的父会话。
    const parent = await port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: projectA,
      worktree: { base: 'main', branch: 'kettu/existing-task' },
      prompt: [{ type: 'text', text: 'Initial task in worktree W' }],
    })
    await port.open(parent.id)
    await port.until(() => {
      const s = port.summary(parent.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })
    const worktreeW = parent.worktree?.path
    expect(worktreeW).toBeTruthy()
    expect(parent.worktree?.branch).toBe('kettu/existing-task')

    // 在 W 内写入已修改文件与未跟踪文件，验证接手后完全保留。
    await writeFile(path.join(worktreeW!, 'README.md'), '# modified in worktree\n')
    await writeFile(path.join(worktreeW!, 'untracked.txt'), 'draft notes\n')

    // 2. 现场复现：调用方将未注册的已有 worktree 路径 W 传给 start_session 的 project。
    const byWorktreeRes = await callSessionMcpTool(
      firstHost,
      parent.id,
      projectA,
      'start_session',
      {
        project: worktreeW!,
        title: 'Handover via worktree path',
        prompt: 'Continue unfinished work in existing worktree',
      },
    )
    expect(byWorktreeRes.isError).toBeUndefined()
    const byWorktreeData = byWorktreeRes.structuredContent as {
      id: string
      project: string
      parent_id: string | null
    }
    expect(byWorktreeData.project).toBe(projectA)
    expect(byWorktreeData.parent_id).toBe(parent.id)

    await port.until(() => {
      const s = port.summary(byWorktreeData.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })

    // 项目列表绝对不能把 W 注册成新的独立项目。
    const projectsAfter = await port.request('projects.list', undefined)
    expect(projectsAfter.map((p) => p.path)).toEqual([projectA])

    // 核验逻辑项目、父子关系、实际工作目录、分支与未提交内容。
    const childList = await port.request('sessions.list', { projectPath: projectA })
    const childByW = childList.find((s) => s.id === byWorktreeData.id)
    expect(childByW?.projectPath).toBe(projectA)
    expect(childByW?.parentId).toBe(parent.id)
    expect(childByW?.worktree?.path).toBe(worktreeW)
    expect(childByW?.worktree?.branch).toBe('kettu/existing-task')
    expect(childByW?.worktree?.state).toBe('ready')
    expect(childByW?.branch).toBe('kettu/existing-task')
    expect(firstHost.host.sessions.sessionFolder(byWorktreeData.id)).toBe(worktreeW)
    expect(await readFile(path.join(worktreeW!, 'README.md'), 'utf8')).toBe(
      '# modified in worktree\n',
    )
    expect(await readFile(path.join(worktreeW!, 'untracked.txt'), 'utf8')).toBe('draft notes\n')

    // 3. 省略 project 与显式传入逻辑项目 A 时，行为完全一致：保留项目 A、父子关系与 W 工作目录/分支。
    const omittedRes = await callSessionMcpTool(firstHost, parent.id, projectA, 'start_session', {
      title: 'Handover omitted project',
      prompt: 'Continue with omitted project',
    })
    expect(omittedRes.isError).toBeUndefined()
    const omittedData = omittedRes.structuredContent as {
      id: string
      project: string
      parent_id: string | null
    }
    expect(omittedData.project).toBe(projectA)
    expect(omittedData.parent_id).toBe(parent.id)
    await port.until(() => {
      const s = port.summary(omittedData.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })
    expect(firstHost.host.sessions.sessionFolder(omittedData.id)).toBe(worktreeW)

    const byProjectARes = await callSessionMcpTool(
      firstHost,
      parent.id,
      projectA,
      'start_session',
      {
        project: projectA,
        title: 'Handover explicit project A',
        prompt: 'Continue with explicit project A',
      },
    )
    expect(byProjectARes.isError).toBeUndefined()
    const byProjectAData = byProjectARes.structuredContent as {
      id: string
      project: string
      parent_id: string | null
    }
    expect(byProjectAData.project).toBe(projectA)
    expect(byProjectAData.parent_id).toBe(parent.id)
    await port.until(() => {
      const s = port.summary(byProjectAData.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })
    expect(firstHost.host.sessions.sessionFolder(byProjectAData.id)).toBe(worktreeW)
    expect((await port.request('projects.list', undefined)).map((p) => p.path)).toEqual([projectA])

    // 4. 重启宿主并恢复会话：逻辑项目仍为 A、不新增 W、实际 cwd 与分支仍指向 W。
    await firstHost.host.shutdown()
    // 从待清理列表中移除已手动 shutdown 的第一个句柄，避免 afterEach 删除目录。
    hosts.pop()

    const restartedHost = await startTestHost({ userDataPath, projectDir: projectA })
    hosts.push(restartedHost)
    const restartedPort = restartedHost.connect()
    const projectsAfterRestart = await restartedPort.request('projects.list', undefined)
    expect(projectsAfterRestart.map((p) => p.path)).toEqual([projectA])

    const reopened = await restartedPort.open(byWorktreeData.id)
    expect(reopened.session.projectPath).toBe(projectA)
    expect(reopened.session.parentId).toBe(parent.id)
    const restartedSessions = await restartedPort.request('sessions.list', {
      projectPath: projectA,
    })
    const restartedChild = restartedSessions.find((s) => s.id === byWorktreeData.id)
    expect(restartedChild?.projectPath).toBe(projectA)
    expect(restartedChild?.parentId).toBe(parent.id)
    expect(restartedChild?.worktree?.path).toBe(worktreeW)
    expect(restartedChild?.worktree?.branch).toBe('kettu/existing-task')
    expect(restartedChild?.worktree?.state).toBe('ready')
    expect(restartedHost.host.sessions.sessionFolder(byWorktreeData.id)).toBe(worktreeW)
    expect(await readFile(path.join(worktreeW!, 'README.md'), 'utf8')).toBe(
      '# modified in worktree\n',
    )
    expect(await readFile(path.join(worktreeW!, 'untracked.txt'), 'utf8')).toBe('draft notes\n')

    // 重启恢复后继续在该接手会话中发消息，确认仍正常运行且项目归属与工作目录不变。
    await restartedPort.request('sessions.prompt', {
      sessionId: byWorktreeData.id,
      content: [{ type: 'text', text: 'Follow up after restart' }],
    })
    await restartedPort.until(() => {
      const s = restartedPort.summary(byWorktreeData.id)
      return s !== undefined && s.status === 'ready'
    })
    expect((await restartedPort.request('projects.list', undefined)).map((p) => p.path)).toEqual([
      projectA,
    ])
    expect(restartedHost.host.sessions.sessionFolder(byWorktreeData.id)).toBe(worktreeW)
  })

  it('binds an externally created linked worktree W2 even when parent runs in main repo A or another worktree W1', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const projectA = await initGitRepo(host.project)
    const port = host.connect()
    await port.request('projects.add', { path: projectA })

    // 外部 git worktree add 创建已有工作树 W2 并保留未提交改动。
    const rawW2 = path.join(host.dir, 'project-worktrees', 'ext-w2')
    await mkdir(path.dirname(rawW2), { recursive: true })
    runGit(projectA, ['worktree', 'add', '-b', 'feat/external-w2', rawW2])
    const worktreeW2 = await realpath(rawW2)
    await writeFile(path.join(worktreeW2, 'wip.txt'), 'wip in w2\n')

    // 场景 A：父会话运行在主仓 A（无 parent.worktree），传入 W2 必须实际运行在 W2 而非跑回主仓 A。
    const mainParent = await port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: projectA,
    })
    await port.open(mainParent.id)
    await port.untilStatus(mainParent.id, 'ready')

    const childFromMainRes = await callSessionMcpTool(
      host,
      mainParent.id,
      projectA,
      'start_session',
      { project: worktreeW2, title: 'Take over W2 from main', prompt: 'Resume W2' },
    )
    expect(childFromMainRes.isError).toBeUndefined()
    const childFromMain = childFromMainRes.structuredContent as {
      id: string
      project: string
      parent_id: string | null
    }
    expect(childFromMain.project).toBe(projectA)
    expect(childFromMain.parent_id).toBe(mainParent.id)
    await port.until(() => {
      const s = port.summary(childFromMain.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })
    expect(host.host.sessions.sessionFolder(childFromMain.id)).toBe(worktreeW2)
    const listedMain = await port.request('sessions.list', { projectPath: projectA })
    const recMain = listedMain.find((s) => s.id === childFromMain.id)
    expect(recMain?.worktree?.path).toBe(worktreeW2)
    expect(recMain?.worktree?.branch).toBe('feat/external-w2')

    // 场景 B：父会话运行在另一工作树 W1，传入 W2 必须绑定 W2 而非被 W1 覆盖。
    const w1Parent = await port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: projectA,
      worktree: { base: 'main', branch: 'kettu/w1' },
      prompt: [{ type: 'text', text: 'Work in W1' }],
    })
    await port.open(w1Parent.id)
    await port.until(() => {
      const s = port.summary(w1Parent.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })
    expect(w1Parent.worktree?.path).not.toBe(worktreeW2)

    const childFromW1Res = await callSessionMcpTool(host, w1Parent.id, projectA, 'start_session', {
      project: worktreeW2,
      title: 'Take over W2 from W1',
      prompt: 'Switch to W2',
    })
    expect(childFromW1Res.isError).toBeUndefined()
    const childFromW1 = childFromW1Res.structuredContent as {
      id: string
      project: string
      parent_id: string | null
    }
    expect(childFromW1.project).toBe(projectA)
    expect(childFromW1.parent_id).toBe(w1Parent.id)
    await port.until(() => {
      const s = port.summary(childFromW1.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })
    expect(host.host.sessions.sessionFolder(childFromW1.id)).toBe(worktreeW2)
    expect(await readFile(path.join(worktreeW2, 'wip.txt'), 'utf8')).toBe('wip in w2\n')
    expect((await port.request('projects.list', undefined)).map((p) => p.path)).toEqual([projectA])

    // 在 W2 中切换分支后再次接手，应实时读取最新分支名。
    runGit(worktreeW2, ['checkout', '-b', 'feat/live-switched'])
    const switchedRes = await callSessionMcpTool(host, w1Parent.id, projectA, 'start_session', {
      project: worktreeW2,
      title: 'Take over switched branch W2',
      prompt: 'Verify live branch',
    })
    expect(switchedRes.isError).toBeUndefined()
    const switchedData = switchedRes.structuredContent as { id: string }
    await port.until(() => {
      const s = port.summary(switchedData.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })
    const switchedSummary = (await port.request('sessions.list', { projectPath: projectA })).find(
      (s) => s.id === switchedData.id,
    )
    expect(switchedSummary?.worktree?.path).toBe(worktreeW2)
    expect(switchedSummary?.worktree?.branch).toBe('feat/live-switched')
    expect(switchedSummary?.branch).toBe('feat/live-switched')
  })

  it('respects a worktree explicitly registered by the user as an independent project', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const projectA = await initGitRepo(host.project)
    const port = host.connect()
    await port.request('projects.add', { path: projectA })

    const rawW = path.join(host.dir, 'explicit-wt-project')
    runGit(projectA, ['worktree', 'add', '-b', 'feat/explicit', rawW])
    const explicitW = await realpath(rawW)
    // 用户显式将该 worktree 打开为独立项目。
    await port.request('projects.add', { path: explicitW })

    const parent = await port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: projectA,
    })
    await port.open(parent.id)
    await port.untilStatus(parent.id, 'ready')

    const res = await callSessionMcpTool(host, parent.id, projectA, 'start_session', {
      project: explicitW,
      title: 'Explicit worktree project session',
      prompt: 'Run inside explicit project W',
    })
    expect(res.isError).toBeUndefined()
    const data = res.structuredContent as { id: string; project: string; parent_id: string | null }
    expect(data.project).toBe(explicitW)
    expect(data.parent_id).toBeNull()

    await port.until(() => {
      const s = port.summary(data.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })
    const sessionsW = await port.request('sessions.list', { projectPath: explicitW })
    const child = sessionsW.find((s) => s.id === data.id)
    expect(child?.projectPath).toBe(explicitW)
    expect(child?.worktree).toBeUndefined()
    expect(host.host.sessions.sessionFolder(data.id)).toBe(explicitW)
  })

  it('returns clear recoverable errors for conflicts, broken/orphan worktrees, and preserves cross-project, scratch, and new worktree dispatch', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const projectA = await initGitRepo(host.project)
    const projectB = await initGitRepo(path.join(host.dir, 'project-worktrees', 'plain-other'))
    const port = host.connect()
    await port.request('projects.add', { path: projectA })
    await port.request('projects.add', { path: projectB })

    const rawW = path.join(host.dir, 'project-worktrees', 'linked-a')
    await mkdir(path.dirname(rawW), { recursive: true })
    runGit(projectA, ['worktree', 'add', '-b', 'feat/linked-a', rawW])
    const worktreeW = await realpath(rawW)

    // 失效 worktree 指针目录。
    const brokenDir = path.join(host.dir, 'project-worktrees', 'broken-wt')
    await mkdir(brokenDir, { recursive: true })
    await writeFile(
      path.join(brokenDir, '.git'),
      `gitdir: ${path.join(projectA, '.git', 'worktrees', 'missing')}\n`,
    )

    // 未在 Kettu 注册主仓的孤立 linked worktree。
    const unregisteredRepo = await initGitRepo(path.join(host.dir, 'unregistered-main'))
    const rawOrphanWt = path.join(host.dir, 'unregistered-wt')
    runGit(unregisteredRepo, ['worktree', 'add', '-b', 'feat/orphan', rawOrphanWt])
    const orphanWt = await realpath(rawOrphanWt)

    // 多项目归属冲突：wsRoot 与 wsGroup 均注册且嵌套包含子仓 sharedRepo。
    const wsRoot = path.join(host.dir, 'ws-conflict')
    const wsGroup = path.join(wsRoot, 'group')
    const sharedRepo = await initGitRepo(path.join(wsGroup, 'shared-repo'))
    const rawConflictWt = path.join(host.dir, 'shared-repo-wt')
    runGit(sharedRepo, ['worktree', 'add', '-b', 'feat/conflict', rawConflictWt])
    const conflictWt = await realpath(rawConflictWt)
    await port.request('projects.add', { path: wsRoot })
    await port.request('projects.add', { path: wsGroup })

    const parentB = await port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: projectB,
    })
    await port.open(parentB.id)
    await port.untilStatus(parentB.id, 'ready')

    // 1. 已有 linked worktree + worktree: true 必须报清晰冲突错误且不新增项目。
    const conflictNewWt = await callSessionMcpTool(host, parentB.id, projectB, 'start_session', {
      project: worktreeW,
      worktree: true,
      prompt: 'Conflicting request',
    })
    expect(conflictNewWt.isError).toBe(true)
    expect(conflictNewWt.structuredContent).toMatchObject({ code: 'invalid' })

    // 2. 失效/断裂 worktree 必须报清晰错误且不新增项目。
    const brokenRes = await callSessionMcpTool(host, parentB.id, projectB, 'start_session', {
      project: brokenDir,
      prompt: 'Broken worktree',
    })
    expect(brokenRes.isError).toBe(true)
    expect(brokenRes.structuredContent).toMatchObject({ code: 'invalid' })

    // 3. 主仓未注册的孤立 linked worktree 必须报清晰错误且不新增项目。
    const orphanRes = await callSessionMcpTool(host, parentB.id, projectB, 'start_session', {
      project: orphanWt,
      prompt: 'Orphan worktree',
    })
    expect(orphanRes.isError).toBe(true)
    expect(orphanRes.structuredContent).toMatchObject({ code: 'invalid' })

    // 4. 多项目归属冲突且无父会话消歧时必须报清晰错误，不静默改绑。
    const ambiguousRes = await callSessionMcpTool(host, parentB.id, projectB, 'start_session', {
      project: conflictWt,
      prompt: 'Ambiguous owner',
    })
    expect(ambiguousRes.isError).toBe(true)
    expect(ambiguousRes.structuredContent).toMatchObject({ code: 'invalid' })

    // 5. 保留原有能力：无项目 scratch 会话。
    const scratchRes = await callSessionMcpTool(host, parentB.id, projectB, 'start_session', {
      project: null,
      title: 'Scratch check',
      prompt: 'No project task',
    })
    expect(scratchRes.isError).toBeUndefined()
    const scratchData = scratchRes.structuredContent as { id: string; parent_id: string | null }
    expect(scratchData.parent_id).toBeNull()
    await port.until(() => {
      const s = port.summary(scratchData.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })

    // 6. 保留原有能力：真正跨项目 + worktree: true 新建隔离 worktree。
    const freshWtRes = await callSessionMcpTool(host, parentB.id, projectB, 'start_session', {
      project: projectA,
      worktree: true,
      title: 'Fresh isolated worktree',
      prompt: 'Create isolated worktree in A',
    })
    expect(freshWtRes.isError).toBeUndefined()
    const freshWtData = freshWtRes.structuredContent as {
      id: string
      project: string
      parent_id: string | null
    }
    expect(freshWtData.project).toBe(projectA)
    expect(freshWtData.parent_id).toBeNull()
    await port.until(() => {
      const s = port.summary(freshWtData.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })
    const sessionsA = await port.request('sessions.list', { projectPath: projectA })
    const freshWtSession = sessionsA.find((s) => s.id === freshWtData.id)
    expect(freshWtSession?.worktree?.path).toBeTruthy()
    expect(freshWtSession?.worktree?.path).not.toBe(worktreeW)

    // 7. 保留原有能力：真正跨项目普通目录派发（即使位于 `project-worktrees/` 目录下，因本身是独立主仓而不重映射）。
    const parentA = await port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: projectA,
    })
    await port.open(parentA.id)
    await port.untilStatus(parentA.id, 'ready')

    const crossProjectRes = await callSessionMcpTool(host, parentA.id, projectA, 'start_session', {
      project: projectB,
      title: 'True cross-project',
      prompt: 'Work in independent project B',
    })
    expect(crossProjectRes.isError).toBeUndefined()
    const crossData = crossProjectRes.structuredContent as {
      id: string
      project: string
      parent_id: string | null
    }
    expect(crossData.project).toBe(projectB)
    expect(crossData.parent_id).toBeNull()
    await port.until(() => {
      const s = port.summary(crossData.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })

    // 整个过程中只应存在最初注册的 4 个项目，任何未注册/冲突/失效 worktree 都不能新增为项目。
    const finalProjects = (await port.request('projects.list', undefined)).map((p) => p.path).sort()
    expect(finalProjects).toEqual(
      [projectA, projectB, await realpath(wsGroup), await realpath(wsRoot)].sort(),
    )
  })

  it('resolves an unregistered remote linked worktree back to its owning remote project on cross-host start_session', async () => {
    const REMOTE_HOST_ID = 'host-remote-wt'
    const REMOTE_HOST_NAME = 'Remote Worktree Host'

    const hostB = await startTestHost()
    hosts.push(hostB)
    const remoteProjectA = await initGitRepo(hostB.project)
    const portB = hostB.connect()
    await portB.request('projects.add', { path: remoteProjectA })

    const rawRemoteW = path.join(hostB.dir, 'project-worktrees', 'remote-wt')
    await mkdir(path.dirname(rawRemoteW), { recursive: true })
    runGit(remoteProjectA, ['worktree', 'add', '-b', 'feat/remote-handover', rawRemoteW])
    const remoteWorktreeW = await realpath(rawRemoteW)
    await writeFile(path.join(remoteWorktreeW, 'remote-wip.txt'), 'keep remote changes\n')

    const openHostIds = new Set<string>([REMOTE_HOST_ID])
    const pairedHosts: HostStatus[] = [
      {
        id: REMOTE_HOST_ID,
        name: REMOTE_HOST_NAME,
        platform: process.platform,
        connection: { state: 'connected' },
      } as unknown as HostStatus,
    ]
    const bridge = (call: HostBridgeCall) =>
      handleHostBridgeCall({
        hosts: pairedHosts,
        openHostIds,
        callHost: (hostId, method, payload) => {
          if (hostId !== REMOTE_HOST_ID) throw new Error(`Unknown host ${hostId}`)
          return portB.request(method as HostMethod, payload as HostParams<HostMethod>)
        },
        call,
      })

    const hostA = await startTestHost({ hostBridge: bridge })
    hosts.push(hostA)
    const portA = hostA.connect()
    await portA.request('projects.add', { path: hostA.project })

    const origSend = portB.send.bind(portB)
    portB.send = (message: FromPort<HostEvent>) => {
      origSend(message)
      if (message.type === 'event' && message.event.type === 'session.summary') {
        hostA.host.hostBridgeEvent({
          kind: 'session_update',
          hostId: REMOTE_HOST_ID,
          summary: message.event.summary,
        })
      }
    }

    const originA = await portA.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: hostA.project,
    })
    await portA.open(originA.id)
    await portA.untilStatus(originA.id, 'ready')

    const remoteRes = await callSessionMcpTool(hostA, originA.id, hostA.project, 'start_session', {
      host: REMOTE_HOST_NAME,
      project: remoteWorktreeW,
      title: 'Remote worktree handover',
      prompt: 'Continue work in remote existing worktree',
    })
    expect(remoteRes.isError).toBeUndefined()
    const remoteData = remoteRes.structuredContent as {
      id: string
      host_id: string
      project: string
    }
    expect(remoteData.host_id).toBe(REMOTE_HOST_ID)
    expect(remoteData.project).toBe(remoteProjectA)

    await portB.until(() => {
      const s = portB.summary(remoteData.id)
      return s !== undefined && s.status === 'ready' && s.lastTurn != null
    })

    // 远端项目列表不新增 remoteWorktreeW，会话归属 remoteProjectA 且实际工作在 remoteWorktreeW。
    const remoteProjects = await portB.request('projects.list', undefined)
    expect(remoteProjects.map((p) => p.path)).toEqual([remoteProjectA])
    const remoteSessions = await portB.request('sessions.list', { projectPath: remoteProjectA })
    const remoteChild = remoteSessions.find((s) => s.id === remoteData.id)
    expect(remoteChild?.projectPath).toBe(remoteProjectA)
    expect(remoteChild?.worktree?.path).toBe(remoteWorktreeW)
    expect(remoteChild?.worktree?.branch).toBe('feat/remote-handover')
    expect(hostB.host.sessions.sessionFolder(remoteData.id)).toBe(remoteWorktreeW)
    expect(await readFile(path.join(remoteWorktreeW, 'remote-wip.txt'), 'utf8')).toBe(
      'keep remote changes\n',
    )
  })
})
