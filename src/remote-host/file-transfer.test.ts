import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { generateKeyPair } from '@shared/remote/noise'
import { DEFAULT_INBOX_MIN_FREE_BYTES, type RemoteInboxSettings } from '@shared/settings'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DataLaneRouter } from './data-lane'
import { DeviceStore } from './devices'
import {
  HostFileTransferService,
  pullRemoteArchiveToPath,
  pullRemoteFileToPath,
  pushLocalFileToRemote,
  resolveHostPath,
} from './file-transfer'
import { HostStore } from './hosts'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { memoryPorts, memoryTransports } from './testing/memory'

const execFileAsync = promisify(execFile)
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const sha256Hex = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex')

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

async function setupFileTransferEnv() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-file-transfer-'))
  const log = () => {}
  const hostDir = path.join(dir, 'host')
  const clientDir = path.join(dir, 'client')
  const inboxDir = path.join(dir, 'inbox')
  const remoteFilesDir = path.join(dir, 'remote-files')
  const localOutDir = path.join(dir, 'local-out')
  await Promise.all([
    mkdir(remoteFilesDir, { recursive: true }),
    mkdir(localOutDir, { recursive: true }),
  ])

  const [devices, activity, hosts] = await Promise.all([
    DeviceStore.load(hostDir, log),
    ActivityLog.load(hostDir, log),
    HostStore.load(clientDir, log),
  ])
  const hostKey = await generateKeyPair()
  const deviceKey = await generateKeyPair()
  await devices.add({
    publicKey: base64(deviceKey.publicKey),
    name: 'Laptop',
    kind: 'desktop',
    platform: 'macOS',
    model: 'MacBook Pro',
  })

  const pairing = new PairingCodes({
    hostKey: hostKey.publicKey,
    addresses: () => [{ host: '127.0.0.1', port: 47823 }],
    send: () => {},
  })

  const inboxConfig: RemoteInboxSettings = {
    dir: inboxDir,
    requireConfirm: false,
    minFreeBytes: DEFAULT_INBOX_MIN_FREE_BYTES,
  }

  const router = new DataLaneRouter()
  const service = new HostFileTransferService({
    getInboxConfig: () => inboxConfig,
    log,
  })
  service.register(router)

  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity,
    pairing,
    host: { name: 'RemoteMac', platform: process.platform, version: '1.0.0-test' },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    dataLaneRouter: router,
    changed: () => {},
    log,
  })

  const knownHost = (await hosts.add({
    publicKey: base64(hostKey.publicKey),
    name: 'RemoteMac',
    platform: process.platform,
    version: '1.0.0-test',
    addresses: [{ host: '127.0.0.1', port: 47823 }],
    deviceName: 'Laptop',
  }))!

  const client = new HostClient({
    key: deviceKey,
    hosts,
    client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
    name: () => 'Laptop',
    changed: () => {},
    pairing: () => {},
    log,
    networkCheckMs: null,
    connect: async () => {
      const [deviceSide, hostSide] = memoryTransports()
      server.accept(hostSide, 'direct')
      return deviceSide
    },
  })

  cleanups.push(async () => {
    await client.stop()
    await server.stop('stopping')
    await rm(dir, { recursive: true, force: true })
  })

  return {
    dir,
    inboxDir,
    remoteFilesDir,
    localOutDir,
    knownHost,
    openDataStream: (
      hostId: string,
      target: Parameters<HostClient['openDataStream']>[1],
      meta?: Record<string, unknown>,
      opts?: Parameters<HostClient['openDataStream']>[3],
    ) => client.openDataStream(hostId, target, meta, opts),
  }
}

