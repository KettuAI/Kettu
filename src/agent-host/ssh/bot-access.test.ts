// What a Bot's sessions have open on servers ends when the Bot may no longer use them, and nothing
// else does. Real ssh2 connections to servers on this computer.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { connect as netConnect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Server as SshServer,
  utils as sshUtils,
  type Connection,
  type ParsedKey,
  type ServerChannel,
} from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ManagedSshServer, SshAccessLevel, SshAuditRecord } from '@shared/ssh-vault'
import { formatHostKeyFingerprint } from '../../main/ssh-secrets'
import { SystemSshTransport } from './system-transport'
import {
  SSH_EXEC,
  SSH_FORWARD_PORT,
  SSH_LIST_PORTS,
  SSH_READ_FILE,
  SshTools,
  type SshExecAnswer,
  type SshToolsDeps,
} from './tools'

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
  running: ServerChannel[]
  /** Commands that reached the server, answered or not. */
  asked: number
  /** Leaves new channels unopened, so that no command is sent. */
  holdChannels: boolean
  held: number
  /** Leaves sign-ins unanswered, so that connecting never ends. */
  stall: boolean
  attempts: number
}

/** `wait` never ends, `silent` runs without the server saying so, and other commands end at once. */
async function sshd(name: string, jump?: TestServer): Promise<TestServer> {
  const host = newKey()
  const open = new Set<Connection>()
  const state = {
    open,
    running: [],
    asked: 0,
    holdChannels: false,
    held: 0,
    stall: false,
    attempts: 0,
  } as unknown as TestServer
  const listener = new SshServer({ hostKeys: [host.pem] }, (client) => {
    open.add(client)
    client.on('error', () => {})
    client.once('close', () => open.delete(client))
    client.on('authentication', (ctx) => {
      state.attempts++
      if (!state.stall) ctx.accept()
    })
    client.on('ready', () => {
      client.on('tcpip', (accept, _reject, info) => {
        const stream = accept()
        const socket = netConnect(info.destPort, '127.0.0.1')
        socket.on('error', () => stream.destroy())
        stream.on('error', () => socket.destroy())
        stream.pipe(socket).pipe(stream)
      })
      client.on('session', (accept) => {
        if (state.holdChannels) {
          state.held++
          return
        }
        accept().on('exec', (acceptExec, _reject, info) => {
          state.asked++
          if (info.command === 'silent') return
          const stream = acceptExec()
          stream.write('started\n')
          if (info.command === 'wait') {
            state.running.push(stream)
            return
          }
          stream.exit(0)
          stream.end()
        })
      })
    })
  })
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => {
    for (const client of open) client.end()
    await new Promise<void>((resolve) => listener.close(() => resolve()))
  })
  state.server = {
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
    ...(jump ? { jumpServerId: jump.server.id } : {}),
    hostKey: {
      algorithm: host.key.type,
      fingerprint: formatHostKeyFingerprint(host.key.getPublicSSH()),
      verifiedAt: 1,
    },
    updatedAt: 1,
  }
  return state
}

type Grants = Record<string, SshAccessLevel>

