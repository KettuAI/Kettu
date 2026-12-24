import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { commitAndPushAutoFix } from '../autofix/git-ops'
import { createTaskGit } from '../workflow/git'
import { createExec, type Exec } from './exec'

const GIT_TEST_MS = 30_000
const SETUP = {
  GIT_AUTHOR_NAME: 'Setup',
  GIT_AUTHOR_EMAIL: 'setup@example.com',
  GIT_COMMITTER_NAME: 'Setup',
  GIT_COMMITTER_EMAIL: 'setup@example.com',
}
/** Git's guess from the computer's own names would hide a missing identity on some machines. */
const NO_GUESS = ['[user]', '\tuseConfigOnly = true']

let folder: string
let repo: string
let globalConfig: string

/** The environment without whatever identity and Git settings the computer running this has. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => !/^(GIT_.*|EMAIL)$/i.test(name))
  return {
    ...Object.fromEntries(kept),
    HOME: folder,
    USERPROFILE: folder,
    XDG_CONFIG_HOME: folder,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: globalConfig,
    ...extra,
  }
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, env: cleanEnv(SETUP), encoding: 'utf8' }).trim()

const execWith = (env: Record<string, string> = {}): Exec => createExec(() => cleanEnv(env)).exec

async function commitFile(name: string, content: string): Promise<void> {
  await writeFile(path.join(repo, name), content)
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', name)
}

const people = (): string => git(repo, 'log', '-1', '--format=%an <%ae>|%cn <%ce>')
const both = (who: string): string => `${who}|${who}`

beforeEach(async () => {
  folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-identity-')))
  globalConfig = path.join(folder, 'global.gitconfig')
  await writeFile(globalConfig, '')
  repo = path.join(folder, 'repo')
  await mkdir(repo)
  git(repo, 'init', '-q', '-b', 'main')
  await commitFile('base.txt', 'base\n')
  git(repo, 'checkout', '-q', '-b', 'kettu/lane')
  await commitFile('lane.txt', 'lane\n')
  git(repo, 'checkout', '-q', 'main')
})
afterEach(() => rm(folder, { recursive: true, force: true }))

describe('the identity of a commit Kettu makes', { timeout: GIT_TEST_MS }, () => {
  const kettu = 'Kettu <kettu@localhost>'
  const env = {
    GIT_AUTHOR_NAME: 'Env',
    GIT_AUTHOR_EMAIL: 'env@example.com',
    GIT_COMMITTER_NAME: 'Env',
    GIT_COMMITTER_EMAIL: 'env@example.com',
  }
  const committerOnly = {
    GIT_COMMITTER_NAME: 'Env',
    GIT_COMMITTER_EMAIL: 'env@example.com',
  }
  it.each<[string, string[], Record<string, string>, string]>([
    ['nothing is configured', NO_GUESS, {}, both(kettu)],
    [
      'only a name is configured',
      [...NO_GUESS, '\tname = Alice'],
      {},
      both('Alice <kettu@localhost>'),
    ],
    [
      'only an email is configured',
      [...NO_GUESS, '\temail = alice@example.com'],
      {},
      both('Kettu <alice@example.com>'),
    ],
    [
      'both are configured',
      [...NO_GUESS, '\tname = Alice', '\temail = alice@example.com'],
      {},
      both('Alice <alice@example.com>'),
    ],
    ['the environment gives both', NO_GUESS, env, both('Env <env@example.com>')],
    [
      'the environment gives the committer alone',
      NO_GUESS,
      committerOnly,
      `${kettu}|Env <env@example.com>`,
    ],
  ])('merges when %s, and writes no config', async (_when, config, extra, expected) => {
    const text = `${config.join('\n')}\n`
    await writeFile(globalConfig, text)
    const own = await readFile(path.join(repo, '.git', 'config'), 'utf8')

    const result = await createTaskGit(execWith(extra)).merge(repo, 'kettu/lane', 'Merge lane')

    expect(result).toEqual({ merged: true, conflicts: [], error: null })
    expect(people()).toBe(expected)
    expect(await readFile(globalConfig, 'utf8')).toBe(text)
    expect(await readFile(path.join(repo, '.git', 'config'), 'utf8')).toBe(own)
  })

  it('still tells of conflicts', async () => {
    await writeFile(globalConfig, `${NO_GUESS.join('\n')}\n`)
    await commitFile('lane.txt', 'other\n')
    const result = await createTaskGit(execWith()).merge(repo, 'kettu/lane', 'Merge lane')
    expect(result).toEqual({ merged: false, conflicts: ['lane.txt'], error: null })
  })

  it('commits and pushes an automatic fix', async () => {
    await writeFile(globalConfig, `${NO_GUESS.join('\n')}\n`)
    const origin = path.join(folder, 'origin.git')
    git(folder, 'init', '-q', '--bare', origin)
    git(repo, 'remote', 'add', 'origin', origin)
    git(repo, 'checkout', '-q', '-b', 'feature')
    git(repo, 'push', '-q', '-u', 'origin', 'feature')
    const baseSha = git(repo, 'rev-parse', 'HEAD')
    await writeFile(path.join(repo, 'fix.txt'), 'fix\n')

    await commitAndPushAutoFix({
      exec: execWith(),
      workspace: {
        workPath: repo,
        projectPath: repo,
        isolated: false,
        worktreeRecord: null,
        headBranch: 'feature',
        baseBranch: 'main',
        baseSha,
      },
      prNumber: 5,
    })

    expect(people()).toBe(both(kettu))
    expect(git(origin, 'rev-parse', 'feature')).toBe(git(repo, 'rev-parse', 'HEAD'))
  })
})
