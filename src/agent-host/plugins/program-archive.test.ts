import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, readlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { tarball } from '../testing/tarball'
import { tempFolder } from '../testing/temp'
import { zipFile, type ZipItem } from '../testing/zip'
import { unpackProgram, UNPACK_LIMITS, type UnpackLimits } from './program-archive'
import { listProgram, programHash } from './program-files'

const windows = process.platform === 'win32'

type Item = Pick<ZipItem, 'name' | 'data' | 'link' | 'mode'> & { type?: string }

const KINDS = {
  zip: (items: readonly Item[]): Buffer => zipFile(items),
  'tar.gz': (items: readonly Item[]): Buffer =>
    gzipSync(
      tarball(
        items.map(({ name, data, link, type }) => ({
          name,
          data,
          link,
          type: type ?? (link !== undefined ? '2' : '0'),
        })),
      ),
    ),
}
const kinds = Object.keys(KINDS) as (keyof typeof KINDS)[]

async function unpack(
  kind: keyof typeof KINDS,
  items: readonly Item[] | Buffer,
  limits: UnpackLimits = UNPACK_LIMITS,
) {
  const base = await tempFolder('kettu-unpack-')
  const root = path.join(base, 'to')
  await mkdir(root)
  await writeFile(path.join(base, 'beside.txt'), 'mine')
  const archive = path.join(base, 'archive')
  await writeFile(archive, Buffer.isBuffer(items) ? items : KINDS[kind](items))
  const files = await unpackProgram(archive, kind, root, limits)
  return { base, root, files }
}

/** That nothing was written beside the folder, whatever was refused. */
async function refused(kind: keyof typeof KINDS, items: readonly Item[], why: RegExp) {
  const base = await tempFolder('kettu-unpack-')
  const root = path.join(base, 'a', 'to')
  await mkdir(root, { recursive: true })
  await writeFile(path.join(base, 'archive'), KINDS[kind](items))
  const label = `${kind} ${items.map(({ name, link }) => `${name} ${link ?? ''}`).join(', ')}`
  await expect(unpackProgram(path.join(base, 'archive'), kind, root), label).rejects.toThrow(why)
  expect(await readdir(base), label).toEqual(['a', 'archive'])
  expect(await readdir(path.join(base, 'a')), label).toEqual(['to'])
}

