import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BlockFiles, powerShellBlockLine, powerShellLiteral } from './command-block'

describe('a path in a PowerShell line', () => {
  it.each([
    ['C:\\My Apps\\a.txt', "'C:\\My Apps\\a.txt'"],
    ['C:\\项目\\a.txt', "'C:\\项目\\a.txt'"],
    ['C:\\a&b;c|d\\a.txt', "'C:\\a&b;c|d\\a.txt'"],
    ["C:\\O'Neil\\a.txt", "'C:\\O''Neil\\a.txt'"],
    ['C:\\a\u2019b\\a.txt', "'C:\\a\u2019\u2019b\\a.txt'"],
    ['C:\\$(x)\\a.txt', "'C:\\$(x)\\a.txt'"],
    ['C:\\a`b"c\\a.txt', "'C:\\a`b\"c\\a.txt'"],
  ])('%s stays one literal string', (path, literal) => {
    expect(powerShellLiteral(path)).toBe(literal)
    expect(powerShellBlockLine(path)).not.toMatch(/[\r\n]/)
  })

  it('never holds a line end', () => {
    expect(() => powerShellLiteral('C:\\a\nb')).toThrow()
  })
})

describe('the file of a block', () => {
  let folder: string
  let files: BlockFiles
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "kettu block'"))
    files = new BlockFiles(() => folder)
  })
  afterEach(() => rm(folder, { recursive: true, force: true }))

  it.each([
    ['several lines', "Write-Output 'one'\nWrite-Output 'two'"],
    ['quotes and Chinese', 'Write-Output "它说 \'好\'" `\n  "$HOME 完成"'],
    ['a function', 'function Greet($n) {\n  "Hi $n"\n}\nGreet world'],
  ])('holds %s as written, for the user only, and none of it is typed', async (_, block) => {
    const line = await files.prepare('t1', 'pwsh', block)
    const [name] = await readdir(folder)
    const path = join(folder, name!)
    expect(await readFile(path, 'utf8')).toBe(block)
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(line).toBe(powerShellBlockLine(path))
    // Read, then deleted, then run in the terminal's own scope.
    expect(line).toMatch(/^\. \(\[scriptblock\]::Create\(.*Get-Content .*; Remove-Item .*\)\)\)$/)
    await files.remove('t1')
    expect(await readdir(folder)).toEqual([])
  })

  it('is for PowerShell alone, and cmd is refused', async () => {
    expect(await files.prepare('t1', 'zsh', 'a\nb')).toBe('a\nb')
    await expect(files.prepare('t1', 'cmd', 'a\nb')).rejects.toThrow(/cmd/)
    expect(await readdir(folder)).toEqual([])
    await files.prepare('t1', 'powershell', 'a\nb')
    await files.prepare('t2', 'pwsh', 'a\nb')
    await files.removeAll()
    expect(await readdir(folder)).toEqual([])
  })
})
