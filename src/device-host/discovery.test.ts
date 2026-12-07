import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hasDeviceTools } from './discovery'

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-discovery-'))
  // 默认的 SDK 位置在用户目录下，指向空的临时目录，免得测试机自己的 SDK 混进来。
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'home'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

async function tool(...parts: string[]): Promise<string> {
  const file = path.join(root, ...parts)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, '#!/bin/sh\n')
  await chmod(file, 0o755)
  return file
}

// 只查文件：没装开发者工具的 Mac 上运行 xcrun 会弹出安装提示。
describe('looking for device tools without running one', () => {
  it('finds none on a host without the Android SDK', async () => {
    expect(await hasDeviceTools({ PATH: path.join(root, 'bin') }, 'linux')).toBe(false)
  })

  it("finds the Android SDK's adb or an emulator on PATH", async () => {
    await tool('sdk', 'platform-tools', 'adb')
    expect(await hasDeviceTools({ ANDROID_HOME: path.join(root, 'sdk'), PATH: '' }, 'linux')).toBe(
      true,
    )
    await tool('bin', 'emulator')
    expect(await hasDeviceTools({ PATH: path.join(root, 'bin') }, 'linux')).toBe(true)
  })

  it('finds the simctl of the Xcode that DEVELOPER_DIR selects, as an app or its Developer folder', async () => {
    await tool('Xcode.app', 'Contents', 'Developer', 'usr', 'bin', 'simctl')
    for (const dir of ['Xcode.app', 'Xcode.app/Contents/Developer']) {
      expect(
        await hasDeviceTools({ DEVELOPER_DIR: path.join(root, dir), PATH: '' }, 'darwin'),
      ).toBe(true)
    }
  })
})
