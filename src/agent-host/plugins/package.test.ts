import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { jpeg, png } from './icon-fixture'
import { expand, serverSpec } from './mcp'
import { readPackage, readPackageFolder, safePackagePath, type PackageFile } from './package'

const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
const MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json'
const WORKFLOW = `format: 1
name: Quick fix
steps:
  - id: fix
    name: Fix
    prompt: Fix it.
    outcomes:
      - name: Done
        end: done
`

const file = (name: string, text: string | object): PackageFile => ({
  path: name,
  data: Buffer.from(typeof text === 'string' ? text : JSON.stringify(text)),
  mode: 0o644,
})
const skill = (name: string, description = 'Does it.'): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n`
const manifest = (extra: Record<string, unknown> = {}): PackageFile =>
  file('plugin.json', { $schema: SCHEMA, name: 'review-kit', version: '1.0.0', ...extra })
const read = (files: PackageFile[]) => readPackage(files, '0.3.0')

describe('a plugin package', () => {
  it('finds the skills in the immediate subfolders of skills/ alone', () => {
    const { contents } = read([
      manifest(),
      file('skills/review/SKILL.md', skill('review')),
      file('skills/review/scripts/run.sh', '#!/bin/sh\n'),
      file('skills/deep/er/SKILL.md', skill('deeper')),
      file('skills/SKILL.md', skill('top')),
      file('other/SKILL.md', skill('other')),
    ])
    expect(contents.skills).toEqual([
      { name: 'review', description: 'Does it.', path: 'skills/review' },
    ])
  })

  it('leaves out a skill that does not read, with a warning, and keeps the rest', () => {
    const { contents } = read([
      manifest(),
      file('skills/bad/SKILL.md', '---\nname: Bad Name\ndescription: x\n---\n'),
      file('skills/none/SKILL.md', '---\nname: none\n---\n'),
      file('skills/twin/SKILL.md', skill('review')),
      file('skills/review/SKILL.md', skill('review')),
    ])
    expect(contents.skills.map((item) => item.name)).toEqual(['review'])
    expect(contents.warnings).toHaveLength(3)
  })

  it('reads the servers of mcp.json, each with its type and what it runs', () => {
    const { contents, servers } = read([
      manifest(),
      file('bin/server', '#!/bin/sh\n'),
      file('mcp.json', {
        $schema: MCP_SCHEMA,
        mcpServers: {
          local: {
            type: 'stdio',
            command: './bin/server',
            args: ['--data', '${PLUGIN_DATA}/db'],
            env: { CONFIG: '${PLUGIN_ROOT}/config.json' },
          },
          api: { type: 'streamable-http', url: 'https://deploy.example.com/mcp' },
          old: { type: 'sse', url: 'http://localhost:9000/sse', headers: { 'X-Tenant': 'a' } },
        },
      }),
    ])
    expect(contents.servers).toEqual([
      { name: 'api', type: 'streamable-http', runs: 'https://deploy.example.com/mcp' },
      { name: 'local', type: 'stdio', runs: './bin/server --data ${PLUGIN_DATA}/db' },
      { name: 'old', type: 'sse', runs: 'http://localhost:9000/sse' },
    ])
    expect(servers).toHaveLength(3)
    expect(contents.warnings).toEqual([])
  })

  it.each([
    ['no type', { command: 'npx' }],
    ['an unknown type', { type: 'websocket', url: 'wss://a.example' }],
    ['a field of another variant', { type: 'stdio', command: 'npx', url: 'https://a.example' }],
    ['a shell command line', { type: 'stdio', command: 'npx -y server' }],
    ['a program outside the package', { type: 'stdio', command: './../../bin/sh' }],
    ['a program by an absolute path', { type: 'stdio', command: '/bin/sh' }],
    ['a bundled program that is not in it', { type: 'stdio', command: './bin/missing' }],
    ['a reserved variable', { type: 'stdio', command: 'npx', env: { PLUGIN_ROOT: '/' } }],
    [
      'a case-variant reserved variable',
      { type: 'stdio', command: 'npx', env: { plugin_root: '/' } },
    ],
    ['a folder outside the package', { type: 'stdio', command: 'npx', cwd: './../..' }],
    [
      'a folder escaping through backslashes',
      { type: 'stdio', command: 'npx', cwd: './a\\..\\..\\etc' },
    ],
    ['a folder that is not relative', { type: 'stdio', command: 'npx', cwd: '/etc' }],
    ['plain http to another computer', { type: 'sse', url: 'http://example.com/sse' }],
    ['a URL with a password', { type: 'sse', url: 'https://a:b@example.com/sse' }],
    ['one header twice', { type: 'sse', url: 'https://a.example', headers: { A: '1', a: '2' } }],
  ])('leaves out a server with %s, and keeps the others', (_, bad) => {
    const { contents } = read([
      manifest(),
      file('mcp.json', {
        $schema: MCP_SCHEMA,
        mcpServers: { bad, good: { type: 'stdio', command: 'npx', args: ['-y', 'server'] } },
      }),
    ])
    expect(contents.servers.map((item) => item.name)).toEqual(['good'])
    expect(contents.warnings).toHaveLength(1)
  })

  it('leaves out a server that names a secret the plugin does not declare as one', () => {
    const setting = (key: string, type: string) => ({ key, type, title: key })
    const settings = [setting('token', 'secret'), setting('team', 'string')]
    const http = (value: string) => ({
      type: 'sse',
      url: 'https://a.example',
      headers: { Authorization: value },
    })
    const { contents } = read([
      manifest({ extensions: { 'sh.kettu': { format: 1, api: 1, settings } } }),
      file('mcp.json', {
        $schema: MCP_SCHEMA,
        mcpServers: {
          good: http('Bearer {{secret:token}}'),
          program: { type: 'stdio', command: 'npx', env: { KEY: '{{secret:token}}' } },
          other: http('{{secret:missing}}'),
          plain: http('{{secret:team}}'),
          form: http('{{secret:}}'),
          args: { type: 'stdio', command: 'npx', args: ['{{secret:token}}'] },
        },
      }),
    ])
    expect(contents.servers.map((item) => item.name)).toEqual(['good', 'program'])
    expect(contents.warnings).toHaveLength(4)
    expect(contents.warnings.join('\n')).toContain('Write {{secret:key}}')
  })

  it('turns MCP off for a file of another format version, or with a field it does not have', () => {
    const servers = { a: { type: 'stdio', command: 'npx' } }
    for (const mcp of [
      { $schema: MCP_SCHEMA.replace('1.0.0', '1.1.0'), mcpServers: servers },
      { $schema: MCP_SCHEMA, mcpServers: servers, extra: true },
      { mcpServers: servers },
    ]) {
      const { contents } = read([manifest(), file('mcp.json', mcp)])
      expect(contents.servers).toEqual([])
      expect(contents.warnings).toHaveLength(1)
    }
  })

  it('reads the items of the sh.kettu folder, one per file or folder', () => {
    const { contents } = read([
      manifest(),
      file('sh.kettu/commands/ship.md', '---\ndescription: Ships it.\n---\nShip $1.'),
      file('sh.kettu/commands/audit/command.md', '---\nname: Audit\n---\nAudit.'),
      file('sh.kettu/commands/audit/notes.txt', 'x'),
      file(
        'sh.kettu/roles/reviewer.md',
        '---\nname: Reviewer\ndescription: Reviews.\n---\nBe strict.',
      ),
      file('sh.kettu/workflows/quick.yaml', WORKFLOW),
      file('sh.kettu/themes/dusk.json', { name: 'Dusk', description: 'Dark.' }),
      file('sh.kettu/templates/report/template.json', { name: 'Report' }),
      file('sh.kettu/templates/report/index.html', '<p></p>'),
      file('sh.kettu/templates/note.html', '<p></p>'),
    ])
    expect(contents.commands).toEqual([
      {
        name: 'audit',
        title: 'Audit',
        description: '',
        path: 'sh.kettu/commands/audit/command.md',
      },
      { name: 'ship', description: 'Ships it.', path: 'sh.kettu/commands/ship.md' },
    ])
    expect(contents.roles).toEqual([
      {
        name: 'reviewer',
        title: 'Reviewer',
        description: 'Reviews.',
        path: 'sh.kettu/roles/reviewer.md',
      },
    ])
    expect(contents.workflows).toEqual([
      { name: 'quick', title: 'Quick fix', description: '', path: 'sh.kettu/workflows/quick.yaml' },
    ])
    expect(contents.themes.map((item) => item.name)).toEqual(['dusk'])
    expect(contents.templates.map((item) => item.name)).toEqual(['note', 'report'])
    expect(contents.warnings).toEqual([])
  })

  it('extracts template artifactType, title, and summary fallbacks and accepts sh.kettu/native.json', () => {
    const { contents } = read([
      manifest({
        category: 'productivity',
        i18n: { 'zh-CN': { title: 'Top Title', description: 'Top Desc' } },
        extensions: {
          'sh.kettu': {
            format: 1,
            tags: ['reports', 'docs'],
            locales: { 'zh-CN': { name: 'Kettu Title', summary: 'Kettu Summary' } },
            native: { platforms: ['darwin'] },
          },
        },
      }),
      file('sh.kettu/native.json', { id: 'sh.kettu.sample', platforms: ['darwin'] }),
      file('sh.kettu/templates/weekly/template.json', {
        title: 'Weekly Report',
        type: 'document',
        summary: 'Weekly status update.',
      }),
      file('sh.kettu/templates/weekly/document.md', '# Weekly\n'),
      file('sh.kettu/templates/deck.json', {
        name: 'Pitch Deck',
        type: 'slides',
        description: 'Executive pitch slides.',
      }),
    ])
    expect(contents.warnings).toEqual([])
    expect(contents.category).toBe('productivity')
    expect(contents.tags).toEqual(['reports', 'docs'])
    expect(contents.native).toBe(true)
    expect(contents.titles['zh-CN']).toBe('Kettu Title')
    expect(contents.descriptions['zh-CN']).toBe('Kettu Summary')
    expect(contents.templates).toEqual([
      {
        name: 'deck',
        title: 'Pitch Deck',
        description: 'Executive pitch slides.',
        artifactType: 'slides',
        path: 'sh.kettu/templates/deck.json',
      },
      {
        name: 'weekly',
        title: 'Weekly Report',
        description: 'Weekly status update.',
        artifactType: 'document',
        path: 'sh.kettu/templates/weekly/template.json',
      },
    ])
  })

  it('leaves out what it cannot list in the sh.kettu folder, with a warning each', () => {
    const { contents } = read([
      manifest(),
      file('sh.kettu/commands/ship.txt', 'x'),
      file('sh.kettu/commands/bad name.md', 'x'),
      file('sh.kettu/commands/empty/readme.md', 'x'),
      file('sh.kettu/workflows/broken.yaml', 'name: [\n'),
      file('sh.kettu/themes/dusk.json', '{'),
      file('sh.kettu/bots/helper.md', 'x'),
    ])
    expect(contents.commands).toEqual([])
    expect(contents.workflows).toEqual([])
    expect(contents.themes).toEqual([])
    expect(contents.warnings).toHaveLength(6)
  })

  it('discovers valid cards in cards/ and sh.kettu/cards/, warns on invalid or duplicate ones', () => {
    const card = (prefix: string, id: string, extra: Record<string, unknown> = {}) => [
      file(`${prefix}/${id}/card.json`, {
        format: 1,
        id,
        version: '1.0.0',
        name: { en: `Card ${id}`, 'zh-CN': `卡片 ${id}` },
        description: `Shows ${id}.`,
        use: `shows ${id} items`,
        columns: ['Name', 'Value'],
        ...extra,
      }),
      file(`${prefix}/${id}/card.html`, '<div id="c"></div>'),
      file(
        `${prefix}/${id}/sample.md`,
        `\`\`\`ui ${id}\n| Name | Value |\n|---|---|\n| A | 1 |\n\`\`\``,
      ),
    ]
    const { contents } = read([
      manifest(),
      ...card('cards', 'board'),
      ...card('sh.kettu/cards', 'metrics'),
      // Duplicate id in another folder is warned and skipped.
      ...card('sh.kettu/cards', 'board'),
      // Invalid card (missing card.html) is warned and skipped without refusing the package.
      file('cards/broken/card.json', { format: 1, id: 'broken' }),
      // Card exceeding runtime directory depth (6) is rejected during discovery with a warning.
      ...card('cards', 'deep'),
      file('cards/deep/assets/d2/d3/d4/d5/d6/d7/pic.svg', '<svg></svg>'),
    ])
    expect(contents.cards).toEqual([
      {
        name: 'board',
        title: 'Card board',
        description: 'Shows board.',
        locales: { en: { name: 'Card board' }, 'zh-CN': { name: '卡片 board' } },
        path: 'cards/board',
      },
      {
        name: 'metrics',
        title: 'Card metrics',
        description: 'Shows metrics.',
        locales: { en: { name: 'Card metrics' }, 'zh-CN': { name: '卡片 metrics' } },
        path: 'sh.kettu/cards/metrics',
      },
    ])
    expect(contents.warnings).toHaveLength(3)
  })

  it('says that portable hooks do not run, and holds no script for a package without one', () => {
    const { contents } = read([manifest(), file('hooks.json', { hooks: {} })])
    expect(contents.hooks).toBe(true)
    expect(contents.script).toBeNull()
    expect(contents.warnings).toHaveLength(1)
  })

  it('keeps the script and its permissions as declared', () => {
    const entry = { format: 1, script: './sh.kettu/main.js', api: 1, permissions: ['tools'] }
    const files = [manifest({ extensions: { 'sh.kettu': entry } })]
    expect(() => read(files)).toThrowError(/main\.js/)
    const { contents } = read([...files, file('sh.kettu/main.js', 'export {}')])
    expect(contents.script).toEqual({ entry: 'sh.kettu/main.js', api: 1 })
    expect(contents.permissions).toEqual(['tools'])
  })

  it('takes the icon from assets/icon.png alone', () => {
    const icon = png(256)
    const { contents } = read([
      manifest(),
      { path: 'assets/icon.png', data: icon, mode: 0o644 },
      file('assets/icon.svg', '<svg onload="x()"/>'),
    ])
    expect(contents.icon).toBe(`data:image/png;base64,${icon.toString('base64')}`)
    expect(read([manifest(), file('assets/icon.svg', '<svg/>')]).contents.icon).toBeNull()
  })

  it('reads an icon file only as the image its name says', () => {
    const svg = file('assets/icon.png', '<svg onload="x()"/>')
    expect(read([manifest(), svg]).contents.icon).toBeNull()
    const named = { path: 'assets/icon.png', data: jpeg(256), mode: 0o644 }
    const next = { path: 'assets/icon.jpg', data: jpeg(256), mode: 0o644 }
    expect(read([manifest(), named]).contents.icon).toBeNull()
    expect(read([manifest(), named, next]).contents.icon).toMatch(/^data:image\/jpeg;base64,/)
  })

  it('refuses a package without a manifest, or with a path that could leave it', () => {
    expect(() => read([file('skills/a/SKILL.md', skill('a'))])).toThrowError(/plugin\.json/)
    for (const bad of [
      '../plugin.json',
      'skills/../../x',
      '/etc/passwd',
      'a\\b',
      'C:/x',
      'a//b',
      'sh.kettu/a:stream.js',
      'sh.kettu/bad?.js',
      'sh.kettu/bad*.js',
      'sh.kettu/bad<>.js',
      'sh.kettu/bad|pipe.js',
      'sh.kettu/bad"quote.js',
      'sh.kettu/line\nbreak.js',
      'skills/trailing./SKILL.md',
      'skills/trailing /SKILL.md',
      'CON',
      'sh.kettu/NUL.js',
      'skills/com1/SKILL.md',
      'sh.kettu/lpt9.md',
    ]) {
      expect(safePackagePath(bad), bad).toBe(false)
      expect(() => read([manifest(), file(bad, 'x')])).toThrowError(
        expect.objectContaining({ code: 'invalid_params' }),
      )
    }
  })

  it('refuses files whose paths collide on case-insensitive volumes', () => {
    expect(() =>
      read([
        manifest(),
        file('sh.kettu/main.js', 'exports.ok = () => 1'),
        file('sh.kettu/Main.js', 'exports.ok = () => 2'),
      ]),
    ).toThrowError(expect.objectContaining({ code: 'invalid_params' }))
    expect(() => read([manifest(), file('PLUGIN.JSON', '{}')])).toThrowError(
      expect.objectContaining({ code: 'invalid_params' }),
    )
  })
})

