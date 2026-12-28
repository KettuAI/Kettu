import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import net from 'node:net'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CHECKSUMS_ENV, PACKAGE_FILE_ENV, RELEASES_ENV } from '../daemon/update'
import { CHECKSUMS, INSTALL_SCRIPT, SignedReleaseError } from '../daemon/signed-release'
import { keyPair, releasesFetch, signedFiles, type TestPlace } from '../daemon/testing/releases'
import { installRun, verifiedInstallRun } from './ssh'

const release = keyPair()
const stranger = keyPair()

const DOWNLOADS = 'https://download.kettu.sh'
const GITHUB = 'https://github.com/KettuAI/Kettu/releases'

const SUMS = `${'c'.repeat(64)}  kettu-daemon-linux-x64.tar.gz\n`
const signed = (key = release.privateKey) =>
  signedFiles('0.2.0', { [INSTALL_SCRIPT]: '#!/bin/sh\n', [CHECKSUMS]: SUMS }, key)
const place = (files: Record<string, string>): TestPlace => ({ latest: '0.2.0', files })

function requests(places: Record<string, TestPlace>) {
  const { fetch, requests } = releasesFetch(places)
  return { requests, deps: { fetch, userAgent: 'test', keys: [release.raw] } }
}

/** The line that sets the checksums in the script the app sends, which the script then reads. */
const checksumsLine = (script: string) =>
  script.split('\n').find((l) => l.startsWith('KETTU_CHECKSUMS='))

describe('the script the desktop app runs to install the daemon over SSH', () => {
  it('carries the checksums it verified, quoted for sh, and the release place it was told', async () => {
    const { deps, requests: asked } = requests({ [DOWNLOADS]: place(signed()) })
    const script = await verifiedInstallRun('0.2.0', deps, {})
    expect(script).toContain(`KETTU_CHECKSUMS='${SUMS.trimEnd()}\n'`)
    expect(script).toContain('export KETTU_CHECKSUMS')
    expect(script).not.toContain(`${RELEASES_ENV}=`)
    expect(asked).toEqual([
      `${DOWNLOADS}/download/v0.2.0/${CHECKSUMS}`,
      `${DOWNLOADS}/download/v0.2.0/${CHECKSUMS}.sig`,
    ])
  })

  it('takes GitHub when the download service signs nothing that holds', async () => {
    const { deps } = requests({
      [DOWNLOADS]: place(signed(stranger.privateKey)),
      [GITHUB]: place(signed()),
    })
    const script = await verifiedInstallRun('0.2.0', deps, {})
    expect(checksumsLine(script)).toBeDefined()
  })

  it('takes only the place KETTU_RELEASES_URL names, and passes it on', async () => {
    const mirror = 'https://mirror.example/releases'
    const { deps, requests: asked } = requests({
      [DOWNLOADS]: place(signed()),
      [mirror]: place(signed()),
    })
    const script = await verifiedInstallRun('0.2.0', deps, { [RELEASES_ENV]: mirror })
    expect(asked.every((url) => url.startsWith(mirror))).toBe(true)
    expect(script).toContain(`${RELEASES_ENV}=${mirror}`)
  })

  it('fails, with every place reason, when none serves checksums signed with the release key', async () => {
    const { deps } = requests({
      [DOWNLOADS]: place(signed(stranger.privateKey)),
      [GITHUB]: place({}),
    })
    const failure = await verifiedInstallRun('0.2.0', deps, {}).catch((e: Error) => e)
    expect(failure).toBeInstanceOf(SignedReleaseError)
    expect((failure as Error).message).toMatch(/does not hold/)
    expect((failure as Error).message).toMatch(/it answered 404/)
  })

  it('fails when the one place KETTU_RELEASES_URL names signs nothing, not trying others', async () => {
    const mirror = 'https://mirror.example/releases'
    const { deps, requests: asked } = requests({
      [DOWNLOADS]: place(signed()),
      [mirror]: place({}),
    })
    await expect(verifiedInstallRun('0.2.0', deps, { [RELEASES_ENV]: mirror })).rejects.toThrow()
    expect(asked.every((url) => url.startsWith(mirror))).toBe(true)
  })
})

const system = (() => {
  const os = { Linux: 'linux', Darwin: 'darwin' }[process.platform === 'linux' ? 'Linux' : 'Darwin']
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : null
  const supported =
    (process.platform === 'linux' || process.platform === 'darwin') &&
    arch !== null &&
    // The script refuses Intel Macs.
    !(os === 'darwin' && arch === 'x64')
  return { supported, name: `kettu-daemon-${os}-${arch}` }
})()

const folders: string[] = []

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

/**
 * A release folder laid out as GitHub's that holds only the package, which reports version 0.2.0,
 * and a HOME with nothing installed; `sums` is the checksum file, when the folder serves one.
 */
function setup(
  sums?: (hash: string) => string,
  kettuScript = '#!/bin/sh\necho 0.2.0\n',
  version = '0.2.0',
) {
  const root = mkdtempSync(path.join(tmpdir(), 'kettu-install-'))
  folders.push(root)
  const home = path.join(root, 'home')
  mkdirSync(home)
  const source = path.join(root, 'package', system.name, 'bin')
  mkdirSync(source, { recursive: true })
  writeFileSync(path.join(source, 'kettu'), kettuScript, { mode: 0o755 })
  const folder = path.join(root, 'releases', 'download', `v${version}`)
  mkdirSync(folder, { recursive: true })
  const file = `${system.name}.tar.gz`
  const tar = spawnSync('tar', [
    '-czf',
    path.join(folder, file),
    '-C',
    path.join(root, 'package'),
    system.name,
  ])
  expect(tar.status).toBe(0)
  const hash = createHash('sha256')
    .update(spawnSync('cat', [path.join(folder, file)], { maxBuffer: 1 << 26 }).stdout)
    .digest('hex')
  if (sums) writeFileSync(path.join(folder, 'kettu-daemon-sha256sums.txt'), sums(hash))
  return {
    root,
    home,
    hash,
    file,
    releases: `file://${path.join(root, 'releases')}`,
    versionsDir: path.join(home, '.local', 'share', 'kettu', 'versions'),
    linkPath: path.join(home, '.local', 'bin', 'kettu'),
    linked: () => existsSync(path.join(home, '.local', 'bin', 'kettu')),
  }
}

