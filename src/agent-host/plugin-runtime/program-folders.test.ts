import { execFile, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { chmod, mkdir, open, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { testPlatform } from '../testing/plugin-parts'
import { tempFolder } from '../testing/temp'
import { clearLeftFolders, openPipes, PIPE_NAMES, removeOnceOpen } from './program-folders'

const run = promisify(execFile)
const LATER = 120_000

async function folderIn(dir: string, name: string, pipes: readonly string[] = PIPE_NAMES) {
  const folder = path.join(dir, name)
  await mkdir(folder, { mode: 0o700 })
  if (pipes.length > 0)
    await run(
      'mkfifo',
      pipes.map((pipe) => path.join(folder, pipe)),
    )
  return folder
}

const nobody = async () => new Set<string>()

describe.skipIf(testPlatform === 'win32')('folders of pipes an earlier host left', () => {
  const uid = process.getuid?.() ?? 0
  const later = () => Date.now() + LATER

  it('go, whether or not all pipes were made', async () => {
    const dir = await tempFolder('kettu-left-')
    await folderIn(dir, 'kettu-program-aaaaaa')
    await folderIn(dir, 'kettu-program-bbbbbb', ['in'])
    await folderIn(dir, 'kettu-program-cccccc', [])
    await clearLeftFolders({ dir, uid, now: later(), inUse: nobody })
    expect(await readdir(dir)).toEqual([])
  })

  it('stay unless they are surely one of these', async () => {
    const dir = await tempFolder('kettu-left-')
    const elsewhere = await folderIn(dir, 'elsewhere')
    await symlink(elsewhere, path.join(dir, 'kettu-program-linked'))
    await folderIn(dir, 'kettu-program-longer1')
    await folderIn(dir, 'my-kettu-program-aaaaaa')
    await writeFile(path.join(dir, 'kettu-program-afile1'), '')
    const more = await folderIn(dir, 'kettu-program-more11')
    await writeFile(path.join(more, 'notes.txt'), 'mine')
    const file = await folderIn(dir, 'kettu-program-file11', ['in', 'out'])
    await writeFile(path.join(file, 'err'), 'mine')
    await chmod(await folderIn(dir, 'kettu-program-shared'), 0o755)
    const before = (await readdir(dir, { recursive: true })).sort()
    await clearLeftFolders({ dir, uid, now: later(), inUse: nobody })
    expect((await readdir(dir, { recursive: true })).sort()).toEqual(before)
  })

  it('stay when they are another user’s, new, in use, or it cannot be told', async () => {
    const dir = await tempFolder('kettu-left-')
    const folder = await folderIn(dir, 'kettu-program-aaaaaa')
    const { ino } = await stat(path.join(folder, 'out'), { bigint: true })
    await clearLeftFolders({ dir, uid: uid + 1, now: later(), inUse: nobody })
    await clearLeftFolders({ dir, uid, inUse: nobody })
    await clearLeftFolders({ dir, uid, now: later(), inUse: async () => new Set([String(ino)]) })
    await clearLeftFolders({ dir, uid, now: later(), inUse: async () => null })
    expect((await readdir(folder)).sort()).toEqual([...PIPE_NAMES].sort())
  })

  it.runIf(process.platform === 'darwin')('are told from those in use by the system', async () => {
    const dir = await tempFolder('kettu-left-')
    const used = await folderIn(dir, 'kettu-program-used11')
    await folderIn(dir, 'kettu-program-left11')
    const flags = constants.O_RDONLY | constants.O_NONBLOCK
    const pipe = await open(path.join(used, 'in'), flags)
    try {
      await clearLeftFolders({ dir, uid, now: later() })
      expect(await readdir(dir)).toEqual(['kettu-program-used11'])
    } finally {
      await pipe.close()
    }
    await clearLeftFolders({ dir, uid, now: later() })
    expect(await readdir(dir)).toEqual([])
  })

  it.runIf(process.platform === 'darwin')('go once the program has its ends', async () => {
    const dir = await tempFolder('kettu-left-')
    const folder = await folderIn(dir, 'kettu-program-aaaaaa')
    const flags = constants.O_RDWR | constants.O_NONBLOCK
    const pipes = await Promise.all(PIPE_NAMES.map((name) => open(path.join(folder, name), flags)))
    const other = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
    const holder = spawn('/bin/sleep', ['30'], {
      stdio: pipes.map((pipe) => pipe.fd) as [number, number, number],
    })
    try {
      void removeOnceOpen(folder, other.pid!)
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(await readdir(dir)).toHaveLength(1)
      await removeOnceOpen(folder, holder.pid!)
      expect(await readdir(dir)).toEqual([])
    } finally {
      other.kill()
      holder.kill()
      await Promise.all(pipes.map((pipe) => pipe.close()))
    }
  })
})

it('reads only named pipes from the list of open files', () => {
  const listed = 'p1\nf0\ntFIFO\ni11\nf1\ntREG\ni12\nf2\ntPIPE\nf3\nd\ni13\np2\nf0u\ntFIFO\ni14\n'
  expect([...openPipes(listed)]).toEqual(['11', '14'])
})
