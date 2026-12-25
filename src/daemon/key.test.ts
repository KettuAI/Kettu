import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { importRelayKey, relayHostId } from '@shared/remote/relay'
import {
  checkDataFolder,
  checkLogFolder,
  DataFolderError,
  keyIsPrivate,
  loadDeviceHostKey,
  loadHostKey,
  loadRelayHostKey,
  newHostKey,
  newRelayHostKey,
  prepareDaemonLogFolder,
  prepareDataFolder,
  privateFolder,
} from './key'

// Unix modes mean nothing on Windows, which the daemon does not run on.
const describeUnix = describe.skipIf(process.platform === 'win32')

let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-daemon-key-'))
})

afterEach(() => rm(dir, { recursive: true, force: true }))

const mode = async (file: string): Promise<number> => (await stat(file)).mode & 0o777
const keyFile = (): string => path.join(dir, 'remote', 'identity.json')

describeUnix('prepareDataFolder', () => {
  it('makes the folder only the user can open', async () => {
    const data = path.join(dir, 'a', 'kettu')
    await prepareDataFolder(data)
    expect(await mode(data)).toBe(0o700)
  })

  it('narrows a folder others can open', async () => {
    const data = path.join(dir, 'kettu')
    await mkdir(data, { mode: 0o755 })
    await chmod(data, 0o755)
    await prepareDataFolder(data)
    expect(await mode(data)).toBe(0o700)
  })

  it('names the folder and why it cannot be made', async () => {
    const refused = (code: string) => () =>
      Promise.reject(Object.assign(new Error(`${code}: refused`), { code }))
    await expect(prepareDataFolder('/proc/kettu-test', refused('ENOENT'))).rejects.toThrow(
      'The data folder /proc/kettu-test cannot be created: the folder above it takes no new folders',
    )
    await expect(prepareDataFolder('/sys/kettu-test', refused('EPERM'))).rejects.toThrow(
      'The data folder /sys/kettu-test cannot be created: EPERM: refused',
    )
  })

  it('wraps folder chmod failures in DataFolderError with actionable advice and does not proceed', async () => {
    const data = path.join(dir, 'shared')
    await mkdir(data, { mode: 0o755 })
    await chmod(data, 0o755)
    const eperm = () =>
      Promise.reject(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }))

    const err = await prepareDataFolder(data, undefined, { chmod: eperm }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DataFolderError)
    const message = (err as Error).message
    expect(message).not.toContain('\n')
    expect(message).toContain(data)
    expect(message).toContain('cannot be made private')
    expect(message).toContain('EPERM')
    expect(message).toContain('ownership')
    expect(message).toContain('KETTU_DAEMON_DATA')
    // Must not silently proceed or claim success; folder mode remains unchanged.
    expect(await mode(data)).toBe(0o755)

    const subErr = await privateFolder(data, { chmod: eperm }).catch((e: unknown) => e)
    expect(subErr).toBeInstanceOf(DataFolderError)
    expect((subErr as Error).message).toContain('KETTU_DAEMON_DATA')
  })
})

describeUnix('prepareDaemonLogFolder', () => {
  it('tightens Kettu state and log layers without altering shared .local/.local/state or following symlinks', async () => {
    const local = path.join(dir, '.local')
    const state = path.join(local, 'state')
    const kettuState = path.join(state, 'kettu')
    const logDir = path.join(kettuState, 'logs')
    const outside = path.join(dir, 'outside')
    await mkdir(logDir, { recursive: true, mode: 0o755 })
    await mkdir(outside, { mode: 0o755 })
    for (const folder of [local, state, kettuState, logDir, outside]) {
      await chmod(folder, 0o755)
    }

    const daemonLog = path.join(logDir, 'daemon.log')
    const agentLog = path.join(logDir, 'agent-host.log')
    const outsideLog = path.join(outside, 'other.log')
    const linkedLog = path.join(logDir, 'linked.log')
    for (const file of [daemonLog, agentLog, outsideLog]) {
      await writeFile(file, 'line\n', 'utf8')
      await chmod(file, 0o644)
    }
    await symlink(outsideLog, linkedLog)

    await prepareDaemonLogFolder({ platform: 'linux', env: {} }, logDir)

    expect(await mode(local)).toBe(0o755)
    expect(await mode(state)).toBe(0o755)
    expect(await mode(kettuState)).toBe(0o700)
    expect(await mode(logDir)).toBe(0o700)
    expect(await mode(daemonLog)).toBe(0o600)
    expect(await mode(agentLog)).toBe(0o600)
    expect((await lstat(linkedLog)).isSymbolicLink()).toBe(true)
    expect(await mode(outsideLog)).toBe(0o644)

    // macOS layout only tightens the Kettu Daemon folder itself, not ~/Library/Logs.
    const libraryLogs = path.join(dir, 'Library', 'Logs')
    const macLogDir = path.join(libraryLogs, 'Kettu Daemon')
    await mkdir(libraryLogs, { recursive: true, mode: 0o755 })
    await chmod(libraryLogs, 0o755)
    await prepareDaemonLogFolder({ platform: 'darwin', env: {} }, macLogDir)
    expect(await mode(libraryLogs)).toBe(0o755)
    expect(await mode(macLogDir)).toBe(0o700)

    // When Kettu's own state folder is a symlink, never follow it to modify targets elsewhere.
    const linkedKettuState = path.join(state, 'kettu-sym')
    await symlink(outside, linkedKettuState)
    await prepareDaemonLogFolder(
      { platform: 'linux', env: {} },
      path.join(linkedKettuState, 'logs'),
    )
    expect(await mode(outside)).toBe(0o755)
  })
})