/** Places an already-installed Kettu version under `home` and links `~/.local/bin/kettu` to it. */
function installPrevious(
  home: string,
  version: string,
  script: string,
  extraVersions: string[] = [],
) {
  const versionsDir = path.join(home, '.local', 'share', 'kettu', 'versions')
  for (const extra of extraVersions) {
    mkdirSync(path.join(versionsDir, extra, 'bin'), { recursive: true })
  }
  const prevBin = path.join(versionsDir, version, 'bin')
  mkdirSync(prevBin, { recursive: true })
  const prevExe = path.join(prevBin, 'kettu')
  writeFileSync(prevExe, script, { mode: 0o755 })
  const binDir = path.join(home, '.local', 'bin')
  mkdirSync(binDir, { recursive: true })
  symlinkSync(prevExe, path.join(binDir, 'kettu'))
  return { prevExe }
}

const sh = (input: string | null, args: string[], home: string, env: Record<string, string>) =>
  spawnSync('sh', input === null ? args : ['-s'], {
    input: input ?? undefined,
    cwd: home,
    env: { HOME: home, PATH: '/usr/bin:/bin', ...env },
    encoding: 'utf8',
  })

const INSTALL = path.resolve('tools/daemon/install.sh')
const UNINSTALL = path.resolve('tools/daemon/uninstall.sh')

