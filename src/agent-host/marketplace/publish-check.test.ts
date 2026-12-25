import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LISTING_LINE_CHARS, PUBLISH_LIMITS } from '@shared/market-publish'
import { THEME_PACKAGE_MAX_BYTES, THEME_PACKAGE_MAX_FILES } from '@shared/themes'
import { png } from '../plugins/icon-fixture'
import {
  checkFolder,
  describe as describeText,
  findSecrets,
  listingIssueProblems,
  publishLimitsFor,
} from './publish-check'

const APP = '0.3.0'

const pako = createRequire(createRequire(import.meta.url).resolve('jszip'))('pako') as {
  Inflate: { prototype: { push(...args: unknown[]): boolean } }
}

function rawZip(entries: { name: string; data: Buffer; size?: number; crc?: number }[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const packed = deflateRawSync(entry.data)
    const crc = entry.crc ?? crc32(entry.data)
    const size = entry.size ?? entry.data.byteLength
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc >>> 0, 14)
    local.writeUInt32LE(packed.byteLength, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(name.byteLength, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(crc >>> 0, 16)
    central.writeUInt32LE(packed.byteLength, 20)
    central.writeUInt32LE(size, 24)
    central.writeUInt16LE(name.byteLength, 28)
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, packed)
    centrals.push(central, name)
    offset += local.byteLength + name.byteLength + packed.byteLength
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.byteLength, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-publish-'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

async function put(files: Record<string, string | Buffer>, under = root): Promise<string> {
  for (const [name, data] of Object.entries(files)) {
    const file = path.join(under, ...name.split('/'))
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, data)
  }
  return under
}

const SKILL = '---\nname: changelog-writer\ndescription: One line per change.\n---\n\n# Body\n'

/** One image for each of the five states a listed avatar needs. */
const every = (image: string) => ({
  idle: image,
  working: image,
  needs: image,
  paused: image,
  done: image,
})

describe('checkFolder', () => {
  it('reads a skill, leaving out the repository, dependency dirs, and OS metadata files', async () => {
    await put({
      'SKILL.md': SKILL,
      'examples/one.md': 'Example\n',
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.DS_Store': Buffer.from([0, 1, 2]),
      'Thumbs.db': Buffer.from([0, 1, 2]),
      'node_modules/pkg/index.js': 'module.exports = 1\n',
      '__pycache__/helper.pyc': Buffer.from([0, 1, 2]),
    })
    const check = await checkFolder(root, APP)
    expect(check.problems).toEqual([])
    expect(check).toMatchObject({
      kind: 'skill',
      manifest: 'SKILL.md',
      slug: 'changelog-writer',
      name: 'Changelog writer',
      description: 'One line per change.',
      version: null,
      adds: [{ label: 'skills', items: ['changelog-writer'] }],
      runs: [],
    })
    expect(check.files.map((file) => file.path)).toEqual(['SKILL.md', 'examples/one.md'])
    expect(check.bytes).toBe(Buffer.byteLength(SKILL) + 'Example\n'.length)
  })

  it('needs a skill’s name and description in its front matter', async () => {
    await put({ 'SKILL.md': '---\ntitle: x\n---\n' })
    const check = await checkFolder(root, APP)
    expect(check.problems.map((p) => p.message)).toEqual([
      'It has no name in its front matter.',
      'It has no description in its front matter.',
    ])
  })

  it('offers a Claude Code or Codex plugin for conversion, and refuses a folder it knows nothing of', async () => {
    for (const [manifest, harness] of [
      ['.claude-plugin/plugin.json', 'claude-code'],
      ['.codex-plugin/plugin.json', 'codex'],
    ] as const) {
      const folder = await put(
        { [manifest]: JSON.stringify({ name: 'tools', version: '1.0.0' }), 'SKILL.md': SKILL },
        path.join(root, manifest.split('/')[0]!),
      )
      const plugin = await checkFolder(folder, APP)
      expect(plugin.kind).toBeNull()
      expect(plugin.convertible).toBe(harness)
      expect(plugin.files).toEqual([])
      expect(plugin.problems.map((p) => p.message)).toEqual([
        expect.stringContaining('plugin. The Kettu Marketplace takes Kettu plugins'),
      ])
    }
    const other = await put({ 'README.md': 'hi' }, path.join(root, 'other'))
    const check = await checkFolder(other, APP)
    expect(check.kind).toBeNull()
    expect(check.convertible).toBeNull()
    expect(check.problems[0]!.message).toMatch(/cannot tell what this folder is/)
  })

  describe('a Kettu plugin', () => {
    const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
    const MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json'
    const plugin = (extra: Record<string, unknown> = {}, entry: Record<string, unknown> = {}) =>
      JSON.stringify({
        $schema: SCHEMA,
        name: 'review-kit',
        version: '1.0.0',
        description: 'Reviews a change.',
        extensions: { 'sh.kettu': { format: 1, ...entry } },
        ...extra,
      })
    const files = (): Record<string, string> => ({
      'plugin.json': plugin(),
      'skills/review/SKILL.md': '---\nname: review\ndescription: Reviews.\n---\nReview.\n',
      'mcp.json': JSON.stringify({
        $schema: MCP_SCHEMA,
        mcpServers: {
          tracker: { type: 'streamable-http', url: 'https://tracker.example.com/mcp' },
        },
      }),
      'sh.kettu/commands/ship.md': '---\ndescription: Ships it.\n---\nShip.',
      'sh.kettu/roles/reviewer.md': '---\ndescription: Reviews.\n---\nBe strict.',
    })

    it('is read by the plugin reader, as the install reads it', async () => {
      await put(files())
      const check = await checkFolder(root, APP)
      expect(check.problems).toEqual([])
      expect(check).toMatchObject({
        kind: 'agent-plugin',
        manifest: 'plugin.json',
        slug: 'review-kit',
        name: 'review-kit',
        description: 'Reviews a change.',
        version: '1.0.0',
        convertible: null,
        adds: [
          { label: 'skills', items: ['review'] },
          { label: 'servers', items: ['tracker'] },
          { label: 'commands', items: ['ship'] },
          { label: 'roles', items: ['reviewer'] },
        ],
        runs: ['https://tracker.example.com/mcp'],
      })
      expect(check.plugin).toMatchObject({ script: null, permissions: [] })
      expect(check.files.map((file) => file.path)).toContain('plugin.json')
    })

    it('notes whether the Marketplace shows its icon, which never stops a publish', async () => {
      await put(files())
      const none = await checkFolder(root, APP)
      expect(none.problems).toEqual([])
      expect(none.icon).toEqual({
        result: 'skipped',
        path: null,
        note: expect.stringContaining('assets/icon.png'),
      })

      await put({ 'assets/icon.png': png(128) })
      const small = await checkFolder(root, APP)
      expect(small.problems).toEqual([])
      expect(small.icon).toEqual({
        result: 'skipped',
        path: 'assets/icon.png',
        note: 'assets/icon.png is 128 x 128 px, not between 256 and 1024 px',
      })

      await put({ 'assets/icon.png': png(512) })
      expect((await checkFolder(root, APP)).icon).toEqual({
        result: 'passed',
        path: 'assets/icon.png',
        note: '512 x 512 px',
      })
    })

    it('lists a script with its permissions apart from what it adds', async () => {
      await put({
        ...files(),
        'plugin.json': plugin({}, { script: './sh.kettu/main.js', api: 1, permissions: ['tools'] }),
        'sh.kettu/main.js': 'export default {}',
      })
      const check = await checkFolder(root, APP)
      expect(check.problems).toEqual([])
      expect(check.plugin?.script).toEqual({ entry: 'sh.kettu/main.js', api: 1 })
      expect(check.adds.at(-1)).toEqual({ label: 'script', items: ['tools'] })
    })

    it('lists the systems of a program of its own, which has to be a released file', async () => {
      const source = 'https://github.com/bea/pulse'
      const released = {
        platform: 'linux',
        arch: 'x64',
        url: `${source}/releases/download/v1/pulse`,
        sha256: 'ab'.repeat(32),
        size: 5,
      }
      const local = { platform: 'win32', arch: 'arm64', path: 'build/pulse.exe' }
      const own = (programs: unknown[]) =>
        plugin({}, { permissions: ['native'], native: { source, start: 'auto', programs } })
      await put({ ...files(), 'plugin.json': own([released]) })
      const check = await checkFolder(root, APP)
      expect(check.problems).toEqual([])
      expect(check.adds.at(-1)).toEqual({ label: 'native', items: ['linux x64'] })
      expect(check.runs).toContain('pulse')

      await put({ ...files(), 'plugin.json': own([released, local]) })
      expect((await checkFolder(root, APP)).problems).toEqual([
        expect.objectContaining({ path: 'plugin.json', message: expect.stringContaining('path') }),
      ])
    })

    it('gives the reader’s reason when the package cannot be installed', async () => {
      await put({ ...files(), 'plugin.json': plugin({ name: 'Not A Name' }) })
      const check = await checkFolder(root, APP)
      expect(check.problems).toEqual([
        expect.objectContaining({ path: 'plugin.json', message: expect.stringContaining('name') }),
      ])
      expect(check.slug).toBeNull()
    })

    it('needs the manifest’s description and a version', async () => {
      await put({
        ...files(),
        'plugin.json': plugin({ description: undefined, version: undefined }),
      })
      const check = await checkFolder(root, APP)
      expect(check.problems.map((p) => p.message)).toEqual([
        'It has no description.',
        'It has no version.',
      ])
    })

    it('blocks a skill or server an install would leave out', async () => {
      await put({
        ...files(),
        'skills/bare/SKILL.md': '---\nname: bare\n---\nNo description.\n',
        'mcp.json': JSON.stringify({
          $schema: MCP_SCHEMA,
          mcpServers: {
            loose: { command: 'node' },
            tracker: { type: 'sse', url: 'https://t.example.com/sse' },
          },
        }),
      })
      const check = await checkFolder(root, APP)
      expect(check.problems.map((p) => [p.path, p.message])).toEqual([
        ['skills/bare/SKILL.md', expect.stringContaining('skills/bare')],
        ['mcp.json', expect.stringContaining('loose')],
      ])
    })

    it('publishes a Codex plugin that is in this format as it is', async () => {
      await put({ ...files(), '.codex-plugin/plugin.json': JSON.stringify({ name: 'old' }) })
      const check = await checkFolder(root, APP)
      expect(check.kind).toBe('agent-plugin')
      expect(check.convertible).toBeNull()
      expect(check.problems).toEqual([])
    })

    it('finds a secret in any file of it', async () => {
      await put({ ...files(), 'notes.md': `token ghp_${'a1b2c3d4e5'.repeat(4)}\n` })
      const check = await checkFolder(root, APP)
      expect(check.problems.map((p) => p.path)).toEqual(['notes.md'])
    })

    it('validates catalog metadata, native descriptors, syncBackend, and extended permissions cleanly', async () => {
      await put({
        ...files(),
        'plugin.json': plugin(
          {
            category: 'productivity',
            i18n: { ja: { title: 'Review Kit JA', description: 'Japanese summary.' } },
            locales: { 'zh-CN': { title: 'Review Kit ZH', description: 'Chinese summary.' } },
          },
          {
            category: 'development',
            tags: ['git', 'review', 'Git'],
            locales: { en: { title: 'Review Kit', description: 'Reviews changes.' } },
            native: { platforms: ['darwin'], binary: 'review-helper' },
            script: './sh.kettu/main.js',
            api: 1,
            permissions: ['remote.hosts', 'remote.stream', 'remote.forward', 'usage.read'],
            syncBackend: {
              id: 'webdav',
              title: { en: 'WebDAV Vault' },
              description: { en: 'Encrypted WebDAV sync backend' },
            },
          },
        ),
        'sh.kettu/main.js': 'export default {}',
        'sh.kettu/native.json': JSON.stringify({
          id: 'sh.kettu.review-helper',
          platforms: ['darwin'],
        }),
        'sh.kettu/templates/report/template.json': JSON.stringify({
          name: 'Review Report',
          type: 'document',
          description: 'Structured review report.',
        }),
        'sh.kettu/templates/report/document.md': '# Report\n',
      })
      const check = await checkFolder(root, APP)
      expect(check.problems).toEqual([])
      expect(check.plugin?.warnings).toEqual([])
      expect(check.category).toBe('development')
      expect(check.tags).toEqual(['git', 'review'])
      expect(check.native).toBe(true)
      expect(check.locales).toMatchObject({
        en: { name: 'Review Kit', description: 'Reviews changes.' },
        'zh-CN': { name: 'Review Kit ZH', description: 'Chinese summary.' },
        ja: { name: 'Review Kit JA', description: 'Japanese summary.' },
      })
      expect(check.adds).toContainEqual({ label: 'templates', items: ['report'] })
    })

    it('reports problems for invalid tags, locales, native field, or malformed native.json', async () => {
      const badTags = await put(
        { ...files(), 'plugin.json': plugin({}, { tags: ['ok', 'a'.repeat(33)] }) },
        path.join(root, 'bad-tags'),
      )
      expect((await checkFolder(badTags, APP)).problems).toEqual([
        expect.objectContaining({ path: 'plugin.json', message: expect.stringContaining('tags') }),
      ])

      const badLocales = await put(
        { ...files(), 'plugin.json': plugin({ locales: { 'bad tag': { title: 'X' } } }) },
        path.join(root, 'bad-locales'),
      )
      expect((await checkFolder(badLocales, APP)).problems).toEqual([
        expect.objectContaining({
          path: 'plugin.json',
          message: expect.stringContaining('locales'),
        }),
      ])

      const badNative = await put(
        { ...files(), 'plugin.json': plugin({}, { native: {} }) },
        path.join(root, 'bad-native'),
      )
      expect((await checkFolder(badNative, APP)).problems).toEqual([
        expect.objectContaining({
          path: 'plugin.json',
          message: expect.stringContaining('native'),
        }),
      ])

      const badNativeFile = await put(
        { ...files(), 'sh.kettu/native.json': '{invalid' },
        path.join(root, 'bad-native-file'),
      )
      expect((await checkFolder(badNativeFile, APP)).problems).toEqual([
        expect.objectContaining({ path: 'sh.kettu/native.json' }),
      ])
    })
  })

  describe('a workflow', () => {
    const WORKFLOW = `format: 1
name: Release notes
description: Draft the release notes from what merged, then let you review them.
steps:
  - id: gather
    name: Gather
    prompt: List what merged.
    tools:
      mcp: [github]
    outcomes:
      - name: Done
        to: draft
  - id: draft
    name: Draft
    prompt: Draft the notes.
    you_review: true
    tools:
      skills: [changelog-writer]
    outcomes:
      - name: Done
        end: done
`

    it('reads it with the library’s parser, its README as the listing’s text', async () => {
      await put({ 'workflow.yaml': WORKFLOW, 'README.md': '# Release notes\n\nUse it weekly.\n' })
      const check = await checkFolder(root, APP)
      expect(check.problems).toEqual([])
      expect(check).toMatchObject({
        kind: 'workflow',
        manifest: 'workflow.yaml',
        slug: 'release-notes',
        name: 'Release notes',
        description: 'Draft the release notes from what merged, then let you review them.',
        about: '# Release notes\n\nUse it weekly.',
        version: null,
        adds: [
          { label: 'steps', items: ['Gather', 'Draft'] },
          { label: 'waits', items: ['Draft'] },
          { label: 'servers', items: ['github'] },
          { label: 'skills', items: ['changelog-writer'] },
        ],
        runs: [],
      })
      expect(check.files.map((file) => file.path)).toEqual(['README.md', 'workflow.yaml'])
    })

    it('refuses one with every problem the parser finds, before anything uploads', async () => {
      await put({
        'workflow.yaml': WORKFLOW.replace('to: draft', 'to: review').replace(
          'format: 1',
          'format: 3',
        ),
      })
      const check = await checkFolder(root, APP)
      expect(check.kind).toBe('workflow')
      expect(check.problems.length).toBeGreaterThan(1)
      expect(check.problems.every((p) => p.path === 'workflow.yaml')).toBe(true)
      expect(check.problems.map((p) => p.message).join('\n')).toMatch(/format/)
      expect(check.problems.map((p) => p.message).join('\n')).toMatch(/review/)
      expect(check.slug).toBeNull()
    })

    it('takes the name of a workflow Kettu once shipped, and refuses one without a description or not in UTF-8', async () => {
      await put({ 'workflow.yaml': WORKFLOW.replace('Release notes', 'Feature development') })
      const check = await checkFolder(root, APP)
      expect(check.problems).toEqual([])
      expect(check.slug).toBe('feature-development')
      const bare = await put(
        { 'workflow.yaml': WORKFLOW.replace(/^description: .*\n/m, '') },
        path.join(root, 'bare'),
      )
      expect((await checkFolder(bare, APP)).problems).toEqual([
        { path: 'workflow.yaml', message: 'It has no description.', check: 'manifest' },
      ])
      const latin1 = await put(
        { 'workflow.yaml': Buffer.from(WORKFLOW.replace('notes', 'notés'), 'latin1') },
        path.join(root, 'latin1'),
      )
      expect((await checkFolder(latin1, APP)).problems).toEqual([
        { path: 'workflow.yaml', message: 'It is not UTF-8 text.', check: 'manifest' },
      ])
    })

    it('needs a name a listing can be called by', async () => {
      await put({ 'workflow.yaml': WORKFLOW.replace('name: Release notes', 'name: 发布说明') })
      const check = await checkFolder(root, APP)
      expect(check.slug).toBeNull()
      expect(check.problems).toHaveLength(1)
      expect(check.problems[0]!.message).toMatch(/no Latin letters or digits/)
    })

    it('extracts workflow locales normalized to name and description (#5700)', async () => {
      const localizedWorkflow = `${WORKFLOW}locales:
  zh-CN:
    name: 发布说明
    description: 根据合入记录整理发布说明，并由你确认。
    steps:
      gather: 收集变更
  en:
    name: Release Notes
  ja:
    steps:
      gather: 収集
`
      await put({ 'workflow.yaml': localizedWorkflow })
      const check = await checkFolder(root, APP)
      expect(check.problems).toEqual([])
      expect(check.locales).toEqual({
        'zh-CN': {
          name: '发布说明',
          description: '根据合入记录整理发布说明，并由你确认。',
        },
        en: {
          name: 'Release Notes',
        },
      })

      const plainDir = await put({ 'workflow.yaml': WORKFLOW }, path.join(root, 'plain'))
      const plainCheck = await checkFolder(plainDir, APP)
      expect(plainCheck.problems).toEqual([])
      expect(plainCheck.locales).toBeNull()
      expect(plainCheck.minKettuVersion).toBeNull()
    })

    it('sets minKettuVersion to 0.1.109 when workflow.yaml configures limits.parallel', async () => {
      const parallelWorkflow = `format: 2
name: Parallel Check
description: Runs five branches concurrently.
limits:
  parallel: 5
steps:
  - id: run
    name: Run
    prompt: Work in parallel.
    next: done
`
      const dir = await put({ 'workflow.yaml': parallelWorkflow }, path.join(root, 'parallel-wf'))
      const check = await checkFolder(dir, APP)
      expect(check.problems).toEqual([])
      expect(check.kind).toBe('workflow')
      expect(check.minKettuVersion).toBe('0.1.109')
    })
  })

  it('reads an MCP server from its server.json, uploading no file but a bundle', async () => {
    const server = {
      name: 'io.github.someone/weather',
      description: 'Weather for agents.',
      version: '0.3.0',
      packages: [
        {
          registryType: 'npm',
          identifier: '@someone/weather',
          version: '0.3.0',
          transport: { type: 'stdio' },
        },
      ],
    }
    await put({ 'server.json': JSON.stringify(server), 'src/index.ts': 'x', 'package.json': '{}' })
    const check = await checkFolder(root, APP)
    expect(check.problems).toEqual([])
    expect(check).toMatchObject({
      kind: 'mcp-server',
      slug: 'weather',
      version: '0.3.0',
      files: [],
      server,
    })
    expect(check.runs[0]).toContain('@someone/weather@0.3.0')

    await put({ 'weather.mcpb': Buffer.from('bundle') })
    const bundled = await checkFolder(root, APP)
    expect(bundled.files.map((file) => file.path)).toEqual(['weather.mcpb'])
  })

  it('reads an MCP bundle on its own from its manifest', async () => {
    const zip = new JSZip()
    zip.file(
      'manifest.json',
      JSON.stringify({
        name: 'files-server',
        display_name: 'Files',
        version: '2.0.0',
        description: 'Files for agents.',
        server: { mcp_config: { command: 'node', args: ['server/index.js'] } },
      }),
    )
    const file = path.join(root, 'files.mcpb')
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }))
    const check = await checkFolder(file, APP)
    expect(check.problems).toEqual([])
    expect(check).toMatchObject({
      kind: 'mcp-server',
      slug: 'files-server',
      name: 'Files',
      version: '2.0.0',
      runs: ['node server/index.js'],
    })
    expect(check.files.map((f) => f.path)).toEqual(['files.mcpb'])
    // The bundle is the version's file; an mcpb package would need an https URL.
    expect(check.server).toEqual({
      name: 'files-server',
      title: 'Files',
      description: 'Files for agents.',
      version: '2.0.0',
    })
  })

  it('bounds manifest.json inflation inside an MCP bundle against oversized and forged-size zip bombs', async () => {
    const declaredSpy = vi.spyOn(pako.Inflate.prototype, 'push')
    const declaredFile = path.join(root, 'declared-bomb.mcpb')
    await writeFile(
      declaredFile,
      rawZip([{ name: 'manifest.json', data: Buffer.alloc(2 * 1024 * 1024, 0x20) }]),
    )
    const declaredCheck = await checkFolder(declaredFile, APP)
    expect(declaredCheck.problems).toEqual([
      {
        path: 'declared-bomb.mcpb manifest.json',
        message: expect.stringMatching(/too large to be a manifest/i),
        check: 'manifest',
      },
    ])
    expect(declaredSpy).not.toHaveBeenCalled()
    declaredSpy.mockRestore()

    const streamSpy = vi.spyOn(pako.Inflate.prototype, 'push')
    const forgedBuf = rawZip([
      { name: 'manifest.json', data: randomBytes(3 * 1024 * 1024), size: 100 },
    ])
    const chunks = Math.ceil(forgedBuf.byteLength / (16 * 1024))
    expect(chunks).toBeGreaterThan(150)
    const forgedFile = path.join(root, 'forged-bomb.mcpb')
    await writeFile(forgedFile, forgedBuf)
    const forgedCheck = await checkFolder(forgedFile, APP)
    expect(forgedCheck.problems).toEqual([
      {
        path: 'forged-bomb.mcpb manifest.json',
        message: expect.stringMatching(/too large to be a manifest/i),
        check: 'manifest',
      },
    ])
    expect(streamSpy.mock.calls.length).toBeGreaterThan(0)
    expect(streamSpy.mock.calls.length).toBeLessThan(chunks / 2)
  })

  it('refuses links, and stops at the version’s limits', { timeout: 60_000 }, async () => {
    await put({ 'SKILL.md': SKILL, 'real.md': 'x' })
    await symlink(path.join(root, 'real.md'), path.join(root, 'link.md'))
    const linked = await checkFolder(root, APP)
    expect(linked.problems).toEqual([
      { path: 'link.md', message: expect.stringMatching(/link/), check: 'paths' },
    ])

    const many = path.join(root, 'many')
    await put({ 'SKILL.md': SKILL }, many)
    await Promise.all(
      Array.from({ length: PUBLISH_LIMITS.files }, (_, i) => put({ [`f/${i}.txt`]: 'x' }, many)),
    )
    const tooMany = await checkFolder(many, APP)
    expect(tooMany.problems.map((p) => p.message)).toContainEqual(
      expect.stringMatching(/more than 400 files/),
    )

    const big = path.join(root, 'big')
    await put({ 'SKILL.md': SKILL, 'data.bin': Buffer.alloc(PUBLISH_LIMITS.bytes) }, big)
    const tooBig = await checkFolder(big, APP)
    expect(tooBig.problems.map((p) => p.message)).toContainEqual(
      expect.stringMatching(/larger than 10 MB/),
    )
  })

  describe('a theme', () => {
    const THEME_JSON = JSON.stringify({
      kettuTheme: 2,
      name: 'Cinema Theme',
      description: 'A theme with a video wallpaper.',
      version: '1.0.0',
      light: { colors: { 'bg-app': '#ffffff' } },
      dark: { colors: { 'bg-app': '#111111' } },
    })
    const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>'
    const mp4 = (bytes: number): Buffer => {
      const buf = Buffer.alloc(bytes)
      buf.writeUInt32BE(24, 0)
      buf.write('ftypisom', 4, 'ascii')
      return buf
    }

    it(
      'uses theme package limits (25 MiB / 500 files) instead of PUBLISH_LIMITS',
      { timeout: 60_000 },
      async () => {
        expect(publishLimitsFor('theme')).toEqual({
          files: THEME_PACKAGE_MAX_FILES,
          bytes: THEME_PACKAGE_MAX_BYTES,
        })
        expect(publishLimitsFor('skill')).toEqual(PUBLISH_LIMITS)

        // Exceeds 10 MiB PUBLISH_LIMITS.bytes but stays under 25 MiB THEME_PACKAGE_MAX_BYTES.
        const withVideo = path.join(root, 'theme-video')
        await put(
          {
            'theme.json': THEME_JSON,
            'assets/wallpaper.mp4': mp4(11 * 1024 * 1024),
          },
          withVideo,
        )
        const videoCheck = await checkFolder(withVideo, APP)
        expect(videoCheck.kind).toBe('theme')
        expect(videoCheck.problems).toEqual([])
        expect(videoCheck.bytes).toBeGreaterThan(PUBLISH_LIMITS.bytes)

        // Exceeds 400 PUBLISH_LIMITS.files but stays under 500 THEME_PACKAGE_MAX_FILES.
        const manyAssets = path.join(root, 'theme-many')
        await put({ 'theme.json': THEME_JSON }, manyAssets)
        await Promise.all(
          Array.from({ length: PUBLISH_LIMITS.files + 5 }, (_, i) =>
            put({ [`assets/i${i}.svg`]: SVG }, manyAssets),
          ),
        )
        const manyCheck = await checkFolder(manyAssets, APP)
        expect(manyCheck.kind).toBe('theme')
        expect(manyCheck.problems).toEqual([])
        expect(manyCheck.files.length).toBe(PUBLISH_LIMITS.files + 6)
      },
    )

    it('stops a theme that exceeds 25 MiB or 500 files', { timeout: 60_000 }, async () => {
      const tooBig = path.join(root, 'theme-too-big')
      await put(
        {
          'theme.json': THEME_JSON,
          'assets/a.mp4': mp4(13 * 1024 * 1024),
          'assets/b.mp4': mp4(13 * 1024 * 1024),
        },
        tooBig,
      )
      const bigCheck = await checkFolder(tooBig, APP)
      expect(bigCheck.kind).toBe('theme')
      expect(bigCheck.problems.map((p) => p.message)).toEqual([
        expect.stringMatching(/larger than 25 MB/),
      ])

      const tooMany = path.join(root, 'theme-too-many')
      await put({ 'theme.json': THEME_JSON }, tooMany)
      await Promise.all(
        Array.from({ length: THEME_PACKAGE_MAX_FILES }, (_, i) =>
          put({ [`assets/i${i}.svg`]: SVG }, tooMany),
        ),
      )
      const filesCheck = await checkFolder(tooMany, APP)
      expect(filesCheck.kind).toBe('theme')
      expect(filesCheck.problems.map((p) => p.message)).toEqual([
        expect.stringMatching(/more than 500 files/),
      ])
    })

    it('names the preview image a theme is missing', async () => {
      const folder = path.join(root, 'theme-previews')
      await put(
        {
          'theme.json': JSON.stringify({
            ...JSON.parse(THEME_JSON),
            previews: { light: 'assets/light.svg', dark: 'assets/dark.svg' },
          }),
          'assets/light.svg': SVG,
        },
        folder,
      )
      const check = await checkFolder(folder, APP)
      expect(check.kind).toBe('theme')
      expect(check.problems.map((p) => p.message)).toEqual([
        expect.stringContaining('assets/dark.svg'),
      ])

      await put({ 'assets/dark.svg': SVG }, folder)
      expect((await checkFolder(folder, APP)).problems).toEqual([])
    })

    it('stops a theme on what its components get wrong, but not on advice', async () => {
      const html = 'components/composer.foot.html'
      const css = 'components/composer.foot.css'
      await put({
        'theme.json': THEME_JSON,
        'assets/a.svg': SVG,
        [html]: '\n<k-each of="limits" class="row">{item.label}</k-each>',
        [css]: '@keyframes ease {}\nb { filter: url("assets/a.svg#gone") }',
      })
      const check = await checkFolder(root, APP)
      expect(check.problems.map((p) => [p.path, p.message])).toEqual([
        [html, expect.stringMatching(/“class”.*line 2/)],
        [css, expect.stringMatching(/SVG filter.*line 2/)],
      ])
      await put({
        [html]: '<k-each of="limits"><b class="row">{item.label}</b></k-each>',
        [css]: '@keyframes ease {}',
      })
      const advised = await checkFolder(root, APP)
      expect(advised.problems).toEqual([])
      expect(advised.theme?.hints).toEqual([
        expect.objectContaining({ path: css, message: expect.stringMatching(/“ease”.*line 1/) }),
      ])
    })
  })

  it('refuses a folder holding a secret, without saying the secret', async () => {
    const token = `ghp_${'aB3'.repeat(12)}`
    await put({ 'SKILL.md': SKILL, 'scripts/run.sh': `echo hi\nexport GH=${token}\n` })
    const check = await checkFolder(root, APP)
    expect(check.problems).toEqual([
      {
        path: 'scripts/run.sh',
        message: 'Line 2 looks like a GitHub token. Remove it, and revoke it if it is real.',
        check: 'secrets',
      },
    ])
    expect(JSON.stringify(check.problems)).not.toContain(token)
  })

  it('files each problem under the check of the version it belongs to', async () => {
    const token = `ghp_${'aB3'.repeat(12)}`
    await put({
      'SKILL.md': '---\nname: changelog-writer\n---\n',
      'scripts/run.sh': `export GH=${token}\n`,
      'real.md': 'x',
    })
    await symlink(path.join(root, 'real.md'), path.join(root, 'link.md'))
    const check = await checkFolder(root, APP)
    expect(check.problems.map((p) => p.check).sort()).toEqual(['manifest', 'paths', 'secrets'])
    const nothing = await checkFolder(path.join(root, 'missing'), APP)
    expect(nothing.problems).toHaveLength(1)
    expect(nothing.problems[0]!.check).toBeUndefined()
  })
})

