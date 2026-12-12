import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CHECKSUMS, INSTALL_SCRIPT } from '../daemon/signed-release'
import { keyPair, releasesFetch, signedFiles, type TestPlace } from '../daemon/testing/releases'
import { CHECKSUMS_ENV, RELEASES_ENV } from '../daemon/update'
import {
  isRemoteDownloadFailure,
  localArchiveInstallRun,
  parseProbedSystem,
  parseTransferredArchive,
  probeSystemScript,
  relayInstallOverSsh,
  remotePackageFile,
  transferArchiveCommand,
  type SshProgram,
  type SshRun,
} from './ssh'

const INSTALL = path.resolve('tools/daemon/install.sh')
const DOWNLOADS = 'https://download.kettu.sh'
const releaseKey = keyPair()
const strangerKey = keyPair()

const currentSystem = (() => {
  const os =
    process.platform === 'linux' ? 'linux' : process.platform === 'darwin' ? 'darwin' : null
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : null
  const supported = os !== null && arch !== null && !(os === 'darwin' && arch === 'x64')
  return {
    supported,
    unameOs: os === 'linux' ? 'Linux' : 'Darwin',
    unameArch: arch === 'arm64' ? (os === 'linux' ? 'aarch64' : 'arm64') : 'x86_64',
    name: os && arch ? `kettu-daemon-${os}-${arch}` : '',
    file: os && arch ? `kettu-daemon-${os}-${arch}.tar.gz` : '',
  }
})()

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeArchiveFixture(version = '0.2.0', kettuScript?: string) {
  const root = makeTempDir('kettu-ssh-relay-')
  const home = path.join(root, 'home')
  const remoteTmp = path.join(root, 'remote-tmp')
  const localTmp = path.join(root, 'local-tmp')
  mkdirSync(home, { recursive: true })
  mkdirSync(remoteTmp, { recursive: true })
  mkdirSync(localTmp, { recursive: true })

  const pkgRoot = path.join(root, 'pkg')
  const binDir = path.join(pkgRoot, currentSystem.name, 'bin')
  mkdirSync(binDir, { recursive: true })
  const script =
    kettuScript ??
    [
      '#!/bin/sh',
      'case $1 in',
      `  --version) echo ${version} ;;`,
      '  service) exit 0 ;;',
      '  *) exit 0 ;;',
      'esac',
      '',
    ].join('\n')
  writeFileSync(path.join(binDir, 'kettu'), script, { mode: 0o755 })

  const archivePath = path.join(root, currentSystem.file)
  const tar = spawnSync('tar', ['-czf', archivePath, '-C', pkgRoot, currentSystem.name])
  expect(tar.status).toBe(0)
  const bytes = readFileSync(archivePath)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { root, home, remoteTmp, localTmp, archivePath, bytes, sha256 }
}

/** Creates a fake `ssh` program that runs the final SSH command argument locally under `sh -c`. */
function createFakeSsh(env: Record<string, string>, failCommandMatch?: string): SshProgram {
  const dir = makeTempDir('kettu-fake-ssh-')
  const scriptPath = path.join(dir, 'fake-ssh.mjs')
  writeFileSync(
    scriptPath,
    [
      "import { spawn } from 'node:child_process'",
      'const remoteCmd = process.argv[process.argv.length - 1]',
      ...(failCommandMatch
        ? [
            `if (remoteCmd.includes(${JSON.stringify(failCommandMatch)})) {`,
            "  process.stderr.write('simulated ssh failure\\n')",
            '  process.exit(1)',
            '}',
          ]
        : []),
      "const child = spawn('/bin/sh', ['-c', remoteCmd], { stdio: 'inherit', env: process.env })",
      "child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 : 1)))",
      '',
    ].join('\n'),
  )
  return {
    command: process.execPath,
    args: [scriptPath],
    env: { ...process.env, ...env },
  }
}

