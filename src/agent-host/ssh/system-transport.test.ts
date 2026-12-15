import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ManagedSshServer, SshSecretsPush } from '@shared/ssh-vault'
import { sshProblem, type SshProgram } from '../../remote-host/ssh'
import { sshKnownHostsFile, upsertKettuKnownHost } from '../../main/ssh-known-hosts'
import { formatHostKeyFingerprint } from '../../main/ssh-secrets'
import { SshPortForwardManager } from './port-forward'
import { buildRemoteReadFileCommand, SystemSshTransport } from './system-transport'
import {
  classifyAuthFailureReason,
  classifyUnreachableCause,
  isGitOnlySshBanner,
  parseRemoteOsOutput,
  SshHostKeyMismatchError,
  SshUnverifiedHostError,
} from './transport'

const FAKE_PUBKEY_BUF = Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from('ssh-ed25519', 'ascii'),
  Buffer.from([0, 0, 0, 32]),
  Buffer.alloc(32, 7),
])
const FAKE_PUBKEY_B64 = FAKE_PUBKEY_BUF.toString('base64')
const FAKE_PUBKEY_FP = formatHostKeyFingerprint(FAKE_PUBKEY_BUF)

const FAKE_PUBKEY2_BUF = Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from('ssh-ed25519', 'ascii'),
  Buffer.from([0, 0, 0, 32]),
  Buffer.alloc(32, 9),
])
const FAKE_PUBKEY2_B64 = FAKE_PUBKEY2_BUF.toString('base64')
const FAKE_PUBKEY2_FP = formatHostKeyFingerprint(FAKE_PUBKEY2_BUF)

/**
 * Fake `ssh` runner invoked via `process.execPath <script>`, logging every invocation to a JSONL
 * file and simulating exec, ControlMaster `-O exit`, host-key capture, error codes, and `-W` TCP
 * stdio forwarding without requiring a real sshd.
 */
const FAKE_SSH_SCRIPT = String.raw`
const fs = require('node:fs')
const net = require('node:net')

const logFile = process.env.FAKE_SSH_LOG
const mode = process.env.FAKE_SSH_MODE || 'ok'
const pubkeyB64 = process.env.FAKE_SSH_PUBKEY || ''
const args = process.argv.slice(2)

if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify(args) + '\n')
}

function optValue(prefix) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-o' && typeof args[i + 1] === 'string' && args[i + 1].startsWith(prefix)) {
      return args[i + 1].slice(prefix.length)
    }
  }
  return ''
}

// Handle ControlMaster exit (-S <sock> -O exit).
const sIdx = args.indexOf('-S')
const oIdx = args.indexOf('-O')
if (sIdx >= 0 && oIdx >= 0 && args[oIdx + 1] === 'exit') {
  const sock = args[sIdx + 1]
  try { fs.unlinkSync(sock) } catch {}
  process.exit(0)
}

// Simulate creating the ControlMaster socket when ControlMaster=auto is passed.
const controlMaster = optValue('ControlMaster=')
const controlPath = optValue('ControlPath=')
if (controlMaster === 'auto' && controlPath && controlPath !== 'none') {
  try { fs.writeFileSync(controlPath, 'master') } catch {}
}

// Handle -W host:port stdio TCP forwarding.
const wIdx = args.indexOf('-W')
if (wIdx >= 0) {
  const target = args[wIdx + 1] || ''
  const lastColon = target.lastIndexOf(':')
  const host = target.slice(0, lastColon).replace(/^\[|\]$/g, '')
  const port = Number(target.slice(lastColon + 1))
  const sock = net.connect({ host, port }, () => {
    process.stdin.pipe(sock)
    sock.pipe(process.stdout)
  })
  sock.on('error', (err) => {
    process.stderr.write('channel 0: open failed: ' + err.message + '\n')
    process.exit(255)
  })
  sock.on('close', () => process.exit(0))
  process.stdin.on('end', () => sock.end())
  return
}

// Host key capture mode: StrictHostKeyChecking=accept-new + PreferredAuthentications=none.
const strict = optValue('StrictHostKeyChecking=')
const prefAuth = optValue('PreferredAuthentications=')
if (strict === 'accept-new' && prefAuth === 'none') {
  const khRaw = optValue('UserKnownHostsFile=')
  const firstFile = khRaw.startsWith('"') ? khRaw.slice(1, khRaw.indexOf('"', 1)) : khRaw.split(' ')[0]
  if (firstFile && pubkeyB64) {
    fs.writeFileSync(firstFile, '10.0.1.11 ssh-ed25519 ' + pubkeyB64 + '\n')
  }
  process.stderr.write('Permission denied (publickey).\n')
  process.exit(255)
}

if (mode === 'host_unknown') {
  process.stderr.write('No ED25519 host key is known for 10.0.1.11 and you have requested strict checking.\nHost key verification failed.\n')
  process.exit(255)
}
if (mode === 'host_changed') {
  process.stderr.write('@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nED25519 host key for 10.0.1.11 has changed and you have requested strict checking.\nHost key verification failed.\n')
  process.exit(255)
}
if (mode === 'auth_password') {
  process.stderr.write('admin@nas.local: Permission denied (publickey,password).\n')
  process.exit(255)
}
if (mode === 'bad_key_format') {
  process.stderr.write('Load key "/Users/me/.ssh/server.ppk": invalid format\nPermission denied (publickey).\n')
  process.exit(255)
}
if (mode === 'unreachable_timeout') {
  process.stderr.write('ssh: connect to host 198.51.100.24 port 22: Operation timed out\n')
  process.exit(255)
}
if (mode === 'git_banner') {
  process.stdout.write("Hi alex! You've successfully authenticated, but GitHub does not provide shell access.\n")
  process.exit(1)
}
if (mode === 'slow_ok') {
  process.stdout.write('started\n')
  setTimeout(() => {
    process.stdout.write('finished\n')
    process.exit(0)
  }, 80)
  return
}
if (mode === 'mid_disconnect') {
  process.stdout.write('installing...\n')
  process.stderr.write('client_loop: send disconnect: Broken pipe\n')
  process.exit(255)
}
if (mode === 'read_file_text') {
  process.stdout.write('__KETTU_SIZE__=24\nline1\nline2\nline3\nline4\n')
  process.exit(0)
}
if (mode === 'read_file_binary') {
  process.stdout.write(Buffer.concat([Buffer.from('__KETTU_SIZE__=8\n'), Buffer.from([0x89, 0x50, 0x00, 0x47])]))
  process.exit(0)
}
if (mode === 'read_file_enoent') {
  process.stderr.write('__KETTU_ERR__:ENOENT\n')
  process.exit(2)
}

const sepIdx = args.indexOf('--')
const remoteCmd = sepIdx >= 0 ? args[sepIdx + 2] || '' : ''
if (remoteCmd.includes('__KETTU_OS__=')) {
  process.stdout.write('__KETTU_OS__=Linux|Ubuntu 24.04.1 LTS\n')
  process.exit(0)
}
process.stdout.write('ran:' + remoteCmd + '\n')
process.exit(0)
`