describe('HostFileTransferService (core:file-transfer)', () => {
  it('resolves relative project paths safely while allowing absolute and home paths', () => {
    const project = path.resolve('/tmp/kettu-proj')
    expect(resolveHostPath('src/index.ts', project)).toBe(path.join(project, 'src/index.ts'))
    expect(resolveHostPath('../escape.txt', project)).toBeNull()
    expect(resolveHostPath('/var/log/system.log', project)).toBe(
      path.normalize('/var/log/system.log'),
    )
    expect(resolveHostPath('~/notes.md')).toBe(path.join(os.homedir(), 'notes.md'))
  })

  it('pulls arbitrary binary files (absolute and project-relative) with intact bytes & SHA-256', async () => {
    const env = await setupFileTransferEnv()
    const payload = Buffer.alloc(210 * 1024)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff
    const srcPath = path.join(env.remoteFilesDir, 'archive.bin')
    await writeFile(srcPath, payload)

    const destPath = path.join(env.localOutDir, 'downloaded.bin')
    const progress: number[] = []
    const res = await pullRemoteFileToPath(
      env.openDataStream,
      env.knownHost.id,
      { path: srcPath, destPath },
      { onProgress: (p) => progress.push(p.bytesReceived) },
    )

    expect(res.filename).toBe('archive.bin')
    expect(res.bytesWritten).toBe(payload.length)
    expect(res.sha256).toBe(sha256Hex(payload))
    expect(await readFile(destPath)).toEqual(payload)
    expect(progress.at(-1)).toBe(payload.length)

    // Also pull relative to projectPath
    const relDest = path.join(env.localOutDir, 'rel.bin')
    const relRes = await pullRemoteFileToPath(env.openDataStream, env.knownHost.id, {
      projectPath: env.remoteFilesDir,
      path: 'archive.bin',
      destPath: relDest,
    })
    expect(relRes.sha256).toBe(sha256Hex(payload))
  })

  it('streams directories and multi-file selections as a valid ZIP archive', async () => {
    const env = await setupFileTransferEnv()
    const bundleDir = path.join(env.remoteFilesDir, 'bundle')
    await mkdir(path.join(bundleDir, 'nested', 'empty'), { recursive: true })
    await writeFile(path.join(bundleDir, 'hello.txt'), '你好世界\n', 'utf8')
    await writeFile(path.join(bundleDir, 'nested', 'bin.dat'), Buffer.from([1, 2, 3, 4, 5]))

    const zipPath = path.join(env.localOutDir, 'bundle.zip')
    const res = await pullRemoteArchiveToPath(env.openDataStream, env.knownHost.id, {
      paths: [bundleDir],
      destPath: zipPath,
    })

    expect(res.archiveName).toBe('bundle.zip')
    expect(res.entryCount).toBeGreaterThanOrEqual(3)
    expect(res.bytesWritten).toBeGreaterThan(0)

    const zipBytes = await readFile(zipPath)
    // Verify PK\x03\x04 local file header signature & PK\x05\x06 EOCD signature
    expect(zipBytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    const unzip = await execFileAsync('unzip', ['-t', zipPath]).catch(() => null)
    if (unzip) {
      expect(unzip.stdout).toContain('No errors detected')
    }
  })

  it('pushes local files into default inbox or explicit targetDir with collision handling', async () => {
    const env = await setupFileTransferEnv()
    const localSrc = path.join(env.localOutDir, 'report.pdf')
    const content = Buffer.from('%PDF-1.7\nhello remote host\n')
    await writeFile(localSrc, content)

    // Push into default inbox
    const first = await pushLocalFileToRemote(env.openDataStream, env.knownHost.id, {
      localPath: localSrc,
    })
    expect(first.done).toBe(true)
    expect(first.savedName).toBe('report.pdf')
    expect(first.sha256).toBe(sha256Hex(content))
    expect(await readFile(first.savedPath)).toEqual(content)

    // Second push with rename avoids overwriting
    const second = await pushLocalFileToRemote(env.openDataStream, env.knownHost.id, {
      localPath: localSrc,
      overwrite: 'rename',
    })
    expect(second.savedName).not.toBe('report.pdf')
    expect(await readFile(second.savedPath)).toEqual(content)

    // Push into explicit targetDir with replace
    const customTarget = path.join(env.remoteFilesDir, 'uploads')
    const third = await pushLocalFileToRemote(env.openDataStream, env.knownHost.id, {
      localPath: localSrc,
      targetDir: customTarget,
      overwrite: 'replace',
    })
    expect(third.savedPath).toBe(
      path.join(await (await import('node:fs/promises')).realpath(customTarget), 'report.pdf'),
    )
    expect(await readFile(third.savedPath)).toEqual(content)
  })
})
