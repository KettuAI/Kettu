import { access, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  MarketCall,
  MarketResults,
  PublishListingText,
  PublishManifest,
} from '@shared/market-publish'
import { COMMIT, tarball } from '../testing/tarball'
import { changelogOf, pinLinks, readmeLead } from './github-fields'
import { GithubPublish } from './github-publish'
import { parseGithubInput } from './inspect'
import { PublishStaging } from './publish-staging'
import { MarketCallError, MarketTools, type MarketToolsDeps } from './publish-tools'

const APP = '0.3.0'
const RAW = `https://raw.githubusercontent.com/ada/kit/${COMMIT}`
const BLOB = `https://github.com/ada/kit/blob/${COMMIT}`

const SKILL = '---\nname: tidy-notes\ndescription: Tidies notes. Keeps the links.\n---\n\n# Tidy\n'
const PLUGIN = {
  $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
  name: 'issue-kit',
  version: '1.2.0',
  description: 'Reads issues.',
  license: 'Apache-2.0',
  homepage: 'https://kit.example',
  keywords: ['git', 'issues'],
  extensions: { 'sh.kettu': { format: 1, title: 'Issue Kit' } },
}
const SERVER = {
  name: 'io.example/notes',
  title: 'Notes',
  description: 'Serves notes.',
  version: '2.0.0',
  websiteUrl: 'https://notes.example',
  packages: [
    {
      registryType: 'npm',
      identifier: 'notes-mcp',
      version: '2.0.0',
      transport: { type: 'stdio' },
    },
  ],
}
const THEME = {
  kettuTheme: 2,
  name: 'Mist',
  light: { colors: { 'bg-app': '#f6f7f9', 'text-primary': '#1a1f2b' } },
}
const WORKFLOW = [
  'format: 1',
  'name: Ship it',
  'description: Ships a release.',
  'category: automation',
  'steps:',
  '  - id: ship',
  '    name: Ship',
  '    prompt: Ship it.',
  '    outcomes:',
  '      - name: Done',
  '        end: done',
].join('\n')
const MIT =
  'MIT License\n\nPermission is hereby granted, free of charge, to any person obtaining a copy'

type Files = Record<string, string | Buffer>

/** GitHub as an address without a sign-in sees it: one archive and, unless `limited`, its API. */
function fakeGithub(files: Files, options: { limited?: boolean; commit?: string } = {}) {
  const asked: string[] = []
  const gz = gzipSync(
    tarball(
      Object.entries(files).map(([name, data]) => ({ name: `kit-main/${name}`, data })),
      options.commit,
    ),
  )
  const fetcher = (async (input: string, init?: RequestInit) => {
    asked.push(input)
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    if (input.startsWith('https://codeload.github.com/ada/kit/')) {
      return new Response(new Uint8Array(gz))
    }
    if (options.limited) return new Response('', { status: 429 })
    if (input === 'https://api.github.com/repos/ada/kit') {
      return Response.json({
        description: 'A kit from GitHub.',
        homepage: 'https://ada.example',
        topics: ['unrelated', 'kubernetes'],
        license: { spdx_id: 'ISC' },
      })
    }
    if (input === 'https://api.github.com/repos/ada/kit/releases/tags/v3.1.0') {
      return Response.json({ body: 'Release words.' })
    }
    return new Response('', { status: 404 })
  }) as unknown as typeof fetch
  return {
    fetcher,
    asked,
    downloads: () => asked.filter((url) => url.startsWith('https://codeload')),
  }
}

let root: string
let staging: PublishStaging
let uploads: Extract<MarketCall, { kind: 'publish' }>[]

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-github-publish-'))
  staging = new PublishStaging({ baseDir: root })
  uploads = []
})
afterEach(() => rm(root, { recursive: true, force: true }))

