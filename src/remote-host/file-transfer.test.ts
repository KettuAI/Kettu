import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
  type FileHandle,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { isDirectoryReadError } from '@shared/files'
import { PortRequestError } from '@shared/port-rpc'
import { generateKeyPair } from '@shared/remote/noise'
import { StreamMux, type MuxStream, type StreamMuxTransport } from '@shared/remote/stream-mux'
import { DEFAULT_INBOX_MIN_FREE_BYTES, type RemoteInboxSettings } from '@shared/settings'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DataLaneRouter } from './data-lane'
import { DeviceStore } from './devices'
import {
  HostFileTransferService,
  isPullFileDirectoryError,
  probeRemoteFileTarget,
  pullRemoteArchiveToPath,
  pullRemoteFileToPath,
  pushLocalFileToRemote,
  resolveHostPath,
  writeAll,
  type TransferWriteHandle,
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

  it('rejects project-relative symlink escapes on pull-file and pull-archive (#7893)', async () => {
    const env = await setupFileTransferEnv()
    const outsideDir = path.join(env.dir, 'outside-secret')
    await mkdir(outsideDir, { recursive: true })
    const secretPath = path.join(outsideDir, 'secret.txt')
    await writeFile(secretPath, 'top-secret', 'utf8')

    const insideFile = path.join(env.remoteFilesDir, 'inside.txt')
    await writeFile(insideFile, 'safe-inside', 'utf8')
    const safeLink = path.join(env.remoteFilesDir, 'safe-link.txt')
    const escapeLink = path.join(env.remoteFilesDir, 'escape-link.txt')
    const escapeDirLink = path.join(env.remoteFilesDir, 'escape-dir')
    await symlink(insideFile, safeLink)
    await symlink(secretPath, escapeLink)
    await symlink(outsideDir, escapeDirLink)

    // Safe symlink staying inside projectPath succeeds
    const safeDest = path.join(env.localOutDir, 'safe.txt')
    await pullRemoteFileToPath(env.openDataStream, env.knownHost.id, {
      projectPath: env.remoteFilesDir,
      path: 'safe-link.txt',
      destPath: safeDest,
    })
    expect(await readFile(safeDest, 'utf8')).toBe('safe-inside')

    // Escaping file symlink and escaping directory symlink are rejected on pull-file
    await expect(
      pullRemoteFileToPath(env.openDataStream, env.knownHost.id, {
        projectPath: env.remoteFilesDir,
        path: 'escape-link.txt',
        destPath: path.join(env.localOutDir, 'escape.txt'),
      }),
    ).rejects.toThrow(/escapes/i)
    await expect(
      pullRemoteFileToPath(env.openDataStream, env.knownHost.id, {
        projectPath: env.remoteFilesDir,
        path: 'escape-dir/secret.txt',
        destPath: path.join(env.localOutDir, 'escape-dir.txt'),
      }),
    ).rejects.toThrow(/escapes/i)

    // Escaping symlinks are rejected on pull-archive too
    await expect(
      pullRemoteArchiveToPath(env.openDataStream, env.knownHost.id, {
        projectPath: env.remoteFilesDir,
        paths: ['escape-link.txt'],
        destPath: path.join(env.localOutDir, 'escape.zip'),
      }),
    ).rejects.toThrow(/escapes/i)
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

  it('releases logical streams after repeated file and archive downloads past maxStreams (#5984)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ft-streams-'))
    const inboxConfig: RemoteInboxSettings = {
      dir,
      requireConfirm: false,
      minFreeBytes: DEFAULT_INBOX_MIN_FREE_BYTES,
    }
    const router = new DataLaneRouter()
    const service = new HostFileTransferService({ getInboxConfig: () => inboxConfig })
    service.register(router)

    const makeTransport = (peer: () => StreamMux): StreamMuxTransport => ({
      sendJson: async (value) => {
        queueMicrotask(() => peer().handleMessage({ kind: 'json', value }))
      },
      sendBytes: async (stream, data) => {
        const copy = data.slice()
        queueMicrotask(() => peer().handleMessage({ kind: 'bytes', stream, data: copy }))
      },
    })
    const clientMux: StreamMux = new StreamMux({
      role: 'initiator',
      transport: makeTransport(() => hostMux),
    })
    const hostMux: StreamMux = new StreamMux({
      role: 'responder',
      transport: makeTransport(() => clientMux),
      onIncoming: (req) =>
        router.dispatch({
          streamId: req.streamId,
          device: {
            id: 'dev-1',
            publicKey: '',
            name: 'Test',
            kind: 'desktop',
            platform: 'macOS',
            model: '',
            addedAt: 0,
            lastConnectedAt: null,
            account: null,
          },
          via: 'direct',
          target: req.target,
          initWindow: req.initWindow,
          ...(req.meta !== undefined ? { meta: req.meta } : {}),
          accept: (opts) => req.accept(opts),
          reject: (err) => req.reject(err),
        }),
    })
    cleanups.push(async () => {
      clientMux.close()
      hostMux.close()
      await rm(dir, { recursive: true, force: true })
    })

    const opened: MuxStream[] = []
    const openDataStream = async (
      _hostId: string,
      target: Parameters<HostClient['openDataStream']>[1],
      meta?: Record<string, unknown>,
      options?: Parameters<HostClient['openDataStream']>[3],
    ): Promise<MuxStream> => {
      const stream = await clientMux.openStream(target, { ...options, meta })
      opened.push(stream)
      return stream
    }

    const srcFile = path.join(dir, 'small.txt')
    await writeFile(srcFile, 'small payload')

    // Exceed the default 128-stream mux cap on the same connection without hitting `busy`.
    const totalDownloads = clientMux.maxStreams + 4
    for (let i = 0; i < totalDownloads; i++) {
      const destPath = path.join(dir, `file-${i}.txt`)
      const res = await pullRemoteFileToPath(openDataStream, 'host-1', {
        path: srcFile,
        destPath,
      })
      expect(res.bytesWritten).toBe(13)
      expect(opened.at(-1)?.localEnded).toBe(true)
      expect(opened.at(-1)?.remoteEnded).toBe(true)
      expect(clientMux.activeCount).toBe(0)
    }

    // Also verify ZIP archive pulls release their logical streams cleanly.
    const zipDest = path.join(dir, 'bundle.zip')
    const zipRes = await pullRemoteArchiveToPath(openDataStream, 'host-1', {
      paths: [srcFile],
      destPath: zipDest,
    })
    expect(zipRes.bytesWritten).toBeGreaterThan(0)
    expect(opened.at(-1)?.localEnded).toBe(true)
    expect(opened.at(-1)?.remoteEnded).toBe(true)
    expect(clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)
  })

  it('cancels cleanly when aborted during openDataStream setup and writes no destination file (#5986)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ft-cancel-'))
    const inboxConfig: RemoteInboxSettings = {
      dir,
      requireConfirm: false,
      minFreeBytes: DEFAULT_INBOX_MIN_FREE_BYTES,
    }
    const router = new DataLaneRouter()
    const service = new HostFileTransferService({ getInboxConfig: () => inboxConfig })
    service.register(router)

    const makeTransport = (peer: () => StreamMux): StreamMuxTransport => ({
      sendJson: async (value) => {
        queueMicrotask(() => peer().handleMessage({ kind: 'json', value }))
      },
      sendBytes: async (stream, data) => {
        const copy = data.slice()
        queueMicrotask(() => peer().handleMessage({ kind: 'bytes', stream, data: copy }))
      },
    })
    const clientMux: StreamMux = new StreamMux({
      role: 'initiator',
      transport: makeTransport(() => hostMux),
    })
    const hostMux: StreamMux = new StreamMux({
      role: 'responder',
      transport: makeTransport(() => clientMux),
      onIncoming: (req) =>
        router.dispatch({
          streamId: req.streamId,
          device: {
            id: 'dev-1',
            publicKey: '',
            name: 'Test',
            kind: 'desktop',
            platform: 'macOS',
            model: '',
            addedAt: 0,
            lastConnectedAt: null,
            account: null,
          },
          via: 'direct',
          target: req.target,
          initWindow: req.initWindow,
          ...(req.meta !== undefined ? { meta: req.meta } : {}),
          accept: (opts) => req.accept(opts),
          reject: (err) => req.reject(err),
        }),
    })
    cleanups.push(async () => {
      clientMux.close()
      hostMux.close()
      await rm(dir, { recursive: true, force: true })
    })

    const srcFile = path.join(dir, 'source.txt')
    await writeFile(srcFile, 'normal download payload')

    // 1. Abort while openDataStream is pending for pullRemoteFileToPath (even if opener resolves late).
    let releaseFileOpen!: () => void
    const fileOpenGate = new Promise<void>((res) => {
      releaseFileOpen = res
    })
    const fileAbort = new AbortController()
    let fileSignalPassed: AbortSignal | undefined
    const outDir = path.join(dir, 'out')
    await mkdir(outDir, { recursive: true })
    const fileDest = path.join(outDir, 'cancelled.txt')
    const fileWork = pullRemoteFileToPath(
      async (_hostId, target, meta, options) => {
        fileSignalPassed = options?.signal
        await fileOpenGate
        // Intentionally open without passing signal to verify late-stream cancellation too.
        return clientMux.openStream(target, { meta })
      },
      'host-1',
      { path: srcFile, destPath: fileDest },
      { signal: fileAbort.signal },
    )
    await new Promise((res) => setImmediate(res))
    fileAbort.abort()
    releaseFileOpen()

    await expect(fileWork).rejects.toThrow()
    expect(fileSignalPassed).toBe(fileAbort.signal)
    await expect(stat(fileDest)).rejects.toThrow()
    expect(await readdir(outDir)).toEqual([])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 2. Abort while openDataStream is pending for pullRemoteArchiveToPath.
    let releaseZipOpen!: () => void
    const zipOpenGate = new Promise<void>((res) => {
      releaseZipOpen = res
    })
    const zipAbort = new AbortController()
    let zipSignalPassed: AbortSignal | undefined
    const zipDest = path.join(outDir, 'cancelled.zip')
    const zipWork = pullRemoteArchiveToPath(
      async (_hostId, target, meta, options) => {
        zipSignalPassed = options?.signal
        await zipOpenGate
        return clientMux.openStream(target, { meta })
      },
      'host-1',
      { paths: [srcFile], destPath: zipDest },
      { signal: zipAbort.signal },
    )
    await new Promise((res) => setImmediate(res))
    zipAbort.abort()
    releaseZipOpen()

    await expect(zipWork).rejects.toThrow()
    expect(zipSignalPassed).toBe(zipAbort.signal)
    await expect(stat(zipDest)).rejects.toThrow()
    expect(await readdir(outDir)).toEqual([])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 3. Already-aborted signal rejects immediately without calling openDataStream.
    const preAborted = new AbortController()
    preAborted.abort()
    let openCalls = 0
    await expect(
      pullRemoteFileToPath(
        async () => {
          openCalls++
          throw new Error('Should not be called')
        },
        'host-1',
        { path: srcFile, destPath: path.join(outDir, 'never.txt') },
        { signal: preAborted.signal },
      ),
    ).rejects.toThrow()
    expect(openCalls).toBe(0)
  })

  it('fails and leaves destination untouched when the source file is truncated mid-download (#5961)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ft-truncated-'))
    const outDir = path.join(dir, 'out')
    await mkdir(outDir, { recursive: true })
    const inboxConfig: RemoteInboxSettings = {
      dir,
      requireConfirm: false,
      minFreeBytes: DEFAULT_INBOX_MIN_FREE_BYTES,
    }
    const router = new DataLaneRouter()
    const service = new HostFileTransferService({ getInboxConfig: () => inboxConfig })
    service.register(router)

    const hostToClientJson: unknown[] = []
    let onHostBytes: ((data: Uint8Array) => Promise<void> | void) | null = null

    const makeTransport = (
      peer: () => StreamMux,
      direction: 'c2h' | 'h2c',
    ): StreamMuxTransport => ({
      sendJson: async (value) => {
        if (direction === 'h2c') hostToClientJson.push(value)
        queueMicrotask(() => peer().handleMessage({ kind: 'json', value }))
      },
      sendBytes: async (stream, data) => {
        const copy = data.slice()
        if (direction === 'h2c' && onHostBytes) {
          await onHostBytes(copy)
        }
        queueMicrotask(() => peer().handleMessage({ kind: 'bytes', stream, data: copy }))
      },
    })

    const clientMux: StreamMux = new StreamMux({
      role: 'initiator',
      transport: makeTransport(() => hostMux, 'c2h'),
    })
    const hostMux: StreamMux = new StreamMux({
      role: 'responder',
      transport: makeTransport(() => clientMux, 'h2c'),
      onIncoming: (req) =>
        router.dispatch({
          streamId: req.streamId,
          device: {
            id: 'dev-1',
            publicKey: '',
            name: 'Test',
            kind: 'desktop',
            platform: 'macOS',
            model: '',
            addedAt: 0,
            lastConnectedAt: null,
            account: null,
          },
          via: 'direct',
          target: req.target,
          initWindow: req.initWindow,
          ...(req.meta !== undefined ? { meta: req.meta } : {}),
          accept: (opts) => req.accept(opts),
          reject: (err) => req.reject(err),
        }),
    })
    cleanups.push(async () => {
      clientMux.close()
      hostMux.close()
      await rm(dir, { recursive: true, force: true })
    })

    const openDataStream = (
      _hostId: string,
      target: Parameters<HostClient['openDataStream']>[1],
      meta?: Record<string, unknown>,
      options?: Parameters<HostClient['openDataStream']>[3],
    ): Promise<MuxStream> => clientMux.openStream(target, { ...options, meta })

    // 1. Truncate 23-byte file to 0 bytes right after pull ACK.
    const srcZero = path.join(dir, 'truncate-to-zero.txt')
    await writeFile(srcZero, 'normal download payload')
    let truncatedZero = false
    onHostBytes = async () => {
      if (truncatedZero) return
      truncatedZero = true
      await truncate(srcZero, 0)
    }
    const destZero = path.join(outDir, 'zero.txt')
    await expect(
      pullRemoteFileToPath(openDataStream, 'host-1', { path: srcZero, destPath: destZero }),
    ).rejects.toThrow(/ended early/i)
    await expect(stat(destZero)).rejects.toThrow()
    expect(await readdir(outDir)).toEqual([])
    expect(
      hostToClientJson.some(
        (m) =>
          typeof m === 'object' && m !== null && (m as { type?: string }).type === 'stream.cancel',
      ),
    ).toBe(true)
    expect(
      hostToClientJson.some(
        (m) =>
          typeof m === 'object' && m !== null && (m as { type?: string }).type === 'stream.end',
      ),
    ).toBe(false)
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 2. Truncate 23-byte file to 10 partial bytes after pull ACK, preserving existing destination.
    hostToClientJson.length = 0
    const srcPartial = path.join(dir, 'truncate-partial.txt')
    await writeFile(srcPartial, 'normal download payload')
    let truncatedPartial = false
    onHostBytes = async () => {
      if (truncatedPartial) return
      truncatedPartial = true
      await truncate(srcPartial, 10)
    }
    const existingDest = path.join(outDir, 'existing.txt')
    await writeFile(existingDest, 'existing valid content')
    await expect(
      pullRemoteFileToPath(openDataStream, 'host-1', { path: srcPartial, destPath: existingDest }),
    ).rejects.toThrow(/ended early/i)
    expect(await readFile(existingDest, 'utf8')).toBe('existing valid content')
    expect(await readdir(outDir)).toEqual(['existing.txt'])
    expect(
      hostToClientJson.some(
        (m) =>
          typeof m === 'object' && m !== null && (m as { type?: string }).type === 'stream.cancel',
      ),
    ).toBe(true)
    expect(
      hostToClientJson.some(
        (m) =>
          typeof m === 'object' && m !== null && (m as { type?: string }).type === 'stream.end',
      ),
    ).toBe(false)
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 3. Truncate a multi-chunk (>64 KiB) file after the first data chunk.
    hostToClientJson.length = 0
    const srcMulti = path.join(dir, 'truncate-multi.bin')
    await writeFile(srcMulti, Buffer.alloc(140 * 1024, 0xab))
    let hostFrames = 0
    onHostBytes = async () => {
      hostFrames++
      // Frame 1 is the ACK; frame 2 is the first 64 KiB chunk.
      if (hostFrames === 2) {
        await truncate(srcMulti, 70 * 1024)
      }
    }
    const destMulti = path.join(outDir, 'multi.bin')
    await expect(
      pullRemoteFileToPath(openDataStream, 'host-1', { path: srcMulti, destPath: destMulti }),
    ).rejects.toThrow(/ended early/i)
    await expect(stat(destMulti)).rejects.toThrow()
    expect(await readdir(outDir)).toEqual(['existing.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 4. Legitimate 0-byte file and intact non-empty file downloads still succeed.
    onHostBytes = null
    const srcEmpty = path.join(dir, 'empty.txt')
    await writeFile(srcEmpty, '')
    const destEmpty = path.join(outDir, 'empty.txt')
    const emptyProgress: { bytesReceived: number; totalBytes: number | null }[] = []
    const emptyRes = await pullRemoteFileToPath(
      openDataStream,
      'host-1',
      { path: srcEmpty, destPath: destEmpty },
      { onProgress: (p) => emptyProgress.push(p) },
    )
    expect(emptyRes.filename).toBe('empty.txt')
    expect(emptyRes.bytesWritten).toBe(0)
    expect(emptyRes.sha256).toBe(sha256Hex(Buffer.alloc(0)))
    expect((await stat(destEmpty)).size).toBe(0)
    expect(emptyProgress.at(-1)).toEqual({ bytesReceived: 0, totalBytes: 0 })

    const srcFull = path.join(dir, 'full.txt')
    await writeFile(srcFull, 'normal download payload')
    const destFull = path.join(outDir, 'full.txt')
    const fullRes = await pullRemoteFileToPath(openDataStream, 'host-1', {
      path: srcFull,
      destPath: destFull,
    })
    expect(fullRes.bytesWritten).toBe(23)
    expect(await readFile(destFull, 'utf8')).toBe('normal download payload')
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)
  })

  it('rejects premature clean EOF, overrun, and invalid ACK length on the client (#5961)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ft-client-len-'))
    const outDir = path.join(dir, 'out')
    await mkdir(outDir, { recursive: true })

    type MockPeerHandler = (stream: MuxStream) => Promise<void>
    let peerHandler: MockPeerHandler = async () => {}

    const makeTransport = (peer: () => StreamMux): StreamMuxTransport => ({
      sendJson: async (value) => {
        queueMicrotask(() => peer().handleMessage({ kind: 'json', value }))
      },
      sendBytes: async (stream, data) => {
        const copy = data.slice()
        queueMicrotask(() => peer().handleMessage({ kind: 'bytes', stream, data: copy }))
      },
    })
    const clientMux: StreamMux = new StreamMux({
      role: 'initiator',
      transport: makeTransport(() => hostMux),
    })
    const hostMux: StreamMux = new StreamMux({
      role: 'responder',
      transport: makeTransport(() => clientMux),
      onIncoming: async (req) => {
        const stream = req.accept()
        await peerHandler(stream)
      },
    })
    cleanups.push(async () => {
      clientMux.close()
      hostMux.close()
      await rm(dir, { recursive: true, force: true })
    })

    const encoder = new TextEncoder()
    const openDataStream = (
      _hostId: string,
      target: Parameters<HostClient['openDataStream']>[1],
      meta?: Record<string, unknown>,
      options?: Parameters<HostClient['openDataStream']>[3],
    ): Promise<MuxStream> => clientMux.openStream(target, { ...options, meta })

    // 1. Peer declares 23 bytes, sends 0 bytes, and ends stream cleanly.
    peerHandler = async (stream) => {
      await stream.write(
        encoder.encode(
          `${JSON.stringify({ ok: true, filename: 'short.txt', sizeBytes: 23, offset: 0, length: 23, mtimeMs: 1 })}\n`,
        ),
      )
      await stream.end()
    }
    const destZero = path.join(outDir, 'short-zero.txt')
    await expect(
      pullRemoteFileToPath(openDataStream, 'host-1', { path: '/short.txt', destPath: destZero }),
    ).rejects.toThrow(/Incomplete remote file download: received 0 of 23 bytes/)
    await expect(stat(destZero)).rejects.toThrow()
    expect(await readdir(outDir)).toEqual([])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 2. Peer declares 23 bytes, sends 10 bytes, and ends stream cleanly; existing file stays intact.
    peerHandler = async (stream) => {
      await stream.write(
        encoder.encode(
          `${JSON.stringify({ ok: true, filename: 'short.txt', sizeBytes: 23, offset: 0, length: 23, mtimeMs: 1 })}\n`,
        ),
      )
      await stream.write(encoder.encode('0123456789'))
      await stream.end()
    }
    const existingDest = path.join(outDir, 'keep.txt')
    await writeFile(existingDest, 'keep-me')
    await expect(
      pullRemoteFileToPath(openDataStream, 'host-1', {
        path: '/short.txt',
        destPath: existingDest,
      }),
    ).rejects.toThrow(/Incomplete remote file download: received 10 of 23 bytes/)
    expect(await readFile(existingDest, 'utf8')).toBe('keep-me')
    expect(await readdir(outDir)).toEqual(['keep.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 3. Peer sends more bytes than declared length (in same packet as ACK).
    peerHandler = async (stream) => {
      await stream.write(
        encoder.encode(
          `${JSON.stringify({ ok: true, filename: 'over.txt', sizeBytes: 5, offset: 0, length: 5, mtimeMs: 1 })}\n0123456789`,
        ),
      )
      await stream.end()
    }
    const destOver = path.join(outDir, 'over.txt')
    await expect(
      pullRemoteFileToPath(openDataStream, 'host-1', { path: '/over.txt', destPath: destOver }),
    ).rejects.toThrow(/exceeded declared length/)
    await expect(stat(destOver)).rejects.toThrow()
    expect(await readdir(outDir)).toEqual(['keep.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 4. Peer omits valid length in pull ACK.
    peerHandler = async (stream) => {
      await stream.write(
        encoder.encode(`${JSON.stringify({ ok: true, filename: 'bad.txt' })}\nhello`),
      )
      await stream.end()
    }
    const destBad = path.join(outDir, 'bad.txt')
    await expect(
      pullRemoteFileToPath(openDataStream, 'host-1', { path: '/bad.txt', destPath: destBad }),
    ).rejects.toThrow(/missing valid length/i)
    await expect(stat(destBad)).rejects.toThrow()
    expect(await readdir(outDir)).toEqual(['keep.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)
  })

  it('tags directory pull-file rejections and probes folders vs regular files cleanly (#6961)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ft-probe-'))
    const outDir = path.join(dir, 'out')
    const folder = path.join(dir, 'my-folder')
    const regularFile = path.join(dir, 'notes.txt')
    const emptyFile = path.join(dir, 'empty.txt')
    await mkdir(outDir, { recursive: true })
    await mkdir(folder, { recursive: true })
    await writeFile(path.join(folder, 'inside.txt'), 'folder content', 'utf8')
    await writeFile(regularFile, 'regular file content', 'utf8')
    await writeFile(emptyFile, '', 'utf8')

    const inboxConfig: RemoteInboxSettings = {
      dir,
      requireConfirm: false,
      minFreeBytes: DEFAULT_INBOX_MIN_FREE_BYTES,
    }
    const router = new DataLaneRouter()
    const service = new HostFileTransferService({ getInboxConfig: () => inboxConfig })
    service.register(router)

    const makeTransport = (peer: () => StreamMux): StreamMuxTransport => ({
      sendJson: async (value) => {
        queueMicrotask(() => peer().handleMessage({ kind: 'json', value }))
      },
      sendBytes: async (stream, data) => {
        const copy = data.slice()
        queueMicrotask(() => peer().handleMessage({ kind: 'bytes', stream, data: copy }))
      },
    })
    const clientMux: StreamMux = new StreamMux({
      role: 'initiator',
      transport: makeTransport(() => hostMux),
    })
    const hostMux: StreamMux = new StreamMux({
      role: 'responder',
      transport: makeTransport(() => clientMux),
      onIncoming: (req) =>
        router.dispatch({
          streamId: req.streamId,
          device: {
            id: 'dev-1',
            publicKey: '',
            name: 'Test',
            kind: 'desktop',
            platform: 'macOS',
            model: '',
            addedAt: 0,
            lastConnectedAt: null,
            account: null,
          },
          via: 'direct',
          target: req.target,
          initWindow: req.initWindow,
          ...(req.meta !== undefined ? { meta: req.meta } : {}),
          accept: (opts) => req.accept(opts),
          reject: (err) => req.reject(err),
        }),
    })
    cleanups.push(async () => {
      clientMux.close()
      hostMux.close()
      await rm(dir, { recursive: true, force: true })
    })

    const openDataStream = (
      _hostId: string,
      target: Parameters<HostClient['openDataStream']>[1],
      meta?: Record<string, unknown>,
      options?: Parameters<HostClient['openDataStream']>[3],
    ): Promise<MuxStream> => clientMux.openStream(target, { ...options, meta })

    // Direct pull-file on a folder rejects with structured is_directory metadata.
    let dirError: unknown = null
    try {
      await pullRemoteFileToPath(openDataStream, 'host-1', {
        path: folder,
        destPath: path.join(outDir, 'should-not-exist'),
      })
    } catch (err) {
      dirError = err
    }
    expect(isDirectoryReadError(dirError)).toBe(true)
    expect(isPullFileDirectoryError(dirError)).toBe(true)

    // Probe detects directory, regular file, 0-byte file, and missing path without leaking streams.
    await expect(probeRemoteFileTarget(openDataStream, 'host-1', { path: folder })).resolves.toBe(
      'directory',
    )
    await expect(
      probeRemoteFileTarget(openDataStream, 'host-1', { path: regularFile }),
    ).resolves.toBe('file')
    await expect(
      probeRemoteFileTarget(openDataStream, 'host-1', { path: emptyFile }),
    ).resolves.toBe('file')
    await expect(
      probeRemoteFileTarget(openDataStream, 'host-1', { path: path.join(dir, 'missing') }),
    ).resolves.toBe('unknown')

    // Legacy host rejection without `data.reason` is still recognized as a directory.
    await expect(
      probeRemoteFileTarget(
        async () => {
          throw new PortRequestError({
            code: 'invalid_params',
            message: 'Target path is not a regular file',
          })
        },
        'host-legacy',
        { path: folder },
      ),
    ).resolves.toBe('directory')
    expect(
      isPullFileDirectoryError(
        new PortRequestError({ code: 'not_found', message: 'File not found' }),
      ),
    ).toBe(false)

    // After detecting a directory, pullRemoteArchiveToPath streams it cleanly as a ZIP.
    const zipDest = path.join(outDir, 'my-folder.zip')
    const archived = await pullRemoteArchiveToPath(openDataStream, 'host-1', {
      paths: [folder],
      destPath: zipDest,
    })
    expect(archived.archiveName).toBe('my-folder.zip')
    expect(archived.entryCount).toBe(1)
    expect((await readFile(zipDest)).subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)
  })
})

