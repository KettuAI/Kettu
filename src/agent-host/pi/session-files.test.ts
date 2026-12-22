// Where Kettu finds Pi's session files: by the session's id, wherever pi put the file.

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  findSessionFile,
  folderName,
  listSessionFiles,
  piFolders,
  piSessionDir,
  piSessionsDir,
  piSessionsLocation,
  type PiFolders,
} from './session-files'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function folders(): Promise<PiFolders & { root: string }> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-pi-files-')))
  dirs.push(root)
  return {
    root,
    sessions: path.join(root, 'sessions'),
    adapterMap: path.join(root, 'session-map.json'),
  }
}

async function write(dir: string, name: string, lines: unknown[]): Promise<string> {
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, name)
  await writeFile(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''))
  return file
}

const header = (id: string, cwd: string) => ({ type: 'session', version: 3, id, cwd })

describe("pi's folders", () => {
  it('names a working directory as pi does', () => {
    expect(folderName('/Users/me/my project')).toBe('--Users-me-my project--')
    expect(folderName('C:\\Users\\me\\app')).toBe('--C--Users-me-app--')
  })

  it('follows the environment, then the settings, then the agent folder', async () => {
    const { root } = await folders()
    const agent = path.join(root, 'agent')
    await mkdir(agent, { recursive: true })
    const env = { HOME: root, PI_CODING_AGENT_DIR: agent }
    expect((await piFolders(env, 'darwin')).sessions).toBe(path.join(agent, 'sessions'))
    await writeFile(path.join(agent, 'settings.json'), JSON.stringify({ sessionDir: 'kept' }))
    expect((await piFolders(env, 'darwin')).sessions).toBe(path.join(agent, 'kept'))
    const named = { ...env, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'elsewhere') }
    expect((await piFolders(named, 'darwin')).sessions).toBe(path.join(root, 'elsewhere'))
    expect((await piFolders(env, 'darwin')).adapterMap).toBe(
      path.join(root, '.pi', 'pi-acp', 'session-map.json'),
    )
    expect(piSessionsLocation(env, root, 'darwin')).toBe(path.join(agent, 'kept'))
    expect(piSessionsLocation(named, root, 'darwin')).toBe(path.join(root, 'elsewhere'))
    expect(await piSessionsDir(env, root, 'darwin')).toBe(path.join(agent, 'kept'))
    // An explicit chosen configDir overrides PI_CODING_AGENT_DIR.
    const chosen = path.join(root, 'chosen-agent')
    expect(piSessionsLocation(env, root, 'darwin', chosen)).toBe(path.join(chosen, 'sessions'))
    expect((await piFolders(env, 'darwin', root, chosen)).sessions).toBe(
      path.join(chosen, 'sessions'),
    )
  })
})

describe('finding a session file', () => {
  it('finds it in the folder of its working directory, by its name and its header', async () => {
    const at = await folders()
    const own = path.join(at.sessions, folderName('/work/app'))
    const file = await write(own, '2026-11-19T10-00-00-000Z_abc.jsonl', [
      header('abc', '/work/app'),
    ])
    // A file named for the session that starts another is not it.
    await write(own, '2026-11-19T09-00-00-000Z_abd.jsonl', [header('zzz', '/work/app')])
    expect(await findSessionFile(at, '/work/app', 'abc')).toBe(file)
    expect(await findSessionFile(at, '/work/app', 'abd')).toBeNull()
    expect(await findSessionFile(at, '/work/app', 'ab')).toBeNull()
  })

  it('finds it in another folder, as after the working directory moved', async () => {
    const at = await folders()
    const file = await write(
      path.join(at.sessions, folderName('/old/place')),
      '2026-11-01T10-00-00-000Z_moved.jsonl',
      [header('moved', '/old/place')],
    )
    expect(await findSessionFile(at, '/new/place', 'moved')).toBe(file)
    expect(await findSessionFile(at, null, 'moved')).toBe(file)
  })

  it("falls back to the adapter's map, when the file it names is the session's", async () => {
    const at = await folders()
    const file = await write(path.join(at.root, 'out'), 'kept.jsonl', [
      header('mapped', '/work/app'),
    ])
    const other = await write(path.join(at.root, 'out'), 'other.jsonl', [
      header('else', '/work/app'),
    ])
    await writeFile(
      at.adapterMap,
      JSON.stringify({
        version: 1,
        sessions: {
          mapped: { sessionId: 'mapped', cwd: '/work/app', sessionFile: file },
          wrong: { sessionFile: other },
          relative: { sessionFile: 'kept.jsonl' },
        },
      }),
    )
    expect(await findSessionFile(at, '/work/app', 'mapped')).toBe(file)
    expect(await findSessionFile(at, '/work/app', 'wrong')).toBeNull()
    expect(await findSessionFile(at, '/work/app', 'relative')).toBeNull()
    expect(await findSessionFile(at, '/work/app', 'unknown')).toBeNull()
  })
})