function setup(files: Files, options?: Parameters<typeof fakeGithub>[1]) {
  const github = fakeGithub(files, options)
  const tools = new MarketTools({
    account: () => ({ name: 'Ada', email: 'ada@example.com' }),
    call: async <K extends MarketCall['kind']>(call: Extract<MarketCall, { kind: K }>) => {
      if (call.kind === 'publish-github') {
        throw new MarketCallError({ code: 'github_unavailable', status: 503, message: '' })
      }
      if (call.kind === 'publish') uploads.push(call as never)
      const mine = { publisher: null, listings: [], storage: { bytes: 0, limit: 1 } }
      return (call.kind === 'mine' ? mine : { id: 'x' }) as unknown as MarketResults[K]
    },
    drafts: { list: () => [], origins: () => ({}) },
    changed: () => {},
    converter: { conversionOf: () => null },
    appVersion: APP,
    home: '/home/ada',
  } as unknown as MarketToolsDeps)
  const publish = new GithubPublish({
    staging,
    appVersion: APP,
    fetcher: github.fetcher,
    check: (folder, item) => tools.checkFolder(folder, null, item),
  })
  /** What a first publish of the staged copy sends, with the page's text left as it was. */
  const sent = async (folder: string): Promise<PublishManifest> => {
    await tools.publishFolder(folder, {
      draftId: null,
      visibility: null,
      notes: null,
      ephemeral: true,
      github: staging.githubOf(folder),
    })
    return uploads.at(-1)!.manifest
  }
  return { ...github, publish, sent }
}

describe('a GitHub address', () => {
  it('takes a release page, and refuses one whose tag leaves its place', () => {
    expect(parseGithubInput('github.com/ada/kit/releases/tag/v1.0.0')).toMatchObject({
      owner: 'ada',
      repo: 'kit',
      ref: 'v1.0.0',
      tag: 'v1.0.0',
      path: '',
    })
    expect(
      parseGithubInput('https://github.com/ada/kit/releases/tag/%40ada%2Fkit%401.0.0')?.tag,
    ).toBe('@ada/kit@1.0.0')
    expect(parseGithubInput('ada/kit')?.tag).toBeNull()
    for (const bad of ['..', '%2e%2e/x', 'a/../b', 'a%00', 'a b', '%zz']) {
      expect(parseGithubInput(`https://github.com/ada/kit/releases/tag/${bad}`), bad).toBeNull()
    }
  })
})

describe('the download', () => {
  const files = {
    'skills/a/SKILL.md': SKILL,
    'skills/b/SKILL.md': SKILL.replace('tidy-notes', 'sort-notes'),
  }

  it('is one, at the commit the items were listed at', async () => {
    const { publish, downloads } = setup(files)
    const listed = await publish.plan({ url: 'ada/kit' })
    expect(listed.candidates?.map((item) => item.subpath)).toEqual(['skills/a', 'skills/b'])
    const commit = listed.github!.commit!
    for (const subpath of ['skills/a', 'skills/b']) {
      const plan = await publish.plan({ url: 'ada/kit', subpath, commit })
      expect(plan.github).toMatchObject({ commit: COMMIT, subpath })
      expect(plan.stagedPath).toBeTruthy()
    }
    expect(downloads()).toHaveLength(1)
  })

  it('is asked for again by its commit once it is gone, and no other is taken', async () => {
    const { publish, downloads } = setup(files)
    const listed = await publish.plan({ url: 'ada/kit' })
    await staging.disposeAll()
    const pick = { url: 'ada/kit', subpath: 'skills/a', commit: listed.github!.commit! }
    expect((await publish.plan(pick)).github!.commit).toBe(COMMIT)
    expect(downloads().at(-1)).toBe(`https://codeload.github.com/ada/kit/tar.gz/${COMMIT}`)
    const moved = setup(files, { commit: 'b'.repeat(40) })
    await expect(moved.publish.plan(pick)).rejects.toThrow('another commit')
  })

  it('leaves no copy of an item that is nothing to publish', async () => {
    const { publish } = setup({ 'README.md': 'Nothing here.' })
    const plan = await publish.plan({ url: 'ada/kit' })
    expect(plan).toMatchObject({ ask: null })
    expect(plan.stagedPath).toBeUndefined()
  })
})

