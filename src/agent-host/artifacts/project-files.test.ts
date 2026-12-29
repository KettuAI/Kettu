import { mkdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { rewriteMarkdownImages } from '@shared/artifact-document'
import type { OfficeLoss } from '@shared/artifact-office-file'
import { readCsvWorkbook, workbookText } from '@shared/artifact-sheet'
import { projectFileProblem } from '@shared/artifact-project-file'
import { FilesService } from '../files'
import type { Exec } from '../git/exec'
import { tempFolder } from '../testing/temp'
import { ArtifactProjectFiles, csvShapeOf, parseProjectFilesData, sameStamp } from './project-files'
import { HostError } from '../errors'
import type { ArtifactStore, FoundVersion } from './store'
import { savedVersion } from './types/export'

const ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
const ID2 = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D4'

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const noGit: Exec = async () => ({
  code: null,
  stdout: '',
  stderr: '',
  failure: 'not-found',
  message: 'git is not installed',
})

async function setup(
  options: {
    type?: string
    scratch?: boolean
    base?: string
    asked?: boolean[]
    text?: () => string
  } = {},
) {
  const base = options.base ?? (await realpath(await tempFolder('kettu-project-files-')))
  const project = path.join(base, 'project')
  const outside = path.join(base, 'outside')
  await mkdir(project, { recursive: true })
  await mkdir(outside, { recursive: true })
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
    office: async (version, format, file) => {
      const { text } = options
      if (text) {
        const store = { bytes: async () => Buffer.from(text()) } as unknown as ArtifactStore
        const files = [{ path: 'workbook.json' }] as FoundVersion['files']
        return savedVersion(store, { ...version, files }, format, file)
      }
      return Buffer.from(
        format === 'csv'
          ? `\uFEFFv${version.version.version},b\r\n1,2\r\n`
          : `${format} v${version.version.version}`,
      )
    },
    write: (root, relative, bytes, replace, expectedStamp) =>
      files.save(root, relative, bytes, replace, expectedStamp),
    stamp: (root, relative) => files.fileStamp(root, relative),
    bytes: (root, relative) => files.fileBytes(root, relative, 1_000_000),
    remove: (root, relative) => files.delete(root, [relative], true),
    lost: async (_file, _bytes, before) => {
      options.asked?.push(before)
      return before ? [{ kind: 'hidden', count: 1 }] : []
    },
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
    expect(await readFile(path.join(project, 'docs/images/plan/chart.png'), 'utf8')).toBe('png 2')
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
    expect(await readFile(path.join(project, 'images/plan/chart.png'), 'utf8')).toBe('png 2')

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
      write: async () => ({ mtime: 0, size: 0 }),
      stamp: async () => null,
      bytes: async () => new Uint8Array(),
      lost: async () => [],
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

  it('isolates same-named pictures of different documents saved to the same folder', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-iso-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const docs = new Map<string, { title: string; version: number; md: string; png: Buffer }>([
      [
        ID,
        {
          title: 'First',
          version: 1,
          md: '# First\n\n![Chart](images/chart.png)\n',
          png: Buffer.from('red-png-bytes'),
        },
      ],
      [
        ID2,
        {
          title: 'Second',
          version: 1,
          md: '# Second\n\n![Chart](images/chart.png)\n',
          png: Buffer.from('blue-png-bytes'),
        },
      ],
    ])
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (id, version) => {
        const doc = docs.get(id)!
        return {
          artifact: { id, project, title: doc.title, head: doc.version },
          version: { version: version ?? doc.version },
          files: [],
          type: { name: 'document', format: 1 },
        } as unknown as FoundVersion
      },
      markdown: async (found) => {
        const doc = docs.get(found.artifact.id)!
        return [
          { path: 'document.md', bytes: Buffer.from(doc.md) },
          { path: 'images/chart.png', bytes: doc.png },
        ]
      },
      office: async () => new Uint8Array(),
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    const first = await store.saveNew(ID)
    const second = await store.saveNew(ID2)
    expect(first).toBe('docs/First.md')
    expect(second).toBe('docs/Second.md')
    expect(await readFile(path.join(project, 'docs/First.md'), 'utf8')).toBe(
      '# First\n\n![Chart](images/First/chart.png)\n',
    )
    expect(await readFile(path.join(project, 'docs/Second.md'), 'utf8')).toBe(
      '# Second\n\n![Chart](images/Second/chart.png)\n',
    )
    expect(await readFile(path.join(project, 'docs/images/First/chart.png'), 'utf8')).toBe(
      'red-png-bytes',
    )
    expect(await readFile(path.join(project, 'docs/images/Second/chart.png'), 'utf8')).toBe(
      'blue-png-bytes',
    )

    // Updating the second document replaces only its own image, leaving the first intact.
    docs.set(ID2, {
      title: 'Second',
      version: 2,
      md: '# Second v2\n\n![Chart](images/chart.png)\n',
      png: Buffer.from('green-png-bytes'),
    })
    await store.versioned(ID2, 2)
    await store.flush()
    expect(await readFile(path.join(project, 'docs/images/First/chart.png'), 'utf8')).toBe(
      'red-png-bytes',
    )
    expect(await readFile(path.join(project, 'docs/images/Second/chart.png'), 'utf8')).toBe(
      'green-png-bytes',
    )
    expect(await readFile(path.join(project, 'docs/Second.md'), 'utf8')).toBe(
      '# Second v2\n\n![Chart](images/Second/chart.png)\n',
    )
  })

  it('allocates a separate image folder when two filenames collapse to the same slug', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-slug-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const docs = new Map<string, { md: string; png: Buffer }>([
      [ID, { md: '![A](images/chart.png)\n', png: Buffer.from('first-image') }],
      [ID2, { md: '![B](images/chart.png)\n', png: Buffer.from('second-image') }],
    ])
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (id) =>
        ({
          artifact: { id, project, title: 'Doc', head: 1 },
          version: { version: 1 },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => {
        const doc = docs.get(found.artifact.id)!
        return [
          { path: 'document.md', bytes: Buffer.from(doc.md) },
          { path: 'images/chart.png', bytes: doc.png },
        ]
      },
      office: async () => new Uint8Array(),
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    // Unsynced first document claims docs/images/A-B/chart.png on disk.
    await store.save({ id: ID, version: 1, file: 'docs/A B.md', sync: false, replace: false })
    await store.save({ id: ID2, version: 1, file: 'docs/A-B.md', sync: true, replace: false })
    expect(await readFile(path.join(project, 'docs/A B.md'), 'utf8')).toBe(
      '![A](images/A-B/chart.png)\n',
    )
    expect(await readFile(path.join(project, 'docs/A-B.md'), 'utf8')).toBe(
      '![B](images/A-B-2/chart.png)\n',
    )
    expect(await readFile(path.join(project, 'docs/images/A-B/chart.png'), 'utf8')).toBe(
      'first-image',
    )
    expect(await readFile(path.join(project, 'docs/images/A-B-2/chart.png'), 'utf8')).toBe(
      'second-image',
    )
  })

  it('rewrites inline and reference image links while leaving code blocks untouched', () => {
    const source = [
      '# Title',
      '',
      '![Inline](images/chart.png "Caption")',
      '![Relative](./images/chart.png?v=1#top)',
      '![Spaced](<images/my chart.png>)',
      '![Encoded](images/my%20chart.png)',
      '![Ref][fig]',
      '![External](https://example.com/images/chart.png)',
      '',
      'Inline code: `![Code](images/chart.png)`',
      '',
      '```md',
      '![Fenced](images/chart.png)',
      '```',
      '',
      '[fig]: images/screens/login.png "Login"',
    ].join('\n')
    const rewritten = rewriteMarkdownImages(
      source,
      new Map([
        ['images/chart.png', 'images/First/chart.png'],
        ['images/my chart.png', 'images/First/my chart.png'],
        ['images/screens/login.png', 'images/First/screens/login.png'],
      ]),
    )
    expect(rewritten).toBe(
      [
        '# Title',
        '',
        '![Inline](images/First/chart.png "Caption")',
        '![Relative](images/First/chart.png?v=1#top)',
        '![Spaced](<images/First/my chart.png>)',
        '![Encoded](images/First/my%20chart.png)',
        '![Ref][fig]',
        '![External](https://example.com/images/chart.png)',
        '',
        'Inline code: `![Code](images/chart.png)`',
        '',
        '```md',
        '![Fenced](images/chart.png)',
        '```',
        '',
        '[fig]: images/First/screens/login.png "Login"',
      ].join('\n'),
    )
  })

  it('keeps synced Markdown monotonic when version notifications arrive out of order', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-monotonic-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const versions = new Map<number, string>([
      [1, '# v1\n'],
      [2, '# v2\n'],
      [3, '# v3\n'],
    ])
    let head = 1
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Plan', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => [
        { path: 'document.md', bytes: Buffer.from(versions.get(found.version.version)!) },
      ],
      office: async () => new Uint8Array(),
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.save({ id: ID, version: 1, file: 'docs/plan.md', sync: true, replace: false })
    head = 3
    await store.versioned(ID, 3)
    expect(await readFile(path.join(project, 'docs/plan.md'), 'utf8')).toBe('# v3\n')
    // Delayed notification for v2 must not roll the file back.
    await store.versioned(ID, 2)
    await store.flush()
    expect(await readFile(path.join(project, 'docs/plan.md'), 'utf8')).toBe('# v3\n')
  })

  it('keeps synced Office files monotonic when version notifications arrive out of order', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-monotonic-office-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const file = path.join(project, 'budget.xlsx')
    await writeFile(file, 'Original')
    const head = 3
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Budget', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'sheet', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async () => [],
      office: async (found) => Buffer.from(`xlsx v${found.version.version}`),
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.link(ID, 'budget.xlsx', true, await files.fileStamp(project, 'budget.xlsx'))
    await store.versioned(ID, 3)
    expect(await readFile(file, 'utf8')).toBe('xlsx v3')
    await store.versioned(ID, 2)
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe('xlsx v3')
  })

  it('catches up when a new Markdown version arrives during initial sync-enabling save', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-catchup-md-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const versions = new Map<number, string>([[1, '# Plan v1\n']])
    let head = 1
    const entered = gate()
    const resume = gate()
    let gated = true
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Plan', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => {
        if (gated && found.version.version === 1) {
          gated = false
          entered.resolve()
          await resume.promise
        }
        return [{ path: 'document.md', bytes: Buffer.from(versions.get(found.version.version)!) }]
      },
      office: async () => new Uint8Array(),
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    const saving = store.save({
      id: ID,
      version: 1,
      file: 'docs/plan.md',
      sync: true,
      replace: false,
    })
    await entered.promise
    head = 2
    versions.set(2, '# Plan v2\n')
    await store.versioned(ID, 2)
    resume.resolve()
    await saving
    await store.flush()
    expect(await store.synced(ID)).toBe('docs/plan.md')
    expect(await readFile(path.join(project, 'docs/plan.md'), 'utf8')).toBe('# Plan v2\n')
  })

  it('catches up when a new Markdown version arrives during saveNew', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-catchup-new-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const versions = new Map<number, string>([[1, '# Draft v1\n']])
    let head = 1
    const entered = gate()
    const resume = gate()
    let gated = true
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Draft', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => {
        if (gated && found.version.version === 1) {
          gated = false
          entered.resolve()
          await resume.promise
        }
        return [{ path: 'document.md', bytes: Buffer.from(versions.get(found.version.version)!) }]
      },
      office: async () => new Uint8Array(),
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    const saving = store.saveNew(ID)
    await entered.promise
    head = 2
    versions.set(2, '# Draft v2\n')
    await store.versioned(ID, 2)
    resume.resolve()
    expect(await saving).toBe('docs/Draft.md')
    await store.flush()
    expect(await readFile(path.join(project, 'docs/Draft.md'), 'utf8')).toBe('# Draft v2\n')
  })

  it('waits for an in-flight Markdown sync write before stop resolves and skips queued writes', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-stop-barrier-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const versions = new Map<number, string>([
      [1, '# Plan v1\n'],
      [2, '# Plan v2\n'],
      [3, '# Plan v3\n'],
    ])
    let head = 1
    const entered = gate()
    const resume = gate()
    let writeCalls = 0
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Plan', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => [
        { path: 'document.md', bytes: Buffer.from(versions.get(found.version.version)!) },
      ],
      office: async () => new Uint8Array(),
      write: async (root, relative, bytes, replace, expectedStamp) => {
        writeCalls += 1
        if (writeCalls === 2) {
          entered.resolve()
          await resume.promise
        }
        return files.save(root, relative, bytes, replace, expectedStamp)
      },
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.save({ id: ID, version: 1, file: 'docs/plan.md', sync: true, replace: false })
    head = 2
    const syncV2 = store.versioned(ID, 2)
    await entered.promise

    head = 3
    const syncV3 = store.versioned(ID, 3)

    let stopResolved = false
    const stopping = store.stop(ID).then(() => {
      stopResolved = true
    })
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stopResolved).toBe(false)

    resume.resolve()
    await stopping
    await Promise.all([syncV2, syncV3])
    expect(stopResolved).toBe(true)
    expect(await store.synced(ID)).toBeNull()
    expect(writeCalls).toBe(2)
    expect(await readFile(path.join(project, 'docs/plan.md'), 'utf8')).toBe('# Plan v2\n')

    await writeFile(path.join(project, 'docs/plan.md'), '# User edit after stop\n')
    await store.flush()
    expect(await readFile(path.join(project, 'docs/plan.md'), 'utf8')).toBe(
      '# User edit after stop\n',
    )
  })

  it('skips a Markdown sync write when stop is called before the file save starts', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-stop-prewrite-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const versions = new Map<number, string>([
      [1, '# Plan v1\n'],
      [2, '# Plan v2\n'],
    ])
    let head = 1
    const entered = gate()
    const resume = gate()
    let writeCalls = 0
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Plan', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => {
        if (found.version.version === 2) {
          entered.resolve()
          await resume.promise
        }
        return [{ path: 'document.md', bytes: Buffer.from(versions.get(found.version.version)!) }]
      },
      office: async () => new Uint8Array(),
      write: async (root, relative, bytes, replace, expectedStamp) => {
        writeCalls += 1
        return files.save(root, relative, bytes, replace, expectedStamp)
      },
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.save({ id: ID, version: 1, file: 'docs/plan.md', sync: true, replace: false })
    head = 2
    const syncV2 = store.versioned(ID, 2)
    await entered.promise

    const stopping = store.stop(ID)
    resume.resolve()
    await Promise.all([stopping, syncV2])

    expect(await store.synced(ID)).toBeNull()
    expect(writeCalls).toBe(1)
    expect(await readFile(path.join(project, 'docs/plan.md'), 'utf8')).toBe('# Plan v1\n')
  })

  it('does not re-enable sync or catch up when stop is called during a sync-enabling save', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-stop-enabling-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const versions = new Map<number, string>([
      [1, '# Plan v1\n'],
      [2, '# Plan v2\n'],
    ])
    let head = 1
    const entered = gate()
    const resume = gate()
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Plan', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => [
        { path: 'document.md', bytes: Buffer.from(versions.get(found.version.version)!) },
      ],
      office: async () => new Uint8Array(),
      write: async (root, relative, bytes, replace, expectedStamp) => {
        if (head === 1) {
          entered.resolve()
          await resume.promise
        }
        return files.save(root, relative, bytes, replace, expectedStamp)
      },
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    const saving = store.save({
      id: ID,
      version: 1,
      file: 'docs/plan.md',
      sync: true,
      replace: false,
    })
    await entered.promise
    head = 2
    const syncV2 = store.versioned(ID, 2)
    let stopResolved = false
    const stopping = store.stop(ID).then(() => {
      stopResolved = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stopResolved).toBe(false)

    resume.resolve()
    await Promise.all([saving, stopping, syncV2])
    await store.flush()

    expect(await store.synced(ID)).toBeNull()
    expect(await readFile(path.join(project, 'docs/plan.md'), 'utf8')).toBe('# Plan v1\n')
  })

  it('stops syncing and preserves external edits to a synced Markdown file', async () => {
    const { project, store, newVersion, stopped } = await setup()
    await store.save({ id: ID, version: 1, file: 'docs/plan.md', sync: true, replace: false })
    const file = path.join(project, 'docs/plan.md')
    await writeFile(file, '# Externally edited\n')
    const future = new Date(Date.now() + 5_000)
    await utimes(file, future, future)

    await newVersion('# Plan v2\n')
    await store.flush()

    expect(await readFile(file, 'utf8')).toBe('# Externally edited\n')
    await expect(stat(path.join(project, 'docs/images/plan/chart.png'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await store.synced(ID)).toBeNull()
    expect(stopped).toEqual([`${ID} docs/plan.md`])

    // Subsequent versions stay stopped and do not notify again.
    await newVersion('# Plan v3\n')
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe('# Externally edited\n')
    expect(stopped).toEqual([`${ID} docs/plan.md`])

    // Re-saving explicitly with replace resumes syncing with the new stamp.
    await store.save({ id: ID, version: 3, file: 'docs/plan.md', sync: true, replace: true })
    expect(await store.synced(ID)).toBe('docs/plan.md')
    await newVersion('# Plan v4\n')
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe('# Plan v4\n')
  })

  it('treats an externally deleted synced Markdown file as changed and stops syncing', async () => {
    const { project, store, newVersion, stopped } = await setup()
    const saved = await store.saveNew(ID)
    expect(saved).toBe('docs/Launch plan.md')
    const file = path.join(project, saved!)
    await rm(file)

    await newVersion('# Plan v2\n')
    await store.flush()

    await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await store.synced(ID)).toBeNull()
    expect(stopped).toEqual([`${ID} docs/Launch plan.md`])
  })

  it('keeps synced Markdown stamp across restart and stops syncing if edited while closed', async () => {
    const { base, project, store } = await setup()
    await store.save({ id: ID, version: 1, file: 'docs/plan.md', sync: true, replace: false })
    await store.flush()

    const file = path.join(project, 'docs/plan.md')
    await writeFile(file, '# Edited while host was down\n')
    const future = new Date(Date.now() + 5_000)
    await utimes(file, future, future)

    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const stopped: string[] = []
    const restarted = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Launch plan', head: version ?? 2 },
          version: { version: version ?? 2 },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async () => [{ path: 'document.md', bytes: Buffer.from('# Plan v2\n') }],
      office: async () => new Uint8Array(),
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: (root, relative) => files.fileBytes(root, relative, 1_000_000),
      remove: (root, relative) => files.delete(root, [relative], true),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
      syncStopped: (id, target, reason) => stopped.push(`${id} ${target} ${reason}`),
    })

    await restarted.versioned(ID, 2)
    await restarted.flush()

    expect(await readFile(file, 'utf8')).toBe('# Edited while host was down\n')
    expect(await restarted.synced(ID)).toBeNull()
    expect(stopped).toEqual([`${ID} docs/plan.md changed`])
  })

  it('rechecks synced Markdown after export and rolls back pictures if edited mid-sync', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-md-recheck-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const versions = new Map<
      number,
      { md: string; pictures: { path: string; bytes: Uint8Array }[] }
    >([
      [
        1,
        {
          md: '# v1\n\n![A](images/a.png)\n',
          pictures: [{ path: 'images/a.png', bytes: Buffer.from('a-v1') }],
        },
      ],
      [
        2,
        {
          md: '# v2\n\n![A](images/a.png)\n![B](images/b.png)\n',
          pictures: [
            { path: 'images/a.png', bytes: Buffer.from('a-v2') },
            { path: 'images/b.png', bytes: Buffer.from('b-v2') },
          ],
        },
      ],
    ])
    let head = 1
    const stopped: string[] = []
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Plan', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => {
        const entry = versions.get(found.version.version)!
        return [{ path: 'document.md', bytes: Buffer.from(entry.md) }, ...entry.pictures]
      },
      office: async () => new Uint8Array(),
      write: async (root, relative, bytes, replace, expectedStamp) => {
        const stamp = await files.save(root, relative, bytes, replace, expectedStamp)
        if (relative === 'docs/images/plan/b.png') {
          // Simulate an external edit to the Markdown file while pictures were being written.
          const mdPath = path.join(project, 'docs/plan.md')
          await writeFile(mdPath, '# User edit during picture sync\n')
          const future = new Date(Date.now() + 5_000)
          await utimes(mdPath, future, future)
        }
        return stamp
      },
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: (root, relative) => files.fileBytes(root, relative, 1_000_000),
      remove: (root, relative) => files.delete(root, [relative], true),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
      syncStopped: (id, target, reason) => stopped.push(`${id} ${target} ${reason}`),
    })

    await store.save({ id: ID, version: 1, file: 'docs/plan.md', sync: true, replace: false })
    head = 2
    await store.versioned(ID, 2)
    await store.flush()

    expect(await readFile(path.join(project, 'docs/plan.md'), 'utf8')).toBe(
      '# User edit during picture sync\n',
    )
    expect(await readFile(path.join(project, 'docs/images/plan/a.png'), 'utf8')).toBe('a-v1')
    await expect(stat(path.join(project, 'docs/images/plan/b.png'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await store.synced(ID)).toBeNull()
    expect(stopped).toEqual([`${ID} docs/plan.md changed`])
  })

  it('preserves original Markdown and rolls back partial pictures when a later image write fails', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-atomic-save-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    await writeFile(path.join(project, 'report.md'), 'original')
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Report', head: version ?? 1 },
          version: { version: version ?? 1 },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async () => [
        {
          path: 'document.md',
          bytes: Buffer.from('B1\n![pic](images/a.png)\n![pic](images/b.png)\n'),
        },
        { path: 'images/a.png', bytes: Buffer.from('new-a') },
        { path: 'images/b.png', bytes: Buffer.from('new-b') },
      ],
      office: async () => new Uint8Array(),
      write: async (root, relative, bytes, replace, expectedStamp) => {
        if (relative.endsWith('/b.png')) {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
        }
        return files.save(root, relative, bytes, replace, expectedStamp)
      },
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: (root, relative) => files.fileBytes(root, relative, 1_000_000),
      remove: (root, relative) => files.delete(root, [relative], true),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await expect(
      store.save({ id: ID, version: 1, file: 'report.md', sync: false, replace: true }),
    ).rejects.toMatchObject({ code: 'ENOSPC' })

    expect(await readFile(path.join(project, 'report.md'), 'utf8')).toBe('original')
    await expect(stat(path.join(project, 'images/report/a.png'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(stat(path.join(project, 'images/report/b.png'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('restores overwritten images and keeps sync active when a synced image write fails', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-rollback-sync-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const versions = new Map<
      number,
      { md: string; pictures: { path: string; bytes: Uint8Array }[] }
    >([
      [
        1,
        {
          md: '# Report v1\n\n![A](images/a.png)\n',
          pictures: [{ path: 'images/a.png', bytes: Buffer.from('a-v1') }],
        },
      ],
      [
        2,
        {
          md: '# Report v2\n\n![A](images/a.png)\n![B](images/b.png)\n',
          pictures: [
            { path: 'images/a.png', bytes: Buffer.from('a-v2') },
            { path: 'images/b.png', bytes: Buffer.from('b-v2') },
          ],
        },
      ],
      [
        3,
        {
          md: '# Report v3\n\n![A](images/a.png)\n![B](images/b.png)\n',
          pictures: [
            { path: 'images/a.png', bytes: Buffer.from('a-v3') },
            { path: 'images/b.png', bytes: Buffer.from('b-v3') },
          ],
        },
      ],
    ])
    let head = 1
    let failSecondImage = true
    const stopped: string[] = []
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Report', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => {
        const entry = versions.get(found.version.version)!
        return [{ path: 'document.md', bytes: Buffer.from(entry.md) }, ...entry.pictures]
      },
      office: async () => new Uint8Array(),
      write: async (root, relative, bytes, replace, expectedStamp) => {
        if (failSecondImage && relative.endsWith('/b.png')) {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
        }
        return files.save(root, relative, bytes, replace, expectedStamp)
      },
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: (root, relative) => files.fileBytes(root, relative, 1_000_000),
      remove: (root, relative) => files.delete(root, [relative], true),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
      syncStopped: (id, target) => stopped.push(`${id} ${target}`),
    })

    await store.save({ id: ID, version: 1, file: 'report.md', sync: true, replace: false })
    head = 2
    await store.versioned(ID, 2)
    await store.flush()

    // v2 failed on b.png: v1 Markdown and a.png are intact, and syncing stays active.
    expect(await readFile(path.join(project, 'report.md'), 'utf8')).toBe(
      '# Report v1\n\n![A](images/report/a.png)\n',
    )
    expect(await readFile(path.join(project, 'images/report/a.png'), 'utf8')).toBe('a-v1')
    await expect(stat(path.join(project, 'images/report/b.png'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await store.synced(ID)).toBe('report.md')
    expect(stopped).toEqual([])

    // Once space is available, v3 syncs cleanly.
    failSecondImage = false
    head = 3
    await store.versioned(ID, 3)
    await store.flush()
    expect(await readFile(path.join(project, 'report.md'), 'utf8')).toBe(
      '# Report v3\n\n![A](images/report/a.png)\n![B](images/report/b.png)\n',
    )
    expect(await readFile(path.join(project, 'images/report/a.png'), 'utf8')).toBe('a-v3')
    expect(await readFile(path.join(project, 'images/report/b.png'), 'utf8')).toBe('b-v3')
  })

  it('rolls back newly written pictures when writing the Markdown file fails', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-md-fail-rollback-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    await writeFile(path.join(project, 'report.md'), 'original')
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Report', head: version ?? 1 },
          version: { version: version ?? 1 },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async () => [
        {
          path: 'document.md',
          bytes: Buffer.from('# New\n![A](images/a.png)\n![B](images/b.png)\n'),
        },
        { path: 'images/a.png', bytes: Buffer.from('a-bytes') },
        { path: 'images/b.png', bytes: Buffer.from('b-bytes') },
      ],
      office: async () => new Uint8Array(),
      write: async (root, relative, bytes, replace, expectedStamp) => {
        if (relative === 'report.md') {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
        }
        return files.save(root, relative, bytes, replace, expectedStamp)
      },
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: (root, relative) => files.fileBytes(root, relative, 1_000_000),
      remove: (root, relative) => files.delete(root, [relative], true),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await expect(
      store.save({ id: ID, version: 1, file: 'report.md', sync: false, replace: true }),
    ).rejects.toMatchObject({ code: 'ENOSPC' })

    expect(await readFile(path.join(project, 'report.md'), 'utf8')).toBe('original')
    await expect(stat(path.join(project, 'images/report/a.png'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(stat(path.join(project, 'images/report/b.png'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('does not overwrite an unrelated pre-existing image when a synced document adds a new image', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-no-clobber-preexisting-'))
    const project = path.join(base, 'project')
    await mkdir(path.join(project, 'images/final'), { recursive: true })
    await writeFile(path.join(project, 'images/final/b.png'), 'unrelated')
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const versions = new Map<
      number,
      { md: string; pictures: { path: string; bytes: Uint8Array }[] }
    >([
      [
        1,
        {
          md: '# Final\n\n![A](images/a.png)\n',
          pictures: [{ path: 'images/a.png', bytes: Buffer.from('a-v1') }],
        },
      ],
      [
        2,
        {
          md: '# Final v2\n\n![A](images/a.png)\n![B](images/b.png)\n',
          pictures: [
            { path: 'images/a.png', bytes: Buffer.from('a-v2') },
            { path: 'images/b.png', bytes: Buffer.from('new b.png') },
          ],
        },
      ],
    ])
    let head = 1
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Final', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => {
        const entry = versions.get(found.version.version)!
        return [{ path: 'document.md', bytes: Buffer.from(entry.md) }, ...entry.pictures]
      },
      office: async () => new Uint8Array(),
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: (root, relative) => files.fileBytes(root, relative, 1_000_000),
      remove: (root, relative) => files.delete(root, [relative], true),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.save({ id: ID, version: 1, file: 'final.md', sync: true, replace: false })
    expect(await readFile(path.join(project, 'images/final/b.png'), 'utf8')).toBe('unrelated')
    expect(await readFile(path.join(project, 'final.md'), 'utf8')).toBe(
      '# Final\n\n![A](images/final-2/a.png)\n',
    )

    head = 2
    await store.versioned(ID, 2)
    await store.flush()

    expect(await readFile(path.join(project, 'images/final/b.png'), 'utf8')).toBe('unrelated')
    expect(await readFile(path.join(project, 'images/final-2/a.png'), 'utf8')).toBe('a-v2')
    expect(await readFile(path.join(project, 'images/final-2/b.png'), 'utf8')).toBe('new b.png')
    expect(await readFile(path.join(project, 'final.md'), 'utf8')).toBe(
      '# Final v2\n\n![A](images/final-2/a.png)\n![B](images/final-2/b.png)\n',
    )
  })

  it('avoids colliding with an unrelated file added to the synced images folder between versions', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-no-clobber-later-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const versions = new Map<
      number,
      { md: string; pictures: { path: string; bytes: Uint8Array }[] }
    >([
      [
        1,
        {
          md: '# Final\n\n![A](images/a.png)\n',
          pictures: [{ path: 'images/a.png', bytes: Buffer.from('a-v1') }],
        },
      ],
      [
        2,
        {
          md: '# Final v2\n\n![A](images/a.png)\n![B](images/b.png)\n',
          pictures: [
            { path: 'images/a.png', bytes: Buffer.from('a-v2') },
            { path: 'images/b.png', bytes: Buffer.from('b-v2') },
          ],
        },
      ],
      [
        3,
        {
          md: '# Final v3\n\n![A](images/a.png)\n![B](images/b.png)\n',
          pictures: [
            { path: 'images/a.png', bytes: Buffer.from('a-v3') },
            { path: 'images/b.png', bytes: Buffer.from('b-v3') },
          ],
        },
      ],
    ])
    let head = 1
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Final', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => {
        const entry = versions.get(found.version.version)!
        return [{ path: 'document.md', bytes: Buffer.from(entry.md) }, ...entry.pictures]
      },
      office: async () => new Uint8Array(),
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: (root, relative) => files.fileBytes(root, relative, 1_000_000),
      remove: (root, relative) => files.delete(root, [relative], true),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.save({ id: ID, version: 1, file: 'final.md', sync: true, replace: false })
    // User drops an unrelated b.png into images/final/ after v1 was saved.
    await writeFile(path.join(project, 'images/final/b.png'), 'unrelated-later')

    head = 2
    await store.versioned(ID, 2)
    await store.flush()

    expect(await readFile(path.join(project, 'images/final/b.png'), 'utf8')).toBe('unrelated-later')
    expect(await readFile(path.join(project, 'images/final/a.png'), 'utf8')).toBe('a-v2')
    expect(await readFile(path.join(project, 'images/final/b-2.png'), 'utf8')).toBe('b-v2')
    expect(await readFile(path.join(project, 'final.md'), 'utf8')).toBe(
      '# Final v2\n\n![A](images/final/a.png)\n![B](images/final/b-2.png)\n',
    )

    // Subsequent updates keep updating b-2.png and leave the unrelated b.png untouched.
    head = 3
    await store.versioned(ID, 3)
    await store.flush()
    expect(await readFile(path.join(project, 'images/final/b.png'), 'utf8')).toBe('unrelated-later')
    expect(await readFile(path.join(project, 'images/final/a.png'), 'utf8')).toBe('a-v3')
    expect(await readFile(path.join(project, 'images/final/b-2.png'), 'utf8')).toBe('b-v3')
    expect(await readFile(path.join(project, 'final.md'), 'utf8')).toBe(
      '# Final v3\n\n![A](images/final/a.png)\n![B](images/final/b-2.png)\n',
    )
  })

  it('retries with a free image name if an unrelated file appears concurrently before writing', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-race-image-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const versions = new Map<
      number,
      { md: string; pictures: { path: string; bytes: Uint8Array }[] }
    >([
      [
        1,
        {
          md: '# Final\n\n![A](images/a.png)\n',
          pictures: [{ path: 'images/a.png', bytes: Buffer.from('a-v1') }],
        },
      ],
      [
        2,
        {
          md: '# Final v2\n\n![A](images/a.png)\n![B](images/b.png)\n',
          pictures: [
            { path: 'images/a.png', bytes: Buffer.from('a-v2') },
            { path: 'images/b.png', bytes: Buffer.from('b-v2') },
          ],
        },
      ],
    ])
    let head = 1
    let raced = false
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Final', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => {
        const entry = versions.get(found.version.version)!
        return [{ path: 'document.md', bytes: Buffer.from(entry.md) }, ...entry.pictures]
      },
      office: async () => new Uint8Array(),
      write: async (root, relative, bytes, replace, expectedStamp) => {
        if (!raced && relative === 'images/final/b.png') {
          raced = true
          // Another process creates images/final/b.png right before Kettu writes it.
          await writeFile(path.join(project, 'images/final/b.png'), 'concurrent-unrelated')
        }
        return files.save(root, relative, bytes, replace, expectedStamp)
      },
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: (root, relative) => files.fileBytes(root, relative, 1_000_000),
      remove: (root, relative) => files.delete(root, [relative], true),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.save({ id: ID, version: 1, file: 'final.md', sync: true, replace: false })
    head = 2
    await store.versioned(ID, 2)
    await store.flush()

    expect(await readFile(path.join(project, 'images/final/b.png'), 'utf8')).toBe(
      'concurrent-unrelated',
    )
    expect(await readFile(path.join(project, 'images/final/b-2.png'), 'utf8')).toBe('b-v2')
    expect(await readFile(path.join(project, 'final.md'), 'utf8')).toBe(
      '# Final v2\n\n![A](images/final/a.png)\n![B](images/final/b-2.png)\n',
    )
  })

  it('does not overwrite an unrelated file in a reused images folder when later syncing adds a new image', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-reused-dir-'))
    const project = path.join(base, 'project')
    await mkdir(path.join(project, 'images/final'), { recursive: true })
    await writeFile(path.join(project, 'final.md'), 'old')
    await writeFile(path.join(project, 'images/final/b.png'), 'unrelated')
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const versions = new Map<
      number,
      { md: string; pictures: { path: string; bytes: Uint8Array }[] }
    >([
      [
        1,
        {
          md: '# Final\n\n![A](images/a.png)\n',
          pictures: [{ path: 'images/a.png', bytes: Buffer.from('a-v1') }],
        },
      ],
      [
        2,
        {
          md: '# Final v2\n\n![A](images/a.png)\n![B](images/b.png)\n',
          pictures: [
            { path: 'images/a.png', bytes: Buffer.from('a-v2') },
            { path: 'images/b.png', bytes: Buffer.from('new b.png') },
          ],
        },
      ],
    ])
    let head = 1
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Final', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'document', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async (found) => {
        const entry = versions.get(found.version.version)!
        return [{ path: 'document.md', bytes: Buffer.from(entry.md) }, ...entry.pictures]
      },
      office: async () => new Uint8Array(),
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: (root, relative) => files.fileBytes(root, relative, 1_000_000),
      remove: (root, relative) => files.delete(root, [relative], true),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.save({ id: ID, version: 1, file: 'final.md', sync: true, replace: true })
    head = 2
    await store.versioned(ID, 2)
    await store.flush()

    expect(await readFile(path.join(project, 'images/final/b.png'), 'utf8')).toBe('unrelated')
    expect(await readFile(path.join(project, 'images/final/b-2.png'), 'utf8')).toBe('new b.png')
    expect(await readFile(path.join(project, 'final.md'), 'utf8')).toBe(
      '# Final v2\n\n![A](images/final/a.png)\n![B](images/final/b-2.png)\n',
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

  it('writes a CSV file back with only what was edited changed, hidden rows in it', async () => {
    const csv = '\uFEFF"id",price\n1.10,"1.50"\n1e10,7\n'
    const { book } = readCsvWorkbook(csv, 'data')
    const { project, store, open } = await setup({ type: 'sheet', text: () => workbookText(book) })
    const file = path.join(project, 'data.csv')
    await writeFile(file, csv)
    await open('data.csv', false)
    await store.saveBack({ id: ID, version: 1 })
    expect(await readFile(file, 'utf8')).toBe(csv)
    book.sheets[0]!.cells.B3 = 8
    book.sheets[0]!.hiddenRows = ['2']
    await store.saveBack({ id: ID, version: 1 })
    expect(await readFile(file, 'utf8')).toBe(csv.replace(',7', ',8'))
  })

  it('counts what a file hides for a sheet opened before that was kept', async () => {
    const link = { path: 'a.xlsx', format: 'xlsx', at: 1, sync: false, ask: true, lost: [] }
    const parsed = (more: object) => {
      const data = parseProjectFilesData({ synced: {}, office: { [ID]: { ...link, ...more } } })
      return (data as Exclude<typeof data, string>).office![ID]!
    }
    expect(parsed({}).hides).toBeUndefined()
    expect(parsed({ hides: true }).hides).toBe(true)

    const { base, project, store } = await setup({ type: 'sheet' })
    const file = path.join(project, 'a.xlsx')
    await writeFile(file, 'original')
    await store.link(ID, 'a.xlsx', false, null)
    await store.flush()
    const state = path.join(base, 'state', 'artifact-project-files.json')
    const kept = JSON.parse(await readFile(state, 'utf8'))
    delete kept.office[ID].hides
    await writeFile(state, JSON.stringify(kept))
    const asked: boolean[] = []
    const again = await setup({ type: 'sheet', base, asked })
    await expect(again.store.saveBack({ id: ID, version: 1 })).rejects.toMatchObject({
      code: 'invalid_params',
    })
    expect(asked).toEqual([true])
    expect(await readFile(file, 'utf8')).toBe('original')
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

  it('never writes over a file that was not all read in', async () => {
    const { project, store, newVersion } = await setup({ type: 'sheet' })
    const lost = [{ kind: 'rows' as const, count: 1 }]
    for (const name of ['rows.xlsx', 'rows.csv']) {
      const file = path.join(project, name)
      await writeFile(file, 'original')
      await store.link(ID, name, true, null, undefined, lost)
      expect(await store.office(ID)).toMatchObject({ sync: false, lost })
      await newVersion('ignored')
      for (const ask of [{}, { sync: true }, { replace: true }]) {
        await expect(store.saveBack({ id: ID, version: 2, ...ask })).rejects.toMatchObject({
          code: 'invalid_params',
        })
      }
      expect((await store.office(ID))?.sync).toBe(false)
      expect(await readFile(file, 'utf8')).toBe('original')
    }
  })

  it('counts the file of a link made before losses were, before writing it', async () => {
    const { base, project, files } = await setup({ type: 'sheet' })
    const link = { format: 'xlsx', at: 1, sync: true, ask: false }
    await mkdir(path.join(base, 'state'), { recursive: true })
    const state = path.join(base, 'state', 'artifact-project-files.json')
    let lost: OfficeLoss[] = [{ kind: 'pictures', count: 2 }]
    const reasons: string[] = []
    const opened = async () => {
      await writeFile(
        state,
        JSON.stringify({ version: 1, synced: {}, office: { [ID]: { path: 'a.xlsx', ...link } } }),
      )
      await writeFile(path.join(project, 'a.xlsx'), 'original')
      return new ArtifactProjectFiles({
        userDataPath: base,
        log: () => {},
        read: async (_id, version) =>
          ({
            artifact: { id: ID, project, title: 'A', head: 2 },
            version: { version: version ?? 2 },
            files: [],
            type: { name: 'sheet', format: 1 },
          }) as unknown as FoundVersion,
        markdown: async () => [],
        office: async () => Buffer.from('written'),
        write: (root, relative, bytes, replace, stamp) =>
          files.save(root, relative, bytes, replace, stamp),
        stamp: (root, relative) => files.fileStamp(root, relative),
        bytes: async () => new Uint8Array(),
        lost: async () => lost,
        scratch: () => false,
        changed: () => {},
        syncStopped: (_id, _file, reason) => reasons.push(reason),
      })
    }
    const incomplete = await opened()
    await incomplete.versioned(ID, 2)
    expect(await readFile(path.join(project, 'a.xlsx'), 'utf8')).toBe('original')
    expect(await incomplete.office(ID)).toMatchObject({ sync: false, lost })
    expect(reasons).toEqual(['incomplete'])
    await incomplete.flush()

    lost = []
    const whole = await opened()
    await whole.versioned(ID, 2)
    expect(await readFile(path.join(project, 'a.xlsx'), 'utf8')).toBe('written')
    expect((await whole.office(ID))?.sync).toBe(true)
    await whole.flush()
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

  it('catches up when a new Office version arrives while saveBack enables sync', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-catchup-office-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const file = path.join(project, 'budget.xlsx')
    await writeFile(file, 'Original')
    let head = 1
    const entered = gate()
    const resume = gate()
    let gated = true
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Budget', head },
          version: { version: version ?? head },
          files: [],
          type: { name: 'sheet', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async () => [],
      office: async (found) => {
        if (gated && found.version.version === 1) {
          gated = false
          entered.resolve()
          await resume.promise
        }
        return Buffer.from(`Kettu v${found.version.version}`)
      },
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.link(ID, 'budget.xlsx', false, await files.fileStamp(project, 'budget.xlsx'))
    const saving = store.saveBack({ id: ID, version: 1, sync: true })
    await entered.promise
    head = 2
    await store.versioned(ID, 2)
    resume.resolve()
    await saving
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe('Kettu v2')
    expect(await store.office(ID)).toMatchObject({ path: 'budget.xlsx', sync: true })
  })

  it('rechecks external Office file after conversion and stops sync if modified in flight', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-recheck-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const file = path.join(project, 'budget.xlsx')
    await writeFile(file, 'Original')
    const entered = gate()
    const resume = gate()
    const stopped: string[] = []
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Budget', head: version ?? 2 },
          version: { version: version ?? 2 },
          files: [],
          type: { name: 'sheet', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async () => [],
      office: async () => {
        entered.resolve()
        await resume.promise
        return Buffer.from('Kettu converted version')
      },
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
      syncStopped: (id, target) => stopped.push(`${id} ${target}`),
    })

    await store.link(ID, 'budget.xlsx', true, await files.fileStamp(project, 'budget.xlsx'))
    const syncing = store.versioned(ID, 2)
    await entered.promise
    await writeFile(file, 'Edited externally during conversion')
    const future = new Date(Date.now() + 5_000)
    await utimes(file, future, future)
    resume.resolve()
    await syncing
    await store.flush()

    expect(await readFile(file, 'utf8')).toBe('Edited externally during conversion')
    expect(await store.office(ID)).toMatchObject({ sync: false, stopped: 'changed' })
    expect(stopped).toEqual([`${ID} budget.xlsx`])
  })

  it('rejects manual saveBack with conflict if external Office file changes during conversion', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-recheck-manual-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const file = path.join(project, 'budget.xlsx')
    await writeFile(file, 'Original')
    const entered = gate()
    const resume = gate()
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Budget', head: version ?? 2 },
          version: { version: version ?? 2 },
          files: [],
          type: { name: 'sheet', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async () => [],
      office: async () => {
        entered.resolve()
        await resume.promise
        return Buffer.from('Kettu converted version')
      },
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.link(ID, 'budget.xlsx', false, await files.fileStamp(project, 'budget.xlsx'))
    const saving = store.saveBack({ id: ID, version: 2, sync: true })
    await entered.promise
    await writeFile(file, 'Edited during manual saveBack')
    const future = new Date(Date.now() + 5_000)
    await utimes(file, future, future)
    resume.resolve()

    await expect(saving).rejects.toMatchObject({ code: 'conflict' })
    expect(await readFile(file, 'utf8')).toBe('Edited during manual saveBack')
    expect(await store.office(ID)).toMatchObject({ sync: false })
  })

  it('enforces expectedStamp in FilesService.save before replacing or recreating a file', async () => {
    const { project, files } = await setup({ type: 'sheet' })
    const file = path.join(project, 'budget.xlsx')
    await writeFile(file, 'Original')
    const stamp = (await files.fileStamp(project, 'budget.xlsx'))!

    await writeFile(file, 'Modified externally')
    const future = new Date(Date.now() + 5_000)
    await utimes(file, future, future)
    await expect(
      files.save(project, 'budget.xlsx', Buffer.from('Kettu'), true, stamp),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await readFile(file, 'utf8')).toBe('Modified externally')

    await rm(file)
    await expect(
      files.save(project, 'budget.xlsx', Buffer.from('Kettu'), true, stamp),
    ).rejects.toMatchObject({ code: 'conflict' })
    await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps synced imagesDir, stamp, and pictures when valid and ignores invalid values on parse', () => {
    const parsed = parseProjectFilesData({
      synced: {
        [ID]: {
          path: 'docs/First.md',
          at: 1,
          imagesDir: 'images/First',
          stamp: { mtime: 12.5, size: 42 },
          pictures: {
            'images/a.png': 'images/First/a.png',
            'images/bad.png': 'images/Other/bad.png',
            '../escape.png': 'images/First/escape.png',
          },
        },
        [ID2]: {
          path: 'docs/Second.md',
          at: 2,
          imagesDir: '../escape',
          stamp: { mtime: 'bad', size: 1 },
          pictures: { 'images/a.png': 'images/Second/a.png' },
        },
      },
    })
    expect(parsed).toMatchObject({
      synced: {
        [ID]: {
          path: 'docs/First.md',
          at: 1,
          imagesDir: 'images/First',
          stamp: { mtime: 12.5, size: 42 },
          pictures: { 'images/a.png': 'images/First/a.png' },
        },
        [ID2]: { path: 'docs/Second.md', at: 2 },
      },
    })
    expect(parsed).not.toHaveProperty(['synced', ID, 'pictures', 'images/bad.png'])
    expect(parsed).not.toHaveProperty(['synced', ID2, 'imagesDir'])
    expect(parsed).not.toHaveProperty(['synced', ID2, 'stamp'])
    expect(parsed).not.toHaveProperty(['synced', ID2, 'pictures'])
  })

  it('waits for an in-flight Office sync write before stop resolves', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-stop-office-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const file = path.join(project, 'budget.xlsx')
    await writeFile(file, 'Original')
    const entered = gate()
    const resume = gate()
    let writeCalls = 0
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Budget', head: version ?? 2 },
          version: { version: version ?? 2 },
          files: [],
          type: { name: 'sheet', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async () => [],
      office: async (found) => Buffer.from(`xlsx v${found.version.version}`),
      write: async (root, relative, bytes, replace, expectedStamp) => {
        writeCalls += 1
        entered.resolve()
        await resume.promise
        return files.save(root, relative, bytes, replace, expectedStamp)
      },
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async () => new Uint8Array(),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.link(ID, 'budget.xlsx', true, await files.fileStamp(project, 'budget.xlsx'))
    const syncV2 = store.versioned(ID, 2)
    await entered.promise

    let stopResolved = false
    const stopping = store.stop(ID).then(() => {
      stopResolved = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stopResolved).toBe(false)

    resume.resolve()
    await Promise.all([stopping, syncV2])
    expect(stopResolved).toBe(true)
    expect(writeCalls).toBe(1)
    expect(await store.office(ID)).toMatchObject({ path: 'budget.xlsx', sync: false })
    expect(await readFile(file, 'utf8')).toBe('xlsx v2')

    await writeFile(file, 'User edit after stop')
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe('User edit after stop')
  })

  it('supersedes a stale saveBack when a newer version is already synced', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-stale-saveback-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const file = path.join(project, 'sheet.csv')
    await writeFile(file, 'v1\n')
    const snapshots = new Map<number, string>([
      [1, workbookText(readCsvWorkbook('v1\n', 'sheet').book)],
      [2, workbookText(readCsvWorkbook('v2\n', 'sheet').book)],
      [3, workbookText(readCsvWorkbook('v3\n', 'sheet').book)],
      [4, workbookText(readCsvWorkbook('v4\n', 'sheet').book)],
    ])
    let head = 1
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Sheet', head },
          version: { version: version ?? head },
          files: [{ path: 'workbook.json' }],
          type: { name: 'sheet', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async () => [],
      office: (found, format, disk) => {
        const artifactStore = {
          bytes: async () => Buffer.from(snapshots.get(found.version.version)!),
        } as unknown as ArtifactStore
        return savedVersion(artifactStore, found, format, disk)
      },
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: (root, relative) => files.fileBytes(root, relative, 1_000_000),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.link(
      ID,
      'sheet.csv',
      true,
      await files.fileStamp(project, 'sheet.csv'),
      csvShapeOf(Buffer.from('v1\n')),
    )
    head = 2
    await store.versioned(ID, 2)
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe('v2\n')

    head = 3
    await store.versioned(ID, 3)
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe('v3\n')

    // A stale confirmation for v2 while sync stays enabled must not roll disk back to v2.
    expect(await store.saveBack({ id: ID, version: 2, sync: true, ask: false })).toBe('sheet.csv')
    expect(await readFile(file, 'utf8')).toBe('v3\n')
    expect(await store.office(ID)).toMatchObject({ path: 'sheet.csv', sync: true, ask: false })
    // Leaving `sync` omitted while sync is enabled also supersedes stale writes.
    expect(await store.saveBack({ id: ID, version: 2 })).toBe('sheet.csv')
    expect(await readFile(file, 'utf8')).toBe('v3\n')

    // Replaying v3 and syncing v4 keep disk monotonic.
    await store.versioned(ID, 3)
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe('v3\n')
    head = 4
    await store.versioned(ID, 4)
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe('v4\n')

    // Explicitly saving an older version with sync disabled is still allowed.
    expect(await store.saveBack({ id: ID, version: 2, sync: false })).toBe('sheet.csv')
    expect(await readFile(file, 'utf8')).toBe('v2\n')
    expect(await store.office(ID)).toMatchObject({ path: 'sheet.csv', sync: false })
  })

  it('stores the written file stamp from FilesService.save rather than re-statting afterward', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-written-stamp-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const file = path.join(project, 'sheet.csv')
    await writeFile(file, 'v1\n')
    const savedStamp = await files.save(project, 'direct.csv', Buffer.from('hello\n'), false)
    expect(savedStamp).toEqual(await files.fileStamp(project, 'direct.csv'))
    const replacedStamp = await files.save(
      project,
      'direct.csv',
      Buffer.from('hello world\n'),
      true,
      savedStamp,
    )
    expect(replacedStamp).toEqual(await files.fileStamp(project, 'direct.csv'))

    const snapshots = new Map<number, string>([
      [1, workbookText(readCsvWorkbook('v1\n', 'sheet').book)],
      [2, workbookText(readCsvWorkbook('v2\n', 'sheet').book)],
      [3, workbookText(readCsvWorkbook('v3\n', 'sheet').book)],
    ])
    let head = 1
    let raced = false
    const stopped: string[] = []
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Sheet', head },
          version: { version: version ?? head },
          files: [{ path: 'workbook.json' }],
          type: { name: 'sheet', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async () => [],
      office: (found, format, disk) => {
        const artifactStore = {
          bytes: async () => Buffer.from(snapshots.get(found.version.version)!),
        } as unknown as ArtifactStore
        return savedVersion(artifactStore, found, format, disk)
      },
      write: async (root, relative, bytes, replace, expectedStamp) => {
        const stamp = await files.save(root, relative, bytes, replace, expectedStamp)
        if (!raced) {
          raced = true
          // Simulate another program writing immediately after save before writeOffice resumes.
          await writeFile(file, 'external edit\n')
        }
        return stamp
      },
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: (root, relative) => files.fileBytes(root, relative, 1_000_000),
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
      syncStopped: (_id, _file, reason) => stopped.push(reason),
    })

    await store.link(
      ID,
      'sheet.csv',
      true,
      await files.fileStamp(project, 'sheet.csv'),
      csvShapeOf(Buffer.from('v1\n')),
    )
    head = 2
    await store.versioned(ID, 2)
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe('external edit\n')

    // Next version must see the external edit against v2's returned stamp and stop syncing.
    head = 3
    await store.versioned(ID, 3)
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe('external edit\n')
    expect(stopped).toEqual(['changed'])
    expect(await store.office(ID)).toMatchObject({ sync: false, stopped: 'changed' })
  })

  it('preserves hidden rows and columns when rebuilding a missing CSV and propagates non-not_found read errors', async () => {
    const base = await realpath(await tempFolder('kettu-project-files-csv-rebuild-'))
    const project = path.join(base, 'project')
    await mkdir(project)
    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })
    const initial = 'label,secret,note\nkeep,hidden,a\nend,shown,b\n'
    const file = path.join(project, 'data.csv')
    await writeFile(file, initial)
    const { book } = readCsvWorkbook(initial, 'data')
    book.sheets[0]!.hiddenRows = ['2']
    book.sheets[0]!.hiddenColumns = ['B']
    let head = 1
    let failRead: Error | null = null
    const store = new ArtifactProjectFiles({
      userDataPath: base,
      log: () => {},
      read: async (_id, version) =>
        ({
          artifact: { id: ID, project, title: 'Data', head },
          version: { version: version ?? head },
          files: [{ path: 'workbook.json' }],
          type: { name: 'sheet', format: 1 },
        }) as unknown as FoundVersion,
      markdown: async () => [],
      office: (found, format, disk) => {
        const artifactStore = {
          bytes: async () => Buffer.from(workbookText(book)),
        } as unknown as ArtifactStore
        return savedVersion(artifactStore, found, format, disk)
      },
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      bytes: async (root, relative) => {
        if (failRead) throw failRead
        return files.fileBytes(root, relative, 1_000_000)
      },
      lost: async () => [],
      scratch: () => false,
      changed: () => {},
    })

    await store.link(
      ID,
      'data.csv',
      true,
      await files.fileStamp(project, 'data.csv'),
      csvShapeOf(Buffer.from(initial)),
    )
    // Normal write-back keeps hidden rows and columns.
    head = 2
    await store.versioned(ID, 2)
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe(initial)

    // Rebuilding after the file is deleted keeps hidden rows, hidden columns, and CSV shape.
    await rm(file)
    await expect(store.saveBack({ id: ID, version: 2 })).rejects.toMatchObject({ code: 'conflict' })
    await store.saveBack({ id: ID, version: 2, replace: true })
    expect(await readFile(file, 'utf8')).toBe(initial)

    // Rebuilding also preserves a UTF-8 BOM + CRLF shape when the original CSV had one.
    const bomCrlf = `\uFEFF${initial.replace(/\n/g, '\r\n')}`
    await store.link(ID, 'bom.csv', false, null, csvShapeOf(Buffer.from(bomCrlf)))
    await store.saveBack({ id: ID, version: 2, replace: true })
    expect(await readFile(path.join(project, 'bom.csv'), 'utf8')).toBe(bomCrlf)
    await store.link(
      ID,
      'data.csv',
      true,
      await files.fileStamp(project, 'data.csv'),
      csvShapeOf(Buffer.from(initial)),
    )

    // A non-not_found read error (e.g. EIO) must propagate instead of rebuilding over the file.
    const ioError = Object.assign(new Error('input/output error'), { code: 'EIO' })
    failRead = ioError
    await expect(store.saveBack({ id: ID, version: 2 })).rejects.toThrow('input/output error')
    expect(await readFile(file, 'utf8')).toBe(initial)

    // Even when a sync write hits EIO, the file stays untouched and is not silently rewritten.
    book.sheets[0]!.cells.A3 = 'changed'
    head = 3
    await store.versioned(ID, 3)
    await store.flush()
    expect(await readFile(file, 'utf8')).toBe(initial)

    // HostError with a non-not_found code also propagates.
    failRead = new HostError('invalid_params', 'too large')
    await expect(store.saveBack({ id: ID, version: 3 })).rejects.toMatchObject({
      code: 'invalid_params',
    })
    expect(await readFile(file, 'utf8')).toBe(initial)
  })
})