/** Sessions of Bots by what they may use, all of it and in turns of someone else; `me` is mine. */
function start(servers: ManagedSshServer[], deps: Partial<SshToolsDeps> = {}) {
  const sessions = new Map<string, { all: Grants; outside?: Grants }>()
  const outsideTurns = new Set<string>()
  const cards = new Map<string, (answer: SshExecAnswer) => void>()
  const settled: unknown[] = []
  const audits: SshAuditRecord[] = []
  const tools = new SshTools({
    hostName: () => 'Test Host',
    vault: () => ({
      enabled: true,
      servers,
      credentials: [{ id: 'cred', name: 'cred', authType: 'managed_password', updatedAt: 1 }],
      plainTextSecrets: false,
    }),
    secrets: () => ({ byId: { cred: { password: 'x' } }, plainText: false }),
    sessionMode: (sessionId) => ({
      mode: 'full_access',
      tier: outsideTurns.has(sessionId) ? 'auto' : 'full',
      unattended: false,
      outside: outsideTurns.has(sessionId),
      agentName: 'Claude Code',
    }),
    askAccess: () => null,
    settleAccess: () => {},
    askExec: () => {
      const entryId = `card-${cards.size + 1}`
      return { entryId, answer: new Promise((resolve) => cards.set(entryId, resolve)) }
    },
    recordExecDirect: () => 'direct',
    updateExec: (_sessionId, _entryId, changes) => {
      if (changes.outcome) settled.push(changes.outcome)
    },
    askRollout: () => Promise.resolve({ decision: 'stop' }),
    recordAlert: () => {},
    audit: (record) => audits.push(record),
    botGrants: (sessionId, standing) => {
      const of = sessions.get(sessionId)
      if (!of) return null
      const outside = standing?.outside ?? outsideTurns.has(sessionId)
      const grants = outside ? (of.outside ?? of.all) : of.all
      return {
        botName: 'Ops',
        canExec: true,
        servers: Object.entries(grants).map(([serverId, level]) => ({ serverId, level })),
      }
    },
    endAsk: (_sessionId, entryId) => cards.get(entryId)?.({ decision: 'ended' }),
    ...deps,
  })
  cleanups.push(() => tools.disconnectAll())
  const call = (sessionId: string, name: string, args: Record<string, unknown>) =>
    tools.call(name, args, { sessionId } as never)
  return {
    tools,
    sessions,
    outsideTurns,
    cards,
    settled,
    audits,
    run: (sessionId: string, at: TestServer, command: string) =>
      call(sessionId, SSH_EXEC, { servers: [at.server.alias], command }),
    call,
    set: (sessionId: string, all: Grants, outside?: Grants) => {
      sessions.set(sessionId, { all, ...(outside ? { outside } : {}) })
      tools.botAccess.changed()
    },
  }
}

const statusOf = (result: CallToolResult) =>
  (result.structuredContent as { status?: string } | undefined)?.status
const textOf = (result: CallToolResult) => (result.content[0] as { text: string }).text
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

function expectRevoked(result: CallToolResult, words: RegExp): void {
  expect(statusOf(result)).toBe('access_revoked')
  expect(textOf(result)).toMatch(words)
  expect(textOf(result)).toContain('not a network error')
}