/** Creates a release fetch mock serving signed checksums plus binary package bytes. */
function makeBinaryReleasesFetch(
  version: string,
  fileName: string,
  bytes: Buffer,
  checksumsText: string,
  signingKey = releaseKey.privateKey,
): typeof fetch {
  const signed = signedFiles(
    version,
    { [INSTALL_SCRIPT]: '#!/bin/sh\n', [CHECKSUMS]: checksumsText },
    signingKey,
  )
  const { fetch: baseFetch } = releasesFetch({
    [DOWNLOADS]: { latest: version, files: signed } satisfies TestPlace,
  })
  const packageUrl = `${DOWNLOADS}/download/v${version}/${fileName}`
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url === packageUrl) {
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { 'content-length': String(bytes.byteLength) },
      })
    }
    return baseFetch(url, init)
  }) as typeof fetch
}

describe('SSH local-relay install fallback detection and helpers (#5158)', () => {
  const run = (overrides: Partial<SshRun>): SshRun => ({
    code: 1,
    stdout: '',
    stderr: '',
    problem: null,
    ...overrides,
  })

  it('detects remote download/TLS/timeout/missing-tool failures accurately', () => {
    expect(
      isRemoteDownloadFailure(
        run({
          stdout:
            'curl: (35) OpenSSL SSL_connect: SSL_ERROR_SYSCALL in connection to github.com:443\nkettu install: Could not download https://download.kettu.sh/download/v0.2.0/kettu-daemon-linux-x64.tar.gz\n',
        }),
      ),
    ).toBe(true)
    expect(
      isRemoteDownloadFailure(
        run({ stderr: 'curl: (6) Could not resolve host: download.kettu.sh' }),
      ),
    ).toBe(true)
    expect(
      isRemoteDownloadFailure(
        run({ stdout: 'curl: (28) Connection timed out after 30001 milliseconds' }),
      ),
    ).toBe(true)
    expect(
      isRemoteDownloadFailure(run({ stderr: 'kettu install: Downloading needs curl or wget' })),
    ).toBe(true)
    expect(
      isRemoteDownloadFailure(run({ stdout: 'Failed to connect to download.kettu.sh port 443' })),
    ).toBe(true)
  })

  it('does NOT trigger fallback on success, SSH failures, or non-download install errors', () => {
    expect(
      isRemoteDownloadFailure(run({ code: 0, stdout: 'kettu install: Could not download' })),
    ).toBe(false)
    expect(isRemoteDownloadFailure(run({ code: 255, stderr: 'Connection timed out' }))).toBe(false)
    expect(
      isRemoteDownloadFailure(run({ problem: 'unreachable', stderr: 'Could not resolve host' })),
    ).toBe(false)
    expect(
      isRemoteDownloadFailure(
        run({ stdout: 'kettu install: The Kettu daemon does not support systems with musl' }),
      ),
    ).toBe(false)
    expect(
      isRemoteDownloadFailure(
        run({
          stdout:
            'Installed the Kettu daemon 0.2.0\nkettu install: The daemon is installed, but its service is not set up',
        }),
      ),
    ).toBe(false)
    expect(
      isRemoteDownloadFailure(
        run({ stdout: "kettu install: /home/u/.local/bin/kettu is not the Kettu daemon's" }),
      ),
    ).toBe(false)
  })

  it('maps probed remote OS/arch (including macOS Rosetta) to package filenames', () => {
    expect(remotePackageFile({ os: 'Linux', arch: 'x86_64' })).toBe('kettu-daemon-linux-x64.tar.gz')
    expect(remotePackageFile({ os: 'Linux', arch: 'aarch64' })).toBe(
      'kettu-daemon-linux-arm64.tar.gz',
    )
    expect(remotePackageFile({ os: 'Darwin', arch: 'arm64' })).toBe(
      'kettu-daemon-darwin-arm64.tar.gz',
    )
    expect(remotePackageFile({ os: 'Darwin', arch: 'x86_64' }, true)).toBe(
      'kettu-daemon-darwin-arm64.tar.gz',
    )
    expect(remotePackageFile({ os: 'Darwin', arch: 'x86_64' }, false)).toBeNull()
    expect(remotePackageFile({ os: 'FreeBSD', arch: 'x86_64' })).toBeNull()
    expect(remotePackageFile(null)).toBeNull()

    expect(parseProbedSystem('noise\nkettu-ssh probe Linux x86_64 0\n')).toEqual({
      os: 'Linux',
      arch: 'x86_64',
      rosetta: false,
    })
    expect(parseProbedSystem('kettu-ssh probe Darwin x86_64 1\n')).toEqual({
      os: 'Darwin',
      arch: 'x86_64',
      rosetta: true,
    })
    expect(parseProbedSystem('nothing here')).toBeNull()
    expect(probeSystemScript()).toContain('uname -s')
    expect(probeSystemScript()).toContain('uname -m')
  })

  it('builds a shell-portable transferArchiveCommand and validates archive names and digests', () => {
    const hash = 'a'.repeat(64)
    const cmd = transferArchiveCommand('kettu-daemon-linux-x64.tar.gz', hash)
    expect(cmd.startsWith("sh -c '")).toBe(true)
    expect(cmd.endsWith("'")).toBe(true)
    const inner = cmd.slice("sh -c '".length, -1)
    // Must remain portable across sh/bash/zsh/csh/tcsh/fish: no single quotes, backslashes, or `!`.
    expect(inner).not.toContain("'")
    expect(inner).not.toContain('\\')
    expect(inner).not.toContain('!')
    expect(inner).toContain('umask 077')
    expect(inner).toContain('mktemp -d')
    expect(inner).toContain(hash)

    expect(() => transferArchiveCommand('../evil.tar.gz', hash)).toThrow()
    expect(() => transferArchiveCommand('kettu-daemon-linux-x64.tar.gz', 'short')).toThrow()

    expect(
      parseTransferredArchive(
        'banner\nkettu-ssh archive /tmp/kettu-ssh-install.abc123/kettu-daemon-linux-x64.tar.gz\n',
      ),
    ).toBe('/tmp/kettu-ssh-install.abc123/kettu-daemon-linux-x64.tar.gz')
    expect(
      parseTransferredArchive('kettu-ssh archive relative/kettu-daemon-linux-x64.tar.gz\n'),
    ).toBeNull()
    expect(
      parseTransferredArchive('kettu-ssh archive /tmp/../etc/kettu-daemon-linux-x64.tar.gz\n'),
    ).toBeNull()
    expect(
      parseTransferredArchive('kettu-ssh archive /tmp/kettu-ssh-install.abc/other.tar.gz\n'),
    ).toBeNull()
  })

  it('constructs localArchiveInstallRun with subshell isolation and cleanup trap', () => {
    const script = localArchiveInstallRun(
      '0.2.0',
      `${'b'.repeat(64)}  kettu-daemon-linux-x64.tar.gz\n`,
      '/tmp/kettu-ssh-install.123/kettu-daemon-linux-x64.tar.gz',
      '/tmp/kettu-ssh-install.123',
    )
    expect(script).toContain('trap cleanup_relay_dir EXIT INT TERM')
    expect(script).toContain('--local-archive')
    expect(script).toContain('KETTU_CHECKSUMS=')
  })
})