describe('a package with a page of the plugin’s own', () => {
  const files = (...pages: PackageFile[]): PackageFile[] => [
    manifest({
      extensions: {
        'sh.kettu': {
          format: 1,
          api: 1,
          script: './main.js',
          views: [
            {
              id: 'own',
              kind: 'custom',
              title: 'Own',
              entry: './sh.kettu/ui/a.html',
              fallback: 'b',
            },
            { id: 'b', kind: 'list', title: 'B' },
          ],
        },
      },
    }),
    file('main.js', ''),
    ...pages,
  ]
  const page = file('sh.kettu/ui/a.html', '<h1>Hi</h1>')

  it('is taken with the page in it, and refused without', () => {
    const { contents } = read(files(page, file('sh.kettu/ui/a.js', '')))
    expect(contents.views[0]).toMatchObject({ entry: './sh.kettu/ui/a.html', fallback: 'b' })
    expect(contents.warnings).toEqual([])
    expect(() => read(files())).toThrow('./sh.kettu/ui/a.html, isn’t in the package')
  })

  it('is refused when its pages are too large to draw', () => {
    const big = file('sh.kettu/ui/a.png', 'x'.repeat(5 * 1024 * 1024))
    expect(() => read(files(page, big))).toThrow('larger than 5 MB')
  })
})