describe('the items of a repository', () => {
  const claude = JSON.stringify({ name: 'lint-kit', version: '1.0.0', description: 'Lints.' })

  it('are those its Claude Code marketplace lists, never outside the repository', async () => {
    const { publish } = setup({
      '.claude-plugin/marketplace.json': JSON.stringify({
        name: 'kit',
        plugins: [
          { name: 'lint-kit', source: './plugins/lint' },
          { name: 'out', source: '../../etc' },
          { name: 'elsewhere', source: { source: 'github', repo: 'eve/kit' } },
          { name: 'notes', source: './more' },
        ],
      }),
      'plugins/lint/.claude-plugin/plugin.json': claude,
      'plugins/lint/skills/x/SKILL.md': SKILL,
      'more/one/SKILL.md': SKILL,
      'unlisted/SKILL.md': SKILL,
    })
    const { candidates } = await publish.plan({ url: 'ada/kit' })
    expect(candidates?.map(({ kind, name, subpath }) => [kind, name, subpath])).toEqual([
      ['agent-plugin', 'Lint kit', 'plugins/lint'],
      ['skill', 'tidy-notes', 'more/one'],
    ])
  })

  it('include avatar packs, MCP bundles and harness plugins found by walking it', async () => {
    const zip = new JSZip()
    zip.file('manifest.json', JSON.stringify({ name: 'notes', version: '1.0.0' }))
    const { publish } = setup({
      'faces/avatars.json': '{}',
      'codex/.codex-plugin/plugin.json': claude,
      'bundles/notes.mcpb': await zip.generateAsync({ type: 'nodebuffer' }),
    })
    const { candidates } = await publish.plan({ url: 'ada/kit' })
    expect(candidates).toMatchObject([
      { kind: 'mcp-server', subpath: 'bundles/notes.mcpb', name: 'notes', version: '1.0.0' },
      { kind: 'agent-plugin', subpath: 'codex' },
      { kind: 'avatar-pack', subpath: 'faces' },
    ])
  })
})