describe('findSecrets', () => {
  it('finds the kinds of keys and tokens people paste', () => {
    const samples: [string, string][] = [
      [`token = "github_pat_${'A1b2C3d4E5'.repeat(3)}"`, 'a GitHub token'],
      [`gho_${'Zx9'.repeat(12)}`, 'a GitHub token'],
      [`ANTHROPIC_API_KEY=sk-ant-api03-${'Qw3Er4Ty5'.repeat(4)}`, 'an Anthropic API key'],
      [`OPENAI_API_KEY=sk-proj-${'Ab1Cd2Ef3'.repeat(5)}`, 'an OpenAI API key'],
      [`key: sk-${'Ab1Cd2Ef3'.repeat(5)}`, 'an OpenAI API key'],
      ['AKIA2E0A8F3B244C9986', 'an AWS access key'],
      ['ASIAY34FZKBOKMUTVV7A', 'an AWS access key'],
      [`xoxb-${'1234567890'}-abcdefABCDEF`, 'a Slack token'],
      [`sk_live_${'4eC39HqLyjWDarjtT1zdp7dc'}`, 'a Stripe key'],
      [`rk_live_${'4eC39HqLyjWDarjtT1zdp7dc'}`, 'a Stripe key'],
      [`AIza${'SyD-9tSrke72PouQMnMX7KK8RkjL3pC1Abc'}`, 'a Google API key'],
    ]
    for (const [line, what] of samples) {
      expect(findSecrets(`first\n${line}\n`), line).toEqual([{ line: 2, what }])
    }
  })

  it('finds what the Marketplace refuses: a key in a JSON string and more kinds of tokens', () => {
    const body = 'QUJDRA'.repeat(10)
    expect(
      findSecrets(`a\n-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`),
    ).toEqual([{ line: 2, what: 'a private key' }])
    const json = `{\n  "private_key": "-----BEGIN PRIVATE KEY-----\\n${body}\\n-----END PRIVATE KEY-----\\n"\n}`
    expect(findSecrets(json)).toEqual([{ line: 2, what: 'a private key' }])
    const samples: [string, string][] = [
      [`OPENROUTER_API_KEY=sk-or-v1-${'0a1b2c3d'.repeat(8)}`, 'an OpenRouter API key'],
      [`DEEPSEEK_API_KEY=sk-${'0a1b2c3d'.repeat(4)}`, 'a DeepSeek-style API key'],
      [`//registry.npmjs.org/:_authToken=npm_${'Ab1Cd2Ef3G'.repeat(3)}Hi4Jk5`, 'an npm token'],
      [`GITLAB_TOKEN=glpat-${'Ab1Cd2Ef3G'.repeat(2)}`, 'a GitLab token'],
      [`HF_TOKEN=hf_${'Ab1Cd2Ef3G'.repeat(3)}Hi4Jk`, 'a Hugging Face token'],
    ]
    for (const [line, what] of samples) {
      expect(findSecrets(`first\n${line}\n`), line).toEqual([{ line: 2, what }])
    }
  })

  it('passes over a private key header alone, as documentation shows one', () => {
    expect(findSecrets('Starts with -----BEGIN OPENSSH PRIVATE KEY----- and a body.')).toEqual([])
  })

  it('passes over placeholders and ordinary words', () => {
    expect(findSecrets(`ghp_${'x'.repeat(36)}`)).toEqual([])
    expect(findSecrets('AKIAIOSFODNN7EXAMPLE')).toEqual([])
    expect(findSecrets('Use the task-runner and the sk-learn docs.')).toEqual([])
    expect(findSecrets('-----BEGIN PUBLIC KEY-----')).toEqual([])
  })
})

