import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  installManifestBinary,
  type ManifestBinaryRelease,
  type ManifestBinarySpec,
} from './manifest-binary-update'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-manifest-bin-'))
  dirs.push(dir)
  return dir
}

interface TestTarEntry {
  name: string
  type?: '0' | '1' | '2' | '5'
  content?: Buffer | string
  mode?: number
  linkname?: string
}

function buildTarGz(entries: readonly TestTarEntry[]): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const type = entry.type ?? '0'
    const data =
      type === '0'
        ? Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content ?? '', 'utf8')
        : Buffer.alloc(0)
    const header = Buffer.alloc(512, 0)
    Buffer.from(entry.name, 'utf8').copy(header, 0, 0, 100)
    const mode = entry.mode ?? (type === '5' ? 0o755 : 0o644)
    header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header[156] = type.charCodeAt(0)
    if (entry.linkname) {
      Buffer.from(entry.linkname, 'utf8').copy(header, 157, 0, 100)
    }
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]!
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    blocks.push(header)
    if (data.length > 0) {
      blocks.push(data)
      const pad = (512 - (data.length % 512)) % 512
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0))
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(blocks))
}

function makeFixture(payload: Buffer): {
  spec: ManifestBinarySpec
  fetch: typeof globalThis.fetch
} {
  const manifestUrl = 'https://releases.example.com/manifest.json'
  const archiveUrl = 'https://releases.example.com/antigravity-1.2.3.tar.gz'
  const sha512 = createHash('sha512').update(payload).digest('hex')
  const manifestBody = JSON.stringify({ version: '1.2.3', url: archiveUrl, sha512 })

  const spec: ManifestBinarySpec = {
    urls: () => [manifestUrl],
    parse: (body): ManifestBinaryRelease | null => JSON.parse(body) as ManifestBinaryRelease,
    archiveEntry: 'antigravity',
    defaultTarget: (_env, _platform, home) => path.join(home, 'antigravity'),
  }

  const fetchMock: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === manifestUrl) {
      return new Response(manifestBody, { status: 200 })
    }
    if (url === archiveUrl) {
      return new Response(new Uint8Array(payload), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }
  return { spec, fetch: fetchMock }
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('installManifestBinary', () => {
  it('installs only the validated binary entry from flat and nested .tar.gz archives without unpacking extra files', async () => {
    const dir = await tempDir()
    const binDir = path.join(dir, 'bin')
    const targetPath = path.join(binDir, 'agy')

    const flatPayload = buildTarGz([
      { name: 'antigravity', content: '#!/bin/sh\necho flat-v1\n', mode: 0o755 },
      { name: 'README.txt', content: 'should not be unpacked to disk', mode: 0o644 },
    ])
    const flatFixture = makeFixture(flatPayload)
    const flatInstalled = await installManifestBinary({
      name: 'Antigravity',
      spec: flatFixture.spec,
      targetPath,
      platform: process.platform,
      env: {},
      timeoutMs: 10_000,
      fetch: flatFixture.fetch,
    })

    expect(flatInstalled.version).toBe('1.2.3')
    expect(await readFile(targetPath, 'utf8')).toBe('#!/bin/sh\necho flat-v1\n')
    expect(await readdir(binDir)).toEqual(['agy'])
    if (process.platform !== 'win32') {
      expect((await stat(targetPath)).mode & 0o777).toBe(0o755)
    }

    // Nested one-level release directory replaces the binary in place cleanly.
    const nestedPayload = buildTarGz([
      { name: 'antigravity-1.2.3/', type: '5' },
      {
        name: 'antigravity-1.2.3/antigravity',
        content: '#!/bin/sh\necho nested-v2\n',
        mode: 0o755,
      },
      { name: 'antigravity-1.2.3/LICENSE', content: 'ignored', mode: 0o644 },
    ])
    const nestedFixture = makeFixture(nestedPayload)
    await installManifestBinary({
      name: 'Antigravity',
      spec: nestedFixture.spec,
      targetPath,
      platform: process.platform,
      env: {},
      timeoutMs: 10_000,
      fetch: nestedFixture.fetch,
    })

    expect(await readFile(targetPath, 'utf8')).toBe('#!/bin/sh\necho nested-v2\n')
    expect(await readdir(binDir)).toEqual(['agy'])
  })

  it('rejects Tar Slip, absolute/drive/backslash paths, hardlinks, escaping symlinks, and bomb limits leaving target untouched and zero outside files', async () => {
    const dir = await tempDir()
    const binDir = path.join(dir, 'nested', 'bin')
    const targetPath = path.join(binDir, 'agy')
    const outsideTarget = path.join(dir, 'outside-pwn.txt')

    // Pre-existing binary must stay intact when any malicious archive is rejected.
    const baseline = buildTarGz([{ name: 'antigravity', content: 'good-v0', mode: 0o755 }])
    const baselineFixture = makeFixture(baseline)
    await installManifestBinary({
      name: 'Antigravity',
      spec: baselineFixture.spec,
      targetPath,
      platform: process.platform,
      env: {},
      timeoutMs: 10_000,
      fetch: baselineFixture.fetch,
    })
    await writeFile(targetPath, 'good-v0', 'utf8')

    const maliciousArchives: Array<[string, Buffer]> = [
      [
        'parent-traversal-after-binary',
        buildTarGz([
          { name: 'antigravity', content: 'trojan', mode: 0o755 },
          { name: '../../outside-pwn.txt', content: 'pwn' },
        ]),
      ],
      [
        'absolute-path',
        buildTarGz([
          { name: '/tmp/kettu-abs-pwn.txt', content: 'pwn' },
          { name: 'antigravity', content: 'trojan', mode: 0o755 },
        ]),
      ],
      [
        'windows-drive-path',
        buildTarGz([
          { name: 'C:\\Windows\\evil.exe', content: 'pwn' },
          { name: 'antigravity', content: 'trojan', mode: 0o755 },
        ]),
      ],
      [
        'backslash-path',
        buildTarGz([
          { name: 'sub\\evil.txt', content: 'pwn' },
          { name: 'antigravity', content: 'trojan', mode: 0o755 },
        ]),
      ],
      [
        'hardlink',
        buildTarGz([
          { name: 'antigravity', content: 'trojan', mode: 0o755 },
          { name: 'hl', type: '1', linkname: '/etc/passwd' },
        ]),
      ],
      [
        'escaping-symlink',
        buildTarGz([
          { name: 'antigravity', content: 'trojan', mode: 0o755 },
          { name: 'escape', type: '2', linkname: '../../outside-pwn.txt' },
        ]),
      ],
      [
        'chained-escaping-symlink',
        buildTarGz([
          { name: 'antigravity', content: 'trojan', mode: 0o755 },
          { name: 'a/b/c/sub', type: '2', linkname: '../..' },
          { name: 'a/b/c/escape', type: '2', linkname: 'sub/../../outside-pwn.txt' },
        ]),
      ],
    ]

    for (const [label, payload] of maliciousArchives) {
      const fixture = makeFixture(payload)
      await expect(
        installManifestBinary({
          name: 'Antigravity',
          spec: fixture.spec,
          targetPath,
          platform: process.platform,
          env: {},
          timeoutMs: 10_000,
          fetch: fixture.fetch,
        }),
        label,
      ).rejects.toThrow()
    }

    // Entry count and decompressed byte limits are enforced.
    const manyFixture = makeFixture(
      buildTarGz([
        { name: 'f1', content: '1' },
        { name: 'f2', content: '2' },
        { name: 'antigravity', content: '3' },
      ]),
    )
    await expect(
      installManifestBinary({
        name: 'Antigravity',
        spec: manyFixture.spec,
        targetPath,
        platform: process.platform,
        env: {},
        timeoutMs: 10_000,
        fetch: manyFixture.fetch,
        archiveLimits: { maxEntries: 2 },
      }),
    ).rejects.toThrow(/entry count/i)

    const bombFixture = makeFixture(
      buildTarGz([{ name: 'antigravity', content: Buffer.alloc(64 * 1024, 0x41) }]),
    )
    await expect(
      installManifestBinary({
        name: 'Antigravity',
        spec: bombFixture.spec,
        targetPath,
        platform: process.platform,
        env: {},
        timeoutMs: 10_000,
        fetch: bombFixture.fetch,
        archiveLimits: { maxTotalBytes: 4096 },
      }),
    ).rejects.toThrow(/size limit/i)

    expect(await readFile(targetPath, 'utf8')).toBe('good-v0')
    expect(await readdir(binDir)).toEqual(['agy'])
    await expect(stat(outsideTarget)).rejects.toThrow()
  })
})
