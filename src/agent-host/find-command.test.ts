import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findCommand, findCommands, folderLists, type FindCommandOptions } from './find-command'

const env = {
  Path: 'C:\\a;relative;C:\\gone;"C:\\shut";C:\\b;C:\\a',
  PATHEXT: '.COM;.EXE;.BAT;.CMD;.JS',
}

/** A Windows computer with these files; it counts the questions asked about single ones. */
function windows(...files: string[]) {
  const there = new Set(files.map((file) => file.toLowerCase()))
  const asked: string[] = []
  const options: FindCommandOptions = {
    platform: 'win32',
    env,
    isExecutable: async (file) => {
      asked.push(file)
      return there.has(file.toLowerCase())
    },
  }
  const listed: FindCommandOptions = {
    ...options,
    listFolder: async (folder) => {
      // Its files can be used, though nobody may list them.
      if (folder === 'C:\\shut') return null
      const inside = [...there].filter((file) => path.win32.dirname(file) === folder.toLowerCase())
      return new Set(inside.map((file) => path.win32.basename(file)))
    },
  }
  return { asked, options, listed }
}

async function all(command: string, options: FindCommandOptions): Promise<string[]> {
  const found: string[] = []
  for await (const file of findCommands(command, options)) found.push(file)
  return found
}

describe('looking commands up in listed folders', () => {
  it('finds what asking for each file finds, in the same order', async () => {
    const { asked, options, listed } = windows(
      'C:\\b\\codex.EXE',
      'C:\\b\\codex.cmd',
      'C:\\a\\Codex.cmd',
      'C:\\shut\\codex.exe',
      'C:\\b\\node.exe',
      'C:\\a\\longna~1.exe',
    )
    // The last is a name Windows gives a file beside its own, which no list holds.
    for (const command of ['codex', 'codex.exe', 'node', 'claude', 'longna~1']) {
      expect(await all(command, listed), command).toEqual(await all(command, options))
    }
    expect(await all('codex', listed)).toEqual([
      'C:\\a\\codex.cmd',
      'C:\\shut\\codex.exe',
      'C:\\b\\codex.exe',
    ])
    asked.length = 0
    expect(await findCommand('claude', listed)).toBeNull()
    expect(asked).toEqual(['com', 'exe', 'bat', 'cmd', 'js'].map((e) => `C:\\shut\\claude.${e}`))
  })

  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('lists a folder once, and sees what is new with new lists', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-find-command-'))
    dirs.push(dir)
    mkdirSync(path.join(dir, 'bin'))
    writeFileSync(path.join(dir, 'bin', 'Claude'), '')
    const lists = folderLists()
    expect([...(await lists(path.join(dir, 'bin')))!]).toEqual(['claude'])
    writeFileSync(path.join(dir, 'bin', 'codex'), '')
    expect((await lists(path.join(dir, 'bin')))!.has('codex')).toBe(false)
    expect((await folderLists()(path.join(dir, 'bin')))!.has('codex')).toBe(true)
    // Neither holds a command: one is not there, the other is a file.
    expect((await lists(path.join(dir, 'gone')))!.size).toBe(0)
    expect((await lists(path.join(dir, 'bin', 'codex')))!.size).toBe(0)
  })
})
