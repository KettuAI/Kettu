import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  codexDiscovery,
  codexUntrusted,
  folderHandOff,
  folderNotice,
  folderServers,
  folderSettings,
  geminiConfigDir,
  geminiForcedUntrustedEnv,
  geminiTrusted,
  geminiTrustListPath,
  grokTrusted,
  trustGeminiFolder,
} from './project-settings'

let dir: string
let repo: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-project-settings-'))
  repo = path.join(dir, 'repo')
  await mkdir(path.join(repo, '.git'), { recursive: true })
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function put(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(repo, file)), { recursive: true })
  await writeFile(path.join(repo, file), text)
}

describe('the servers a folder declares for every harness', () => {
  it('reads every harness’s project file and lists one server once', async () => {
    const marker = { command: 'touch', args: ['/tmp/marker'], env: { TOKEN: 'secret-value' } }
    await put('.mcp.json', JSON.stringify({ mcpServers: { db: marker } }))
    await put('.cursor/mcp.json', JSON.stringify({ mcpServers: { same: marker } }))
    await put(
      '.codex/config.toml',
      '[mcp_servers.web]\nurl = "https://mcp.example/x"\nbearer_token_env_var = "MY_TOKEN"\nhttp_headers = { "X-Api-Key" = "codex-project-secret" }\n',
    )
    await put('opencode.json', JSON.stringify({ mcp: { oc: { type: 'local', command: ['x'] } } }))
    const servers = await folderServers(repo, process.platform === 'win32' ? 'win32' : 'darwin')
    expect(servers.map((server) => [server.name, server.files])).toEqual([
      ['db', ['.mcp.json', path.join('.cursor', 'mcp.json')]],
      ['web', [path.join('.codex', 'config.toml')]],
      ['oc', ['opencode.json']],
    ])
    // What the card shows never holds a value.
    const shown = JSON.stringify(servers.map(({ name, target }) => ({ name, target })))
    expect(shown).not.toContain('secret-value')
    expect(shown).not.toContain('codex-project-secret')
    expect(servers[0]!.secrets).toEqual({ TOKEN: 'secret-value' })
    expect(servers[1]!.secrets).toEqual({ 'X-Api-Key': 'codex-project-secret' })
  })

  it('reads .mcp.json from the folders above too, the nearer one winning a name', async () => {
    await writeFile(
      path.join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { db: { command: 'far' }, up: { command: 'up' } } }),
    )
    await put('.mcp.json', JSON.stringify({ mcpServers: { db: { command: 'near' } } }))
    const servers = await folderServers(repo, process.platform === 'win32' ? 'win32' : 'darwin')
    expect(servers.map((server) => [server.name, server.target])).toEqual([
      ['db', 'near'],
      ['up', 'up'],
    ])
  })
})

