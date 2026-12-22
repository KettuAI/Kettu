import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { connect as netConnect, createServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentProtocol,
  Server as SshServer,
  utils as sshUtils,
  type AuthContext,
  type Connection,
  type ParsedKey,
} from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import type { SshSignInAsk } from '@shared/ssh-sign-in'
import type {
  ManagedSshServer,
  SshCredentialMeta,
  SshSecretsPush,
  SshVaultSnapshot,
} from '@shared/ssh-vault'
import { formatHostKeyFingerprint } from '../../main/ssh-secrets'
import { SshClientPool } from './client-pool'
import { SshSignInError, SshSignIns, type SshSignInTimings } from './sign-in'
import { hopConfig, namesQuestions, openMaster } from './system-sign-in'
import { SSH_EXEC, SshTools } from './tools'

/** An answer nothing but the server may ever see. */
const CANARY = 'canary-7f3a9c'
/** The server's own words, which only the window may see. */
const SECRET_TEXT = 'server-words-51be'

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

interface Round {
  title?: string
  instructions?: string
  prompts: { prompt: string; echo: boolean }[]
  answers: string[]
}

const code = (answer = CANARY): Round => ({
  title: 'Two-step sign-in',
  instructions: SECRET_TEXT,
  prompts: [{ prompt: 'Verification code: ', echo: false }],
  answers: [answer],
})

interface TestServer {
  port: number
  hostKey: ParsedKey
  connections: number
  open: Set<Connection>
  commands: string[]
  keyboardStarts: number
}

