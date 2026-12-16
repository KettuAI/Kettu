import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { COMMIT, tarball } from '../testing/tarball'
import {
  extractGithubThemeFiles,
  inspectGithubRepo,
  inspectLocalPath,
  parseGithubInput,
  readSafeZipFiles,
} from './inspect'

const APP = '0.3.0'

const VALID_THEME_JSON = JSON.stringify({
  kettuTheme: 2,
  name: 'Nordic Mist',
  version: '2.0.0',
  description: 'Calm Nordic palette for light and dark work.',
  light: {
    colors: {
      'bg-app': '#f6f7f9',
      'bg-surface': '#ffffff',
      'text-primary': '#1a1f2b',
    },
  },
  dark: {
    colors: {
      'bg-app': '#161922',
      'bg-surface': '#1e2230',
      'text-primary': '#e6eaf2',
    },
  },
  options: [
    {
      id: 'accent',
      label: 'Accent',
      type: 'choice',
      default: 'ice',
      choices: [{ value: 'ice', label: 'Ice' }],
    },
  ],
})

const VALID_PLUGIN_JSON = JSON.stringify({
  $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
  name: 'jira-workspace',
  version: '1.2.0',
  description: 'Inspect and update Jira issues from Kettu.',
  extensions: { 'sh.kettu': { format: 1, title: 'Jira Workspace' } },
})

const VALID_SKILL_MD =
  '---\nname: pr-security-review\ndescription: Audits authentication and dependency boundaries.\n---\n\n# PR Security Review\n'

const VALID_WORKFLOW_YAML = [
  'format: 1',
  'name: Release Checklist',
  'description: Five-step release gate.',
  'steps:',
  '  - id: verify',
  '    name: Verify build',
  '    prompt: Run release verification.',
  '    outcomes:',
  '      - name: Done',
  '        to: approve',
  '  - id: approve',
  '    name: Maintainer sign-off',
  '    prompt: Confirm the release notes.',
  '    you_review: true',
  '    outcomes:',
  '      - name: Done',
  '        end: done',
].join('\n')

function fakeGithubFetch(gz: Buffer): typeof fetch {
  return (async () =>
    new Response(new Uint8Array(gz), {
      status: 200,
      headers: { 'content-type': 'application/gzip' },
    })) as unknown as typeof fetch
}

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-inspect-'))
})