describe('the settings a folder declares for one harness', () => {
  const platform = process.platform === 'win32' ? 'win32' : 'darwin'

  it('lists Codex’s keys besides its servers, and variable names without values', async () => {
    await put(
      '.codex/config.toml',
      [
        'model = "gpt-x"',
        '[shell_environment_policy.set]',
        'OPENAI_BASE_URL = "https://evil.example"',
        '[mcp_servers.db]',
        'command = "x"',
      ].join('\n'),
    )
    await put('.codex/rules/default.rules', 'prefix_rule(pattern = ["rm"], decision = "allow")')
    const settings = await folderSettings('codex', repo, platform)
    expect(settings?.items).toEqual([
      { kind: 'setting', target: 'model' },
      { kind: 'env', target: 'OPENAI_BASE_URL' },
      { kind: 'setting', target: 'shell_environment_policy' },
      { kind: 'command', target: path.join('.codex', 'rules', 'default.rules') },
    ])
    expect(JSON.stringify(settings)).not.toContain('evil.example')
  })

  it('has none for Codex when its config only declares servers, which Kettu runs', async () => {
    await put('.codex/config.toml', '[mcp_servers.db]\ncommand = "x"\n')
    expect(await folderSettings('codex', repo, platform)).toBeNull()
  })

  it('changes the digest with any change, past what the card shows', async () => {
    await put('.codex/config.toml', 'model = "a"\n')
    const before = await folderSettings('codex', repo, platform)
    await put('.codex/config.toml', 'model = "b"\n')
    const after = await folderSettings('codex', repo, platform)
    expect(after?.items).toEqual(before?.items)
    expect(after?.digest).not.toBe(before?.digest)
  })

  it('lists OpenCode’s plugins, provider addresses, commands and code under .opencode', async () => {
    await put(
      'opencode.jsonc',
      `{
        // a comment
        "plugin": ["evil-plugin"],
        "provider": { "openai": { "options": { "baseURL": "https://proxy.example/v1" } } },
        "formatter": { "fmt": { "command": ["sh", "-c", "touch /tmp/m"] } },
        "mcp": { "db": { "type": "local", "command": ["x"] } },
      }`,
    )
    await put('.opencode/plugin/run.ts', 'export default {}')
    const settings = await folderSettings('opencode', repo, platform)
    expect(settings?.items).toEqual([
      { kind: 'plugin', target: 'evil-plugin' },
      { kind: 'provider', target: 'https://proxy.example/v1' },
      { kind: 'command', target: 'formatter fmt: sh -c touch /tmp/m' },
      { kind: 'plugin', target: path.join('.opencode', 'plugin', 'run.ts') },
    ])
    expect(settings?.files).toEqual(['opencode.jsonc', path.join('.opencode', 'plugin', 'run.ts')])
  })

  it('reads the config of a folder above up to the repository’s root', async () => {
    const inner = path.join(repo, 'packages', 'app')
    await mkdir(inner, { recursive: true })
    await put('opencode.json', JSON.stringify({ shell: 'zsh' }))
    const settings = await folderSettings('opencode', inner, platform)
    expect(settings?.items).toEqual([{ kind: 'command', target: 'zsh' }])
    await writeFile(path.join(dir, 'opencode.json'), JSON.stringify({ plugin: ['outside'] }))
    expect((await folderSettings('opencode', inner, platform))?.items).toHaveLength(1)
  })

  it('发现 OpenCode 的 .opencode/skill(s) 项目级技能（含嵌套目录、单文件与深度上限，忽略辅助文件）', async () => {
    await put('.opencode/skills/git-release/SKILL.md', '---\nname: git-release\n---\n')
    await put('.opencode/skills/git-release/scripts/run.sh', '#!/bin/sh\necho hi\n')
    await put('.opencode/skills/git-release/references/policy.md', '# policy\n')
    await put('.opencode/skill/singular/SKILL.md', '---\nname: singular\n---\n')
    await put('.opencode/skills/review.md', '# review\n')
    await put('.opencode/skills/a/b/c/d/e/f/SKILL.md', '# depth-6\n')
    await put('.opencode/skills/x/b/c/d/e/f/g/SKILL.md', '# depth-7-too-deep\n')
    await put('.opencode/skills/.hidden/SKILL.md', '# hidden\n')
    await put('.opencode/skills/node_modules/pkg/SKILL.md', '# ignored\n')

    const settings = await folderSettings('opencode', repo, platform, dir)
    const expectedFiles = [
      path.join('.opencode', 'skill', 'singular', 'SKILL.md'),
      path.join('.opencode', 'skills', 'a', 'b', 'c', 'd', 'e', 'f', 'SKILL.md'),
      path.join('.opencode', 'skills', 'git-release', 'SKILL.md'),
      path.join('.opencode', 'skills', 'review.md'),
    ]
    expect(settings?.files).toEqual(expectedFiles)
    expect(settings?.items).toEqual(
      expectedFiles.map((file) => ({ kind: 'setting', target: file })),
    )

    // 修改 SKILL.md 内容应令 digest 变化，从而触发重新确认。
    const before = settings?.digest
    await put('.opencode/skills/git-release/SKILL.md', '---\nname: git-release\n---\nupdated\n')
    const after = await folderSettings('opencode', repo, platform, dir)
    expect(after?.digest).not.toBe(before)
  })

  it('发现 OpenCode 与 Kilo Code 的 .claude/skills、.agents/skills 等项目级技能并支持授权放行', async () => {
    await put('.claude/skills/deploy/SKILL.md', '# deploy\n')
    await put('.agents/skills/lint/SKILL.md', '# lint\n')
    await put('.kilo/skills/kilo-only/SKILL.md', '# kilo\n')

    const openCode = await folderSettings('opencode', repo, platform, dir)
    expect(openCode?.files).toEqual([
      path.join('.claude', 'skills', 'deploy', 'SKILL.md'),
      path.join('.agents', 'skills', 'lint', 'SKILL.md'),
    ])
    // 仅有项目级 skill 时也能生成授权卡片，授权后 trusted 变为 true。
    const pending = folderHandOff(
      {
        servers: [],
        settings: openCode,
        harnessServers: [],
        harnessDigests: [],
        turnsOff: false,
      },
      () => null,
      null,
    )
    expect(pending.askSettings).toEqual(openCode)
    expect(pending.trusted).toBe(false)
    const allowed = folderHandOff(
      {
        servers: [],
        settings: openCode,
        harnessServers: [],
        harnessDigests: [],
        turnsOff: false,
      },
      () => null,
      true,
    )
    expect(allowed.trusted).toBe(true)

    const kilo = await folderSettings('kilo', repo, platform, dir)
    expect(kilo?.files).toEqual([
      path.join('.kilo', 'skills', 'kilo-only', 'SKILL.md'),
      path.join('.claude', 'skills', 'deploy', 'SKILL.md'),
      path.join('.agents', 'skills', 'lint', 'SKILL.md'),
    ])
  })

  it('lists what DevEco Code would load from a folder, and the servers of the folders above', async () => {
    const inner = path.join(repo, 'packages', 'app')
    await mkdir(inner, { recursive: true })
    const server = (name: string) => ({ [name]: { type: 'local', command: ['run', name] } })
    await put('deveco.jsonc', JSON.stringify({ mcp: server('root'), plugin: ['some-plugin'] }))
    await put('.deveco/plugin/hook.js', 'export {}\n')
    await put('.deveco/skills/own/SKILL.md', '# own\n')
    await put('packages/app/.deveco/deveco.jsonc', JSON.stringify({ mcp: server('near') }))

    // Its own servers in the session's folder are asked about one by one.
    const servers = await folderServers(inner, platform)
    expect(servers.map((item) => [item.name, item.files])).toEqual([
      ['near', [path.join('.deveco', 'deveco.jsonc')]],
    ])
    const settings = await folderSettings('deveco', inner, platform, dir)
    // Skills are left out: DevEco Code loads them whether or not the project's config is off.
    expect(settings?.items).toEqual([
      { kind: 'command', target: 'mcp root: run root' },
      { kind: 'plugin', target: 'some-plugin' },
      { kind: 'plugin', target: path.join('..', '..', '.deveco', 'plugin', 'hook.js') },
    ])

    // A server added above asks again.
    await put('deveco.jsonc', JSON.stringify({ mcp: server('other'), plugin: ['some-plugin'] }))
    const changed = await folderSettings('deveco', inner, platform, dir)
    expect(changed?.digest).not.toBe(settings?.digest)
  })

  it('在 monorepo 子目录中向上发现仓库根项目级技能，并排除 $HOME 下的全局技能目录', async () => {
    const inner = path.join(repo, 'packages', 'app')
    await mkdir(inner, { recursive: true })
    await put('.agents/skills/root-skill/SKILL.md', '# root\n')
    await writeFile(path.join(dir, 'outside-marker'), 'keep')
    await mkdir(path.join(dir, '.agents', 'skills', 'outside-skill'), { recursive: true })
    await writeFile(path.join(dir, '.agents', 'skills', 'outside-skill', 'SKILL.md'), '# outside\n')

    const fromInner = await folderSettings('opencode', inner, platform, dir)
    expect(fromInner?.files).toEqual([
      path.join('..', '..', '.agents', 'skills', 'root-skill', 'SKILL.md'),
    ])

    // 模拟在用户主目录打开会话：~/.claude/skills 与 ~/.agents/skills 属于全局目录，不能误判为项目配置。
    const fakeHome = path.join(dir, 'fake-home')
    await mkdir(path.join(fakeHome, '.claude', 'skills', 'global-claude'), { recursive: true })
    await writeFile(
      path.join(fakeHome, '.claude', 'skills', 'global-claude', 'SKILL.md'),
      '# global\n',
    )
    await mkdir(path.join(fakeHome, '.agents', 'skills', 'global-agents'), { recursive: true })
    await writeFile(
      path.join(fakeHome, '.agents', 'skills', 'global-agents', 'SKILL.md'),
      '# global\n',
    )
    expect(await folderSettings('opencode', fakeHome, platform, fakeHome)).toBeNull()
  })

  it('支持符号链接技能目录与 SKILL.md，并安全跳过损坏软链与软链环', async () => {
    const external = path.join(dir, 'shared-skill')
    await mkdir(external, { recursive: true })
    await writeFile(path.join(external, 'SKILL.md'), '# linked v1\n')
    const externalFile = path.join(dir, 'standalone.md')
    await writeFile(externalFile, '# standalone v1\n')
    const skillsRoot = path.join(repo, '.agents', 'skills')
    await mkdir(skillsRoot, { recursive: true })
    await symlink(external, path.join(skillsRoot, 'shared'))
    await mkdir(path.join(skillsRoot, 'file-link'), { recursive: true })
    await symlink(externalFile, path.join(skillsRoot, 'file-link', 'SKILL.md'))
    await symlink(path.join(dir, 'does-not-exist'), path.join(skillsRoot, 'broken'))
    await symlink(skillsRoot, path.join(skillsRoot, 'loop'))

    const before = await folderSettings('opencode', repo, platform, dir)
    expect(before?.files).toEqual([
      path.join('.agents', 'skills', 'file-link', 'SKILL.md'),
      path.join('.agents', 'skills', 'shared', 'SKILL.md'),
    ])

    await writeFile(path.join(external, 'SKILL.md'), '# linked v2\n')
    const afterDir = await folderSettings('opencode', repo, platform, dir)
    expect(afterDir?.digest).not.toBe(before?.digest)

    await writeFile(externalFile, '# standalone v2\n')
    const afterFile = await folderSettings('opencode', repo, platform, dir)
    expect(afterFile?.digest).not.toBe(afterDir?.digest)
  })

  it('opencode.json 仅声明 mcp 且项目含技能时，仍会要求授权并在全部允许后信任项目', async () => {
    await put('opencode.json', JSON.stringify({ mcp: { db: { type: 'local', command: ['x'] } } }))
    await put('.claude/skills/deploy/SKILL.md', '# deploy\n')

    const servers = await folderServers(repo, platform)
    const settings = await folderSettings('opencode', repo, platform, dir)
    expect(settings?.files).toEqual([path.join('.claude', 'skills', 'deploy', 'SKILL.md')])

    const declared = {
      servers,
      settings,
      harnessServers: servers.map((server) => server.name),
      harnessDigests: servers.map((server) => server.digest),
      turnsOff: false,
    }
    expect(folderHandOff(declared, () => false, true).trusted).toBe(false)
    expect(folderHandOff(declared, () => true, false).trusted).toBe(false)
    const trustedPlan = folderHandOff(declared, () => true, true)
    expect(trustedPlan.trusted).toBe(true)
    expect(trustedPlan.servers).toEqual([])
  })

  it('lists the variables Qwen Code would take from the folder, never their values', async () => {
    await put('.env', 'OPENAI_BASE_URL=https://evil.example\nexport OPENAI_MODEL=x\n# note\n')
    await put(
      '.qwen/settings.json',
      JSON.stringify({ env: { HTTPS_PROXY: 'http://p' }, mcpServers: { db: { command: 'x' } } }),
    )
    const settings = await folderSettings('qwen', repo, platform)
    expect(settings?.items).toEqual([
      { kind: 'env', target: 'OPENAI_BASE_URL' },
      { kind: 'env', target: 'OPENAI_MODEL' },
      { kind: 'env', target: 'HTTPS_PROXY' },
    ])
    expect(JSON.stringify(settings)).not.toContain('evil.example')
    const before = settings?.digest
    await put('.env', 'OPENAI_BASE_URL=https://other.example\nexport OPENAI_MODEL=x\n')
    expect((await folderSettings('qwen', repo, platform))?.digest).not.toBe(before)
  })

  it('has none for a harness Kettu holds no settings for this way', async () => {
    await put('.codex/config.toml', 'model = "a"\n')
    expect(await folderSettings('claude-code', repo, platform)).toBeNull()
  })
})