describe('describe', () => {
  const MOST = LISTING_LINE_CHARS

  it('keeps a line that fits, as one line', () => {
    expect(describeText('One  line\nper change.')).toEqual({
      description: 'One line per change.',
      about: null,
    })
    const exact = 'x'.repeat(MOST)
    expect(describeText(exact)).toEqual({ description: exact, about: null })
  })

  it('takes the first sentence when it fits, keeping the whole as the about text', () => {
    const long = `Writes the changelog from merged pull requests. ${'More detail. '.repeat(12)}`
    const { description, about } = describeText(long)
    expect(description).toBe('Writes the changelog from merged pull requests.')
    expect(about).toBe(long.trim())
  })

  it('keeps a long first sentence whole, for the check to report rather than cut', () => {
    const long = 'Writes the changelog from merged pull requests, one line each, newest first.'
    expect(describeText(long)).toEqual({ description: long, about: null })
    const zh =
      '把合并过的拉取请求整理成更新日志，每条一行，最新的排在最前面，并按类型分组，再按日期排序，最后附上作者的名字，方便大家回头查看每一次的改动'
    expect(describeText(zh)).toEqual({ description: zh, about: null })
    expect(describeText('\u{1F600}'.repeat(MOST + 10)).description).not.toContain('…')
  })

  it('ends at a Chinese full stop', () => {
    const { description } = describeText(`整理更新日志。${'更多说明。'.repeat(20)}`)
    expect(description).toBe('整理更新日志。')
  })
})

