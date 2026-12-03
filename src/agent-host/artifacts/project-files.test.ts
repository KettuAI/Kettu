import { mkdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { projectFileProblem } from '@shared/artifact-project-file'
import { FilesService } from '../files'
import type { Exec } from '../git/exec'
import { tempFolder } from '../testing/temp'
import { ArtifactProjectFiles, csvShapeOf, parseProjectFilesData, sameStamp } from './project-files'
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
  const stopped: string[] = []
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
    office: async (version, format) =>
      Buffer.from(
        format === 'csv'
          ? `\uFEFFv${version.version.version},b\r\n1,2\r\n`
          : `${format} v${version.version.version}`,
      ),
    write: (root, relative, bytes, replace) => files.save(root, relative, bytes, replace),
    stamp: (root, relative) => files.fileStamp(root, relative),
    scratch: () => options.scratch ?? false,
    changed: () => changed.push(1),
    syncStopped: (id, file) => stopped.push(`${id} ${file}`),
  })
  const newVersion = async (text: string): Promise<void> => {
    head += 1
    texts.set(head, text)
    await store.versioned(ID, head)
  }
  /** Links the file at `file`, which must be there, as opening it does. */
  const open = async (file: string, sync: boolean) =>
    store.link(ID, file, sync, await files.fileStamp(project, file))
  return { base, project, outside, files, store, newVersion, changed, stopped, open }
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
      office: async () => new Uint8Array(),
      write: async () => {},
      stamp: async () => null,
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