describe.skipIf(!system.supported)('the install script with checksums given', () => {
  it('installs when the script the app sends checks the package against them, with none downloaded', () => {
    const t = setup()
    const given = `0000  some-file's name.tar.gz\n${t.hash}  ${t.file}\n`
    const script = installRun('0.2.0', given, { [RELEASES_ENV]: t.releases })
    const run = sh(script, [], t.home, {})
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('Installed the Kettu daemon 0.2.0')
    expect(t.linked()).toBe(true)
  })

  it('unpacks as root in a container, where tar may not set the owner the package records', () => {
    const t = setup()
    // Stands in for GNU tar run by root there: it sets the owner unless told not to, and fails.
    const bin = path.join(t.root, 'bin')
    mkdirSync(bin)
    writeFileSync(
      path.join(bin, 'tar'),
      [
        '#!/bin/sh',
        'case $1 in',
        '  -*o*) PATH=/usr/bin:/bin exec tar "$@" ;;',
        'esac',
        "echo 'tar: Cannot change ownership to uid 1001, gid 1001: Operation not permitted' >&2",
        'exit 2',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    const script = installRun('0.2.0', `${t.hash}  ${t.file}\n`, { [RELEASES_ENV]: t.releases })
    const run = sh(script, [], t.home, { PATH: `${bin}:/usr/bin:/bin` })
    expect(run.stderr).not.toContain('Cannot change ownership')
    expect(run.status).toBe(0)
    expect(t.linked()).toBe(true)
  })

  it('refuses a package that does not match them, though the place serves checksums that do', () => {
    const t = setup((hash) => `${hash}  ${system.name}.tar.gz\n`)
    const wrong = `${'d'.repeat(64)}  ${t.file}\n`
    const run = sh(installRun('0.2.0', wrong, { [RELEASES_ENV]: t.releases }), [], t.home, {})
    expect(run.status).toBe(1)
    expect(run.stdout).toContain('does not match its checksum; nothing was installed')
    expect(t.linked()).toBe(false)
  })

  it('refuses a package when the checksums given are empty or list nothing for it', () => {
    const t = setup((hash) => `${hash}  ${system.name}.tar.gz\n`)
    for (const given of ['', `${t.hash}  other.tar.gz\n`]) {
      const run = sh(installRun('0.2.0', given, { [RELEASES_ENV]: t.releases }), [], t.home, {})
      expect(run.status).toBe(1)
      expect(run.stdout).toContain('The checksums given list no')
      expect(t.linked()).toBe(false)
    }
  })

  it('在提供已验签 KETTU_CHECKSUMS 与匹配本地 KETTU_PACKAGE_FILE 时直接本地校验安装而不发起网络下载', () => {
    const t = setup()
    const localArchive = path.join(t.root, 'releases', 'download', 'v0.2.0', t.file)
    const run = sh(null, [INSTALL, '--no-service', '--version', '0.2.0'], t.home, {
      [CHECKSUMS_ENV]: `${t.hash}  ${t.file}\n`,
      [PACKAGE_FILE_ENV]: localArchive,
      // 故意指向不可达的远端地址，验证完全走本地零下载路径。
      [RELEASES_ENV]: 'file:///nonexistent-kettu-releases-dir',
    })
    expect(run.status).toBe(0)
    expect(run.stdout).toContain(`Using verified local package ${t.file}`)
    expect(run.stdout).toContain('Installed the Kettu daemon 0.2.0')
    expect(t.linked()).toBe(true)
  })

  it('本地 KETTU_PACKAGE_FILE 缺失或校验和不匹配时安全回落至远端下载并验证通过后安装', () => {
    const t = setup()
    const corruptedLocal = path.join(t.root, 'corrupted.tar.gz')
    writeFileSync(corruptedLocal, 'corrupted-data')

    for (const candidate of [path.join(t.root, 'missing.tar.gz'), corruptedLocal]) {
      const home = mkdtempSync(path.join(t.root, 'home-fallback-'))
      const run = sh(null, [INSTALL, '--no-service', '--version', '0.2.0'], home, {
        [CHECKSUMS_ENV]: `${t.hash}  ${t.file}\n`,
        [PACKAGE_FILE_ENV]: candidate,
        [RELEASES_ENV]: t.releases,
      })
      expect(run.status).toBe(0)
      expect(run.stderr).toContain('falling back to download')
      expect(run.stdout).toContain('Installed the Kettu daemon 0.2.0')
      expect(existsSync(path.join(home, '.local', 'bin', 'kettu'))).toBe(true)
    }
  })

  it('未提供 KETTU_CHECKSUMS 时拒绝直接信任 KETTU_PACKAGE_FILE，回落至远端校验安装', () => {
    const t = setup((hash) => `${hash}  ${system.name}.tar.gz\n`)
    const corruptedLocal = path.join(t.root, 'unverified.tar.gz')
    writeFileSync(corruptedLocal, 'unverified-data')
    const run = sh(null, [INSTALL, '--no-service', '--version', '0.2.0'], t.home, {
      [PACKAGE_FILE_ENV]: corruptedLocal,
      [RELEASES_ENV]: t.releases,
    })
    expect(run.status).toBe(0)
    expect(run.stderr).toContain('Ignoring KETTU_PACKAGE_FILE without verified KETTU_CHECKSUMS')
    expect(t.linked()).toBe(true)
  })
})

describe.skipIf(!system.supported)('the install script without checksums given', () => {
  const args = ['--no-service', '--version', '0.2.0']

  it('still downloads the checksums from the place and checks the package', () => {
    const t = setup((hash) => `${hash}  ${system.name}.tar.gz\n`)
    const run = sh(null, [INSTALL, ...args], t.home, { [RELEASES_ENV]: t.releases })
    expect(run.status).toBe(0)
    expect(t.linked()).toBe(true)
  })

  it('refuses a package that does not match the downloaded checksums', () => {
    const t = setup(() => `${'e'.repeat(64)}  ${system.name}.tar.gz\n`)
    const run = sh(null, [INSTALL, ...args], t.home, { [RELEASES_ENV]: t.releases })
    expect(run.status).toBe(1)
    expect(t.linked()).toBe(false)
  })
})

describe.skipIf(!system.supported)('the install script rollback when service install fails', () => {
  it('rolls back the new version and keeps the previous symlink when a foreground daemon blocks service install', () => {
    const newKettu = [
      '#!/bin/sh',
      'case $1 in',
      '  --version) echo 0.2.0 ;;',
      "  status) echo 'Kettu daemon 0.1.37 is running in the foreground (pid 42)' ;;",
      "  service) echo 'kettu: A Kettu daemon runs in the foreground on this data folder (pid 42)' >&2; exit 1 ;;",
      'esac',
      '',
    ].join('\n')
    const prevKettu = [
      '#!/bin/sh',
      'case $1 in',
      '  --version) echo 0.1.37 ;;',
      "  status) echo 'Kettu daemon 0.1.37 is running in the foreground (pid 42)' ;;",
      'esac',
      '',
    ].join('\n')
    const t = setup(undefined, newKettu)
    const { prevExe } = installPrevious(t.home, '0.1.37', prevKettu, ['0.1.36'])
    const script = installRun('0.2.0', `${t.hash}  ${t.file}\n`, { [RELEASES_ENV]: t.releases })
    const run = sh(script, [], t.home, {})

    expect(run.status).toBe(1)
    expect(run.stdout).toContain('Could not set up the service for 0.2.0; kept 0.1.37')
    expect(readlinkSync(t.linkPath)).toBe(prevExe)
    expect(existsSync(path.join(t.versionsDir, '0.2.0'))).toBe(false)
    expect(existsSync(path.join(t.versionsDir, '0.1.36'))).toBe(true)
  })

  it('restores the replaced folder when reinstalling the same version fails service install', () => {
    const newKettu = [
      '#!/bin/sh',
      'case $1 in',
      '  --version) echo 0.2.0 ;;',
      "  status) echo 'Kettu daemon 0.2.0 is running as a service (pid 42)' ;;",
      '  service) exit 1 ;;',
      'esac',
      '',
    ].join('\n')
    const prevKettu = [
      '#!/bin/sh',
      '# original-0.2.0',
      'case $1 in',
      '  --version) echo 0.2.0 ;;',
      "  status) echo 'Kettu daemon 0.2.0 is running as a service (pid 42)' ;;",
      'esac',
      '',
    ].join('\n')
    const t = setup(undefined, newKettu)
    const { prevExe } = installPrevious(t.home, '0.2.0', prevKettu)
    const script = installRun('0.2.0', `${t.hash}  ${t.file}\n`, { [RELEASES_ENV]: t.releases })
    const run = sh(script, [], t.home, {})

    expect(run.status).toBe(1)
    expect(run.stdout).toContain('Could not set up the service for 0.2.0; kept 0.2.0')
    expect(readlinkSync(t.linkPath)).toBe(prevExe)
    expect(readFileSync(prevExe, 'utf8')).toContain('# original-0.2.0')
  })

  it('keeps the new version linked when service install exits non-zero only after starting the new service', () => {
    const newKettu = [
      '#!/bin/sh',
      'case $1 in',
      '  --version) echo 0.2.0 ;;',
      "  status) echo 'Kettu daemon 0.2.0 is running as a service (pid 99)' ;;",
      "  service) echo 'kettu: loginctl enable-linger failed' >&2; exit 1 ;;",
      'esac',
      '',
    ].join('\n')
    const prevKettu = [
      '#!/bin/sh',
      'case $1 in',
      '  --version) echo 0.1.37 ;;',
      "  status) echo 'Kettu daemon 0.1.37 is running as a service (pid 42)' ;;",
      'esac',
      '',
    ].join('\n')
    const t = setup(undefined, newKettu)
    installPrevious(t.home, '0.1.37', prevKettu)
    const script = installRun('0.2.0', `${t.hash}  ${t.file}\n`, { [RELEASES_ENV]: t.releases })
    const run = sh(script, [], t.home, {})

    expect(run.status).toBe(1)
    expect(run.stdout).toContain('service setup reported a warning')
    const installedDir = path.join(
      t.versionsDir,
      process.platform === 'darwin' ? 'current' : '0.2.0',
    )
    expect(readlinkSync(t.linkPath)).toBe(path.join(installedDir, 'bin', 'kettu'))
    expect(existsSync(installedDir)).toBe(true)
  })

  it('restores the previous service when a failed upgrade stopped the old service without starting the new one', () => {
    const t = setup(
      undefined,
      [
        '#!/bin/sh',
        'case $1 in',
        '  --version) echo 0.2.0 ;;',
        "  status) echo 'Kettu daemon is not running'; exit 3 ;;",
        '  service) exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
    )
    const restoredFlag = path.join(t.root, 'restored')
    const prevKettu = [
      '#!/bin/sh',
      'case $1 in',
      '  --version) echo 0.1.37 ;;',
      "  status) echo 'Kettu daemon 0.1.37 is running as a service (pid 42)' ;;",
      `  service) printf '%s\\n' "$*" > '${restoredFlag}' ;;`,
      'esac',
      '',
    ].join('\n')
    const { prevExe } = installPrevious(t.home, '0.1.37', prevKettu)
    const script = installRun('0.2.0', `${t.hash}  ${t.file}\n`, { [RELEASES_ENV]: t.releases })
    const run = sh(script, [], t.home, {})

    expect(run.status).toBe(1)
    expect(readlinkSync(t.linkPath)).toBe(prevExe)
    expect(existsSync(path.join(t.versionsDir, '0.2.0'))).toBe(false)
    expect(readFileSync(restoredFlag, 'utf8').trim()).toBe('service install')
  })

  it('keeps the installed binary on a fresh install when service install fails', () => {
    const newKettu = [
      '#!/bin/sh',
      'case $1 in',
      '  --version) echo 0.2.0 ;;',
      '  service) exit 1 ;;',
      'esac',
      '',
    ].join('\n')
    const t = setup(undefined, newKettu)
    const script = installRun('0.2.0', `${t.hash}  ${t.file}\n`, { [RELEASES_ENV]: t.releases })
    const run = sh(script, [], t.home, {})

    expect(run.status).toBe(1)
    expect(run.stdout).toContain('The daemon is installed, but its service is not set up')
    expect(t.linked()).toBe(true)
  })

  it('upgrades in place and uninstalls cleanly when shell XDG_DATA_HOME differs from the existing install', () => {
    const newKettu = [
      '#!/bin/sh',
      'case $1 in',
      '  --version) echo 0.2.0 ;;',
      '  service) exit 0 ;;',
      '  logout) exit 0 ;;',
      '  status) exit 3 ;;',
      'esac',
      '',
    ].join('\n')
    const prevKettu = '#!/bin/sh\necho 0.1.82\n'
    const t = setup(undefined, newKettu)
    installPrevious(t.home, '0.1.82', prevKettu)

    const dotfilesData = path.join(t.root, 'dotfiles-data')
    const run = sh(null, [INSTALL, '--no-service', '--version', '0.2.0'], t.home, {
      [CHECKSUMS_ENV]: `${t.hash}  ${t.file}\n`,
      [RELEASES_ENV]: t.releases,
      XDG_DATA_HOME: dotfilesData,
    })
    expect(run.status).toBe(0)
    const installedDir = path.join(
      t.versionsDir,
      process.platform === 'darwin' ? 'current' : '0.2.0',
    )
    expect(readlinkSync(t.linkPath)).toBe(path.join(installedDir, 'bin', 'kettu'))
    expect(existsSync(path.join(dotfilesData, 'kettu'))).toBe(false)

    const removed = sh(null, [UNINSTALL], t.home, { XDG_DATA_HOME: dotfilesData })
    expect(removed.status).toBe(0)
    expect(removed.stdout).toContain('kettu-uninstall done')
    expect(existsSync(t.linkPath)).toBe(false)
    expect(existsSync(t.versionsDir)).toBe(false)
  })
})

describe.skipIf(!system.supported || process.platform !== 'linux')(
  'the install script systemd user bus environment on Linux',
  () => {
    it('uses systemd user manager XDG_DATA_HOME on Linux service installs when shell XDG_DATA_HOME differs', () => {
      const fakeBin = mkdtempSync(path.join(tmpdir(), 'kettu-fake-bin-'))
      folders.push(fakeBin)
      const t = setup(
        undefined,
        [
          '#!/bin/sh',
          'case $1 in',
          '  --version) echo 0.2.0 ;;',
          '  service) exit 0 ;;',
          'esac',
          '',
        ].join('\n'),
      )
      writeFileSync(
        path.join(fakeBin, 'systemctl'),
        `#!/bin/sh\nif [ "$1" = "--user" ] && [ "$2" = "show-environment" ]; then\n  printf 'HOME=%s\\nPATH=/usr/bin\\n' '${t.home}'\n  exit 0\nfi\nexit 1\n`,
        { mode: 0o755 },
      )
      const dotfilesData = path.join(t.root, 'dotfiles-data')
      const script = installRun('0.2.0', `${t.hash}  ${t.file}\n`, { [RELEASES_ENV]: t.releases })
      const run = sh(script, [], t.home, {
        PATH: `${fakeBin}:/usr/bin:/bin`,
        XDG_DATA_HOME: dotfilesData,
      })
      expect(run.status).toBe(0)
      expect(readlinkSync(t.linkPath)).toBe(path.join(t.versionsDir, '0.2.0', 'bin', 'kettu'))
      expect(existsSync(path.join(dotfilesData, 'kettu'))).toBe(false)
    })

    it('exports DBUS_SESSION_BUS_ADDRESS from XDG_RUNTIME_DIR/bus before service install when unset', async () => {
      const envOut = path.join(mkdtempSync(path.join(tmpdir(), 'kettu-install-env-')), 'env')
      folders.push(path.dirname(envOut))
      const runtimeDir = path.join(path.dirname(envOut), 'run')
      const fakeBin = path.join(path.dirname(envOut), 'bin')
      mkdirSync(runtimeDir, { recursive: true })
      mkdirSync(fakeBin, { recursive: true })
      // Stub systemctl so hosts with a real systemd binary do not block trying to speak D-Bus
      // against the dummy Unix socket below.
      writeFileSync(path.join(fakeBin, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const busPath = path.join(runtimeDir, 'bus')
      const server = net.createServer((socket) => socket.destroy())
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(busPath, () => {
          server.off('error', reject)
          resolve()
        })
      })
      try {
        const newKettu = [
          '#!/bin/sh',
          'case $1 in',
          '  --version) echo 0.2.0 ;;',
          `  service) printf '%s\\n' "XDG=$XDG_RUNTIME_DIR" "DBUS=$DBUS_SESSION_BUS_ADDRESS" > '${envOut}' ;;`,
          'esac',
          '',
        ].join('\n')
        const t = setup(undefined, newKettu)
        const script = installRun('0.2.0', `${t.hash}  ${t.file}\n`, { [RELEASES_ENV]: t.releases })
        const run = sh(script, [], t.home, {
          PATH: `${fakeBin}:/usr/bin:/bin`,
          XDG_RUNTIME_DIR: runtimeDir,
        })
        expect(run.status).toBe(0)
        expect(readFileSync(envOut, 'utf8')).toBe(`XDG=${runtimeDir}\nDBUS=unix:path=${busPath}\n`)

        const preserved = sh(script, [], t.home, {
          PATH: `${fakeBin}:/usr/bin:/bin`,
          XDG_RUNTIME_DIR: runtimeDir,
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/custom/bus',
        })
        expect(preserved.status).toBe(0)
        expect(readFileSync(envOut, 'utf8')).toBe(`XDG=${runtimeDir}\nDBUS=unix:path=/custom/bus\n`)
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
  },
)

describe.skipIf(!system.supported || process.platform !== 'darwin')(
  'stable macOS versions/current layout across upgrades (#7469)',
  () => {
    /** Builds a tar.gz release package under an existing release root so multiple versions share one home. */
    function addRelease(root: string, version: string, kettuScript: string) {
      const stage = path.join(root, `pkg-${version}`)
      const pkgBin = path.join(stage, system.name, 'bin')
      mkdirSync(pkgBin, { recursive: true })
      writeFileSync(path.join(pkgBin, 'kettu'), kettuScript, { mode: 0o755 })
      const folder = path.join(root, 'releases', 'download', `v${version}`)
      mkdirSync(folder, { recursive: true })
      const file = `${system.name}.tar.gz`
      const tar = spawnSync('tar', ['-czf', path.join(folder, file), '-C', stage, system.name])
      expect(tar.status).toBe(0)
      const hash = createHash('sha256')
        .update(readFileSync(path.join(folder, file)))
        .digest('hex')
      return { file, hash }
    }

    it('migrates legacy versions/<ver> to a real versions/current dir and keeps realpath identical across upgrades', () => {
      const root = mkdtempSync(path.join(tmpdir(), 'kettu-mac-upgrade-'))
      folders.push(root)
      const home = path.join(root, 'home')
      mkdirSync(home)
      const releases = `file://${path.join(root, 'releases')}`
      const versionsDir = path.join(home, '.local', 'share', 'kettu', 'versions')
      const currentDir = path.join(versionsDir, 'current')
      const linkPath = path.join(home, '.local', 'bin', 'kettu')
      const recordedInvocations = path.join(root, 'service-install-paths.log')

      const makeKettu = (ver: string) =>
        [
          '#!/bin/sh',
          'case $1 in',
          `  --version) echo ${ver} ;;`,
          `  status) echo 'Kettu daemon ${ver} is running as a service (pid 100)' ;;`,
          `  service) printf '%s|%s\\n' '${ver}' "$(cd "$(dirname "$0")/.." && pwd -P)" >> '${recordedInvocations}' ;;`,
          'esac',
          '',
        ].join('\n')

      // Start from a legacy versioned install (0.1.85) with an older 0.1.84 backup.
      installPrevious(home, '0.1.85', makeKettu('0.1.85'), ['0.1.84'])

      const rel1 = addRelease(root, '0.2.0', makeKettu('0.2.0'))
      const rel2 = addRelease(root, '0.2.1', makeKettu('0.2.1'))

      // Upgrade 1: migrate legacy versions/0.1.85 -> versions/current (0.2.0).
      const run1 = sh(
        installRun('0.2.0', `${rel1.hash}  ${rel1.file}\n`, { [RELEASES_ENV]: releases }),
        [],
        home,
        {},
      )
      expect(run1.status).toBe(0)
      expect(lstatSync(currentDir).isDirectory()).toBe(true)
      expect(lstatSync(currentDir).isSymbolicLink()).toBe(false)
      expect(readlinkSync(linkPath)).toBe(path.join(currentDir, 'bin', 'kettu'))
      const realCurrentAfter1 = realpathSync(path.join(currentDir, 'bin', 'kettu'))
      expect(realCurrentAfter1).toContain('/versions/current/bin/kettu')
      expect(realCurrentAfter1).not.toContain('0.2.0')
      expect(existsSync(path.join(versionsDir, '0.1.85'))).toBe(true)
      expect(existsSync(path.join(versionsDir, '0.1.84'))).toBe(false)

      // Upgrade 2: upgrade versions/current (0.2.0) -> versions/current (0.2.1).
      const run2 = sh(
        installRun('0.2.1', `${rel2.hash}  ${rel2.file}\n`, { [RELEASES_ENV]: releases }),
        [],
        home,
        {},
      )
      expect(run2.status).toBe(0)
      expect(lstatSync(currentDir).isDirectory()).toBe(true)
      expect(lstatSync(currentDir).isSymbolicLink()).toBe(false)
      expect(readlinkSync(linkPath)).toBe(path.join(currentDir, 'bin', 'kettu'))
      const realCurrentAfter2 = realpathSync(path.join(currentDir, 'bin', 'kettu'))
      // Canonical realpath MUST remain identical across upgrades for macOS TCC.
      expect(realCurrentAfter2).toBe(realCurrentAfter1)
      // Previous version (0.2.0) is kept as rollback backup and older 0.1.85 is pruned.
      expect(existsSync(path.join(versionsDir, '0.2.0'))).toBe(true)
      expect(existsSync(path.join(versionsDir, '0.1.85'))).toBe(false)

      // Both service installs ran from the exact same canonical versions/current package root.
      const invocations = readFileSync(recordedInvocations, 'utf8').trim().split('\n')
      expect(invocations).toEqual([
        `0.2.0|${realpathSync(currentDir)}`,
        `0.2.1|${realpathSync(currentDir)}`,
      ])
    })

    it('rolls back versions/current, restores the previous service, and reports kept version on failed upgrade', () => {
      const root = mkdtempSync(path.join(tmpdir(), 'kettu-mac-rollback-'))
      folders.push(root)
      const home = path.join(root, 'home')
      mkdirSync(home)
      const releases = `file://${path.join(root, 'releases')}`
      const versionsDir = path.join(home, '.local', 'share', 'kettu', 'versions')
      const currentDir = path.join(versionsDir, 'current')
      const linkPath = path.join(home, '.local', 'bin', 'kettu')
      const restoredFlag = path.join(root, 'restored')

      const v1Kettu = [
        '#!/bin/sh',
        '# original-0.2.0',
        'case $1 in',
        '  --version) echo 0.2.0 ;;',
        "  status) echo 'Kettu daemon 0.2.0 is running as a service (pid 42)' ;;",
        `  service) printf '%s\\n' "$*" > '${restoredFlag}' ;;`,
        'esac',
        '',
      ].join('\n')
      const v2Kettu = [
        '#!/bin/sh',
        'case $1 in',
        '  --version) echo 0.2.1 ;;',
        "  status) echo 'Kettu daemon is not running'; exit 3 ;;",
        '  service) exit 1 ;;',
        'esac',
        '',
      ].join('\n')

      // Install 0.2.0 cleanly into versions/current first.
      const rel1 = addRelease(root, '0.2.0', v1Kettu)
      const run1 = sh(
        installRun('0.2.0', `${rel1.hash}  ${rel1.file}\n`, { [RELEASES_ENV]: releases }),
        [],
        home,
        {},
      )
      expect(run1.status).toBe(0)
      rmSync(restoredFlag, { force: true })

      // Attempt upgrade to 0.2.1 whose service install stops the old service then fails.
      const rel2 = addRelease(root, '0.2.1', v2Kettu)
      const run2 = sh(
        installRun('0.2.1', `${rel2.hash}  ${rel2.file}\n`, { [RELEASES_ENV]: releases }),
        [],
        home,
        {},
      )
      expect(run2.status).toBe(1)
      expect(run2.stdout).toContain('Could not set up the service for 0.2.1; kept 0.2.0')
      expect(readlinkSync(linkPath)).toBe(path.join(currentDir, 'bin', 'kettu'))
      expect(readFileSync(path.join(currentDir, 'bin', 'kettu'), 'utf8')).toContain(
        '# original-0.2.0',
      )
      expect(readFileSync(restoredFlag, 'utf8').trim()).toBe('service install')
    })

    it('replaces a pre-existing versions/current symlink with a real directory without clobbering its target and uninstalls under differing XDG_DATA_HOME', () => {
      const root = mkdtempSync(path.join(tmpdir(), 'kettu-mac-symlink-'))
      folders.push(root)
      const home = path.join(root, 'home')
      mkdirSync(home)
      const releases = `file://${path.join(root, 'releases')}`
      const versionsDir = path.join(home, '.local', 'share', 'kettu', 'versions')
      const legacyDir = path.join(versionsDir, '0.1.85')
      const currentDir = path.join(versionsDir, 'current')
      const binDir = path.join(home, '.local', 'bin')
      const linkPath = path.join(binDir, 'kettu')

      mkdirSync(path.join(legacyDir, 'bin'), { recursive: true })
      writeFileSync(
        path.join(legacyDir, 'bin', 'kettu'),
        '#!/bin/sh\n# legacy-0.1.85\necho 0.1.85\n',
        { mode: 0o755 },
      )
      symlinkSync(legacyDir, currentDir)
      mkdirSync(binDir, { recursive: true })
      symlinkSync(path.join(currentDir, 'bin', 'kettu'), linkPath)

      const newKettu = [
        '#!/bin/sh',
        'case $1 in',
        '  --version) echo 0.2.0 ;;',
        '  service) exit 0 ;;',
        '  logout) exit 0 ;;',
        '  status) exit 3 ;;',
        'esac',
        '',
      ].join('\n')
      const rel = addRelease(root, '0.2.0', newKettu)
      const dotfilesData = path.join(root, 'dotfiles-data')

      const upgraded = sh(null, [INSTALL, '--no-service', '--version', '0.2.0'], home, {
        [CHECKSUMS_ENV]: `${rel.hash}  ${rel.file}\n`,
        [RELEASES_ENV]: releases,
        XDG_DATA_HOME: dotfilesData,
      })
      expect(upgraded.status).toBe(0)
      expect(lstatSync(currentDir).isDirectory()).toBe(true)
      expect(lstatSync(currentDir).isSymbolicLink()).toBe(false)
      expect(readlinkSync(linkPath)).toBe(path.join(currentDir, 'bin', 'kettu'))
      // Original target of the manual symlink was not overwritten by a symlink.
      expect(lstatSync(legacyDir).isDirectory()).toBe(true)
      expect(lstatSync(legacyDir).isSymbolicLink()).toBe(false)
      expect(readFileSync(path.join(legacyDir, 'bin', 'kettu'), 'utf8')).toContain(
        '# legacy-0.1.85',
      )

      const removed = sh(null, [UNINSTALL], home, { XDG_DATA_HOME: dotfilesData })
      expect(removed.status).toBe(0)
      expect(removed.stdout).toContain('kettu-uninstall done')
      expect(existsSync(linkPath)).toBe(false)
      expect(existsSync(versionsDir)).toBe(false)
    })
  },
)

describe.skipIf(!system.supported)(
  'the install script locking and activate resilience (#12480, #12432)',
  () => {
    function addLocalArchive(root: string, version: string, kettuScript: string) {
      const stage = path.join(root, `pkg-${version}`)
      const pkgBin = path.join(stage, system.name, 'bin')
      mkdirSync(pkgBin, { recursive: true })
      writeFileSync(path.join(pkgBin, 'kettu'), kettuScript, { mode: 0o755 })
      const archivePath = path.join(root, `${system.name}-${version}.tar.gz`)
      const tar = spawnSync('tar', ['-czf', archivePath, '-C', stage, system.name])
      expect(tar.status).toBe(0)
      const hash = createHash('sha256').update(readFileSync(archivePath)).digest('hex')
      return { archivePath, checksums: `${hash}  ${system.name}.tar.gz\n` }
    }

    function runInstallAsync(
      args: string[],
      home: string,
      env: Record<string, string>,
    ): Promise<{ status: number | null; stdout: string; stderr: string }> {
      return new Promise((resolve, reject) => {
        const child = spawn('sh', [INSTALL, ...args], {
          cwd: home,
          env: { HOME: home, PATH: '/usr/bin:/bin', ...env },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8')
        })
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8')
        })
        child.on('error', reject)
        child.on('close', (status) => resolve({ status, stdout, stderr }))
      })
    }

    it('serializes concurrent installs with an atomic lock so activate() never deletes an in-flight version (#12480)', async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'kettu-install-lock-'))
      folders.push(root)
      const home = path.join(root, 'home')
      mkdirSync(home)
      const versionsDir = path.join(home, '.local', 'share', 'kettu', 'versions')
      const linkPath = path.join(home, '.local', 'bin', 'kettu')
      const slowStarted = path.join(root, 'slow-started')
      const slowStillPresent = path.join(root, 'slow-ok')

      installPrevious(
        home,
        '0.1.0',
        [
          '#!/bin/sh',
          'case $1 in',
          '  --version) echo 0.1.0 ;;',
          "  status) echo 'Kettu daemon 0.1.0 is running as a service (pid 10)' ;;",
          '  service) exit 0 ;;',
          'esac',
          '',
        ].join('\n'),
      )

      const slowPkg = addLocalArchive(
        root,
        '0.3.0',
        [
          '#!/bin/sh',
          'case $1 in',
          '  --version) echo 0.3.0 ;;',
          "  status) echo 'Kettu daemon 0.3.0 is running as a service (pid 30)' ;;",
          '  service)',
          `    printf 'started\\n' > '${slowStarted}'`,
          '    sleep 2',
          '    self_dir=$(cd "$(dirname "$0")/.." && pwd)',
          '    [ -x "$self_dir/bin/kettu" ] || { echo "own version dir $self_dir is gone" >&2; exit 1; }',
          `    printf '%s\\n' "$self_dir" > '${slowStillPresent}'`,
          '    exit 0',
          '    ;;',
          'esac',
          '',
        ].join('\n'),
      )
      const fastPkg = addLocalArchive(
        root,
        '0.2.0',
        [
          '#!/bin/sh',
          'case $1 in',
          '  --version) echo 0.2.0 ;;',
          "  status) echo 'Kettu daemon 0.2.0 is running as a service (pid 20)' ;;",
          '  service) exit 0 ;;',
          'esac',
          '',
        ].join('\n'),
      )

      const slowRun = runInstallAsync(
        ['--version', '0.3.0', '--local-archive', slowPkg.archivePath],
        home,
        { [CHECKSUMS_ENV]: slowPkg.checksums, KETTU_INSTALL_LOCK_TIMEOUT: '15' },
      )

      // Wait until slow 0.3.0 is inside service install holding the lock before launching fast 0.2.0.
      const deadline = Date.now() + 10_000
      while (!existsSync(slowStarted) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      expect(existsSync(slowStarted)).toBe(true)

      const fastRun = runInstallAsync(
        ['--version', '0.2.0', '--local-archive', fastPkg.archivePath],
        home,
        { [CHECKSUMS_ENV]: fastPkg.checksums, KETTU_INSTALL_LOCK_TIMEOUT: '15' },
      )

      const [slowRes, fastRes] = await Promise.all([slowRun, fastRun])
      expect(slowRes.status, slowRes.stderr).toBe(0)
      expect(fastRes.status, fastRes.stderr).toBe(0)
      expect(existsSync(slowStillPresent)).toBe(true)
      expect(fastRes.stdout).toContain('Waiting for another Kettu daemon install')
      expect(existsSync(path.join(versionsDir, '.install.lock'))).toBe(false)
      const finalDir = path.join(versionsDir, process.platform === 'darwin' ? 'current' : '0.2.0')
      expect(readlinkSync(linkPath)).toBe(path.join(finalDir, 'bin', 'kettu'))
      expect(existsSync(path.join(versionsDir, '0.3.0'))).toBe(true)
    })

    it('recovers stale PID/empty locks and fails cleanly when an active lock times out (#12480)', () => {
      const t = setup()
      const lockDir = path.join(t.versionsDir, '.install.lock')
      mkdirSync(lockDir, { recursive: true })

      // Obtain a guaranteed-dead PID by spawning and reaping a trivial process.
      const dead = spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' })
      const deadPid = dead.stdout.trim()
      expect(deadPid).toMatch(/^\d+$/)
      writeFileSync(path.join(lockDir, 'pid'), `${deadPid}\n`)

      // Stale lock with dead PID is recovered automatically.
      const recovered = sh(null, [INSTALL, '--no-service', '--version', '0.2.0'], t.home, {
        [CHECKSUMS_ENV]: `${t.hash}  ${t.file}\n`,
        [RELEASES_ENV]: t.releases,
        KETTU_INSTALL_LOCK_TIMEOUT: '0',
      })
      expect(recovered.status, recovered.stderr).toBe(0)
      expect(existsSync(lockDir)).toBe(false)
      expect(t.linked()).toBe(true)

      // Empty stale lock (no PID file) is also recovered cleanly.
      mkdirSync(lockDir, { recursive: true })
      const emptyRecovered = sh(null, [INSTALL, '--no-service', '--version', '0.2.0'], t.home, {
        [CHECKSUMS_ENV]: `${t.hash}  ${t.file}\n`,
        [RELEASES_ENV]: t.releases,
        KETTU_INSTALL_LOCK_TIMEOUT: '0',
      })
      expect(emptyRecovered.status, emptyRecovered.stderr).toBe(0)
      expect(existsSync(lockDir)).toBe(false)

      // Active lock held by a live PID fails cleanly without removing the holder's lock.
      mkdirSync(lockDir, { recursive: true })
      writeFileSync(path.join(lockDir, 'pid'), `${process.pid}\n`)
      const blocked = sh(null, [INSTALL, '--no-service', '--version', '0.2.0'], t.home, {
        [CHECKSUMS_ENV]: `${t.hash}  ${t.file}\n`,
        [RELEASES_ENV]: t.releases,
        KETTU_INSTALL_LOCK_TIMEOUT: '0',
      })
      expect(blocked.status).toBe(1)
      expect(blocked.stderr).toContain(
        `Another Kettu daemon install is already in progress (pid ${process.pid})`,
      )
      expect(existsSync(lockDir)).toBe(true)
    })

    it('pre-checks $bin writability and type before touching the service (#12432)', () => {
      // Case 1: ~/.local/bin is a regular file (works under any uid, including root).
      const fileRoot = mkdtempSync(path.join(tmpdir(), 'kettu-install-bin-file-'))
      folders.push(fileRoot)
      const fileHome = path.join(fileRoot, 'home')
      mkdirSync(path.join(fileHome, '.local'), { recursive: true })
      writeFileSync(path.join(fileHome, '.local', 'bin'), 'not-a-directory')
      const serviceTouchedFile = path.join(fileRoot, 'service-touched')
      const pkg = addLocalArchive(
        fileRoot,
        '0.2.0',
        [
          '#!/bin/sh',
          'case $1 in',
          '  --version) echo 0.2.0 ;;',
          `  service) printf 'called\\n' > '${serviceTouchedFile}'; exit 0 ;;`,
          'esac',
          '',
        ].join('\n'),
      )
      const fileRun = sh(
        null,
        [INSTALL, '--version', '0.2.0', '--local-archive', pkg.archivePath],
        fileHome,
        { [CHECKSUMS_ENV]: pkg.checksums },
      )
      expect(fileRun.status).toBe(1)
      expect(fileRun.stderr).toContain('not a directory')
      expect(existsSync(serviceTouchedFile)).toBe(false)

      // Case 2: ~/.local/bin is read-only (0500) during an upgrade (skip only when running as root).
      if (process.getuid?.() !== 0) {
        const roRoot = mkdtempSync(path.join(tmpdir(), 'kettu-install-bin-ro-'))
        folders.push(roRoot)
        const roHome = path.join(roRoot, 'home')
        mkdirSync(roHome)
        const serviceTouchedRo = path.join(roRoot, 'service-touched-ro')
        const { prevExe } = installPrevious(
          roHome,
          '0.1.0',
          [
            '#!/bin/sh',
            'case $1 in',
            '  --version) echo 0.1.0 ;;',
            "  status) echo 'Kettu daemon 0.1.0 is running as a service (pid 42)' ;;",
            'esac',
            '',
          ].join('\n'),
        )
        const roPkg = addLocalArchive(
          roRoot,
          '0.2.0',
          [
            '#!/bin/sh',
            'case $1 in',
            '  --version) echo 0.2.0 ;;',
            `  service) printf 'called\\n' > '${serviceTouchedRo}'; exit 0 ;;`,
            'esac',
            '',
          ].join('\n'),
        )
        const binDir = path.join(roHome, '.local', 'bin')
        chmodSync(binDir, 0o500)
        try {
          const roRun = sh(
            null,
            [INSTALL, '--version', '0.2.0', '--local-archive', roPkg.archivePath],
            roHome,
            { [CHECKSUMS_ENV]: roPkg.checksums },
          )
          expect(roRun.status).toBe(1)
          expect(roRun.stderr).toContain('Cannot write to')
          expect(roRun.stderr).toContain('nothing was installed')
          expect(existsSync(serviceTouchedRo)).toBe(false)
          expect(readlinkSync(path.join(binDir, 'kettu'))).toBe(prevExe)
          expect(
            existsSync(path.join(roHome, '.local', 'share', 'kettu', 'versions', '0.2.0')),
          ).toBe(false)
        } finally {
          chmodSync(binDir, 0o755)
        }
      }
    })

    it('keeps $target intact when activate() fails after service install already switched the service (#12432)', () => {
      const root = mkdtempSync(path.join(tmpdir(), 'kettu-install-activate-fail-'))
      folders.push(root)
      const home = path.join(root, 'home')
      mkdirSync(home)
      const versionsDir = path.join(home, '.local', 'share', 'kettu', 'versions')
      const binDir = path.join(home, '.local', 'bin')
      const linkPath = path.join(binDir, 'kettu')
      const serviceTargetFile = path.join(root, 'service-target')

      installPrevious(
        home,
        '0.1.0',
        [
          '#!/bin/sh',
          'case $1 in',
          '  --version) echo 0.1.0 ;;',
          "  status) echo 'Kettu daemon 0.1.0 is running as a service (pid 42)' ;;",
          'esac',
          '',
        ].join('\n'),
      )

      // Simulate a failure between precheck_bin and activate(): during service install, replace
      // $link with a non-empty directory so mv -f "$tmp_link" "$link" fails (even under root).
      const pkg = addLocalArchive(
        root,
        '0.2.0',
        [
          '#!/bin/sh',
          'case $1 in',
          '  --version) echo 0.2.0 ;;',
          "  status) echo 'Kettu daemon 0.2.0 is running as a service (pid 99)' ;;",
          '  service)',
          `    printf '%s\\n' "$0" > '${serviceTargetFile}'`,
          `    rm -f '${linkPath}'`,
          `    mkdir -p '${linkPath}'`,
          `    printf 'block\\n' > '${linkPath}/keep'`,
          '    exit 0',
          '    ;;',
          'esac',
          '',
        ].join('\n'),
      )

      const run = sh(
        null,
        [INSTALL, '--version', '0.2.0', '--local-archive', pkg.archivePath],
        home,
        { [CHECKSUMS_ENV]: pkg.checksums },
      )
      expect(run.status).toBe(1)
      expect(run.stderr).toContain('service was updated and started')
      expect(run.stderr).toContain('could not be updated')
      const serviceTarget = readFileSync(serviceTargetFile, 'utf8').trim()
      expect(existsSync(serviceTarget)).toBe(true)
      expect(existsSync(path.join(versionsDir, '.install.lock'))).toBe(false)

      // Also test permission loss between precheck_bin and activate() when running as non-root.
      if (process.getuid?.() !== 0) {
        const roRoot = mkdtempSync(path.join(tmpdir(), 'kettu-install-activate-ro-'))
        folders.push(roRoot)
        const roHome = path.join(roRoot, 'home')
        mkdirSync(roHome)
        const roBin = path.join(roHome, '.local', 'bin')
        const roTargetFile = path.join(roRoot, 'service-target-ro')
        installPrevious(
          roHome,
          '0.1.0',
          [
            '#!/bin/sh',
            'case $1 in',
            '  --version) echo 0.1.0 ;;',
            "  status) echo 'Kettu daemon 0.1.0 is running as a service (pid 42)' ;;",
            'esac',
            '',
          ].join('\n'),
        )
        const roPkg = addLocalArchive(
          roRoot,
          '0.2.0',
          [
            '#!/bin/sh',
            'case $1 in',
            '  --version) echo 0.2.0 ;;',
            "  status) echo 'Kettu daemon 0.2.0 is running as a service (pid 99)' ;;",
            '  service)',
            `    printf '%s\\n' "$0" > '${roTargetFile}'`,
            `    chmod 0500 '${roBin}'`,
            '    exit 0',
            '    ;;',
            'esac',
            '',
          ].join('\n'),
        )
        try {
          const roRun = sh(
            null,
            [INSTALL, '--version', '0.2.0', '--local-archive', roPkg.archivePath],
            roHome,
            { [CHECKSUMS_ENV]: roPkg.checksums },
          )
          expect(roRun.status).toBe(1)
          expect(roRun.stderr).toContain('service was updated and started')
          const roTarget = readFileSync(roTargetFile, 'utf8').trim()
          expect(existsSync(roTarget)).toBe(true)
        } finally {
          chmodSync(roBin, 0o755)
        }
      }
    })
  },
)