describe('SystemSshTransport and SSH problem classification', () => {
  let dir = ''
  let scriptPath = ''
  let logFile = ''

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-sys-ssh-'))
    scriptPath = path.join(dir, 'fake-ssh.cjs')
    logFile = path.join(dir, 'calls.jsonl')
    await writeFile(scriptPath, FAKE_SSH_SCRIPT)
    await chmod(scriptPath, 0o755)
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function fakeProgram(mode: string, pubkey = FAKE_PUBKEY_B64): SshProgram {
    return {
      command: process.execPath,
      args: [scriptPath],
      env: {
        ...process.env,
        FAKE_SSH_LOG: logFile,
        FAKE_SSH_MODE: mode,
        FAKE_SSH_PUBKEY: pubkey,
      },
    }
  }

  function makeServer(overrides: Partial<ManagedSshServer> = {}): ManagedSshServer {
    return {
      id: 'srv-1',
      alias: 'prod-web-01',
      host: '10.0.1.11',
      port: 22,
      username: 'deploy',
      groups: ['Cloud'],
      tier: 'standard',
      note: '',
      signIn: 'ssh_config',
      source: 'ssh_config',
      updatedAt: 1,
      ...overrides,
    }
  }

  function makeResolver(userKnownHosts: string) {
    return async (alias: string) => ({
      stdout: [
        `host ${alias}`,
        'user deploy',
        'hostname 10.0.1.11',
        'port 22',
        'proxyjump bastion',
        `userknownhostsfile ${userKnownHosts}`,
      ].join('\n'),
    })
  }

  async function readLoggedCalls(): Promise<string[][]> {
    try {
      const text = await readFile(logFile, 'utf8')
      return text
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as string[])
    } catch {
      return []
    }
  }

  it('classifies OpenSSH problems, unreachable causes, auth failures, Git banners, and remote OS', () => {
    expect(
      sshProblem(
        'ED25519 host key for 10.0.4.2 has changed and you have requested strict checking.\nHost key verification failed.',
      ),
    ).toBe('host_changed')
    expect(
      sshProblem(
        'No ED25519 host key is known for 192.168.2.1 and you have requested strict checking.\nHost key verification failed.',
      ),
    ).toBe('host_unknown')
    expect(sshProblem('Permission denied (publickey,password).')).toBe('auth')
    expect(sshProblem('ssh: connect to host 198.51.100.24 port 22: Operation timed out')).toBe(
      'unreachable',
    )

    expect(classifyUnreachableCause('Operation timed out')).toBe('timed out')
    expect(classifyUnreachableCause('Connection refused')).toBe('connection refused')
    expect(classifyUnreachableCause('Could not resolve hostname foo.invalid')).toBe(
      'host not found',
    )
    expect(classifyUnreachableCause('No route to host')).toBe('no route to host')

    expect(classifyAuthFailureReason('Permission denied (publickey,password).')).toBe(
      'password_required',
    )
    expect(classifyAuthFailureReason('Permission denied (publickey).')).toBe('publickey_rejected')
    expect(classifyAuthFailureReason('Too many authentication failures')).toBe('too_many_failures')

    expect(
      isGitOnlySshBanner(
        "Hi alex! You've successfully authenticated, but GitHub does not provide shell access.",
      ),
    ).toBe(true)
    expect(isGitOnlySshBanner('Welcome to GitLab, @alex!')).toBe(true)
    expect(isGitOnlySshBanner('__KETTU_OS__=Linux|Ubuntu 24.04.1 LTS')).toBe(false)

    expect(parseRemoteOsOutput('__KETTU_OS__=Linux|Ubuntu 24.04.1 LTS\n')).toEqual({
      osFamily: 'linux',
      osLabel: 'Ubuntu 24.04',
    })
    expect(parseRemoteOsOutput('__KETTU_OS__=Darwin|macOS 15.2\n')).toEqual({
      osFamily: 'darwin',
      osLabel: 'macOS 15.2',
    })
    expect(
      parseRemoteOsOutput('', "'sh' is not recognized as an internal or external command"),
    ).toEqual({ osFamily: 'windows', osLabel: 'Windows' })
  })

  it('reuses a short ControlMaster path on POSIX, tears it down via -O exit, and disables ControlMaster on Windows', async () => {
    const userKh = path.join(dir, 'user_kh')
    const server = makeServer()
    const secrets: SshSecretsPush = { byId: {}, plainText: false }
    const controlDir = path.join(dir, 'ctl')

    const posixTransport = new SystemSshTransport({
      dataPath: dir,
      controlDir,
      program: fakeProgram('ok'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })

    const out1 = await posixTransport.exec({
      sessionId: 'sess-1',
      server,
      allServers: [server],
      credentials: [],
      secrets,
      command: 'uptime',
      cwd: "/tmp/a 'b'",
    })
    expect(out1.exitCode).toBe(0)
    expect(out1.stdout).toContain(`cd '/tmp/a '\\''b'\\''' && (uptime)`)

    const sock1 = posixTransport.controlPathFor('sess-1', server.id)
    expect(sock1).toBeTruthy()
    expect(Buffer.byteLength(sock1!, 'utf8')).toBeLessThanOrEqual(84)

    await posixTransport.exec({
      sessionId: 'sess-1',
      server,
      allServers: [server],
      credentials: [],
      secrets,
      command: 'whoami',
    })
    expect(posixTransport.controlPathFor('sess-1', server.id)).toBe(sock1)

    // Teardown triggers `ssh -S <sock> -O exit`.
    const closed = posixTransport.disconnectSession('sess-1')
    expect(closed).toBe(1)
    await posixTransport.flushTeardowns()
    expect(posixTransport.controlPathFor('sess-1', server.id)).toBeNull()

    const calls = await readLoggedCalls()
    expect(calls).toHaveLength(3)
    expect(calls[0]).toContain('ControlMaster=auto')
    expect(calls[0]).toContain(`ControlPath=${sock1}`)
    expect(calls[1]).toContain(`ControlPath=${sock1}`)
    expect(calls[2]).toContain('-O')
    expect(calls[2]).toContain('exit')
    expect(calls[2]).toContain(sock1)

    // Windows uses one connection per command with ControlMaster=no.
    await writeFile(logFile, '')
    const winTransport = new SystemSshTransport({
      dataPath: dir,
      controlDir,
      program: fakeProgram('ok'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'win32',
    })
    await winTransport.exec({
      sessionId: 'sess-win',
      server,
      allServers: [server],
      credentials: [],
      secrets,
      command: 'ver',
    })
    const winCalls = await readLoggedCalls()
    expect(winCalls[0]).toContain('ControlMaster=no')
    expect(winCalls[0]).toContain('ControlPath=none')
    expect(winTransport.controlPathFor('sess-win', server.id)).toBeNull()
  })

  it('quotes remote file paths safely, enforces tail/binary/missing-file rules, and maps host-key errors', async () => {
    const cmd = buildRemoteReadFileCommand("/var/log/a'b $(rm -rf /).log", 'tail', 4096)
    expect(cmd).toContain("'/var/log/a'\\''b $(rm -rf /).log'")

    const userKh = path.join(dir, 'user_kh')
    const server = makeServer()
    const secrets: SshSecretsPush = { byId: {}, plainText: false }

    const okTransport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('read_file_text'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    const readRes = await okTransport.readFile({
      sessionId: 's1',
      server,
      allServers: [server],
      credentials: [],
      secrets,
      remotePath: '/var/log/app.log',
      tailLines: 2,
    })
    expect(readRes.linesReturned).toBe(2)
    expect(readRes.content).toBe('line4\n')
    expect(readRes.truncated).toBe(true)
    okTransport.disconnectAll()
    await okTransport.flushTeardowns()

    const binTransport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('read_file_binary'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    await expect(
      binTransport.readFile({
        sessionId: 's2',
        server,
        allServers: [server],
        credentials: [],
        secrets,
        remotePath: '/bin/sh',
      }),
    ).rejects.toThrow(/binary/i)
    binTransport.disconnectAll()
    await binTransport.flushTeardowns()

    const missingTransport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('read_file_enoent'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    await expect(
      missingTransport.readFile({
        sessionId: 's3',
        server,
        allServers: [server],
        credentials: [],
        secrets,
        remotePath: '/nope',
      }),
    ).rejects.toThrow(/No such file/i)
    missingTransport.disconnectAll()
    await missingTransport.flushTeardowns()

    const unverifiedTransport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('host_unknown'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    await expect(
      unverifiedTransport.exec({
        sessionId: 's4',
        server,
        allServers: [server],
        credentials: [],
        secrets,
        command: 'id',
      }),
    ).rejects.toBeInstanceOf(SshUnverifiedHostError)
    unverifiedTransport.disconnectAll()

    const changedTransport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('host_changed'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    await expect(
      changedTransport.exec({
        sessionId: 's5',
        server,
        allServers: [server],
        credentials: [],
        secrets,
        command: 'id',
      }),
    ).rejects.toBeInstanceOf(SshHostKeyMismatchError)
    changedTransport.disconnectAll()
  })

  it('probes ready, new host key, host key changed, sign-in failed, unreachable, and git-only states', async () => {
    const userKh = path.join(dir, 'user_kh')
    const kettuKh = sshKnownHostsFile(dir)
    const server = makeServer()
    // 1. New host key: fetches key via ssh itself without touching user known_hosts.
    const tNew = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('host_unknown', FAKE_PUBKEY_B64),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    const resNew = await tNew.probe(server)
    expect(resNew).toMatchObject({
      status: 'new_fingerprint',
      algorithm: 'ssh-ed25519',
      fingerprint: FAKE_PUBKEY_FP,
      publicKeyBase64: FAKE_PUBKEY_B64,
      hostPattern: '10.0.1.11',
    })

    // 2. Host key changed: reports expected (from Kettu file) and received (from ssh probe).
    await upsertKettuKnownHost(kettuKh, {
      hostPattern: '10.0.1.11',
      algorithm: 'ssh-ed25519',
      publicKeyBase64: FAKE_PUBKEY_B64,
    })
    const tChanged = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('host_changed', FAKE_PUBKEY2_B64),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    const resChanged = await tChanged.probe(server)
    expect(resChanged).toMatchObject({
      status: 'mismatch',
      expectedAlgorithm: 'ssh-ed25519',
      expectedFingerprint: FAKE_PUBKEY_FP,
      algorithm: 'ssh-ed25519',
      fingerprint: FAKE_PUBKEY2_FP,
      publicKeyBase64: FAKE_PUBKEY2_B64,
    })

    // 3. Ready: detects OS and reports where the key is trusted.
    const tReady = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('ok'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    const resReady = await tReady.probe(server)
    expect(resReady).toMatchObject({
      status: 'verified',
      remoteOs: 'linux',
      remoteOsLabel: 'Ubuntu 24.04',
      trustSource: 'kettu_known_hosts',
      fingerprint: FAKE_PUBKEY_FP,
    })

    // 4. Sign-in failed (password required).
    const tAuth = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('auth_password'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    const resAuth = await tAuth.probe(server)
    expect(resAuth).toMatchObject({
      status: 'auth_failed',
      authReason: 'password_required',
      errorCode: 'password_required',
    })

    // 4b. OpenSSH invalid key format reported as unsupported_key_format.
    const tBadKey = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('bad_key_format'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    const resBadKey = await tBadKey.probe(server)
    expect(resBadKey).toMatchObject({
      status: 'auth_failed',
      authReason: 'unsupported_key_format',
      errorCode: 'unsupported_key_format',
    })

    // 5. Unreachable with cause.
    const tDown = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('unreachable_timeout'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    const resDown = await tDown.probe(server)
    expect(resDown).toMatchObject({
      status: 'unreachable',
      unreachableCause: 'timed out',
      errorCode: 'timeout',
    })

    // 6. Git-only detected from banner.
    const tGit = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('git_banner'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    const resGit = await tGit.probe(server)
    expect(resGit.status).toBe('git_only')
  })

  it('tunnels local TCP port forwards over ssh -W and tears down on session disconnect', async () => {
    const backend = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('hello-from-system-ssh')
    })
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve))
    const backendPort = (backend.address() as AddressInfo).port

    const userKh = path.join(dir, 'user_kh')
    const server = makeServer()
    const secrets: SshSecretsPush = { byId: {}, plainText: false }
    const transport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('ok'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })
    const manager = new SshPortForwardManager()

    try {
      const { forward } = await manager.start({
        sessionId: 'fwd-sess',
        serverId: server.id,
        serverAlias: server.alias,
        remoteHost: '127.0.0.1',
        remotePort: backendPort,
        acquireLease: () =>
          transport.acquireForForward({
            sessionId: 'fwd-sess',
            server,
            allServers: [server],
            credentials: [],
            secrets,
          }),
      })

      const body = await new Promise<string>((resolve, reject) => {
        const req = http.get(forward.previewUrl, { agent: false }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        })
        req.once('error', reject)
      })
      expect(body).toBe('hello-from-system-ssh')

      // Disconnecting the session immediately tears down the forward listener and ControlMaster.
      transport.disconnectSession('fwd-sess')
      await transport.flushTeardowns()
      expect(manager.list('fwd-sess')).toEqual([])
    } finally {
      manager.stopAll()
      transport.disconnectAll()
      await transport.flushTeardowns()
      await new Promise<void>((resolve) => backend.close(() => resolve()))
    }
  })

  it('keeps surviveTurnEnd system-ssh exec alive across disconnectSession(keepHeld) and reports mid-session disconnects', async () => {
    const userKh = path.join(dir, 'user_kh')
    const server = makeServer()
    const secrets: SshSecretsPush = { byId: {}, plainText: false }

    const slowTransport = new SystemSshTransport({
      dataPath: dir,
      controlDir: path.join(dir, 'ctl-slow'),
      program: fakeProgram('slow_ok'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })
    const dropTransport = new SystemSshTransport({
      dataPath: dir,
      controlDir: path.join(dir, 'ctl-drop'),
      program: fakeProgram('mid_disconnect'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })

    try {
      const running = slowTransport.exec({
        sessionId: 'sess-keep',
        server,
        allServers: [server],
        credentials: [],
        secrets,
        command: 'apt-get upgrade',
        timeoutSec: 300,
        surviveTurnEnd: true,
      })
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(slowTransport.disconnectSession('sess-keep', { keepHeld: true })).toBe(0)
      const out = await running
      expect(out.exitCode).toBe(0)
      expect(out.stdout).toContain('finished')
      expect(out.remoteStarted).toBe(true)

      const dropped = await dropTransport.exec({
        sessionId: 'sess-drop',
        server,
        allServers: [server],
        credentials: [],
        secrets,
        command: 'apt-get install -y nginx',
        timeoutSec: 300,
      })
      expect(dropped.exitCode).toBeNull()
      expect(dropped.remoteStarted).toBe(true)
      expect(dropped.disconnectedAfterLaunch).toBe(true)
      expect(dropped.stdout).toContain('installing...')
    } finally {
      slowTransport.disconnectAll()
      dropTransport.disconnectAll()
      await slowTransport.flushTeardowns()
      await dropTransport.flushTeardowns()
    }
  })
})