describe.skipIf(!currentSystem.supported)(
  'install.sh --local-archive mode and end-to-end relayInstallOverSsh (#5158)',
  () => {
    it('installs via --local-archive without curl/wget on PATH and rejects invalid archives without falling back to network', () => {
      const fixture = makeArchiveFixture('0.2.0')

      // Build a minimal PATH directory containing only tools needed locally (NO curl, NO wget).
      const noCurlBin = path.join(fixture.root, 'no-curl-bin')
      mkdirSync(noCurlBin)
      for (const tool of [
        'sh',
        'uname',
        'mktemp',
        'mkdir',
        'rm',
        'mv',
        'cp',
        'ln',
        'tar',
        'gzip',
        'gunzip',
        'awk',
        'sed',
        'grep',
        'tr',
        'dirname',
        'basename',
        'sysctl',
        'sha256sum',
        'shasum',
        'ldd',
        'getconf',
        'chmod',
        'cat',
        'id',
        'readlink',
      ]) {
        for (const dir of ['/usr/bin', '/bin']) {
          const full = path.join(dir, tool)
          if (existsSync(full) && !existsSync(path.join(noCurlBin, tool))) {
            symlinkSync(full, path.join(noCurlBin, tool))
          }
        }
      }

      const ok = spawnSync(
        '/bin/sh',
        [INSTALL, '--no-service', '--version', '0.2.0', '--local-archive', fixture.archivePath],
        {
          cwd: fixture.home,
          env: {
            HOME: fixture.home,
            PATH: noCurlBin,
            [CHECKSUMS_ENV]: `${fixture.sha256}  ${currentSystem.file}\n`,
            [RELEASES_ENV]: 'https://127.0.0.1:1/unreachable',
          },
          encoding: 'utf8',
        },
      )
      expect(ok.status).toBe(0)
      expect(ok.stdout).toContain(`Using verified local package ${currentSystem.file}`)
      expect(ok.stdout).toContain('Installed the Kettu daemon 0.2.0')
      expect(existsSync(path.join(fixture.home, '.local', 'bin', 'kettu'))).toBe(true)

      // Missing KETTU_CHECKSUMS must fail cleanly.
      const noChecksums = spawnSync(
        '/bin/sh',
        [INSTALL, '--no-service', '--version', '0.2.0', '--local-archive', fixture.archivePath],
        {
          cwd: fixture.home,
          env: { HOME: fixture.home, PATH: noCurlBin },
          encoding: 'utf8',
        },
      )
      expect(noChecksums.status).toBe(1)
      expect(noChecksums.stderr).toContain('--local-archive requires verified KETTU_CHECKSUMS')

      // Path traversal must be rejected.
      const traversal = spawnSync(
        '/bin/sh',
        [
          INSTALL,
          '--no-service',
          '--version',
          '0.2.0',
          '--local-archive',
          `${fixture.root}/home/../${currentSystem.file}`,
        ],
        {
          cwd: fixture.home,
          env: {
            HOME: fixture.home,
            PATH: noCurlBin,
            [CHECKSUMS_ENV]: `${fixture.sha256}  ${currentSystem.file}\n`,
          },
          encoding: 'utf8',
        },
      )
      expect(traversal.status).toBe(1)
      expect(traversal.stderr).toContain('Unsafe local archive path')

      // Symlinked archive must be rejected.
      const symArchive = path.join(fixture.root, 'symlink.tar.gz')
      symlinkSync(fixture.archivePath, symArchive)
      const symRun = spawnSync(
        '/bin/sh',
        [INSTALL, '--no-service', '--version', '0.2.0', '--local-archive', symArchive],
        {
          cwd: fixture.home,
          env: {
            HOME: fixture.home,
            PATH: noCurlBin,
            [CHECKSUMS_ENV]: `${fixture.sha256}  ${currentSystem.file}\n`,
          },
          encoding: 'utf8',
        },
      )
      expect(symRun.status).toBe(1)
      expect(symRun.stderr).toContain('is missing or not a regular file')

      // Checksum mismatch must fail and NOT fall back to download.
      const badSum = spawnSync(
        '/bin/sh',
        [INSTALL, '--no-service', '--version', '0.2.0', '--local-archive', fixture.archivePath],
        {
          cwd: fixture.home,
          env: {
            HOME: fixture.home,
            PATH: noCurlBin,
            [CHECKSUMS_ENV]: `${'f'.repeat(64)}  ${currentSystem.file}\n`,
          },
          encoding: 'utf8',
        },
      )
      expect(badSum.status).toBe(1)
      expect(badSum.stderr).toContain('does not match its checksum')
      expect(badSum.stderr).not.toContain('falling back')
    })

    it('probes remote OS/arch, downloads & verifies locally, pipes over SSH, installs, and cleans up temp dirs', async () => {
      const fixture = makeArchiveFixture('0.2.0')
      const checksumsText = `${fixture.sha256}  ${currentSystem.file}\n`
      const fetchMock = makeBinaryReleasesFetch(
        '0.2.0',
        currentSystem.file,
        fixture.bytes,
        checksumsText,
      )
      const program = createFakeSsh({
        HOME: fixture.home,
        TMPDIR: fixture.remoteTmp,
        PATH: '/usr/bin:/bin',
      })
      const logs: string[] = []

      const result = await relayInstallOverSsh({
        program,
        address: { target: 'user@airgapped-host' },
        version: '0.2.0',
        system: null, // Forces remote OS/arch probe over SSH
        requests: { fetch: fetchMock, userAgent: 'test', keys: [releaseKey.raw] },
        env: { [RELEASES_ENV]: DOWNLOADS },
        signal: new AbortController().signal,
        tmpDir: fixture.localTmp,
        log: (_level, message) => logs.push(message),
      })

      expect(result).not.toBeNull()
      expect(result!.code).toBe(0)
      expect(result!.stdout).toContain('Installed the Kettu daemon 0.2.0')
      expect(existsSync(path.join(fixture.home, '.local', 'bin', 'kettu'))).toBe(true)

      // Both remote temp dir and local staging dir must be completely cleaned up.
      expect(readdirSync(fixture.remoteTmp)).toEqual([])
      expect(readdirSync(fixture.localTmp)).toEqual([])

      // Clear diagnostic progress logs emitted.
      expect(
        logs.some((line) => line.includes('falling back to local download and SSH relay')),
      ).toBe(true)
      expect(logs.some((line) => line.includes('Verified local package'))).toBe(true)
      expect(logs.some((line) => line.includes('Local-relayed SSH daemon install succeeded'))).toBe(
        true,
      )
    })

    it('propagates bad signature, local SHA-256 mismatch, and SSH transfer failure cleanly with temp cleanup', async () => {
      const fixture = makeArchiveFixture('0.2.0')
      const program = createFakeSsh({
        HOME: fixture.home,
        TMPDIR: fixture.remoteTmp,
        PATH: '/usr/bin:/bin',
      })

      // 1. Bad signature on checksums file.
      const badSigFetch = makeBinaryReleasesFetch(
        '0.2.0',
        currentSystem.file,
        fixture.bytes,
        `${fixture.sha256}  ${currentSystem.file}\n`,
        strangerKey.privateKey,
      )
      const badSig = await relayInstallOverSsh({
        program,
        address: { target: 'user@airgapped-host' },
        version: '0.2.0',
        system: { os: currentSystem.unameOs, arch: currentSystem.unameArch },
        requests: { fetch: badSigFetch, userAgent: 'test', keys: [releaseKey.raw] },
        env: { [RELEASES_ENV]: DOWNLOADS },
        signal: new AbortController().signal,
        tmpDir: fixture.localTmp,
      })
      expect(badSig?.code).toBe(1)
      expect(badSig?.stderr).toContain('does not hold')

      // 2. Local archive bytes corrupted vs signed checksum.
      const corruptedFetch = makeBinaryReleasesFetch(
        '0.2.0',
        currentSystem.file,
        Buffer.from('tampered-tarball-bytes'),
        `${fixture.sha256}  ${currentSystem.file}\n`,
      )
      const corrupted = await relayInstallOverSsh({
        program,
        address: { target: 'user@airgapped-host' },
        version: '0.2.0',
        system: { os: currentSystem.unameOs, arch: currentSystem.unameArch },
        requests: { fetch: corruptedFetch, userAgent: 'test', keys: [releaseKey.raw] },
        env: { [RELEASES_ENV]: DOWNLOADS },
        signal: new AbortController().signal,
        tmpDir: fixture.localTmp,
      })
      expect(corrupted?.code).toBe(1)
      expect(corrupted?.stderr).toContain('Local relay download failed')
      expect(readdirSync(fixture.localTmp)).toEqual([])

      // 3. SSH transfer failure propagates cleanly and leaves no temp files behind.
      const failingSsh = createFakeSsh(
        { HOME: fixture.home, TMPDIR: fixture.remoteTmp, PATH: '/usr/bin:/bin' },
        'kettu-ssh-install',
      )
      const okFetch = makeBinaryReleasesFetch(
        '0.2.0',
        currentSystem.file,
        fixture.bytes,
        `${fixture.sha256}  ${currentSystem.file}\n`,
      )
      const sshFailed = await relayInstallOverSsh({
        program: failingSsh,
        address: { target: 'user@airgapped-host' },
        version: '0.2.0',
        system: { os: currentSystem.unameOs, arch: currentSystem.unameArch },
        requests: { fetch: okFetch, userAgent: 'test', keys: [releaseKey.raw] },
        env: { [RELEASES_ENV]: DOWNLOADS },
        signal: new AbortController().signal,
        tmpDir: fixture.localTmp,
      })
      expect(sshFailed?.code).toBe(1)
      expect(sshFailed?.stderr).toContain('simulated ssh failure')
      expect(readdirSync(fixture.localTmp)).toEqual([])
      expect(readdirSync(fixture.remoteTmp)).toEqual([])
    })
  },
)
