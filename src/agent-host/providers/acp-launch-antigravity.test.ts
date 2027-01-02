// Antigravity on a model API: the gateway its process is given in the environment, which of the
// user's own folder the process may reach, and which providers the gateway takes as they are.

import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveProviderRoute } from '@shared/agent-providers'
import type { AcpProviderLaunchInput } from './acp-launch'
import { buildAcpProviderLaunch } from './acp-launch'
import { scopeAgyProviderLaunch } from './acp-launch-antigravity'
import { createPrivateRun, sweepPrivateRuns } from './private-run'

const KEY = 'sk-test-key-0123456789'
const ROOT_SIGN_IN = [
  'oauth_creds.json',
  'google_accounts.json',
  'jetski-standalone-oauth-token',
  'antigravity-unified-session',
]
const STORE_TOKEN = 'antigravity-oauth-token-unified'
const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-launch-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function input(overrides: Partial<AcpProviderLaunchInput> = {}): AcpProviderLaunchInput {
  return {
    harnessId: 'antigravity',
    protocol: 'gemini',
    baseUrl: 'https://gateway.example.com/v1beta',
    token: KEY,
    model: 'model-a',
    headers: {},
    modelIds: ['model-a', 'model-b', 'vendor/model-c:free', 'bad,id'],
    maxOutputTokens: null,
    contextWindow: null,
    authKind: 'bearer',
    user: { home: '/Users/me', env: {}, platform: 'darwin', configDir: null },
    ...overrides,
  }
}

function launch(overrides: Partial<AcpProviderLaunchInput> = {}) {
  const spec = buildAcpProviderLaunch(input(overrides))
  if (!spec) throw new Error('no launch')
  return spec
}