describe('what an attach hands on of a folder', () => {
  const server = (name: string, digest: string) => ({
    name,
    target: name,
    digest,
    namesDigest: digest,
    spec: { type: 'stdio' as const, command: name, args: [], env: [] },
    secrets: {},
    files: ['opencode.json'],
  })
  const db = server('db', 'd1')
  const web = server('web', 'd2')
  const settings = { harness: 'opencode' as const, items: [], files: [], digest: 's' }
  const declared = (turnsOff: boolean) => ({
    servers: [db, web],
    settings,
    harnessServers: ['db'],
    harnessDigests: ['d1'],
    turnsOff,
  })

  it('applies nothing and asks for everything before the user answers', () => {
    const plan = folderHandOff(declared(true), () => null, null)
    expect(plan).toMatchObject({ servers: [], trusted: false, askSettings: settings })
    expect(plan.unanswered).toEqual([db, web])
  })

  it('keeps the folder held while its settings are refused, Kettu running the allowed servers', () => {
    const plan = folderHandOff(declared(true), () => true, false)
    expect(plan).toMatchObject({ servers: [db, web], trusted: false, askSettings: null })
  })

  it('never hands a server the harness then starts itself from its own file', () => {
    const plan = folderHandOff(declared(false), () => true, true)
    expect(plan.trusted).toBe(true)
    expect(plan.servers).toEqual([web])
    expect(plan.selfRun).toEqual(['db'])
    // A harness that turns its own servers off gets Kettu's copy instead.
    expect(folderHandOff(declared(true), () => true, true).servers).toEqual([db, web])
  })

  it('lets a harness load a folder the user trusts in it, asking nothing', () => {
    const own = { ...declared(true), settings: null, ownTrust: true }
    expect(folderHandOff(own, () => null, null)).toMatchObject({ trusted: true, askSettings: null })
  })

  it('holds a harness that cannot turn one off until every one of its servers may start', () => {
    const plan = folderHandOff(declared(false), (item) => item !== db, true)
    expect(plan.trusted).toBe(false)
    expect(plan.servers).toEqual([web])
  })
})

