import { mkdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { projectFileProblem } from '@shared/artifact-project-file'
import { FilesService } from '../files'
import type { Exec } from '../git/exec'
import { tempFolder } from '../testing/temp'
import { ArtifactProjectFiles } from './project-files'
import type { FoundVersion } from './store'

const ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'

const noGit: Exec = async () => ({
  code: null,
  stdout: '',
  stderr: '',
  failure: 'not-found',
  message: 'git is not installed',
})

async function setup(options: { type?: string; scratch?: boolean } = {}) {
  const base = await realpath(await tempFolder('kettu-project-files-'))
  const project = path.join(base, 'project')
  const outside = path.join(base, 'outside')
  await mkdir(project)
  await mkdir(outside)
  const files = new FilesService({
    exec: noGit,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    media: async () => null,
    describeMedia: async () => null,
    trash: async () => {},
  })
  // Each version's Markdown, with a picture from version 2 on.
  const texts = new Map<number, string>([[1, '# Plan\n\nFirst.\n']])
  let head = 1
  const found = (version: number): FoundVersion =>
    ({
      artifact: { id: ID, project, title: 'Launch plan', head },
      version: { version },
      files: [],
      type: { name: options.type ?? 'document', format: 1 },
    }) as unknown as FoundVersion
  const changed: number[] = []
  const store = new ArtifactProjectFiles({
    userDataPath: base,
    log: () => {},
    read: async (_id, version) => found(version ?? head),
    markdown: async (version) => [
      { path: 'document.md', bytes: Buffer.from(texts.get(version.version.version)!) },
      ...(version.version.version >= 2
        ? [{ path: 'images/chart.png', bytes: Buffer.from(`png ${version.version.version}`) }]
        : []),
    ],
    write: (root, relative, bytes, replace) => files.save(root, relative, bytes, replace),
    scratch: () => options.scratch ?? false,
    changed: () => changed.push(1),
  })
  const newVersion = async (text: string): Promise<void> => {
    head += 1
    texts.set(head, text)
    await store.versioned(ID, head)
  }
  return { base, project, outside, files, store, newVersion, changed }
}

describe('projectFileProblem', () => {
  it('takes a relative Markdown path inside the project', () => {
    expect(projectFileProblem('plan.md')).toBeNull()
    expect(projectFileProblem('docs/notes/Plan.MD')).toBeNull()
    expect(projectFileProblem('./docs/plan.md')).toBeNull()
  })

  it('refuses a path that leaves the project or is not a Markdown file', () => {
    expect(projectFileProblem('')).not.toBeNull()
    expect(projectFileProblem('/etc/plan.md')).not.toBeNull()
    expect(projectFileProblem('C:\\plan.md')).not.toBeNull()
    expect(projectFileProblem('\\\\server\\plan.md')).not.toBeNull()
    expect(projectFileProblem('../plan.md')).not.toBeNull()
    expect(projectFileProblem('docs/../../plan.md')).not.toBeNull()
    expect(projectFileProblem('docs\\..\\..\\plan.md')).not.toBeNull()
    expect(projectFileProblem('.git/hooks/plan.md')).not.toBeNull()
    expect(projectFileProblem('plan.txt')).not.toBeNull()
    expect(projectFileProblem('.md')).not.toBeNull()
    expect(projectFileProblem('docs/')).not.toBeNull()
    expect(projectFileProblem('plan\0.md')).not.toBeNull()
  })
})

describe('ArtifactProjectFiles', () => {
  it('saves a document with its pictures beside it', async () => {
    const { project, store, newVersion } = await setup()
    await newVersion('# Plan\n\nSecond.\n')
    expect(
      await store.save({ id: ID, version: 2, file: 'docs/plan.md', sync: false, replace: false }),
    ).toBe('docs/plan.md')
    expect(await readFile(path.join(project, 'docs/plan.md'), 'utf8')).toBe('# Plan\n\nSecond.\n')
    expect(await readFile(path.join(project, 'docs/images/chart.png'), 'utf8')).toBe('png 2')
    expect(await store.synced(ID)).toBeNull()
  })

  it('refuses a file already there unless asked to replace it', async () => {
    const { project, store } = await setup()
    await writeFile(path.join(project, 'plan.md'), 'mine')
    await expect(
      store.save({ id: ID, version: 1, file: 'plan.md', sync: true, replace: false }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await readFile(path.join(project, 'plan.md'), 'utf8')).toBe('mine')
    expect(await store.synced(ID)).toBeNull()
    await store.save({ id: ID, version: 1, file: 'plan.md', sync: true, replace: true })
    expect(await readFile(path.join(project, 'plan.md'), 'utf8')).toBe('# Plan\n\nFirst.\n')
  })

  it('never writes outside the project, through .. or a link', async () => {
    const { project, outside, store } = await setup()
    await expect(
      store.save({ id: ID, version: 1, file: '../outside/plan.md', sync: false, replace: true }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    await symlink(outside, path.join(project, 'away'), 'dir')
    await expect(
      store.save({ id: ID, version: 1, file: 'away/plan.md', sync: false, replace: true }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(stat(path.join(outside, 'plan.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses what is no document, or is in no project', async () => {
    const sheet = await setup({ type: 'sheet' })
    await expect(
      sheet.store.save({ id: ID, version: 1, file: 'a.md', sync: false, replace: false }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    const scratch = await setup({ scratch: true })
    await expect(
      scratch.store.save({ id: ID, version: 1, file: 'a.md', sync: false, replace: false }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(await scratch.store.saveNew(ID)).toBeNull()
  })

  it('writes every new version to the synced file until syncing stops', async () => {
    const { project, store, newVersion, changed } = await setup()
    await store.save({ id: ID, version: 1, file: 'plan.md', sync: true, replace: false })
    expect(await store.synced(ID)).toBe('plan.md')
    expect(changed).toHaveLength(1)

    await newVersion('# Plan\n\nSecond.\n')
    expect(await readFile(path.join(project, 'plan.md'), 'utf8')).toBe('# Plan\n\nSecond.\n')
    expect(await readFile(path.join(project, 'images/chart.png'), 'utf8')).toBe('png 2')

    await store.stop(ID)
    expect(await store.synced(ID)).toBeNull()
    await newVersion('# Plan\n\nThird.\n')
    expect(await readFile(path.join(project, 'plan.md'), 'utf8')).toBe('# Plan\n\nSecond.\n')
  })

  it('does not write later versions of a file saved without syncing', async () => {
    const { project, store, newVersion } = await setup()
    await store.save({ id: ID, version: 1, file: 'plan.md', sync: false, replace: false })
    await newVersion('# Plan\n\nSecond.\n')
    expect(await readFile(path.join(project, 'plan.md'), 'utf8')).toBe('# Plan\n\nFirst.\n')
  })

  it('keeps which file is synced across a restart', async () => {
    const { base, project, store } = await setup()
    await store.save({ id: ID, version: 1, file: 'docs/plan.md', sync: true, replace: false })
    await store.flush()
    const again = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async () => {
        throw new Error('unused')
      },
      markdown: async () => [],
      write: async () => {},
      scratch: () => false,
      changed: () => {},
    })
    expect(await again.synced(ID)).toBe('docs/plan.md')
    expect(project).toBeTruthy()
  })

  it('saves a new document under a free name in docs and keeps it in sync', async () => {
    const { project, store, newVersion } = await setup()
    await mkdir(path.join(project, 'docs'))
    await writeFile(path.join(project, 'docs/Launch plan.md'), 'mine')
    expect(await store.saveNew(ID)).toBe('docs/Launch plan 2.md')
    expect(await readFile(path.join(project, 'docs/Launch plan.md'), 'utf8')).toBe('mine')
    await newVersion('# Plan\n\nSecond.\n')
    expect(await readFile(path.join(project, 'docs/Launch plan 2.md'), 'utf8')).toBe(
      '# Plan\n\nSecond.\n',
    )
  })
})
