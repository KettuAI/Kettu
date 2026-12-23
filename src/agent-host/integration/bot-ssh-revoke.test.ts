// Changing a Bot's grants on a whole host reaches the SSH connections its sessions have open: from
// the window's request to an ssh2 server on this computer that sees the connection close.

import type { AddressInfo } from 'node:net'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  Server as SshServer,
  utils as sshUtils,
  type Connection,
  type ParsedKey,
  type ServerChannel,
} from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotGrant } from '@shared/bots'
import type { ManagedSshServer } from '@shared/ssh-vault'
import { formatHostKeyFingerprint } from '../../main/ssh-secrets'
import type { SessionManager } from '../sessions'
import { SSH_EXEC } from '../ssh/tools'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function newKey(): { pem: string; key: ParsedKey } {
  // ssh2 now and then writes a key it cannot read back.
  for (let attempt = 0; attempt < 16; attempt++) {
    const pem = sshUtils.generateKeyPairSync('ed25519').private
    const key = sshUtils.parseKey(pem)
    if (!(key instanceof Error) && !Array.isArray(key)) return { pem, key }
  }
  throw new Error('No key could be made')
}

interface TestServer {
  server: ManagedSshServer
  open: Set<Connection>
  /** The commands it runs, none of which ends by itself. */
  running: ServerChannel[]
}

async function sshd(name: string): Promise<TestServer> {
  const { pem, key } = newKey()
  const open = new Set<Connection>()
  const running: ServerChannel[] = []
  const listener = new SshServer({ hostKeys: [pem] }, (client) => {
    open.add(client)
    client.on('error', () => {})
    client.once('close', () => open.delete(client))
    client.on('authentication', (ctx) => ctx.accept())
    client.on('session', (accept) => {
      accept().on('exec', (acceptExec) => {
        const stream = acceptExec()
        stream.write('started\n')
        running.push(stream)
      })
    })
  })
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => {
    for (const client of open) client.end()
    await new Promise<void>((resolve) => listener.close(() => resolve()))
  })
  const server: ManagedSshServer = {
    id: `id-${name}`,
    alias: name,
    host: '127.0.0.1',
    port: (listener.address() as AddressInfo).port,
    username: 'deploy',
    groups: [],
    tier: 'standard',
    note: '',
    signIn: 'credential',
    credentialId: 'cred',
    hostKey: {
      algorithm: key.type,
      fingerprint: formatHostKeyFingerprint(key.getPublicSSH()),
      verifiedAt: 1,
    },
    updatedAt: 1,
  }
  return { server, open, running }
}

const grant = ({ server }: TestServer): BotGrant => ({
  kind: 'ssh',
  serverId: server.id,
  name: server.alias,
  level: 'exec',
})

/** Calls a Kettu tool as the session's agent does, over the host's MCP endpoint. */
async function callTool(
  { host, project }: TestHost,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const [server] = host.artifactService.servers(sessionId, project)
  if (!server || server.type !== 'http') throw new Error('Expected Kettu HTTP MCP server')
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
  if (!payload.result) throw new Error(payload.error?.message ?? 'MCP tool call failed')
  return payload.result
}

async function start(servers: TestServer[]) {
  const codex = new FakeAppServer()
  codex.on('turn/start', (_params, self) => ({ turn: turn(self.nextTurnId()) }))
  const host = await startTestHost({ fakeAppServer: codex })
  cleanups.push(() => host.stop())
  host.host.setSshSecrets({ byId: { cred: { password: 'x' } }, plainText: false })
  host.host.setSshVault({
    enabled: true,
    servers: servers.map(({ server }) => server),
    credentials: [{ id: 'cred', name: 'cred', authType: 'managed_password', updatedAt: 1 }],
    plainTextSecrets: false,
  })
  const window = host.connect()
  return {
    host: host.host,
    window,
    /** A Bot with a turn running in its main chat. */
    bot: async (handle: string, grants: BotGrant[]) => {
      const bot = await window.request('bots.create', {
        name: handle,
        handle,
        agentId: 'codex',
        chatLevel: 'commands',
        grants,
      })
      const { sessionId } = await window.request('bots.sendMain', {
        botId: bot.id,
        text: 'Look after the servers',
      })
      return { id: bot.id, sessionId }
    },
    run: (sessionId: string, at: TestServer, command: string) =>
      callTool(host, sessionId, SSH_EXEC, { servers: [at.server.alias], command }),
  }
}

const statusOf = (result: CallToolResult) =>
  (result.structuredContent as { status?: string } | undefined)?.status

describe('changing what a Bot may use over SSH on a whole host', () => {
  it('closes its connection to the server taken out and keeps the other', async () => {
    const [a, b] = [await sshd('alpha'), await sshd('beta')]
    const h = await start([a, b])
    const ops = await h.bot('ops', [grant(a), grant(b)])
    const cut = h.run(ops.sessionId, a, 'uptime')
    const kept = h.run(ops.sessionId, b, 'uptime')
    await vi.waitFor(() => expect([a.running.length, b.running.length]).toEqual([1, 1]), 10_000)

    await h.window.request('bots.update', { botId: ops.id, changes: { grants: [grant(b)] } })
    await vi.waitFor(() => expect(a.open.size).toBe(0), 10_000)
    expect(statusOf(await cut)).toBe('access_revoked')

    expect(b.open.size).toBe(1)
    b.running[0]!.exit(0)
    b.running[0]!.end()
    expect(statusOf(await kept)).toBe('done')
  })

  it("leaves another Bot's connection to the same server open", async () => {
    const a = await sshd('alpha')
    const h = await start([a])
    const ops = await h.bot('ops', [grant(a)])
    const other = await h.bot('other', [grant(a)])
    const kept = h.run(other.sessionId, a, 'uptime')
    await vi.waitFor(() => expect(a.running).toHaveLength(1), 10_000)
    const [theirs] = a.open
    const cut = h.run(ops.sessionId, a, 'uptime')
    await vi.waitFor(() => expect(a.running).toHaveLength(2), 10_000)

    await h.window.request('bots.update', { botId: ops.id, changes: { grants: [] } })
    expect(statusOf(await cut)).toBe('access_revoked')
    await vi.waitFor(() => expect([...a.open]).toEqual([theirs]), 10_000)

    a.running[0]!.exit(0)
    a.running[0]!.end()
    expect(statusOf(await kept)).toBe('done')
  })

  it('ends a card that waits for the user', async () => {
    const a = await sshd('alpha')
    const h = await start([a])
    const ops = await h.bot('ops', [grant(a)])
    await h.window.open(ops.sessionId)
    // A granted server asks only in a turn someone else's text set off, as from a channel.
    const { sessions } = h.host as unknown as { sessions: SessionManager }
    vi.spyOn(sessions, 'turnOrigin').mockReturnValue('outside')
    const waiting = h.run(ops.sessionId, a, 'sudo reboot')
    await h.window.untilEntry(ops.sessionId, (entry) => entry.kind === 'ssh_exec' && !entry.outcome)

    await h.window.request('bots.update', { botId: ops.id, changes: { grants: [] } })
    expect(statusOf(await waiting)).toBe('ended')
    expect(a.open.size).toBe(0)
  })
})