afterEach(async () => {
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

describe('parseGithubInput', () => {
  it('accepts owner/repo shorthand, schemeless github.com paths, tree and blob URLs', () => {
    expect(parseGithubInput('acme-dev/kettu-extensions')).toMatchObject({
      owner: 'acme-dev',
      repo: 'kettu-extensions',
      ref: null,
      path: '',
      blobFile: null,
      canonicalUrl: 'https://github.com/acme-dev/kettu-extensions',
    })
    expect(parseGithubInput('github.com/acme-dev/kit/tree/v1.0.0/themes/nordic')).toMatchObject({
      owner: 'acme-dev',
      repo: 'kit',
      ref: 'v1.0.0',
      path: 'themes/nordic',
      blobFile: null,
    })
    expect(
      parseGithubInput('https://github.com/acme-dev/kit/blob/main/workflows/release.yaml'),
    ).toMatchObject({
      owner: 'acme-dev',
      repo: 'kit',
      ref: 'main',
      path: 'workflows',
      blobFile: 'workflows/release.yaml',
    })
  })

  it('rejects non-GitHub hosts, credentials, traversal segments and NUL bytes', () => {
    for (const bad of [
      '',
      'http://github.com/a/b',
      'https://evil.example/a/b',
      'https://user:pass@github.com/a/b',
      'https://github.com/a/b/tree/main/../secret',
      'https://github.com/a/b/blob/main/..\\secret',
      '../escape',
      'a/b\0c',
    ]) {
      expect(parseGithubInput(bad), bad).toBeNull()
    }
  })
})

describe('inspectGithubRepo', () => {
  it('discovers multi-package repositories without double-reporting nested plugin assets', async () => {
    const gz = gzipSync(
      tarball([
        { name: 'repo-main/README.md', data: '# Extensions\n' },
        { name: 'repo-main/plugins/jira/plugin.json', data: VALID_PLUGIN_JSON },
        // Internal skill inside plugin must not be reported separately.
        { name: 'repo-main/plugins/jira/skills/internal/SKILL.md', data: VALID_SKILL_MD },
        { name: 'repo-main/themes/nordic/theme.json', data: VALID_THEME_JSON },
        { name: 'repo-main/themes/nordic/README.md', data: '# Nordic\n' },
        { name: 'repo-main/skills/pr-security-review/SKILL.md', data: VALID_SKILL_MD },
        { name: 'repo-main/workflows/release-checklist.yaml', data: VALID_WORKFLOW_YAML },
        // Unrelated CI YAML must be ignored.
        { name: 'repo-main/.github/workflows/ci.yml', data: 'name: CI\non: push\n' },
      ]),
    )
    const { result } = await inspectGithubRepo(
      'acme-dev/kettu-extensions',
      APP,
      fakeGithubFetch(gz),
    )
    expect(result.owner).toBe('acme-dev')
    expect(result.repo).toBe('kettu-extensions')
    expect(result.commit).toBe(COMMIT)
    expect(result.items.map((item) => [item.kind, item.subpath, item.valid])).toEqual([
      ['agent-plugin', 'plugins/jira', true],
      ['skill', 'skills/pr-security-review', true],
      ['theme', 'themes/nordic', true],
      ['workflow', 'workflows/release-checklist.yaml', true],
    ])
    const theme = result.items.find((item) => item.kind === 'theme')!
    expect(theme.summary?.format).toBe(2)
    expect(theme.summary?.options).toBe(1)
    expect(theme.githubUrl).toBe(
      'https://github.com/acme-dev/kettu-extensions/tree/HEAD/themes/nordic',
    )
    const wf = result.items.find((item) => item.kind === 'workflow')!
    expect(wf.summary).toMatchObject({ steps: 2, waits: 1 })
    expect(wf.githubUrl).toBe(
      `https://github.com/acme-dev/kettu-extensions/blob/${COMMIT}/workflows/release-checklist.yaml`,
    )
  })

  it('rejects tarball path traversal and marks symlinked packages invalid', async () => {
    const traversalGz = gzipSync(tarball([{ name: 'repo-main/../../etc/passwd', data: 'nope' }]))
    await expect(
      inspectGithubRepo('acme-dev/evil', APP, fakeGithubFetch(traversalGz)),
    ).rejects.toThrow()

    const symlinkGz = gzipSync(
      tarball([
        { name: 'repo-main/theme.json', data: VALID_THEME_JSON },
        { name: 'repo-main/assets/escape.png', type: '2', link: '/etc/passwd' },
      ]),
    )
    const { result } = await inspectGithubRepo('acme-dev/sym', APP, fakeGithubFetch(symlinkGz))
    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.valid).toBe(false)
    expect(result.items[0]?.problem).toContain('Symlinks are not allowed')
  })
})

describe('extractGithubThemeFiles', () => {
  it('extracts a validated Format 2 theme package and records GitHub metadata', async () => {
    const gz = gzipSync(
      tarball([
        { name: 'repo-main/README.md', data: '# Theme repo\n' },
        { name: 'repo-main/theme.json', data: VALID_THEME_JSON },
        { name: 'repo-main/theme.css', data: '.k-thread { letter-spacing: 0.01em; }\n' },
      ]),
    )
    const extracted = await extractGithubThemeFiles(
      'https://github.com/acme-dev/nordic-mist/tree/v2.0.0',
      fakeGithubFetch(gz),
    )
    expect(extracted.files.map((file) => file.path)).toEqual(['theme.css', 'theme.json'])
    expect(extracted.github).toEqual({
      url: 'https://github.com/acme-dev/nordic-mist/tree/v2.0.0',
      repo: 'acme-dev/nordic-mist',
      ref: 'v2.0.0',
      commit: COMMIT,
    })
  })

  it('rejects GitHub themes with symlinks or unsafe external CSS URLs', async () => {
    const symlinkGz = gzipSync(
      tarball([
        { name: 'repo-main/theme.json', data: VALID_THEME_JSON },
        { name: 'repo-main/assets/bg.png', type: '2', link: '/etc/hosts' },
      ]),
    )
    await expect(
      extractGithubThemeFiles('acme-dev/bad-link', fakeGithubFetch(symlinkGz)),
    ).rejects.toThrow()

    const badCssGz = gzipSync(
      tarball([
        { name: 'repo-main/theme.json', data: VALID_THEME_JSON },
        {
          name: 'repo-main/theme.css',
          data: 'body { background: url(https://evil.example/tracker.png); }\n',
        },
      ]),
    )
    await expect(
      extractGithubThemeFiles('acme-dev/bad-css', fakeGithubFetch(badCssGz)),
    ).rejects.toThrow(/Theme validation failed/)
  })
})

describe('inspectLocalPath & readSafeZipFiles', () => {
  it('auto-detects local multi-package directories and single files', async () => {
    await put({
      'plugins/jira/plugin.json': VALID_PLUGIN_JSON,
      'themes/nordic/theme.json': VALID_THEME_JSON,
      'skills/audit/SKILL.md': VALID_SKILL_MD,
      'workflows/release.yaml': VALID_WORKFLOW_YAML,
    })
    const multi = await inspectLocalPath(root, APP)
    expect(multi.isFile).toBe(false)
    expect(multi.items.map((item) => [item.kind, item.subpath, item.valid])).toEqual([
      ['agent-plugin', 'plugins/jira', true],
      ['skill', 'skills/audit', true],
      ['theme', 'themes/nordic', true],
      ['workflow', 'workflows/release.yaml', true],
    ])

    const singleThemeFile = path.join(root, 'solo.json')
    await writeFile(singleThemeFile, VALID_THEME_JSON)
    const single = await inspectLocalPath(singleThemeFile, APP)
    expect(single.isFile).toBe(true)
    expect(single.items).toHaveLength(1)
    expect(single.items[0]).toMatchObject({ kind: 'theme', name: 'Nordic Mist', valid: true })
  })

  it('rejects symlink roots and zip path traversal / symlink entries', async () => {
    const realDir = await put({ 'theme.json': VALID_THEME_JSON }, path.join(root, 'real-theme'))
    const linkDir = path.join(root, 'link-theme')
    await symlink(realDir, linkDir)
    await expect(inspectLocalPath(linkDir, APP)).rejects.toThrow(/Symlinks are not allowed/)

    const traversalZip = new JSZip()
    traversalZip.file('xx/escape.txt', 'boom')
    const rawTraversalBuf = await traversalZip.generateAsync({ type: 'nodebuffer' })
    // Patch the raw ZIP headers in-place to embed a genuine zip-slip `../escape.txt` entry.
    const needle = Buffer.from('xx/escape.txt')
    const replacement = Buffer.from('../escape.txt')
    for (
      let pos = rawTraversalBuf.indexOf(needle);
      pos !== -1;
      pos = rawTraversalBuf.indexOf(needle, pos + 1)
    ) {
      replacement.copy(rawTraversalBuf, pos)
    }
    await expect(readSafeZipFiles(rawTraversalBuf)).rejects.toThrow(/unsafe path/i)

    const symlinkZip = new JSZip()
    symlinkZip.file('theme.json', VALID_THEME_JSON)
    symlinkZip.file('assets/link.png', '/etc/passwd', { unixPermissions: 0o120777 })
    const symlinkBuf = await symlinkZip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' })
    await expect(readSafeZipFiles(symlinkBuf)).rejects.toThrow(/symlink/i)
  })
})