describe('taking back what a Bot may use over SSH', { timeout: 20_000 }, () => {
  it.each([
    { when: 'after', command: 'wait', output: 'started' },
    { when: 'before', command: 'silent', output: '' },
  ])(
    'stops its command $when the server said it started, and leaves other connections open',
    async ({ command, output }) => {
      const [a, b] = [await sshd('alpha'), await sshd('beta')]
      const h = start([a.server, b.server])
      const both: Grants = { [a.server.id]: 'exec', [b.server.id]: 'exec' }
      for (const id of ['chat', 'work', 'other-bot']) h.set(id, both)

      const cut = [h.run('chat', a, command), h.run('work', a, command)]
      const kept = [h.run('chat', b, 'wait'), h.run('other-bot', a, 'wait'), h.run('me', a, 'wait')]
      await vi.waitFor(() => expect([a.asked, b.asked]).toEqual([4, 1]))
      // What the server sent on a connection arrives in order, so its first answers are here too.
      for (const id of ['chat', 'work']) expect(statusOf(await h.run(id, a, 'true'))).toBe('done')

      h.set('chat', { [b.server.id]: 'exec' })
      h.set('work', { [b.server.id]: 'exec' })
      for (const result of await Promise.all(cut)) {
        expectRevoked(result, /access to "alpha" was taken back.*may still be running/s)
        expect(textOf(result)).toContain(output)
        expect(result.structuredContent).toMatchObject({
          results: [{ remoteStarted: true, maybeStillRunning: true }],
        })
      }
      await vi.waitFor(() => expect(a.open.size).toBe(2))
      expect(b.open.size).toBe(1)
      expect(h.audits.filter((record) => record.action === 'revoke')).toMatchObject([
        { sessionId: 'chat', servers: ['alpha'] },
        { sessionId: 'work', servers: ['alpha'] },
      ])

      for (const stream of [...a.running, ...b.running]) {
        if (stream.writable) {
          stream.exit(0)
          stream.end()
        }
      }
      expect((await Promise.all(kept)).map(statusOf)).toEqual(['done', 'done', 'done'])
    },
  )

  it('says nothing runs when the command was never sent', async () => {
    const a = await sshd('alpha')
    const h = start([a.server])
    h.set('chat', { [a.server.id]: 'exec' })
    await h.run('chat', a, 'true')
    a.holdChannels = true
    const cut = h.run('chat', a, 'wait')
    await vi.waitFor(() => expect(a.held).toBe(1))
    h.set('chat', {})
    const result = await cut
    expectRevoked(result, /access to "alpha" was taken back/)
    expect(textOf(result)).not.toContain('may still be running')
    expect(result.structuredContent).toMatchObject({
      results: [{ remoteStarted: false, maybeStillRunning: false }],
    })
  })

  it('says the same of a command cut off by a lost connection, in any session', async () => {
    const a = await sshd('alpha')
    const h = start([a.server])
    const cut = h.run('me', a, 'silent')
    await vi.waitFor(() => expect(a.asked).toBe(1))
    for (const client of a.open) client.end()
    const result = await cut
    expect(statusOf(result)).toBe('disconnected_after_launch')
    expect(textOf(result)).toContain('may still be running')
  })

  it('closes connections kept for the next turn, forwards and one still being opened', async () => {
    const [idle, tunnel, slow] = [await sshd('idle'), await sshd('tunnel'), await sshd('slow')]
    const h = start([idle.server, tunnel.server, slow.server])
    const ids = [idle, tunnel, slow].map((at) => at.server.id)
    h.set('chat', Object.fromEntries(ids.map((id) => [id, 'exec'])))
    await h.run('chat', idle, 'true')
    const forwarded = await h.call('chat', SSH_FORWARD_PORT, { server: 'tunnel', remotePort: 9 })
    expect(forwarded.isError).toBeUndefined()
    slow.stall = true
    const connecting = h.run('chat', slow, 'true')
    await vi.waitFor(() => expect(slow.attempts).toBeGreaterThan(0))
    expect(h.tools.portForwards.list()).toHaveLength(1)

    h.set('chat', {})
    expectRevoked(await connecting, /access to "slow" was taken back/)
    expect(h.tools.portForwards.list()).toEqual([])
    await vi.waitFor(() =>
      expect([idle.open.size, tunnel.open.size, slow.open.size]).toEqual([0, 0, 0]),
    )
  })

  it('stops commands when access is lowered to reading, which connects again', async () => {
    const a = await sshd('alpha')
    const h = start([a.server])
    h.set('chat', { [a.server.id]: 'exec' })
    const running = h.run('chat', a, 'wait')
    await vi.waitFor(() => expect(a.running).toHaveLength(1))
    h.set('chat', { [a.server.id]: 'read' })
    expectRevoked(await running, /lowered to reading/)
    await vi.waitFor(() => expect(a.open.size).toBe(0))

    // Read-only grant refuses writable port forwards while still allowing read-only port listing.
    const fwdDenied = await h.call('chat', SSH_FORWARD_PORT, { server: 'alpha', remotePort: 9 })
    expect(fwdDenied.isError).toBe(true)
    expect(a.open.size).toBe(0)

    await h.call('chat', SSH_LIST_PORTS, { server: 'alpha' })
    expect(a.open.size).toBe(1)
    // Nothing it did needs more than reading, so a further change leaves it alone.
    h.set('chat', { [a.server.id]: 'read' })
    await settle()
    expect(a.open.size).toBe(1)
  })

  it('closes active port forwards when Bot access is lowered from exec to read (#13510)', async () => {
    const a = await sshd('alpha')
    const h = start([a.server])
    h.set('chat', { [a.server.id]: 'exec' })
    const ownForward = await h.call('chat', SSH_FORWARD_PORT, { server: 'alpha', remotePort: 9 })
    expect(ownForward.isError).toBeUndefined()
    expect(h.tools.portForwards.list('chat')).toHaveLength(1)

    h.set('chat', { [a.server.id]: 'read' })
    await vi.waitFor(() => expect(h.tools.portForwards.list('chat')).toEqual([]))
    await vi.waitFor(() => expect(a.open.size).toBe(0))

    // An outside-turn forward closes immediately when outside access drops to read, even while
    // owner turns still hold exec.
    h.set('group', { [a.server.id]: 'exec' }, { [a.server.id]: 'exec' })
    h.outsideTurns.add('group')
    const outsideForward = await h.call('group', SSH_FORWARD_PORT, {
      server: 'alpha',
      remotePort: 9,
    })
    expect(outsideForward.isError).toBeUndefined()
    expect(h.tools.portForwards.list('group')).toHaveLength(1)

    h.set('group', { [a.server.id]: 'exec' }, { [a.server.id]: 'read' })
    await vi.waitFor(() => expect(h.tools.portForwards.list('group')).toEqual([]))
  })

  it('counts what the user allowed the session apart from its grants', async () => {
    const a = await sshd('alpha')
    const h = start([a.server])
    const exec: Grants = { [a.server.id]: 'exec' }
    h.set('chat', exec)
    const own = h.run('chat', a, 'wait')
    await vi.waitFor(() => expect(a.running).toHaveLength(1))
    // The grant is gone, and what the user allowed in this session still covers its own turns.
    h.set('chat', exec, {})
    await settle()
    expect(a.open.size).toBe(1)
    a.running[0]!.exit(0)
    a.running[0]!.end()
    expect(statusOf(await own)).toBe('done')

    // A turn of someone else had only the grant.
    h.set('group', exec)
    h.outsideTurns.add('group')
    const theirs = h.run('group', a, 'wait')
    await vi.waitFor(() => expect(a.running).toHaveLength(2))
    h.set('group', exec, {})
    expectRevoked(await theirs, /taken back/)
  })

  it('closes what passes through a jump host it was granted, and only that', async () => {
    const jump = await sshd('bastion')
    const [behind, direct] = [await sshd('behind', jump), await sshd('direct')]
    const h = start([jump.server, behind.server, direct.server])
    const rest: Grants = { [behind.server.id]: 'exec', [direct.server.id]: 'exec' }
    h.set('chat', { ...rest, [jump.server.id]: 'exec' })
    h.set('ungranted', rest)
    const cut = h.run('chat', behind, 'wait')
    await h.run('chat', direct, 'true')
    await vi.waitFor(() => expect(behind.running).toHaveLength(1))
    await h.run('ungranted', behind, 'true')

    h.set('chat', rest)
    h.set('ungranted', rest)
    expectRevoked(await cut, /access to the jump host of "behind" was taken back/)
    await vi.waitFor(() => expect(behind.open.size).toBe(1))
    expect(direct.open.size).toBe(1)
    // The server itself is still granted, and a route needs no grant.
    expect(statusOf(await h.run('chat', behind, 'true'))).toBe('done')
  })

  it('ends a card that waits, and starts nothing the user approved too late', async () => {
    const a = await sshd('alpha')
    const h = start([a.server])
    h.set('group', { [a.server.id]: 'exec' })
    h.outsideTurns.add('group')
    const risky = 'sudo reboot'
    const waiting = h.run('group', a, risky)
    await vi.waitFor(() => expect(h.cards.size).toBe(1))
    h.set('group', {})
    expect(statusOf(await waiting)).toBe('ended')
    expect(h.settled).toEqual([{ kind: 'ended' }])

    h.set('group', { [a.server.id]: 'exec' })
    const late = h.run('group', a, risky)
    await vi.waitFor(() => expect(h.cards.size).toBe(2))
    h.sessions.set('group', { all: {} })
    h.cards.get('card-2')!({ decision: 'run', canary: false })
    expectRevoked(await late, /taken back/)
    expect(a.attempts).toBe(0)
  })

  it('closes what the session of a deleted Bot had open once the user has it', async () => {
    const a = await sshd('alpha')
    const h = start([a.server])
    h.set('work', { [a.server.id]: 'exec' })
    await h.run('work', a, 'true')
    expect(a.open.size).toBe(1)
    h.sessions.delete('work')
    h.tools.botAccess.changed()
    await vi.waitFor(() => expect(a.open.size).toBe(0))
  })
})