/** A server that takes `rounds` at keyboard-interactive, after `key` when that is given. */
async function sshd(options: { rounds: Round[] | null; key?: ParsedKey }): Promise<TestServer> {
  const host = newKey()
  const sockets = new Set<Socket>()
  const state: TestServer = {
    port: 0,
    hostKey: host.key,
    connections: 0,
    open: new Set(),
    commands: [],
    keyboardStarts: 0,
  }
  const server = new SshServer({ hostKeys: [host.pem] }, (client) => {
    state.connections++
    state.open.add(client)
    client.on('error', () => {})
    client.once('close', () => state.open.delete(client))
    let keyPassed = options.key === undefined
    client.on('authentication', (ctx: AuthContext) => {
      if (!keyPassed) {
        if (ctx.method !== 'publickey' || !ctx.key.data.equals(options.key!.getPublicSSH())) {
          ctx.reject(['publickey'])
        } else if (!ctx.signature) ctx.accept()
        else if (options.rounds) {
          keyPassed = true
          ctx.reject(['keyboard-interactive'], true)
        } else ctx.accept()
        return
      }
      if (ctx.method !== 'keyboard-interactive' || !options.rounds) {
        ctx.reject(['keyboard-interactive'])
        return
      }
      state.keyboardStarts++
      const left = [...options.rounds]
      const next = (): void => {
        const round = left.shift()
        if (!round) {
          ctx.accept()
          return
        }
        ctx.prompt(round.prompts, round.title ?? '', round.instructions ?? '', (answers) => {
          if (JSON.stringify(answers) === JSON.stringify(round.answers)) next()
          else ctx.reject(['keyboard-interactive'])
        })
      }
      next()
    })
    client.on('ready', () => {
      client.on('tcpip', (accept, _reject, info) => {
        const stream = accept()
        const socket = netConnect(info.destPort, '127.0.0.1')
        sockets.add(socket)
        socket.on('error', () => stream.destroy())
        stream.on('error', () => socket.destroy())
        socket.once('close', () => sockets.delete(socket))
        stream.pipe(socket).pipe(stream)
      })
      client.on('session', (accept) => {
        accept().on('exec', (acceptExec, _reject, info) => {
          state.commands.push(info.command)
          const stream = acceptExec()
          stream.write(`ran ${info.command}\n`)
          stream.exit(0)
          stream.end()
        })
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  state.port = (server.address() as AddressInfo).port
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy()
    for (const client of state.open) client.end()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return state
}

interface Desk {
  signIns: SshSignIns
  asks: SshSignInAsk[]
  events: HostEvent[]
}

/** Two windows, of which `front` has the user at it; `reply` is what they do with a question. */
function desk(
  reply: (ask: SshSignInAsk, answer: (answers: string[] | null) => void) => void,
  options: { front?: string | null; attended?: boolean; timings?: Partial<SshSignInTimings> } = {},
): Desk {
  const front = options.front === undefined ? 'port-2' : options.front
  const asks: SshSignInAsk[] = []
  const events: HostEvent[] = []
  const signIns: SshSignIns = new SshSignIns({
    ports: () => ({ first: ['port-1'], others: ['port-2'] }),
    attended: () => options.attended ?? true,
    timings: { firstMs: 10, offerMs: 200, ...options.timings },
    send: (ports, event) => {
      events.push(event)
      if (event.type === 'ssh.signInOffer' && front && ports.includes(front)) {
        queueMicrotask(() => signIns.claim(front, event.askId))
      }
      if (event.type === 'ssh.signInAsk') {
        expect(ports).toEqual([front])
        asks.push(event.ask)
        const { askId, round } = event.ask
        // Another window can neither take the question over nor answer it.
        expect(signIns.claim('port-1', askId)).toBe(false)
        expect(signIns.answer('port-1', askId, round, [CANARY])).toBe(false)
        reply(event.ask, (answers) => signIns.answer(front!, askId, round, answers))
      }
    },
  })
  return { signIns, asks, events }
}

const typed: Parameters<typeof desk>[0] = (ask, answer) =>
  setImmediate(() => answer(ask.prompts.map(() => CANARY)))

/** The pool, and what a server is called in it, over one of the two ways Kettu connects. */
interface Path {
  pool: SshClientPool
  server(
    name: string,
    at: TestServer,
    options?: { key?: string; jump?: ManagedSshServer },
  ): Promise<ManagedSshServer>
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  secrets: SshSecretsPush
  /** Everything this way wrote down. */
  written(): Promise<string>
}

function base(name: string, at: TestServer): ManagedSshServer {
  return {
    id: `id-${name}`,
    alias: name,
    host: '127.0.0.1',
    port: at.port,
    username: 'deploy',
    groups: [],
    tier: 'standard',
    note: '',
    source: 'manual',
    updatedAt: 1,
  }
}

async function ssh2Path(): Promise<Path> {
  const pool = new SshClientPool()
  const path: Path = {
    pool,
    servers: [],
    credentials: [],
    secrets: { byId: {}, plainText: false },
    written: async () => '',
    server: async (name, at, options = {}) => {
      const credentialId = `cred-${name}`
      path.credentials.push({
        id: credentialId,
        name,
        authType: options.key ? 'managed_key' : 'managed_password',
        updatedAt: 1,
      })
      path.secrets.byId[credentialId] = options.key
        ? { privateKey: options.key }
        : { password: 'saved-password' }
      const server: ManagedSshServer = {
        ...base(name, at),
        signIn: 'credential',
        credentialId,
        ...(options.jump ? { jumpServerId: options.jump.id } : {}),
        hostKey: {
          algorithm: at.hostKey.type,
          fingerprint: formatHostKeyFingerprint(at.hostKey.getPublicSSH()),
          verifiedAt: 1,
        },
      }
      path.servers.push(server)
      return server
    },
  }
  cleanups.push(() => pool.disconnectAll())
  return path
}

/** The system's ssh with a home, config and known_hosts of the test's own; never the user's. */
async function systemPath(): Promise<Path> {
  const root = await mkdtemp('/tmp/ktsi-')
  const home = join(root, 'home')
  const controlDir = join(root, 'c')
  await mkdir(join(home, '.ssh'), { recursive: true, mode: 0o700 })
  const config = join(home, '.ssh', 'config')
  const known = join(home, '.ssh', 'known_hosts')
  await writeFile(known, '')
  await writeFile(
    config,
    `UserKnownHostsFile ${known}\nGlobalKnownHostsFile /dev/null\nIdentityAgent none\n` +
      `IdentitiesOnly yes\nIdentityFile ${join(home, 'none')}\n`,
  )
  const pool = new SshClientPool({
    home,
    controlDir,
    knownHostsFile: join(home, 'kettu-known-hosts'),
  })
  cleanups.push(async () => {
    pool.disconnectAll()
    await pool.flushSystemTeardowns()
    await rm(root, { recursive: true, force: true })
  })
  const path: Path = {
    pool,
    servers: [],
    credentials: [],
    secrets: { byId: {}, plainText: false },
    written: async () => {
      let all = ''
      for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
        all += `${entry.name}\n`
        if (entry.isFile()) all += await readFile(join(entry.parentPath, entry.name), 'utf8')
      }
      return all
    },
    server: async (name, at, options = {}) => {
      let identity = ''
      if (options.key) {
        const file = join(home, `key-${name}`)
        await writeFile(file, options.key, { mode: 0o600 })
        await chmod(file, 0o600)
        identity = `  IdentityFile ${file}\n`
      }
      await writeFile(
        config,
        `Host ${name}\n  HostName 127.0.0.1\n  Port ${at.port}\n  User deploy\n${identity}` +
          (options.jump ? `  ProxyJump ${options.jump.alias}\n` : ''),
        { flag: 'a' },
      )
      await writeFile(
        known,
        `[127.0.0.1]:${at.port} ${at.hostKey.type} ${at.hostKey.getPublicSSH().toString('base64')}\n`,
        { flag: 'a' },
      )
      const server: ManagedSshServer = { ...base(name, at), signIn: 'ssh_config' }
      path.servers.push(server)
      return server
    },
  }
  return path
}

function run(
  path: Path,
  server: ManagedSshServer,
  signIns: SshSignIns,
  command: string,
  options: { session?: string; signal?: AbortSignal } = {},
) {
  const sessionId = options.session ?? 'session-1'
  return path.pool.exec({
    sessionId,
    server,
    allServers: path.servers,
    credentials: path.credentials,
    secrets: path.secrets,
    command,
    signal: options.signal,
    signIn: signIns.forSession(sessionId),
  })
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason as Error,
  )
  if (!error) throw new Error('It did not fail')
  for (const secret of [CANARY, SECRET_TEXT, 'Verification code']) {
    expect(`${error.message}\n${error.stack}\n${JSON.stringify(error)}`).not.toContain(secret)
  }
  return error
}

function systemSshNamesQuestions(): boolean {
  if (process.platform === 'win32') return false
  try {
    return namesQuestions(execFileSync('sh', ['-c', 'ssh -V 2>&1'], { encoding: 'utf8' }))
  } catch {
    return false
  }
}

const PATHS = [
  { name: 'ssh2', open: ssh2Path, skip: false },
  { name: 'system ssh', open: systemPath, skip: !systemSshNamesQuestions() },
]

for (const { name, open, skip } of PATHS) {
  describe.skipIf(skip)(`sign-in by the user over ${name}`, { timeout: 30_000 }, () => {
    it('asks once for commands that start together and later ones, over one connection', async () => {
      const at = await sshd({ rounds: [code()] })
      const path = await open()
      const server = await path.server('box', at)
      const { signIns, asks, events } = desk(typed)

      const first = await Promise.all(
        ['a', 'b', 'c'].map((command) => run(path, server, signIns, command)),
      )
      expect(first.map((out) => out.stdout)).toEqual(['ran a\n', 'ran b\n', 'ran c\n'])
      path.pool.disconnectSession('session-1', { keepHeld: true })
      expect((await run(path, server, signIns, 'd')).stdout).toBe('ran d\n')

      expect(asks).toHaveLength(1)
      expect(asks[0]).toMatchObject({
        server: 'box',
        address: `deploy@127.0.0.1:${at.port}`,
        sessionId: 'session-1',
        prompts: [{ text: 'Verification code:', echo: false }],
      })
      expect(asks[0]!.instructions).toContain(SECRET_TEXT)
      expect(at.keyboardStarts).toBe(1)
      expect(at.open.size).toBe(1)
      expect([...at.commands].sort()).toEqual(['a', 'b', 'c', 'd'])
      expect(events.at(-1)).toMatchObject({ type: 'ssh.signInEnded', reason: 'done' })

      expect(JSON.stringify([first, events])).not.toContain(CANARY)
      expect(JSON.stringify(first)).not.toContain(SECRET_TEXT)
      const written = await path.written()
      expect(written).not.toContain(CANARY)
      expect(written).not.toContain('askpass')
    })

    it('never shares the connection with another session', async () => {
      const at = await sshd({ rounds: [code()] })
      const path = await open()
      const server = await path.server('box', at)
      const { signIns, asks } = desk(typed)
      await run(path, server, signIns, 'a')
      await run(path, server, signIns, 'b', { session: 'session-2' })
      expect(asks.map((ask) => ask.sessionId)).toEqual(['session-1', 'session-2'])
      path.pool.disconnectSession('session-1')
      await vi.waitFor(() => expect(at.open.size).toBe(1))
    })

    it('closes it when the user stops the turn, and only the next command asks again', async () => {
      const at = await sshd({ rounds: [code()] })
      const path = await open()
      const server = await path.server('box', at)
      const { signIns, asks } = desk(typed)
      await run(path, server, signIns, 'a')
      path.pool.disconnectSession('session-1', { keepHeld: true, closeSignedIn: true })
      await vi.waitFor(() => expect(at.open.size).toBe(0))
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(asks).toHaveLength(1)
      await run(path, server, signIns, 'b')
      expect(asks).toHaveLength(2)
    })

    it('does not connect again on its own after the server dropped it', async () => {
      const at = await sshd({ rounds: [code()] })
      const path = await open()
      const server = await path.server('box', at)
      const { signIns, asks } = desk(typed)
      await run(path, server, signIns, 'a')
      const { connections } = at
      for (const client of at.open) client.end()
      await vi.waitFor(() => expect(at.open.size).toBe(0))
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(at.connections).toBe(connections)
      expect(asks).toHaveLength(1)
    })

    it('takes several rounds, several questions and a round without any', async () => {
      const at = await sshd({
        rounds: [
          {
            prompts: [
              { prompt: 'First: ', echo: false },
              { prompt: 'Second: ', echo: true },
            ],
            answers: ['one "$x"', '\u53e3\u4ee4 `y`'],
          },
          { instructions: 'Wait for it', prompts: [], answers: [] },
          { prompts: [{ prompt: 'Third: ', echo: false }], answers: ['three\\n'] },
        ],
      })
      const path = await open()
      const server = await path.server('box', at)
      const answers: Record<string, string> = {
        'First:': 'one "$x"',
        'Second:': '\u53e3\u4ee4 `y`',
        'Third:': 'three\\n',
      }
      const { signIns, asks } = desk((ask, answer) =>
        setImmediate(() => answer(ask.prompts.map((prompt) => answers[prompt.text]!))),
      )
      expect((await run(path, server, signIns, 'a')).exitCode).toBe(0)
      expect(asks.flatMap((ask) => ask.prompts.map((prompt) => prompt.text))).toEqual([
        'First:',
        'Second:',
        'Third:',
      ])
    })

    it('uses the saved key first and asks only for the second step', async () => {
      const { pem, key } = newKey()
      const at = await sshd({ key, rounds: [code()] })
      const path = await open()
      const server = await path.server('box', at, { key: pem })
      const { signIns, asks } = desk(typed)
      expect((await run(path, server, signIns, 'a')).exitCode).toBe(0)
      expect(asks).toHaveLength(1)
    })

    it('never asks when the saved key is enough', async () => {
      const { pem, key } = newKey()
      const at = await sshd({ key, rounds: null })
      const path = await open()
      const server = await path.server('box', at, { key: pem })
      const { signIns, events } = desk(typed)
      expect((await run(path, server, signIns, 'a')).exitCode).toBe(0)
      expect(events).toEqual([])
      expect(at.connections).toBe(1)
    })

    it('stops at a wrong answer, once for all commands that waited', async () => {
      const at = await sshd({ rounds: [code('another')] })
      const path = await open()
      const server = await path.server('box', at)
      const { signIns, asks, events } = desk(typed)
      const errors = await Promise.all(
        ['a', 'b'].map((command) => failure(run(path, server, signIns, command))),
      )
      for (const error of errors) {
        expect(error).toBeInstanceOf(SshSignInError)
        expect((error as SshSignInError).reason).toBe('rejected')
      }
      expect(asks).toHaveLength(1)
      expect(at.keyboardStarts).toBe(1)
      expect(at.commands).toEqual([])
      expect(events.at(-1)).toMatchObject({ type: 'ssh.signInEnded', reason: 'rejected' })
      await vi.waitFor(() => expect(at.open.size).toBe(0))
    })

    it.each([
      ['cancelled', desk((_ask, answer) => setImmediate(() => answer(null)))],
      ['timeout', desk(() => {}, { timings: { waitMs: 1500 } })],
      ['away', desk(typed, { front: null })],
      ['away', desk(typed, { attended: false })],
    ] as const)('stops when it is %s', async (reason, { signIns, asks, events }) => {
      const at = await sshd({ rounds: [code()] })
      const path = await open()
      const server = await path.server('box', at)
      const error = await failure(run(path, server, signIns, 'a'))
      expect(error).toMatchObject({ name: 'SshSignInError', reason })
      expect(error.message).toContain('Do not retry on your own')
      expect(asks).toHaveLength(reason === 'away' ? 0 : 1)
      // With nobody there the server is not even asked to send its question.
      if (reason === 'away') expect(at.keyboardStarts).toBe(0)
      const { connections } = at
      const told = events.length
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(at.connections).toBe(connections)
      expect(events).toHaveLength(told)
      expect(at.commands).toEqual([])
      await vi.waitFor(() => expect(at.open.size).toBe(0))
    })

    it('ends with the window that shows it, and with the command that waits', async () => {
      const at = await sshd({ rounds: [code()] })
      const path = await open()
      const server = await path.server('box', at)
      const gone: Desk = desk(() => setImmediate(() => gone.signIns.portClosed('port-2')))
      expect(await failure(run(path, server, gone.signIns, 'a'))).toMatchObject({ reason: 'away' })

      const stop = new AbortController()
      const stopped = desk(() => setImmediate(() => stop.abort()))
      await failure(run(path, server, stopped.signIns, 'b', { signal: stop.signal }))
      await vi.waitFor(() =>
        expect(stopped.events.at(-1)).toMatchObject({ type: 'ssh.signInEnded', reason: 'closed' }),
      )
      await vi.waitFor(() => expect(at.open.size).toBe(0))
      expect(at.commands).toEqual([])
    })

    it('says which question is the jump host\u2019s, and which the server\u2019s', async () => {
      const gate = await sshd({ rounds: [code('gate')] })
      const at = await sshd({ rounds: [code('box')] })
      const path = await open()
      const jump = await path.server('gate', gate)
      const server = await path.server('box', at, { jump })
      const { signIns, asks } = desk((ask, answer) =>
        setImmediate(() => answer([ask.jumpFor ? 'gate' : 'box'])),
      )
      expect((await run(path, server, signIns, 'a')).stdout).toBe('ran a\n')
      expect((await run(path, server, signIns, 'b')).stdout).toBe('ran b\n')
      expect(asks.map((ask) => [ask.jumpFor, ask.address.split(':')[0]])).toEqual([
        ['box', 'deploy@127.0.0.1'],
        [undefined, 'deploy@127.0.0.1'],
      ])
      expect(asks[1]!.server).toBe('box')
    })

    it('lets a check from Settings go through it, in the window that asked', async () => {
      const at = await sshd({ rounds: [code()] })
      const path = await open()
      const server = await path.server('box', at)
      const { signIns, asks } = desk(typed)
      const probe = (signIn?: Parameters<SshClientPool['probeServers']>[4]) =>
        path.pool.probeServers([server], path.servers, path.credentials, path.secrets, signIn)
      expect((await probe())[0]).toMatchObject({ status: 'auth_failed' })
      expect(asks).toHaveLength(0)
      expect((await probe(signIns.forPort('port-2')))[0]).toMatchObject({ status: 'verified' })
      expect(asks).toMatchObject([{ sessionId: null }])
      const [away] = await probe(signIns.forPort('port-1'))
      expect(away).toMatchObject({ status: 'auth_failed', errorCode: 'sign_in_needed' })
      expect(JSON.stringify(away)).not.toContain(SECRET_TEXT)
      await vi.waitFor(() => expect(at.open.size).toBe(0))
    })

    it('tells the agent and the audit nothing the server or the user wrote', async () => {
      const path = await open()
      const good = await path.server('good', await sshd({ rounds: [code()] }))
      await path.server('bad', await sshd({ rounds: [code('another')] }))
      const { signIns, asks } = desk(typed)
      const kept: unknown[] = []
      const keep = (...values: unknown[]): void => void kept.push(...values)
      const vault: SshVaultSnapshot = {
        enabled: true,
        servers: path.servers,
        credentials: path.credentials,
      } as SshVaultSnapshot
      const tools = new SshTools({
        hostName: () => 'Test',
        vault: () => vault,
        secrets: () => path.secrets,
        sessionMode: () => ({
          mode: 'full_access',
          tier: 'full',
          unattended: false,
          agentName: 'Agent',
        }),
        askAccess: () => null,
        settleAccess: keep,
        askExec: () => ({
          entryId: 'exec-1',
          answer: Promise.resolve({ decision: 'run', canary: false }),
        }),
        recordExecDirect: (_session, draft) => {
          keep(draft)
          return 'exec-1'
        },
        updateExec: keep,
        askRollout: () => Promise.resolve({ decision: 'stop' }),
        recordAlert: keep,
        audit: keep,
        signIn: (sessionId) => signIns.forSession(sessionId),
      })
      vi.spyOn(tools.pool, 'exec').mockImplementation((options) => path.pool.exec(options))
      vi.spyOn(tools.pool, 'isServerHostTrusted').mockResolvedValue(true)
      const result = await tools.call(SSH_EXEC, { servers: ['good', 'bad'], command: 'uptime' }, {
        sessionId: 'session-1',
      } as never)
      expect(good.alias).toBe('good')
      expect(asks).toHaveLength(2)
      const told = JSON.stringify([result, kept])
      expect(told).toContain('the user has to sign in')
      expect(told).toContain('ran uptime')
      for (const secret of [CANARY, SECRET_TEXT, 'Verification code', 'Two-step sign-in']) {
        expect(told).not.toContain(secret)
      }
      tools.disconnectAll()
    })

    it('still refuses a server whose host key is not trusted, before any question', async () => {
      const at = await sshd({ rounds: [code()] })
      const other = await sshd({ rounds: [code()] })
      const path = await open()
      const server = await path.server('box', { ...at, hostKey: other.hostKey })
      const { signIns, events } = desk(typed)
      await failure(run(path, server, signIns, 'a'))
      expect(events).toEqual([])
      expect(at.keyboardStarts).toBe(0)
    })
  })
}

describe('sign-in by the user, one path alone', { timeout: 30_000 }, () => {
  it('asks after an SSH agent\u2019s key passed the first step', async () => {
    const { key } = newKey()
    const at = await sshd({ key, rounds: [code()] })
    const path = await ssh2Path()
    const dir = await mkdtemp(join(tmpdir(), 'ktsi-'))
    const socketPath =
      process.platform === 'win32' ? String.raw`\\.\pipe\ktsi-${process.pid}` : join(dir, 'a')
    const agent = createServer((socket) => {
      const protocol = new AgentProtocol(false)
      protocol.on('identities', (request) => protocol.getIdentitiesReply(request, [key]))
      protocol.on('sign', (request, _key, data) =>
        protocol.signReply(request, key.sign(data) as Buffer),
      )
      socket.on('error', () => {})
      socket.pipe(protocol).pipe(socket)
    })
    await new Promise<void>((resolve) => agent.listen(socketPath, resolve))
    cleanups.push(async () => {
      await new Promise<void>((resolve) => agent.close(() => resolve()))
      await rm(dir, { recursive: true, force: true })
    })
    const server = await path.server('box', at)
    path.credentials[0] = {
      ...path.credentials[0]!,
      authType: 'ssh_agent',
      agentProvider: 'custom',
      agentSocketPath: socketPath,
    }
    const { signIns, asks } = desk(typed)
    expect((await run(path, server, signIns, 'a')).exitCode).toBe(0)
    expect(asks).toHaveLength(1)
  })

  // As in Debian and Ubuntu, whose ssh starts the script for them and stops it at once.
  it.skipIf(process.platform === 'win32')(
    'shows instructions ssh hands to the script, and never as a question',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ktsi-'))
      cleanups.push(() => rm(dir, { recursive: true, force: true }))
      const ssh = join(dir, 'ssh')
      await writeFile(
        ssh,
        `#!/bin/sh
for text in 'Two-step sign-in' '(root@elsewhere) ${SECRET_TEXT}' 'Confirm user presence for key X'; do
  SSH_ASKPASS_PROMPT=none "$SSH_ASKPASS" "$text" &
  kill "$!"
  wait "$!"
done
"$SSH_ASKPASS" '(deploy@box) Verification code: ' >"$0.answer" || exit 1
for last; do :; done
eval "\${last#LocalCommand=}"
exec sleep 30
`,
        { mode: 0o700 },
      )
      const { signIns, asks } = desk(typed)
      const master = await openMaster({
        program: { command: ssh, args: [] },
        args: (ready) => ready,
        askDir: dir,
        platform: process.platform,
        flow: signIns.forSession('session-1')('box'),
        target: { name: 'box', address: 'deploy@box' },
        signal: new AbortController().signal,
      })
      expect(asks).toMatchObject([
        {
          server: 'box',
          instructions: `Two-step sign-in\n\n(root@elsewhere) ${SECRET_TEXT}`,
          prompts: [{ text: 'Verification code:', echo: false }],
        },
      ])
      expect(await readFile(`${ssh}.answer`, 'utf8')).toBe(`${CANARY}\n`)
      master.close()
      await master.closed
    },
  )

  it('lets no hop of the system ssh ask for more than keyboard-interactive, once', () => {
    const config = hopConfig(true, ['/home/a b/.ssh/config'])
    expect(config).toContain('PasswordAuthentication no\n')
    expect(config).toContain('NumberOfPasswordPrompts 1\n')
    expect(config).not.toMatch(/StrictHostKeyChecking/)
    expect(config.trimEnd().endsWith('Include "/home/a b/.ssh/config"')).toBe(true)
    expect(hopConfig(false, [])).toContain('BatchMode yes\n')
  })

  it('needs an ssh that names the connection a question belongs to', () => {
    expect(namesQuestions('OpenSSH_8.4p1 Debian-5')).toBe(false)
    expect(namesQuestions('OpenSSH_8.5p1, LibreSSL 3.2')).toBe(true)
    expect(namesQuestions('OpenSSH_10.0p2, OpenSSL 3')).toBe(true)
    expect(namesQuestions('Sun_SSH_2.0')).toBe(false)
  })
})