describe('listing the sessions of a folder', () => {
  it('lists them latest first, each titled by its name or its first prompt', async () => {
    const at = await folders()
    const own = path.join(at.sessions, folderName('/work/app'))
    const prompt = (text: string, timestamp: string) => ({
      type: 'message',
      id: 'u',
      parentId: null,
      timestamp,
      message: { role: 'user', content: [{ type: 'text', text }] },
    })
    await write(own, 'a_one.jsonl', [
      header('one', '/work/app'),
      prompt('Fix the login page', '2026-11-18T10:00:00.000Z'),
    ])
    await write(own, 'b_two.jsonl', [
      header('two', '/work/app'),
      prompt('Something long', '2026-11-19T10:00:00.000Z'),
      {
        type: 'session_info',
        id: 'n',
        parentId: 'u',
        timestamp: '2026-11-19T11:00:00.000Z',
        name: 'Named ',
      },
    ])
    // Another directory's session that ended up in the folder is not this one's.
    await write(own, 'c_three.jsonl', [header('three', '/work/other')])
    expect(await listSessionFiles(at, '/work/app')).toEqual([
      { sessionId: 'two', title: 'Named', updatedAt: '2026-11-19T11:00:00.000Z', cwd: '/work/app' },
      {
        sessionId: 'one',
        title: 'Fix the login page',
        updatedAt: '2026-11-18T10:00:00.000Z',
        cwd: '/work/app',
      },
    ])
    expect(await listSessionFiles(at, '/work/none')).toEqual([])
  })

  it('matches Windows drive-letter case, path casing, slashes, trailing slashes, and extended prefixes', async () => {
    const at = await folders()
    const lowerBucket = path.join(
      at.sessions,
      folderName('e:\\OneDrive\\AI_Learn_Projects\\langgraph'),
    )
    const prompt = (text: string, timestamp: string) => ({
      type: 'message',
      id: 'u',
      parentId: null,
      timestamp,
      message: { role: 'user', content: [{ type: 'text', text }] },
    })

    await write(lowerBucket, 'a_lower-drive.jsonl', [
      header('lower-drive', 'e:\\OneDrive\\AI_Learn_Projects\\langgraph'),
      prompt('Lowercase drive header', '2026-12-20T10:00:00.000Z'),
    ])
    await write(lowerBucket, 'b_forward-slash.jsonl', [
      header('forward-slash', 'e:/OneDrive/AI_Learn_Projects/langgraph/'),
      prompt('Forward slashes with trailing slash', '2026-12-20T11:00:00.000Z'),
    ])
    await write(lowerBucket, 'c_mixed-case.jsonl', [
      header('mixed-case', 'E:\\onedrive\\ai_learn_projects\\langgraph\\'),
      prompt('Mixed segment casing', '2026-12-20T12:00:00.000Z'),
    ])
    await write(at.sessions, 'd_extended-flat.jsonl', [
      header('extended-flat', '\\\\?\\E:\\OneDrive\\AI_Learn_Projects\\langgraph'),
      prompt('Extended-length prefix in flat dir', '2026-12-20T13:00:00.000Z'),
    ])
    // Different drive and sibling folder must stay excluded.
    await write(lowerBucket, 'e_other-drive.jsonl', [
      header('other-drive', 'D:\\OneDrive\\AI_Learn_Projects\\langgraph'),
      prompt('Wrong drive', '2026-12-20T14:00:00.000Z'),
    ])
    await write(at.sessions, 'f_other-folder.jsonl', [
      header('other-folder', 'E:\\OneDrive\\AI_Learn_Projects\\other'),
      prompt('Wrong folder', '2026-12-20T15:00:00.000Z'),
    ])

    const expectedIds = ['extended-flat', 'mixed-case', 'forward-slash', 'lower-drive']

    const upperTarget = await listSessionFiles(
      at,
      'E:\\OneDrive\\AI_Learn_Projects\\langgraph',
      null,
      'win32',
    )
    expect(upperTarget.map((session) => session.sessionId)).toEqual(expectedIds)

    const forwardTrailingTarget = await listSessionFiles(
      at,
      'E:/OneDrive/AI_Learn_Projects/langgraph/',
      null,
      'win32',
    )
    expect(forwardTrailingTarget.map((session) => session.sessionId)).toEqual(expectedIds)

    const lowerTrailingTarget = await listSessionFiles(
      at,
      'e:\\OneDrive\\AI_Learn_Projects\\langgraph\\',
      null,
      'win32',
    )
    expect(lowerTrailingTarget.map((session) => session.sessionId)).toEqual(expectedIds)

    const extendedTarget = await listSessionFiles(
      at,
      '\\\\?\\E:\\OneDrive\\AI_Learn_Projects\\langgraph',
      null,
      'win32',
    )
    expect(extendedTarget.map((session) => session.sessionId)).toEqual(expectedIds)
  })

  it('finds Windows sessions across drive-letter casing, slashes, and trailing slashes', async () => {
    const at = await folders()
    const lowerBucket = path.join(
      at.sessions,
      folderName('e:\\OneDrive\\AI_Learn_Projects\\langgraph'),
    )
    const otherBucket = path.join(at.sessions, folderName('C:\\other\\project'))
    const file = await write(lowerBucket, '2026-12-20T10-00-00-000Z_win-1.jsonl', [
      header('win-1', 'e:\\OneDrive\\AI_Learn_Projects\\langgraph'),
    ])
    // Even if another folder holds a copy of the same id, the case-matched bucket wins first.
    await write(otherBucket, '2026-12-19T10-00-00-000Z_win-1.jsonl', [
      header('win-1', 'C:\\other\\project'),
    ])

    expect(
      await findSessionFile(
        at,
        'E:\\OneDrive\\AI_Learn_Projects\\langgraph',
        'win-1',
        null,
        'win32',
      ),
    ).toBe(file)
    expect(
      await findSessionFile(at, 'E:/OneDrive/AI_Learn_Projects/langgraph/', 'win-1', null, 'win32'),
    ).toBe(file)
  })

  it('normalizes Windows separators and trailing slashes in piSessionDir', async () => {
    const env = { USERPROFILE: 'C:\\Users\\alice' }
    expect(await piSessionDir(env, 'win32', 'E:/OneDrive/AI_Learn_Projects/langgraph/')).toBe(
      'C:\\Users\\alice\\.pi\\agent\\sessions\\--E--OneDrive-AI_Learn_Projects-langgraph--',
    )
    expect(
      await piSessionDir(env, 'win32', '\\\\?\\e:\\OneDrive\\AI_Learn_Projects\\langgraph\\'),
    ).toBe('C:\\Users\\alice\\.pi\\agent\\sessions\\--e--OneDrive-AI_Learn_Projects-langgraph--')

    const { root } = await folders()
    const agent = path.join(root, 'agent')
    const posixEnv = { HOME: root, PI_CODING_AGENT_DIR: agent }
    expect(await piSessionDir(posixEnv, 'linux', '/work/app/')).toBe(
      path.posix.join(agent, 'sessions', '--work-app--'),
    )
    expect(await piSessionDir(posixEnv, 'linux', '/work/App')).toBe(
      path.posix.join(agent, 'sessions', '--work-App--'),
    )
  })

  it('keeps POSIX cwd comparison case-sensitive while normalizing trailing slashes', async () => {
    const at = await folders()
    const own = path.join(at.sessions, folderName('/work/app'))
    const prompt = (text: string, timestamp: string) => ({
      type: 'message',
      id: 'u',
      parentId: null,
      timestamp,
      message: { role: 'user', content: [{ type: 'text', text }] },
    })

    await write(own, 'a_exact.jsonl', [
      header('exact', '/work/app'),
      prompt('Exact path', '2026-12-20T10:00:00.000Z'),
    ])
    await write(own, 'b_trailing.jsonl', [
      header('trailing', '/work/app/'),
      prompt('Trailing slash', '2026-12-20T11:00:00.000Z'),
    ])
    await write(own, 'c_upper.jsonl', [
      header('upper', '/work/App'),
      prompt('Different case', '2026-12-20T12:00:00.000Z'),
    ])
    await write(at.sessions, 'd_flat-upper.jsonl', [
      header('flat-upper', '/work/App'),
      prompt('Different case in flat dir', '2026-12-20T13:00:00.000Z'),
    ])

    for (const platform of ['linux', 'darwin'] as const) {
      const listed = await listSessionFiles(at, '/work/app', null, platform)
      expect(listed.map((session) => session.sessionId)).toEqual(['trailing', 'exact'])

      const listedWithTrailing = await listSessionFiles(at, '/work/app/', null, platform)
      expect(listedWithTrailing.map((session) => session.sessionId)).toEqual(['trailing', 'exact'])

      const listedUpper = await listSessionFiles(at, '/work/App', null, platform)
      const upperIds = listedUpper.map((session) => session.sessionId)
      expect(upperIds).toContain('flat-upper')
      expect(upperIds).not.toContain('exact')
      expect(upperIds).not.toContain('trailing')
    }
  })
})