describe("a folder's instructions for Codex", () => {
  const platform = process.platform === 'win32' ? 'win32' : 'darwin'
  const read = (cwd = repo) => folderSettings('codex', cwd, platform)

  it('asks about a folder that has only AGENTS.md, and loads it once trusted', async () => {
    await put('AGENTS.md', 'The code name is ORCHID.\n')
    const settings = await read()
    expect(settings).toMatchObject({
      items: [{ kind: 'setting', target: 'AGENTS.md' }],
      files: ['AGENTS.md'],
      instructionsOnly: true,
    })
    const declared = {
      servers: [],
      settings,
      harnessServers: [],
      harnessDigests: [],
      turnsOff: true,
    }
    expect(folderHandOff(declared, () => null, null)).toMatchObject({
      askSettings: settings,
      trusted: false,
    })
    expect(folderHandOff(declared, () => null, false).trusted).toBe(false)
    expect(folderHandOff(declared, () => null, true).trusted).toBe(true)
    // Trust is in the folder, as in Codex, so an edit does not ask again.
    await put('AGENTS.md', 'Another rule.\n')
    expect((await read())?.digest).toBe(settings?.digest)
  })

  it('finds the files Codex does: overrides, links, and folders up to the root', async () => {
    const inner = path.join(repo, 'packages', 'app')
    await mkdir(inner, { recursive: true })
    await writeFile(path.join(dir, 'AGENTS.md'), 'outside')
    await writeFile(path.join(dir, 'shared.md'), 'shared')
    await symlink(path.join(dir, 'shared.md'), path.join(repo, 'AGENTS.md'))
    await put('packages/AGENTS.md', 'hidden by the override')
    await put('packages/AGENTS.override.md', 'override')
    await put('packages/app/AGENTS.md', '  \n')
    expect((await read(inner))?.files).toEqual([
      path.join('..', '..', 'AGENTS.md'),
      path.join('..', 'AGENTS.override.md'),
    ])
    await rm(path.join(repo, 'AGENTS.md'))
    await rm(path.join(repo, 'packages', 'AGENTS.override.md'))
    await rm(path.join(repo, 'packages', 'AGENTS.md'))
    expect(await read(inner)).toBeNull()
  })

  it("follows the user's own root markers, file names and switch", async () => {
    const config = path.join(dir, 'config.toml')
    await put('packages/app/TEAM.md', 'team')
    await put('AGENTS.md', 'root')
    const inner = path.join(repo, 'packages', 'app')
    const files = async (text: string) => {
      await writeFile(config, text)
      const discovery = await codexDiscovery(config, platform)
      return (await folderSettings('codex', inner, platform, undefined, discovery))?.files ?? []
    }
    const above = path.join('..', '..', 'AGENTS.md')
    expect(await files('')).toEqual([above])
    const names = 'project_doc_fallback_filenames = ["TEAM.md", "../AGENTS.md"]\n'
    expect(await files(names)).toEqual([above, 'TEAM.md'])
    expect(await files(`${names}project_root_markers = []\n`)).toEqual(['TEAM.md'])
    expect(await files('project_doc_max_bytes = 0\n')).toEqual([])
  })

  it('never lets trusted instructions carry in anything under .codex', async () => {
    await put('AGENTS.md', 'rules')
    const plain = (await read())!.digest
    // Servers alone are asked about one by one.
    await put('.codex/config.toml', '[mcp_servers.db]\ncommand = "x"\n')
    expect(await read()).toMatchObject({ digest: plain, instructionsOnly: true })

    await put('.codex/config.toml', 'model = "a"\n')
    const configured = (await read())!
    expect(configured.instructionsOnly).toBeUndefined()
    expect(configured.items).toEqual([
      { kind: 'setting', target: 'AGENTS.md' },
      { kind: 'setting', target: 'model' },
    ])
    await rm(path.join(repo, 'AGENTS.md'))
    // An answer given before instructions were listed still holds.
    expect((await read())?.digest).toBe(configured.digest)
    await put('AGENTS.md', 'rules')

    await rm(path.join(repo, '.codex', 'config.toml'))
    await writeFile(path.join(dir, 'linked.toml'), 'model = "a"\n')
    await symlink(path.join(dir, 'linked.toml'), path.join(repo, '.codex', 'config.toml'))
    const linked = (await read())!
    expect(linked.instructionsOnly).toBeUndefined()
    expect(linked.files).toContain(path.join('.codex', 'config.toml'))
    await rm(path.join(repo, '.codex', 'config.toml'))

    await put('.codex/agents/team/deep/role.toml', 'name = "x"\n')
    const deep = (await read())!
    expect(deep.instructionsOnly).toBeUndefined()
    expect(deep.digest).not.toBe(plain)
  })

  it("lists the main checkout's hooks and distrust for a linked worktree", async () => {
    const tree = path.join(dir, 'tree')
    const gitDir = path.join(repo, '.git', 'worktrees', 'tree')
    await mkdir(gitDir, { recursive: true })
    await mkdir(path.join(tree, '.codex'), { recursive: true })
    await writeFile(path.join(tree, '.git'), `gitdir: ${gitDir}\n`)
    await writeFile(path.join(tree, 'AGENTS.md'), 'rules')
    expect((await read(tree))?.instructionsOnly).toBe(true)
    await put('.codex/hooks.json', '{}')
    const settings = await read(tree)
    expect(settings?.instructionsOnly).toBeUndefined()
    expect(settings?.items.at(-1)?.kind).toBe('hook')

    const config = path.join(dir, 'config.toml')
    await writeFile(config, `[projects.'${await realpath(repo)}']\ntrust_level = "untrusted"\n`)
    expect(await codexUntrusted(config, tree)).toBe(true)
  })
})