describe('a listing’s text in every kind', () => {
  const LISTING = JSON.stringify({
    language: 'en',
    category: 'dev',
    tags: ['git'],
    examples: { en: ['Write the notes'], 'zh-CN': ['写说明'] },
    locales: { 'zh-CN': { name: '发布说明', description: '写发布说明。' } },
  })
  const README = { 'README.md': '# Notes\n', 'README.zh-CN.md': '# 说明\n' }

  it('reads a skill’s .kettu/listing.json and READMEs, leaving SKILL.md’s text to agents', async () => {
    await put({ 'SKILL.md': SKILL, '.kettu/listing.json': LISTING, ...README })
    const check = await checkFolder(root, APP)
    expect(check.problems).toEqual([])
    expect(check).toMatchObject({
      name: 'Changelog writer',
      description: 'One line per change.',
      language: 'en',
      category: 'dev',
      tags: ['git'],
      locales: { 'zh-CN': { name: '发布说明', description: '写发布说明。' } },
    })
    expect(check.listing).toMatchObject({
      examples: { en: ['Write the notes'], 'zh-CN': ['写说明'] },
      readmes: { original: 'README.md', byLanguage: { 'zh-CN': 'README.zh-CN.md' } },
      missingLanguages: [],
      issues: [],
    })
    expect(check.files.map((file) => file.path)).toContain('.kettu/listing.json')
  })

  it('lets a plugin’s .kettu/listing.json win over its sh.kettu entry', async () => {
    await put({
      'plugin.json': JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'review-kit',
        version: '1.0.0',
        description: 'Reviews a change.',
        extensions: {
          'sh.kettu': {
            format: 1,
            category: 'productivity',
            tags: ['old'],
            locales: { 'zh-CN': { title: '旧名字', description: '旧的简介。' } },
          },
        },
      }),
      '.kettu/listing.json': JSON.stringify({
        category: 'dev',
        locales: { 'zh-CN': { name: '审查工具' } },
      }),
    })
    const check = await checkFolder(root, APP)
    expect(check.problems).toEqual([])
    expect(check.category).toBe('dev')
    expect(check.tags).toEqual(['old'])
    expect(check.locales?.['zh-CN']).toMatchObject({ name: '审查工具', description: '旧的简介。' })
    expect(check.plugin?.titles['zh-CN']).toBe('审查工具')
  })

  it('reads an MCP server’s .kettu/listing.json beside its server.json', async () => {
    await put({
      'server.json': JSON.stringify({
        name: 'io.example/tracker',
        description: 'Tracks issues.',
        version: '1.0.0',
        remotes: [{ type: 'streamable-http', url: 'https://tracker.example.com/mcp' }],
      }),
      '.kettu/listing.json': JSON.stringify({ locales: { 'zh-CN': { name: '问题跟踪' } } }),
    })
    const check = await checkFolder(root, APP)
    expect(check.kind).toBe('mcp-server')
    expect(check.locales).toEqual({ 'zh-CN': { name: '问题跟踪' } })
    expect(check.listing?.missingLanguages).toEqual(['zh-CN'])
  })

  it('reads a workflow’s category, tags and locales', async () => {
    await put({
      'workflow.yaml': `format: 1
name: Release notes
description: Drafts the notes.
category: dev
tags: [release, notes]
locales:
  zh-CN:
    name: 发布说明
    description: 起草发布说明。
steps:
  - id: draft
    name: Draft
    prompt: Draft the notes.
    outcomes:
      - name: Done
        end: done
`,
      ...README,
    })
    const check = await checkFolder(root, APP)
    expect(check.problems).toEqual([])
    expect(check).toMatchObject({
      category: 'dev',
      tags: ['release', 'notes'],
      locales: { 'zh-CN': { name: '发布说明', description: '起草发布说明。' } },
    })
    expect(check.listing?.readmes.byLanguage).toEqual({ 'zh-CN': 'README.zh-CN.md' })
  })

  it('reads a theme’s locales and lets its package carry READMEs and listing.json', async () => {
    await put({
      'theme.json': JSON.stringify({
        kettuTheme: 2,
        name: 'Paper',
        description: 'A light paper theme.',
        version: '1.0.0',
        locales: { 'zh-CN': { name: '纸张', description: '浅色纸张主题。' } },
        light: { colors: { 'bg-app': '#ffffff' } },
      }),
      '.kettu/listing.json': JSON.stringify({ category: 'appearance' }),
      ...README,
    })
    const check = await checkFolder(root, APP)
    expect(check.problems).toEqual([])
    expect(check).toMatchObject({
      kind: 'theme',
      category: 'appearance',
      locales: { 'zh-CN': { name: '纸张', description: '浅色纸张主题。' } },
    })
    expect(check.listing?.readmes.byLanguage).toEqual({ 'zh-CN': 'README.zh-CN.md' })
  })

  it('takes an avatar pack’s README.<lang>.md and its locales', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="36" fill="currentColor"/></svg>'
    await put({
      'avatars.json': JSON.stringify({
        format: 1,
        id: 'pixel-crew',
        version: '1.0.0',
        name: { en: 'Pixel Crew', 'zh-CN': '像素小队' },
        description: 'Pixel companions.',
        avatars: [
          {
            id: 'cat',
            name: 'Cat',
            mode: 'tinted',
            defaultPalette: 'indigo',
            states: every('assets/cat.svg'),
          },
        ],
      }),
      'assets/cat.svg': svg,
      '.kettu/listing.json': JSON.stringify({ category: 'appearance' }),
      ...README,
    })
    const check = await checkFolder(root, APP)
    expect(check.problems).toEqual([])
    expect(check).toMatchObject({
      kind: 'avatar-pack',
      category: 'appearance',
      locales: { 'zh-CN': { name: '像素小队' } },
    })
    expect(check.listing?.readmes.byLanguage).toEqual({ 'zh-CN': 'README.zh-CN.md' })
  })

  it('names each avatar of a pack and the states it misses', async () => {
    const image = 'assets/cat.svg'
    const rig = {
      v: 1,
      box: [0, 0, 128, 128],
      body: {
        o: [64, 64],
        shapes: [{ k: 'circle', cx: 64, cy: 64, r: 40, fill: 'paper:m' }],
        pose: { working: { rot: 8 }, needs: { ty: -6 }, done: { ty: -2 } },
        loop: { paused: { bobY: 2 } },
      },
    }
    await put({
      'avatars.json': JSON.stringify({
        format: 1,
        id: 'pixel-crew',
        version: '1.0.0',
        name: 'Pixel Crew',
        description: 'Pixel companions.',
        avatars: [
          { id: 'cat', name: 'Cat', mode: 'tinted', states: { idle: image, working: image } },
          { id: 'dog', name: 'Dog', mode: 'tinted', states: every(image) },
          { id: 'fox', name: 'Fox', mode: 'tinted', states: { idle: image }, rig },
          {
            id: 'owl',
            name: 'Owl',
            mode: 'tinted',
            states: { idle: image, paused: image },
            rig,
          },
        ],
      }),
      [image]:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><circle cx="4" cy="4" r="3"/></svg>',
    })
    const { problems } = await checkFolder(root, APP)
    expect(problems.map((p) => [p.path, p.check, p.message.split('.')[0]])).toEqual([
      ['avatars.json', 'manifest', 'The avatar Cat (cat) is missing needs, paused, done'],
      ['avatars.json', 'manifest', 'The avatar Fox (fox) is missing paused'],
    ])
  })

  it('reports an over-long name or one line by field, without cutting it, for a first publish', async () => {
    const line = 'Drafts release notes from every pull request merged since the last tag.'
    await put({
      'SKILL.md': `---\nname: changelog-writer\ndescription: ${line}\n---\n`,
      '.kettu/listing.json': JSON.stringify({
        locales: { 'zh-CN': { name: '发布说明', description: '字'.repeat(33) } },
      }),
    })
    const check = await checkFolder(root, APP)
    expect(check.problems).toEqual([])
    expect(check.description).toBe(line)
    expect(check.listing?.issues).toEqual([
      {
        path: 'description',
        field: 'description',
        language: 'en',
        problem: 'long',
        over: 11,
        wide: false,
      },
      {
        path: 'locales.zh-CN.description',
        field: 'description',
        language: 'zh-CN',
        problem: 'long',
        over: 3,
        wide: true,
      },
    ])
    expect(listingIssueProblems(check).map((p) => p.message)).toEqual([
      'The one-line description (en) is 11 characters too long to fit on one line in a list. Shorten it: Kettu doesn’t cut it.',
      'The one-line description (zh-CN) is 3 CJK characters too long to fit on one line in a list. Shorten it: Kettu doesn’t cut it.',
    ])
  })

  it('asks for English when the original is in another language', async () => {
    await put({ 'SKILL.md': '---\nname: notes\ndescription: 写发布说明。\n---\n' })
    const check = await checkFolder(root, APP)
    expect(check.language).toBe('zh-CN')
    expect(check.listing?.issues).toEqual([
      {
        path: 'locales.en.description',
        field: 'description',
        language: 'en',
        problem: 'missing',
      },
    ])
    expect(check.listing?.missingLanguages).toEqual(['en'])
  })

  it('finds the screenshots the service will: the ones named, else .kettu/screenshots', async () => {
    const files = {
      'SKILL.md': SKILL,
      'a.png': 'x',
      '.kettu/screenshots/10.png': 'x',
      '.kettu/screenshots/2.webp': 'x',
      '.kettu/screenshots/notes.txt': 'x',
    }
    await put(files)
    const own = (await checkFolder(root, APP)).listing?.screenshots
    expect(own).toEqual(['.kettu/screenshots/2.webp', '.kettu/screenshots/10.png'])
    const screenshots = ['screenshots/10.png', 'a.png']
    await put({ ...files, '.kettu/listing.json': JSON.stringify({ screenshots }) })
    const named = (await checkFolder(root, APP)).listing?.screenshots
    expect(named).toEqual(['.kettu/screenshots/10.png', 'a.png'])
  })

  it('names each field of .kettu/listing.json that does not read', async () => {
    await put({
      'SKILL.md': SKILL,
      '.kettu/listing.json': JSON.stringify({ language: 'x y', screenshots: ['../a.png'] }),
    })
    const check = await checkFolder(root, APP)
    expect(check.problems.map((p) => [p.path, p.message])).toEqual([
      ['.kettu/listing.json', 'language must be a BCP 47 language tag, such as en or zh-CN.'],
      ['.kettu/listing.json', 'screenshots must list at most 8 paths inside the folder.'],
    ])
  })
})
