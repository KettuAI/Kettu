import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createPrivateRun,
  PRIVATE_DIR_TOKEN,
  privateRunsFolder,
  sweepPrivateRuns,
} from './private-run'

const roots: string[] = []

async function tempRoot(): Promise<string> {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'kettu-private-run-'))
  roots.push(parent)
  return privateRunsFolder(parent)
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const posix = process.platform !== 'win32'

describe('createPrivateRun', () => {
  it('writes the files into a folder only the user can read and points the launch at it', async () => {
    const root = await tempRoot()
    const run = await createPrivateRun(root, {
      files: { 'config.toml': 'key = "value"\n', 'nested/more.yaml': 'a: 1\n' },
      env: { CONFIG_PATH: `${PRIVATE_DIR_TOKEN}/config.toml`, PLAIN: 'unchanged' },
      args: ['--config-path', `${PRIVATE_DIR_TOKEN}/nested/more.yaml`, '-x'],
    })

    const [name] = await readdir(root)
    const dir = path.join(root, name!)
    expect(run.env.CONFIG_PATH).toBe(`${dir}/config.toml`)
    expect(run.env.PLAIN).toBe('unchanged')
    expect(run.args).toEqual(['--config-path', `${dir}/nested/more.yaml`, '-x'])
    expect(await readFile(path.join(dir, 'config.toml'), 'utf8')).toBe('key = "value"\n')
    expect(await readFile(path.join(dir, 'nested/more.yaml'), 'utf8')).toBe('a: 1\n')
    if (posix) {
      expect((await stat(root)).mode & 0o777).toBe(0o700)
      expect((await stat(dir)).mode & 0o777).toBe(0o700)
      expect((await stat(path.join(dir, 'config.toml'))).mode & 0o777).toBe(0o600)
    }
  })

  it('leaves the token inside a file as it is', async () => {
    const root = await tempRoot()
    await createPrivateRun(root, { files: { 'a.txt': PRIVATE_DIR_TOKEN }, env: {}, args: [] })

    const [name] = await readdir(root)
    expect(await readFile(path.join(root, name!, 'a.txt'), 'utf8')).toBe(PRIVATE_DIR_TOKEN)
  })

  it('removes the folder once, and again without failing', async () => {
    const root = await tempRoot()
    const run = await createPrivateRun(root, { files: { 'a.txt': 'x' }, env: {}, args: [] })
    expect(await readdir(root)).toHaveLength(1)

    await run.remove()
    await run.remove()

    expect(await readdir(root)).toHaveLength(0)
  })

  it('keeps every run in a folder of its own', async () => {
    const root = await tempRoot()
    await createPrivateRun(root, { files: { 'a.txt': '1' }, env: {}, args: [] })
    await createPrivateRun(root, { files: { 'a.txt': '2' }, env: {}, args: [] })

    expect(await readdir(root)).toHaveLength(2)
  })

  it.each(['../escape.txt', '/etc/escape.txt', '', '.', 'nested/../../escape.txt'])(
    'refuses the path %j and leaves nothing behind',
    async (relative) => {
      const root = await tempRoot()
      await expect(
        createPrivateRun(root, { files: { [relative]: 'x' }, env: {}, args: [] }),
      ).rejects.toThrow('not allowed')

      await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' })
    },
  )
})

describe('sweepPrivateRuns', () => {
  it('removes every run a host before it left behind', async () => {
    const root = await tempRoot()
    await createPrivateRun(root, { files: { 'a.txt': '1' }, env: {}, args: [] })
    await createPrivateRun(root, { files: { 'a.txt': '2' }, env: {}, args: [] })

    await sweepPrivateRuns(root)

    await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does nothing when there is no folder yet', async () => {
    const root = await tempRoot()
    await expect(sweepPrivateRuns(root)).resolves.toBeUndefined()
  })
})