describe.each(kinds)('unpacking a program from a %s', (kind) => {
  it('writes its files and gives the list that is found on the disk', async () => {
    const { root, files } = await unpack(kind, [
      { name: 'pulse/bin/pulse', data: '#!/bin/sh\n', mode: 0o755 },
      { name: 'pulse/lib/b.txt', data: 'b'.repeat(100_000) },
      { name: 'pulse/caf\u00e9.txt', data: 'x' },
      ...(windows ? [] : [{ name: 'pulse/current', link: 'lib/b.txt' }]),
    ])
    expect(await readFile(path.join(root, 'pulse', 'lib', 'b.txt'), 'utf8')).toHaveLength(100_000)
    expect(programHash(await listProgram(root, windows))).toBe(programHash(files))
    if (!windows) expect(await readlink(path.join(root, 'pulse', 'current'))).toBe('lib/b.txt')
  })

  it('takes no name that leads out of the folder', async () => {
    for (const name of [
      '../beside.txt',
      'x/../../beside.txt',
      '/tmp/kettu-absolute.txt',
      'C:/beside.txt',
      '..\\beside.txt',
      'x/./y',
      'x//y',
      'x\n/y',
    ]) {
      await refused(kind, [{ name, data: 'x' }], /outside the plugin/)
    }
    expect(existsSync('/tmp/kettu-absolute.txt')).toBe(false)
  })

  it.skipIf(windows)('makes no link that leads out, and writes through none', async () => {
    for (const items of [
      [{ name: 'out', link: '../..' }],
      [{ name: 'out', link: '/etc' }],
      [{ name: 'x/out', link: '../../archive' }],
      [{ name: 'x/out', link: 'y/../../../archive' }],
      [{ name: 'dangling', link: 'nothing' }],
      // Each is inside by itself; one through the other is not.
      [
        { name: 'x/y/up', link: '../..' },
        { name: 'x/out', link: 'y/up/..' },
      ],
      // A file that would land where the link points.
      [
        { name: 'dir', link: '..' },
        { name: 'dir/beside.txt', data: 'x' },
      ],
      [
        { name: 'real/a', data: 'x' },
        { name: 'dir', link: 'real' },
        { name: 'dir/b', data: 'x' },
      ],
      [
        { name: 'dir/b', data: 'x' },
        { name: 'dir', link: 'real' },
      ],
      [
        { name: 'one', data: 'x' },
        { name: 'one', link: 'two' },
      ],
    ]) {
      await refused(kind, items, /outside the plugin/)
    }
  })

  it('takes no name twice, also when only the case differs', async () => {
    const data = 'x'
    await refused(
      kind,
      [
        { name: 'a', data },
        { name: 'A', data },
      ],
      /outside the plugin/,
    )
    await refused(
      kind,
      [
        { name: 'a', data },
        { name: 'a/b', data },
      ],
      /outside the plugin/,
    )
  })

  it('stops at the size and the number of files, counted as they are written', async () => {
    const zeros = { name: 'zeros', data: Buffer.alloc(4 * 1024 * 1024) }
    await expect(unpack(kind, [zeros], { bytes: 1024 * 1024, entries: 10 })).rejects.toThrow(/1 MB/)
    const many = Array.from({ length: 11 }, (_, index) => ({ name: `f${index}`, data: 'x' }))
    await expect(unpack(kind, many, { bytes: 1024, entries: 10 })).rejects.toThrow(/too many/)
  })

  it('leaves out what macOS packs beside the files', async () => {
    const { root } = await unpack(kind, [
      { name: 'Pulse.app/Contents/Info.plist', data: 'x' },
      { name: 'Pulse.app/Contents/._Info.plist', data: 'x' },
      { name: '__MACOSX/Pulse.app/._Contents', data: 'x' },
    ])
    expect(await readdir(root)).toEqual(['Pulse.app'])
    expect(await readdir(path.join(root, 'Pulse.app', 'Contents'))).toEqual(['Info.plist'])
  })

  it('says of a damaged one that it is damaged', async () => {
    const whole = KINDS[kind]([{ name: 'a', data: 'hello '.repeat(1_000) }])
    for (const data of [Buffer.alloc(0), Buffer.from('no archive'), whole.subarray(0, -30)]) {
      await expect(unpack(kind, data)).rejects.toThrow(/can.t be read/)
    }
  })
})

describe('what only one kind can hold', () => {
  it.skipIf(windows)('keeps the run bit and no other of the modes', async () => {
    const { root } = await unpack('zip', [
      { name: 'run', data: 'x', mode: 0o4777 },
      { name: 'read', data: 'x', mode: 0o666 },
    ])
    expect((await lstat(path.join(root, 'run'))).mode & 0o7777).toBe(0o755)
    expect((await lstat(path.join(root, 'read'))).mode & 0o7777).toBe(0o644)
  })

  it('refuses a second name of a file, a device and a pipe', async () => {
    for (const type of ['1', '3', '4', '6']) {
      await refused('tar.gz', [{ name: 'x', type, link: '/etc/passwd' }], /no plain file/)
    }
    await refused(
      'zip',
      [{ name: 'x', data: '' }].map((item) => ({ ...item, says: { type: 0o20000 } })),
      /no plain file/,
    )
  })

  it('believes neither the size nor the checksum an entry gives', async () => {
    const data = 'hello'
    for (const says of [{ size: 3 }, { size: 9 }, { crc: 1 }]) {
      const zip = zipFile([{ name: 'a', data, says }])
      await expect(unpack('zip', zip)).rejects.toThrow(/can.t be read/)
    }
  })
})