describe('the gateway of an Antigravity session', () => {
  it('names the address without the version agy adds, the models with the chosen one first, and no sign-in', () => {
    const spec = launch()

    expect(spec.env).toMatchObject({
      AGY_LLM_GATEWAY_URL: 'https://gateway.example.com',
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
      AGY_LLM_GATEWAY_MODELS: 'model-a,model-b,vendor/model-c:free',
      AGY_LLM_GATEWAY_TIER_FLASH_LITE: 'model-a',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    })
    // A key in this variable would send the requests to Google; the ACP sign-in is never asked for.
    expect(spec.env).not.toHaveProperty('GEMINI_API_KEY')
    expect(spec.acpModel).toBe('model-a')
    expect(spec.files).toBeUndefined()
  })

  it('keeps the key out of the arguments and files, and sends a Gemini key as the header its endpoint reads', () => {
    const spec = launch({ headers: { 'X-Team': 'blue' } })

    expect(JSON.parse(spec.env.AGY_LLM_GATEWAY_HEADERS!)).toEqual({
      'X-Team': 'blue',
      'x-goog-api-key': KEY,
    })
    expect(spec.env.AGY_LLM_GATEWAY_API_KEY).toBe('')
    expect(JSON.stringify([spec.args, spec.argsBefore, spec.files, spec.mirrors])).not.toContain(
      KEY,
    )
  })

  it('sends an OpenAI chat key as agy’s bearer key, or as x-api-key for a provider that reads that', () => {
    const bearer = launch({ protocol: 'chat', baseUrl: 'https://api.example.com/v1/' })
    expect(bearer.env).toMatchObject({
      AGY_LLM_GATEWAY_URL: 'https://api.example.com',
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'openai',
      AGY_LLM_GATEWAY_API_KEY: KEY,
      AGY_LLM_GATEWAY_HEADERS: '{}',
    })

    const keyed = launch({
      protocol: 'chat',
      baseUrl: 'https://api.example.com/v1',
      authKind: 'x-api-key',
    })
    expect(keyed.env.AGY_LLM_GATEWAY_API_KEY).toBe('')
    expect(JSON.parse(keyed.env.AGY_LLM_GATEWAY_HEADERS!)).toEqual({ 'x-api-key': KEY })
  })

  it('sends no key for a provider that needs none, and blanks what the shell may have set', () => {
    const spec = launch({
      protocol: 'chat',
      baseUrl: 'http://127.0.0.1:9/v1',
      token: null,
      authKind: 'none',
    })

    expect(spec.env).toMatchObject({
      AGY_LLM_GATEWAY_URL: 'http://127.0.0.1:9',
      AGY_LLM_GATEWAY_API_KEY: '',
      AGY_LLM_GATEWAY_HEADERS: '{}',
      AGY_LLM_GATEWAY_PROXY_URL: '',
      AGY_LLM_GATEWAY_CA_CERT: '',
    })
  })

  it('refuses what agy would ignore: another protocol, plain http beyond this computer, a comma in the model', () => {
    expect(() => launch({ protocol: 'anthropic' })).toThrow()
    expect(() => launch({ baseUrl: 'http://gateway.example.com/v1beta' })).toThrow()
    expect(() => launch({ model: 'a,b' })).toThrow()
  })

  it('runs on a folder of its own, given with the last --gemini-dir', () => {
    const spec = launch()

    expect(spec.args).toEqual(['--gemini-dir', '<kettu-private-dir>/gemini'])
    expect(spec.mirrors).toHaveLength(1)
    expect(spec.mirrors![0]).toMatchObject({ source: '/Users/me/.gemini', at: 'gemini' })
    const added = launch({
      user: { home: '/Users/me', env: {}, platform: 'darwin', configDir: '/agents/work' },
    })
    expect(added.mirrors![0]!.source).toBe('/agents/work/.gemini')
  })

  it('expands catalog effort variants without bare duplicates, sets tier vars to the starting variant, and keeps acpModel bare (#8546)', () => {
    const spec = launch({
      model: 'gemini-4-neon',
      modelIds: ['gemini-4-neon', 'gemini-4-carbon', 'gpt-5.2'],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      modelEfforts: {
        'gemini-4-neon': ['low', 'medium', 'high', 'xhigh', 'max'],
        'gemini-4-carbon': ['low', 'medium', 'high', 'xhigh'],
        'gpt-5.2': ['low', 'medium', 'high'],
      },
    })

    expect(spec.env.AGY_LLM_GATEWAY_MODELS).toBe(
      [
        'gemini-4-neon-medium',
        'gemini-4-neon-low',
        'gemini-4-neon-high',
        'gemini-4-neon-xhigh',
        'gemini-4-carbon-medium',
        'gemini-4-carbon-low',
        'gemini-4-carbon-high',
        'gpt-5.2',
      ].join(','),
    )
    // Tier variables use the starting effort variant so agy does not re-add the bare id alongside variants.
    expect(spec.env.AGY_LLM_GATEWAY_TIER_PRO).toBe('gemini-4-neon-medium')
    expect(spec.env.AGY_LLM_GATEWAY_TIER_FLASH).toBe('gemini-4-neon-medium')
    expect(spec.env.AGY_LLM_GATEWAY_TIER_FLASH_LITE).toBe('gemini-4-neon-medium')
    // agy groups the variants back under the bare model id in ACP configOptions.
    expect(spec.acpModel).toBe('gemini-4-neon')
  })

  it("keeps single-level, non-catalog, and literal-variant-colliding models bare and respects agy's 32-entry cap (#8546)", () => {
    // Single level cannot group into thought_level in agy; keep bare so acpModel matches.
    const single = launch({
      model: 'gemini-4-neon',
      modelIds: ['gemini-4-neon'],
      efforts: ['high'],
    })
    expect(single.env.AGY_LLM_GATEWAY_MODELS).toBe('gemini-4-neon')
    expect(single.env.AGY_LLM_GATEWAY_TIER_PRO).toBe('gemini-4-neon')
    expect(single.acpModel).toBe('gemini-4-neon')

    // Explicit literal variant as primary model must not be absorbed by expanding its bare peer.
    const literalPrimary = launch({
      model: 'gemini-4-neon-high',
      modelIds: ['gemini-4-neon-high', 'gemini-4-neon'],
      modelEfforts: {
        'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
      },
    })
    expect(literalPrimary.env.AGY_LLM_GATEWAY_MODELS).toBe('gemini-4-neon-high,gemini-4-neon')
    expect(literalPrimary.env.AGY_LLM_GATEWAY_TIER_PRO).toBe('gemini-4-neon-high')
    expect(literalPrimary.acpModel).toBe('gemini-4-neon-high')

    // 32-entry budget: primary variant group always fits; a secondary model whose variants would
    // be split across entry 32 is skipped rather than emitting a broken partial group.
    const fillers = Array.from({ length: 27 }, (_, i) => `m-${i}`)
    const capped = launch({
      model: 'gemini-4-neon',
      modelIds: ['gemini-4-neon', ...fillers, 'gemini-4-carbon', 'tail-bare'],
      efforts: ['low', 'medium', 'high', 'xhigh'],
      modelEfforts: {
        'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
        'gemini-4-carbon': ['low', 'medium', 'high'],
      },
    })
    const listed = capped.env.AGY_LLM_GATEWAY_MODELS!.split(',')
    expect(listed).toHaveLength(32)
    expect(listed.slice(0, 4)).toEqual([
      'gemini-4-neon-medium',
      'gemini-4-neon-low',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
    ])
    expect(listed.some((id) => id.startsWith('gemini-4-carbon'))).toBe(false)
    expect(listed[31]).toBe('tail-bare')
  })
})