function wrapTransferHandle(
  realHandle: FileHandle,
  overrides: Partial<TransferWriteHandle> = {},
): TransferWriteHandle {
  return {
    write: (buffer, offset, length, position) =>
      overrides.write
        ? overrides.write(buffer, offset, length, position)
        : realHandle.write(buffer, offset, length, position),
    sync: () => (overrides.sync ? overrides.sync() : realHandle.sync()),
    stat: () => (overrides.stat ? overrides.stat() : realHandle.stat()),
    close: () => (overrides.close ? overrides.close() : realHandle.close()),
  }
}

describe('writeAll (#7526)', () => {
  it('loops across chunked short writes with both 1-arg and 4-arg handle wrappers and skips empty chunks', async () => {
    const writes: Array<{ chunk: string; position: number | null | undefined }> = []
    const fourArgHandle = {
      write: async (
        buffer: Uint8Array,
        offset = 0,
        length = buffer.byteLength - offset,
        position?: number | null,
      ) => {
        const take = Math.min(length, 3)
        writes.push({
          chunk: Buffer.from(buffer.subarray(offset, offset + take)).toString('utf8'),
          position,
        })
        return { bytesWritten: take }
      },
    }

    expect(await writeAll(fourArgHandle, Buffer.alloc(0), 4)).toBe(0)
    expect(writes).toEqual([])

    const framed = Buffer.from('HEADER\nabcdefgh', 'utf8')
    const subPayload = framed.subarray(7)
    expect(await writeAll(fourArgHandle, subPayload, 4)).toBe(8)
    expect(writes).toEqual([
      { chunk: 'abc', position: 4 },
      { chunk: 'def', position: 7 },
      { chunk: 'gh', position: 10 },
    ])

    // Single-argument wrapper style: `chunk => write(chunk.subarray(0, 3))`
    const oneArgParts: string[] = []
    const oneArgHandle = {
      write: async (chunk: Uint8Array) => {
        const slice = chunk.subarray(0, 3)
        oneArgParts.push(Buffer.from(slice).toString('utf8'))
        return { bytesWritten: slice.byteLength }
      },
    }
    expect(await writeAll(oneArgHandle, subPayload)).toBe(8)
    expect(oneArgParts).toEqual(['abc', 'def', 'gh'])
  })

  it('rejects zero-progress, invalid bytesWritten, invalid startOffset, and aborted signals', async () => {
    for (const bad of [0, -1, 1.5, Number.NaN, 9]) {
      await expect(
        writeAll({ write: async () => ({ bytesWritten: bad }) }, Buffer.from('abcdefgh', 'utf8')),
      ).rejects.toThrow()
    }

    // Returning more than remaining on a subsequent short write must also fail.
    let calls = 0
    await expect(
      writeAll(
        {
          write: async () => {
            calls++
            return { bytesWritten: calls === 1 ? 6 : 3 }
          },
        },
        Buffer.from('abcdefgh', 'utf8'),
      ),
    ).rejects.toThrow(/Invalid bytesWritten/)

    for (const badOffset of [-1, 1.5, Number.NaN]) {
      await expect(
        writeAll({ write: async () => ({ bytesWritten: 1 }) }, Buffer.from('a', 'utf8'), badOffset),
      ).rejects.toThrow(RangeError)
    }

    const abort = new AbortController()
    let writeCalls = 0
    await expect(
      writeAll(
        {
          write: async () => {
            writeCalls++
            abort.abort()
            return { bytesWritten: 3 }
          },
        },
        Buffer.from('abcdefgh', 'utf8'),
        0,
        abort.signal,
      ),
    ).rejects.toThrow(/aborted/i)
    expect(writeCalls).toBe(1)
  })
})

