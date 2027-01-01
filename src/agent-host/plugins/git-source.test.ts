import { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm, truncate, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createExec, type Exec } from '../git/exec'
import { t } from '../i18n'
import { pluginSource } from '../validate/marketplace'
import { pluginId } from './plugin-id'
import { readGit } from './repository'
import { sameGitTree } from '@shared/plugin-git'

const source = {
  kind: 'git',
  url: 'https://git.example.org/team/plugins.git',
  ref: 'release/v1',
  path: 'tools/review',
} as const

const deps = { appVersion: '0.3.0', log: () => {} }

describe('Git plugin addresses', () => {
  it.each([
    source.url,
    'git@forge:team/repo.git',
    'ssh://git@forge:2222/team/repo.git',
    'alice@forge:team/repo.git',
    'build@[2001:db8::1]:team/repo.git',
  ])('accepts %s and separates folders', (url) => {
    const parsed = pluginSource({ ...source, url }, 'win32')
    expect(parsed).toEqual({ ...source, url })
    expect(pluginId(parsed)).not.toBe(pluginId({ ...source, url, path: 'other' }))
  })

  it.each([
    { url: 'http://127.0.0.1/team/repo' },
    { url: 'file:///tmp/plugin' },
    { url: '--upload-pack=bad' },
    { url: 'https://token@forge/team' },
    { url: 'https://forge/team?token=x' },
    { url: 'ssh://git:secret@forge/repo' },
    { url: 'git@-option:repo' },
    { url: '-user@forge:repo' },
    { url: 'user@[:::]:repo' },
    { url: 'ssh://%2doption/repo' },
    { url: 'ext::command' },
    { ref: '--config=bad' },
    { ref: 'main:other' },
    { ref: 'a..b' },
    { ref: 'x\ny' },
    { path: '../other' },
    { path: 'dir/../other' },
    { path: 'C:/temp' },
    { path: 'a\\b' },
    { path: '/root' },
    { path: '.git/config' },
  ])('refuses unsafe input %j', (bad) => {
    expect(() => pluginSource({ ...source, ...bad }, 'linux')).toThrow()
  })
})

it('only compares non-empty Git tree ids', () => {
  expect(sameGitTree('a', 'b')).toBe(false)
  expect(sameGitTree('a:', 'b:')).toBe(false)
  expect(sameGitTree('a:tree', 'b:tree')).toBe(true)
})

it.each(['pack', 'ab'])('bounds temporary Git objects in %s and removes them', async (bucket) => {
  let folder = ''
  const exec: Exec = async (_, args, { cwd, signal }) => {
    expect(args).toContain('fetch.unpackLimit=1')
    folder = cwd!
    const dir = path.join(folder, 'objects', bucket)
    await mkdir(dir, { recursive: true })
    const pack = path.join(dir, 'tmp_pack')
    await writeFile(pack, '')
    await truncate(pack, 64 * 1024 * 1024 + 1)
    if (bucket !== 'pack') return { code: 0, failure: null, stdout: '', stderr: '', message: '' }
    if (!signal!.aborted)
      await new Promise<void>((resolve) =>
        signal!.addEventListener('abort', () => resolve(), { once: true }),
      )
    return { code: null, failure: 'killed', stdout: '', stderr: '', message: '' }
  }
  await expect(readGit(source, { ...deps, exec })).rejects.toMatchObject({
    message: t('plugins.gitSize'),
  })
  expect(existsSync(folder)).toBe(false)
})

it.each([
  ['Authentication failed', 'plugins.gitAuth'],
  ['Host key verification failed', 'plugins.gitHostKey'],
  ['repository not found', 'plugins.gitNotFound'],
] as const)('reports %s without disclosing the remote', async (error, key) => {
  const exec: Exec = async () => ({
    code: 128,
    failure: null,
    stdout: '',
    stderr: `${error} ${source.url}`,
    message: '',
  })
  await expect(readGit(source, { ...deps, exec })).rejects.toMatchObject({ message: t(key) })
})

it('reports a deleted branch when the remote has no matching refs', async () => {
  const exec: Exec = async () => ({ code: 2, failure: null, stdout: '', stderr: '', message: '' })
  await expect(readGit(source, { ...deps, exec }, 'abc:tree')).rejects.toMatchObject({
    message: t('plugins.gitNotFound'),
  })
})