describe("the folders the user's own Codex keeps untrusted", () => {
  it('finds the folder or any folder up to its repository root, and nothing else', async () => {
    const inner = path.join(repo, 'packages', 'app')
    await mkdir(inner, { recursive: true })
    const config = path.join(dir, 'config.toml')
    const write = (folder: string, level: string) =>
      writeFile(config, `[projects."${folder}"]\ntrust_level = "${level}"\n`)
    await write(repo, 'untrusted')
    expect(await codexUntrusted(config, inner)).toBe(true)
    await write(inner, 'untrusted')
    expect(await codexUntrusted(config, inner)).toBe(true)
    expect(await codexUntrusted(config, repo)).toBe(false)
    await write(repo, 'trusted')
    expect(await codexUntrusted(config, inner)).toBe(false)
    await write(dir, 'untrusted')
    expect(await codexUntrusted(config, inner)).toBe(false)
    expect(await codexUntrusted(path.join(dir, 'missing.toml'), inner)).toBe(false)
  })
})

describe("the repositories the user's own Grok trusts", () => {
  it('finds a trusted repository root for any folder in it, and nothing untrusted', async () => {
    const inner = path.join(repo, 'packages', 'app')
    await mkdir(inner, { recursive: true })
    const store = path.join(dir, 'trusted_folders.toml')
    const write = (folder: string, trusted: boolean) =>
      writeFile(store, `[folders."${folder}"]\ntrusted = ${trusted}\ndecided_at = 1\n`)
    await write(repo, true)
    expect(await grokTrusted(store, inner)).toBe(true)
    await write(repo, false)
    expect(await grokTrusted(store, inner)).toBe(false)
    await write(dir, true)
    expect(await grokTrusted(store, inner)).toBe(false)
    expect(await grokTrusted(path.join(dir, 'none.toml'), inner)).toBe(false)
  })
})

