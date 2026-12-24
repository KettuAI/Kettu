// @ts-check
// Builds process-control.node, the macOS addon that keeps the main process from being suspended
// when memory runs out and reads whether it was. Universal (arm64 + x86_64), so one file loads on
// Apple Silicon and Intel. Elsewhere it builds nothing. No dependencies.

import { spawnSync } from 'node:child_process'
import console from 'node:console'
import { mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const NAME = 'process-control.node'
// Electron 44's own minimum.
const MINIMUM_MACOS = '13.0'

function main() {
  const destination = process.argv[2]
  if (!destination) {
    console.error('usage: node build.mjs <destination directory>')
    return 2
  }
  if (process.platform !== 'darwin') {
    console.log(`${NAME}: macOS only, nothing to build on ${process.platform}`)
    return 0
  }
  const folder = resolve(destination)
  mkdirSync(folder, { recursive: true })
  const file = join(folder, NAME)
  const partial = `${file}.partial`
  const source = join(dirname(fileURLToPath(import.meta.url)), 'process-control.c')
  const result = spawnSync(
    'xcrun',
    [
      '--sdk',
      'macosx',
      'clang',
      '-arch',
      'arm64',
      '-arch',
      'x86_64',
      `-mmacosx-version-min=${MINIMUM_MACOS}`,
      '-Os',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-fvisibility=hidden',
      '-bundle',
      // Node-API's functions are in the process that loads the addon.
      '-undefined',
      'dynamic_lookup',
      '-o',
      partial,
      source,
    ],
    { stdio: 'inherit' },
  )
  if (result.error || result.status !== 0) {
    rmSync(partial, { force: true })
    const detail = result.error ? ` (${result.error.message})` : ''
    console.error(
      `${NAME}: clang failed${detail}. It needs Xcode or the Command Line Tools, which ` +
        'xcode-select --install installs.',
    )
    return result.status || 1
  }
  renameSync(partial, file)
  console.log(`${NAME}: built ${file} (universal)`)
  return 0
}

process.exitCode = main()
