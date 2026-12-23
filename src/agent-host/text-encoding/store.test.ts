import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempFolder } from '../testing/temp'
import { ENCODING_FILES_LIMIT, FileEncodingStore, parseFileEncodings } from './store'

const log = (): void => {}

describe('FileEncodingStore', () => {
  it('keeps a choice for its file and its project across restarts', async () => {
    const folder = await tempFolder('kettu-encodings-')
    const store = new FileEncodingStore(folder, log)
    await store.set('/p', 'src/a.cs', 'gb18030')
    expect(await store.get('/p', 'src/a.cs')).toEqual({ file: 'gb18030', project: 'gb18030' })
    expect(await store.get('/p', 'src/b.cs')).toEqual({ file: null, project: 'gb18030' })
    expect(await store.get('/other', 'src/a.cs')).toEqual({ file: null, project: null })
    await store.flush()
    const again = new FileEncodingStore(folder, log)
    expect(await again.get('/p', 'src/a.cs')).toEqual({ file: 'gb18030', project: 'gb18030' })
  })

  it('goes back to automatic for the file and the project', async () => {
    const folder = await tempFolder('kettu-encodings-')
    const store = new FileEncodingStore(folder, log)
    await store.set('/p', 'a.txt', 'big5')
    await store.set('/p', 'b.txt', null)
    expect(await store.get('/p', 'c.txt')).toEqual({ file: null, project: null })
    expect(await store.get('/p', 'a.txt')).toEqual({ file: 'big5', project: null })
    await store.set('/p', 'a.txt', null)
    expect(await store.get('/p', 'a.txt')).toEqual({ file: null, project: null })
    await store.flush()
    const kept = await readFile(path.join(folder, 'state', 'file-encodings.json'), 'utf8')
    expect(JSON.parse(kept)).toEqual({ version: 1, projects: {} })
  })

  it('keeps UTF-8 and UTF-16 for the one file they were chosen for', async () => {
    const store = new FileEncodingStore(await tempFolder('kettu-encodings-'), log)
    await store.set('/p', 'a.txt', 'utf-16le')
    await store.set('/p', 'b.txt', 'utf-8')
    expect(await store.get('/p', 'a.txt')).toEqual({ file: 'utf-16le', project: null })
    expect(await store.get('/p', 'c.txt')).toEqual({ file: null, project: null })
    await store.flush()
  })

  it('forgets a file, and keeps that a choice was insisted on (#9818)', async () => {
    const folder = await tempFolder('kettu-encodings-')
    const store = new FileEncodingStore(folder, log)
    await store.set('/p', 'a.txt', 'big5')
    await store.set('/p', 'b.txt', 'big5')
    await store.set('/p', 'b.txt', 'big5')
    await store.forget('/p', 'a.txt', 'gb18030')
    expect(await store.get('/p', 'a.txt')).toEqual({ file: 'big5', project: 'big5' })
    await store.forget('/p', 'a.txt', 'big5')
    await store.flush()
    const again = new FileEncodingStore(folder, log)
    expect(await again.get('/p', 'a.txt')).toEqual({ file: null, project: 'big5' })
    expect(await again.get('/p', 'b.txt')).toEqual({
      file: 'big5',
      project: 'big5',
      insisted: true,
    })
  })

  it('drops what does not read and the oldest files over the limit', () => {
    const files: Record<string, unknown> = { bad: { encoding: 'nope', at: 1 }, odd: 3 }
    for (let i = 0; i <= ENCODING_FILES_LIMIT; i++) files[`f${i}`] = { encoding: 'big5', at: i }
    const parsed = parseFileEncodings({ projects: { '/p': { encoding: 'x', files }, '/q': 1 } })
    if (typeof parsed === 'string') throw new Error(parsed)
    expect(Object.keys(parsed.projects)).toEqual(['/p'])
    expect(parsed.projects['/p']!.encoding).toBeNull()
    expect(Object.keys(parsed.projects['/p']!.files)).toHaveLength(ENCODING_FILES_LIMIT)
    expect(parsed.projects['/p']!.files.f0).toBeUndefined()
    expect(parseFileEncodings({ projects: [] })).toBeTypeOf('string')
  })
})