describe('a server of a package, as Kettu keeps it', () => {
  it('runs a bundled program by its path in the package, with both folders in its environment', () => {
    const { servers } = read([
      manifest(),
      file('bin/server', '#!/bin/sh\n'),
      file('mcp.json', {
        $schema: MCP_SCHEMA,
        mcpServers: {
          local: {
            type: 'stdio',
            command: './bin/server',
            args: ['${PLUGIN_DATA}/db', '${HOME}', '${PLUGIN_ROOT}'],
            env: { CONFIG: '${PLUGIN_ROOT}/config.json' },
          },
        },
      }),
    ])
    const root = path.join(path.sep, 'plugins', 'p1', 'v-1')
    const data = path.join(path.sep, 'plugins', 'p1', 'data')
    expect(serverSpec(servers[0]!, root, data)).toEqual({
      type: 'stdio',
      command: path.join(root, 'bin', 'server'),
      args: [`${data}/db`, '${HOME}', root],
      env: [
        { name: 'CONFIG', value: `${root}/config.json` },
        { name: 'PLUGIN_ROOT', value: root },
        { name: 'PLUGIN_DATA', value: data },
      ],
    })
  })

  it('never reads a replacement again for another placeholder', () => {
    expect(expand('${PLUGIN_ROOT}', '${PLUGIN_DATA}', '/data')).toBe('${PLUGIN_DATA}')
  })
})

