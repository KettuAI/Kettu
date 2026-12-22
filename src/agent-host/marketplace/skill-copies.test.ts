import { mkdir, mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MarketSkill } from '@shared/marketplace'
import { THEME_PACKAGE_MAX_BYTES, THEME_PACKAGE_MAX_FILES } from '@shared/themes'
import { inspectLocalPath } from './inspect'
import { SkillCopies } from './skill-copies'
import { MarketSkillsService, skillsCatalogFile } from './skills'

const md = (name: string, body = 'Body') =>
  `---\nname: ${name}\ndescription: A skill for the tests.\n---\n\n${body}\n`

type Entry = string | Buffer | { link: string }

let root: string
let copies: string
let kept: MarketSkill[]
let service: MarketSkillsService

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-skill-zip-'))
  copies = path.join(root, 'user-data', 'marketplace', 'unpacked')
  kept = []
  service = makeService()
})

afterEach(async () => {
  await service.flush()
  await rm(root, { recursive: true, force: true })
})

function makeService(): MarketSkillsService {
  const log = () => {}
  const userDataPath = path.join(root, 'user-data')
  return new MarketSkillsService({
    userDataPath,
    file: skillsCatalogFile(userDataPath, log),
    log,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    home: root,
    settings: () => kept,
    agents: () => [],
    configFolder: () => null,
    codexSkills: () => Promise.resolve(null),
    kettu: () => Promise.reject(new Error('not used')),
    inspect: (target, keep) => inspectLocalPath(target, '1.0.0', keep),
  })
}

async function zip(name: string, files: Record<string, Entry>): Promise<string> {
  const archive = new JSZip()
  for (const [file, data] of Object.entries(files)) {
    if (typeof data === 'object' && 'link' in data) {
      archive.file(file, data.link, { unixPermissions: 0o120777 })
    } else {
      archive.file(file, data)
    }
  }
  const target = path.join(root, name)
  await writeFile(target, await archive.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }))
  return target
}

/** Puts `to` in the place of `from`, of the same length, in an archive's raw headers. */
async function renameEntry(archive: string, from: string, to: string): Promise<void> {
  const data = await readFile(archive)
  for (let at = data.indexOf(from); at !== -1; at = data.indexOf(from, at + 1)) data.write(to, at)
  await writeFile(archive, data)
}

const left = (): Promise<string[]> => readdir(copies).catch(() => [])

const stored = (skill: MarketSkill, file = 'SKILL.md') =>
  readFile(path.join(service.managedSkillDir(skill), file), 'utf8')

