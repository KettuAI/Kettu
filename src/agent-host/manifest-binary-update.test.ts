import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmod, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import {
  AGY_MANIFEST_UPDATE,
  agyDefaultTarget,
  agyManifestUrls,
  installManifestBinary,
  parseAgyManifest,
} from './manifest-binary-update'
import type { Fetch } from './proxy-fetch'
import { tempFolder } from './testing/temp'

const execFileAsync = promisify(execFile)

function sha512(data: Buffer | string): string {
  return createHash('sha512').update(data).digest('hex')
}

describe('Antigravity release manifest URLs and parser', () => {
  it('maps macOS, Linux, Linux musl, and Windows architectures to official manifest endpoints', () => {
    expect(agyManifestUrls('win32', 'x64')).toEqual([
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json',
    ])
    expect(agyManifestUrls('win32', 'arm64')).toEqual([
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_arm64.json',
    ])
    expect(agyManifestUrls('darwin', 'arm64')).toEqual([
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json',
    ])
    expect(agyManifestUrls('linux', 'x64', false)).toEqual([
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json',
    ])
    expect(agyManifestUrls('linux', 'x64', true)).toEqual([
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64_musl.json',
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json',
    ])
    expect(agyManifestUrls('darwin', 'ia32')).toEqual([])
  })

  it('validates version, trusted HTTPS download host, and 128-hex SHA-512', () => {
    const digest = sha512('binary')
    const valid = parseAgyManifest(
      JSON.stringify({
        version: '1.5.20',
        url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20/windows-x64/cli_windows_x64.exe',
        sha512: digest.toUpperCase(),
      }),
    )
    expect(valid).toEqual({
      version: '1.5.20',
      url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20/windows-x64/cli_windows_x64.exe',
      sha512: digest,
    })

    // Rejects untrusted download hosts, non-HTTPS URLs, and malformed SHA-512 digests.
    expect(
      parseAgyManifest(
        JSON.stringify({
          version: '1.5.20',
          url: 'https://evil.example/cli_windows_x64.exe',
          sha512: digest,
        }),
      ),
    ).toBeNull()
    expect(
      parseAgyManifest(
        JSON.stringify({
          version: '1.5.20',
          url: 'http://storage.googleapis.com/cli.exe',
          sha512: digest,
        }),
      ),
    ).toBeNull()
    expect(
      parseAgyManifest(
        JSON.stringify({
          version: '1.5.20',
          url: 'https://storage.googleapis.com/cli.exe',
          sha512: 'not-a-sha512',
        }),
      ),
    ).toBeNull()
  })

  it('resolves platform default install targets cleanly', () => {
    expect(
      agyDefaultTarget(
        { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' },
        'win32',
        'C:\\Users\\Alice',
      ),
    ).toBe('C:\\Users\\Alice\\AppData\\Local\\agy\\bin\\agy.exe')
    expect(agyDefaultTarget({ HOME: '/Users/alice' }, 'darwin', '/Users/alice')).toBe(
      '/Users/alice/.local/bin/agy',
    )
  })
})

describe('installManifestBinary', () => {
  it('downloads a bare binary, verifies SHA-512, and replaces an existing custom target path in place', async () => {
    const dir = await realpath(await tempFolder('kettu-manifest-bin-'))
    const customDir = path.join(dir, '.gemini', 'bin')
    await mkdir(customDir, { recursive: true })
    const targetPath = path.join(customDir, 'agy.exe')
    await writeFile(targetPath, 'old-agy-binary')

    const nextPayload = Buffer.from('new-agy-1.5.20-binary')
    const manifestUrl =
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json'
    const downloadUrl =
      'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20/windows-x64/cli_windows_x64.exe'
    const stubFetch: Fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === manifestUrl) {
        return new Response(
          JSON.stringify({ version: '1.5.20', url: downloadUrl, sha512: sha512(nextPayload) }),
          { status: 200 },
        )
      }
      if (url === downloadUrl) return new Response(nextPayload, { status: 200 })
      return new Response('not found', { status: 404 })
    }) as Fetch

    const result = await installManifestBinary({
      name: 'Google Antigravity',
      spec: AGY_MANIFEST_UPDATE,
      targetPath,
      platform: 'win32',
      arch: 'x64',
      env: {},
      timeoutMs: 10_000,
      fetch: stubFetch,
    })

    expect(result.version).toBe('1.5.20')
    expect(result.path).toBe(targetPath)
    expect(await readFile(targetPath, 'utf8')).toBe('new-agy-1.5.20-binary')
    // No leftover `.old` backup file after successful replacement.
    await expect(stat(`${targetPath}.old`)).rejects.toThrow()
  })

  it('aborts and preserves the existing binary when the SHA-512 digest does not match', async () => {
    const dir = await tempFolder('kettu-manifest-bad-')
    const targetPath = path.join(dir, 'agy.exe')
    await writeFile(targetPath, 'original-working-binary')

    const manifestUrl =
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json'
    const downloadUrl =
      'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20/windows-x64/cli_windows_x64.exe'
    const stubFetch: Fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === manifestUrl) {
        return new Response(
          JSON.stringify({
            version: '1.5.20',
            url: downloadUrl,
            sha512: sha512('expected-contents'),
          }),
          { status: 200 },
        )
      }
      return new Response(Buffer.from('corrupted-contents'), { status: 200 })
    }) as Fetch

    await expect(
      installManifestBinary({
        name: 'Google Antigravity',
        spec: AGY_MANIFEST_UPDATE,
        targetPath,
        platform: 'win32',
        arch: 'x64',
        env: {},
        timeoutMs: 10_000,
        fetch: stubFetch,
      }),
    ).rejects.toThrow(/SHA-512/i)

    expect(await readFile(targetPath, 'utf8')).toBe('original-working-binary')
  })

  it('extracts the antigravity binary from a .tar.gz release archive and sets executable mode on Unix', async () => {
    if (process.platform === 'win32') return
    const dir = await tempFolder('kettu-manifest-tar-')
    const stage = path.join(dir, 'src')
    await mkdir(stage, { recursive: true })
    const binaryContent = '#!/bin/sh\necho 1.5.20\n'
    await writeFile(path.join(stage, 'antigravity'), binaryContent)
    await chmod(path.join(stage, 'antigravity'), 0o755)
    const archivePath = path.join(dir, 'cli_mac_arm64.tar.gz')
    await execFileAsync('tar', ['-czf', archivePath, '-C', stage, 'antigravity'])
    const archiveBytes = await readFile(archivePath)

    const targetPath = path.join(dir, '.gemini', 'bin', 'agy')
    const manifestUrl =
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json'
    const downloadUrl =
      'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20/darwin-arm/cli_mac_arm64.tar.gz'
    const stubFetch: Fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === manifestUrl) {
        return new Response(
          JSON.stringify({ version: '1.5.20', url: downloadUrl, sha512: sha512(archiveBytes) }),
          { status: 200 },
        )
      }
      if (url === downloadUrl) return new Response(archiveBytes, { status: 200 })
      return new Response('not found', { status: 404 })
    }) as Fetch

    const result = await installManifestBinary({
      name: 'Google Antigravity',
      spec: AGY_MANIFEST_UPDATE,
      targetPath,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      timeoutMs: 10_000,
      fetch: stubFetch,
    })

    expect(result.version).toBe('1.5.20')
    expect(await readFile(targetPath, 'utf8')).toBe(binaryContent)
    const info = await stat(targetPath)
    expect(info.mode & 0o111).not.toBe(0)
  })
})