describe('the fields of an item', () => {
  const plan = async (files: Files, url = 'ada/kit') => {
    const { publish, sent } = setup(files)
    const found = await publish.plan({ url })
    return { ...found, sent: () => sent(found.stagedPath!) }
  }

  it('come from .kettu/listing.json before the manifest', async () => {
    const listing = {
      name: 'Tidy',
      description: 'Tidies.',
      license: 'MIT',
      category: 'design',
      homepage: 'https://own.example',
      examples: { en: ['Tidy my notes'] },
      locales: { 'zh-CN': { name: '整理', description: '整理笔记。' } },
    }
    const {
      ask,
      origins,
      listing: facts,
    } = await plan({
      'SKILL.md': SKILL.replace('---\n\n', 'license: ISC\n---\n\n'),
      '.kettu/listing.json': JSON.stringify(listing),
      LICENSE: MIT,
    })
    expect(ask?.item).toMatchObject({ name: 'Tidy', description: 'Tidies.' })
    expect(facts).toMatchObject({ license: 'MIT', category: 'design', homepage: listing.homepage })
    const file = { file: '.kettu/listing.json' }
    expect(origins).toMatchObject({
      name: file,
      description: file,
      license: file,
      category: file,
      homepage: file,
      examples: file,
      locales: { 'zh-CN': file },
    })
  })

  it('of a skill: SKILL.md, then the repository’s files, then GitHub', async () => {
    const { ask, origins, listing, readmes, sent } = await plan({
      'skills/tidy/SKILL.md': SKILL,
      'skills/tidy/.kettu/screenshots/2.png': 'x',
      'skills/tidy/.kettu/screenshots/10.png': 'x',
      'README.md': '# Kit\n\n![shot](docs/a.png) See [how](docs/how.md).\n',
      'README.zh-CN.md': '[说明](docs/how.md)\n',
      LICENSE: MIT,
    })
    expect(ask?.item).toMatchObject({ name: 'Tidy notes', description: 'Tidies notes.' })
    expect(listing).toMatchObject({
      language: 'en',
      license: 'MIT',
      homepage: 'https://ada.example',
      category: 'cloud',
      screenshots: ['.kettu/screenshots/2.png', '.kettu/screenshots/10.png'],
    })
    expect(origins).toMatchObject({
      name: { file: 'SKILL.md' },
      description: { file: 'SKILL.md' },
      readme: { file: 'README.md' },
      readmes: { 'zh-CN': { file: 'README.zh-CN.md' } },
      license: { file: 'LICENSE' },
      homepage: { repository: true },
      category: { repository: true },
    })
    const manifest = await sent()
    expect(manifest.about).toContain(`![shot](${RAW}/docs/a.png) See [how](${BLOB}/docs/how.md)`)
    // The page shows what goes out in other languages as it is.
    expect(readmes).toEqual({ 'zh-CN': `[说明](${BLOB}/docs/how.md)` })
    expect(manifest.locales?.['zh-CN']?.readme).toBe(readmes!['zh-CN'])
  })

  it('of a Kettu plugin', async () => {
    const { ask, origins, listing } = await plan({
      'plugin.json': JSON.stringify(PLUGIN),
      'CHANGELOG.md': '# Changes\n\n## [1.2.0] - 2026-01-01\n\n- Faster\n\n## 1.1.0\n\n- Older\n',
    })
    expect(ask).toMatchObject({ version: '1.2.0', notes: '- Faster' })
    expect(listing).toMatchObject({
      license: 'Apache-2.0',
      homepage: 'https://kit.example',
      category: 'development',
      tags: ['git', 'issues'],
    })
    const file = { file: 'plugin.json' }
    expect(origins).toMatchObject({
      version: file,
      license: file,
      homepage: file,
      category: file,
      notes: { file: 'CHANGELOG.md' },
    })
  })

  it('keep a fenced example whole in the notes the changelog gives', async () => {
    const part =
      'Upgrade steps\n```sh\n# Install the new CLI\nnpm install example@2\n```\n- Also fixes startup.'
    const { ask, origins } = await plan({
      'plugin.json': JSON.stringify(PLUGIN),
      'CHANGELOG.md': `## 1.2.0\n${part}\n## 1.1.0\n- Older\n`,
    })
    expect(ask?.notes).toBe(part)
    expect(origins?.notes).toEqual({ file: 'CHANGELOG.md' })
  })

  it('pin the images a README names by reference', async () => {
    const { sent } = await plan({
      'SKILL.md': SKILL,
      'README.md':
        '# Kit\n\n![demo][shot] ![more][two]\n\n[shot]: <assets/Demo Image.png>\n[two]: assets/demo.png?v=2\n',
    })
    const { about } = await sent()
    expect(about).toContain(`[shot]: ${RAW}/assets/Demo%20Image.png\n`)
    expect(about).toContain(`[two]: ${RAW}/assets/demo.png?v=2`)
  })

  it('of an MCP server, which has to name its own version', async () => {
    const { version, ...unversioned } = SERVER
    const { ask, origins, listing, problems } = await plan({
      'server.json': JSON.stringify(SERVER),
    })
    expect(problems).toEqual([])
    expect(ask).toMatchObject({ version, item: { name: 'Notes' } })
    expect(listing).toMatchObject({ homepage: 'https://notes.example', license: 'ISC' })
    expect(origins).toMatchObject({
      version: { file: 'server.json' },
      homepage: { file: 'server.json' },
      license: { repository: true },
    })
    const url = 'https://github.com/ada/kit/releases/tag/v3.1.0'
    const bare = await plan({ 'server.json': JSON.stringify(unversioned) }, url)
    expect(bare.ask?.version).toBeNull()
    expect(bare.problems).not.toEqual([])
  })

  it('take the version and notes a release gives what names none', async () => {
    const url = 'https://github.com/ada/kit/releases/tag/v3.1.0'
    const unversioned = { ...PLUGIN, version: undefined }
    for (const files of [
      { 'SKILL.md': SKILL },
      { 'theme.json': JSON.stringify(THEME) },
      { 'plugin.json': JSON.stringify(unversioned) },
    ] as Files[]) {
      const { ask, origins, problems, sent } = await plan(files, url)
      expect(problems).toEqual([])
      expect(ask).toMatchObject({ version: '3.1.0', notes: 'Release words.' })
      expect(origins?.notes).toEqual({ release: 'v3.1.0' })
      expect((await sent()).version).toBe('3.1.0')
    }
  })

  it('of a workflow', async () => {
    const { ask, origins, listing } = await plan({ 'workflow.yaml': WORKFLOW })
    expect(ask).toMatchObject({ version: '1.0.0', item: { name: 'Ship it' } })
    expect(listing?.category).toBe('automation')
    expect(origins).toMatchObject({
      name: { file: 'workflow.yaml' },
      category: { file: 'workflow.yaml' },
    })
  })

  it('of a theme, whose one line comes from the README, else from GitHub', async () => {
    const theme = { 'theme.json': JSON.stringify(THEME) }
    const own = await plan({
      ...theme,
      'README.md': '# Mist\n\n[![ci](b.svg)](ci)\n\nA **calm** theme. And more.\n',
    })
    expect(own.problems).toEqual([])
    expect(own.ask?.item.description).toBe('A calm theme.')
    expect(own.origins?.description).toEqual({ file: 'README.md' })
    expect(own.listing?.category).toBeNull()
    const bare = await plan(theme)
    expect(bare.ask?.item.description).toBe('A kit from GitHub.')
    expect(bare.origins?.description).toEqual({ repository: true })
  })

  it('of a Claude Code plugin, kept for the plugin it converts into', async () => {
    const { publish } = setup({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'lint', license: 'MIT' }),
    })
    const plan = await publish.plan({ url: 'ada/kit' })
    expect(plan.convertible).toBe('claude-code')
    expect(staging.githubOf(plan.stagedPath!)?.manifest).toMatchObject({
      path: '.claude-plugin/plugin.json',
      license: 'MIT',
    })
  })

  it('leave the publish as it was while GitHub answers nothing but the archive', async () => {
    const { publish, sent } = setup({ 'SKILL.md': SKILL }, { limited: true })
    const plan = await publish.plan({ url: 'ada/kit' })
    expect(plan.problems).toEqual([])
    expect(plan.listing).toMatchObject({ license: null, homepage: null, category: null })
    expect(await sent(plan.stagedPath!)).toMatchObject({ slug: 'tidy-notes', version: '1.0.0' })
    expect(uploads[0]!.files.map((file) => file.path)).toEqual(['SKILL.md'])
    await staging.discard(plan.stagedPath!)
    await expect(access(plan.stagedPath!)).rejects.toThrow()
  })
})