describeUnix('checkDataFolder and checkLogFolder', () => {
  it('accepts an existing readable folder and a not-yet-created path', async () => {
    await expect(checkDataFolder(dir)).resolves.toBeUndefined()
    await expect(checkDataFolder(path.join(dir, 'does-not-exist'))).resolves.toBeUndefined()
    await expect(checkLogFolder(path.join(dir, 'missing-logs'))).resolves.toBeUndefined()
  })

  it('rejects a regular file, a path beneath a regular file, and a broken symlink with DataFolderError', async () => {
    const file = path.join(dir, 'datafile')
    await writeFile(file, 'x')

    const directErr = await checkDataFolder(file).catch((err: unknown) => err)
    expect(directErr).toBeInstanceOf(DataFolderError)
    expect((directErr as Error).message).toContain('is not a folder')
    expect((directErr as Error).message).toContain('KETTU_DAEMON_DATA')

    const nestedErr = await checkDataFolder(path.join(file, 'nested')).catch((err: unknown) => err)
    expect(nestedErr).toBeInstanceOf(DataFolderError)
    expect((nestedErr as Error).message).toContain('not a folder')

    const logErr = await checkLogFolder(path.join(file, 'logs')).catch((err: unknown) => err)
    expect(logErr).toBeInstanceOf(DataFolderError)
    expect((logErr as Error).message).toContain('log folder')

    const broken = path.join(dir, 'broken-link')
    await symlink(path.join(dir, 'nonexistent-target'), broken)
    const linkErr = await checkDataFolder(broken).catch((err: unknown) => err)
    expect(linkErr).toBeInstanceOf(DataFolderError)
    expect((linkErr as Error).message).toContain('broken symbolic link')
  })

  it.skipIf(process.getuid?.() === 0)('rejects an unreadable folder', async () => {
    const locked = path.join(dir, 'locked')
    await mkdir(locked, { mode: 0o000 })
    try {
      const err = await checkDataFolder(locked).catch((thrown: unknown) => thrown)
      expect(err).toBeInstanceOf(DataFolderError)
      expect((err as Error).message).toContain('no permission')
    } finally {
      await chmod(locked, 0o700)
    }
  })
})

describeUnix('loadHostKey', () => {
  it('makes the key on first start, in a file only the user can read', async () => {
    const identity = await loadHostKey(dir, () => {})
    expect(Buffer.from(identity.privateKey, 'base64')).toHaveLength(32)
    // The remote host is told the key is kept without the system's encryption.
    expect(identity.plainText).toBe(true)
    expect(await mode(keyFile())).toBe(0o600)
    expect(await mode(path.dirname(keyFile()))).toBe(0o700)
    expect(await keyIsPrivate(keyFile())).toBe(true)
    expect(JSON.parse(await readFile(keyFile(), 'utf8'))).toEqual({
      version: 1,
      privateKey: identity.privateKey,
      encrypted: false,
      plainText: true,
    })
  })

  it('keeps the key from then on', async () => {
    const first = await loadHostKey(dir, () => {})
    const second = await loadHostKey(dir, () => {})
    expect(second.privateKey).toBe(first.privateKey)
  })

  it('makes the file private again when others could read it, and says so', async () => {
    await loadHostKey(dir, () => {})
    await chmod(keyFile(), 0o644)
    expect(await keyIsPrivate(keyFile())).toBe(false)
    const warnings: string[] = []
    await loadHostKey(dir, (message) => warnings.push(message))
    expect(await mode(keyFile())).toBe(0o600)
    expect(warnings).toEqual([`Others could read ${keyFile()}; it is readable only by you again`])
  })

  it('wraps key file chmod failure in DataFolderError instead of proceeding', async () => {
    await loadHostKey(dir, () => {})
    await chmod(keyFile(), 0o644)
    const warnings: string[] = []
    const eperm = () =>
      Promise.reject(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }))

    const err = await loadHostKey(dir, (message) => warnings.push(message), {
      chmod: eperm,
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DataFolderError)
    const message = (err as Error).message
    expect(message).not.toContain('\n')
    expect(message).toContain(keyFile())
    expect(message).toContain('cannot be made private')
    expect(message).toContain('ownership')
    expect(message).toContain('KETTU_DAEMON_DATA')
    expect(warnings).toEqual([])
  })

  it("refuses a key the system encrypted, as in the app's data folder copied over", async () => {
    await mkdir(path.dirname(keyFile()), { recursive: true })
    const file = { version: 1, privateKey: 'ZW5jcnlwdGVk', encrypted: true, plainText: false }
    await writeFile(keyFile(), JSON.stringify(file), { mode: 0o600 })
    await expect(loadHostKey(dir, () => {})).rejects.toThrow('encrypted by the system')
  })

  it('reports no file before the first start', async () => {
    expect(await keyIsPrivate(keyFile())).toBeNull()
  })
})