describe('Office files', () => {
  it('saves a version back over the file it was opened from, in its format', async () => {
    const { project, store, newVersion } = await setup({ type: 'sheet' })
    await writeFile(path.join(project, 'budget.xlsx'), 'original')
    await store.link(ID, 'budget.xlsx', false, null)
    expect(await store.office(ID)).toEqual({
      path: 'budget.xlsx',
      format: 'xlsx',
      sync: false,
      ask: true,
    })
    await newVersion('ignored')
    // Not kept in sync: a new version leaves the file alone.
    expect(await readFile(path.join(project, 'budget.xlsx'), 'utf8')).toBe('original')
    expect(await store.saveBack({ id: ID, version: 2, ask: false })).toBe('budget.xlsx')
    expect(await readFile(path.join(project, 'budget.xlsx'), 'utf8')).toBe('xlsx v2')
    expect((await store.office(ID))?.ask).toBe(false)
  })

  it('writes every new version once kept in sync, until syncing stops', async () => {
    const { project, store, newVersion } = await setup({ type: 'slides' })
    await store.link(ID, 'decks/q4.pptx', true, null)
    await newVersion('ignored')
    expect(await readFile(path.join(project, 'decks/q4.pptx'), 'utf8')).toBe('pptx v2')
    await store.stop(ID)
    expect(await store.office(ID)).toMatchObject({ path: 'decks/q4.pptx', sync: false })
    await newVersion('ignored')
    expect(await readFile(path.join(project, 'decks/q4.pptx'), 'utf8')).toBe('pptx v2')
  })

  it('refuses a version of another type than the file holds', async () => {
    const { store } = await setup({ type: 'sheet' })
    await store.link(ID, 'notes.docx', false, null)
    await expect(store.saveBack({ id: ID, version: 1 })).rejects.toMatchObject({
      code: 'invalid_params',
    })
  })

  it('refuses an artifact with no file, and a link that leaves the project', async () => {
    const { store } = await setup({ type: 'sheet' })
    await expect(store.saveBack({ id: ID, version: 1 })).rejects.toMatchObject({
      code: 'invalid_params',
    })
    await expect(store.link(ID, '../budget.xlsx', false, null)).rejects.toMatchObject({
      code: 'invalid_params',
    })
    await expect(store.link(ID, 'budget.txt', false, null)).rejects.toMatchObject({
      code: 'invalid_params',
    })
  })

  it('writes a CSV file back with the BOM and line ends it had', async () => {
    const plain = await setup({ type: 'sheet' })
    const lf = Buffer.from('a,b\n1,2\n')
    await plain.store.link(ID, 'data.csv', false, null, csvShapeOf(lf))
    await plain.store.saveBack({ id: ID, version: 1 })
    expect(await readFile(path.join(plain.project, 'data.csv'), 'utf8')).toBe('v1,b\n1,2\n')
    const excel = await setup({ type: 'sheet' })
    const crlf = Buffer.from('\uFEFFa,b\r\n1,2\r\n')
    await excel.store.link(ID, 'data.csv', false, null, csvShapeOf(crlf))
    await excel.store.saveBack({ id: ID, version: 1 })
    expect(await readFile(path.join(excel.project, 'data.csv'), 'utf8')).toBe(
      '\uFEFFv1,b\r\n1,2\r\n',
    )
  })

  it('asks before replacing a file changed outside Kettu since it was opened', async () => {
    const { project, store, newVersion, open } = await setup({ type: 'sheet' })
    const file = path.join(project, 'budget.xlsx')
    await writeFile(file, 'original')
    await open('budget.xlsx', false)
    await writeFile(file, 'edited in Excel')
    await utimes(file, new Date(), new Date(Date.now() + 5_000))
    await newVersion('ignored')
    await expect(store.saveBack({ id: ID, version: 2 })).rejects.toMatchObject({
      code: 'conflict',
    })
    expect(await readFile(file, 'utf8')).toBe('edited in Excel')
    expect(await store.saveBack({ id: ID, version: 2, replace: true })).toBe('budget.xlsx')
    expect(await readFile(file, 'utf8')).toBe('xlsx v2')
    // Kettu's own write is the file it now knows.
    await newVersion('ignored')
    await store.saveBack({ id: ID, version: 3 })
    expect(await readFile(file, 'utf8')).toBe('xlsx v3')
  })

  it('counts a file deleted outside Kettu as changed', async () => {
    const { project, store, open } = await setup({ type: 'sheet' })
    await writeFile(path.join(project, 'budget.xlsx'), 'original')
    await open('budget.xlsx', false)
    await rm(path.join(project, 'budget.xlsx'))
    await expect(store.saveBack({ id: ID, version: 1 })).rejects.toMatchObject({
      code: 'conflict',
    })
  })

  it('stops syncing rather than replace a file changed outside Kettu', async () => {
    const { project, store, newVersion, open, stopped } = await setup({ type: 'slides' })
    const file = path.join(project, 'q4.pptx')
    await writeFile(file, 'original')
    await open('q4.pptx', true)
    await newVersion('ignored')
    expect(await readFile(file, 'utf8')).toBe('pptx v2')
    await writeFile(file, 'edited in PowerPoint')
    await utimes(file, new Date(), new Date(Date.now() + 5_000))
    await newVersion('ignored')
    expect(await readFile(file, 'utf8')).toBe('edited in PowerPoint')
    expect(await store.office(ID)).toMatchObject({ sync: false, stopped: 'changed' })
    expect(stopped).toEqual([`${ID} q4.pptx`])
    // Turning syncing on again clears why it stopped.
    await store.saveBack({ id: ID, version: 3, sync: true, replace: true })
    expect((await store.office(ID))?.stopped).toBeUndefined()
  })

  it('writes a link kept before stamps without asking', async () => {
    const { project, store } = await setup({ type: 'sheet' })
    await writeFile(path.join(project, 'budget.xlsx'), 'original')
    await store.link(ID, 'budget.xlsx', false, null)
    await writeFile(path.join(project, 'budget.xlsx'), 'edited')
    expect(await store.saveBack({ id: ID, version: 1 })).toBe('budget.xlsx')
    expect(await readFile(path.join(project, 'budget.xlsx'), 'utf8')).toBe('xlsx v1')
  })

  it('compares a stamp by size and modified time', () => {
    const kept = { mtime: 1_700_000_000_123.5, size: 10 }
    expect(sameStamp(kept, { ...kept })).toBe(true)
    expect(sameStamp(kept, { ...kept, size: 11 })).toBe(false)
    expect(sameStamp(kept, { ...kept, mtime: kept.mtime + 1 })).toBe(false)
    expect(sameStamp(kept, null)).toBe(false)
  })

  it('keeps links across a restart and drops ones that do not parse', async () => {
    const { base, store } = await setup({ type: 'sheet' })
    await store.link(ID, 'budget.xlsx', true, { mtime: 5.5, size: 3 })
    await store.flush()
    const saved = JSON.parse(
      await readFile(path.join(base, 'state', 'artifact-project-files.json'), 'utf8'),
    )
    const parsed = parseProjectFilesData({
      ...saved,
      office: {
        ...saved.office,
        art_01J9Z3K4V5W6X7Y8Z9A0B1C2D4: {
          path: '../x.xlsx',
          format: 'xlsx',
          at: 1,
          sync: true,
          ask: true,
        },
        art_01J9Z3K4V5W6X7Y8Z9A0B1C2D6: {
          path: 'y.xlsx',
          format: 'xlsx',
          at: 1,
          sync: false,
          ask: true,
          stamp: { mtime: 'soon', size: 3 },
        },
        art_01J9Z3K4V5W6X7Y8Z9A0B1C2D5: {
          path: 'x.xlsx',
          format: 'exe',
          at: 1,
          sync: true,
          ask: true,
        },
      },
    })
    expect(parsed).toMatchObject({
      office: {
        [ID]: {
          path: 'budget.xlsx',
          format: 'xlsx',
          sync: true,
          ask: true,
          stamp: { mtime: 5.5, size: 3 },
        },
      },
    })
    expect(Object.keys((parsed as { office: object }).office)).toEqual([
      ID,
      'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D6',
    ])
    expect(parsed).not.toHaveProperty(['office', 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D6', 'stamp'])
  })
})