/** Code blocks with a link and words in them, each closed only by its last line. */
const FENCED = [
  '````md\n```\n[x](d.md)\n```\n````',
  '~~~~md\n~~~\n[x](d.md)\n~~~\n~~~~',
  '~~~md\n```\n[x](d.md)\n```\n~~~',
  '```md\n``` not closed\n[x](d.md)\n`````',
  '   ````md title="a"\n```\n[x](d.md)\n```\n  ````',
  '- ````md\n  ```\n  [x](d.md)\n  ```\n  ````',
  '1. Run\n\n   ````md\n   ```\n   [x](d.md)\n   ```\n   ````',
  '> ````md\n> ```\n> [x](d.md)\n> ```\n> ````',
  '    ```\n    [x](d.md)\n    ```',
]

describe('pinLinks', () => {
  const pin = (text: string, folder = 'a/b') =>
    pinLinks(text, { owner: 'ada', repo: 'kit' }, COMMIT, folder)

  it('points relative links at the commit over https', () => {
    expect(pin('[x](../c.md#top "t")')).toBe(`[x](${BLOB}/a/c.md#top "t")`)
    expect(pin('![x](/i%20j.png?raw=true)')).toBe(`![x](${RAW}/i%20j.png)`)
    expect(pin('[![x](i.png)](d.md)')).toBe(`[![x](${RAW}/a/b/i.png)](${BLOB}/a/b/d.md)`)
    expect(pin('[x]: d.md')).toBe(`[x]: ${BLOB}/a/b/d.md`)
    expect(pin('<img width="1" src="i.png"><a href=\'d.md\'>')).toBe(
      `<img width="1" src="${RAW}/a/b/i.png"><a href='${BLOB}/a/b/d.md'>`,
    )
  })

  it('tells an image definition by its path alone and keeps its query', () => {
    for (const [target, pinned] of [
      ['<i j.png>', `${RAW}/a/b/i%20j.png`],
      ['i.png?v=2', `${RAW}/a/b/i.png?v=2`],
      ['<i.svg?v=2#dark>', `${RAW}/a/b/i.svg?v=2#dark`],
      ['d.md?from=i.png', `${BLOB}/a/b/d.md?from=i.png`],
      ['<d.md#i.png>', `${BLOB}/a/b/d.md#i.png`],
    ] as const) {
      expect(pin(`[x]: ${target}`), target).toBe(`[x]: ${pinned}`)
    }
  })

  it('points a definition an image uses at the file, whatever its extension', () => {
    const raw = `[My Shot]: ${RAW}/a/b/shot?v=2 "t"`
    for (const use of [
      '![x][my  shot]',
      '![My Shot][]',
      '![my shot]',
      '[![x [y]][my shot]](d.md)',
      '![x][my shot] and [file][my shot]',
    ]) {
      expect(pin(`${use}\n\n[My Shot]: shot?v=2 "t"`), use).toContain(raw)
    }
    for (const use of [
      '[x][my shot]',
      '`![x][my shot]`',
      '\\![x][my shot]',
      '![my shot](i.png)',
      '![my shot][other]',
    ]) {
      expect(pin(`${use}\n\n[My Shot]: shot`), use).toContain(`[My Shot]: ${BLOB}/a/b/shot`)
    }
  })

  it('leaves code, other addresses and paths out of the repository as they are', () => {
    for (const text of [
      '`[x](d.md)`',
      '```md\n[x](d.md)\n```',
      '[x](#top)',
      '[x](http://a.example/d.md)',
      '[x](javascript:alert(1))',
      '[x](//a.example/d.md)',
      '![x](data:image/png;base64,AA==)',
      '[x](../../../d.md)',
      '[x](%2e%2e/%2e%2e/%2e%2e/d.md)',
      '[x](..\\d.md)',
    ]) {
      expect(pin(text), text).toBe(text)
    }
    expect(pin('[x](../d.md)', '')).toBe('[x](../d.md)')
  })

  it('leaves a code block whole and points what follows it', () => {
    for (const text of FENCED) {
      for (const block of [text, text.replace(/\n/g, '\r\n')]) {
        const pinned = `${block}\n\n[y](${BLOB}/a/b/e.md)\n`
        expect(pin(`${block}\n\n[y](e.md)\n`), block).toBe(pinned)
      }
    }
    for (const text of ['```md\n[x](d.md)\n\n[y](e.md)', '~~~~\n~~~\n[x](d.md)\n````\n']) {
      expect(pin(text), text).toBe(text)
    }
  })

  it('leaves code spans of any length as they are', () => {
    for (const text of [
      '`` ` [x](d.md) ``',
      '```[x](d.md)```',
      'Run\n    ```\n    [x](d.md)\n    ```',
    ]) {
      expect(pin(text), text).toBe(text)
      expect(pin(`${text} [y](e.md)`), text).toBe(`${text} [y](${BLOB}/a/b/e.md)`)
    }
  })
})

