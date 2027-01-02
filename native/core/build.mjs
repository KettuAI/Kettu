// Builds kettu-core, the native program that reads usage logs, into a folder.
// Usage:
//   node native/core/build.mjs <folder> [--os <darwin|linux|win32>] [--arch <arm64|x64|universal>] [--tests] [--dev]
// `--tests` adds the programs `pnpm test:core` runs the readers and the thread database with. A universal build is macOS's.
// `--dev` is how `pnpm dev` calls it: the app runs without the program too, so nothing here stops it.

import { spawnSync } from 'node:child_process'
import console from 'node:console'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SYSTEMS = { darwin: 'darwin', linux: 'linux', win32: 'windows' }
const PROCESSORS = { arm64: 'arm64', x64: 'amd64' }

/**
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: HERE, stdio: 'inherit', env })
  if (result.error) throw new Error(`${command} could not run: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed`)
}

/** @param {string} name @param {keyof typeof SYSTEMS} os */
function fileName(name, os) {
  return os === 'win32' ? `${name}.exe` : name
}

/**
 * @param {string} source
 * @param {string} name
 * @param {string} folder
 * @param {keyof typeof SYSTEMS} os
 * @param {string} arch
 */
function build(source, name, folder, os, arch) {
  const { version } = JSON.parse(readFileSync(path.join(HERE, '..', '..', 'package.json'), 'utf8'))
  const work = mkdtempSync(path.join(folder, '.build-'))
  try {
    const arches = arch === 'universal' ? ['arm64', 'x64'] : [arch]
    const built = arches.map((one) => {
      const file = path.join(work, one)
      const flags = ['-trimpath', '-ldflags', `-s -w -X main.version=${version}`]
      run('go', ['build', ...flags, '-o', file, source], {
        ...process.env,
        CGO_ENABLED: '0',
        GOOS: SYSTEMS[os],
        GOARCH: PROCESSORS[/** @type {keyof typeof PROCESSORS} */ (one)],
      })
      return file
    })
    let program = /** @type {string} */ (built[0])
    if (built.length > 1) {
      program = path.join(work, 'universal')
      run('lipo', ['-create', '-output', program, ...built])
    }
    chmodSync(program, 0o755)
    // Renamed into place, so that one that runs is never written over.
    const target = path.join(folder, fileName(name, os))
    renameSync(program, target)
    console.log(`${name} (${os} ${arch}) -> ${target}`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    os: { type: 'string' },
    arch: { type: 'string' },
    tests: { type: 'boolean' },
    dev: { type: 'boolean' },
  },
})
const os = values.os ?? process.platform
const arch = values.arch ?? process.arch
const known = arch in PROCESSORS || (arch === 'universal' && os === 'darwin')
if (positionals.length !== 1 || !(os in SYSTEMS) || !known) {
  console.error(
    'usage: node native/core/build.mjs <folder> [--os <darwin|linux|win32>] [--arch <arm64|x64|universal>] [--tests] [--dev]',
  )
  process.exit(2)
}
const folder = path.resolve(/** @type {string} */ (positionals[0]))
mkdirSync(folder, { recursive: true })
const system = /** @type {keyof typeof SYSTEMS} */ (os)
if (values.dev) {
  buildForDev()
} else {
  build('.', 'kettu-core', folder, system, arch)
}
if (values.tests) {
  build('./internal/readtest', 'readtest', folder, system, arch)
  build('./internal/storetest', 'storetest', folder, system, arch)
}

function buildForDev() {
  if ((process.env.KETTU_CORE ?? '1') !== '1') return
  try {
    build('.', 'kettu-core', folder, system, arch)
  } catch (error) {
    // One from before may no longer fit the app.
    try {
      rmSync(path.join(folder, fileName('kettu-core', system)), { force: true })
    } catch {
      // Windows keeps one that another app runs.
    }
    console.warn(`kettu-core was not built, so the app does its work without it: ${error.message}`)
  }
}
