import { afterEach, expect, it, vi } from 'vitest'
import type { TerminalCall } from '@shared/terminal-agent'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

it('通过 projects.update 持久化项目脚本并经 sessions.runProjectScript 下发受控终端执行调用', async () => {
  const calls: TerminalCall[] = []
  const host = await startTestHost({
    onTerminalCall: (call) => {
      calls.push(call)
      return {
        result: {
          kind: 'terminal',
          terminal: {
            id: 'term-script-1',
            title: 'pnpm dev',
            name: call.kind === 'script' ? call.name : null,
            namedBy: 'user',
            busy: true,
            exitCode: null,
            password: false,
            opener: 'user',
            usable: false,
          },
        },
      }
    },
  })
  hosts.push(host)

  const window = host.connect()
  const project = await window.request('projects.add', { path: host.project })

  const updated = await window.request('projects.update', {
    path: project.path,
    scripts: [
      { id: 'dev', name: 'Dev Server', command: 'pnpm dev', icon: 'rocket' },
      { id: 'check', name: 'Typecheck', command: 'pnpm typecheck', icon: 'wrench' },
    ],
  })
  expect(updated.scripts).toEqual([
    { id: 'dev', name: 'Dev Server', command: 'pnpm dev', icon: 'rocket' },
    { id: 'check', name: 'Typecheck', command: 'pnpm typecheck', icon: 'wrench' },
  ])

  const { id: sessionId } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: project.path,
  })

  const ran = await window.request('sessions.runProjectScript', {
    sessionId,
    scriptId: 'dev',
  })
  expect(ran).toEqual({ terminalId: 'term-script-1' })
  expect(calls).toEqual([
    {
      kind: 'script',
      sessionId,
      folder: project.path,
      command: 'pnpm dev',
      name: 'Dev Server',
      fromDevice: false,
    },
  ])

  // 不存在的脚本 ID 必须拒绝并返回 not_found。
  await expect(
    window.request('sessions.runProjectScript', {
      sessionId,
      scriptId: 'nonexistent',
    }),
  ).rejects.toThrow(/not found/i)
})
