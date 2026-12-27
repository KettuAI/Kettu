import { createHmac, randomBytes } from 'node:crypto'
import { access, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ManagedSshServer, SshSecretsPush } from '@shared/ssh-vault'
import { sshProblem, type SshProgram } from '../../remote-host/ssh'
import { sshKnownHostsFile, upsertKettuKnownHost } from '../../main/ssh-known-hosts'
import { formatHostKeyFingerprint } from '../../main/ssh-secrets'
import { SshPortForwardManager } from './port-forward'
import type { SshSignIn } from './sign-in'
import { buildRemoteReadFileCommand, SystemSshTransport } from './system-transport'
import {
  classifyAuthFailureReason,
  classifyUnreachableCause,
  isGitOnlySshBanner,
  parseRemoteOsOutput,
  SshExecAbortedError,
  SshHostKeyMismatchError,
  SshUnverifiedHostError,
  wrapSshCommandWithCwd,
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
  const startedFile = process.env.FAKE_SSH_EXIT_STARTED
  const gateFile = process.env.FAKE_SSH_EXIT_GATE
  const finish = () => {
    try { fs.unlinkSync(sock) } catch {}
    process.exit(0)
  }
  if (startedFile) {
    try { fs.writeFileSync(startedFile, sock + '\n') } catch {}
  }
  if (gateFile && !fs.existsSync(gateFile)) {
    const poll = setInterval(() => {
      if (fs.existsSync(gateFile)) {
        clearInterval(poll)
        finish()
      }
    }, 10)
    return
  }
  finish()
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
if (mode === 'windows_cmd_en') {
  if (remoteCmd.includes('__KETTU_OS__=')) {
    process.stderr.write(
      'The system cannot find the path specified.\r\nThe system cannot find the path specified.\r\n',
    )
    process.exit(255)
  }
  if (remoteCmd === 'echo __KETTU_SHELL__=%OS%') {
    process.stdout.write('__KETTU_SHELL__=Windows_NT\r\n')
    process.exit(0)
  }
}
if (mode === 'windows_cmd_gbk') {
  if (remoteCmd.includes('__KETTU_OS__=')) {
    process.stderr.write(
      Buffer.from([
        0xcf, 0xb5, 0xcd, 0xb3, 0xd5, 0xd2, 0xb2, 0xbb, 0xb5, 0xbd, 0xd6, 0xb8, 0xb6, 0xa8, 0xb5,
        0xc4, 0xc2, 0xb7, 0xbe, 0xb6, 0xa1, 0xa3, 0x0d, 0x0a,
      ]),
    )
    process.exit(255)
  }
  if (remoteCmd === 'echo __KETTU_SHELL__=%OS%') {
    process.stdout.write('__KETTU_SHELL__=Windows_NT\r\n')
    process.exit(0)
  }
}
if (mode === 'windows_cmd_interactive') {
  if (!controlPath || controlPath === 'none') {
    process.stderr.write('deploy@10.0.1.11: Permission denied (publickey,keyboard-interactive).\n')
    process.exit(255)
  }
  if (remoteCmd.includes('__KETTU_OS__=')) {
    process.stderr.write('The system cannot find the path specified.\r\n')
    process.exit(255)
  }
  if (remoteCmd === 'echo __KETTU_SHELL__=%OS%') {
    process.stdout.write('__KETTU_SHELL__=Windows_NT\r\n')
    process.exit(0)
  }
}
if (mode === 'unknown_ssh_fail') {
  process.stderr.write('Unable to negotiate with 10.0.1.11 port 22: no matching cipher found\n')
  process.exit(255)
}
if (mode === 'posix_255_non_windows') {
  if (remoteCmd.includes('__KETTU_OS__=')) {
    process.stderr.write('unexpected shell init failure\n')
    process.exit(255)
  }
  if (remoteCmd === 'echo __KETTU_SHELL__=%OS%') {
    process.stdout.write('__KETTU_SHELL__=%OS%\n')
    process.exit(0)
  }
}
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

  function fakeProgram(
    mode: string,
    pubkey = FAKE_PUBKEY_B64,
    extraEnv: Record<string, string> = {},
  ): SshProgram {
    return {
      command: process.execPath,
      args: [scriptPath],
      env: {
        ...process.env,
        FAKE_SSH_LOG: logFile,
        FAKE_SSH_MODE: mode,
        FAKE_SSH_PUBKEY: pubkey,
        ...extraEnv,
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

  it('never asks the user over the ssh of Windows, which would ask for every command', async () => {
    const script = path.join(dir, 'refusing-ssh.mjs')
    await writeFile(
      script,
      "console.error('deploy@10.0.1.11: Permission denied (publickey,keyboard-interactive).')\n" +
        'process.exit(255)\n',
    )
    const server = makeServer()
    const transport = new SystemSshTransport({
      dataPath: dir,
      controlDir: path.join(dir, 'ctl'),
      program: { command: process.execPath, args: [script] },
      resolve: makeResolver(path.join(dir, 'user_kh')),
      home: dir,
      platform: 'win32',
    })
    const signIn = vi.fn<SshSignIn>()
    await expect(
      transport.exec({
        sessionId: 'sess-1',
        server,
        allServers: [server],
        credentials: [],
        secrets: { byId: {}, plainText: false },
        command: 'uptime',
        signIn,
      }),
    ).rejects.toMatchObject({ name: 'SshSignInError', reason: 'unsupported' })
    expect(signIn).not.toHaveBeenCalled()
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
    expect(out1.stdout).toContain(`cd '/tmp/a '\\''b'\\''' && (uptime\n)`)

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
    try {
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
    } finally {
      unverifiedTransport.disconnectAll()
      await unverifiedTransport.flushTeardowns()
    }

    const changedTransport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('host_changed'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    try {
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
    } finally {
      changedTransport.disconnectAll()
      await changedTransport.flushTeardowns()
    }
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

  it('deduplicates concurrent control-entry creation on POSIX and Windows without orphaning entries', async () => {
    const userKh = path.join(dir, 'user_kh')
    const server = makeServer()
    const secrets: SshSecretsPush = { byId: {}, plainText: false }

    for (const platform of ['darwin', 'win32'] as const) {
      const transport = new SystemSshTransport({
        dataPath: dir,
        controlDir: path.join(dir, `ctl-${platform}`),
        program: fakeProgram('ok'),
        resolve: makeResolver(userKh),
        home: dir,
        platform,
      })

      type InternalTransport = {
        controlSocketPath: (sessionId: string, serverId: string) => Promise<string | null>
        entries: Map<
          string,
          {
            activeChildren: Set<unknown>
            onTeardown: Set<() => void>
            inFlight: number
            tornDown: boolean
          }
        >
      }
      const internal = transport as unknown as InternalTransport
      const originalControlSocketPath = internal.controlSocketPath.bind(transport)
      let releaseSocketPath!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseSocketPath = resolve
      })
      let socketPathCalls = 0
      vi.spyOn(internal, 'controlSocketPath').mockImplementation(async (sessionId, serverId) => {
        socketPathCalls++
        await gate
        return await originalControlSocketPath(sessionId, serverId)
      })

      try {
        const p1 = transport.exec({
          sessionId: 'sess-concurrent',
          server,
          allServers: [server],
          credentials: [],
          secrets,
          command: 'echo one',
        })
        const p2 = transport.exec({
          sessionId: 'sess-concurrent',
          server,
          allServers: [server],
          credentials: [],
          secrets,
          command: 'echo two',
        })

        // Both concurrent callers share a single controlSocketPath creation.
        await Promise.resolve()
        expect(socketPathCalls).toBe(1)
        releaseSocketPath()

        const [out1, out2] = await Promise.all([p1, p2])
        expect(out1.exitCode).toBe(0)
        expect(out2.exitCode).toBe(0)
        expect(internal.entries.size).toBe(1)

        const [entry] = [...internal.entries.values()]
        expect(entry).toBeDefined()
        expect(entry!.inFlight).toBe(0)
        let teardownCount = 0
        entry!.onTeardown.add(() => {
          teardownCount++
        })

        expect(transport.disconnectAll()).toBe(1)
        await transport.flushTeardowns()
        expect(teardownCount).toBe(1)
        expect(entry!.tornDown).toBe(true)
        expect(internal.entries.size).toBe(0)
      } finally {
        transport.disconnectAll()
        await transport.flushTeardowns()
      }
    }
  })

  it('invalidates in-flight entry creation across disconnect scopes without clobbering newer creations', async () => {
    const userKh = path.join(dir, 'user_kh')
    const server = makeServer()
    const secrets: SshSecretsPush = { byId: {}, plainText: false }

    const scopes: Array<{
      name: string
      trigger: (t: SystemSshTransport) => void
    }> = [
      { name: 'global', trigger: (t) => t.disconnectAll() },
      { name: 'session', trigger: (t) => t.disconnectSession('sess-rev') },
      { name: 'session-server', trigger: (t) => t.disconnectServers('sess-rev', [server.id]) },
      {
        name: 'cross-session-server',
        trigger: (t) => t.disconnectServersAcrossSessions([server.id]),
      },
    ]

    for (const scope of scopes) {
      await writeFile(logFile, '')
      const transport = new SystemSshTransport({
        dataPath: dir,
        controlDir: path.join(dir, `ctl-rev-${scope.name}`),
        program: fakeProgram('ok'),
        resolve: makeResolver(userKh),
        home: dir,
        platform: 'darwin',
      })

      type InternalTransport = {
        controlSocketPath: (sessionId: string, serverId: string) => Promise<string | null>
        entries: Map<string, { tornDown: boolean }>
        creatingEntries: Map<string, unknown>
      }
      const internal = transport as unknown as InternalTransport
      const original = internal.controlSocketPath.bind(transport)

      const releases: Array<() => void> = []
      const startedResolvers: Array<() => void> = []
      const waitForCall = (index: number): Promise<void> => {
        if (releases.length > index) return Promise.resolve()
        return new Promise<void>((resolve) => {
          startedResolvers[index] = resolve
        })
      }
      vi.spyOn(internal, 'controlSocketPath').mockImplementation(async (sessionId, serverId) => {
        const idx = releases.length
        await new Promise<void>((resolve) => {
          releases.push(resolve)
          startedResolvers[idx]?.()
        })
        return await original(sessionId, serverId)
      })

      try {
        const firstExec = transport.exec({
          sessionId: 'sess-rev',
          server,
          allServers: [server],
          credentials: [],
          secrets,
          command: 'echo first',
        })

        // Wait until first creation is paused in controlSocketPath.
        await waitForCall(0)

        // Disconnect invalidates the in-flight creation immediately.
        scope.trigger(transport)
        expect(internal.creatingEntries.size).toBe(0)

        // Start a brand-new creation for the same key before the revoked one resolves.
        const secondExec = transport.exec({
          sessionId: 'sess-rev',
          server,
          allServers: [server],
          credentials: [],
          secrets,
          command: 'echo second',
        })
        await waitForCall(1)

        // Resolving the older revoked creation must reject without evicting the newer one.
        releases[0]!()
        const firstErr = await firstExec.catch((err: unknown) => err)
        expect(firstErr).toBeInstanceOf(SshExecAbortedError)
        expect((firstErr as SshExecAbortedError).remoteStarted).toBe(false)
        expect(internal.creatingEntries.size).toBe(1)

        // Concurrent caller joining the newer creation must still share it.
        const thirdExec = transport.exec({
          sessionId: 'sess-rev',
          server,
          allServers: [server],
          credentials: [],
          secrets,
          command: 'echo third',
        })
        expect(releases.length).toBe(2)

        releases[1]!()
        const [out2, out3] = await Promise.all([secondExec, thirdExec])
        expect(out2.exitCode).toBe(0)
        expect(out3.exitCode).toBe(0)
        expect(internal.entries.size).toBe(1)
        expect(internal.creatingEntries.size).toBe(0)

        const calls = await readLoggedCalls()
        expect(calls).toHaveLength(2)
        expect(calls.every((argv) => !argv.includes('echo first'))).toBe(true)
      } finally {
        transport.disconnectAll()
        await transport.flushTeardowns()
      }
    }
  })

  it('prevents post-revocation spawns in exec, readFile, and acquireForForward while cleaning known_hosts and holding busy during warmup', async () => {
    const userKh = path.join(dir, 'user_kh')
    const server = makeServer()
    const secrets: SshSecretsPush = { byId: {}, plainText: false }

    // 1. Revocation during prepareKnownHosts stops exec before spawn and runs cleanup.
    await writeFile(logFile, '')
    let khCleanupCalls = 0
    let releaseExecKh!: () => void
    const execKhStarted = new Promise<void>((resolve) => {
      releaseExecKh = resolve
    })
    let resumeExecKh!: () => void
    const execKhGate = new Promise<void>((resolve) => {
      resumeExecKh = resolve
    })

    const execTransport = new SystemSshTransport({
      dataPath: dir,
      controlDir: path.join(dir, 'ctl-exec-rev'),
      program: fakeProgram('ok'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })
    vi.spyOn(
      execTransport as unknown as {
        prepareKnownHosts: () => Promise<{
          userKnownHostsFiles: string[]
          overriddenUserConflict: boolean
          cleanup?: () => Promise<void>
        }>
      },
      'prepareKnownHosts',
    ).mockImplementation(async () => {
      releaseExecKh()
      await execKhGate
      return {
        userKnownHostsFiles: [userKh],
        overriddenUserConflict: true,
        cleanup: async () => {
          khCleanupCalls++
        },
      }
    })

    try {
      const execPromise = execTransport.exec({
        sessionId: 'sess-1',
        server,
        allServers: [server],
        credentials: [],
        secrets,
        command: 'echo should-not-run',
      })
      await execKhStarted
      expect(execTransport.disconnectServers('sess-1', [server.id])).toBe(1)
      resumeExecKh()
      const execErr = await execPromise.catch((err: unknown) => err)
      expect(execErr).toBeInstanceOf(SshExecAbortedError)
      expect((execErr as SshExecAbortedError).remoteStarted).toBe(false)
      expect(khCleanupCalls).toBe(1)
      const calls = await readLoggedCalls()
      // Only the ControlMaster -O exit call may appear, never the exec command.
      expect(calls.filter((argv) => !argv.includes('-O'))).toHaveLength(0)
    } finally {
      execTransport.disconnectAll()
      await execTransport.flushTeardowns()
    }

    // 2. Revocation during resolveAliasInfo stops readFile before spawn.
    await writeFile(logFile, '')
    let resolveStarted!: () => void
    const readResolveStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve
    })
    let resumeReadResolve!: () => void
    const readResolveGate = new Promise<void>((resolve) => {
      resumeReadResolve = resolve
    })
    const baseResolver = makeResolver(userKh)
    const readTransport = new SystemSshTransport({
      dataPath: dir,
      controlDir: path.join(dir, 'ctl-read-rev'),
      program: fakeProgram('read_file_text'),
      resolve: async (alias) => {
        resolveStarted()
        await readResolveGate
        return await baseResolver(alias)
      },
      home: dir,
      platform: 'darwin',
    })

    try {
      const readPromise = readTransport.readFile({
        sessionId: 'sess-2',
        server,
        allServers: [server],
        credentials: [],
        secrets,
        remotePath: '/etc/hosts',
      })
      await readResolveStarted
      expect(readTransport.disconnectServers('sess-2', [server.id])).toBe(1)
      resumeReadResolve()
      await expect(readPromise).rejects.toThrow(/closed before reading/i)
      const calls = await readLoggedCalls()
      expect(calls.filter((argv) => !argv.includes('-O'))).toHaveLength(0)
    } finally {
      readTransport.disconnectAll()
      await readTransport.flushTeardowns()
    }

    // 3. Revocation during setup stops acquireForForward before warmup spawn, and healthy
    //    acquireForForward holds inFlight busy during warmup before handing off to forwardHolds.
    await writeFile(logFile, '')
    let fwdKhCleanupCalls = 0
    let fwdKhStarted!: () => void
    const fwdKhWait = new Promise<void>((resolve) => {
      fwdKhStarted = resolve
    })
    let resumeFwdKh!: () => void
    const fwdKhGate = new Promise<void>((resolve) => {
      resumeFwdKh = resolve
    })
    const fwdRevTransport = new SystemSshTransport({
      dataPath: dir,
      controlDir: path.join(dir, 'ctl-fwd-rev'),
      program: fakeProgram('ok'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })
    vi.spyOn(
      fwdRevTransport as unknown as {
        prepareKnownHosts: () => Promise<{
          userKnownHostsFiles: string[]
          overriddenUserConflict: boolean
          cleanup?: () => Promise<void>
        }>
      },
      'prepareKnownHosts',
    ).mockImplementation(async () => {
      fwdKhStarted()
      await fwdKhGate
      return {
        userKnownHostsFiles: [userKh],
        overriddenUserConflict: true,
        cleanup: async () => {
          fwdKhCleanupCalls++
        },
      }
    })

    try {
      const fwdPromise = fwdRevTransport.acquireForForward({
        sessionId: 'sess-3',
        server,
        allServers: [server],
        credentials: [],
        secrets,
      })
      await fwdKhWait
      expect(fwdRevTransport.disconnectServers('sess-3', [server.id])).toBe(1)
      resumeFwdKh()
      await expect(fwdPromise).rejects.toThrow(/closed before forwarding began/i)
      expect(fwdKhCleanupCalls).toBe(1)
      const calls = await readLoggedCalls()
      expect(calls.filter((argv) => !argv.includes('-O'))).toHaveLength(0)
    } finally {
      fwdRevTransport.disconnectAll()
      await fwdRevTransport.flushTeardowns()
    }

    // Verify healthy acquireForForward holds inFlight === 1 during warmup, then hands off to forwardHolds === 1.
    const fwdBusyTransport = new SystemSshTransport({
      dataPath: dir,
      controlDir: path.join(dir, 'ctl-fwd-busy'),
      program: fakeProgram('ok'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })
    type BusyInspect = {
      spawnBuffered: (
        args: string[],
        options: {
          entry: { inFlight: number; forwardHolds: number; idleTimer: NodeJS.Timeout | null } | null
        },
      ) => Promise<unknown>
      entries: Map<
        string,
        { inFlight: number; forwardHolds: number; idleTimer: NodeJS.Timeout | null }
      >
    }
    const busyInspect = fwdBusyTransport as unknown as BusyInspect
    const origSpawnBuffered = busyInspect.spawnBuffered.bind(fwdBusyTransport)
    let observedInFlightDuringWarmup = -1
    let observedForwardHoldsDuringWarmup = -1
    vi.spyOn(busyInspect, 'spawnBuffered').mockImplementation(async (args, options) => {
      observedInFlightDuringWarmup = options.entry?.inFlight ?? -1
      observedForwardHoldsDuringWarmup = options.entry?.forwardHolds ?? -1
      return await origSpawnBuffered(args, options)
    })

    try {
      const lease = await fwdBusyTransport.acquireForForward({
        sessionId: 'sess-busy',
        server,
        allServers: [server],
        credentials: [],
        secrets,
      })
      expect(observedInFlightDuringWarmup).toBe(1)
      expect(observedForwardHoldsDuringWarmup).toBe(0)
      const [entry] = [...busyInspect.entries.values()]
      expect(entry!.inFlight).toBe(0)
      expect(entry!.forwardHolds).toBe(1)
      expect(entry!.idleTimer).toBeNull()

      lease.release()
      expect(entry!.forwardHolds).toBe(0)
      expect(entry!.idleTimer).not.toBeNull()
    } finally {
      fwdBusyTransport.disconnectAll()
      await fwdBusyTransport.flushTeardowns()
    }
  })

  it('releases inFlight and execHolds exactly once on setup failures and restores idle teardown eligibility', async () => {
    const userKh = path.join(dir, 'user_kh')
    const server = makeServer()
    const secrets: SshSecretsPush = { byId: {}, plainText: false }

    const transport = new SystemSshTransport({
      dataPath: dir,
      controlDir: path.join(dir, 'ctl-err'),
      program: fakeProgram('ok'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })
    type EntryInspect = {
      prepareKnownHosts: () => Promise<unknown>
      entries: Map<
        string,
        {
          inFlight: number
          execHolds: number
          forwardHolds: number
          idleTimer: NodeJS.Timeout | null
        }
      >
    }
    const inspect = transport as unknown as EntryInspect
    vi.spyOn(inspect, 'prepareKnownHosts').mockRejectedValue(new Error('known_hosts disk full'))

    try {
      await expect(
        transport.exec({
          sessionId: 'sess-err',
          server,
          allServers: [server],
          credentials: [],
          secrets,
          command: 'uptime',
          surviveTurnEnd: true,
        }),
      ).rejects.toThrow(/known_hosts disk full/)

      const [entry] = [...inspect.entries.values()]
      expect(entry).toBeDefined()
      expect(entry!.inFlight).toBe(0)
      expect(entry!.execHolds).toBe(0)
      expect(entry!.idleTimer).not.toBeNull()

      await expect(
        transport.readFile({
          sessionId: 'sess-err',
          server,
          allServers: [server],
          credentials: [],
          secrets,
          remotePath: '/etc/hosts',
        }),
      ).rejects.toThrow(/known_hosts disk full/)

      expect(entry!.inFlight).toBe(0)
      expect(entry!.idleTimer).not.toBeNull()

      await expect(
        transport.acquireForForward({
          sessionId: 'sess-err',
          server,
          allServers: [server],
          credentials: [],
          secrets,
        }),
      ).rejects.toThrow(/known_hosts disk full/)

      expect(entry!.inFlight).toBe(0)
      expect(entry!.forwardHolds).toBe(0)
      expect(entry!.idleTimer).not.toBeNull()

      // Because execHolds and forwardHolds are back to 0, keepHeld turn-end disconnect can now close it.
      expect(transport.disconnectSession('sess-err', { keepHeld: true })).toBe(1)
    } finally {
      transport.disconnectAll()
      await transport.flushTeardowns()
    }

    // Also verify missingSsh does not double-decrement counters held by a sibling concurrent exec.
    let siblingStarted!: () => void
    const siblingWaiting = new Promise<void>((resolve) => {
      siblingStarted = resolve
    })
    let resolveSibling!: () => void
    const siblingGate = new Promise<void>((resolve) => {
      resolveSibling = resolve
    })
    let callCount = 0
    const baseResolver = makeResolver(userKh)
    const missingTransport = new SystemSshTransport({
      dataPath: dir,
      controlDir: path.join(dir, 'ctl-missing'),
      program: fakeProgram('ok'),
      resolve: async (alias) => {
        callCount++
        if (callCount === 1) {
          siblingStarted()
          await siblingGate
          return await baseResolver(alias)
        }
        return 'missing' as const
      },
      home: dir,
      platform: 'darwin',
    })
    const missingInspect = missingTransport as unknown as EntryInspect

    try {
      const sibling = missingTransport.exec({
        sessionId: 'sess-miss',
        server,
        allServers: [server],
        credentials: [],
        secrets,
        command: 'echo ok',
        surviveTurnEnd: true,
      })
      await siblingWaiting

      await expect(
        missingTransport.exec({
          sessionId: 'sess-miss',
          server,
          allServers: [server],
          credentials: [],
          secrets,
          command: 'echo fail',
          surviveTurnEnd: true,
        }),
      ).rejects.toThrow(/OpenSSH client/i)

      const [entry] = [...missingInspect.entries.values()]
      expect(entry!.inFlight).toBe(1)
      expect(entry!.execHolds).toBe(1)

      resolveSibling()
      const res = await sibling
      expect(res.exitCode).toBe(0)
      expect(entry!.inFlight).toBe(0)
      expect(entry!.execHolds).toBe(0)
    } finally {
      missingTransport.disconnectAll()
      await missingTransport.flushTeardowns()
    }
  })

  it('assigns unique ControlMaster socket paths across rapid reconnects and cleans fallback temp dirs', async () => {
    const userKh = path.join(dir, 'user_kh')
    const server = makeServer()
    const secrets: SshSecretsPush = { byId: {}, plainText: false }
    const exitStartedFile = path.join(dir, 'exit-started')
    const exitGateFile = path.join(dir, 'exit-gate')

    const transport = new SystemSshTransport({
      dataPath: dir,
      controlDir: path.join(dir, 'ctl-rapid'),
      program: fakeProgram('ok', FAKE_PUBKEY_B64, {
        FAKE_SSH_EXIT_STARTED: exitStartedFile,
        FAKE_SSH_EXIT_GATE: exitGateFile,
      }),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })

    try {
      await transport.exec({
        sessionId: 'sess-rapid',
        server,
        allServers: [server],
        credentials: [],
        secrets,
        command: 'echo first',
      })
      const sock1 = transport.controlPathFor('sess-rapid', server.id)
      expect(sock1).toBeTruthy()
      expect(Buffer.byteLength(sock1!, 'utf8')).toBeLessThanOrEqual(84)
      await expect(access(sock1!)).resolves.toBeUndefined()

      // Disconnect starts an async `-O exit` for sock1 that stays blocked on exitGateFile.
      expect(transport.disconnectSession('sess-rapid')).toBe(1)
      await expect
        .poll(async () => {
          try {
            return (await readFile(exitStartedFile, 'utf8')).trim()
          } catch {
            return ''
          }
        })
        .toBe(sock1)

      // Reconnecting the same (sessionId, serverId) while old exit is in flight gets a distinct socket.
      await transport.exec({
        sessionId: 'sess-rapid',
        server,
        allServers: [server],
        credentials: [],
        secrets,
        command: 'echo second',
      })
      const sock2 = transport.controlPathFor('sess-rapid', server.id)
      expect(sock2).toBeTruthy()
      expect(sock2).not.toBe(sock1)
      expect(Buffer.byteLength(sock2!, 'utf8')).toBeLessThanOrEqual(84)
      await expect(access(sock2!)).resolves.toBeUndefined()

      // Releasing the old `-O exit` removes sock1 without killing or removing sock2.
      await writeFile(exitGateFile, 'go\n')
      await transport.flushTeardowns()
      await expect(access(sock1!)).rejects.toThrow()
      await expect(access(sock2!)).resolves.toBeUndefined()
      expect(transport.controlPathFor('sess-rapid', server.id)).toBe(sock2)

      const calls = await readLoggedCalls()
      const exitCalls = calls.filter((argv) => argv.includes('-O') && argv.includes('exit'))
      expect(exitCalls).toHaveLength(1)
      expect(exitCalls[0]).toContain(sock1)
      expect(exitCalls[0]).not.toContain(sock2)
    } finally {
      await writeFile(exitGateFile, 'go\n').catch(() => {})
      transport.disconnectAll()
      await transport.flushTeardowns()
    }

    // Oversized controlDir falls back to a short /tmp/ks-* directory that is removed on teardown.
    const longControlDir = path.join(dir, 'a'.repeat(85))
    const fallbackTransport = new SystemSshTransport({
      dataPath: dir,
      controlDir: longControlDir,
      program: fakeProgram('ok'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'linux',
    })
    try {
      await fallbackTransport.exec({
        sessionId: 'sess-fallback',
        server,
        allServers: [server],
        credentials: [],
        secrets,
        command: 'echo fallback',
      })
      const fallbackSock = fallbackTransport.controlPathFor('sess-fallback', server.id)
      expect(fallbackSock).toBeTruthy()
      expect(Buffer.byteLength(fallbackSock!, 'utf8')).toBeLessThanOrEqual(84)
      const fallbackDir = path.dirname(fallbackSock!)
      expect(path.basename(fallbackDir)).toMatch(/^ks-/)
      await expect(access(fallbackSock!)).resolves.toBeUndefined()

      fallbackTransport.disconnectSession('sess-fallback')
      await fallbackTransport.flushTeardowns()
      await expect(access(fallbackSock!)).rejects.toThrow()
      await expect(access(fallbackDir)).rejects.toThrow()
    } finally {
      fallbackTransport.disconnectAll()
      await fallbackTransport.flushTeardowns()
    }
  })

  it.skipIf(process.platform === 'win32')(
    'wraps cwd commands with a trailing newline so heredocs and comments run in POSIX sh',
    async () => {
      const { execFileSync } = await import('node:child_process')
      const userKh = path.join(dir, 'user_kh')
      const server = makeServer()
      const secrets: SshSecretsPush = { byId: {}, plainText: false }
      const transport = new SystemSshTransport({
        dataPath: dir,
        controlDir: path.join(dir, 'ctl'),
        program: fakeProgram('ok'),
        resolve: makeResolver(userKh),
        home: dir,
        platform: 'darwin',
      })

      try {
        const cases = [
          { command: "cat <<'EOF'\nhi\nEOF", expected: 'hi\n' },
          { command: 'cat <<-EOF\n\tindented\n\tEOF', expected: 'indented\n' },
          { command: 'echo hi # trailing comment', expected: 'hi\n' },
          { command: 'echo ok\n# final comment', expected: 'ok\n' },
          { command: "cat <<'EOF'\nline1\nEOF\n", expected: 'line1\n' },
        ]
        for (const testCase of cases) {
          await transport.exec({
            sessionId: 'sess-cwd-wrap',
            server,
            allServers: [server],
            credentials: [],
            secrets,
            command: testCase.command,
            cwd: dir,
          })
          const calls = await readLoggedCalls()
          const wrapped = calls.at(-1)!.at(-1)!
          expect(wrapped).toBe(wrapSshCommandWithCwd(testCase.command, dir))
          const stdout = execFileSync('/bin/sh', ['-c', wrapped], { encoding: 'utf8' })
          expect(stdout).toBe(testCase.expected)
        }
        // Verify pwd runs inside cwd and omitted cwd leaves command unchanged.
        const pwdOut = execFileSync('/bin/sh', ['-c', wrapSshCommandWithCwd('pwd -P', dir)], {
          encoding: 'utf8',
        }).trim()
        const realDir = execFileSync(
          '/bin/sh',
          ['-c', `cd '${dir.replace(/'/g, `'\\''`)}' && pwd -P`],
          {
            encoding: 'utf8',
          },
        ).trim()
        expect(pwdOut).toBe(realDir)
        expect(wrapSshCommandWithCwd('echo raw')).toBe('echo raw')
      } finally {
        transport.disconnectAll()
        await transport.flushTeardowns()
      }
    },
  )

  it('trusts non-22 ssh_config servers via bare-hostname fallback and keeps probe verification aligned with isHostKeyTrusted (#12919)', async () => {
    const userKh = path.join(dir, 'non22_user_kh')
    const server = makeServer({ alias: 'prod-2222', port: 2222 })
    const makePortResolver = (opts: { port?: number; hostKeyAlias?: string } = {}) => {
      const port = opts.port ?? 2222
      return async (alias: string) => ({
        stdout: [
          `host ${alias}`,
          'user deploy',
          'hostname 10.0.1.11',
          `port ${port}`,
          ...(opts.hostKeyAlias ? [`hostkeyalias ${opts.hostKeyAlias}`] : []),
          `userknownhostsfile ${userKh}`,
        ].join('\n'),
      })
    }

    // 1. Plain bare-hostname entry in known_hosts (no [host]:2222) -> trusted by both isHostKeyTrusted and probe.
    await writeFile(userKh, `10.0.1.11 ssh-ed25519 ${FAKE_PUBKEY_B64}\n`)
    const plainTransport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('ok'),
      resolve: makePortResolver(),
      home: dir,
      platform: 'linux',
    })
    expect(await plainTransport.isHostKeyTrusted(server)).toBe(true)
    const plainProbe = await plainTransport.probe(server)
    expect(plainProbe).toMatchObject({
      status: 'verified',
      algorithm: 'ssh-ed25519',
      fingerprint: FAKE_PUBKEY_FP,
      hostPattern: '[10.0.1.11]:2222',
      trustSource: 'user_known_hosts',
    })

    // 2. Hashed |1| bare-hostname entry (e.g. Debian HashKnownHosts yes) -> trusted by both.
    const salt = randomBytes(20)
    const digest = createHmac('sha1', salt).update('10.0.1.11', 'utf8').digest()
    await writeFile(
      userKh,
      `|1|${salt.toString('base64')}|${digest.toString('base64')} ssh-ed25519 ${FAKE_PUBKEY_B64}\n`,
    )
    expect(await plainTransport.isHostKeyTrusted(server)).toBe(true)
    const hashedProbe = await plainTransport.probe(server)
    expect(hashedProbe).toMatchObject({
      status: 'verified',
      fingerprint: FAKE_PUBKEY_FP,
      trustSource: 'user_known_hosts',
    })

    // 3. HostKeyAlias set -> disables bare-hostname fallback; neither isHostKeyTrusted nor probe reports verified.
    const aliasTransport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('ok', FAKE_PUBKEY_B64),
      resolve: makePortResolver({ hostKeyAlias: 'custom-alias' }),
      home: dir,
      platform: 'linux',
    })
    expect(await aliasTransport.isHostKeyTrusted(server)).toBe(false)
    const aliasProbe = await aliasTransport.probe(server)
    expect(aliasProbe).toMatchObject({
      status: 'new_fingerprint',
      errorCode: 'host_key_untrusted',
      algorithm: 'ssh-ed25519',
      fingerprint: FAKE_PUBKEY_FP,
      hostPattern: 'custom-alias',
    })

    // 4. Empty known_hosts with exit-0 ssh: probe must not report verified when isHostKeyTrusted is false.
    await writeFile(userKh, '')
    expect(await plainTransport.isHostKeyTrusted(server)).toBe(false)
    const untrustedProbe = await plainTransport.probe(server)
    expect(untrustedProbe).toMatchObject({
      status: 'new_fingerprint',
      errorCode: 'host_key_untrusted',
      fingerprint: FAKE_PUBKEY_FP,
      hostPattern: '[10.0.1.11]:2222',
    })
  })

  it('probes Windows cmd.exe servers via fallback shell check for key and interactive flows without retrying known SSH errors (#12200)', async () => {
    const userKh = path.join(dir, 'win_user_kh')
    await writeFile(userKh, `10.0.1.11 ssh-ed25519 ${FAKE_PUBKEY_B64}\n`)
    const server = makeServer()

    // 1. Key-based Windows cmd.exe probe with English stderr -> fallback identifies Windows_NT.
    await writeFile(logFile, '')
    const winEnTransport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('windows_cmd_en'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })
    const winEnRes = await winEnTransport.probe(server)
    expect(winEnRes).toMatchObject({
      status: 'verified',
      remoteOs: 'windows',
      remoteOsLabel: 'Windows',
      fingerprint: FAKE_PUBKEY_FP,
      trustSource: 'user_known_hosts',
    })
    const winEnCalls = await readLoggedCalls()
    expect(winEnCalls).toHaveLength(2)
    expect(winEnCalls[1]!.at(-1)).toBe('echo __KETTU_SHELL__=%OS%')

    // 2. Key-based Windows cmd.exe probe with GBK-encoded stderr -> fallback still identifies Windows_NT.
    await writeFile(logFile, '')
    const winGbkTransport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('windows_cmd_gbk'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })
    const winGbkRes = await winGbkTransport.probe(server)
    expect(winGbkRes).toMatchObject({
      status: 'verified',
      remoteOs: 'windows',
      remoteOsLabel: 'Windows',
    })
    const winGbkCalls = await readLoggedCalls()
    expect(winGbkCalls).toHaveLength(2)
    expect(winGbkCalls[1]!.at(-1)).toBe('echo __KETTU_SHELL__=%OS%')

    // 3. Interactive sign-in Windows cmd.exe probe runs fallback over the same signed-in ControlPath.
    await writeFile(logFile, '')
    const interactiveTransport = new SystemSshTransport({
      dataPath: dir,
      controlDir: path.join(dir, 'ctl-win-signin'),
      program: fakeProgram('windows_cmd_interactive'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })
    const signInsInternal = (
      interactiveTransport as unknown as {
        signIns: {
          signInMaster: (
            controlPath: string | null,
            target: unknown,
            signIn: SshSignIn,
            signal: AbortSignal,
          ) => Promise<{ answered: boolean; close: () => void; closed: Promise<void> }>
        }
      }
    ).signIns
    let masterClosed = false
    let capturedControlPath: string | null = null
    const signInMasterSpy = vi
      .spyOn(signInsInternal, 'signInMaster')
      .mockImplementation(async (controlPath) => {
        capturedControlPath = controlPath
        return {
          answered: true,
          close: () => {
            masterClosed = true
          },
          closed: Promise.resolve(),
        }
      })
    const signIn = vi.fn<SshSignIn>()
    const winInteractiveRes = await interactiveTransport.probe(server, { signIn })
    expect(winInteractiveRes).toMatchObject({
      status: 'verified',
      remoteOs: 'windows',
      remoteOsLabel: 'Windows',
      fingerprint: FAKE_PUBKEY_FP,
    })
    expect(signInMasterSpy).toHaveBeenCalledTimes(1)
    expect(masterClosed).toBe(true)
    expect(capturedControlPath).toBeTruthy()
    const interactiveCalls = await readLoggedCalls()
    expect(interactiveCalls).toHaveLength(3)
    expect(interactiveCalls[0]).toContain('ControlPath=none')
    expect(interactiveCalls[1]).toContain(`ControlPath=${capturedControlPath}`)
    expect(interactiveCalls[2]).toContain(`ControlPath=${capturedControlPath}`)
    expect(interactiveCalls[2]!.at(-1)).toBe('echo __KETTU_SHELL__=%OS%')

    // 4. Unknown SSH failure retries once, fails, and preserves original unreachable error.
    await writeFile(logFile, '')
    const unknownTransport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('unknown_ssh_fail'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })
    const unknownRes = await unknownTransport.probe(server)
    expect(unknownRes).toMatchObject({
      status: 'unreachable',
      errorCode: 'unknown',
    })
    expect(unknownRes.error).toContain('Unable to negotiate')
    expect(await readLoggedCalls()).toHaveLength(2)

    // 5. Non-Windows shell echoing literal %OS% is not misclassified as Windows.
    await writeFile(logFile, '')
    const posix255Transport = new SystemSshTransport({
      dataPath: dir,
      program: fakeProgram('posix_255_non_windows'),
      resolve: makeResolver(userKh),
      home: dir,
      platform: 'darwin',
    })
    const posix255Res = await posix255Transport.probe(server)
    expect(posix255Res).toMatchObject({
      status: 'unreachable',
      errorCode: 'unknown',
    })
    expect(posix255Res.error).toContain('unexpected shell init failure')
    expect(await readLoggedCalls()).toHaveLength(2)

    // 6. Known SSH errors (timeout, auth failure, bad key format) never run the fallback probe.
    for (const mode of ['unreachable_timeout', 'auth_password', 'bad_key_format'] as const) {
      await writeFile(logFile, '')
      const knownErrTransport = new SystemSshTransport({
        dataPath: dir,
        program: fakeProgram(mode),
        resolve: makeResolver(userKh),
        home: dir,
        platform: 'darwin',
      })
      await knownErrTransport.probe(server)
      const calls = await readLoggedCalls()
      expect(calls).toHaveLength(1)
      expect(calls.some((argv) => argv.at(-1) === 'echo __KETTU_SHELL__=%OS%')).toBe(false)
    }
  })
})