describe('skills in a .zip', () => {
  it('previews and installs what the check read, though the archive changed since', async () => {
    const archive = await zip('demo.zip', {
      'demo/SKILL.md': md('demo', 'Checked'),
      'demo/scripts/run.sh': '#!/bin/sh\necho checked\n',
    })
    const [item] = (await service.inspectLocal(archive)).items
    expect(item).toMatchObject({ kind: 'skill', valid: true, name: 'demo', unpackedFrom: archive })

    await zip('demo.zip', { 'demo/SKILL.md': md('demo', 'Swapped') })
    const preview = await service.previewLocalSkill(item!.localPath!)
    expect(preview).toMatchObject({ name: 'demo', unpackedFrom: archive, path: item!.localPath })
    expect(preview.skillMd).toContain('Checked')
    expect(preview.files.map((file) => file.path)).toEqual(['scripts/run.sh', 'SKILL.md'])

    const skill = await service.add({ kind: 'local', path: preview.path })
    expect(skill).toMatchObject({ name: 'demo', source: 'local', origin: archive })
    expect(await stored(skill)).toContain('Checked')
    expect(await stored(skill, 'scripts/run.sh')).toContain('checked')
    expect(await left()).toEqual([])
    await expect(service.add({ kind: 'local', path: preview.path })).rejects.toThrow(/is gone/)
  })

  it('unpacks an archive a preview names, and never installs one straight from it', async () => {
    const archive = await zip('demo.zip', { 'SKILL.md': md('demo') })
    const preview = await service.previewLocalSkill(archive)
    expect(preview).toMatchObject({ name: 'demo', unpackedFrom: archive })
    expect(preview.path).not.toBe(archive)
    await expect(service.importExternalSkill({ path: archive })).rejects.toThrow(/not a folder/)
    await expect(service.add({ kind: 'local', path: archive })).rejects.toThrow(/not a folder/)
    expect((await service.importExternalSkill({ path: preview.path })).status).toBe('imported')
    expect(await left()).toEqual([])
  })

  it('names a skill whose own name is none as it does for a folder', async () => {
    const named = await zip('mobile-design.zip', { 'SKILL.md': md('Mobile \u8bbe\u8ba1') })
    const [item] = (await service.inspectLocal(named)).items
    expect(item).toMatchObject({ valid: true, installName: 'mobile-design' })
    expect(await service.previewLocalSkill(item!.localPath!)).toMatchObject({
      name: 'mobile-design',
      displayName: 'Mobile \u8bbe\u8ba1',
    })

    const unnamed = await zip('\u6280\u80fd.zip', { 'SKILL.md': md('\u8bbe\u8ba1') })
    const preview = await service.previewLocalSkill(unnamed)
    expect(preview).toMatchObject({ name: '', needsName: true })
    await expect(service.importExternalSkill({ path: preview.path })).rejects.toThrow(/type one/)
    const res = await service.importExternalSkill({ path: preview.path, newName: 'design' })
    if (res.status !== 'imported') throw new Error('Expected the import to succeed')
    expect(res.skill).toMatchObject({ name: 'design', origin: unnamed })
    expect(await stored(res.skill)).toContain('name: design\n')
  })

  it('keeps the copy through a name conflict until the user has chosen', async () => {
    const archive = await zip('demo.zip', { 'SKILL.md': md('demo') })
    kept.push(
      await service.add({ kind: 'local', path: (await service.previewLocalSkill(archive)).path }),
    )
    const { path: folder, conflict } = await service.previewLocalSkill(archive)
    expect(conflict?.id).toBe(kept[0]!.id)
    expect((await service.importExternalSkill({ path: folder })).status).toBe('conflict')
    expect(await left()).toHaveLength(1)
    const both = await service.importExternalSkill({ path: folder, conflict: 'rename' })
    expect(both).toMatchObject({ status: 'imported', skill: { name: 'demo-2' } })
    expect(await left()).toEqual([])
  })

  it('offers each of several skills, from one copy that goes with the last', async () => {
    const archive = await zip('kit.zip', {
      'README.md': '# Kit',
      'skills/one/SKILL.md': md('one'),
      'skills/one/examples/SKILL.md': md('nested'),
      'skills/two/SKILL.md': md('two'),
      'skills/bad/SKILL.md': '---\nname: bad\n---\n',
      'node_modules/dep/SKILL.md': md('dep'),
    })
    const { items } = await service.inspectLocal(archive)
    expect(items.map((item) => [item.subpath, item.valid])).toEqual([
      ['skills/bad', false],
      ['skills/one', true],
      ['skills/two', true],
    ])
    expect(await left()).toHaveLength(1)
    const [one, two] = items.filter((item) => item.valid).map((item) => item.localPath!)
    const first = await service.add({ kind: 'local', path: one! })
    expect(first.origin).toBe(path.join(archive, 'skills', 'one'))
    expect(await left()).toHaveLength(1)
    expect((await service.add({ kind: 'local', path: two! })).name).toBe('two')
    expect(await left()).toEqual([])

    await expect(service.previewLocalSkill(archive)).rejects.toThrow(/holds 2 skills/)
    expect(await left()).toEqual([])
  })

  it('refuses what the check refuses, and leaves nothing behind', async () => {
    const big = path.join(root, 'big.zip')
    await writeFile(big, '')
    await truncate(big, THEME_PACKAGE_MAX_BYTES + 1)
    const unpacksBig = await zip('unpacks-big.zip', { 'SKILL.md': md('a') })
    const inflated = new JSZip()
    inflated.file('SKILL.md', md('a'))
    inflated.file('zeros.bin', Buffer.alloc(THEME_PACKAGE_MAX_BYTES + 1))
    await writeFile(
      unpacksBig,
      await inflated.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
    )
    const many = await zip('many.zip', {
      'SKILL.md': md('a'),
      ...Object.fromEntries(
        Array.from({ length: THEME_PACKAGE_MAX_FILES }, (_, i) => [`f/${i}`, 'x']),
      ),
    })
    const outside = await zip('outside.zip', { 'SKILL.md': md('a'), 'xx/escape.txt': 'boom' })
    await renameEntry(outside, 'xx/escape.txt', '../escape.txt')
    const linked = await zip('linked.zip', { 'SKILL.md': md('a'), notes: { link: '/etc/hosts' } })
    const clash = await zip('clash.zip', { 'SKILL.md': md('a'), notes: 'x', 'notes/b': 'x' })
    const noSkill = await zip('none.zip', { 'notes.txt': 'x' })

    for (const [archive, reason] of [
      [big, /Archive exceeds/],
      [unpacksBig, /Unpacked archive exceeds/],
      [many, /more than 500 files/],
      [outside, /unsafe path/],
      [linked, /symlink/],
      [clash, /same path/],
    ] as const) {
      await expect(service.inspectLocal(archive), archive).rejects.toThrow(reason)
      await expect(service.previewLocalSkill(archive), archive).rejects.toThrow(reason)
    }
    await expect(service.previewLocalSkill(noSkill)).rejects.toThrow(/has no SKILL\.md/)
    expect(await left()).toEqual([])
    expect(await readdir(root)).not.toContain('escape.txt')
  })

  it('removes the copy on cancel, on quit and after a crash, and only copies', async () => {
    const archive = await zip('demo.zip', { 'SKILL.md': md('demo') })
    const own = path.join(root, 'own')
    await mkdir(own)
    await writeFile(path.join(own, 'SKILL.md'), md('own'))
    for (const outside of [own, root, copies, path.join(copies, '..'), archive]) {
      await service.releaseLocal(outside)
    }
    expect(await readdir(own)).toEqual(['SKILL.md'])

    const { path: folder } = await service.previewLocalSkill(archive)
    expect(await left()).toHaveLength(1)
    await service.releaseLocal(folder)
    expect(await left()).toEqual([])
    await expect(service.previewLocalSkill(folder)).rejects.toThrow(/is gone/)

    await service.previewLocalSkill(archive)
    await service.flush()
    expect(await left()).toEqual([])

    await mkdir(path.join(copies, 'left-by-a-crash'), { recursive: true })
    service = makeService()
    await vi.waitFor(async () => expect(await left()).toEqual([]))
  })

  it('keeps the copy when the install fails, and removes one not used for a while', async () => {
    const archive = await zip('demo.zip', { 'SKILL.md': md('demo') })
    const { path: folder } = await service.previewLocalSkill(archive)
    await expect(
      service.importExternalSkill({ path: folder }, () => Promise.reject(new Error('no space'))),
    ).rejects.toThrow('no space')
    expect((await service.previewLocalSkill(folder)).name).toBe('demo')
    await service.releaseLocal(folder)

    const short = new SkillCopies(copies, () => {}, 20)
    const files = [{ path: 'SKILL.md', data: Buffer.from(md('demo')) }]
    const dir = await short.keep({ archive, name: 'demo', files, skills: [''] })
    expect(short.find(dir)?.from).toBe(archive)
    await vi.waitFor(async () => expect(await left()).toEqual([]))
    expect(() => short.find(dir)).toThrow(/is gone/)
  })
})
