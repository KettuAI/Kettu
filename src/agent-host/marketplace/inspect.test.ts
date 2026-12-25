import { randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { crc32, deflateRawSync, gzipSync } from 'node:zlib'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { THEME_PACKAGE_MAX_BYTES } from '@shared/themes'
import { combineMcpConfigTexts } from '@shared/market-inspect'
import { HostError } from '../errors'
import { COMMIT, tarball } from '../testing/tarball'
import {
  extractGithubThemeFiles,
  inspectGithubRepo,
  inspectGithubToAdd,
  inspectLocalPath,
  parseGithubInput,
  readSafeZipFiles,
} from './inspect'
import { parseMcpPaste } from './mcp-paste'
import { SERVER_JSON_MAX_BYTES } from './server-json'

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
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-inspect-'))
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

  it('rejects non-GitHub hosts, credentials, traversal segments, malformed percent-encoding and NUL bytes', () => {
    for (const bad of [
      '',
      'http://github.com/a/b',
      'https://evil.example/a/b',
      'https://user:pass@github.com/a/b',
      'https://github.com/a/b/tree/main/../secret',
      'https://github.com/a/b/blob/main/..\\secret',
      'https://github.com/%E0%A4%A/repo',
      'https://github.com/owner/repo/tree/main/%zz',
      'https://github.com/owner/%',
      'https://github.com/%E0%A4%A/repo/releases/tag/v1.0',
      '../escape',
      'a/b\0c',
    ]) {
      expect(parseGithubInput(bad), bad).toBeNull()
    }
  })

  it('rejects malformed percent-encoded GitHub URLs with invalid_params instead of URIError', async () => {
    const noopFetch = (async () => {
      throw new Error('fetch should not be called for invalid GitHub URLs')
    }) as unknown as typeof fetch
    for (const bad of [
      'https://github.com/%E0%A4%A/repo',
      'https://github.com/owner/repo/tree/main/%zz',
      'https://github.com/owner/%',
    ]) {
      await expect(inspectGithubRepo(bad, APP, noopFetch)).rejects.toMatchObject({
        name: 'HostError',
        code: 'invalid_params',
        message: 'Enter a valid GitHub repository URL or owner/repo.',
      })
      await expect(inspectGithubToAdd(bad, APP, noopFetch)).rejects.toBeInstanceOf(HostError)
      await expect(inspectGithubToAdd(bad, APP, noopFetch)).rejects.toMatchObject({
        code: 'invalid_params',
        message: 'Enter a valid GitHub repository URL or owner/repo.',
      })
      await expect(extractGithubThemeFiles(bad, noopFetch)).rejects.toMatchObject({
        code: 'invalid_params',
        message: 'Enter a valid GitHub repository URL or owner/repo.',
      })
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
    expect(extracted.files.map((file) => file.path)).toEqual([
      'README.md',
      'theme.css',
      'theme.json',
    ])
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

  it('rejects oversized declared entries without inflating and aborts mid-stream on forged sizes', async () => {
    // Declared uncompressed size over maxBytes fails before any decompression runs.
    const declaredSpy = vi.spyOn(pako.Inflate.prototype, 'push')
    const declaredBomb = rawZip([
      { name: 'theme.json', data: Buffer.from(VALID_THEME_JSON) },
      { name: 'big.bin', data: Buffer.alloc(2 * 1024 * 1024) },
    ])
    await expect(
      readSafeZipFiles(declaredBomb, { maxBytes: 1024 * 1024, maxFiles: 10 }),
    ).rejects.toThrow(/Unpacked archive exceeds/)
    expect(declaredSpy).not.toHaveBeenCalled()
    declaredSpy.mockRestore()

    // Forged small uncompressedSize is caught while streaming before the full entry is inflated.
    // Interleave 16 KiB random slices with 112 KiB zero runs so compressed bytes stay under 1 MB
    // while uncompressed output reaches 4 MB across ~32 compressed chunks.
    const compressibleBomb = (blocks: number): Buffer =>
      Buffer.concat(
        Array.from({ length: blocks }, () =>
          Buffer.concat([randomBytes(16 * 1024), Buffer.alloc(112 * 1024)]),
        ),
      )

    const streamSpy = vi.spyOn(pako.Inflate.prototype, 'push')
    const forgedBomb = rawZip([
      { name: 'theme.json', data: Buffer.from(VALID_THEME_JSON) },
      { name: 'bomb.bin', data: compressibleBomb(32), size: 100 },
    ])
    expect(forgedBomb.byteLength).toBeLessThan(1024 * 1024)
    const chunks = Math.ceil(forgedBomb.byteLength / (16 * 1024))
    expect(chunks).toBeGreaterThan(20)
    await expect(
      readSafeZipFiles(forgedBomb, { maxBytes: 1024 * 1024, maxFiles: 10 }),
    ).rejects.toThrow(/Unpacked archive exceeds/)
    expect(streamSpy.mock.calls.length).toBeGreaterThan(0)
    expect(streamSpy.mock.calls.length).toBeLessThan(chunks / 2)
    streamSpy.mockRestore()

    // Running total is enforced across multiple entries as soon as the second entry overflows it.
    const runningSpy = vi.spyOn(pako.Inflate.prototype, 'push')
    const multiEntryBomb = rawZip([
      { name: 'first.bin', data: Buffer.alloc(600 * 1024) },
      { name: 'second.bin', data: compressibleBomb(24), size: 100 },
    ])
    expect(multiEntryBomb.byteLength).toBeLessThan(1024 * 1024)
    const totalChunks = Math.ceil(multiEntryBomb.byteLength / (16 * 1024))
    expect(totalChunks).toBeGreaterThan(15)
    await expect(
      readSafeZipFiles(multiEntryBomb, { maxBytes: 1024 * 1024, maxFiles: 10 }),
    ).rejects.toThrow(/Unpacked archive exceeds/)
    expect(runningSpy.mock.calls.length).toBeGreaterThan(0)
    expect(runningSpy.mock.calls.length).toBeLessThan(totalChunks / 2)
    runningSpy.mockRestore()

    // Corrupted CRC32 is rejected, while legitimate 0-byte files still unpack cleanly.
    const badCrc = rawZip([{ name: 'theme.json', data: Buffer.from(VALID_THEME_JSON), crc: 1234 }])
    await expect(readSafeZipFiles(badCrc)).rejects.toThrow(/Not a valid \.zip archive/)

    const emptyEntryZip = new JSZip()
    emptyEntryZip.file('theme.json', VALID_THEME_JSON)
    emptyEntryZip.file('assets/.gitkeep', '')
    const emptyBuf = await emptyEntryZip.generateAsync({ type: 'nodebuffer' })
    const unpacked = await readSafeZipFiles(emptyBuf)
    expect(unpacked.find((file) => file.path === 'assets/.gitkeep')?.data.byteLength).toBe(0)
  })

  it('rejects oversized local .zip files before reading them into memory', async () => {
    const bigZip = path.join(root, 'oversized.zip')
    await writeFile(bigZip, Buffer.alloc(0))
    await truncate(bigZip, THEME_PACKAGE_MAX_BYTES + 1)
    if (process.platform !== 'win32') await chmod(bigZip, 0o000)
    try {
      await expect(inspectLocalPath(bigZip, APP)).rejects.toThrow(/Archive exceeds/)
    } finally {
      if (process.platform !== 'win32') await chmod(bigZip, 0o600)
    }
  })

  it('reports readable problems for invalid or unrecognized local .json files', async () => {
    const brokenJson = path.join(root, 'broken.json')
    await writeFile(brokenJson, 'not json{{{', 'utf8')
    const brokenRes = await inspectLocalPath(brokenJson, APP)
    expect(brokenRes.items).toEqual([])
    expect(brokenRes.problem).toMatch(/JSON/i)
    expect(brokenRes.problem).not.toBe('not-json')

    const unrecognizedJson = path.join(root, 'other.json')
    await writeFile(unrecognizedJson, '{"name":123}', 'utf8')
    const unrecognizedRes = await inspectLocalPath(unrecognizedJson, APP)
    expect(unrecognizedRes.items).toEqual([])
    expect(unrecognizedRes.problem).toMatch(/theme\.json|server\.json|plugin\.json/i)
    expect(unrecognizedRes.problem).not.toBe('not-theme')

    const invalidTheme = path.join(root, 'bad-theme.json')
    await writeFile(invalidTheme, JSON.stringify({ kettuTheme: 2, name: 123 }), 'utf8')
    const invalidThemeRes = await inspectLocalPath(invalidTheme, APP)
    expect(invalidThemeRes.items).toHaveLength(1)
    expect(invalidThemeRes.items[0]?.valid).toBe(false)
    expect(invalidThemeRes.items[0]?.problem).toMatch(/name/i)
    expect(invalidThemeRes.items[0]?.problem).not.toMatch(/^invalid-field\b/)

    const barePluginManifest = path.join(root, 'plugin.json')
    await writeFile(barePluginManifest, VALID_PLUGIN_JSON, 'utf8')
    const barePluginRes = await inspectLocalPath(barePluginManifest, APP)
    expect(barePluginRes.items).toEqual([])
    expect(barePluginRes.problem).toMatch(/folder|\.zip/i)
  })

  it('parses server.json consistently across local folder, single file, zip, and GitHub, and reports problems when unrunnable', async () => {
    const npmServer = {
      name: 'io.github.acme/weather',
      title: 'Weather MCP',
      version: '1.2.0',
      description: 'Forecast tools.',
      packages: [
        {
          registryType: 'npm',
          identifier: '@acme/weather-mcp',
          version: '1.2.0',
          transport: { type: 'stdio' },
          environmentVariables: [{ name: 'WEATHER_KEY', isRequired: true, isSecret: true }],
        },
      ],
    }
    const remoteServer = {
      name: 'com.acme/docs',
      version: '0.5.0',
      remotes: [{ type: 'streamable-http', url: 'https://docs.acme.example/mcp' }],
    }
    const unrunnableServer = {
      name: 'com.acme/empty',
      version: '1.0.0',
      packages: [
        {
          registryType: 'nuget',
          identifier: 'Acme.Empty',
          version: '1.0.0',
          transport: { type: 'stdio' },
        },
      ],
    }

    // 1. Local folder containing server.json
    const folderDir = await put(
      { 'server.json': JSON.stringify(npmServer) },
      path.join(root, 'weather-folder'),
    )
    const folderRes = await inspectLocalPath(folderDir, APP)
    expect(folderRes.items).toHaveLength(1)
    expect(folderRes.items[0]).toMatchObject({
      kind: 'mcp-server',
      name: 'Weather MCP',
      version: '1.2.0',
      valid: true,
    })
    expect(folderRes.items[0]?.mcpConfigText).toBeTruthy()

    // 2. Local single file server.json
    const singleFile = path.join(root, 'single', 'server.json')
    await mkdir(path.dirname(singleFile), { recursive: true })
    await writeFile(singleFile, JSON.stringify(remoteServer), 'utf8')
    const fileRes = await inspectLocalPath(singleFile, APP)
    expect(fileRes.items).toHaveLength(1)
    expect(fileRes.items[0]).toMatchObject({
      kind: 'mcp-server',
      version: '0.5.0',
      valid: true,
    })
    expect(fileRes.items[0]?.mcpConfigText).toBeTruthy()

    // 3. Local .zip containing server.json (inside wrapper folder)
    const zip = new JSZip()
    zip.file('weather-pkg/server.json', JSON.stringify(npmServer))
    const zipPath = path.join(root, 'weather.zip')
    await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))
    const zipRes = await inspectLocalPath(zipPath, APP)
    expect(zipRes.items).toHaveLength(1)
    expect(zipRes.items[0]).toMatchObject({
      kind: 'mcp-server',
      name: 'Weather MCP',
      valid: true,
    })
    expect(zipRes.items[0]?.mcpConfigText).toBe(folderRes.items[0]?.mcpConfigText)

    // 4. GitHub repository containing server.json
    const gz = gzipSync(
      tarball([{ name: 'repo-main/servers/weather/server.json', data: JSON.stringify(npmServer) }]),
    )
    const { result: ghRes } = await inspectGithubRepo('acme/mcp-servers', APP, fakeGithubFetch(gz))
    expect(ghRes.items).toHaveLength(1)
    expect(ghRes.items[0]).toMatchObject({
      kind: 'mcp-server',
      name: 'Weather MCP',
      valid: true,
    })
    expect(ghRes.items[0]?.mcpConfigText).toBe(folderRes.items[0]?.mcpConfigText)

    // 5. Multi-package .zip with nested server.json entries and round-trip into parseMcpPaste
    const multiZip = new JSZip()
    multiZip.file('servers/weather/server.json', JSON.stringify(npmServer))
    multiZip.file('servers/docs/server.json', JSON.stringify(remoteServer))
    const multiZipPath = path.join(root, 'multi-servers.zip')
    await writeFile(multiZipPath, await multiZip.generateAsync({ type: 'nodebuffer' }))
    const multiZipRes = await inspectLocalPath(multiZipPath, APP)
    expect(multiZipRes.items).toHaveLength(2)
    const combinedText = combineMcpConfigTexts(multiZipRes.items.map((item) => item.mcpConfigText!))
    const parsedFromZip = parseMcpPaste(combinedText)
    expect(parsedFromZip.map((entry) => entry.name).sort()).toEqual(['docs', 'weather'])

    // 6. Unrunnable server.json reports a clear problem instead of silently appearing valid
    const badFile = path.join(root, 'bad', 'server.json')
    await mkdir(path.dirname(badFile), { recursive: true })
    await writeFile(badFile, JSON.stringify(unrunnableServer), 'utf8')
    const badRes = await inspectLocalPath(badFile, APP)
    expect(badRes.items).toHaveLength(1)
    expect(badRes.items[0]?.valid).toBe(false)
    expect(badRes.items[0]?.mcpConfigText).toBeUndefined()
    expect(badRes.items[0]?.problem).toBeTruthy()

    // 7. Oversized server.json in a local folder fails cleanly without blowing preview limits
    const hugeDir = path.join(root, 'huge-server')
    await mkdir(hugeDir, { recursive: true })
    await writeFile(
      path.join(hugeDir, 'server.json'),
      JSON.stringify({ ...npmServer, description: 'x'.repeat(SERVER_JSON_MAX_BYTES + 64) }),
      'utf8',
    )
    const hugeRes = await inspectLocalPath(hugeDir, APP)
    expect(hugeRes.items).toHaveLength(1)
    expect(hugeRes.items[0]?.valid).toBe(false)
    expect(hugeRes.items[0]?.problem).toMatch(/size limit/i)
  })
})