it.each([0, 128])('does not replace a Git probe result with a cleanup error: %s', async (code) => {
  const warnings: string[] = []
  const probe = readGit(
    source,
    {
      ...deps,
      exec: async () => ({
        code,
        failure: null,
        stdout: `abc\trefs/heads/${source.ref}`,
        stderr: 'Authentication failed',
        message: '',
      }),
      removeDir: async (folder) => {
        await rm(folder, { recursive: true })
        throw new Error(`EBUSY ${folder}`)
      },
      log: (_, message) => warnings.push(message),
    },
    'abc:tree',
  )
  if (code) await expect(probe).rejects.toMatchObject({ message: t('plugins.gitAuth') })
  else await expect(probe).resolves.toBeNull()
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).not.toContain('kettu-plugin-')
})

it('does not consult SSH for HTTPS or report an archive failure as an invalid folder', async () => {
  let archived = false
  const exec: Exec = async (_, args, { env, cwd }) => {
    expect(args).not.toContain('config')
    expect(env?.GIT_CEILING_DIRECTORIES).toBe(path.dirname(cwd!))
    expect(env?.GIT_TERMINAL_PROMPT).toBe('0')
    if (args.includes('archive')) {
      expect(args).toContain('--git-dir=.')
      expect(env).toMatchObject({
        GIT_LFS_SKIP_SMUDGE: '1',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: 'none',
      })
      archived = true
      return { code: null, failure: 'max-buffer', stdout: '', stderr: source.url, message: '' }
    }
    if (args.includes('clone')) {
      expect(args).toContain('fetch.fsckObjects=true')
      expect(env?.GIT_ALLOW_PROTOCOL).toBe('https')
      expect(env).toMatchObject({
        GIT_CONFIG_KEY_0: `http.${source.url}.sslVerify`,
        GIT_CONFIG_VALUE_0: 'true',
      })
    }
    return {
      code: 0,
      failure: null,
      stdout: args.includes('cat-file') ? 'tree' : 'abc',
      stderr: '',
      message: '',
    }
  }
  await expect(readGit(source, { ...deps, exec })).rejects.toMatchObject({
    code: 'unavailable',
    message: t('plugins.gitUnavailable'),
  })
  expect(archived).toBe(true)
})

it.each([undefined, 'wrapper -i custom'])(
  'keeps the configured SSH command and reads CRLF refs: %s',
  async (command) => {
    const config = 'ssh -i "my key"'
    const inherited = {
      GIT_DIR: 'repo',
      GIT_WORK_TREE: 'work',
      GIT_CONFIG: 'config',
      GIT_COMMON_DIR: 'common',
      GIT_OBJECT_DIRECTORY: 'objects',
    }
    const { exec } = createExec(
      () => ({ ...inherited, GIT_SSH_COMMAND: command, GIT_SSL_NO_VERIFY: '1' }),
      {
        platform: 'linux',
        runFile: (_, args, { env, cwd }, done) => {
          expect(env.GIT_CEILING_DIRECTORIES).toBe(path.dirname(cwd!))
          for (const key of Object.keys(inherited)) expect(env[key]).toBeUndefined()
          if (args.includes('config')) {
            expect(command).toBeUndefined()
            queueMicrotask(() => done(null, config, ''))
          } else {
            expect(args).toContain('ls-remote')
            expect(args).toContain('credential.interactive=false')
            expect(args).toContain('http.sslVerify=true')
            expect(env.GIT_SSL_NO_VERIFY).toBeUndefined()
            expect(env).toMatchObject({
              GCM_INTERACTIVE: 'never',
              GIT_SSH_COMMAND: `${command ?? config} -o BatchMode=yes -o StrictHostKeyChecking=yes`,
              GIT_ALLOW_PROTOCOL: 'https:ssh',
              SSH_ASKPASS: '',
              SSH_ASKPASS_REQUIRE: 'never',
            })
            queueMicrotask(() =>
              done(null, `abc\trefs/heads/${source.ref}\r\ndef\trefs/tags/${source.ref}\r\n`, ''),
            )
          }
          return new ChildProcess()
        },
      },
    )
    expect(
      await readGit({ ...source, url: 'alice@forge:repo' }, { ...deps, exec }, 'abc:tree'),
    ).toBeNull()
  },
)