describe('HostFileTransferService short-write and persistence guards (#7526)', () => {
  it('completes 3+3+2 short writes on pullRemoteFileToPath and protects existing dest on failure, zero progress, or truncated disk size', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ft-short-write-'))
    const outDir = path.join(dir, 'out')
    await mkdir(outDir, { recursive: true })

    type MockPeerHandler = (stream: MuxStream) => Promise<void>
    let peerHandler: MockPeerHandler = async () => {}

    const makeTransport = (peer: () => StreamMux): StreamMuxTransport => ({
      sendJson: async (value) => {
        queueMicrotask(() => peer().handleMessage({ kind: 'json', value }))
      },
      sendBytes: async (stream, data) => {
        const copy = data.slice()
        queueMicrotask(() => peer().handleMessage({ kind: 'bytes', stream, data: copy }))
      },
    })
    const clientMux: StreamMux = new StreamMux({
      role: 'initiator',
      transport: makeTransport(() => hostMux),
    })
    const hostMux: StreamMux = new StreamMux({
      role: 'responder',
      transport: makeTransport(() => clientMux),
      onIncoming: async (req) => {
        const stream = req.accept()
        await peerHandler(stream)
      },
    })
    cleanups.push(async () => {
      clientMux.close()
      hostMux.close()
      await rm(dir, { recursive: true, force: true })
    })

    const encoder = new TextEncoder()
    const payload = Buffer.from('abcdefgh', 'utf8')
    const openDataStream = (
      _hostId: string,
      target: Parameters<HostClient['openDataStream']>[1],
      meta?: Record<string, unknown>,
      options?: Parameters<HostClient['openDataStream']>[3],
    ): Promise<MuxStream> => clientMux.openStream(target, { ...options, meta })

    const sendEightBytes: MockPeerHandler = async (stream) => {
      await stream.write(
        encoder.encode(
          `${JSON.stringify({ ok: true, filename: 'sample.txt', sizeBytes: 8, offset: 0, length: 8, mtimeMs: 1 })}\n`,
        ),
      )
      await stream.write(payload)
      await stream.end()
    }

    // 1. 3+3+2 short writes using the exact single-arg `chunk => realHandle.write(chunk.subarray(0, 3))` wrapper.
    peerHandler = sendEightBytes
    const destPath = path.join(outDir, 'target.txt')
    await writeFile(destPath, 'existing-content', 'utf8')
    const writeSizes: number[] = []
    const events: string[] = []
    const shortRes = await pullRemoteFileToPath(
      openDataStream,
      'host-1',
      { path: '/sample.txt', destPath },
      {
        wrapPartHandle: (realHandle) =>
          wrapTransferHandle(realHandle, {
            write: async (chunk) => {
              const res = await realHandle.write(chunk.subarray(0, 3))
              writeSizes.push(res.bytesWritten)
              events.push(`write:${res.bytesWritten}`)
              return res
            },
            sync: async () => {
              events.push('sync')
              await realHandle.sync()
            },
            stat: async () => {
              events.push('stat')
              return realHandle.stat()
            },
            close: async () => {
              events.push('close')
              await realHandle.close()
            },
          }),
      },
    )
    expect(writeSizes).toEqual([3, 3, 2])
    expect(events).toEqual(['write:3', 'write:3', 'write:2', 'sync', 'stat', 'close'])
    expect(shortRes.bytesWritten).toBe(8)
    expect(shortRes.sha256).toBe(sha256Hex(payload))
    expect(await readFile(destPath, 'utf8')).toBe('abcdefgh')
    expect(await readdir(outDir)).toEqual(['target.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 1b. Same 3+3+2 short writes when the body arrives in the same packet as the ACK (non-zero byteOffset).
    peerHandler = async (stream) => {
      await stream.write(
        encoder.encode(
          `${JSON.stringify({ ok: true, filename: 'sample.txt', sizeBytes: 8, offset: 0, length: 8, mtimeMs: 1 })}\nabcdefgh`,
        ),
      )
      await stream.end()
    }
    await writeFile(destPath, 'before-combined', 'utf8')
    const combinedSizes: number[] = []
    const combinedRes = await pullRemoteFileToPath(
      openDataStream,
      'host-1',
      { path: '/sample.txt', destPath },
      {
        wrapPartHandle: (realHandle) =>
          wrapTransferHandle(realHandle, {
            write: async (chunk) => {
              const res = await realHandle.write(chunk.subarray(0, 3))
              combinedSizes.push(res.bytesWritten)
              return res
            },
          }),
      },
    )
    expect(combinedSizes).toEqual([3, 3, 2])
    expect(combinedRes.bytesWritten).toBe(8)
    expect(await readFile(destPath, 'utf8')).toBe('abcdefgh')
    expect(await readdir(outDir)).toEqual(['target.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 2. Failure on the second write leaves existing destination untouched and cleans up `.part`.
    peerHandler = sendEightBytes
    await writeFile(destPath, 'keep-original', 'utf8')
    let secondFailCalls = 0
    await expect(
      pullRemoteFileToPath(
        openDataStream,
        'host-1',
        { path: '/sample.txt', destPath },
        {
          wrapPartHandle: (realHandle) =>
            wrapTransferHandle(realHandle, {
              write: async (chunk) => {
                secondFailCalls++
                if (secondFailCalls === 1) {
                  return realHandle.write(chunk.subarray(0, 3))
                }
                throw Object.assign(new Error('ENOSPC: simulated disk full'), { code: 'ENOSPC' })
              },
            }),
        },
      ),
    ).rejects.toThrow(/ENOSPC/)
    expect(secondFailCalls).toBe(2)
    expect(await readFile(destPath, 'utf8')).toBe('keep-original')
    expect(await readdir(outDir)).toEqual(['target.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 3. Zero-progress short write (both immediate and after partial write) aborts, preserves target, and deletes `.part`.
    await expect(
      pullRemoteFileToPath(
        openDataStream,
        'host-1',
        { path: '/sample.txt', destPath },
        {
          wrapPartHandle: (realHandle) =>
            wrapTransferHandle(realHandle, {
              write: async () => ({ bytesWritten: 0 }),
            }),
        },
      ),
    ).rejects.toThrow(/no progress/i)
    expect(await readFile(destPath, 'utf8')).toBe('keep-original')
    expect(await readdir(outDir)).toEqual(['target.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    let zeroProgressCalls = 0
    await expect(
      pullRemoteFileToPath(
        openDataStream,
        'host-1',
        { path: '/sample.txt', destPath },
        {
          wrapPartHandle: (realHandle) =>
            wrapTransferHandle(realHandle, {
              write: async (chunk) => {
                zeroProgressCalls++
                if (zeroProgressCalls === 1) {
                  return realHandle.write(chunk.subarray(0, 3))
                }
                return { bytesWritten: 0 }
              },
            }),
        },
      ),
    ).rejects.toThrow(/no progress/i)
    expect(await readFile(destPath, 'utf8')).toBe('keep-original')
    expect(await readdir(outDir)).toEqual(['target.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 4. Truncated on-disk write (handle reports 8 bytes written while only 3 hit disk) is caught by sync+stat.
    await expect(
      pullRemoteFileToPath(
        openDataStream,
        'host-1',
        { path: '/sample.txt', destPath },
        {
          wrapPartHandle: (realHandle) =>
            wrapTransferHandle(realHandle, {
              write: async (chunk) => {
                await realHandle.write(chunk.subarray(0, 3))
                return { bytesWritten: chunk.byteLength }
              },
            }),
        },
      ),
    ).rejects.toThrow(/Persisted file size mismatch: expected 8 bytes on disk, found 3/)
    expect(await readFile(destPath, 'utf8')).toBe('keep-original')
    expect(await readdir(outDir)).toEqual(['target.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 5. sync() and close() failures prevent rename and preserve target.
    await expect(
      pullRemoteFileToPath(
        openDataStream,
        'host-1',
        { path: '/sample.txt', destPath },
        {
          wrapPartHandle: (realHandle) =>
            wrapTransferHandle(realHandle, {
              sync: async () => {
                throw Object.assign(new Error('EIO: sync failed'), { code: 'EIO' })
              },
            }),
        },
      ),
    ).rejects.toThrow(/EIO/)
    expect(await readFile(destPath, 'utf8')).toBe('keep-original')
    expect(await readdir(outDir)).toEqual(['target.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    await expect(
      pullRemoteFileToPath(
        openDataStream,
        'host-1',
        { path: '/sample.txt', destPath },
        {
          wrapPartHandle: (realHandle) =>
            wrapTransferHandle(realHandle, {
              close: async () => {
                await realHandle.close()
                throw Object.assign(new Error('EIO: close failed'), { code: 'EIO' })
              },
            }),
        },
      ),
    ).rejects.toThrow(/EIO: close failed/)
    expect(await readFile(destPath, 'utf8')).toBe('keep-original')
    expect(await readdir(outDir)).toEqual(['target.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)
  })

  it('handles short writes and preserves existing destinations on pullRemoteArchiveToPath and handlePushFile', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ft-archive-push-short-'))
    const remoteDir = path.join(dir, 'remote')
    const outDir = path.join(dir, 'out')
    const uploadDir = path.join(dir, 'upload-target')
    await Promise.all([
      mkdir(remoteDir, { recursive: true }),
      mkdir(outDir, { recursive: true }),
      mkdir(uploadDir, { recursive: true }),
    ])

    let uploadWrapper: ((handle: FileHandle, partPath: string) => TransferWriteHandle) | undefined
    const inboxConfig: RemoteInboxSettings = {
      dir: uploadDir,
      requireConfirm: false,
      minFreeBytes: DEFAULT_INBOX_MIN_FREE_BYTES,
    }
    const router = new DataLaneRouter()
    const service = new HostFileTransferService({
      getInboxConfig: () => inboxConfig,
      wrapPartHandle: (handle, partPath) =>
        uploadWrapper ? uploadWrapper(handle, partPath) : handle,
    })
    service.register(router)

    const makeTransport = (peer: () => StreamMux): StreamMuxTransport => ({
      sendJson: async (value) => {
        queueMicrotask(() => peer().handleMessage({ kind: 'json', value }))
      },
      sendBytes: async (stream, data) => {
        const copy = data.slice()
        queueMicrotask(() => peer().handleMessage({ kind: 'bytes', stream, data: copy }))
      },
    })
    const clientMux: StreamMux = new StreamMux({
      role: 'initiator',
      transport: makeTransport(() => hostMux),
    })
    const hostMux: StreamMux = new StreamMux({
      role: 'responder',
      transport: makeTransport(() => clientMux),
      onIncoming: (req) =>
        router.dispatch({
          streamId: req.streamId,
          device: {
            id: 'dev-1',
            publicKey: '',
            name: 'Test',
            kind: 'desktop',
            platform: 'macOS',
            model: '',
            addedAt: 0,
            lastConnectedAt: null,
            account: null,
          },
          via: 'direct',
          target: req.target,
          initWindow: req.initWindow,
          ...(req.meta !== undefined ? { meta: req.meta } : {}),
          accept: (opts) => req.accept(opts),
          reject: (err) => req.reject(err),
        }),
    })
    cleanups.push(async () => {
      clientMux.close()
      hostMux.close()
      await rm(dir, { recursive: true, force: true })
    })

    const openDataStream = (
      _hostId: string,
      target: Parameters<HostClient['openDataStream']>[1],
      meta?: Record<string, unknown>,
      options?: Parameters<HostClient['openDataStream']>[3],
    ): Promise<MuxStream> => clientMux.openStream(target, { ...options, meta })

    // --- Archive pull ---
    const srcFile = path.join(remoteDir, 'notes.txt')
    await writeFile(srcFile, 'archive short write payload', 'utf8')
    const zipDest = path.join(outDir, 'notes.zip')
    await writeFile(zipDest, 'existing-zip', 'utf8')

    let archiveShortCalls = 0
    const zipRes = await pullRemoteArchiveToPath(
      openDataStream,
      'host-1',
      { paths: [srcFile], destPath: zipDest },
      {
        wrapPartHandle: (realHandle) =>
          wrapTransferHandle(realHandle, {
            write: async (chunk) => {
              archiveShortCalls++
              return realHandle.write(chunk.subarray(0, 17))
            },
          }),
      },
    )
    expect(archiveShortCalls).toBeGreaterThan(2)
    const persistedZip = await readFile(zipDest)
    expect(persistedZip.byteLength).toBe(zipRes.bytesWritten)
    expect(persistedZip.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    expect(await readdir(outDir)).toEqual(['notes.zip'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // Archive pull failure on second write preserves existing destination and cleans `.part`.
    await writeFile(zipDest, 'keep-existing-zip', 'utf8')
    let archiveFailCalls = 0
    await expect(
      pullRemoteArchiveToPath(
        openDataStream,
        'host-1',
        { paths: [srcFile], destPath: zipDest },
        {
          wrapPartHandle: (realHandle) =>
            wrapTransferHandle(realHandle, {
              write: async (chunk) => {
                archiveFailCalls++
                if (archiveFailCalls === 1) return realHandle.write(chunk.subarray(0, 10))
                throw new Error('ENOSPC: archive disk full')
              },
            }),
        },
      ),
    ).rejects.toThrow(/ENOSPC/)
    expect(await readFile(zipDest, 'utf8')).toBe('keep-existing-zip')
    expect(await readdir(outDir)).toEqual(['notes.zip'])

    // Archive pull truncated disk size caught by sync+stat.
    await expect(
      pullRemoteArchiveToPath(
        openDataStream,
        'host-1',
        { paths: [srcFile], destPath: zipDest },
        {
          wrapPartHandle: (realHandle) =>
            wrapTransferHandle(realHandle, {
              write: async (chunk) => {
                await realHandle.write(chunk.subarray(0, 4))
                return { bytesWritten: chunk.byteLength }
              },
            }),
        },
      ),
    ).rejects.toThrow(/Persisted file size mismatch/)
    expect(await readFile(zipDest, 'utf8')).toBe('keep-existing-zip')
    expect(await readdir(outDir)).toEqual(['notes.zip'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // --- Upload receive (handlePushFile) ---
    const localSrc = path.join(dir, 'push.txt')
    const pushPayload = Buffer.from('abcdefgh', 'utf8')
    await writeFile(localSrc, pushPayload)
    const remoteDest = path.join(uploadDir, 'push.txt')
    await writeFile(remoteDest, 'existing-upload', 'utf8')

    // 1. 3+3+2 short writes on upload receiver succeed with full 8 bytes.
    const uploadWriteSizes: number[] = []
    uploadWrapper = (realHandle) =>
      wrapTransferHandle(realHandle, {
        write: async (chunk) => {
          const res = await realHandle.write(chunk.subarray(0, 3))
          uploadWriteSizes.push(res.bytesWritten)
          return res
        },
      })
    const pushOk = await pushLocalFileToRemote(openDataStream, 'host-1', {
      localPath: localSrc,
      targetDir: uploadDir,
      overwrite: 'replace',
    })
    expect(uploadWriteSizes).toEqual([3, 3, 2])
    expect(pushOk.bytesWritten).toBe(8)
    expect(pushOk.sha256).toBe(sha256Hex(pushPayload))
    expect(await readFile(remoteDest, 'utf8')).toBe('abcdefgh')
    expect(await readdir(uploadDir)).toEqual(['push.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    // 2. Second write failure on upload receiver preserves existing file and removes `.part`.
    await writeFile(remoteDest, 'keep-existing-upload', 'utf8')
    let uploadFailCalls = 0
    uploadWrapper = (realHandle) =>
      wrapTransferHandle(realHandle, {
        write: async (chunk) => {
          uploadFailCalls++
          if (uploadFailCalls === 1) return realHandle.write(chunk.subarray(0, 3))
          throw new Error('ENOSPC: upload disk full')
        },
      })
    await expect(
      pushLocalFileToRemote(openDataStream, 'host-1', {
        localPath: localSrc,
        targetDir: uploadDir,
        overwrite: 'replace',
      }),
    ).rejects.toThrow(/ENOSPC/)
    expect(await readFile(remoteDest, 'utf8')).toBe('keep-existing-upload')
    expect(await readdir(uploadDir)).toEqual(['push.txt'])

    // 3. Zero-progress write on upload receiver preserves existing file and removes `.part`.
    uploadWrapper = (realHandle) =>
      wrapTransferHandle(realHandle, {
        write: async () => ({ bytesWritten: 0 }),
      })
    await expect(
      pushLocalFileToRemote(openDataStream, 'host-1', {
        localPath: localSrc,
        targetDir: uploadDir,
        overwrite: 'replace',
      }),
    ).rejects.toThrow(/no progress/i)
    expect(await readFile(remoteDest, 'utf8')).toBe('keep-existing-upload')
    expect(await readdir(uploadDir)).toEqual(['push.txt'])

    // 4. Truncated on-disk size on upload receiver is caught before replace.
    uploadWrapper = (realHandle) =>
      wrapTransferHandle(realHandle, {
        write: async (chunk) => {
          await realHandle.write(chunk.subarray(0, 3))
          return { bytesWritten: chunk.byteLength }
        },
      })
    await expect(
      pushLocalFileToRemote(openDataStream, 'host-1', {
        localPath: localSrc,
        targetDir: uploadDir,
        overwrite: 'replace',
      }),
    ).rejects.toThrow(/Persisted file size mismatch: expected 8 bytes on disk, found 3/)
    expect(await readFile(remoteDest, 'utf8')).toBe('keep-existing-upload')
    expect(await readdir(uploadDir)).toEqual(['push.txt'])
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)
  })

  it('rejects unreadable root and nested directories during pullRemoteArchiveToPath and preserves local files (#7523)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ft-unreadable-archive-'))
    const remoteDir = path.join(dir, 'remote')
    const outDir = path.join(dir, 'out')
    await Promise.all([mkdir(remoteDir, { recursive: true }), mkdir(outDir, { recursive: true })])

    const inboxConfig: RemoteInboxSettings = {
      dir,
      requireConfirm: false,
      minFreeBytes: DEFAULT_INBOX_MIN_FREE_BYTES,
    }
    const router = new DataLaneRouter()
    const service = new HostFileTransferService({ getInboxConfig: () => inboxConfig })
    service.register(router)

    const hostToClientJson: unknown[] = []
    const makeTransport = (
      peer: () => StreamMux,
      direction: 'c2h' | 'h2c',
    ): StreamMuxTransport => ({
      sendJson: async (value) => {
        if (direction === 'h2c') hostToClientJson.push(value)
        queueMicrotask(() => peer().handleMessage({ kind: 'json', value }))
      },
      sendBytes: async (stream, data) => {
        const copy = data.slice()
        queueMicrotask(() => peer().handleMessage({ kind: 'bytes', stream, data: copy }))
      },
    })
    const clientMux: StreamMux = new StreamMux({
      role: 'initiator',
      transport: makeTransport(() => hostMux, 'c2h'),
    })
    const hostMux: StreamMux = new StreamMux({
      role: 'responder',
      transport: makeTransport(() => clientMux, 'h2c'),
      onIncoming: (req) =>
        router.dispatch({
          streamId: req.streamId,
          device: {
            id: 'dev-1',
            publicKey: '',
            name: 'Test',
            kind: 'desktop',
            platform: 'macOS',
            model: '',
            addedAt: 0,
            lastConnectedAt: null,
            account: null,
          },
          via: 'direct',
          target: req.target,
          initWindow: req.initWindow,
          ...(req.meta !== undefined ? { meta: req.meta } : {}),
          accept: (opts) => req.accept(opts),
          reject: (err) => req.reject(err),
        }),
    })
    const lockedPaths: { target: string; mode: number }[] = []
    cleanups.push(async () => {
      for (const { target, mode } of lockedPaths.splice(0).reverse()) {
        await chmod(target, mode).catch(() => {})
      }
      clientMux.close()
      hostMux.close()
      await rm(dir, { recursive: true, force: true })
    })

    const openDataStream = (
      _hostId: string,
      target: Parameters<HostClient['openDataStream']>[1],
      meta?: Record<string, unknown>,
      options?: Parameters<HostClient['openDataStream']>[3],
    ): Promise<MuxStream> => clientMux.openStream(target, { ...options, meta })

    // 1. Genuinely empty directory downloads cleanly as a valid ZIP with 1 entry.
    const emptyDir = path.join(remoteDir, 'empty-dir')
    await mkdir(emptyDir)
    const emptyDest = path.join(outDir, 'empty-dir.zip')
    const emptyRes = await pullRemoteArchiveToPath(openDataStream, 'host-1', {
      paths: [emptyDir],
      destPath: emptyDest,
    })
    expect(emptyRes.entryCount).toBe(1)
    expect(emptyRes.bytesWritten).toBeGreaterThan(0)
    const emptyZip = await readFile(emptyDest)
    expect(emptyZip.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    const unzipEmpty = await execFileAsync('unzip', ['-t', emptyDest]).catch(() => null)
    if (unzipEmpty) {
      expect(unzipEmpty.stdout).toContain('No errors detected')
    }
    await expect.poll(() => clientMux.activeCount).toBe(0)
    await expect.poll(() => hostMux.activeCount).toBe(0)

    if (process.platform === 'win32' || process.getuid?.() === 0) return

    // 2. Unreadable non-empty root directory fails with forbidden and leaves no partial ZIP.
    const privateDir = path.join(remoteDir, 'private')
    await mkdir(privateDir)
    await writeFile(path.join(privateDir, 'notes.txt'), 'secret\n', 'utf8')
    const existingZip = path.join(outDir, 'existing.zip')
    await writeFile(existingZip, 'keep-existing', 'utf8')
    const freshZip = path.join(outDir, 'private.zip')

    lockedPaths.push({ target: privateDir, mode: 0o755 })
    await chmod(privateDir, 0o000)
    try {
      const rootErr = await pullRemoteArchiveToPath(openDataStream, 'host-1', {
        paths: [privateDir],
        destPath: existingZip,
      }).catch((e: unknown) => e)
      expect(rootErr).toBeInstanceOf(PortRequestError)
      expect(rootErr).toMatchObject({
        code: 'forbidden',
        data: { archivePath: 'private', errno: 'EACCES' },
      })
      expect((rootErr as Error).message).toContain('private')
      expect((rootErr as Error).message).toContain('EACCES')
      expect(await readFile(existingZip, 'utf8')).toBe('keep-existing')

      await expect(
        pullRemoteArchiveToPath(openDataStream, 'host-1', {
          paths: [privateDir],
          destPath: freshZip,
        }),
      ).rejects.toMatchObject({ code: 'forbidden' })
      await expect(stat(freshZip)).rejects.toThrow()
      expect((await readdir(outDir)).sort()).toEqual(['empty-dir.zip', 'existing.zip'])
      await expect.poll(() => clientMux.activeCount).toBe(0)
      await expect.poll(() => hostMux.activeCount).toBe(0)
    } finally {
      await chmod(privateDir, 0o755)
    }

    // 3. Unreadable nested subdirectory alongside readable files fails cleanly instead of skipping.
    const bundleDir = path.join(remoteDir, 'bundle')
    const nestedSecret = path.join(bundleDir, 'secret')
    await mkdir(nestedSecret, { recursive: true })
    await writeFile(path.join(bundleDir, 'ok.txt'), 'ok\n', 'utf8')
    await writeFile(path.join(nestedSecret, 'hidden.txt'), 'hidden\n', 'utf8')
    const bundleZip = path.join(outDir, 'bundle.zip')

    lockedPaths.push({ target: nestedSecret, mode: 0o755 })
    await chmod(nestedSecret, 0o000)
    try {
      const nestedErr = await pullRemoteArchiveToPath(openDataStream, 'host-1', {
        paths: [bundleDir],
        destPath: bundleZip,
      }).catch((e: unknown) => e)
      expect(nestedErr).toBeInstanceOf(PortRequestError)
      expect(nestedErr).toMatchObject({
        code: 'forbidden',
        data: { archivePath: 'bundle/secret', errno: 'EACCES' },
      })
      expect((nestedErr as Error).message).toContain('bundle/secret')
      await expect(stat(bundleZip)).rejects.toThrow()
      expect((await readdir(outDir)).sort()).toEqual(['empty-dir.zip', 'existing.zip'])
      await expect.poll(() => clientMux.activeCount).toBe(0)
      await expect.poll(() => hostMux.activeCount).toBe(0)
    } finally {
      await chmod(nestedSecret, 0o755)
    }

    // 4. Mid-stream unreadable file cancels the stream, cleans up `.part`, and preserves target.
    const lockedFile = path.join(bundleDir, 'z-locked.txt')
    await writeFile(lockedFile, 'top secret\n', 'utf8')
    hostToClientJson.length = 0
    lockedPaths.push({ target: lockedFile, mode: 0o644 })
    await chmod(lockedFile, 0o000)
    try {
      const streamErr = await pullRemoteArchiveToPath(openDataStream, 'host-1', {
        paths: [bundleDir],
        destPath: existingZip,
      }).catch((e: unknown) => e)
      expect(streamErr).toBeInstanceOf(PortRequestError)
      expect(streamErr).toMatchObject({
        code: 'forbidden',
        data: { archivePath: 'bundle/z-locked.txt', errno: 'EACCES' },
      })
      expect(await readFile(existingZip, 'utf8')).toBe('keep-existing')
      expect((await readdir(outDir)).sort()).toEqual(['empty-dir.zip', 'existing.zip'])
      expect(
        hostToClientJson.some(
          (m) =>
            typeof m === 'object' &&
            m !== null &&
            (m as { type?: string }).type === 'stream.cancel',
        ),
      ).toBe(true)
      expect(
        hostToClientJson.some(
          (m) =>
            typeof m === 'object' && m !== null && (m as { type?: string }).type === 'stream.end',
        ),
      ).toBe(false)
      await expect.poll(() => clientMux.activeCount).toBe(0)
      await expect.poll(() => hostMux.activeCount).toBe(0)
    } finally {
      await chmod(lockedFile, 0o644)
    }
  })

  it('preserves same-name files from different directories and fails cleanly past depth 64 (#7223, #7225)', async () => {
    const env = await setupFileTransferEnv()

    // 1. Multi-select A/note.txt and B/note.txt (and reversed order) archives both intact.
    await mkdir(path.join(env.remoteFilesDir, 'A'), { recursive: true })
    await mkdir(path.join(env.remoteFilesDir, 'B'), { recursive: true })
    await writeFile(path.join(env.remoteFilesDir, 'A', 'note.txt'), 'AAA', 'utf8')
    await writeFile(path.join(env.remoteFilesDir, 'B', 'note.txt'), 'BBB', 'utf8')
    await writeFile(path.join(env.remoteFilesDir, 'A', 'x.txt'), 'XXX', 'utf8')
    await writeFile(path.join(env.remoteFilesDir, 'A', 'y.txt'), 'YYY', 'utf8')

    const crossZipPath = path.join(env.localOutDir, 'cross-dir.zip')
    const crossRes = await pullRemoteArchiveToPath(env.openDataStream, env.knownHost.id, {
      projectPath: env.remoteFilesDir,
      paths: ['A/note.txt', 'B/note.txt'],
      destPath: crossZipPath,
    })
    expect(crossRes.entryCount).toBe(2)
    const crossZip = await JSZip.loadAsync(await readFile(crossZipPath))
    expect(Object.keys(crossZip.files).sort()).toEqual(['A/note.txt', 'B/note.txt'])
    expect(await crossZip.file('A/note.txt')?.async('string')).toBe('AAA')
    expect(await crossZip.file('B/note.txt')?.async('string')).toBe('BBB')

    // Reversed selection order still preserves both distinct paths and contents.
    const revZipPath = path.join(env.localOutDir, 'cross-dir-rev.zip')
    const revRes = await pullRemoteArchiveToPath(env.openDataStream, env.knownHost.id, {
      projectPath: env.remoteFilesDir,
      paths: ['B/note.txt', 'A/note.txt'],
      destPath: revZipPath,
    })
    expect(revRes.entryCount).toBe(2)
    const revZip = await JSZip.loadAsync(await readFile(revZipPath))
    expect(Object.keys(revZip.files).sort()).toEqual(['A/note.txt', 'B/note.txt'])
    expect(await revZip.file('A/note.txt')?.async('string')).toBe('AAA')
    expect(await revZip.file('B/note.txt')?.async('string')).toBe('BBB')

    // Same-folder multi-select keeps clean basenames.
    const sameZipPath = path.join(env.localOutDir, 'same-dir.zip')
    const sameRes = await pullRemoteArchiveToPath(env.openDataStream, env.knownHost.id, {
      projectPath: env.remoteFilesDir,
      paths: ['A/x.txt', 'A/y.txt'],
      destPath: sameZipPath,
    })
    expect(sameRes.entryCount).toBe(2)
    const sameZip = await JSZip.loadAsync(await readFile(sameZipPath))
    expect(Object.keys(sameZip.files).sort()).toEqual(['x.txt', 'y.txt'])
    expect(await sameZip.file('x.txt')?.async('string')).toBe('XXX')
    expect(await sameZip.file('y.txt')?.async('string')).toBe('YYY')

    // 2. Depth 64 succeeds; depth 65 rejects cleanly without producing a partial ZIP.
    const deep = path.join(env.remoteFilesDir, 'deep')
    await mkdir(deep)
    await writeFile(path.join(deep, 'top.txt'), 'top', 'utf8')
    let cur = deep
    let d63 = deep
    for (let level = 1; level <= 64; level++) {
      cur = path.join(cur, 'd')
      await mkdir(cur)
      if (level === 63) d63 = cur
    }
    const d64 = cur
    await writeFile(path.join(d63, 'ok.txt'), 'ok', 'utf8')

    const okDepthZipPath = path.join(env.localOutDir, 'depth-64.zip')
    const okDepthRes = await pullRemoteArchiveToPath(env.openDataStream, env.knownHost.id, {
      projectPath: env.remoteFilesDir,
      paths: ['deep'],
      destPath: okDepthZipPath,
    })
    expect(okDepthRes.entryCount).toBe(3)

    await writeFile(path.join(d64, 'lost.txt'), 'lost', 'utf8')
    const failDepthZipPath = path.join(env.localOutDir, 'depth-65.zip')
    const depthErr = await pullRemoteArchiveToPath(env.openDataStream, env.knownHost.id, {
      projectPath: env.remoteFilesDir,
      paths: ['deep'],
      destPath: failDepthZipPath,
    }).catch((e: unknown) => e)
    expect(depthErr).toBeInstanceOf(PortRequestError)
    expect(depthErr).toMatchObject({
      code: 'invalid_params',
      data: {
        archivePath: `deep/${'d/'.repeat(64)}lost.txt`,
        errno: 'DEPTH_LIMIT',
      },
    })
    expect((depthErr as Error).message).toMatch(/depth.*64/i)
    await expect(stat(failDepthZipPath)).rejects.toThrow()
  })
})
