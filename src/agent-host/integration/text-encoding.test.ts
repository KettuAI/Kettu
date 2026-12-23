// A file in a legacy encoding, from its preview and its diff to its commit: what is shown is decoded
// on the host and can be chosen, and what git keeps is the file's own bytes.

import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TextEncoding } from '@shared/text-encoding'
import { createGitService } from '../git'
import { encodeAs } from '../testing/encode'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const git = (cwd: string, ...args: string[]): Buffer =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd })

const WAS = 'class A\r\n{\r\n  // 初始化数据库连接，失败时返回错误\r\n}\r\n'
const IS = WAS.replace('失败时返回错误', '超时后重新连接')

async function setup() {
  const host = await startTestHost({
    git: createGitService({ env: process.env, log: () => {} }),
  })
  hosts.push(host)
  const window = host.connect()
  const { path: project } = await window.request('projects.add', { path: host.project })
  git(project, 'init', '-q', '-b', 'main')
  for (const [key, value] of [
    ['core.autocrlf', 'false'],
    ['user.name', 'T'],
    ['user.email', 't@example.com'],
  ]) {
    git(project, 'config', key!, value!)
  }
  await writeFile(path.join(project, 'A.cs'), encodeAs(WAS, 'gb18030'))
  await writeFile(path.join(project, 'B.cs'), encodeAs(WAS, 'gb18030'))
  git(project, 'add', '-A')
  git(project, 'commit', '-qm', 'first')
  const read = (file: string) => window.request('files.read', { projectPath: project, path: file })
  const diff = (file: string, ref: string | null = null) =>
    window.request('git.fileDiff', { projectPath: project, path: file, oldPath: null, ref })
  const choose = (file: string, encoding: TextEncoding | null, repository = false) =>
    window.request('files.setEncoding', {
      projectPath: project,
      path: file,
      encoding,
      ...(repository && { repository }),
    })
  return { window, project, read, diff, choose }
}

describe('files in a legacy encoding (#6679)', () => {
  it('commits and discards their bytes as they are, however they are shown', async () => {
    const { window, project, read, diff, choose } = await setup()
    const bytes = encodeAs(IS, 'gb18030')
    await writeFile(path.join(project, 'A.cs'), bytes)
    await writeFile(path.join(project, 'B.cs'), bytes)
    // Shown in the wrong encoding on purpose: only the bytes count from here on.
    await choose('A.cs', 'big5')
    expect(await diff('A.cs')).toMatchObject({ encoding: { chosen: 'big5' } })
    expect(await read('A.cs')).toMatchObject({ encoding: { used: 'big5' } })

    await window.request('git.commitChanges', {
      projectPath: project,
      message: 'second',
      paths: ['A.cs'],
    })
    expect(git(project, 'cat-file', 'blob', 'HEAD:A.cs')).toEqual(bytes)
    expect(git(project, 'cat-file', 'blob', ':A.cs')).toEqual(bytes)
    expect(await readFile(path.join(project, 'A.cs'))).toEqual(bytes)
    expect(git(project, 'cat-file', 'blob', 'HEAD:B.cs')).toEqual(encodeAs(WAS, 'gb18030'))

    await window.request('git.discardChanges', { projectPath: project, paths: ['B.cs'] })
    expect(await readFile(path.join(project, 'B.cs'))).toEqual(encodeAs(WAS, 'gb18030'))
  })

  it('remembers a choice for the project, in the preview, the diff and the commit', async () => {
    const { project, read, diff, choose } = await setup()
    // Too little to recognize.
    await writeFile(path.join(project, 'A.cs'), encodeAs('中', 'gb18030'))
    await writeFile(path.join(project, 'C.cs'), encodeAs('文', 'gb18030'))
    git(project, 'commit', '-qam', 'second')
    const oid = git(project, 'rev-parse', 'HEAD').toString().trim()
    expect(await read('C.cs')).toMatchObject({ encoding: { used: 'utf-8', chosen: null } })

    await choose('A.cs', 'gb18030', true)
    expect(await read('A.cs')).toMatchObject({ text: '中', encoding: { chosen: 'gb18030' } })
    expect(await diff('A.cs', oid)).toMatchObject({ oldText: WAS, newText: '中' })
    expect(await read('C.cs')).toMatchObject({ text: '文', encoding: { chosen: 'gb18030' } })

    await choose('C.cs', null)
    expect(await read('C.cs')).toMatchObject({ encoding: { used: 'utf-8', chosen: null } })
    expect(await read('A.cs')).toMatchObject({ text: '中' })
    await choose('A.cs', null)
    expect(await read('A.cs')).toMatchObject({ encoding: { used: 'utf-8', chosen: null } })
  })

  it('forgets the choice of a file that got a byte order mark (#9818)', async () => {
    const { project, read, choose } = await setup()
    const file = path.join(project, 'D.txt')
    for (const encoding of ['utf-16le', 'utf-16be'] as const) {
      await writeFile(file, encodeAs('Hello\r\n', encoding))
      await choose('D.txt', encoding)
      expect(await read('D.txt')).toMatchObject({
        text: 'Hello\r\n',
        encoding: { chosen: encoding },
      })
      await writeFile(file, '\ufeffHello\r\n')
      expect(await read('D.txt')).toMatchObject({
        editable: true,
        encoding: { used: 'utf-8', chosen: null },
      })
      // Without the mark the choice would apply again if it were still kept.
      await writeFile(file, encodeAs('Hello\r\n', encoding))
      expect(await read('D.txt')).toMatchObject({ kind: 'binary', encoding: { chosen: null } })
    }
  })

  it('goes back to a choice the file no longer fits when it is made again (#9818)', async () => {
    const { project, read, diff, choose } = await setup()
    await writeFile(path.join(project, 'A.cs'), IS)
    await choose('A.cs', 'utf-8')
    expect(await read('A.cs')).toMatchObject({ encoding: { chosen: 'utf-8' } })
    await writeFile(path.join(project, 'A.cs'), encodeAs(IS, 'gb18030'))
    const passedOver = { used: 'gb18030', chosen: null, passedOver: 'utf-8' }
    expect(await read('A.cs')).toMatchObject({ text: IS, encoding: passedOver })
    expect(await diff('A.cs')).toMatchObject({ newText: IS, encoding: { passedOver: 'utf-8' } })
    await choose('A.cs', 'utf-8')
    expect(await read('A.cs')).toMatchObject({ encoding: { used: 'utf-8', chosen: 'utf-8' } })
    expect((await diff('A.cs')).encoding).toEqual({
      before: 'utf-8',
      after: 'utf-8',
      chosen: 'utf-8',
    })
  })

  it('refuses a choice for a folder that is not open', async () => {
    const { window, project } = await setup()
    await expect(
      window.request('files.setEncoding', {
        projectPath: path.dirname(project),
        path: 'a.txt',
        encoding: 'big5',
      }),
    ).rejects.toThrow()
  })
})