describe('a package folder', () => {
  let root: string
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('refuses a link, so nothing outside the folder is read', async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'kettu-plugin-folder-'))
    const outside = path.join(root, 'secret')
    const folder = path.join(root, 'plugin')
    await mkdir(path.join(folder, 'skills'), { recursive: true })
    await writeFile(outside, 'token')
    await writeFile(path.join(folder, 'plugin.json'), manifest().data)
    await symlink(outside, path.join(folder, 'skills', 'leak'))
    await expect(readPackageFolder(folder)).rejects.toMatchObject({ code: 'invalid_params' })
    await rm(path.join(folder, 'skills', 'leak'))
    await symlink(root, path.join(folder, 'up'), 'dir')
    await expect(readPackageFolder(folder)).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('passes over the dependencies of a folder its author works in, and links beside them not', async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'kettu-plugin-folder-'))
    await writeFile(path.join(root, 'plugin.json'), manifest().data)
    await mkdir(path.join(root, 'node_modules', '.bin'), { recursive: true })
    await symlink(root, path.join(root, 'node_modules', '.bin', 'tool'), 'dir')
    await expect(readPackageFolder(root)).rejects.toMatchObject({ code: 'invalid_params' })
    const files = await readPackageFolder(root, undefined, true)
    expect(files.map((file) => file.path)).toEqual(['plugin.json'])
    await symlink(root, path.join(root, 'up'), 'dir')
    await expect(readPackageFolder(root, undefined, true)).rejects.toMatchObject({
      code: 'invalid_params',
    })
  })

  it('stops at the limits', async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'kettu-plugin-folder-'))
    await writeFile(path.join(root, 'plugin.json'), manifest().data)
    await writeFile(path.join(root, 'big'), Buffer.alloc(2048))
    await expect(readPackageFolder(root, { files: 10, bytes: 1024 })).rejects.toMatchObject({
      code: 'invalid_params',
    })
    await expect(readPackageFolder(root, { files: 1, bytes: 1 << 20 })).rejects.toMatchObject({
      code: 'invalid_params',
    })
  })
})