describe('readmeLead', () => {
  it('takes the first prose outside code blocks', () => {
    for (const text of FENCED) {
      for (const block of [text, text.replace(/\n/g, '\r\n')]) {
        expect(readmeLead(`# Kit\n\n${block}\n\nA **calm** kit.\n`), block).toBe('A calm kit.')
      }
    }
    expect(readmeLead('# Kit\n\n```sh\nnpm i\n\nNot prose.')).toBeNull()
  })
})

describe('changelogOf', () => {
  it('takes the part under the version’s own heading', () => {
    const text = '## 1.10.0\n\nTen\n\n## v1.1.0 (now)\n\n### Fixed\n\n- One\n\n## 1.0.0\n\nOld'
    expect(changelogOf(text, '1.1.0')).toBe('### Fixed\n\n- One')
    expect(changelogOf(text, '1.0.0')).toBe('Old')
    expect(changelogOf(text, '0.1.0')).toBeNull()
  })

  it('takes headings inside fenced code as text', () => {
    for (const part of [
      '```sh\n# Install\n```\n- After',
      '~~~sh\n# Install\n```\n## 1.1.0\n~~~\n- After',
      '````md\n```\n## 1.1.0\n```\n````\n- After',
      '```md\n# One\n``` not closed\n## 1.1.0\n`````\n- After',
      '   ```sh\n# Install\n  ```\n- After',
      '- ```sh\n  # Install\n  ```\n- After',
      '1. Run\n\n   ```sh\n   # Install\n   ```\n2. After',
      '### Fixed\n\n```sh\n# Install\n```',
    ]) {
      const text = `# Changes\n\n## 1.2.0\n${part}\n## 1.1.0\n- Older\n`
      expect(changelogOf(text, '1.2.0'), part).toBe(part.trim())
      expect(changelogOf(text, '1.1.0'), part).toBe('- Older')
      expect(changelogOf(text.replace(/\n/g, '\r\n'), '1.2.0'), part).toBe(part.trim())
    }
  })

  it('finds the version past a fenced heading that names it', () => {
    const fake = '# Changes\n\n~~~md\n## 1.2.0\n- Fake\n~~~\n'
    expect(changelogOf(`${fake}\n## 1.2.0\n- Real\n\n# Older\n- Old`, '1.2.0')).toBe('- Real')
    expect(changelogOf(fake, '1.2.0')).toBeNull()
  })

  it('takes a fence that is never closed to the end', () => {
    const part = '- Note\n```sh\n# Install\n## 1.1.0\n- Older'
    expect(changelogOf(`## 1.2.0\n${part}\n`, '1.2.0')).toBe(part)
    expect(changelogOf(`## 1.2.0\n${part}\n`, '1.1.0')).toBeNull()
  })
})

