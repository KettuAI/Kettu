// ACP v1 `session/list` 跨目录能力映射、无 `cwd` 分页请求与错误透传单元测试（KettuAI/Kettu#4778）。

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { agent, methods, RequestError } from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentRequestError, type ConnectionHooks } from '../connection'
import { AcpConnection, inProcessTransport } from './connection'
import { DualAcpConnection } from './negotiate'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-acp-list-'))
  tempDirs.push(dir)
  return dir
}

async function seedAgyTrajectory(home: string, appDataDir: string, id: string): Promise<void> {
  const dir = path.join(home, '.gemini', appDataDir, 'conversations')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, `${id}.db`), 'trajectory')
}

function hooks(): ConnectionHooks {
  return {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
  }
}

describe('ACP v1 跨目录 session/list 与 listAllSessions 能力 (#4778)', () => {
  it('声明 sessionCapabilities.list 时同时开启 listSessions 与 listAllSessions，未声明时均为 false', async () => {
    const withList = agent({ name: 'kimi-v1' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: 'kimi', title: 'Kimi Code', version: '2.9.1' },
      agentCapabilities: { sessionCapabilities: { list: {} } },
      authMethods: [],
    }))
    const connWithList = AcpConnection.connect(inProcessTransport(withList), {
      ...hooks(),
      agentId: 'kimi',
      name: 'Kimi Code',
    })
    try {
      const init = await connWithList.initialize('1.0.0')
      expect(init.capabilities.listSessions).toBe(true)
      expect(init.capabilities.listAllSessions).toBe(true)
    } finally {
      connWithList.close()
    }

    const withoutList = agent({ name: 'no-list-v1' }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: 'no-list', version: '1.0.0' },
      agentCapabilities: { sessionCapabilities: {} },
      authMethods: [],
    }))
    const connWithoutList = AcpConnection.connect(inProcessTransport(withoutList), {
      ...hooks(),
      agentId: 'omp',
      name: 'OMP',
    })
    try {
      const init = await connWithoutList.initialize('1.0.0')
      expect(init.capabilities.listSessions).toBe(false)
      expect(init.capabilities.listAllSessions).toBe(false)
    } finally {
      connWithoutList.close()
    }
  })

  it('cwd 为 null 时省略 params.cwd 发送 session/list 请求并保留游标分页，cwd 有值时正常透传', async () => {
    const receivedParams: Record<string, unknown>[] = []
    const app = agent({ name: 'kimi-list-v1' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'kimi', version: '2.9.1' },
        agentCapabilities: { sessionCapabilities: { list: {} } },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.list, ({ params }) => {
        receivedParams.push({ ...params })
        if (!('cwd' in params)) {
          if (!params.cursor) {
            return {
              sessions: [
                {
                  sessionId: 'all-1',
                  title: '跨目录会话 1',
                  updatedAt: '2026-12-09T01:00:00.000Z',
                  cwd: '/projects/other-a',
                },
              ],
              nextCursor: '50',
            }
          }
          return {
            sessions: [
              {
                sessionId: 'all-2',
                title: '跨目录会话 2',
                updatedAt: '2026-12-09T02:00:00.000Z',
                cwd: '/projects/other-b',
              },
            ],
            nextCursor: null,
          }
        }
        return {
          sessions: [
            {
              sessionId: 'proj-1',
              title: '当前项目会话',
              updatedAt: '2026-12-09T03:00:00.000Z',
              cwd: params.cwd ?? '/projects/current',
            },
          ],
          nextCursor: null,
        }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      ...hooks(),
      agentId: 'kimi',
      name: 'Kimi Code',
    })
    try {
      await connection.initialize('1.0.0')

      const firstAll = await connection.listSessions(null, null)
      expect(firstAll).toEqual({
        sessions: [
          {
            sessionId: 'all-1',
            title: '跨目录会话 1',
            updatedAt: '2026-12-09T01:00:00.000Z',
            cwd: '/projects/other-a',
          },
        ],
        nextCursor: '50',
      })

      const secondAll = await connection.listSessions(null, '50')
      expect(secondAll).toEqual({
        sessions: [
          {
            sessionId: 'all-2',
            title: '跨目录会话 2',
            updatedAt: '2026-12-09T02:00:00.000Z',
            cwd: '/projects/other-b',
          },
        ],
        nextCursor: null,
      })

      const scoped = await connection.listSessions('/projects/current', 'cursor-1')
      expect(scoped.sessions.map((item) => item.sessionId)).toEqual(['proj-1'])

      // 校验线上传输参数：`cwd === null` 时不得包含 `cwd` 字段。
      expect(receivedParams).toEqual([
        {},
        { cursor: '50' },
        { cwd: '/projects/current', cursor: 'cursor-1' },
      ])
      expect(Object.hasOwn(receivedParams[0]!, 'cwd')).toBe(false)
      expect(Object.hasOwn(receivedParams[1]!, 'cwd')).toBe(false)
    } finally {
      connection.close()
    }
  })

  it('通过 DualAcpConnection 自动协商回落 ACP v1 时同样透传 listAllSessions 与无 cwd 请求', async () => {
    const receivedParams: Record<string, unknown>[] = []
    const app = agent({ name: 'omp-v1' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'omp', version: '19.4.3' },
        agentCapabilities: { sessionCapabilities: { list: {} } },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.list, ({ params }) => {
        receivedParams.push({ ...params })
        return {
          sessions: [{ sessionId: 'omp-1', title: 'OMP 会话', cwd: '/workspace/demo' }],
          nextCursor: null,
        }
      })

    const connection = DualAcpConnection.connect(inProcessTransport(app), {
      ...hooks(),
      agentId: 'omp',
      name: 'OMP',
    })
    try {
      const init = await connection.initialize('1.0.0')
      expect(init.protocolVersion).toBe(1)
      expect(init.capabilities.listSessions).toBe(true)
      expect(init.capabilities.listAllSessions).toBe(true)

      const page = await connection.listSessions(null, null)
      expect(page.sessions).toHaveLength(1)
      expect(receivedParams).toEqual([{}])
    } finally {
      connection.close()
    }
  })

  it('上游 ACP v1 拒绝缺少 cwd 的 session/list 时透出带 JSON-RPC 错误码的 AgentRequestError', async () => {
    const app = agent({ name: 'strict-cwd-v1' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'strict', version: '1.0.0' },
        agentCapabilities: { sessionCapabilities: { list: {} } },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.list, ({ params }) => {
        if (!params.cwd) {
          throw RequestError.invalidParams({ details: 'cwd is required' })
        }
        return { sessions: [], nextCursor: null }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      ...hooks(),
      agentId: 'minimax',
      name: 'MiniMax Code',
    })
    try {
      await connection.initialize('1.0.0')
      await expect(connection.listSessions(null, null)).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof AgentRequestError &&
          error.kind === 'agent_error' &&
          error.code === -32602,
      )
    } finally {
      connection.close()
    }
  })

  it('normalizes Windows URL-pathname and file URI cwd values in session/list (#4987)', async () => {
    const app = agent({ name: 'agy-win-list' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'antigravity', version: '1.5.27' },
        agentCapabilities: { sessionCapabilities: { list: {} } },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.list, () => ({
        sessions: [
          {
            sessionId: 's-encoded-drive',
            title: 'Encoded drive',
            updatedAt: '2026-12-10T01:00:00.000Z',
            cwd: '/d%3A/projects/datago-frontend-repository-v2/apps/datago-twin-isotope-separation',
          },
          {
            sessionId: 's-plain-drive',
            title: 'Plain drive',
            updatedAt: '2026-12-10T02:00:00.000Z',
            cwd: '/D:/projects/my%20app/%E4%B8%AD%E6%96%87',
          },
          {
            sessionId: 's-file-uri',
            title: 'File URI',
            updatedAt: '2026-12-10T03:00:00.000Z',
            cwd: 'file:///c%3a/Users/dev/bad%ZZ/repo',
          },
          {
            sessionId: 's-posix',
            title: 'Posix path',
            updatedAt: '2026-12-10T04:00:00.000Z',
            cwd: '/Users/dev/repo',
          },
        ],
        nextCursor: null,
      }))

    const winConn = AcpConnection.connect(inProcessTransport(app), {
      ...hooks(),
      agentId: 'antigravity',
      name: 'Google Antigravity',
      platform: 'win32',
    })
    const macConn = AcpConnection.connect(inProcessTransport(app), {
      ...hooks(),
      agentId: 'antigravity',
      name: 'Google Antigravity',
      platform: 'darwin',
    })
    try {
      await winConn.initialize('1.0.0')
      const winPage = await winConn.listSessions(null, null)
      expect(winPage.sessions.map((s) => ({ id: s.sessionId, cwd: s.cwd }))).toEqual([
        {
          id: 's-encoded-drive',
          cwd: 'D:\\projects\\datago-frontend-repository-v2\\apps\\datago-twin-isotope-separation',
        },
        { id: 's-plain-drive', cwd: 'D:\\projects\\my app\\中文' },
        { id: 's-file-uri', cwd: 'C:\\Users\\dev\\bad%ZZ\\repo' },
        { id: 's-posix', cwd: '/Users/dev/repo' },
      ])

      await macConn.initialize('1.0.0')
      const macPage = await macConn.listSessions(null, null)
      expect(macPage.sessions.map((s) => ({ id: s.sessionId, cwd: s.cwd }))).toEqual([
        {
          id: 's-encoded-drive',
          cwd: '/d%3A/projects/datago-frontend-repository-v2/apps/datago-twin-isotope-separation',
        },
        { id: 's-plain-drive', cwd: '/D:/projects/my%20app/%E4%B8%AD%E6%96%87' },
        { id: 's-file-uri', cwd: '/c:/Users/dev/bad%ZZ/repo' },
        { id: 's-posix', cwd: '/Users/dev/repo' },
      ])
    } finally {
      winConn.close()
      macConn.close()
    }
  })

  it('probes present AGY_APP_DATA_DIRS stores, skips absent ones, deduplicates, and routes appDataDir on load/resume (#4986)', async () => {
    const home = await makeTempHome()
    await seedAgyTrajectory(home, 'antigravity-cli', 'cli-1')
    await seedAgyTrajectory(home, 'antigravity', 'desk-1')
    await seedAgyTrajectory(home, 'antigravity', 'dup-desk')

    const listRequests: Array<Record<string, unknown>> = []
    const loadRequests: Array<{ method: string; sessionId: string; meta: unknown }> = []

    const app = agent({ name: 'agy-1.5.27-v1' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, load: {}, resume: {} },
        },
        authMethods: [],
        _meta: { 'sh.kettu/session-args': ['--app-data-dir'] },
      }))
      .onRequest(methods.agent.session.list, ({ params }) => {
        listRequests.push({ ...params })
        const store =
          (
            (params._meta as Record<string, unknown> | undefined)?.['sh.kettu/session-args'] as
              Record<string, string> | undefined
          )?.['--app-data-dir'] ?? 'antigravity-cli'
        if (store === 'antigravity') {
          return {
            sessions: [
              {
                sessionId: 'desk-1',
                title: 'Desktop conversation',
                updatedAt: '2026-12-10T10:00:00.000Z',
                cwd: '/d%3A/projects/app',
              },
              {
                sessionId: 'desk-memory-only',
                title: 'Desktop memory-only',
                updatedAt: '2026-12-10T09:00:00.000Z',
                cwd: '/d%3A/projects/app',
              },
              {
                sessionId: 'dup-desk',
                title: 'Desktop authoritative title',
                updatedAt: '2026-12-10T08:00:00.000Z',
                cwd: '/d%3A/projects/app',
              },
            ],
            nextCursor: null,
          }
        }
        return {
          sessions: [
            {
              sessionId: 'cli-1',
              title: 'CLI conversation',
              updatedAt: '2026-12-10T07:00:00.000Z',
              cwd: '/d%3A/projects/app',
            },
            {
              sessionId: 'dup-desk',
              title: 'Stale CLI duplicate',
              updatedAt: '2026-12-10T08:00:00.000Z',
              cwd: '/d%3A/projects/app',
            },
          ],
          nextCursor: null,
        }
      })
      .onRequest(methods.agent.session.load, ({ params }) => {
        loadRequests.push({ method: 'load', sessionId: params.sessionId, meta: params._meta })
        const store =
          (
            (params._meta as Record<string, unknown> | undefined)?.['sh.kettu/session-args'] as
              Record<string, string> | undefined
          )?.['--app-data-dir'] ?? 'antigravity-cli'
        if (params.sessionId !== 'cli-1' && store !== 'antigravity') {
          throw new RequestError(-32002, 'Resource not found')
        }
        return {}
      })
      .onRequest(methods.agent.session.resume, ({ params }) => {
        loadRequests.push({ method: 'resume', sessionId: params.sessionId, meta: params._meta })
        const store =
          (
            (params._meta as Record<string, unknown> | undefined)?.['sh.kettu/session-args'] as
              Record<string, string> | undefined
          )?.['--app-data-dir'] ?? 'antigravity-cli'
        if (params.sessionId !== 'cli-1' && store !== 'antigravity') {
          throw new RequestError(-32002, 'Resource not found')
        }
        return {}
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      ...hooks(),
      agentId: 'antigravity',
      name: 'Google Antigravity',
      home,
      platform: 'win32',
    })
    try {
      await connection.initialize('1.0.0')
      const page = await connection.listSessions(null, null)

      // Only antigravity-cli (default, no _meta) and present antigravity store are probed.
      expect(listRequests).toEqual([
        {},
        { _meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' } } },
      ])
      expect(page.sessions).toEqual([
        {
          sessionId: 'desk-1',
          title: 'Desktop conversation',
          updatedAt: '2026-12-10T10:00:00.000Z',
          cwd: 'D:\\projects\\app',
        },
        {
          sessionId: 'desk-memory-only',
          title: 'Desktop memory-only',
          updatedAt: '2026-12-10T09:00:00.000Z',
          cwd: 'D:\\projects\\app',
        },
        {
          sessionId: 'dup-desk',
          title: 'Desktop authoritative title',
          updatedAt: '2026-12-10T08:00:00.000Z',
          cwd: 'D:\\projects\\app',
        },
        {
          sessionId: 'cli-1',
          title: 'CLI conversation',
          updatedAt: '2026-12-10T07:00:00.000Z',
          cwd: 'D:\\projects\\app',
        },
      ])

      // Loading/resuming desktop sessions (both disk-backed and remembered-from-list) routes --app-data-dir.
      await connection.loadSession('desk-1', 'D:\\projects\\app')
      await connection.loadSession('desk-memory-only', 'D:\\projects\\app')
      await connection.resumeSession('desk-memory-only', 'D:\\projects\\app')
      await connection.loadSession('cli-1', 'D:\\projects\\app')

      expect(loadRequests).toEqual([
        {
          method: 'load',
          sessionId: 'desk-1',
          meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' } },
        },
        {
          method: 'load',
          sessionId: 'desk-memory-only',
          meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' } },
        },
        {
          method: 'resume',
          sessionId: 'desk-memory-only',
          meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' } },
        },
        { method: 'load', sessionId: 'cli-1', meta: undefined },
      ])
    } finally {
      connection.close()
    }
  })

  it('skips extra probes when no extra Antigravity stores exist or router does not advertise --app-data-dir (#4986)', async () => {
    const emptyHome = await makeTempHome()
    const populatedHome = await makeTempHome()
    await seedAgyTrajectory(populatedHome, 'antigravity', 'desk-1')

    const seenEmpty: Array<Record<string, unknown>> = []
    const appWithRouter = agent({ name: 'agy-routed' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
        agentCapabilities: { sessionCapabilities: { list: {} } },
        authMethods: [],
        _meta: { 'sh.kettu/session-args': ['--app-data-dir'] },
      }))
      .onRequest(methods.agent.session.list, ({ params }) => {
        seenEmpty.push({ ...params })
        return { sessions: [], nextCursor: null }
      })

    const connEmpty = AcpConnection.connect(inProcessTransport(appWithRouter), {
      ...hooks(),
      agentId: 'antigravity',
      name: 'Google Antigravity',
      home: emptyHome,
    })
    try {
      await connEmpty.initialize('1.0.0')
      await connEmpty.listSessions(null, null)
      expect(seenEmpty).toEqual([{}])
    } finally {
      connEmpty.close()
    }

    const seenUnrouted: Array<Record<string, unknown>> = []
    const appWithoutRouter = agent({ name: 'agy-unrouted' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
        agentCapabilities: { sessionCapabilities: { list: {} } },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.list, ({ params }) => {
        seenUnrouted.push({ ...params })
        return { sessions: [], nextCursor: null }
      })

    const connUnrouted = AcpConnection.connect(inProcessTransport(appWithoutRouter), {
      ...hooks(),
      agentId: 'antigravity',
      name: 'Google Antigravity',
      home: populatedHome,
    })
    try {
      await connUnrouted.initialize('1.0.0')
      await connUnrouted.listSessions(null, null)
      expect(seenUnrouted).toEqual([{}])
    } finally {
      connUnrouted.close()
    }
  })
})
