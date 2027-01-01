import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { findLocalFile, readLocalFile, type FilePlace } from './local-files'
import { CHANNEL_INBOUND_FILE_MAX_BYTES } from './types'

const platform = process.platform as Platform

describe('files a Bot may send to a channel', () => {
  let root = ''
  let place: FilePlace

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-local-files-')))
    for (const folder of ['work', 'granted', 'secret', 'work-other']) {
      await mkdir(path.join(root, folder))
    }
    place = { folder: path.join(root, 'work'), granted: [path.join(root, 'granted')] }
    await writeFile(path.join(root, 'work/chart.png'), 'png')
    await writeFile(path.join(root, 'granted/report.pdf'), 'pdf')
    await writeFile(path.join(root, 'secret/id_rsa'), 'key')
    await writeFile(path.join(root, 'work-other/notes.txt'), 'notes')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const find = (given: string) => findLocalFile(given, place, platform)

  it("takes files of the session's folder and of granted folders", async () => {
    expect(await find('chart.png')).toEqual({
      path: path.join(root, 'work/chart.png'),
      name: 'chart.png',
      size: 3,
      mimeType: 'image/png',
      kind: 'image',
    })
    expect(await find(path.join(root, 'granted/report.pdf'))).toMatchObject({
      mimeType: 'application/pdf',
      kind: 'file',
    })
  })

  it.each([
    ['voice.opus', 'audio/ogg'],
    ['voice.oga', 'audio/ogg'],
    ['voice.aac', 'audio/aac'],
    ['voice.flac', 'audio/flac'],
    ['voice.weba', 'audio/webm'],
    ['voice.ogg', 'audio/ogg'],
    ['voice.mp3', 'audio/mpeg'],
    ['voice.m4a', 'audio/mp4'],
    ['voice.wav', 'audio/wav'],
    ['voice.unknown', 'application/octet-stream'],
  ])('reports the channel file type for %s', async (name, mimeType) => {
    await writeFile(path.join(place.folder, name), 'data')
    expect(await find(name)).toMatchObject({ mimeType, kind: 'file' })
  })

  it('keeps the extension and audio type when shortening a long filename', async () => {
    const name = `${'a'.repeat(200)}.opus`
    await writeFile(path.join(place.folder, name), 'data')
    expect(await find(name)).toMatchObject({
      name: `${'a'.repeat(195)}.opus`,
      mimeType: 'audio/ogg',
    })
  })

  it('refuses files elsewhere, however the path gets there', async () => {
    await symlink(path.join(root, 'secret/id_rsa'), path.join(root, 'work/link.txt'))
    await symlink(path.join(root, 'secret'), path.join(root, 'work/folder'))
    for (const given of [
      path.join(root, 'secret/id_rsa'),
      '../secret/id_rsa',
      path.join(root, 'granted/../secret/id_rsa'),
      // A folder whose name only starts like the session's.
      path.join(root, 'work-other/notes.txt'),
      'link.txt',
      'folder/id_rsa',
    ]) {
      await expect(find(given), given).rejects.toThrow('outside')
    }
  })

  it('refuses what is not a file of 1 byte to 10 MB', async () => {
    await mkdir(path.join(root, 'work/charts'))
    await writeFile(path.join(root, 'work/empty.txt'), '')
    await writeFile(path.join(root, 'work/big.bin'), 'x')
    await truncate(path.join(root, 'work/big.bin'), CHANNEL_INBOUND_FILE_MAX_BYTES + 1)
    await expect(find('gone.txt')).rejects.toThrow('not found')
    await expect(find('charts')).rejects.toThrow('not a file')
    await expect(find('empty.txt')).rejects.toThrow('empty')
    await expect(find('big.bin')).rejects.toThrow('10 MB')
    await expect(find('chart.png\0.txt')).rejects.toThrow('not a path')
  })

  it('checks a file again when it is read', async () => {
    const chart = await find('chart.png')
    const report = await find(path.join(root, 'granted/report.pdf'))
    const read = (file: typeof chart, from = place) => readLocalFile(file, from, platform)
    expect(Buffer.from((await read(chart))!).toString()).toBe('png')
    expect(await read(report)).not.toBeNull()

    // A grant taken away since, and a link put where the file or its folder was.
    expect(await read(report, { ...place, granted: [] })).toBeNull()
    await rm(chart.path)
    expect(await read(chart)).toBeNull()
    await symlink(path.join(root, 'secret/id_rsa'), chart.path)
    expect(await read(chart)).toBeNull()
    await rm(path.join(root, 'granted'), { recursive: true })
    await writeFile(path.join(root, 'secret/report.pdf'), 'other')
    await symlink(path.join(root, 'secret'), path.join(root, 'granted'))
    expect(await read(report)).toBeNull()
  })
})