/** Logs its calls; `wait` never ends, and `-O exit` removes the socket like the real one. */
const FAKE_SSH = String.raw`
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(args) + '\n')
if (args.includes('-O')) {
  const socket = args[args.indexOf('-S') + 1]
  const end = () => fs.rmSync(socket, { force: true })
  require('node:net').connect(socket).on('error', end).on('close', end).resume()
} else if (args.at(-1) === 'wait') {
  process.stdout.write('started\n')
  setInterval(() => {}, 1000)
}
`

/** Listens in its working directory, whose own path may be too long for a socket's. */
const MASTER = String.raw`
const server = require('node:net').createServer((socket) => {
  socket.end()
  server.close(() => process.exit(0))
})
server.listen(process.argv[1], () => process.stdout.write('ready'))
`

describe.skipIf(process.platform === 'win32')('the same over the system ssh', () => {
  async function fake() {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-bot-ssh-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const script = join(dir, 'ssh.cjs')
    const log = join(dir, 'calls')
    const known = join(dir, 'known')
    const key = newKey().key
    await writeFile(script, FAKE_SSH)
    await writeFile(log, '')
    await writeFile(known, `10.0.1.11 ssh-ed25519 ${key.getPublicSSH().toString('base64')}\n`)
    const options = {
      program: {
        command: process.execPath,
        args: [script],
        env: { ...process.env, FAKE_SSH_LOG: log },
      },
      home: dir,
      controlDir: join(dir, 'c'),
      knownHostsFile: join(dir, 'kettu-known'),
      resolve: async (alias: string) => ({
        stdout: `host ${alias}\nuser deploy\nhostname 10.0.1.11\nport 22\nuserknownhostsfile ${known}`,
      }),
    }
    const calls = async (): Promise<string[][]> =>
      (await readFile(log, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[])
    return { dir, options, calls }
  }

  it('stops the command and closes the control connection', async () => {
    const { options, calls } = await fake()
    const server: ManagedSshServer = {
      id: 'sys',
      alias: 'sys',
      host: '10.0.1.11',
      port: 22,
      username: 'deploy',
      groups: [],
      tier: 'standard',
      note: '',
      signIn: 'ssh_config',
      updatedAt: 1,
    }
    const h = start([server], { systemTransport: options })
    h.set('chat', { sys: 'exec' })
    const at = { server } as TestServer
    const running = h.run('chat', at, 'wait')
    await vi.waitFor(async () =>
      expect((await calls()).some((c) => c.at(-1) === 'wait')).toBe(true),
    )
    const socket = h.tools.pool.systemControlPathFor('chat', 'sys')
    h.set('chat', {})
    expectRevoked(await running, /access to "sys" was taken back/)
    await h.tools.pool.flushSystemTeardowns()
    expect((await calls()).at(-1)).toEqual(expect.arrayContaining(['-S', socket, '-O', 'exit']))
    expect(statusOf(await h.call('chat', SSH_READ_FILE, { server: 'sys', path: '/x' }))).toBe(
      undefined,
    )
  })

  it('closes the control connections of a host that is gone, and no other', async () => {
    const { options, calls } = await fake()
    const transport = new SystemSshTransport(options)
    await transport.closeLeftControls()
    expect(await calls()).toEqual([])

    await mkdir(options.controlDir)
    const gone = spawnSync(process.execPath, ['-e', '']).pid
    const left = join(options.controlDir, `s-p${gone.toString(36)}-abc-1`)
    const ours = join(options.controlDir, `s-p${process.pid.toString(36)}-abc-1`)
    const unknown = join(options.controlDir, 's-abc-1')
    for (const file of [left, ours, unknown]) await writeFile(file, '')
    await transport.closeLeftControls()
    expect((await calls()).map((args) => args[args.indexOf('-S') + 1])).toEqual([left])
    await expect(access(left)).rejects.toThrow()
    await access(ours)
    await access(unknown)
  })

  it('closes the connections in the folders of hosts that are gone, and leaves every other', async () => {
    const { dir, options, calls } = await fake()
    const root = join(dir, 't')
    await mkdir(root)
    const gone = spawnSync(process.execPath, ['-e', '']).pid.toString(36)
    const running = process.pid.toString(36)

    /** A connection's process, which ends when it is told to over its socket. */
    async function master(folder: string, name: string): Promise<ChildProcess> {
      const child = spawn(process.execPath, ['-e', MASTER, name], {
        cwd: folder,
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      cleanups.push(() => child.kill('SIGKILL'))
      await new Promise((resolve) => child.stdout!.once('data', resolve))
      return child
    }
    async function folder(name: string): Promise<string> {
      const made = join(root, name)
      await mkdir(made, { mode: 0o700 })
      return made
    }

    const left = await folder('ks-left')
    const ended = [await master(left, `s-p${gone}-a-1`), await master(left, `s-p${gone}-a-2`)]
    const used = await folder('ks-used')
    const mixed = await folder('ks-mixed')
    const other = await folder('other')
    const target = await folder('target')
    const kept = [
      await master(used, `s-p${gone}-b-1`),
      await master(used, `s-p${running}-b-2`),
      await master(mixed, `s-p${gone}-c-1`),
      await master(other, `s-p${gone}-d-1`),
      await master(target, `s-p${gone}-e-1`),
    ]
    await writeFile(join(mixed, 'notes'), 'mine')
    await symlink(target, join(root, 'ks-link'))
    await folder('ks-empty')
    await writeFile(join(await folder('ks-file'), `s-p${gone}-f-1`), 'mine')
    await writeFile(join(root, 'ks-plain'), 'mine')

    await new SystemSshTransport({ ...options, fallbackRoot: root }).closeLeftControls()

    expect((await calls()).map((args) => args[args.indexOf('-S') + 1]).sort()).toEqual([
      join(left, `s-p${gone}-a-1`),
      join(left, `s-p${gone}-a-2`),
    ])
    await vi.waitFor(() => expect(ended.map((child) => child.exitCode)).toEqual([0, 0]))
    expect(kept.map((child) => child.exitCode ?? child.signalCode)).toEqual(kept.map(() => null))
    expect((await readdir(root)).sort()).toEqual(
      [
        'ks-empty',
        'ks-file',
        'ks-link',
        'ks-mixed',
        'ks-plain',
        'ks-used',
        'other',
        'target',
      ].sort(),
    )
    expect((await readdir(used)).length).toBe(2)
    expect(await readFile(join(mixed, 'notes'), 'utf8')).toBe('mine')
    expect(await readFile(join(root, 'ks-file', `s-p${gone}-f-1`), 'utf8')).toBe('mine')
  })
})