describe('a listing that follows its repository', () => {
  const files = {
    'SKILL.md': SKILL,
    'README.md': '# Tidy\n\nLong words.\n',
    '.kettu/listing.json': JSON.stringify({
      license: 'MIT',
      locales: { 'zh-CN': { name: '整理', description: '整理笔记。' } },
    }),
  }
  const failure =
    (code: string, status: number, more = {}) =>
    () => {
      throw new MarketCallError({ code, status, message: code, ...more })
    }

  function service(answers: Record<string, (call: never) => unknown>, listings: unknown[] = []) {
    const calls: MarketCall[] = []
    const { fetcher } = fakeGithub(files)
    const tools = new MarketTools({
      account: () => ({ name: 'Ada', email: 'ada@example.com' }),
      call: async (call: MarketCall) => {
        calls.push(call)
        const mine = { publisher: null, listings, storage: { bytes: 0, limit: 1 } }
        return call.kind === 'mine' ? mine : (answers[call.kind]?.(call as never) ?? { id: 'x' })
      },
      drafts: { list: () => [], origins: () => ({}) },
      changed: () => {},
      converter: { conversionOf: () => null },
      appVersion: APP,
      home: '/home/ada',
    } as unknown as MarketToolsDeps)
    const publish = new GithubPublish({
      staging,
      appVersion: APP,
      fetcher: (async (url: string, init?: RequestInit) =>
        url.endsWith('/releases/latest')
          ? Response.json({ tag_name: 'v3.1.0', body: 'Release words.' })
          : fetcher(url, init)) as typeof fetch,
      check: (folder, item) => tools.checkFolder(folder, null, item),
      access: (repository) => tools.githubAccess(repository),
    })
    const send = (folder: string, listing: PublishListingText | null = null) =>
      tools.publishFolder(folder, {
        draftId: null,
        visibility: null,
        notes: null,
        listing,
        ephemeral: true,
        github: staging.githubOf(folder),
      })
    const of = <K extends MarketCall['kind']>(kind: K) =>
      calls.filter((call): call is Extract<MarketCall, { kind: K }> => call.kind === kind)
    return { publish, send, calls, of }
  }

  it.each([
    ['503', 'github_unavailable', 503],
    ['404', 'not_found', 404],
  ])('is published as a copy, as before, when the service answers %s', async (_, code, status) => {
    const { publish, send, of } = service({
      'github-access': () => ({ state: 'unsupported' }),
      'publish-github': failure(code, status),
    })
    // Nothing of following is offered, and a lone item goes straight to its page.
    const plan = await publish.plan({ url: 'ada/kit' })
    expect(plan.github).not.toHaveProperty('access')
    expect(plan.github).not.toHaveProperty('follow')
    expect(plan.github).not.toHaveProperty('tag')
    await send(plan.stagedPath!)
    expect(of('publish')).toHaveLength(1)

    // The service was not asked before, as when the account had no publisher name yet.
    const unasked = service({
      'github-access': () => ({ state: 'unknown' }),
      'publish-github': failure(code, status),
    })
    const again = await unasked.publish.plan({ url: 'ada/kit' })
    await unasked.send(again.stagedPath!, { name: 'Mine' })
    expect(unasked.of('publish-github')).toHaveLength(1)
    const [copy] = unasked.of('publish')
    expect(copy!.manifest).toMatchObject({ name: 'Mine', version: '1.0.0' })
    expect(copy!.files.map((file) => file.path)).toContain('SKILL.md')
    expect(unasked.of('update')).toHaveLength(0)
  })

  it('never falls back to a copy when the service refuses the account or GitHub is down', async () => {
    for (const refused of [
      failure('github_permission', 403, { role: 'read' }),
      failure('github_unavailable', 502),
      failure('signed_out', 401),
    ]) {
      const { publish, send, of } = service({
        'github-access': () => ({ state: 'unknown' }),
        'publish-github': refused,
      })
      const plan = await publish.plan({ url: 'ada/kit' })
      await expect(send(plan.stagedPath!)).rejects.toThrow()
      expect(of('publish')).toHaveLength(0)
    }
  })

  it('is read by the service at the commit it was checked at, following the release', async () => {
    const { publish, send, of } = service({ 'github-access': () => ({ state: 'ok' }) })
    const listed = await publish.plan({ url: 'ada/kit' })
    expect(listed.github).toMatchObject({ follow: 'release', tag: 'v3.1.0' })
    expect(listed.candidates).toHaveLength(1)
    // The branch at the same commit, listed since, holds no notes of the release.
    await publish.plan({ url: 'ada/kit', follow: 'branch' })
    const plan = await publish.plan({
      url: 'https://github.com/ada/kit/releases/tag/v3.1.0',
      subpath: '',
      commit: COMMIT,
      follow: 'release',
    })
    expect(plan.ask?.notes).toBe('Release words.')
    // Its only item has the repository's own README, as when it is not picked from a list.
    expect(plan.about).toContain('Long words.')
    await send(plan.stagedPath!)
    expect(of('publish-github')[0]).toMatchObject({
      manifest: { version: '3.1.0' },
      source: {
        repository: 'https://github.com/ada/kit/releases/tag/v3.1.0',
        ref: COMMIT,
        follow: 'release',
      },
    })
    expect(of('publish')).toHaveLength(0)
  })

  it('has what its publisher changed set on the listing, so that only that stops following', async () => {
    const { publish, send, of } = service({ 'github-access': () => ({ state: 'ok' }) })
    const plan = await publish.plan({
      url: 'ada/kit',
      subpath: '',
      commit: COMMIT,
      follow: 'branch',
    })
    await send(plan.stagedPath!, {
      name: 'My name',
      license: 'ISC',
      locales: { 'zh-CN': { name: '整理', description: '我写的。' } },
    })
    const [sent] = of('publish-github')
    expect(sent!.manifest).toMatchObject({
      name: 'Tidy notes',
      license: 'MIT',
      locales: { 'zh-CN': { name: '整理', description: '整理笔记。' } },
    })
    expect(of('update')[0]!.change).toEqual({ name: 'My name', license: 'ISC' })
    expect(of('text')).toEqual([
      { kind: 'text', id: 'x', locale: 'zh-CN', text: { description: '我写的。' } },
    ])
  })

  it('publishes a waiting version as that, and never as a copy', async () => {
    const listing = {
      id: 'abcdefgh23',
      slug: 'old-slug',
      handle: 'ada',
      kind: 'skill',
      versions: [],
      installs: { total: 0 },
    }
    const { publish, send, of } = service({ 'publish-draft': failure('not_found', 404) }, [listing])
    const plan = await publish.plan(
      { url: 'ada/kit', subpath: '', commit: COMMIT, follow: 'branch' },
      { listing: listing.id, id: 'd1' },
    )
    expect(plan.ask?.listingId).toBe(listing.id)
    await expect(send(plan.stagedPath!)).rejects.toThrow()
    expect(of('publish-draft')[0]).toMatchObject({
      id: listing.id,
      draft: 'd1',
      manifest: { slug: 'old-slug', license: 'MIT' },
    })
    expect(of('publish')).toHaveLength(0)
  })

  it('refuses a release whose tag is not the version the files say', async () => {
    const { publish } = service({})
    const plan = await publish.plan({ url: 'ada/kit', subpath: '', commit: COMMIT })
    expect(plan.problems).toEqual([])
    const plugin = setup({ 'plugin.json': JSON.stringify(PLUGIN) })
    const url = 'https://github.com/ada/kit/releases/tag/v3.1.0'
    const other = await plugin.publish.plan({ url, follow: 'release' })
    expect(other.problems.map((item) => item.message).join()).toContain('v3.1.0')
    expect((await plugin.publish.plan({ url })).problems).toEqual([])
  })
})