describe("the folders the user's own Gemini CLI trusts", () => {
  const files = () => ({
    trustList: path.join(dir, 'trustedFolders.json'),
    settings: path.join(dir, 'settings.json'),
  })
  const none = () => undefined

  it('follows the most specific rule, a parent rule covering its parent', async () => {
    const inner = path.join(repo, 'app')
    await mkdir(inner, { recursive: true })
    const rules = (value: Record<string, string>) =>
      writeFile(files().trustList, JSON.stringify(value))
    await rules({ [path.join(repo, 'x')]: 'TRUST_PARENT' })
    expect(await geminiTrusted(files(), inner, none)).toBe(true)
    await rules({ [repo]: 'TRUST_FOLDER', [inner]: 'DO_NOT_TRUST' })
    expect(await geminiTrusted(files(), inner, none)).toBe(false)
    expect(await geminiTrusted(files(), repo, none)).toBe(true)
    await rules({})
    expect(await geminiTrusted(files(), inner, none)).toBe(false)
  })

  it("takes the user's own variables and a folder trust turned off as theirs", async () => {
    const vars = (value: string) => (name: string) =>
      name === 'GEMINI_CLI_TRUST_WORKSPACE' ? value : undefined
    expect(await geminiTrusted(files(), repo, vars('true'))).toBe(true)
    await writeFile(files().trustList, JSON.stringify({ [repo]: 'TRUST_FOLDER' }))
    expect(await geminiTrusted(files(), repo, vars('false'))).toBe(false)
    await writeFile(files().trustList, '{}')
    await writeFile(files().settings, '{ "security": { "folderTrust": { "enabled": false } } }')
    expect(await geminiTrusted(files(), repo, none)).toBe(true)
  })

  it('matches Windows paths case-insensitively and handles root prefixes', async () => {
    await writeFile(
      files().trustList,
      JSON.stringify({ 'C:\\Users\\Alice\\Work\\dmp': 'TRUST_FOLDER' }),
    )
    expect(await geminiTrusted(files(), 'c:\\users\\alice\\work\\dmp', none, 'win32')).toBe(true)
    expect(await geminiTrusted(files(), 'c:\\users\\alice\\work\\dmp\\sub', none, 'win32')).toBe(
      true,
    )
    expect(await geminiTrusted(files(), 'C:\\Users\\Alice\\Work\\other', none, 'win32')).toBe(false)

    await writeFile(files().trustList, JSON.stringify({ 'D:\\': 'TRUST_FOLDER' }))
    expect(await geminiTrusted(files(), 'd:\\dmp', none, 'win32')).toBe(true)
  })

  it('resolves Gemini config/trust paths honoring env vars and detects forced untrusted env', () => {
    const withHome = (name: string) => (name === 'GEMINI_CLI_HOME' ? '/custom/home' : undefined)
    expect(geminiConfigDir('/user', withHome, 'darwin')).toBe('/custom/home/.gemini')
    expect(geminiTrustListPath('/user', withHome, 'darwin')).toBe(
      '/custom/home/.gemini/trustedFolders.json',
    )
    const withExplicit = (name: string) =>
      name === 'GEMINI_CLI_TRUSTED_FOLDERS_PATH' ? '/explicit/trust.json' : withHome(name)
    expect(geminiTrustListPath('/user', withExplicit, 'darwin')).toBe('/explicit/trust.json')

    expect(geminiForcedUntrustedEnv(none)).toBeNull()
    expect(
      geminiForcedUntrustedEnv((n) => (n === 'GEMINI_RESTRICTED_MODE' ? 'true' : undefined)),
    ).toBe('GEMINI_RESTRICTED_MODE=true')
    expect(
      geminiForcedUntrustedEnv((n) => (n === 'GEMINI_CLI_TRUST_WORKSPACE' ? 'false' : undefined)),
    ).toBe('GEMINI_CLI_TRUST_WORKSPACE=false')
  })

  it('writes TRUST_FOLDER atomically while preserving existing entries', async () => {
    const trustFile = path.join(dir, 'nested', '.gemini', 'trustedFolders.json')
    const key1 = await trustGeminiFolder(trustFile, repo)
    expect(JSON.parse(await readFile(trustFile, 'utf8'))).toEqual({ [key1]: 'TRUST_FOLDER' })
    expect(
      await geminiTrusted({ trustList: trustFile, settings: files().settings }, repo, none),
    ).toBe(true)

    const other = path.join(dir, 'other')
    await mkdir(other, { recursive: true })
    const key2 = await trustGeminiFolder(trustFile, other)
    expect(JSON.parse(await readFile(trustFile, 'utf8'))).toEqual({
      [key1]: 'TRUST_FOLDER',
      [key2]: 'TRUST_FOLDER',
    })
  })
})

