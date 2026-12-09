// @ts-check
// 在 macOS 本机编译并执行 kettu-island 的原生 Swift 逻辑与 CoreAnimation 单元测试，
// 仅依赖 Xcode / Command Line Tools 的 swiftc，不启动 Electron 或模拟器。

import { spawnSync } from 'node:child_process'
import console from 'node:console'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const MINIMUM_MACOS = '13.0'
const ARCHITECTURES = { arm64: 'arm64', x64: 'x86_64' }

function main() {
  if (process.platform !== 'darwin') {
    console.log(`kettu-island tests: macOS only, skipped on ${process.platform}`)
    return 0
  }
  const arch = ARCHITECTURES[/** @type {keyof typeof ARCHITECTURES} */ (process.arch)]
  if (!arch) {
    console.error(`kettu-island tests: unsupported arch ${process.arch}`)
    return 1
  }

  const here = dirname(fileURLToPath(import.meta.url))
  const sourceDir = join(here, 'Sources')
  const testDir = join(here, 'Tests')
  // 排除生产入口 main.swift，改用 Tests 下的测试入口与图标桩执行纯逻辑和 CoreAnimation 验证。
  const sources = readdirSync(sourceDir)
    .filter((name) => name.endsWith('.swift') && name !== 'main.swift')
    .sort()
    .map((name) => join(sourceDir, name))
  const tests = readdirSync(testDir)
    .filter((name) => name.endsWith('.swift'))
    .sort()
    .map((name) => join(testDir, name))

  const work = mkdtempSync(join(tmpdir(), 'kettu-island-test-'))
  try {
    const binary = join(work, 'kettu-island-tests')
    const compile = spawnSync(
      'xcrun',
      [
        '--sdk',
        'macosx',
        'swiftc',
        '-Onone',
        '-swift-version',
        '5',
        '-target',
        `${arch}-apple-macos${MINIMUM_MACOS}`,
        '-o',
        binary,
        ...sources,
        ...tests,
      ],
      { stdio: 'inherit' },
    )
    if (compile.error) throw compile.error
    if (compile.status !== 0) return compile.status ?? 1

    const run = spawnSync(binary, [], { stdio: 'inherit' })
    if (run.error) throw run.error
    return run.status ?? 1
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

process.exitCode = main()
