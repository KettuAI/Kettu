import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempFolder } from '../testing/temp'
import {
  CODEBUDDY_AUTH_FILE_ENV,
  clearCodebuddyLocalCredentials,
  codebuddyCredentialFile,
  codebuddyLogoutMarkerFile,
} from './credentials'

describe('codebuddy local credentials', () => {
  it('resolves the default CLI auth file path across macOS, Windows, and Linux', () => {
    expect(codebuddyCredentialFile({}, '/Users/tester', 'darwin')).toBe(
      '/Users/tester/Library/Application Support/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info',
    )
    expect(codebuddyCredentialFile({}, 'C:\\Users\\tester', 'win32')).toBe(
      'C:\\Users\\tester\\AppData\\Local\\CodeBuddyExtension\\Data\\Public\\auth\\Tencent-Cloud.coding-copilot.info',
    )
    expect(codebuddyCredentialFile({}, '/home/tester', 'linux')).toBe(
      '/home/tester/.local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info',
    )
  })

  it('honors an absolute CODEBUDDY_AUTH_FILE_PATH override and ignores relative values', () => {
    expect(
      codebuddyCredentialFile(
        { [CODEBUDDY_AUTH_FILE_ENV]: '"/custom/codebuddy/auth.info"' },
        '/Users/tester',
        'darwin',
      ),
    ).toBe('/custom/codebuddy/auth.info')
    expect(
      codebuddyCredentialFile(
        { [CODEBUDDY_AUTH_FILE_ENV]: 'C:\\Custom\\auth.info' },
        'C:\\Users\\tester',
        'win32',
      ),
    ).toBe('C:\\Custom\\auth.info')
    expect(
      codebuddyCredentialFile(
        { [CODEBUDDY_AUTH_FILE_ENV]: 'relative/auth.info' },
        '/Users/tester',
        'darwin',
      ),
    ).toBe(
      '/Users/tester/Library/Application Support/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info',
    )
  })

  it('deletes only the CLI auth file and logout marker while preserving sibling files', async () => {
    const home = await tempFolder('kettu-codebuddy-creds-')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const authFile = codebuddyCredentialFile({}, home, platform)
    const markerFile = codebuddyLogoutMarkerFile(authFile)
    const authDir = path.dirname(authFile)
    const siblingWorkbuddy = path.join(authDir, 'workbuddy-desktop.info')
    const siblingObservation = path.join(
      authDir,
      'workbuddy-desktop.info.5d63bdd69323e571.observation.json',
    )

    await mkdir(authDir, { recursive: true })
    await writeFile(authFile, '{"auth":{"accessToken":"expired"}}', 'utf8')
    await writeFile(markerFile, 'logout-token', 'utf8')
    await writeFile(siblingWorkbuddy, '{"workbuddy":true}', 'utf8')
    await writeFile(siblingObservation, '{"observed":1}', 'utf8')

    const result = await clearCodebuddyLocalCredentials({ env: {}, home, platform })
    expect(result.file).toBe(authFile)
    expect(result.removed).toEqual([authFile, markerFile])

    await expect(stat(authFile)).rejects.toThrow()
    await expect(stat(markerFile)).rejects.toThrow()
    expect(await readFile(siblingWorkbuddy, 'utf8')).toBe('{"workbuddy":true}')
    expect(await readFile(siblingObservation, 'utf8')).toBe('{"observed":1}')

    // Second cleanup is idempotent when files are already absent.
    const repeat = await clearCodebuddyLocalCredentials({ env: {}, home, platform })
    expect(repeat.removed).toEqual([])
  })

  it('refuses to delete a directory when CODEBUDDY_AUTH_FILE_PATH points to one', async () => {
    const home = await tempFolder('kettu-codebuddy-creds-dir-')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const dirTarget = path.join(home, 'do-not-delete')
    await mkdir(dirTarget, { recursive: true })

    const result = await clearCodebuddyLocalCredentials({
      env: { [CODEBUDDY_AUTH_FILE_ENV]: dirTarget },
      home,
      platform,
    })
    expect(result.removed).toEqual([])
    expect((await stat(dirTarget)).isDirectory()).toBe(true)
  })
})