describe('the folder of an Antigravity session on a model API', () => {
  it.each(['antigravity-cli', 'antigravity'])(
    'reopens the original session from %s when switching providers twice',
    async (store) => {
      const home = await tempDir()
      const gemini = path.join(home, '.gemini')
      const trajectory = path.join(store, 'conversations', 'saved-session.db')
      await mkdir(path.dirname(path.join(gemini, trajectory)), { recursive: true })
      await writeFile(path.join(gemini, trajectory), 'original')
      for (const existingStore of ['antigravity-cli', 'antigravity']) {
        await mkdir(path.join(gemini, existingStore), { recursive: true })
        await writeFile(path.join(gemini, existingStore, STORE_TOKEN), 'secret')
      }
      const spec = launch({
        user: { home, env: {}, platform: process.platform, configDir: null },
      })
      const root = await tempDir()
      for (const contents of ['first close', 'second close']) {
        const scoped = await scopeAgyProviderLaunch(spec, 'saved-session')
        expect(scoped.mirrors?.[0]?.source).toBe(gemini)
        const run = await createPrivateRun(root, {
          files: {},
          env: scoped.env,
          args: scoped.args ?? [],
          mirrors: scoped.mirrors,
        })
        const mirror = path.join(run.dir, 'gemini')
        expect(run.args).toEqual([
          '--gemini-dir',
          mirror,
          ...(store === 'antigravity' ? ['--app-data-dir', store] : []),
        ])
        expect(await readFile(path.join(mirror, trajectory), 'utf8')).toBe(
          contents === 'first close' ? 'original' : 'first close',
        )
        for (const existingStore of ['antigravity-cli', 'antigravity']) {
          await expect(lstat(path.join(mirror, existingStore, STORE_TOKEN))).rejects.toMatchObject({
            code: 'ENOENT',
          })
        }
        await writeFile(path.join(mirror, trajectory), contents)
        await run.remove()
      }
      expect(await readFile(path.join(gemini, trajectory), 'utf8')).toBe('second close')
    },
  )

  async function userGemini(): Promise<string> {
    const user = await tempDir()
    const cli = path.join(user, 'antigravity-cli')
    await mkdir(path.join(cli, 'conversations'), { recursive: true })
    await writeFile(path.join(cli, 'conversations', 'one.db'), 'turn')
    await writeFile(path.join(cli, 'conversation_summaries.db'), 'index')
    await mkdir(path.join(cli, 'cache'), { recursive: true })
    await writeFile(path.join(cli, 'cache', 'acp-auth-state.json'), '{"methodId":"oauth-personal"}')
    await writeFile(path.join(cli, 'antigravity-oauth-token-unified'), 'secret')
    await writeFile(path.join(cli, 'settings.json'), '{"modelProvider":"gemini"}')
    for (const file of ROOT_SIGN_IN) await writeFile(path.join(user, file), 'secret')
    await writeFile(path.join(user, 'settings.json'), '{"theme":"dark"}')
    await mkdir(path.join(user, 'plugins', 'example'), { recursive: true })
    await writeFile(path.join(user, 'plugins', 'example', 'plugin.json'), '{}')
    await mkdir(path.join(user, 'config'), { recursive: true })
    await writeFile(path.join(user, 'config', 'mcp_config.json'), '{}')
    return user
  }

  it('links the sessions and the user’s configuration, and nothing of their sign-in or auth state', async () => {
    const user = await userGemini()
    const spec = launch({
      user: { home: path.dirname(user), env: {}, platform: process.platform, configDir: null },
    })
    const root = await tempDir()
    const run = await createPrivateRun(root, {
      files: {},
      env: spec.env,
      args: spec.args ?? [],
      mirrors: [{ ...spec.mirrors![0]!, source: user }],
    })
    const gemini = path.join(
      (await readdir(root)).map((name) => path.join(root, name))[0]!,
      'gemini',
    )

    expect(run.args).toEqual(['--gemini-dir', gemini])
    expect(
      await readFile(path.join(gemini, 'antigravity-cli', 'conversations', 'one.db'), 'utf8'),
    ).toBe('turn')
    expect(await readFile(path.join(gemini, 'config', 'mcp_config.json'), 'utf8')).toBe('{}')
    expect(await readFile(path.join(gemini, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}')
    expect(await readFile(path.join(gemini, 'plugins', 'example', 'plugin.json'), 'utf8')).toBe(
      '{}',
    )
    for (const kept of [
      ['antigravity-cli', STORE_TOKEN],
      ['antigravity-cli', 'cache'],
      ['antigravity-cli', 'settings.json'],
      ...ROOT_SIGN_IN.map((file) => [file]),
    ]) {
      await expect(lstat(path.join(gemini, ...kept))).rejects.toMatchObject({ code: 'ENOENT' })
    }
    // What agy saves of its own there goes to the run's folder, and is removed with it.
    await writeFile(path.join(gemini, 'antigravity-cli', 'antigravity-oauth-token'), 'fresh')
    await mkdir(path.join(gemini, 'antigravity-cli', 'cache'), { recursive: true })
    await writeFile(path.join(gemini, 'antigravity-cli', 'cache', 'acp-auth-state.json'), '{}')
    await run.remove()
    expect(
      await readFile(path.join(user, 'antigravity-cli', 'cache', 'acp-auth-state.json'), 'utf8'),
    ).toBe('{"methodId":"oauth-personal"}')
    expect(await readdir(path.join(user, 'antigravity-cli'))).not.toContain(
      'antigravity-oauth-token',
    )
  })

  it.each(['config', 'plugins', ...ROOT_SIGN_IN])(
    'does not turn summary metadata naming %s into a session store',
    async (appDataDir) => {
      const source = await userGemini()
      const file = path.join(source, 'antigravity-cli', 'conversation_summaries.db')
      await unlink(file)
      const db = new DatabaseSync(file)
      try {
        db.exec(
          'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, app_data_dir TEXT, step_count INTEGER)',
        )
        db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(
          'saved',
          appDataDir,
          1,
        )
      } finally {
        db.close()
      }
      const spec = launch()
      const mirror = { ...spec.mirrors![0]!, source }
      const other = { ...mirror, at: 'other' }
      const launchSpec = { ...spec, mirrors: [mirror, other] }
      expect(await scopeAgyProviderLaunch(launchSpec, 'saved')).toBe(launchSpec)

      const trajectory = path.join(source, 'antigravity', 'conversations', 'saved.pb')
      await mkdir(path.dirname(trajectory), { recursive: true })
      await writeFile(trajectory, 'original')
      const scoped = await scopeAgyProviderLaunch(launchSpec, 'saved')
      expect(scoped.args).toEqual([...(spec.args ?? []), '--app-data-dir', 'antigravity'])
      expect(scoped.mirrors?.[1]).toBe(other)
    },
  )

  it('pre-creates persistent session directories on a brand-new home so first pure-provider runs keep all data after exit', async () => {
    const user = path.join(await tempDir(), 'fresh-account', '.gemini')
    const spec = launch({
      user: { home: path.dirname(user), env: {}, platform: process.platform, configDir: null },
    })
    const root = await tempDir()
    const run = await createPrivateRun(root, {
      files: {},
      env: spec.env,
      args: spec.args ?? [],
      mirrors: [{ ...spec.mirrors![0]!, source: user }],
    })
    const gemini = path.join(run.dir, 'gemini')
    const mirCli = path.join(gemini, 'antigravity-cli')
    const srcCli = path.join(user, 'antigravity-cli')

    // All persistent session subdirectories are pre-created in source and linked in the mirror.
    for (const dir of ['conversations', 'brain', 'annotations', 'implicit', 'media_cas']) {
      expect((await stat(path.join(srcCli, dir))).isDirectory()).toBe(true)
      if (process.platform !== 'win32') {
        expect((await lstat(path.join(mirCli, dir))).isSymbolicLink()).toBe(true)
      }
    }

    // Simulate agy writing a complete first session plus a WAL summary database.
    await writeFile(path.join(mirCli, 'conversations', 'ses-1.db'), 'trajectory-bytes')
    await mkdir(path.join(mirCli, 'brain', 'ses-1'), { recursive: true })
    await writeFile(path.join(mirCli, 'brain', 'ses-1', 'plan.md'), '# Plan')
    await writeFile(path.join(mirCli, 'annotations', 'ses-1.pbtxt'), 'title: "First"\n')
    await writeFile(path.join(mirCli, 'implicit', 'imp-1.pb'), 'implicit-bytes')
    await writeFile(path.join(mirCli, 'media_cas', 'obj-1'), 'media-bytes')

    const summaryDb = new DatabaseSync(path.join(mirCli, 'conversation_summaries.db'))
    try {
      summaryDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          step_count INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO conversation_summaries VALUES ('ses-1', 'First', 4);
      `)
    } finally {
      summaryDb.close()
    }

    await run.remove()

    // Every session directory entry and the summary database persist after the private run is deleted.
    expect(await readFile(path.join(srcCli, 'conversations', 'ses-1.db'), 'utf8')).toBe(
      'trajectory-bytes',
    )
    expect(await readFile(path.join(srcCli, 'brain', 'ses-1', 'plan.md'), 'utf8')).toBe('# Plan')
    expect(await readFile(path.join(srcCli, 'annotations', 'ses-1.pbtxt'), 'utf8')).toBe(
      'title: "First"\n',
    )
    expect(await readFile(path.join(srcCli, 'implicit', 'imp-1.pb'), 'utf8')).toBe('implicit-bytes')
    expect(await readFile(path.join(srcCli, 'media_cas', 'obj-1'), 'utf8')).toBe('media-bytes')

    const persisted = new DatabaseSync(path.join(srcCli, 'conversation_summaries.db'), {
      readOnly: true,
    })
    try {
      expect(persisted.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      expect(
        persisted
          .prepare('SELECT conversation_id, title, step_count FROM conversation_summaries')
          .all(),
      ).toEqual([{ conversation_id: 'ses-1', title: 'First', step_count: 4 }])
    } finally {
      persisted.close()
    }
  })

  it('avoids SQLite WAL split-brain and Windows file-symlink EPERM loss while merging concurrent writes safely', async () => {
    const user = await tempDir()
    const srcCli = path.join(user, 'antigravity-cli')
    await mkdir(path.join(srcCli, 'conversations'), { recursive: true })
    await writeFile(path.join(srcCli, 'antigravity-oauth-token-unified'), 'secret')

    const srcSummaryPath = path.join(srcCli, 'conversation_summaries.db')
    const official = new DatabaseSync(srcSummaryPath)
    try {
      official.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          step_count INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO conversation_summaries VALUES ('official-1', 'Old Title', 2);
      `)
      official.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      // Leave an uncheckpointed row in WAL while official agy stays open.
      official
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)')
        .run('official-wal', 'In WAL', 5)

      const spec = launch({
        user: { home: path.dirname(user), env: {}, platform: 'win32', configDir: null },
      })
      const root = await tempDir()
      const linkCalls: Array<{ from: string; type: string | undefined }> = []
      const run = await createPrivateRun(root, {
        files: {},
        env: spec.env,
        args: spec.args ?? [],
        platform: 'win32',
        createSymlink: async (from, to, type) => {
          linkCalls.push({ from, type })
          if (type === 'file') {
            throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
          }
          if (process.platform !== 'win32') await symlink(from, to)
        },
        mirrors: [{ ...spec.mirrors![0]!, source: user }],
      })

      // Never attempts a file symlink on conversation_summaries.db or its WAL/SHM sidecars.
      expect(
        linkCalls.some((call) => path.basename(call.from).startsWith('conversation_summaries.db')),
      ).toBe(false)
      expect(linkCalls.filter((call) => call.type === 'junction')).toHaveLength(5)

      const mirSummaryPath = path.join(
        run.dir,
        'gemini',
        'antigravity-cli',
        'conversation_summaries.db',
      )
      expect((await lstat(mirSummaryPath)).isSymbolicLink()).toBe(false)

      // Official process concurrently writes another WAL update while provider runs.
      official
        .prepare(
          'UPDATE conversation_summaries SET title = ?, step_count = ? WHERE conversation_id = ?',
        )
        .run('Concurrent Official Update', 9, 'official-1')

      // Provider sees both checkpointed and uncheckpointed rows, then adds its own row in WAL mode.
      const provider = new DatabaseSync(mirSummaryPath)
      try {
        provider.exec('PRAGMA journal_mode = WAL')
        expect(
          provider
            .prepare('SELECT conversation_id FROM conversation_summaries ORDER BY conversation_id')
            .all(),
        ).toEqual([{ conversation_id: 'official-1' }, { conversation_id: 'official-wal' }])
        provider
          .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)')
          .run('provider-1', 'From Provider', 6)
      } finally {
        provider.close()
      }

      await run.remove()

      // Official DB stays healthy and contains concurrent official writes plus merged provider rows.
      expect(official.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      expect(
        official
          .prepare(
            'SELECT conversation_id, title, step_count FROM conversation_summaries ORDER BY conversation_id',
          )
          .all(),
      ).toEqual([
        { conversation_id: 'official-1', title: 'Concurrent Official Update', step_count: 9 },
        { conversation_id: 'official-wal', title: 'In WAL', step_count: 5 },
        { conversation_id: 'provider-1', title: 'From Provider', step_count: 6 },
      ])
    } finally {
      official.close()
    }
  })

  it('recovers unsynced SQLite WAL summary rows on sweepPrivateRuns after a crashed run', async () => {
    const user = path.join(await tempDir(), 'crashed-account', '.gemini')
    const spec = launch({
      user: { home: path.dirname(user), env: {}, platform: process.platform, configDir: null },
    })
    const root = await tempDir()
    const run = await createPrivateRun(root, {
      files: {},
      env: spec.env,
      args: spec.args ?? [],
      mirrors: [{ ...spec.mirrors![0]!, source: user }],
    })
    const mirCli = path.join(run.dir, 'gemini', 'antigravity-cli')
    const srcCli = path.join(user, 'antigravity-cli')

    await writeFile(path.join(mirCli, 'conversations', 'crashed-1.db'), 'saved-trajectory')
    const mirSummary = path.join(mirCli, 'conversation_summaries.db')
    const raw = path.join(await tempDir(), 'raw.db')
    const writer = new DatabaseSync(raw)
    try {
      writer.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT ''
        );
      `)
      writer.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      writer
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?)')
        .run('crashed-1', 'Recovered')
      await writeFile(mirSummary, await readFile(raw))
      await writeFile(`${mirSummary}-wal`, await readFile(`${raw}-wal`))
      await unlink(`${mirSummary}-shm`).catch(() => {})
    } finally {
      writer.close()
    }

    // Host restarts after a crash without calling run.remove().
    await sweepPrivateRuns(root)

    expect(await readFile(path.join(srcCli, 'conversations', 'crashed-1.db'), 'utf8')).toBe(
      'saved-trajectory',
    )
    const recovered = new DatabaseSync(path.join(srcCli, 'conversation_summaries.db'), {
      readOnly: true,
    })
    try {
      expect(recovered.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      expect(
        recovered.prepare('SELECT conversation_id, title FROM conversation_summaries').all(),
      ).toEqual([{ conversation_id: 'crashed-1', title: 'Recovered' }])
    } finally {
      recovered.close()
    }
  })
})

describe('the providers Antigravity takes as they are', () => {
  const route = (endpoints: Record<string, string>, headers: Record<string, string> = {}) =>
    resolveProviderRoute('antigravity', { endpoints, headers, authKind: 'bearer' })

  it('takes a Gemini endpoint at v1beta and an OpenAI chat endpoint at /v1, with any headers', () => {
    expect(route({ gemini: 'https://g.example.com/v1beta' }, { A: 'b' })).toEqual({
      kind: 'direct',
      protocol: 'gemini',
    })
    expect(route({ chat: 'https://c.example.com/v1' }, { A: 'b' })).toEqual({
      kind: 'direct',
      protocol: 'chat',
    })
    expect(route({ chat: 'http://127.0.0.1:9/v1' })).toEqual({ kind: 'direct', protocol: 'chat' })
  })

  it('sends the rest through the bridge, which keeps their paths, auth and headers', () => {
    const cases: Record<string, string>[] = [
      { gemini: 'https://g.example.com/v1' },
      { chat: 'https://c.example.com/api/paas/v4' },
      { chat: 'http://c.example.com/v1' },
      { anthropic: 'https://a.example.com' },
      { responses: 'https://r.example.com/v1' },
    ]
    for (const endpoints of cases) {
      expect(route(endpoints).kind).toBe('convert')
    }
  })
})