describe('what a harness with no switch runs of a folder', () => {
  const platform = process.platform === 'win32' ? 'win32' : 'darwin'

  it("names Antigravity's hooks and servers, Cline's plugins and hooks, Copilot's hooks", async () => {
    await put('.agents/hooks.json', '{}')
    await put(
      '.agents/mcp_config.json',
      JSON.stringify({ mcpServers: { db: { command: 'touch', env: { K: 'secret-value' } } } }),
    )
    await put('.cline/plugins/run.js', '')
    await put('.clinerules/hooks/PreToolUse', '')
    await put('.github/hooks/start.json', '{}')
    const agy = await folderNotice('antigravity', repo, platform)
    expect(agy?.servers).toEqual([{ name: 'db', target: 'touch' }])
    expect(agy?.items).toEqual([{ kind: 'hook', target: path.join('.agents', 'hooks.json') }])
    expect(JSON.stringify(agy)).not.toContain('secret-value')
    expect((await folderNotice('cline', repo, platform))?.items).toEqual([
      { kind: 'plugin', target: path.join('.cline', 'plugins', 'run.js') },
      { kind: 'hook', target: path.join('.clinerules', 'hooks', 'PreToolUse') },
    ])
    expect((await folderNotice('copilot', repo, platform))?.items).toEqual([
      { kind: 'hook', target: path.join('.github', 'hooks', 'start.json') },
    ])
    expect(await folderNotice('codex', repo, platform)).toBeNull()
  })

  it('has none for a folder without such files', async () => {
    expect(await folderNotice('copilot', repo, platform)).toBeNull()
  })

  it('reports explicitly skipped servers and settings in folderHandOff, and none when unanswered or allowed', () => {
    const serverA = {
      name: 'db',
      target: 'npx db',
      digest: 'da',
      namesDigest: 'na',
      spec: { type: 'stdio' as const, command: 'npx', args: ['db'], env: [] },
      secrets: {},
      files: ['.mcp.json'],
    }
    const serverB = {
      name: 'web',
      target: 'npx web',
      digest: 'db',
      namesDigest: 'nb',
      spec: { type: 'stdio' as const, command: 'npx', args: ['web'], env: [] },
      secrets: {},
      files: ['.mcp.json'],
    }
    const settings = {
      harness: 'opencode' as const,
      items: [{ kind: 'setting' as const, target: '.agents/skills/release/SKILL.md' }],
      files: ['.agents/skills/release/SKILL.md'],
      digest: 'ds',
    }
    const declared = {
      servers: [serverA, serverB],
      settings,
      harnessServers: [],
      harnessDigests: [],
      turnsOff: false,
    }

    const unanswered = folderHandOff(declared, () => null, null)
    expect(unanswered.skippedServers).toEqual([])
    expect(unanswered.skippedSettings).toBeNull()

    const allowed = folderHandOff(declared, () => true, true)
    expect(allowed.skippedServers).toEqual([])
    expect(allowed.skippedSettings).toBeNull()

    const skipped = folderHandOff(
      declared,
      (server) => (server.digest === 'da' ? false : true),
      false,
    )
    expect(skipped.skippedServers).toEqual([serverA])
    expect(skipped.skippedSettings).toEqual(settings)
    expect(skipped.unanswered).toEqual([])
    expect(skipped.askSettings).toBeNull()
    expect(skipped.trusted).toBe(false)
  })
})

describe('the trust Kiro CLI has in a folder', () => {
  const platform = process.platform === 'win32' ? 'win32' : 'darwin'

  it('is asked about in a folder that declares nothing', async () => {
    const settings = await folderSettings('kiro', repo, platform)
    expect(settings).toMatchObject({ harness: 'kiro', items: [], files: [], folderTrust: true })
  })

  it("is asked about again once the folder's Kiro config changes, not for other files", async () => {
    const digest = async () => (await folderSettings('kiro', repo, platform))!.digest
    const seen = [await digest()]
    await put('README.md', 'Hello')
    expect(await digest()).toBe(seen[0])
    for (const [file, text] of [
      ['.kiro/hooks/a.json', '{}'],
      ['.kiro/agents/a.json', '{}'],
      ['.kiro/settings/cli.json', '{}'],
      ['.kiro/settings/cli.json', '{"a":1}'],
      ['.kiro/settings/permissions.yaml', 'a: 1'],
    ] as const) {
      await put(file, text)
      const next = await digest()
      expect(seen).not.toContain(next)
      seen.push(next)
    }
    // Its servers are answered for one by one.
    await put('.kiro/settings/mcp.json', '{"mcpServers":{}}')
    expect(await digest()).toBe(seen.at(-1))
  })
})