describeUnix('newHostKey', () => {
  it('replaces the key, kept as the first was, for the next start too', async () => {
    const first = await loadHostKey(dir, () => {})
    const renewed = await newHostKey(dir)
    expect(renewed.privateKey).not.toBe(first.privateKey)
    expect(Buffer.from(renewed.privateKey, 'base64')).toHaveLength(32)
    expect(renewed.plainText).toBe(true)
    expect(await mode(keyFile())).toBe(0o600)
    expect((await loadHostKey(dir, () => {})).privateKey).toBe(renewed.privateKey)
  })
})

describeUnix('loadRelayHostKey', () => {
  it('keeps an Ed25519 key beside the identity, which a reset replaces', async () => {
    const first = await loadRelayHostKey(dir)
    const file = path.join(dir, 'remote', 'relay-key.json')
    expect(await mode(file)).toBe(0o600)
    const id = await relayHostId(
      (await importRelayKey(Buffer.from(first.privateKey, 'base64'))).publicKey,
    )
    expect((await loadRelayHostKey(dir)).privateKey).toBe(first.privateKey)
    const reset = await newRelayHostKey(dir)
    expect(reset.privateKey).not.toBe(first.privateKey)
    const next = await relayHostId(
      (await importRelayKey(Buffer.from(reset.privateKey, 'base64'))).publicKey,
    )
    expect(next).not.toBe(id)
    expect((await loadHostKey(dir, () => {})).privateKey).not.toBe(first.privateKey)
  })
})

describeUnix('loadDeviceHostKey', () => {
  it('生成独立的 0600 出向设备私钥，重置入向主机身份时保持不变，并自动收紧过宽权限', async () => {
    const hostFirst = await loadHostKey(dir, () => {})
    const deviceFirst = await loadDeviceHostKey(dir, () => {})
    const file = path.join(dir, 'remote', 'device-key.json')
    expect(Buffer.from(deviceFirst.privateKey, 'base64')).toHaveLength(32)
    expect(deviceFirst.plainText).toBe(true)
    expect(deviceFirst.privateKey).not.toBe(hostFirst.privateKey)
    expect(await mode(file)).toBe(0o600)

    // 重置主机入向身份不得破坏已配对出向主机依赖的设备私钥。
    await newHostKey(dir)
    expect((await loadDeviceHostKey(dir, () => {})).privateKey).toBe(deviceFirst.privateKey)

    // 权限被放宽时应自动收紧回 0600 并输出告警。
    await chmod(file, 0o644)
    const warnings: string[] = []
    await loadDeviceHostKey(dir, (message) => warnings.push(message))
    expect(await mode(file)).toBe(0o600)
    expect(warnings).toEqual([`Others could read ${file}; it is readable only by you again`])
  })

  it('wraps device key file chmod failure in DataFolderError instead of proceeding', async () => {
    await loadDeviceHostKey(dir, () => {})
    const file = path.join(dir, 'remote', 'device-key.json')
    await chmod(file, 0o644)
    const warnings: string[] = []
    const eperm = () =>
      Promise.reject(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }))

    const err = await loadDeviceHostKey(dir, (message) => warnings.push(message), {
      chmod: eperm,
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DataFolderError)
    const message = (err as Error).message
    expect(message).not.toContain('\n')
    expect(message).toContain(file)
    expect(message).toContain('cannot be made private')
    expect(message).toContain('ownership')
    expect(message).toContain('KETTU_DAEMON_DATA')
    expect(warnings).toEqual([])
  })
})
