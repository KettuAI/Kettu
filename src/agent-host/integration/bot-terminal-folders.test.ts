import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectRegistry } from '../../terminal-host/projects'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

function latestTerminalFolders(host: TestHost): string[] {
  const messages = host.sent.filter((m) => m.type === 'host:projects')
  return messages.at(-1)?.paths ?? []
}

describe('Bot workspace terminal folder registration', () => {
  it('registers a newly created Bot workspace with the terminal host without restarting or touching projects', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()

    const bot = await window.request('bots.create', {
      name: 'Release Helper',
      handle: 'release-helper',
      agentId: 'fake-agent',
      grants: [],
    })
    const workspaceDir = path.join(host.dir, 'bots', bot.id, 'workspace')

    const registry = new ProjectRegistry(process.platform)
    registry.set(latestTerminalFolders(host))
    expect(await registry.match(workspaceDir)).not.toBeNull()

    // Starting the Bot's first chat session keeps its workspace authorized for terminals.
    await window.request('bots.sendMain', {
      botId: bot.id,
      text: 'hello',
    })
    registry.set(latestTerminalFolders(host))
    expect(await registry.match(workspaceDir)).not.toBeNull()

    // Deleting the Bot updates the terminal folder list so the removed workspace is dropped.
    await window.request('bots.delete', { botId: bot.id })
    registry.set(latestTerminalFolders(host))
    expect(await registry.match(workspaceDir)).toBeNull()
  })
})
